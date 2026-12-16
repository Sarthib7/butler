import type { JsonObject } from "../core/canonical.js";

export interface ProviderToolCall {
  id: string;
  name: string;
  args: JsonObject;
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; toolCalls: ProviderToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ProviderTool {
  name: string;
  description: string;
  inputSchema: JsonObject;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools: ProviderTool[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface AssistantResponse {
  content: string;
  toolCalls: ProviderToolCall[];
  usage?: TokenUsage;
}

export interface ChatProvider {
  readonly kind: string;
  chat(request: ChatRequest): Promise<AssistantResponse>;
}

export interface ProviderConfig {
  type: "openai-compatible" | "anthropic";
  baseUrl: string;
  model: string;
  apiKeyEnv?: string;
  maxTokens?: number;
  temperature?: number;
}
