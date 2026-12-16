# Butler

Butler is a local macOS menu bar app and computer-use control plane. Speak or type a task, and Butler operates your desktop apps, browser, files, shell, and local MCP tools through one deterministic approval kernel.

Every action passes through a pure kernel function before any tool code runs. Your API keys stay in macOS Keychain, transcripts stay on disk, and `Esc` stops any task immediately.

## Download for macOS

Requirements: Apple Silicon Mac (`arm64`), macOS 14.0 (Sonoma) or later.

1. Download `Butler-0.1.0-macos.dmg` from [GitHub Releases](https://github.com/Sarthib7/butler/releases/latest).
2. Open the disk image and drag `Butler.app` into `Applications`.
3. Launch Butler. Because v0.1.0 uses an ad-hoc signature (not notarized with Apple), macOS may warn on first launch. Right-click `Butler.app` and select Open, or run:

```bash
xattr -dr com.apple.quarantine /Applications/Butler.app
```

4. Complete the Setup window:
   - Choose a provider: OpenAI, Anthropic, DeepSeek, Ollama, or Custom (any OpenAI-compatible endpoint such as OpenRouter, LM Studio, or Lemonade).
   - Enter your API key if required. Butler saves it in macOS Keychain and never writes raw keys to config files or logs.
   - Grant Accessibility, Microphone, and Speech Recognition permissions when prompted.

`Butler.app` bundles its own Node.js 24 runtime and the native `butler-ax` Swift Accessibility helper. No separate runtime install is needed.

## Using the macOS app

Butler runs in your menu bar:

- Voice trigger: Tap `Fn` (or `Fn + Command` / `Fn + Control`) anywhere on macOS to start or stop talking. Butler uses on-device Apple Speech recognition and speaks replies aloud with barge-in support.
- Type a task: Open the menu bar icon and select `Type a task…` (`⌘K`).
- Live overlay: A GPU-animated screen-edge aura and 120Hz cursor reticle show what Butler is doing while it works.
- Take over / Stop: Press `Esc`, tap `Fn`, or click `Take over` at any time to stop the active task, cancel pending approvals, and abort running helpers.
- Setup & Diagnostics: Open `Setup & API Key…` (`⌘,`) to switch providers or models, and `Diagnostics & Logs…` (`⌘D`) to inspect secret-scrubbed HUD and daemon logs.

## Low-latency design

Butler minimizes end-to-end step latency without weakening safety checks:

- Zero-model instant commands: Direct commands such as `open <app>`, `close window`, `new tab`, `next tab`, `previous tab`, `scroll up/down/left/right`, and `press enter/escape/tab` bypass the LLM provider (0 tokens, 0 network round-trips) and still pass through the kernel.
- Bounded Accessibility reads: `butler-ax` enforces a 300ms traversal deadline (`desktop.ui_tree`) with per-call messaging timeouts so slow windows cannot stall a task.
- Native GPU HUD and cursor tracking: Edge aura, reticle pulse, and rotation run on Core Animation, cursor tracking runs at 120Hz, and pointer moves use 120ms smooth ease-in-out motion.
- Compact MCP tool routing: Local stdio MCP servers have descriptions capped and only top-matching tools are sent to the model per task.
- Exact telemetry: Every task records exact token usage and per-step provider and tool durations.

## Safety model

Every action passes through one pure kernel function:

```text
step(state, event) -> { state, effects }
```

No tool code runs unless the kernel emits `execute`.

| Tier | Meaning | Behavior |
|---|---|---|
| T0 | Read-only | Runs silently |
| T1 | Reversible | Runs and is announced |
| T2 | Hard to reverse or network-active | Waits for approval unless Auto-T2 mode is active |
| T3 | Money, credentials, or irreversible | Always waits for explicit confirmation |
| Refused | Never allowed | Never runs |

Key guarantees:

- Digest-bound approvals: Every approval binds to the SHA-256 digest of the proposal ID, task scope, exact tool, arguments, tier, and target.
- Server-assigned channels: T2 actions accept API or voice approval. T3 actions reject API approval and require typing the first 8 characters of the action digest.
- Target-aware browser and UI risk: Risk is computed from the resolved target role and label (for example, `Pay now` is T3 and `Save` is T2). Snapshot refs (`@e1`, browser refs) expire on navigation or mutation and fail closed.
- Taint tracking: Text read from pages, files, shell output, or apps is marked untrusted. Reusing it in later tool arguments raises the action tier and prevents Auto-T2 execution of untrusted shell commands.
- Secret and credential refusal: Payment card numbers (Luhn-checked), passwords, API keys, tokens, and credential autocomplete fields are refused in tool arguments.
- Protected runtime state: Deletion commands and credential paths (`.ssh`, `.aws`, keychains, browser stores) are always T3. `fs.write` refuses `.butler` paths outright.
- Hash-chained transcripts: Every task writes a local JSONL transcript under `.butler/transcripts/`. Run `node dist/cli.js replay <file>` to verify the hash chain and replay the kernel offline.

## Built-in tools

| Category | Tools | Tiers |
|---|---|---:|
| Desktop (macOS `butler-ax` / Windows UIA) | `desktop.open_app`, `desktop.frontmost_app`, `desktop.ui_tree`, `desktop.focused_element`, `desktop.press_element`, `desktop.menu_bar`, `desktop.menu_click`, `desktop.type_text`, `desktop.key_press`, `desktop.mouse_position`, `desktop.mouse_move`, `desktop.mouse_click`, `desktop.mouse_drag`, `desktop.scroll`, `desktop.screenshot` | T0-T2 |
| Browser (Chromium CDP) | `browser.navigate`, `browser.snapshot`, `browser.click`, `browser.fill`, `browser.press`, `browser.screenshot`, `browser.evaluate` | T0-T3 |
| Workspace & shell | `fs.read`, `fs.list`, `fs.write`, `bash.run` | T0-T3 |
| Extensions | Local stdio MCP servers (kernel-gated, digest-bound) | Configured (T0-T3) |

Model-facing tool schemas replace each dot with two `_` characters (for example, `browser.snapshot` becomes `browser__snapshot`).

## Browser isolation and Spaces

- By default, each task runs in a dedicated Chromium-family profile under `.butler/browser-profiles/` so it never touches your everyday logged-in profile.
- Opt-in Browser Spaces allow a persistent logged-in profile per named Space, protected by live-process lockfiles so two tasks cannot share one mutable profile at the same time.
- Request interception blocks unspecified, link-local, and multicast addresses across redirects and subresources, with QUIC disabled and per-request DNS checks.
- DevTools websocket URLs are read from browser stderr rather than workspace files.

## CLI and HTTP control plane

You can also run Butler directly from the terminal without the macOS app.

Requirements: Node.js 24 or newer, macOS (or Windows for the UIA desktop backend), and Brave, Chrome, Edge, or Chromium for browser tools.

```bash
npm install
npm run build
node dist/cli.js doctor
```

Start the local loopback server (`127.0.0.1:4777`):

```bash
export OPENAI_API_KEY="your-key" # or DEEPSEEK_API_KEY / ANTHROPIC_API_KEY
node dist/cli.js serve
```

The command prints a dashboard URL with the bearer token in the URL fragment (`#token=...`). Query-string tokens are not accepted.

Run a single task, list tools, or verify a transcript:

```bash
node dist/cli.js run "create a file called hello.txt containing hello from Butler"
node dist/cli.js tools
node dist/cli.js replay .butler/transcripts/<file>.jsonl
```

### Configuration (`butler.config.json`)

Copy `butler.config.example.json` to `butler.config.json`:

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

`apiKeyEnv` names an environment variable. Never put raw API keys in `butler.config.json`, task requests, or transcripts.

### HTTP API

All routes except `/health` require `Authorization: Bearer $BUTLER_TOKEN`:

- `GET /v1/tools` - List registered tool schemas and risk tiers
- `POST /v1/tasks` - Start a task (`{"prompt":"...","maxSteps":8}`)
- `GET /v1/tasks` - List tasks and telemetry
- `POST /v1/tasks/<id>/stop` - Stop a task and cancel pending approvals
- `GET /v1/approvals` - List pending approvals
- `POST /v1/approvals/<digest>` - Approve or deny (`{"approve":true}` for T2; add `"confirmation":"<first-8-of-digest>"` for T3)
- `POST /v1/tools/call` - Invoke one tool directly through the kernel
- `GET /v1/transcripts/<id>` - Read a task transcript

## Build and package from source

Run the test suite:

```bash
npm run build
npm test
```

Run real headless browser integration tests:

```bash
BUTLER_BROWSER_TEST=1 npm test
```

Build the installable macOS `.app` and `.dmg` (`dist-release/Butler-0.1.0-macos.dmg`):

```bash
./macos/ButlerHUD/package-release.sh
```

`package-release.sh` compiles TypeScript, compiles `macos/ButlerAX/butler-ax.swift`, builds `ButlerHUD` in release mode, bundles a standalone Node.js 24 binary, signs the bundle (ad-hoc by default, or set `CODESIGN_IDENTITY`), and writes `dist-release/Butler.app` and `dist-release/Butler-0.1.0-macos.dmg`.

## Architecture and docs

- `src/core/` - Pure approval kernel, canonical hashing, policy rules, transcript replay, workspace containment
- `src/runtime/` - Action runner, agent loop, instant command matcher, approval manager, task service
- `src/tools/` - Browser CDP controller, desktop drivers (macOS `butler-ax`, Windows UIA), files, shell, stdio MCP bridge
- `src/deciders/` - Pluggable System-1 decider interface (local heuristic and optional TypeSafe Jev adapter)
- `macos/ButlerHUD/` - SwiftUI menu bar app, onboarding, Keychain storage, diagnostics, voice HUD, GPU overlay
- `macos/ButlerAX/` - Native Swift macOS Accessibility helper (`@e1` refs, menus, native mouse, shortcuts)
- `windows/butler-uia.ps1` - Windows UI Automation and `SendInput` backend
- `docs/adr/` - Architecture decision records

## Current limits

- `Butler-0.1.0-macos.dmg` is built for Apple Silicon (`arm64`) and is ad-hoc signed rather than Apple-notarized.
- Workspace containment is a policy layer, not an OS sandbox.
- Shell classification is conservative and taint detection is heuristic.
- Browser network checks do not intercept WebSocket traffic and cannot prevent all DNS rebinding races.
- Authenticated SSE `/v1/events` streaming is still in progress on a separate branch.

## License

Apache-2.0. See [LICENSE](LICENSE).
