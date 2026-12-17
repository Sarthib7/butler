<div align="center">

<img src="docs/assets/butler-icon.png" alt="Butler app icon" width="96" />

# Butler

**A local macOS menu bar app and approval-gated control plane for computer-use agents.**

Speak or type a task. Butler operates your macOS apps, browser, workspace files, shell, and local MCP tools through one deterministic safety kernel.

[![Release v0.1.7](https://img.shields.io/badge/release-v0.1.7-38bdf8?style=flat-square)](https://github.com/Sarthib7/butler/releases/tag/v0.1.7)
[![macOS 14+ Apple Silicon](https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-a78bfa?style=flat-square)](#download-for-macos)
[![Node 24+](https://img.shields.io/badge/node-24%2B%20(bundled)-34d399?style=flat-square)](#build-and-package-from-source)
[![Zero Runtime Deps](https://img.shields.io/badge/runtime%20deps-0-60a5fa?style=flat-square)](#architecture)
[![License Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-94a3b8?style=flat-square)](LICENSE)

[Download](#download-for-macos) · [Screenshots](#screenshots) · [Demos](#demos) · [Architecture](#architecture) · [Safety Model](#safety-model) · [Brand](BRAND.md) · [CLI & API](#cli-and-http-control-plane)

</div>

---

<p align="center">
  <img src="docs/assets/butler-demo.gif" alt="Animated walkthrough of Butler on macOS: voice trigger, dual-ring cursor reticle clicking @e4 Releases, T3 digest-bound approval, and verified transcript completion" width="840" />
</p>
<p align="center"><sub>Voice trigger (<code>Fn</code>) -> kernel-gated <code>@e4</code> click with 120Hz cursor reticle -> T3 digest-bound approval -> hash-chained transcript verification.</sub></p>

## Download for macOS

`Butler.app` is self-contained. It bundles its own Node.js 24 runtime and the native `butler-ax` Swift Accessibility helper, so you do not need to install Node or Homebrew dependencies.

| Artifact | Platform | Size | Checksum |
|---|---|---:|---|
| [`Butler-0.1.7-macos.dmg`](https://github.com/Sarthib7/butler/releases/download/v0.1.7/Butler-0.1.7-macos.dmg) | macOS 14.0+ (Apple Silicon `arm64`) | 45.4 MB | [`SHA256SUMS.txt`](https://github.com/Sarthib7/butler/releases/download/v0.1.7/SHA256SUMS.txt) |

### Install in 60 seconds

1. Download [`Butler-0.1.7-macos.dmg`](https://github.com/Sarthib7/butler/releases/latest) from GitHub Releases.
2. Open the disk image and drag `Butler.app` into `Applications`.
3. Launch Butler. If macOS warns on first open (not yet Apple-notarized), right-click `Butler.app` and select Open, or run: 
```bash
xattr -dr com.apple.quarantine /Applications/Butler.app
```

4. Complete the Setup window:
   - Pick OpenAI, Anthropic, or Custom (DeepSeek, OpenRouter, Ollama, LM Studio, Lemonade, or any OpenAI-compatible `/v1` endpoint).
   - Paste your API key if the endpoint needs one. Butler stores keys in macOS Keychain and never writes raw keys to config files or logs.
   - Grant Accessibility, Microphone, and Speech Recognition permissions when prompted.

Verify your download checksum (optional):

```bash
shasum -a 256 Butler-0.1.7-macos.dmg
# Expected: 2c66a3c099c7abe6c576cbb016121015407631cde7511a581fe1fc2072b3ce06
```

## Screenshots

<p align="center">
  <img src="docs/assets/hud-states.png" alt="Butler Voice HUD in listening, executing, and T3 digest-bound approval states" width="760" />
</p>

<table>
  <tr>
    <td width="46%" valign="top">
      <img src="docs/assets/setup-window.png" alt="Butler dark glass Setup window with OpenAI, Anthropic, and Custom provider tabs and macOS permission status" />
      <p align="center"><sub><strong>Setup & Keychain</strong>: Choose OpenAI, Anthropic, or any Custom endpoint and verify macOS permissions in one screen.</sub></p>
    </td>
    <td width="54%" valign="top">
      <img src="docs/assets/diagnostics-window.png" alt="Butler Diagnostics window showing engine status, permissions, provider, runtime, and live daemon logs" />
      <p align="center"><sub><strong>Diagnostics & Live Logs</strong>: Inspect engine health, secret-scrubbed daemon and HUD logs, and recent tasks or copy a debug report.</sub></p>
    </td>
  </tr>
</table>

## Demos

### Demo 1: Zero-model instant voice commands

Tap `Fn` anywhere on macOS and speak a direct command:

```text
You (voice):    "Open Brave"
Butler HUD:     instant match -> kernel allow (T1) -> desktop.open_app("Brave")
Telemetry:      0 provider calls · 0 tokens · immediate execution
```

Supported instant commands include `open <app>`, `close window`, `new tab`, `new window`, `next tab`, `previous tab`, `scroll up/down/left/right`, and `press enter/escape/tab`. Every instant command still passes through the kernel approval gate.

### Demo 2: Multi-step desktop and browser task

Tap `Fn` or press `⌘K` from the menu bar (`Type a task…`):

```text
You:            "Open example.com in Butler's browser and summarize the page"
Step 1 (T2):    browser.navigate("https://example.com")  -> kernel gate (auto or approve)
Step 2 (T0):    browser.snapshot()                       -> returns @ref elements (untrusted taint)
Step 3:         Butler speaks the summary aloud (barge-in stops speech as soon as you talk)
```

While Butler runs, a GPU-animated screen-edge aura and 120Hz cursor reticle track each action. Press `Esc`, tap `Fn`, or click `Take over` at any point to stop the task immediately.

### Demo 3: T3 digest-bound approval and offline replay

Destructive shell commands, credential paths, and money-moving clicks (`Pay now`, `Delete`, `rm`) always pause at T3:

```bash
$ node dist/cli.js run "remove the old build cache folder"
[T3 approval required] bash.run: rm -rf ./build-cache
Digest: 9f4c2a1e84b7...
Type the first 8 characters of the digest to approve (or press Enter to deny): 9f4c2a1e
```

Every task writes a hash-chained JSONL transcript under `.butler/transcripts/`. Replay and verify any transcript offline:

```bash
$ node dist/cli.js replay .butler/transcripts/<task-id>.jsonl
```

If any line was edited, dropped, or reordered, replay fails closed.

## Architecture

```mermaid
flowchart LR
  Input["Voice (Fn) · Menu Bar (⌘K) · CLI · HTTP API"] --> Router{"Instant Matcher\n(0 tokens)"}
  Router -- "Direct command" --> Kernel
  Router -- "Complex task" --> LLM["Model Provider\n(OpenAI · Anthropic · Custom)"]
  LLM --> Kernel["Pure Approval Kernel\nstep(state, event)"]
  Kernel -- "T0 / T1" --> Exec["Tool Execution"]
  Kernel -- "T2 / T3" --> Gate["Digest-Bound Approval\n(HUD · CLI · REST)"]
  Gate -- "Approved" --> Exec
  Exec --> Drivers["macOS butler-ax · Chromium CDP · Files/Shell · stdio MCP"]
  Kernel --> Log["Hash-Chained JSONL Transcript\n(.butler/transcripts/)"]
```

### Low-latency design

- Zero-model instant commands skip the LLM provider for common app, tab, window, scroll, and key actions while keeping kernel enforcement.
- `butler-ax` caps macOS Accessibility traversal (`desktop.ui_tree`) at a 300ms deadline with per-call messaging timeouts so slow windows cannot stall a task.
- HUD edge aura, reticle pulse, and rotation run on Core Animation, cursor tracking runs at 120Hz, and pointer warps use 120ms ease-in-out motion.
- Local stdio MCP servers have tool descriptions capped and only top-matching tools are advertised to the model per task.
- Every task records exact token usage and per-step provider and tool durations.

## Safety model

Every action passes through one pure kernel function (`src/core/kernel.ts`):

```text
step(state, event) -> { state, effects }
```

No tool code runs unless the kernel emits `execute`.

| Tier | Meaning | Behavior |
|---|---|---|
| T0 | Read-only | Runs silently |
| T1 | Reversible | Runs and is announced |
| T2 | Hard to reverse or network-active | Waits for approval unless Auto-T2 mode is active |
| T3 | Money, credentials, or irreversible | Always waits for 8-character digest confirmation |
| Refused | Never allowed | Never runs |

Core rules:

- Digest-bound approvals: Approvals bind to the SHA-256 digest of the proposal ID, task scope, exact tool, arguments, tier, and target.
- Server-assigned channels: T2 accepts API or voice approval. T3 rejects API approval and requires typing the first 8 characters of the action digest.
- Target-aware risk and snapshot refs: Browser and UI risk come from the resolved role and label (`Pay now` is T3; `Save` is T2). Snapshot refs expire on navigation or mutation and fail closed.
- Taint tracking: Output from pages, files, shell commands, and apps is marked untrusted. Reusing untrusted text raises the action tier and blocks Auto-T2 shell execution.
- Secret and card refusal: Luhn-valid payment cards, API keys, tokens, passwords, and credential autocomplete fields are refused in tool arguments.
- Browser isolation and Spaces: Tasks default to isolated Chromium profiles under `.butler/browser-profiles/`. Opt-in Browser Spaces allow persistent logged-in profiles protected by live-process lockfiles. Request interception blocks unspecified, link-local, and multicast addresses across redirects and subresources with QUIC disabled.

## Built-in tools

| Category | Tools | Tiers |
|---|---|---:|
| Desktop (macOS `butler-ax` / Windows UIA) | `desktop.open_app`, `desktop.frontmost_app`, `desktop.ui_tree`, `desktop.focused_element`, `desktop.press_element`, `desktop.menu_bar`, `desktop.menu_click`, `desktop.type_text`, `desktop.key_press`, `desktop.mouse_position`, `desktop.mouse_move`, `desktop.mouse_click`, `desktop.mouse_drag`, `desktop.scroll`, `desktop.screenshot` | T0-T2 |
| Browser (Chromium CDP) | `browser.navigate`, `browser.snapshot`, `browser.click`, `browser.fill`, `browser.press`, `browser.screenshot`, `browser.evaluate` | T0-T3 |
| Workspace & shell | `fs.read`, `fs.list`, `fs.write`, `bash.run` | T0-T3 |
| Extensions | Local stdio MCP servers (kernel-gated, digest-bound) | Configured (T0-T3) |

Model-facing schemas replace each dot with two `_` characters (for example, `browser.snapshot` becomes `browser__snapshot`).

## CLI and HTTP control plane

You can run Butler headlessly from the terminal without the macOS app.

Requirements: Node.js 24+, macOS (or Windows for the UIA desktop backend), and Brave, Chrome, Edge, or Chromium for browser tools.

```bash
npm install
npm run build
node dist/cli.js doctor

export OPENAI_API_KEY="your-key" # or ANTHROPIC_API_KEY / DEEPSEEK_API_KEY
node dist/cli.js serve
```

The server binds to `127.0.0.1:4777` and prints a dashboard URL with the token in the URL fragment (`#token=...`). Query-string tokens are not accepted.

<details>
<summary>CLI commands, config file, and HTTP API reference</summary>

### CLI commands

```bash
node dist/cli.js run "create a file called hello.txt containing hello from Butler"
node dist/cli.js tools
node dist/cli.js replay .butler/transcripts/<file>.jsonl
```

### Configuration (`butler.config.json`)

Copy `butler.config.example.json` to `butler.config.json`. Always use `apiKeyEnv` (the environment variable name), never a raw API key:

```json
{
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "https://api.openai.com/v1",
    "model": "gpt-4.1",
    "apiKeyEnv": "OPENAI_API_KEY"
  }
}
```

### HTTP endpoints

All routes except `/health` require `Authorization: Bearer $BUTLER_TOKEN`:

- `GET /v1/tools` - List registered tool schemas and risk tiers
- `POST /v1/tasks` - Start a task (`{"prompt":"...","maxSteps":8}`)
- `GET /v1/tasks` - List tasks and step telemetry
- `POST /v1/tasks/<id>/stop` - Stop a task and cancel pending approvals
- `GET /v1/approvals` - List pending approvals
- `POST /v1/approvals/<digest>` - Approve or deny (`{"approve":true}` for T2; add `"confirmation":"<first-8-of-digest>"` for T3)
- `POST /v1/tools/call` - Invoke one tool directly through the kernel
- `GET /v1/transcripts/<id>` - Read a task transcript

</details>

## Build and package from source

```bash
# Build and run unit tests
npm run build
npm test

# Run real headless browser integration tests
BUTLER_BROWSER_TEST=1 npm test

# Build and package Butler.app + Butler-0.1.7-macos.dmg into dist-release/
./macos/ButlerHUD/package-release.sh
```

`package-release.sh` compiles TypeScript, compiles `macos/ButlerAX/butler-ax.swift`, builds `ButlerHUD` in release mode, bundles a standalone Node.js 24 binary, signs the bundle (ad-hoc by default, or set `CODESIGN_IDENTITY`), and writes `dist-release/Butler.app` and `dist-release/Butler-0.1.7-macos.dmg`.

## Repository layout

- `src/core/` - Pure approval kernel, canonical hashing, policy rules, transcript replay, workspace containment
- `src/runtime/` - Action runner, agent loop, instant command matcher, approval manager, task service
- `src/tools/` - Browser CDP controller, desktop drivers (macOS `butler-ax`, Windows UIA), files, shell, stdio MCP bridge
- `src/deciders/` - Pluggable System-1 decider interface (local heuristic and optional TypeSafe Jev adapter)
- `macos/ButlerHUD/` - SwiftUI menu bar app, dark glass Setup and Diagnostics, Keychain storage, voice HUD, GPU overlay
- `macos/ButlerAX/` - Native Swift macOS Accessibility helper (`@e1` refs, menus, native mouse, shortcuts)
- `windows/butler-uia.ps1` - Windows UI Automation and `SendInput` backend
- `docs/adr/` - Architecture decision records

## Current limits

- `Butler-0.1.7-macos.dmg` targets Apple Silicon (`arm64`) and is signed with Developer ID (`RVHT8L35VM`) so macOS permissions persist across updates.
- Workspace containment is a policy layer, not an OS sandbox.
- Shell classification is conservative and taint detection is heuristic.
- Browser network checks do not intercept WebSocket traffic and cannot prevent all DNS rebinding races.
- Authenticated SSE `/v1/events` streaming is in progress on a separate branch.

## License

Apache-2.0. See [LICENSE](LICENSE).
