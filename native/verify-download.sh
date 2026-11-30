#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
archive="${1:-native/dist/Tevm-Arcade-macOS-arm64.zip}"
stage="$(mktemp -d "${TMPDIR:-/tmp}/tevm-verify.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
/usr/bin/ditto -x -k "$archive" "$stage"
app="$stage/Tevm Arcade.app"
version=$(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$app/Contents/Info.plist")
expected=$(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - native/Info.plist)
test "$version" = "$expected" || { echo 'Archive version differs from the native source.' >&2; exit 1; }
echo "Bundle version $version"
if [[ -n "${ARCADE_WEB_DIST:-}" ]]; then
  python3 - "$ARCADE_WEB_DIST" "$app/Contents/Resources/GameWeb" <<'VERIFY'
from pathlib import Path
from sys import argv
from hashlib import sha256
def content(directory):
    root=Path(directory)
    return {p.relative_to(root):sha256(p.read_bytes()).digest() for p in root.rglob("*")
            if p.is_file() and p.suffix!=".map" and "downloads" not in p.relative_to(root).parts}
web=content(argv[1])
if not web or web!=content(argv[2]):
    raise SystemExit("Bundled arcade assets differ from the release build.")
print(f"Verified {len(web)} bundled web assets.")
VERIFY
fi
rule='anchor apple generic and identifier "sh.tevm.arcade" and certificate leaf[subject.OU] = "4QU7J75P89"'
/usr/bin/codesign --verify --deep --strict -R="$rule" "$app"
/usr/bin/codesign -d --verbose=2 "$app" 2>&1 | sed -n '/^Identifier=/p;/^TeamIdentifier=/p;/^CodeDirectory/p'
# Poison the signed JavaScript resource in the isolated extracted copy.
printf '\n// integrity probe\n' >> "$app/Contents/Resources/wallet.js"
if /usr/bin/codesign --verify --deep --strict "$app" 2>/dev/null; then
  echo 'Changed wallet code passed signature verification.' >&2; exit 1
fi
echo 'Developer ID verified; modified wallet resource rejected.'
