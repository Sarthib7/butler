import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../src/config.js";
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
