import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertWorkspace } from "../src/core/workspace.js";
import { desktopMousePositionTool, desktopScreenshotTool, MacDesktopDriver } from "../src/tools/desktop.js";
import { serializeMousePoints } from "../src/tools/desktop-driver.js";
import type { BrowserToolHost, ToolContext } from "../src/tools/types.js";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const browserStub: BrowserToolHost = {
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

function useDarwinPlatform(t: { after(fn: () => void): void }): void {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => {
    if (descriptor) Object.defineProperty(process, "platform", descriptor);
  });
}

function screenshotContext(workspace: string): ToolContext {
  return { workspace, browser: browserStub };
}

test("desktop.screenshot returns the frame as a base64 png image alongside the saved path", async (t) => {
  useDarwinPlatform(t);
  const root = mkdtempSync(path.join(tmpdir(), "butler-desktop-shot-"));
  try {
    const workspace = assertWorkspace(root);
    const png = Buffer.from(PNG_1X1_BASE64, "base64");
    t.mock.method(MacDesktopDriver.prototype, "screenshot", async (targetPath: string) => {
      writeFileSync(targetPath, png);
    });
    const result = await desktopScreenshotTool.execute({ path: "screenshots/shot.png" }, screenshotContext(workspace));
    assert.equal(result.image?.mediaType, "image/png");
    assert.equal(result.image?.data, PNG_1X1_BASE64);
    assert.equal(result.data?.path, path.join("screenshots", "shot.png"));
    assert.match(result.content, /^screenshot saved to screenshots[/\\]shot\.png$/);
    assert.equal(result.untrusted, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop.screenshot omits the image and notes the cap when the frame exceeds 4 MB", async (t) => {
  useDarwinPlatform(t);
  const root = mkdtempSync(path.join(tmpdir(), "butler-desktop-shot-big-"));
  try {
    const workspace = assertWorkspace(root);
    t.mock.method(MacDesktopDriver.prototype, "screenshot", async (targetPath: string) => {
      writeFileSync(targetPath, Buffer.alloc(4 * 1024 * 1024 + 1, 0x41));
    });
    const result = await desktopScreenshotTool.execute({ path: "shot.png" }, screenshotContext(workspace));
    assert.equal(result.image, undefined);
    assert.match(result.content, /frame exceeds 4 MB, image omitted/);
    assert.match(result.content, /^screenshot saved to shot\.png/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop.screenshot marks frames over 1.5 MB as large but still sends them", async (t) => {
  useDarwinPlatform(t);
  const root = mkdtempSync(path.join(tmpdir(), "butler-desktop-shot-mid-"));
  try {
    const workspace = assertWorkspace(root);
    t.mock.method(MacDesktopDriver.prototype, "screenshot", async (targetPath: string) => {
      writeFileSync(targetPath, Buffer.alloc(1_572_864 + 1, 0x42));
    });
    const result = await desktopScreenshotTool.execute({ path: "shot.png" }, screenshotContext(workspace));
    assert.equal(result.image?.mediaType, "image/png");
    assert.equal(result.image?.data.length, Math.ceil((1_572_864 + 1) / 3) * 4);
    assert.match(result.content, /\(large frame\)$/);
    assert.ok(statSync(path.join(workspace, "shot.png")).size > 1_572_864);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeNativeFixture(dir: string): { script: string; record: string } {
  const record = path.join(dir, "argv.log");
  const script = path.join(dir, "butler-native.sh");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> ${JSON.stringify(record)}`,
      'case "$1" in',
      `  position) printf '{"x":10,"y":20}\\n' ;;`,
      `  move|click|drag) printf '{"start":{"x":1,"y":2},"end":{"x":3,"y":4}}\\n' ;;`,
      `  *) printf '{}' ;;`,
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  return { script, record };
}

function captureStderr(t: { mock: { method(object: unknown, name: string, fn: unknown): void } }): string[] {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
}

test("desktop tools spawn the BUTLER_NATIVE binary with unchanged butler-ax arguments", async (t) => {
  useDarwinPlatform(t);
  const root = mkdtempSync(path.join(tmpdir(), "butler-native-ok-"));
  try {
    const workspace = assertWorkspace(root);
    const { script, record } = writeNativeFixture(root);
    process.env.BUTLER_NATIVE = script;
    t.after(() => {
      delete process.env.BUTLER_NATIVE;
    });
    const context = screenshotContext(workspace);
    const execContext = { workspace };

    const position = await desktopMousePositionTool.execute({}, context);
    assert.equal(position.content, "cursor at 10,20");

    const driver = new MacDesktopDriver();
    await driver.scroll(0, -3, execContext);
    const points = [
      { x: 5, y: 6 },
      { x: 70, y: 80 },
    ];
    const drag = await driver.mouseDrag(points, 120, execContext);
    assert.deepEqual(drag, { start: { x: 1, y: 2 }, end: { x: 3, y: 4 }, method: "drag" });

    const lines = readFileSync(record, "utf8").trim().split("\n");
    assert.deepEqual(lines, ["position", "scroll", "0", "-3", "drag", serializeMousePoints(points), "120"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BUTLER_NATIVE pointing at a missing path warns and falls back to butler-ax resolution", async (t) => {
  useDarwinPlatform(t);
  const root = mkdtempSync(path.join(tmpdir(), "butler-native-missing-"));
  try {
    const workspace = assertWorkspace(root);
    const stderr = captureStderr(t);
    process.env.BUTLER_NATIVE = "/nonexistent/butler-native";
    t.after(() => {
      delete process.env.BUTLER_NATIVE;
    });
    let result: { data?: { x?: unknown; y?: unknown } } | undefined;
    let failure: unknown;
    try {
      result = await desktopMousePositionTool.execute({}, screenshotContext(workspace));
    } catch (error) {
      failure = error;
    }
    if (result) {
      assert.equal(typeof result.data?.x, "number");
      assert.equal(typeof result.data?.y, "number");
    } else {
      assert.match(String(failure), /butler-ax/, "fallback must attempt butler-ax, not the native binary");
    }
    assert.ok(
      stderr.some((line) => line.includes("BUTLER_NATIVE") && line.includes("does not exist")),
      `expected a fallback warning, got: ${JSON.stringify(stderr)}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BUTLER_NATIVE with a relative path is rejected and never spawned", async (t) => {
  useDarwinPlatform(t);
  const root = mkdtempSync(path.join(tmpdir(), "butler-native-relative-"));
  try {
    const workspace = assertWorkspace(root);
    const { script, record } = writeNativeFixture(workspace);
    const stderr = captureStderr(t);
    process.env.BUTLER_NATIVE = path.relative(process.cwd(), script);
    t.after(() => {
      delete process.env.BUTLER_NATIVE;
    });
    let result: { data?: { x?: unknown } } | undefined;
    let failure: unknown;
    try {
      result = await desktopMousePositionTool.execute({}, screenshotContext(workspace));
    } catch (error) {
      failure = error;
    }
    if (result) assert.equal(typeof result.data?.x, "number");
    else assert.match(String(failure), /butler-ax/, "fallback must attempt butler-ax, not the native binary");
    assert.equal(existsSync(record), false);
    assert.ok(
      stderr.some((line) => line.includes("BUTLER_NATIVE") && line.includes("not an absolute path")),
      `expected a relative-path warning, got: ${JSON.stringify(stderr)}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
