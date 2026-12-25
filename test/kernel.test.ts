import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultRules,
  effectiveTier,
  initialState,
  proposalDigest,
  step,
  targetTier,
  type AuthoritySnapshot,
  type Proposal,
  type Stamped,
} from "../src/core/kernel.js";

function proposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: 1,
    tool: "test.tool",
    args: { value: "hello" },
    tier: "T0",
    tainted: false,
    readback: "run test action",
    ...overrides,
  };
}

function stamped(atMs: number, event: Stamped["event"]): Stamped {
  return { atMs, event };
}

test("T0 executes without approval", () => {
  const start = initialState();
  const p = proposal();
  const out = step(start, stamped(1, { type: "propose", proposal: p }));
  assert.equal(out.effects[0]?.type, "execute");
  assert.deepEqual(out.state.running, [1]);
});

test("approval is bound to the exact action digest", () => {
  const p = proposal({ tier: "T2" });
  const digest = proposalDigest(p);
  const changed = proposal({ tier: "T2", args: { value: "hello!" } });
  assert.notEqual(proposalDigest(changed), digest);

  const asked = step(initialState(), stamped(1, { type: "propose", proposal: p }));
  assert.equal(asked.effects[0]?.type, "ask_approval");
  const wrong = step(asked.state, stamped(2, { type: "approve", digest: proposalDigest(changed), via: "key" }));
  assert.equal(wrong.effects[0]?.type, "reject");
  const approved = step(asked.state, stamped(3, { type: "approve", digest, via: "key" }));
  assert.equal(approved.effects[0]?.type, "execute");
});

test("tainted T1 arguments raise to T2", () => {
  const clean = proposal({ tier: "T1" });
  const dirty = proposal({ tier: "T1", tainted: true });
  assert.equal(effectiveTier(clean), "T1");
  assert.equal(effectiveTier(dirty), "T2");
});

test("target tier comes from role and label", () => {
  assert.equal(targetTier("button", "Pay now"), "T3");
  assert.equal(targetTier("button", "Save"), "T2");
  assert.equal(targetTier("button", "Continue"), "T2");
  assert.equal(targetTier("button", "Next"), "T2");
  assert.equal(targetTier("button", "OK"), "T2");
  assert.equal(targetTier("button", "Subscribe"), "T2");
  assert.equal(targetTier("button", "✓"), "T2");
  assert.equal(targetTier("textbox", "Amount"), "T1");
});

test("compound payment labels cannot downgrade T3 (V1)", () => {
  assert.equal(targetTier("button", "PayNow"), "T3");
  assert.equal(targetTier("button", "BuyNow"), "T3");
  assert.equal(targetTier("button", "Paynow"), "T3");
  assert.equal(targetTier("button", "Checkout"), "T3");
  assert.equal(targetTier("button", "TransferFunds"), "T3");
  assert.equal(targetTier("button", "DeleteAccount"), "T3");
  assert.equal(targetTier("link", "Subscribe Now"), "T2");
});

test("destructive label words apply regardless of page-supplied role (V8)", () => {
  assert.equal(targetTier("heading", "Delete"), "T2");
  assert.equal(targetTier("text", "Remove"), "T2");
  assert.equal(targetTier("generic", "Submit"), "T2");
  assert.equal(targetTier("heading", "PayNow"), "T3");
  assert.equal(targetTier("textbox", "Amount"), "T1");
});

test("stale targets fail closed on propose and approve", () => {
  const target = { snapshot: "snap1", ref: "1", role: "button", label: "Save" };
  const p = proposal({ tier: "T1", target });
  let state = initialState();
  let out = step(state, stamped(1, { type: "observe", snapshot: "snap1" }));
  state = out.state;
  out = step(state, stamped(2, { type: "observe", snapshot: "snap2" }));
  state = out.state;
  const proposed = step(state, stamped(3, { type: "propose", proposal: p }));
  assert.equal(proposed.effects[0]?.type, "stale");

  const live = step(out.state, stamped(4, { type: "observe", snapshot: "snap1" }));
  const asked = step(live.state, stamped(5, { type: "propose", proposal: p }));
  assert.equal(asked.effects[0]?.type, "ask_approval");
  const moved = step(asked.state, stamped(6, { type: "observe", snapshot: "snap3" }));
  const approved = step(moved.state, stamped(7, { type: "approve", digest: proposalDigest(p), via: "click" }));
  assert.equal(approved.effects[0]?.type, "stale");
});

