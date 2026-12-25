import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { capText, type JsonObject } from "../core/canonical.js";
import { effectiveTier, proposalDigest, type Effect, type Proposal, type Stamped, type Tier } from "../core/kernel.js";
import { argsAreTainted, refusalForArgs } from "../core/policy.js";
import { appendTranscriptEntry, startTranscriptFile, TranscriptRecorder } from "../core/transcript.js";
import { createToolContext, providerToolName, toolsByName, validateToolArgs, type RuntimeToolContext } from "../tools/registry.js";
import type { ToolDefinition, ToolResult } from "../tools/types.js";
import { ApprovalBroker } from "./approvals.js";
import type { AuthorityStore } from "./authority.js";

export interface ActionExecution {
  proposal: Proposal;
  digest: string;
  tier: Tier;
  status: "executed" | "refused" | "declined" | "stale" | "rejected" | "failed";
  ok: boolean;
  output: string;
  result?: ToolResult;
  effects: Effect[];
  durationMs?: number;
}

export interface ActionRunnerOptions {
  workspace: string;
  broker: ApprovalBroker;
  transcriptPath?: string;
  headlessBrowser?: boolean;
  browserProfileDir?: string;
  signal?: AbortSignal;
  taskId?: string;
  authority?: AuthorityStore;
  extraTools?: ToolDefinition[];
}

const desktopQueue = { tail: Promise.resolve() as Promise<void> };

