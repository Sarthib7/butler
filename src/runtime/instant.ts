import type { JsonObject } from "../core/canonical.js";

export interface InstantCommand {
  tool: string;
  args: JsonObject;
  summary: string;
}

const APP_STOPWORDS = new Set(["a", "an", "the", "it", "this", "that", "new", "file", "window", "tab", "link", "page"]);

function keyPress(key: string, summary: string, modifiers?: string[]): InstantCommand {
  return { tool: "desktop.key_press", args: modifiers ? { key, modifiers } : { key }, summary };
}

export function matchInstantCommand(prompt: string, platform: NodeJS.Platform = process.platform): InstantCommand | undefined {
  const marker = "\n\nLatest user request:\n";
  const index = prompt.lastIndexOf(marker);
  const request = index === -1 ? prompt : prompt.slice(index + marker.length);
  if (/[,;\r\n]/.test(request)) return;
  const command = request.trim().replace(/\s+/g, " ").replace(/[.!?]+$/, "").trimEnd()
    .replace(/^(?:(?:hey butler|butler|please|can you|could you) )+/i, "");
  if (/ (?:and|then) /i.test(command)) return;

  const shortcutModifier = platform === "win32" ? "control" : "command";
  if (/^close (?:this |the )?(?:window|tab)$/i.test(command)) return keyPress("w", "Closed window.", [shortcutModifier]);
  if (/^(?:open )?(?:a )?new tab$/i.test(command)) return keyPress("t", "Opened new tab.", [shortcutModifier]);
  if (/^(?:open )?(?:a )?new window$/i.test(command)) return keyPress("n", "Opened new window.", [shortcutModifier]);
  if (/^next tab$/i.test(command)) return keyPress("tab", "Switched to next tab.", ["control"]);
  if (/^(?:previous|prev) tab$/i.test(command)) return keyPress("tab", "Switched to previous tab.", ["control", "shift"]);

  const app = /^(?:open|launch)\s+([a-z0-9][a-z0-9 .+-]{0,39})$/i.exec(command)?.[1];
  if (app && !APP_STOPWORDS.has(app.toLowerCase()) && !/^(?:the|a|my) /i.test(app)) {
    return { tool: "desktop.open_app", args: { name: app }, summary: `Opened ${app}.` };
  }

  const [, direction, amount] = /^scroll (down|up|left|right)(?:\s+(a little|a lot))?$/.exec(command.toLowerCase()) ?? [];
  if (direction) {
    const magnitude = amount === "a little" ? 160 : amount === "a lot" ? 900 : 400;
    const dx = direction === "left" ? magnitude : direction === "right" ? -magnitude : 0;
    const dy = direction === "up" ? magnitude : direction === "down" ? -magnitude : 0;
    return { tool: "desktop.scroll", args: { dx, dy }, summary: `Scrolled ${direction}.` };
  }

  const key = /^press (enter|escape|tab)$/i.exec(command)?.[1]?.toLowerCase();
  return key ? keyPress(key, `Pressed ${key}.`) : undefined;
}