test("auto mode is two-phase and releases T2 but never T3", () => {
  let state = initialState();
  let out = step(state, stamped(0, { type: "task_start", task: 1, text: "test" }));
  state = out.state;
  out = step(state, stamped(1, { type: "auto_mode", on: true, scope: { type: "task" } }));
  assert.equal(out.effects[0]?.type, "ask_auto_confirm");
  state = out.state;

  const t2 = proposal({ id: 2, tier: "T2" });
  const t3 = proposal({ id: 3, tier: "T3", args: { other: true } });
  out = step(state, stamped(2, { type: "propose", proposal: t2 }));
  assert.equal(out.effects[0]?.type, "ask_approval");
  state = out.state;
  out = step(state, stamped(3, { type: "propose", proposal: t3 }));
  assert.equal(out.effects[0]?.type, "ask_approval");
  state = out.state;

  out = step(state, stamped(4, { type: "auto_confirm", via: "key" }));
  const executes = out.effects.filter((effect) => effect.type === "execute");
  assert.deepEqual(executes.map((effect) => effect.type === "execute" && effect.id), [2]);
  assert.equal(out.state.pending.size, 1);
});

test("voice cannot approve T2 or T3 by default", () => {
  const p = proposal({ tier: "T2" });
  const asked = step(initialState(), stamped(1, { type: "propose", proposal: p }));
  const approved = step(asked.state, stamped(2, { type: "approve", digest: proposalDigest(p), via: "voice" }));
  assert.equal(approved.effects[0]?.type, "reject");
});

test("T2 accepts API approval but T3 requires click or key", () => {
  const t2 = proposal({ id: 2, tier: "T2" });
  const askedT2 = step(initialState(), stamped(1, { type: "propose", proposal: t2 }));
  const approvedT2 = step(askedT2.state, stamped(2, { type: "approve", digest: proposalDigest(t2), via: "api" }));
  assert.equal(approvedT2.effects[0]?.type, "execute");

  const t3 = proposal({ id: 3, tier: "T3" });
  const askedT3 = step(initialState(), stamped(3, { type: "propose", proposal: t3 }));
  const apiT3 = step(askedT3.state, stamped(4, { type: "approve", digest: proposalDigest(t3), via: "api" }));
  assert.equal(apiT3.effects[0]?.type, "reject");
  const clickT3 = step(apiT3.state, stamped(5, { type: "approve", digest: proposalDigest(t3), via: "click" }));
  assert.equal(clickT3.effects[0]?.type, "execute");
});

test("result for an action never allowed to run is rejected", () => {
  const out = step(initialState(), stamped(1, { type: "result", id: 99, ok: true, output: "forged" }));
  assert.equal(out.effects[0]?.type, "reject");
});

test("stop cancels pending approvals", () => {
  const p = proposal({ tier: "T2" });
  const asked = step(initialState(), stamped(1, { type: "propose", proposal: p }));
  const stopped = step(asked.state, stamped(2, { type: "stop" }));
  assert.equal(stopped.effects[0]?.type, "cancelled");
  assert.equal(stopped.state.pending.size, 0);
});

function authority(overrides: Partial<AuthoritySnapshot> = {}): AuthoritySnapshot {
  return { revision: 1, autoT2: true, grants: [], ...overrides };
}

test("authority T1 grants gate T1 execution and a revoked grant asks approval", () => {
  const p = proposal({ id: 11, tier: "T1", tool: "test.tool" });
  const granted = initialState(defaultRules(), authority({
    grants: [{ id: "g1", tool: "test.tool", tier: "T1" }],
  }));
  const allowed = step(granted, stamped(1, { type: "propose", proposal: p }));
  assert.equal(allowed.effects[0]?.type, "execute");

  const revoked = initialState(defaultRules(), authority({ revision: 2 }));
  const asked = step(revoked, stamped(2, { type: "propose", proposal: p }));
  assert.equal(asked.effects[0]?.type, "ask_approval");
  assert.equal(asked.state.pending.size, 1);
  const approved = step(asked.state, stamped(3, { type: "approve", digest: proposalDigest(p), via: "click" }));
  assert.equal(approved.effects[0]?.type, "execute");
});

