import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig, loadConfig } from "../src/config.js";
import { providerConfigFromEnv } from "../src/providers/index.js";

test("default provider is DeepSeek with DEEPSEEK_API_KEY", () => {
  const oldBase = process.env.BUTLER_PROVIDER_BASE_URL;
  const oldKeyEnv = process.env.BUTLER_PROVIDER_API_KEY_ENV;
  const oldType = process.env.BUTLER_PROVIDER_TYPE;
  const oldProvider = process.env.BUTLER_PROVIDER;
  try {
    delete process.env.BUTLER_PROVIDER_BASE_URL;
    delete process.env.BUTLER_PROVIDER_API_KEY_ENV;
    delete process.env.BUTLER_PROVIDER_TYPE;
    delete process.env.BUTLER_PROVIDER;
    const provider = providerConfigFromEnv();
    assert.equal(provider.baseUrl, "https://api.deepseek.com");
    assert.equal(provider.model, "deepseek-flash");
    assert.equal(provider.apiKeyEnv, "DEEPSEEK_API_KEY");
  } finally {
    if (oldBase === undefined) delete process.env.BUTLER_PROVIDER_BASE_URL; else process.env.BUTLER_PROVIDER_BASE_URL = oldBase;
    if (oldKeyEnv === undefined) delete process.env.BUTLER_PROVIDER_API_KEY_ENV; else process.env.BUTLER_PROVIDER_API_KEY_ENV = oldKeyEnv;
    if (oldType === undefined) delete process.env.BUTLER_PROVIDER_TYPE; else process.env.BUTLER_PROVIDER_TYPE = oldType;
    if (oldProvider === undefined) delete process.env.BUTLER_PROVIDER; else process.env.BUTLER_PROVIDER = oldProvider;
  }
});

test("changing provider endpoint does not inherit the DeepSeek key variable", () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-config-"));
  try {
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
    assert.equal(config.provider.apiKeyEnv, undefined);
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
