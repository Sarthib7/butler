# Butler security audit handoff

Date: 2026-12-25
Repo: `/Volumes/Sarthi MAC/OSS/butler-repo`
Branch: `feat/landing-page` at `7daa7c7` (pushed to `origin/feat/landing-page`)
Audit index: `audit.md` (25 tickets: V1–V25; 8 HIGH, 13 MEDIUM, 3 LOW, 1 INFO)

## Done

- Full read-only security audit completed. Tickets, evidence, exploits, and fixes are in `audit.md`.
- WIP working tree committed on `feat/landing-page` as `7daa7c7` (24 source/doc files; `macos/ButlerVM/.build/` excluded).
- Verified baseline before lanes: `npm test` 138 pass, 6 skipped, 0 fail.
- Four isolated worktrees and branches created from `7daa7c7`:

| Lane | Branch | Worktree path | Tickets | Owned files |
|---|---|---|---|---|
| 1 | `fix/audit-lane1-kernel` | `/Users/sarthiborkar/.local/share/opencode/worktree/3cd62e/audit-lane1-kernel` | V1, V2, V5, V8, V13 | `src/core/kernel.ts`, `src/core/policy.ts`, `src/runtime/actions.ts`, `test/kernel.test.ts`, `test/policy.test.ts`, `test/hardening.test.ts` |
| 2 | `fix/audit-lane2-server` | `/Users/sarthiborkar/.local/share/opencode/worktree/3cd62e/audit-lane2-server` | V3, V4, V10, V11, V14, V18, V19 | `src/server.ts`, `src/config.ts`, `src/runtime/service.ts`, `src/tools/mcp.ts`, `test/server.test.ts`, `test/config.test.ts`, `test/mcp.test.ts`, `test/providers.test.ts` |
| 3 | `fix/audit-lane3-tools` | `/Users/sarthiborkar/.local/share/opencode/worktree/3cd62e/audit-lane3-tools` | V6, V7, V12, V16, V17 | `src/tools/browser.ts`, `src/tools/files.ts`, `src/tools/desktop-windows.ts`, `windows/butler-uia.ps1`, `test/tools.test.ts`, `test/browser.integration.test.ts`, `test/desktop-driver.test.ts`, `test/workspace.test.ts` |
| 4 | `fix/audit-lane4-hud` | `/Users/sarthiborkar/.local/share/opencode/worktree/3cd62e/audit-lane4-hud` | V20, V21, V22, V23, V24, V25 | `macos/ButlerHUD/Sources/ButlerHUD/DaemonManager.swift`, `ButlerClient.swift`, `AppSettings.swift`, `src/cli.ts`, `macos/ButlerHUD/package-release.sh`, `build-app.sh`, `.gitignore`, `.github/workflows/ci.yml`, `test/provider-settings.swift`, `test/hud-voice-approval.swift` |

- All four worktrees are clean at `7daa7c7`. No lane edits, no commits on lane branches, no PRs opened.

## User-approved decisions

1. Landing model: worktrees plus one open PR per lane, base `feat/landing-page`.
2. V4 and V17 policy: opt-in remote provider baseUrl via `BUTLER_ALLOW_REMOTE_PROVIDER=1`; `apiKeyEnv` restricted to `*_API_KEY` or `BUTLER_*`; control-file writes (config, `.git/*`) require T3 or explicit approval even in auto mode.
3. First batch includes V20 stdin key redesign and V23 abort ad-hoc signing.
4. Deferred from this batch: V9 (accepted design risk in `AGENTS.md`) and V15 (DNS pinning proxy needs larger architecture change).

## Blocker

All four lane subagents failed immediately with:

`Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.`

No lane work started. Global policy forbids substituting a model without explicit approval, so lanes are paused.

## Next steps

1. Unblock subagents: connect a provider, subscribe to OpenCode Go, or approve a specific alternate model per policy.
2. Re-dispatch the same 4 lane briefs from this handoff. Each lane must:
   - edit only its owned files in its worktree
   - add a test that fails without the fix and passes with it
   - run `npm test` and `npm run typecheck`
   - report per ticket: status, files changed, test name, result, provenance tags, least-confident decisions
   - stop and ask on any unapproved design decision instead of assuming
3. Parent reviews each lane, commits sequentially (one commit at a time, no Co-Authored-By), pushes branches, opens one PR per lane targeting `feat/landing-page`, leaves PRs open for user review.
4. Parent updates `audit.md` ticket status and `ARCHITECTURE.md` after merges.
5. Parent removes lane worktrees and branches after merge or integration.

## Key files

- `audit.md` — all 25 tickets, verified-safe list, least-confident decisions.
- `ARCHITECTURE.md` — current server, provider, and trust-boundary map.
- `AGENTS.md` — repo architecture and verification rules.
