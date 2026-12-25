# ADR-0005: Migrate Butler's native layer to Blood; stage the daemon

Date: 2026-12-25. Deciders: sarthi (directive: "migrate everything to Blood"), evidence from four source-study lanes (see `docs/research/blood.md`).

## Decision

Migrate in three stages, each gated on evidence, not calendar:

1. **Native layer → Blood now.** Replace `butler-ax` (CGEvent input, Accessibility, motion) with a resident Blood binary using C FFI (`docs/research/blood.md` §Apple platform reach). Add `butler-capture` in Blood: still-frame `SCScreenshotManager` at 1–2 fps (completion-handler selector, no SCStream delegates), JPEG encode + SHA-256 dedup in-process. Keep the NDJSON child protocol the daemon already speaks.
2. **Daemon → Blood as a shadow spike.** Build the same REST surface on `pkg/http` (SSE hub, bearer middleware, loopback default) behind a feature flag; port the kernel as a `verify.Model` state machine and run the existing 168-test corpus against both daemons. Cut over only when all gates below pass.
3. **HUD → Blood last, or stay Swift.** `pkg/ui` proves NSPanel overlays today; menu-bar/status + voice (Speech) need ObjC delegate shims. Decide after stage 2, using `tools/blood-swift` as the escape hatch.

## Gates for daemon cutover (stage 2 → product)

- Toolchain: Blood pins a release with a back-compat policy change (any 0.x→0.y without ~21 breaking items/3 days) OR the project accepts a pinned-toolchain freeze with quarterly upgrades.
- TLS (decided 2026-12-25, BL-09/#61): local-first. The Blood daemon targets loopback providers (Ollama, LM Studio, Nativ/mlx-vlm) over plain HTTP — no TLS exposure. Cloud-provider support stays on the TypeScript daemon until `pkg/tls` is audited or the x509-limbo false-accepts close; a local TLS terminator is the fallback option if cloud-on-Blood becomes urgent.
- Server resilience: handler-trap-kills-process mitigated (supervisor restart with transcript resume — the hash chain already supports replay).
- Parity: full TS suite green against the Blood daemon; tap-compare harness on recorded transcripts.

## Why not "everything now"

- Ownership checker admits some unsafe programs (`.github/SECURITY.md:28`); Butler's daemon holds API keys and bearer tokens — the blast radius of a checker gap is a secret leak, not a crash.
- TLS/crypto explicitly "not for production" upstream (`.github/SECURITY.md:3,31`); the daemon is the only component that needs them.
- The native layer is the compute-bound, process-churn-heavy part — exactly where Blood wins today (resident binary, SIMD + HW SHA at `apple-m1` baseline, arena ownership, no JXA spawn per click).

## Speed budgets (user directive 2026-12-25: reasoning-backed speed)

Language choice serves latency, not identity. Budgets, measured at each stage exit:

| Path | Budget | Mechanism |
|---|---|---|
| Screen → daemon memory | ≤500 ms | resident capture loop, NDJSON push, no fs round-trips |
| Daemon → model-visible frame | ≤1 ms | O(1) hot-ring `latest()`, in-memory base64, dedup skip |
| Model step tokens | ≤1.2k/frame | JPEG ≤1280w q70, ≤3-frame window, unchanged-frame skip |
| Action dispatch (stage 1) | ≤10 ms | resident Blood binary, direct CGEvent FFI — replaces ~100-300 ms spawn-per-action |
| UI reaction (S5) | ≤100 ms | SSE push replaces 350 ms polling |

Ordering consequence: the daemon-side live-screen slice (language-agnostic NDJSON consumer) ships first with a Swift interim capture binary; Blood stage 1 then replaces the binary for the action-latency win without touching the daemon.

## Consequences

- Butler ships zero-dep TS daemon + Blood native binaries (macOS 15+ arm64); Windows helpers stay C#/PowerShell until Blood Windows exits experimental.
- CI: `.github/actions/setup-blood` (macOS-arm64) + pinned `toolchain:` in `workspace.blood`; `BLOOD_CPU=generic` banned in this repo.
- The killed Swift LiveStream lane's NDJSON frame protocol survives as the contract between daemon and `butler-capture`; its Swift stream mode is superseded.
- Every Blood component keeps a same-ABI fallback (Swift or TS spawn) until its stage gate passes, so the product never blocks on language churn.

## Verification

- Stage 1 exit: butler-ax parity suite (existing `test/butler-ax-motion.swift` + AX checks green against the Blood binary); capture benchmark: p50 frame latency and CPU vs Swift reference.
- Stage 2 exit: tap-compare Blood vs TS daemon over recorded transcripts + full suite; soak 1 h with SSE fan-out.
- Reference doc `docs/research/blood.md` re-verified against the pinned toolchain each upgrade.
- Decision log: 2026-12-25 stage 1 merged (#69-#83, issues #53-#60, #76); BL-09 resolved local-first; stage 2 held pending user test of feat/blood-native.
