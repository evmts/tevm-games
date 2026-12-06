#!/usr/bin/env python3
"""Enforce complete, up-to-date coverage of MEMORY.md, the memory and security-boundary audit.

Run from anywhere:

    python3 scripts/check-memory-audit.py             # exit 0 or 1
    python3 scripts/check-memory-audit.py --stats     # coverage and proof-tier summary
    python3 scripts/check-memory-audit.py --dump-json # machine-readable scan output
    python3 scripts/check-memory-audit.py --scaffold  # registry rows for scopes MEMORY.md lacks
    python3 scripts/check-memory-audit.py --self-test # prove that drift fails

What this linter enforces
-------------------------
1. Every audited source file is scanned with comments and string literals blanked. Each
   memory or trust-boundary operation is counted per `(file, scope)`, where the scope is the
   innermost enclosing function (`Outer.inner` when nested, `<top>` outside any function):

   - Zig (`games/`, `renderer/`, `prover/guest/crypto.zig`): heap calls and frees, static
     mutable buffers, `@intCast`/`@truncate`/`@bitCast`, pointer casts, `@memcpy`/`@memset`,
     slices, writes through an index or a pointer, and `export`/`extern` functions.
   - Rust (`runtime/src/`, `prover/guest/src/`, `prover/host/src/`): `unsafe`, `static mut`,
     `#[no_mangle]`, raw slices and copies, heap constructors, integer `as` casts, and
     `unwrap`/`expect`.

   Zig `test` blocks and Rust `#[cfg(test)]` modules are not shipped and are not scanned.
   - Solidity (`contracts/src/`): storage and memory assignments, ETH transfers, external
     calls, inline assembly, `keccak256`, `emit` and `revert`.
   - Channel and host (`channel/*.vibe`, `runtime/host.mjs`, `runtime/pinned.mjs`): copies
     into and out of WASM memory, module compilation and instantiation, signature and hash
     checks, network fetches and thrown refusals.

2. Every scanned `(file, scope)` must appear in MEMORY.md between
   `<!-- MEMORY_AUDIT_REGISTRY_START -->` and `<!-- MEMORY_AUDIT_REGISTRY_END -->` with

   - the exact operation signature (for example `intCast:2, write:1`), so one new cast, write
     or external call inside an audited function fails CI;
   - no stale and no duplicate entry;
   - an `[ARG]` safety argument of at least 25 characters, plus at least one of `[FV]`,
     `[FUZZ]` or `[TEST]`;
   - an existing path for every proof artifact it names.

3. The game rules (`games/abi.zig`, `games/lines.zig`, `games/takeaway.zig`) must contain no
   heap operation at all. They run on one static buffer, which is why a game cannot run out of
   memory.

4. The summary table at the top of MEMORY.md must quote the counts this scan produces.
"""

from __future__ import annotations

import argparse
import collections
import json
import pathlib
import re
import shutil
import sys
import tempfile

REPO = pathlib.Path(__file__).resolve().parent.parent
MEMORY_MD = "MEMORY.md"
START = "<!-- MEMORY_AUDIT_REGISTRY_START -->"
END = "<!-- MEMORY_AUDIT_REGISTRY_END -->"

SCAN_GLOBS = (
    "games/*.zig",
    "renderer/*.zig",
    "prover/guest/crypto.zig",
    "runtime/src/*.rs",
    "prover/guest/src/*.rs",
    "prover/host/src/*.rs",
    "contracts/src/*.sol",
    "channel/*.vibe",
    "runtime/host.mjs",
    "runtime/pinned.mjs",
)
HEAP_FREE = ("games/abi.zig", "games/lines.zig", "games/takeaway.zig")
TIERS = ("[FV]", "[FUZZ]", "[TEST]", "[ARG]")

