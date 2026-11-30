#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
build="$PWD/native/.build"
mkdir -p "$build"
node_modules/.bin/vite build --config native/vite.config.mjs
xcrun swiftc -D NATIVE_APP_TESTS -swift-version 5 -target arm64-apple-macos26.2 -module-cache-path "$build/modules" \
  native/Crypto.swift native/WalletCore.swift native/TrustedPreview.swift native/ArcadeView.swift native/WalletUI.swift native/HostedChatTests.swift native/CommandTests.swift -o "$build/command-tests"
"$build/command-tests" "${ARCADE_WEB_DIST:-$PWD/dist}" "$build/js/wallet.js" "$@"
