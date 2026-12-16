# Host Control Roadmap

- Last updated: 2026-12-15
- Status: Planned (ordered small PR slices)

## Slice 1: Merge PR #9 and Wire Kernel Auto-T2 Voice Mode
- **Scope**: merge `hud-ax-polish` (PR #9), expose Butler's two-phase kernel `auto` mode per session/task, and activate it during `ButlerHUD` voice conversations.
- **Dependency**: PR #9 (`16f643e`).
- **Exit criterion**: voice tasks execute T2 clicks and typing without popup interruptions while T3 actions still require typed digest confirmation.

## Slice 2: Universal macOS `butler-ax` v2
- **Scope**:
  - Add short-lived semantic `@e1`, `@e2` refs and `desktop.press_element` (visible cursor motion + `AXPress`).
  - Add `AXMenuBar` inspection for hidden menu commands.
  - Move `mouse_move` and `mouse_click` into native `butler-ax` (`CGEvent`), removing `osascript` JXA startup overhead.
  - Add modifier shortcuts (`Cmd`/`Ctrl`/`Option`/`Shift` + key) to `desktop.key_press`.
- **Dependency**: Slice 1.
- **Exit criterion**: Butler drives Notes, Finder, Brave, and third-party Electron apps in 1 to 2 fast steps with native cursor motion and zero screenshots.

## Slice 3: Cross-Platform OS Driver Interface + Windows Backend
- **Scope**: split `src/tools/desktop.ts` behind a platform driver interface (`darwin` / `win32`) and implement a Windows backend using UI Automation (`UIA`) and `SendInput`.
- **Dependency**: Slice 2.
- **Exit criterion**: `desktop.ui_tree`, `desktop.mouse_move`, `desktop.mouse_click`, `desktop.type_text`, and `desktop.key_press` pass contract tests on both macOS and Windows.

## Slice 4: Kernel-Gated Local MCP Client Bridge
- **Scope**: add `src/tools/mcp.ts` for local stdio MCP servers with lazy/compact schema routing and kernel approval/transcript enforcement; verify with `@playwright/mcp`.
- **Dependency**: Slice 1.
- **Exit criterion**: `@playwright/mcp` connects locally, executes through `src/core/kernel.ts`, and keeps per-turn schema overhead bounded.

## Slice 5: Logged-In Browser Space + Token and Latency Telemetry
- **Scope**: add opt-in persistent browser Space profile support and record exact provider token usage and per-tool latency (`ms`) in task records and transcripts.
- **Dependency**: Slice 4.
- **Exit criterion**: every completed task reports exact prompt/completion tokens and per-action latency, with screenshots reserved for optional evidence.
