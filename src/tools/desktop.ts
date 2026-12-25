import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { optionalNumber, requireString, type JsonObject } from "../core/canonical.js";
import type { Target } from "../core/kernel.js";
import { isButlerStatePath } from "../core/policy.js";
import { relativeInsideWorkspace, resolveInsideWorkspace } from "../core/workspace.js";
import { parseMousePoint, selectDesktopDriver, serializeMousePoints, type DesktopDriver, type DesktopExecContext, type FocusedElementResult, type MenuBarResult, type MouseActionData, type MousePoint, type UiTreeElement, type UiTreeResult } from "./desktop-driver.js";
import { WindowsDesktopDriver } from "./desktop-windows.js";
import { runProcess, sanitizedEnv } from "./process.js";
import type { ToolDefinition, ToolResult } from "./types.js";

function desktopDriver(): DesktopDriver {
  return selectDesktopDriver(process.platform, drivers);
}

async function osascript(lines: string[], args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const argv = ["osascript", ...lines.flatMap((line) => ["-e", line]), "--", ...args];
  const result = await runProcess(argv, { cwd, env: sanitizedEnv(), timeoutMs: 10_000, ...(signal ? { signal } : {}) });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "osascript failed");
  return result.stdout.trim();
}

async function osascriptJxa(lines: string[], args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const argv = ["osascript", "-l", "JavaScript", ...lines.flatMap((line) => ["-e", line]), "--", ...args];
  const result = await runProcess(argv, { cwd, env: sanitizedEnv(), timeoutMs: 10_000, ...(signal ? { signal } : {}) });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "osascript failed");
  return result.stdout.trim();
}

/** BUTLER_AX_BIN, when non-empty, overrides the default butler-ax helper path (operator/test override); returned as-is, callers handle a missing binary. */
function butlerAxBinary(): string | undefined {
  const override = process.env.BUTLER_AX_BIN;
  if (override !== undefined && override !== "") return override;
  const helperPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../macos/ButlerAX/butler-ax");
  return existsSync(helperPath) ? helperPath : undefined;
}

const nativeBinaryWarnings = new Set<string>();
const activeBinaryLogs = new Set<string>();

/** BUTLER_NATIVE, when set to an absolute existing executable path, replaces butler-ax for pointer/keyboard commands; invalid values fail closed with a one-time stderr warning. */
function nativeBinary(): string | undefined {
  const requested = process.env.BUTLER_NATIVE;
  if (requested === undefined || requested === "") return undefined;
  let reason: string | undefined;
  if (!path.isAbsolute(requested)) reason = "not an absolute path";
  else if (!existsSync(requested)) reason = "does not exist";
  else {
    try {
      const stats = statSync(requested);
      if (!stats.isFile()) reason = "not a regular file";
      else if ((stats.mode & 0o111) === 0) reason = "not executable";
    } catch {
      reason = "not readable";
    }
  }
  if (reason === undefined) return requested;
  if (!nativeBinaryWarnings.has(requested)) {
    nativeBinaryWarnings.add(requested);
    process.stderr.write(`butler desktop: ignoring BUTLER_NATIVE=${requested} (${reason}); falling back to butler-ax\n`);
  }
  return undefined;
}

/** Availability probe for the binary path: BUTLER_NATIVE when valid, otherwise butler-ax; gates binary vs script fallbacks. */
function axBinary(): string | undefined {
  return nativeBinary() ?? butlerAxBinary();
}

const NATIVE_COMMANDS = new Set(["position", "move", "click", "drag", "scroll", "key", "type"]);

/** Per-command binary: BUTLER_NATIVE only for pointer/keyboard commands; AX commands always use butler-ax. Logs each active binary once. */
function binaryForCommand(command: string | undefined): string | undefined {
  const binary = (command !== undefined && NATIVE_COMMANDS.has(command) ? nativeBinary() : undefined) ?? butlerAxBinary();
  const key = binary ?? "butler-ax (not built)";
  if (!activeBinaryLogs.has(key)) {
    activeBinaryLogs.add(key);
    process.stderr.write(`butler desktop: active binary: ${key}\n`);
  }
  return binary;
}

async function runButlerAx(args: string[], context: DesktopExecContext, timeoutMs = 10_000): Promise<string> {
  const binary = binaryForCommand(args[0]);
  if (!binary) throw new Error("butler-ax binary is not built");
  const drag = args[0] === "drag";
  if (drag) context.signal?.throwIfAborted();
  const result = await runProcess([binary, ...args], {
    cwd: context.workspace,
    env: { ...sanitizedEnv(), ...(drag ? { BUTLER_DRAG_CANCEL_ON_EOF: "1" } : {}) },
    cancelViaStdin: drag,
    timeoutMs,
    ...(context.signal ? { signal: context.signal } : {}),
  });
  if (result.exitCode !== 0 || result.killed) throw new Error(result.stderr.trim() || "butler-ax failed");
  return result.stdout.trim();
}

