import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "../core/canonical.js";
import type { Event } from "../core/kernel.js";
import { sanitizedEnv } from "../tools/process.js";
import type { ToolDefinition } from "../tools/types.js";

/**
 * LIVE SCREEN PROTOCOL (contract between the reader here and the helper binary below;
 * a Blood-built capture binary will replace `butler-ax stream` behind this same wire format).
 *
 *   argv:  stream <fps> <maxWidth> <quality>
 *          fps 1-4 integer, maxWidth 640-1920 integer, quality 0.3-0.95.
 *   stdout NDJSON, one JSON object per line:
 *          {"t": <epoch ms>, "hash": "<sha256 hex of the JPEG bytes>",
 *           "mediaType": "image/jpeg", "data": "<base64 JPEG>", "seq": <optional, ignored>}
 *          - the reader assigns its own monotonic seq; unknown fields are ignored;
 *          - lines that are not a valid frame are skipped silently;
 *          - the helper never re-emits a frame whose hash equals the previous one;
 *          - a fatal helper problem is one line {"error": "<message>"} followed by exit code 2
 *            (same exit for bad args or an unsupported macOS); the reader records the first
 *            error once, clears the ring, and latest() returns null afterwards.
 *   signals: the helper exits 0 on SIGTERM/SIGINT; the reader escalates to SIGKILL after 2 s.
 *   storage: nothing is ever written to disk; frames live only in the reader's 3-frame ring.
 */

/** One captured screen frame. `data` is base64 image bytes, held in memory here and sent to the model provider each step; never written to disk. */
export interface StreamFrame {
  t: number;
  hash: string;
  mediaType: string;
  data: string;
  seq: number;
}

/** The read side the agent loop needs, so tests can inject a fake without spawning anything. */
export interface LiveFrameSource {
  latest(): StreamFrame | null;
}

export interface LiveStreamSettings {
  fps: number;
  maxWidth: number;
  quality: number;
  maxAgeMs: number;
}

export interface ScreenStreamOptions {
  cwd?: string;
  killDelayMs?: number;
}

const RING_SIZE = 3;
const DEFAULT_KILL_DELAY_MS = 2_000;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const HASH_LENGTH = 64;
/** One NDJSON line may not exceed this before parsing; a complete line can otherwise dwarf MAX_PENDING_BYTES. */
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const FRAME_MEDIA_TYPES = new Set(["image/jpeg", "image/png"]);
/** A sha256 hex digest is 64 characters, so any longer base64-looking run is payload, not identity. */
const IMAGE_BYTES = /(?:[A-Za-z0-9+/]{96,}={0,2})|;base64,/;

/**
 * Hard guard for the audit trail: only frame identity may reach a transcript or prompt string.
 * Callers that build a string from a frame run it through here, so a leak throws instead of logging.
 */
export function assertTranscriptSafe(text: string): void {
  if (IMAGE_BYTES.test(text)) throw new Error("live stream refused to write image bytes into a transcript string");
}

export function frameLabel(frame: StreamFrame): string {
  const label = `[live frame ${frame.hash.slice(0, 8)} t=${frame.t}]`;
  assertTranscriptSafe(label);
  return label;
}

export function frameRefEvent(frame: StreamFrame): Event {
  const event: Event = { type: "frame_ref", hash: frame.hash, t: frame.t, seq: frame.seq };
  assertTranscriptSafe(JSON.stringify(event));
  if (typeof event.hash !== "string" || event.hash.length !== HASH_LENGTH || !/^[0-9a-f]+$/.test(event.hash)) {
    throw new Error("frame hash must be a sha256 hex digest");
  }
  if (!Number.isFinite(event.t)) throw new Error("frame timestamp must be a finite epoch time");
  return event;
}

const streamBinaryWarnings = new Set<string>();

/**
 * Mirrors the butler-ax resolution in tools/desktop.ts: BUTLER_STREAM_BIN only when it is an absolute existing
 * executable file; invalid values fail closed to the default helper with a one-time stderr warning. That default
 * fallback honors BUTLER_AX_BIN (shared with tools/desktop.ts), falling back to the bundled butler-ax path.
 */
export function streamBinary(): string {
  const axOverride = process.env.BUTLER_AX_BIN;
  const fallback = typeof axOverride === "string" && axOverride !== ""
    ? axOverride
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../macos/ButlerAX/butler-ax");
  const requested = typeof process.env.BUTLER_STREAM_BIN === "string" ? process.env.BUTLER_STREAM_BIN.trim() : "";
  if (!requested) return fallback;
  let reason: string | undefined;
  if (!path.isAbsolute(requested)) reason = "not an absolute path";
  else if (!existsSync(requested)) reason = "does not exist";
  else {
    try {
      const stats = statSync(requested);
      if (!stats.isFile()) reason = "not a regular file";
      else if ((stats.mode & 0o111) === 0) reason = "not executable";
    } catch {
      reason = "not readable";
    }
  }
  if (reason === undefined) return requested;
  if (!streamBinaryWarnings.has(requested)) {
    streamBinaryWarnings.add(requested);
    process.stderr.write(`butler stream: ignoring BUTLER_STREAM_BIN=${requested} (${reason}); falling back to butler-ax\n`);
  }
  return fallback;
}

function validFrameKey(value: unknown, key: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`${key} must be a finite number`);
  if (!Number.isInteger(value) || value < 1 || value > 4) throw new TypeError("fps must be an integer from 1 to 4");
  return value;
}

/**
 * A long-lived `butler-ax stream` child whose NDJSON frames land in a three-frame ring.
 * Nothing is ever written to disk; stopping the stream is the only cleanup it needs.
 */
