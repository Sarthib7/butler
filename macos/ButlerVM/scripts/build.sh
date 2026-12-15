#!/bin/bash
# Build ButlerVM and sign it with the virtualization entitlement.
set -euo pipefail
cd "$(dirname "$0")/.."
swift build 2>&1
codesign -s - --entitlements entitlements.plist -f .build/debug/ButlerVM
echo "built and signed: .build/debug/ButlerVM"
