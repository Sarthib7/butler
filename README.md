# Butler

Butler is a local macOS control plane for computer-use agents. It gives one agent controlled access to a browser, workspace files, shell commands, and basic desktop actions.

Butler is approval-gated and deterministic. Tool code runs only after the control kernel allows the exact proposed action.

## Status

This is v0.1 development code. The REST control plane is the primary interface. The dashboard is small and local.

Planned next:

1. Dedicated Linux VM shell for an agent-controlled computer.
2. Authenticated `/v1/events` stream for approval and task events.
3. Thin MCP adapter over the same kernel.
4. Swift accessibility helper for full macOS desktop control.
5. Optional TypeSafe Jev advisory guardrails. Jev will never approve, execute, or lower a risk tier.

## Agent computer direction

The next major direction is a macOS shell app that runs a dedicated Linux VM for agents. Butler remains the control plane. The shell owns display, input, and rollback boundaries.

The first slice uses Apple Virtualization.framework and Debian arm64. It is not integrated into Butler tools yet. Future `vm.*` tools must use the same kernel approval and transcript rules as existing tools. Development state is recorded in `docs/vm-slice-1.md`.

## Quick start

Requirements:

- Node.js 24 or newer.
- macOS for desktop tools.
- Brave, Chrome, Edge, or Chromium for browser tools.

Install and build:

```bash
npm install
npm run build
node dist/cli.js doctor
```

Butler uses DeepSeek by default. Set the API key first:

```bash
export DEEPSEEK_API_KEY="your key"
```

Start the server:

```bash
node dist/cli.js serve
```

The command prints a dashboard URL. The token is in the URL fragment after `#token=`. Fragments are not sent in HTTP requests. Open the URL in your browser.

Run one task from the terminal:

```bash
node dist/cli.js run "create a file called hello.txt containing hello from Butler"
```

For T3 actions, the CLI asks you to type the first eight characters of the action digest. This binds the approval to the exact action.

List tools:

```bash
node dist/cli.js tools
```

Verify a transcript:

```bash
node dist/cli.js replay .butler/transcripts/<file>.jsonl
```

## Configuration

Copy the example and edit it:

```bash
cp butler.config.example.json butler.config.json
```

Default provider:

```json
{
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "https://api.deepseek.com",
    "model": "deepseek-flash",
    "apiKeyEnv": "DEEPSEEK_API_KEY"
  }
}
```

`apiKeyEnv` is the name of an environment variable. Do not put API key values in `butler.config.json`, task requests, or transcripts.

### Local OpenAI-compatible provider

Ollama, LM Studio, Lemonade, and compatible servers use the same provider type:

```json
{
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "http://127.0.0.1:11434/v1",
    "model": "qwen3:4b"
  }
}
```

### Anthropic-compatible provider

```json
{
  "provider": {
    "type": "anthropic",
    "baseUrl": "https://api.anthropic.com/v1",
    "model": "your-model",
    "apiKeyEnv": "ANTHROPIC_API_KEY"
  }
}
```

A task request may override only `model`, `maxTokens`, and `temperature`. It cannot change the provider type, base URL, or API key environment variable. This prevents a task from redirecting daemon secrets to another endpoint.

## Tools

| Tool | Risk | Purpose |
|---|---:|---|
| `bash.run` | T0-T3 | Run shell commands in the workspace with timeout and output caps |
| `fs.read` | T0 | Read UTF-8 files in the workspace |
| `fs.list` | T0 | List workspace files |
| `fs.write` | T1-T2 | Atomically write workspace files |
| `browser.navigate` | T2 | Open HTTP or HTTPS pages |
| `browser.snapshot` | T0 | Read the page as links, buttons, and fields with short-lived refs |
| `browser.click` | target-dependent | Click a snapshot ref |
| `browser.fill` | target-dependent | Fill a field and verify by read-back |
| `browser.press` | T1-T2 | Press Enter, Tab, Escape, or Backspace |
| `browser.screenshot` | T0 | Save a browser screenshot in the workspace |
| `browser.evaluate` | T3 | Run JavaScript in the page |
| `desktop.open_app` | T1 | Open a macOS application |
| `desktop.type_text` | T2 | Type text without newlines into the focused macOS application |
| `desktop.key_press` | T1-T2 | Press a key in the focused macOS application |
| `desktop.mouse_position` | T0 | Read the macOS cursor position |
| `desktop.mouse_move` | T1 | Move the macOS cursor to a screen coordinate |
| `desktop.mouse_click` | T2 | Move the macOS cursor and click the left button |
| `desktop.screenshot` | T2 | Capture the macOS screen |
| `desktop.frontmost_app` | T0 | Read the frontmost macOS application name |

