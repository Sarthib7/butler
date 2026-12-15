# ADR-0002: Native Voice HUD and Kernel Auto-T2 Approval Model

- Date: 2026-12-15
- Status: Accepted
- Owner: architect

## Context

Driving a personal desktop by voice requires low-friction interaction, visible feedback, and instant human takeover.

During a live 22-task macOS voice session (54 total actions), Butler prompted for 14 approvals:
- `desktop.mouse_click (T2)`: 6 approvals
- `desktop.screenshot (T2)`: 4 approvals
- `desktop.type_text (T2)`: 2 approvals
- `desktop.key_press (T2)`: 1 approval
- `bash.run (T2)`: 1 approval
- T3 actions: 0

Asking a human to approve raw screen coordinates such as `(-1440, 540)` creates noise because humans cannot verify raw coordinates by ear.

## Decision

1. **Native macOS HUD (`macos/ButlerHUD`)**:
   - Toggle one-on-one voice conversation with `Fn + Command` or `Fn + Control`.
   - Use on-device Apple Speech (`SFSpeechRecognizer` + `AVAudioEngine`) with a `2.2 s` silence window (`2.8 s` for 1 to 2 word openers) and a `sessionGeneration` guard to prevent stale callback races.
   - Cap spoken replies to 5 words via `AVSpeechSynthesizer`, with barge-in stopping speech when the user talks.
   - Show a click-through animated screen-edge glow across displays and a click-through cursor action badge while Butler acts.
   - Stop immediately on `Esc`, `Fn + Command`, or clicking `Take over`.
2. **Kernel Auto-T2 for active voice sessions**:
   - Enable Butler's existing two-phase kernel `auto` mode during active voice sessions so everyday T2 actions (clicks, typing, safe keys) run without blocking popups while staying announced and logged in the hash-chained transcript.
   - Keep **T3 actions hard-gated** (money, credentials, deletions, irreversible operations always require explicit typed digest confirmation).

## Consequences

- Everyday voice-driven desktop tasks run smoothly without repetitive coordinate approvals.
- Safety invariants in `src/core/kernel.ts` stay intact: every action still passes through `step(state, event)` and T3 cannot be auto-approved.
- Users can interrupt or take over at any moment with `Esc` or `Fn + Command`.

## Evidence

- VERIFIED: Live session audit across 22 tasks and 54 actions recorded 14 T2 approvals and 0 T3 approvals (`GET /v1/tasks` on `127.0.0.1:4777`).
- VERIFIED: Live macOS run completed 6+ continuous voice turns, live T2 voice approval (`"Approve"`), 5-word spoken replies (`"Notes application closed."`), and visible cursor clicking (`desktop.open_app` -> `desktop.ui_tree` -> `desktop.mouse_click`).
- VERIFIED: `ButlerHUD.app` compiled cleanly with Swift 6.4 (`0` warnings) and ad-hoc signed via `./macos/ButlerHUD/build-app.sh`.