# name -> regex, per language. Each match is one operation.
OPS = {
    "zig": {
        "heap": r"\.(?:alloc|create|dupe|dupeZ|realloc|resize|append|appendSlice|ensureTotalCapacity|toOwnedSlice)\(|\ballocator\b|\bArrayList\b",
        "free": r"\.(?:free|destroy|deinit)\(",
        "static": r"^(?:pub )?(?:export )?var \w+",
        "intCast": r"@intCast\b",
        "truncate": r"@truncate\b",
        "bitCast": r"@bitCast\b",
        "ptrCast": r"@(?:ptrCast|alignCast|ptrFromInt|constCast)\b",
        "intFromPtr": r"@intFromPtr\b",
        "memcpy": r"@(?:memcpy|memset)\b",
        "write": r"(?:\]|\.\*)\s*(?:=|\+=|-=|\|=|&=|\^=)(?!=)",
        "slice": r"\[[^\]\n;]*\.\.[^\]\n;]*\]",
        "export": r"\bexport fn\b",
        "extern": r"\bextern (?:\"[^\"]*\" )?fn\b",
    },
    "rs": {
        "unsafe": r"\bunsafe\b",
        "static-mut": r"\bstatic mut\b",
        "no-mangle": r"#\[no_mangle\]",
        "raw": r"\b(?:from_raw_parts(?:_mut)?|copy_nonoverlapping|transmute)\b|\baddr_of_mut!",
        "heap": r"\bvec!|\bVec::|\.to_vec\(\)|\bBox::new\b|\bString::(?:new|from)\b|\.collect\b|\.to_string\(\)|\.to_owned\(\)",
        "cast": r"\bas (?:u8|u16|u32|u64|usize|i8|i16|i32|i64|isize)\b",
        "unwrap": r"\.(?:unwrap|expect)\(",
    },
    "sol": {
        "assign": r"(?<![=!<>+\-*/|&^])(?:=|\+=|-=|\*=)(?![=>])",
        "transfer": r"\.call\{value",
        "assembly": r"\bassembly\b",
        "ext-call": r"\bI[A-Z]\w*\([^()]*\)\.\w+\(|\.staticcall\(|\.delegatecall\(",
        "keccak": r"\bkeccak256\(",
        "emit": r"\bemit\b",
        "revert": r"\brevert\b",
    },
    "js": {
        "memory-write": r"\.set\(",
        "memory-read": r"\.(?:slice|subarray)\(",
        "wasm": r"\bnew WebAssembly\.\w+|\bWebAssembly\.compile\b",
        "verify": r"\b(?:verifyTypedData|hashTypedData|keccak256|digest)\(",
        "fetch": r"\bfetch\(",
        "throw": r"\bthrow new\b",
    },
}
LANGUAGE = {".zig": "zig", ".rs": "rs", ".sol": "sol", ".vibe": "js", ".mjs": "js"}

FUNCTION = {
    "zig": r"\bfn (\w+)\(",
    "rs": r"\bfn (\w+)\s*(?:<[^>{}]*>)?\(",
    "sol": r"\b(?:function (\w+)|(constructor)|modifier (\w+))\s*\(?",
    "js": r"\bfunction (\w+)\(|\b(?:const|let) (\w+) = (?:async )?\([^()]*\) =>",
}


def blank_noncode(text: str, language: str) -> str:
    """Replaces comments and string literals with spaces, keeping every offset and newline."""
    out = list(text)
    i, n = 0, len(text)

    def blank(start: int, end: int) -> None:
        for k in range(start, min(end, n)):
            if out[k] != "\n":
                out[k] = " "

    while i < n:
        two = text[i : i + 2]
        if two == "//":
            end = text.find("\n", i)
            end = n if end < 0 else end
            blank(i, end)
            i = end
        elif two == "/*" and language != "zig":
            end = text.find("*/", i + 2)
            end = n if end < 0 else end + 2
            blank(i, end)
            i = end
        elif text[i] == '"' or (text[i] in "'`" and language in ("js", "sol")):
            quote = text[i]
            j = i + 1
            while j < n and text[j] != quote:
                if text[j] == "\\":
                    j += 1
                if text[j : j + 1] == "\n" and quote != "`":
                    break
                j += 1
            blank(i + 1, j)
            i = j + 1
        else:
            i += 1
    return "".join(out)


def matching(code: str, at: int, open_ch: str, close_ch: str) -> int:
    depth = 0
    for i in range(at, len(code)):
        if code[i] == open_ch:
            depth += 1
        elif code[i] == close_ch:
            depth -= 1
            if depth == 0:
                return i
    return -1


