# ADR-0001: Universal Host Control Over Personal macOS and Windows PCs

- Date: 2026-12-15
- Status: Accepted
- Owner: architect

## Context

Butler needs to control any application installed on a user's personal macOS or Windows computer, including native OS apps, browsers, terminals, and third-party Electron apps.

Earlier experiments used a Linux VM, and existing macOS MCP servers such as `mcp-osx` hardcode named actions for roughly 19 apps. Hardcoded per-app integrations do not cover custom or newly installed personal apps, and pixel-screenshot coordinate loops add seconds of latency and high token cost per step.

## Decision

Butler will use a four-layer Universal OS Engine behind one cross-platform `desktop.*` tool interface, all gated by `src/core/kernel.ts`:

1. **OS Accessibility Tree (primary, ~90% of desktop apps)**:
   - macOS: native Swift `butler-ax` binary using `AXUIElement` (`kAXPositionAttribute`, `kAXSizeAttribute`, `kAXRoleAttribute`, and semantic `@e1` refs with `AXPress`).
   - Windows: Windows UI Automation (`UIA`) with `InvokePattern` behind the same tool contract.
2. **OS Menu Bar and Keyboard Shortcuts**:
   - Inspect app menus (`AXMenuBar` on macOS, menu and accelerator keys on Windows) and execute modifier shortcuts (`Cmd`/`Ctrl`/`Option`/`Shift` + key) for actions not visible as buttons.
3. **Universal Browser Layer**:
   - Use structured Accessibility/DOM snapshots over Chromium DevTools Protocol (`src/tools/browser.ts`) or optional `@playwright/mcp` across Brave, Chrome, and Edge on macOS and Windows.
4. **Hardware Input Fallback**:
   - Native pointer and keyboard injection (`CGEvent` on macOS, `SendInput` on Windows) for apps that expose no Accessibility tree (canvases or games).

## Consequences

- Any personal app on macOS or Windows works without writing per-app MCP adapters.
- Prompt schema overhead stays small (~8 to 10 universal desktop tools instead of 80+ per-app tools).
- macOS and Windows each need a thin native helper behind a shared TypeScript driver interface in `src/tools/desktop.ts`.

## Evidence

- VERIFIED: `butler-ax` compiled with `swiftc -O` ran in `0.021s` real time (`0.003s` user, `0.002s` sys) on macOS 27.0.1 (arm64), compared to ~8 to 10 seconds per JXA `System Events` walk.
- VERIFIED: `desktop.mouse_position`, `desktop.mouse_move`, and `desktop.mouse_click` passed live multi-display verification across negative global coordinates (`(-1778.89453125, 717.3046875)` to `(735, 478)`) via `CGDisplayBounds` and `IOHIDCheckAccess`.
- VERIFIED: `npm test` passed with `49 pass, 0 fail, 6 skipped` on `hud-ax-polish` (`16f643e`).
