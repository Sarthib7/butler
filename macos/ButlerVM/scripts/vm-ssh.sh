#!/bin/bash
# Run a command inside the guest. Usage: vm-ssh.sh [ip] <command...>
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IMAGES="$ROOT/../vm-images"
if [[ "${1:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  IP="$1"
  shift
else
  IP=$(bash "$ROOT/scripts/discover-ip.sh" < /dev/null)
fi
ssh -i "$IMAGES/seed/id_ed25519" \
  -o BatchMode=yes -o LogLevel=ERROR -o ConnectTimeout=5 \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  "debian@$IP" "$@"
