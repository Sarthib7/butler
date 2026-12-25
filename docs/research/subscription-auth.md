# Subscription / OAuth power sources — research verdict

Last updated: 2026-12-25. For #85 Phase B. Sources: `anomalyco/openauth` (read via GitHub API + tree), `anomalyco/opencode` (cloned `/tmp/opencode-auth-ref`). Paths below are relative to those repos.

## openauth — rejected

- It is a **self-hosted OAuth issuer**: `issuer()` returns a Hono app that mints *your app's* JWT access/refresh tokens (README). Not a client that obtains a provider subscription token.
- Provider adapters in `packages/openauth/src/provider/`: apple, arctic, code, cognito, discord, facebook, github, google, jumpcloud, keycloak, linkedin, microsoft, oauth2, oidc, password, slack, spotify, twitch, x, yahoo. **No `anthropic.ts`, no `openai.ts`.** Full-tree grep for `anthropic|openai|keychain|device|blood`: zero matches.
- Storage is server-side KV (`storage/{aws,cloudflare,dynamo,memory}.ts`), no OS keychain, no serialized-refresh lock.
- Beta; last release `0.4.3` (2025-03-04). Wrong direction for Butler: it would authenticate users *to* Butler, never obtain Claude/ChatGPT tokens.

## opencode — the real reference (same org as Blood)

- **Anthropic subscription: no OAuth implementation.** `packages/core/src/plugin/provider/claude-agent/` shells out to the local `claude` binary and relies on Claude Code's own login (`integration.ts` instructs `claude auth login`; `claude/probe.ts:121-126`). Butler would have to do the same — spawn `claude`, rotate `CLAUDE_CONFIG_DIR`.
- **OpenAI Codex OAuth**: `plugin/provider/openai.ts:21-24` uses `clientID = "app_EMoamEEZ73f0CkXaXp7hrann"` — OpenAI's **Codex CLI public client** — issuer `https://auth.openai.com`, callback `http://localhost:1455/auth/callback` (fixed ports 1455/1457), PKCE S256, scope `openid profile email offline_access`, plus `codex_cli_simplified_flow=true`, `originator=opencode`. Device-code variant exists.
- **ChatGPT token sharing**: `chatgpt.ts:23-29,492-509` uses dynamic client registration (`client_id="dynamic_agent_client"` → issued id), `auth.openai.com/api/accounts/authorize`, ephemeral `127.0.0.1:{port}` callback, scope adds `resource.invoke chatgpt.tokens.use.direct`.
- **Token storage**: SQLite (drizzle) `~/.local/share/opencode/opencode.db`, mode **0600** including `-wal`/`-shm` (`database.ts:86-95`). No keychain. Refresh: 5-min expiry margin, in-process fiber dedupe **plus cross-process `flock.withLock("credential-refresh:<id>")`**, discards refresh if the row changed meanwhile (`credential.ts:155-195`).
- **Request shape**: OAuth token → `Authorization: Bearer`. Codex mode rewrites baseURL to `https://chatgpt.com/backend-api/codex`, adds `originator`, `chatgpt-account-id` (from id_token claims), `session-id`, forces zstd bodies (`openai.ts:280-300,336-345`); non-Codex models disabled. Token-sharing mode keeps `api.openai.com/v1`.
- **ToS warnings: none found** in-repo (searched terms-of-service / own risk / violate / ban).

## Risks that gate Phase B

1. **Client impersonation.** Reusing Codex CLI's public `clientID` presents Butler as another application to OpenAI. That is an identity claim, not just an API call — the account-risk surface is real and unaddressed upstream. Dynamic client registration avoids borrowing an identity but is a different, less-proven path.
2. **Anthropic needs a third-party binary.** There is no Anthropic OAuth to copy; the working pattern spawns Claude Code. That adds an external dependency outside Butler's two-language boundary (Blood + TypeScript) and inherits Claude Code's auth lifecycle.
3. **Codex mode is not a drop-in provider.** It changes baseURL, required headers, and body encoding — a separate provider adapter, not an `apiKeyEnv` swap.

## Recommendation

Ship Phase A (API keys + local servers) as the finished power-source scope. Treat subscription support as **deferred**, revisited only with an explicit decision on risk 1 and a choice between:
- **B-narrow**: OpenAI-only via dynamic client registration + Keychain storage + serialized refresh (no borrowed client id), or
- **B-delegate**: spawn `claude` for Anthropic subscription, accepting the external-binary dependency.

Reusable patterns regardless of choice: opencode's cross-process refresh lock + changed-row discard (`credential.ts:155-195`), 0600 at-rest storage, and pi's serialized `CredentialStore.modify` (`docs/research/harness-references.md`). Butler's macOS Keychain is a stronger store than either reference uses.
