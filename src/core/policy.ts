import type { JsonObject, JsonValue } from "./canonical.js";
import type { Tier } from "./kernel.js";
import { resolveInsideWorkspace } from "./workspace.js";

export interface BashRisk {
  tier: Tier;
  reason: string;
}

const destructivePatterns = [
  // Any rm invocation is a deletion. Deletion is irreversible, so it is always T3,
  // not only when it carries force flags. Word matching can over-trigger on files
  // named "rm"; that direction fails safe.
  /\brm\b/i,
  /\bsrm\b/i,
  /\bfind\b[^\n;|]*\s-delete\b/i,
  /\bpkill\b|\bkillall\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*[fdx][a-z]*\b/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bdiskutil\s+erase/i,
  /\bdd\b[^\n;|&]*\bof=/i,
  /\bshutdown\b|\breboot\b/i,
  /\bformat\s+[a-z]:/i,
];

/** Locations whose contents are credentials or session secrets, regardless of the command used to reach them. */
const sensitiveLocationPattern = /\.ssh\b|\.aws\b|\.gnupg\b|\.kube\b|\.docker\b|keychain|Login Data|\/Cookies\b|cookies\.sqlite/i;

/** Butler's own runtime state: transcripts, browser profiles, config. Agents never need to write here. */
const butlerStatePattern = /\.butler(?:\/|\b)/;

const irreversibleRemotePatterns = [
  /\bnpm\s+publish\b/i,
  /\byarn\s+publish\b/i,
  /\bpnpm\s+publish\b/i,
  /\bgit\s+push\b/i,
  /\bterraform\s+(?:apply|destroy)\b/i,
  /\bkubectl\s+delete\b/i,
  /\bhelm\s+(?:install|upgrade|uninstall|rollback)\b/i,
  /\bvercel\s+(?:deploy|--prod)\b/i,
  /\brailway\s+(?:up|deploy)\b/i,
];

const secretAccessPatterns = [
  /\bsecurity\s+find-(?:generic|internet)-password\b/i,
  /\bcat\s+[^\n;|&]*(?:^|\s|\/)\.ssh\/id_/i,
  /\bprintenv\b[^\n;|&]*(?:key|token|secret|password)/i,
  /\bop\s+(?:read|get)\b/i,
  /\baws\s+secretsmanager\s+get-secret-value\b/i,
  /\bgcloud\s+secrets\s+versions\s+access\b/i,
];

const exactReadOnlyCommands = new Set([
  "pwd",
  "git status",
  "git diff",
  "git log",
  "git show",
  "git branch",
  "node --version",
  "npm --version",
  "pnpm --version",
  "yarn --version",
  "python --version",
  "python3 --version",
  "rustc --version",
  "cargo --version",
]);

