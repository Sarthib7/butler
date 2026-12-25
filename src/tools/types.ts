import type { JsonObject } from "../core/canonical.js";
import type { Target, Tier } from "../core/kernel.js";

export interface ToolResult {
  content: string;
  data?: JsonObject;
  image?: { mediaType: string; data: string };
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

export interface ToolContext {
  workspace: string;
  signal?: AbortSignal;
  browser: BrowserToolHost;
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
