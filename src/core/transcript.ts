import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { canonicalJson, sha256Hex, type JsonValue } from "./canonical.js";
import { defaultRules, initialState, step, type AuthoritySnapshot, type Effect, type Rules, type Stamped, type State } from "./kernel.js";

const GENESIS = "genesis";

export interface TranscriptHeader {
  butler_transcript: 1 | 2;
  rules: Rules;
  authority?: AuthoritySnapshot;
}

export interface TranscriptEntry {
  seq: number;
  atMs: number;
  event: Stamped["event"];
  effects: Effect[];
  prev: string;
  hash: string;
}

function jsonReady(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function entryHash(prev: string, stamped: Stamped, effects: Effect[]): string {
  return sha256Hex(
    canonicalJson({
      prev,
      event: jsonReady({ atMs: stamped.atMs, event: stamped.event }),
      effects: jsonReady(effects),
    } as JsonValue),
  );
}

export class TranscriptRecorder {
  state: State;
  readonly rules: Rules;
  readonly authority: AuthoritySnapshot | undefined;
  readonly entries: TranscriptEntry[] = [];

  constructor(rules: Rules = defaultRules(), authority?: AuthoritySnapshot) {
    this.rules = { ...rules };
    this.authority = authority ? structuredClone(authority) : undefined;
    this.state = initialState(this.rules, authority);
  }

  feed(stamped: Stamped): Effect[] {
    const result = step(this.state, stamped);
    this.state = result.state;
    const prev = this.entries.at(-1)?.hash ?? GENESIS;
    const entry: TranscriptEntry = {
      seq: this.entries.length,
      atMs: stamped.atMs,
      event: stamped.event,
      effects: result.effects,
      prev,
      hash: entryHash(prev, stamped, result.effects),
    };
    this.entries.push(entry);
    return result.effects;
  }

  header(): TranscriptHeader {
    if (this.authority) return { butler_transcript: 2, rules: this.rules, authority: structuredClone(this.authority) };
    return { butler_transcript: 1, rules: this.rules };
  }

  static line(entry: TranscriptEntry): string {
    return `${JSON.stringify(entry)}\n`;
  }
}

export function startTranscriptFile(path: string, header: TranscriptHeader): void {
  writeFileSync(path, `${JSON.stringify(header)}\n`, { encoding: "utf8", flag: "wx" });
}

export function appendTranscriptEntry(path: string, entry: TranscriptEntry): void {
  appendFileSync(path, TranscriptRecorder.line(entry), "utf8");
}

export function readTranscript(path: string): { header: TranscriptHeader; entries: TranscriptEntry[] } {
  const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim().length > 0);
  if (lines.length === 0) throw new Error("empty transcript");
  const header = JSON.parse(lines[0] as string) as TranscriptHeader;
  if (header.butler_transcript !== 1 && header.butler_transcript !== 2) throw new Error("unsupported transcript version");
  const entries = lines.slice(1).map((line, index) => {
    try {
      return JSON.parse(line) as TranscriptEntry;
    } catch (error) {
      throw new Error(`transcript line ${index + 2}: invalid JSON`, { cause: error });
    }
  });
  return { header, entries };
}

export interface ReplayReport {
  entries: number;
  executed: number;
  approvalsAsked: number;
  refused: number;
  cancelled: number;
  head: string;
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(jsonReady(a)) === canonicalJson(jsonReady(b));
}

/** Check the hash chain and re-run the kernel. Fails at the first edited, dropped, or reordered entry. */
export function replayTranscript(header: TranscriptHeader, entries: TranscriptEntry[]): ReplayReport {
  let state = header.butler_transcript === 2 ? initialState(header.rules, header.authority) : initialState(header.rules);
  let prev = GENESIS;
  const report: ReplayReport = { entries: entries.length, executed: 0, approvalsAsked: 0, refused: 0, cancelled: 0, head: prev };

  for (const [index, entry] of entries.entries()) {
    if (entry.seq !== index) throw new Error(`entry ${index}: sequence number is ${entry.seq}; entries were dropped or reordered`);
    if (entry.prev !== prev) throw new Error(`entry ${index}: does not link to the previous entry`);
    const stamped: Stamped = { atMs: entry.atMs, event: entry.event };
    const hash = entryHash(entry.prev, stamped, entry.effects);
    if (hash !== entry.hash) throw new Error(`entry ${index}: hash mismatch; the entry was edited`);
    const replayed = step(state, stamped);
    if (!sameJson(replayed.effects, entry.effects)) {
      throw new Error(`entry ${index}: replay produced different effects`);
    }
    for (const effect of entry.effects) {
      if (effect.type === "execute") report.executed += 1;
      if (effect.type === "ask_approval") report.approvalsAsked += 1;
      if (effect.type === "refuse") report.refused += 1;
      if (effect.type === "cancelled") report.cancelled += effect.ids.length;
    }
    state = replayed.state;
    prev = entry.hash;
  }
  report.head = prev;
  return report;
}
