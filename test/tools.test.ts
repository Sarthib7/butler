import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "../src/core/canonical.js";
import { assertWorkspace } from "../src/core/workspace.js";
import { bashTool } from "../src/tools/bash.js";
import { desktopFocusedElementTool, desktopMouseClickTool, desktopMouseDragTool, desktopMouseMoveTool, desktopKeyPressTool, desktopMenuBarTool, desktopMenuClickTool, desktopMousePositionTool, desktopPressElementTool, desktopScrollTool, desktopTypeTextTool, desktopUiTreeTool, MacDesktopDriver, resolveMacAppName } from "../src/tools/desktop.js";
import { browserScreenshotTool, ELEMENT_HELPERS } from "../src/tools/browser.js";
import { toolsByName, validateToolArgs } from "../src/tools/registry.js";
import { fsListTool, fsReadTool, fsWriteTool } from "../src/tools/files.js";
import { runProcess } from "../src/tools/process.js";
import type { BrowserToolHost, ToolContext } from "../src/tools/types.js";

function browserStub(): BrowserToolHost {
  return {
    snapshot: async () => ({}),
    navigate: async () => ({}),
    click: async () => ({}),
    fill: async () => ({}),
    press: async () => ({}),
    screenshot: async () => ({}),
    evaluate: async () => ({}),
    lookup: () => undefined,
    currentSnapshotId: () => undefined,
    close: async () => {},
  };
}

function context(workspace: string, signal?: AbortSignal): ToolContext {
  return { workspace, browser: browserStub(), ...(signal ? { signal } : {}) };
}