def body_start(code: str, at: int) -> int:
    """The `{` that opens a body after a signature, or -1 when a `;` ends the declaration first.

    A `;` inside brackets, as in the Rust type `[u8; 65]`, does not end the declaration.
    """
    depth = 0
    for i in range(at, len(code)):
        ch = code[i]
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth -= 1
        elif ch == "{":
            return i
        elif ch == ";" and depth <= 0:
            return -1
    return -1


def function_spans(code: str, language: str) -> list[tuple[int, int, str]]:
    """(start, end, name) of every function that has a body."""
    spans = []
    for found in re.finditer(FUNCTION[language], code):
        name = next(group for group in found.groups() if group)
        paren = code.find("(", found.start())
        if paren < 0:
            continue
        close = matching(code, paren, "(", ")")
        if close < 0:
            continue
        start_at = close + 1
        if language == "js" and found.group(2):
            # An arrow function: its body is a block, or one expression to the end of the line.
            arrow = code.find("=>", close)
            if not code[arrow + 2 :].lstrip().startswith("{"):
                end = code.find("\n", arrow)
                spans.append((found.start(), end if end > 0 else len(code), name))
                continue
            start_at = arrow + 2
        brace = body_start(code, start_at)
        if brace < 0:
            continue
        end = matching(code, brace, "{", "}")
        if end > 0:
            spans.append((found.start(), end, name))
    return spans


def blank_rust_tests(code: str) -> str:
    """Blanks `#[cfg(test)] mod ... { ... }`: test code is not shipped."""
    for found in list(re.finditer(r"#\[cfg\(test\)\]\s*mod \w+\s*\{", code)):
        end = matching(code, found.end() - 1, "{", "}")
        if end > 0:
            code = code[: found.start()] + re.sub(r"[^\n]", " ", code[found.start() : end + 1]) + code[end + 1 :]
    return code


def blank_zig_tests(code: str) -> str:
    """Blanks `test "..." { ... }` blocks: test code is not shipped."""
    for found in list(re.finditer(r"^test\s*\"[^\"\n]*\"\s*\{", code, re.M)):
        end = matching(code, found.end() - 1, "{", "}")
        if end > 0:
            code = code[: found.start()] + re.sub(r"[^\n]", " ", code[found.start() : end + 1]) + code[end + 1 :]
    return code


def scan_source(text: str, language: str) -> dict[str, dict[str, int]]:
    code = blank_noncode(text, language)
    if language == "rs":
        code = blank_rust_tests(code)
    if language == "zig":
        code = blank_zig_tests(code)
    spans = function_spans(code, language)

    def scope_at(position: int) -> str:
        enclosing = sorted((s for s in spans if s[0] <= position <= s[1]), key=lambda s: s[0])
        return ".".join(s[2] for s in enclosing) or "<top>"

    scopes: dict[str, dict[str, int]] = collections.defaultdict(lambda: collections.defaultdict(int))
    for name, pattern in OPS[language].items():
        for found in re.finditer(pattern, code, re.M):
            scopes[scope_at(found.start())][name] += 1
    return {scope: dict(counts) for scope, counts in scopes.items()}


def audited_files(repo: pathlib.Path) -> list[str]:
    files = set()
    for pattern in SCAN_GLOBS:
        files.update(str(path.relative_to(repo)) for path in repo.glob(pattern))
    return sorted(files)


def scan_repo(repo: pathlib.Path) -> dict[tuple[str, str], dict[str, int]]:
    scanned = {}
    for rel in audited_files(repo):
        language = LANGUAGE[pathlib.Path(rel).suffix]
        for scope, counts in scan_source((repo / rel).read_text(), language).items():
            scanned[(rel, scope)] = counts
    return scanned


def signature(counts: dict[str, int]) -> str:
    return ", ".join(f"{name}:{counts[name]}" for name in sorted(counts))


def registry_rows(text: str) -> list[list[str]] | None:
    if START not in text or END not in text:
        return None
    section = text[text.index(START) + len(START) : text.index(END)]
    rows = []
    for line in section.splitlines():
        if not line.startswith("|") or re.match(r"^\|\s*(?:File|-+)\s*\|", line):
            continue
        cells = [cell.strip() for cell in re.split(r"(?<!\\)\|", line.strip().strip("|"))]
        rows.append(cells)
    return rows