export class ScreenStream implements LiveFrameSource {
  private child: ChildProcessByStdio<null, Readable, Readable> | undefined;
  private ring: StreamFrame[] = [];
  private pending = "";
  private parsed = 0;
  private failure: string | null = null;
  private terminating = false;
  private exited = false;
  private readonly cwd: string;
  private readonly killDelayMs: number;

  constructor(private readonly settings: LiveStreamSettings, options: ScreenStreamOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.killDelayMs = options.killDelayMs ?? DEFAULT_KILL_DELAY_MS;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get running(): boolean {
    return this.child !== undefined && !this.exited;
  }

  /** Frames parsed from the stream, including repeats. */
  get frames(): number {
    return this.parsed;
  }

  get error(): string | null {
    return this.failure;
  }

  latest(): StreamFrame | null {
    return this.failure ? null : this.ring.at(-1) ?? null;
  }

  /** Oldest first; at most RING_SIZE frames are ever held. */
  buffered(): StreamFrame[] {
    return this.failure ? [] : [...this.ring];
  }

  async start(fps?: number): Promise<void> {
    if (this.child || this.failure) return;
    const binary = streamBinary();
    if (!existsSync(binary)) {
      this.fail(`screen stream helper ${binary} is not built`);
      return;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(binary, ["stream", String(fps ?? this.settings.fps), String(this.settings.maxWidth), String(this.settings.quality)], {
        cwd: this.cwd,
        env: sanitizedEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      this.fail(`screen stream helper failed to start: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.child = child;
    child.once("spawn", resolve);
    child.once("error", (error) => {
      this.fail(`screen stream helper failed to start: ${error.message}`);
      resolve();
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => this.consume(chunk));
    // Drain stderr so the helper can never block on a full pipe; nothing it writes there is trusted.
    child.stderr.resume();
    child.on("exit", () => {
      this.exited = true;
      resolve();
    });
    child.on("close", (code) => {
      this.exited = true;
      this.flush();
      if (!this.terminating && code !== 0 && code !== null) this.fail(`screen stream helper exited with code ${code}`);
    });
    await promise;
  }

  async stop(): Promise<void> {
    this.terminating = true;
    const child = this.child;
    if (!child) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    child.once("exit", resolve);
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else this.signal(child, "SIGTERM");
    const escalator = setTimeout(() => this.signal(child, "SIGKILL"), this.killDelayMs);
    escalator.unref();
    await promise;
    clearTimeout(escalator);
  }

  private signal(child: ChildProcessByStdio<null, Readable, Readable>, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
  }

  private fail(message: string): void {
    if (this.failure) return;
    this.failure = message;
    this.ring = [];
    this.pending = "";
  }

  private consume(chunk: string): void {
    this.pending += chunk;
    for (;;) {
      const boundary = this.pending.indexOf("\n");
      if (boundary < 0) break;
      const line = this.pending.slice(0, boundary).trim();
      this.pending = this.pending.slice(boundary + 1);
      if (line) this.accept(line);
    }
    if (Buffer.byteLength(this.pending, "utf8") > MAX_PENDING_BYTES) this.fail("screen stream helper wrote an oversized frame");
  }

  private flush(): void {
    const line = this.pending.trim();
    this.pending = "";
    if (line) this.accept(line);
  }

  private accept(line: string): void {
    if (line.length > MAX_LINE_BYTES) { this.fail("screen stream helper wrote an oversized frame"); return; }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    if (typeof record.error === "string") {
      this.fail(record.error);
      return;
    }
    const { t, hash, mediaType, data } = record;
    if (typeof t !== "number" || !Number.isFinite(t)) return;
    if (typeof hash !== "string" || hash.length !== HASH_LENGTH || !/^[0-9a-f]+$/.test(hash)) return;
    if (typeof mediaType !== "string" || !FRAME_MEDIA_TYPES.has(mediaType)) return;
    if (typeof data !== "string" || data.length === 0) return;
    if (createHash("sha256").update(Buffer.from(data, "base64")).digest("hex") !== hash) return;
    this.ring.push({ t, hash, mediaType, data, seq: this.parsed });
    this.parsed += 1;
    if (this.ring.length > RING_SIZE) this.ring.shift();
  }
}

/**
 * The consent gate for `live: true`. It is deliberately a tool: running it through the ActionRunner
 * means the existing kernel path builds the digest-bound proposal, the broker holds the single
 * approval, and a decline lands in the transcript without anyone having to write that plumbing.
 * The result is flagged untrusted so a live stream taints later shell proposals, exactly like the
 * desktop tools. The model never sees this tool: it goes to the ActionRunner, not the agent.
 */
export function screenStreamTool(stream: ScreenStream, settings: LiveStreamSettings): ToolDefinition {
  const fallbackFps = (args: JsonObject): number =>
    typeof args.fps === "number" && Number.isInteger(args.fps) && args.fps >= 1 && args.fps <= 4 ? args.fps : settings.fps;
  return {
    name: "screen.stream",
    description: "Watch the user's screen for the current task. Frames go to the model provider each step and are never written to disk.",
    tier: "T2",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: { fps: { type: "number", minimum: 1, maximum: 4 } },
    },
    readback: (args) => `Watch screen at ${fallbackFps(args)} fps for this task; frames go to the model provider each step, never to disk (stop anytime)`,
    validate: (args) => {
      if (args.fps !== undefined) validFrameKey(args.fps, "fps");
    },
    execute: async (args) => {
      const fps = validFrameKey(args.fps ?? settings.fps, "fps");
      await stream.start(fps);
      if (stream.error) throw new Error(stream.error);
      return { content: `Watching screen at ${fps} fps; frames go to the model provider each step, never to disk, and stop with the task.`, untrusted: true };
    },
  };
}
