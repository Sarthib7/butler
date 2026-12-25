import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BrowserController, type CdpTransport } from "../src/tools/browser.js";

// A scripted CDP transport that runs the REAL page-side function strings the controller
// sends (snapshot details, verify probe, click point, fill) against a compact fake DOM.
// Because it executes whatever functionDeclaration the controller passes, the base and
// fixed probes produce different results here, which is what makes the stale-element
// tests fail on base and pass after the fix.

type Rect = { x: number; y: number; width: number; height: number };

class FakeElement {
  tagName: string;
  isConnected: boolean;
  hidden: boolean;
  disabled = false;
  checked = false;
  readOnly = false;
  id = "";
  innerText: string;
  children: FakeElement[] = [];
  interactive = true;
  protected _attrs: Record<string, string>;
  protected _value: string;
  protected _rect: Rect;

  constructor(tagName: string, opts: { label: string; type?: string; value?: string; rect: Rect; connected?: boolean; hidden?: boolean }) {
    this.tagName = tagName;
    this._attrs = { "aria-label": opts.label };
    if (opts.type) this._attrs["type"] = opts.type;
    this._value = opts.value ?? "";
    this._rect = opts.rect;
    this.isConnected = opts.connected ?? true;
    this.hidden = opts.hidden ?? false;
    this.innerText = opts.label;
  }
  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this._attrs, name) ? (this._attrs[name] ?? null) : null;
  }
  get type(): string {
    return this._attrs["type"] ?? "";
  }
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v);
  }
  getBoundingClientRect(): Rect & { left: number; top: number; right: number; bottom: number } {
    if (!this.isConnected) return { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    const r = this._rect;
    return { x: r.x, y: r.y, left: r.x, top: r.y, right: r.x + r.width, bottom: r.y + r.height, width: r.width, height: r.height };
  }
  scrollIntoView(): void {}
  focus(): void {}
  dispatchEvent(): boolean {
    return true;
  }
  contains(other: unknown): boolean {
    return other === this || this.children.includes(other as FakeElement);
  }
  closest(): null {
    return null;
  }
}
class FakeHTMLInputElement extends FakeElement {
  constructor(opts: ConstructorParameters<typeof FakeElement>[1]) {
    super("INPUT", opts);
  }
  override get value(): string {
    return this._value;
  }
  override set value(v: string) {
    this._value = String(v);
  }
}
class FakeHTMLTextAreaElement extends FakeElement {
  constructor(opts: ConstructorParameters<typeof FakeElement>[1]) {
    super("TEXTAREA", opts);
  }
  override get value(): string {
    return this._value;
  }
  override set value(v: string) {
    this._value = String(v);
  }
}
class FakeEvent {
  type: string;
  constructor(type: string) {
    this.type = type;
  }
}

interface Handle {
  kind: "array" | "element";
  elements?: FakeElement[];
  element?: FakeElement;
}

class FakePage implements CdpTransport {
  closed = false;
  elements: FakeElement[] = [];
  mouseEvents: Array<{ type: string; x: number; y: number }> = [];
  lastClickTarget: FakeElement | undefined;
  private handles = new Map<string, Handle>();
  private counter = 0;
  private listeners = new Set<(method: string, params: Record<string, unknown>, sessionId?: string) => void>();
  private readonly rootEl = new FakeElement("HTML", { label: "root", rect: { x: 0, y: 0, width: 1280, height: 900 } });
  readonly sessionId = "test-session";

