import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaultConfig } from "../src/config.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAiCompatibleProvider } from "../src/providers/openai.js";
import type { AssistantResponse, ChatProvider } from "../src/providers/types.js";
import { ActionRunner } from "../src/runtime/actions.js";
import { AgentRunner } from "../src/runtime/agent.js";
import { ApprovalBroker } from "../src/runtime/approvals.js";
import { BrowserSpaceInUseError, ButlerService, type TaskRecord } from "../src/runtime/service.js";
import { startButlerServer } from "../src/server.js";
import { BrowserController } from "../src/tools/browser.js";
import { desktopOpenAppTool } from "../src/tools/desktop.js";

function workspaceFor(t: TestContext): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "butler-telemetry-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  return workspace;
}

function configFor(workspace: string) {
  return {
    ...defaultConfig(workspace),
    provider: { type: "openai-compatible" as const, baseUrl: "http://127.0.0.1:9", model: "test" },
    server: { host: "127.0.0.1", port: 0 },
  };
}

async function waitForTask(record: TaskRecord): Promise<void> {
  const deadline = performance.now() + 3_000;
  while (record.endedAt === undefined && performance.now() < deadline) await delay(5);
  assert.notEqual(record.endedAt, undefined, "task did not finish");
}

function agentFor(t: TestContext, provider: ChatProvider): AgentRunner {
  const runner = new ActionRunner({ workspace: workspaceFor(t), broker: new ApprovalBroker() });
  t.after(() => runner.close());
  return new AgentRunner({ provider, model: "test", actionRunner: runner, taskId: "telemetry" });
}

test("agent telemetry sums exact usage across provider steps and times the tool call", async (t) => {
  const responses: AssistantResponse[] = [
    {
      content: "",
      toolCalls: [{ id: "write", name: "fs__write", args: { path: "note.txt", content: "Telemetry fixture" } }],
      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
    },
    { content: "Done.", toolCalls: [], usage: { inputTokens: 180, outputTokens: 20, totalTokens: 200 } },
  ];
  const agent = agentFor(t, {
    kind: "test",
    async chat() {
      const response = responses.shift();
      assert.ok(response);
      return response;
    },
  });
  const result = await agent.run("Write the fixture note.");
  assert.equal(result.status, "completed");
  assert.equal(result.steps, 2);
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0]?.status, "executed");
  const durationMs = result.actions[0]?.durationMs;
  assert.ok(durationMs !== undefined && durationMs >= 0);
  const { totalDurationMs, totalInferenceMs, steps, ...totals } = result.telemetry;
  assert.deepEqual(totals, {
    totalToolMs: durationMs, inputTokens: 300, outputTokens: 50, totalTokens: 350,
    providerCalls: 2, instantUsed: false,
  });
  assert.ok(totalDurationMs >= 0);
  assert.ok(steps.every(({ inferenceMs }) => inferenceMs >= 0));
  assert.equal(totalInferenceMs, steps[0]!.inferenceMs + steps[1]!.inferenceMs);
  assert.deepEqual(steps.map(({ inferenceMs: _inferenceMs, ...step }) => step), [
    { step: 1, inputTokens: 120, outputTokens: 30, totalTokens: 150, toolCalls: 1 },
    { step: 2, inputTokens: 180, outputTokens: 20, totalTokens: 200, toolCalls: 0 },
  ]);
});

test("instant telemetry records one instant step with no provider calls or tokens", async (t) => {
  const execute = t.mock.method(desktopOpenAppTool, "execute", async () => ({ content: "opened Notes" }));
  const chat = t.mock.fn(async () => { throw new Error("instant commands must not call the provider"); });
  const agent = agentFor(t, { kind: "test", chat });
  const result = await agent.run("open Notes");
  assert.equal(result.status, "completed");
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(chat.mock.callCount(), 0);
  assert.equal(result.telemetry.providerCalls, 0);
  assert.equal(result.telemetry.totalTokens, 0);
  assert.equal(result.telemetry.instantUsed, true);
  assert.deepEqual(result.telemetry.steps, [{ step: 1, inferenceMs: 0, toolCalls: 1, instant: true }]);
});

