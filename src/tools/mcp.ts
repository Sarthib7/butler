import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { capText, type JsonObject } from "../core/canonical.js";
import { sanitizedEnv } from "./process.js";
import type { ToolDefinition } from "./types.js";

export interface McpServerConfig {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  defaultTier?: "T2" | "T3";
  readOnlyTools?: string[];
  timeoutMs?: number;
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: JsonObject;
}

const PROTOCOL_VERSION = "2024-11-05";
const MAX_LINE_CHARS = 1024 * 1024;
const MAX_TOOL_PAGES = 32;

// Spawn hardening (audit V18): MCP config can come from a workspace-writable file, so the spawn
// boundary is absolute-path-only and cannot re-add env names that sanitizedEnv() strips.
const DENIED_ENV_NAMES = new Set([
  "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "SHELL", "USER", "LOGNAME", "TERM", "TZ", "NODE_OPTIONS",
]);
const DENIED_ENV_PREFIXES = ["LC_", "DYLD_", "LD_", "NODE_", "BUTLER_"];

function assertSpawnConfig(config: McpServerConfig): void {
  if (typeof config.command !== "string" || !path.isAbsolute(config.command)) {
    throw new TypeError("MCP command must be an absolute path");
  }
  if (config.args !== undefined && (!Array.isArray(config.args) || config.args.some((arg) => typeof arg !== "string"))) {
    throw new TypeError("MCP args must be an array of strings");
  }
  if (config.cwd !== undefined && (typeof config.cwd !== "string" || !path.isAbsolute(config.cwd))) {
    throw new TypeError("MCP cwd must be an absolute path");
  }
  if (config.env !== undefined) {
    for (const [name, value] of Object.entries(config.env)) {
      if (
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
        DENIED_ENV_NAMES.has(name) ||
        DENIED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
      ) {
        throw new TypeError(`MCP env may not set "${name}"; only non-critical, non-Butler variable names are allowed`);
      }
      if (typeof value !== "string") throw new TypeError(`MCP env value for "${name}" must be a string`);
    }
  }
}

// Schema hardening (audit V19): an MCP server's inputSchema is forwarded to the provider verbatim,
// so every string is capped, nesting is bounded, unknown keywords are stripped, and the serialized
// schema has a hard size limit.
const MAX_SCHEMA_DEPTH = 6;
const MAX_SCHEMA_BYTES = 4096;
const MAX_SCHEMA_PROPERTIES = 64;
const MAX_SCHEMA_REQUIRED = 64;
const MAX_ENUM_ENTRIES = 32;
const MAX_SCHEMA_STRING = 160;
const MAX_TYPE_UNION = 4;

