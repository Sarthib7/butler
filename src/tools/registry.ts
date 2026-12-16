import type { JsonObject } from "../core/canonical.js";
import { assertWorkspace } from "../core/workspace.js";
import { bashTool } from "./bash.js";
import { BrowserController, browserClickTool, browserEvaluateTool, browserFillTool, browserNavigateTool, browserPressTool, browserScreenshotTool, browserSnapshotTool } from "./browser.js";
import { desktopFocusedElementTool, desktopFrontmostAppTool, desktopKeyPressTool, desktopMouseClickTool, desktopMouseDragTool, desktopMouseMoveTool, desktopMousePositionTool, desktopOpenAppTool, desktopMenuBarTool, desktopMenuClickTool, desktopPressElementTool, desktopScreenshotTool, desktopScrollTool, desktopTypeTextTool, desktopUiTreeTool } from "./desktop.js";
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
  desktopMouseDragTool,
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

export function publicToolSpecs(extraTools: readonly ToolDefinition[] = []): Array<Pick<ToolDefinition, "name" | "description" | "tier" | "schema">> {
  return [...toolDefinitions, ...extraTools].map(({ name, description, tier, schema }) => ({ name, description, tier, schema }));
}

export function validateToolArgs(tool: ToolDefinition, args: JsonObject): void {
  const { properties, additionalProperties } = tool.schema;
  if ((additionalProperties === false || toolsByName.has(tool.name)) && typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(properties, key)) throw new TypeError(`${tool.name}: unknown argument ${key}`);
    }
  }
  tool.validate(args);
}

export function providerToolName(name: string): string {
  return name.replaceAll(".", "__").replace(/[^a-zA-Z0-9_-]/g, "_");
}

export function canonicalToolName(wireName: string, extraTools: readonly ToolDefinition[] = []): string {
  for (const tool of [...toolDefinitions, ...extraTools]) {
    if (providerToolName(tool.name) === wireName) return tool.name;
  }
  return wireName;
}
