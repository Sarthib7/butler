import path from "node:path";
import type { Target } from "../core/kernel.js";
import { fileURLToPath } from "node:url";
import { parseMousePoint, serializeMousePoints, type DesktopDriver, type DesktopExecContext, type FocusedElementResult, type MenuBarResult, type MouseActionData, type MousePoint, type UiTreeElement, type UiTreeResult } from "./desktop-driver.js";
import { runProcess, sanitizedEnv } from "./process.js";

export type WindowsScriptRunner = (args: string[], context: DesktopExecContext, timeoutMs: number) => Promise<string>;

const SCRIPT = fileURLToPath(new URL("../../windows/butler-uia.ps1", import.meta.url));

async function runWindowsScript(args: string[], context: DesktopExecContext, timeoutMs: number): Promise<string> {
  context.signal?.throwIfAborted();
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const powershell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const drag = args[0] === "drag";
  const result = await runProcess(
    [powershell, "-NoProfile", "-NonInteractive", "-Mta", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, ...args],
    {
      cwd: context.workspace,
      env: { ...sanitizedEnv(), SystemRoot: systemRoot, WINDIR: systemRoot, ...(drag ? { BUTLER_DRAG_CANCEL_ON_EOF: "1" } : {}) },
      cancelViaStdin: drag,
      timeoutMs,
      ...(context.signal ? { signal: context.signal } : {}),
    },
  );
  if (result.exitCode !== 0 || result.killed) throw new Error(result.stderr.trim() || "butler-uia failed");
  return result.stdout.trim();
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`butler-uia returned invalid ${field}`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`butler-uia returned invalid ${field}`);
  return value;
}

function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`butler-uia returned invalid ${field}`);
  return value;
}

export class WindowsDesktopDriver implements DesktopDriver {
  readonly platform = "win32";

  private lastSnapshot: { app: string; context: DesktopExecContext; elements: Map<string, UiTreeElement> } | undefined;

  constructor(private readonly runner: WindowsScriptRunner = runWindowsScript) {}

  private async read(args: string[], context: DesktopExecContext): Promise<Record<string, unknown>> {
    return object(JSON.parse(await this.runner(args, context, 10_000)) as unknown, "response");
  }

  private async action(args: string[], context: DesktopExecContext): Promise<void> {
    if ((await this.read(args, context)).ok !== true) throw new Error(`butler-uia ${args[0]} did not succeed`);
  }

  private async mouseAction(args: string[], context: DesktopExecContext): Promise<MouseActionData> {
    const { start, end, method } = await this.read(args, context);
    return {
      start: parseMousePoint(start, "start"),
      end: parseMousePoint(end, "end"),
      ...(method === undefined ? {} : { method: text(method, "method") }),
    };
  }

  async openApp(name: string, context: DesktopExecContext): Promise<{ app: string }> {
    await this.action(["open", name], context);
    return { app: name };
  }

  async frontmostApp(context: DesktopExecContext): Promise<string> {
    return text((await this.read(["frontmost"], context)).app, "app");
  }

  typeText(value: string, context: DesktopExecContext): Promise<void> {
    this.lastSnapshot = undefined;
    return this.action(["type", Buffer.from(value, "utf8").toString("base64")], context);
  }

  keyPress(key: string, modifiers: string[], context: DesktopExecContext): Promise<void> {
    this.lastSnapshot = undefined;
    return this.action(["key", key, ...(modifiers.length ? [modifiers.join(",")] : [])], context);
  }

  async mousePosition(context: DesktopExecContext): Promise<MousePoint> {
    return parseMousePoint(await this.read(["position"], context), "position");
  }

  mouseMove(x: number, y: number, durationMs: number, context: DesktopExecContext): Promise<MouseActionData> {
    return this.mouseAction(["move", String(x), String(y), String(durationMs)], context);
  }

