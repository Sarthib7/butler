import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertProviderBaseUrl, defaultConfig } from "../src/config.js";
import { POWER_SOURCES, powerSourcesView, presetForBaseUrl, probePowerSource, ProviderHealthError } from "../src/providers/catalog.js";
import { ButlerService } from "../src/runtime/service.js";
import { startButlerServer } from "../src/server.js";

const SECRET = "sk-test-secret-never-leaks";

function withEnv(name: string, value: string | undefined, run: () => void | Promise<void>): Promise<void> | void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  const restore = (): void => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
  const result = run();
  if (result instanceof Promise) return result.finally(restore);
  restore();
}

function serviceFor(root: string): ButlerService {
  return new ButlerService({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } });
}

function okResponse(): Response {
  return { ok: true, status: 200, json: async () => ({ data: [] }) } as unknown as Response;
}

const okFetch = (async () => okResponse()) as unknown as typeof fetch;

test("catalog presets are the frozen set with exact base URLs", () => {
  assert.deepEqual(
    POWER_SOURCES.map((preset) => [preset.id, preset.baseUrl, preset.apiKeyEnv ?? null, preset.local]),
    [
      ["openai", "https://api.openai.com/v1", "OPENAI_API_KEY", false],
      ["anthropic", "https://api.anthropic.com/v1", "ANTHROPIC_API_KEY", false],
      ["deepseek", "https://api.deepseek.com", "DEEPSEEK_API_KEY", false],
      ["ollama", "http://127.0.0.1:11434/v1", null, true],
      ["lmstudio", "http://127.0.0.1:1234/v1", null, true],
      ["nativ", "http://127.0.0.1:8080/v1", null, true],
    ],
  );
  assert.equal(presetForBaseUrl("https://api.anthropic.com/v1")?.type, "anthropic");
  assert.deepEqual(presetForBaseUrl("https://api.openai.com/v1")?.sampleModels, ["gpt-4o", "gpt-4o-mini"]);
  assert.deepEqual(presetForBaseUrl("https://api.anthropic.com/v1")?.sampleModels, ["claude-sonnet-4-5", "claude-haiku-4-5"]);
  assert.deepEqual(presetForBaseUrl("https://api.deepseek.com")?.sampleModels, ["deepseek-flash", "deepseek-chat"]);
});

test("presetForBaseUrl matches exactly: trailing slash normalizes, query strings and lookalikes do not", () => {
  // Normalization decision: a trailing slash is insignificant (so /v1/ hits the preset);
  // anything else - query, fragment, credentials, extra path, other host - is not the preset.
  assert.equal(presetForBaseUrl("https://api.openai.com/v1/")?.id, "openai");
  assert.equal(presetForBaseUrl("https://API.OPENAI.COM/v1")?.id, "openai");
  assert.equal(presetForBaseUrl("https://api.openai.com/v1?user=me"), undefined);
  assert.equal(presetForBaseUrl("https://api.openai.com/v1#frag"), undefined);
  assert.equal(presetForBaseUrl("https://api.openai.com/v1/chat/completions"), undefined);
  assert.equal(presetForBaseUrl("https://evil.example/v1"), undefined);
  assert.equal(presetForBaseUrl("http://api.openai.com/v1"), undefined); // scheme must match too
  assert.equal(presetForBaseUrl("not a url"), undefined);
  assert.equal(presetForBaseUrl(""), undefined);
});