const echoPattern = /^echo\s+[\w\s@./:=+,:'"[\]{}()%+-]*\s*$/;
const whichPattern = /^(?:which|type)\s+[\w@./:=+,-]+\s*$/;
const pathReadCommands = new Set(["ls", "cat", "head", "tail"]);

function simpleTokens(command: string): string[] {
  return command.trim().split(/\s+/).filter(Boolean);
}

function unsafePathToken(token: string): boolean {
  return (
    token.startsWith("-") ||
    token.startsWith("~") ||
    token.includes("\0") ||
    // Glob and brace metacharacters expand inside /bin/sh after classification, and a wildcard
    // can pull symlinked or outside paths into a "read-only" command, so they are never T0.
    /[*?[\]{}]/.test(token) ||
    token.split(/[\\/]+/).includes("..")
  );
}

function pathInsideWorkspace(workspaceReal: string, token: string): boolean {
  if (unsafePathToken(token)) return false;
  try {
    resolveInsideWorkspace(workspaceReal, token);
    return true;
  } catch {
    return false;
  }
}

function hasShellControl(command: string): boolean {
  return /[\n;&|`$<>()]/.test(command);
}

/** True only for a small read-only command allowlist. grep/rg/find stay T2 because flags such as -delete and -exec change behavior. */
function isWorkspaceReadOnly(command: string, workspaceReal?: string): boolean {
  const trimmed = command.trim().replace(/\s+/g, " ");
  if (exactReadOnlyCommands.has(trimmed) || echoPattern.test(trimmed) || whichPattern.test(trimmed)) return true;
  if (!workspaceReal) return false;
  const tokens = simpleTokens(trimmed);
  const commandName = tokens[0] ?? "";
  if (!pathReadCommands.has(commandName) || tokens.length < 2) return false;
  return tokens.slice(1).every((token) => pathInsideWorkspace(workspaceReal, token));
}

/** True when a workspace-relative path points inside Butler's own runtime state directory. */
export function isButlerStatePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return normalized === ".butler" || normalized.startsWith(".butler/");
}

/** Conservative shell risk classification. Unknown shell behavior defaults to T2, because parsing shell perfectly is out of scope. */
export function classifyBash(command: string, workspaceReal?: string): BashRisk {
  if (secretAccessPatterns.some((pattern) => pattern.test(command)) || sensitiveLocationPattern.test(command)) {
    return { tier: "T3", reason: "the command may expose credentials or secrets" };
  }
  if (destructivePatterns.some((pattern) => pattern.test(command))) {
    return { tier: "T3", reason: "the command is destructive or irreversible" };
  }
  if (butlerStatePattern.test(command)) {
    return { tier: "T3", reason: "the command touches Butler runtime state, which holds the audit transcripts" };
  }
  if (irreversibleRemotePatterns.some((pattern) => pattern.test(command))) {
    return { tier: "T3", reason: "the command publishes or changes remote state" };
  }
  if (!hasShellControl(command.trim()) && isWorkspaceReadOnly(command, workspaceReal)) {
    return { tier: "T0", reason: "read-only local inspection" };
  }
  return { tier: "T2", reason: "shell commands may mutate local or remote state" };
}

function digitsOnly(text: string): string {
  return text.replace(/\D/g, "");
}

export function luhnValid(digits: string): boolean {
  if (!/^\d{12,19}$/.test(digits)) return false;
  let sum = 0;
  let doubleDigit = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (doubleDigit) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleDigit = !doubleDigit;
  }
  return sum % 10 === 0;
}

export function containsCardNumber(text: string): boolean {
  const matches = text.match(/(?:\d[ -]?){12,19}/g) ?? [];
  return matches.some((match) => luhnValid(digitsOnly(match)));
}

/** Key names that carry credentials, matched as substrings: pages and MCP servers rename keys (access_token, authorization) to slip past exact-name checks. */
const secretKeyPattern = /pass|secret|token|api.?key|auth|credential|cvv|cvc/i;
/** Unmistakable credential value shapes (OpenAI-style keys, AWS access key IDs, GitHub/Slack/Google tokens, JWTs). */
const secretValuePattern = /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{30,}|\beyJhbGciOi[A-Za-z0-9_-]{10,}/;

function inspectString(key: string | undefined, value: string): string | undefined {
  if (containsCardNumber(value)) return "payment card numbers are never automated";
  if (secretValuePattern.test(value)) {
    return "passwords, tokens, API keys, and card security codes are never automated";
  }
  if (key && secretKeyPattern.test(key)) {
    return "passwords, tokens, API keys, and card security codes are never automated";
  }
  return undefined;
}

/** Host-owned hard refusals. Recursive inspection is deliberate: model output is untrusted input here. */
export function refusalForValue(value: JsonValue, key?: string): string | undefined {
  if (typeof value === "string") return inspectString(key, value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const refusal = refusalForValue(item, key);
      if (refusal) return refusal;
    }
    return undefined;
  }
  if (typeof value === "object" && value !== null) {
    for (const [childKey, childValue] of Object.entries(value)) {
      const refusal = refusalForValue(childValue, childKey);
      if (refusal) return refusal;
    }
  }
  return undefined;
}

export function refusalForArgs(args: JsonObject): string | undefined {
  return refusalForValue(args);
}

function decodeRepeated(text: string): string {
  let out = text;
  for (let index = 0; index < 2; index += 1) {
    try {
      const decoded = decodeURIComponent(out);
      if (decoded === out) break;
      out = decoded;
    } catch {
      break;
    }
  }
  return out;
}

function normalize(text: string): string {
  return decodeRepeated(text).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Detect data-derived arguments. Short untrusted outputs (>= 8 normalized chars) taint only exact copies; longer ones taint substring matches, so short secrets copied out of a page still escalate. */
export function argsAreTainted(args: JsonValue, untrustedTexts: string[]): boolean {
  if (untrustedTexts.length === 0) return false;
  const normalizedSources = untrustedTexts.map(normalize).filter((text) => text.length >= 8);
  if (normalizedSources.length === 0) return false;

  const check = (value: JsonValue): boolean => {
    if (typeof value === "string") {
      const needle = normalize(value);
      if (needle.length < 8) return false;
      return normalizedSources.some((source) =>
        source.length >= 24
          ? source.includes(needle) || (needle.length >= 64 && needle.includes(source))
          : source === needle,
      );
    }
    if (Array.isArray(value)) return value.some(check);
    if (typeof value === "object" && value !== null) return Object.values(value).some(check);
    return false;
  };
  return check(args);
}
