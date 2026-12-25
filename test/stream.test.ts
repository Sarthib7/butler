import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ScreenStream, assertTranscriptSafe, frameLabel, frameRefEvent, screenStreamTool, streamBinary } from "../src/runtime/stream.js";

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

function frameData(index: number): string {
  return `${BLOB}${index}`;
}

function frameHash(data: string): string {
  return createHash("sha256").update(Buffer.from(data, "base64")).digest("hex");
}

function frameWith(mediaType: string, data: string): string {
  return JSON.stringify({ t: Date.now(), hash: frameHash(data), mediaType, data });
}

function frameLine(index: number): string {
  return frameWith("image/jpeg", frameData(index));
}

test("the ring keeps the last three frames and still counts repeated hashes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-ring-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    const lines = [frameLine(0), frameLine(0), frameLine(1), frameLine(2), frameLine(3)];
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
    assert.deepEqual(stream.buffered().map((frame) => frame.data), [frameData(1), frameData(2), frameData(3)]);
    assert.deepEqual(stream.buffered().map((frame) => frame.seq), [2, 3, 4]);
    assert.equal(stream.latest()?.data, frameData(3));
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
      "process.stdout.write(" + JSON.stringify(frameLine(0)) + " + \"\\n\");",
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

test("an invalid helper override falls back, and a missing default records an error instead of throwing", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-missing-"));
  const old = process.env.BUTLER_STREAM_BIN;
  const oldAx = process.env.BUTLER_AX_BIN;
  try {
    process.env.BUTLER_STREAM_BIN = path.join(root, "not-built");
    process.env.BUTLER_AX_BIN = path.join(root, "missing-butler-ax");
    const stream = new ScreenStream(SETTINGS, { cwd: root });
    await stream.start();
    assert.equal(stream.latest(), null);
    assert.match(String(stream.error), /butler-ax/);
    assert.match(String(stream.error), /not built/);
    assert.equal(stream.running, false);
    await stream.stop();
  } finally {
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    if (oldAx === undefined) delete process.env.BUTLER_AX_BIN; else process.env.BUTLER_AX_BIN = oldAx;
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
      "process.stdout.write(" + JSON.stringify(frameLine(1)) + " + \"\\n\");",
      "process.stdout.write(" + JSON.stringify(JSON.stringify({ t: "soon", hash: 42 })) + " + \"\\n\");",
      "process.stdout.write(" + JSON.stringify(frameLine(2)) + " + \"\\n\");",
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

test("a frame whose hash does not match its bytes is rejected", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-hash-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    const forged = JSON.stringify({ t: Date.now(), hash: "e".repeat(64), mediaType: "image/jpeg", data: frameData(0) });
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "forged.mjs", [
      "process.stdout.write(" + JSON.stringify(forged) + " + \"\\n\");",
      "process.stdout.write(" + JSON.stringify(frameLine(1)) + " + \"\\n\");",
      "setInterval(() => {}, 1_000);",
      "process.on(\"SIGTERM\", () => process.exit(0));",
    ].join("\n"));
    stream = new ScreenStream(SETTINGS, { cwd: root });
    await stream.start();
    await until(() => (stream?.frames ?? 0) >= 1);
    assert.equal(stream.error, null);
    assert.equal(stream.frames, 1, "the forged-hash frame must not enter the ring");
    assert.equal(stream.latest()?.data, frameData(1));
    await stream.stop();
  } finally {
    await stream?.stop().catch(() => {});
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("only image/jpeg and image/png frames are accepted", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-media-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    const pngData = Buffer.from("png-frame-bytes").toString("base64");
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "media.mjs", [
      "process.stdout.write(" + JSON.stringify(frameWith("image/gif", frameData(0))) + " + \"\\n\");",
      "process.stdout.write(" + JSON.stringify(frameWith("text/html", frameData(1))) + " + \"\\n\");",
      "process.stdout.write(" + JSON.stringify(frameWith("image/png", pngData)) + " + \"\\n\");",
      "setInterval(() => {}, 1_000);",
      "process.on(\"SIGTERM\", () => process.exit(0));",
    ].join("\n"));
    stream = new ScreenStream(SETTINGS, { cwd: root });
    await stream.start();
    await until(() => (stream?.frames ?? 0) >= 1);
    assert.equal(stream.error, null);
    assert.equal(stream.frames, 1, "non-image media types must not enter the ring");
    assert.equal(stream.latest()?.mediaType, "image/png");
    assert.equal(stream.latest()?.data, pngData);
    await stream.stop();
  } finally {
    await stream?.stop().catch(() => {});
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a single oversized line fails the stream before it is parsed", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-oversize-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "oversize.mjs", [
      "process.stdout.write(\"x\".repeat(9 * 1024 * 1024) + \"\\n\");",
      "process.stdout.write(" + JSON.stringify(frameLine(0)) + " + \"\\n\");",
      "setInterval(() => {}, 1_000);",
      "process.on(\"SIGTERM\", () => process.exit(0));",
    ].join("\n"));
    stream = new ScreenStream(SETTINGS, { cwd: root });
    await stream.start();
    await until(() => stream?.error !== null || (stream?.frames ?? 0) > 0);
    assert.match(String(stream.error), /oversized/);
    assert.equal(stream.frames, 0);
    assert.equal(stream.latest(), null);
    await stream.stop();
  } finally {
    await stream?.stop().catch(() => {});
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid BUTLER_STREAM_BIN values fall back to the default helper with a one-time stderr warning", () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-bin-"));
  const old = process.env.BUTLER_STREAM_BIN;
  const oldAx = process.env.BUTLER_AX_BIN;
  const writes: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    // Per-test default helper path via the shared BUTLER_AX_BIN override; keeps the test off the real install tree.
    const fallback = path.join(root, "default-butler-ax");
    process.env.BUTLER_AX_BIN = fallback;
    const noExec = path.join(root, "no-exec");
    writeFileSync(noExec, "not executable");
    chmodSync(noExec, 0o644);
    const invalid = ["relative-butler-stream-helper", path.join(root, "missing"), noExec, root];
    for (const value of invalid) {
      process.env.BUTLER_STREAM_BIN = value;
      assert.equal(streamBinary(), fallback, `${value} must fall back to the default helper`);
    }
    const warnings = writes.filter((line) => line.includes("BUTLER_STREAM_BIN"));
    assert.equal(warnings.length, invalid.length, "each invalid value warns once");
    for (const line of warnings) assert.match(line, /ignoring BUTLER_STREAM_BIN=.*falling back/);
    const before = writes.length;
    process.env.BUTLER_STREAM_BIN = "relative-butler-stream-helper";
    assert.equal(streamBinary(), fallback);
    assert.equal(writes.length, before, "the warning must be one-time per value");
    const valid = fakeStream(root, "valid.mjs", "setInterval(() => {}, 1_000);");
    process.env.BUTLER_STREAM_BIN = valid;
    assert.equal(streamBinary(), valid, "a valid absolute executable override still wins");
  } finally {
    process.stderr.write = originalWrite;
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    if (oldAx === undefined) delete process.env.BUTLER_AX_BIN; else process.env.BUTLER_AX_BIN = oldAx;
    rmSync(root, { recursive: true, force: true });
  }
});

