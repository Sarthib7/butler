import test from "node:test";
import assert from "node:assert/strict";
import { selectDesktopDriver, type DesktopDriver } from "../src/tools/desktop-driver.js";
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

test("Windows driver parses cursor movement and UI Automation presses", async (t) => {
  const start = { x: -600, y: 1080 };
  const end = { x: -500, y: 920 };
  const motion = { start, end, method: "SendInput" };
  const press = { start, end, method: "UIAInvoke" };
  const runner = t.mock.fn<WindowsScriptRunner>(async ([command]) => JSON.stringify(
    command === "position" ? start : command === "press" ? press : motion,
  ));
  const driver = new WindowsDesktopDriver(runner);
  assert.deepEqual(await driver.mousePosition(context), start);
  assert.deepEqual(await driver.mouseMove(-500, 920, 150, context), motion);
  assert.deepEqual(await driver.mouseClick(-500, 920, 0, context), motion);
  assert.deepEqual(await driver.pressElement("@e42", 325, context), press);
  assert.deepEqual(runner.mock.calls.map((call) => call.arguments[0]), [
    ["position"],
    ["move", "-500", "920", "150"],
    ["click", "-500", "920", "0"],
    ["press", "@e42", "325"],
  ]);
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
