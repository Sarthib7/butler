#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$ROOT/.build/ButlerHUD.app"

swift build --package-path "$ROOT" -c release

BIN_DIR="$(swift build --package-path "$ROOT" -c release --show-bin-path)"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"
cp "$BIN_DIR/ButlerHUD" "$APP_DIR/Contents/MacOS/ButlerHUD"

cat <<'PLIST' > "$APP_DIR/Contents/Info.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>ButlerHUD</string>
  <key>CFBundleIdentifier</key>
  <string>ai.butler.hud</string>
  <key>CFBundleName</key>
  <string>ButlerHUD</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>ButlerHUD listens while you hold the Fn key to turn your voice into a Butler task.</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>ButlerHUD uses on-device Apple Speech recognition while you hold the Fn key.</string>
</dict>
</plist>
PLIST

codesign --force --sign - "$APP_DIR"
echo "Built $APP_DIR"
