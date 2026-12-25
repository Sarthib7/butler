import { canonicalJson, sha256Hex, type JsonObject, type JsonValue } from "./canonical.js";

/** Risk tier of an action. T0 reads, T1 is reversible, T2 is hard to reverse, T3 is money/credentials/irreversible. */
export type Tier = "T0" | "T1" | "T2" | "T3";
export type Via = "voice" | "key" | "click" | "api";
export type Digest = string;
export type GrantTier = "T1" | "T2";

export interface AuthorityGrant {
  id: string;
  tool: string;
  tier: GrantTier;
}

export interface AuthoritySnapshot {
  revision: number;
  autoT2: boolean;
  grants: AuthorityGrant[];
}

const tierOrder: Record<Tier, number> = { T0: 0, T1: 1, T2: 2, T3: 3 };

export function maxTier(a: Tier, b: Tier): Tier {
  return tierOrder[a] >= tierOrder[b] ? a : b;
}

export function raiseTier(tier: Tier): Tier {
  if (tier === "T0") return "T0";
  if (tier === "T1") return "T2";
  return "T3";
}

export interface Target {
  snapshot: string;
  ref: string;
  role: string;
  label: string;
}

/** Lowercased tokens of a label, split on non-alphanumeric and camelCase boundaries so "PayNow" yields pay, now. */
function labelTokens(label: string): string[] {
  return label
    .split(/[^a-zA-Z0-9]+/)
    .flatMap((chunk) => chunk.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .filter(Boolean)
    .map((token) => token.toLowerCase());
}

/**
 * Word match on page-controlled labels. Multi-word entries match as phrases; single words match
 * whole tokens; `prefixWords` also match token prefixes, because pages glue money verbs into
 * compounds such as "PayNow" or "Paynow" to slip past exact-token checks. Over-triggering fails
 * safe: a higher tier only asks for approval.
 */
function hasWord(label: string, words: string[], prefixWords: string[] = []): boolean {
  const lower = label.toLowerCase();
  const tokens = labelTokens(label);
  const spaced = tokens.join(" ");
  const phraseOrToken = words.some((word) => {
    const normalized = word.toLowerCase();
    return normalized.includes(" ")
      ? lower.includes(normalized) || spaced.includes(normalized)
      : tokens.includes(normalized);
  });
  const byPrefix = prefixWords.some((word) => tokens.some((token) => token.startsWith(word)));
  return phraseOrToken || byPrefix;
}

/** Tier from the resolved target, not from the tool name. */
export function targetTier(role: string, label: string): Tier {
  if (
    hasWord(label, [
      "pay",
      "payment",
      "purchase",
      "buy",
      "checkout",
      "place order",
      "transfer",
      "donate",
      "password",
      "passcode",
      "pin",
      "cvv",
      "cvc",
      "iban",
      "delete account",
      "close account",
    ], ["pay", "buy", "checkout", "transfer", "donate", "purchase"])
  ) {
    return "T3";
  }
  const acts = ["button", "link", "menuitem", "submit", "tab"].includes(role.toLowerCase());
  if (acts && /^[\s✓✔☑]+$/u.test(label.trim())) return "T2";
  if (
    hasWord(label, [
      "submit",
      "send",
      "save",
      "delete",
      "remove",
      "confirm",
      "publish",
      "post",
      "apply",
      "sign",
      "approve",
      "share",
      "continue",
      "next",
      "ok",
      "subscribe",
    ])
  ) {
    return "T2";
  }
  return "T1";
}

export interface Proposal {
  id: number;
  scope?: string;
  tool: string;
  args: JsonObject;
  tier: Tier;
  tainted: boolean;
  refusal?: string;
  readback: string;
  target?: Target;
}

export function effectiveTier(proposal: Proposal): Tier {
  const base = proposal.target ? maxTier(proposal.tier, targetTier(proposal.target.role, proposal.target.label)) : proposal.tier;
  return proposal.tainted ? raiseTier(base) : base;
}

/** Digest of exactly what will run. Approval binds to this value. */
export function proposalDigest(proposal: Proposal): Digest {
  const canonical = canonicalJson({
    id: proposal.id,
    scope: proposal.scope ?? null,
    tool: proposal.tool,
    args: proposal.args,
    tier: effectiveTier(proposal),
    target: proposal.target ?? null,
  } as JsonValue);
  return sha256Hex(canonical);
}

export const AUTO_DEFAULT_MS = 15 * 60_000;
export const AUTO_OFFER_MS = 30_000;

export type AutoScope = { type: "task" } | { type: "for_ms"; ms: number };

export interface Stamped {
  atMs: number;
  event: Event;
}

export type Event =
  | { type: "task_start"; task: number; text: string }
  | { type: "propose"; proposal: Proposal }
  | { type: "approve"; digest: Digest; via: Via }
  | { type: "decline"; digest: Digest }
  | { type: "result"; id: number; ok: boolean; output: string; verified?: boolean }
  | { type: "auto_mode"; on: boolean; scope: AutoScope }
  | { type: "auto_confirm"; via: Via }
  | { type: "authority"; snapshot: AuthoritySnapshot }
  | { type: "observe"; snapshot: string }
  | { type: "artifacts"; hashes: Record<string, string> }
  | { type: "stream_start"; fps: number }
  | { type: "stream_end"; frames: number }
  | { type: "frame_ref"; hash: string; t: number; seq: number }
  | { type: "stop" }
  | { type: "task_end"; task: number };

export type Effect =
  | { type: "execute"; id: number; tool: string; args: JsonObject; digest: Digest; announce: boolean }
  | { type: "ask_approval"; id: number; digest: Digest; readback: string; tier: Tier; needsKey: boolean }
  | { type: "refuse"; id: number; reason: string }
  | { type: "stale"; id: number }
  | { type: "cancelled"; ids: number[] }
  | { type: "announce"; text: string }
  | { type: "ask_auto_confirm"; text: string; expiresMs: number }
  | { type: "reject"; reason: string };

export interface Rules {
  voiceApprovesT2: boolean;
  voiceApprovesT3: boolean;
}

export const defaultRules = (): Rules => ({ voiceApprovesT2: false, voiceApprovesT3: false });

export function needsKey(rules: Rules, tier: Tier): boolean {
  if (tier === "T2") return !rules.voiceApprovesT2;
  if (tier === "T3") return !rules.voiceApprovesT3;
  return false;
}

export interface Auto {
  scope: AutoScope;
  sinceMs: number;
  untilMs: number;
  task?: number;
}

export interface AutoOffer {
  scope: AutoScope;
  atMs: number;
  task?: number;
}

export interface State {
  rules: Rules;
  pending: Map<Digest, Proposal>;
  auto?: Auto;
  autoOffer?: AutoOffer;
  authority?: AuthoritySnapshot;
  task?: number;
  snapshot?: string;
  running: number[];
}

export function initialState(rules: Rules = defaultRules(), authority?: AuthoritySnapshot): State {
  return {
    rules,
    pending: new Map(),
    running: [],
    ...(authority ? { authority: structuredClone(authority) } : {}),
  };
}

function cloneState(state: State): State {
  return {
    rules: { ...state.rules },
    pending: new Map([...state.pending.entries()].map(([digest, proposal]) => [digest, structuredClone(proposal)])),
    ...(state.auto ? { auto: { ...state.auto } } : {}),
    ...(state.autoOffer ? { autoOffer: { ...state.autoOffer } } : {}),
    ...(state.authority ? { authority: structuredClone(state.authority) } : {}),
    ...(state.task !== undefined ? { task: state.task } : {}),
    ...(state.snapshot !== undefined ? { snapshot: state.snapshot } : {}),
    running: [...state.running],
  };
}

function hasGrant(authority: AuthoritySnapshot, tool: string, tier: GrantTier): boolean {
  return authority.grants.some((grant) => grant.tool === tool && grant.tier === tier);
}

export function autoActive(state: State, nowMs: number): boolean {
  if (!state.auto || nowMs >= state.auto.untilMs) return false;
  if (state.auto.scope.type === "task") return state.auto.task !== undefined && state.auto.task === state.task;
  return true;
}

function autoHow(scope: AutoScope): string {
  if (scope.type === "task") return `for this task, at most ${AUTO_DEFAULT_MS / 60_000} minutes`;
  return `for ${Math.ceil(scope.ms / 60_000)} minutes`;
}

/** The control kernel. Pure: the same state and event always give the same result. */
export function step(state: State, stamped: Stamped): { state: State; effects: Effect[] } {
  const s = cloneState(state);
  const effects: Effect[] = [];
  const now = stamped.atMs;

  if (s.auto && now >= s.auto.untilMs) {
    delete s.auto;
    effects.push({ type: "announce", text: "Auto mode ended." });
  }
  if (s.autoOffer && now >= s.autoOffer.atMs + AUTO_OFFER_MS) delete s.autoOffer;

  const event = stamped.event;
  switch (event.type) {
    case "task_start": {
      s.task = event.task;
      break;
    }
    case "propose": {
      const proposal = event.proposal;
      if (proposal.refusal) {
        effects.push({ type: "refuse", id: proposal.id, reason: proposal.refusal });
        break;
      }
      if (proposal.target && s.snapshot !== proposal.target.snapshot) {
        effects.push({ type: "stale", id: proposal.id });
        break;
      }
      if (s.running.includes(proposal.id) || [...s.pending.values()].some((pending) => pending.id === proposal.id)) {
        effects.push({ type: "reject", reason: `action ${proposal.id} was already proposed` });
        break;
      }
      const tier = effectiveTier(proposal);
      const digest = proposalDigest(proposal);
      const run = (announce: boolean): void => {
        s.running.push(proposal.id);
        effects.push({ type: "execute", id: proposal.id, tool: proposal.tool, args: proposal.args, digest, announce });
      };
      const authority = s.authority;
      const untainted = !proposal.tainted;
      if (tier === "T0") run(false);
      else if (!authority) {
        if (tier === "T1") run(true);
        else if (tier === "T2" && untainted && autoActive(s, now)) run(true);
        else askApproval();
      } else if (untainted && tier === "T1" && hasGrant(authority, proposal.tool, "T1")) run(true);
      else if (untainted && tier === "T2" &&
        ((autoActive(s, now) && authority.autoT2) || hasGrant(authority, proposal.tool, "T2"))) run(true);
      else askApproval();

      function askApproval(): void {
        effects.push({
          type: "ask_approval",
          id: proposal.id,
          digest,
          readback: proposal.readback,
          tier,
          needsKey: needsKey(s.rules, tier),
        });
        s.pending.set(digest, structuredClone(proposal));
      }
      break;
    }
    case "approve": {
      const proposal = s.pending.get(event.digest);
      if (!proposal) {
        effects.push({ type: "reject", reason: "nothing with that digest is waiting for approval" });
        break;
      }
      if (proposal.target && s.snapshot !== proposal.target.snapshot) {
        s.pending.delete(event.digest);
        effects.push({ type: "stale", id: proposal.id });
        break;
      }
      const tier = effectiveTier(proposal);
      if (event.via === "voice" && needsKey(s.rules, tier)) {
        effects.push({ type: "reject", reason: "this action needs a key press, click, or API approval, not a spoken yes" });
        break;
      }
      if (tier === "T3" && event.via === "api") {
        effects.push({ type: "reject", reason: "T3 actions need a click or typed key approval" });
        break;
      }
      s.pending.delete(event.digest);
      s.running.push(proposal.id);
      effects.push({ type: "execute", id: proposal.id, tool: proposal.tool, args: proposal.args, digest: event.digest, announce: false });
      break;
    }
    case "decline": {
      const proposal = s.pending.get(event.digest);
      if (!proposal) {
        effects.push({ type: "reject", reason: "nothing with that digest is waiting for approval" });
      } else {
        s.pending.delete(event.digest);
        effects.push({ type: "cancelled", ids: [proposal.id] });
      }
      break;
    }
    case "result": {
      const index = s.running.indexOf(event.id);
      if (index >= 0) s.running.splice(index, 1);
      else effects.push({ type: "reject", reason: `result for action ${event.id}, which was never allowed to run` });
      break;
    }
    case "auto_mode": {
      if (!event.on) {
        delete s.autoOffer;
        if (s.auto) {
          delete s.auto;
          effects.push({ type: "announce", text: "Auto mode off." });
        }
        break;
      }
      if (event.scope.type === "task" && s.task === undefined) {
        effects.push({ type: "reject", reason: "auto mode for this task needs a task in progress" });
        break;
      }
      const offer: AutoOffer = { scope: event.scope, atMs: now, ...(s.task !== undefined ? { task: s.task } : {}) };
      s.autoOffer = offer;
      effects.push({
        type: "ask_auto_confirm",
        text: `Auto mode ${autoHow(event.scope)}. Confirm explicitly to enable it.`,
        expiresMs: AUTO_OFFER_MS,
      });
      break;
    }
    case "auto_confirm": {
      const offer = s.autoOffer;
      delete s.autoOffer;
      if (!offer) {
        effects.push({ type: "reject", reason: "auto mode was not offered, or the offer expired" });
        break;
      }
      if (offer.scope.type === "task" && (offer.task === undefined || offer.task !== s.task)) {
        effects.push({ type: "reject", reason: "the task that auto mode was offered for has ended" });
        break;
      }
      const length = offer.scope.type === "task" ? AUTO_DEFAULT_MS : offer.scope.ms;
      s.auto = {
        scope: offer.scope,
        sinceMs: now,
        untilMs: now + length,
        ...(offer.task !== undefined ? { task: offer.task } : {}),
      };
      effects.push({
        type: "announce",
        text: `Auto mode on ${autoHow(offer.scope)}. I will still ask before money, passwords, or permanent changes.`,
      });
      const release = s.authority?.autoT2 === false ? [] : [...s.pending.entries()]
        .filter(([, proposal]) => effectiveTier(proposal) === "T2" && !proposal.tainted)
        .filter(([, proposal]) => !proposal.target || s.snapshot === proposal.target.snapshot)
        .map(([digest]) => digest);
      for (const digest of release) {
        const proposal = s.pending.get(digest);
        if (!proposal) continue;
        s.pending.delete(digest);
        s.running.push(proposal.id);
        effects.push({ type: "execute", id: proposal.id, tool: proposal.tool, args: proposal.args, digest, announce: true });
      }
      break;
    }
    case "authority": {
      s.authority = structuredClone(event.snapshot);
      if (!event.snapshot.autoT2) {
        delete s.autoOffer;
        if (s.auto) {
          delete s.auto;
          effects.push({ type: "announce", text: "Auto mode off." });
        }
      }
      break;
    }
    case "observe": {
      s.snapshot = event.snapshot;
      break;
    }
    case "artifacts": {
      break;
    }
    case "stop": {
      delete s.autoOffer;
      const ids = [...s.pending.values()].map((proposal) => proposal.id);
      s.pending.clear();
      s.running = [];
      if (ids.length > 0) effects.push({ type: "cancelled", ids });
      if (s.auto) {
        delete s.auto;
        effects.push({ type: "announce", text: "Auto mode off." });
      }
      break;
    }
    case "task_end": {
      if (s.task === event.task) {
        const ids = [...s.pending.values()].map((proposal) => proposal.id);
        s.pending.clear();
        if (ids.length > 0) effects.push({ type: "cancelled", ids });
        if (s.autoOffer?.scope.type === "task") delete s.autoOffer;
        if (s.auto?.scope.type === "task") {
          delete s.auto;
          effects.push({ type: "announce", text: "Auto mode off." });
        }
        delete s.task;
      }
      break;
    }
  }

  return { state: s, effects };
}
