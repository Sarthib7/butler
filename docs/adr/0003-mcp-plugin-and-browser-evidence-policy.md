# ADR-0003: Kernel-Gated MCP Plug-ins and Evidence-Only Screenshots

- Date: 2026-12-15
- Status: Accepted
- Owner: architect

## Context

Butler should interoperate with established local MCP servers (such as `@playwright/mcp` for cross-browser automation or optional service MCPs) without bloating prompt token counts or coupling core desktop control to per-app MCP servers.

In addition, screenshot-driven coordinate loops add latency and token cost. In Butler's current OpenAI provider (`src/providers/openai.ts`), `desktop.screenshot` only saves a PNG file to disk and does not send image pixels to the model.

## Decision

1. **Optional MCP plug-in bridge (never a hard dependency)**:
   - Add a local stdio MCP client bridge (`src/tools/mcp.ts`) that routes every external MCP tool call through `src/core/kernel.ts` for tiering, approval, taint tracking, and local transcript recording.
   - Use lazy or compact schema routing so only relevant MCP tool schemas are included in a given turn.
   - Prefer `@playwright/mcp` as the optional cross-browser plug-in across Chrome, Brave, Edge, Firefox, and WebKit on macOS and Windows.
2. **Screenshots as evidence only**:
   - Do not use screenshots for primary coordinate targeting on macOS or Windows.
   - Restrict `desktop.screenshot` and `browser.screenshot` to explicit user requests or verification/audit evidence artifacts (primarily for browser tasks).

## Consequences

- Butler keeps full coverage of personal apps via its Universal OS Engine while gaining optional 1-call speedups when a user connects an MCP server.
- Token usage per step stays bounded instead of loading 80+ tool schemas on every turn.
- Provider token usage and per-tool latency (`ms`) will be logged in task records so future optimizations are measured rather than guessed.

## Evidence

- VERIFIED: `src/providers/openai.ts` sends text tool results only; `desktop.screenshot` writes a PNG path inside the workspace and does not attach image pixels.
- VERIFIED: PR #9 (`16f643e`) removed the `desktop.screenshot` fallback prompt from `desktop.ui_tree` and added an explicit rule in `src/runtime/agent.ts` forbidding unsolicited screenshots.
- REPORTED: External MCP server capabilities (`microsoft/playwright-mcp`, `zaosoula/mcp-osx`, `ForrestKim42/desktop-mcp`, `doucej/uia-x`) were reviewed from their GitHub documentation on 2026-12-15 and have not yet been wired into Butler runtime code.
