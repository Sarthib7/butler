import test from "node:test";
import assert from "node:assert/strict";
import {
  effectiveTier,
  initialState,
  proposalDigest,
  step,
  targetTier,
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
