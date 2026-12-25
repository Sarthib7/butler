import type { Target } from "../core/kernel.js";

export type DesktopExecContext = { workspace: string; signal?: AbortSignal };
export type OpenAppResult = { app: string; window?: string };
export type MousePoint = { x: number; y: number };
export type MouseActionData = { start: MousePoint; end: MousePoint; method?: string };
export type UiTreeElement = { ref?: string; role: string; label: string; x: number; y: number; w: number; h: number };
export type UiTreeResult = {
  app: string;
  window: string;
  windowBounds?: { x: number; y: number; w: number; h: number };
  elements: UiTreeElement[];
  visualFallback?: { needed: boolean; reason?: string };
};
export type FocusedElementResult = { app: string; role: string; label: string; value: string };
export type MenuItem = { menu: string; title: string };
export type MenuBarResult = { app: string; items: MenuItem[] };

export interface DesktopDriver {
  readonly platform: "darwin" | "win32";
  openApp(name: string, context: DesktopExecContext): Promise<OpenAppResult>;
  frontmostApp(context: DesktopExecContext): Promise<string>;
  typeText(text: string, context: DesktopExecContext): Promise<void>;
  keyPress(key: string, modifiers: string[], context: DesktopExecContext): Promise<void>;
  mousePosition(context: DesktopExecContext): Promise<MousePoint>;
  mouseMove(x: number, y: number, durationMs: number, context: DesktopExecContext): Promise<MouseActionData>;
  mouseClick(x: number, y: number, durationMs: number, context: DesktopExecContext): Promise<MouseActionData>;
  mouseDrag(points: MousePoint[], durationMs: number, context: DesktopExecContext): Promise<MouseActionData>;
  scroll(dx: number, dy: number, context: DesktopExecContext): Promise<void>;
  uiTree(maxElements: number, context: DesktopExecContext): Promise<UiTreeResult>;
  focusedElement(context: DesktopExecContext): Promise<FocusedElementResult>;
  lookup(ref: string, context: DesktopExecContext): Target | undefined;
  pressElement(ref: string, durationMs: number, context: DesktopExecContext): Promise<MouseActionData>;
  menuBar(maxItems: number, context: DesktopExecContext): Promise<MenuBarResult>;
  menuClick(menu: string, item: string, context: DesktopExecContext): Promise<void>;
  screenshot(targetPath: string, context: DesktopExecContext): Promise<void>;
}

export function selectDesktopDriver(platform: NodeJS.Platform, drivers: { darwin: DesktopDriver; win32: DesktopDriver }): DesktopDriver {
  if (platform === "darwin") return drivers.darwin;
  if (platform === "win32") return drivers.win32;
  throw new Error("desktop tools require macOS or Windows");
}

export function parseMousePoint(value: unknown, name: string): MousePoint {
  if (typeof value !== "object" || value === null) throw new Error(`mouse helper returned invalid ${name}`);
  const point = value as { x?: unknown; y?: unknown };
  if (typeof point.x !== "number" || typeof point.y !== "number" || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error(`mouse helper returned invalid ${name}`);
  }
  return { x: point.x, y: point.y };
}

export function serializeMousePoints(points: MousePoint[]): string {
  return points.map(({ x, y }) => `${x},${y}`).join(";");
}