const MAX_MOUSE_COORDINATE = 100_000;
const MAX_MOUSE_DURATION_MS = 5_000;
const DEFAULT_MOUSE_DURATION_MS = 250;
const DEFAULT_AX_PRESS_DURATION_MS = 260;
const DEFAULT_DRAG_DURATION_MS = 400;

const MOUSE_JXA_LINES = [
  "ObjC.import(\"CoreGraphics\")",
  "ObjC.import(\"AppKit\")",
  "ObjC.import(\"Foundation\")",
  "ObjC.import(\"IOKit\")",
  "function makePoint(x,y){return {x:x,y:y}}",
  "function cursorPosition(){var event=$.CGEventCreate(null);var point=$.CGEventGetLocation(event);return {x:point.x,y:point.y}}",
  "function insideDisplay(x,y){var screens=$.NSScreen.screens;for(var i=0;i<screens.count;i++){var screen=screens.objectAtIndex(i);var displayId=screen.deviceDescription.objectForKey(\"NSScreenNumber\").unsignedIntValue;var frame=$.CGDisplayBounds(displayId);if(x>=frame.origin.x&&x<frame.origin.x+frame.size.width&&y>=frame.origin.y&&y<frame.origin.y+frame.size.height){return true}}return false}",
  "function requireInside(x,y){if(!insideDisplay(x,y)){throw new Error(\"point is outside the active displays\")}}",
  "function requirePostAccess(){if(Number($.IOHIDCheckAccess(Number($.kIOHIDRequestTypePostEvent)))!==Number($.kIOHIDAccessTypeGranted)){throw new Error(\"macOS Accessibility permission is required to post mouse events\")}}",
  "function postMoved(x,y){var event=$.CGEventCreateMouseEvent(null,$.kCGEventMouseMoved,makePoint(x,y),$.kCGMouseButtonLeft);$.CGEventPost($.kCGHIDEventTap,event)}",
  "function movePointer(x,y,durationMs){requirePostAccess();requireInside(x,y);var start=cursorPosition();var steps=Math.max(1,Math.floor(durationMs/16));for(var step=1;step<=steps;step++){var ratio=step/steps;postMoved(start.x+(x-start.x)*ratio,start.y+(y-start.y)*ratio);if(step<steps){$.NSThread.sleepForTimeInterval(0.016)}}postMoved(x,y);$.NSThread.sleepForTimeInterval(0.03);return {start:start,end:cursorPosition()}}",
  "function clickAt(x,y,durationMs){var movement=movePointer(x,y,durationMs);var point=makePoint(x,y);var down=$.CGEventCreateMouseEvent(null,$.kCGEventLeftMouseDown,point,$.kCGMouseButtonLeft);$.CGEventPost($.kCGHIDEventTap,down);$.NSThread.sleepForTimeInterval(0.04);var up=$.CGEventCreateMouseEvent(null,$.kCGEventLeftMouseUp,point,$.kCGMouseButtonLeft);$.CGEventPost($.kCGHIDEventTap,up);$.NSThread.sleepForTimeInterval(0.03);movement.end=cursorPosition();return movement}",
  "function run(argv){var command=String(argv[0]);if(command===\"position\"){return JSON.stringify(cursorPosition())}if(command===\"move\"){return JSON.stringify(movePointer(Number(argv[1]),Number(argv[2]),Number(argv[3])))}if(command===\"click\"){return JSON.stringify(clickAt(Number(argv[1]),Number(argv[2]),Number(argv[3])))}throw new Error(\"unknown mouse command\")}",
];

function finitePoint(args: JsonObject): { x: number; y: number } {
  const x = args.x;
  const y = args.y;
  if (typeof x !== "number" || !Number.isFinite(x) || Math.abs(x) > MAX_MOUSE_COORDINATE) throw new TypeError("x must be a finite screen coordinate");
  if (typeof y !== "number" || !Number.isFinite(y) || Math.abs(y) > MAX_MOUSE_COORDINATE) throw new TypeError("y must be a finite screen coordinate");
  return { x, y };
}

function mouseDuration(args: JsonObject, defaultDurationMs = DEFAULT_MOUSE_DURATION_MS): number {
  const duration = optionalNumber(args, "durationMs") ?? defaultDurationMs;
  if (!Number.isInteger(duration) || duration < 0 || duration > MAX_MOUSE_DURATION_MS) throw new TypeError("durationMs must be an integer from 0 to 5000");
  return duration;
}

function validateMouseArgs(args: JsonObject): void {
  finitePoint(args);
  mouseDuration(args);
}

function parseMouseAction(output: string): MouseActionData {
  const parsed = JSON.parse(output) as { start?: unknown; end?: unknown };
  return { start: parseMousePoint(parsed.start, "start"), end: parseMousePoint(parsed.end, "end") };
}

async function runMouseAction(command: "move" | "click", x: number, y: number, durationMs: number, context: DesktopExecContext): Promise<MouseActionData> {
  const output = axBinary()
    ? await runButlerAx([command, String(x), String(y), String(durationMs)], context)
    : await osascriptJxa(MOUSE_JXA_LINES, [command, String(x), String(y), String(durationMs)], context.workspace, context.signal);
  return parseMouseAction(output);
}

