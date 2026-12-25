import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAiCompatibleProvider } from "../src/providers/openai.js";
import { createProvider, providerConfigFromEnv } from "../src/providers/index.js";
import type { ChatMessage } from "../src/providers/types.js";

type FetchInput = Parameters<typeof fetch>[0];

async function withFetch<T>(impl: (input: FetchInput, init?: RequestInit) => Promise<Response>, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function useEnv(t: TestContext, vars: Record<string, string | undefined>): void {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("OpenAI-compatible provider normalizes tool calls", async () => {
  let body: Record<string, unknown> = {};
  const result = await withFetch(
    async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ message: { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "fs__write", arguments: "{\"path\":\"x\",\"content\":\"y\"}" } }] } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
    async () => {
      const provider = new OpenAiCompatibleProvider({ type: "openai-compatible", baseUrl: "http://local/v1", model: "m" });
      return provider.chat({ model: "m", messages: [{ role: "user", content: "hi" }], tools: [] });
    },
  );
  assert.equal(result.toolCalls[0]?.name, "fs__write");
  assert.deepEqual(result.toolCalls[0]?.args, { path: "x", content: "y" });
  assert.equal(body.model, "m");
});

test("OpenAI-compatible requests preserve a custom base path, omit an absent key, and refuse redirects", async () => {
  const provider = new OpenAiCompatibleProvider({
    type: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1/",
    model: "llama3.3:70b",
  });
  await withFetch(async (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:11434/v1/chat/completions");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    assert.equal(JSON.parse(String(init?.body)).model, "llama3.3:70b");
    return new Response('{"choices":[{"message":{"content":"ready"}}]}', { status: 200 });
  }, async () => {
    const response = await provider.chat({ model: "llama3.3:70b", messages: [], tools: [] });
    assert.equal(response.content, "ready");
  });
});

