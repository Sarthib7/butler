import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { optionalNumber, requireString, type JsonObject } from "../core/canonical.js";
import { classifyBash, isButlerStatePath } from "../core/policy.js";
import { relativeInsideWorkspace, resolveInsideWorkspace } from "../core/workspace.js";
import { runProcess, sanitizedEnv, type ProcessResult } from "./process.js";
import type { ToolDefinition, ToolResult, VmCallOptions, VmToolHost } from "./types.js";

const defaultVmSshScript = fileURLToPath(new URL("../../macos/ButlerVM/scripts/vm-ssh.sh", import.meta.url));

function remoteFailure(action: string, result: ProcessResult): Error {
  const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode ?? "none"}`;
  return new Error(`${action} failed: ${detail}`);
}

function requireSuccess(action: string, result: ProcessResult): void {
  if (result.exitCode !== 0 || result.killed) throw remoteFailure(action, result);
}

function summarize(result: ProcessResult): string {
  const parts = [`exit ${result.exitCode ?? "none"}`];
  if (result.killed) parts.push(`killed: ${result.killed}`);
  if (result.stdout.trim()) parts.push(`stdout:\n${result.stdout.trimEnd()}`);
  if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr.trimEnd()}`);
  if (!result.stdout.trim() && !result.stderr.trim()) parts.push("no output");
  return parts.join("\n");
}

export class SshVmHost implements VmToolHost {
  private readonly scriptPath: string;

  constructor(private readonly workspace: string, scriptPath?: string) {
    this.scriptPath = scriptPath ?? process.env.BUTLER_VM_SSH ?? defaultVmSshScript;
  }