test("authority T2 grants execute without auto mode while tainted T2 still asks", () => {
  const snapshot = authority({
    autoT2: false,
    grants: [{ id: "g2", tool: "test.tool", tier: "T2" }],
  });
  const clean = proposal({ id: 12, tier: "T2", tool: "test.tool" });
  const ran = step(initialState(defaultRules(), snapshot), stamped(1, { type: "propose", proposal: clean }));
  assert.equal(ran.effects[0]?.type, "execute");

  const tainted = proposal({ id: 13, tier: "T1", tainted: true, tool: "test.tool", args: { value: "dirty" } });
  assert.equal(effectiveTier(tainted), "T2");
  const asked = step(initialState(defaultRules(), snapshot), stamped(2, { type: "propose", proposal: tainted }));
  assert.equal(asked.effects[0]?.type, "ask_approval");
  assert.equal(asked.effects[0]?.type === "ask_approval" && asked.effects[0].tier, "T2");
});

test("authority grants never release T3 and T3 approval gates stay unchanged", () => {
  const snapshot = authority({ autoT2: true, grants: [{ id: "g2", tool: "test.tool", tier: "T2" }] });
  const p3 = proposal({ id: 14, tier: "T3", tool: "test.tool" });
  const asked = step(initialState(defaultRules(), snapshot), stamped(1, { type: "propose", proposal: p3 }));
  assert.equal(asked.effects[0]?.type, "ask_approval");
  const digest = proposalDigest(p3);
  const voice = step(asked.state, stamped(2, { type: "approve", digest, via: "voice" }));
  assert.equal(voice.effects[0]?.type, "reject");
  const api = step(asked.state, stamped(3, { type: "approve", digest, via: "api" }));
  assert.equal(api.effects[0]?.type, "reject");
  const click = step(asked.state, stamped(4, { type: "approve", digest, via: "click" }));
  assert.equal(click.effects[0]?.type, "execute");
});

test("authority autoT2 off clears task auto state and blocks later T2 auto", () => {
  const snapshot = authority({ revision: 1, autoT2: true });
  let state = initialState(defaultRules(), snapshot);
  state = step(state, stamped(0, { type: "task_start", task: 1, text: "test" })).state;
  state = step(state, stamped(1, { type: "auto_mode", on: true, scope: { type: "task" } })).state;
  const confirmed = step(state, stamped(2, { type: "auto_confirm", via: "key" }));
  state = confirmed.state;
  assert.ok(state.auto);

  const off = step(state, stamped(3, {
    type: "authority",
    snapshot: { revision: 2, autoT2: false, grants: [] },
  }));
  assert.equal(off.state.auto, undefined);
  assert.equal(off.effects[0]?.type, "announce");
  const p2 = proposal({ id: 15, tier: "T2", tool: "test.tool" });
  const asked = step(off.state, stamped(4, { type: "propose", proposal: p2 }));
  assert.equal(asked.effects[0]?.type, "ask_approval");
});

test("auto_confirm cannot release pending T2 when authority autoT2 is off", () => {
  let state = initialState(defaultRules(), authority({ autoT2: false }));
  state = step(state, stamped(0, { type: "task_start", task: 1, text: "test" })).state;
  const p2 = proposal({ id: 16, tier: "T2", tool: "test.tool" });
  const asked = step(state, stamped(1, { type: "propose", proposal: p2 }));
  assert.equal(asked.effects[0]?.type, "ask_approval");
  const offered = step(asked.state, stamped(2, { type: "auto_mode", on: true, scope: { type: "task" } }));
  const confirmed = step(offered.state, stamped(3, { type: "auto_confirm", via: "key" }));
  assert.equal(confirmed.effects.some((effect) => effect.type === "execute"), false);
  assert.equal(confirmed.state.pending.size, 1);
});