test("powerSourcesView reports key presence as a boolean and never the value", () => {
  withEnv("OPENAI_API_KEY", SECRET, () => {
    withEnv("ANTHROPIC_API_KEY", "", () => {
      const view = powerSourcesView();
      const byId = new Map(view.map((entry) => [entry.id, entry]));
      assert.equal(byId.get("openai")?.keyFound, true);
      assert.equal(byId.get("anthropic")?.keyFound, false); // empty string is not a key
      assert.equal(byId.get("ollama")?.keyFound, true); // local presets are always usable
      assert.equal(byId.get("lmstudio")?.keyFound, true);
      assert.equal(byId.get("nativ")?.keyFound, true);
      assert.equal(byId.get("deepseek")?.keyFound, process.env.DEEPSEEK_API_KEY !== undefined && process.env.DEEPSEEK_API_KEY !== "");
      const serialized = JSON.stringify(view);
      assert.ok(!serialized.includes(SECRET), "the view must never contain key material");
      assert.ok(!serialized.includes(SECRET.slice(0, 8)), "the view must never contain a key prefix");
      const allowed = ["apiKeyEnv", "baseUrl", "id", "keyFound", "label", "local", "sampleModels", "type"];
      for (const entry of view) {
        for (const key of Object.keys(entry)) assert.ok(allowed.includes(key), `unexpected view key: ${key}`);
      }
      // apiKeyEnv carries the variable NAME so the UI can say "needs X" without a hardcoded map; never the value.
      assert.equal(byId.get("openai")?.apiKeyEnv, "OPENAI_API_KEY");
      assert.equal(byId.get("anthropic")?.apiKeyEnv, "ANTHROPIC_API_KEY");
      assert.equal(byId.get("ollama")?.apiKeyEnv, undefined); // local presets have no key env
    });
  });
});

test("assertProviderBaseUrl allows catalog presets over HTTPS without the remote flag", () => {
  const old = process.env.BUTLER_ALLOW_REMOTE_PROVIDER;
  try {
    delete process.env.BUTLER_ALLOW_REMOTE_PROVIDER;
    for (const preset of POWER_SOURCES) assert.doesNotThrow(() => assertProviderBaseUrl(preset.baseUrl), `preset ${preset.id}`);
    assert.doesNotThrow(() => assertProviderBaseUrl("http://127.0.0.1:11434/v1"));
    assert.throws(() => assertProviderBaseUrl("https://remote.example/v1"), /BUTLER_ALLOW_REMOTE_PROVIDER=1/);
    assert.throws(() => assertProviderBaseUrl("https://api.openai.com/v1/oops"), /BUTLER_ALLOW_REMOTE_PROVIDER=1/);
    assert.throws(() => assertProviderBaseUrl("https://api.openai.com/v1?redirect=evil"), /BUTLER_ALLOW_REMOTE_PROVIDER=1/);
    process.env.BUTLER_ALLOW_REMOTE_PROVIDER = "1";
    assert.doesNotThrow(() => assertProviderBaseUrl("https://remote.example/v1"));
  } finally {
    if (old === undefined) delete process.env.BUTLER_ALLOW_REMOTE_PROVIDER;
    else process.env.BUTLER_ALLOW_REMOTE_PROVIDER = old;
  }
});

test("probePowerSource GETs baseUrl/models with per-type auth and treats non-2xx as unhealthy", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return okResponse();
  }) as typeof fetch;
  await withEnv("OPENAI_API_KEY", SECRET, async () => {
    await probePowerSource(presetForBaseUrl("https://api.openai.com/v1")!, fetchImpl);
  });
  await withEnv("ANTHROPIC_API_KEY", SECRET, async () => {
    await probePowerSource(presetForBaseUrl("https://api.anthropic.com/v1")!, fetchImpl);
  });
  await probePowerSource(presetForBaseUrl("http://127.0.0.1:11434/v1")!, fetchImpl);
  assert.deepEqual(calls.map((call) => call.url), [
    "https://api.openai.com/v1/models",
    "https://api.anthropic.com/v1/models",
    "http://127.0.0.1:11434/v1/models",
  ]);
  const headers = calls.map((call) => new Headers(call.init.headers as HeadersInit));
  assert.equal(headers[0]?.get("authorization"), `Bearer ${SECRET}`);
  assert.equal(headers[0]?.has("x-api-key"), false);
  assert.equal(headers[1]?.get("x-api-key"), SECRET);
  assert.equal(headers[1]?.get("anthropic-version"), "2023-06-01");
  assert.equal(headers[1]?.has("authorization"), false);
  assert.equal(headers[2]?.has("authorization"), false); // local, no key: no auth header at all
  for (const call of calls) {
    assert.ok(call.init.signal, "probe must be abortable");
    assert.equal(call.init.redirect, "error", "a redirect could leak the key to another host");
  }
  const failing = (async () => ({ ok: false, status: 503 }) as unknown as Response) as typeof fetch;
  await assert.rejects(() => probePowerSource(presetForBaseUrl("http://127.0.0.1:11434/v1")!, failing), ProviderHealthError);
  const timingOut = (async (_input: unknown, init?: RequestInit) => {
    const { promise, reject } = Promise.withResolvers<Response>();
    init?.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted due to timeout")));
    return promise;
  }) as typeof fetch;
  await assert.rejects(() => probePowerSource(presetForBaseUrl("http://127.0.0.1:11434/v1")!, timingOut, 50), ProviderHealthError);
});

