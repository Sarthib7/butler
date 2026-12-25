import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AssistantResponse, ChatProvider, ChatRequest, ProviderToolCall } from "../src/providers/types.js";
import { OpenAiCompatibleProvider } from "../src/providers/openai.js";
import { ActionRunner } from "../src/runtime/actions.js";
import { AgentRunner } from "../src/runtime/agent.js";
import { ApprovalBroker } from "../src/runtime/approvals.js";
import { assertWorkspace } from "../src/core/workspace.js";

type FetchInput = Parameters<typeof fetch>[0];

async function withFetch<T>(impl: (input: FetchInput, init?: RequestInit) => Promise<Response>, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function writeCall(id: string, file: string): ProviderToolCall {
  return { id, name: "fs__write", args: { path: file, content: `content of ${file}` } };
}

/**
 * A serial-by-default OpenAI-compatible server: it proposes one tool call per
 * response unless the request explicitly enables parallel tool calls, in which
 * case it proposes every pending action at once. This is the local-server
 * behavior class behind the reported one-round-trip-per-action latency.
 */
test("N independent actions cost one batched model turn, not N round-trips", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-latency-batch-"));
  try {
    const workspace = assertWorkspace(root);
    const actions = new ActionRunner({ workspace, broker: new ApprovalBroker(), taskId: "latency-batch" });
    const pending = [writeCall("c1", "a.txt"), writeCall("c2", "b.txt"), writeCall("c3", "c.txt")];
    let chatCalls = 0;
    const provider = new OpenAiCompatibleProvider({ type: "openai-compatible", baseUrl: "http://local/v1", model: "m" });
    await withFetch(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      chatCalls += 1;
      const batch = body.parallel_tool_calls === true ? pending.splice(0, pending.length) : pending.splice(0, 1);
      const message = batch.length > 0
        ? {
            content: "",
            tool_calls: batch.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            })),
          }
        : { content: "done" };
      return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200 });
    }, async () => {
      const agent = new AgentRunner({ provider, model: "m", actionRunner: actions, taskId: "latency-batch" });
      const result = await agent.run("write three notes");
      assert.equal(result.status, "completed");
      assert.equal(result.finalText, "done");
      assert.equal(chatCalls, 2, "three independent actions must run in one batched model turn plus the final reply");
      assert.equal(result.telemetry.providerCalls, 2);
      assert.equal(result.actions.length, 3);
      for (const file of ["a.txt", "b.txt", "c.txt"]) {
        assert.ok(existsSync(path.join(workspace, file)), `${file} must be written`);
      }
    });
    await actions.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function batchProvider(): ChatProvider & { calls: number } {
  const provider: ChatProvider & { calls: number } = {
    kind: "fake",
    calls: 0,
    async chat(_request: ChatRequest): Promise<AssistantResponse> {
      provider.calls += 1;
      if (provider.calls === 1) {
        return {
          content: "",
          toolCalls: [
            writeCall("b1", "batch-a.txt"),
            { id: "b2", name: "bash__run", args: { command: "touch batch-t2.txt" } },
            { id: "b3", name: "bash__run", args: { command: "rm -f batch-missing.tmp" } },
          ],
        };
      }
      return { content: "done", toolCalls: [] };
    },
  };
  return provider;
}

test("a multi-action turn stays individually gated: auto mode releases only untainted T2, T3 still asks its own approval", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-latency-gate-auto-"));
  try {
    const asked: Array<{ tier: string; digest: string }> = [];
    const broker = new ApprovalBroker(async (req) => {
      asked.push({ tier: req.tier, digest: req.digest });
      return { approved: true, via: req.tier === "T3" ? "click" : "api" };
    });
    const actions = new ActionRunner({ workspace: root, broker, taskId: "latency-gate-auto" });
    const provider = batchProvider();
    const agent = new AgentRunner({ provider, model: "m", actionRunner: actions, taskId: "latency-gate-auto", auto: true });
    const result = await agent.run("write then echo then rm");
    await actions.close();
    assert.equal(result.status, "completed");
    assert.equal(provider.calls, 2, "the whole batch executes in one model turn");
    assert.equal(result.actions.length, 3);
    assert.deepEqual(result.actions.map((action) => action.status), ["executed", "executed", "executed"]);
    assert.equal(new Set(result.actions.map((action) => action.digest)).size, 3, "each action keeps its own proposal digest");
    assert.equal(asked.length, 1, "only the T3 action may ask approval in auto mode");
    assert.equal(asked[0]?.tier, "T3");
    assert.equal(asked[0]?.digest, result.actions[2]?.digest, "approval binds to that action's digest");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("without auto mode every gated action in the batch asks its own approval", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-latency-gate-manual-"));
  try {
    const asked: Array<{ tier: string; digest: string }> = [];
    const broker = new ApprovalBroker(async (req) => {
      asked.push({ tier: req.tier, digest: req.digest });
      return { approved: true, via: req.tier === "T3" ? "click" : "api" };
    });
    const actions = new ActionRunner({ workspace: root, broker, taskId: "latency-gate-manual" });
    const provider = batchProvider();
    const agent = new AgentRunner({ provider, model: "m", actionRunner: actions, taskId: "latency-gate-manual" });
    const result = await agent.run("write then echo then rm");
    await actions.close();
    assert.equal(result.status, "completed");
    assert.equal(provider.calls, 2, "approvals never add model round-trips");
    assert.deepEqual(result.actions.map((action) => action.status), ["executed", "executed", "executed"]);
    assert.equal(asked.length, 2, "T2 and T3 each ask separately");
    assert.deepEqual(asked.map((entry) => entry.tier), ["T2", "T3"]);
    assert.equal(asked[0]?.digest, result.actions[1]?.digest);
    assert.equal(asked[1]?.digest, result.actions[2]?.digest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stop halts the remaining actions of a batched turn", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-latency-stop-"));
  try {
    const workspace = assertWorkspace(root);
    const abort = new AbortController();
    const actions = new ActionRunner({ workspace, broker: new ApprovalBroker(), taskId: "latency-stop", signal: abort.signal });
    let calls = 0;
    const provider: ChatProvider = {
      kind: "fake",
      async chat() {
        calls += 1;
        if (calls === 1) {
          return { content: "", toolCalls: [writeCall("s1", "a.txt"), writeCall("s2", "b.txt"), writeCall("s3", "c.txt")] };
        }
        return { content: "done", toolCalls: [] };
      },
    };
    const executed: string[] = [];
    const agent = new AgentRunner({
      provider,
      model: "m",
      actionRunner: actions,
      taskId: "latency-stop",
      onAction: (action) => {
        executed.push(action.proposal.tool);
        if (executed.length === 1) abort.abort();
      },
    });
    const result = await agent.run("write three notes");
    await actions.close();
    assert.equal(calls, 1, "no further model turn after stop");
    assert.equal(result.status, "failed");
    assert.equal(result.finalText, "task stopped");
    assert.equal(executed.length, 1, "the remaining batched actions must not execute");
    assert.ok(existsSync(path.join(workspace, "a.txt")));
    assert.ok(!existsSync(path.join(workspace, "b.txt")));
    assert.ok(!existsSync(path.join(workspace, "c.txt")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
