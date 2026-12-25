# Butler architecture

Last updated: 2026-12-25 (power-source catalog + setup-console picker via #85 A1-A2 / PR #89, on top of the live-screen stream + Blood native layer from PRs #69-#74).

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

## Data and state

- Token: browser `sessionStorage`. Tasks and pending approvals: in-memory via `ButlerService` (`src/runtime/service.ts`).
- Transcripts: hash-chained NDJSON files on disk under the workspace, served read-only by `GET /v1/transcripts/:id`.

## Async and error boundaries

- Dashboard refresh is polling-based; provider calls use `AbortSignal.timeout(120_000)` combined with the task abort signal.
- `BadRequestError` and `InvalidBrowserSpaceError` map to HTTP 400; `BrowserSpaceInUseError` to 409; other errors to 500 (`src/server.ts:504`).

## Verification

- Build: `npm run build`. Tests: `npm test` (browser integration gated by `BUTLER_BROWSER_TEST=1`); live-stream suites in `test/stream.test.ts`, `test/server.test.ts`, `test/agent.test.ts`, `test/config.test.ts`.
- Dashboard markup tests: `test/server.test.ts:341` (setup console) and `test/server.test.ts:435` (power-source picker). Provider preset tests: `test/providers.test.ts`; catalog, probe and preset-attach tests: `test/power-sources.test.ts`.
- Security audit 2026-12-25: all 23 actionable tickets fixed via PRs #44-#47 (`audit.md`); CI workflow added in `.github/workflows/ci.yml`.
- Blood gate: `.github/workflows/blood.yml` (check/lint/test on ubuntu; dispatch-only macOS build + `test/butler-native-motion.swift` parity). Blood tests are pure (no CoreGraphics execution) so they run on Linux.