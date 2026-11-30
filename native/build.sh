#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DEVELOPER_DIR:=/Applications/Xcode.app/Contents/Developer}"
: "${ZEVM_DIR:=$HOME/zevm}"
: "${VOLTAIRE_ZIG_DIR:=$HOME/voltaire/packages/voltaire-zig}"
: "${ARCADE_WEB_DIST:=$PWD/dist}"
: "${ARCADE_SIGN_IDENTITY:=Developer ID Application: WILLIAM ALLEN CORY (4QU7J75P89)}"
export DEVELOPER_DIR ZEVM_DIR VOLTAIRE_ZIG_DIR
test "$(node -p "require('@tevm/voltaire/package.json').version")" = 0.6.1
test -f "$ARCADE_WEB_DIST/index.html"
build="$PWD/native/.build"
mkdir -p "$build" native/dist
# Always create a fresh resource seal after bundling exactly the requested web build.
stage="$(mktemp -d "$build/package.XXXXXX")"
target="$stage/Tevm Arcade.app"
mkdir -p "$target/Contents/"{MacOS,Helpers,Frameworks,Resources/GameWeb,Resources/Licenses}
cp native/Info.plist "$target/Contents/"
xcrun swift -module-cache-path "$build/modules" native/Icon.swift "$ARCADE_WEB_DIST/icon.svg" "$build/Arcade.iconset"
/usr/bin/iconutil -c icns "$build/Arcade.iconset" -o "$target/Contents/Resources/Arcade.icns"
node_modules/.bin/vite build --config native/vite.config.mjs
native/build-preview.sh
cp "$build/zevm-preview" "$target/Contents/Helpers/"
cp "$build/libarcade-zevm.dylib" "$target/Contents/Frameworks/"
cp "$build/js/wallet.js" "$target/Contents/Resources/"
cp "$build/js/wallet-licenses.md" "$target/Contents/Resources/Licenses/Wallet-JavaScript.md"
cp "$VOLTAIRE_ZIG_DIR/lib/c-kzg-4844/LICENSE" "$target/Contents/Resources/Licenses/CKZG.txt"
cp "$VOLTAIRE_ZIG_DIR/lib/c-kzg-4844/blst/LICENSE" "$target/Contents/Resources/Licenses/BLST.txt"
cp "$ZEVM_DIR/LICENSE" "$target/Contents/Resources/Licenses/ZEVM.txt"
cp node_modules/@tevm/voltaire/LICENSE "$target/Contents/Resources/Licenses/Voltaire.txt"
cp node_modules/voltaire-effect/LICENSE "$target/Contents/Resources/Licenses/Voltaire-Effect.txt"
cp node_modules/effect/LICENSE "$target/Contents/Resources/Licenses/Effect.txt"
/usr/bin/rsync -r --exclude downloads --exclude '*.map' "$ARCADE_WEB_DIST/" "$target/Contents/Resources/GameWeb/"
xcrun swiftc -O -swift-version 5 -target arm64-apple-macos26.2 -module-cache-path "$build/modules" \
  native/Crypto.swift native/WalletCore.swift native/TrustedPreview.swift native/ArcadeView.swift native/WalletUI.swift \
  -o "$target/Contents/MacOS/TevmArcade"
for code in "$target/Contents/Frameworks/libarcade-zevm.dylib" "$target/Contents/Helpers/zevm-preview" "$target"; do
  /usr/bin/codesign --force --options runtime --timestamp --sign "$ARCADE_SIGN_IDENTITY" "$code"
done
/usr/bin/codesign --verify --deep --strict "$target"
# The staging directory is unique. Keep the signed .app intact for notarizing and stapling.
archive="$PWD/native/dist/Tevm-Arcade-macOS-arm64.zip"
/usr/bin/ditto -c -k --sequesterRsrc --keepParent "$target" "$stage/download.zip"
mv "$stage/download.zip" "$archive"
printf '%s\n' "$target" > "$build/signed-app-path"
shasum -a 256 "$archive"
