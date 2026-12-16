import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createDeciderFromEnv, LocalHeuristicDecider, locateTargetWithJev, TypeSafeJevDecider } from "../src/deciders/index.js";
import type { Decider, DeciderAnswer, DeciderRequest } from "../src/deciders/index.js";

const TEST_KEY = "fake-jev-test-key";
const env = { TYPESAFE_API_KEY: ` ${TEST_KEY} ` };
const textRequest = {
  state: "My order was REFUNDED.",
  questions: {
    team: { type: "choice", instructions: "Who handles this?", criteria: { shipping: "shipment", payments: "refunded order" } },
    urgency: { type: "score", instructions: "How urgent?", criteria: ["low", "medium", "high", "immediate"] },
    isRefund: { type: "noul", instructions: "Is this about a refund?" },
  },
} satisfies DeciderRequest;

test("Jev sends JSON for choice, score, and noul and maps response usage", async (t) => {
  const answers = {
    team: { type: "choice", choice: "payments", confidence: 0.95, probabilities: { shipping: 0.05, payments: 0.95 } },
    urgency: { type: "score", score: 1.1, confidence: 0.7, probabilities: { "0": 0, "1": 0.9, "2": 0.1, "3": 0 } },
    isRefund: { type: "noul", noul: 0.98 },
  };
  const fetchImpl = t.mock.fn<typeof fetch>(async () => {
    return Response.json({ model: "jev-release", answers, usage: { input_tokens: 35, output_tokens: 8 } });
  });
  const result = await new TypeSafeJevDecider({ env, fetchImpl }).decide(textRequest);
  assert.equal(fetchImpl.mock.callCount(), 1);
  const call = fetchImpl.mock.calls[0];
  assert.ok(call);
  const [url, init] = call.arguments;
  assert.equal(url, "https://api.typesafe.ai/v1/systemone");
  const request = new Request(url, init);
  assert.equal(request.method, "POST");
  assert.equal(request.headers.get("Authorization"), `Bearer ${TEST_KEY}`);
  assert.equal(request.headers.get("Content-Type"), "application/json");
  assert.equal(request.headers.has("TypeSafe-Danger-Zone-Images"), false);
  assert.deepEqual(await request.json(), { model: "jev-latest", ...textRequest });
  assert.equal(result.model, "jev-release");
  assert.deepEqual(result.answers, answers);
  assert.deepEqual(result.usage, { inputTokens: 35, outputTokens: 8 });
  assert.ok(result.latencyMs >= 0);
});

const image = { bytes: Uint8Array.of(0, 137, 80, 78, 71, 0).subarray(1, -1), mimeType: "image/png" } as const;
const box = { left: 0.125, right: 0.625, top: 0.25, bottom: 0.75 };

test("Jev rejects malformed answers instead of returning them to the caller", async () => {
  for (const answer of [
    null, { type: "choice", choice: null }, { type: "score", score: "2" },
    { type: "noul", noul: 2 }, { type: "box", confidence: 0.9, box: { ...box, left: box.right } },
    { type: "box", confidence: "0.9", box }, { type: "unknown" },
  ]) {
    const fetchImpl: typeof fetch = async () => Response.json({ model: "test", answers: { x: answer } });
    await assert.rejects(new TypeSafeJevDecider({ env, fetchImpl }).decide(textRequest), /TypeSafe Jev returned an invalid answer/);
  }
});

