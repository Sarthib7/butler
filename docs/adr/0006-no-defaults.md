# ADR-0006: Butler never chooses for the user

- Status: accepted
- Date: 2026-12-25
- Deciders: sarthi (product owner)

## Context

Butler is a provider-agnostic computer-use harness: bring your own API key,
subscription, or local model. Two defaults contradicted that:

- The daemon hardcoded a branded provider and model
  (`src/providers/index.ts`: `api.deepseek.com`, `deepseek-flash`), while the
  app preselected a different brand (`AppSettings.swift`, `.openai`). The
  daemon could therefore run a provider the user never picked.
- Models were silently substituted when unset: `effectiveModel` fell back to
  `recommendedModels.first`, and each provider branch supplied a literal
  fallback model (`claude-sonnet-4-5`, `local`, the branded default).

A user pasting an Anthropic key saw DeepSeek surface repeatedly, and requests
failed with HTTP 404 when an Anthropic base URL without `/v1` reached the
client that appends `/messages` (probed: `api.anthropic.com/messages` -> 404,
`api.anthropic.com/v1/messages` -> 401).

## Decision

**Nothing is selected on the user's behalf.** The user picks the provider, the
model, and any custom endpoint.

1. No branded default provider or model anywhere in the daemon or the app.
2. An unset provider or model is an explicit *unconfigured* state, not an
   implicit choice. The daemon still boots and serves Setup; a task attempted
   while unconfigured fails fast with an actionable error naming what to pick.
3. Suggestions (catalog `sampleModels`, `recommendedModels`) may be offered in
   the UI but are never auto-applied or silently substituted.
4. A previously stored explicit choice is always honored.
5. Correctness normalization is not a choice: an Anthropic base URL is
   normalized to include `/v1` so a stored or hand-typed value cannot produce
   a 404.

## Boundary: safety defaults are not user choices

Approval tiers, digest binding, taint handling, loopback-only binding, and
Keychain storage stay conservative by default. "Never default anything" applies
to selections made on the user's behalf, never to security gates.

## Consequences

- First run asks the user to choose instead of silently working against a
  brand they did not pick.
- Task errors distinguish `no_provider` from `no_model`, so the fix is obvious.
- Tests pin the absence of defaults; a reintroduced default fails CI.