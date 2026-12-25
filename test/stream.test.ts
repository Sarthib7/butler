import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ScreenStream, assertTranscriptSafe, frameLabel, frameRefEvent, screenStreamTool } from "../src/runtime/stream.js";

const SETTINGS = { fps: 2, maxWidth: 1280, quality: 0.7, maxAgeMs: 5_000 };
const BLOB = Buffer.from("screen-bytes-never-in-the-transcript".repeat(12)).toString("base64");

function fakeStream(root: string, name: string, body: string): string {
  const file = path.join(root, name);
  writeFileSync(file, `#!${process.execPath}\n${body}`);
  chmodSync(file, 0o755);
  return file;
}

/** These cases drive real spawned children, so the awaited condition is child output rather than a fixed delay. */
async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition never became true");
}

function frameLine(index: number, hashLetter: string): string {
  return JSON.stringify({ t: Date.now(), hash: hashLetter.repeat(64), mediaType: "image/jpeg", data: `${BLOB}${index}` });
}

test("the ring keeps the last three frames and still counts repeated hashes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-ring-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    const lines = ["a", "a", "b", "c", "d"].map((letter, index) => frameLine(index, letter));
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "ring.mjs", [
      "const lines = " + JSON.stringify(lines) + ";",
      "for (const line of lines) process.stdout.write(line + \"\\n\");",
      "setInterval(() => {}, 1_000);",
      "process.on(\"SIGTERM\", () => process.exit(0));",
    ].join("\n"));
    stream = new ScreenStream(SETTINGS, { cwd: root });
    await stream.start();
    await until(() => stream?.frames === 5);
    assert.equal(stream.error, null);
    assert.deepEqual(stream.buffered().map((frame) => frame.hash[0]), ["b", "c", "d"]);
    assert.deepEqual(stream.buffered().map((frame) => frame.seq), [2, 3, 4]);
    assert.equal(stream.latest()?.hash, "d".repeat(64));
    await stream.stop();
    assert.equal(stream.running, false);
  } finally {
    await stream?.stop().catch(() => {});
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failing child clears the ring, records one error, and latest() goes null", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-fail-"));
  const old = process.env.BUTLER_STREAM_BIN;
  try {
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "fail.mjs", [
      "process.stdout.write(" + JSON.stringify(frameLine(0, "f")) + " + \"\\n\");",
      "process.exit(3);",
    ].join("\n"));
    const stream = new ScreenStream(SETTINGS, { cwd: root });
    await stream.start();
    await until(() => stream.error !== null && !stream.running);
    assert.equal(stream.frames, 1);
    assert.equal(stream.latest(), null);
    assert.match(String(stream.error), /exited with code 3/);
    const recorded = stream.error;
    await stream.stop();
    assert.equal(stream.error, recorded, "the error must be recorded once");
  } finally {
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing helper records an error instead of throwing", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-missing-"));
  const old = process.env.BUTLER_STREAM_BIN;
  try {
    process.env.BUTLER_STREAM_BIN = path.join(root, "not-built");
    const stream = new ScreenStream(SETTINGS, { cwd: root });
    await stream.start();
    assert.equal(stream.latest(), null);
    assert.match(String(stream.error), /not-built/);
    assert.equal(stream.running, false);
    await stream.stop();
  } finally {
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed stream lines are skipped without losing the frames around them", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-noise-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "noise.mjs", [
      "process.stdout.write(\"{not json\\n\");",
      "process.stdout.write(" + JSON.stringify(frameLine(1, "1")) + " + \"\\n\");",
      "process.stdout.write(" + JSON.stringify(JSON.stringify({ t: "soon", hash: 42 })) + " + \"\\n\");",
      "process.stdout.write(" + JSON.stringify(frameLine(2, "2")) + " + \"\\n\");",
      "setInterval(() => {}, 1_000);",
      "process.on(\"SIGTERM\", () => process.exit(0));",
    ].join("\n"));
    stream = new ScreenStream(SETTINGS, { cwd: root });
    await stream.start();
    await until(() => stream?.frames === 2);
    assert.equal(stream.error, null);
    assert.deepEqual(stream.buffered().map((frame) => frame.seq), [0, 1]);
    await stream.stop();
  } finally {
    await stream?.stop().catch(() => {});
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("stop() terminates the child with SIGTERM and escalates to SIGKILL if ignored", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-stop-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "stubborn.mjs", [
      "process.stdout.write(" + JSON.stringify(frameLine(0, "5")) + " + \"\\n\");",
      "process.on(\"SIGTERM\", () => {});",
      "setInterval(() => {}, 1_000);",
    ].join("\n"));
    stream = new ScreenStream(SETTINGS, { cwd: root, killDelayMs: 150 });
    await stream.start();
    const pid = stream.pid;
    assert.ok(pid);
    await until(() => stream?.frames === 1);
    await stream.stop();
    assert.equal(stream.running, false);
    await until(() => {
      try {
        process.kill(pid as number, 0);
        return false;
      } catch {
        return true;
      }
    });
  } finally {
    await stream?.stop().catch(() => {});
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("frame projections carry hash and time only, never the payload", () => {
  const frame = { t: 1_735_100_000_000, hash: "0123abcd".padEnd(64, "0"), mediaType: "image/jpeg", data: BLOB, seq: 7 };
  assert.equal(frameLabel(frame), "[live frame 0123abcd t=1735100000000]");
  assert.deepEqual(frameRefEvent(frame), { type: "frame_ref", hash: frame.hash, t: frame.t, seq: 7 });
  assert.ok(!JSON.stringify(frameRefEvent(frame)).includes(BLOB));
  assert.throws(() => assertTranscriptSafe(`look ${BLOB} here`), /image bytes/);
  assert.throws(() => frameRefEvent({ ...frame, hash: BLOB }), /image bytes/);
  assert.throws(() => frameRefEvent({ ...frame, t: Number.NaN }), /frame timestamp/);
});

test("screen.stream is a T2 gate whose readback names the fps and whose result is untrusted", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-tool-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "gate.mjs", [
      "process.stdout.write(" + JSON.stringify(frameLine(0, "9")) + " + \"\\n\");",
      "setInterval(() => {}, 1_000);",
      "process.on(\"SIGTERM\", () => process.exit(0));",
    ].join("\n"));
    const context = { workspace: root } as never;
    stream = new ScreenStream(SETTINGS, { cwd: root });
    const tool = screenStreamTool(stream, SETTINGS);
    assert.equal(tool.name, "screen.stream");
    assert.equal(tool.tier, "T2");
    assert.equal(await tool.readback({ fps: 3 }, context), "Watch screen at 3 fps for this task (memory only, stop anytime)");
    assert.equal(await tool.readback({}, context), "Watch screen at 2 fps for this task (memory only, stop anytime)");
    assert.throws(() => tool.validate({ fps: 9 }), /fps must be an integer from 1 to 4/);
    tool.validate({});
    const first = await tool.execute({}, context);
    assert.equal(first.untrusted, true, "live capture must enter the taint path");
    assert.match(String(first.content), /2 fps/);
    await stream.stop();
  } finally {
    await stream?.stop().catch(() => {});
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

// Integration exception to the no-timers rule: these two cases measure real cross-process
// wall-clock budgets (pipe-to-ring latency, SIGTERM-then-SIGKILL propagation). Fake timers
// cannot move a spawned child's clock, so the awaited condition is the child's own output
// and only the budget bound is measured against the platform clock.
test("the ring reflects a new frame within 5 ms of the child emitting it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-latency-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    const measured = "{ t: Date.now(), hash: " + JSON.stringify("7".repeat(64)) + ", mediaType: \"image/jpeg\", data: " + JSON.stringify(BLOB) + " }";
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "latency.mjs", [
      // The warm-up frame proves the reader's stdout listener is live before the measured emit.
      "process.stdout.write(" + JSON.stringify(frameLine(0, "a")) + " + \"\\n\");",
      "setTimeout(() => {",
      "  process.stdout.write(JSON.stringify(" + measured + ") + \"\\n\");",
      "}, 150);",
      "setInterval(() => {}, 1_000);",
      "process.on(\"SIGTERM\", () => process.exit(0));",
    ].join("\n"));
    stream = new ScreenStream(SETTINGS, { cwd: root });
    await stream.start();
    await until(() => stream?.frames === 1);
    // Spin on the event loop (no fixed delay) so the observation granularity is one tick.
    let observed = false;
    const deadline = performance.now() + 2_000;
    while (!observed && performance.now() < deadline) {
      await new Promise((resolve) => setImmediate(resolve));
      observed = stream.frames === 2;
    }
    assert.ok(observed, "the measured frame must arrive");
    const frame = stream.latest();
    assert.ok(frame);
    assert.equal(frame.seq, 1);
    assert.ok(Date.now() - frame.t <= 5, `emit-to-ring latency was ${Date.now() - frame.t} ms`);
  } finally {
    await stream?.stop().catch(() => {});
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("stop() kills a SIGTERM-ignoring child within 2.2 s at the default kill delay", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-kill-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "stubborn-default.mjs", [
      "process.stdout.write(" + JSON.stringify(frameLine(0, "4")) + " + \"\\n\");",
      "process.on(\"SIGTERM\", () => {});",
      "setInterval(() => {}, 1_000);",
    ].join("\n"));
    stream = new ScreenStream(SETTINGS, { cwd: root });
    await stream.start();
    const pid = stream.pid;
    assert.ok(pid);
    await until(() => stream?.frames === 1);
    const started = performance.now();
    await stream.stop();
    assert.ok(performance.now() - started <= 2_200, "SIGKILL must land within the 2.2 s budget");
    assert.equal(stream.running, false);
    await until(() => {
      try {
        process.kill(pid as number, 0);
        return false;
      } catch {
        return true;
      }
    }, 3_000);
  } finally {
    await stream?.stop().catch(() => {});
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});
