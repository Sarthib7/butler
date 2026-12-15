import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "../src/core/canonical.js";
import { assertWorkspace } from "../src/core/workspace.js";
import { bashTool } from "../src/tools/bash.js";
import { desktopTypeTextTool } from "../src/tools/desktop.js";
import { fsListTool, fsReadTool, fsWriteTool } from "../src/tools/files.js";
import { runProcess, type ProcessResult } from "../src/tools/process.js";
import type { BrowserToolHost, ToolContext, VmCallOptions, VmToolHost } from "../src/tools/types.js";
import { SshVmHost, vmClickTool, vmExecTool, vmScreenshotTool, vmTypeTool } from "../src/tools/vm.js";

function browserStub(): BrowserToolHost {
  return {
    snapshot: async () => ({}),
    navigate: async () => ({}),
    click: async () => ({}),
    fill: async () => ({}),
    press: async () => ({}),
    screenshot: async () => ({}),
    evaluate: async () => ({}),
    lookup: () => undefined,
    currentSnapshotId: () => undefined,
    close: async () => {},
  };
}

interface VmCall {
  method: string;
  value?: string;
  x?: number;
  y?: number;
  button?: number;
  options: VmCallOptions;
}

function processResult(stdout = "", exitCode = 0): ProcessResult {
  return { stdout, stderr: "", exitCode, killed: null, stdoutTruncated: false, stderrTruncated: false };
}

function vmStub(): VmToolHost & { calls: VmCall[] } {
  const calls: VmCall[] = [];
  return {
    calls,
    exec: async (command, options) => {
      calls.push({ method: "exec", value: command, options });
      return processResult("vm stdout");
    },
    typeText: async (text, options) => {
      calls.push({ method: "typeText", value: text, options });
      return processResult();
    },
    click: async (x, y, button, options) => {
      calls.push({ method: "click", x, y, button, options });
      return processResult();
    },
    screenshotBase64: async (options) => {
      calls.push({ method: "screenshotBase64", options });
      return processResult(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString("base64"));
    },
  };
}

function context(workspace: string, signal?: AbortSignal, vm: VmToolHost = vmStub()): ToolContext {
  return { workspace, browser: browserStub(), vm, ...(signal ? { signal } : {}) };
}

