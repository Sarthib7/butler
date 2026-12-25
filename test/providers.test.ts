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

test("provider errors redact an echoed API key before truncating the response", async (t) => {
  const apiKeyEnv = "BUTLER_TEST_ECHOED_KEY";
  const apiKey = "fixture-private-provider-key";
  process.env[apiKeyEnv] = apiKey;
  t.after(() => { delete process.env[apiKeyEnv]; });
  const config = { baseUrl: "http://local/v1", model: "m", apiKeyEnv };
  await withFetch(async () => new Response("x".repeat(775) + " denied " + apiKey, { status: 401 }), async () => {
    for (const provider of [
      new OpenAiCompatibleProvider({ ...config, type: "openai-compatible" }),
      new AnthropicProvider({ ...config, type: "anthropic" }),
    ]) {
      await assert.rejects(provider.chat({ model: "m", messages: [], tools: [] }), (error: Error) => {
        assert.match(error.message, /401: .*denied \[REDACTED\]/);
        assert.doesNotMatch(error.message, /fixture-private/);
        return true;
      });
    }
  });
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
  assert.equal(config.model, "local");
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
    BUTLER_MODEL: undefined,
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
