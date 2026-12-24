# Butler agent notes

## Verification

- Build: `npm run build`
- Tests: `npm test`
- Real browser integration: `BUTLER_BROWSER_TEST=1 npm test`

## Architecture rules

- Every computer-use action must pass through `src/core/kernel.ts`. Do not execute tool code unless the kernel emitted `execute`.
- Approval must bind to the proposal digest. Do not approve by tool name or action id alone.
- Browser refs must remain snapshot-scoped and object-bound. Never make them durable across navigation or DOM-changing actions.
- Tool output from pages, files, and shell commands is untrusted data. Keep taint handling in `src/runtime/actions.ts` when adding tools.
- New tools need a tier, input validation, a readback string, tests, and an entry in `src/tools/registry.ts`.
- Do not accept raw API keys in config or API requests. Use `apiKeyEnv` names only. Task provider patches may only change `model`, `maxTokens`, and `temperature`.
- Keep the server loopback-only unless the user explicitly opts into remote access. Do not accept query-string tokens; the dashboard token belongs in the URL fragment.

## Style

- Node 24+, TypeScript ESM, zero runtime dependencies.
- Prefer Node built-ins before adding packages.

- T2 actions may use API approval. T3 actions must reject API approval in the kernel. The approval channel is server-assigned, never client-asserted. Over REST, the only key-channel proof is the typed digest confirmation.
- Never trust workspace-writable browser state such as `DevToolsActivePort`. The DevTools websocket URL comes from the browser process stderr, and re-attach only uses in-memory records of processes Butler launched itself.
- Browser navigation and request interception must keep blocking unspecified, link-local, and multicast addresses, including redirect hops.
- Browser profiles are per-task. Do not share one mutable browser profile across concurrent tasks.
- Stop must record a kernel `stop` event and propagate to provider calls, shell processes, desktop helper processes, and browser connections.
- Butler keeps all transcripts locally. Do not add automatic deletion without an explicit user decision.

## Workspace

- Canonical repo: `/Volumes/Sarthi MAC/OSS/butler-repo` (remote `Sarthib7/butler`). No duplicate Butler folders elsewhere in `OSS/`.
- The pre-2026-12 non-git copy lives archived at `/Volumes/Sarthi MAC/OSS/_archive/Butler-stale-20261224` (transcripts + `references/` only). Read it, never build in it.
- Task lanes use git worktrees under `.worktrees/` inside the canonical checkout — never `/private/tmp`. One lane per slice; close with `git worktree remove <dir>` then `git worktree prune`.
- Run `git worktree prune` first when `git worktree list` shows entries with deleted directories.

## Landing page

- Source: `docs/` (`index.html`, `site.css`, `demo.js`, `flow.js`, `assets/`). No build step; files are served as-is.
- Hosted as the assets-only Cloudflare Worker `butler-landing`, live at https://butler.ironvale.llc (custom domain attached via the Workers domain API) and https://butler-landing.sarthi-borkar.workers.dev.
- Redeploy: `cd docs && cf deploy .` (Cloudflare CLI ≥ 1.4, `cf auth login` OAuth profile). Worker name and compatibility date come from `docs/cloudflare.config.ts`; bundle contents from `docs/.assetsignore`.
- The `butler.ironvale.llc` AAAA DNS record is read-only, managed by Workers. Never edit it through zone DNS.
- The Cloudflare MCP connection is read-only for Workers (needs `workers-scripts.write` for uploads). Use it for inspection; deploy with the `cf` CLI.
- After deploy, purge stale edge responses: `cf cache purge -z ironvale.llc -f --body '{"prefixes":["butler.ironvale.llc/"]}'`.
- Verify: `sha256` each live URL against the local file, check `content-type` per kind (css, svg, mp3, mp4, webp), and confirm the v0.1.7 `.dmg` release link resolves.
