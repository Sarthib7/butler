import { AnthropicProvider } from "./anthropic.js";
import { OpenAiCompatibleProvider } from "./openai.js";
import type { ChatProvider, ProviderConfig } from "./types.js";

/**
 * Explicit "nothing chosen" state: no endpoint, no model. Butler never invents a provider or a
 * model — the user picks both in Setup (or via config file / env). Tasks fail fast until they do.
 */
export const unconfiguredProvider: ProviderConfig = {
  type: "openai-compatible",
  baseUrl: "",
  model: "",
};

/**
 * Local Nativ preset endpoint. `model` is catalog sample data only (offered in Setup's picker,
 * see catalog.ts); it is never a runtime default — BUTLER_MODEL must name the model explicitly.
 */
export const nativProvider: ProviderConfig = {
  type: "openai-compatible",
  baseUrl: "http://127.0.0.1:8080/v1",
  model: "local",
};

/** Thrown when a task or provider is requested before any provider endpoint was chosen. */
export class NoProviderError extends Error {
  readonly code = "no_provider";
  constructor() {
    super("no provider selected: pick a provider and model in Setup, or set provider in butler.config.json (or BUTLER_PROVIDER_TYPE / BUTLER_PROVIDER_BASE_URL and BUTLER_MODEL)");
  }
}

/** Thrown when a provider endpoint is chosen but no model was. */
export class NoModelError extends Error {
  readonly code = "no_model";
  constructor() {
    super("no model selected for this provider: pick a model in Setup, or set provider.model in butler.config.json (or BUTLER_MODEL)");
  }
}

export function isProviderReady(config: ProviderConfig): boolean {
  return config.baseUrl !== "" && config.model !== "";
}

export function assertProviderReady(config: ProviderConfig): void {
  if (!config.baseUrl) throw new NoProviderError();
  if (!config.model) throw new NoModelError();
}

export function createProvider(config: ProviderConfig): ChatProvider {
  assertProviderReady(config);
  if (config.type === "anthropic") return new AnthropicProvider(config);
  return new OpenAiCompatibleProvider(config);
}

export function providerConfigFromEnv(): ProviderConfig {
  if (process.env.BUTLER_PROVIDER === "nativ") {
    const apiKeyEnv = process.env.BUTLER_PROVIDER_API_KEY_ENV;
    return {
      type: "openai-compatible",
      baseUrl: process.env.BUTLER_PROVIDER_BASE_URL ?? nativProvider.baseUrl,
      model: process.env.BUTLER_MODEL ?? "",
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
    };
  }
  const explicitType = process.env.BUTLER_PROVIDER_TYPE;
  const explicitBaseUrl = process.env.BUTLER_PROVIDER_BASE_URL;
  // Only an explicit endpoint or a known protocol type selects a provider; anything else stays
  // unconfigured rather than falling back to a branded default.
  if (explicitType !== "anthropic" && explicitType !== "openai-compatible" && !explicitBaseUrl) {
    return { ...unconfiguredProvider };
  }
  const type = explicitType === "anthropic" ? "anthropic" : "openai-compatible";
  if (type === "anthropic") {
    return {
      type,
      baseUrl: explicitBaseUrl ?? "https://api.anthropic.com/v1",
      model: process.env.BUTLER_MODEL ?? "",
      apiKeyEnv: process.env.BUTLER_PROVIDER_API_KEY_ENV ?? "ANTHROPIC_API_KEY",
    };
  }
  const apiKeyEnv = process.env.BUTLER_PROVIDER_API_KEY_ENV;
  return {
    type,
    baseUrl: explicitBaseUrl ?? "",
    model: process.env.BUTLER_MODEL ?? "",
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
  };
}

export * from "./types.js";