function mouseVerified(end: MousePoint, x: number, y: number): boolean {
  return Math.abs(end.x - x) <= 1 && Math.abs(end.y - y) <= 1;
}

export const desktopOpenAppTool: ToolDefinition = {
  name: "desktop.open_app",
  description: "Open a macOS application by name using the open command.",
  tier: "T1",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: { name: { type: "string", maxLength: 200 } },
  },
  validate(args) {
    const name = requireString(args, "name");
    if (name.includes("\0") || name.length > 200) throw new TypeError("invalid application name");
  },
  readback: (args) => `Open application ${requireString(args, "name")}`,
  async execute(args, context): Promise<ToolResult> {
    const name = requireString(args, "name");
    const opened = await desktopDriver().openApp(name, context);
    return {
      content: opened.window ? `opened ${name} in window "${opened.window}"` : `opened ${name}`,
      data: { name, ...(opened.window !== undefined ? { window: opened.window } : {}) },
    };
  },
};

export const desktopTypeTextTool: ToolDefinition = {
  name: "desktop.type_text",
  description: "Type text into the currently focused macOS application through System Events.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["text"],
    properties: { text: { type: "string", maxLength: 4000 } },
  },
  validate(args) {
    const text = requireString(args, "text");
    if (text.includes("\0") || text.length > 4000) throw new TypeError("invalid text");
    if (/[\r\n]/.test(text)) throw new TypeError("desktop.type_text does not accept newlines; use desktop.key_press enter explicitly");
  },
  readback: (args) => `Type ${JSON.stringify(requireString(args, "text"))} into the focused application`,
  async execute(args, context): Promise<ToolResult> {
    const text = requireString(args, "text");
    await desktopDriver().typeText(text, context);
    return { content: `typed ${text.length} characters`, data: { characters: text.length } };
  },
};

const KEY_CODES: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9,
  b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26, "8": 28, "0": 29, o: 31,
  u: 32, i: 34, p: 35, enter: 36, l: 37, j: 38, k: 40, n: 45, m: 46,
  tab: 48, space: 49, delete: 51, escape: 53,
  left: 123, right: 124, down: 125, up: 126,
};

const ALLOWED_MODIFIERS = new Set(["command", "control", "option", "shift"]);

function parseModifiers(args: JsonObject): string[] {
  if (args.modifiers === undefined) return [];
  if (!Array.isArray(args.modifiers) || args.modifiers.length > 4) throw new TypeError("modifiers must be an array of up to 4 modifier names");
  const out: string[] = [];
  for (const item of args.modifiers) {
    if (typeof item !== "string") throw new TypeError("each modifier must be a string");
    const norm = item.toLowerCase();
    if (!ALLOWED_MODIFIERS.has(norm)) throw new TypeError(`unsupported modifier: ${item}`);
    if (!out.includes(norm)) out.push(norm);
  }
  return out;
}

export const desktopKeyPressTool: ToolDefinition = {
  name: "desktop.key_press",
  description: "Press a key or keyboard shortcut (with optional command, control, option, shift modifiers) in the focused macOS application.",
  tier: "T1",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["key"],
    properties: {
      key: { type: "string" },
      modifiers: { type: "array", items: { type: "string", enum: ["command", "control", "option", "shift"] }, maxItems: 4 },
    },
  },
  validate(args) {
    const key = requireString(args, "key").toLowerCase();
    if (!(key in KEY_CODES)) throw new TypeError("unsupported key");
    parseModifiers(args);
  },
  risk: (args) => {
    const key = requireString(args, "key").toLowerCase();
    const mods = parseModifiers(args);
    const tier = key === "enter" || mods.length > 0 ? "T2" : "T1";
    return { tier, reason: "key press or shortcut can trigger commands in the focused UI" };
  },
  readback: (args) => {
    const mods = parseModifiers(args);
    const combo = mods.length > 0 ? `${mods.join("+")}+${requireString(args, "key")}` : requireString(args, "key");
    return `Press ${combo} in the focused application`;
  },
  async execute(args, context): Promise<ToolResult> {
    const key = requireString(args, "key").toLowerCase();
    const mods = parseModifiers(args);
    const driver = desktopDriver();
    await driver.keyPress(key, mods, context);
    const combo = mods.length > 0 ? `${mods.join("+")}+${key}` : key;
    return { content: `pressed ${combo}`, data: { key, ...(driver.platform === "darwin" ? { keyCode: KEY_CODES[key] as number } : {}), modifiers: mods } };
  },
};

export const desktopMousePositionTool: ToolDefinition = {
  name: "desktop.mouse_position",
  description: "Read the current macOS cursor position in global screen coordinates.",
  tier: "T0",
  schema: { type: "object", additionalProperties: false, properties: {} },
  validate() {},
  readback: () => "Read the cursor position",
  async execute(_args, context): Promise<ToolResult> {
    const point = await desktopDriver().mousePosition(context);
    return { content: `cursor at ${point.x},${point.y}`, data: { x: point.x, y: point.y } };
  },
};

