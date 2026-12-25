import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { optionalNumber, requireString, type JsonObject } from "../core/canonical.js";
import { isButlerStatePath } from "../core/policy.js";
import { relativeInsideWorkspace, resolveInsideWorkspace } from "../core/workspace.js";
import type { ToolContext, ToolDefinition, ToolResult, ToolRisk } from "./types.js";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function requiredPath(args: JsonObject): string {
  const pathname = requireString(args, "path");
  if (pathname.includes("\0")) throw new TypeError("path contains NUL");
  return pathname;
}

/** Workspace files that configure Butler or git itself; writes always need T3 approval, even in auto mode. */
function isControlFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const segments = normalized.split("/");
  return segments[segments.length - 1] === "butler.config.json" || segments.includes(".git");
}

function stateReadRisk(tool: string, context: ToolContext, input: string): ToolRisk {
  try {
    const pathname = resolveInsideWorkspace(context.workspace, input);
    if (isButlerStatePath(relativeInsideWorkspace(context.workspace, pathname))) {
      return { tier: "T3", reason: "the read targets Butler runtime state", refusal: `${tool} cannot expose Butler runtime state; it holds transcripts, browser profiles, and authority material` };
    }
    return { tier: "T0", reason: "reads workspace files" };
  } catch {
    return { tier: "T3", reason: "read target could not be resolved" };
  }
}

export const fsReadTool: ToolDefinition = {
  name: "fs.read",
  description: "Read a UTF-8 file inside the workspace. Output is capped and marked untrusted.",
  tier: "T0",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: { type: "string" },
      maxBytes: { type: "number", minimum: 1, maximum: 65536 },
    },
  },
  validate(args) {
    requiredPath(args);
    const maxBytes = optionalNumber(args, "maxBytes");
    if (maxBytes !== undefined && (maxBytes < 1 || maxBytes > 65_536)) throw new TypeError("maxBytes must be 1..65536");
  },
  risk: (args, context) => stateReadRisk("fs.read", context, requiredPath(args)),
  readback: (args) => `Read file ${requiredPath(args)}`,
  async execute(args, context): Promise<ToolResult> {
    const pathname = resolveInsideWorkspace(context.workspace, requiredPath(args));
    if (isButlerStatePath(relativeInsideWorkspace(context.workspace, pathname))) {
      throw new Error("fs.read cannot expose Butler runtime state");
    }
    const maxBytes = optionalNumber(args, "maxBytes") ?? 16_384;
    const totalBytes = statSync(pathname).size;
    const toRead = Math.min(totalBytes, maxBytes);
    const buffer = Buffer.allocUnsafe(toRead);
    const fd = openSync(pathname, "r");
    let offset = 0;
    try {
      while (offset < toRead) {
        const bytesRead = readSync(fd, buffer, offset, toRead - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
    } finally {
      closeSync(fd);
    }
    const truncated = totalBytes > maxBytes;
    const text = buffer.subarray(0, offset).toString("utf8");
    return {
      content: text,
      untrusted: true,
      data: {
        path: relativeInsideWorkspace(context.workspace, pathname),
        bytes: totalBytes,
        truncated,
      },
    };
  },
};

export const fsListTool: ToolDefinition = {
  name: "fs.list",
  description: "List files inside a workspace directory. Non-recursive by default and capped at 200 entries.",
  tier: "T0",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      path: { type: "string" },
      recursive: { type: "boolean" },
    },
  },
  validate(args) {
    if (args.path !== undefined) requiredPath(args);
    if (args.recursive !== undefined && typeof args.recursive !== "boolean") throw new TypeError("recursive must be boolean");
  },
  risk: (args, context) => stateReadRisk("fs.list", context, typeof args.path === "string" ? args.path : "."),
  readback: (args) => `List files in ${typeof args.path === "string" ? args.path : "."}`,
  async execute(args, context): Promise<ToolResult> {
    const input = typeof args.path === "string" ? args.path : ".";
    const root = resolveInsideWorkspace(context.workspace, input);
    if (isButlerStatePath(relativeInsideWorkspace(context.workspace, root))) {
      throw new Error("fs.list cannot expose Butler runtime state");
    }
    const recursive = args.recursive === true;
    const rows: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (rows.length >= 200) return;
        const full = path.join(dir, entry.name);
        const rel = relativeInsideWorkspace(context.workspace, full);
        if (isButlerStatePath(rel)) continue;
        rows.push(`${entry.isDirectory() ? "dir " : "file"} ${rel}`);
        if (recursive && entry.isDirectory() && rows.length < 200) walk(full);
      }
    };
    if (!statSync(root).isDirectory()) throw new Error(`not a directory: ${input}`);
    walk(root);
    return {
      content: rows.join("\n"),
      untrusted: true,
      data: { entries: rows as unknown as JsonObject[], truncated: rows.length >= 200 },
    };
  },
};

export const fsWriteTool: ToolDefinition = {
  name: "fs.write",
  description: "Write a UTF-8 file inside the workspace using an atomic rename. Existing files require overwrite:true.",
  tier: "T1",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["path", "content"],
    properties: {
      path: { type: "string" },
      content: { type: "string", maxLength: 1048576 },
      overwrite: { type: "boolean" },
    },
  },
  validate(args) {
    requiredPath(args);
    requireString(args, "content");
    if ((args.content as string).length > 1_048_576) throw new TypeError("content is too large");
    if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") throw new TypeError("overwrite must be boolean");
  },
  risk(args, context) {
    try {
      const pathname = resolveInsideWorkspace(context.workspace, requiredPath(args));
      const relative = relativeInsideWorkspace(context.workspace, pathname);
      if (isButlerStatePath(relative)) {
        return { tier: "T3", reason: "the write targets Butler runtime state", refusal: "fs.write cannot modify Butler runtime state; it holds the audit transcripts" };
      }
      if (isControlFile(relative)) {
        return { tier: "T3", reason: "the write targets a workspace control file (Butler config or git metadata)" };
      }
      const exists = statSync(pathname, { throwIfNoEntry: false }) !== undefined;
      return { tier: exists ? "T2" : "T1", reason: exists ? "overwrites an existing file" : "creates a new file" };
    } catch {
      return { tier: "T2", reason: "write target could not be resolved" };
    }
  },
  readback: (args) => `Write file ${requiredPath(args)} (${(args.content as string).length} characters)`,
  async execute(args, context): Promise<ToolResult> {
    const pathname = resolveInsideWorkspace(context.workspace, requiredPath(args));
    if (isButlerStatePath(relativeInsideWorkspace(context.workspace, pathname))) {
      throw new Error("fs.write cannot modify Butler runtime state");
    }
    const content = requireString(args, "content");
    const exists = statSync(pathname, { throwIfNoEntry: false }) !== undefined;
    if (exists && args.overwrite !== true) throw new Error("file exists; pass overwrite:true to replace it");
    mkdirSync(path.dirname(pathname), { recursive: true });
    const temporary = `${pathname}.butler-${process.pid}-${Math.random().toString(16).slice(2)}.tmp`;
    writeFileSync(temporary, content, "utf8");
    renameSync(temporary, pathname);
    const actual = readFileSync(pathname, "utf8");
    const verified = actual === content;
    return {
      content: verified ? `wrote ${relativeInsideWorkspace(context.workspace, pathname)}` : `write verification failed for ${pathname}`,
      verified,
      data: {
        path: relativeInsideWorkspace(context.workspace, pathname),
        bytes: Buffer.byteLength(content, "utf8"),
        sha256: sha256(content),
        overwritten: exists,
      },
    };
  },
};
