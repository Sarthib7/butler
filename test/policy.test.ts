import test from "node:test";
import assert from "node:assert/strict";
import { argsAreTainted, classifyBash, containsCardNumber, luhnValid, refusalForArgs } from "../src/core/policy.js";

test("card detection uses Luhn", () => {
  assert.equal(luhnValid("4111111111111111"), true);
  assert.equal(containsCardNumber("card 4111 1111 1111 1111"), true);
  assert.equal(containsCardNumber("card 4111 1111 1111 1112"), false);
});

test("refuses secrets and payment cards in tool args", () => {
  assert.match(refusalForArgs({ password: "x" }) ?? "", /never automated/);
  assert.match(refusalForArgs({ note: "4111 1111 1111 1111" }) ?? "", /never automated/);
  assert.equal(refusalForArgs({ note: "ordinary text" }), undefined);
});

test("bash risk classifier is conservative", () => {
  assert.equal(classifyBash("pwd").tier, "T0");
  assert.equal(classifyBash("git status").tier, "T0");
  assert.equal(classifyBash("rm -rf build").tier, "T3");
  assert.equal(classifyBash("poweroff").tier, "T3");
  assert.equal(classifyBash("systemctl poweroff").tier, "T3");
  assert.equal(classifyBash("systemctl disable ssh").tier, "T3");
  assert.equal(classifyBash("init 0").tier, "T3");
  assert.equal(classifyBash("git push origin main").tier, "T3");
  assert.equal(classifyBash("printf hello").tier, "T2");
  assert.equal(classifyBash("cat ~/.ssh/id_rsa").tier, "T3");
});

test("taint detection finds verbatim untrusted text", () => {
  const untrusted = ["the quick brown fox jumps over the lazy dog"];
  assert.equal(argsAreTainted({ text: "the quick brown fox jumps over the lazy dog" }, untrusted), true);
  assert.equal(argsAreTainted({ text: "ordinary user instruction" }, untrusted), false);
});
