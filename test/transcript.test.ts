import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TranscriptRecorder, appendTranscriptEntry, readTranscript, replayTranscript, startTranscriptFile } from "../src/core/transcript.js";
import { defaultRules, type AuthoritySnapshot, type Event, type Proposal } from "../src/core/kernel.js";

function proposal(id: number, tier: "T0" | "T1" | "T2" | "T3"): Proposal {
  return { id, tool: "test.tool", args: { id }, tier, tainted: false, readback: `action ${id}` };
}

test("hash-chained transcript replays exactly", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "butler-transcript-"));
  try {
    const recorder = new TranscriptRecorder();
    const file = path.join(dir, "events.jsonl");
    startTranscriptFile(file, recorder.header());
    for (const event of [
      { type: "propose", proposal: proposal(1, "T0") } as const,
      { type: "result", id: 1, ok: true, output: "done" } as const,
    ]) {
      recorder.feed({ atMs: 1, event });
      const entry = recorder.entries.at(-1);
      assert.ok(entry);
      appendTranscriptEntry(file, entry);
    }
    const read = readTranscript(file);
    const report = replayTranscript(read.header, read.entries);
    assert.equal(report.entries, 2);
    assert.equal(report.executed, 1);
    assert.match(report.head, /^[0-9a-f]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replay detects tampering", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "butler-transcript-"));
  try {
    const recorder = new TranscriptRecorder();
    const file = path.join(dir, "events.jsonl");
    startTranscriptFile(file, recorder.header());
    recorder.feed({ atMs: 1, event: { type: "propose", proposal: proposal(1, "T0") } });
    appendTranscriptEntry(file, recorder.entries.at(-1)!);
    const text = readFileSync(file, "utf8").replace('"test.tool"', '"evil.tool"');
    writeFileSync(file, text);
    const read = readTranscript(file);
    assert.throws(() => replayTranscript(read.header, read.entries), /hash mismatch|different effects/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("version 2 transcript replays authority header and authority events exactly", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "butler-transcript-authority-"));
  try {
    const initial: AuthoritySnapshot = {
      revision: 1,
      autoT2: true,
      grants: [{ id: "g1", tool: "test.tool", tier: "T1" }],
    };
    const recorder = new TranscriptRecorder(defaultRules(), initial);
    const file = path.join(dir, "events.jsonl");
    assert.deepEqual(recorder.header(), { butler_transcript: 2, rules: defaultRules(), authority: initial });
    startTranscriptFile(file, recorder.header());
    const events: Event[] = [
      { type: "propose", proposal: proposal(1, "T1") },
      { type: "result", id: 1, ok: true, output: "done" },
      { type: "authority", snapshot: { revision: 2, autoT2: true, grants: [] } },
      { type: "propose", proposal: { ...proposal(2, "T1"), args: { id: 2 } } },
    ];
    for (const event of events) {
      recorder.feed({ atMs: 1, event });
      appendTranscriptEntry(file, recorder.entries.at(-1)!);
    }
    const read = readTranscript(file);
    assert.equal(read.header.butler_transcript, 2);
    const report = replayTranscript(read.header, read.entries);
    assert.equal(report.entries, 4);
    assert.equal(report.executed, 1);
    assert.equal(report.approvalsAsked, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
