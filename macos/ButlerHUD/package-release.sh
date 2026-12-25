#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$ROOT/../.." && pwd)"
RELEASE="$REPO/dist-release"
IDENTITIES="$(security find-identity -v -p codesigning 2>/dev/null || true)"
if [[ -n "${CODESIGN_IDENTITY:-}" ]]; then
  IDENTITY="$CODESIGN_IDENTITY"
else
  IDENTITY="$(awk '/Developer ID Application:/ { print $2; exit }' <<<"$IDENTITIES")"
fi
# V23: never fall back to ad-hoc signing. A release without a real signing
# identity has no Gatekeeper provenance, so refuse to package it.
if [[ -z "$IDENTITY" || "$IDENTITY" == "-" ]]; then
  echo "Refusing to package Butler with an ad-hoc signature." >&2
  echo "No Developer ID Application identity was found. Install one, or set CODESIGN_IDENTITY explicitly." >&2
  exit 1
fi
IDENTITY_NAME="$(awk -v hash="$IDENTITY" 'index($0, hash) { if (match($0, /"[^"]+"/)) print substr($0, RSTART + 1, RLENGTH - 2); exit }' <<<"$IDENTITIES")"
if [[ -z "$IDENTITY_NAME" ]]; then IDENTITY_NAME="$IDENTITY"; fi
if [[ "$IDENTITY_NAME" != *"Developer ID"* ]]; then
  echo "WARNING: signing identity '$IDENTITY_NAME' is not a Developer ID Application certificate; the release will not pass Gatekeeper." >&2
fi
echo "Signing with identity: $IDENTITY ($IDENTITY_NAME)"
NOTARY_PROFILE="${NOTARY_PROFILE:-butler-notarization}"
SKIP_NOTARIZATION="${BUTLER_SKIP_NOTARIZATION:-0}"
if [[ "$SKIP_NOTARIZATION" == "1" ]]; then
  echo "WARNING: BUTLER_SKIP_NOTARIZATION=1 — the release will not be notarized. Do not distribute it." >&2
fi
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

SKIP_BLOOD="${BUTLER_SKIP_BLOOD:-0}"
BLOOD=""
if [[ "$SKIP_BLOOD" == "1" ]]; then
  echo "WARNING: BUTLER_SKIP_BLOOD=1 — packaging a Swift-only release without the Blood native layer; the native speed win is lost." >&2
else
  BLOOD="$(command -v blood || true)"
  if [[ -z "$BLOOD" && -x "$HOME/.blood/bin/blood" ]]; then
    BLOOD="$HOME/.blood/bin/blood"
  fi
  if [[ -z "$BLOOD" ]]; then
    echo "Packaging requires the Blood toolchain: put 'blood' on PATH or install it at ~/.blood/bin/blood." >&2
    echo "A release without the Blood layer would silently lose the native speed win. Set BUTLER_SKIP_BLOOD=1 only for a deliberate Swift-only release." >&2
    exit 1
  fi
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

# Blood native layer: build both packages and bundle them next to butler-ax.
if [[ "$SKIP_BLOOD" != "1" ]]; then
  mkdir -p "$RUNTIME/blood"
  for pkg in butler-native butler-capture; do
    (cd "$REPO/blood/$pkg" && "$BLOOD" build -o "$STAGE/$pkg")
    cp "$STAGE/$pkg" "$RUNTIME/blood/$pkg"
    chmod +x "$RUNTIME/blood/$pkg"
  done
fi

# V23: sign with the hardened runtime and a trusted timestamp. Node needs its JIT
# entitlements under the hardened runtime; the HUD needs microphone and Apple Events.
cat > "$STAGE/node.entitlements.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
</dict>
</plist>
PLIST
cat > "$STAGE/app.entitlements.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.device.audio-input</key>
  <true/>
  <key>com.apple.security.automation.apple-events</key>
  <true/>
</dict>
</plist>
PLIST
codesign --force --sign "$IDENTITY" --options runtime --timestamp --entitlements "$STAGE/node.entitlements.plist" "$RUNTIME/bin/node"
codesign --force --sign "$IDENTITY" --options runtime --timestamp "$RUNTIME/macos/ButlerAX/butler-ax"
if [[ "$SKIP_BLOOD" != "1" ]]; then
  for pkg in butler-native butler-capture; do
    codesign --force --sign "$IDENTITY" --options runtime --timestamp "$RUNTIME/blood/$pkg"
  done
fi
codesign --force --deep --sign "$IDENTITY" --options runtime --timestamp --entitlements "$STAGE/app.entitlements.plist" "$APP"

if [[ "$SKIP_NOTARIZATION" != "1" ]]; then
  ditto -c -k --keepParent "$APP" "$STAGE/Butler.zip"
  echo "Notarizing with notarytool keychain profile: $NOTARY_PROFILE"
  xcrun notarytool submit "$STAGE/Butler.zip" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$APP"
fi

ln -s /Applications "$STAGE/image/Applications"
APP_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")"
DMG="$RELEASE/Butler-${APP_VERSION}-macos.dmg"
hdiutil create -volname Butler -srcfolder "$STAGE/image" -ov -format UDZO "$DMG"

if [[ "$SKIP_NOTARIZATION" != "1" ]]; then
  xcrun stapler staple "$DMG"
fi

OUTPUT_APP="$RELEASE/Butler.app"
rm -rf -- "$OUTPUT_APP"
ditto "$APP" "$OUTPUT_APP"
codesign --verify --deep --strict --verbose=2 "$OUTPUT_APP"
# V23: assert the shipped bundle really carries the chosen signing identity.
SIGNATURE_INFO="$(codesign -dvvv "$OUTPUT_APP" 2>&1)"
if grep -q "Signature=adhoc" <<<"$SIGNATURE_INFO"; then
  echo "Release check failed: $OUTPUT_APP carries an ad-hoc signature." >&2
  exit 1
fi
AUTHORITIES="$(grep "^Authority=" <<<"$SIGNATURE_INFO" || true)"
if [[ -z "$AUTHORITIES" ]] || ! grep -qF "$IDENTITY_NAME" <<<"$AUTHORITIES"; then
  echo "Release check failed: signature authority does not match $IDENTITY_NAME." >&2
  echo "$SIGNATURE_INFO" >&2
  exit 1
fi
APP_BYTES="$(find "$OUTPUT_APP" -type f -exec stat -f '%z' {} + | awk '{sum += $1} END {printf "%.0f", sum}')"
printf '%s: %s bytes (sum of files)\n' "$OUTPUT_APP" "$APP_BYTES"
printf '%s: %s bytes\n' "$DMG" "$(stat -f '%z' "$DMG")"
