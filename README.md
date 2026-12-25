<div align="center">

<img src="docs/assets/butler-icon.png" alt="Butler app icon" width="96" />

# Butler

**Talk to your Mac. Butler can talk back.**

Butler is a free, open-source alternative to [OpenAI Skydive](https://openai.com/index/meet-skydive/). Press **Fn + Command**, ask for what you need, and watch Butler work in apps like Notes, Finder, and Mail.

**We recommend running the AI on your own Mac.** That way, an online AI service doesn’t need to see your train ticket to tell you when to leave.

[![Release v0.1.7](https://img.shields.io/badge/release-v0.1.7-38bdf8?style=flat-square)](https://github.com/Sarthib7/butler/releases/tag/v0.1.7)
[![macOS 14+ Apple Silicon](https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-a78bfa?style=flat-square)](#download-for-macos)
[![Node 24+](https://img.shields.io/badge/node-24%2B%20(bundled)-34d399?style=flat-square)](#build-and-package-from-source)
[![Zero Runtime Deps](https://img.shields.io/badge/runtime%20deps-0-60a5fa?style=flat-square)](#architecture)
[![License Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-94a3b8?style=flat-square)](LICENSE)

[Website](https://butler.ironvale.llc) · [Download for Mac](#download-for-macos) · [Run AI locally](#run-ai-on-your-mac) · [Everyday examples](#demos) · [Screenshots](#screenshots) · [Architecture](#architecture) · [Safety Model](#safety-model) · [Brand](BRAND.md) · [CLI & API](#cli-and-http-control-plane)

</div>

## Demos

### “What time is my train to York?”

[Listen to the nine-second conversation](docs/assets/train.mp3) · Synthetic voices for illustration. Butler uses your Mac’s system voice.

> **You:** What time is my train to York?<br>
> **Butler:** Your train leaves at nine fifteen.<br>
> **You:** And where am I sitting?<br>
> **Butler:** Coach B, seat eighteen A.

To try this with your own ticket, open it first. Click Butler’s bow tie in the menu bar and turn on **Speak replies aloud**. Press **Fn + Command** to ask a question. Wait for Butler to finish speaking, then ask a follow-up. Press **Esc** to stop listening.

These **simulations** use sample data and skip some steps, including some approval prompts. Results depend on your model, apps, and permissions.

### “We’re making tacos for four. Make a shopping list.”

Dinner is in an hour and you’re heading out the door. Butler makes a checklist in Notes with quantities for four people, so you can check off each item as you shop.

<p align="center">
  <img src="docs/assets/groceries.gif" alt="Simulation: Butler adds tortillas, black beans, avocados, salsa and limes to a shopping list in Notes." width="800" />
</p>

### “Find my ticket to York in Downloads.”

You remember the destination, but not the filename. Butler looks through Downloads in Finder and opens the ticket so you can check your departure time and seat.

<p align="center">
  <img src="docs/assets/ticket.gif" alt="Simulation: Butler selects the York train ticket among several PDFs and opens a preview showing the 9:15 train, coach B, seat 18A." width="800" />
</p>

**Try it:** Replace “ticket to York” with a file you know is there, like “the menu for Saturday’s dinner.”

### “Reply to Maya that 7 works. Don’t send it.”

With Maya’s invitation open in Mail, ask Butler to write a reply. In this example you approve the words Butler will type. The message stays in Drafts for you to review and send yourself.

<p align="center">
  <img src="docs/assets/reply.gif" alt="Simulation: Butler asks permission to type ‘Seven works for me. See you then!’ into a Mail reply and leaves it unsent." width="800" />
</p>

**Want to start smaller?** After setup, press **Fn + Command** (or **Fn + Control**) and say **“Open Notes.”** Prefer to type? Click the bow tie in your menu bar and choose **Type a task…**

## Download for macOS

You’ll need a Mac with Apple silicon running macOS 14 or later. There’s no need to install developer tools. For multi-step requests, connect a local AI model or an online provider. Online providers may charge for usage.

| Artifact | Platform | Size | Checksum |
|---|---|---:|---|
| [`Butler-0.2.0-macos.dmg`](https://github.com/Sarthib7/butler/releases/download/v0.2.0/Butler-0.2.0-macos.dmg) | macOS 14.0+ (Apple Silicon `arm64`) | 43.5 MB | [`SHA256SUMS.txt`](https://github.com/Sarthib7/butler/releases/download/v0.2.0/SHA256SUMS.txt) |

### Set up Butler

1. Download [`Butler-0.2.0-macos.dmg`](https://github.com/Sarthib7/butler/releases/download/v0.2.0/Butler-0.2.0-macos.dmg) from GitHub Releases. Newer builds appear on the [releases page](https://github.com/Sarthib7/butler/releases).
2. Open the disk image and drag `Butler.app` into `Applications`.
3. Open Butler. This release is **not notarized by Apple**. If macOS shows a warning, verify the download and its source before proceeding.
4. [Run AI on your Mac](#run-ai-on-your-mac) (recommended), or choose an online provider like OpenAI or Anthropic in Setup. Butler stores provider keys in macOS Keychain.
5. Allow Accessibility so Butler can interact with apps. For voice commands, allow Microphone and Speech Recognition when prompted.

Verify your download checksum (optional):

```bash
shasum -a 256 Butler-0.2.0-macos.dmg
# Expected: 304e5782698680aac9b982a3bf05f30661cda8c9c5b91289f5f882b3f40d27c4
```

## Run AI on your Mac

Local AI means your Mac processes requests instead of sending them to an online AI service. You choose the model and where it runs. A fully local model doesn’t need a cloud AI account.

1. Install **one** of the apps below. Download a model that supports tool use (the ability to take actions) and fits your Mac’s memory. Choose a downloaded model, not a cloud option.
2. Start its local server. Leave it running while using Butler.
3. In **Butler v0.1.7**, choose **Custom** in Setup. Replace the existing **Endpoint URL** with the matching local address below. Enter the exact **Model ID** shown by your app. Leave the key empty if your local server doesn’t require one.
4. Choose **Save & Start Butler**. Try “Open Notes,” then “Make a shopping list for tacos.” Review any approval prompts before continuing.

| App | Default local address |
|---|---|
| [Ollama](https://ollama.com/) | `http://localhost:11434/v1` |
| [LM Studio](https://lmstudio.ai/) | `http://localhost:1234/v1` |
| [Lemonade](https://lemonade-server.ai/) | `http://localhost:13305/v1` |

**Building from this source?** Setup offers the three providers by name. Choose yours, click **Refresh models**, and select your downloaded model. You can also start speaking from the menu bar with **Talk to Butler**. These changes aren’t in the v0.1.7 download.

### Power sources

Butler is model-agnostic: run it on your own cloud keys or on a local model server. The setup console lists every built-in power source — OpenAI (`OPENAI_API_KEY`), Anthropic (`ANTHROPIC_API_KEY`), and DeepSeek (`DEEPSEEK_API_KEY`) in the cloud, plus Ollama, LM Studio, and Nativ on loopback. Each row shows whether the key's environment variable is set; type a model id and click **Switch**. Butler health-probes the endpoint first and only switches when it responds, so a dead endpoint never replaces your current provider. Keys stay in the environment: config, API, and dashboard only ever handle the variable *name* (`apiKeyEnv`), never the key itself. Local servers you already run are detected by the **Model** card below the picker.

The picker switches the *running* daemon; what Butler boots with comes from `butler.config.json` or the environment — `BUTLER_PROVIDER=nativ` (with optional `BUTLER_PROVIDER_BASE_URL`, `BUTLER_MODEL`, `BUTLER_PROVIDER_API_KEY_ENV`) selects the starting power source at launch.

### Run locally with Nativ

Start the [Nativ](https://runnativ.ai) server, which serves an OpenAI-compatible API at `http://127.0.0.1:8080/v1`. Then run this from the repo:

```bash
BUTLER_PROVIDER=nativ node dist/cli.js serve
```

You can also copy `butler.config.nativ.json` to `butler.config.json`. If the Nativ server has an API key, name the environment variable holding it via `BUTLER_PROVIDER_API_KEY_ENV` or `apiKeyEnv` — never write the key into the config. Tool calling depends on the local model loaded in Nativ.

### Privacy and task history

- **Your AI:** A local address alone doesn’t guarantee local processing. Check that the server runs your model on this Mac and doesn’t forward requests. If you choose an online provider, it receives instructions and relevant results, which may include private content. Its retention policy applies.
- **Your voice:** Apple Speech uses on-device recognition when available. Otherwise it may use Apple’s servers. In the source build, turn on **Only recognize speech on this Mac** under Setup → Voice to block that fallback for future listening sessions. If local recognition is unavailable, type instead. In v0.1.7, use **Type a task…** to avoid speech processing.
- **Your history:** Butler saves task records locally until you remove them. They can include filenames, text, and action details. In Finder, press **Shift + Command + G** and paste `~/Library/Application Support/Butler/workspace/.butler/transcripts/`. Quit Butler before removing records. Deleting a record also removes your ability to replay it.
- **Other copies:** Diagnostic logs live in `~/Library/Logs/Butler/`. Version 0.1.7 can log recognized speech there. This source build no longer writes partial or final speech text to the recognition log. Existing logs are unchanged. Websites, synced apps, backups, and connected services may keep their own copies.

**Stay in control:** Butler can make mistakes. It asks before higher-risk actions by default, and its highest-risk actions require typed confirmation. Check the action and destination. Press **Esc** to stop a task, not to undo work it already completed.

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

## Blood native layer

Butler is migrating its native input and screen-capture layer to [Blood](https://blood-lang.org), a memory-safe systems language. The TypeScript daemon stays the product for now; Blood replaces the per-action helper binaries first (ADR-0005). The daemon and the Swift HUD are unchanged until later migration gates pass.

- `blood/butler-native` speaks the same JSON protocol as the Swift `butler-ax` helper (move, click, type, keys, scroll, position, drag) with interpolated cursor motion.
- Select it with `BUTLER_NATIVE=/absolute/path/to/butler-native`. An invalid value falls back to `butler-ax` and logs one warning. Build it with `blood build` inside `blood/butler-native` (toolchain pinned to 0.0.23).
- Live screen streaming (`live:true` on a task) uses a capture binary that emits NDJSON frames; a Blood `butler-capture` is replacing the interim Swift implementation behind the same protocol.
- CI runs `blood check`, `blood lint`, and `blood test` on Linux (`.github/workflows/blood.yml`). The tests are pure, so they need no macOS graphics access.

This is an in-progress migration, not a released feature. See `docs/research/blood.md` and `docs/adr/0005-blood-migration.md`.

## Under the hood

<details>
<summary>Developer examples: instant commands, browser actions, and approvals</summary>

### Instant voice commands

```text
You:         "Open Notes"
Butler:      desktop.open_app("Notes") → kernel check (T1) → open Notes
Model calls: 0
```

Supported instant commands include `open <app>`, `close window`, `new tab`, `new window`, `next tab`, `previous tab`, `scroll up/down/left/right`, and `press enter/escape/tab`. Every instant command still passes through the kernel approval gate.

### Browser task

Ask Butler to open a webpage and summarize it. `browser.navigate` loads the URL, then `browser.snapshot` reads the page and returns short-lived element references. Butler treats the page as untrusted input and shows its answer in the HUD. Spoken replies are optional.

<p align="center">
  <img src="docs/assets/butler-demo.gif" alt="Earlier illustrated walkthrough of a browser action, a typed approval, and transcript verification." width="800" />
</p>

### T3 digest-bound approval and offline replay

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

</details>

## Architecture

```mermaid
flowchart LR
  Input["Voice (Fn + Command) · Menu Bar (⌘K) · CLI · HTTP API"] --> Router{"Instant Matcher\n(0 tokens)"}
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
- The HUD edge glow and pointer use Core Animation. The cursor label shows the current action and changes color for approvals.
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
- `GET /v1/power-sources` - List the built-in power-source catalog with per-preset key presence (boolean only) and the current provider
- `POST /v1/provider` - Attach a provider (`{"presetId":"anthropic","model":"..."}` for catalog presets, or `{"baseUrl":"http://127.0.0.1:..."}` for loopback); preset attaches are health-probed and return 502 `provider_unreachable` on failure
- `GET /v1/transcripts/<id>` - Read a task transcript

</details>

## Build and package from source

```bash
# Build and run unit tests
npm run build
npm test

# Run real headless browser integration tests
BUTLER_BROWSER_TEST=1 npm test

# Build and package Butler.app + Butler-0.2.0-macos.dmg into dist-release/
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
- `blood/` - Blood native binaries (`butler-native` input helper; `butler-capture` in progress), pinned toolchain, protocol parity with `butler-ax`
- `windows/butler-uia.ps1` - Windows UI Automation and `SendInput` backend
- `docs/index.html` - Static landing page. Live at [butler.ironvale.llc](https://butler.ironvale.llc); deploy with `cf deploy .` from `docs/`. Open directly or preview with `python3 -m http.server 8417 --bind 127.0.0.1 --directory docs`. The three demo videos are simulations and never connect to the daemon.
- `docs/adr/` - Architecture decision records

## Current limits

- `Butler-0.1.7-macos.dmg` targets Apple Silicon (`arm64`) and is signed with Developer ID (`RVHT8L35VM`) so macOS permissions persist across updates.
- Workspace containment is a policy layer, not an OS sandbox.
- Shell classification is conservative and taint detection is heuristic.
- Browser network checks do not intercept WebSocket traffic and cannot prevent all DNS rebinding races.
- Authenticated SSE `/v1/events` streaming is in progress on a separate branch.

## License

Apache-2.0. See [LICENSE](LICENSE).
