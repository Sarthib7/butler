import type { JsonObject } from "../core/canonical.js";
import type { Target, Tier } from "../core/kernel.js";
import type { ProcessResult } from "./process.js";

export interface ToolResult {
  content: string;
  data?: JsonObject;
  untrusted?: boolean;
  verified?: boolean;
}

export interface ToolRisk {
  tier: Tier;
  refusal?: string;
  reason?: string;
}

export interface BrowserToolHost {
  snapshot(): Promise<JsonObject>;
  navigate(url: string): Promise<JsonObject>;
  click(ref: string): Promise<JsonObject>;
  fill(ref: string, text: string): Promise<JsonObject>;
  press(key: string): Promise<JsonObject>;
  screenshot(relativePath?: string): Promise<JsonObject>;
  evaluate(expression: string): Promise<JsonObject>;
  lookup(ref: string): Target | undefined;
  currentSnapshotId(): string | undefined;
  close(): Promise<void>;
}

export interface VmCallOptions {
  timeoutMs: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface VmToolHost {
  exec(command: string, options: VmCallOptions): Promise<ProcessResult>;
  typeText(text: string, options: VmCallOptions): Promise<ProcessResult>;
  click(x: number, y: number, button: number, options: VmCallOptions): Promise<ProcessResult>;
  screenshotBase64(options: VmCallOptions): Promise<ProcessResult>;
}

export interface ToolContext {
  workspace: string;
  signal?: AbortSignal;
  browser: BrowserToolHost;
  vm: VmToolHost;
}

export interface ToolDefinition {
  name: string;
  description: string;
  tier: Tier;
  schema: JsonObject;
  readback(args: JsonObject, context: ToolContext): string | Promise<string>;
  validate(args: JsonObject): void;
  risk?(args: JsonObject, context: ToolContext): ToolRisk | Promise<ToolRisk>;
  target?(args: JsonObject, context: ToolContext): Target | undefined;
  execute(args: JsonObject, context: ToolContext): Promise<ToolResult>;
}
