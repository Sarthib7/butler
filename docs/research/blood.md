# Blood language reference

Last updated: 2026-12-25. Sources: `/tmp/blood-src` (anomalyco/blood @ dev, toolchain v0.0.23), blood-lang.org, GitHub API. All `path:line` citations refer to the Blood repo unless noted. Butler context: candidate language for the native layer and (later) the daemon.

## Status and risk (read first)

- Pre-alpha: "zero back-compat before 1.0" is an invariant (`AGENTS.md:33`). 5 releases in 4 days (v0.0.19→0.0.23, 2026-12-22→25), ≈21 breaking items in 3 days (`releases/v0.0.22.md:21-36`, `releases/v0.0.23.md:21-29`). Pin the toolchain per project (`workspace.blood` `toolchain:`).
- Ownership checker admits some unsafe programs (`.github/SECURITY.md:28`); runtime traps `use_after_free`/`change_under_view` exist because checking is incomplete (`skills/blood/references/traps.md:67-70`); ownership rule 15 unimplemented (`docs/features/ownership-spec.md:153`).
- Crypto and TLS unaudited — "do not use them in production" (`.github/SECURITY.md:3,31`). x509-limbo: 21 false-accept + 1 false-reject xfails (`tools/tls-limbo/xfail.tsv`); BoGo not in CI; arm64/HW-accelerated constant-time paths untested (`pkg/tls/README.md:100-135`).
- Ecosystem: ~1,693 open issues, ~1,002 bugs; bus factor 1–3 (kitlangton 1,914 commits vs next 355); "not taking outside pull requests" (`README.md:240`). MIT, real org (Anomaly; thdxr, jlongster, simonklee contribute).
- Platforms: macOS 15+ arm64 first-class; Linux x86-64-v3/arm64; Windows experimental (`docs/targets.md:11`, `docs/windows-bootstrap.md:3-10`). Butler's `windows/` helpers have no Blood path today.
- Toolchain: `BLOOD_CPU=generic` drops SIMD and AES/SHA — never use it for capture/hash hot paths (`docs/blood-defaults.md:64-76`). CI install action supports macOS-arm64/Linux-x86_64 only (`.github/actions/setup-blood/action.yml:149-155`).

## Language core

- Ownership: params borrow by default; `mut`/`move` marked at signature AND call site (`docs/guide/ownership.md:12-17`). Views (`view T`, slices) carry no lifetime syntax — origins are inferred; refusals include `live_view`, `view_escapes` (`ownership.md:19-33`). `@derive(Copy)`, `linear struct` (consume-once), `Shared<T>` linear atomic-RC (`std/sync/shared.blood:120`), `Channel<T>`/`Sink<T>` linear MPMC (`std/sync/channel.blood:177-180`).
- Effects: `fn f() -> T needs { S } fails { E }`; roots wire services with `provide { L }`; `provide { std.sys.Host }` excludes `std.os.Libc` and `std.tasks.*` (`docs/guide/language.md:281`; bundle `std/sys/host.blood:1136`; Libc is a separate extern service `std/os.blood:266`).
- Concurrency is structured: `scope` joins on exit, `fork` returns linear `Task<T,E>`, `all` cancels siblings on failure, `race` cancels losers (`docs/guide/concurrency.md:11-18`). `Tasks.Deterministic` runs forks inline for reproducible tests (`std/tasks.blood:1936`).
- Errors: `?`, `??`, exhaustive `catch`; no panics — failures are traps (bounds, utf8 boundary, integer overflow checked in release) exiting 101 (`references/traps.md:55-66`).
- Store-backed: content-addressed check/test store in `~/.cache/blood` since v0.0.23; incremental `blood check` ~0.2 s on a 3.6 M-line repo; never commit stores (`docs/compiler-workflow.md:118-130`).

## Testing story (strong; maps onto Butler's needs)

