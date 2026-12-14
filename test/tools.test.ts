import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "../src/core/canonical.js";
import { assertWorkspace } from "../src/core/workspace.js";
import { bashTool } from "../src/tools/bash.js";
import { desktopTypeTextTool } from "../src/tools/desktop.js";
import { fsListTool, fsReadTool, fsWriteTool } from "../src/tools/files.js";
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