def unquote(cell: str) -> str:
    return cell.strip("`").replace("\\|", "|")


def check(repo: pathlib.Path) -> tuple[list[str], dict[str, int]]:
    errors: list[str] = []
    scanned = scan_repo(repo)
    stats = collections.Counter(files=len(audited_files(repo)), scopes=len(scanned),
                                operations=sum(sum(c.values()) for c in scanned.values()))
    for rel in HEAP_FREE:
        for (path, scope), counts in scanned.items():
            if path == rel and (counts.get("heap") or counts.get("free")):
                errors.append(f"{rel}: `{scope}` uses the heap; game rules must run on the static workspace only")
    memory_md = repo / MEMORY_MD
    if not memory_md.exists():
        return errors + [f"{MEMORY_MD} is missing"], stats
    rows = registry_rows(memory_md.read_text())
    if rows is None:
        return errors + [f"{MEMORY_MD} has no registry between {START} and {END}"], stats
    seen = set()
    for cells in rows:
        if len(cells) != 5:
            errors.append(f"registry row has {len(cells)} cells, expected 5: {' | '.join(cells)[:80]}")
            continue
        key = (unquote(cells[0]), unquote(cells[1]))
        label = f"{key[0]} `{key[1]}`"
        if key in seen:
            errors.append(f"{label}: duplicate registry entry")
            continue
        seen.add(key)
        if key not in scanned:
            errors.append(f"{label}: stale entry, the scan finds no such scope with operations")
            continue
        expected = signature(scanned[key])
        if unquote(cells[2]) != expected:
            errors.append(f"{label}: operations changed, MEMORY.md says `{unquote(cells[2])}`, the source has `{expected}`")
        proofs, argument = cells[3], cells[4]
        if "[ARG]" not in proofs:
            errors.append(f"{label}: no [ARG] tier")
        if not any(tier in proofs for tier in TIERS[:3]):
            errors.append(f"{label}: needs at least one of [FV], [FUZZ] or [TEST]")
        for tier in TIERS:
            if tier in proofs:
                stats[tier] += 1
        for path in re.findall(r"`([^`]+)`", proofs):
            if not (repo / path).exists():
                errors.append(f"{label}: proof artifact `{path}` does not exist")
        if len(re.sub(r"\s+", " ", argument)) < 25 or re.search(r"\b(?:TODO|TBD|FIXME)\b", argument):
            errors.append(f"{label}: the safety argument is missing or a placeholder")
    for key in sorted(set(scanned) - seen):
        errors.append(f"{key[0]} `{key[1]}`: not audited in {MEMORY_MD} (operations `{signature(scanned[key])}`)")
    stats["entries"] = len(seen & set(scanned))
    errors += check_summary(memory_md.read_text(), stats)
    return errors, stats


SUMMARY = (
    ("Source files scanned", "files"),
    ("Audited `(file, scope)` entries", "entries"),
    ("Operations tracked", "operations"),
    ("Entries with `[FV]`", "[FV]"),
    ("Entries with `[FUZZ]`", "[FUZZ]"),
    ("Entries with `[TEST]`", "[TEST]"),
    ("Entries with `[ARG]`", "[ARG]"),
)


def check_summary(text: str, stats: dict[str, int]) -> list[str]:
    """The summary table at the top of MEMORY.md must quote the numbers this scan produces."""
    errors = []
    for label, key in SUMMARY:
        found = re.search(r"^\| " + re.escape(label) + r" \| \*\*(\d+)\*\* \|", text, re.M)
        if not found:
            errors.append(f"summary row `{label}` is missing from {MEMORY_MD}")
        elif int(found.group(1)) != stats[key]:
            errors.append(f"summary row `{label}` says {found.group(1)}, the scan counts {stats[key]}")
    return errors


def scaffold(repo: pathlib.Path) -> None:
    scanned = scan_repo(repo)
    memory_md = repo / MEMORY_MD
    rows = registry_rows(memory_md.read_text()) if memory_md.exists() else None
    have = {(unquote(c[0]), unquote(c[1])) for c in rows or [] if len(c) == 5}
    for key in sorted(set(scanned) - have):
        print(f"| `{key[0]}` | `{key[1]}` | `{signature(scanned[key])}` | [TEST] ``; [ARG] | |")


