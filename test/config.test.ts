import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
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
