import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAppManagedSecrets } from "../src/cli.js";

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 5000): Promise<T> {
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

test("parseAppManagedSecrets accepts a full stdin handoff line", () => {
  const token = "a".repeat(64);
  const secrets = parseAppManagedSecrets(JSON.stringify({ token, apiKeyEnv: "OPENAI_API_KEY", apiKey: "sk-test-key" }));
  assert.equal(secrets.token, token);
  assert.equal(secrets.apiKeyEnv, "OPENAI_API_KEY");
  assert.equal(secrets.apiKey, "sk-test-key");
});

test("parseAppManagedSecrets treats EOF and blank input as no handoff", () => {
  assert.deepEqual(parseAppManagedSecrets(undefined), {});
  assert.deepEqual(parseAppManagedSecrets("   "), {});
});

test("parseAppManagedSecrets rejects malformed handoffs", () => {
  for (const line of [
    "not json",
    "[]",
    '{"token":42}',
    '{"token":""}',
    '{"token":"has space"}',
    '{"apiKeyEnv":"lower_case"}',
    '{"apiKeyEnv":"OPENAI_API_KEY","apiKey":"has space"}',
    '{"token":"ok-token","extra":1}',
  ]) {
    assert.throws(() => parseAppManagedSecrets(line), `expected rejection for ${line}`);
  }
});

test("app-managed daemon takes token and API key from stdin, not the environment", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-cli-stdin-"));
  let seenAuth: string | undefined;
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += String(chunk); });
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        seenAuth = req.headers.authorization;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: `echo ${JSON.parse(body).model}` } }] }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const providerPort = (provider.address() as AddressInfo).port;

  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const child = spawn(process.execPath, [cli, "serve", "--host", "127.0.0.1", "--port", "0", "--app-managed"], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? root,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      BUTLER_PROVIDER_TYPE: "openai-compatible",
      BUTLER_PROVIDER_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
      BUTLER_PROVIDER_API_KEY_ENV: "OPENAI_API_KEY",
      BUTLER_MODEL: "test-model",
      // Deliberately no BUTLER_TOKEN and no OPENAI_API_KEY in the spawn environment.
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed.catch(() => {});
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  const token = `stdin-handoff-token-${"b".repeat(32)}`;
  child.stdin.end(`${JSON.stringify({ token, apiKeyEnv: "OPENAI_API_KEY", apiKey: "sk-stdin-secret" })}\n`);

  let out = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  const base = await Promise.race([
    waitFor(() => out.match(/Butler listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1], 15_000),
    closed.then(() => { throw new Error(`Managed engine exited before readiness: ${errors}`); }),
  ]);

  // The stdin token authenticates; no env token was provided, so a random fallback would 401.
  const unauthorized = await fetch(`${base}/v1/tools`);
  assert.equal(unauthorized.status, 401);
  const authorized = await fetch(`${base}/v1/tools`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(authorized.status, 200);
  await authorized.body?.cancel();

  // A task round-trips through the fake provider, which must see the stdin-supplied API key.
  const started = await fetch(`${base}/v1/tasks`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "say hi", maxSteps: 1 }),
  });
  assert.equal(started.status, 202);
  const { task } = (await started.json()) as { task: { id: string } };
  const finalTask = await waitFor(async () => {
    const response = await fetch(`${base}/v1/tasks/${task.id}`, { headers: { authorization: `Bearer ${token}` } });
    const body = (await response.json()) as { task: { status: string } };
    return ["completed", "failed", "max_steps", "stopped"].includes(body.task.status) ? body.task : undefined;
  }, 20_000);
  assert.equal(finalTask.status, "completed");
  assert.equal(seenAuth, "Bearer sk-stdin-secret");
  assert.doesNotMatch(out + errors, /sk-stdin-secret|stdin-handoff-token|#token=/);
});
