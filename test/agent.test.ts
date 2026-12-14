import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChatProvider, ChatRequest, AssistantResponse } from "../src/providers/types.js";
import { ActionRunner } from "../src/runtime/actions.js";
import { AgentRunner } from "../src/runtime/agent.js";
import { ApprovalBroker } from "../src/runtime/approvals.js";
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
