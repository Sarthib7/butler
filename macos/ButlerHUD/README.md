# ButlerHUD (macOS)

Menu-bar voice HUD for Butler on macOS.

## What it does

- Choose **Talk to Butler** in the menu bar or press `Fn + Command` (or `Fn + Control`) to start speaking.
- Apple Speech uses on-device recognition when available. Enable **Only recognize speech on this Mac** to prevent online fallback for dictation and voice approval. This setting is separate from your choice of AI provider.
- Turn on **Speak replies aloud** to hear the response. Butler closes the mic while speaking and listens for a follow-up afterward. Replies are text-only by default.
- Shows an animated click-through screen-edge glow across active displays while listening, working, or waiting for approval.
- Shows a click-through action label beside the cursor while Butler is working.
- Handles T2 approvals by voice (`approve`, `okay`, `yes`, or `decline`, `no`) or button click; T3 approvals keep the typed 8-character digest check.
- Press `Esc`, press `Fn + Command`, or click `Take over` at any time to stop the active task.

## Build and run

1. Start the Butler daemon in the repo root:

```bash
BUTLER_TOKEN=dev-token npm run dev -- serve
```

2. Build the signed `.app` bundle:

```bash
./macos/ButlerHUD/build-app.sh
```

3. Launch `ButlerHUD.app` with your daemon URL and token:

```bash
BUTLER_URL=http://127.0.0.1:4777 BUTLER_TOKEN=dev-token open ./macos/ButlerHUD/.build/ButlerHUD.app
```

On first trigger, macOS asks for Microphone and Speech Recognition access. Global `Fn` and `Esc` monitoring also requires Accessibility or Input Monitoring permission for `ButlerHUD`.
