import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChatProvider, ChatRequest, AssistantResponse } from "../src/providers/types.js";
import { ActionRunner } from "../src/runtime/actions.js";
import { AgentRunner } from "../src/runtime/agent.js";
import { ApprovalBroker } from "../src/runtime/approvals.js";
import { AuthorityStore } from "../src/runtime/authority.js";
import { assertWorkspace } from "../src/core/workspace.js";
import { readTranscript, replayTranscript } from "../src/core/transcript.js";

class FakeProvider implements ChatProvider {
  readonly kind = "fake";
  calls = 0;

  async chat(_request: ChatRequest): Promise<AssistantResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "",
        toolCalls: [{ id: "call1", name: "fs__write", args: { path: "note.txt", content: "hello from agent" } }],
      };
    }
    return { content: "done", toolCalls: [] };
  }
}

test("agent loop executes provider tool calls through the kernel and writes a replayable transcript", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-agent-"));
  try {
    const workspace = assertWorkspace(root);
    const transcriptPath = path.join(workspace, "transcript.jsonl");
    const broker = new ApprovalBroker();
    const actions = new ActionRunner({ workspace, broker, transcriptPath, taskId: "task-test" });
    const agent = new AgentRunner({ provider: new FakeProvider(), model: "fake", actionRunner: actions, taskId: "task-test" });
    const result = await agent.run("write a note");
    assert.equal(result.status, "completed");
    assert.equal(result.finalText, "done");
    assert.equal(readFileSync(path.join(workspace, "note.txt"), "utf8"), "hello from agent");
    const transcript = readTranscript(transcriptPath);
    const report = replayTranscript(transcript.header, transcript.entries);
    assert.ok(report.executed >= 1);
    await actions.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("authority-aware ActionRunner auto mode releases untainted T2 while keeping T3 gated", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-agent-authority-auto-"));
  try {
    let asked = 0;
    const broker = new ApprovalBroker(async (req) => {
      asked += 1;
      assert.equal(req.tier, "T3");
      return { approved: false, via: "api" };
    });
    const authority = new AuthorityStore(root);
    const runner = new ActionRunner({ workspace: root, broker, authority });
    let turn = 0;
    const provider: ChatProvider = {
      kind: "openai-compatible",
      async chat() {
        turn += 1;
        if (turn === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c1", name: "bash__run", args: { command: "echo authority-auto-ok" } }],
          };
        }
        if (turn === 2) {
          return {
            content: "",
            toolCalls: [{ id: "c2", name: "bash__run", args: { command: "rm -f nonexistent.tmp" } }],
          };
        }
        return { content: "Done.", toolCalls: [] };
      },
    };
    const agent = new AgentRunner({ provider, model: "test", actionRunner: runner, taskId: "authority-auto-test", auto: true });
    const result = await agent.run("run echo then rm");
    await runner.context.close();
    assert.equal(result.status, "completed");
    assert.equal(result.actions[0]?.status, "executed");
    assert.equal(result.actions[1]?.tier, "T3");
    assert.equal(result.actions[1]?.status, "declined");
    assert.equal(asked, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AgentRunner auto mode releases untainted T2 without approval while keeping T3 gated", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-agent-auto-"));
  try {
    let asked = 0;
    const broker = new ApprovalBroker(async (req) => {
      asked += 1;
      assert.equal(req.tier, "T3");
      return { approved: false, via: "api" };
    });
    const runner = new ActionRunner({ workspace: root, broker });
    let turn = 0;
    const provider: ChatProvider = {
      kind: "openai-compatible",
      async chat() {
        turn += 1;
        if (turn === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c1", name: "bash__run", args: { command: "echo auto-t2-ok" } }],
          };
        }
        if (turn === 2) {
          return {
            content: "",
            toolCalls: [{ id: "c2", name: "bash__run", args: { command: "rm -f nonexistent.tmp" } }],
          };
        }
        return { content: "Done.", toolCalls: [] };
      },
    };
    const agent = new AgentRunner({ provider, model: "test", actionRunner: runner, taskId: "auto-test", auto: true });
    const result = await agent.run("run echo then rm");
    await runner.context.close();
    assert.equal(result.status, "completed");
    assert.equal(result.actions[0]?.status, "executed");
    assert.equal(result.actions[1]?.tier, "T3");
    assert.equal(result.actions[1]?.status, "declined");
    assert.equal(asked, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
