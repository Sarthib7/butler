import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ProviderConfig } from "./providers/types.js";
import { providerConfigFromEnv } from "./providers/index.js";
import { assertWorkspace } from "./core/workspace.js";
import { isLoopbackBaseUrl } from "./runtime/localProviders.js";
import { presetForBaseUrl } from "./providers/catalog.js";

const API_KEY_ENV_PATTERN = /^(?:[A-Za-z0-9_]+_API_KEY|BUTLER_[A-Za-z0-9_]+)$/;

/**
 * apiKeyEnv may only name a dedicated key variable. Without this, a workspace-writable config
 * could point a provider at any environment secret and exfiltrate it to baseUrl (audit V4).
 */
export function assertApiKeyEnvName(name: string): string {
  if (!API_KEY_ENV_PATTERN.test(name)) {
    throw new TypeError(`apiKeyEnv "${name}" is not allowed; use a *_API_KEY or BUTLER_* environment variable name`);
  }
  return name;
}

export function remoteProvidersAllowed(): boolean {
  return process.env.BUTLER_ALLOW_REMOTE_PROVIDER === "1";
}

function isPlainHttpUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === "";
}

/**
 * Loopback provider URLs and URLs that exactly match a catalog preset are always allowed; any other
 * remote URL needs the explicit opt-in flag (audit V4). Presets are reviewed endpoints, so naming one
 * is not the same as pointing the agent at an arbitrary host.
 */
export function assertProviderBaseUrl(raw: string): void {
  if (!isPlainHttpUrl(raw)) {
    throw new TypeError(`provider.baseUrl must be a plain http(s) URL without credentials: "${raw}"`);
  }
  if (!isLoopbackBaseUrl(raw) && !presetForBaseUrl(raw) && !remoteProvidersAllowed()) {
    throw new TypeError(`provider.baseUrl "${raw}" is neither loopback nor a catalog preset; remote providers require BUTLER_ALLOW_REMOTE_PROVIDER=1`);
  }
}

/**
 * Live-screen parameters. Watching the screen is a per-task opt-in (`live: true`); nothing here can
 * turn the stream on by itself, it only bounds how much of the screen leaves the machine.
 */
export interface LiveStreamPolicy {
  fps: number;
  maxWidth: number;
  quality: number;
  maxAgeMs: number;
}

export const DEFAULT_LIVE_STREAM_POLICY: LiveStreamPolicy = { fps: 2, maxWidth: 1280, quality: 0.7, maxAgeMs: 5_000 };

const liveStreamRanges: Record<keyof LiveStreamPolicy, { min: number; max: number; integer: boolean }> = {
  fps: { min: 1, max: 4, integer: true },
  maxWidth: { min: 640, max: 1920, integer: true },
  quality: { min: 0.3, max: 0.95, integer: false },
  maxAgeMs: { min: 1_000, max: 30_000, integer: true },
};

export function parseLiveStreamPolicy(raw: unknown, base: LiveStreamPolicy = DEFAULT_LIVE_STREAM_POLICY): LiveStreamPolicy {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new TypeError("policy.liveStream must be an object");
  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!Object.hasOwn(liveStreamRanges, key)) throw new TypeError(`policy.liveStream has no option named ${key}`);
  }
  const out: LiveStreamPolicy = { ...base };
  for (const key of Object.keys(liveStreamRanges) as (keyof LiveStreamPolicy)[]) {
    const value = source[key];
    if (value === undefined) continue;
    const range = liveStreamRanges[key];
    const inRange = typeof value === "number" && Number.isFinite(value) && value >= range.min && value <= range.max && (!range.integer || Number.isInteger(value));
    if (!inRange) throw new TypeError(`policy.liveStream.${key} must be ${range.integer ? "an integer" : "a number"} from ${range.min} to ${range.max}`);
    out[key] = value;
  }
  return out;
}

export interface ButlerConfig {
  workspace: string;
  provider: ProviderConfig;
  server: {
    host: string;
    port: number;
  };
  browser: {
    headless: boolean;
  };
  policy: {
    maxSteps: number;
    liveStream: LiveStreamPolicy;
  };
}

export function defaultConfig(workspace = process.cwd()): ButlerConfig {
  return {
    workspace,
    provider: providerConfigFromEnv(),
    server: { host: "127.0.0.1", port: 4777 },
    browser: { headless: false },
    policy: { maxSteps: 8, liveStream: { ...DEFAULT_LIVE_STREAM_POLICY } },
  };
}

function mergeConfig(base: ButlerConfig, override: Record<string, unknown>): ButlerConfig {
  const out: ButlerConfig = structuredClone(base);
  if (typeof override.workspace === "string") out.workspace = override.workspace;
  if (typeof override.provider === "object" && override.provider !== null) {
    const provider = override.provider as Record<string, unknown>;
    if (typeof provider.baseUrl === "string") assertProviderBaseUrl(provider.baseUrl);
    const endpointChanged =
      (typeof provider.baseUrl === "string" && provider.baseUrl !== base.provider.baseUrl) ||
      ((provider.type === "anthropic" || provider.type === "openai-compatible") && provider.type !== base.provider.type);
    if (provider.type === "anthropic" || provider.type === "openai-compatible") out.provider.type = provider.type;
    if (typeof provider.baseUrl === "string") out.provider.baseUrl = provider.baseUrl;
    if (typeof provider.model === "string") out.provider.model = provider.model;
    if (typeof provider.apiKeyEnv === "string") out.provider.apiKeyEnv = assertApiKeyEnvName(provider.apiKeyEnv);
    else if (provider.apiKeyEnv === null || endpointChanged) delete out.provider.apiKeyEnv;
    if (typeof provider.maxTokens === "number") out.provider.maxTokens = provider.maxTokens;
    if (typeof provider.temperature === "number") out.provider.temperature = provider.temperature;
  }
  if (typeof override.server === "object" && override.server !== null) {
    const server = override.server as Record<string, unknown>;
    if (typeof server.host === "string") out.server.host = server.host;
    if (typeof server.port === "number" && Number.isInteger(server.port) && server.port >= 0 && server.port <= 65535) out.server.port = server.port;
  }
  if (typeof override.browser === "object" && override.browser !== null) {
    const browser = override.browser as Record<string, unknown>;
    if (typeof browser.headless === "boolean") out.browser.headless = browser.headless;
  }
  if (typeof override.policy === "object" && override.policy !== null) {
    const policy = override.policy as Record<string, unknown>;
    if (typeof policy.maxSteps === "number" && Number.isInteger(policy.maxSteps) && policy.maxSteps > 0 && policy.maxSteps <= 100) out.policy.maxSteps = policy.maxSteps;
    if (policy.liveStream !== undefined) out.policy.liveStream = parseLiveStreamPolicy(policy.liveStream, out.policy.liveStream);
  }
  return out;
}

export function loadConfig(explicitPath?: string): ButlerConfig {
  const configPath = explicitPath ?? process.env.BUTLER_CONFIG ?? path.join(process.cwd(), "butler.config.json");
  let config = defaultConfig();
  if (existsSync(configPath)) {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    config = mergeConfig(config, parsed);
  }
  config.workspace = assertWorkspace(path.resolve(config.workspace));
  return config;
}
