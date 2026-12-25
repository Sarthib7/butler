# Butler architecture

Last updated: 2026-12-25 (Blood 0.2.0 — the Blood release; covers PRs #98-#135: no-defaults power sources, Anthropic /v1 fix, error standard with hints, setup-first gate with local detection, toggle voice conversation with barge-in and voice replies off by default, fixed-size notch island with dot oscilloscope, triangle cursor at 60% with gated pump and crash-safe restore, day-addressable logs with opt-in retention, fail-closed browser grounding, batched independent actions, Blood native input/capture layer).

Butler is a local coordination layer for computer-use agents. A loopback HTTP server exposes a browser dashboard and a JSON API. Every computer-use action passes through the kernel and binds approvals to an action digest.

## Server and dashboard

- `startButlerServer()` builds the HTTP server and refuses non-loopback binds unless `BUTLER_ALLOW_REMOTE=1` (`src/server.ts:255`).
- `GET /` serves the dashboard HTML unauthenticated; the token arrives via the URL fragment, never the query string (`src/server.ts:267`).
- `dashboardHtml()` returns a single embedded HTML string: the brand-styled, Cursor-style workspace (`src/server.ts:60`). It uses the landing design tokens (`--night:#05070a`, `--glass:#0c0d11`, `--cyan:#7aebff`, `--muted:#a4afb9`, `--rim:#ffffff26`; see `BRAND.md` and `docs/site.css`). Layout: setup-only console — Power source card (catalog preset rows: type badge, baseUrl, sample models, key state, per-row model input and Switch button; ARIA list + aria-live status), Model card (current provider, Detect local servers, per-server Attach), Authority card (autoT2 toggle, grants table, grant/revoke), and a read-only Tools list. Runtime interaction is voice-first via the macOS HUD and the CLI, not this page. The bowtie mark is inlined as SVG.
- Client state: the fragment token is copied to `sessionStorage["butler-token"]`; `authHeaders()` sends it as `Bearer`. The setup page loads once; no polling. There is no SSE/websocket endpoint.
- Approvals: T2 approves/declines by API; T3 requires a typed digest-prefix confirmation (`confirmation = digest.slice(0,8)`), rendered monospace. The server maps a valid prefix to the `key` channel and rejects T3 API approval (`src/server.ts:477`).

## Providers

- `ChatProvider` interface and `ProviderConfig` live in `src/providers/types.ts`.
- `OpenAiCompatibleProvider` posts to `{baseUrl}/chat/completions`, omits `authorization` when no `apiKeyEnv` is set, refuses redirects, and redacts echoed keys (`src/providers/openai.ts`).
- `AnthropicProvider` handles the Anthropic Messages shape (`src/providers/anthropic.ts`).
- `createProvider()` selects by `type` (`src/providers/index.ts:18`).
- Power-source catalog: `src/providers/catalog.ts` defines the closed preset set `POWER_SOURCES` (openai/anthropic/deepseek cloud; ollama/lmstudio/nativ local). An exact match against a preset baseUrl is the only remote HTTPS endpoint allowed without `BUTLER_ALLOW_REMOTE_PROVIDER` (`assertProviderBaseUrl`, `src/config.ts:41`; a trailing slash normalizes away, query/fragment/credentials/extra paths never match).
- `probePowerSource()` health-checks a preset with `GET {baseUrl}/models`, per-type auth headers (`authorization: Bearer` or `x-api-key` + `anthropic-version`), `redirect:"error"` so a key can never be replayed onto another host, and an abort timeout; non-2xx or a failed request throws `ProviderHealthError` (`src/providers/catalog.ts:150`).
- Preset attach: `ButlerService.attachProvider({presetId, model})` validates the preset and its key env, probes before mutating, and swaps the snapshot only on a healthy probe — a failed probe leaves the current provider untouched (rollback by probe-first, `src/runtime/service.ts:206`). A keyless preset never inherits the previous `apiKeyEnv`.
- Routes: `GET /v1/power-sources` returns `{sources, current}` where each source exposes `keyFound` as a boolean only, never key material (`src/server.ts:287`); `POST /v1/provider {presetId, model}` (alias `/v1/provider/attach`) rejects `presetId` mixed with `baseUrl`/`apiKeyEnv`, and maps `ProviderHealthError` to 502 `provider_unreachable` and validation `TypeError`s to 400 (`src/server.ts:292`).
- The dashboard's Power source card renders the catalog rows (key ready / needs ENV / local — no key), highlights the row matching `current.baseUrl`, and its Switch button posts `{presetId, model}`; errors render inline in rose and keep the previous current highlighted (`dashboardHtml()`, `src/server.ts:60`).
- `nativProvider` is a local preset: `openai-compatible`, `http://127.0.0.1:8080/v1`, no key (`src/providers/index.ts`). The preset supplies a base URL and a sample model id for the catalog only; no model is selected at runtime unless the user chooses one. Nativ serves an OpenAI-compatible API on that address.
- Local attach: `src/runtime/localProviders.ts` probes loopback OpenAI-compatible servers (Ollama 11434, LM Studio 1234, Nativ/mlx-vlm 8080) via `GET {baseUrl}/models`. `ButlerService.attachProvider()` (`src/runtime/service.ts:206`) switches the daemon provider to a loopback URL only, sets `openai-compatible`, and drops any inherited `apiKeyEnv` on endpoint change. Routes: `GET/POST /v1/provider`, `GET /v1/local-providers` (`src/server.ts`, behind the token gate). The dashboard's Local model card detects and attaches from the browser.
- `providerConfigFromEnv()` returns the Nativ preset when `BUTLER_PROVIDER=nativ`, honoring `BUTLER_PROVIDER_BASE_URL`, `BUTLER_MODEL`, and optional `BUTLER_PROVIDER_API_KEY_ENV`; with no explicit selection it returns an unconfigured provider (empty baseUrl and model), and `createProvider` and `startTask` then fail fast with `no_provider` / `no_model` (HTTP 409) instead of selecting a brand, while `/health` reports `providerConfigured` (`src/providers/index.ts`, `src/runtime/service.ts`, `src/server.ts`; see `docs/adr/0006-no-defaults.md`).
- Config merge accepts `baseUrl`/`model`/`apiKeyEnv` generically (`src/config.ts`). Example local config: `butler.config.nativ.json`. Setup docs: `README.md:112`; power-source picker docs: `README.md:106`.

## Live screen stream

- Opt-in per task: `POST /v1/tasks` accepts `live:true`; the service issues one T2 `screen.stream` approval before the first provider call. Decline runs the task without a stream (`src/runtime/service.ts`, `src/server.ts`).
- `ScreenStream` (`src/runtime/stream.ts`) spawns the capture binary (`BUTLER_STREAM_BIN` override), parses NDJSON frames `{t,hash,mediaType,data}`, keeps a 3-frame in-memory ring with O(1) `latest()`, and never writes frames to disk. Stop sends SIGTERM then SIGKILL at 2 s.
- The agent attaches the freshest frame within `policy.liveStream.maxAgeMs` before each provider call, flagged untrusted; `capImageParts` keeps the last 3 image parts (`src/runtime/agent.ts`).
- Transcript records `stream_start`/`stream_end`/`frame_ref` (hash + time only, never base64) via additive kernel `Event` types (`src/core/kernel.ts`).
- Capture binary contract: NDJSON over stdout, SHA-256 dedup, clean signal exit. Interim implementation is the Swift `stream` subcommand in `macos/ButlerAX/butler-ax.swift` (macOS 14+); the Blood `butler-capture` replaces it behind the same protocol (BL-06). Protocol documented in `src/runtime/stream.ts` header and the Swift block.

## Native layer (Blood migration)

- ADR-0005 stages the migration: native input/capture to Blood now; the TypeScript daemon stays the product until stage-2 gates (TLS, churn, parity) pass. Reference: `docs/research/blood.md`.
- `blood/butler-native` is a Blood binary with CoreGraphics/IOKit extern bindings and JSON stdin/stdout parity with `butler-ax` (move/click/type/keys/scroll/position/drag), min-jerk motion, `BUTLER_MOTION=0` instant path.
- `BUTLER_NATIVE` (absolute, existing, regular, executable) selects it at all six desktop spawn gates; invalid values fail closed to `butler-ax` with a one-time stderr warning (`src/tools/desktop.ts`).
- Toolchain pinned to 0.0.23; CI gate `.github/workflows/blood.yml` runs check/lint/test on ubuntu and a dispatch-only macOS build + motion parity (`test/butler-native-motion.swift`).
- Speed budgets (ADR-0005): action dispatch p50 4.1 ms via the native binary vs 84.4 ms JXA fallback; ring update ≤5 ms; kill ≤2.2 s.
- Windows is on hold (BL-15): `windows/` helpers stay C#/PowerShell and the daemon must not assume a Blood-only native path on Windows — Blood Windows support is still experimental (`docs/research/blood.md`).

## macOS app (HUD)

- Setup is the mandatory first gate: numbered Provider/Endpoint/Key/Model steps with per-step completion and a gate-driven Save hint, nothing preselected per `docs/adr/0006-no-defaults.md`. Required items are provider+key+model for cloud, provider+endpoint+model for loopback local, provider+endpoint+key+model for custom HTTPS (`macos/ButlerHUD/Sources/ButlerHUD/OnboardingWindow.swift`, `SetupLocalServers.swift`).
- Local detection uses `GET /v1/local-providers` and `/v1/power-sources` when the engine runs, else a fixed loopback probe; selecting a server fills provider/endpoint and offers models but never auto-selects, attaches, or starts.
- Model discovery authenticates per provider — Anthropic `x-api-key` plus `anthropic-version`, others `Bearer`, keyless local none — and normalizes an Anthropic base to `/v1` (`ModelDiscovery.swift`, `AppSettings.swift`).
- Voice: press Fn+Command (or the menu item) once to toggle a continuing conversation — speak, act, reply, then listening resumes automatically across turns; press again, Esc, stop, or an error ends it. The menu item reads "Stop listening" while active. Actuation is on the press transition with an auto-repeat guard. Barge-in: a new utterance during a running task stops it via the existing stop path (kernel stop event + shell/browser + provider abort) and starts the new command; the mic stays hot during work and is closed only while Butler speaks its TTS, so its own voice never self-triggers. Voice replies are OFF by default (speakReplies=false, VoiceSpeaker.enabled=false) — Butler acts and shows results in the pill rather than talking back; a toggle can re-enable voice (FnKeyMonitor.swift, HUDState.swift, VoiceSpeaker.swift, main.swift).
- The pill is a constant-width centered notch island with a compact dot scope and a one-line auto-scrolling transcript tail, with bounded expansion for approvals (`HUDViews.swift`).
- The cursor overlay draws a modern triangle at 60% scale (cursorScale 0.6, ~12×17) whose tip is the click point, pumps via a `CVDisplayLink` gated on visible-and-animating with an alpha-0 prewarm, hides the system cursor by re-asserting each tick, drain-restores on hide/Esc/error/task-end/shutdown/deinit/deactivate and on any hardware mouse move (synthetic posts do not reach the monitors, so any event means the user took the pointer), and drains unconditionally at launch to heal a hide leaked by a crashed predecessor (`CursorOverlay.swift`).
- Logs live in `~/Library/Logs/Butler` with live `hud.log`/`daemon.log` plus dated archives, dir `0700` / files `0600`, a per-file size cap, structural redaction of labeled sensitive fields and URLs with `scrubSecrets` as a second net, and retention defaulting to Keep forever — pruning only after an explicit finite choice, via a pure filename-date function that never deletes today's file or transcripts (`AppLogger.swift`).
- The client decodes the error envelope into typed errors with cause plus next step, scrubs and caps text, and uses 0.5s probes / 5s interactive / 3s poll timeouts with networking off the main actor (`ButlerClient.swift`).

## Blood native layer and agent loop

- The native input/capture layer is migrating to Blood (ADR-0005). `blood/butler-native` speaks the Swift butler-ax JSON protocol (move/click/type/keys/scroll/position/drag) with interpolated motion; `blood/butler-capture` emits NDJSON screen frames. The daemon routes per command and falls back to the Swift helper for commands Blood refuses (tree/focused/menus); `BUTLER_NATIVE`/`BUTLER_STREAM_BIN` select the binaries, the app bundles them under Resources/runtime/blood. CI runs blood check/lint/test on Linux (.github/workflows/blood.yml).
- The agent loop batches independent actions: one model response may carry multiple tool calls executed in order without a model round-trip between them (parallel_tool_calls + a system-prompt batching rule); each action keeps its own digest-bound approval, and stop halts the remaining batch (src/runtime/agent.ts, src/providers/openai.ts).

## Trust boundaries

- Loopback-only bind; dashboard token in the URL fragment; Bearer auth compared as raw latin1 bytes with `timingSafeEqual` and fails closed on a blank token (`resolveToken`, `authenticated` in `src/server.ts`).
- Approvals bind to the action digest; the approval channel is server-assigned, never client-asserted. T3 rejects API approval in the kernel. The setup dashboard does not render approvals; the HUD and CLI are the approval surfaces.
- No raw API keys in config or requests; `apiKeyEnv` names an environment variable only.
- Attach accepts loopback base URLs only; raw `apiKey` bodies are rejected; endpoint changes never inherit the previous key variable. Config-file remote baseUrls throw unless `BUTLER_ALLOW_REMOTE_PROVIDER=1` — catalog preset URLs are the sole reviewed exception to that gate; `apiKeyEnv` names must match `*_API_KEY` or `BUTLER_*` (`assertProviderBaseUrl`/`assertApiKeyEnvName` in `src/config.ts`).
- Providers refuse HTTP redirects so keys cannot leak to another host.
- Tool output from pages, files, and shell is untrusted data; taint handling stays in `src/runtime/actions.ts`.
- MCP stdio spawn requires absolute `command`/`cwd`, string args, and an env-name denylist; MCP schemas are sanitized (caps, `additionalProperties:false`) before exposure (`src/tools/mcp.ts`).
- The app-managed daemon receives token and API key as one JSON line on stdin, never in the spawn environment (`src/cli.ts`, `DaemonManager.swift`).
- Page-supplied labels/roles cannot lower tiers: camelCase compound money verbs grade T3, credential type/autocomplete outranks ARIA role, glob metacharacters are never T0, and control-file writes (`butler.config.json`, `.git/*`) are T3 (`src/core/kernel.ts`, `src/core/policy.ts`, `src/tools/browser.ts`, `src/tools/files.ts`).
- Browser grounding fails closed: before click/fill the tool re-probes the retained element for connectedness and unchanged role/label/kind within the SAME snapshot record; any detach, change, mismatch, or navigation throws a stale/re-target error (even a unique same-name match is a different object and is refused), so an auto-approved T1 action never acts under a stale or widened approval. fill re-checks isConnected after focus() and after the write (src/tools/browser.ts groundForAction).

## Data and state

- Token: browser `sessionStorage`. Tasks and pending approvals: in-memory via `ButlerService` (`src/runtime/service.ts`).
- Transcripts: hash-chained NDJSON files on disk under the workspace, served read-only by `GET /v1/transcripts/:id`.

## Async and error boundaries

- The setup dashboard loads once with no polling; provider calls use `AbortSignal.timeout(120_000)` combined with the task abort signal.
- Errors use the envelope `{error:{code,message,hint}}` from `sendError` (`src/server.ts:22`). `BadRequestError` and `InvalidBrowserSpaceError` map to 400, `BrowserSpaceInUseError` to 409, unconfigured provider/model to 409 with codes `no_provider` / `no_model`, and classified provider failures to 502 with codes `provider_auth` (401/403), `provider_endpoint` (404), `provider_rate_limited` (429), `provider_outage` (5xx), `provider_unreachable` (network/timeout) — see `src/providers/types.ts`.
- Locally knowable failures (`missing_key`, `invalid_base_url`, `no_provider`, `no_model`) fail before any network call.
- Other errors return a fixed generic 500 body; the server logs one bounded line with URLs and filesystem paths redacted and no stack trace, because the app captures engine stderr into the persisted `daemon.log` (`src/server.ts:553`).

## Verification

- Build: `npm run build`. Tests: `npm test` (browser integration gated by `BUTLER_BROWSER_TEST=1`); live-stream suites in `test/stream.test.ts`, `test/server.test.ts`, `test/agent.test.ts`, `test/config.test.ts`.
- Dashboard markup tests: `test/server.test.ts:341` (setup console) and `test/server.test.ts:435` (power-source picker). Provider preset tests: `test/providers.test.ts`; catalog, probe and preset-attach tests: `test/power-sources.test.ts`.
- Security audit 2026-12-25: all 23 actionable tickets fixed via PRs #44-#47 (`audit.md`); CI workflow added in `.github/workflows/ci.yml`.
- Blood gate: `.github/workflows/blood.yml` (check/lint/test on ubuntu; dispatch-only macOS build + `test/butler-native-motion.swift` parity). Blood tests are pure (no CoreGraphics execution) so they run on Linux.
- Swift check suites run via `swiftc` with all HUD sources; fifteen suites are listed in the `swift-checks` job of `.github/workflows/ci.yml`, which is `workflow_dispatch`-only because the account has no macOS runners, so they are verified locally on the merged state. Release packaging: `macos/ButlerHUD/build-app.sh` then `package-release.sh` (Developer ID signing, refuses ad-hoc); `scripts/run-butler.sh` starts from source with the user's exported keys, `scripts/smoke-blood.sh` smoke-tests the Blood binary and daemon and explains a port conflict with the installed app.