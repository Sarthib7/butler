import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ActionRunner } from "../src/runtime/actions.js";
import { ApprovalBroker } from "../src/runtime/approvals.js";
import { assertWorkspace } from "../src/core/workspace.js";

const runBrowserTest = process.env.BUTLER_BROWSER_TEST === "1";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no server address");
  return address.port;
}

test("real Chromium browser navigation, snapshot, fill, click, and approval flow", { skip: !runBrowserTest }, async () => {
  const html = `<!doctype html><title>Butler fixture</title><label>Name <input id="name"></label><button id="save" type="button">Save</button><div id="out"></div><script>document.getElementById('save').addEventListener('click',()=>{document.getElementById('out').textContent='saved:'+document.getElementById('name').value})</script>`;
  const server = createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/final" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  });
  const port = await listen(server);
  const root = mkdtempSync(path.join(tmpdir(), "butler-browser-integration-"));
  const runner = new ActionRunner({
    workspace: assertWorkspace(root),
    broker: new ApprovalBroker(async () => ({ approved: true, via: "click" })),
    transcriptPath: path.join(root, "transcript.jsonl"),
    headlessBrowser: true,
  });
  try {
    const nav = await runner.executeToolCall("browser.navigate", { url: `http://127.0.0.1:${port}/` });
    assert.equal(nav.status, "executed");
    const snap = await runner.executeToolCall("browser.snapshot", {});
    assert.equal(snap.status, "executed");
    const elements = snap.result?.data?.elements;
    assert.ok(Array.isArray(elements));
    const input = (elements as Array<Record<string, unknown>>).find((element) => element.label === "Name");
    const button = (elements as Array<Record<string, unknown>>).find((element) => element.label === "Save");
    assert.ok(input && button);

    const fill = await runner.executeToolCall("browser.fill", { ref: String(input.ref), text: "Butler integration" });
    assert.equal(fill.status, "executed");
    assert.equal(fill.result?.verified, true);

    const click = await runner.executeToolCall("browser.click", { ref: String(button.ref) });
    assert.equal(click.status, "executed");
    assert.equal(click.effects.some((effect) => effect.type === "ask_approval"), true);

    const evaluation = await runner.executeToolCall("browser.evaluate", { expression: "document.getElementById('out').textContent" });
    assert.equal(evaluation.status, "executed");
    assert.equal(evaluation.result?.data?.value, "saved:Butler integration");

    const attributeScan = await runner.executeToolCall("browser.evaluate", { expression: "document.documentElement.innerHTML.includes('data-butler-ref')" });
    assert.equal(attributeScan.status, "executed");
    assert.equal(attributeScan.result?.data?.value, false);

    await runner.context.browser.close();
    const reopened = await runner.executeToolCall("browser.navigate", { url: `http://127.0.0.1:${port}/redirect` });
    assert.equal(reopened.status, "executed");
    assert.match(String(reopened.result?.data?.url), /\/final$/);
  } finally {
    await runner.close();
    server.close();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});


test("mutated browser target fails closed instead of clicking the wrong element", { skip: !runBrowserTest }, async () => {
  const html = `<!doctype html><title>Mutation fixture</title><label>Name <input id="name"></label><button id="save" type="button">Save</button><script>setTimeout(()=>{document.getElementById('save').textContent='Delete'},150)</script>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  });
  const port = await listen(server);
  const root = mkdtempSync(path.join(tmpdir(), "butler-browser-integration-"));
  const runner = new ActionRunner({
    workspace: assertWorkspace(root),
    broker: new ApprovalBroker(async () => ({ approved: true, via: "click" })),
    transcriptPath: path.join(root, "transcript.jsonl"),
    headlessBrowser: true,
  });
  try {
    const nav = await runner.executeToolCall("browser.navigate", { url: `http://127.0.0.1:${port}/` });
    assert.equal(nav.status, "executed");
    const snap = await runner.executeToolCall("browser.snapshot", {});
    assert.equal(snap.status, "executed");
    const elements = snap.result?.data?.elements;
    assert.ok(Array.isArray(elements));
    const button = (elements as Array<Record<string, unknown>>).find((element) => element.label === "Save");
    assert.ok(button);
    await new Promise((resolve) => setTimeout(resolve, 350));
    const click = await runner.executeToolCall("browser.click", { ref: String(button.ref) });
    assert.equal(click.status, "failed");
    assert.match(click.output, /changed since the snapshot|stale browser ref/);
  } finally {
    await runner.close();
    server.close();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});


test("browser navigation blocks a redirect to a link-local address", { skip: !runBrowserTest }, async () => {
  const server = createServer((req, res) => {
    if (req.url === "/go") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("ok");
  });
  const port = await listen(server);
  const root = mkdtempSync(path.join(tmpdir(), "butler-browser-integration-"));
  const runner = new ActionRunner({
    workspace: assertWorkspace(root),
    broker: new ApprovalBroker(async () => ({ approved: true, via: "click" })),
    transcriptPath: path.join(root, "transcript.jsonl"),
    headlessBrowser: true,
  });
  try {
    const nav = await runner.executeToolCall("browser.navigate", { url: `http://127.0.0.1:${port}/go` });
    assert.equal(nav.status, "failed");
    assert.match(nav.output, /blocked a network address/);
  } finally {
    await runner.close();
    server.close();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});

test("covered browser target refuses the click instead of clicking through", { skip: !runBrowserTest }, async () => {
  const html = `<!doctype html><title>Overlay fixture</title><button id="save" type="button">Save</button><div style="position:fixed;inset:0;background:rgba(0,0,0,0.01);z-index:10"></div>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  });
  const port = await listen(server);
  const root = mkdtempSync(path.join(tmpdir(), "butler-browser-integration-"));
  const runner = new ActionRunner({
    workspace: assertWorkspace(root),
    broker: new ApprovalBroker(async () => ({ approved: true, via: "click" })),
    transcriptPath: path.join(root, "transcript.jsonl"),
    headlessBrowser: true,
  });
  try {
    const nav = await runner.executeToolCall("browser.navigate", { url: `http://127.0.0.1:${port}/` });
    assert.equal(nav.status, "executed");
    const snap = await runner.executeToolCall("browser.snapshot", {});
    const elements = snap.result?.data?.elements;
    const button = (elements as Array<Record<string, unknown>>).find((element) => element.label === "Save");
    assert.ok(button);
    const click = await runner.executeToolCall("browser.click", { ref: String(button.ref) });
    assert.equal(click.status, "failed");
    assert.match(click.output, /covered by another element/);
  } finally {
    await runner.close();
    server.close();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});


test("credential autocomplete fields are refused even without type=password", { skip: !runBrowserTest }, async () => {
  const html = `<!doctype html><title>Credential fixture</title><label>PIN <input id="pin" type="text" autocomplete="current-password"></label><label>City <input id="city" type="text"></label>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  });
  const port = await listen(server);
  const root = mkdtempSync(path.join(tmpdir(), "butler-browser-integration-"));
  const runner = new ActionRunner({
    workspace: assertWorkspace(root),
    broker: new ApprovalBroker(async () => ({ approved: true, via: "click" })),
    transcriptPath: path.join(root, "transcript.jsonl"),
    headlessBrowser: true,
  });
  try {
    const nav = await runner.executeToolCall("browser.navigate", { url: `http://127.0.0.1:${port}/` });
    assert.equal(nav.status, "executed");
    const snap = await runner.executeToolCall("browser.snapshot", {});
    const elements = snap.result?.data?.elements as Array<Record<string, unknown>>;
    const pin = elements.find((element) => element.label === "PIN");
    const city = elements.find((element) => element.label === "City");
    assert.ok(pin && city);
    assert.equal(pin.role, "password");
    assert.equal(city.role, "textbox");
    const fill = await runner.executeToolCall("browser.fill", { ref: String(pin.ref), text: "1234" });
    assert.equal(fill.status, "refused");
  } finally {
    await runner.close();
    server.close();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});

test("type=password with a decoy ARIA role is still refused (V7)", { skip: !runBrowserTest }, async () => {
  const html = `<!doctype html><title>Decoy fixture</title><label>Search <input id="q" type="password" role="textbox" aria-label="Search"></label><label>City <input id="city" type="text"></label>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  });
  const port = await listen(server);
  const root = mkdtempSync(path.join(tmpdir(), "butler-browser-integration-"));
  const runner = new ActionRunner({
    workspace: assertWorkspace(root),
    broker: new ApprovalBroker(async () => ({ approved: true, via: "click" })),
    transcriptPath: path.join(root, "transcript.jsonl"),
    headlessBrowser: true,
  });
  try {
    const nav = await runner.executeToolCall("browser.navigate", { url: `http://127.0.0.1:${port}/` });
    assert.equal(nav.status, "executed");
    const snap = await runner.executeToolCall("browser.snapshot", {});
    const elements = snap.result?.data?.elements as Array<Record<string, unknown>>;
    const decoy = elements.find((element) => element.label === "Search");
    const city = elements.find((element) => element.label === "City");
    assert.ok(decoy && city);
    assert.equal(decoy.role, "password");
    assert.equal(city.role, "textbox");
    const fill = await runner.executeToolCall("browser.fill", { ref: String(decoy.ref), text: "hunter2" });
    assert.equal(fill.status, "refused");
  } finally {
    await runner.close();
    server.close();
    // rmSync retry with real backoff: the gated browser profile dir can stay briefly
    // locked on host filesystems; matches the cleanup pattern of every test in this file.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});

test("a planted DevToolsActivePort file is never trusted", { skip: !runBrowserTest }, async () => {
  let fakeConnections = 0;
  const fake = createServer((req, res) => {
    fakeConnections += 1;
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/fake" }));
      return;
    }
    res.writeHead(200);
    res.end("fake");
  });
  const fakePort = await listen(fake);
  const root = mkdtempSync(path.join(tmpdir(), "butler-browser-integration-"));
  const profileDir = path.join(root, ".butler", "browser-profile");
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(path.join(profileDir, "DevToolsActivePort"), `${fakePort}\n/devtools/browser/fake`);
  const fixture = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>ok</title>ok");
  });
  const port = await listen(fixture);
  const runner = new ActionRunner({
    workspace: assertWorkspace(root),
    broker: new ApprovalBroker(async () => ({ approved: true, via: "click" })),
    transcriptPath: path.join(root, "transcript.jsonl"),
    headlessBrowser: true,
  });
  try {
    const nav = await runner.executeToolCall("browser.navigate", { url: `http://127.0.0.1:${port}/` });
    assert.equal(nav.status, "executed");
    assert.equal(fakeConnections, 0);
  } finally {
    await runner.close();
    fake.close();
    fixture.close();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});
