import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "../src/core/canonical.js";
import { readTranscript, replayTranscript } from "../src/core/transcript.js";
import type { ChatProvider } from "../src/providers/types.js";
import { ActionRunner } from "../src/runtime/actions.js";
import { AgentRunner } from "../src/runtime/agent.js";
import { ApprovalBroker, type ApprovalRequest } from "../src/runtime/approvals.js";
import { matchInstantCommand } from "../src/runtime/instant.js";
import { desktopKeyPressTool, desktopOpenAppTool } from "../src/tools/desktop.js";

test("instant app commands preserve the app name and strip polite prefixes", () => {
  for (const prompt of ["open Visual Studio Code", "launch Visual Studio Code", "   Hey Butler   please could you Butler can you open Visual Studio Code!?   "]) {
    assert.deepEqual(matchInstantCommand(prompt), {
      tool: "desktop.open_app", args: { name: "Visual Studio Code" }, summary: "Opened Visual Studio Code.",
    }, prompt);
  }
});

test("instant commands match only the latest request in a HUD conversation", () => {
  const prefix = "Conversation so far:\nUser: hi\nButler: hello\n\nLatest user request:\n";
  assert.deepEqual(matchInstantCommand(`${prefix}open Notes`), {
    tool: "desktop.open_app", args: { name: "Notes" }, summary: "Opened Notes.",
  });
  assert.equal(matchInstantCommand(`${prefix}open Notes and write hello`), undefined);
  assert.equal(matchInstantCommand(`${prefix}open Notes\nclose window`), undefined);
  assert.deepEqual(matchInstantCommand(`${prefix}old request\n\nLatest user request:\nnew tab`, "win32")?.args, {
    key: "t", modifiers: ["control"],
  });
});

test("instant shortcuts match exact window, tab, and key commands", () => {
  const shortcuts = [
    ["close window", "w", ["command"], "Closed window."],
    ["close this tab", "w", ["command"], "Closed window."],
    ["Close the window.", "w", ["command"], "Closed window."],
    ["open a new tab", "t", ["command"], "Opened new tab."],
    ["open new tab", "t", ["command"], "Opened new tab."],
    ["new tab", "t", ["command"], "Opened new tab."],
    ["open a new window", "n", ["command"], "Opened new window."],
    ["open new window", "n", ["command"], "Opened new window."],
    ["a new window", "n", ["command"], "Opened new window."],
    ["next tab", "tab", ["control"], "Switched to next tab."],
    ["previous tab", "tab", ["control", "shift"], "Switched to previous tab."],
    ["prev tab", "tab", ["control", "shift"], "Switched to previous tab."],
    ["press Enter", "enter", undefined, "Pressed enter."],
    ["press escape", "escape", undefined, "Pressed escape."],
    ["press tab", "tab", undefined, "Pressed tab."],
  ] as const;
  for (const [prompt, key, modifiers, summary] of shortcuts) {
    assert.deepEqual(matchInstantCommand(prompt, "darwin"), {
      tool: "desktop.key_press", args: modifiers ? { key, modifiers } : { key }, summary,
    }, prompt);
  }
});

test("instant window and tab shortcuts use the platform modifier", () => {
  for (const [prompt, key] of [["close window", "w"], ["new tab", "t"], ["new window", "n"]] as const) {
    assert.deepEqual(matchInstantCommand(prompt, "win32")?.args, { key, modifiers: ["control"] });
    assert.deepEqual(matchInstantCommand(prompt, "darwin")?.args, { key, modifiers: ["command"] });
  }
});

test("instant scroll commands select the correct axis, direction, and magnitude", () => {
  for (const [prompt, dx, dy, summary] of [
    ["scroll down", 0, -400, "Scrolled down."],
    ["scroll up a little", 0, 160, "Scrolled up."],
    ["scroll left a lot", 900, 0, "Scrolled left."],
    ["Scroll Right A LOT!", -900, 0, "Scrolled right."],
  ] as const) {
    assert.deepEqual(matchInstantCommand(prompt), { tool: "desktop.scroll", args: { dx, dy }, summary }, prompt);
  }
});

test("instant commands reject compound prompts and generic app targets", () => {
  for (const prompt of [
    "open Notes and write hello", "open Notes   THEN write hello", "open Notes; close window", "open Notes, please",
    "open Notes\nclose window", "open Notes\nwrite hello", "open the file", "open a document", "launch my app",
    "open /Applications/Notes.app", "open https://example.com", "scroll down 100", "press space", "look at Notes",
    ...["a", "an", "the", "it", "this", "that", "new", "file", "window", "tab", "link", "page"].map((target) => `open ${target}`),
  ]) {
    assert.equal(matchInstantCommand(prompt), undefined, prompt);
  }
});

test("instant close requests kernel approval without calling the provider or pressing a key", async (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "butler-instant-"));
  const transcriptPath = path.join(workspace, "transcript.jsonl");
  const approvals: ApprovalRequest[] = [];
  const broker = new ApprovalBroker(async (request) => {
    approvals.push(request);
    return { approved: false, via: "api" };
  });
  const runner = new ActionRunner({ workspace, broker, transcriptPath });
  t.after(async () => {
    await runner.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const chat = t.mock.fn(async () => { throw new Error("provider should not be called"); });
  const provider: ChatProvider = { kind: "test", chat };
  const keyPress = t.mock.method(desktopKeyPressTool, "execute", async () => {
    throw new Error("key press should not be called");
  });
  const onAction = t.mock.fn();
  const agent = new AgentRunner({ provider, model: "test", actionRunner: runner, taskId: "instant-close", auto: false, onAction });

  const result = await agent.run("close window");

  assert.equal(chat.mock.callCount(), 0);
  assert.equal(keyPress.mock.callCount(), 0);
  assert.equal(result.status, "failed");
  assert.equal(result.finalText, "approval declined or timed out");
  assert.equal(result.actions.length, 1);
  const [action] = result.actions;
  assert.equal(action?.proposal.tool, "desktop.key_press");
  assert.equal(action?.status, "declined");
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]?.tier, "T2");
  assert.equal(approvals[0]?.digest, action?.digest);
  assert.equal(onAction.mock.callCount(), 1);
  assert.equal(result.steps, 1);
  assert.equal(result.transcriptPath, transcriptPath);
  const transcript = readTranscript(transcriptPath);
  assert.equal(transcript.entries.at(-1)?.event.type, "task_end");
  const replay = replayTranscript(transcript.header, transcript.entries);
  assert.equal(replay.approvalsAsked, 1);
  assert.equal(replay.executed, 0);
});

test("a HUD follow-up instant app command uses validated tool args and skips the provider", async (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "butler-instant-"));
  const runner = new ActionRunner({ workspace, broker: new ApprovalBroker() });
  t.after(async () => {
    await runner.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const chat = t.mock.fn(async () => { throw new Error("provider should not be called"); });
  const provider: ChatProvider = { kind: "test", chat };
  const openApp = t.mock.method(desktopOpenAppTool, "execute", async (_args: JsonObject) => ({ content: "opened Notes" }));
  const agent = new AgentRunner({ provider, model: "test", actionRunner: runner, taskId: "instant-open" });

  const result = await agent.run("Conversation so far:\nUser: hi\nButler: hello\n\nLatest user request:\nopen Notes");

  assert.equal(chat.mock.callCount(), 0);
  assert.equal(openApp.mock.callCount(), 1);
  assert.deepEqual(openApp.mock.calls[0]?.arguments[0], { name: "Notes" });
  assert.equal(result.actions[0]?.status, "executed");
  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "Opened Notes.");
});
