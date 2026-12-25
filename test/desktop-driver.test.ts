import test from "node:test";
import assert from "node:assert/strict";
import { selectDesktopDriver, type DesktopDriver, type DesktopExecContext } from "../src/tools/desktop-driver.js";
import { MacDesktopDriver } from "../src/tools/desktop.js";
import { WindowsDesktopDriver, type WindowsScriptRunner } from "../src/tools/desktop-windows.js";

const context = { workspace: "C:\\workspace", signal: new AbortController().signal };

test("desktop driver selection uses the host platform and rejects Linux", () => {
  const win32 = new WindowsDesktopDriver();
  const darwin: DesktopDriver = Object.create(win32, { platform: { value: "darwin" } });
  const drivers = { darwin, win32 };
  assert.equal(selectDesktopDriver("darwin", drivers), darwin);
  assert.equal(selectDesktopDriver("win32", drivers), win32);
  assert.throws(() => selectDesktopDriver("linux", drivers), { message: "desktop tools require macOS or Windows" });
});

test("Windows driver forwards mutation commands as individual arguments with the original scope", async (t) => {
  const runner = t.mock.fn<WindowsScriptRunner>(async () => '{"ok":true}');
  const driver = new WindowsDesktopDriver(runner);
  await driver.openApp("Visual Studio Code", context);
  await driver.typeText("café 🚀", context);
  await driver.keyPress("tab", ["control", "shift"], context);
  await driver.keyPress("escape", [], context);
  await driver.scroll(160, -400, context);
  await driver.menuClick("File", "Save & Close", context);
  await driver.screenshot("C:\\workspace\\screen shot.png", context);

  assert.deepEqual(runner.mock.calls.map((call) => call.arguments[0]), [
    ["open", "Visual Studio Code"],
    ["type", "Y2Fmw6kg8J+agA=="],
    ["key", "tab", "control,shift"],
    ["key", "escape"],
    ["scroll", "160", "-400"],
    ["menu-press", "File", "Save & Close"],
    ["screenshot", "C:\\workspace\\screen shot.png"],
  ]);
  for (const { arguments: [, scope, timeoutMs] } of runner.mock.calls) {
    assert.equal(scope, context);
    assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0);
  }
});

test("Windows driver parses cursor movement actions", async (t) => {
  const start = { x: -600, y: 1080 };
  const end = { x: -500, y: 920 };
  const motion = { start, end, method: "SendInput" };
  const runner = t.mock.fn<WindowsScriptRunner>(async ([command]) => JSON.stringify(
    command === "position" ? start : motion,
  ));
  const driver = new WindowsDesktopDriver(runner);
  assert.deepEqual(await driver.mousePosition(context), start);
  assert.deepEqual(await driver.mouseMove(-500, 920, 150, context), motion);
  assert.deepEqual(await driver.mouseClick(-500, 920, 0, context), motion);
  assert.deepEqual(runner.mock.calls.map((call) => call.arguments[0]), [
    ["position"],
    ["move", "-500", "920", "150"],
    ["click", "-500", "920", "0"],
  ]);
});

test("Windows element presses require a fresh snapshot bound to the same task (V12)", async (t) => {
  const run = t.mock.fn<WindowsScriptRunner>(async (args) => {
    if (args[0] === "tree") {
      return JSON.stringify({
        app: "notepad",
        window: "Fixture",
        elements: [{ ref: "@e1", role: "Button", label: "Save", x: 10, y: 20, w: 5, h: 6 }],
      });
    }
    if (args[0] === "press") return '{"start":{"x":0,"y":0},"end":{"x":10,"y":20},"method":"UIAInvoke"}';
    return '{"ok":true}';
  });
  const driver = new WindowsDesktopDriver(run);
  const task = { workspace: "C:\\workspace" };
  const otherTask = { ...task };
  const stale = /stale element ref @e1: run desktop.ui_tree first/;
  await assert.rejects(driver.pressElement("@e1", 250, task), stale);
  assert.equal(run.mock.callCount(), 0);
  await driver.uiTree(5, task);
  await assert.rejects(driver.pressElement("@e1", 250, otherTask), stale);
  await driver.pressElement("@e1", 250, task);
  assert.deepEqual(run.mock.calls[1]?.arguments[0], ["press", "@e1", "250", "notepad", "Button", "Save"]);
  await assert.rejects(driver.pressElement("@e1", 250, task), stale);
  await driver.uiTree(5, task);
  await driver.menuClick("File", "New", task);
  await assert.rejects(driver.pressElement("@e1", 250, task), stale);
  await driver.uiTree(5, task);
  await driver.keyPress("enter", [], task);
  await assert.rejects(driver.pressElement("@e1", 250, task), stale);
});

test("Windows driver marshals a drag as one polyline argument", async (t) => {
  const start = { x: -600.25, y: 1080 };
  const end = { x: -500, y: 920 };
  const response = { start, end, method: "drag" };
  const runner = t.mock.fn<WindowsScriptRunner>(async () => JSON.stringify(response));
  const driver = new WindowsDesktopDriver(runner);
  assert.deepEqual(await driver.mouseDrag([start, { x: -505, y: 914.5 }, end], 400, context), response);
  assert.deepEqual(runner.mock.calls[0]?.arguments, [
    ["drag", "-600.25,1080;-505,914.5;-500,920", "400"], context, 10_000,
  ]);
});

