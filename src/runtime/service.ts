import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { JsonObject } from "../core/canonical.js";
import { assertApiKeyEnvName, assertProviderBaseUrl, type ButlerConfig } from "../config.js";
import { assertWorkspace } from "../core/workspace.js";
import { assertProviderReady, createProvider } from "../providers/index.js";
import type { ProviderConfig } from "../providers/types.js";
import { missingPresetKeyEnv, probePowerSource, presetById } from "../providers/catalog.js";
import { ActionRunner, type ActionExecution } from "./actions.js";
import { AgentRunner, type TaskTelemetry } from "./agent.js";
import { ApprovalBroker } from "./approvals.js";
import { AuthorityStore } from "./authority.js";
import { ScreenStream, screenStreamTool } from "./stream.js";

export type TaskStatus = "queued" | "running" | "completed" | "failed" | "max_steps" | "stopped";

export interface TaskRecord {
  id: string;
  prompt: string;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  finalText?: string;
  error?: string;
  transcriptPath?: string;
  actions: ActionExecution[];
  telemetry?: TaskTelemetry;
  browserSpace?: string;
  /** Whether the live screen was requested for this task. */
  live?: boolean;
}

interface RunningTask {
  record: TaskRecord;
  abort: AbortController;
  actionRunner?: ActionRunner;
  stream?: ScreenStream;
}

export function sanitizeProviderPatch(patch: Partial<ProviderConfig> | undefined): Partial<ProviderConfig> {
  const out: Partial<ProviderConfig> = {};
  if (typeof patch?.model === "string") out.model = patch.model;
  if (typeof patch?.maxTokens === "number") out.maxTokens = patch.maxTokens;
  if (typeof patch?.temperature === "number") out.temperature = patch.temperature;
  return out;
}

export interface ProviderSnapshot {
  type: ProviderConfig["type"];
  baseUrl: string;
  model: string;
  apiKeyEnv?: string;
}

export interface AttachProviderInput {
  baseUrl?: string;
  /** Catalog preset id (see providers/catalog.ts). Takes precedence over baseUrl. */
  presetId?: string;
  model?: string;
  apiKeyEnv?: string;
}

export interface StartTaskOptions {
  prompt: string;
  provider?: Partial<ProviderConfig>;
  maxSteps?: number;
  auto?: boolean;
  live?: boolean;
  browserSpace?: string;
}

export class InvalidBrowserSpaceError extends TypeError {}
export class BrowserSpaceInUseError extends Error {}

export function parseBrowserSpace(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(value)) {
    throw new InvalidBrowserSpaceError("browserSpace must be 1-32 lowercase letters, digits, hyphens, or underscores");
  }
  return value;
}

function browserSpacePath(workspace: string, space: string, createParents = false): string {
  let dir = workspace;
  for (const [index, segment] of [".butler", "browser-spaces", space].entries()) {
    dir = path.join(dir, segment);
    let entry = lstatSync(dir, { throwIfNoEntry: false });
    if (!entry && createParents && index < 2) {
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      entry = lstatSync(dir);
    }
    if (entry ? !entry.isDirectory() : index < 2) throw new InvalidBrowserSpaceError("browser space path must contain only directories");
  }
  return dir;
}

function staleBrowserSpaceLock(lockPath: string): boolean {
  try {
    const fd = openSync(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let pid: unknown;
    try {
      const stat = fstatSync(fd);
      const entry = lstatSync(lockPath);
      if (!entry.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size > 4096) return false;
      const data = Buffer.alloc(4096);
      const size = readSync(fd, data);
      ({ pid } = JSON.parse(data.toString("utf8", 0, size)) as { pid: unknown });
    } finally {
      closeSync(fd);
    }
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  } catch {
    return false;
  }
}

function acquireBrowserSpaceLock(lockPath: string, space: string, taskId: string): () => void {
  const inUse = () => new BrowserSpaceInUseError(`browser space "${space}" is already in use`);
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const recoveryPath = `${lockPath}.recovery`;
    let recovery: number;
    try {
      recovery = openSync(recoveryPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw inUse();
      throw error;
    }
    try {
      if (!staleBrowserSpaceLock(lockPath)) throw inUse();
      rmSync(lockPath, { force: true });
      try {
        fd = openSync(lockPath, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw inUse();
        throw error;
      }
    } finally {
      closeSync(recovery);
      rmSync(recoveryPath, { force: true });
    }
  }
  const { dev, ino } = fstatSync(fd);
  const release = (): void => {
    const entry = lstatSync(lockPath, { throwIfNoEntry: false });
    if (entry?.isFile() && entry.dev === dev && entry.ino === ino) rmSync(lockPath, { force: true });
  };
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, taskId }));
  } catch (error) {
    release();
    throw error;
  } finally {
    closeSync(fd);
  }
  return release;
}

