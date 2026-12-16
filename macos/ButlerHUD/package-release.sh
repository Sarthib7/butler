#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$ROOT/../.." && pwd)"
RELEASE="$REPO/dist-release"
if [[ -n "${CODESIGN_IDENTITY:-}" ]]; then
  IDENTITY="$CODESIGN_IDENTITY"
else
  IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | awk '/Developer ID Application:/ { print $2; exit }')"
  IDENTITY="${IDENTITY:--}"
fi
echo "Signing with identity: $IDENTITY"
NODE="${NODE_BINARY:-$(command -v node)}"
NODE_VERSION="$("$NODE" -p 'process.versions.node')"
if [[ ! "$NODE_VERSION" =~ ^[0-9]+\. || "${NODE_VERSION%%.*}" -lt 24 ]]; then
  echo "Packaging requires Node.js 24 or higher." >&2
  exit 1
fi
if ! otool -L "$NODE" | awk '/^\t/ && $1 !~ /^\/(System\/Library|usr\/lib)\// { print; failed=1 } END { exit failed }'; then
  echo "The Node.js binary depends on libraries outside macOS. Use an official standalone build." >&2
  exit 1
fi
NODE_LICENSE="${NODE_LICENSE_FILE:-$(dirname "$NODE")/../LICENSE}"
if [[ ! -r "$NODE_LICENSE" ]]; then
  echo "Set NODE_LICENSE_FILE to the license shipped with the selected Node.js binary." >&2
  exit 1
fi

npm --prefix "$REPO" run build
swiftc -O "$REPO/macos/ButlerAX/butler-ax.swift" -o "$REPO/macos/ButlerAX/butler-ax"

mkdir -p "$RELEASE"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/butler-release.XXXXXX")"
trap 'rm -rf -- "$STAGE"' EXIT
mkdir "$STAGE/image"
APP="$STAGE/image/Butler.app"
"$ROOT/build-app.sh" "$APP"

RUNTIME="$APP/Contents/Resources/runtime"
mkdir -p "$RUNTIME/bin" "$RUNTIME/macos/ButlerAX"
cp -R "$REPO/dist" "$RUNTIME/dist"
printf '%s\n' '{"type":"module"}' > "$RUNTIME/package.json"
cp "$NODE" "$RUNTIME/bin/node"
cp "$NODE_LICENSE" "$RUNTIME/bin/LICENSE.node"
cp "$REPO/macos/ButlerAX/butler-ax" "$RUNTIME/macos/ButlerAX/butler-ax"
chmod +x "$RUNTIME/bin/node" "$RUNTIME/macos/ButlerAX/butler-ax"
codesign --force --sign "$IDENTITY" "$RUNTIME/bin/node"
codesign --force --sign "$IDENTITY" "$RUNTIME/macos/ButlerAX/butler-ax"
codesign --force --deep --sign "$IDENTITY" "$APP"

ln -s /Applications "$STAGE/image/Applications"
DMG="$RELEASE/Butler-0.1.5-macos.dmg"
hdiutil create -volname Butler -srcfolder "$STAGE/image" -ov -format UDZO "$DMG"

OUTPUT_APP="$RELEASE/Butler.app"
rm -rf -- "$OUTPUT_APP"
ditto "$APP" "$OUTPUT_APP"
codesign --verify --deep --strict --verbose=2 "$OUTPUT_APP"
APP_BYTES="$(find "$OUTPUT_APP" -type f -exec stat -f '%z' {} + | awk '{sum += $1} END {printf "%.0f", sum}')"
printf '%s: %s bytes (sum of files)\n' "$OUTPUT_APP" "$APP_BYTES"
printf '%s: %s bytes\n' "$DMG" "$(stat -f '%z' "$DMG")"