test("failed provider attempts still return step timing without invented token usage", async (t) => {
  const agent = agentFor(t, {
    kind: "test",
    async chat() { throw new Error("fixture provider failed"); },
  });
  const result = await agent.run("Check the provider.");
  assert.equal(result.status, "failed");
  assert.equal(result.finalText, "fixture provider failed");
  const { telemetry } = result;
  assert.equal(telemetry.providerCalls, 1);
  assert.equal(telemetry.totalTokens, 0);
  assert.equal(telemetry.steps.length, 1);
  assert.ok(telemetry.totalInferenceMs >= 0);
  assert.deepEqual(telemetry.steps[0], { step: 1, inferenceMs: telemetry.totalInferenceMs, toolCalls: 0 });
});

test("OpenAI-compatible and Anthropic adapters report only valid token counts", async (t) => {
  const key = "BUTLER_TELEMETRY_TEST_KEY";
  const original = process.env[key];
  process.env[key] = "fixture";
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  const openai = new OpenAiCompatibleProvider({ type: "openai-compatible", baseUrl: "https://openai.example", model: "test" });
  const anthropic = new AnthropicProvider({ type: "anthropic", baseUrl: "https://anthropic.example", model: "test", apiKeyEnv: key });
  const request = { model: "test", messages: [], tools: [] };
  let openaiUsage: unknown = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 9 };
  let anthropicUsage: unknown = { input_tokens: 3, output_tokens: 4 };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://openai.example/chat/completions") return Response.json({ choices: [], usage: openaiUsage });
    if (url === "https://anthropic.example/messages") return Response.json({ content: [], usage: anthropicUsage });
    throw new Error("unexpected provider URL");
  });
  assert.deepEqual((await openai.chat(request)).usage, { inputTokens: 5, outputTokens: 2, totalTokens: 9 });
  assert.deepEqual((await anthropic.chat(request)).usage, { inputTokens: 3, outputTokens: 4, totalTokens: 7 });
  openaiUsage = { prompt_tokens: 0, completion_tokens: 2 };
  assert.deepEqual((await openai.chat(request)).usage, { inputTokens: 0, outputTokens: 2, totalTokens: 2 });
  openaiUsage = { prompt_tokens: -1, completion_tokens: 2, total_tokens: 1 };
  anthropicUsage = { input_tokens: 3, output_tokens: "4" };
  assert.equal((await openai.chat(request)).usage, undefined);
  assert.equal((await anthropic.chat(request)).usage, undefined);
});

test("browser Space rejects a concurrent task and permits later reuse", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: "Done." } }],
    usage: { prompt_tokens: 10, completion_tokens: 1 },
  }));
  const service = new ButlerService(configFor(workspaceFor(t)));
  t.after(() => service.close());
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closeBrowser = BrowserController.prototype.close;
  t.mock.method(BrowserController.prototype, "close", async function (this: BrowserController) {
    closing.resolve();
    await release.promise;
    await closeBrowser.call(this);
  });
  const options = { prompt: "Inspect the task.", browserSpace: "personal" };
  for (const browserSpace of ["../evil", "My Space", "", "valid\n"]) {
    assert.throws(() => service.startTask({ ...options, browserSpace }), { name: "TypeError", message: /browserSpace must be 1-32/ });
  }
  const first = service.startTask(options);
  try {
    assert.equal(first.browserSpace, "personal");
    assert.throws(() => service.startTask(options), /browser space "personal" is already in use/);
    await closing.promise;
    assert.equal(first.endedAt, undefined);
    const lockPath = path.join(service.config.workspace, ".butler", "browser-spaces", "personal.lock");
    assert.equal(existsSync(lockPath), true);
    assert.throws(() => service.startTask(options), /browser space "personal" is already in use/);
  } finally {
    release.resolve();
    await waitForTask(first);
  }
  assert.equal(first.status, "completed");
  assert.equal(first.telemetry?.totalTokens, 11);
  const second = service.startTask(options);
  await waitForTask(second);
  assert.equal(second.status, "completed");
});