function enqueueOn<T>(queue: { tail: Promise<void> }, work: () => Promise<T>): Promise<T> {
  const run = queue.tail.then(work);
  queue.tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export class ActionRunner {
  readonly recorder: TranscriptRecorder;
  readonly context: RuntimeToolContext;
  /** Set by the service once a live screen stream actually starts: on-screen content is untrusted input. */
  screenUntrusted = false;
  private actionId = 1;
  private readonly untrustedTexts: string[] = [];
  private readonly actionScope: string;
  private readonly browserQueue = { tail: Promise.resolve() as Promise<void> };
  private readonly tools = new Map(toolsByName);
  private readonly stopController = new AbortController();
  private stopped = false;
  private authorityRevision: number;

  constructor(readonly options: ActionRunnerOptions) {
    const initialAuthority = options.authority?.snapshot();
    this.recorder = new TranscriptRecorder(undefined, initialAuthority);
    this.authorityRevision = initialAuthority?.revision ?? -1;
    const wireNames = new Set([...this.tools.keys()].map(providerToolName));
    for (const tool of options.extraTools ?? []) {
      const wireName = providerToolName(tool.name);
      if (this.tools.has(tool.name) || wireNames.has(wireName)) throw new Error(`tool name collision: ${tool.name}`);
      this.tools.set(tool.name, tool);
      wireNames.add(wireName);
    }
    this.actionScope = options.taskId ?? randomUUID();
    const signal = options.signal ? AbortSignal.any([options.signal, this.stopController.signal]) : this.stopController.signal;
    this.context = createToolContext(options.workspace, {
      ...(options.headlessBrowser !== undefined ? { headlessBrowser: options.headlessBrowser } : {}),
      signal,
      ...(options.browserProfileDir ? { browserProfileDir: options.browserProfileDir } : {}),
    });
    if (options.transcriptPath) {
      mkdirSync(path.dirname(options.transcriptPath), { recursive: true });
      startTranscriptFile(options.transcriptPath, this.recorder.header());
    }
  }

  record(event: Stamped["event"]): Effect[] {
    const stamped: Stamped = { atMs: Date.now(), event };
    const effects = this.recorder.feed(stamped);
    const entry = this.recorder.entries.at(-1);
    if (this.options.transcriptPath && entry) appendTranscriptEntry(this.options.transcriptPath, entry);
    return effects;
  }

  private rememberUntrusted(text: string): void {
    if (text.trim().length === 0) return;
    this.untrustedTexts.push(capText(text, 16_384).text);
    if (this.untrustedTexts.length > 200) this.untrustedTexts.splice(0, this.untrustedTexts.length - 200);
  }

  private async executeEffect(effect: Extract<Effect, { type: "execute" }>): Promise<{ result?: ToolResult; ok: boolean; output: string }> {
    const tool = this.tools.get(effect.tool);
    if (!tool) return { ok: false, output: `unknown tool: ${effect.tool}` };
    try {
      const result = await tool.execute(effect.args, this.context);
      const output = capText(result.content, 6_000).text;
      return { result, ok: result.verified !== false, output };
    } catch (error) {
      return { ok: false, output: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Validate, gate, and execute one tool call. The kernel must emit execute before any tool runs. */
  async executeToolCall(toolName: string, args: JsonObject): Promise<ActionExecution> {
    const startedAt = performance.now();
    const execute = () => this.executeToolCallInner(toolName, args);
    const result = await (toolName.startsWith("browser.") ? enqueueOn(this.browserQueue, execute)
      : toolName.startsWith("desktop.") ? enqueueOn(desktopQueue, execute) : execute());
    return { ...result, durationMs: Math.round(performance.now() - startedAt) };
  }

  private async executeToolCallInner(toolName: string, args: JsonObject): Promise<ActionExecution> {
    if (this.stopped || this.options.signal?.aborted) throw new Error("task stopped");
    const actionId = this.actionId;
    this.actionId += 1;
    const tool = this.tools.get(toolName);
    if (!tool) throw new Error(`unknown tool: ${toolName}`);
    validateToolArgs(tool, args);

    const target = tool.target?.(args, this.context);
    const hostRisk = await tool.risk?.(args, this.context);
    const baseTier = hostRisk?.tier ?? tool.tier;
    let refusal = refusalForArgs(args) ?? hostRisk?.refusal;
    if (tool.target && !target) refusal ??= "the target is not in the current snapshot; take a fresh snapshot";
    const proposal: Proposal = {
      id: actionId,
      scope: this.actionScope,
      tool: tool.name,
      args,
      tier: baseTier,
      // Live frames can carry hostile instructions: while a stream is active, every write/activation
      // tier asks approval. T0/T1 reads stay untainted so they remain auto and fast.
      tainted: (this.screenUntrusted && (baseTier === "T2" || baseTier === "T3")) ||
        (toolName === "bash.run" && this.untrustedTexts.length > 0) || argsAreTainted(args, this.untrustedTexts),
      ...(refusal ? { refusal } : {}),
      readback: await tool.readback(args, this.context),
      ...(target ? { target } : {}),
    };
    if (this.stopped || this.options.signal?.aborted) throw new Error("task stopped");
    if (this.options.authority) {
      const snapshot = this.options.authority.snapshot();
      if (snapshot.revision !== this.authorityRevision) {
        this.record({ type: "authority", snapshot });
        this.authorityRevision = snapshot.revision;
      }
    }
    const digest = proposalDigest(proposal);
    const tier = effectiveTier(proposal);
    const allEffects: Effect[] = [];
    const proposeEffects = this.record({ type: "propose", proposal });
    allEffects.push(...proposeEffects);

    let status: ActionExecution["status"] = "rejected";
    let finalResult: ToolResult | undefined;
    let output = "";
    let ok = false;

    const runExecute = async (effect: Extract<Effect, { type: "execute" }>): Promise<void> => {
      if (this.stopped || this.options.signal?.aborted) throw new Error("task stopped");
      const executed = await this.executeEffect(effect);
      finalResult = executed.result;
      output = executed.output;
      ok = executed.ok;
      status = executed.ok ? "executed" : "failed";
      if (executed.result?.untrusted) this.rememberUntrusted(executed.result.content);
      const resultEvent: Stamped["event"] = {
        type: "result",
        id: effect.id,
        ok: executed.ok,
        output: capText(executed.output, 4_000).text,
        ...(executed.result?.verified !== undefined ? { verified: executed.result.verified } : {}),
      };
      allEffects.push(...this.record(resultEvent));
      if (effect.tool === "browser.snapshot" && executed.ok && executed.result?.data?.snapshotId) {
        allEffects.push(...this.record({ type: "observe", snapshot: String(executed.result.data.snapshotId) }));
      }
      if (effect.tool === "desktop.ui_tree" && executed.ok) {
        const app = executed.result?.data?.app;
        if (typeof app === "string" && app !== "") allEffects.push(...this.record({ type: "observe", snapshot: app }));
      }
    };

    for (const effect of proposeEffects) {
      if (effect.type === "execute" && effect.id === proposal.id) await runExecute(effect);
      else if (effect.type === "refuse") {
        status = "refused";
        output = effect.reason;
      } else if (effect.type === "stale") {
        status = "stale";
        output = "target is stale; take a fresh snapshot";
      } else if (effect.type === "reject") {
        status = "rejected";
        output = effect.reason;
      } else if (effect.type === "ask_approval") {
        const decision = await this.options.broker.request({
          id: effect.id,
          digest: effect.digest,
          readback: effect.readback,
          tier: effect.tier,
          needsKey: effect.needsKey,
          ...(this.options.taskId ? { taskId: this.options.taskId } : {}),
          createdAt: Date.now(),
        });
        const approvalEffects = this.record(decision.approved ? { type: "approve", digest: effect.digest, via: decision.via } : { type: "decline", digest: effect.digest });
        allEffects.push(...approvalEffects);
        if (!decision.approved) {
          status = "declined";
          output = "approval declined or timed out";
        }
        for (const approvalEffect of approvalEffects) {
          if (approvalEffect.type === "execute" && approvalEffect.id === proposal.id) await runExecute(approvalEffect);
          else if (approvalEffect.type === "reject") {
            status = "rejected";
            output = approvalEffect.reason;
          } else if (approvalEffect.type === "stale") {
            status = "stale";
            output = "target became stale while waiting for approval";
          }
        }
      }
    }

    return { proposal, digest, tier, status, ok, output, ...(finalResult ? { result: finalResult } : {}), effects: allEffects };
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.record({ type: "stop" });
    this.stopController.abort();
    await this.context.browser.close().catch(() => {});
  }

  async close(): Promise<void> {
    if (!this.stopped && this.options.signal?.aborted) await this.stop().catch(() => {});
    await this.context.close();
  }
}
