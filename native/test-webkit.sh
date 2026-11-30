#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
mkdir -p native/.build
xcrun swiftc -swift-version 5 -target arm64-apple-macos26.2 -module-cache-path native/.build/modules native/ArcadeView.swift native/WebKitTests.swift -o native/.build/webkit-tests
native/.build/webkit-tests "${ARCADE_WEB_DIST:-$PWD/dist}"