export const desktopMouseMoveTool: ToolDefinition = {
  name: "desktop.mouse_move",
  description: "Move the macOS cursor to global screen coordinates with visible smooth motion.",
  tier: "T1",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["x", "y"],
    properties: {
      x: { type: "number" },
      y: { type: "number" },
      durationMs: { type: "integer", minimum: 0, maximum: MAX_MOUSE_DURATION_MS },
    },
  },
  validate: validateMouseArgs,
  readback: (args) => `Move cursor to ${args.x},${args.y}`,
  async execute(args, context): Promise<ToolResult> {
    const { x, y } = finitePoint(args);
    const durationMs = mouseDuration(args);
    const action = await desktopDriver().mouseMove(x, y, durationMs, context);
    const verified = mouseVerified(action.end, x, y);
    return {
      content: `cursor moved to ${action.end.x},${action.end.y}`,
      data: { x: action.end.x, y: action.end.y, start: { x: action.start.x, y: action.start.y }, end: { x: action.end.x, y: action.end.y }, durationMs },
      verified,
    };
  },
};

export const desktopMouseClickTool: ToolDefinition = {
  name: "desktop.mouse_click",
  description: "Move the macOS cursor to global screen coordinates and click the left mouse button.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["x", "y"],
    properties: {
      x: { type: "number" },
      y: { type: "number" },
      durationMs: { type: "integer", minimum: 0, maximum: MAX_MOUSE_DURATION_MS },
    },
  },
  validate: validateMouseArgs,
  risk: () => ({ tier: "T2", reason: "coordinate click can activate the UI under the cursor" }),
  readback: (args) => `Move cursor to ${args.x},${args.y} and click`,
  async execute(args, context): Promise<ToolResult> {
    const { x, y } = finitePoint(args);
    const durationMs = mouseDuration(args);
    const action = await desktopDriver().mouseClick(x, y, durationMs, context);
    const verified = mouseVerified(action.end, x, y);
    return {
      content: `clicked at ${action.end.x},${action.end.y}`,
      data: { x: action.end.x, y: action.end.y, start: { x: action.start.x, y: action.start.y }, end: { x: action.end.x, y: action.end.y }, durationMs, button: "left" },
      verified,
    };
  },
};

function dragPoints(args: JsonObject): MousePoint[] {
  const points = args.points;
  if (!Array.isArray(points) || points.length < 2 || points.length > 64) {
    throw new TypeError("points must contain 2 to 64 screen coordinates");
  }
  return Array.from(points, (point) => {
    if (typeof point !== "object" || point === null || Array.isArray(point) ||
        Object.keys(point).some((key) => key !== "x" && key !== "y")) {
      throw new TypeError("each drag point must be an object with x and y coordinates");
    }
    return finitePoint(point);
  });
}

export const desktopMouseDragTool: ToolDefinition = {
  name: "desktop.mouse_drag",
  description: "Hold the left mouse button while dragging through a polyline of global screen coordinates.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["points"],
    properties: {
      points: {
        type: "array", minItems: 2, maxItems: 64,
        items: {
          type: "object", additionalProperties: false, required: ["x", "y"],
          properties: { x: { type: "number" }, y: { type: "number" } },
        },
      },
      durationMs: { type: "integer", minimum: 0, maximum: MAX_MOUSE_DURATION_MS },
    },
  },
  validate(args) {
    dragPoints(args);
    mouseDuration(args, DEFAULT_DRAG_DURATION_MS);
  },
  readback(args) {
    const points = dragPoints(args);
    const first = points[0]!;
    const last = points.at(-1)!;
    return `Drag cursor across ${points.length} points from (${first.x}, ${first.y}) to (${last.x}, ${last.y})`;
  },
  async execute(args, context): Promise<ToolResult> {
    const points = dragPoints(args);
    const durationMs = mouseDuration(args, DEFAULT_DRAG_DURATION_MS);
    const { start, end, method = "drag" } = await desktopDriver().mouseDrag(points, durationMs, context);
    const target = points.at(-1)!;
    const verified = mouseVerified(end, target.x, target.y);
    return {
      content: verified ? `dragged across ${points.length} points to (${end.x}, ${end.y})`
        : `drag ended at (${end.x}, ${end.y}) instead of (${target.x}, ${target.y})`,
      data: { start: { ...start }, end: { ...end }, method, durationMs },
      verified,
    };
  },
};

const MAX_SCROLL_DELTA = 2000;

function scrollDeltas(args: JsonObject): { dx: number; dy: number } {
  const dx = optionalNumber(args, "dx") ?? 0;
  const dy = optionalNumber(args, "dy") ?? 0;
  for (const [axis, delta] of Object.entries({ dx, dy })) {
    if (!Number.isInteger(delta) || Math.abs(delta) > MAX_SCROLL_DELTA) {
      throw new TypeError(`${axis} must be an integer from -${MAX_SCROLL_DELTA} to ${MAX_SCROLL_DELTA}`);
    }
  }
  if (dx === 0 && dy === 0) throw new TypeError("at least one scroll delta must be nonzero");
  return { dx, dy };
}