Tool names use dots inside Butler. Model-facing schemas replace each dot with two `_` characters because some providers do not allow dots in function names. For example, `browser.snapshot` becomes `browser__snapshot`.

## Safety model

Every action passes through one pure kernel function:

```text
step(state, event) -> { state, effects }
```

A tool cannot run unless the kernel emits `execute`.

| Tier | Meaning | Behavior |
|---|---|---|
| T0 | Read-only | Runs silently |
| T1 | Reversible | Runs and is announced |
| T2 | Hard to reverse or network-active | Waits for approval unless auto mode is active |
| T3 | Money, credentials, or irreversible | Always waits for explicit approval |
| Refused | Never allowed | Never runs |

These rules hold:

- Approval binds to the SHA-256 digest of the proposal id, task scope, exact tool, arguments, tier, and target. Identical actions in the same task or in two concurrent tasks always receive independent approvals.
- The server assigns the approval channel. Clients cannot claim one. A plain REST POST is always an API approval. Echoing the first eight characters of the digest in the `confirmation` field is the only key-channel proof a REST client can supply.
- T2 actions may be approved through the API. T3 actions reject API approval and require the typed digest confirmation, in the dashboard, the CLI, or the API.
- The typed confirmation proves attention to the exact digest. It does not prove humanity: a malicious local process that has the Butler token can echo the digest programmatically. Real human proof needs operating-system interaction and is planned for the Swift helper phase.
- Browser risk comes from the resolved target role and label. Clicking `Pay now` is T3. Clicking `Save`, `Continue`, `Next`, `OK`, or `Subscribe` is T2.
- Browser refs are bound to one snapshot and one retained page object. Navigation, DOM-changing actions, and stale objects fail closed.
- Text read from pages, files, command output, or applications is untrusted data. Reusing it in later arguments raises the action tier.
- Payment card numbers, passwords, API keys, tokens, and card security codes are refused when detected in tool arguments.
- Deletion commands such as `rm` and `find -delete` are T3 in every form, not only with force flags. Commands that touch credential locations such as `.ssh`, `.aws`, keychains, or browser credential stores are T3 regardless of the command verb.
- Commands that touch `.butler` runtime state are T3. `fs.write` refuses `.butler` paths outright, because that directory holds the audit transcripts. Shell parsing is best-effort, so deletion resistance for transcripts is a strong gate, not a guarantee.
- Shell commands that publish remote state are T3. Unknown shell commands default to T2.
- Credential fields are detected by input type and by `autocomplete` values such as `current-password`, `one-time-code`, and `cc-*`. Filling them is refused even when the markup uses `type="text"`.
- Stop events enter the kernel transcript. They cancel pending approvals, abort shell and desktop processes, close browser connections, and stop later tool execution.

## Browser isolation and network policy

Butler uses a dedicated Chromium-family browser profile for each task under `.butler/browser-profiles/`. It does not use your everyday logged-in browser profile.

The browser controller checks request host addresses before and during page loading. It refuses unspecified, link-local, and multicast addresses. Redirects and subresource requests pass through the same check, and DNS is re-resolved for every request so a hostname cannot pass once and later rebind with a cached verdict. Loopback and private LAN addresses remain allowed because Butler is a local product. Navigation is T2 for this reason. QUIC is disabled because HTTP/3 traffic bypasses request interception.

The DevTools websocket URL is read from the browser process stderr. Butler never trusts `DevToolsActivePort` or any other file inside the agent-writable workspace, and it re-attaches only to browser processes it launched itself. The browser process receives an allowlisted environment without API keys.

The controller reconnects after the DevTools socket closes. Navigation waits for the new document to commit before it returns. A click on an element covered by another element is refused instead of clicking through.

Chromium DevTools has no local authentication. Butler uses a random loopback port and a dedicated profile, but another local process can attach while the controlled browser runs. Do not treat the browser as isolated from other processes on the same user account.

## Desktop limits in v0.1

Current desktop support uses `osascript` and macOS system tools. It covers opening apps, typing text, a few keys, cursor control, screenshots, and the frontmost app.

