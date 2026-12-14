import { AnthropicProvider } from "./anthropic.js";
import { OpenAiCompatibleProvider } from "./openai.js";
import type { ChatProvider, ProviderConfig } from "./types.js";

export const defaultOpenAiProvider: ProviderConfig = {
  type: "openai-compatible",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-flash",
  apiKeyEnv: "DEEPSEEK_API_KEY",
};

export function createProvider(config: ProviderConfig): ChatProvider {
  if (config.type === "anthropic") return new AnthropicProvider(config);
  return new OpenAiCompatibleProvider(config);
}

export function providerConfigFromEnv(): ProviderConfig {
  const type = process.env.BUTLER_PROVIDER_TYPE === "anthropic" ? "anthropic" : "openai-compatible";
  if (type === "anthropic") {
    return {
      type,
      baseUrl: process.env.BUTLER_PROVIDER_BASE_URL ?? "https://api.anthropic.com/v1",
      model: process.env.BUTLER_MODEL ?? "claude-sonnet-4-5",
      apiKeyEnv: process.env.BUTLER_PROVIDER_API_KEY_ENV ?? "ANTHROPIC_API_KEY",
    };
  }
  const baseUrl = process.env.BUTLER_PROVIDER_BASE_URL ?? defaultOpenAiProvider.baseUrl;
  const apiKeyEnv = process.env.BUTLER_PROVIDER_API_KEY_ENV ?? (baseUrl === defaultOpenAiProvider.baseUrl ? defaultOpenAiProvider.apiKeyEnv : undefined);
  return {
    type,
    baseUrl,
    model: process.env.BUTLER_MODEL ?? defaultOpenAiProvider.model,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
  };
}

export * from "./types.js";
