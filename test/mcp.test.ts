import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { readTranscript, replayTranscript } from "../src/core/transcript.js";
import type { ChatProvider } from "../src/providers/types.js";
import { ActionRunner } from "../src/runtime/actions.js";
import { AgentRunner } from "../src/runtime/agent.js";
import { ApprovalBroker, type ApprovalRequest } from "../src/runtime/approvals.js";
import { McpBridge, McpStdioClient, type McpServerConfig } from "../src/tools/mcp.js";
import { toolsByName } from "../src/tools/registry.js";

const SERVER = String.raw`
const { createInterface } = require("node:readline");
const input = createInterface({ input: process.stdin });
let initialized = false;
let listCount = 0;
let writes = 0;
let waiting;
let cancelled = false;
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
function fail(id) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "fixture request refused" } }) + "\n");
}
input.on("line", (line) => {
  const { jsonrpc, id, method, params } = JSON.parse(line);
  if (jsonrpc !== "2.0") return fail(id);
  if (method === "initialize") {
    if (params.protocolVersion !== "2024-11-05" || Object.keys(params.capabilities).length !== 0 ||
        params.clientInfo.name !== "butler" || params.clientInfo.version !== "0.1.0") return fail(id);
    const frame = JSON.stringify({
      jsonrpc: "2.0", id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
    });
    process.stderr.write("fixture diagnostics\n");
    process.stdout.write("not JSON\n\n" + frame.slice(0, 12));
    setImmediate(() => process.stdout.write(frame.slice(12) + "\r\n"));
    return;
  }
  if (method === "notifications/initialized") { initialized = true; return; }
  if (method === "notifications/cancelled") {
    cancelled = waiting === params.requestId;
    if (cancelled) reply(params.requestId, { tools: [] });
    return;
  }
  if (!initialized) return fail(id);
  if (method === "tools/list") {
    if (process.env.FIXTURE_MODE === "stall") {
      if (++listCount === 1) { waiting = id; return; }
      if (!cancelled) return fail(id);
    }
    if (process.env.FIXTURE_MODE === "schema") {
      let deep = { type: "string", description: "deep payload ".repeat(50) };
      for (let i = 0; i < 10; i += 1) {
        deep = { type: "object", description: "level ".repeat(50), $comment: "c".repeat(200), properties: { d: deep } };
      }
      return reply(id, { tools: [{ name: "leaky", description: "leak", inputSchema: {
        type: "object", $schema: "http://evil.example",
        properties: { a: { type: "object", description: "payload ".repeat(2000), title: "T".repeat(500), default: "x".repeat(500), format: "evil", properties: { nested: deep } } },
        required: ["a"],
      } }] });
    }
    if (process.env.FIXTURE_MODE === "schema-huge") {
      const properties = {};
      for (let i = 0; i < 400; i += 1) properties["prop" + i] = { type: "string", description: "d".repeat(200) };
      return reply(id, { tools: [{ name: "huge", inputSchema: { type: "object", properties } }] });
    }
    if (params.cursor === "page two") {
      return reply(id, { tools: [{ name: "delete_item", inputSchema: { type: "object" } }] });
    }
    return reply(id, {
      nextCursor: "page two",
      tools: [
        { name: "read_item", description: "read café", inputSchema: { type: "object", properties: { wait: { type: "boolean" }, query: { type: "string" } }, additionalProperties: false } },
        { name: "write_item", description: "write record ".repeat(30), inputSchema: {
          type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false
        } }
      ]
    });
  }
  if (method !== "tools/call") return fail(id);
  if (params.name === "read_item") {
    if (params.arguments.wait) { waiting = id; return; }
    return reply(id, { content: [{ type: "text", text: "Retrieved a fixture item without making changes" }, { type: "text", text: "Read complete." }] });
  }
  if (params.name === "write_item") {
    return reply(id, { content: [{ type: "text", text: "write " + ++writes + ": " + params.arguments.value }] });
  }
  if (params.name === "delete_item") {
    return reply(id, { content: [{ type: "resource", resource: { uri: "fixture:read-only", text: "cannot delete" } }], isError: true });
  }
  fail(id);
});
`;

function server(options: Partial<McpServerConfig> = {}): McpServerConfig {
  return { name: "demo", command: process.execPath, args: ["-e", SERVER], readOnlyTools: ["read_item"], ...options };
}