`desktop.type_text` rejects CR and LF. This prevents typed text from acting as Enter in a focused terminal. Use `desktop.key_press` with `enter` when Enter is intended.

Mouse coordinates are global CoreGraphics screen coordinates in points. Negative coordinates are valid when a display is left of or above the primary display. The helper checks that the target point is inside one active display before it posts events. `desktop.mouse_move` returns the start and end cursor positions. `desktop.mouse_click` moves first and then posts one left click. It is T2 because a coordinate click can activate the UI under the cursor.

Mouse event posting requires macOS Accessibility permission for the terminal or app that runs Butler. If permission is missing, mouse movement and clicks fail before events are posted.

Desktop screenshots are T2 because the screen can contain private data.

The planned Swift helper will use accessibility refs as the primary targeting model. Coordinates will be fallback only.

## HTTP API

The server binds to `127.0.0.1` by default. API routes require a bearer token. Query-string tokens are not accepted.

```bash
curl -H "Authorization: Bearer $BUTLER_TOKEN" http://127.0.0.1:4777/v1/tools
```

Start a task:

```bash
curl -X POST http://127.0.0.1:4777/v1/tasks \
  -H "Authorization: Bearer $BUTLER_TOKEN" \
  -H "content-type: application/json" \
  -d '{"prompt":"open example.com and report the title","maxSteps":8}'
```

List tasks:

```bash
curl -H "Authorization: Bearer $BUTLER_TOKEN" http://127.0.0.1:4777/v1/tasks
```

Stop a task:

```bash
curl -X POST http://127.0.0.1:4777/v1/tasks/<task-id>/stop \
  -H "Authorization: Bearer $BUTLER_TOKEN"
```

List pending approvals:

```bash
curl -H "Authorization: Bearer $BUTLER_TOKEN" http://127.0.0.1:4777/v1/approvals
```

Approve a T2 action through the API:

```bash
curl -X POST http://127.0.0.1:4777/v1/approvals/<digest> \
  -H "Authorization: Bearer $BUTLER_TOKEN" \
  -H "content-type: application/json" \
  -d '{"approve":true}'
```

Approve a T3 action by echoing the first eight characters of the digest:

```bash
curl -X POST http://127.0.0.1:4777/v1/approvals/<digest> \
  -H "Authorization: Bearer $BUTLER_TOKEN" \
  -H "content-type: application/json" \
  -d '{"approve":true,"confirmation":"<first-8-of-digest>"}'
```

Without the confirmation, a T3 approval attempt returns `400 confirmation_required` and stays pending. A client-supplied `via` field is always ignored.

Call one tool directly:

```bash
curl -X POST http://127.0.0.1:4777/v1/tools/call \
  -H "Authorization: Bearer $BUTLER_TOKEN" \
  -H "content-type: application/json" \
  -d '{"tool":"fs.write","args":{"path":"hello.txt","content":"hello"}}'
```

Read a task transcript:

```bash
curl -H "Authorization: Bearer $BUTLER_TOKEN" http://127.0.0.1:4777/v1/transcripts/<task-id>
```

## Transcripts

Every task writes a hash-chained JSONL transcript under `.butler/transcripts/`. Butler keeps transcripts locally and does not delete them automatically.

`butler replay` verifies the chain and replays the kernel offline. Replay detects edited, dropped, or reordered entries. Transcripts can contain page text, command output, file content, and approval metadata. Treat them as sensitive local files.

## Current limits

- Workspace containment is a policy layer, not an operating-system sandbox. A sufficiently hostile local process can still race filesystem operations or attack the same user account.
- Shell classification is conservative. It cannot prove what a shell command does.
- Taint detection is heuristic. It catches clear reuse of untrusted text, including percent-encoded reuse, not every paraphrase.
- Browser network checks reduce link-local and multicast abuse. Two gaps remain: DNS rebinding can change an answer between the check and the connection, and WebSocket traffic is not intercepted. They do not make hostile web content safe.
- Desktop control is minimal until the Swift accessibility helper exists.
- MCP and `/v1/events` are planned but not implemented yet.

## Development

```bash
npm run build
npm test
```

Run the real browser integration tests:

```bash
BUTLER_BROWSER_TEST=1 npm test
```

The integration tests launch dedicated headless browser profiles. They do not touch your normal browser profile.
