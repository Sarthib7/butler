import type { JsonObject } from "../core/canonical.js";
import type { AssistantResponse, ChatMessage, ChatProvider, ChatRequest, ContentPart, ProviderConfig } from "./types.js";
import { assertUsableProviderBaseUrl, missingKeyFailure, providerHttpFailureFromResponse, providerNetworkFailure } from "./types.js";

function openAiContent(content: string | ContentPart[]): string | Array<Record<string, unknown>> {
  if (typeof content === "string") return content;
  return content.map((part): Record<string, unknown> => part.type === "text"
    ? { type: "text", text: part.text }
    : { type: "image_url", image_url: { url: `data:${part.mediaType};base64,${part.data}` } });
}

function openAiMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content,
        ...(message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              })),
            }
          : {}),
      };
    }
    if (message.role === "tool") {
      return { role: "tool", tool_call_id: message.toolCallId, content: openAiContent(message.content) };
    }
    return { role: message.role, content: openAiContent(message.content) };
  });
}

function parseArgs(raw: unknown): JsonObject {
  if (typeof raw !== "string" || raw.trim().length === 0) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("provider returned non-object tool arguments");
  return parsed as JsonObject;
}

export class OpenAiCompatibleProvider implements ChatProvider {
  readonly kind = "openai-compatible";

  constructor(private readonly config: ProviderConfig) {}

  async chat(request: ChatRequest): Promise<AssistantResponse> {
    const baseUrl = this.config.baseUrl.replace(/\/$/, "");
    assertUsableProviderBaseUrl(baseUrl);
    const apiKey = this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv] : undefined;
    if (this.config.apiKeyEnv && !apiKey) throw missingKeyFailure(this.config.apiKeyEnv);
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: request.model,
          messages: openAiMessages(request.messages),
          ...(request.tools.length > 0
            ? {
                tools: request.tools.map((tool) => ({
                  type: "function",
                  function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
                })),
                tool_choice: "auto",
                parallel_tool_calls: true,
              }
            : {}),
          ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        }),
        signal: request.signal ? AbortSignal.any([AbortSignal.timeout(120_000), request.signal]) : AbortSignal.timeout(120_000),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw providerNetworkFailure(error);
    }
    if (!response.ok) throw await providerHttpFailureFromResponse(response, this.kind, this.config.apiKeyEnv, apiKey);
    const json = (await response.json()) as Record<string, unknown>;
    const choices = Array.isArray(json.choices) ? json.choices : [];
    const first = choices[0] as Record<string, unknown> | undefined;
    const message = (first?.message ?? {}) as Record<string, unknown>;
    const content = typeof message.content === "string" ? message.content : "";
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.map((raw, index) => {
          const call = raw as Record<string, unknown>;
          const fn = (call.function ?? {}) as Record<string, unknown>;
          const name = typeof fn.name === "string" ? fn.name : "";
          if (!name) throw new Error("provider returned a tool call without a name");
          return {
            id: typeof call.id === "string" ? call.id : `call_${index}`,
            name,
            args: parseArgs(fn.arguments),
          };
        })
      : [];
    const { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: reportedTotal } =
      (json.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    const usage = typeof inputTokens === "number" && Number.isFinite(inputTokens) && inputTokens >= 0 &&
      typeof outputTokens === "number" && Number.isFinite(outputTokens) && outputTokens >= 0
      ? { inputTokens, outputTokens, totalTokens: typeof reportedTotal === "number" && Number.isFinite(reportedTotal) ? reportedTotal : inputTokens + outputTokens }
      : undefined;
    return { content, toolCalls, ...(usage ? { usage } : {}) };
  }
}
