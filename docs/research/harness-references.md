# Harness architecture references: pi and opencode-rune

Last updated: 2026-12-25. Two reference harnesses studied for Butler's power-source layer (#85) and Blood stage 2 (ADR-0005). Sources: github.com/earendil-works/pi, github.com/anomalyco/opencode-rune (both read 2026-12-25). Claims cite repo-relative paths in those repos.

## pi (earendil-works) — provider and session wiring

- Provider = one object owning its model catalog, auth, and stream behavior; a `Models` collection routes to the owning provider (`packages/ai/README.md`). Auth flavors: env API key, custom (ambient AWS/ADC), lazy OAuth (`.pi/skills/add-llm-provider.md`).
- Credential precedence: CLI flag > stored `auth.json` > models.json > env/ambient (`packages/coding-agent/docs/models.md`). Stored creds behind a 4-method `CredentialStore` (read/list/modify/delete); OAuth refresh runs inside a serialized `modify` so concurrent processes cannot double-rotate (`packages/ai/README.md`).
- Runtime model swap without restart: RPC `set_model`, `/model` picker, cross-provider handoff; context is plain serializable JSON replayable on any provider.
- Sessions: append-only JSONL tree (id/parentId) with typed entries (message, model_change, compaction, context_edit); resume replays leaf-to-root (`docs/session-format.md`).
- Tools: `{name, description, parameters: JSON Schema, execute}`; NO built-in permission system — approvals are user-space extensions (root README).
- UI: same core, four façades (in-process SDK, stdin/stdout JSONL RPC, print mode, TUI); no HTTP server (`docs/rpc.md`).

**Butler copies:** provider-as-swappable-object (matches `attachProvider`); serialized credential-store modify for phase-B OAuth refresh; replayable session entries. **Butler avoids:** in-process extension loading with full OS privileges; `!command` key resolution (arbitrary exec from config); permission-by-absence; per-provider env-var sprawl (Butler's single `apiKeyEnv` is stricter).

## opencode-rune (anomalyco — Blood's authors) — client/server architecture

- Premise: a Rust rewrite of the OpenCode **desktop client**; the agent/provider engine stays in the TypeScript server. No Blood code in the repo (verified over the full tree). The authors keeping providers server-side in TS corroborates ADR-0005's staged boundary.
- Layers: plugins (hot-reloaded JS) → 34 leaf feature crates (zero cross-deps, `&mut dyn Host` boundaries) → kernel crates → apps. Downward-only deps enforced at commit (`scripts/arch-check.sh`, ARCHITECTURE.md §4).
- Daemon discovery: `opencode serve --service` writes `<state>/opencode/service.json {url,password}`; client discovers it, bearer auth, header-only (`local_service.rs`). REST on worker threads + one SSE `/api/event` + WS tunnels; default loopback `127.0.0.1:4096`.
- Event fan-out: `EventHub` (`client/hub.rs`) — single stream, N subscribers, delta coalescing, batch wakers, drop closes socket. Capability negotiation via `X-OpenCode-Capabilities` header.
- Permission replies as an explicit state machine: `Reply{Idle,Responding,Replied}` × `Event{Decide,Succeeded,Failed,TimedOut}` → `Effects{Send,Abort,Toast}`, attempt-fenced, 15 s timeout (`features/timeline-extras/src/permission/reply.rs`). Repo rule: every mode-having behavior is `enum State + step(&mut State, Event) -> Effects`.
- Storage: write-behind SQLite (2 s state / 5 s docs coalesce), Tier-0 `synchronous=FULL` for token-bearing rows, mmap journal survives kill.
- Rewrite methodology: no app tests by policy; instead an upstream-sync **ledger** (610 rows: have-it/not-applicable/differs/missing + evidence + risk), **dual-run** side-by-side harness vs the original (`--snap --tree --script`), and a `contract.json` generating TS types + schema + Rust.

**Butler stage-2 lessons:** (a) contract-first wire spec generating both sides; (b) parity ledger + dual-run tap-compare (already planned as BL-12 — this proves the format); (c) EventHub-style coalescing + capability headers for SSE fan-out (BL-02); (d) `step(State,Event)->Effects` maps 1:1 onto Blood `verify.Model` for the kernel port (BL-11); (e) daemon service-file discovery pattern matches Butler's token-in-fragment loopback model.