test("Anthropic provider converts assistant tool_use and tool_result blocks", async () => {
  process.env.TEST_ANTHROPIC_KEY = "test-key";
  let body: Record<string, unknown> = {};
  const result = await withFetch(
    async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        content: [
          { type: "text", text: "done" },
          { type: "tool_use", id: "t1", name: "fs__read", input: { path: "x" } },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
    async () => {
      const provider = new AnthropicProvider({ type: "anthropic", baseUrl: "http://local/v1", model: "m", apiKeyEnv: "TEST_ANTHROPIC_KEY" });
      const messages: ChatMessage[] = [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
        { role: "assistant", content: null, toolCalls: [{ id: "t0", name: "fs__read", args: { path: "x" } }] },
        { role: "tool", toolCallId: "t0", name: "fs__read", content: "data" },
      ];
      return provider.chat({ model: "m", messages, tools: [] });
    },
  );
  assert.equal(result.content, "done");
  assert.equal(result.toolCalls[0]?.name, "fs__read");
  assert.equal(body.system, "sys");
  const messages = body.messages as Array<Record<string, unknown>>;
  assert.equal(messages.at(-1)?.role, "user");
  assert.equal((messages.at(-1)?.content as Array<Record<string, unknown>>)[0]?.type, "tool_result");
});

test("provider errors redact an echoed API key and never leak it in message or hint", async (t) => {
  const apiKeyEnv = "BUTLER_TEST_ECHOED_KEY";
  const apiKey = "fixture-private-provider-key";
  process.env[apiKeyEnv] = apiKey;
  t.after(() => { delete process.env[apiKeyEnv]; });
  const config = { baseUrl: "http://local/v1", model: "m", apiKeyEnv };
  for (const body of ["denied " + apiKey, "x".repeat(2000) + " denied " + apiKey]) {
    await withFetch(async () => new Response(body, { status: 401 }), async () => {
      for (const provider of [
        new OpenAiCompatibleProvider({ ...config, type: "openai-compatible" }),
        new AnthropicProvider({ ...config, type: "anthropic" }),
      ]) {
        await assert.rejects(provider.chat({ model: "m", messages: [], tools: [] }), (error: Error & { code?: string; hint?: string }) => {
          assert.equal(error.code, "provider_auth");
          assert.doesNotMatch(error.message, /fixture-private/);
          assert.doesNotMatch(error.hint ?? "", /fixture-private/);
          assert.ok(error.hint && error.hint.length > 0);
          if (body.length < 300) assert.match(error.message, /denied \[REDACTED\]/);
          else assert.ok(error.message.length < 400, "detail must stay bounded");
          return true;
        });
      }
    });
  }
});

test("Anthropic provider refuses HTTP redirects so x-api-key cannot leak", async (t) => {
  process.env.TEST_ANTHROPIC_REDIRECT_KEY = "sk-ant-fixture";
  t.after(() => { delete process.env.TEST_ANTHROPIC_REDIRECT_KEY; });
  let seenRedirect: RequestRedirect | undefined;
  await withFetch(
    async (_input, init) => {
      seenRedirect = init?.redirect;
      return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    async () => {
      const provider = new AnthropicProvider({
        type: "anthropic",
        baseUrl: "http://local/v1",
        model: "m",
        apiKeyEnv: "TEST_ANTHROPIC_REDIRECT_KEY",
      });
      await provider.chat({ model: "m", messages: [], tools: [] });
    },
  );
  assert.equal(seenRedirect, "error");
});

test("BUTLER_PROVIDER=nativ selects the local Nativ preset", (t) => {
  useEnv(t, {
    BUTLER_PROVIDER: "nativ",
    BUTLER_MODEL: undefined,
    BUTLER_PROVIDER_BASE_URL: undefined,
    BUTLER_PROVIDER_API_KEY_ENV: undefined,
  });
  const config = providerConfigFromEnv();
  assert.equal(config.type, "openai-compatible");
  assert.equal(config.baseUrl, "http://127.0.0.1:8080/v1");
  // No model is invented: the user must choose one via BUTLER_MODEL or Setup.
  assert.equal(config.model, "");
  assert.equal(config.apiKeyEnv, undefined);
});

test("explicit provider env vars override the nativ preset", (t) => {
  useEnv(t, {
    BUTLER_PROVIDER: "nativ",
    BUTLER_MODEL: "custom-model",
    BUTLER_PROVIDER_BASE_URL: "http://127.0.0.1:9999/v1",
    BUTLER_PROVIDER_API_KEY_ENV: "BUTLER_TEST_NATIVEV_KEY",
  });
  const config = providerConfigFromEnv();
  assert.equal(config.type, "openai-compatible");
  assert.equal(config.model, "custom-model");
  assert.equal(config.baseUrl, "http://127.0.0.1:9999/v1");
  assert.equal(config.apiKeyEnv, "BUTLER_TEST_NATIVEV_KEY");
});

test("createProvider from the nativ preset chats locally without an auth header", async (t) => {
  useEnv(t, {
    BUTLER_PROVIDER: "nativ",
    BUTLER_MODEL: "local", // explicit user choice; nothing is defaulted
    BUTLER_PROVIDER_BASE_URL: undefined,
    BUTLER_PROVIDER_API_KEY_ENV: undefined,
  });
  const provider = createProvider(providerConfigFromEnv());
  await withFetch(async (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:8080/v1/chat/completions");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    assert.equal(JSON.parse(String(init?.body)).model, "local");
    return new Response('{"choices":[{"message":{"content":"hello"}}]}', { status: 200 });
  }, async () => {
    const response = await provider.chat({ model: "local", messages: [], tools: [] });
    assert.equal(response.content, "hello");
  });
});

test("OpenAI-compatible provider emits image parts as data-URL image_url content", async () => {
  let body: Record<string, unknown> = {};
  const messages: ChatMessage[] = [
    { role: "user", content: "plain" },
    {
      role: "user",
      content: [
        { type: "text", text: "look at this" },
        { type: "image", mediaType: "image/png", data: "aGVsbG8=" },
      ],
    },
    {
      role: "tool",
      toolCallId: "t9",
      name: "desktop__screenshot",
      content: [
        { type: "text", text: "status: executed" },
        { type: "image", mediaType: "image/jpeg", data: "dGh1bQ==" },
      ],
    },
  ];
  await withFetch(
    async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response('{"choices":[{"message":{"content":"ok"}}]}', { status: 200 });
    },
    async () => new OpenAiCompatibleProvider({ type: "openai-compatible", baseUrl: "http://local/v1", model: "m" })
      .chat({ model: "m", messages, tools: [] }),
  );
  const sent = body.messages as Array<Record<string, unknown>>;
  assert.equal(sent[0]?.content, "plain");
  const parts = sent[1]?.content as Array<Record<string, unknown>>;
  assert.deepEqual(parts[0], { type: "text", text: "look at this" });
  assert.deepEqual(parts[1], { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } });
  const toolParts = sent[2]?.content as Array<Record<string, unknown>>;
  assert.equal((toolParts[1]?.image_url as Record<string, unknown>).url, "data:image/jpeg;base64,dGh1bQ==");
});

