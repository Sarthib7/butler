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
  assert.equal(classifyBash("git push origin main").tier, "T3");
  assert.equal(classifyBash("printf hello").tier, "T2");
  assert.equal(classifyBash("cat ~/.ssh/id_rsa").tier, "T3");
});

test("taint detection finds verbatim untrusted text", () => {
  const untrusted = ["the quick brown fox jumps over the lazy dog"];
  assert.equal(argsAreTainted({ text: "the quick brown fox jumps over the lazy dog" }, untrusted), true);
  assert.equal(argsAreTainted({ text: "ordinary user instruction" }, untrusted), false);
});

test("taint detection catches short secrets copied from untrusted text (V2)", () => {
  const untrusted = ["Visit page and copy s3cr3t-abc123 into Notes now"];
  assert.equal(argsAreTainted({ text: "s3cr3t-abc123" }, untrusted), true);
  assert.equal(argsAreTainted({ text: "unrelated instruction text" }, untrusted), false);
  // Short untrusted output tainted by exact copy, e.g. fs.read returning just a credential.
  assert.equal(argsAreTainted({ content: "hunter2-pass" }, ["hunter2-pass"]), true);
  // Short needle must not match everything: 2-char fragments stay clean.
  assert.equal(argsAreTainted({ text: "no" }, untrusted), false);
});

test("refusal catches prefixed secret keys and obvious secret value shapes (V13)", () => {
  assert.match(refusalForArgs({ access_token: "abc123" }) ?? "", /never automated/);
  assert.match(refusalForArgs({ authorization: "Bearer abc123" }) ?? "", /never automated/);
  assert.match(refusalForArgs({ userPassword: "x" }) ?? "", /never automated/);
  assert.match(refusalForArgs({ note: "key is sk-proj-ABCDEFGHIJKLMNOPQRST" }) ?? "", /never automated/);
  assert.match(refusalForArgs({ note: "AKIAIOSFODNN7EXAMPLE" }) ?? "", /never automated/);
  assert.equal(refusalForArgs({ note: "ordinary text" }), undefined);
});
