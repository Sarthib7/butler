import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/** The daemon reports its version on /health and the app bundle shows it in About; drift makes bug reports ambiguous. */
test("package.json, daemon VERSION, and the app bundle version agree", () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { version: string };
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, "package.json version must be semver");

  const server = readFileSync(join(process.cwd(), "src/server.ts"), "utf8");
  const daemon = /const VERSION = "([^"]+)";/.exec(server)?.[1];
  assert.equal(daemon, pkg.version, `src/server.ts VERSION (${daemon}) must match package.json (${pkg.version})`);

  const buildScript = readFileSync(join(process.cwd(), "macos/ButlerHUD/build-app.sh"), "utf8");
  const bundle = /<key>CFBundleShortVersionString<\/key>\s*\n\s*<string>([^<]+)<\/string>/.exec(buildScript)?.[1];
  assert.equal(bundle, pkg.version, `build-app.sh CFBundleShortVersionString (${bundle}) must match package.json (${pkg.version})`);
});