export const desktopScrollTool: ToolDefinition = {
  name: "desktop.scroll",
  description: "Scroll the macOS UI in pixels. Positive dx scrolls left; positive dy scrolls up.",
  tier: "T1",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      dx: { type: "integer", minimum: -MAX_SCROLL_DELTA, maximum: MAX_SCROLL_DELTA },
      dy: { type: "integer", minimum: -MAX_SCROLL_DELTA, maximum: MAX_SCROLL_DELTA },
    },
  },
  validate: scrollDeltas,
  readback(args) {
    const { dx, dy } = scrollDeltas(args);
    const directions = [dy > 0 ? "up" : dy < 0 ? "down" : "", dx > 0 ? "left" : dx < 0 ? "right" : ""];
    return `Scroll ${directions.filter(Boolean).join(" and ")} (${dx}, ${dy})`;
  },
  async execute(args, context): Promise<ToolResult> {
    const { dx, dy } = scrollDeltas(args);
    await desktopDriver().scroll(dx, dy, context);
    return { content: `scrolled (${dx}, ${dy})`, data: { dx, dy } };
  },
};

const SCREENSHOT_IMAGE_CAP_BYTES = 4_194_304;
const SCREENSHOT_LARGE_BYTES = 1_572_864;

function imageMediaType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return "image/png";
}

export function fileToBase64Image(filePath: string): { image?: { mediaType: string; data: string }; overCap: boolean } {
  const size = statSync(filePath).size;
  if (size > SCREENSHOT_IMAGE_CAP_BYTES) return { overCap: true };
  return { image: { mediaType: imageMediaType(filePath), data: readFileSync(filePath).toString("base64") }, overCap: false };
}

export const desktopScreenshotTool: ToolDefinition = {
  name: "desktop.screenshot",
  description: "Capture the macOS screen into the workspace with screencapture.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: { path: { type: "string" } },
  },
  validate(args) {
    if (args.path !== undefined && typeof args.path !== "string") throw new TypeError("path must be a string");
  },
  readback: () => "Capture the screen",
  async execute(args, context): Promise<ToolResult> {
    const driver = desktopDriver();
    const output = typeof args.path === "string" ? args.path : path.join("screenshots", `desktop-${Date.now()}.png`);
    const pathname = resolveInsideWorkspace(context.workspace, output);
    if (isButlerStatePath(relativeInsideWorkspace(context.workspace, pathname))) {
      throw new Error("screenshots cannot be written into Butler runtime state");
    }
    mkdirSync(path.dirname(pathname), { recursive: true });
    await driver.screenshot(pathname, context);
    const relPath = relativeInsideWorkspace(context.workspace, pathname);
    const encoded = fileToBase64Image(pathname);
    let content = `screenshot saved to ${relPath}`;
    if (encoded.overCap) content += " (frame exceeds 4 MB, image omitted)";
    else if (statSync(pathname).size > SCREENSHOT_LARGE_BYTES) content += " (large frame)";
    return {
      content,
      data: { path: relPath },
      ...(encoded.image ? { image: encoded.image } : {}),
      untrusted: true,
    };
  },
};


const UI_TREE_JXA_LINES = [
  "var ROLES = { AXButton:1, AXTextField:1, AXTextArea:1, AXComboBox:1, AXPopUpButton:1, AXCheckBox:1, AXRadioButton:1, AXMenuButton:1, AXTab:1, AXLink:1, AXSearchField:1, AXMenuItem:1, AXToolbar:1 };",
  "function run(argv) {",
  "  var maxItems = Math.min(80, Math.max(5, Number(argv[0] || 40)));",
  "  var se = Application(\"System Events\");",
  "  var procs = se.processes.whose({ frontmost: true });",
  "  if (procs.length === 0) throw new Error(\"no frontmost application\");",
  "  var proc = procs[0];",
  "  var appName = String(proc.name());",
  "  var out = [];",
  "  function walk(el, depth) {",
  "    if (out.length >= maxItems || depth > 6) return;",
  "    try {",
  "      var role = String(el.role());",
  "      var label = \"\";",
  "      try { label = String(el.title() || el.description() || el.name() || el.help() || \"\"); } catch(e) {}",
  "      if (label === \"null\" || label === \"undefined\") label = \"\";",
  "      var pos = null, size = null;",
  "      try { pos = el.position(); size = el.size(); } catch(e) {}",
  "      if (pos && size && size[0] > 2 && size[1] > 2 && ROLES[role]) {",
  "        out.push({ role: role.replace(/^AX/, \"\"), label: label.slice(0, 80), x: Math.round(pos[0] + size[0] / 2), y: Math.round(pos[1] + size[1] / 2), w: Math.round(size[0]), h: Math.round(size[1]) });",
  "      }",
  "      var children = el.uiElements();",
  "      for (var i = 0; i < children.length && out.length < maxItems; i++) walk(children[i], depth + 1);",
  "    } catch(e) {}",
  "  }",
  "  var wins = proc.windows();",
  "  var windowTitle = \"\";",
  "  if (wins.length > 0) {",
  "    try { windowTitle = String(wins[0].name() || \"\"); } catch(e) {}",
  "    walk(wins[0], 0);",
  "  }",
  "  return JSON.stringify({ app: appName, window: windowTitle, elements: out });",
  "}",
];

