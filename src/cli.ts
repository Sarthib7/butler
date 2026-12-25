#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { defaultConfig, loadConfig } from "./config.js";
import { findBrowserExecutable } from "./tools/browser.js";
import { providerToolName, publicToolSpecs } from "./tools/registry.js";
import { createProvider } from "./providers/index.js";
import { ActionRunner } from "./runtime/actions.js";
import { AgentRunner } from "./runtime/agent.js";
import { ApprovalBroker, type ApprovalRequest } from "./runtime/approvals.js";
import { AuthorityStore } from "./runtime/authority.js";
import { startButlerServer } from "./server.js";
import { readTranscript, replayTranscript } from "./core/transcript.js";

function usage(): string {
  return `Butler: local computer-use coordination

Usage:
  butler serve [--port 4777] [--host 127.0.0.1]
  butler run "task prompt" [--workspace DIR] [--max-steps 8]
  butler tools
  butler doctor
  butler replay TRANSCRIPT.jsonl

Configuration:
  butler.config.json, BUTLER_CONFIG, BUTLER_PROVIDER, BUTLER_PROVIDER_TYPE,
  BUTLER_PROVIDER_BASE_URL, BUTLER_PROVIDER_API_KEY_ENV, BUTLER_MODEL,
  BUTLER_BROWSER
`;
}

function parseFlags(argv: string[]): { positional: string[]; flags: Map<string, string | boolean> } {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 2) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
    } else if (argv[index + 1] && !argv[index + 1]?.startsWith("--")) {
      flags.set(arg.slice(2), argv[index + 1] as string);
      index += 1;
    } else {
      flags.set(arg.slice(2), true);
    }
  }
  return { positional, flags };
}

function flagString(flags: Map<string, string | boolean>, key: string): string | undefined {
  const value = flags.get(key);
  return typeof value === "string" ? value : undefined;
}

async function cliApproval(request: ApprovalRequest) {
  console.log(`\nApproval required (${request.tier})`);
  console.log(request.readback);
  console.log(`digest: ${request.digest}`);
  const rl = readline.createInterface({ input, output });
  try {
    if (request.tier === "T3") {
      const wanted = request.digest.slice(0, 8);
      const answer = await rl.question(`Type ${wanted} to approve this irreversible or sensitive action: `);
      return { approved: answer.trim() === wanted, via: "key" as const };
    }
    const answer = await rl.question("Approve? Type yes to approve: ");
    return { approved: answer.trim().toLowerCase() === "yes", via: "key" as const };
  } finally {
    rl.close();
  }
}

async function commandServe(flags: Map<string, string | boolean>): Promise<void> {
  const appManaged = flags.get("app-managed") === true;
  const config = appManaged ? defaultConfig() : loadConfig();
  const portText = flagString(flags, "port");
  const host = flagString(flags, "host");
  if (portText) config.server.port = Number(portText);
  if (host) config.server.host = host;
  const handle = await startButlerServer(config);
  console.log(`Butler listening on http://${config.server.host}:${handle.port}`);
  if (!appManaged) console.log(`Dashboard: http://${config.server.host}:${handle.port}/#token=${handle.token}`);
  console.log("Press Ctrl+C to stop.");
  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

async function commandRun(positional: string[], flags: Map<string, string | boolean>): Promise<void> {
  const prompt = positional.join(" ").trim();
  if (!prompt) throw new Error("butler run needs a prompt");
  const config = loadConfig();
  const workspaceFlag = flagString(flags, "workspace");
  if (workspaceFlag) config.workspace = path.resolve(workspaceFlag);
  const maxStepsText = flagString(flags, "max-steps");
  const maxSteps = maxStepsText ? Number(maxStepsText) : config.policy.maxSteps;
  const taskId = randomUUID();
  const transcriptDir = path.join(config.workspace, ".butler", "transcripts");
  mkdirSync(transcriptDir, { recursive: true });
  const transcriptPath = path.join(transcriptDir, `cli-${new Date().toISOString().replace(/[:.]/g, "-")}-${taskId}.jsonl`);
  const broker = new ApprovalBroker(cliApproval);
  const authority = new AuthorityStore(config.workspace);
  const actionRunner = new ActionRunner({
    workspace: config.workspace,
    broker,
    transcriptPath,
    headlessBrowser: config.browser.headless,
    browserProfileDir: path.join(config.workspace, ".butler", "browser-profiles", taskId),
    taskId,
    authority,
  });
  try {
    const provider = createProvider(config.provider);
    const agent = new AgentRunner({
      provider,
      model: config.provider.model,
      actionRunner,
      taskId,
      maxSteps,
      ...(config.provider.maxTokens !== undefined ? { maxTokens: config.provider.maxTokens } : {}),
      ...(config.provider.temperature !== undefined ? { temperature: config.provider.temperature } : {}),
      onAction: (action) => {
        console.log(`[${action.status}] ${action.proposal.tool}: ${action.output.split("\n")[0] ?? ""}`);
      },
    });
    const result = await agent.run(prompt);
    console.log(`\n${result.finalText}`);
    console.log(`\nstatus: ${result.status}; transcript: ${result.transcriptPath ?? transcriptPath}`);
    if (result.status === "failed") process.exitCode = 1;
  } finally {
    await actionRunner.close().catch(() => {});
  }
}

function commandTools(): void {
  for (const tool of publicToolSpecs()) {
    console.log(`${tool.tier}  ${tool.name}  (${providerToolName(tool.name)})`);
    console.log(`    ${tool.description}`);
  }
}

async function commandDoctor(): Promise<void> {
  const config = loadConfig();
  const major = Number(process.versions.node.split(".")[0]);
  console.log(`node: ${process.version} ${major >= 24 ? "ok" : "too old; need Node 24+"}`);
  const browser = findBrowserExecutable();
  console.log(`browser: ${browser ?? "not found; install Brave/Chrome or set BUTLER_BROWSER"}`);
  console.log(`workspace: ${config.workspace}`);
  console.log(`provider: ${config.provider.type} ${config.provider.baseUrl} model=${config.provider.model}`);
  if (config.provider.apiKeyEnv) {
    console.log(`api key env: ${config.provider.apiKeyEnv} ${process.env[config.provider.apiKeyEnv] ? "set" : "not set"}`);
  }
  try {
    const headers: Record<string, string> = {};
    const key = config.provider.apiKeyEnv ? process.env[config.provider.apiKeyEnv] : undefined;
    if (key) {
      if (config.provider.type === "anthropic") {
        headers["x-api-key"] = key;
        headers["anthropic-version"] = "2023-06-01";
      } else headers.authorization = `Bearer ${key}`;
    }
    const baseUrl = config.provider.baseUrl.replace(/\/$/, "");
    const response = await fetch(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(5_000) });
    console.log(`provider probe: HTTP ${response.status}`);
  } catch (error) {
    console.log(`provider probe: failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function commandReplay(positional: string[]): void {
  const file = positional[0];
  if (!file) throw new Error("butler replay needs a transcript path");
  const { header, entries } = readTranscript(file);
  const report = replayTranscript(header, entries);
  console.log(`valid transcript: ${report.entries} entries, ${report.executed} executed, ${report.approvalsAsked} approvals, ${report.refused} refused`);
  console.log(`head: ${report.head}`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseFlags(rest);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(usage());
    return;
  }
  if (command === "serve") return commandServe(flags);
  if (command === "run") return commandRun(positional, flags);
  if (command === "tools") return commandTools();
  if (command === "doctor") return commandDoctor();
  if (command === "replay") return commandReplay(positional);
  throw new Error(`unknown command: ${command}\n\n${usage()}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