test("POST /v1/tasks returns 400 for invalid Spaces and 409 for occupied Spaces", async (t) => {
  const realFetch = globalThis.fetch;
  const providerResult = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (input === "http://127.0.0.1:9/chat/completions") return providerResult.promise;
    return realFetch(input, init);
  });
  const server = await startButlerServer(configFor(workspaceFor(t)), { token: "fixture" });
  const url = `http://127.0.0.1:${server.port}/v1/tasks`;
  const submit = (browserSpace: unknown) => fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer fixture", "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Inspect the task.", browserSpace }),
  });
  let task: TaskRecord | undefined;
  try {
    for (const space of ["../evil", null, 5]) {
      const invalid = await submit(space);
      assert.equal(invalid.status, 400);
      assert.match((await invalid.json()).error.message, /browserSpace must be 1-32/);
    }
    const allowed = await submit("personal");
    assert.equal(allowed.status, 202);
    const { task: created } = await allowed.json();
    assert.equal(created.browserSpace, "personal");
    task = server.service.getTask(created.id);
    const occupied = await submit("personal");
    assert.equal(occupied.status, 409);
    assert.deepEqual(await occupied.json(), {
      error: {
        code: "browser_space_in_use",
        message: 'browser space "personal" is already in use',
        hint: "Stop the task using that space, or choose a different browserSpace.",
      },
    });
  } finally {
    providerResult.resolve(Response.json({ choices: [{ message: { content: "Done." } }] }));
    if (task) await waitForTask(task);
    await server.close();
  }
});

test("browser Space rejects a lockfile owned by a live process", async (t) => {
  const workspace = workspaceFor(t);
  const service = new ButlerService(configFor(workspace));
  t.after(() => service.close());
  t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [{ message: { content: "Done." } }] }));
  const dir = path.join(workspace, ".butler", "browser-spaces");
  mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, "shared.lock");
  const lock = JSON.stringify({ pid: process.pid, taskId: "other" });
  writeFileSync(lockPath, lock);
  const check = () => service.startTask({ prompt: "Inspect the task.", browserSpace: "shared" });
  assert.throws(check, BrowserSpaceInUseError);
  assert.equal(readFileSync(lockPath, "utf8"), lock);
});

test("browser Space replaces a dead owner's lock and releases its own lock after close", async (t) => {
  const workspace = workspaceFor(t);
  const service = new ButlerService(configFor(workspace));
  t.after(() => service.close());
  const provider = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", () => provider.promise);
  const dir = path.join(workspace, ".butler", "browser-spaces");
  mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, "shared.lock");
  const deadPid = 999999;
  assert.throws(() => process.kill(deadPid, 0), { code: "ESRCH" });
  writeFileSync(lockPath, JSON.stringify({ pid: deadPid, taskId: "stale" }));
  const task = service.startTask({ prompt: "Inspect the task.", browserSpace: "shared" });
  try {
    assert.deepEqual(JSON.parse(readFileSync(lockPath, "utf8")), { pid: process.pid, taskId: task.id });
  } finally {
    provider.resolve(Response.json({ choices: [{ message: { content: "Done." } }] }));
    await waitForTask(task);
  }
  assert.equal(task.status, "completed");
  assert.equal(existsSync(lockPath), false);
});

test("browser Space rechecks the profile path after acquiring the lock", async (t) => {
  const workspace = workspaceFor(t);
  const service = new ButlerService(configFor(workspace));
  t.after(() => service.close());
  const profile = path.join(service.config.workspace, ".butler", "browser-spaces", "shared");
  const destination = path.join(workspace, "fixture");
  mkdirSync(destination);
  const originalWrite = fs.writeFileSync;
  const stub = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
    originalWrite(...args);
    if (typeof args[0] === "number") symlinkSync(destination, profile, "junction");
  });
  syncBuiltinESMExports();
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [{ message: { content: "Done." } }] }));
  let task: TaskRecord;
  try {
    task = service.startTask({ prompt: "Inspect the task.", browserSpace: "shared" });
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
  await waitForTask(task);
  assert.equal(task.status, "failed");
  assert.match(task.error ?? "", /browser space path must contain only directories/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(existsSync(`${profile}.lock`), false);
});
