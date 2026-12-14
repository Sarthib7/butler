import { optionalNumber, requireString, type JsonObject } from "../core/canonical.js";
import { classifyBash } from "../core/policy.js";
import { resolveInsideWorkspace } from "../core/workspace.js";
import { runProcess, sanitizedEnv } from "./process.js";
import type { ToolDefinition, ToolResult } from "./types.js";

function shellArgv(command: string): string[] {
  if (process.platform === "win32") return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command];
  return ["/bin/sh", "-c", command];
}

function summarize(result: Awaited<ReturnType<typeof runProcess>>): string {
  const parts = [`exit ${result.exitCode ?? "none"}`];
  if (result.killed) parts.push(`killed: ${result.killed}`);
  if (result.stdout.trim()) parts.push(`stdout:\n${result.stdout.trimEnd()}`);
  if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr.trimEnd()}`);
  if (!result.stdout.trim() && !result.stderr.trim()) parts.push("no output");
  return parts.join("\n");
}

export const bashTool: ToolDefinition = {
  name: "bash.run",
  description: "Run a shell command inside the workspace. Output is capped. Commands are risk-classified before execution.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: { type: "string", minLength: 1, maxLength: 8000 },
      cwd: { type: "string", description: "Optional working directory inside the workspace" },
      timeoutMs: { type: "number", minimum: 100, maximum: 120000 },
    },
  },
  validate(args) {
    const command = requireString(args, "command");
    if (command.includes("\0")) throw new TypeError("command contains NUL");
    if (command.length > 8000) throw new TypeError("command is too long");
    const timeout = optionalNumber(args, "timeoutMs");
    if (timeout !== undefined && (timeout < 100 || timeout > 120_000)) throw new TypeError("timeoutMs must be 100..120000");
    if (args.cwd !== undefined && typeof args.cwd !== "string") throw new TypeError("cwd must be a string");
  },
  risk(args, context) {
    const cwd = typeof args.cwd === "string" ? args.cwd : ".";
    return classifyBash(requireString(args, "command"), cwd === "." ? context.workspace : undefined);
  },
  readback(args) {
    return `Run shell command: ${requireString(args, "command")}`;
  },
  async execute(args, context): Promise<ToolResult> {
    const command = requireString(args, "command");
    const timeoutMs = optionalNumber(args, "timeoutMs") ?? 30_000;
    const cwdInput = typeof args.cwd === "string" ? args.cwd : ".";
    const cwd = resolveInsideWorkspace(context.workspace, cwdInput);
    const result = await runProcess(shellArgv(command), {
      cwd,
      env: sanitizedEnv(),
      timeoutMs,
      ...(context.signal ? { signal: context.signal } : {}),
    });
    return {
      content: summarize(result),
      untrusted: true,
      data: {
        exitCode: result.exitCode,
        killed: result.killed,
        stdout: result.stdout,
        stderr: result.stderr,
        stdoutTruncated: result.stdoutTruncated,
        stderrTruncated: result.stderrTruncated,
      },
    };
  },
};
