# Hex UI reference — overlay framing, activation, animation cost

Last updated: 2026-12-25. Source: `anomalyco/hex` v3.9.1, branch `dev`, read via GitHub raw (no clone; the scout's shell was unavailable). Paths are relative to that repo. Hex is Rust on the `rune` GPU framework, not Swift — patterns transfer, code does not.

## What Hex does

- **Framing.** Menu-bar accessory (`LSUIElement=true`, `app/Info.plist:48`); one windowless process drives the status item plus a Metal HUD (`src/macos_rune.rs:3-13`). The HUD is a 320×128 pt click-through overlay sized as "an island grown out of the widest notch" (`src/rune_hud.rs:66-68`).
- **Panel recipe.** `RuneOverlayPanel: NSPanel`, `Borderless | NonactivatingPanel`, clear background, `hidesOnDeactivate=false`, `becomesKeyOnlyIfNeeded`, `ignoresMouseEvents=true` unless a hover region is armed (`rune-host/src/platform/macos.rs:730,746-748,776`). Level `NSStatusWindowLevel` (25), 26 when drawn over the menu bar (`src/rune_hud/macos.rs:30,529-531`). Behaviors `CanJoinAllSpaces|Stationary|IgnoresCycle|FullScreenAuxiliary|CanJoinAllApplications` (`macos.rs:162-170`).
- **Placement.** Default centered under the menu bar with a 6 pt gap (`src/rune_hud/hud_placement.rs:12,140-146`); alternatives "In the menu bar" beside the notch and "From the notch" black island. Notch geometry comes from `safeAreaInsets` / `auxiliaryTopLeft/RightArea` of the screen **under the pointer** (`macos.rs:58-68,76-88`).
- **Listening visual.** No screen-edge glow. A "Dot scope": 96×15 dot field on a pill lit by braided oscilloscope traces following voice (`src/rune_hud/dot_scope.rs:1-6`), drawn in one WGSL fullscreen-triangle pass (`src/rune_hud.wgsl:1-13`).
- **Animation cost control.** Closed-form damped springs (morph 0.30 s, bounce 0.15, reduce-motion fade 0.16 — `src/rune_hud/spring.rs:44-46`); simulation fixed at 240 Hz so any refresh rate draws the same picture (`dot_scope.rs:8`). Per-frame ticks **only while shown and animating**, otherwise 250 ms (`macos_rune.rs:10-11`, `rune_hud/macos.rs:229-236`); panel prewarmed drawing its first frame at alpha 0 (`rune_hud/macos.rs:8-12`); UI pass skipped when no hover controls (`hover_lock.rs:76-80`).
- **State machine.** `HudState{Hidden, Recording, Transcribing, Completed, Failed}` (`src/dictation/indicator.rs:137-157`) with an explicit event vocabulary (`indicator.rs:29-81`) and per-stage dwell: Done 100 ms, Failed 600 ms, notch checkmark 700 ms (`indicator.rs:21-25,177-185`). Caps-Lock LED mirrors state (`src/caps_lock_dictation.rs:80-113`).
- **Setup vs runtime.** Same app: a real setup window opens at launch iff `!setup_ready || !onboarding_completed`, else quiet (`src/macos_rune/launch.rs:18-56`); closing hides it (`macos_rune.rs:24-25`). Dock icon is a runtime toggle (`app_settings.rs:544`).
- **Activation.** Default hold-to-talk on bare Option (`src/app_settings/hotkeys.rs:693-710`), `ShortcutMode::Hold` (`app_settings.rs:528`); **double-tap locks hands-free** (`:526`). Carbon `RegisterEventHotKey` EXCLUSIVE plus NSEvent `FlagsChanged` monitors for modifier holds (`rune-shell/src/shortcuts/macos.rs:1-5,45-47`). Focus never moves: nonactivating overlay, paste posted as synthetic ⌘V (`src/keyboard.rs:686`).
- **Permissions.** Mic prompt, custom Accessibility guide (an ObjC panel that animates an app-icon tile onto System Settings, handling macOS 27's rename — `native/permission_guide.m:16-37,57-88`), background model download. No speech-recognition TCC because models are local.

## Butler compared (verified in this repo)

| Aspect | Butler today | Hex |
|---|---|---|
| Top pill | top-center, fixed 16 pt gap (`HUDViews.swift:276-277`) | notch-aware island, 6 pt gap |
| Voice visual | `AudioBarsView`, spring bars (`HUDViews.swift:8-18,82`) | 96×15 dot scope |
| Screen-edge glow | yes, 4 states listening/working/approval/off (`HUDViews.swift:283-477`, driven by `HUDState.swift:106,161,250,397`) | none |
| Activation | Fn+Cmd/Ctrl hold combo, fires on clean release (`FnKeyMonitor.swift:59-75`); Esc stops | hold Option, double-tap locks |
| Setup at launch | opens iff key/model/AX missing (`main.swift:78-82`); `isReleasedWhenClosed=false` (`OnboardingWindow.swift:91`) | same shape |
| Overlay pump | 60 Hz `Timer` (`CursorOverlay.swift`) | gated per-frame pump, prewarmed alpha 0 |

## Deltas worth building (proposed, not approved)

1. **Notch-aware island placement** — `safeAreaInsets`/auxiliary-area math on the screen under the pointer; 6 pt gap; fall back to today's top-center on non-notch displays.
2. **Lock-in hands-free** — double-tap the activation combo locks listening; pill shows lock, glow stays lit; Esc or a second double-tap releases; auto-release on task end.
3. **Animation cost** — replace the always-on 60 Hz Timer with a `CVDisplayLink` ticking only while shown and animating (idle 250 ms), prewarm panels at alpha 0, springs on transitions rather than continuous repaint. Butler moves the cursor as well as glowing, so this matters more here than in Hex.

Keep Butler's edge glow (Hex has none; it is the user's explicit ask) and its approval affordance — Hex's hover-reveal regions (`hover_lock.rs:1-5`) are the pattern to borrow for making the pill interactive during approval without stealing clicks from the frontmost app.
