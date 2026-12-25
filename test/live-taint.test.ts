import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../src/config.js";
import { ButlerService } from "../src/runtime/service.js";

const LIVE_BLOB = Buffer.from("live-taint-frame".repeat(24)).toString("base64");

/** Same fake helper contract as test/server.test.ts: one valid NDJSON frame, then stay alive. */
function fakeStreamHelper(root: string): string {
  const file = path.join(root, "fake-butler-ax.js");
  writeFileSync(file, [
    `#!${process.execPath}`,
    "process.stdout.write(JSON.stringify({ t: Date.now(), hash: \"a\".repeat(64), mediaType: \"image/jpeg\", data: " + JSON.stringify(LIVE_BLOB) + " }) + \"\\n\");",
    "setInterval(() => {}, 1_000);",
    "process.on(\"SIGTERM\", () => process.exit(0));",
  ].join("\n"));
  chmodSync(file, 0o755);
  return file;
}

interface Turn {
  content: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
}

/** Loopback openai-compatible provider that answers from a fixed script, one turn per request. */
async function scriptedProvider(turns: Turn[]): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  let turn = 0;
  const server = createServer((req, res) => {
    if (!req.url?.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();
      return;
    }
    const current: Turn = turns[Math.min(turn, turns.length - 1)] ?? { content: "done" };
    turn += 1;
    const message: Record<string, unknown> = { role: "assistant", content: current.content };
    if (current.toolCalls) {
      message.tool_calls = current.toolCalls.map((call, index) => ({
        id: `call_${turn}_${index}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("provider server did not bind a TCP port");
  const port = address.port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      server.close(() => resolve());
      return promise;
    },
  };
}

// Integration pacing, not a race guard: the task, the HTTP provider, and the stream helper child run in real time and the broker exposes no registration event, so fake timers cannot drive this (same harness as test/server.test.ts).
/** Decide every approval the task raises: the stream gate per approveGate, everything else declined. */
async function pumpApprovals(service: ButlerService, approveGate: boolean, done: () => boolean): Promise<void> {
  while (!done()) {
    for (const approval of service.broker.list()) {
      if (approval.readback.startsWith("Watch screen at")) {
        if (approveGate) service.broker.approve(approval.digest, "click");
        else service.broker.decline(approval.digest);
      } else {
        service.broker.decline(approval.digest);
      }
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 5);
    await promise;
  }
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 8000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = fn();
    if (value) return value;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 10);
    await promise;
  }
  throw new Error("timed out waiting for task to finish");
}

test("an active live stream sends T2 writes to approval while T1/T0 stay auto; without a stream T2 stays auto", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-live-taint-"));
  const oldBin = process.env.BUTLER_STREAM_BIN;
  const provider = await scriptedProvider([
    // T2 via hostRisk: overwriting an existing file. With a live stream this must ask approval.
    { content: "", toolCalls: [{ name: "fs__write", args: { path: "existing.txt", content: "model-overwrite", overwrite: true } }] },
    // T1: creating a new file (seeded grant). Reads/writes below T2 stay auto even with a stream.
    { content: "", toolCalls: [{ name: "fs__write", args: { path: "fresh.txt", content: "fresh" } }] },
    // T0 read.
    { content: "", toolCalls: [{ name: "fs__read", args: { path: "existing.txt" } }] },
    { content: "done" },
    // Second task, no stream: the same T2 overwrite must auto-run again.
    { content: "", toolCalls: [{ name: "fs__write", args: { path: "existing.txt", content: "plain-overwrite", overwrite: true } }] },
    { content: "done" },
  ]);
  const config = defaultConfig(root);
  config.provider = { type: "openai-compatible", baseUrl: provider.baseUrl, model: "live-taint-test" };
  const service = new ButlerService(config);
  try {
    writeFileSync(path.join(root, "existing.txt"), "original");
    process.env.BUTLER_STREAM_BIN = fakeStreamHelper(root);
    assert.equal(service.authority.snapshot().autoT2, true, "default authority auto-runs untainted T2");

    const live = service.startTask({ prompt: "watch the screen and update the note", live: true, maxSteps: 6 });
    const pump = pumpApprovals(service, true, () => live.endedAt !== undefined);
    const finished = await waitFor(() => (live.endedAt ? live : undefined));
    await pump;
    assert.equal(finished.error, undefined);
    assert.equal(finished.status, "completed");
    assert.ok(finished.transcriptPath);
    assert.match(readFileSync(finished.transcriptPath, "utf8"), /"type":"stream_start"/);

    const [write, fresh, read] = finished.actions;
    assert.equal(write?.proposal.tool, "fs.write");
    assert.equal(write?.proposal.tier, "T2", "the proposal's base tier is the risk tier");
    assert.equal(write?.tier, "T3", "the kernel raises a tainted T2 to T3");
    assert.equal(write?.status, "declined", "a live stream must send T2 writes to approval, not auto-execution");
    assert.ok(write?.effects.some((effect) => effect.type === "ask_approval" && effect.tier === "T3"), "the kernel must emit ask_approval at the raised tier");
    assert.ok(!write?.effects.some((effect) => effect.type === "execute"), "the T2 write must not auto-execute");
    assert.equal(readFileSync(path.join(root, "existing.txt"), "utf8"), "original");
    assert.equal(fresh?.tier, "T1");
    assert.equal(fresh?.status, "executed", "T1 stays auto while the stream is live");
    assert.equal(readFileSync(path.join(root, "fresh.txt"), "utf8"), "fresh");
    assert.equal(read?.tier, "T0");
    assert.equal(read?.status, "executed", "T0 reads stay auto while the stream is live");

    const plain = service.startTask({ prompt: "update the note", maxSteps: 3 });
    const plainPump = pumpApprovals(service, true, () => plain.endedAt !== undefined);
    await waitFor(() => (plain.endedAt ? plain : undefined));
    await plainPump;
    assert.equal(plain.error, undefined);
    assert.equal(plain.status, "completed");
    assert.equal(plain.actions[0]?.tier, "T2");
    assert.equal(plain.actions[0]?.status, "executed", "without a live stream T2 stays auto");
    assert.equal(readFileSync(path.join(root, "existing.txt"), "utf8"), "plain-overwrite");
  } finally {
    await service.close();
    await provider.close();
    if (oldBin === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = oldBin;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a declined stream gate never taints: T2 keeps auto-executing when no stream started", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-live-taint-decline-"));
  const oldBin = process.env.BUTLER_STREAM_BIN;
  const provider = await scriptedProvider([
    { content: "", toolCalls: [{ name: "fs__write", args: { path: "note.txt", content: "overwritten", overwrite: true } }] },
    { content: "done" },
  ]);
  const config = defaultConfig(root);
  config.provider = { type: "openai-compatible", baseUrl: provider.baseUrl, model: "live-taint-test" };
  const service = new ButlerService(config);
  try {
    writeFileSync(path.join(root, "note.txt"), "original");
    process.env.BUTLER_STREAM_BIN = fakeStreamHelper(root);
    const task = service.startTask({ prompt: "watch then write", live: true, maxSteps: 3 });
    const pump = pumpApprovals(service, false, () => task.endedAt !== undefined);
    const finished = await waitFor(() => (task.endedAt ? task : undefined));
    await pump;
    assert.equal(finished.error, undefined);
    assert.equal(finished.status, "completed");
    assert.equal(finished.actions[0]?.tier, "T2");
    assert.equal(finished.actions[0]?.status, "executed", "no stream means no taint");
    assert.equal(readFileSync(path.join(root, "note.txt"), "utf8"), "overwritten");
    assert.ok(finished.transcriptPath);
    assert.doesNotMatch(readFileSync(finished.transcriptPath, "utf8"), /stream_start/);
  } finally {
    await service.close();
    await provider.close();
    if (oldBin === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = oldBin;
    rmSync(root, { recursive: true, force: true });
  }
});
