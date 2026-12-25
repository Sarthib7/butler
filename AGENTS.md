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
- Never preselect or silently substitute a provider, model, or endpoint. An unset choice is an explicit unconfigured state that fails fast with an actionable error; suggestions may be offered but never auto-applied. Safety defaults (approval tiers, taint, loopback, Keychain) stay conservative. See `docs/adr/0006-no-defaults.md`.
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
