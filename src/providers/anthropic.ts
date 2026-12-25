import type { JsonObject } from "../core/canonical.js";
import type { AssistantResponse, ChatMessage, ChatProvider, ChatRequest, ContentPart, ProviderConfig } from "./types.js";
import { assertUsableProviderBaseUrl, missingKeyFailure, providerHttpFailureFromResponse, providerNetworkFailure } from "./types.js";

type AnthropicMessage = { role: "user" | "assistant"; content: string | Array<Record<string, unknown>> };

function anthropicBlocks(content: ContentPart[]): Array<Record<string, unknown>> {
  return content.map((part): Record<string, unknown> => part.type === "text"
    ? { type: "text", text: part.text }
    : { type: "image", source: { type: "base64", media_type: part.mediaType, data: part.data } });
}

function anthropicMessages(messages: ChatMessage[]): { system?: string; messages: AnthropicMessage[] } {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];
  const pushUserBlock = (block: Record<string, unknown>): void => {
    const last = out.at(-1);
    if (last?.role === "user" && Array.isArray(last.content)) last.content.push(block);
    else out.push({ role: "user", content: [block] });
  };

  for (const message of messages) {
    if (message.role === "system") {
      systemParts.push(message.content);
    } else if (message.role === "user") {
      if (typeof message.content === "string") pushUserBlock({ type: "text", text: message.content });
      else for (const block of anthropicBlocks(message.content)) pushUserBlock(block);
    } else if (message.role === "tool") {
      pushUserBlock({
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: typeof message.content === "string" ? message.content : anthropicBlocks(message.content),
      });
    } else if (message.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      if (message.content) blocks.push({ type: "text", text: message.content });
      for (const call of message.toolCalls) {
        blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.args });
      }
      out.push({ role: "assistant", content: blocks });
    }
  }
  return { ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}), messages: out };
}

function objectOrEmpty(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
}

export class AnthropicProvider implements ChatProvider {
  readonly kind = "anthropic";

  constructor(private readonly config: ProviderConfig) {}

  async chat(request: ChatRequest): Promise<AssistantResponse> {
    const baseUrl = this.config.baseUrl.replace(/\/$/, "");
    assertUsableProviderBaseUrl(baseUrl);
    const apiKey = this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv] : undefined;
    if (!apiKey) throw missingKeyFailure(this.config.apiKeyEnv);
    const converted = anthropicMessages(request.messages);
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/messages`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: request.model,
          ...converted,
          max_tokens: request.maxTokens ?? 4096,
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(request.tools.length > 0
            ? {
                tools: request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })),
              }
            : {}),
        }),
        signal: request.signal ? AbortSignal.any([AbortSignal.timeout(120_000), request.signal]) : AbortSignal.timeout(120_000),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw providerNetworkFailure(error);
    }
    if (!response.ok) throw await providerHttpFailureFromResponse(response, this.kind, this.config.apiKeyEnv, apiKey);
    const json = (await response.json()) as Record<string, unknown>;
    const blocks = Array.isArray(json.content) ? json.content : [];
    const textParts: string[] = [];
    const toolCalls: AssistantResponse["toolCalls"] = [];
    for (const [index, raw] of blocks.entries()) {
      const block = raw as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string") textParts.push(block.text);
      if (block.type === "tool_use" && typeof block.name === "string") {
        toolCalls.push({ id: typeof block.id === "string" ? block.id : `toolu_${index}`, name: block.name, args: objectOrEmpty(block.input) });
      }
    }
    const { input_tokens: inputTokens, output_tokens: outputTokens } =
      (json.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
    const usage = typeof inputTokens === "number" && Number.isFinite(inputTokens) && inputTokens >= 0 &&
      typeof outputTokens === "number" && Number.isFinite(outputTokens) && outputTokens >= 0
      ? { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
      : undefined;
    return { content: textParts.join(""), toolCalls, ...(usage ? { usage } : {}) };
  }
}