test("fs.write creates a file atomically and fs.read reads it back", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const ctx = context(workspace);
    const write = await fsWriteTool.execute({ path: "a/b.txt", content: "hello" }, ctx);
    assert.equal(write.verified, true);
    assert.equal(readFileSync(path.join(workspace, "a", "b.txt"), "utf8"), "hello");
    const read = await fsReadTool.execute({ path: "a/b.txt" }, ctx);
    assert.equal(read.content, "hello");
    const list = await fsListTool.execute({ path: "a", recursive: false }, ctx);
    assert.match(list.content, /b\.txt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fs.write refuses overwrite unless overwrite is true", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const ctx = context(workspace);
    await fsWriteTool.execute({ path: "x.txt", content: "one" }, ctx);
    await assert.rejects(() => fsWriteTool.execute({ path: "x.txt", content: "two" }, ctx), /overwrite:true/);
    await fsWriteTool.execute({ path: "x.txt", content: "two", overwrite: true }, ctx);
    assert.equal(readFileSync(path.join(workspace, "x.txt"), "utf8"), "two");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash.run executes bounded shell commands in the workspace", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const result = await bashTool.execute({ command: "printf hello" } as JsonObject, context(workspace));
    assert.match(result.content, /exit 0/);
    assert.match(result.content, /hello/);
    assert.equal(result.untrusted, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash.run times out long-running commands", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const result = await bashTool.execute({ command: "sleep 5", timeoutMs: 150 } as JsonObject, context(workspace));
    assert.equal(result.data?.killed, "timeout");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("bash.run stops when the task abort signal fires", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  const abort = new AbortController();
  try {
    const workspace = assertWorkspace(root);
    const running = bashTool.execute({ command: "sleep 5", timeoutMs: 10_000 } as JsonObject, context(workspace, abort.signal));
    setTimeout(() => abort.abort(), 50);
    const result = await running;
    assert.equal(result.data?.killed, "cancel");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop.type_text validation rejects carriage returns", () => {
  assert.throws(() => desktopTypeTextTool.validate({ text: "one\rtwo" }), /does not accept newlines/);
});

test("vm.exec passes the exact command to the VM host and marks output untrusted", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const vm = vmStub();
    const result = await vmExecTool.execute({ command: "printf hello" }, context(workspace, undefined, vm));
    assert.equal(vm.calls[0]?.method, "exec");
    assert.equal(vm.calls[0]?.value, "printf hello");
    assert.match(result.content, /vm stdout/);
    assert.equal(result.untrusted, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vm.exec keeps a T2 floor and escalates destructive guest shell commands", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const toolContext = context(assertWorkspace(root));
    const readOnly = await vmExecTool.risk?.({ command: "echo hello" }, toolContext);
    const destructive = await vmExecTool.risk?.({ command: "rm -rf /tmp/x" }, toolContext);
    assert.equal(readOnly?.tier, "T2");
    assert.equal(destructive?.tier, "T3");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vm.type validation rejects newlines and control input", () => {
  assert.throws(() => vmTypeTool.validate({ text: "one\ntwo" }), /does not accept newlines/);
  assert.throws(() => vmTypeTool.validate({ text: "one\0two" }), /invalid text/);
  assert.throws(() => vmTypeTool.validate({ text: "x".repeat(4001) }), /invalid text/);
});

test("vm.type sends literal text to the VM host", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const vm = vmStub();
    const text = "echo hello; $(spaces and symbols)";
    const result = await vmTypeTool.execute({ text }, context(workspace, undefined, vm));
    assert.deepEqual(vm.calls[0]?.value, text);
    assert.equal(result.data?.characters, text.length);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vm.click validates coordinates and sends exact input", async () => {
  assert.throws(() => vmClickTool.validate({ x: -1, y: 0 }), /integer from 0 to 8192/);
  assert.throws(() => vmClickTool.validate({ x: 1.5, y: 0 }), /integer from 0 to 8192/);
  assert.throws(() => vmClickTool.validate({ x: 0, y: 0, button: "side" }), /left, middle, or right/);
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const vm = vmStub();
    await vmClickTool.execute({ x: 120, y: 240, button: "right" }, context(workspace, undefined, vm));
    assert.equal(vm.calls[0]?.method, "click");
    assert.equal(vm.calls[0]?.x, 120);
    assert.equal(vm.calls[0]?.y, 240);
    assert.equal(vm.calls[0]?.button, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vm.screenshot writes PNG bytes inside the workspace", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const vm = vmStub();
    const result = await vmScreenshotTool.execute({ path: "shots/vm.png" }, context(workspace, undefined, vm));
    assert.equal(result.verified, true);
    assert.deepEqual([...readFileSync(path.join(workspace, "shots", "vm.png"))], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vm.screenshot refuses Butler runtime state paths", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    await assert.rejects(() => vmScreenshotTool.execute({ path: ".butler/vm.png" }, context(workspace)), /runtime state/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vm.screenshot requires explicit overwrite and writes verified bytes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const vm = vmStub();
    const toolContext = context(workspace, undefined, vm);
    await vmScreenshotTool.execute({ path: "vm.png" }, toolContext);
    await assert.rejects(() => vmScreenshotTool.execute({ path: "vm.png" }, toolContext), /overwrite:true/);
    const overwritten = await vmScreenshotTool.execute({ path: "vm.png", overwrite: true }, toolContext);
    assert.equal(overwritten.verified, true);
    assert.equal(overwritten.data?.overwritten, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vm.screenshot replaces a dangling symlink instead of writing through it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const outside = path.join(root, "outside.png");
    const link = path.join(workspace, "linked.png");
    symlinkSync(outside, link);
    const result = await vmScreenshotTool.execute({ path: "linked.png", overwrite: true }, context(workspace));
    assert.equal(result.verified, true);
    assert.equal(existsSync(outside), false);
    assert.equal(readFileSync(link).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vm.screenshot risk refuses Butler runtime state before approval", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const risk = await vmScreenshotTool.risk?.({ path: ".butler/vm.png" }, context(assertWorkspace(root)));
    assert.equal(risk?.tier, "T3");
    assert.match(String(risk?.refusal), /cannot modify Butler runtime state/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vm-ssh preserves stdin while discovering the guest IP", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const scripts = path.join(root, "macos", "ButlerVM", "scripts");
    const images = path.join(root, "macos", "vm-images");
    const fakebin = path.join(root, "fakebin");
    mkdirSync(scripts, { recursive: true });
    mkdirSync(path.join(images, "state"), { recursive: true });
    mkdirSync(path.join(images, "seed"), { recursive: true });
    mkdirSync(fakebin, { recursive: true });
    cpSync(path.resolve("macos/ButlerVM/scripts/vm-ssh.sh"), path.join(scripts, "vm-ssh.sh"));
    cpSync(path.resolve("macos/ButlerVM/scripts/discover-ip.sh"), path.join(scripts, "discover-ip.sh"));
    writeFileSync(path.join(images, "state", "serial.log"), "BUTLER_IP_BEGIN\ninet 192.0.2.10 brd 192.0.2.255\nBUTLER_IP_END\n");
    const capture = path.join(root, "captured-stdin");
    const fakeSsh = path.join(fakebin, "ssh");
    writeFileSync(fakeSsh, [
      "#!/bin/bash",
      "last=",
      "for arg in \"$@\"; do last=\"$arg\"; done",
      "if [ \"$last\" = \"true\" ]; then",
      "  case \" $* \" in",
      "    *\" -n \"*) : ;;",
      "    *) cat > /dev/null ;;",
      "  esac",
      "  exit 0",
      "fi",
      `cat > "${capture}"`,
      "exit 0",
      "",
    ].join("\n"));
    chmodSync(fakeSsh, 0o755);
    const result = await runProcess(["bash", path.join(scripts, "vm-ssh.sh"), "bash", "-s"], {
      cwd: root,
      env: { ...process.env, PATH: `${fakebin}:${process.env.PATH ?? ""}` },
      timeoutMs: 3000,
      stdin: "echo stdin-preserved\n",
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(readFileSync(capture, "utf8"), "echo stdin-preserved\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ssh VM host sends typed text as base64 inside the stdin script", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "butler-tools-"));
  try {
    const workspace = assertWorkspace(root);
    const capture = path.join(workspace, "captured-script");
    const fake = path.join(workspace, "fake-vm-ssh");
    writeFileSync(fake, `#!/bin/bash\ncat > "${capture}"\n`);
    chmodSync(fake, 0o755);
    const host = new SshVmHost(workspace, fake);
    const text = "literal text; $(not shell)";
    const result = await host.typeText(text, { timeoutMs: 3000 });
    assert.equal(result.exitCode, 0);
    const script = readFileSync(capture, "utf8");
    assert.match(script, /xdotool type --clearmodifiers --file -/);
    assert.equal(script.includes(text), false);
    assert.match(script, new RegExp(Buffer.from(text, "utf8").toString("base64").replace(/[+/=]/g, "\\$&")));
    await host.click(120, 240, 3, { timeoutMs: 3000 });
    assert.match(readFileSync(capture, "utf8"), /xdotool mousemove 120 240 click 3/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