export const desktopUiTreeTool: ToolDefinition = {
  name: "desktop.ui_tree",
  description: "Read visible interactive UI elements (role, label, and center x,y screen coordinates) of the frontmost macOS application window.",
  tier: "T0",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      maxElements: { type: "integer", minimum: 5, maximum: 80 },
    },
  },
  validate(args) {
    const maxElements = optionalNumber(args, "maxElements");
    if (maxElements !== undefined && (!Number.isInteger(maxElements) || maxElements < 5 || maxElements > 80)) {
      throw new TypeError("maxElements must be an integer from 5 to 80");
    }
  },
  readback: () => "Inspect visible UI elements in the frontmost application",
  async execute(args, context): Promise<ToolResult> {
    const maxElements = optionalNumber(args, "maxElements") ?? 40;
    const parsed = await desktopDriver().uiTree(maxElements, context);
    const { elements } = parsed;
    const visualFallbackReason = parsed.visualFallback?.reason;
    const lines = elements.map((el, idx) => `${el.ref ?? `@e${idx + 1}`} [${el.role}] ${JSON.stringify(el.label)} at (${el.x}, ${el.y}) ${el.w}x${el.h}`);
    const wb = parsed.windowBounds;
    const boundsTag = wb ? ` window=(${wb.x}, ${wb.y}) ${wb.w}x${wb.h}` : "";
    const header = `Frontmost app: ${parsed.app ?? "unknown"}${parsed.window ? ` (${parsed.window})` : ""}${boundsTag} (${elements.length} interactive elements)`;
    return {
      content: lines.length > 0 ? `${header}\n${lines.join("\n")}` : `${header}\n(no interactive elements exposed in the focused window)`,
      data: {
        app: parsed.app ?? "",
        window: parsed.window ?? "",
        count: elements.length,
        visualFallbackNeeded: Boolean(parsed.visualFallback?.needed),
        ...(visualFallbackReason !== undefined ? { visualFallbackReason } : {}),
      },
      untrusted: true,
    };
  },
};

export const desktopFocusedElementTool: ToolDefinition = {
  name: "desktop.focused_element",
  description: "Read the role, label, and value of the focused macOS UI element.",
  tier: "T0",
  schema: { type: "object", additionalProperties: false, properties: {} },
  validate() {},
  readback: () => "Read the focused UI element in the frontmost application",
  async execute(_args, context): Promise<ToolResult> {
    const { app, role, label, value } = await desktopDriver().focusedElement(context);
    return {
      content: `Focused element in ${app || "unknown app"}: ${role || "(none)"}${label ? ` ${JSON.stringify(label)}` : ""}${value ? ` = ${JSON.stringify(value)}` : ""}`,
      data: { app, role, label, value },
      untrusted: true,
    };
  },
};

export const desktopPressElementTool: ToolDefinition = {
  name: "desktop.press_element",
  description: "Move the cursor visibly to a UI element ref (such as @e1 from desktop.ui_tree) and press it via macOS Accessibility AXPress.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["ref"],
    properties: {
      ref: { type: "string", pattern: "^@e[1-9][0-9]*$" },
      durationMs: { type: "integer", minimum: 0, maximum: MAX_MOUSE_DURATION_MS },
    },
  },
  validate(args) {
    const ref = requireString(args, "ref");
    if (!/^@e[1-9][0-9]*$/.test(ref)) throw new TypeError("ref must match @e1, @e2, ...");
    mouseDuration(args);
  },
  target: (args, context) => desktopDriver().lookup(requireString(args, "ref"), context),
  risk(args, context) {
    const target = desktopDriver().lookup(requireString(args, "ref"), context);
    if (target && ["password", "passcode", "cvv", "cvc"].includes(target.role.toLowerCase())) {
      return { tier: "T3", refusal: "credentials and card security codes are never automated" };
    }
    return { tier: "T2", reason: target ? `press ${target.label}` : "pressing a UI element activates the target control" };
  },
  readback(args, context) {
    const target = desktopDriver().lookup(requireString(args, "ref"), context);
    return target ? `Press "${target.label}" (${target.role})` : `Press element ${requireString(args, "ref")}`;
  },
  async execute(args, context): Promise<ToolResult> {
    const ref = requireString(args, "ref");
    const driver = desktopDriver();
    const durationMs = mouseDuration(args, driver.platform === "darwin" ? DEFAULT_AX_PRESS_DURATION_MS : DEFAULT_MOUSE_DURATION_MS);
    const { start, end, method = "AXPress" } = await driver.pressElement(ref, durationMs, context);
    return {
      content: `pressed ${ref} via ${method} at ${end.x},${end.y}`,
      data: { ref, method, start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y } },
    };
  },
};

