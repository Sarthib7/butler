import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig, loadConfig } from "../src/config.js";
import { providerConfigFromEnv } from "../src/providers/index.js";

const PROVIDER_ENV_KEYS = ["BUTLER_PROVIDER", "BUTLER_PROVIDER_TYPE", "BUTLER_PROVIDER_BASE_URL", "BUTLER_MODEL", "BUTLER_PROVIDER_API_KEY_ENV"] as const;

function withProviderEnv(vars: Partial<Record<(typeof PROVIDER_ENV_KEYS)[number], string>>, run: () => void): void {
  const previous = new Map<string, string | undefined>();
  for (const key of PROVIDER_ENV_KEYS) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
  try {
    run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("no provider or model is selected by default", () => {
  withProviderEnv({}, () => {
    const provider = providerConfigFromEnv();
    assert.equal(provider.baseUrl, "");
    assert.equal(provider.model, "");
    assert.equal(provider.apiKeyEnv, undefined);
    assert.deepEqual(defaultConfig().provider, { type: "openai-compatible", baseUrl: "", model: "" });
  });
});

test("explicit env provider selection is honored exactly", () => {
  withProviderEnv({
    BUTLER_PROVIDER_TYPE: "openai-compatible",
    BUTLER_PROVIDER_BASE_URL: "http://127.0.0.1:1234/v1",
    BUTLER_MODEL: "chosen-model",
    BUTLER_PROVIDER_API_KEY_ENV: "MY_API_KEY",
  }, () => {
    assert.deepEqual(providerConfigFromEnv(), {
      type: "openai-compatible",
      baseUrl: "http://127.0.0.1:1234/v1",
      model: "chosen-model",
      apiKeyEnv: "MY_API_KEY",
    });
  });
});

test("anthropic env selection keeps the canonical /v1 endpoint but never invents a model", () => {
  withProviderEnv({ BUTLER_PROVIDER_TYPE: "anthropic" }, () => {
    const provider = providerConfigFromEnv();
    assert.equal(provider.type, "anthropic");
    assert.equal(provider.baseUrl, "https://api.anthropic.com/v1");
    assert.equal(provider.model, "");
    assert.equal(provider.apiKeyEnv, "ANTHROPIC_API_KEY");
  });
  withProviderEnv({ BUTLER_PROVIDER_TYPE: "anthropic", BUTLER_MODEL: "claude-opus-4-5" }, () => {
    assert.equal(providerConfigFromEnv().model, "claude-opus-4-5");
  });
});

test("BUTLER_PROVIDER_BASE_URL alone selects that endpoint with no branded key inference", () => {
  withProviderEnv({ BUTLER_PROVIDER_BASE_URL: "https://api.deepseek.com", BUTLER_MODEL: "deepseek-chat" }, () => {
    const provider = providerConfigFromEnv();
    assert.equal(provider.type, "openai-compatible");
    assert.equal(provider.baseUrl, "https://api.deepseek.com");
    assert.equal(provider.model, "deepseek-chat");
    assert.equal(provider.apiKeyEnv, undefined);
  });
});

test("changing provider endpoint does not inherit the previous key variable", () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-config-"));
  try {
    withProviderEnv({
      BUTLER_PROVIDER_TYPE: "openai-compatible",
      BUTLER_PROVIDER_BASE_URL: "http://127.0.0.1:8080/v1",
      BUTLER_MODEL: "local",
      BUTLER_PROVIDER_API_KEY_ENV: "BUTLER_TEST_PREVIOUS_KEY",
    }, () => {
      const file = path.join(root, "config.json");
      writeFileSync(file, JSON.stringify({
        workspace: root,
        provider: {
          type: "openai-compatible",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "qwen3:4b",
        },
      }));
      const config = loadConfig(file);
      assert.equal(config.provider.baseUrl, "http://127.0.0.1:11434/v1");
      assert.equal(config.provider.model, "qwen3:4b");
      assert.equal(config.provider.apiKeyEnv, undefined);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("config file cannot point the provider at a remote host or an arbitrary env secret", () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-config-v4-"));
  const oldFlag = process.env.BUTLER_ALLOW_REMOTE_PROVIDER;
  try {
    delete process.env.BUTLER_ALLOW_REMOTE_PROVIDER;
    const file = path.join(root, "config.json");
    const write = (provider: Record<string, unknown>) => writeFileSync(file, JSON.stringify({ workspace: root, provider }));
    write({ baseUrl: "https://attacker.example/v1", apiKeyEnv: "AWS_SECRET_ACCESS_KEY" });
    assert.throws(() => loadConfig(file), /BUTLER_ALLOW_REMOTE_PROVIDER=1/);
    write({ baseUrl: "http://127.0.0.1:11434/v1", apiKeyEnv: "AWS_SECRET_ACCESS_KEY" });
    assert.throws(() => loadConfig(file), /apiKeyEnv "AWS_SECRET_ACCESS_KEY" is not allowed/);
    write({ baseUrl: "http://user:pass@127.0.0.1:11434/v1" });
    assert.throws(() => loadConfig(file), /without credentials/);
    write({ baseUrl: "http://127.0.0.1:11434/v1", apiKeyEnv: "MY_API_KEY" });
    assert.equal(loadConfig(file).provider.apiKeyEnv, "MY_API_KEY");
    write({ baseUrl: "http://127.0.0.1:11434/v1", apiKeyEnv: "BUTLER_PROVIDER_KEY" });
    assert.equal(loadConfig(file).provider.apiKeyEnv, "BUTLER_PROVIDER_KEY");
    process.env.BUTLER_ALLOW_REMOTE_PROVIDER = "1";
    write({ baseUrl: "https://api.deepseek.com", apiKeyEnv: "DEEPSEEK_API_KEY" });
    assert.equal(loadConfig(file).provider.baseUrl, "https://api.deepseek.com");
  } finally {
    if (oldFlag === undefined) delete process.env.BUTLER_ALLOW_REMOTE_PROVIDER; else process.env.BUTLER_ALLOW_REMOTE_PROVIDER = oldFlag;
    rmSync(root, { recursive: true, force: true });
  }
});

test("liveStream policy defaults and range validation", () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-config-live-"));
  try {
    assert.deepEqual(defaultConfig(root).policy.liveStream, { fps: 2, maxWidth: 1280, quality: 0.7, maxAgeMs: 5_000 });
    const file = path.join(root, "config.json");
    const write = (liveStream: Record<string, unknown>) => writeFileSync(file, JSON.stringify({ workspace: root, policy: { liveStream } }));
    write({ fps: 3 });
    assert.deepEqual(loadConfig(file).policy.liveStream, { fps: 3, maxWidth: 1280, quality: 0.7, maxAgeMs: 5_000 });
    write({ fps: 4, maxWidth: 640, quality: 0.95, maxAgeMs: 30_000 });
    assert.deepEqual(loadConfig(file).policy.liveStream, { fps: 4, maxWidth: 640, quality: 0.95, maxAgeMs: 30_000 });
    write({ fps: 9 });
    assert.throws(() => loadConfig(file), /policy.liveStream.fps/);
    write({ maxWidth: 320 });
    assert.throws(() => loadConfig(file), /policy.liveStream.maxWidth/);
    write({ quality: 0.1 });
    assert.throws(() => loadConfig(file), /policy.liveStream.quality/);
    write({ maxAgeMs: 500 });
    assert.throws(() => loadConfig(file), /policy.liveStream.maxAgeMs/);
    write({ fps: "2" });
    assert.throws(() => loadConfig(file), /policy.liveStream.fps/);
    write({ unknown: 1 });
    assert.throws(() => loadConfig(file), /policy.liveStream/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