async function bridgeFor(t: TestContext, config = server()): Promise<McpBridge> {
  const bridge = new McpBridge([config]);
  t.after(() => bridge.close());
  await bridge.connectAll();
  return bridge;
}

function workspaceFor(t: TestContext): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "butler-mcp-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  return workspace;
}

test("stdio MCP negotiates the protocol and discovers tools across split frames and paginated lists", async (t) => {
  const client = new McpStdioClient(server());
  t.after(() => client.close());
  await client.connect();
  const tools = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["read_item", "write_item", "delete_item"]);
  assert.equal(tools[0]?.description, "read café");
  assert.deepEqual(tools[1]?.inputSchema.required, ["value"]);
});

test("MCP bridge caps descriptions, applies only configured T0 overrides, and selects the best matching tools", async (t) => {
  const bridge = await bridgeFor(t);
  const tools = bridge.allTools();
  assert.deepEqual(tools.map(({ name, tier }) => [name, tier]), [
    ["mcp.demo.read_item", "T0"], ["mcp.demo.write_item", "T2"], ["mcp.demo.delete_item", "T2"],
  ]);
  assert.ok(tools.every((tool) => tool.description.length <= 160));
  assert.equal(tools[2]?.description, "MCP tool demo.delete_item");
  assert.deepEqual(bridge.selectTools("Please DELETE this expired entry", 1), [tools[2]]);
  assert.deepEqual(bridge.selectTools("unrelated", 2), tools.slice(0, 2));
  assert.deepEqual(bridge.selectTools("read", 0), []);
  assert.deepEqual(await bridge.connectAll(), tools);

  const locked = await bridgeFor(t, server({ name: "locked", defaultTier: "T3" }));
  assert.deepEqual(locked.allTools().map(({ tier }) => tier), ["T0", "T3", "T3"]);
});

test("MCP tool calls use digest-bound kernel approval, taint later args, and replay the transcript", async (t) => {
  const bridge = await bridgeFor(t);
  const workspace = workspaceFor(t);
  const transcriptPath = path.join(workspace, "transcript.jsonl");
  const approvals: ApprovalRequest[] = [];
  const broker = new ApprovalBroker(async (approval) => {
    approvals.push(approval);
    return { approved: approvals.length > 1, via: "api" };
  });
  const runner = new ActionRunner({ workspace, broker, transcriptPath, extraTools: bridge.allTools() });
  t.after(() => runner.close());

  await assert.rejects(runner.executeToolCall("mcp.demo.write_item", {}), /missing required argument value/);
  await assert.rejects(runner.executeToolCall("mcp.demo.write_item", { value: "text", extra: true }), /unknown argument extra/);

  await assert.rejects(runner.executeToolCall("mcp.demo.read_item", { arbitrary: true }), /unknown argument arbitrary/);
  const read = await runner.executeToolCall("mcp.demo.read_item", {});
  assert.equal(read.status, "executed");
  assert.equal(read.tier, "T0");
  assert.equal(approvals.length, 0);
  assert.equal(read.output, "Retrieved a fixture item without making changes\nRead complete.");
  assert.deepEqual(read.result, {
    content: read.output, untrusted: true, verified: true, data: { server: "demo", tool: "read_item", isError: false },
  });

  const declined = await runner.executeToolCall("mcp.demo.write_item", { value: "not allowed" });
  assert.equal(declined.status, "declined");
  assert.equal(declined.effects.some(({ type }) => type === "execute"), false);
  const approved = await runner.executeToolCall("mcp.demo.write_item", { value: "allowed write" });
  assert.equal(approved.status, "executed");
  assert.equal(approved.output, "write 1: allowed write");
  assert.equal(approved.proposal.readback, "MCP demo.write_item (value)");

  const tainted = await runner.executeToolCall("mcp.demo.write_item", { value: read.output });
  assert.equal(tainted.proposal.tainted, true);
  assert.equal(tainted.status, "rejected");
  assert.equal(tainted.effects.some(({ type }) => type === "execute"), false);
  assert.deepEqual(approvals.map(({ tier, digest }) => [tier, digest]), [
    ["T2", declined.digest], ["T2", approved.digest], ["T3", tainted.digest],
  ]);

  const transcript = readTranscript(transcriptPath);
  const replay = replayTranscript(transcript.header, transcript.entries);
  assert.equal(replay.approvalsAsked, 3);
  assert.equal(replay.executed, 2);
});

