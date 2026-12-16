import { randomUUID } from "node:crypto";
import path from "node:path";
import type { JsonObject } from "../core/canonical.js";
import type { ButlerConfig } from "../config.js";
import { assertWorkspace } from "../core/workspace.js";
import { createProvider } from "../providers/index.js";
import type { ProviderConfig } from "../providers/types.js";
import { ActionRunner, type ActionExecution } from "./actions.js";
import { AgentRunner, type AgentRunResult } from "./agent.js";
import { ApprovalBroker } from "./approvals.js";
import { EventBus } from "./events.js";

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
}

interface RunningTask {
  record: TaskRecord;
  abort: AbortController;
  actionRunner?: ActionRunner;
}

export function sanitizeProviderPatch(patch: Partial<ProviderConfig> | undefined): Partial<ProviderConfig> {
  const out: Partial<ProviderConfig> = {};
  if (typeof patch?.model === "string") out.model = patch.model;
  if (typeof patch?.maxTokens === "number") out.maxTokens = patch.maxTokens;
  if (typeof patch?.temperature === "number") out.temperature = patch.temperature;
  return out;
}

export interface StartTaskOptions {
  prompt: string;
  provider?: Partial<ProviderConfig>;
  maxSteps?: number;
}

function publicTask(record: TaskRecord): Record<string, unknown> {
  return {
    id: record.id,
    prompt: record.prompt,
    status: record.status,
    createdAt: record.createdAt,
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
    ...(record.finalText !== undefined ? { finalText: record.finalText.slice(0, 500) } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}

export class ButlerService {
  readonly events = new EventBus();
  readonly broker = new ApprovalBroker(undefined, this.events);
  private readonly tasks = new Map<string, RunningTask>();
  private directRunner: ActionRunner | undefined;

  readonly config: ButlerConfig;

  constructor(config: ButlerConfig) {
    this.config = { ...config, workspace: assertWorkspace(config.workspace) };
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

  startTask(options: StartTaskOptions): TaskRecord {
    if (!options.prompt.trim()) throw new Error("prompt must be non-empty");
    if (this.tasks.size >= 200) {
      const finished = [...this.tasks.values()].filter((task) => task.record.endedAt).sort((a, b) => (a.record.endedAt ?? 0) - (b.record.endedAt ?? 0));
      for (const task of finished.slice(0, 50)) this.tasks.delete(task.record.id);
      if (this.tasks.size >= 200) throw new Error("too many running tasks; stop some before starting more");
    }
    const id = randomUUID();
    const abort = new AbortController();
    const record: TaskRecord = { id, prompt: options.prompt, status: "queued", createdAt: Date.now(), actions: [] };
    this.tasks.set(id, { record, abort });
    this.events.emit("task.created", publicTask(record));
    void this.runTask(id, options).catch(() => {
      // runTask records errors on the task record.
    });
    return record;
  }

  private async runTask(id: string, options: StartTaskOptions): Promise<void> {
    const running = this.tasks.get(id);
    if (!running) return;
    const { record, abort } = running;
    record.status = "running";
    record.startedAt = Date.now();
    this.events.emit("task.updated", publicTask(record));
    const transcriptPath = this.transcriptPath(id);
    record.transcriptPath = transcriptPath;
    let actionRunner: ActionRunner | undefined;
    try {
      actionRunner = new ActionRunner({
        workspace: this.config.workspace,
        broker: this.broker,
        transcriptPath,
        headlessBrowser: this.config.browser.headless,
        browserProfileDir: path.join(this.config.workspace, ".butler", "browser-profiles", id),
        signal: abort.signal,
        taskId: id,
      });
      running.actionRunner = actionRunner;
      const providerConfig: ProviderConfig = {
        ...this.config.provider,
        ...sanitizeProviderPatch(options.provider),
      } as ProviderConfig;
      const provider = createProvider(providerConfig);
      const agent = new AgentRunner({
        provider,
        model: providerConfig.model,
        actionRunner,
        taskId: id,
        maxSteps: options.maxSteps ?? this.config.policy.maxSteps,
        ...(providerConfig.maxTokens !== undefined ? { maxTokens: providerConfig.maxTokens } : {}),
        ...(providerConfig.temperature !== undefined ? { temperature: providerConfig.temperature } : {}),
        onAction: (action) => record.actions.push(action),
      });
      const result: AgentRunResult = await agent.run(options.prompt);
      if (abort.signal.aborted) record.status = "stopped";
      else record.status = result.status;
      record.finalText = result.finalText;
    } catch (error) {
      record.status = abort.signal.aborted ? "stopped" : "failed";
      record.error = error instanceof Error ? error.message : String(error);
    } finally {
      record.endedAt = Date.now();
      this.events.emit("task.updated", publicTask(record));
      await actionRunner?.close().catch(() => {});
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
    this.events.emit("task.updated", publicTask(running.record));
    await running.actionRunner?.stop().catch(() => {});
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
    });
    return this.directRunner.executeToolCall(tool, args);
  }

  async close(): Promise<void> {
    await Promise.all([...this.tasks.values()].map((task) => (task.record.endedAt ? Promise.resolve() : this.stopTask(task.record.id).catch(() => {}))));
    this.broker.cancelAll();
    await this.directRunner?.close().catch(() => {});
  }
}