export class ButlerService {
  private static readonly activeSpaces = new Set<string>();
  readonly broker = new ApprovalBroker();
  readonly authority: AuthorityStore;
  private readonly tasks = new Map<string, RunningTask>();
  private directRunner: ActionRunner | undefined;

  readonly config: ButlerConfig;

  constructor(config: ButlerConfig) {
    this.config = { ...config, workspace: assertWorkspace(config.workspace) };
    this.authority = new AuthorityStore(this.config.workspace);
  }

  private transcriptPath(id: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return path.join(this.config.workspace, ".butler", "transcripts", `${stamp}-${id}.jsonl`);
  }

  listTasks(): TaskRecord[] {
    return [...this.tasks.values()].map((task) => task.record).sort((a, b) => b.createdAt - a.createdAt);
  }

  getTask(id: string): TaskRecord | undefined {
    return this.tasks.get(id)?.record;
  }

  providerSnapshot(): ProviderSnapshot {
    const { type, baseUrl, model, apiKeyEnv } = this.config.provider;
    return { type, baseUrl, model, ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}) };
  }

  async attachProvider(input: AttachProviderInput, fetchImpl?: typeof fetch): Promise<ProviderSnapshot> {
    if (typeof input?.presetId === "string" && input.presetId !== "") {
      const preset = presetById(input.presetId);
      if (!preset) throw new TypeError(`unknown presetId "${input.presetId}"`);
      // Preset attach is catalog-driven: apiKeyEnv comes from the preset, callers cannot override it.
      if (typeof input.model !== "string" || input.model === "") throw new TypeError("model must be a non-empty string");
      const missingKey = missingPresetKeyEnv(preset);
      if (missingKey) throw new TypeError(`missing key: ${missingKey}`);
      // Probe before mutating so a dead endpoint never replaces the current provider (audit V4).
      await probePowerSource(preset, fetchImpl ?? fetch);
      const next: ProviderConfig = {
        ...this.config.provider,
        type: preset.type,
        baseUrl: preset.baseUrl,
        model: input.model,
      };
      // A keyless preset must never inherit the previous provider's key variable.
      if (preset.apiKeyEnv) next.apiKeyEnv = preset.apiKeyEnv;
      else delete next.apiKeyEnv;
      this.config.provider = next;
      return this.providerSnapshot();
    }

    if (typeof input?.baseUrl !== "string") throw new TypeError("baseUrl must be a string");
    // Loopback only, unless the operator explicitly opted into remote providers (audit V4).
    assertProviderBaseUrl(input.baseUrl);
    const provider: ProviderConfig = { ...this.config.provider, type: "openai-compatible", baseUrl: input.baseUrl };
    delete provider.apiKeyEnv; // an endpoint change never inherits the previous key variable (matches mergeConfig)
    if (typeof input.model === "string" && input.model !== "") provider.model = input.model;
    if (typeof input.apiKeyEnv === "string" && input.apiKeyEnv !== "") provider.apiKeyEnv = assertApiKeyEnvName(input.apiKeyEnv);
    this.config.provider = provider;
    return this.providerSnapshot();
  }

  startTask(options: StartTaskOptions): TaskRecord {
    if (!options.prompt.trim()) throw new Error("prompt must be non-empty");
    // Fail fast before queuing: an unconfigured daemon must tell the user to pick a provider and
    // model, never silently run a branded default. An explicit per-task model patch is a choice.
    assertProviderReady({ ...this.config.provider, ...sanitizeProviderPatch(options.provider) });
    const space = parseBrowserSpace(options.browserSpace);
    if (this.tasks.size >= 200) {
      const finished = [...this.tasks.values()].filter((task) => task.record.endedAt).sort((a, b) => (a.record.endedAt ?? 0) - (b.record.endedAt ?? 0));
      for (const task of finished.slice(0, 50)) this.tasks.delete(task.record.id);
      if (this.tasks.size >= 200) throw new Error("too many running tasks; stop some before starting more");
    }
    const id = randomUUID();
    const abort = new AbortController();
    const record: TaskRecord = { id, prompt: options.prompt, status: "queued", createdAt: Date.now(), actions: [], ...(space ? { browserSpace: space } : {}), ...(options.live === true ? { live: true } : {}) };
    const running: RunningTask = { record, abort };
    const spacePath = space ? browserSpacePath(this.config.workspace, space, true) : undefined;
    let releaseLock: (() => void) | undefined;
    if (space && spacePath) {
      if (ButlerService.activeSpaces.has(spacePath)) throw new BrowserSpaceInUseError(`browser space "${space}" is already in use`);
      releaseLock = acquireBrowserSpaceLock(`${spacePath}.lock`, space, id);
      ButlerService.activeSpaces.add(spacePath);
    }
    this.tasks.set(id, running);
    void this.runTask(running, options, spacePath, releaseLock).catch(() => {
      // runTask records errors on the task record.
    });
    return record;
  }

  private async runTask(running: RunningTask, options: StartTaskOptions, spacePath?: string, releaseLock?: () => void): Promise<void> {
    const { record, abort } = running;
    const { id } = record;
    record.status = "running";
    record.startedAt = Date.now();
    const transcriptPath = this.transcriptPath(id);
    record.transcriptPath = transcriptPath;
    const liveStream = this.config.policy.liveStream;
    let actionRunner: ActionRunner | undefined;
    let stream: ScreenStream | undefined;
    let status: "completed" | "failed" | "max_steps" = "failed";
    try {
      if (record.browserSpace) browserSpacePath(this.config.workspace, record.browserSpace);
      if (options.live === true) {
        stream = new ScreenStream(liveStream, { cwd: this.config.workspace });
        running.stream = stream;
      }
      actionRunner = new ActionRunner({
        workspace: this.config.workspace,
        broker: this.broker,
        transcriptPath,
        headlessBrowser: this.config.browser.headless,
        browserProfileDir: spacePath ?? path.join(this.config.workspace, ".butler", "browser-profiles", id),
        signal: abort.signal,
        taskId: id,
        authority: this.authority,
        ...(stream ? { extraTools: [screenStreamTool(stream, liveStream)] } : {}),
      });
      running.actionRunner = actionRunner;
      if (stream) {
        // Watching the screen is consented to once, per task, through the same digest-bound
        // proposal path as every other action. A decline, a timeout, or a helper that cannot
        // start leaves the task running with no stream instead of failing it.
        const gate = await actionRunner.executeToolCall("screen.stream", { fps: liveStream.fps });
        if (gate.status === "executed" && stream.error === null) {
          // The stream actually started: from here on, on-screen content is untrusted input.
          actionRunner.screenUntrusted = true;
          actionRunner.record({ type: "stream_start", fps: liveStream.fps });
        } else {
          await stream.stop();
          delete running.stream;
          stream = undefined;
        }
      }
      const providerConfig: ProviderConfig = {
        ...this.config.provider,
        ...sanitizeProviderPatch(options.provider),
      } as ProviderConfig;
      const provider = createProvider(providerConfig);
      const auto = options.auto !== false && this.authority.snapshot().autoT2;
      const agent = new AgentRunner({
        provider,
        model: providerConfig.model,
        actionRunner,
        taskId: id,
        maxSteps: options.maxSteps ?? this.config.policy.maxSteps,
        ...(stream ? { stream, liveMaxAgeMs: liveStream.maxAgeMs } : {}),
        ...(auto ? { auto: true } : {}),
        ...(providerConfig.maxTokens !== undefined ? { maxTokens: providerConfig.maxTokens } : {}),
        ...(providerConfig.temperature !== undefined ? { temperature: providerConfig.temperature } : {}),
        onAction: (action) => record.actions.push(action),
      });
      const result = await agent.run(options.prompt);
      status = result.status;
      record.finalText = result.finalText;
      record.telemetry = result.telemetry;
    } catch (error) {
      record.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (stream) {
        await stream.stop().catch(() => {});
        actionRunner?.record({ type: "stream_end", frames: stream.frames });
        delete running.stream;
      }
      await actionRunner?.close().catch(() => {});
      try {
        releaseLock?.();
      } catch (error) {
        status = "failed";
        record.error = error instanceof Error ? error.message : String(error);
      } finally {
        if (spacePath) ButlerService.activeSpaces.delete(spacePath);
      }
      record.status = abort.signal.aborted ? "stopped" : status;
      record.endedAt = Date.now();
    }
  }

  async stopTask(id: string): Promise<boolean> {
    const running = this.tasks.get(id);
    if (!running || running.record.endedAt) return false;
    running.abort.abort();
    const sweep = (): void => {
      for (const approval of this.broker.list()) {
        if (approval.taskId === id) this.broker.decline(approval.digest);
      }
    };
    sweep();
    running.record.status = "stopped";
    await running.actionRunner?.stop().catch(() => {});
    await running.stream?.stop().catch(() => {});
    // A proposal can cross the broker registration while the first sweep runs. Sweep again
    // after the runner is stopped so no phantom approval outlives the task.
    sweep();
    return true;
  }

  async directToolCall(tool: string, args: JsonObject): Promise<ActionExecution> {
    this.directRunner ??= new ActionRunner({
      workspace: this.config.workspace,
      broker: this.broker,
      transcriptPath: this.transcriptPath("direct"),
      headlessBrowser: this.config.browser.headless,
      browserProfileDir: path.join(this.config.workspace, ".butler", "browser-profiles", "direct"),
      authority: this.authority,
    });
    return this.directRunner.executeToolCall(tool, args);
  }

  async close(): Promise<void> {
    await Promise.all([...this.tasks.values()].map((task) => (task.record.endedAt ? Promise.resolve() : this.stopTask(task.record.id).catch(() => {}))));
    this.broker.cancelAll();
    await this.directRunner?.close().catch(() => {});
  }
}
