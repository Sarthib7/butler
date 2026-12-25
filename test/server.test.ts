import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("dashboard is a setup-only console with provider attach and authority controls", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "dash-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const dashboard = await fetch(`${base}/`);
    assert.equal(dashboard.status, 200);
    assert.ok(dashboard.headers.get("content-type")?.includes("text/html"));
    const body = await dashboard.text();
    assert.ok(body.includes("#7aebff"));
    assert.ok(body.includes("location.hash"));
    assert.ok(body.includes("sessionStorage"));
    assert.ok(body.includes("butler-token"));
    assert.ok(body.includes("/v1/local-providers"));
    assert.ok(body.includes('id="providerBase"'));
    assert.ok(body.includes("autoT2"));
    assert.ok(body.includes("Fn + Command"));
    // Setup only: the ops console (task runner, approvals, digest confirmation) is not served here.
    assert.ok(!body.includes("Start task"));
    assert.ok(!body.includes("PENDING APPROVALS"));
    assert.ok(!body.includes("digest.slice(0,8)"));
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider routes require the token and attach only loopback servers", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-provider-"));
  const config = {
    ...defaultConfig(root),
    provider: {
      type: "openai-compatible" as const,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "config-default",
      apiKeyEnv: "TEST_CLOUD_KEY",
    },
    server: { host: "127.0.0.1", port: 0 },
  };
  const handle = await startButlerServer(config, { token: "provider-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer provider-token", "content-type": "application/json" };
    const noAuth = await fetch(`${base}/v1/provider`);
    assert.equal(noAuth.status, 401);
    const initial = await fetch(`${base}/v1/provider`, { headers });
    assert.equal(initial.status, 200);
    const initialBody = (await initial.json()) as { provider: { type: string; baseUrl: string; model: string; apiKeyEnv?: string } };
    assert.equal(initialBody.provider.baseUrl, config.provider.baseUrl);
    assert.equal(initialBody.provider.model, config.provider.model);
    assert.equal(initialBody.provider.apiKeyEnv, "TEST_CLOUD_KEY");
    const remote = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "https://inference.example.com/v1" }) });
    assert.equal(remote.status, 400);
    const remoteBody = (await remote.json()) as { error: { code: string } };
    assert.equal(remoteBody.error.code, "invalid_request");
    const withKey = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "http://127.0.0.1:9/v1", apiKey: "secret" }) });
    assert.equal(withKey.status, 400);
    const unknownKey = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "http://127.0.0.1:9/v1", bogus: 1 }) });
    assert.equal(unknownKey.status, 400);
    const attached = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "http://127.0.0.1:9/v1", model: "m" }) });
    assert.equal(attached.status, 200);
    const attachedBody = (await attached.json()) as { provider: { type: string; baseUrl: string; model: string; apiKeyEnv?: string } };
    assert.equal(attachedBody.provider.type, "openai-compatible");
    assert.equal(attachedBody.provider.baseUrl, "http://127.0.0.1:9/v1");
    assert.equal(attachedBody.provider.model, "m");
    assert.equal("apiKeyEnv" in attachedBody.provider, false);
    const after = await fetch(`${base}/v1/provider`, { headers });
    const afterBody = (await after.json()) as { provider: { baseUrl: string; model: string } };
    assert.equal(afterBody.provider.baseUrl, "http://127.0.0.1:9/v1");
    assert.equal(afterBody.provider.model, "m");
    const locals = await fetch(`${base}/v1/local-providers`, { headers });
    assert.equal(locals.status, 200);
    const localsBody = (await locals.json()) as { servers: unknown };
    assert.ok(Array.isArray(localsBody.servers));
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("dashboard exposes the local model attach card", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-provider-ui-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "dash-token" });
  try {
    const body = await (await fetch(`http://127.0.0.1:${handle.port}/`)).text();
    assert.ok(body.includes("Detect local servers"));
    assert.ok(body.includes("Attach"));
    assert.ok(body.includes("/v1/local-providers"));
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("dashboard exposes the power-source picker wired to the catalog API", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-power-ui-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "dash-token" });
  try {
    const body = await (await fetch(`http://127.0.0.1:${handle.port}/`)).text();
    // Section heading and the token-gated fetch wiring (api() adds the Bearer header).
    assert.ok(body.includes("<h2>Power source</h2>"));
    assert.ok(body.includes("api('/v1/power-sources')"));
    assert.ok(body.includes("presetId:s.id"));
    // Rows render as an ARIA list; status changes are announced; switch buttons are named per row.
    assert.ok(body.includes('id="powerSources" role="list"'));
    assert.ok(body.includes('id="powerStatus"'));
    assert.ok(body.includes('aria-live="polite"'));
    assert.ok(body.includes("Switch power source to "));
    // Key-state vocabulary and the pointer down to the existing Local model card.
    assert.ok(body.includes("key ready"));
    assert.ok(body.includes("Local servers you already run appear below."));
    // The picker sits above the Local model card, which stays intact.
    assert.ok(body.includes("Detect local servers"));
    assert.ok(body.indexOf("<h2>Power source</h2>") < body.indexOf("Detect local servers"));
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("empty or whitespace BUTLER_TOKEN never disables authentication", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-token-"));
  const old = process.env.BUTLER_TOKEN;
  try {
    process.env.BUTLER_TOKEN = "";
    const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } });
    try {
      assert.ok(handle.token.trim().length >= 8, "empty BUTLER_TOKEN must fall back to a generated token");
      const base = `http://127.0.0.1:${handle.port}`;
      const bare = await fetch(`${base}/v1/tools`, { headers: { authorization: "Bearer " } });
      assert.equal(bare.status, 401);
      const missing = await fetch(`${base}/v1/tools`);
      assert.equal(missing.status, 401);
      const good = await fetch(`${base}/v1/tools`, { headers: { authorization: `Bearer ${handle.token}` } });
      assert.equal(good.status, 200);
      await good.body?.cancel();
    } finally {
      await handle.close();
    }
    process.env.BUTLER_TOKEN = "   ";
    const blank = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } });
    try {
      assert.ok(blank.token.trim().length >= 8, "whitespace BUTLER_TOKEN must fall back to a generated token");
      const res = await fetch(`http://127.0.0.1:${blank.port}/v1/tools`, { headers: { authorization: "Bearer    " } });
      assert.equal(res.status, 401);
    } finally {
      await blank.close();
    }
  } finally {
    if (old === undefined) delete process.env.BUTLER_TOKEN; else process.env.BUTLER_TOKEN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-ASCII Authorization header yields 401, not a 500 RangeError", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-nonascii-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const evil = `Bearer \u0080${"x".repeat(9)}`;
    assert.equal(evil.length, "Bearer test-token".length, "same UTF-16 length, different byte length");
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    const req = request({ host: "127.0.0.1", port: handle.port, path: "/v1/tools", headers: { authorization: evil } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
    const status = await promise;
    assert.equal(status, 401);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("internal errors return a fixed body and never leak internal details", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-internal-"));
  const config = defaultConfig(root);
  config.provider = { type: "openai-compatible", baseUrl: "http://127.0.0.1:9", model: "unreachable-test-provider" };
  const handle = await startButlerServer({ ...config, server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const started = await fetch(`${base}/v1/tasks`, { method: "POST", headers, body: JSON.stringify({ prompt: "internal error probe", maxSteps: 1 }) });
    assert.equal(started.status, 202);
    const id = ((await started.json()) as { task: { id: string } }).task.id;
    const finished = await waitFor(() => {
      const current = handle.service.getTask(id);
      return current?.endedAt && current.transcriptPath ? current : undefined;
    });
    assert.ok(finished);
    rmSync(finished.transcriptPath as string);
    const response = await fetch(`${base}/v1/transcripts/${id}`, { headers });
    assert.equal(response.status, 500);
    const body = (await response.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "internal_error");
    assert.equal(body.error.message, "internal error");
    assert.ok(!body.error.message.includes(root));
    assert.ok(!body.error.message.includes("ENOENT"));
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider attach enforces the remote-provider flag and the apiKeyEnv allowlist", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-provider-v4-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  const old = process.env.BUTLER_ALLOW_REMOTE_PROVIDER;
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    delete process.env.BUTLER_ALLOW_REMOTE_PROVIDER;
    const secretEnv = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "AWS_SECRET_ACCESS_KEY" }) });
    assert.equal(secretEnv.status, 400);
    assert.match(((await secretEnv.json()) as { error: { message: string } }).error.message, /apiKeyEnv/);
    const remote = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "https://inference.example.com/v1" }) });
    assert.equal(remote.status, 400);
    const allowed = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "LOCAL_API_KEY" }) });
    assert.equal(allowed.status, 200);
    assert.equal(((await allowed.json()) as { provider: { apiKeyEnv?: string } }).provider.apiKeyEnv, "LOCAL_API_KEY");
    process.env.BUTLER_ALLOW_REMOTE_PROVIDER = "1";
    const opted = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "https://api.openai.com/v1", apiKeyEnv: "BUTLER_CLOUD_KEY" }) });
    assert.equal(opted.status, 200);
    const optedBody = (await opted.json()) as { provider: { baseUrl: string; apiKeyEnv?: string } };
    assert.equal(optedBody.provider.baseUrl, "https://api.openai.com/v1");
    assert.equal(optedBody.provider.apiKeyEnv, "BUTLER_CLOUD_KEY");
  } finally {
    if (old === undefined) delete process.env.BUTLER_ALLOW_REMOTE_PROVIDER; else process.env.BUTLER_ALLOW_REMOTE_PROVIDER = old;
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

const LIVE_BLOB = Buffer.from("watched-screen-bytes".repeat(40)).toString("base64");

function fakeStreamHelper(root: string, pidFile: string): string {
  const file = path.join(root, "fake-butler-ax.js");
  const frames = [0, 1, 2].map((index) => { const data = `${LIVE_BLOB}${index}`; return { hash: createHash("sha256").update(Buffer.from(data, "base64")).digest("hex"), data }; });
  writeFileSync(file, [
    `#!${process.execPath}`,
    "const fs = require(\"node:fs\");",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    "const frames = " + JSON.stringify(frames) + ";",
    "for (const frame of frames) process.stdout.write(JSON.stringify({ t: Date.now(), hash: frame.hash, mediaType: \"image/jpeg\", data: frame.data }) + \"\\n\");",
    "setInterval(() => {}, 1_000);",
    "process.on(\"SIGTERM\", () => process.exit(0));",
  ].join("\n"));
  chmodSync(file, 0o755);
  return file;
}

test("POST /v1/tasks validates live and gates the stream behind one digest-bound approval", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-live-"));
  const old = process.env.BUTLER_STREAM_BIN;
  const config = defaultConfig(root);
  let providerServer: Server | undefined;
  try {
    // Integration pacing, not a race guard: a real node child must boot before it can emit,
    // so the provider answers slowly (400 ms) and the task stays alive until the fake helper
    // has streamed all three frames. Fake timers cannot span processes.
    providerServer = createServer((req, res) => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404);
        res.end();
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "done" } }] }));
      }, 400);
    });
    providerServer.listen(0, "127.0.0.1");
    await once(providerServer, "listening");
    const providerPort = (providerServer.address() as { port: number }).port;
    config.provider = { type: "openai-compatible", baseUrl: `http://127.0.0.1:${providerPort}`, model: "slow-test-provider" };
    const handle = await startButlerServer({ ...config, server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const pidFile = path.join(root, "stream.pid");
    process.env.BUTLER_STREAM_BIN = fakeStreamHelper(root, pidFile);

    const post = async (body: Record<string, unknown>) => fetch(`${base}/v1/tasks`, { method: "POST", headers, body: JSON.stringify(body) });
    const notBoolean = await post({ prompt: "watch", live: "yes" });
    assert.equal(notBoolean.status, 400);
    assert.match(((await notBoolean.json()) as { error: { message: string } }).error.message, /live must be a boolean/);

    const runLive = async (approve: boolean): Promise<string> => {
      const started = await post({ prompt: approve ? "watch the screen" : "watch again", maxSteps: 1, live: true });
      assert.equal(started.status, 202);
      const task = (await started.json()) as { task: { id: string; live?: boolean } };
      assert.equal(task.task.live, true);
      const approval = await waitFor(async () => {
        const response = await fetch(`${base}/v1/approvals`, { headers });
        const body = await response.json() as { approvals?: Array<{ digest: string; readback: string; tier: string }> };
        return body.approvals?.find((entry) => entry.readback.startsWith("Watch screen at"));
      });
      assert.ok(approval);
      assert.equal(approval.tier, "T2");
      assert.equal(approval.readback, "Watch screen at 2 fps for this task; frames go to the model provider each step, never to disk (stop anytime)");
      const decided = await fetch(`${base}/v1/approvals/${approval.digest}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ approve, via: "click" }),
      });
      assert.equal(decided.status, 200);
      const finished = await waitFor(() => {
        const current = handle.service.getTask(task.task.id);
        return current?.endedAt ? current : undefined;
      });
      assert.ok(finished, "the task must finish instead of being killed by the stream decision");
      assert.ok(finished.transcriptPath);
      return readFileSync(finished.transcriptPath, "utf8");
    };

    const declined = await runLive(false);
    assert.match(declined, /"type":"decline"/);
    assert.doesNotMatch(declined, /stream_start/);
    assert.doesNotMatch(declined, /"type":"stream_end"/);

    const approved = await runLive(true);
    assert.match(approved, /"type":"stream_start","fps":2/);
    assert.match(approved, /"type":"stream_end","frames":3/);
    assert.ok(!approved.includes(LIVE_BLOB), "frame payloads must never reach the transcript");
    await waitFor(() => {
      const pid = Number(readFileSync(pidFile, "utf8"));
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });

    const plain = await post({ prompt: "no screen please", maxSteps: 1 });
    assert.equal(plain.status, 202);
    const plainTask = (await plain.json()) as { task: { id: string; live?: boolean } };
    assert.equal(plainTask.task.live, undefined);
    await waitFor(() => handle.service.getTask(plainTask.task.id)?.endedAt !== undefined);
    const pending = await fetch(`${base}/v1/approvals`, { headers });
    const pendingBody = await pending.json() as { approvals?: Array<{ readback: string }> };
    assert.ok(!(pendingBody.approvals ?? []).some((entry) => entry.readback.startsWith("Watch screen at")));
    await handle.close();
  } finally {
    providerServer?.close();
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

const PROVIDER_ENV_KEYS = ["BUTLER_PROVIDER", "BUTLER_PROVIDER_TYPE", "BUTLER_PROVIDER_BASE_URL", "BUTLER_MODEL", "BUTLER_PROVIDER_API_KEY_ENV"] as const;

async function withProviderEnv(vars: Partial<Record<(typeof PROVIDER_ENV_KEYS)[number], string>>, run: () => Promise<void>): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const key of PROVIDER_ENV_KEYS) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
  try {
    await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("unconfigured daemon boots: /health reports no provider and tasks fail fast with no_provider", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-unconfigured-"));
  await withProviderEnv({}, async () => {
    const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      const healthBody = (await health.json()) as { ok: boolean; providerConfigured: boolean };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.providerConfigured, false);
      const provider = (await (await fetch(`${base}/v1/provider`, { headers })).json()) as { provider: { baseUrl: string; model: string } };
      assert.equal(provider.provider.baseUrl, "");
      assert.equal(provider.provider.model, "");
      const sources = await fetch(`${base}/v1/power-sources`, { headers });
      assert.equal(sources.status, 200);
      assert.equal(((await sources.json()) as { sources: unknown[] }).sources.length, 6);
      const started = await fetch(`${base}/v1/tasks`, { method: "POST", headers, body: JSON.stringify({ prompt: "do something" }) });
      assert.equal(started.status, 409);
      const error = ((await started.json()) as { error: { code: string; message: string; hint?: string } }).error;
      assert.equal(error.code, "no_provider");
      assert.match(error.message, /Setup/);
      assert.ok(typeof error.hint === "string" && error.hint.length > 0, "no_provider must carry a hint");
      assert.equal(handle.service.listTasks().length, 0, "a refused task must not be queued");
    } finally {
      await handle.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("a provider without a chosen model fails tasks with no_model; an explicit per-task model runs", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-no-model-"));
  const config = defaultConfig(root);
  config.provider = { type: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "" };
  const handle = await startButlerServer({ ...config, server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const healthBody = (await (await fetch(`${base}/health`)).json()) as { providerConfigured: boolean };
    assert.equal(healthBody.providerConfigured, false);
    const started = await fetch(`${base}/v1/tasks`, { method: "POST", headers, body: JSON.stringify({ prompt: "pick nothing" }) });
    assert.equal(started.status, 409);
    const error = ((await started.json()) as { error: { code: string; message: string; hint?: string } }).error;
    assert.equal(error.code, "no_model");
    assert.match(error.message, /Setup/);
    assert.ok(typeof error.hint === "string" && error.hint.length > 0, "no_model must carry a hint");
    assert.equal(handle.service.listTasks().length, 0, "a refused task must not be queued");
    const explicit = await fetch(`${base}/v1/tasks`, { method: "POST", headers, body: JSON.stringify({ prompt: "explicit model", provider: { model: "explicit-model" }, maxSteps: 1 }) });
    assert.equal(explicit.status, 202, "an explicitly chosen per-task model is a user choice and must run");
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("setup attach while unconfigured selects a provider and /health reflects it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-attach-unconfigured-"));
  await withProviderEnv({}, async () => {
    const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
      const attached = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:4b" }) });
      assert.equal(attached.status, 200);
      const healthBody = (await (await fetch(`${base}/health`)).json()) as { providerConfigured: boolean };
      assert.equal(healthBody.providerConfigured, true);
      const provider = (await (await fetch(`${base}/v1/provider`, { headers })).json()) as { provider: { baseUrl: string; model: string } };
      assert.equal(provider.provider.baseUrl, "http://127.0.0.1:11434/v1");
      assert.equal(provider.provider.model, "qwen3:4b");
    } finally {
      await handle.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("explicit env configuration boots configured and is reported by /health and the snapshot", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-env-configured-"));
  await withProviderEnv({
    BUTLER_PROVIDER_TYPE: "openai-compatible",
    BUTLER_PROVIDER_BASE_URL: "http://127.0.0.1:11434/v1",
    BUTLER_MODEL: "env-chosen",
  }, async () => {
    const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const headers = { authorization: "Bearer test-token" };
      const healthBody = (await (await fetch(`${base}/health`)).json()) as { providerConfigured: boolean };
      assert.equal(healthBody.providerConfigured, true);
      const provider = (await (await fetch(`${base}/v1/provider`, { headers })).json()) as { provider: { baseUrl: string; model: string } };
      assert.equal(provider.provider.baseUrl, "http://127.0.0.1:11434/v1");
      assert.equal(provider.provider.model, "env-chosen");
    } finally {
      await handle.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("user-fixable errors carry an actionable hint in the envelope", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-error-hints-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const unauthorized = await fetch(`${base}/v1/tools`);
    assert.equal(unauthorized.status, 401);
    const unauthBody = (await unauthorized.json()) as { error: { code: string; message: string; hint?: string } };
    assert.equal(unauthBody.error.code, "unauthorized");
    assert.ok(typeof unauthBody.error.hint === "string" && unauthBody.error.hint.length > 0, "unauthorized needs a hint");

    const unknownField = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "http://127.0.0.1:9/v1", bogus: 1 }) });
    assert.equal(unknownField.status, 400);
    const unknownBody = (await unknownField.json()) as { error: { code: string; message: string; hint?: string } };
    assert.equal(unknownBody.error.code, "invalid_request");
    assert.match(unknownBody.error.message, /bogus/, "the offending field name must stay in the message");
    assert.ok(typeof unknownBody.error.hint === "string" && unknownBody.error.hint.length > 0, "invalid_request needs a hint");

    const rawKey = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture-raw-key" }) });
    assert.equal(rawKey.status, 400);
    const rawKeyBody = (await rawKey.json()) as { error: { code: string; message: string; hint?: string } };
    assert.match(rawKeyBody.error.hint ?? "", /apiKeyEnv/);
    assert.ok(!JSON.stringify(rawKeyBody).includes("fixture-raw-key"), "error bodies must never echo key material");
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("attach probe failures are classified: 401 auth vs 404 endpoint vs unreachable, without switching", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-probe-classify-"));
  const handle = await startButlerServer({ ...defaultConfig(root), server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  const realFetch = globalThis.fetch;
  const secret = "fixture-probe-secret-key";
  const previousOpenAi = process.env.OPENAI_API_KEY;
  const previousAnthropic = process.env.ANTHROPIC_API_KEY;
  process.env.OPENAI_API_KEY = secret;
  process.env.ANTHROPIC_API_KEY = secret;
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const before = ((await (await fetch(`${base}/v1/provider`, { headers })).json()) as { provider: Record<string, unknown> }).provider;
    const cases: Array<{ presetId: string; model: string; probeUrl: string; respond: () => Response | never; code: string; hintPattern?: RegExp }> = [
      { presetId: "openai", model: "gpt-4o", probeUrl: "https://api.openai.com/v1/models", respond: () => new Response("denied " + secret, { status: 401 }), code: "provider_auth", hintPattern: /OPENAI_API_KEY/ },
      { presetId: "anthropic", model: "claude-haiku-4-5", probeUrl: "https://api.anthropic.com/v1/models", respond: () => new Response("not found", { status: 404 }), code: "provider_endpoint", hintPattern: /\/v1/ },
      { presetId: "ollama", model: "qwen3:4b", probeUrl: "http://127.0.0.1:11434/v1/models", respond: () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); }, code: "provider_unreachable" },
      { presetId: "lmstudio", model: "local-model", probeUrl: "http://127.0.0.1:1234/v1/models", respond: () => { throw new Error("ECONNREFUSED"); }, code: "provider_unreachable" },
    ];
    const seenCodes = new Set<string>();
    for (const c of cases) {
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        if (String(input) === c.probeUrl) return c.respond();
        return realFetch(input as string | URL, init);
      }) as typeof fetch;
      const response = await fetch(`${base}/v1/provider`, { method: "POST", headers, body: JSON.stringify({ presetId: c.presetId, model: c.model }) });
      assert.equal(response.status, 502, `${c.presetId} probe failure stays a 502`);
      const body = (await response.json()) as { error: { code: string; message: string; hint?: string } };
      assert.equal(body.error.code, c.code, `${c.presetId} probe classification`);
      assert.ok(typeof body.error.hint === "string" && body.error.hint.length > 0, `${c.presetId} needs a hint`);
      if (c.hintPattern) assert.match(body.error.hint, c.hintPattern);
      assert.ok(!JSON.stringify(body).includes(secret), "probe error bodies must never contain key material");
      assert.deepEqual(((await (await fetch(`${base}/v1/provider`, { headers })).json()) as { provider: Record<string, unknown> }).provider, before, "a failed probe must not switch the provider");
      seenCodes.add(body.error.code);
    }
    assert.equal(seenCodes.size, 3, "auth, endpoint and unreachable must be distinguishable at the route");
  } finally {
    globalThis.fetch = realFetch;
    if (previousOpenAi === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previousOpenAi;
    if (previousAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = previousAnthropic;
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("internal errors log a bounded, stack-free line (stderr is persisted to daemon.log)", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-server-log-"));
  const config = defaultConfig(root);
  config.provider = { type: "openai-compatible", baseUrl: "http://127.0.0.1:9", model: "unreachable-test-provider" };
  const handle = await startButlerServer({ ...config, server: { host: "127.0.0.1", port: 0 } }, { token: "test-token" });
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
    const started = await fetch(`${base}/v1/tasks`, { method: "POST", headers, body: JSON.stringify({ prompt: "log probe", maxSteps: 1 }) });
    const id = ((await started.json()) as { task: { id: string } }).task.id;
    const finished = await waitFor(() => {
      const current = handle.service.getTask(id);
      return current?.endedAt && current.transcriptPath ? current : undefined;
    });
    assert.ok(finished);
    rmSync(finished.transcriptPath as string);
    const response = await fetch(`${base}/v1/transcripts/${id}`, { headers });
    assert.equal(response.status, 500);
  } finally {
    console.error = original;
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
  const logged = lines.filter((line) => line.includes("internal server error"));
  assert.equal(logged.length, 1, "exactly one internal-error log line");
  const line = logged[0] as string;
  assert.ok(!line.includes("\n"), "log line must be single-line");
  assert.ok(!/\bat\s+\S+:\d+:\d+/.test(line), "no stack frames");
  assert.ok(!line.includes(root), "no absolute workspace path");
  assert.ok(!/https?:\/\//.test(line), "no URLs");
  assert.ok(line.length <= 300, "bounded length");
});
