#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
node_modules/.bin/vite build --config native/vite.config.mjs
native/build-preview.sh --test
xcrun swiftc -O -swift-version 5 -target arm64-apple-macos26.2 -module-cache-path native/.build/modules \
 native/Crypto.swift native/WalletCore.swift native/TrustedPreview.swift native/WalletTests.swift -o native/.build/wallet-tests
node native/test.mjs
