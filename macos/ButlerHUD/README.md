# ButlerHUD (macOS)

Menu-bar voice HUD for Butler on macOS.

## What it does

- Press `Fn + Command` (or `Fn + Control`) anywhere on macOS to start or stop a one-on-one voice conversation.
- Uses on-device Apple Speech (`SFSpeechRecognizer` + `AVAudioEngine` with voice processing) with live partial text, audio bars, and automatic end-of-turn detection.
- Speaks Butler replies aloud via `AVSpeechSynthesizer` and stops speaking immediately when you start talking (barge-in).
- Shows an animated click-through screen-edge glow across active displays while listening, working, or waiting for approval.
- Shows a click-through action label beside the cursor while Butler is working.
- Handles T2 approvals by voice (`approve`, `okay`, `yes`, or `decline`, `no`) or button click; T3 approvals keep the typed 8-character digest check.
- Press `Esc`, tap `Fn`, or click `Take over` at any time to stop the active task.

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