test("Anthropic provider emits image parts as base64 image sources in user and tool_result blocks", async () => {
  const apiKeyEnv = "BUTLER_TEST_IMAGE_KEY";
  process.env[apiKeyEnv] = "test-key";
  let body: Record<string, unknown> = {};
  const messages: ChatMessage[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "screen?" },
        { type: "image", mediaType: "image/png", data: "aW1nZ3g=" },
      ],
    },
    { role: "assistant", content: "capturing", toolCalls: [{ id: "t1", name: "desktop__screenshot", args: {} }] },
    {
      role: "tool",
      toolCallId: "t1",
      name: "desktop__screenshot",
      content: [
        { type: "text", text: "status: executed" },
        { type: "image", mediaType: "image/png", data: "aW1nZ3k=" },
      ],
    },
  ];
  await withFetch(
    async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response('{"content":[{"type":"text","text":"seen"}]}', { status: 200 });
    },
    async () => new AnthropicProvider({ type: "anthropic", baseUrl: "http://local/v1", model: "m", apiKeyEnv })
      .chat({ model: "m", messages, tools: [] }),
  );
  delete process.env[apiKeyEnv];
  const sent = body.messages as Array<Record<string, unknown>>;
  const userBlocks = sent[0]?.content as Array<Record<string, unknown>>;
  const imageBlock = userBlocks.find((block) => block.type === "image");
  assert.deepEqual(imageBlock?.source, { type: "base64", media_type: "image/png", data: "aW1nZ3g=" });
  const toolResult = sent.at(-1)?.content as Array<Record<string, unknown>>;
  assert.equal(toolResult[0]?.type, "tool_result");
  const nested = toolResult[0]?.content as Array<Record<string, unknown>>;
  assert.deepEqual(nested[0], { type: "text", text: "status: executed" });
  assert.equal(nested[1]?.type, "image");
  assert.deepEqual((nested[1]?.source as Record<string, unknown>).media_type, "image/png");
});

test("Anthropic provider keeps string-content user and tool_result blocks unchanged", async () => {
  const apiKeyEnv = "BUTLER_TEST_STRING_KEY";
  process.env[apiKeyEnv] = "test-key";
  let body: Record<string, unknown> = {};
  const messages: ChatMessage[] = [
    { role: "user", content: "plain ask" },
    { role: "assistant", content: null, toolCalls: [{ id: "s1", name: "fs__read", args: { path: "x" } }] },
    { role: "tool", toolCallId: "s1", name: "fs__read", content: "file data" },
  ];
  await withFetch(
    async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response('{"content":[{"type":"text","text":"ok"}]}', { status: 200 });
    },
    async () => new AnthropicProvider({ type: "anthropic", baseUrl: "http://local/v1", model: "m", apiKeyEnv })
      .chat({ model: "m", messages, tools: [] }),
  );
  delete process.env[apiKeyEnv];
  const sent = body.messages as Array<Record<string, unknown>>;
  const toolResult = sent.at(-1)?.content as Array<Record<string, unknown>>;
  assert.equal(toolResult[0]?.type, "tool_result");
  assert.equal(toolResult[0]?.content, "file data");
});

test("createProvider fails fast with no_provider when nothing is configured", () => {
  assert.throws(
    () => createProvider({ type: "openai-compatible", baseUrl: "", model: "" }),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, "no_provider");
      assert.match(error.message, /Setup/);
      return true;
    },
  );
});

test("createProvider fails fast with no_model when the provider has no chosen model", () => {
  assert.throws(
    () => createProvider({ type: "openai-compatible", baseUrl: "http://127.0.0.1:8080/v1", model: "" }),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, "no_model");
      assert.match(error.message, /Setup/);
      return true;
    },
  );
});

test("BUTLER_PROVIDER=nativ without BUTLER_MODEL fails no_model instead of substituting a model", (t) => {
  useEnv(t, {
    BUTLER_PROVIDER: "nativ",
    BUTLER_MODEL: undefined,
    BUTLER_PROVIDER_BASE_URL: undefined,
    BUTLER_PROVIDER_API_KEY_ENV: undefined,
  });
  assert.throws(() => createProvider(providerConfigFromEnv()), (error: Error & { code?: string }) => {
    assert.equal(error.code, "no_model");
    return true;
  });
});