export const desktopMenuBarTool: ToolDefinition = {
  name: "desktop.menu_bar",
  description: "Read the top-level menu bar commands of the frontmost macOS application.",
  tier: "T0",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      maxItems: { type: "integer", minimum: 10, maximum: 120 },
    },
  },
  validate(args) {
    const maxItems = optionalNumber(args, "maxItems");
    if (maxItems !== undefined && (!Number.isInteger(maxItems) || maxItems < 10 || maxItems > 120)) {
      throw new TypeError("maxItems must be an integer from 10 to 120");
    }
  },
  readback: () => "Inspect menu bar items of the frontmost application",
  async execute(args, context): Promise<ToolResult> {
    const maxItems = optionalNumber(args, "maxItems") ?? 80;
    const parsed = await desktopDriver().menuBar(maxItems, context);
    const { items } = parsed;
    const lines = items.map((item) => `${item.menu} > ${item.title}`);
    return {
      content: `Menu bar for ${parsed.app ?? "unknown"} (${items.length} items):\n${lines.join("\n")}`,
      data: { app: parsed.app ?? "", count: items.length },
      untrusted: true,
    };
  },
};

export const desktopMenuClickTool: ToolDefinition = {
  name: "desktop.menu_click",
  description: "Trigger a menu bar command in the frontmost macOS application by menu name and item title.",
  tier: "T2",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["menu", "item"],
    properties: {
      menu: { type: "string", maxLength: 80 },
      item: { type: "string", maxLength: 120 },
    },
  },
  validate(args) {
    const menu = requireString(args, "menu");
    const item = requireString(args, "item");
    if (menu.includes("\0") || item.includes("\0")) throw new TypeError("invalid menu or item name");
  },
  risk: () => ({ tier: "T2", reason: "menu command activates an application action" }),
  readback: (args) => `Trigger menu ${requireString(args, "menu")} > ${requireString(args, "item")}`,
  async execute(args, context): Promise<ToolResult> {
    const menu = requireString(args, "menu");
    const item = requireString(args, "item");
    await desktopDriver().menuClick(menu, item, context);
    return { content: `triggered ${menu} > ${item}`, data: { menu, item } };
  },
};

export const desktopFrontmostAppTool: ToolDefinition = {
  name: "desktop.frontmost_app",
  description: "Read the name of the frontmost macOS application.",
  tier: "T0",
  schema: { type: "object", additionalProperties: false, properties: {} },
  validate() {},
  readback: () => "Read the frontmost application",
  async execute(_args, context): Promise<ToolResult> {
    const name = await desktopDriver().frontmostApp(context);
    return { content: name, data: { name }, untrusted: true };
  },
};

const MAC_APP_ALIASES: Record<string, string> = {
  brave: "Brave Browser",
  chrome: "Google Chrome",
  vscode: "Visual Studio Code",
  "vs code": "Visual Studio Code",
};

export function resolveMacAppName(name: string): string {
  const alias = name.trim().toLowerCase();
  return Object.hasOwn(MAC_APP_ALIASES, alias) ? MAC_APP_ALIASES[alias] ?? name : name;
}

type MacAxRunner = {
  available: () => boolean;
  run: (args: string[], context: DesktopExecContext, timeoutMs?: number) => Promise<string>;
};

type MacOpenRunner = (name: string, context: DesktopExecContext) => Promise<void>;