test("fs.write creates a file atomically and fs.read reads it back", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const ctx = context(workspace);
    const write = await fsWriteTool.execute({ path: "a/b.txt", content: "hello" }, ctx);
    assert.equal(write.verified, true);
    assert.equal(readFileSync(path.join(workspace, "a", "b.txt"), "utf8"), "hello");
    const read = await fsReadTool.execute({ path: "a/b.txt" }, ctx);
    assert.equal(read.content, "hello");
    const list = await fsListTool.execute({ path: "a", recursive: false }, ctx);
    assert.match(list.content, /b\.txt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fs.write refuses overwrite unless overwrite is true", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const ctx = context(workspace);
    await fsWriteTool.execute({ path: "x.txt", content: "one" }, ctx);
    await assert.rejects(() => fsWriteTool.execute({ path: "x.txt", content: "two" }, ctx), /overwrite:true/);
    await fsWriteTool.execute({ path: "x.txt", content: "two", overwrite: true }, ctx);
    assert.equal(readFileSync(path.join(workspace, "x.txt"), "utf8"), "two");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash.run executes bounded shell commands in the workspace", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const result = await bashTool.execute({ command: "printf hello" } as JsonObject, context(workspace));
    assert.match(result.content, /exit 0/);
    assert.match(result.content, /hello/);
    assert.equal(result.untrusted, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash.run times out long-running commands", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const result = await bashTool.execute({ command: "sleep 5", timeoutMs: 150 } as JsonObject, context(workspace));
    assert.equal(result.data?.killed, "timeout");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("bash.run stops when the task abort signal fires", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  const abort = new AbortController();
  try {
    const workspace = assertWorkspace(root);
    const running = bashTool.execute({ command: "sleep 5", timeoutMs: 10_000 } as JsonObject, context(workspace, abort.signal));
    setTimeout(() => abort.abort(), 50);
    const result = await running;
    assert.equal(result.data?.killed, "cancel");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop.type_text validation rejects carriage returns", () => {
  assert.throws(() => desktopTypeTextTool.validate({ text: "one\rtwo" }), /does not accept newlines/);
});

test("desktop mouse validation accepts multi-display coordinates and rejects bad input", () => {
  assert.equal(toolsByName.get("desktop.mouse_position"), desktopMousePositionTool);
  assert.equal(toolsByName.get("desktop.mouse_move"), desktopMouseMoveTool);
  assert.equal(toolsByName.get("desktop.mouse_click"), desktopMouseClickTool);
  validateToolArgs(desktopMousePositionTool, {});
  assert.throws(() => validateToolArgs(desktopMousePositionTool, { x: 1 }), /unknown argument/);
  desktopMouseMoveTool.validate({ x: -1920, y: 1079, durationMs: 250 });
  desktopMouseClickTool.validate({ x: 0, y: 0 });
  assert.throws(() => desktopMouseMoveTool.validate({ x: Number.NaN, y: 10 }), /finite screen coordinate/);
  assert.throws(() => desktopMouseMoveTool.validate({ x: 100001, y: 10 }), /finite screen coordinate/);
  assert.throws(() => desktopMouseClickTool.validate({ x: 10, y: 10, durationMs: 5001 }), /durationMs/);
  assert.throws(() => desktopMouseClickTool.validate({ x: 10, y: 10, durationMs: 1.5 }), /durationMs/);
});

test("desktop.ui_tree is registered and validates maxElements", () => {
  assert.equal(toolsByName.get("desktop.ui_tree"), desktopUiTreeTool);
  assert.equal(desktopUiTreeTool.tier, "T0");
  validateToolArgs(desktopUiTreeTool, {});
  validateToolArgs(desktopUiTreeTool, { maxElements: 25 });
  assert.throws(() => desktopUiTreeTool.validate({ maxElements: 2 }), /maxElements/);
  assert.throws(() => desktopUiTreeTool.validate({ maxElements: 100 }), /maxElements/);
});

test("desktop.mouse_drag is T2 and validates bounded polylines", () => {
  assert.equal(toolsByName.get("desktop.mouse_drag"), desktopMouseDragTool);
  assert.equal(desktopMouseDragTool.tier, "T2");
  const points = [{ x: -1920, y: 10.5 }, { x: 1, y: 2 }, { x: 0, y: 20 }];
  validateToolArgs(desktopMouseDragTool, { points });
  validateToolArgs(desktopMouseDragTool, { points: Array(64).fill(points[0]), durationMs: 5000 });
  assert.equal(desktopMouseDragTool.readback({ points }, context(process.cwd())),
    "Drag cursor across 3 points from (-1920, 10.5) to (0, 20)");
  for (const invalid of [[], points.slice(0, 1), Array(65).fill(points[0])]) {
    assert.throws(() => validateToolArgs(desktopMouseDragTool, { points: invalid }), /2 to 64/);
  }
  for (const invalid of [NaN, Infinity, -100001]) {
    assert.throws(() => validateToolArgs(desktopMouseDragTool, { points: [points[0]!, { x: invalid, y: 0 }] }), /finite screen coordinate/);
  }
  assert.throws(() => validateToolArgs(desktopMouseDragTool, { points: [points[0]!, { x: 0, y: 1, z: 1 }] }), /x and y/);
  for (const durationMs of [-1, 5001, 1.5, "400"]) {
    assert.throws(() => validateToolArgs(desktopMouseDragTool, { points, durationMs }), /durationMs/);
  }
});

test("drag subprocess cancellation leaves time to release the mouse button", async () => {
  const controller = new AbortController();
  const script = "process.stdin.resume(); process.stdin.on('end', () => console.log('released'));";
  const result = runProcess([process.execPath, "-e", script], {
    cwd: process.cwd(), env: process.env, timeoutMs: 5000, signal: controller.signal, cancelViaStdin: true,
  });
  controller.abort();
  const actual = await result;
  assert.equal(actual.killed, "cancel");
  assert.equal(actual.exitCode, 0);
  assert.equal(actual.stdout.trim(), "released");
});

test("butler-ax v2 tools register and validate refs, menus, and modifier shortcuts", () => {
  assert.equal(toolsByName.get("desktop.press_element"), desktopPressElementTool);
  assert.equal(toolsByName.get("desktop.menu_bar"), desktopMenuBarTool);
  assert.equal(toolsByName.get("desktop.menu_click"), desktopMenuClickTool);
  assert.equal(desktopMenuBarTool.tier, "T0");
  assert.equal(desktopPressElementTool.tier, "T2");
  assert.equal(desktopMenuClickTool.tier, "T2");

  validateToolArgs(desktopPressElementTool, { ref: "@e1", durationMs: 150 });
  assert.throws(() => desktopPressElementTool.validate({ ref: "e1" }), /@e1/);
  assert.throws(() => desktopPressElementTool.validate({ ref: "@e0" }), /@e1/);

  validateToolArgs(desktopMenuBarTool, { maxItems: 50 });
  assert.throws(() => desktopMenuBarTool.validate({ maxItems: 5 }), /maxItems/);

  validateToolArgs(desktopMenuClickTool, { menu: "File", item: "New tab" });
  validateToolArgs(desktopKeyPressTool, { key: "t", modifiers: ["command"] });
  assert.throws(() => desktopKeyPressTool.validate({ key: "t", modifiers: ["super"] }), /unsupported modifier/);
});

test("desktop.scroll is T1 and accepts only bounded nonzero integer scroll deltas", async () => {
  assert.equal(toolsByName.get("desktop.scroll"), desktopScrollTool);
  assert.equal(desktopScrollTool.tier, "T1");
  validateToolArgs(desktopScrollTool, { dy: -400 });
  validateToolArgs(desktopScrollTool, { dx: -2000, dy: 2000 });
  assert.throws(() => validateToolArgs(desktopScrollTool, {}), /nonzero/);
  assert.throws(() => validateToolArgs(desktopScrollTool, { dx: 0, dy: 0 }), /nonzero/);
  assert.throws(() => validateToolArgs(desktopScrollTool, { dy: 5000 }), /dy must be an integer/);
  assert.throws(() => validateToolArgs(desktopScrollTool, { dx: 1.5 }), /dx must be an integer/);
  assert.throws(() => validateToolArgs(desktopScrollTool, { dx: null }), /dx must be a finite number/);
  assert.throws(() => validateToolArgs(desktopScrollTool, { dy: -400, extra: 1 }), /unknown argument/);
  assert.match(await desktopScrollTool.readback({ dy: -400 }, context(process.cwd())), /down \(0, -400\)/);
});

test("macOS app aliases resolve to their application names", () => {
  assert.equal(resolveMacAppName("Brave"), "Brave Browser");
  assert.equal(resolveMacAppName(" chrome "), "Google Chrome");
  assert.equal(resolveMacAppName("VSCode"), "Visual Studio Code");
  assert.equal(resolveMacAppName("VS Code"), "Visual Studio Code");
  assert.equal(resolveMacAppName("Safari"), "Safari");
  assert.equal(resolveMacAppName("constructor"), "constructor");
});

test("macOS element presses require a fresh snapshot from the same task", async (t) => {
  const run = t.mock.fn(async (args: string[]) => args[0] === "tree" ? JSON.stringify({
    app: "Notes", window: "Fixture", elements: [{ ref: "@e1", role: "Button", label: "Save", x: 10, y: 20, w: 5, h: 6 }],
  }) : '{"start":{"x":0,"y":0},"end":{"x":10,"y":20},"method":"AXPress"}');
  const driver = new MacDesktopDriver({ available: () => true, run });
  const task = { workspace: process.cwd() };
  const otherTask = { ...task };
  const stale = /stale element ref @e1: run desktop.ui_tree first/;
  await assert.rejects(driver.pressElement("@e1", 250, task), stale);
  assert.equal(run.mock.callCount(), 0);
  await driver.uiTree(5, task);
  await assert.rejects(driver.pressElement("@e1", 250, otherTask), stale);
  await driver.pressElement("@e1", 250, task);
  assert.deepEqual(run.mock.calls[1]?.arguments[0], ["press", "@e1", "250", "Notes", "Button", "Save"]);
  await assert.rejects(driver.pressElement("@e1", 250, task), stale);
  await driver.uiTree(5, task);
  await driver.menuClick("File", "New", task);
  await assert.rejects(driver.pressElement("@e1", 250, task), stale);
  assert.equal(run.mock.callCount(), 4);
  await driver.uiTree(5, task);
  await driver.mouseDrag([{ x: 0, y: 0 }, { x: 10, y: 20 }], 400, task);
  assert.deepEqual(run.mock.calls[5]?.arguments[0], ["drag", "0,0;10,20", "400"]);
  await assert.rejects(driver.pressElement("@e1", 250, task), stale);
});

test("desktop.focused_element is T0 and takes no arguments", () => {
  assert.equal(toolsByName.get("desktop.focused_element"), desktopFocusedElementTool);
  assert.equal(desktopFocusedElementTool.tier, "T0");
  validateToolArgs(desktopFocusedElementTool, {});
  assert.throws(() => validateToolArgs(desktopFocusedElementTool, { app: "Finder" }), /unknown argument/);
});

test("fs.read reads only up to maxBytes and reports total size and truncation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "butler-fs-read-cap-"));
  try {
    const context: ToolContext = { workspace: assertWorkspace(dir), browser: browserStub() };
    const payload = "A".repeat(4096) + "B".repeat(4096);
    await fsWriteTool.execute({ path: "large.txt", content: payload }, context);
    const result = await fsReadTool.execute({ path: "large.txt", maxBytes: 128 }, context);
    assert.equal(result.content, "A".repeat(128));
    assert.equal(result.data?.bytes, 8192);
    assert.equal(result.data?.truncated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stubElement(tagName: string, attributes: Record<string, string>): unknown {
  return { tagName, getAttribute: (name: string) => attributes[name.toLowerCase()] ?? null };
}

test("page-supplied role cannot mask credential fields (V7)", () => {
  const butlerRoleFor = new Function(`${ELEMENT_HELPERS}\nreturn butlerRoleFor;`)() as (el: unknown) => string;
  assert.equal(butlerRoleFor(stubElement("INPUT", { type: "password", role: "textbox", "aria-label": "Search" })), "password");
  assert.equal(butlerRoleFor(stubElement("INPUT", { type: "text", autocomplete: "current-password", role: "textbox" })), "password");
  assert.equal(butlerRoleFor(stubElement("INPUT", { autocomplete: "one-time-code", role: "combobox" })), "password");
  assert.equal(butlerRoleFor(stubElement("INPUT", { autocomplete: "cc-csc" })), "password");
  assert.equal(butlerRoleFor(stubElement("TEXTAREA", { autocomplete: "new-password", role: "textbox" })), "password");
  assert.equal(butlerRoleFor(stubElement("INPUT", { type: "text", role: "textbox" })), "textbox");
  assert.equal(butlerRoleFor(stubElement("INPUT", { type: "text" })), "textbox");
  assert.equal(butlerRoleFor(stubElement("INPUT", { role: "switch" })), "switch");
  assert.equal(butlerRoleFor(stubElement("BUTTON", {})), "button");
  assert.equal(butlerRoleFor(stubElement("A", {})), "link");
});

test("browser.screenshot is T2, guards overwrites, and refuses runtime state (V6)", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-screenshot-"));
  try {
    const workspace = assertWorkspace(root);
    let calls = 0;
    const ctx: ToolContext = {
      workspace,
      browser: {
        ...browserStub(),
        screenshot: async (relativePath?: string) => {
          calls += 1;
          return { path: relativePath ?? "screenshots/x.png", bytes: 3 };
        },
      },
    };
    assert.equal(browserScreenshotTool.tier, "T2");
    validateToolArgs(browserScreenshotTool, {});
    validateToolArgs(browserScreenshotTool, { path: "shots/a.png", overwrite: true });
    assert.throws(() => browserScreenshotTool.validate({ path: "a.png", overwrite: "yes" }), /overwrite must be boolean/);
    const stateRisk = await browserScreenshotTool.risk!({ path: ".butler/browser-profile/shot.png" }, ctx);
    assert.equal(stateRisk.tier, "T3");
    assert.match(stateRisk.refusal ?? "", /runtime state/);
    await assert.rejects(() => browserScreenshotTool.execute({ path: ".butler/browser-profile/shot.png" }, ctx), /runtime state/);
    writeFileSync(path.join(workspace, "kernel.ts"), "source");
    const existingRisk = await browserScreenshotTool.risk!({ path: "kernel.ts" }, ctx);
    assert.equal(existingRisk.tier, "T2");
    assert.equal(existingRisk.refusal, undefined);
    await assert.rejects(() => browserScreenshotTool.execute({ path: "kernel.ts" }, ctx), /overwrite:true/);
    assert.equal(calls, 0);
    assert.equal(readFileSync(path.join(workspace, "kernel.ts"), "utf8"), "source");
    await browserScreenshotTool.execute({ path: "kernel.ts", overwrite: true }, ctx);
    assert.equal(calls, 1);
    const freshRisk = await browserScreenshotTool.risk!({ path: "shots/new.png" }, ctx);
    assert.equal(freshRisk.tier, "T2");
    assert.equal(freshRisk.refusal, undefined);
    const defaultRisk = await browserScreenshotTool.risk!({}, ctx);
    assert.equal(defaultRisk.tier, "T2");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fs.read and fs.list refuse Butler runtime state (V16)", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-state-read-"));
  try {
    const workspace = assertWorkspace(root);
    const ctx = context(workspace);
    mkdirSync(path.join(workspace, ".butler", "transcripts"), { recursive: true });
    writeFileSync(path.join(workspace, ".butler", "transcripts", "t.jsonl"), "session cookie bytes");
    writeFileSync(path.join(workspace, "notes.txt"), "ok");
    const readRisk = await fsReadTool.risk!({ path: ".butler/transcripts/t.jsonl" }, ctx);
    assert.equal(readRisk.tier, "T3");
    assert.match(readRisk.refusal ?? "", /runtime state/);
    await assert.rejects(() => fsReadTool.execute({ path: ".butler/transcripts/t.jsonl" }, ctx), /runtime state/);
    const listRisk = await fsListTool.risk!({ path: ".butler" }, ctx);
    assert.equal(listRisk.tier, "T3");
    assert.match(listRisk.refusal ?? "", /runtime state/);
    await assert.rejects(() => fsListTool.execute({ path: ".butler", recursive: true }, ctx), /runtime state/);
    const plainRisk = await fsReadTool.risk!({ path: "notes.txt" }, ctx);
    assert.equal(plainRisk.tier, "T0");
    assert.equal(plainRisk.refusal, undefined);
    const recursive = await fsListTool.execute({ recursive: true }, ctx);
    assert.match(recursive.content, /notes\.txt/);
    assert.doesNotMatch(recursive.content, /\.butler/);
    assert.equal((await fsReadTool.execute({ path: "notes.txt" }, ctx)).content, "ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fs.write grades control-file writes T3, before they exist and after (V17)", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-control-write-"));
  try {
    const workspace = assertWorkspace(root);
    const ctx = context(workspace);
    for (const target of ["butler.config.json", ".git", ".git/config", ".git/hooks/pre-commit", "vendor/lib/.git/config", "sub/butler.config.json"]) {
      const risk = await fsWriteTool.risk!({ path: target, content: "{}" }, ctx);
      assert.equal(risk.tier, "T3", target);
      assert.equal(risk.refusal, undefined, target);
    }
    writeFileSync(path.join(workspace, "butler.config.json"), "{}");
    assert.equal((await fsWriteTool.risk!({ path: "butler.config.json", content: "{}" }, ctx)).tier, "T3");
    assert.equal((await fsWriteTool.risk!({ path: "notes/new.md", content: "x" }, ctx)).tier, "T1");
    writeFileSync(path.join(workspace, "existing.md"), "old");
    assert.equal((await fsWriteTool.risk!({ path: "existing.md", content: "x" }, ctx)).tier, "T2");
    const state = await fsWriteTool.risk!({ path: ".butler/authority.json", content: "x" }, ctx);
    assert.equal(state.tier, "T3");
    assert.match(state.refusal ?? "", /runtime state/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
