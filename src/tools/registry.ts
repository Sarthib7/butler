import type { JsonObject } from "../core/canonical.js";
import { assertWorkspace } from "../core/workspace.js";
import { bashTool } from "./bash.js";
import { BrowserController, browserClickTool, browserEvaluateTool, browserFillTool, browserNavigateTool, browserPressTool, browserScreenshotTool, browserSnapshotTool } from "./browser.js";
import { desktopFocusedElementTool, desktopFrontmostAppTool, desktopKeyPressTool, desktopMouseClickTool, desktopMouseMoveTool, desktopMousePositionTool, desktopOpenAppTool, desktopMenuBarTool, desktopMenuClickTool, desktopPressElementTool, desktopScreenshotTool, desktopScrollTool, desktopTypeTextTool, desktopUiTreeTool } from "./desktop.js";
import { fsListTool, fsReadTool, fsWriteTool } from "./files.js";
import type { ToolContext, ToolDefinition } from "./types.js";

export const toolDefinitions: ToolDefinition[] = [
  bashTool,
  fsReadTool,
  fsListTool,
  fsWriteTool,
  browserNavigateTool,
  browserSnapshotTool,
  browserClickTool,
  browserFillTool,
  browserPressTool,
  browserScreenshotTool,
  browserEvaluateTool,
  desktopOpenAppTool,
  desktopTypeTextTool,
  desktopKeyPressTool,
  desktopMousePositionTool,
  desktopMouseMoveTool,
  desktopMouseClickTool,
  desktopScrollTool,
  desktopScreenshotTool,
  desktopUiTreeTool,
  desktopFocusedElementTool,
  desktopPressElementTool,
  desktopMenuBarTool,
  desktopMenuClickTool,
  desktopFrontmostAppTool,
];

export const toolsByName = new Map(toolDefinitions.map((tool) => [tool.name, tool]));

export interface RuntimeToolContext extends ToolContext {
  close(): Promise<void>;
}

export function createToolContext(workspace: string, options: { headlessBrowser?: boolean; signal?: AbortSignal; browserProfileDir?: string } = {}): RuntimeToolContext {
  const workspaceReal = assertWorkspace(workspace);
  const browser = new BrowserController(workspaceReal, {
    ...(options.headlessBrowser !== undefined ? { headless: options.headlessBrowser } : {}),
    ...(options.browserProfileDir !== undefined ? { profileDir: options.browserProfileDir } : {}),
  });
  return {
    workspace: workspaceReal,
    browser,
    ...(options.signal ? { signal: options.signal } : {}),
    close: () => browser.close(),
  };
}

export function publicToolSpecs(): Array<Pick<ToolDefinition, "name" | "description" | "tier" | "schema">> {
  return toolDefinitions.map(({ name, description, tier, schema }) => ({ name, description, tier, schema }));
}

export function validateToolArgs(tool: ToolDefinition, args: JsonObject): void {
  for (const key of Object.keys(args)) {
    const properties = tool.schema.properties;
    if (typeof properties === "object" && properties !== null && !(key in properties)) {
      throw new TypeError(`${tool.name}: unknown argument ${key}`);
    }
  }
  tool.validate(args);
}

export function providerToolName(name: string): string {
  return name.replaceAll(".", "__").replace(/[^a-zA-Z0-9_-]/g, "_");
}

export function canonicalToolName(wireName: string): string {
  for (const tool of toolDefinitions) {
    if (providerToolName(tool.name) === wireName) return tool.name;
  }
  return wireName;
}