  get isClosed(): boolean {
    return this.closed;
  }
  onEvent(listener: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(method: string, params: Record<string, unknown> = {}): void {
    for (const listener of this.listeners) listener(method, params, this.sessionId);
  }
  async close(): Promise<void> {
    this.closed = true;
  }

  private alloc(handle: Handle): string {
    const objectId = `obj-${++this.counter}`;
    this.handles.set(objectId, handle);
    return objectId;
  }
  private elementFromPoint(x: number, y: number): FakeElement {
    const hits = this.elements.filter((el) => {
      if (!el.isConnected || el.hidden) return false;
      const r = el.getBoundingClientRect();
      return x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
    });
    return hits[hits.length - 1] ?? this.rootEl;
  }
  private runFunction(functionDeclaration: string, thisArg: unknown, args: unknown[]): unknown {
    const document = {
      title: "Fixture",
      querySelector: () => null,
      elementFromPoint: (x: number, y: number) => this.elementFromPoint(x, y),
    };
    const getComputedStyle = (el: FakeElement) => ({
      display: el.isConnected && !el.hidden ? "block" : "none",
      visibility: "visible",
    });
    const location = { href: "https://fixture.test/" };
    const CSS = { escape: (s: string) => s };
    const factory = new Function(
      "document", "getComputedStyle", "innerHeight", "innerWidth", "location", "CSS",
      "HTMLInputElement", "HTMLTextAreaElement", "Event",
      `"use strict"; return (${functionDeclaration});`,
    );
    const fn = factory(document, getComputedStyle, 900, 1280, location, CSS, FakeHTMLInputElement, FakeHTMLTextAreaElement, FakeEvent) as (...a: unknown[]) => unknown;
    return fn.apply(thisArg, args);
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error("DevTools connection closed");
    switch (method) {
      case "Runtime.evaluate": {
        const expression = String(params.expression ?? "");
        if (expression.includes("querySelectorAll")) {
          const interactive = this.elements.filter((el) => el.isConnected && el.interactive);
          return { result: { objectId: this.alloc({ kind: "array", elements: interactive }) } };
        }
        return { result: { value: undefined } };
      }
      case "Runtime.callFunctionOn": {
        const objectId = String(params.objectId);
        const handle = this.handles.get(objectId);
        if (!handle) throw new Error("Cannot find object with given id");
        const thisArg = handle.kind === "array" ? handle.elements : handle.element;
        const args = (Array.isArray(params.arguments) ? params.arguments : []).map((a) => {
          if (a && typeof a === "object" && "value" in a) return a.value;
          return undefined;
        });
        const value = this.runFunction(String(params.functionDeclaration), thisArg, args);
        return { result: { value } };
      }
      case "Runtime.getProperties": {
        const handle = this.handles.get(String(params.objectId));
        if (!handle || handle.kind !== "array" || !handle.elements) return { result: [] };
        const result = handle.elements.map((element, index) => ({
          name: String(index),
          value: { objectId: this.alloc({ kind: "element", element }) },
        }));
        return { result };
      }
      case "Runtime.releaseObject": {
        this.handles.delete(String(params.objectId));
        return {};
      }
      case "Input.dispatchMouseEvent": {
        const x = Number(params.x);
        const y = Number(params.y);
        const type = String(params.type);
        this.mouseEvents.push({ type, x, y });
        if (type === "mousePressed") this.lastClickTarget = this.elementFromPoint(x, y);
        return {};
      }
      default:
        return {};
    }
  }
}

function setup(page?: FakePage): { controller: BrowserController; fake: FakePage; workspace: string } {
  const workspace = mkdtempSync(path.join(tmpdir(), "butler-ground-"));
  const fake = page ?? new FakePage();
  const controller = new BrowserController(workspace, { transport: fake, sessionId: fake.sessionId });
  return { controller, fake, workspace };
}
function teardown(controller: BrowserController, workspace: string): Promise<void> {
  return controller.close().finally(() => rmSync(workspace, { recursive: true, force: true }));
}
function refOf(snapshot: Record<string, unknown>, label: string): string {
  const elements = snapshot.elements;
  assert.ok(Array.isArray(elements), "snapshot returns an elements array");
  const found = elements.find((element) => element.label === label);
  assert.ok(found, `element ${label} present in snapshot`);
  return found.ref;
}

test("fill on a detached (SPA-replaced) node fails loudly instead of silently verifying", async () => {
  const { controller, fake, workspace } = setup();
  try {
    const input = new FakeHTMLInputElement({ label: "Name", type: "text", rect: { x: 10, y: 10, width: 200, height: 30 } });
    fake.elements.push(input);
    const snapshot = await controller.snapshot();
    const ref = refOf(snapshot, "Name");
    // SPA re-render removes the node; nothing replaces it.
    input.isConnected = false;
    await assert.rejects(controller.fill(ref, "hello"), /no longer on the page|stale|retarget/i);
    assert.equal(input.value, "", "must not write into the detached node");
  } finally {
    await teardown(controller, workspace);
  }
});

test("click on a same-name replacement fails closed and never clicks the unapproved element", async () => {
  const { controller, fake, workspace } = setup();
  try {
    // Snapshot S approves the sole button "Open" (document A).
    const docA = new FakeElement("BUTTON", { label: "Open", rect: { x: 10, y: 100, width: 120, height: 32 } });
    fake.elements.push(docA);
    const snapshot = await controller.snapshot();
    const ref = refOf(snapshot, "Open");
    // An SPA re-render detaches document A's button and renders document B's sole "Open".
    // Same accessible name, DIFFERENT object: re-binding would widen the T1 approval.
    docA.isConnected = false;
    const docB = new FakeElement("BUTTON", { label: "Open", rect: { x: 10, y: 300, width: 120, height: 32 } });
    fake.elements.push(docB);
    let caught: Error | undefined;
    await assert.rejects(controller.click(ref), (error) => { caught = error as Error; return true; });
    assert.ok(caught, "click must reject with a re-target signal");
    assert.match(caught.message, /retarget/i);
    assert.ok(caught.message.includes("Open"), "re-target signal names the recorded label");
    assert.ok(caught.message.includes("button"), "re-target signal names the recorded role");
    const freshId = controller.currentSnapshotId();
    assert.ok(freshId, "a fresh snapshot is taken for re-targeting");
    assert.ok(caught.message.includes(freshId), "re-target signal carries the fresh snapshot id");
    assert.equal(fake.mouseEvents.length, 0, "ZERO mouse events: must not click document B's unapproved button");
    assert.equal(fake.lastClickTarget, undefined, "must not click the same-name replacement");
  } finally {
    await teardown(controller, workspace);
  }
});

test("ambiguous re-ground refuses to guess and never dispatches a click", async () => {
  const { controller, fake, workspace } = setup();
  try {
    const oldButton = new FakeElement("BUTTON", { label: "Delete", rect: { x: 10, y: 100, width: 120, height: 32 } });
    fake.elements.push(oldButton);
    const snapshot = await controller.snapshot();
    const ref = refOf(snapshot, "Delete");
    oldButton.isConnected = false;
    fake.elements.push(
      new FakeElement("BUTTON", { label: "Delete", rect: { x: 10, y: 200, width: 120, height: 32 } }),
      new FakeElement("BUTTON", { label: "Delete", rect: { x: 10, y: 300, width: 120, height: 32 } }),
    );
    await assert.rejects(controller.click(ref), /retarget explicitly|now match/i);
    assert.equal(fake.mouseEvents.length, 0, "no click may be dispatched when the target is ambiguous");
  } finally {
    await teardown(controller, workspace);
  }
});

test("fill on a same-name replacement fails closed and never writes the unapproved input", async () => {
  const { controller, fake, workspace } = setup();
  try {
    const docA = new FakeHTMLInputElement({ label: "Name", type: "text", rect: { x: 10, y: 10, width: 200, height: 30 } });
    fake.elements.push(docA);
    const snapshot = await controller.snapshot();
    const ref = refOf(snapshot, "Name");
    docA.isConnected = false;
    const docB = new FakeHTMLInputElement({ label: "Name", type: "text", rect: { x: 10, y: 60, width: 200, height: 30 } });
    fake.elements.push(docB);
    await assert.rejects(controller.fill(ref, "hello"), /retarget/i);
    assert.equal(docB.value, "", "must not write into the unapproved same-name replacement");
    assert.equal(docA.value, "", "must not write into the detached input");
  } finally {
    await teardown(controller, workspace);
  }
});

test("a valid unchanged ref still fills and clicks normally (no re-ground)", async () => {
  const { controller, fake, workspace } = setup();
  try {
    const input = new FakeHTMLInputElement({ label: "Name", type: "text", rect: { x: 10, y: 10, width: 200, height: 30 } });
    const button = new FakeElement("BUTTON", { label: "Save", rect: { x: 10, y: 100, width: 120, height: 32 } });
    fake.elements.push(input, button);
    const snapshot = await controller.snapshot();
    const fill = await controller.fill(refOf(snapshot, "Name"), "hello");
    assert.equal(fill.verified, true);
    assert.equal(input.value, "hello");
    const click = await controller.click(refOf(snapshot, "Save"));
    assert.equal(click.clicked, true);
    assert.equal(fake.lastClickTarget, button);
  } finally {
    await teardown(controller, workspace);
  }
});

test("navigation still invalidates refs and is never re-grounded across", async () => {
  const { controller, fake, workspace } = setup();
  try {
    const button = new FakeElement("BUTTON", { label: "Save", rect: { x: 10, y: 100, width: 120, height: 32 } });
    fake.elements.push(button);
    const snapshot = await controller.snapshot();
    const ref = refOf(snapshot, "Save");
    fake.emit("Page.frameNavigated", { frame: { id: "main" } });
    // releaseSnapshot clears snapshotRecord synchronously before its async handle cleanup.
    assert.equal(controller.currentSnapshotId(), undefined);
    await assert.rejects(controller.click(ref), /stale browser ref/i);
    assert.equal(fake.mouseEvents.length, 0, "a navigation-invalidated ref must never act");
  } finally {
    await teardown(controller, workspace);
  }
});

test("navigation during the live probe fails closed and never snapshots the post-navigation page", async () => {
  const oldButton = new FakeElement("BUTTON", { label: "Save", rect: { x: 10, y: 100, width: 120, height: 32 } });
  const postNav = new FakeElement("BUTTON", { label: "Save", rect: { x: 10, y: 400, width: 120, height: 32 } });
  // A navigation commits while the verify probe is in flight: the approved node detaches,
  // the snapshot record is released synchronously, and a same-name element appears on the
  // post-navigation page. The controller must throw stale, never re-ground across the nav.
  class NavDuringProbePage extends FakePage {
    override async call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
      if (method === "Runtime.callFunctionOn" && /width:\s*rect\.width/.test(String(params.functionDeclaration ?? ""))) {
        oldButton.isConnected = false;
        this.elements.push(postNav);
        this.emit("Page.frameNavigated", { frame: { id: "main" } });
      }
      return super.call(method, params);
    }
  }
  const { controller, fake, workspace } = setup(new NavDuringProbePage());
  try {
    fake.elements.push(oldButton);
    const snapshot = await controller.snapshot();
    const ref = refOf(snapshot, "Save");
    await assert.rejects(controller.click(ref), /stale browser ref/i);
    assert.equal(fake.mouseEvents.length, 0, "must never act across a navigation");
    assert.equal(controller.currentSnapshotId(), undefined, "must not snapshot the post-navigation page");
    assert.equal(fake.lastClickTarget, undefined, "must not click the post-navigation element");
  } finally {
    await teardown(controller, workspace);
  }
});

test("fill refuses to write or verify when focus() detaches the node", async () => {
  const { controller, fake, workspace } = setup();
  try {
    class FocusDetachesInput extends FakeHTMLInputElement {
      override focus(): void { this.isConnected = false; }
    }
    const input = new FocusDetachesInput({ label: "Name", type: "text", rect: { x: 10, y: 10, width: 200, height: 30 } });
    fake.elements.push(input);
    const snapshot = await controller.snapshot();
    const ref = refOf(snapshot, "Name");
    await assert.rejects(controller.fill(ref, "hello"), /detached while filling|stale|retarget/i);
    assert.equal(input.value, "", "must not write into a node that focus() detached");
  } finally {
    await teardown(controller, workspace);
  }
});
