import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { get } from "node:http";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../src/config.js";
import { ApprovalBroker } from "../src/runtime/approvals.js";
import { EventBus } from "../src/runtime/events.js";
import { startButlerServer } from "../src/server.js";

async function waitFor<T>(fn: () => Promise<T> | T, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  let last: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for condition: ${String(last)}`);
}

interface StreamedEvent {
  type: string;
  data: Record<string, unknown>;
}

async function connectEventStream(base: string, token: string): Promise<{ events: StreamedEvent[]; close: () => Promise<void> }> {
  const response = await fetch(`${base}/v1/events`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.match(String(response.headers.get("content-type")), /text\/event-stream/);
  const reader = response.body?.getReader();
  assert.ok(reader);
  const events: StreamedEvent[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  const pump = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const type = frame.match(/^event: (.+)$/m)?.[1]?.trim();
        const dataText = frame.match(/^data: (.+)$/m)?.[1];
        if (type && dataText) events.push({ type, data: JSON.parse(dataText) as Record<string, unknown> });
      }
    }
  })().catch(() => {});
  await waitFor(() => events.some((event) => event.type === "snapshot"));
  return {
    events,
    close: async () => {
      await reader.cancel().catch(() => {});
      await pump;
    },
  };
}

test("server requires token auth and serves tool metadata", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const dashboard = await fetch(`${base}/`);
    assert.equal(dashboard.status, 200);
    const unauthorized = await fetch(`${base}/v1/tools`);
    assert.equal(unauthorized.status, 401);
    const queryToken = await fetch(`${base}/v1/tools?token=test-token`);
    assert.equal(queryToken.status, 401);
    const malformed = await fetch(`${base}/v1/tasks`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: "{",
    });
    assert.equal(malformed.status, 400);
    const authorized = await fetch(`${base}/v1/tools`, { headers: { authorization: "Bearer test-token" } });
    assert.equal(authorized.status, 200);
    const body = await authorized.json() as { tools: Array<{ name: string }> };
    assert.ok(body.tools.some((tool) => tool.name === "browser.snapshot"));
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("direct tool call passes through digest-bound approval", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const pendingCall = fetch(`${base}/v1/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "bash.run", args: { command: "printf approved" } }),
    }).then(async (response) => ({ response, body: await response.json() as Record<string, unknown> }));

    const approval = await waitFor(async () => {
      const response = await fetch(`${base}/v1/approvals`, { headers });
      const body = await response.json() as { approvals?: Array<{ digest: string }> };
      return body.approvals?.[0];
    });
    assert.ok(approval);
    const approve = await fetch(`${base}/v1/approvals/${approval.digest}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approve: true, via: "click" }),
    });
    assert.equal(approve.status, 200);
    const completed = await pendingCall;
    assert.equal(completed.response.status, 200);
    const action = completed.body.action as Record<string, unknown>;
    assert.equal(action.status, "executed");
    assert.match(String(action.output), /approved/);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T3 approval over REST requires the typed digest confirmation", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const scratch = path.join(root, "scratchpad");
    mkdirSync(scratch);
    const pendingCall = fetch(`${base}/v1/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "bash.run", args: { command: "rm -rf scratchpad" } }),
    }).then(async (response) => ({ response, body: await response.json() as Record<string, unknown> }));

    const approval = await waitFor(async () => {
      const response = await fetch(`${base}/v1/approvals`, { headers });
      const body = await response.json() as { approvals?: Array<{ digest: string; tier: string }> };
      return body.approvals?.[0];
    });
    assert.ok(approval);
    assert.equal(approval.tier, "T3");

    // A plain POST is a plain API approval. The kernel rejects those for T3.
    const plain = await fetch(`${base}/v1/approvals/${approval.digest}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approve: true }),
    });
    assert.equal(plain.status, 400);
    assert.equal(((await plain.json()) as { error?: { code?: string } }).error?.code, "confirmation_required");

    // Client-asserted via is ignored. Claiming a click does not help.
    const spoofed = await fetch(`${base}/v1/approvals/${approval.digest}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approve: true, via: "click" }),
    });
    assert.equal(spoofed.status, 400);

    // The approval is still pending after both rejected attempts.
    const stillPending = await fetch(`${base}/v1/approvals`, { headers });
    assert.equal(((await stillPending.json()) as { approvals: unknown[] }).approvals.length, 1);

    // Typing the digest prefix is the proof-of-attention the kernel accepts as a key approval.
    const confirmed = await fetch(`${base}/v1/approvals/${approval.digest}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approve: true, confirmation: approval.digest.slice(0, 8) }),
    });
    assert.equal(confirmed.status, 200);
    assert.equal(((await confirmed.json()) as { via?: string }).via, "key");
    const completed = await pendingCall;
    assert.equal(completed.response.status, 200);
    assert.equal((completed.body.action as Record<string, unknown>).status, "executed");
    assert.equal(existsSync(scratch), false);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});


test("event stream requires auth and emits the approval lifecycle", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const unauthenticated = await fetch(`${base}/v1/events`);
    assert.equal(unauthenticated.status, 401);

    const response = await fetch(`${base}/v1/events`, { headers });
    assert.equal(response.status, 200);
    assert.match(String(response.headers.get("content-type")), /text\/event-stream/);
    const reader = response.body?.getReader();
    assert.ok(reader);
    const decoder = new TextDecoder();
    let buffer = "";
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const pump = (async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const type = frame.match(/^event: (.+)$/m)?.[1]?.trim();
          const dataText = frame.match(/^data: (.+)$/m)?.[1];
          if (type && dataText) events.push({ type, data: JSON.parse(dataText) as Record<string, unknown> });
        }
      }
    })().catch(() => {});

    // The initial snapshot arrives before any live event.
    await waitFor(() => events.some((event) => event.type === "snapshot"));

    const pendingCall = fetch(`${base}/v1/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "bash.run", args: { command: "printf events" } }),
    }).then(async (res) => ({ res, body: await res.json() as Record<string, unknown> }));

    const requested = await waitFor(() => events.find((event) => event.type === "approval.requested")) as { type: string; data: Record<string, unknown> };
    assert.equal(typeof requested.data.digest, "string");
    assert.equal(requested.data.tier, "T2");

    const approve = await fetch(`${base}/v1/approvals/${String(requested.data.digest)}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approve: true }),
    });
    assert.equal(approve.status, 200);

    const resolved = await waitFor(() => events.find((event) => event.type === "approval.resolved")) as { type: string; data: Record<string, unknown> };
    assert.equal(resolved.data.approved, true);
    assert.equal(resolved.data.digest, requested.data.digest);

    const completed = await pendingCall;
    assert.equal((completed.body.action as Record<string, unknown>).status, "executed");
    reader.cancel().catch(() => {});
    await pump;
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("event stream snapshot carries current tasks and approvals", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-"));
  const config = defaultConfig(root);
  config.server = { host: "127.0.0.1", port: 0 };
  config.provider = { type: "openai-compatible", baseUrl: "http://127.0.0.1:9", model: "unreachable-test-provider" };
  const handle = await startButlerServer(config, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };

    const task = handle.service.startTask({ prompt: "snapshot probe task", maxSteps: 1 });
    const pendingCall = fetch(`${base}/v1/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "bash.run", args: { command: "printf snapshot" } }),
    }).then(async (res) => ({ res, body: await res.json() as Record<string, unknown> }));
    pendingCall.catch(() => {});
    const digest = await waitFor(async () => {
      const response = await fetch(`${base}/v1/approvals`, { headers });
      const body = await response.json() as { approvals?: Array<{ digest: string }> };
      return body.approvals?.[0]?.digest;
    });

    const stream = await connectEventStream(base, "test-token");
    try {
      const snapshot = stream.events[0];
      assert.ok(snapshot);
      assert.equal(snapshot.type, "snapshot");
      const tasks = snapshot.data.tasks as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(tasks));
      const taskEntry = tasks.find((entry) => entry.id === task.id);
      assert.ok(taskEntry);
      assert.equal(taskEntry.prompt, "snapshot probe task");
      assert.equal(typeof taskEntry.status, "string");
      assert.equal(typeof taskEntry.createdAt, "number");
      assert.equal("actions" in taskEntry, false);
      const approvals = snapshot.data.approvals as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(approvals));
      const approvalEntry = approvals.find((entry) => entry.digest === digest);
      assert.ok(approvalEntry);
      assert.equal(approvalEntry.tier, "T2");
      assert.equal(typeof approvalEntry.readback, "string");
    } finally {
      await stream.close();
    }
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("event stream emits the task lifecycle in order", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-"));
  const config = defaultConfig(root);
  config.server = { host: "127.0.0.1", port: 0 };
  config.provider = { type: "openai-compatible", baseUrl: "http://127.0.0.1:9", model: "unreachable-test-provider" };
  const handle = await startButlerServer(config, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const stream = await connectEventStream(base, "test-token");
    try {
      const created = await fetch(`${base}/v1/tasks`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "lifecycle probe", maxSteps: 1 }),
      });
      assert.equal(created.status, 202);
      const taskId = ((await created.json()) as { task: { id: string } }).task.id;
      const lifecycle = (): StreamedEvent[] =>
        stream.events.filter((event) => (event.type === "task.created" || event.type === "task.updated") && event.data.id === taskId);
      await waitFor(() => lifecycle().some((event) => event.data.endedAt !== undefined));
      const events = lifecycle();
      assert.deepEqual(
        events.map((event) => `${event.type}:${String(event.data.status)}`),
        ["task.created:queued", "task.updated:running", "task.updated:failed"],
      );
      const first = events[0];
      const terminal = events.at(-1);
      assert.ok(first);
      assert.ok(terminal);
      assert.equal(first.data.prompt, "lifecycle probe");
      assert.equal(typeof first.data.atMs, "number");
      assert.equal(typeof terminal.data.finalText, "string");
      assert.match(String(terminal.data.finalText), /./);
      assert.equal(typeof terminal.data.endedAt, "number");
      assert.equal("actions" in terminal.data, false);
    } finally {
      await stream.close();
    }
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("event stream cleans up when the client disconnects", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    assert.equal(handle.service.events.listenerCount, 0);

    const request = get(`${base}/v1/events`, { headers: { authorization: "Bearer test-token" } }, () => {
    });
    request.on("error", () => {});
    await waitFor(() => handle.service.events.listenerCount === 1);

    for (let index = 0; index < 20; index += 1) {
      handle.service.events.emit("test.poke", { index });
      if (index === 4) request.destroy();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await waitFor(() => handle.service.events.listenerCount === 0);

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const stream = await connectEventStream(base, "test-token");
    assert.equal(handle.service.events.listenerCount, 1);
    await stream.close();
    await waitFor(() => handle.service.events.listenerCount === 0);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("event stream drops a client that stops reading", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const socket = connectSocket(handle.port, "127.0.0.1");
    socket.on("error", () => {});
    await once(socket, "connect");
    socket.write(`GET /v1/events HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nAuthorization: Bearer test-token\r\n\r\n`);
    await waitFor(() => handle.service.events.listenerCount === 1);

    const pad = "x".repeat(512);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && handle.service.events.listenerCount > 0) {
      for (let index = 0; index < 200; index += 1) {
        handle.service.events.emit("test.poke", { index, pad });
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(handle.service.events.listenerCount, 0);
    socket.destroy();

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("duplicate approval digest rejection is visible on the event bus", async () => {
  const bus = new EventBus();
  const broker = new ApprovalBroker(undefined, bus);
  const seen: Array<{ type: string; data: Record<string, unknown> }> = [];
  bus.subscribe((event) => seen.push({ type: event.type, data: event.data }));
  const request = { id: 1, digest: "a".repeat(64), readback: "run probe", tier: "T2" as const, needsKey: false, createdAt: Date.now() };
  try {
    const first = broker.request(request);
    const duplicate = await broker.request({ ...request });
    assert.deepEqual(duplicate, { approved: false, via: "api" });
    const rejected = seen.find((event) => event.type === "approval.rejected");
    assert.ok(rejected);
    assert.equal(rejected.data.digest, request.digest);
    assert.match(String(rejected.data.reason), /same digest/);
    assert.equal(seen.some((event) => event.type === "approval.resolved"), false);
    assert.equal(broker.list().length, 1);
    assert.equal(broker.approve(request.digest, "click"), true);
    assert.equal((await first).approved, true);
  } finally {
    broker.cancelAll();
  }
});

test("direct fs.write executes and writes inside workspace", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const response = await fetch(`${base}/v1/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "fs.write", args: { path: "hello.txt", content: "server wrote this" } }),
    });
    assert.equal(response.status, 200);
    assert.equal(readFileSync(path.join(root, "hello.txt"), "utf8"), "server wrote this");
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});