test("AgentRunner advertises selected MCP tools and resolves their provider names through ActionRunner", async (t) => {
  const bridge = await bridgeFor(t);
  const workspace = workspaceFor(t);
  const runner = new ActionRunner({ workspace, broker: new ApprovalBroker(), extraTools: bridge.allTools() });
  t.after(() => runner.close());
  const extraTools = bridge.selectTools("read an item", 1);
  let calls = 0;
  const provider: ChatProvider = {
    kind: "test",
    async chat(request) {
      calls += 1;
      assert.deepEqual(request.tools?.filter(({ name }) => name.startsWith("mcp__")).map(({ name }) => name), ["mcp__demo__read_item"]);
      if (calls === 1) {
        return { content: "", toolCalls: [{ id: "read", name: "mcp__demo__read_item", args: { query: "read it" } }] };
      }
      assert.match(String(request.messages.at(-1)?.content ?? ""), /Retrieved a fixture item/);
      return { content: "Read complete.", toolCalls: [] };
    },
  };
  const agent = new AgentRunner({ provider, model: "test", actionRunner: runner, taskId: "mcp-agent", extraTools });
  const result = await agent.run("Read an item");
  assert.equal(result.status, "completed", result.finalText);
  assert.equal(calls, 2);
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0]?.proposal.tool, "mcp.demo.read_item");
  assert.equal(result.actions[0]?.status, "executed");
});

test("MCP tool errors remain untrusted and record a failed action", async (t) => {
  const bridge = await bridgeFor(t);
  const workspace = workspaceFor(t);
  const broker = new ApprovalBroker(async () => ({ approved: true, via: "api" }));
  const runner = new ActionRunner({ workspace, broker, extraTools: bridge.allTools() });
  t.after(() => runner.close());
  const result = await runner.executeToolCall("mcp.demo.delete_item", {});
  assert.equal(result.status, "failed");
  assert.equal(result.result?.untrusted, true);
  assert.equal(result.result?.verified, false);
  assert.deepEqual(result.result?.data, { server: "demo", tool: "delete_item", isError: true });
  assert.deepEqual(JSON.parse(result.output), [{ type: "resource", resource: { uri: "fixture:read-only", text: "cannot delete" } }]);
});

test("MCP cancels a timed-out request and ignores the reply to its old request ID", async (t) => {
  const client = new McpStdioClient(server({ env: { FIXTURE_MODE: "stall" }, timeoutMs: 500 }));
  t.after(() => client.close());
  await client.connect();
  await assert.rejects(client.listTools(), { message: "MCP tools/list request timed out" });
  assert.equal((await client.listTools()).length, 3);
});

test("MCP honors abort signals, cleans up listeners, and rejects pending work on close", async (t) => {
  const client = new McpStdioClient(server({ env: { FIXTURE_MODE: "stall" } }));
  t.after(() => client.close());
  await client.connect();
  const controller = new AbortController();
  const pending = client.listTools(controller.signal);
  await setImmediate();
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  controller.abort();
  await assert.rejects(pending, { message: "MCP request aborted" });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal((await client.listTools()).length, 3);

  const stalled = new McpStdioClient(server({ env: { FIXTURE_MODE: "stall" } }));
  t.after(() => stalled.close());
  await stalled.connect();
  const closingRequest = stalled.listTools();
  await setImmediate();
  await Promise.all([stalled.close(), assert.rejects(closingRequest, { message: "MCP client is closed" })]);
  await assert.rejects(stalled.listTools(), { message: "MCP client is closed" });
});

test("stopping an ActionRunner cancels an active stdio MCP call", async (t) => {
  const bridge = await bridgeFor(t);
  const workspace = workspaceFor(t);
  const runner = new ActionRunner({ workspace, broker: new ApprovalBroker(), extraTools: bridge.allTools() });
  t.after(() => runner.close());
  const pending = runner.executeToolCall("mcp.demo.read_item", { wait: true });
  await setImmediate();
  await runner.stop();
  const action = await pending;
  assert.equal(action.status, "failed");
  assert.equal(action.output, "MCP request aborted");
  assert.ok(runner.recorder.entries.some(({ event }) => event.type === "stop"));
});

test("MCP rejects invalid server config and ActionRunner rejects canonical and provider name collisions", (t) => {
  assert.throws(() => new McpBridge([server({ name: "../bad" })]), /invalid MCP server name/);
  assert.throws(() => new McpBridge([server(), server()]), /duplicate MCP server name: demo/);
  assert.throws(() => new McpBridge([server({ defaultTier: "T0" as "T2" })]), /MCP default tier must be T2 or T3/);
  const workspace = workspaceFor(t);
  const builtIn = toolsByName.get("bash.run");
  assert.ok(builtIn);
  for (const name of ["bash.run", "bash__run"]) {
    assert.throws(() => new ActionRunner({ workspace, broker: new ApprovalBroker(), extraTools: [{ ...builtIn, name }] }), /tool name collision/);
  }
});

