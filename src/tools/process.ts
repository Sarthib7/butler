import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  killed: "timeout" | "cancel" | null;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface ProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  stdin?: string;
  cancelViaStdin?: boolean;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

const DEFAULT_MAX_OUTPUT = 64 * 1024;

function killTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", shell: false });
    } catch {
      // Best effort only.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }, 1_000).unref();
}

/** One bounded process path: argv-only spawn, no implicit shell interpretation, process-group kill, capped pipes. */
export function runProcess(argv: string[], options: ProcessOptions): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(argv[0] as string, argv.slice(1), {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: null,
        killed: null,
        stdoutTruncated: false,
        stderrTruncated: false,
      });
      return;
    }

    const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let killed: "timeout" | "cancel" | null = null;
    let settled = false;

    const append = (chunks: Buffer[], chunk: Buffer, current: number): { count: number; truncated: boolean; over: boolean } => {
      if (current + chunk.byteLength <= maxOutput) {
        chunks.push(chunk);
        return { count: current + chunk.byteLength, truncated: false, over: false };
      }
      const remaining = maxOutput - current;
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
      return { count: maxOutput, truncated: true, over: true };
    };

    const settle = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
        killed,
        stdoutTruncated,
        stderrTruncated,
      });
    };

    const kill = (): void => {
      if (options.cancelViaStdin) {
        child.stdin.end();
        setTimeout(() => {
          if (!settled && child.pid !== undefined) killTree(child.pid);
        }, 250).unref();
      } else if (child.pid !== undefined) killTree(child.pid);
      setTimeout(() => settle(child.exitCode), 1_200).unref();
    };

    const timer = setTimeout(() => {
      if (settled || killed) return;
      killed = "timeout";
      kill();
    }, options.timeoutMs);

    const onAbort = (): void => {
      if (settled || killed) return;
      killed = "cancel";
      clearTimeout(timer);
      kill();
    };

    child.stdout.on("data", (chunk: Buffer) => {
      const result = append(stdoutChunks, chunk, stdoutBytes);
      stdoutBytes = result.count;
      stdoutTruncated ||= result.truncated;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const result = append(stderrChunks, chunk, stderrBytes);
      stderrBytes = result.count;
      stderrTruncated ||= result.truncated;
    });
    child.on("close", (code) => settle(code));
    child.on("error", () => settle(null));
    child.stdin.on("error", () => {});
    if (options.stdin !== undefined) child.stdin.write(options.stdin);
    if (!options.cancelViaStdin) child.stdin.end();

    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

const SAFE_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "SHELL",
  "USER",
  "LOGNAME",
  "TERM",
  "TZ",
]);

/** Subprocesses receive a small allowlist, not the daemon's full environment. */
export function sanitizedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SAFE_ENV_NAMES.has(key) || key.startsWith("LC_")) out[key] = value;
  }
  return out;
}
