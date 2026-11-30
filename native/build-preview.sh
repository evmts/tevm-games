#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${ZEVM_DIR:=$HOME/zevm}"
: "${VOLTAIRE_ZIG_DIR:=$HOME/voltaire/packages/voltaire-zig}"
: "${DEVELOPER_DIR:=/Applications/Xcode.app/Contents/Developer}"
export DEVELOPER_DIR
build="$PWD/native/.build"
export ZIG_GLOBAL_CACHE_DIR="$build/zig-cache"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
ckzg="$VOLTAIRE_ZIG_DIR/lib/c-kzg-4844"
mkdir -p "$build"
xcrun clang -isysroot "$sdk" -O2 -I"$ckzg/src" -I"$ckzg/blst/bindings" -c "$ckzg/src/ckzg.c" -o "$build/ckzg.o"
xcrun clang -isysroot "$sdk" -O2 -c "$ckzg/blst/src/server.c" -o "$build/blst.o"
xcrun clang -isysroot "$sdk" -O2 -c "$ckzg/blst/build/assembly.S" -o "$build/blst-asm.o"
# Ask Zig to link a private dylib, exporting only the embedded node ABI. No listener is used.
zig cc -isysroot "$sdk" -dynamiclib -Wl,-install_name,@rpath/libarcade-zevm.dylib \
    -Wl,-u,_zevm_node_create -Wl,-u,_zevm_node_rpc -Wl,-u,_zevm_node_free_response -Wl,-u,_zevm_node_destroy \
    "$ZEVM_DIR/zig-out/lib/libzevm.a" "$build/ckzg.o" "$build/blst.o" "$build/blst-asm.o" -o "$build/libarcade-zevm.dylib"
flags=(-O)
if [[ "${1:-}" == "--test" ]]; then flags+=( -D LOCAL_TEST ); fi
xcrun swiftc -parse-as-library -swift-version 5 -target arm64-apple-macos26.2 -module-cache-path "$build/modules" \
  "${flags[@]}" native/Preview.swift -L"$build" -larcade-zevm -Xlinker -rpath -Xlinker @executable_path/../Frameworks -o "$build/zevm-preview"