test("Windows driver parses frontmost, tree, focus, and menu records", async (t) => {
  const app = "notepad";
  const tree = {
    app,
    window: "Notepad",
    elements: [{ ref: "@e1", role: "Edit", label: "Editor", x: 1, y: 2, w: 3, h: 4 }],
    visualFallback: { needed: true, reason: "sparse_uia_tree" },
  };
  const focused = { app, role: "Edit", label: "Editor", value: "Café" };
  const menus = { app, items: [{ menu: "File", title: "Save" }] };
  const responses: Record<string, unknown> = { frontmost: { app }, tree, focused, menus };
  const runner = t.mock.fn<WindowsScriptRunner>(async ([command]) => JSON.stringify(responses[command ?? ""]));
  const driver = new WindowsDesktopDriver(runner);
  assert.equal(await driver.frontmostApp(context), app);
  assert.deepEqual(await driver.uiTree(25, context), tree);
  assert.deepEqual(await driver.focusedElement(context), focused);
  assert.deepEqual(await driver.menuBar(60, context), menus);
  assert.deepEqual(runner.mock.calls.map((call) => call.arguments[0]), [
    ["frontmost"], ["tree", "25"], ["focused"], ["menus", "60"],
  ]);
});

test("macOS open_app runs ensure-window and returns only a verified window", async () => {
  const opened: string[] = [];
  const axCalls: string[][] = [];
  const driver = new MacDesktopDriver(
    {
      available: () => true,
      run: async (args) => {
        axCalls.push(args);
        return JSON.stringify({ app: "Notes", window: "Notes", method: "existing" });
      },
    },
    async (name) => { opened.push(name); },
  );
  const macContext: DesktopExecContext = { workspace: "/tmp/workspace" };
  const result = await driver.openApp("Notes", macContext);
  assert.deepEqual(result, { app: "Notes", window: "Notes" });
  assert.deepEqual(opened, ["Notes"]);
  assert.deepEqual(axCalls, [["ensure-window", "Notes"]]);
});

test("macOS open_app fails honestly when no visible window is verified", async () => {
  const macContext: DesktopExecContext = { workspace: "/tmp/workspace" };
  let opens = 0;
  const noWindow = new MacDesktopDriver(
    {
      available: () => true,
      run: async () => { throw new Error("no visible window for Notes"); },
    },
    async () => { opens += 1; },
  );
  await assert.rejects(noWindow.openApp("Notes", macContext), /opened Notes but no visible window: no visible window for Notes/);
  assert.equal(opens, 1);

  const missingHelper = new MacDesktopDriver(
    { available: () => false, run: async () => "{}" },
    async () => {},
  );
  await assert.rejects(missingHelper.openApp("Notes", macContext), /butler-ax is not built/);

  const badJson = new MacDesktopDriver(
    { available: () => true, run: async () => "not json" },
    async () => {},
  );
  await assert.rejects(badJson.openApp("Notes", macContext), /invalid JSON/);

  const invalidShape = new MacDesktopDriver(
    { available: () => true, run: async () => JSON.stringify({ app: "Notes" }) },
    async () => {},
  );
  await assert.rejects(invalidShape.openApp("Notes", macContext), /invalid result/);
});

test("macOS open_app resolves app aliases before launch and verification", async () => {
  const opened: string[] = [];
  const axCalls: string[][] = [];
  const driver = new MacDesktopDriver(
    {
      available: () => true,
      run: async (args) => {
        axCalls.push(args);
        return JSON.stringify({ app: "Brave Browser", window: "New Tab" });
      },
    },
    async (name) => { opened.push(name); },
  );
  const result = await driver.openApp("Brave", { workspace: "/tmp/workspace" });
  assert.deepEqual(result, { app: "Brave Browser", window: "New Tab" });
  assert.deepEqual(opened, ["Brave Browser"]);
  assert.deepEqual(axCalls, [["ensure-window", "Brave Browser"]]);
});

test("Windows driver rejects invalid JSON, malformed output, and failed actions", async () => {
  const responses: Record<string, string> = {
    frontmost: "not JSON",
    position: '{"x":"-12","y":32}',
    move: '{"start":{"x":0,"y":0},"end":null}',
    tree: '{"app":"Notepad","window":"","elements":{}}',
    menus: '{"app":"Notepad","items":[{"menu":"File"}]}',
    click: '{"start":{"x":0,"y":0},"end":{"x":1,"y":2},"method":false}',
    open: '{"ok":false}',
  };
  const driver = new WindowsDesktopDriver(async ([command]) => responses[command ?? ""] ?? "");
  await assert.rejects(driver.frontmostApp(context), SyntaxError);
  await assert.rejects(driver.mousePosition(context), /invalid position/);
  await assert.rejects(driver.mouseMove(1, 2, 0, context), /invalid end/);
  await assert.rejects(driver.uiTree(10, context), /invalid elements/);
  await assert.rejects(driver.menuBar(10, context), /invalid title/);
  await assert.rejects(driver.mouseClick(1, 2, 0, context), /invalid method/);
  await assert.rejects(driver.openApp("Notepad", context), /open did not succeed/);

  const error = new Error("Windows helper was stopped");
  const stopped = new WindowsDesktopDriver(async () => { throw error; });
  await assert.rejects(stopped.focusedElement(context), (actual) => actual === error);
});
