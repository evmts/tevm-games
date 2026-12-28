#!/usr/bin/env bash
# Runs every verification gate in order and prints one line per gate.
#
#   bash scripts/verify-all.sh          # every gate
#   bash scripts/verify-all.sh smt zig  # only the named gates
#
# Needs: bun, Node 22+, Zig 0.16.0, Lean 4.35.0 (elan), z3, python3, cargo, forge, anvil and solc.
# Full logs go to $VERIFY_LOG_DIR (default /tmp/tevm-games-verify). Exit status 1 if a gate fails.
set -u
cd "$(dirname "$0")/.."
logs="${VERIFY_LOG_DIR:-/tmp/tevm-games-verify}"
failed=0
names=()
commands=()

gate() {
  names+=("$1")
  commands+=("$2")
}

run_gate() {
  local name="$1"
  shift
  local start
  start=$(date +%s)
  if bash -c "$*" > "$logs/$name.log" 2>&1; then
    echo "PASS $name ($(( $(date +%s) - start ))s)"
  else
    echo "FAIL $name ($(( $(date +%s) - start ))s), see $logs/$name.log"
    failed=1
  fi
}

gate install "bun install --frozen-lockfile"
gate build "bun run build"

# Formal verification.
gate lean "set -o pipefail; cd verify/lean && lake build 2>&1 | tee /dev/stderr | (! grep -E '^(warning|error)')"
gate lean-hygiene "! grep -rnE '\\b(sorry|admit|native_decide)\\b|^\\s*axiom\\s' verify/lean --include='*.lean' --exclude=Audit.lean"
gate smt "python3 verify/smt/run_smt_suite.py"
gate smt-check "python3 verify/smt/run_smt_suite.py --check"
gate smt-self-test "python3 verify/smt/run_smt_suite.py --self-test"

# Memory and boundary audit.
gate audit "python3 scripts/check-memory-audit.py --stats"
gate audit-self-test "python3 scripts/check-memory-audit.py --self-test"

# Tests, fuzzing and benchmarks.
gate test "bun run test"
gate fuzz "bun run test:fuzz"
gate differential "bun run test:differential"
gate zig "bun run test:zig"
gate zig-crypto "zig test prover/guest/crypto.zig"
gate runtime-crate "cargo test --locked --manifest-path runtime/Cargo.toml"
gate bench "node bench/run.mjs"
gate bench-gate "node bench/run.mjs --prove-gate"
gate contracts "forge test --root contracts"

# Reject typos before running even the valid subset of a requested campaign.
for requested in "$@"; do
  found=0
  for name in "${names[@]}"; do
    if [ "$requested" = "$name" ]; then found=1; break; fi
  done
  if [ "$found" -eq 0 ]; then
    echo "Unknown verification gate: $requested" >&2
    echo "Available: ${names[*]}" >&2
    exit 2
  fi
done
mkdir -p "$logs" || exit 1
for index in "${!names[@]}"; do
  selected=0
  if [ "$#" -eq 0 ]; then selected=1; fi
  for requested in "$@"; do
    if [ "$requested" = "${names[$index]}" ]; then selected=1; break; fi
  done
  if [ "$selected" -eq 1 ]; then run_gate "${names[$index]}" "${commands[$index]}"; fi
done
exit "$failed"
