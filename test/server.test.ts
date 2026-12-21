import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

test("the app-managed daemon ignores workspace config and does not print its token", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-managed-"));
  const config = path.join(root, "butler.config.json");
  writeFileSync(config, "invalid JSON");
  const token = "fixture-app-managed-token";
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const child = spawn(process.execPath, [cli, "serve", "--host", "127.0.0.1", "--port", "0", "--app-managed"], {
    cwd: root,
    env: { ...process.env, BUTLER_CONFIG: config, BUTLER_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    rmSync(root, { recursive: true, force: true });
  });
  let out = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  const ready = await Promise.race([
    waitFor(() => out.match(/Butler listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]),
    closed.then(() => { throw new Error(`Managed engine exited before readiness: ${errors}`); }),
  ]);
  const response = await fetch(`${ready}/v1/tools`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  await response.body?.cancel();
  assert.doesNotMatch(out + errors, /fixture-app-managed-token|#token=/);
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

test("authority routes require token auth and keep grants scoped and idempotent", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-authority-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const unauthorized = await fetch(`${base}/v1/authority`);
    assert.equal(unauthorized.status, 401);

    const initialRes = await fetch(`${base}/v1/authority`, { headers });
    assert.equal(initialRes.status, 200);
    const initial = (await initialRes.json() as { authority: { revision: number; autoT2: boolean; grants: Array<{ id: string; tool: string; tier: string }> } }).authority;
    assert.equal(initial.revision, 0);
    assert.equal(initial.autoT2, true);
    assert.equal(initial.grants.length, 8);

    const offRes = await fetch(`${base}/v1/authority`, { method: "POST", headers, body: JSON.stringify({ autoT2: false }) });
    assert.equal(offRes.status, 200);
    assert.equal(((await offRes.json()) as { authority: { revision: number; autoT2: boolean } }).authority.revision, 1);
    const sameRes = await fetch(`${base}/v1/authority`, { method: "POST", headers, body: JSON.stringify({ autoT2: false }) });
    assert.equal(((await sameRes.json()) as { authority: { revision: number } }).authority.revision, 1);
    const badToggle = await fetch(`${base}/v1/authority`, { method: "POST", headers, body: JSON.stringify({ autoT2: false, extra: true }) });
    assert.equal(badToggle.status, 400);

    const t3 = await fetch(`${base}/v1/grants`, { method: "POST", headers, body: JSON.stringify({ tool: "browser.evaluate", tier: "T3" }) });
    assert.equal(t3.status, 400);
    const wrongTier = await fetch(`${base}/v1/grants`, { method: "POST", headers, body: JSON.stringify({ tool: "desktop.open_app", tier: "T2" }) });
    assert.equal(wrongTier.status, 400);

    const addedRes = await fetch(`${base}/v1/grants`, { method: "POST", headers, body: JSON.stringify({ tool: "bash.run", tier: "T2" }) });
    assert.equal(addedRes.status, 200);
    const added = await addedRes.json() as { grant: { id: string }; created: boolean; authority: { revision: number } };
    assert.equal(added.created, true);
    assert.equal(added.authority.revision, 2);
    const duplicateRes = await fetch(`${base}/v1/grants`, { method: "POST", headers, body: JSON.stringify({ tool: "bash.run", tier: "T2" }) });
    const duplicate = await duplicateRes.json() as { grant: { id: string }; created: boolean; authority: { revision: number } };
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.grant.id, added.grant.id);
    assert.equal(duplicate.authority.revision, 2);

    const revokedRes = await fetch(`${base}/v1/grants/${added.grant.id}`, { method: "DELETE", headers });
    assert.equal(revokedRes.status, 200);
    const revoked = await revokedRes.json() as { revoked: boolean; authority: { revision: number } };
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.authority.revision, 3);
    const againRes = await fetch(`${base}/v1/grants/${added.grant.id}`, { method: "DELETE", headers });
    const again = await againRes.json() as { revoked: boolean; authority: { revision: number } };
    assert.equal(again.revoked, false);
    assert.equal(again.authority.revision, 3);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon task auto follows authority and cannot be forced on when authority autoT2 is off", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-auto-"));
  const config = defaultConfig(root);
  config.provider = { type: "openai-compatible", baseUrl: "http://127.0.0.1:9", model: "unreachable-test-provider" };
  const handle = await startButlerServer({ ...config, server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const runTask = async (body: Record<string, unknown>): Promise<string> => {
      const started = await fetch(`${base}/v1/tasks`, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(started.status, 202);
      const task = (await started.json() as { task: { id: string } }).task;
      const finished = await waitFor(() => {
        const current = handle.service.getTask(task.id);
        return current?.endedAt ? current : undefined;
      });
      assert.ok(finished);
      assert.ok(finished.transcriptPath);
      return readFileSync(finished.transcriptPath, "utf8");
    };

    const defaultTranscript = await runTask({ prompt: "default auto", maxSteps: 1 });
    assert.match(defaultTranscript, /"type":"auto_mode"/);
    assert.match(defaultTranscript, /"type":"auto_confirm"/);

    const offRes = await fetch(`${base}/v1/authority`, { method: "POST", headers, body: JSON.stringify({ autoT2: false }) });
    assert.equal(offRes.status, 200);
    const forcedTranscript = await runTask({ prompt: "try force auto", maxSteps: 1, auto: true });
    assert.doesNotMatch(forcedTranscript, /"type":"auto_mode"/);
    assert.doesNotMatch(forcedTranscript, /"type":"auto_confirm"/);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("revoking a seeded T1 grant makes the next direct fs.write ask digest-bound approval", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-revoke-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const first = await fetch(`${base}/v1/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "fs.write", args: { path: "first.txt", content: "one" } }),
    });
    assert.equal(first.status, 200);
    await first.body?.cancel();

    const revoke = await fetch(`${base}/v1/grants/default:T1:fs.write`, { method: "DELETE", headers });
    assert.equal(revoke.status, 200);
    assert.equal(((await revoke.json()) as { revoked: boolean }).revoked, true);

    const pendingCall = fetch(`${base}/v1/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "fs.write", args: { path: "second.txt", content: "two" } }),
    }).then(async (response) => ({ response, body: await response.json() as Record<string, unknown> }));

    const approval = await waitFor(async () => {
      const response = await fetch(`${base}/v1/approvals`, { headers });
      const body = await response.json() as { approvals?: Array<{ digest: string; tier: string }> };
      return body.approvals?.[0];
    });
    assert.equal(approval?.tier, "T1");
    const approve = await fetch(`${base}/v1/approvals/${approval.digest}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approve: true }),
    });
    assert.equal(approve.status, 200);
    const completed = await pendingCall;
    assert.equal(completed.response.status, 200);
    assert.equal((completed.body.action as Record<string, unknown>).status, "executed");
    assert.equal(readFileSync(path.join(root, "second.txt"), "utf8"), "two");
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});
