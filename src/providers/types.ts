import type { JsonObject } from "../core/canonical.js";

export interface ProviderToolCall {
  id: string;
  name: string;
  args: JsonObject;
}

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; data: string };

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ContentPart[] }
  | { role: "assistant"; content: string | null; toolCalls: ProviderToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string | ContentPart[] };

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

/**
 * A provider failure with a stable machine-readable code, a one-sentence cause, and a
 * one-sentence fix (`hint`). `status` is the REST status the route boundary should use:
 * 502 for upstream failures, 400 for locally-knowable configuration mistakes.
 */
export class ProviderError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint: string,
    readonly status: number = 502,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/** Classify an upstream HTTP status into a distinct code plus an actionable hint. */
export function providerHttpFailure(status: number, kind: ProviderConfig["type"], keyEnv: string | undefined, detail = ""): ProviderError {
  const suffix = detail ? ` ${detail}` : "";
  if (status === 401 || status === 403) {
    return new ProviderError(
      "provider_auth",
      `The provider rejected the API key (HTTP ${status}).${suffix}`,
      keyEnv
        ? `Check that ${keyEnv} holds a valid, active key with access to this model.`
        : "Attach a power source whose API key is configured in Setup.",
    );
  }
  if (status === 404) {
    return new ProviderError(
      "provider_endpoint",
      "The provider endpoint was not found (HTTP 404).",
      kind === "anthropic"
        ? "Anthropic requires the /v1 path: set baseUrl to https://api.anthropic.com/v1."
        : "Check the baseUrl path; OpenAI-compatible servers usually need /v1, e.g. http://127.0.0.1:11434/v1.",
    );
  }
  if (status === 429) {
    return new ProviderError(
      "provider_rate_limited",
      "The provider rate-limited this request (HTTP 429).",
      "Wait a moment and retry, or check your plan's rate limits.",
    );
  }
  if (status >= 500) {
    return new ProviderError(
      "provider_outage",
      `The provider returned a server error (HTTP ${status}).`,
      "The outage is on the provider's side; retry shortly or switch to another power source.",
    );
  }
  return new ProviderError(
    "provider_rejected",
    `The provider refused the request (HTTP ${status}).${suffix}`,
    "Check the model id and provider settings in Setup.",
  );
}

/**
 * Classify a failed provider response. Only statuses whose body helps the user are read;
 * the detail is redacted of key material and bounded before it reaches any message.
 */
export async function providerHttpFailureFromResponse(
  response: Response,
  kind: ProviderConfig["type"],
  keyEnv: string | undefined,
  apiKey: string | undefined,
): Promise<ProviderError> {
  const status = response.status;
  const wantsDetail = status === 401 || status === 403 || (status >= 400 && status < 500 && status !== 404 && status !== 429);
  let detail = "";
  if (wantsDetail) {
    const body = await response.text().catch(() => "");
    detail = (apiKey ? body.replaceAll(apiKey, "[REDACTED]") : body).slice(0, 200).trim();
  }
  return providerHttpFailure(status, kind, keyEnv, detail);
}

/** Network or timeout failure. Raw fetch error text never surfaces: it can carry headers or keys. */
export function providerNetworkFailure(error?: unknown): ProviderError {
  const timedOut = error instanceof Error && error.name === "TimeoutError";
  return new ProviderError(
    "provider_unreachable",
    timedOut ? "The provider did not respond in time." : "Butler could not reach the provider.",
    "Check that the server is running and the baseUrl is correct, then try again.",
  );
}

/** Locally knowable: a configured key variable is absent or empty. Fails before any network call. */
export function missingKeyFailure(keyEnv: string | undefined): ProviderError {
  return keyEnv
    ? new ProviderError(
        "missing_key",
        `The API key environment variable ${keyEnv} is not set.`,
        `Set ${keyEnv} in the Butler daemon environment, then restart Butler.`,
        400,
      )
    : new ProviderError(
        "missing_key",
        "No API key variable is configured for this provider.",
        "Set apiKeyEnv to the name of the variable holding your key, e.g. ANTHROPIC_API_KEY.",
        400,
      );
}

/** Locally knowable: the baseUrl is not an http(s) URL. Fails before any network call. */
export function invalidBaseUrlFailure(): ProviderError {
  return new ProviderError(
    "invalid_base_url",
    "The provider baseUrl is not a valid http(s) URL.",
    "Set baseUrl to an http:// or https:// address, e.g. http://127.0.0.1:11434/v1.",
    400,
  );
}

export function assertUsableProviderBaseUrl(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw invalidBaseUrlFailure();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw invalidBaseUrlFailure();
}
