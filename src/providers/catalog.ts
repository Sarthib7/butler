import { nativProvider } from "./index.js";
import type { ProviderConfig } from "./types.js";

/**
 * A named, closed-set power source Butler can attach to. Presets are the only remote
 * endpoints allowed without BUTLER_ALLOW_REMOTE_PROVIDER (see config.assertProviderBaseUrl):
 * the set is finite and reviewed, so an exact URL match is a safe exception to the loopback rule.
 */
export interface PowerSourcePreset {
  id: string;
  label: string;
  type: ProviderConfig["type"];
  baseUrl: string;
  apiKeyEnv?: string;
  local: boolean;
  sampleModels: string[];
}

/** One entry per view row; `keyFound` is a boolean only, never the key value or a prefix. */
export interface PowerSourceView {
  id: string;
  label: string;
  type: ProviderConfig["type"];
  baseUrl: string;
  local: boolean;
  sampleModels: string[];
  keyFound: boolean;
  apiKeyEnv?: string;
}

export const POWER_SOURCES: PowerSourcePreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    type: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    local: false,
    sampleModels: ["gpt-4o", "gpt-4o-mini"],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    type: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    local: false,
    sampleModels: ["claude-sonnet-4-5", "claude-haiku-4-5"],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    type: "openai-compatible",
    baseUrl: "https://api.deepseek.com",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    local: false,
    sampleModels: ["deepseek-flash", "deepseek-chat"],
  },
  {
    id: "ollama",
    label: "Ollama",
    type: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    local: true,
    sampleModels: [],
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    type: "openai-compatible",
    baseUrl: "http://127.0.0.1:1234/v1",
    local: true,
    sampleModels: [],
  },
  {
    id: "nativ",
    label: "Nativ",
    type: nativProvider.type,
    baseUrl: nativProvider.baseUrl,
    local: true,
    sampleModels: [nativProvider.model],
  },
];

/**
 * Canonical form used for preset matching. Trailing slashes are insignificant and are removed,
 * so "https://api.openai.com/v1/" matches the openai preset; a query string, a fragment,
 * credentials, or a non-http(s) scheme never matches.
 */
export function normalizeBaseUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.search !== "" || url.hash !== "") return undefined;
  const pathname = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${pathname}`;
}

const presetsByBaseUrl = new Map<string, PowerSourcePreset>();
for (const preset of POWER_SOURCES) {
  const key = normalizeBaseUrl(preset.baseUrl);
  if (key) presetsByBaseUrl.set(key, preset);
}

/** Exact match against a preset baseUrl after trailing-slash normalization; undefined for anything else. */
export function presetForBaseUrl(baseUrl: string): PowerSourcePreset | undefined {
  const key = normalizeBaseUrl(baseUrl);
  return key === undefined ? undefined : presetsByBaseUrl.get(key);
}

export function presetById(id: string): PowerSourcePreset | undefined {
  return POWER_SOURCES.find((preset) => preset.id === id);
}

function keyFound(preset: PowerSourcePreset): boolean {
  if (!preset.apiKeyEnv) return true; // local / no-key sources are always usable
  const value = process.env[preset.apiKeyEnv];
  return value !== undefined && value !== "";
}

/** Listable view of the catalog with key presence, never key material. */
export function powerSourcesView(): PowerSourceView[] {
  return POWER_SOURCES.map((preset) => ({
    id: preset.id,
    label: preset.label,
    type: preset.type,
    baseUrl: preset.baseUrl,
    local: preset.local,
    sampleModels: [...preset.sampleModels],
    keyFound: keyFound(preset),
    ...(preset.apiKeyEnv ? { apiKeyEnv: preset.apiKeyEnv } : {}),
  }));
}

/** Name of a required-but-absent key variable, or undefined when the preset needs no key / has one. */
export function missingPresetKeyEnv(preset: PowerSourcePreset): string | undefined {
  return preset.apiKeyEnv && !keyFound(preset) ? preset.apiKeyEnv : undefined;
}

/** Thrown when a power source fails its health probe; distinct from validation TypeErrors so the server can map it to 502. */
export class ProviderHealthError extends Error {}

/**
 * Liveness check for a preset: GET {baseUrl}/models. A redirect or a non-2xx is unhealthy so an
 * Authorization / x-api-key header can never be replayed onto another host (matches the providers).
 */
export async function probePowerSource(preset: PowerSourcePreset, fetchImpl: typeof fetch = fetch, timeoutMs = 5000): Promise<void> {
  const headers: Record<string, string> = {};
  const key = preset.apiKeyEnv ? process.env[preset.apiKeyEnv] : undefined;
  if (key) {
    if (preset.type === "anthropic") {
      headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
    } else {
      headers.authorization = `Bearer ${key}`;
    }
  }
  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetchImpl(`${preset.baseUrl}/models`, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ProviderHealthError(`provider health probe failed: ${reason}`);
  }
  if (!response.ok) throw new ProviderHealthError(`provider health check returned HTTP ${response.status}`);
}
