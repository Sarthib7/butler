#!/bin/bash
# Build, sign, and boot the VM with the Debian image and seed ISO.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IMAGES="$ROOT/../vm-images"
DISK="$IMAGES/debian-13-generic-arm64.raw"
SEED="$IMAGES/seed.iso"
[ -f "$DISK" ] || { echo "missing $DISK; run scripts/prepare-image.sh first" >&2; exit 1; }
[ -f "$SEED" ] || { echo "missing $SEED; run scripts/make-seed.sh first" >&2; exit 1; }
bash "$ROOT/scripts/build.sh"
"$ROOT/.build/debug/ButlerVM" \
  --disk "$DISK" \
  --seed "$SEED" \
  --state "$IMAGES/state"
