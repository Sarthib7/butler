import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import path from "node:path";
import { canonicalJson, optionalString, requireString, sha256Hex, type JsonObject, type JsonValue } from "../core/canonical.js";
import type { Target } from "../core/kernel.js";
import { assertWorkspace, resolveInsideWorkspace, relativeInsideWorkspace } from "../core/workspace.js";
import { isButlerStatePath } from "../core/policy.js";
import { sanitizedEnv } from "./process.js";
import type { BrowserToolHost, ToolDefinition, ToolResult } from "./types.js";

const COMMAND_TIMEOUT_MS = 15_000;
const NAV_TIMEOUT_MS = 15_000;
const SNAPSHOT_LIMIT = 200;

type CdpValue = Record<string, unknown>;

interface PendingCall {
  resolve: (value: CdpValue) => void;
  reject: (error: Error) => void;
  method: string;
}

type CdpEventListener = (method: string, params: CdpValue, sessionId?: string) => void;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asObject(value: unknown): CdpValue {
  return typeof value === "object" && value !== null ? (value as CdpValue) : {};
}

/** Minimal Chrome DevTools Protocol client over one loopback WebSocket. */
export class CdpClient {
  private readonly ws: WebSocket;
  private readonly pending = new Map<number, PendingCall>();
  private readonly listeners = new Set<CdpEventListener>();
  private nextId = 1;
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    if (!/^ws:\/\/(?:127\.0\.0\.1|localhost):\d+\//.test(wsUrl)) {
      throw new Error(`refusing non-loopback DevTools endpoint: ${wsUrl}`);
    }
    const ws = new WebSocket(wsUrl);
    const client = new CdpClient(ws);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("timed out connecting to DevTools websocket")), 5_000);
      ws.addEventListener("open", () => {
        clearTimeout(timeout);
        resolve();
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timeout);
        reject(new Error("DevTools websocket failed"));
      }, { once: true });
    });

    ws.addEventListener("message", (event) => {
      void client.handleMessage(event.data);
    });
    ws.addEventListener("close", () => client.closeWithError(new Error("DevTools connection closed")));
    return client;
  }

  private async handleMessage(data: unknown): Promise<void> {
    let text: string;
    if (typeof data === "string") text = data;
    else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString("utf8");
    else if (ArrayBuffer.isView(data)) text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
    else return;

    let message: CdpValue;
    try {
      message = asObject(JSON.parse(text));
    } catch {
      return;
    }
    const id = message.id;
    if (typeof id === "number") {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      const error = asObject(message.error);
      if (typeof error.message === "string") {
        pending.reject(new Error(`CDP ${pending.method}: ${error.message}`));
      } else {
        pending.resolve(asObject(message.result));
      }
      return;
    }
    if (typeof message.method === "string") {
      const params = asObject(message.params);
      const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
      for (const listener of this.listeners) listener(message.method, params, sessionId);
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onEvent(listener: CdpEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async call(method: string, params: CdpValue = {}, sessionId?: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<CdpValue> {
    if (this.closed) throw new Error("DevTools connection closed");
    const id = this.nextId;
    this.nextId += 1;
    const message: Record<string, unknown> = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    const response = new Promise<CdpValue>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
    });
    const timeout = setTimeout(() => {
      const pending = this.pending.get(id);
      this.pending.delete(id);
      pending?.reject(new Error(`CDP ${method}: timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    try {
      this.ws.send(JSON.stringify(message));
    } catch (error) {
      clearTimeout(timeout);
      this.pending.delete(id);
      throw error instanceof Error ? error : new Error(String(error));
    }
    try {
      return await response;
    } finally {
      clearTimeout(timeout);
    }
  }

  closeWithError(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  async close(): Promise<void> {
    this.closeWithError(new Error("DevTools client closed"));
    try {
      this.ws.close();
    } catch {
      // Already closed.
    }
  }
}

/** The subset of CdpClient the controller uses; lets tests inject a scripted transport.
 * Test-only: an injected transport disables per-request network blocking (Fetch.enable). */
export interface CdpTransport {
  readonly isClosed: boolean;
  call(method: string, params?: CdpValue, sessionId?: string, timeoutMs?: number): Promise<CdpValue>;
  onEvent(listener: CdpEventListener): () => void;
  close(): Promise<void>;
}

export function browserCandidates(): string[] {
  if (process.platform === "darwin") {
    const names = [
      "Brave Browser.app/Contents/MacOS/Brave Browser",
      "Google Chrome.app/Contents/MacOS/Google Chrome",
      "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "Chromium.app/Contents/MacOS/Chromium",
    ];
    return names.flatMap((name) => [path.join("/Applications", name), path.join(os.homedir(), "Applications", name)]);
  }
  if (process.platform === "win32") {
    const programFiles = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter((x): x is string => Boolean(x));
    const tails = [
      ["Microsoft", "Edge", "Application", "msedge.exe"],
      ["Google", "Chrome", "Application", "chrome.exe"],
      ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
    ];
    return programFiles.flatMap((base) => tails.map((parts) => path.join(base, ...parts)));
  }
  return ["brave-browser", "google-chrome", "google-chrome-stable", "microsoft-edge", "chromium", "chromium-browser"].flatMap((name) =>
    ["/usr/bin", "/usr/local/bin", "/snap/bin"].map((dir) => path.join(dir, name)),
  );
}

export function findBrowserExecutable(): string | undefined {
  const override = process.env.BUTLER_BROWSER;
  if (override && existsSync(override)) return override;
  return browserCandidates().find((candidate) => existsSync(candidate));
}

/** Browsers Butler launched itself, in this process. Anything on disk in the workspace is
 * agent-writable and therefore untrusted, so re-attach never reads DevToolsActivePort. */
const launchedBrowsers = new Map<string, { pid: number; wsUrl: string }>();

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function attachExisting(profileDir: string): string | undefined {
  const record = launchedBrowsers.get(profileDir);
  if (!record) return undefined;
  if (!pidAlive(record.pid)) {
    launchedBrowsers.delete(profileDir);
    return undefined;
  }
  return record.wsUrl;
}

/** Browser spawn environment: the shell allowlist plus the display variables headed Linux browsers need. */
function browserSpawnEnv(): NodeJS.ProcessEnv {
  const env = sanitizedEnv();
  for (const key of ["DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "WAYLAND_DISPLAY"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

export interface LaunchResult {
  wsUrl: string;
  child?: ChildProcess;
  executable: string;
}

async function stopBrowser(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const force = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  }, 1_000);
  const giveUp = new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref());
  try {
    child.kill();
    await Promise.race([exited, giveUp]);
  } finally {
    clearTimeout(force);
  }
}

export async function launchOrAttachBrowser(profileDir: string, headless = false): Promise<LaunchResult> {
  mkdirSync(profileDir, { recursive: true });
  const existing = attachExisting(profileDir);
  if (existing) return { wsUrl: existing, executable: "existing" };

  const executable = findBrowserExecutable();
  if (!executable) throw new Error("no Chromium browser found; install Brave/Chrome or set BUTLER_BROWSER");
  const args = [
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-quic",
    ...(headless ? ["--headless=new", "--window-size=1280,900"] : []),
    "about:blank",
  ];
  // stderr is the trusted channel: Chrome prints its DevTools websocket URL there, and no
  // workspace-writable file or local process can inject into this pipe.
  const child = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe"], shell: false, env: browserSpawnEnv() });
  child.on("error", () => {});
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stderr = "";
    const deadline = setTimeout(() => reject(new Error(`browser did not expose DevTools within 10 seconds: ${executable}`)), 10_000);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-65_536);
      const match = stderr.match(/^DevTools listening on (ws:\/\/\S+)$/m);
      if (!match?.[1]) return;
      clearTimeout(deadline);
      try {
        const parsed = new URL(match[1]);
        if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost" && parsed.hostname !== "[::1]") {
          reject(new Error("DevTools websocket is not loopback"));
          return;
        }
        resolve(parsed.toString());
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.once("exit", () => {
      clearTimeout(deadline);
      reject(new Error(`browser exited before exposing DevTools: ${executable}`));
    });
    child.once("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
  }).catch(async (error: unknown) => {
    await stopBrowser(child);
    throw error;
  });
  if (typeof child.pid === "number") launchedBrowsers.set(profileDir, { pid: child.pid, wsUrl });
  child.once("exit", () => launchedBrowsers.delete(profileDir));
  return { wsUrl, child, executable };
}

const INTERACTIVE_SELECTOR = "a,button,input,textarea,select,summary,[role],[onclick]";
const SNAPSHOT_ARRAY_SCRIPT = `[...document.querySelectorAll(${JSON.stringify(INTERACTIVE_SELECTOR)})].slice(0, ${SNAPSHOT_LIMIT * 2})`;

export const ELEMENT_HELPERS = `
  const butlerLabelFor = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria.trim();
    if (el.id) {
      const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (label) return label.innerText.trim();
    }
    const parentLabel = el.closest('label');
    if (parentLabel) return parentLabel.innerText.trim();
    return String(el.getAttribute('placeholder') || el.getAttribute('title') || el.innerText || el.value || el.getAttribute('href') || el.tagName).trim();
  };
  // Credential status comes from the input type and autocomplete attributes BEFORE any
  // page-supplied role attribute is honored, so an attacker page cannot disguise a
  // password or card field as a plain textbox with role="textbox".
  const butlerRoleFor = (el) => {
    const tag = el.tagName.toLowerCase();
    const inputType = (el.getAttribute('type') || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    const credential = inputType === 'password' || ac === 'current-password' || ac === 'new-password' || ac === 'one-time-code' || ac.indexOf('cc-') === 0;
    if ((tag === 'input' || tag === 'textarea') && credential) return 'password';
    let role = (el.getAttribute('role') || '').toLowerCase();
    if (!role) {
      if (tag === 'a') role = 'link';
      else if (tag === 'button' || inputType === 'submit' || inputType === 'button') role = 'button';
      else if (tag === 'select') role = 'combobox';
      else if (tag === 'textarea' || tag === 'input') role = 'textbox';
      else role = tag;
    }
    return role;
  };
`;

const SNAPSHOT_DETAILS_FUNCTION = `function() {
  const limit = ${SNAPSHOT_LIMIT};
  ${ELEMENT_HELPERS}
  const visible = (el, rect) => {
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  };
  const out = [];
  for (const [domIndex, el] of this.entries()) {
    if (out.length >= limit) break;
    const rect = el.getBoundingClientRect();
    if (!visible(el, rect)) continue;
    const tag = el.tagName.toLowerCase();
    const inputType = (el.getAttribute('type') || '').toLowerCase();
    const value = inputType === 'password' ? (el.value ? '[masked]' : '') : (el.value || '');
    out.push({
      domIndex,
      ref: String(out.length + 1),
      role: butlerRoleFor(el),
      label: butlerLabelFor(el).slice(0, 180),
      kind: inputType || tag,
      value: String(value).slice(0, 180),
      disabled: Boolean(el.disabled),
      checked: Boolean(el.checked),
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      inViewport: rect.bottom >= 0 && rect.right >= 0 && rect.top <= innerHeight && rect.left <= innerWidth
    });
  }
  return { url: location.href, title: document.title, elements: out, total: this.length };
}`;

const VERIFY_ELEMENT_FUNCTION = `function() {
  ${ELEMENT_HELPERS}
  const rect = this.getBoundingClientRect();
  const inputType = (this.getAttribute('type') || '').toLowerCase();
  return {
    role: butlerRoleFor(this),
    label: butlerLabelFor(this).slice(0, 180),
    kind: inputType || this.tagName.toLowerCase(),
    connected: this.isConnected === true,
    width: rect.width,
    height: rect.height
  };
}`;

interface LiveProbe {
  role?: unknown;
  label?: unknown;
  kind?: unknown;
  connected?: unknown;
  width?: unknown;
  height?: unknown;
}

interface GroundedRef {
  ref: string;
  expected: { role: string; label: string; kind: string | null };
}

interface SnapshotElement {
  ref: string;
  role: string;
  label: string;
  kind?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  inViewport?: boolean;
  domIndex: number;
  objectId: string;
}

interface SnapshotRecord {
  id: string;
  elements: Map<string, SnapshotElement>;
  objectIds: string[];
  arrayObjectId?: string;
}

function ipv4Blocked(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a] = parts;
  if (a === 0) return true;
  if (a === 169 && parts[1] === 254) return true;
  if ((a ?? 0) >= 224) return true;
  return false;
}

function ipv6Blocked(address: string): boolean {
  const lower = address.toLowerCase().split("%")[0] ?? "";
  if (lower === "::") return true;
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped?.[1]) return ipv4Blocked(mapped[1]);
  const firstText = lower.split(":", 1)[0] || "0";
  const first = Number.parseInt(firstText, 16);
  if (!Number.isFinite(first)) return true;
  if (first >= 0xfe80 && first <= 0xfebf) return true;
  if (first >= 0xff00) return true;
  return false;
}

function blockedIp(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return ipv4Blocked(address);
  if (version === 6) return ipv6Blocked(address);
  return true;
}

async function assertNavigable(url: URL): Promise<void> {
  const hostname = url.hostname.replace(/^\[/, "").replace(/\]$/, "");
  const addresses = isIP(hostname) ? [hostname] : (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);
  if (addresses.length === 0) throw new Error(`browser.navigate could not resolve ${hostname}`);
  if (addresses.some(blockedIp)) throw new Error("browser.navigate refuses link-local, multicast, or unspecified network addresses");
}

export class BrowserController implements BrowserToolHost {
  private cdp?: CdpTransport;
  private sessionId?: string;
  private child: ChildProcess | undefined;
  private snapshotRecord: SnapshotRecord | undefined;
  private launching: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private readonly blockedDocumentListeners = new Set<(url: string, frameId?: string) => void>();

  private readonly workspace: string;

  constructor(
    workspace: string,
    private readonly options: { headless?: boolean; profileDir?: string; transport?: CdpTransport; sessionId?: string } = {},
  ) {
    this.workspace = assertWorkspace(workspace);
  }

  private async ensure(): Promise<void> {
    if (this.closing) throw new Error("browser controller is closed");
    if (this.cdp && this.sessionId && !this.cdp.isClosed) return;
    if (this.cdp || this.sessionId) {
      await this.cdp?.close().catch(() => {});
      if (this.closing) throw new Error("browser controller is closing");
      delete this.cdp;
      delete this.sessionId;
      this.snapshotRecord = undefined;
      this.launching = undefined;
    }
    this.launching ??= (async () => {
      let cdp: CdpTransport;
      let sessionId: string;
      if (this.options.transport) {
        cdp = this.options.transport;
        sessionId = this.options.sessionId ?? "butler-test-session";
      } else {
        const profileDir = this.options.profileDir ?? path.join(this.workspace, ".butler", "browser-profile");
        const launched = await launchOrAttachBrowser(profileDir, this.options.headless ?? false);
        if (launched.child) this.child = launched.child;
        cdp = await CdpClient.connect(launched.wsUrl);
        const created = asObject(await cdp.call("Target.createTarget", { url: "about:blank" }));
        const targetId = created.targetId;
        if (typeof targetId !== "string") throw new Error("Target.createTarget did not return targetId");
        const attached = asObject(await cdp.call("Target.attachToTarget", { targetId, flatten: true }));
        const attachedSessionId = attached.sessionId;
        if (typeof attachedSessionId !== "string") throw new Error("Target.attachToTarget did not return sessionId");
        sessionId = attachedSessionId;
        await cdp.call("Page.enable", {}, sessionId);
        await cdp.call("Runtime.enable", {}, sessionId);
      }
      this.cdp = cdp;
      cdp.onEvent((method, params, eventSessionId) => {
        if (eventSessionId !== sessionId) return;
        if (method === "Page.frameNavigated" || method === "Page.navigatedWithinDocument") void this.releaseSnapshot();
        if (method === "Fetch.requestPaused") void this.handlePausedRequest(cdp, sessionId, params);
      });
      // An injected transport is test-only and bypasses per-request network blocking below.
      if (!this.options.transport) {
        await cdp.call("Fetch.enable", { patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }] }, sessionId);
      }
      this.sessionId = sessionId;
    })();
    try {
      await this.launching;
    } catch (error) {
      this.launching = undefined;
      throw error;
    }
  }

  private async connection(): Promise<{ cdp: CdpTransport; sessionId: string }> {
    await this.ensure();
    const cdp = this.cdp;
    const sessionId = this.sessionId;
    if (!cdp || !sessionId || cdp.isClosed) throw new Error("DevTools connection is not open");
    return { cdp, sessionId };
  }

  private exception(result: CdpValue, prefix: string): void {
    const exception = asObject(result.exceptionDetails);
    if (Object.keys(exception).length > 0) {
      const exceptionMeta = asObject(exception.exception);
      throw new Error(`${prefix}: ${String(exceptionMeta.description ?? exception.text ?? "unknown error")}`);
    }
  }

  private async evaluateRaw(expression: string, returnByValue = true): Promise<CdpValue> {
    const { cdp, sessionId } = await this.connection();
    const result = await cdp.call(
      "Runtime.evaluate",
      { expression, returnByValue, awaitPromise: true },
      sessionId,
    );
    this.exception(result, "page evaluation failed");
    return asObject(result.result);
  }

  private async evaluateValue<T = unknown>(expression: string): Promise<T> {
    const result = await this.evaluateRaw(expression, true);
    return result.value as T;
  }

  private async releaseSnapshot(): Promise<void> {
    const record = this.snapshotRecord;
    if (!record) return;
    if (this.snapshotRecord === record) this.snapshotRecord = undefined;
    const cdp = this.cdp;
    const sessionId = this.sessionId;
    if (!cdp || !sessionId || cdp.isClosed) return;
    const objectIds = [...record.objectIds, ...(record.arrayObjectId ? [record.arrayObjectId] : [])];
    await Promise.all(objectIds.map((objectId) => cdp.call("Runtime.releaseObject", { objectId }, sessionId).catch(() => {})));
  }

  private elementObject(ref: string): string {
    const element = this.snapshotRecord?.elements.get(ref);
    if (!element) throw new Error(`stale browser ref ${ref}; take a new snapshot`);
    return element.objectId;
  }

  private async callOnElement<T>(ref: string, functionDeclaration: string, args: unknown[] = []): Promise<T> {
    const { cdp, sessionId } = await this.connection();
    const objectId = this.elementObject(ref);
    let result: CdpValue;
    try {
      result = await cdp.call(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration,
          arguments: args.map((value) => ({ value })),
          returnByValue: true,
          awaitPromise: true,
        },
        sessionId,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/cannot find object|object not found|stale/i.test(message)) throw new Error(`stale browser ref ${ref}; take a new snapshot`);
      throw error;
    }
    this.exception(result, "element operation failed");
    return asObject(asObject(result.result).value) as T;
  }

  private async groundForAction(ref: string): Promise<GroundedRef> {
    const record = this.snapshotRecord;
    const recorded = record?.elements.get(ref);
    if (!record || !recorded) throw new Error(`stale browser ref ${ref}; take a new snapshot`);
    const expected = { role: recorded.role, label: recorded.label, kind: recorded.kind ?? null };
    let live: LiveProbe | undefined;
    try {
      live = await this.callOnElement<LiveProbe>(ref, VERIFY_ELEMENT_FUNCTION);
    } catch (error) {
      if (!(error instanceof Error && /stale browser ref/i.test(error.message))) throw error;
    }
    // A navigation during the async probe releases the record synchronously. Never act on
    // (or snapshot) a post-navigation page under an approval bound to the old snapshot.
    if (this.snapshotRecord !== record) throw new Error(`stale browser ref ${ref}; take a new snapshot`);
    if (
      live &&
      live.connected === true &&
      live.role === expected.role &&
      live.label === expected.label &&
      (live.kind ?? null) === expected.kind
    ) {
      return { ref, expected };
    }
    // The retained object is detached, replaced, or changed. Fail closed: take a FRESH
    // snapshot so the model can re-target, but NEVER act under the old approval. A
    // same-name element in the fresh snapshot is a different object; re-binding to it
    // would widen the approval to an element the operator never approved.
    const fresh = await this.snapshot();
    // snapshot() produces this element shape; JsonObject erases the nested type.
    const freshElements = (Array.isArray(fresh.elements) ? fresh.elements : []) as Array<{ ref: string; role: string; label: string; kind?: string }>;
    const matches = freshElements.filter(
      (element) => element.role === expected.role && element.label === expected.label && (element.kind ?? null) === expected.kind,
    );
    const snapshotId = String(fresh.snapshotId);
    if (matches.length === 0) {
      throw new Error(`browser ref ${ref} changed since the snapshot: ${expected.role} ${JSON.stringify(expected.label)} is no longer on the page; fresh snapshot ${snapshotId} was taken — retarget from it`);
    }
    if (matches.length > 1) {
      const candidates = matches.map((element) => `@${element.ref}`).join(", ");
      throw new Error(`browser ref ${ref} changed since the snapshot: ${matches.length} elements now match ${expected.role} ${JSON.stringify(expected.label)} (${candidates}) in fresh snapshot ${snapshotId}; retarget explicitly instead of guessing`);
    }
    // Even a unique same-name match is a different object than the approved one. Refuse to
    // act under the old approval; point the model at the fresh ref to re-propose.
    throw new Error(`browser ref ${ref} changed since the snapshot: ${expected.role} ${JSON.stringify(expected.label)} now refers to a different element (@${String(matches[0]!.ref)}) in fresh snapshot ${snapshotId}; retarget from it to get a new approval`);
  }

  currentSnapshotId(): string | undefined {
    return this.snapshotRecord?.id;
  }

  lookup(ref: string): Target | undefined {
    const snap = this.snapshotRecord;
    const element = snap?.elements.get(ref);
    if (!snap || !element) return undefined;
    return { snapshot: snap.id, ref: element.ref, role: element.role, label: element.label };
  }

  // DNS answers are re-resolved for every request. Caching verdicts across navigations
  // would let a hostname pass once and later rebind to a blocked address.
  private networkVerdict(url: URL): Promise<void> {
    return assertNavigable(url);
  }

  private async handlePausedRequest(cdp: CdpTransport, sessionId: string, params: CdpValue): Promise<void> {
    const requestId = params.requestId;
    if (typeof requestId !== "string") return;
    const request = asObject(params.request);
    const rawUrl = typeof request.url === "string" ? request.url : "";
    try {
      const url = new URL(rawUrl);
      await this.networkVerdict(url);
      await cdp.call("Fetch.continueRequest", { requestId }, sessionId);
    } catch {
      if (params.resourceType === "Document") {
        const pausedFrameId = typeof params.frameId === "string" ? params.frameId : undefined;
        for (const listener of this.blockedDocumentListeners) listener(rawUrl, pausedFrameId);
      }
      await cdp.call("Fetch.failRequest", { requestId, errorReason: "InternetDisallowed" }, sessionId).catch(() => {});
    }
  }

  private waitForNavigation(cdp: CdpTransport, sessionId: string, frameId: string): Promise<{ committed: boolean; blockedUrl?: string; timedOut?: boolean }> {
    return new Promise((resolve) => {
      let blockedListener: ((url: string, frameId?: string) => void) | undefined;
      const finish = (value: { committed: boolean; blockedUrl?: string; timedOut?: boolean }): void => {
        clearTimeout(timeout);
        unsubscribe();
        if (blockedListener) this.blockedDocumentListeners.delete(blockedListener);
        resolve(value);
      };
      const timeout = setTimeout(() => finish({ committed: false, timedOut: true }), NAV_TIMEOUT_MS);
      // Only a blocked main-frame navigation fails this navigation. A blocked iframe or
      // popup document must not masquerade as the top-level outcome.
      blockedListener = (url, blockedFrameId) => {
        if (blockedFrameId === undefined || blockedFrameId === frameId) finish({ committed: false, blockedUrl: url });
      };
      this.blockedDocumentListeners.add(blockedListener);
      const unsubscribe = cdp.onEvent((method, params, eventSessionId) => {
        if (eventSessionId !== sessionId) return;
        const frameMatches =
          (method === "Page.frameNavigated" && asObject(params.frame).id === frameId) ||
          (method === "Page.navigatedWithinDocument" && params.frameId === frameId);
        if (!frameMatches) return;
        finish({ committed: true });
      });
    });
  }

  async navigate(url: string): Promise<JsonObject> {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("browser.navigate only allows http: and https: URLs");
    await assertNavigable(parsed);
    const { cdp, sessionId } = await this.connection();
    const tree = await cdp.call("Page.getFrameTree", {}, sessionId);
    const frameId = asObject(asObject(tree.frameTree).frame).id;
    if (typeof frameId !== "string") throw new Error("could not identify the browser frame");
    const navigation = this.waitForNavigation(cdp, sessionId, frameId);
    const navigateCall = cdp.call("Page.navigate", { url: parsed.toString() }, sessionId).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    const navigationResult = await navigateCall;
    if ("error" in navigationResult) {
      void navigation.catch(() => {});
      throw navigationResult.error;
    }
    if (typeof navigationResult.result?.errorText === "string") {
      void navigation.catch(() => {});
      throw new Error(`navigation failed: ${navigationResult.result.errorText}`);
    }
    const outcome = await navigation;
    if (outcome.blockedUrl) throw new Error(`browser.navigate blocked a network address: ${outcome.blockedUrl}`);
    if (!outcome.committed) throw new Error("navigation did not commit before the timeout");
    const deadline = Date.now() + NAV_TIMEOUT_MS;
    let ready = "loading";
    while (Date.now() < deadline) {
      ready = await this.evaluateValue<string>("document.readyState").catch(() => "loading");
      if (ready === "complete" || ready === "interactive") break;
      await delay(100);
    }
    if (ready !== "complete" && ready !== "interactive") throw new Error("page did not become interactive before the timeout");
    await this.releaseSnapshot();
    const actualUrl = await this.evaluateValue<string>("location.href").catch(() => parsed.toString());
    return { url: actualUrl, ready: true };
  }

  async snapshot(): Promise<JsonObject> {
    await this.releaseSnapshot();
    const { cdp, sessionId } = await this.connection();
    const arrayResponse = await cdp.call(
      "Runtime.evaluate",
      { expression: SNAPSHOT_ARRAY_SCRIPT, returnByValue: false, awaitPromise: true },
      sessionId,
    );
    this.exception(arrayResponse, "snapshot element collection failed");
    const arrayObject = asObject(arrayResponse.result);
    const arrayObjectId = arrayObject.objectId;
    if (typeof arrayObjectId !== "string") throw new Error("snapshot did not retain element objects");

    const detailsResponse = await cdp.call(
      "Runtime.callFunctionOn",
      { objectId: arrayObjectId, functionDeclaration: SNAPSHOT_DETAILS_FUNCTION, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    this.exception(detailsResponse, "snapshot extraction failed");
    const raw = asObject(asObject(detailsResponse.result).value) as JsonObject;

    const propertiesResponse = await cdp.call("Runtime.getProperties", { objectId: arrayObjectId, ownProperties: true }, sessionId);
    const properties = Array.isArray(propertiesResponse.result) ? propertiesResponse.result : [];
    const objectIdsByIndex = new Map<number, string>();
    for (const rawProperty of properties) {
      const property = asObject(rawProperty);
      if (typeof property.name !== "string" || !/^\d+$/.test(property.name)) continue;
      const value = asObject(property.value);
      if (typeof value.objectId === "string") objectIdsByIndex.set(Number(property.name), value.objectId);
    }

    const rawElements = Array.isArray(raw.elements) ? (raw.elements as unknown as Array<SnapshotElement>) : [];
    const elements: SnapshotElement[] = rawElements.map((element, index) => {
      const objectId = objectIdsByIndex.get(element.domIndex);
      if (!objectId) throw new Error(`snapshot could not retain element ${index + 1}`);
      return { ...element, ref: String(index + 1), objectId };
    });
    const identityElements = elements.map((element) => ({
      ref: element.ref,
      role: element.role,
      label: element.label,
      kind: element.kind ?? null,
    }));
    const id = sha256Hex(canonicalJson({ url: raw.url ?? null, title: raw.title ?? null, elements: identityElements } as JsonValue));
    this.snapshotRecord = {
      id,
      elements: new Map(elements.map((element) => [element.ref, element])),
      objectIds: elements.map((element) => element.objectId),
      arrayObjectId,
    };
    return { ...raw, elements: elements.map(({ objectId: _objectId, domIndex: _domIndex, ...element }) => element), snapshotId: id, limit: SNAPSHOT_LIMIT };
  }

  async click(ref: string): Promise<JsonObject> {
    const grounded = await this.groundForAction(ref);
    const point = await this.callOnElement<{
      x?: number;
      y?: number;
      covered?: boolean;
      invisible?: boolean;
      role?: unknown;
      label?: unknown;
      kind?: unknown;
      connected?: unknown;
    }>(
      grounded.ref,
      `function() {
        ${ELEMENT_HELPERS}
        this.scrollIntoView({block:'center',inline:'center'});
        const r = this.getBoundingClientRect();
        const inputType = (this.getAttribute('type') || '').toLowerCase();
        const identity = { role: butlerRoleFor(this), label: butlerLabelFor(this).slice(0, 180), kind: inputType || this.tagName.toLowerCase(), connected: this.isConnected === true };
        if (r.width <= 0 || r.height <= 0) return { invisible: true, ...identity };
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const top = document.elementFromPoint(x, y);
        return { x, y, covered: Boolean(top && top !== this && !this.contains(top)), ...identity };
      }`,
    );
    const drifted =
      point.connected !== true ||
      point.role !== grounded.expected.role ||
      point.label !== grounded.expected.label ||
      (point.kind ?? null) !== grounded.expected.kind;
    if (drifted) {
      await this.releaseSnapshot();
      throw new Error(`browser ref ${ref} changed while clicking; take a new snapshot`);
    }
    if (point.invisible) {
      await this.releaseSnapshot();
      throw new Error(`browser ref ${ref} is not visible; take a new snapshot`);
    }
    if (point.covered) {
      throw new Error(`browser ref ${ref} is covered by another element; refusing to click an element the operator cannot see`);
    }
    if (typeof point.x !== "number" || typeof point.y !== "number") {
      throw new Error(`browser ref ${ref} has no clickable position`);
    }
    const { cdp, sessionId } = await this.connection();
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await cdp.call(
        "Input.dispatchMouseEvent",
        { type, x: point.x, y: point.y, button: "left", clickCount: 1 },
        sessionId,
      );
    }
    const invalidatedSnapshot = this.currentSnapshotId() ?? "";
    await this.releaseSnapshot();
    await delay(150);
    return { ref, clicked: true, invalidatedSnapshot };
  }

  async fill(ref: string, text: string): Promise<JsonObject> {
    const grounded = await this.groundForAction(ref);
    const result = await this.callOnElement<{ value?: unknown; disabled?: boolean; readOnly?: boolean; type?: string; connected?: boolean }>(
      grounded.ref,
      `function(text) {
        if (this.isConnected !== true) return { value: '', disabled: Boolean(this.disabled), readOnly: Boolean(this.readOnly), type: this.type || this.tagName.toLowerCase(), connected: false };
        this.scrollIntoView({block:'center',inline:'center'});
        this.focus();
        // focus() can run page handlers that detach the node; never write into a detached node.
        if (this.isConnected !== true) return { value: '', disabled: Boolean(this.disabled), readOnly: Boolean(this.readOnly), type: this.type || this.tagName.toLowerCase(), connected: false };
        const proto = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        if (descriptor && descriptor.set) descriptor.set.call(this, text); else this.value = text;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        // The input/change handlers may also detach the node; report the live connection state.
        return { value: this.value, disabled: Boolean(this.disabled), readOnly: Boolean(this.readOnly), type: this.type || this.tagName.toLowerCase(), connected: this.isConnected === true };
      }`,
      [text],
    );
    if (result.connected !== true) {
      await this.releaseSnapshot();
      throw new Error(`browser ref ${ref} detached while filling; take a new snapshot`);
    }
    const actual = typeof result.value === "string" ? result.value : "";
    const verified = actual === text;
    return {
      ref,
      expected: text,
      actual: grounded.expected.role === "password" ? "[masked]" : actual,
      verified,
      disabled: result.disabled === true,
      readOnly: result.readOnly === true,
    };
  }

  async press(key: string): Promise<JsonObject> {
    const { cdp, sessionId } = await this.connection();
    const keyMap: Record<string, { key: string; code: string; windowsVirtualKeyCode: number; text?: string }> = {
      enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
      tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
      escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
      backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
    };
    const spec = keyMap[key.toLowerCase()];
    if (!spec) throw new Error("supported keys: enter, tab, escape, backspace");
    for (const type of ["keyDown", "keyUp"]) {
      await cdp.call("Input.dispatchKeyEvent", { type, ...spec }, sessionId);
    }
    await this.releaseSnapshot();
    await delay(120);
    return { key: spec.key, pressed: true };
  }

  async screenshot(relativePath?: string): Promise<JsonObject> {
    const { cdp, sessionId } = await this.connection();
    const result = await cdp.call("Page.captureScreenshot", { format: "png" }, sessionId);
    if (typeof result.data !== "string") throw new Error("screenshot did not return data");
    const output = relativePath ?? path.join("screenshots", `${Date.now()}.png`);
    const pathname = resolveInsideWorkspace(this.workspace, output);
    if (isButlerStatePath(relativeInsideWorkspace(this.workspace, pathname))) {
      throw new Error("screenshots cannot be written into Butler runtime state");
    }
    mkdirSync(path.dirname(pathname), { recursive: true });
    writeFileSync(pathname, Buffer.from(result.data, "base64"));
    return { path: relativeInsideWorkspace(this.workspace, pathname), bytes: Buffer.byteLength(result.data, "base64") };
  }

  async evaluate(expression: string): Promise<JsonObject> {
    const value = await this.evaluateValue<unknown>(expression);
    await this.releaseSnapshot();
    return { value: value as JsonValue };
  }

  close(): Promise<void> {
    return this.closing ??= this.closeBrowser().finally(() => { this.closing = undefined; });
  }

  private async closeBrowser(): Promise<void> {
    await this.launching?.catch(() => {});
    await this.releaseSnapshot().catch(() => {});
    await this.cdp?.close().catch(() => {});
    delete this.cdp;
    delete this.sessionId;
    this.snapshotRecord = undefined;
    this.launching = undefined;
    if (this.child) await stopBrowser(this.child);
    this.child = undefined;
  }
}

function validateRef(args: JsonObject): string {
  const ref = requireString(args, "ref");
  if (!/^\d+$/.test(ref)) throw new TypeError("ref must be a numeric snapshot ref");
  return ref;
}

function browserTarget(args: JsonObject, context: { browser: BrowserToolHost }): Target | undefined {
  try {
    return context.browser.lookup(validateRef(args));
  } catch {
    return undefined;
  }
}

export const browserNavigateTool: ToolDefinition = {
  name: "browser.navigate",
  description: "Navigate the dedicated Butler browser to an HTTP or HTTPS URL. Navigation can trigger network requests, so it requires approval.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["url"],
    properties: { url: { type: "string" } },
  },
  validate(args) {
    const url = requireString(args, "url");
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new TypeError("url must use http: or https:");
  },
  readback: (args) => `Open ${requireString(args, "url")} in the Butler browser`,
  async execute(args, context): Promise<ToolResult> {
    const data = await context.browser.navigate(requireString(args, "url"));
    return { content: `opened ${String(data.url)}`, data, untrusted: true };
  },
};

export const browserSnapshotTool: ToolDefinition = {
  name: "browser.snapshot",
  description: "Read the current page as text with short-lived numeric refs for links, buttons, and fields.",
  tier: "T0",
  schema: { type: "object", additionalProperties: false, properties: {} },
  validate() {},
  readback: () => "Read the browser page",
  async execute(_args, context): Promise<ToolResult> {
    const data = await context.browser.snapshot();
    const elements = Array.isArray(data.elements) ? data.elements : [];
    const lines = [`url: ${String(data.url)}`, `title: ${String(data.title)}`, `snapshot: ${String(data.snapshotId)}`];
    for (const element of elements.slice(0, 80) as Array<Record<string, unknown>>) {
      lines.push(`@${String(element.ref)} ${String(element.role)} ${JSON.stringify(String(element.label ?? ""))}${element.disabled === true ? " [disabled]" : ""}`);
    }
    if (elements.length > 80) lines.push(`... ${elements.length - 80} more elements in structured data`);
    return { content: lines.join("\n"), data, untrusted: true };
  },
};

export const browserClickTool: ToolDefinition = {
  name: "browser.click",
  description: "Click an element by its short-lived numeric ref from browser.snapshot. The snapshot is invalidated after the click.",
  tier: "T1",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["ref"],
    properties: { ref: { type: "string" } },
  },
  validate: (args) => void validateRef(args),
  target: browserTarget,
  risk(_args, context) {
    const target = browserTarget(_args, context);
    if (!target) return { tier: "T1", reason: "click target is unresolved" };
    return { tier: "T1", reason: `click ${target.label}` };
  },
  readback(args, context) {
    const target = browserTarget(args, context);
    return target ? `Click "${target.label}" (${target.role})` : `Click browser ref ${validateRef(args)}`;
  },
  async execute(args, context): Promise<ToolResult> {
    const data = await context.browser.click(validateRef(args));
    return { content: `clicked @${validateRef(args)}; snapshot invalidated`, data, untrusted: true };
  },
};

export const browserFillTool: ToolDefinition = {
  name: "browser.fill",
  description: "Fill a text input or textarea by snapshot ref and verify the value by reading it back.",
  tier: "T1",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["ref", "text"],
    properties: { ref: { type: "string" }, text: { type: "string", maxLength: 4000 } },
  },
  validate(args) {
    validateRef(args);
    const text = requireString(args, "text");
    if (text.length > 4000) throw new TypeError("text is too long");
  },
  target: browserTarget,
  risk(args, context) {
    const target = browserTarget(args, context);
    if (!target) return { tier: "T1", reason: "fill target is unresolved" };
    if (["password", "passcode", "cvv", "cvc"].includes(target.role)) return { tier: "T3", refusal: "credentials and card security codes are never automated" };
    return { tier: "T1", reason: `fill ${target.label}` };
  },
  readback(args, context) {
    const target = browserTarget(args, context);
    return target ? `Type ${JSON.stringify(requireString(args, "text"))} into "${target.label}"` : `Type text into browser ref ${validateRef(args)}`;
  },
  async execute(args, context): Promise<ToolResult> {
    const data = await context.browser.fill(validateRef(args), requireString(args, "text"));
    const content = data.verified === true ? `filled @${validateRef(args)} and verified the value` : `fill verification failed for @${validateRef(args)}`;
    return { content, data, untrusted: true, verified: data.verified === true };
  },
};

export const browserPressTool: ToolDefinition = {
  name: "browser.press",
  description: "Press Enter, Tab, Escape, or Backspace in the browser. Enter can submit forms, so it is T2.",
  tier: "T1",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["key"],
    properties: { key: { type: "string", enum: ["enter", "tab", "escape", "backspace", "Enter", "Tab", "Escape", "Backspace"] } },
  },
  validate: (args) => void requireString(args, "key"),
  risk: (args) => ({ tier: requireString(args, "key").toLowerCase() === "enter" ? "T2" : "T1", reason: "key press" }),
  readback: (args) => `Press ${requireString(args, "key")} in the browser`,
  async execute(args, context): Promise<ToolResult> {
    const data = await context.browser.press(requireString(args, "key"));
    return { content: `pressed ${requireString(args, "key")}; snapshot invalidated`, data, untrusted: true };
  },
};

export const browserScreenshotTool: ToolDefinition = {
  name: "browser.screenshot",
  description: "Capture a PNG screenshot into the workspace and return its path. Existing files require overwrite:true.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: { path: { type: "string" }, overwrite: { type: "boolean" } },
  },
  validate(args) {
    optionalString(args, "path");
    if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") throw new TypeError("overwrite must be boolean");
  },
  risk(args, context) {
    const output = optionalString(args, "path");
    if (output === undefined) return { tier: "T2", reason: "writes a timestamped image into the workspace" };
    try {
      const pathname = resolveInsideWorkspace(context.workspace, output);
      const relative = relativeInsideWorkspace(context.workspace, pathname);
      if (isButlerStatePath(relative)) {
        return { tier: "T3", reason: "the screenshot targets Butler runtime state", refusal: "screenshots cannot be written into Butler runtime state; it holds the audit transcripts" };
      }
      return { tier: "T2", reason: existsSync(pathname) ? "overwrites an existing file" : "writes an image file into the workspace" };
    } catch {
      return { tier: "T2", reason: "screenshot target could not be resolved" };
    }
  },
  readback: () => "Capture a browser screenshot",
  async execute(args, context): Promise<ToolResult> {
    const output = optionalString(args, "path");
    if (output !== undefined) {
      const pathname = resolveInsideWorkspace(context.workspace, output);
      if (isButlerStatePath(relativeInsideWorkspace(context.workspace, pathname))) {
        throw new Error("screenshots cannot be written into Butler runtime state");
      }
      if (existsSync(pathname) && args.overwrite !== true) {
        throw new Error("file exists; pass overwrite:true to replace it");
      }
    }
    const data = await context.browser.screenshot(output);
    return { content: `screenshot saved to ${String(data.path)}`, data };
  },
};

export const browserEvaluateTool: ToolDefinition = {
  name: "browser.evaluate",
  description: "Evaluate JavaScript in the page. This is powerful and always requires explicit approval.",
  tier: "T3",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["expression"],
    properties: { expression: { type: "string", maxLength: 8000 } },
  },
  validate(args) {
    const expression = requireString(args, "expression");
    if (expression.length > 8000) throw new TypeError("expression is too long");
  },
  readback: (args) => `Evaluate browser JavaScript: ${requireString(args, "expression")}`,
  async execute(args, context): Promise<ToolResult> {
    const data = await context.browser.evaluate(requireString(args, "expression"));
    return { content: JSON.stringify(data.value) ?? "undefined", data, untrusted: true };
  },
};