test("attachProvider with presetId probes first and switches the snapshot on a healthy endpoint", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-attach-preset-"));
  const service = serviceFor(root);
  try {
    await withEnv("ANTHROPIC_API_KEY", SECRET, async () => {
      let probedUrl = "";
      const fetchImpl = (async (input: unknown) => {
        probedUrl = String(input);
        return okResponse();
      }) as typeof fetch;
      const snapshot = await service.attachProvider({ presetId: "anthropic", model: "claude-sonnet-4-5" }, fetchImpl);
      assert.equal(probedUrl, "https://api.anthropic.com/v1/models");
      assert.deepEqual(snapshot, { type: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-5", apiKeyEnv: "ANTHROPIC_API_KEY" });
    });
    // A local preset needs no key and takes none.
    const ollama = await service.attachProvider({ presetId: "ollama", model: "qwen3:4b" }, okFetch);
    assert.deepEqual(ollama, { type: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:4b" });
    // An empty-string model is not "provided".
    await assert.rejects(() => service.attachProvider({ presetId: "ollama", model: "" }, okFetch), TypeError);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("attachProvider with presetId leaves the current provider untouched when the probe fails", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-attach-rollback-"));
  const service = serviceFor(root);
  try {
    const before = service.providerSnapshot();
    const statuses = [{ ok: false, status: 500 }, { ok: false, status: 401 }];
    for (const status of statuses) {
      const failing = (async () => status as unknown as Response) as typeof fetch;
      await withEnv("OPENAI_API_KEY", SECRET, async () => {
        await assert.rejects(() => service.attachProvider({ presetId: "openai", model: "gpt-4o" }, failing), ProviderHealthError);
      });
      assert.deepEqual(service.providerSnapshot(), before, "a failed probe must not change the provider");
    }
    const rejecting = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    await withEnv("DEEPSEEK_API_KEY", SECRET, async () => {
      await assert.rejects(() => service.attachProvider({ presetId: "deepseek", model: "deepseek-chat" }, rejecting), /health probe failed/);
    });
    assert.deepEqual(service.providerSnapshot(), before);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("attachProvider rejects an unknown presetId or a missing key without probing", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-attach-validation-"));
  const service = serviceFor(root);
  try {
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return okResponse();
    }) as typeof fetch;
    await assert.rejects(() => service.attachProvider({ presetId: "nope", model: "m" }, counting), /unknown presetId "nope"/);
    const before = service.providerSnapshot();
    await withEnv("OPENAI_API_KEY", undefined, async () => {
      await assert.rejects(() => service.attachProvider({ presetId: "openai", model: "gpt-4o" }, counting), (error: unknown) => {
        assert.ok(error instanceof TypeError);
        assert.equal((error as Error).message, "missing key: OPENAI_API_KEY");
        return true;
      });
    });
    assert.equal(calls, 0, "a missing key must fail before any network call");
    assert.equal(JSON.stringify(service.providerSnapshot()).includes("OPENAI_API_KEY"), false);
    assert.deepEqual(service.providerSnapshot(), before);
    await service.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GET /v1/power-sources needs the token and returns sources plus the current provider", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-power-sources-"));
  const config = {
    ...defaultConfig(root),
    provider: { type: "openai-compatible" as const, baseUrl: "http://127.0.0.1:11434/v1", model: "config-default" },
    server: { host: "127.0.0.1", port: 0 },
  };
  const handle = await startButlerServer(config, { token: "power-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer power-token", "content-type": "application/json" };
    assert.equal((await fetch(`${base}/v1/power-sources`)).status, 401);
    const response = await fetch(`${base}/v1/power-sources`, { headers });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { sources: Array<{ id: string; keyFound: boolean }>; current: { baseUrl: string; model: string } };
    assert.deepEqual(body.sources.map((entry) => entry.id), ["openai", "anthropic", "deepseek", "ollama", "lmstudio", "nativ"]);
    assert.ok(body.sources.every((entry) => typeof entry.keyFound === "boolean"));
    assert.equal(body.current.baseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(body.current.model, "config-default");
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("POST /v1/provider accepts presetId and maps probe failure to 502 without switching", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-attach-route-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "power-token" });
  const realFetch = globalThis.fetch;
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer power-token", "content-type": "application/json" };
    const stub = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url === "http://127.0.0.1:11434/v1/models") return { ok: false, status: 503 } as unknown as Response;
      if (url === "https://api.anthropic.com/v1/models") return okResponse();
      return realFetch(input as string | URL, init);
    }) as typeof fetch;
    globalThis.fetch = stub;
    const before = (await (await fetch(`${base}/v1/provider`, { headers })).json()) as { provider: Record<string, unknown> };
    // The probe gets 503: the attach fails with 502 provider_outage and the provider stays as it was.
    const unreachable = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ presetId: "ollama", model: "qwen3:4b" }) });
    assert.equal(unreachable.status, 502);
    const unreachableBody = (await unreachable.json()) as { error: { code: string; message: string; hint?: string } };
    assert.equal(unreachableBody.error.code, "provider_outage");
    assert.ok(typeof unreachableBody.error.hint === "string" && unreachableBody.error.hint.length > 0, "an outage needs a hint");
    assert.deepEqual((await (await fetch(`${base}/v1/provider`, { headers })).json()).provider, before.provider);
    // Raw keys are still refused, including on the preset path.
    const rawKey = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ presetId: "openai", model: "gpt-4o", apiKey: SECRET }) });
    assert.equal(rawKey.status, 400);
    const envOverride = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ presetId: "openai", apiKeyEnv: "MY_API_KEY" }) });
    assert.equal(envOverride.status, 400);
    const unknown = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ presetId: "nope", model: "m" }) });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json()).error.code, "invalid_request");
    const missingModel = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ presetId: "openai" }) });
    assert.equal(missingModel.status, 400);
    // Healthy anthropic preset: probe stubbed, so the route flips the provider to anthropic.
    await withEnv("ANTHROPIC_API_KEY", SECRET, async () => {
      const attached = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ presetId: "anthropic", model: "claude-haiku-4-5" }) });
      assert.equal(attached.status, 200);
      const attachedBody = (await attached.json()) as { provider: { type: string; baseUrl: string; model: string; apiKeyEnv?: string } };
      assert.deepEqual(attachedBody.provider, {
        type: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        model: "claude-haiku-4-5",
        apiKeyEnv: "ANTHROPIC_API_KEY",
      });
      assert.equal(JSON.stringify(attachedBody).includes(SECRET), false);
      const listed = (await (await fetch(`${base}/v1/power-sources`, { headers })).json()) as { current: { type: string } };
      assert.equal(listed.current.type, "anthropic");
      // The /v1/provider/attach alias behaves identically.
      const aliased = await fetch(`${base}/v1/provider/attach`, { method: "POST", headers, body: JSON.stringify({ presetId: "anthropic", model: "claude-sonnet-4-5" }) });
      assert.equal(aliased.status, 200);
      assert.equal(((await aliased.json()) as { provider: { model: string } }).provider.model, "claude-sonnet-4-5");
      const aliasedAuth = await fetch(`${base}/v1/provider/attach`);
      assert.equal(aliasedAuth.status, 401);
    });
  } finally {
    globalThis.fetch = realFetch;
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});