test("provider HTTP failures get distinct codes and actionable hints (401/403/404/429/5xx)", async (t) => {
  const apiKeyEnv = "BUTLER_TEST_CLASSIFY_KEY";
  process.env[apiKeyEnv] = "fixture-classify-key";
  t.after(() => { delete process.env[apiKeyEnv]; });
  const cases = [
    { status: 401, code: "provider_auth" },
    { status: 403, code: "provider_auth" },
    { status: 404, code: "provider_endpoint" },
    { status: 429, code: "provider_rate_limited" },
    { status: 503, code: "provider_outage" },
  ];
  for (const kind of ["openai-compatible", "anthropic"] as const) {
    for (const { status, code } of cases) {
      await withFetch(async () => new Response("upstream detail", { status }), async () => {
        const config = { type: kind, baseUrl: "http://local/v1", model: "m", apiKeyEnv } as const;
        const provider = kind === "anthropic" ? new AnthropicProvider(config) : new OpenAiCompatibleProvider(config);
        await assert.rejects(provider.chat({ model: "m", messages: [], tools: [] }), (error: Error & { code?: string; hint?: string; status?: number }) => {
          assert.equal(error.code, code, `${kind} HTTP ${status}`);
          assert.ok(typeof error.hint === "string" && error.hint.length > 0, `${kind} HTTP ${status} needs a hint`);
          assert.equal(error.status, 502);
          if (status === 404 && kind === "anthropic") assert.match(error.hint, /\/v1/, "Anthropic 404 must name the /v1 requirement");
          if (status === 401 || status === 403) assert.match(error.hint, new RegExp(apiKeyEnv));
          return true;
        });
      });
    }
  }
});

test("401, 404 and timeout are distinguishable by code; timeouts stay bounded and leak no raw fetch text", async () => {
  const codes = new Set<string>();
  const scenarios: Array<{ status?: number; failure?: Error; code: string }> = [
    { status: 401, code: "provider_auth" },
    { status: 404, code: "provider_endpoint" },
    { failure: Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }), code: "provider_unreachable" },
    { failure: new Error("fetch failed"), code: "provider_unreachable" },
  ];
  for (const scenario of scenarios) {
    await withFetch(async () => {
      if (scenario.failure) throw scenario.failure;
      return new Response("no", { status: scenario.status ?? 500 });
    }, async () => {
      const provider = new OpenAiCompatibleProvider({ type: "openai-compatible", baseUrl: "http://local/v1", model: "m" });
      await assert.rejects(provider.chat({ model: "m", messages: [], tools: [] }), (error: Error & { code?: string; hint?: string }) => {
        assert.equal(error.code, scenario.code);
        assert.ok(typeof error.hint === "string" && error.hint.length > 0);
        assert.doesNotMatch(error.message, /fetch failed/, "raw fetch error text must not surface");
        codes.add(error.code ?? "");
        return true;
      });
    });
  }
  assert.equal(codes.size, 3, "auth, endpoint and unreachable must be distinct codes");
});

test("a configured but absent key env fails before any network call", async (t) => {
  useEnv(t, { BUTLER_TEST_ABSENT_KEY: undefined });
  let calls = 0;
  await withFetch(async () => { calls += 1; return new Response("{}", { status: 200 }); }, async () => {
    const providers = [
      new OpenAiCompatibleProvider({ type: "openai-compatible", baseUrl: "http://local/v1", model: "m", apiKeyEnv: "BUTLER_TEST_ABSENT_KEY" }),
      new AnthropicProvider({ type: "anthropic", baseUrl: "http://local/v1", model: "m", apiKeyEnv: "BUTLER_TEST_ABSENT_KEY" }),
      new AnthropicProvider({ type: "anthropic", baseUrl: "http://local/v1", model: "m" }),
    ];
    for (const provider of providers) {
      await assert.rejects(provider.chat({ model: "m", messages: [], tools: [] }), (error: Error & { code?: string; hint?: string }) => {
        assert.equal(error.code, "missing_key");
        assert.ok(typeof error.hint === "string" && error.hint.length > 0);
        return true;
      });
    }
  });
  assert.equal(calls, 0, "a missing key must fail before any network call");
});

test("a malformed baseUrl fails before any network call", async (t) => {
  const apiKeyEnv = "BUTLER_TEST_BASEURL_KEY";
  process.env[apiKeyEnv] = "fixture-baseurl-key";
  t.after(() => { delete process.env[apiKeyEnv]; });
  let calls = 0;
  await withFetch(async () => { calls += 1; return new Response("{}", { status: 200 }); }, async () => {
    for (const baseUrl of ["not a url", "ftp://local/v1", ""]) {
      for (const provider of [
        new OpenAiCompatibleProvider({ type: "openai-compatible", baseUrl, model: "m" }),
        new AnthropicProvider({ type: "anthropic", baseUrl, model: "m", apiKeyEnv }),
      ]) {
        await assert.rejects(provider.chat({ model: "m", messages: [], tools: [] }), (error: Error & { code?: string; hint?: string }) => {
          assert.equal(error.code, "invalid_base_url", `baseUrl ${JSON.stringify(baseUrl)}`);
          assert.ok(typeof error.hint === "string" && error.hint.length > 0);
          return true;
        });
      }
    }
  });
  assert.equal(calls, 0, "a malformed baseUrl must fail before any network call");
});