def self_test() -> int:
    failures = []

    def expect(label: str, condition: bool) -> None:
        print(f"  {'ok  ' if condition else 'FAIL'} {label}")
        if not condition:
            failures.append(label)

    baseline, _ = check(REPO)
    expect("the committed audit is clean", baseline == [])
    with tempfile.TemporaryDirectory() as scratch:
        copy = pathlib.Path(scratch) / "repo"
        for rel in audited_files(REPO) + [MEMORY_MD]:
            (copy / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPO / rel, copy / rel)
        # Proof artifacts are checked by path, so link the rest of the tree.
        for entry in REPO.iterdir():
            if not (copy / entry.name).exists() and entry.name not in (".jj", ".git", "node_modules"):
                (copy / entry.name).symlink_to(entry)

        def mutated(rel: str, old: str, new: str) -> list[str]:
            path = copy / rel
            original = path.read_text()
            assert old in original, (rel, old)
            path.write_text(original.replace(old, new, 1))
            try:
                return check(copy)[0]
            finally:
                path.write_text(original)

        expect("a new @intCast in a game fails",
               any("operations changed" in e for e in mutated(
                   "games/takeaway.zig", "workspace[1] = 1 - position.next_seat;",
                   "workspace[1] = @intCast(1 - position.next_seat);")))
        expect("a heap call in a game fails",
               any("uses the heap" in e for e in mutated(
                   "games/lines.zig", "const filled = try filledCells(board);",
                   "const filled = try filledCells(board); _ = std.heap.page_allocator.alloc(u8, 1);")))
        expect("a new unsafe block in the runtime fails",
               any("operations changed" in e for e in mutated(
                   "runtime/src/lib.rs", "inspect(module)?;", "inspect(module)?; unsafe { core::hint::unreachable_unchecked() }")))
        expect("a new storage write in the lobby fails",
               any("operations changed" in e for e in mutated(
                   "contracts/src/GameLobby.sol", "emit Refunded(id, true);", "totalCredits += 1; emit Refunded(id, true);")))
        expect("a new unaudited function fails",
               any("not audited" in e for e in mutated(
                   "games/takeaway.zig", "const game = abi.Game(@This());",
                   "fn poke(p: *[2]u8) void { p[0] = 1; }\nconst game = abi.Game(@This());")))
        expect("a removed function leaves a stale entry",
               any("stale entry" in e for e in mutated("channel/Channel.vibe", "export effect function accept(", "export effect function acceptMove(")))
        memory = (copy / MEMORY_MD).read_text()
        (copy / MEMORY_MD).write_text(memory.replace("`test/fuzz.mjs`", "`test/no-such-file.mjs`", 1))
        expect("a missing proof artifact fails", any("does not exist" in e for e in check(copy)[0]))
        (copy / MEMORY_MD).write_text(memory.replace(START, ""))
        expect("a missing registry fails", any("no registry" in e for e in check(copy)[0]))
        (copy / MEMORY_MD).write_text(re.sub(r"(\| Operations tracked \| \*\*)\d+", r"\g<1>1", memory))
        expect("a stale summary count fails", any("summary row" in e for e in check(copy)[0]))
    print(f"self-test: {10 - len(failures)}/10 checks passed")
    return 1 if failures else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--stats", action="store_true")
    ap.add_argument("--dump-json", action="store_true")
    ap.add_argument("--scaffold", action="store_true")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()
    if args.dump_json:
        print(json.dumps({f"{rel}::{scope}": counts for (rel, scope), counts in sorted(scan_repo(REPO).items())}, indent=2))
        return 0
    if args.scaffold:
        scaffold(REPO)
        return 0
    if args.self_test:
        return self_test()
    errors, stats = check(REPO)
    for error in errors:
        print("DRIFT " + error)
    if args.stats or errors:
        print(f"files scanned: {stats['files']}")
        print(f"scopes with operations: {stats['scopes']}")
        print(f"operations tracked: {stats['operations']}")
        print(f"registry entries: {stats['entries']}")
        for tier in TIERS:
            print(f"{tier}: {stats[tier]}")
    print(f"memory audit: {stats['entries']}/{stats['scopes']} scopes audited, {stats['operations']} operations, {len(errors)} drift")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