function sanitizeSchema(value: unknown, depth: number): JsonObject {
  if (!isObject(value) || depth >= MAX_SCHEMA_DEPTH) return {};
  const out: JsonObject = {};
  if (typeof value.type === "string") out.type = value.type;
  else if (Array.isArray(value.type) && value.type.length <= MAX_TYPE_UNION && value.type.every((entry) => typeof entry === "string")) out.type = [...value.type] as string[];
  if (typeof value.description === "string") out.description = capText(value.description, MAX_SCHEMA_STRING).text;
  if (typeof value.title === "string") out.title = capText(value.title, MAX_SCHEMA_STRING).text;
  if (typeof value.default === "string") out.default = capText(value.default, MAX_SCHEMA_STRING).text;
  else if (typeof value.default === "number" || typeof value.default === "boolean" || value.default === null) out.default = value.default;
  if (typeof value.additionalProperties === "boolean") out.additionalProperties = value.additionalProperties;
  if (Array.isArray(value.required)) {
    const required = value.required.filter((key): key is string => typeof key === "string").slice(0, MAX_SCHEMA_REQUIRED);
    if (required.length > 0) out.required = required;
  }
  if (Array.isArray(value.enum)) {
    const entries = value.enum
      .filter((entry): entry is string | number | boolean | null => entry === null || typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean")
      .slice(0, MAX_ENUM_ENTRIES)
      .map((entry) => (typeof entry === "string" ? capText(entry, MAX_SCHEMA_STRING).text : entry));
    if (entries.length > 0) out.enum = entries;
  }
  if (isObject(value.properties)) {
    const properties: JsonObject = {};
    for (const [key, prop] of Object.entries(value.properties).slice(0, MAX_SCHEMA_PROPERTIES)) {
      if (key.length <= 128) properties[key] = sanitizeSchema(prop, depth + 1);
    }
    out.properties = properties;
  }
  if (isObject(value.items)) out.items = sanitizeSchema(value.items, depth + 1);
  return out;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface PendingRequest {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

export class McpStdioClient {
  private readonly timeoutMs: number;
  private readonly pending = new Map<number, PendingRequest>();
  private child: ChildProcessWithoutNullStreams | undefined;
  private connecting: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private nextId = 1;
  private buffer = "";

  constructor(private readonly config: McpServerConfig) {
    assertSpawnConfig(config);
    this.timeoutMs = config.timeoutMs ?? 15_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 2_147_483_647) {
      throw new TypeError("MCP timeoutMs must be a positive integer within the timer range");
    }
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("MCP request aborted");
    if (this.closing || (this.connecting && !this.child)) throw new Error("MCP client is closed");
    return this.connecting ??= this.initialize(signal);
  }

  private async initialize(signal?: AbortSignal): Promise<void> {
    const { command, args, cwd, env } = this.config;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args ?? [], {
        ...(cwd !== undefined ? { cwd } : {}),
        env: { ...sanitizedEnv(), ...env },
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      });
    } catch {
      throw new Error("could not start MCP server");
    }
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.readChunk(chunk));
    child.stderr.resume();
    const onError = (): void => {
      this.rejectPending(new Error("MCP server transport error"));
      void this.close();
    };
    child.on("error", onError);
    child.stdin.on("error", onError);
    child.stdout.on("error", onError);
    child.stderr.on("error", onError);
    child.on("close", () => {
      this.child = undefined;
      this.rejectPending(new Error("MCP server exited"));
    });

    try {
      const result = await this.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "butler", version: "0.1.0" },
      }, signal);
      if (!isObject(result) || result.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error("MCP server did not negotiate protocol version 2024-11-05");
      }
      if (signal?.aborted) throw new Error("MCP request aborted");
      if (this.closing || !child.stdin.writable) throw new Error("MCP client is closed");
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private readChunk(chunk: string): void {
    let start = 0;
    while (!this.closing) {
      const newline = chunk.indexOf("\n", start);
      this.buffer += chunk.slice(start, newline === -1 ? undefined : newline);
      if (this.buffer.length > MAX_LINE_CHARS) {
        this.rejectPending(new Error("MCP server exceeded the response size limit"));
        void this.close();
        return;
      }
      if (newline === -1) return;
      const line = this.buffer;
      this.buffer = "";
      start = newline + 1;
      this.receive(line);
    }
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let response: unknown;
    try { response = JSON.parse(line) as unknown; } catch { return; }
    if (!isObject(response) || response.jsonrpc !== "2.0" || response.method !== undefined || typeof response.id !== "number") return;
    const request = this.pending.get(response.id);
    if (request && Object.hasOwn(response, "error")) request.reject(new Error("MCP server returned a JSON-RPC error"));
    else if (request && Object.hasOwn(response, "result")) request.resolve(response.result);
  }

  private request(method: string, params: JsonObject, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new Error("MCP request aborted"));
    const child = this.child;
    if (!child || this.closing || !child.stdin.writable) return Promise.reject(new Error("MCP client is closed"));
    const id = this.nextId++;
    const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      const cleanup = (): boolean => {
        if (!this.pending.delete(id)) return false;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const cancel = (message: string): void => {
        if (!cleanup()) return;
        reject(new Error(message));
        if (method !== "initialize" && !this.closing && child.stdin.writable) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`);
        }
      };
      const onAbort = (): void => cancel("MCP request aborted");
      const timer = setTimeout(() => cancel(`MCP ${method} request timed out`), this.timeoutMs);
      this.pending.set(id, {
        resolve(result) { if (cleanup()) resolve(result); },
        reject(error) { if (cleanup()) reject(error); },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdin.write(frame);
    });
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDescriptor[]> {
    await this.connect(signal);
    const tools: McpToolDescriptor[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const result = await this.request("tools/list", cursor === undefined ? {} : { cursor }, signal);
      if (!isObject(result) || !Array.isArray(result.tools)) throw new Error("invalid MCP tools/list result");
      for (const tool of result.tools) {
        if (!isObject(tool) || typeof tool.name !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name) || !isObject(tool.inputSchema)) {
          throw new Error("invalid MCP tool descriptor");
        }
        const inputSchema = sanitizeSchema(tool.inputSchema, 0);
        if (Buffer.byteLength(JSON.stringify(inputSchema)) > MAX_SCHEMA_BYTES) {
          throw new Error("MCP tool schema exceeds the size limit");
        }
        tools.push({ name: tool.name, description: typeof tool.description === "string" ? tool.description : "", inputSchema });
      }
      if (result.nextCursor === undefined) return tools;
      if (typeof result.nextCursor !== "string" || cursors.has(result.nextCursor)) throw new Error("invalid MCP tools/list cursor");
      cursor = result.nextCursor;
      cursors.add(cursor);
    }
    throw new Error("MCP tools/list exceeded the page limit");
  }

  async callTool(name: string, args: JsonObject, signal?: AbortSignal): Promise<{ content: string; isError: boolean }> {
    await this.connect(signal);
    const result = await this.request("tools/call", { name, arguments: args }, signal);
    if (!isObject(result)) throw new Error("invalid MCP tools/call result");
    const items = Array.isArray(result.content) ? result.content : [];
    const text = items.flatMap((item) => isObject(item) && item.type === "text" && typeof item.text === "string" ? [item.text] : []);
    return { content: text.length ? text.join("\n") : JSON.stringify(result.content ?? result), isError: result.isError === true };
  }

  private rejectPending(error: Error): void {
    for (const request of this.pending.values()) request.reject(error);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.rejectPending(new Error("MCP client is closed"));
    this.buffer = "";
    const child = this.child;
    this.closing = child ? new Promise((resolve) => {
      const kill = setTimeout(() => child.kill("SIGKILL"), 250);
      child.once("close", () => {
        clearTimeout(kill);
        resolve();
      });
      child.stdin.end();
      child.stdout.destroy();
      child.stderr.destroy();
      child.kill();
    }) : Promise.resolve();
    return this.closing;
  }
}

function matchesSchemaType(value: unknown, type: string): boolean {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "object": return isObject(value);
    case "array": return Array.isArray(value);
    case "null": return value === null;
    default: return true;
  }
}

function assertArgType(tool: string, key: string, value: unknown, spec: unknown): void {
  if (!isObject(spec)) return;
  const types = typeof spec.type === "string"
    ? [spec.type]
    : Array.isArray(spec.type)
      ? spec.type.filter((entry): entry is string => typeof entry === "string")
      : [];
  if (types.length > 0 && !types.some((type) => matchesSchemaType(value, type))) {
    throw new TypeError(`${tool}: argument ${key} must be of type ${types.join(" | ")}`);
  }
}

function makeTool(server: McpServerConfig, client: McpStdioClient, tool: McpToolDescriptor, readOnly: Set<string>): ToolDefinition {
  const name = `mcp.${server.name}.${tool.name}`;
  const properties = isObject(tool.inputSchema.properties) ? tool.inputSchema.properties : undefined;
  const required = Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required.filter((key): key is string => typeof key === "string")
    : undefined;
  return {
    name,
    description: capText(tool.description || `MCP tool ${server.name}.${tool.name}`, 160).text,
    tier: readOnly.has(tool.name) ? "T0" : server.defaultTier ?? "T2",
    schema: {
      type: "object",
      properties: properties ?? {},
      // Never trust the remote server's own additionalProperties: undeclared arguments are a
      // smuggling channel straight into tools/call (audit V14).
      additionalProperties: false,
      ...(required ? { required } : {}),
    },
    validate(args) {
      const props = properties ?? {};
      for (const key of Object.keys(args)) {
        if (!Object.hasOwn(props, key)) throw new TypeError(`${name}: unknown argument ${key}`);
        assertArgType(name, key, args[key], props[key]);
      }
      for (const key of required ?? []) {
        if (!Object.hasOwn(args, key) || args[key] === undefined) throw new TypeError(`${name}: missing required argument ${key}`);
      }
    },
    readback: (args) => `MCP ${server.name}.${tool.name} (${capText(Object.keys(args).sort().join(", "), 120).text})`,
    async execute(args, context) {
      const { content, isError } = await client.callTool(tool.name, args, context.signal);
      return { content, verified: !isError, untrusted: true, data: { server: server.name, tool: tool.name, isError } };
    },
  };
}

function keywords(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g));
}

export class McpBridge {
  private readonly servers: Array<{ config: McpServerConfig; client: McpStdioClient }>;
  private tools: ToolDefinition[] = [];
  private connecting: Promise<void> | undefined;
  private closed = false;

  constructor(configs: McpServerConfig[]) {
    const names = new Set<string>();
    this.servers = configs.map((config) => {
      if (typeof config.name !== "string" || !/^[a-z0-9_-]{1,32}$/.test(config.name)) throw new TypeError("invalid MCP server name");
      if (names.has(config.name)) throw new TypeError(`duplicate MCP server name: ${config.name}`);
      if (config.defaultTier !== undefined && config.defaultTier !== "T2" && config.defaultTier !== "T3") {
        throw new TypeError("MCP default tier must be T2 or T3");
      }
      if (config.readOnlyTools !== undefined && (!Array.isArray(config.readOnlyTools) || config.readOnlyTools.some((name) => typeof name !== "string"))) {
        throw new TypeError("MCP readOnlyTools must be an array of tool names");
      }
      names.add(config.name);
      const server = { ...config, readOnlyTools: [...config.readOnlyTools ?? []] };
      return { config: server, client: new McpStdioClient(server) };
    });
  }

  async connectAll(signal?: AbortSignal): Promise<ToolDefinition[]> {
    if (signal?.aborted) throw new Error("MCP request aborted");
    if (this.closed) throw new Error("MCP bridge is closed");
    await (this.connecting ??= this.discover(signal));
    return this.allTools();
  }

  private async discover(signal?: AbortSignal): Promise<void> {
    const tools: ToolDefinition[] = [];
    const names = new Set<string>();
    try {
      for (const { config, client } of this.servers) {
        const readOnly = new Set(config.readOnlyTools ?? []);
        for (const descriptor of await client.listTools(signal)) {
          const tool = makeTool(config, client, descriptor, readOnly);
          if (names.has(tool.name)) throw new Error(`duplicate MCP tool name: ${tool.name}`);
          names.add(tool.name);
          tools.push(tool);
        }
      }
      if (this.closed) throw new Error("MCP bridge is closed");
      this.tools = tools;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  allTools(): ToolDefinition[] {
    return [...this.tools];
  }

  selectTools(prompt: string, maxTools = 12): ToolDefinition[] {
    const terms = keywords(prompt);
    return this.tools
      .map((tool) => ({ tool, score: [...keywords(`${tool.name.slice(4)} ${tool.description}`)].filter((term) => terms.has(term)).length }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(0, maxTools))
      .map(({ tool }) => tool);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.tools = [];
    await Promise.all(this.servers.map(({ client }) => client.close()));
  }
}
