# ADR-0004: Bundled Local Inference vs Attach

- Date: 2026-12-24
- Status: Proposed
- Owner: architect

## Context

Butler needs a chat provider. Today that is config or env: a cloud endpoint, or any OpenAI-compatible URL. The macOS app already stores provider choices (Ollama, LM Studio, Lemonade, custom base URL) and injects `BUTLER_PROVIDER_*` env when it launches the daemon (`macos/ButlerHUD/Sources/ButlerHUD/DaemonManager.swift:181-185`, `AppSettings.swift:8-72`).

Two user stories came up while wiring the brand dashboard:

1. "I already run a local model server — attach Butler to it." Shipped with this change: loopback detection of Ollama / LM Studio / Nativ / mlx-vlm (`src/runtime/localProviders.ts`), daemon-level attach routes (`GET/POST /v1/provider`, `GET /v1/local-providers`), and a Local model panel in the dashboard.
2. "I have nothing running — just give me a local model from the Butler app." This needs a server inside the product. That is not built.

Observed constraints: the daemon refuses non-loopback binds without opt-in, task provider patches stay limited to `model`/`maxTokens`/`temperature`, and attach is restricted to loopback URLs. A 16 GB test Mac served Qwen3-4B-4bit comfortably; a full internal disk killed Nativ's server mid-load, so disk headroom is a real deployment concern.

## Options

| | A. Embed Python + mlx-vlm (Nativ-style) | B. Bundle a Swift MLX server (mlx-swift) | C. Stay attach-only (BYO server) |
| :--- | :--- | :--- | :--- |
| Effort | High: relocatable Python bundle, pinned deps, build pipeline (Nativ spent months on this) | High: Swift inference loop, tokenizer, sampling, tool-call parsing | Done |
| Bundle size | +200 MB or more over the current 43 MB DMG | Tens of MB (MLX Swift binaries) | None |
| Notarization / updates | Complex (embedded interpreter, code signing all site-packages) | Normal app signing | None |
| Duplication | Rebuilds Nativ inside Butler | Unique to Butler | Relies on third-party servers |
| Tool calling | mlx-vlm server already emits OpenAI tool calls | Must implement chat-template tool parsing | Server-dependent |

## Decision

Phase it.

1. **Now (this change): attach.** Detection + loopback-only attach + dashboard panel. Covers "already running a local model."
2. **Next: bundled Swift inference behind a toggle.** Option B. Ship one recommended small model (for example a 3 to 4 B 4-bit Qwen) downloadable on demand into Application Support, served by an in-process mlx-swift endpoint that speaks the same OpenAI shape, then auto-attach via the existing routes. Option A is rejected: it duplicates Nativ, multiplies the DMG, and complicates signing for no product gain.
3. **Keep the daemon server-agnostic.** No provider code assumes a bundled server; everything goes through `ProviderConfig.baseUrl`, so cloud, Nativ, Ollama, and the bundled server stay interchangeable.

## Consequences

- Small local models are weak at tool calling; the dashboard and docs must say plainly that computer-use quality depends on the chosen model.
- Model downloads need disk-space checks before start; a full internal volume must fail with a clear message, not a silent crash.
- The bundled server inherits the kernel's approval gates; inference location never changes what needs approval.
- Until phase 2 exists, "run a model locally" means "install Ollama, LM Studio, or Nativ, then attach."

## Verification

- Attach behavior is covered by `test/server.test.ts` (loopback rejection, raw-key rejection, snapshot update) and `test/localProviders.test.ts` (URL matrix, detection parsing).
- Live proof: daemon attached to a direct `mlx_vlm.server` on `127.0.0.1:8080` ran a dashboard task to completion on Qwen3-4B-4bit (2026-12-24).