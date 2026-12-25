#!/usr/bin/env bash
# Smoke test for feat/blood-native: Blood butler-native input helper + TS daemon + local model attach.
# Usage: bash scripts/smoke-blood.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export TMPDIR="${TMPDIR:-/Volumes/Sarthi MAC/OSS/tmp}"
mkdir -p "$TMPDIR"

[ -x /tmp/butler-native ] || { echo "build first: cd blood/butler-native && blood build -o /tmp/butler-native"; exit 1; }
[ -f dist/cli.js ] || { echo "build first: npm run build"; exit 1; }

echo "== 1. butler-native protocol check (no Accessibility needed for this) =="
printf '{"cmd":"position"}\n' | /tmp/butler-native 2>&1 | head -2 || echo "(expected: either JSON position, or permission error JSON — both prove the binary runs)"

echo "== 2. start daemon with BUTLER_NATIVE =="
BUTLER_NATIVE=/tmp/butler-native node dist/cli.js serve >/tmp/butler-smoke.log 2>&1 &
DAEMON=$!
trap 'kill $DAEMON 2>/dev/null || true' EXIT
for i in $(seq 1 40); do
  TOKEN=$(sed -n 's|.*/#token=\([^ ]*\).*|\1|p' /tmp/butler-smoke.log 2>/dev/null | tail -1) || true
  [ -n "${TOKEN:-}" ] && break
  sleep 0.5
done
if [ -z "${TOKEN:-}" ]; then echo "daemon did not print a token; log:"; cat /tmp/butler-smoke.log; exit 1; fi

echo "== 3. provider state =="
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4777/v1/provider | head -c 400; echo

echo "== 4. detect local model servers =="
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4777/v1/local-providers | head -c 600; echo

echo "== 5. active binary line from daemon log =="
grep -m1 "active binary" /tmp/butler-smoke.log || echo "(no desktop action yet — line appears on first tool call)"

echo
echo "Dashboard: http://127.0.0.1:4777/#token=$TOKEN"
echo "Live screen task needs: Screen Recording grant + a local model attached (Detect/Attach in dashboard)."
echo "Daemon log: /tmp/butler-smoke.log   Stop: kill $DAEMON"
