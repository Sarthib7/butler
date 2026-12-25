import test from "node:test";
import assert from "node:assert/strict";
import {
  localServerCandidates,
  isLoopbackBaseUrl,
  detectLocalServers,
} from "../src/runtime/localProviders.js";

type FetchCall = { url: string; init: RequestInit };

function jsonResponse(payload: unknown): Response {
  return { ok: true, status: 200, json: async () => payload } as unknown as Response;
}

function notFoundResponse(): Response {
  return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
}

function makeFetch(handler: (url: string, index: number) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const index = calls.length;
    calls.push({ url, init: init ?? {} });
    return handler(url, index);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test("isLoopbackBaseUrl accepts loopback http/https URLs", () => {
  const accepted = [
    "http://localhost:11434/v1",
    "http://127.0.0.1:8080/v1",
    "http://127.5.5.5/v1",
    "http://[::1]:1234/v1",
    "https://Localhost/v1",
  ];
  for (const raw of accepted) {
    assert.equal(isLoopbackBaseUrl(raw), true, `expected loopback: ${raw}`);
  }
});

test("isLoopbackBaseUrl rejects remote, spoofed, credentialed and malformed URLs", () => {
  const rejected = [
    "https://api.openai.com/v1",
    "http://169.254.169.254/v1",
    "http://user:pass@127.0.0.1/v1",
    "file:///tmp/x",
    "not a url",
    "http://127.0.0.1.evil.example/v1",
    "http://0.0.0.0/v1",
  ];
  for (const raw of rejected) {
    assert.equal(isLoopbackBaseUrl(raw), false, `expected rejection: ${raw}`);
  }
});

test("detectLocalServers keeps only reachable servers and inspects each request", async () => {
  const candidate = (index: number) => {
    const c = localServerCandidates[index];
    assert.ok(c, `expected a local server candidate at index ${index}`);
    return c;
  };
  const ollama = candidate(0);
  const lmStudio = candidate(1);
  const nativ = candidate(2);
  for (const failing of ["notFound", "reject"] as const) {
    const { fetchImpl, calls } = makeFetch((url, index) => {
      if (index === 0) return jsonResponse({ data: [{ id: "llama3.2" }, { id: 42 }, { id: "qwen2.5-vl" }] });
      if (index === 2) return jsonResponse({ data: [{ id: "llama3.2" }, { id: 42 }, { id: "qwen2.5-vl" }] });
      if (failing === "notFound") return notFoundResponse();
      return Promise.reject(new Error("ECONNREFUSED"));
    });

    const servers = await detectLocalServers(fetchImpl);

    assert.equal(servers.length, 2, `failure mode ${failing}`);
    assert.deepEqual(
      servers.map((s) => ({ name: s.name, baseUrl: s.baseUrl })),
      [
        { name: ollama.name, baseUrl: ollama.baseUrl },
        { name: nativ.name, baseUrl: nativ.baseUrl },
      ],
    );
    assert.ok(servers[0], "expected the first reachable server");
    assert.ok(servers[1], "expected the second reachable server");
    assert.deepEqual(servers[0].models, ["llama3.2", "qwen2.5-vl"]);
    assert.deepEqual(servers[1].models, ["llama3.2", "qwen2.5-vl"]);

    const call = (index: number) => {
      const c = calls[index];
      assert.ok(c, `expected a fetch call at index ${index}`);
      return c;
    };

    assert.equal(calls.length, 3);
    assert.equal(call(0).url, `${ollama.baseUrl}/models`);
    assert.equal(call(1).url, `${lmStudio.baseUrl}/models`);
    assert.equal(call(2).url, `${nativ.baseUrl}/models`);
    for (const call of calls) {
      assert.ok(call.url.endsWith("/models"), `url should end with /models: ${call.url}`);
      assert.equal(call.init.redirect, "error");
      assert.ok(call.init.signal instanceof AbortSignal, "signal should be an AbortSignal");
    }
  }
});

test("detectLocalServers filters non-string model ids and caps the list at 50", async () => {
  const ids = Array.from({ length: 60 }, (_, i) => `model-${i}`);
  const { fetchImpl } = makeFetch(() =>
    jsonResponse({ data: [{ id: null }, { id: 7 }, ...ids.map((id) => ({ id })), {}] }),
  );

  const servers = await detectLocalServers(fetchImpl);

  assert.equal(servers.length, 3);
  for (const server of servers) {
    assert.equal(server.models.length, 50);
    assert.ok(server.models[0], "expected a first model id");
    assert.ok(server.models[49], "expected a fiftieth model id");
    assert.equal(server.models[0], "model-0");
    assert.equal(server.models[49], "model-49");
    assert.ok(server.models.every((id) => typeof id === "string" && id.length > 0));
  }
});

test("detectLocalServers returns an empty array when every probe fails", async () => {
  const { fetchImpl, calls } = makeFetch(() => Promise.reject(new Error("ECONNREFUSED")));

  const servers = await detectLocalServers(fetchImpl);

  assert.deepEqual(servers, []);
  assert.equal(calls.length, localServerCandidates.length);
});
