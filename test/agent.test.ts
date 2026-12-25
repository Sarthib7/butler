import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AssistantResponse, ChatMessage, ChatProvider, ChatRequest, ContentPart } from "../src/providers/types.js";
import { ActionRunner } from "../src/runtime/actions.js";
import { AgentRunner, capImageParts } from "../src/runtime/agent.js";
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

function frameMessage(id: string): ChatMessage {
  return {
    role: "tool",
    toolCallId: id,
    name: "desktop__screenshot",
    content: [
      { type: "text", text: `status: executed ${id}` },
      { type: "image", mediaType: "image/png", data: `ZnJhbWUt${id}` },
    ],
  };
}

function imageCount(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image").length : 0), 0);
}

test("capImageParts keeps the last three frames and replaces older ones with a text marker", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "take shots" },
    frameMessage("a"),
    { role: "assistant", content: "", toolCalls: [] },
    frameMessage("b"),
    frameMessage("c"),
    frameMessage("d"),
    frameMessage("e"),
  ];
  const capped = capImageParts(messages);
  assert.equal(imageCount(capped), 3);
  const toolContents = capped.filter((m) => m.role === "tool").map((m) => (m.content as ContentPart[])[1]);
  assert.deepEqual(toolContents[0], { type: "text", text: "[frame omitted]" });
  assert.deepEqual(toolContents[1], { type: "text", text: "[frame omitted]" });
  assert.deepEqual(toolContents[2], { type: "image", mediaType: "image/png", data: "ZnJhbWUtc" });
  assert.deepEqual(toolContents[4], { type: "image", mediaType: "image/png", data: "ZnJhbWUte" });
  // input is untouched
  assert.equal(imageCount(messages), 5);
});

test("capImageParts leaves short histories alone and honours a custom window", () => {
  const messages: ChatMessage[] = [frameMessage("a"), frameMessage("b")];
  assert.equal(capImageParts(messages), messages);
  const capped = capImageParts([...messages, frameMessage("c")], 2);
  const parts = capped.map((m) => (m.content as ContentPart[])[1]);
  assert.deepEqual(parts[0], { type: "text", text: "[frame omitted]" });
  assert.equal(parts[1]?.type, "image");
  assert.equal(parts[2]?.type, "image");
});

test("agent history carries tool result images as parts and the provider sees the capped window", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-agent-frames-"));
  try {
    const workspace = assertWorkspace(root);
    const broker = new ApprovalBroker();
    const shotTool = {
      name: "fake.shot",
      description: "Capture a frame",
      tier: "T0" as const,
      schema: { type: "object", additionalProperties: false, properties: {} },
      validate() {},
      readback: () => "Capture a frame",
      execute: async () => ({ content: "screenshot saved to shot.png", image: { mediaType: "image/png", data: "iVBORw0KGg==" } }),
    };
    const actions = new ActionRunner({ workspace, broker, taskId: "task-frames", extraTools: [shotTool] });
    const requests: ChatMessage[][] = [];
    let turn = 0;
    const provider: ChatProvider = {
      kind: "fake",
      async chat(request) {
        requests.push(request.messages);
        turn += 1;
        if (turn <= 4) return { content: "", toolCalls: [{ id: `shot${turn}`, name: "fake__shot", args: {} }] };
        return { content: "done", toolCalls: [] };
      },
    };
    const agent = new AgentRunner({ provider, model: "fake", actionRunner: actions, taskId: "task-frames", extraTools: [shotTool] });
    const result = await agent.run("capture five frames");
    assert.equal(result.status, "completed");
    // tool message after the first shot carries [text, image] parts
    const toolMsg = requests[1]?.find((m) => m.role === "tool");
    assert.ok(toolMsg && Array.isArray(toolMsg.content));
    const toolParts = (toolMsg as { content: ContentPart[] }).content;
    assert.match(String(toolParts[0]?.type === "text" ? toolParts[0].text : ""), /^status: executed/);
    assert.deepEqual(toolParts[1], { type: "image", mediaType: "image/png", data: "iVBORw0KGg==" });
    // the final provider call sees only the last 3 frames live; older ones marked omitted
    const lastReq = requests.at(-1) ?? [];
    const frameMsgs = lastReq.filter((m) => m.role === "tool");
    assert.equal(frameMsgs.length, 4);
    const kinds = frameMsgs.map((m) => (m.content as ContentPart[])[1]?.type);
    assert.deepEqual(kinds, ["text", "image", "image", "image"]);
    const omitted = (frameMsgs[0]?.content as ContentPart[])[1];
    assert.deepEqual(omitted, { type: "text", text: "[frame omitted]" });
    await actions.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
