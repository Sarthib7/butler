import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertWorkspace, resolveInsideWorkspace } from "../src/core/workspace.js";

test("workspace paths cannot escape through dot-dot or symlinks", () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-workspace-"));
  const outside = mkdtempSync(path.join(tmpdir(), "butler-outside-"));
  try {
    const workspace = assertWorkspace(root);
    assert.equal(resolveInsideWorkspace(workspace, "a/b.txt"), path.join(workspace, "a", "b.txt"));
    assert.throws(() => resolveInsideWorkspace(workspace, "../outside.txt"), /escapes workspace/);
    writeFileSync(path.join(outside, "secret.txt"), "secret");
    symlinkSync(outside, path.join(root, "link"), "dir");
    assert.throws(() => resolveInsideWorkspace(workspace, "link/secret.txt"), /escapes workspace/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