test("stop() terminates the child with SIGTERM and escalates to SIGKILL if ignored", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-stop-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "stubborn.mjs", [
      "process.stdout.write(" + JSON.stringify(frameLine(0)) + " + \"\\n\");",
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
      "process.stdout.write(" + JSON.stringify(frameLine(0)) + " + \"\\n\");",
      "setInterval(() => {}, 1_000);",
      "process.on(\"SIGTERM\", () => process.exit(0));",
    ].join("\n"));
    const context = { workspace: root } as never;
    stream = new ScreenStream(SETTINGS, { cwd: root });
    const tool = screenStreamTool(stream, SETTINGS);
    assert.equal(tool.name, "screen.stream");
    assert.equal(tool.tier, "T2");
    assert.equal(await tool.readback({ fps: 3 }, context), "Watch screen at 3 fps for this task; frames go to the model provider each step, never to disk (stop anytime)");
    assert.equal(await tool.readback({}, context), "Watch screen at 2 fps for this task; frames go to the model provider each step, never to disk (stop anytime)");
    assert.throws(() => tool.validate({ fps: 9 }), /fps must be an integer from 1 to 4/);
    tool.validate({});
    const first = await tool.execute({}, context);
    assert.equal(first.untrusted, true, "live capture must enter the taint path");
    assert.match(String(first.content), /2 fps/);
    assert.match(String(first.content), /model provider/);
    await stream.stop();
  } finally {
    await stream?.stop().catch(() => {});
    if (old === undefined) delete process.env.BUTLER_STREAM_BIN; else process.env.BUTLER_STREAM_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("consent readback discloses provider egress instead of claiming memory only", async () => {
  const stream = new ScreenStream(SETTINGS);
  const tool = screenStreamTool(stream, SETTINGS);
  const context = { workspace: process.cwd() } as never;
  for (const args of [{}, { fps: 1 }, { fps: 4 }]) {
    const text = await tool.readback(args, context);
    assert.match(text, /model provider/);
    assert.match(text, /never to disk|not written to disk/);
    assert.doesNotMatch(text, /memory only/i);
  }
  assert.doesNotMatch(tool.description, /memory only|stay in memory/i);
});

test("the approved fps reaches the spawned child instead of the settings default", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-stream-fps-"));
  const old = process.env.BUTLER_STREAM_BIN;
  let stream: ScreenStream | undefined;
  try {
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "fps.mjs", [
      "if (process.argv[3] !== \"3\") {",
      "  process.stdout.write(JSON.stringify({ error: \"wrong fps \" + process.argv[3] }) + \"\\n\");",
      "  process.exit(2);",
      "}",
      "process.stdout.write(" + JSON.stringify(frameLine(0)) + " + \"\\n\");",
      "setInterval(() => {}, 1_000);",
      "process.on(\"SIGTERM\", () => process.exit(0));",
    ].join("\n"));
    const context = { workspace: root } as never;
    stream = new ScreenStream(SETTINGS, { cwd: root });
    const tool = screenStreamTool(stream, SETTINGS);
    const result = await tool.execute({ fps: 3 }, context);
    await until(() => (stream?.frames ?? 0) >= 1);
    assert.equal(stream.error, null, "the child must have been spawned with the approved fps");
    assert.equal(stream.frames, 1);
    assert.match(String(result.content), /3 fps/);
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
    const measured = "{ t: Date.now(), hash: " + JSON.stringify(frameHash(BLOB)) + ", mediaType: \"image/jpeg\", data: " + JSON.stringify(BLOB) + " }";
    process.env.BUTLER_STREAM_BIN = fakeStream(root, "latency.mjs", [
      // The warm-up frame proves the reader's stdout listener is live before the measured emit.
      "process.stdout.write(" + JSON.stringify(frameLine(0)) + " + \"\\n\");",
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
      "process.stdout.write(" + JSON.stringify(frameLine(0)) + " + \"\\n\");",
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