- Unit + seeded property (`test "..." (seed: u64)` runs seeds 0–7, shrinks, `--fuzz`, `--replay` tokens) — `docs/guide/testing.md:6-39`, example `compiler/own/own_fuzz_tests.blood:463`.
- Model checking: `impl verify.Model` + `verify.spec(...).try_explore` (`apps/bgrep/parallel_tests.blood:318,1554`) — direct fit for re-validating Butler's kernel state machine + hash chain invariants.
- Their own crypto is vector-tested: wycheproof ~14,963 cases, pinned BLAKE3 vectors, BoGo suite (`tools/wycheproof/README.md:5-14`, `tools/tls-bogo/`).

## Apple platform reach (Butler native duties)

- C FFI today: `pub extern service S { fn f(...) = "c_symbol"; }`, slices→(ptr,len), `@ptr`, `@repr(C)` by-value structs (CGEventPost's CGPoint fits), frameworks via `macos: Link { frameworks: [...] }` (`docs/guide/ffi.md:9-14`; `pkg/ui/package.blood:25` links AppKit/Metal/CoreGraphics/CoreVideo/IOSurface). Gate: `ffi: Ffi { symbols: [...] }` + `allow_ffi: true` per dependency (`ffi.md:3`).
- ObjC interop: `@objc_class`/`@objc("sel:")` runtime messaging, linear `Retained<T>`/`Id<T>`, autorelease pools, `ClassBuilder` runtime subclassing for delegates (`pkg/objc/class_builder.blood:66-86`), blocks via `@objc_block` — sending blocks works; block-as-parameter needs a C shim (`docs/guide/ffi.md:18`). No Swift ABI interop.
- Verdicts: CGEvent + Accessibility (butler-ax) feasible today — pure C, ~30 functions to hand-bind, days not weeks. Overlay/menu-bar windows feasible — `pkg/ui` already opens NSPanel/sets window level via `.m` sidecars (`pkg/ui/mac/shell_mac.m:2439,2552`). SCStream via delegates: mechanically reachable but painful (unchecked IMPs, OnceBlock state) — 2–3× the Swift effort; still-frame `SCScreenshotManager` (single completion selector) avoids delegates entirely.
- `tools/blood-swift` emits Swift 6 SwiftPM wrappers from a Blood `@export` C ABI (`tools/README.md:12`) — escape hatch if any duty must stay Swift.

## Daemon-relevant std/pkg

- HTTP: real non-blocking server (poll reactor + io_uring variant), routing via `@derive(http.Api)`, streaming chunks, SSE hub (`pkg/http/server/sse_hub.blood`), loopback-default bind (`pkg/http/README.md:131`), bearer middleware + constant-time compare (`middleware.blood:72`, `std/crypto/ct.blood:24,44`). Caveat: a handler trap kills the whole server process (`pkg/http/README.md:171`).
- Process: `std.sys.Command{program,args,cwd,env,timeout}` + `spawn_io`→`IoChild` with incremental stdout reads, `abort`, `detach` (`std/sys/process/capture.blood:411-810`); `Process.kill` + watched signals (`signals.blood:65-87`).
- Media/hash/JSON: `pkg/image` JPEG encode (quality 1–100) + Lanczos resize (`pkg/image/jpeg.blood:3-10`); `std.crypto` SHA-256 HW-accelerated zero-alloc (`std/crypto/sha256.blood:4-8`); `@derive(std.Json)` with `deny_unknown_fields` strict mode (`std/json_derive_tests.blood:2955+`).
- Storage: `pkg/kv` WAL LSM, `pkg/bsqlite` pure-Blood SQLite implementation — transcript store covered.

## Butler performance notes

- Baseline `apple-m1`: SIMD + HW SHA/AES on the hash chain and JPEG path; arena/linear ownership means no GC pauses in the capture loop; reactor = one thread serving many connections; `blood profile --alloc --heap-live` for verification (`docs/guide/perf.md:7-18`).
- Expected wins vs today: butler-ax spawn-per-call Swift/JXA → resident Blood binary with direct CGEvent (no JXA process churn); screenshot PNG→path→base64 → in-process JPEG encode; 350 ms HUD poll → SSE hub push.