  private runRemote(script: string, options: VmCallOptions): Promise<ProcessResult> {
    return runProcess(["bash", this.scriptPath, "bash", "-s"], {
      cwd: this.workspace,
      env: sanitizedEnv(),
      timeoutMs: options.timeoutMs,
      stdin: script,
      ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  exec(command: string, options: VmCallOptions): Promise<ProcessResult> {
    return this.runRemote(`export DISPLAY=:0\n${command}\n`, options);
  }

  typeText(text: string, options: VmCallOptions): Promise<ProcessResult> {
    const encoded = Buffer.from(text, "utf8").toString("base64");
    return this.runRemote(`set -euo pipefail\nexport DISPLAY=:0\nprintf %s '${encoded}' | base64 -d | xdotool type --clearmodifiers --file -\n`, options);
  }

  click(x: number, y: number, button: number, options: VmCallOptions): Promise<ProcessResult> {
    return this.runRemote(`set -euo pipefail\nexport DISPLAY=:0\nxdotool mousemove ${x} ${y} click ${button}\n`, options);
  }

  screenshotBase64(options: VmCallOptions): Promise<ProcessResult> {
    return this.runRemote("set -euo pipefail\nexport DISPLAY=:0\nscrot -o - | base64 -w0\n", {
      ...options,
      maxOutputBytes: options.maxOutputBytes ?? 8 * 1024 * 1024,
    });
  }
}

export const vmExecTool: ToolDefinition = {
  name: "vm.exec",
  description: "Run a shell command inside the Butler Linux VM. Output is capped and marked untrusted.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: { type: "string", minLength: 1, maxLength: 8000 },
      timeoutMs: { type: "number", minimum: 100, maximum: 120000 },
    },
  },
  validate(args) {
    const command = requireString(args, "command");
    if (command.includes("\0")) throw new TypeError("command contains NUL");
    if (command.length > 8000) throw new TypeError("command is too long");
    const timeout = optionalNumber(args, "timeoutMs");
    if (timeout !== undefined && (timeout < 100 || timeout > 120_000)) throw new TypeError("timeoutMs must be 100..120000");
  },
  risk: (args) => {
    const risk = classifyBash(requireString(args, "command"));
    if (risk.tier === "T3") return risk;
    return { tier: "T2" as const, reason: "commands execute inside the VM" };
  },
  readback: (args) => `Run in VM: ${requireString(args, "command")}`,
  async execute(args, context): Promise<ToolResult> {
    const command = requireString(args, "command");
    const timeoutMs = optionalNumber(args, "timeoutMs") ?? 30_000;
    const result = await context.vm.exec(command, {
      timeoutMs: timeoutMs + 5_000,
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

export const vmTypeTool: ToolDefinition = {
  name: "vm.type",
  description: "Type text into the focused VM window through xdotool.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["text"],
    properties: { text: { type: "string", maxLength: 4000 } },
  },
  validate(args) {
    const text = requireString(args, "text");
    if (text.includes("\0") || text.length > 4000) throw new TypeError("invalid text");
    if (/[\r\n]/.test(text)) throw new TypeError("vm.type does not accept newlines; use vm.exec with xdotool key for explicit Enter");
  },
  readback: (args) => `Type ${JSON.stringify(requireString(args, "text"))} in the VM`,
  async execute(args, context): Promise<ToolResult> {
    const text = requireString(args, "text");
    const result = await context.vm.typeText(text, {
      timeoutMs: 10_000 + text.length * 30,
      ...(context.signal ? { signal: context.signal } : {}),
    });
    requireSuccess("vm.type", result);
    return { content: `typed ${text.length} characters in the VM`, data: { characters: text.length } };
  },
};

const BUTTONS: Record<string, number> = { left: 1, middle: 2, right: 3 };

function requireCoordinate(args: JsonObject, key: string): number {
  const value = args[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 8192) {
    throw new TypeError(`${key} must be an integer from 0 to 8192`);
  }
  return value;
}

function clickButton(args: JsonObject): { name: string; value: number } {
  const raw = args.button === undefined ? "left" : args.button;
  if (typeof raw !== "string" || !(raw in BUTTONS)) throw new TypeError("button must be left, middle, or right");
  return { name: raw, value: BUTTONS[raw] as number };
}

export const vmClickTool: ToolDefinition = {
  name: "vm.click",
  description: "Move the VM pointer to screen coordinates and click a mouse button through xdotool.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["x", "y"],
    properties: {
      x: { type: "number", minimum: 0, maximum: 8192 },
      y: { type: "number", minimum: 0, maximum: 8192 },
      button: { type: "string", enum: Object.keys(BUTTONS) },
    },
  },
  validate(args) {
    requireCoordinate(args, "x");
    requireCoordinate(args, "y");
    clickButton(args);
  },
  readback: (args) => `Click ${clickButton(args).name} at (${requireCoordinate(args, "x")}, ${requireCoordinate(args, "y")}) in the VM`,
  async execute(args, context): Promise<ToolResult> {
    const x = requireCoordinate(args, "x");
    const y = requireCoordinate(args, "y");
    const button = clickButton(args);
    const result = await context.vm.click(x, y, button.value, {
      timeoutMs: 10_000,
      ...(context.signal ? { signal: context.signal } : {}),
    });
    requireSuccess("vm.click", result);
    return { content: `clicked ${button.name} at (${x}, ${y}) in the VM`, data: { x, y, button: button.name } };
  },
};

function screenshotOutputPath(args: JsonObject): string {
  if (args.path !== undefined && typeof args.path !== "string") throw new TypeError("path must be a string");
  const output = typeof args.path === "string" ? args.path : path.join("screenshots", `vm-${Date.now()}.png`);
  if (output.includes("\0")) throw new TypeError("path contains NUL");
  return output;
}

export const vmScreenshotTool: ToolDefinition = {
  name: "vm.screenshot",
  description: "Capture the VM screen with scrot and write the PNG inside the workspace.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      path: { type: "string" },
      overwrite: { type: "boolean" },
    },
  },
  validate(args) {
    screenshotOutputPath(args);
    if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") throw new TypeError("overwrite must be boolean");
  },
  risk(args, context) {
    try {
      const pathname = resolveInsideWorkspace(context.workspace, screenshotOutputPath(args));
      const relative = relativeInsideWorkspace(context.workspace, pathname);
      if (isButlerStatePath(relative)) {
        return { tier: "T3" as const, reason: "the write targets Butler runtime state", refusal: "vm.screenshot cannot modify Butler runtime state; it holds the audit transcripts" };
      }
      return { tier: "T2" as const, reason: "the VM screen can contain private data" };
    } catch {
      return { tier: "T2" as const, reason: "the screenshot target could not be resolved" };
    }
  },
  readback: (args) => typeof args.path === "string" ? `Capture the VM screen to ${args.path}` : "Capture the VM screen",
  async execute(args, context): Promise<ToolResult> {
    const output = screenshotOutputPath(args);
    const pathname = resolveInsideWorkspace(context.workspace, output);
    if (isButlerStatePath(relativeInsideWorkspace(context.workspace, pathname))) {
      throw new Error("screenshots cannot be written into Butler runtime state");
    }
    const exists = lstatSync(pathname, { throwIfNoEntry: false }) !== undefined;
    if (exists && args.overwrite !== true) throw new Error("file exists; pass overwrite:true to replace it");
    const result = await context.vm.screenshotBase64({
      timeoutMs: 15_000,
      maxOutputBytes: 8 * 1024 * 1024,
      ...(context.signal ? { signal: context.signal } : {}),
    });
    requireSuccess("vm.screenshot", result);
    if (result.stdoutTruncated) throw new Error("vm.screenshot output was truncated");
    const encoded = result.stdout.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("vm.screenshot did not return base64 PNG data");
    const png = Buffer.from(encoded, "base64");
    if (png.byteLength < 8 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("vm.screenshot did not return a PNG");
    mkdirSync(path.dirname(pathname), { recursive: true });
    const temporary = `${pathname}.butler-${process.pid}-${Math.random().toString(16).slice(2)}.tmp`;
    writeFileSync(temporary, png);
    renameSync(temporary, pathname);
    const verified = readFileSync(pathname).equals(png);
    const relative = relativeInsideWorkspace(context.workspace, pathname);
    return {
      content: verified ? `VM screenshot saved to ${relative}` : `VM screenshot verification failed for ${relative}`,
      verified,
      data: { path: relative, bytes: png.byteLength, overwritten: exists },
    };
  },
};