test("Jev refuses empty, reserved, or duplicate multipart parts before sending a request", async (t) => {
  const fetchImpl = t.mock.fn<typeof fetch>(async () => Response.json({ model: "test", answers: {} }));
  const decider = new TypeSafeJevDecider({ env, fetchImpl });
  for (const parts of [[""], ["request"], ["screen", "screen"]]) {
    const assets = parts.map((part, index) => ({ id: String(index), part, ...image }));
    await assert.rejects(decider.decide({ ...textRequest, assets }), TypeError);
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test("Jev accepts base URLs that already end in /v1", async (t) => {
  const fetchImpl = t.mock.fn<typeof fetch>(async () => Response.json({ model: "test", answers: {} }));
  const decider = new TypeSafeJevDecider({ env, fetchImpl, baseUrl: "https://api.typesafe.ai/v1/" });
  await decider.decide(textRequest);
  assert.equal(fetchImpl.mock.calls[0]?.arguments[0], "https://api.typesafe.ai/v1/systemone");
});

test("Jev locates a visible target using two questions in one multipart request", async (t) => {
  const fetchImpl = t.mock.fn<typeof fetch>(async () => Response.json({
    model: "jev-preview",
    answers: { visible: { type: "noul", noul: 0.6 }, target: { type: "box", box, confidence: 0.5 } },
  }));
  const decider = new TypeSafeJevDecider({ env, fetchImpl, baseUrl: "http://127.0.0.1:8787/proxy///", model: "jev-preview" });
  const result = await locateTargetWithJev(decider, "the Save button", image);
  assert.equal(fetchImpl.mock.callCount(), 1);
  const call = fetchImpl.mock.calls[0];
  assert.ok(call);
  const [url, init] = call.arguments;
  assert.equal(url, "http://127.0.0.1:8787/proxy/v1/systemone");
  assert.ok(init?.body instanceof FormData);
  const request = new Request(url, init);
  assert.match(request.headers.get("Content-Type") ?? "", /^multipart\/form-data; boundary=/);
  assert.equal(request.headers.get("TypeSafe-Danger-Zone-Images"), "true");
  const form = await request.formData();
  assert.deepEqual([...form.keys()], ["request", "screen"]);
  const json = form.get("request");
  assert.ok(json instanceof Blob);
  assert.equal(json.type, "application/json");
  assert.deepEqual(JSON.parse(await json.text()), {
    model: "jev-preview",
    state: { screen: "screen-frame" },
    assets: { "screen-frame": { type: "image", part: "screen" } },
    questions: {
      visible: { type: "noul", instructions: "Is the Save button visible in `screen`?" },
      target: { type: "box", instructions: "the Save button in `screen`" },
    },
  });
  const screen = form.get("screen");
  assert.ok(screen instanceof File);
  assert.equal(screen.type, "image/png");
  assert.equal(screen.name, "screen.png");
  assert.deepEqual(new Uint8Array(await screen.arrayBuffer()), Uint8Array.of(137, 80, 78, 71));
  assert.ok(result);
  const { latencyMs, ...target } = result;
  assert.ok(latencyMs >= 0);
  assert.deepEqual(target, { cx: 0.375, cy: 0.5, box, confidence: 0.5, presence: 0.6 });
});

test("Jev opts into images for a box question even if no asset was supplied", async (t) => {
  const fetchImpl = t.mock.fn<typeof fetch>(async () => new Response(null, { status: 400 }));
  const decider = new TypeSafeJevDecider({ env, fetchImpl });
  await assert.rejects(decider.decide({ state: "no image", questions: { target: { type: "box", instructions: "Find the button" } } }), /HTTP 400/);
  const call = fetchImpl.mock.calls[0];
  assert.ok(call);
  const request = new Request(...call.arguments);
  assert.equal(request.headers.get("TypeSafe-Danger-Zone-Images"), "true");
  assert.equal(request.headers.get("Content-Type"), "application/json");
});

test("target location rejects absent, uncertain, missing, mismatched, and invalid answers", async (t) => {
  const visible = { type: "noul", noul: 0.9 } as const;
  const target = { type: "box", box, confidence: 0.9 } as const;
  const invalidAnswers: Array<Record<string, DeciderAnswer>> = [
    { visible: { ...visible, noul: 0.15 }, target },
    { visible, target: { ...target, confidence: 0.49 } },
    { target },
    { visible, target: { type: "noul", noul: 0.9 } },
    { visible: { ...visible, noul: NaN }, target },
    { visible, target: { ...target, box: { ...box, right: 1.1 } } },
    { visible, target: { ...target, box: { ...box, left: 0.8 } } },
  ];
  for (const answers of invalidAnswers) {
    const decider: Decider = { kind: "test", async decide() { return { model: "test", answers, latencyMs: 4 }; } };
    assert.equal(await locateTargetWithJev(decider, "Save", image), undefined);
  }
  const signal = new AbortController().signal;
  const decide = t.mock.fn<Decider["decide"]>(async () => ({
    model: "test", answers: { visible: { ...visible, noul: 0.2 }, target: { ...target, confidence: 0.4 } }, latencyMs: 4,
  }));
  const located = await locateTargetWithJev({ kind: "test", decide }, "Save", image, { minPresence: 0.2, minConfidence: 0.4, signal });
  assert.equal(located?.latencyMs, 4);
  assert.equal(decide.mock.calls[0]?.arguments[0].signal, signal);
});

test("Jev allows HTTPS and loopback HTTP, and rejects other URLs", () => {
  for (const baseUrl of ["http://api.typesafe.ai", "http://127.0.0.1.example.test", "ftp://localhost"]) {
    assert.throws(() => new TypeSafeJevDecider({ baseUrl }), /requires HTTPS or loopback HTTP/);
  }
  for (const baseUrl of ["https://api.typesafe.ai", "http://127.0.0.1:8787", "http://localhost:8787", "http://[::1]:8787"]) {
    assert.doesNotThrow(() => new TypeSafeJevDecider({ baseUrl }));
  }
});

test("Jev rejects invalid URLs and API key environment names without echoing config values", () => {
  assert.throws(() => new TypeSafeJevDecider({ baseUrl: TEST_KEY }), { message: "invalid TypeSafe Jev base URL" });
  assert.throws(() => new TypeSafeJevDecider({ baseUrl: `https://${TEST_KEY}@api.typesafe.ai` }), /must not contain credentials/);
  for (const apiKeyEnv of ["", " ", TEST_KEY]) {
    assert.throws(() => new TypeSafeJevDecider({ apiKeyEnv }), { message: "apiKeyEnv must be a non-empty environment variable name" });
  }
});

test("Jev requires its named key before fetching and does not expose request or response secrets in errors", async (t) => {
  const fetchImpl = t.mock.fn<typeof fetch>(async () => new Response(TEST_KEY, { status: 500 }));
  const missing = new TypeSafeJevDecider({ env, apiKeyEnv: "CUSTOM_JEV_KEY", fetchImpl });
  await assert.rejects(missing.decide(textRequest), { message: "missing TypeSafe API key in env var CUSTOM_JEV_KEY" });
  assert.equal(fetchImpl.mock.callCount(), 0);

  const jev = new TypeSafeJevDecider({ env, fetchImpl });
  await assert.rejects(jev.decide(textRequest), { message: "TypeSafe Jev request failed with HTTP 500" });
  const badJson = new TypeSafeJevDecider({ env, fetchImpl: async () => new Response(TEST_KEY) });
  await assert.rejects(badJson.decide(textRequest), { message: "TypeSafe Jev returned invalid JSON" });
  const failedFetch = new TypeSafeJevDecider({ env, fetchImpl: async () => { throw new Error(TEST_KEY); } });
  await assert.rejects(failedFetch.decide(textRequest), { message: "TypeSafe Jev request failed" });
});

test("Jev does not follow redirects for authenticated requests", async (t) => {
  const fetchImpl = t.mock.fn<typeof fetch>(async () => Response.redirect("http://elsewhere.test", 307));
  await assert.rejects(new TypeSafeJevDecider({ env, fetchImpl }).decide(textRequest), /HTTP 307/);
  assert.equal(fetchImpl.mock.calls[0]?.arguments[1]?.redirect, "manual");
});

test("Jev bounds the request with both the caller's abort signal and the timeout", async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  const callerAbort = new TypeSafeJevDecider({ env, fetchImpl: async (_url, init) => {
    requestSignal = init?.signal;
    controller.abort(TEST_KEY);
    requestSignal?.throwIfAborted();
    return Response.json({ model: "test", answers: {} });
  } });
  await assert.rejects(callerAbort.decide({ ...textRequest, signal: controller.signal }), { message: "TypeSafe Jev request aborted" });
  assert.equal(requestSignal?.aborted, true);

  const timeout = new TypeSafeJevDecider({ env, timeoutMs: 5, fetchImpl: async (_url, init) => {
    assert.ok(init?.signal);
    await delay(1000, undefined, { signal: init.signal });
    return Response.json({ model: "test", answers: {} });
  } });
  await assert.rejects(timeout.decide(textRequest), { message: "TypeSafe Jev request timed out" });
});

test("the local decider selects the strongest overlap, falls back to the first key, and returns neutral scores", async () => {
  const decider = new LocalHeuristicDecider();
  const result = await decider.decide({
    ...textRequest,
    state: { text: textRequest.state },
    questions: { ...textRequest.questions, fallback: { type: "choice", instructions: "Pick a fruit", criteria: { apple: "crisp", plum: "juicy" } } },
  });
  assert.equal(result.model, "local");
  assert.deepEqual(result.answers, {
    team: { type: "choice", choice: "payments", confidence: 2 / 3 },
    fallback: { type: "choice", choice: "apple", confidence: 0 },
    urgency: { type: "score", score: 1.5 },
    isRefund: { type: "noul", noul: 0.5 },
  });
  assert.ok(result.latencyMs >= 0);
  await assert.rejects(decider.decide({ state: {}, questions: { target: { type: "box", instructions: "Find Save" } } }), {
    message: "local decider does not support image box questions",
  });
});

test("decider env selection defaults to local unless a key is present and honors explicit choice", async (t) => {
  assert.equal(createDeciderFromEnv({}).kind, "local");
  assert.equal(createDeciderFromEnv({ TYPESAFE_API_KEY: " " }).kind, "local");
  assert.equal(createDeciderFromEnv(env).kind, "jev");
  assert.equal(createDeciderFromEnv({ ...env, BUTLER_DECIDER: "local" }).kind, "local");
  assert.throws(() => createDeciderFromEnv({ BUTLER_DECIDER: "jev" }), /missing TypeSafe API key in env var TYPESAFE_API_KEY/);
  assert.throws(() => createDeciderFromEnv({ ...env, BUTLER_DECIDER: "jev", BUTLER_JEV_API_KEY_ENV: "CUSTOM_KEY" }), /missing TypeSafe API key in env var CUSTOM_KEY/);
  assert.throws(() => createDeciderFromEnv({ BUTLER_DECIDER: "unknown" }), /unknown decider: unknown/);

  const fetchStub = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({ model: "test", answers: {} }));
  const decider = createDeciderFromEnv({
    BUTLER_DECIDER: " TypeSafe ", BUTLER_JEV_API_KEY_ENV: "CUSTOM_KEY", CUSTOM_KEY: TEST_KEY,
    BUTLER_JEV_BASE_URL: "http://localhost:8787", BUTLER_JEV_MODEL: "custom-model",
  });
  assert.equal(decider.kind, "jev");
  await decider.decide(textRequest);
  const call = fetchStub.mock.calls[0];
  assert.ok(call);
  const [url, init] = call.arguments;
  assert.equal(url, "http://localhost:8787/v1/systemone");
  const request = new Request(url, init);
  assert.equal(request.headers.get("Authorization"), `Bearer ${TEST_KEY}`);
  assert.deepEqual(await request.json(), { model: "custom-model", ...textRequest });
});
