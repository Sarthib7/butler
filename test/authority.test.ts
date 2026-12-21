import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AuthorityStore } from "../src/runtime/authority.js";

test("authority store seeds default T1 grants once and persists atomic writes", () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-authority-"));
  try {
    const store = new AuthorityStore(root);
    const initial = store.snapshot();
    assert.equal(initial.revision, 0);
    assert.equal(initial.autoT2, true);
    assert.deepEqual(initial.grants.map((grant) => grant.tool).sort(), [
      "browser.click",
      "browser.fill",
      "browser.press",
      "desktop.key_press",
      "desktop.mouse_move",
      "desktop.open_app",
      "desktop.scroll",
      "fs.write",
    ]);
    assert.ok(initial.grants.every((grant) => grant.tier === "T1" && grant.source === "default"));
    assert.equal(statSync(store.filePath).mode & 0o777, 0o600);
    assert.equal(readdirSync(path.dirname(store.filePath)).some((name) => name.endsWith(".tmp")), false);

    const off = store.setAutoT2(false);
    assert.equal(off.revision, 1);
    assert.equal(off.autoT2, false);
    assert.equal(store.setAutoT2(false).revision, 1);

    const reloaded = new AuthorityStore(root);
    assert.deepEqual(reloaded.snapshot(), off);

    const defaultGrant = initial.grants.find((grant) => grant.tool === "fs.write");
    assert.ok(defaultGrant);
    const revoked = reloaded.revokeGrant(defaultGrant.id);
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.snapshot.revision, 2);
    assert.equal(revoked.snapshot.grants.some((grant) => grant.tool === "fs.write"), false);

    const afterRestart = new AuthorityStore(root);
    assert.equal(afterRestart.snapshot().grants.some((grant) => grant.tool === "fs.write"), false);
    assert.equal(afterRestart.revokeGrant(defaultGrant.id).revoked, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("authority grants are strictly scoped and idempotent", () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-authority-grants-"));
  try {
    const store = new AuthorityStore(root);
    const added = store.addGrant("bash.run", "T2");
    assert.equal(added.created, true);
    assert.equal(added.grant.tool, "bash.run");
    assert.equal(added.grant.tier, "T2");
    assert.equal(added.grant.source, "user");
    assert.equal(added.snapshot.revision, 1);

    const duplicate = store.addGrant("bash.run", "T2");
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.grant.id, added.grant.id);
    assert.equal(duplicate.snapshot.revision, 1);

    assert.throws(() => store.addGrant("desktop.open_app", "T2"), /is T1, not T2/);
    assert.throws(() => store.addGrant("browser.evaluate", "T3"), /tier must be T1 or T2/);
    assert.throws(() => store.addGrant("missing.tool", "T2"), /unknown tool/);

    const revoked = store.revokeGrant(added.grant.id);
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.snapshot.revision, 2);
    assert.equal(revoked.snapshot.grants.some((grant) => grant.id === added.grant.id), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a corrupted authority store fails closed and is not overwritten", () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-authority-corrupt-"));
  try {
    const store = new AuthorityStore(root);
    writeFileSync(store.filePath, "{not-json\n", "utf8");
    assert.throws(() => new AuthorityStore(root), /authority store is invalid/);
    assert.equal(readFileSync(store.filePath, "utf8"), "{not-json\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
