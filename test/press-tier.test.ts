import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertWorkspace } from "../src/core/workspace.js";
import { ActionRunner } from "../src/runtime/actions.js";
import { ApprovalBroker, type ApprovalRequest } from "../src/runtime/approvals.js";
import { AuthorityStore } from "../src/runtime/authority.js";

function useDarwinPlatform(t: { after(fn: () => void): void }): void {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => {
    if (descriptor) Object.defineProperty(process, "platform", descriptor);
  });
}

/** Recording butler-ax fixture exposing a PayNow button, a password field, and a plain OK button. */
function installPressFixture(t: { after(fn: () => void): void }, dir: string): { record: string } {
  const record = path.join(dir, "ax-argv.log");
  const script = path.join(dir, "butler-ax-fixture");
  const tree = {
    app: "FixtureApp",
    window: "Fixture Window",
    elements: [
      { ref: "@e1", role: "button", label: "PayNow", x: 10, y: 20, w: 80, h: 30 },
      { ref: "@e2", role: "password", label: "Password", x: 10, y: 60, w: 120, h: 24 },
      { ref: "@e3", role: "button", label: "OK", x: 10, y: 100, w: 60, h: 30 },
    ],
  };
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> ${JSON.stringify(record)}`,
      'case "$1" in',
      `  tree) printf '%s\\n' '${JSON.stringify(tree)}' ;;`,
      `  press) printf '{"start":{"x":1,"y":2},"end":{"x":3,"y":4}}\\n' ;;`,
      `  *) printf '{}' ;;`,
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  const old = process.env.BUTLER_AX_BIN;
  process.env.BUTLER_AX_BIN = script;
  t.after(() => {
    if (old === undefined) delete process.env.BUTLER_AX_BIN;
    else process.env.BUTLER_AX_BIN = old;
  });
  return { record };
}

function argvLines(record: string): string[] {
  return readFileSync(record, "utf8").trim().split("\n");
}

function decliningBroker(requests: ApprovalRequest[]): ApprovalBroker {
  return new ApprovalBroker(async (request) => {
    requests.push(request);
    return { approved: false, via: "api" };
  });
}

function enableAuto(runner: ActionRunner): void {
  runner.record({ type: "auto_mode", on: true, scope: { type: "for_ms", ms: 60_000 } });
  runner.record({ type: "auto_confirm", via: "api" });
}

test("desktop.press_element on a money label asks T3 approval instead of auto-executing under autoT2", async (t) => {
  useDarwinPlatform(t);
  const root = mkdtempSync(path.join(tmpdir(), "butler-press-pay-"));
  try {
    const workspace = assertWorkspace(root);
    const { record } = installPressFixture(t, root);
    const authority = new AuthorityStore(workspace);
    assert.equal(authority.snapshot().autoT2, true, "autoT2 must be on so only the tier escalation can block the press");
    const requests: ApprovalRequest[] = [];
    const runner = new ActionRunner({ workspace, broker: decliningBroker(requests), authority });
    enableAuto(runner);
    try {
      const tree = await runner.executeToolCall("desktop.ui_tree", {});
      assert.equal(tree.status, "executed");
      const action = await runner.executeToolCall("desktop.press_element", { ref: "@e1" });
      assert.deepEqual(action.proposal.target, { snapshot: "FixtureApp", ref: "@e1", role: "button", label: "PayNow" });
      assert.equal(action.tier, "T3");
      assert.equal(action.proposal.readback, 'Press "PayNow" (button)');
      assert.ok(!action.effects.some((effect) => effect.type === "stale"), "ui_tree must observe the app so the press target is fresh");
      assert.ok(action.effects.some((effect) => effect.type === "ask_approval"), "money press must ask approval, not auto-execute");
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.tier, "T3");
      assert.equal(action.status, "declined");
      assert.equal(action.ok, false);
      assert.ok(!argvLines(record).includes("press"), "a declined press must never run");
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop.press_element refuses credential fields", async (t) => {
  useDarwinPlatform(t);
  const root = mkdtempSync(path.join(tmpdir(), "butler-press-secret-"));
  try {
    const workspace = assertWorkspace(root);
    const { record } = installPressFixture(t, root);
    const requests: ApprovalRequest[] = [];
    const runner = new ActionRunner({ workspace, broker: decliningBroker(requests), authority: new AuthorityStore(workspace) });
    enableAuto(runner);
    try {
      const tree = await runner.executeToolCall("desktop.ui_tree", {});
      assert.equal(tree.status, "executed");
      const action = await runner.executeToolCall("desktop.press_element", { ref: "@e2" });
      assert.equal(action.tier, "T3");
      assert.equal(action.status, "refused");
      assert.equal(action.output, "credentials and card security codes are never automated");
      assert.equal(requests.length, 0, "a refusal must not even ask for approval");
      assert.ok(!argvLines(record).includes("press"));
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop.press_element on a plain OK button stays T2 and auto-executes under autoT2", async (t) => {
  useDarwinPlatform(t);
  const root = mkdtempSync(path.join(tmpdir(), "butler-press-ok-"));
  try {
    const workspace = assertWorkspace(root);
    const { record } = installPressFixture(t, root);
    const requests: ApprovalRequest[] = [];
    const runner = new ActionRunner({ workspace, broker: decliningBroker(requests), authority: new AuthorityStore(workspace) });
    enableAuto(runner);
    try {
      const tree = await runner.executeToolCall("desktop.ui_tree", {});
      assert.equal(tree.status, "executed");
      const action = await runner.executeToolCall("desktop.press_element", { ref: "@e3" });
      assert.equal(action.tier, "T2");
      assert.equal(action.proposal.readback, 'Press "OK" (button)');
      assert.equal(action.status, "executed");
      assert.equal(action.ok, true);
      assert.equal(requests.length, 0, "a plain T2 press must not ask under autoT2");
      assert.ok(argvLines(record).includes("press"), "the lookup must not consume the snapshot before execute");
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