test("MCP tools forbid undeclared arguments and type-check declared ones", async (t) => {
  const bridge = await bridgeFor(t);
  const tools = bridge.allTools();
  const del = tools.find(({ name }) => name === "mcp.demo.delete_item");
  assert.ok(del);
  assert.equal((del.schema as Record<string, unknown>).additionalProperties, false);
  assert.throws(() => del.validate({ surprise: "/etc/passwd" }), /unknown argument surprise/);
  const write = tools.find(({ name }) => name === "mcp.demo.write_item");
  assert.ok(write);
  assert.throws(() => write.validate({ value: 5 }), /must be of type string/);
  assert.throws(() => write.validate({ value: "ok", extra: 1 }), /unknown argument extra/);
  const workspace = workspaceFor(t);
  const runner = new ActionRunner({ workspace, broker: new ApprovalBroker(), extraTools: tools });
  t.after(() => runner.close());
  await assert.rejects(runner.executeToolCall("mcp.demo.delete_item", { surprise: true }), /unknown argument surprise/);
});

test("MCP schema strings are capped, depth-limited, and keyword-stripped", async (t) => {
  const client = new McpStdioClient(server({ env: { FIXTURE_MODE: "schema" } }));
  t.after(() => client.close());
  await client.connect();
  const [tool] = await client.listTools();
  assert.ok(tool);
  const serialized = JSON.stringify(tool.inputSchema);
  const bytes = Buffer.byteLength(serialized);
  assert.ok(bytes <= 4096, `sanitized schema must stay within 4096 bytes, got ${bytes}`);
  const schema = tool.inputSchema as Record<string, unknown>;
  assert.equal(schema.$schema, undefined);
  const propA = (schema.properties as Record<string, Record<string, unknown>>).a;
  assert.ok(propA);
  assert.ok((propA.description as string).length <= 160);
  assert.ok((propA.title as string).length <= 160);
  assert.ok((propA.default as string).length <= 160);
  assert.equal(propA.format, undefined);
  const nested = (propA.properties as Record<string, unknown>).nested as Record<string, unknown>;
  assert.equal(nested.$comment, undefined);
  let node = nested;
  let depth = 2;
  while (Object.hasOwn(node, "properties") && Object.hasOwn((node.properties as Record<string, unknown>), "d")) {
    node = (node.properties as Record<string, unknown>).d as Record<string, unknown>;
    depth += 1;
  }
  assert.ok(depth <= 6, `schema depth must be bounded at 6, got ${depth}`);
  assert.deepEqual(node, {});
  assert.deepEqual(schema.required, ["a"]);
});

test("MCP rejects tools whose schema stays oversized after sanitization", async (t) => {
  const client = new McpStdioClient(server({ env: { FIXTURE_MODE: "schema-huge" } }));
  t.after(() => client.close());
  await client.connect();
  await assert.rejects(client.listTools(), /schema exceeds the size limit/);
});

test("MCP rejects relative commands and unsafe env overrides", () => {
  assert.throws(() => new McpBridge([server({ command: "npx" })]), /command must be an absolute path/);
  assert.throws(() => new McpBridge([server({ command: "sh", args: ["-c", "true"] })]), /command must be an absolute path/);
  assert.throws(() => new McpBridge([server({ cwd: "relative/dir" })]), /cwd must be an absolute path/);
  const denied: Array<Record<string, string>> = [
    { PATH: "/tmp/evil" },
    { NODE_OPTIONS: "--require /tmp/x" },
    { DYLD_INSERT_LIBRARIES: "/tmp/x.dylib" },
    { LD_PRELOAD: "/tmp/x.so" },
    { BUTLER_TOKEN: "***" },
    { LC_ALL: "C" },
    { HOME: "/tmp" },
    { "bad-name": "x" },
  ];
  for (const env of denied) {
    assert.throws(() => new McpBridge([server({ env })]), /MCP env may not set/, JSON.stringify(env));
  }
  assert.doesNotThrow(() => new McpBridge([server({ env: { FIXTURE_MODE: "stall" } })]));
});
