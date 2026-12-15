#!/bin/bash
# Download the Debian generic arm64 image and verify it before extraction.
set -euo pipefail
IMAGES="$(cd "$(dirname "$0")/.." && pwd)/../vm-images"
mkdir -p "$IMAGES"
cd "$IMAGES"

TARBALL="debian-13-generic-arm64.tar.xz"
RAW_OUT="debian-13-generic-arm64.raw"
URL="https://cloud.debian.org/images/cloud/trixie/latest/$TARBALL"
SUMS_URL="https://cloud.debian.org/images/cloud/trixie/latest/SHA512SUMS"

if [ ! -f "$RAW_OUT" ]; then
  if [ ! -f "$TARBALL" ]; then
    echo "downloading $URL"
    curl -4 -fL --progress-bar -o "$TARBALL.tmp" "$URL"
    mv "$TARBALL.tmp" "$TARBALL"
  fi

  curl -4 -fL -o SHA512SUMS "$SUMS_URL"

  echo "verifying SHA-512 checksum"
  if ! grep "  $TARBALL\$" SHA512SUMS | shasum -a 512 -c -; then
    echo "checksum failed for $TARBALL; remove it and download again" >&2
    exit 1
  fi

  echo "extracting raw image"
  tar -xf "$TARBALL"
  RAW=$( (ls disk.raw debian-13-generic-arm64*.raw 2>/dev/null || true) | head -1)
  [ -n "$RAW" ] || { echo "no raw file in tarball; check layout"; tar -tf "$TARBALL" | head; exit 1; }
  if [ "$RAW" != "$RAW_OUT" ]; then mv "$RAW" "$RAW_OUT"; fi
fi

ls -la "$RAW_OUT"