  mouseClick(x: number, y: number, durationMs: number, context: DesktopExecContext): Promise<MouseActionData> {
    this.lastSnapshot = undefined;
    return this.mouseAction(["click", String(x), String(y), String(durationMs)], context);
  }

  mouseDrag(points: MousePoint[], durationMs: number, context: DesktopExecContext): Promise<MouseActionData> {
    this.lastSnapshot = undefined;
    return this.mouseAction(["drag", serializeMousePoints(points), String(durationMs)], context);
  }

  scroll(dx: number, dy: number, context: DesktopExecContext): Promise<void> {
    this.lastSnapshot = undefined;
    return this.action(["scroll", String(dx), String(dy)], context);
  }

  async uiTree(maxElements: number, context: DesktopExecContext): Promise<UiTreeResult> {
    this.lastSnapshot = undefined;
    const parsed = await this.read(["tree", String(maxElements)], context);
    const elements = list(parsed.elements, "elements").map((entry) => {
      const { ref, role, label, x, y, w, h } = object(entry, "element");
      const point = parseMousePoint({ x, y }, "element position");
      if (typeof w !== "number" || !Number.isFinite(w) || typeof h !== "number" || !Number.isFinite(h) || w <= 0 || h <= 0) {
        throw new Error("butler-uia returned invalid element size");
      }
      return { ...point, w, h, role: text(role, "role"), label: text(label, "label"), ...(ref === undefined ? {} : { ref: text(ref, "ref") }) };
    });
    const result: UiTreeResult = { app: text(parsed.app, "app"), window: text(parsed.window, "window"), elements };
    if (parsed.visualFallback !== undefined) {
      const { needed, reason } = object(parsed.visualFallback, "visualFallback");
      if (typeof needed !== "boolean") throw new Error("butler-uia returned invalid visualFallback.needed");
      result.visualFallback = { needed, ...(reason === undefined ? {} : { reason: text(reason, "visualFallback.reason") }) };
    }
    this.lastSnapshot = { app: result.app, context, elements: new Map(result.elements.flatMap((element) => element.ref ? [[element.ref, element]] : [])) };
    return result;
  }

  async focusedElement(context: DesktopExecContext): Promise<FocusedElementResult> {
    const { app, role, label, value } = await this.read(["focused"], context);
    return { app: text(app, "app"), role: text(role, "role"), label: text(label, "label"), value: text(value, "value") };
  }

  /** Non-consuming snapshot read for tier escalation; pressElement still consumes the snapshot. */
  lookup(ref: string, context: DesktopExecContext): Target | undefined {
    const snapshot = this.lastSnapshot;
    const expected = snapshot?.elements.get(ref);
    if (!snapshot || snapshot.context !== context || !expected) return undefined;
    return { snapshot: snapshot.app, ref, role: expected.role, label: expected.label };
  }

  async pressElement(ref: string, durationMs: number, context: DesktopExecContext): Promise<MouseActionData> {
    const snapshot = this.lastSnapshot;
    const expected = snapshot?.elements.get(ref);
    if (snapshot?.context !== context || !expected) throw new Error(`stale element ref ${ref}: run desktop.ui_tree first`);
    this.lastSnapshot = undefined;
    return this.mouseAction(["press", ref, String(durationMs), snapshot.app, expected.role, expected.label], context);
  }

  async menuBar(maxItems: number, context: DesktopExecContext): Promise<MenuBarResult> {
    const { app, items } = await this.read(["menus", String(maxItems)], context);
    return {
      app: text(app, "app"),
      items: list(items, "items").map((entry) => {
        const { menu, title } = object(entry, "menu item");
        return { menu: text(menu, "menu"), title: text(title, "title") };
      }),
    };
  }

  menuClick(menu: string, item: string, context: DesktopExecContext): Promise<void> {
    this.lastSnapshot = undefined;
    return this.action(["menu-press", menu, item], context);
  }

  screenshot(targetPath: string, context: DesktopExecContext): Promise<void> {
    return this.action(["screenshot", targetPath], context);
  }
}
