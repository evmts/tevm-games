#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
archive="${1:-native/dist/Tevm-Arcade-macOS-arm64.zip}"
stage="$(mktemp -d "${TMPDIR:-/tmp}/tevm-verify.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
/usr/bin/ditto -x -k "$archive" "$stage"
app="$stage/Tevm Arcade.app"
rule='anchor apple generic and identifier "sh.tevm.arcade" and certificate leaf[subject.OU] = "4QU7J75P89"'
/usr/bin/codesign --verify --deep --strict -R="$rule" "$app"
/usr/bin/codesign -d --verbose=2 "$app" 2>&1 | sed -n '/^Identifier=/p;/^TeamIdentifier=/p;/^CodeDirectory/p'
# Poison the signed JavaScript resource in the isolated extracted copy.
printf '\n// integrity probe\n' >> "$app/Contents/Resources/wallet.js"
if /usr/bin/codesign --verify --deep --strict "$app" 2>/dev/null; then
  echo 'Changed wallet code passed signature verification.' >&2; exit 1
fi
echo 'Developer ID verified; modified wallet resource rejected.'
