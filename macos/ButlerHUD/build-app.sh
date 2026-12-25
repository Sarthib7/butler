#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="${1:-$ROOT/.build/ButlerHUD.app}"
EXECUTABLE="ButlerHUD"
IDENTIFIER="ai.butler.hud"
if [[ $# -gt 0 ]]; then
  EXECUTABLE="Butler"
  IDENTIFIER="ai.butler.app"
fi

swift build --package-path "$ROOT" -c release

BIN_DIR="$(swift build --package-path "$ROOT" -c release --show-bin-path)"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"
cp "$BIN_DIR/ButlerHUD" "$APP_DIR/Contents/MacOS/$EXECUTABLE"
if [[ -f "$ROOT/Resources/AppIcon.icns" ]]; then
  cp "$ROOT/Resources/AppIcon.icns" "$APP_DIR/Contents/Resources/AppIcon.icns"
fi

cat <<PLIST > "$APP_DIR/Contents/Info.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>$EXECUTABLE</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>$IDENTIFIER</string>
  <key>CFBundleName</key>
  <string>Butler</string>
  <key>CFBundleDisplayName</key>
  <string>Butler</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.2.0</string>
  <key>CFBundleVersion</key>
  <string>11</string>
  <key>LSUIElement</key>
  <true/>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>Butler uses the microphone to listen to your requests.</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>Butler uses Apple Speech recognition to transcribe your requests.</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>Butler uses Apple Events to control apps when you ask it to perform a task.</string>
</dict>
</plist>
PLIST

if [[ $# -eq 0 ]]; then
  SIGN_IDENTITY="${CODESIGN_IDENTITY:--}"
  if [[ "$SIGN_IDENTITY" == "-" ]]; then
    echo "warning: ad-hoc signing; this development build is not distributable (releases require a Developer ID identity)" >&2
  fi
  codesign --force --sign "$SIGN_IDENTITY" "$APP_DIR"
fi
echo "Built $APP_DIR"