async function runMacOpen(name: string, context: DesktopExecContext): Promise<void> {
  const result = await runProcess(["open", "-a", name], {
    cwd: context.workspace,
    env: sanitizedEnv(),
    timeoutMs: 10_000,
    ...(context.signal ? { signal: context.signal } : {}),
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `could not open ${name}`);
}

export class MacDesktopDriver implements DesktopDriver {
  readonly platform = "darwin";
  private lastSnapshot: { app: string; context: DesktopExecContext; elements: Map<string, UiTreeElement> } | undefined;

  constructor(
    private readonly ax: MacAxRunner = { available: () => Boolean(axBinary()), run: runButlerAx },
    private readonly open: MacOpenRunner = runMacOpen,
  ) {}

  async openApp(name: string, context: DesktopExecContext): Promise<{ app: string; window: string }> {
    this.lastSnapshot = undefined;
    const resolved = resolveMacAppName(name);
    await this.open(resolved, context);
    if (!this.ax.available()) throw new Error(`opened ${name} but no visible window: butler-ax is not built`);
    let raw: string;
    try {
      raw = await this.ax.run(["ensure-window", resolved], context, 10_000);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`opened ${name} but no visible window: ${message}`, { cause: error });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`opened ${name} but window verification returned invalid JSON`, { cause: error });
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`opened ${name} but window verification returned an invalid result`);
    }
    const result = parsed as Record<string, unknown>;
    if (typeof result.app !== "string" || typeof result.window !== "string") {
      throw new Error(`opened ${name} but window verification returned an invalid result`);
    }
    return { app: result.app, window: result.window };
  }

  frontmostApp(context: DesktopExecContext): Promise<string> {
    return osascript(
      ["tell application \"System Events\" to get name of first application process whose frontmost is true"],
      [],
      context.workspace,
      context.signal,
    );
  }

  async typeText(text: string, context: DesktopExecContext): Promise<void> {
    this.lastSnapshot = undefined;
    if (axBinary()) {
      await runButlerAx(["type", text], context, 15_000);
      return;
    }
    await osascript(
      [
        "on run argv",
        "set inputText to item 1 of argv",
        "tell application \"System Events\" to keystroke inputText",
        "end run",
      ],
      [text],
      context.workspace,
      context.signal,
    );
  }

  async keyPress(key: string, modifiers: string[], context: DesktopExecContext): Promise<void> {
    this.lastSnapshot = undefined;
    if (axBinary()) {
      await runButlerAx(["key", key, modifiers.join(",")], context, 5_000);
    } else {
      const modClause = modifiers.length > 0 ? ` using {${modifiers.map((m) => `${m} down`).join(", ")}}` : "";
      await osascript(
        [
          "on run argv",
          "set keyCode to item 1 of argv as integer",
          `tell application "System Events" to key code keyCode${modClause}`,
          "end run",
        ],
        [String(KEY_CODES[key])],
        context.workspace,
        context.signal,
      );
    }
  }

  async mousePosition(context: DesktopExecContext): Promise<MousePoint> {
    const output = axBinary()
      ? await runButlerAx(["position"], context, 5_000)
      : await osascriptJxa(MOUSE_JXA_LINES, ["position"], context.workspace, context.signal);
    return parseMousePoint(JSON.parse(output), "position");
  }

  mouseMove(x: number, y: number, durationMs: number, context: DesktopExecContext): Promise<MouseActionData> {
    return runMouseAction("move", x, y, durationMs, context);
  }

  mouseClick(x: number, y: number, durationMs: number, context: DesktopExecContext): Promise<MouseActionData> {
    this.lastSnapshot = undefined;
    return runMouseAction("click", x, y, durationMs, context);
  }

  async mouseDrag(points: MousePoint[], durationMs: number, context: DesktopExecContext): Promise<MouseActionData> {
    this.lastSnapshot = undefined;
    const output = await this.ax.run(["drag", serializeMousePoints(points), String(durationMs)], context, 10_000);
    return { ...parseMouseAction(output), method: "drag" };
  }

  async scroll(dx: number, dy: number, context: DesktopExecContext): Promise<void> {
    this.lastSnapshot = undefined;
    await runButlerAx(["scroll", String(dx), String(dy)], context, 5_000);
  }

  async uiTree(maxElements: number, context: DesktopExecContext): Promise<UiTreeResult> {
    this.lastSnapshot = undefined;
    const hasAx = this.ax.available();
    const output = hasAx
      ? await this.ax.run(["tree", String(maxElements)], context, 5_000)
      : await osascriptJxa(UI_TREE_JXA_LINES, [String(maxElements)], context.workspace, context.signal);
    const parsed = JSON.parse(output) as UiTreeResult;
    const elements = Array.isArray(parsed.elements) ? parsed.elements : [];
    if (hasAx) {
      this.lastSnapshot = { app: parsed.app, context, elements: new Map(elements.flatMap((element) => element.ref ? [[element.ref, element]] : [])) };
    }
    return { ...parsed, elements };
  }

  async focusedElement(context: DesktopExecContext): Promise<FocusedElementResult> {
    return JSON.parse(await runButlerAx(["focused"], context, 5_000)) as FocusedElementResult;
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
    const output = await this.ax.run(["press", ref, String(durationMs), snapshot.app, expected.role, expected.label], context);
    const parsed = JSON.parse(output) as { start?: unknown; end?: unknown; method?: string };
    return { start: parseMousePoint(parsed.start, "start"), end: parseMousePoint(parsed.end, "end"), method: parsed.method ?? "AXPress" };
  }

  async menuBar(maxItems: number, context: DesktopExecContext): Promise<MenuBarResult> {
    const output = await runButlerAx(["menus", String(maxItems)], context, 5_000);
    const parsed = JSON.parse(output) as MenuBarResult;
    return { ...parsed, items: Array.isArray(parsed.items) ? parsed.items : [] };
  }

  async menuClick(menu: string, item: string, context: DesktopExecContext): Promise<void> {
    this.lastSnapshot = undefined;
    await this.ax.run(["menu-press", menu, item], context, 5_000);
  }

  async screenshot(targetPath: string, context: DesktopExecContext): Promise<void> {
    const result = await runProcess(["/usr/sbin/screencapture", "-x", targetPath], {
      cwd: context.workspace,
      env: sanitizedEnv(),
      timeoutMs: 10_000,
      ...(context.signal ? { signal: context.signal } : {}),
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "screencapture failed");
  }
}

const drivers = { darwin: new MacDesktopDriver(), win32: new WindowsDesktopDriver() };
