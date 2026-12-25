#!/usr/bin/env bash
# Run Butler locally on the Blood native layer.
# Start this from YOUR shell so provider API keys are already in the environment.
#
#   bash scripts/run-butler.sh            # daemon + Blood native input + Blood capture
#   bash scripts/run-butler.sh --local    # also start the local mlx-vlm model server (port 8080)
#
# Then open the printed dashboard URL and pick a power source:
#   Anthropic  -> needs ANTHROPIC_API_KEY in your shell env
#   DeepSeek   -> needs DEEPSEEK_API_KEY in your shell env
#   Nativ/Ollama/LM Studio -> local server, no key
set -euo pipefail
cd "$(dirname "$0")/.."
export TMPDIR="${TMPDIR:-/Volumes/Sarthi MAC/OSS/tmp}"
mkdir -p "$TMPDIR"
export PATH="$HOME/.blood/bin:$PATH"

BUILD_NATIVE=1
START_LOCAL=0
for arg in "$@"; do
  case "$arg" in
    --local) START_LOCAL=1 ;;
    --no-native) BUILD_NATIVE=0 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
  esac
done

# 1. TypeScript daemon
if [ ! -f dist/cli.js ] || [ -n "$(find src -name '*.ts' -newer dist/cli.js -print -quit 2>/dev/null)" ]; then
  echo "==> building daemon (npm run build)"
  npm run build >/dev/null
fi

# 2. Blood native binaries
if [ "$BUILD_NATIVE" = "1" ]; then
  for pkg in butler-native butler-capture; do
    out="/tmp/$pkg"
    if [ ! -x "$out" ] || [ -n "$(find "blood/$pkg" -name '*.blood' -newer "$out" -print -quit 2>/dev/null)" ]; then
      echo "==> building blood/$pkg"
      (cd "blood/$pkg" && blood build -o "$out")
    fi
  done
  export BUTLER_NATIVE=/tmp/butler-native
  export BUTLER_STREAM_BIN=/tmp/butler-capture
fi

# 3. Optional local model server (model already downloaded on the SSD volume)
if [ "$START_LOCAL" = "1" ]; then
  MODEL="/Volumes/Sarthi MAC/OSS/models/Qwen3-4B-4bit"
  PY="/Volumes/Sarthi MAC/OSS/models/mlx-env/bin/python"
  if curl -sf -m 2 http://127.0.0.1:8080/health >/dev/null 2>&1; then
    echo "==> local model server already running on :8080"
  elif [ -x "$PY" ] && [ -d "$MODEL" ]; then
    echo "==> starting local model server (Qwen3-4B-4bit on :8080, ~3 GB RAM)"
    "$PY" -m mlx_vlm.server --model "$MODEL" --port 8080 >/tmp/butler-local-model.log 2>&1 &
    echo "    pid $! log /tmp/butler-local-model.log"
  else
    echo "==> --local skipped: no model at $MODEL or env at $PY"
  fi
fi

# 4. Report which keys this shell actually has (names only, never values)
echo "==> provider keys visible in this shell:"
for k in ANTHROPIC_API_KEY DEEPSEEK_API_KEY OPENAI_API_KEY; do
  if [ -n "${!k:-}" ]; then echo "    $k: set"; else echo "    $k: NOT set"; fi
done

echo "==> starting Butler (Ctrl+C to stop)"
exec node dist/cli.js serve
