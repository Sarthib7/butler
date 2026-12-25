import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertWorkspace } from "../src/core/workspace.js";
import { desktopScreenshotTool, MacDesktopDriver } from "../src/tools/desktop.js";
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
