#!/usr/bin/env python3
"""
Tevm Games standalone SMT-LIB2 verification suite.

Writes one self-contained `.smt2` file per theorem into `verify/smt/proofs/` and solves
each with Z3. Every theorem file asserts its hypotheses and the NEGATION of its claim, so
the expected answer is `unsat`: no counterexample exists over the full input space. Machine
integers are bit-vectors. The uint256 ledger of GameLobby is linear integer arithmetic over
0..2^256-1 with every checked operation's range stated. Every theorem with hypotheses also gets a file in `proofs/vacuity/` that asserts
only the hypotheses. Its expected answer is `sat`, which shows the hypotheses do not
contradict each other.

Replay any proof by hand:
    z3 verify/smt/proofs/takeaway_step_u8_no_wrap.smt2

Model drift guard: the source text of every modeled function is hashed and compared with
`verify/smt/model_pins.json`. A changed function fails the suite until a person reviews
the SMT and Lean models again and runs `--update-pins`. A missing pin file also fails.
Only `--update-pins` writes it.

    python3 verify/smt/run_smt_suite.py               # pins, proof files, solver
    python3 verify/smt/run_smt_suite.py --check       # pins and proof files only, no solver
    python3 verify/smt/run_smt_suite.py --self-test   # prove that drift and a false claim fail
    python3 verify/smt/run_smt_suite.py --update-pins # after reviewing a source change

Dependencies: the Python 3 standard library and `z3` on PATH.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import dataclasses
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
PROOFS = HERE / "proofs"
VACUITY = PROOFS / "vacuity"
PINS_FILE = HERE / "model_pins.json"

ABI = "games/abi.zig"
TAKEAWAY = "games/takeaway.zig"
LINES = "games/lines.zig"
VOLLEY = "games/volley.zig"
RUNTIME = "runtime/src/lib.rs"
HOST = "runtime/host.mjs"
COMPILE = "scripts/compile-games.mjs"
LOBBY = "contracts/src/GameLobby.sol"
CHANNEL = "channel/Channel.vibe"
JOURNAL = "channel/Journal.vibe"

# ---------------------------------------------------------------------------
# Source extraction (read-only)
# ---------------------------------------------------------------------------

FN_PREFIX = {
    ".zig": r"^[ \t]*(?:pub )?(?:export )?(?:inline )?fn ",
    ".rs": r"^[ \t]*(?:pub )?(?:const )?(?:extern \"C\" )?fn ",
    ".sol": r"^[ \t]*function ",
    ".vibe": r"^[ \t]*(?:export )?(?:async )?(?:effect )?function ",
    ".mjs": r"^[ \t]*(?:export )?(?:async )?function ",
}


def matching(text: str, at: int, open_ch: str, close_ch: str) -> int:
    depth = 0
    for i in range(at, len(text)):
        if text[i] == open_ch:
            depth += 1
        elif text[i] == close_ch:
            depth -= 1
            if depth == 0:
                return i
    raise LookupError("unbalanced " + open_ch)


def extract_fn(repo: Path, key: str) -> str:
    """The full text of function `name` in `path`, for a key `path::name`."""
    rel, name = key.split("::")
    text = (repo / rel).read_text()
    prefix = FN_PREFIX[Path(rel).suffix]
    found = re.search(prefix + re.escape(name) + r"\(", text, re.M)
    if not found:
        raise LookupError(f"{rel}: function `{name}` not found (the model is stale)")
    params_end = matching(text, found.end() - 1, "(", ")")
    body_start = text.index("{", params_end)
    return text[found.start() : matching(text, body_start, "{", "}") + 1]


def fn_hash(repo: Path, key: str) -> str:
    body = extract_fn(repo, key)
    normalized = "\n".join(line.rstrip() for line in body.strip().splitlines())
    return hashlib.sha256(normalized.encode()).hexdigest()[:16]


# ---------------------------------------------------------------------------
# Theorems
# ---------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class Theorem:
    name: str
    title: str
    sources: Tuple[str, ...]
    decls: str
    hyps: Tuple[str, ...]
    claim: str
    lean: str = ""
    logic: str = "QF_BV"


THEOREMS: List[Theorem] = []


def theorem(name: str, title: str, sources: Sequence[str], decls: str, hyps: Sequence[str], claim: str,
            lean: str = "", logic: str = "QF_BV") -> None:
    THEOREMS.append(Theorem(name, title, tuple(sources), decls.strip(), tuple(hyps), claim, lean, logic))


def bv(value: int, width: int) -> str:
    value &= (1 << width) - 1
    if width % 4 == 0:
        return "#x" + format(value, "0" + str(width // 4) + "x")
    return "#b" + format(value, "0" + str(width) + "b")


def conj(terms: Sequence[str]) -> str:
    return terms[0] if len(terms) == 1 else "(and " + " ".join(terms) + ")"


def declare(names: str, width: int) -> str:
    return "\n".join(f"(declare-const {n} (_ BitVec {width}))" for n in names.split())


# --- games/abi.zig ----------------------------------------------------------

theorem(
    "abi_bounded_accepts_exactly_the_range",
    "`bounded` accepts an i32 length exactly when 0 <= len <= max, and the accepted @intCast is exact.",
    [f"{ABI}::bounded"],
    declare("len max", 32),
    ["(or (= max #x00001000) (= max #x00000400))"],
    "(let ((code (and (not (bvslt len #x00000000)) (not (bvugt len max))))"
    " (spec (and (bvsge len #x00000000) (bvsle len max))))"
    " (and (= code spec) (=> code (= ((_ extract 31 31) len) #b0))))",
    lean="TevmGames.bounded_some, TevmGames.bounded_none_iff",
)

theorem(
    "abi_slices_inside_workspace",
    "The state slice buffer[0..used] and the move slice buffer[4096..][0..sent] stay inside the "
    "5120-byte workspace and never overlap.",
    [f"{ABI}::bounded", f"{ABI}::Game"],
    declare("used sent", 32),
    ["(bvule used #x00001000)", "(bvule sent #x00000400)"],
    "(and (bvuge (bvadd #x00001000 sent) #x00001000) (bvule (bvadd #x00001000 sent) #x00001400)"
    " (bvule used #x00001000))",
    lean="TevmGames.move_slice_in_workspace, TevmGames.state_slice_below_move",
)

theorem(
    "abi_written_status_sign",
    "`written` returns a negative status exactly for a state above 4096 bytes. Otherwise the i32 "
    "status is the length, so the @intCast cannot overflow.",
    [f"{ABI}::written", f"{ABI}::reject"],
    declare("len", 32),
    [],
    "(let ((status (ite (bvugt len #x00001000) #xfffffffe len)))"
    " (and (= (bvslt status #x00000000) (bvugt len #x00001000))"
    " (=> (bvsge status #x00000000) (and (= status len) (bvsle status #x00001000)))))",
    lean="TevmGames.emit_status",
)

# --- runtime/src/lib.rs, runtime/host.mjs, scripts/compile-games.mjs --------

theorem(
    "runtime_workspace_inside_memory",
    "A workspace address the runtime accepts keeps every state and move write inside the "
    "two-page (131072-byte) game memory, with no 32-bit wraparound.",
    [f"{RUNTIME}::run", f"{COMPILE}::checkGame"],
    declare("base state_len move_len", 32),
    [
        "(bvsge base #x00000000)",
        "(not (bvugt base (bvsub (bvsub #x00020000 #x00001000) #x00000400)))",
        "(bvule state_len #x00001000)",
        "(bvule move_len #x00000400)",
    ],
    "(let ((b ((_ zero_extend 1) base)) (s ((_ zero_extend 1) state_len)) (m ((_ zero_extend 1) move_len)))"
    f" (and (bvule (bvadd b s) {bv(131072, 33)})"
    f" (bvule (bvadd (bvadd b {bv(4096, 33)}) m) {bv(131072, 33)})))",
)

theorem(
    "runtime_status_decoding_in_range",
    "Every negative status of runtime_run indexes one of the five reasons in runtime/host.mjs.",
    [f"{RUNTIME}::code", f"{HOST}::loadRuntime"],
    declare("status", 32),
    ["(bvsge status #xfffffffb)", "(bvslt status #x00000000)"],
    "(let ((index (bvsub (bvneg status) #x00000001)))"
    " (and (bvsge index #x00000000) (bvsle index #x00000004)))",
)

theorem(
    "runtime_output_length_is_not_an_error_code",
    "A successful run returns at most 4096 bytes, so `output.len() as i32` is non-negative and "
    "can never be read as one of the negative error codes.",
    [f"{RUNTIME}::run", f"{RUNTIME}::runtime_run"],
    declare("out_len", 32),
    ["(bvule out_len #x00001000)"],
    "(and (bvsge out_len #x00000000) (bvsle out_len #x00001000)"
    " (not (and (bvsge out_len #xfffffffb) (bvslt out_len #x00000000))))",
)

_leb_bytes = "b0 b1 b2 b3 b4".split()
_leb32 = "(bvor " + " ".join(
    f"(bvshl ((_ zero_extend 24) (bvand {b} #x7f)) {bv(7 * i, 32)})" for i, b in enumerate(_leb_bytes)) + ")"
_leb64 = "(bvadd " + " ".join(
    f"(bvmul ((_ zero_extend 56) (bvand {b} #x7f)) {bv(1 << (7 * i), 64)})" for i, b in enumerate(_leb_bytes)) + ")"
theorem(
    "runtime_leb128_u32_exact",
    "With the fifth-byte guard (`byte > 0x0f` is refused), the 32-bit LEB128 reader loses no bits: "
    "the wrapped u32 equals the exact value, which is below 2^32.",
    [f"{RUNTIME}::u32"],
    declare("b0 b1 b2 b3 b4", 8),
    ["(not (bvugt b4 #x0f))"],
    f"(and (= ((_ zero_extend 32) {_leb32}) {_leb64}) (bvult {_leb64} #x0000000100000000))",
)

# --- games/takeaway.zig -----------------------------------------------------

_TAKE_DECLS = declare("remaining next_seat take", 8) + "\n" + declare("seat", 32)
_TAKE_GUARDS = [
    "(bvule remaining #x0d)",
    "(bvule next_seat #x01)",
    "(not (= remaining #x00))",
    "(not (or (bvslt seat #x00000000) (bvsgt seat #x00000001)))",
    "(= seat ((_ zero_extend 24) next_seat))",
    "(not (or (= take #x00) (bvugt take #x03) (bvugt take remaining)))",
]

theorem(
    "takeaway_step_u8_no_wrap",
    "An accepted step never wraps: `remaining - take` and `1 - next_seat` have no u8 borrow, the "
    "next state decodes again, the pile shrinks and the turn passes.",
    [f"{TAKEAWAY}::step", f"{TAKEAWAY}::decode"],
    _TAKE_DECLS,
    _TAKE_GUARDS,
    "(let ((nr (bvsub remaining take)) (ns (bvsub #x01 next_seat)))"
    " (and (bvuge remaining take) (bvuge #x01 next_seat) (bvule nr #x0d) (bvule ns #x01)"
    " (bvult nr remaining) (not (= ns next_seat))))",
    lean="TevmGames.Takeaway.step_no_underflow, step_closed, step_decreases, step_alternates",
)

theorem(
    "takeaway_winner_is_last_mover",
    "When a step takes the last one, `result` names the seat that moved, and `2 - next_seat` has "
    "no u8 borrow.",
    [f"{TAKEAWAY}::step", f"{TAKEAWAY}::result"],
    _TAKE_DECLS,
    _TAKE_GUARDS + ["(= (bvsub remaining take) #x00)"],
    "(let ((ns (bvsub #x01 next_seat)))"
    " (and (bvuge #x02 ns) (= ((_ zero_extend 24) (bvsub #x02 ns)) (bvadd seat #x00000001))))",
    lean="TevmGames.Takeaway.winner_is_last_mover",
)

theorem(
    "takeaway_result_code_range",
    "On every state `decode` accepts, `result` is 0, 1 or 2, and is 0 exactly while the pile is not empty.",
    [f"{TAKEAWAY}::result", f"{TAKEAWAY}::decode"],
    declare("remaining next_seat", 8),
    ["(bvule remaining #x0d)", "(bvule next_seat #x01)"],
    "(let ((code (ite (not (= remaining #x00)) #x00 (bvsub #x02 next_seat))))"
    " (and (bvule code #x02) (= (= code #x00) (not (= remaining #x00)))))",
    lean="TevmGames.Takeaway.result_range",
)

_bmc_decls = declare(" ".join(f"t{i}" for i in range(13)), 8) + "\n" + declare(" ".join(f"r{i}" for i in range(14)), 8)
_bmc_hyps = ["(= r0 #x0d)"]
for _i in range(13):
    _bmc_hyps.append(f"(not (= r{_i} #x00))")
    _bmc_hyps.append(f"(not (or (= t{_i} #x00) (bvugt t{_i} #x03) (bvugt t{_i} r{_i})))")
    _bmc_hyps.append(f"(= r{_i + 1} (bvsub r{_i} t{_i}))")
theorem(
    "takeaway_ends_within_13_moves",
    "Bounded model check: after any 13 accepted steps from the opening pile of 13 the pile is "
    "empty, so a fourteenth move is always refused as GameOver.",
    [f"{TAKEAWAY}::step", f"{TAKEAWAY}::initial"],
    _bmc_decls,
    _bmc_hyps,
    "(= r13 #x00)",
    lean="TevmGames.Takeaway.playout_at_most_pile",
)

# --- games/lines.zig --------------------------------------------------------

WIN_LINES = [(0, 1, 2), (3, 4, 5), (6, 7, 8), (0, 3, 6), (1, 4, 7), (2, 5, 8), (0, 4, 8), (2, 4, 6)]


def _count(prefix: str, value: int) -> str:
    return "(bvadd " + " ".join(f"(ite (= {prefix}{i} {bv(value, 8)}) #x01 #x00)" for i in range(9)) + ")"


def _owned(prefix: str, line: Tuple[int, int, int]) -> str:
    a, b, c = line
    return f"(and (not (= {prefix}{a} #x00)) (= {prefix}{a} {prefix}{b}) (= {prefix}{a} {prefix}{c}))"


def _outcome(prefix: str, filled: str, lines: Sequence[Tuple[int, int, int]]) -> str:
    term = f"(ite (= {filled} #x09) #x03 #x00)"
    for line in reversed(lines):
        term = f"(ite {_owned(prefix, line)} {prefix}{line[0]} {term})"
    return term


_selected = "#x00"
for _i in reversed(range(9)):
    _selected = f"(ite (= cell {bv(_i, 8)}) c{_i} {_selected})"

_LINES_BASE = "\n".join([
    declare(" ".join(f"c{i}" for i in range(9)), 8),
    f"(define-fun first () (_ BitVec 8) {_count('c', 1)})",
    f"(define-fun second () (_ BitVec 8) {_count('c', 2)})",
    "(define-fun filled () (_ BitVec 8) (bvadd first second))",
    f"(define-fun outcome () (_ BitVec 8) {_outcome('c', 'filled', WIN_LINES)})",
])
_LINES_WF = [f"(bvule c{i} #x02)" for i in range(9)] + ["(or (= first second) (= first (bvadd second #x01)))"]

_LINES_STEP = "\n".join([
    _LINES_BASE,
    declare("cell", 8),
    declare("seat", 32),
    "(define-fun mark () (_ BitVec 8) ((_ extract 7 0) (bvadd seat #x00000001)))",
    f"(define-fun selected () (_ BitVec 8) {_selected})",
] + [f"(define-fun n{i} () (_ BitVec 8) (ite (= cell {bv(i, 8)}) mark c{i}))" for i in range(9)] + [
    f"(define-fun first2 () (_ BitVec 8) {_count('n', 1)})",
    f"(define-fun second2 () (_ BitVec 8) {_count('n', 2)})",
    "(define-fun filled2 () (_ BitVec 8) (bvadd first2 second2))",
])
_LINES_LEGAL = _LINES_WF + [
    "(= outcome #x00)",
    "(not (or (bvslt seat #x00000000) (bvsgt seat #x00000001)))",
    "(= ((_ zero_extend 24) (bvurem filled #x02)) seat)",
    "(not (bvuge cell #x09))",
    "(= selected #x00)",
]

theorem(
    "lines_step_preserves_wellformed",
    "An accepted step keeps the board one `filledCells` accepts (cells 0..2, seat 0 level or one "
    "ahead) and fills exactly one more cell.",
    [f"{LINES}::step", f"{LINES}::filledCells"],
    _LINES_STEP,
    _LINES_LEGAL,
    conj([f"(bvule n{i} #x02)" for i in range(9)]
         + ["(or (= first2 second2) (= first2 (bvadd second2 #x01)))", "(= filled2 (bvadd filled #x01))"]),
    lean="TevmGames.Lines.place_wf, place_filled, step_wf, step_filled",
)

theorem(
    "lines_mark_cast_in_range",
    "`@intCast(seat + 1)` writes 1 or 2: the i32 add cannot overflow and the result fits a u8.",
    [f"{LINES}::step"],
    declare("seat", 32),
    ["(not (or (bvslt seat #x00000000) (bvsgt seat #x00000001)))"],
    "(let ((mark (bvadd seat #x00000001)))"
    " (and (bvsgt mark seat) (bvsge mark #x00000001) (bvsle mark #x00000002)))",
    lean="TevmGames.Lines.step_writes_mark",
)

theorem(
    "lines_only_the_mover_can_own_a_line",
    "After an accepted step every owned line belongs to the seat that moved, so a move can never "
    "hand the win to the opponent.",
    [f"{LINES}::step", f"{LINES}::outcome"],
    _LINES_STEP,
    _LINES_LEGAL,
    conj([f"(=> {_owned('n', line)} (= n{line[0]} mark))" for line in WIN_LINES]),
    lean="TevmGames.Lines.place_no_opponent_line",
)

theorem(
    "lines_outcome_scan_order_independent",
    "After an accepted step `outcome` returns the same code whether it scans `wins` first to last "
    "or last to first: the winner is unique.",
    [f"{LINES}::step", f"{LINES}::outcome"],
    _LINES_STEP,
    _LINES_LEGAL,
    f"(= {_outcome('n', 'filled2', WIN_LINES)} {_outcome('n', 'filled2', list(reversed(WIN_LINES)))})",
    lean="TevmGames.Lines.place_unique_winner",
)

theorem(
    "lines_result_code_range",
    "On every board `filledCells` accepts, `outcome` is at most 3 and is 3 (draw) only on a full board.",
    [f"{LINES}::outcome", f"{LINES}::filledCells", f"{LINES}::result"],
    _LINES_BASE,
    _LINES_WF,
    "(and (bvule outcome #x03) (=> (= outcome #x03) (= filled #x09)))",
    lean="TevmGames.Lines.result_range",
)

theorem(
    "lines_filled_count_bounded",
    "On every board `filledCells` accepts, at most 9 cells are filled, and a full board holds 5 "
    "marks of seat 0 and 4 of seat 1.",
    [f"{LINES}::filledCells"],
    _LINES_BASE,
    _LINES_WF,
    "(and (bvule filled #x09) (=> (= filled #x09) (and (= first #x05) (= second #x04))))",
    lean="TevmGames.Lines.cnt_two_le",
)

theorem(
    "lines_full_board_is_terminal",
    "A full board is never running, so no game needs a tenth move.",
    [f"{LINES}::outcome"],
    _LINES_BASE,
    _LINES_WF + ["(= filled #x09)"],
    "(not (= outcome #x00))",
    lean="TevmGames.Lines.full_board_terminal, playout_at_most_nine",
)

# --- games/volley.zig -------------------------------------------------------

VOLLEY_LINES = [
    tuple(row * 5 + column + step * stride for step in range(4))
    for row in range(5) for column in range(5)
    for stride, fits in ((1, column < 2), (5, row < 2), (6, row < 2 and column < 2), (4, row < 2 and column >= 3))
    if fits
]


def _v_count(prefix: str, value: int) -> str:
    return "(bvadd " + " ".join(f"(ite (= {prefix}{i} {bv(value, 8)}) #x01 #x00)" for i in range(25)) + ")"


def _v_owned(prefix: str, line: Tuple[int, ...]) -> str:
    first = f"{prefix}{line[0]}"
    return f"(and (not (= {first} #x00)) " + " ".join(f"(= {first} {prefix}{i})" for i in line[1:]) + ")"


def _v_open(prefix: str, row: int) -> str:
    return "(or " + " ".join(f"(= {prefix}{row * 5 + i} #x00)" for i in range(5)) + ")"


def _v_row_open(prefix: str, row: str) -> str:
    return conj([f"(=> (= {row} {bv(r, 8)}) {_v_open(prefix, r)})" for r in range(5)])


def _v_wellformed(prefix: str, first: str, second: str, row: str) -> List[str]:
    return [f"(bvule {prefix}{i} #x02)" for i in range(25)] + [
        f"(or (= {first} {second}) (= {first} (bvadd {second} #x01)))",
        f"(not (or (bvugt {row} #x05) (and (= {first} #x00) (not (= {row} #x05)))))",
        _v_row_open(prefix, row),
    ]


_v_selected = "#x00"
for _i in reversed(range(25)):
    _v_selected = f"(ite (= cell {bv(_i, 8)}) c{_i} {_v_selected})"
_v_next_open = "false"
for _i in reversed(range(5)):
    _v_next_open = f"(ite (= (bvurem cell #x05) {bv(_i, 8)}) {_v_open('n', _i)} {_v_next_open})"

_VOLLEY_STEP = "\n".join([
    declare(" ".join(f"c{i}" for i in range(25)) + " row cell", 8),
    declare("seat", 32),
    f"(define-fun first () (_ BitVec 8) {_v_count('c', 1)})",
    f"(define-fun second () (_ BitVec 8) {_v_count('c', 2)})",
    "(define-fun filled () (_ BitVec 8) (bvadd first second))",
    "(define-fun mark () (_ BitVec 8) ((_ extract 7 0) (bvadd seat #x00000001)))",
    f"(define-fun selected () (_ BitVec 8) {_v_selected})",
] + [f"(define-fun n{i} () (_ BitVec 8) (ite (= cell {bv(i, 8)}) mark c{i}))" for i in range(25)] + [
    f"(define-fun first2 () (_ BitVec 8) {_v_count('n', 1)})",
    f"(define-fun second2 () (_ BitVec 8) {_v_count('n', 2)})",
    f"(define-fun row2 () (_ BitVec 8) (ite {_v_next_open} (bvurem cell #x05) #x05))",
])
_VOLLEY_LEGAL = _v_wellformed("c", "first", "second", "row") + [
    f"(not {_v_owned('c', line)})" for line in VOLLEY_LINES
] + [
    "(not (= filled #x19))",
    "(not (or (bvslt seat #x00000000) (bvsgt seat #x00000001)))",
    "(= ((_ zero_extend 24) (bvurem filled #x02)) seat)",
    "(not (bvuge cell #x19))",
    "(not (and (not (= row #x05)) (not (= (bvudiv cell #x05) row))))",
    "(= selected #x00)",
]
_VOLLEY_SOURCES = [f"{VOLLEY}::{name}" for name in ("step", "filledCells", "rowOpen", "outcome")]

theorem(
    "volley_step_keeps_cells_and_row_wellformed",
    "An accepted step leaves cells 0..2 and a row byte `filledCells` accepts: at most 5, never set "
    "on a board without a seat 0 stone, and naming an open row whenever it names one.",
    _VOLLEY_SOURCES,
    _VOLLEY_STEP,
    _VOLLEY_LEGAL,
    conj([f"(bvule n{i} #x02)" for i in range(25)] + [
        "(bvule row2 #x05)",
        "(or (= row2 #x05) " + " ".join(f"(= n{i} #x01)" for i in range(25)) + ")",
        _v_row_open("n", "row2"),
    ]),
)


_cells = range(25)
theorem(
    "volley_step_keeps_counts_wellformed",
    "An accepted step fills exactly one more cell and keeps seat 0 level with seat 1 or one ahead. "
    "Linear integer arithmetic: a_i and b_i say that cell i holds a seat 0 or seat 1 stone, and "
    "d_i says that the move names cell i, which is empty.",
    [f"{VOLLEY}::step", f"{VOLLEY}::filledCells"],
    "\n".join([f"(declare-const {name}{i} Int)" for name in "abd" for i in _cells] + ["(declare-const seat Int)"]
              + [f"(define-fun {total} () Int (+ {' '.join(f'{name}{i}' for i in _cells)}))"
                 for total, name in (("first", "a"), ("second", "b"), ("named", "d"))]
              + [f"(define-fun {total} () Int (ite (= seat {seat}) (+ {' '.join(f'(+ {name}{i} d{i})' for i in _cells)}) {old}))"
                 for total, name, seat, old in (("first2", "a", 0, "first"), ("second2", "b", 1, "second"))]),
    [f"(and (<= 0 {name}{i}) (<= {name}{i} 1))" for name in "abd" for i in _cells]
    + [f"(<= (+ a{i} b{i} d{i}) 1)" for i in _cells]
    + ["(= named 1)", "(or (= first second) (= first (+ second 1)))", "(or (= seat 0) (= seat 1))",
       "(= (mod (+ first second) 2) seat)"],
    "(and (or (= first2 second2) (= first2 (+ second2 1))) (= (+ first2 second2) (+ first second 1)))",
    logic="QF_LIA",
)

theorem(
    "volley_no_player_is_ever_stuck",
    "After an accepted step that leaves an empty cell, the next player has a legal cell: an empty "
    "one in the named row, or any empty one when no row is named.",
    _VOLLEY_SOURCES,
    _VOLLEY_STEP,
    _VOLLEY_LEGAL + ["(or " + " ".join(f"(= n{i} #x00)" for i in range(25)) + ")"],
    "(or " + " ".join(
        f"(and (= n{i} #x00) (or (= row2 #x05) (= row2 {bv(i // 5, 8)})))" for i in range(25)) + ")",
)

theorem(
    "volley_only_the_mover_can_own_a_line",
    "After an accepted step every owned line of four belongs to the seat that moved, so a move can "
    "never hand a line to the opponent and the scan order of `wins` cannot change the winner.",
    _VOLLEY_SOURCES,
    _VOLLEY_STEP,
    _VOLLEY_LEGAL,
    conj([f"(=> {_v_owned('n', line)} (= n{line[0]} mark))" for line in VOLLEY_LINES]),
)

# --- contracts/src/GameLobby.sol --------------------------------------------

# The ledger theorems use linear integer arithmetic. Every uint256 is an integer in
# 0..2^256-1, and a checked Solidity operation reverts exactly when its exact integer result
# leaves that range, so each claim names the range facts that keep the transaction alive.
_M = str(1 << 256)


def _uints(names: str) -> Tuple[str, List[str]]:
    listed = names.split()
    decls = "\n".join(f"(declare-const {n} Int)" for n in listed)
    return decls, [f"(and (<= 0 {n}) (< {n} {_M}))" for n in listed]


_INV = "(= balance (+ escrowed total))"

_decls, _ranges = _uints("balance escrowed total value")
theorem(
    "lobby_escrow_deposit_conservation",
    "`create` and `join`: the checked `escrowed += msg.value` cannot revert, and the contract "
    "balance still equals escrow plus credits.",
    [f"{LOBBY}::create", f"{LOBBY}::join"],
    _decls,
    _ranges + [_INV, f"(< (+ balance value) {_M})"],
    f"(and (< (+ escrowed value) {_M}) (= (+ balance value) (+ (+ escrowed value) total)))",
    lean="TevmGames.Lobby.create_inv, join_inv",
    logic="QF_LIA",
)

_decls, _ranges = _uints("balance escrowed total fee other credit")
theorem(
    "lobby_settle_conservation",
    "`settle` on an active game: `feePerSeat * 2`, `escrowed -= total` and both credit additions "
    "cannot revert, and the balance still equals escrow plus credits.",
    [f"{LOBBY}::settle", f"{LOBBY}::_finalize", f"{LOBBY}::_credit"],
    _decls,
    _ranges + [_INV, "(= escrowed (+ other fee fee))", "(<= credit total)"],
    f"(and (< (* 2 fee) {_M}) (>= escrowed (* 2 fee)) (< (+ credit (* 2 fee)) {_M})"
    f" (< (+ total (* 2 fee)) {_M}) (= balance (+ (- escrowed (* 2 fee)) (+ total (* 2 fee)))))",
    lean="TevmGames.Lobby.settle_inv, settle_live",
    logic="QF_LIA",
)

_decls, _ranges = _uints("balance escrowed total fee other credit0 credit1")
theorem(
    "lobby_refund_expired_conservation",
    "`refundExpired` on an active game: `escrowed -= feePerSeat * 2` and both seat credits cannot "
    "revert, and the balance still equals escrow plus credits.",
    [f"{LOBBY}::refundExpired", f"{LOBBY}::_credit"],
    _decls,
    _ranges + [_INV, "(= escrowed (+ other fee fee))", "(<= credit0 total)", "(<= credit1 total)"],
    f"(and (< (* 2 fee) {_M}) (>= escrowed (* 2 fee)) (< (+ credit0 fee) {_M}) (< (+ credit1 fee) {_M})"
    f" (< (+ total fee fee) {_M}) (= balance (+ (- escrowed (* 2 fee)) (+ (+ total fee) fee))))",
    lean="TevmGames.Lobby.refundExpired_inv, refundExpired_live",
    logic="QF_LIA",
)

_decls, _ranges = _uints("balance escrowed total fee other credit")
theorem(
    "lobby_refund_unfilled_conservation",
    "`refundUnfilled` on an open game: `escrowed -= feePerSeat` and the seat credit cannot "
    "revert, and the balance still equals escrow plus credits.",
    [f"{LOBBY}::refundUnfilled", f"{LOBBY}::_credit"],
    _decls,
    _ranges + [_INV, "(= escrowed (+ other fee))", "(<= credit total)"],
    f"(and (>= escrowed fee) (< (+ credit fee) {_M}) (< (+ total fee) {_M})"
    " (= balance (+ (- escrowed fee) (+ total fee))))",
    lean="TevmGames.Lobby.refundUnfilled_inv, refundUnfilled_live",
    logic="QF_LIA",
)

_decls, _ranges = _uints("balance escrowed total amount")
theorem(
    "lobby_withdraw_conservation",
    "`_withdrawTo`: the contract always holds the credit it sends, `totalCredits -= amount` cannot "
    "revert, and the balance still equals escrow plus credits.",
    [f"{LOBBY}::_withdrawTo"],
    _decls,
    _ranges + [_INV, "(<= amount total)", "(not (= amount 0))"],
    "(and (<= amount balance) (>= total amount) (= (- balance amount) (+ escrowed (- total amount))))",
    lean="TevmGames.Lobby.withdraw_inv",
    logic="QF_LIA",
)

theorem(
    "lobby_settle_and_expiry_refund_exclusive",
    "At every block timestamp exactly one of `settle` and `refundExpired` passes its deadline "
    "check, so an active game is never open to both.",
    [f"{LOBBY}::settle", f"{LOBBY}::refundExpired"],
    declare("timestamp", 256) + "\n" + declare("deadline", 64),
    [],
    "(let ((d ((_ zero_extend 192) deadline)))"
    " (xor (not (bvugt timestamp d)) (not (bvule timestamp d))))",
    lean="TevmGames.Lobby.settle_refund_exclusive",
)

theorem(
    "lobby_join_and_stranger_refund_exclusive",
    "At every block timestamp exactly one of `join` and a refund by someone other than the seated "
    "player passes the join-deadline check.",
    [f"{LOBBY}::join", f"{LOBBY}::refundUnfilled"],
    declare("timestamp", 256) + "\n" + declare("deadline", 64) + "\n" + declare("sender seated", 160),
    ["(not (= sender seated))"],
    "(let ((d ((_ zero_extend 192) deadline)))"
    " (xor (not (bvugt timestamp d)) (not (and (not (= sender seated)) (bvule timestamp d)))))",
)

theorem(
    "lobby_status_lifecycle",
    "Status only moves forward (Open to Active or Refunded, Active to Settled or Refunded), and a "
    "Settled or Refunded game passes no status check, so its fees leave escrow at most once.",
    [f"{LOBBY}::join", f"{LOBBY}::refundUnfilled", f"{LOBBY}::refundExpired", f"{LOBBY}::settle",
     f"{LOBBY}::_finalize"],
    declare("status", 8),
    ["(bvule status #x04)"],
    "(let ((join (= status #x01)) (refund_unfilled (= status #x01)) (refund_expired (= status #x02))"
    " (settle (= status #x02)))"
    " (and (=> (or (= status #x03) (= status #x04)) (not (or join refund_unfilled refund_expired settle)))"
    " (=> join (bvugt #x02 status)) (=> refund_unfilled (bvugt #x04 status))"
    " (=> refund_expired (bvugt #x04 status)) (=> settle (bvugt #x03 status))))",
    lean="TevmGames.Lobby.terminal_absorbing, no_double_settlement, no_settlement_after_refund",
)

theorem(
    "lobby_claim_accepts_exactly_terminal_codes",
    "`_checkClaim` accepts a result exactly when it is a code the game ABI can return (at most 3) "
    "and the game is over (not 0).",
    [f"{LOBBY}::_checkClaim", f"{ABI}::Game"],
    declare("result", 8),
    [],
    "(= (not (or (= result #x00) (bvugt result #x03))) (and (not (bvugt result #x03)) (not (= result #x00))))",
)

theorem(
    "lobby_deadline_checked_add_opens_window",
    "When the checked uint64 add of a deadline does not revert, the deadline is strictly after "
    "the current timestamp, so a new game can be joined and a new channel can be settled.",
    [f"{LOBBY}::create", f"{LOBBY}::join"],
    declare("timestamp", 256) + "\n" + declare("window", 64),
    [
        "(bvult timestamp (_ bv18446744073709551616 256))",
        "(not (= window (_ bv0 64)))",
        "(= ((_ extract 64 64) (bvadd ((_ zero_extend 1) ((_ extract 63 0) timestamp)) ((_ zero_extend 1) window))) #b0)",
    ],
    "(let ((deadline (bvadd ((_ extract 63 0) timestamp) window)))"
    " (and (not (bvugt timestamp ((_ zero_extend 192) deadline)))"
    " (bvugt ((_ zero_extend 192) deadline) timestamp)))",
)

theorem(
    "lobby_join_seat_index",
    "`join` picks seat 0 or 1 and reads the other seat with `1 - seat`, which cannot underflow "
    "and always names the other index.",
    [f"{LOBBY}::join"],
    declare("seat0", 160),
    [],
    "(let ((seat (ite (= seat0 (_ bv0 160)) (_ bv0 256) (_ bv1 256))))"
    " (and (bvule seat (_ bv1 256)) (bvule (bvsub (_ bv1 256) seat) (_ bv1 256))"
    " (not (= (bvsub (_ bv1 256) seat) seat))))",
    lean="TevmGames.Lobby.join_distinct_seats",
)

# --- channel/Channel.vibe, channel/Journal.vibe ------------------------------

theorem(
    "channel_turn_counter_fits",
    "A replayed log holds at most 16384 events, so every turn number is exact in a JavaScript "
    "number, fits the signed uint64 field, and `turn + 1` never wraps.",
    [f"{CHANNEL}::accept", f"{CHANNEL}::propose", f"{JOURNAL}::replayArchiveFrame"],
    declare("turn events", 64),
    ["(bvule events #x0000000000004000)", "(bvult turn events)"],
    "(let ((next (bvadd turn #x0000000000000001)))"
    " (and (bvugt next turn) (bvule next events) (bvult next #x0020000000000000)))",
    lean="TevmGames.Channel.replay_turn",
)

# ---------------------------------------------------------------------------
# Emission
# ---------------------------------------------------------------------------


def header(t: Theorem, kind: str, expected: str) -> str:
    lines = [f"; {t.name} ({kind})", "; " + t.title, "; Sources: " + ", ".join(t.sources)]
    if t.lean:
        lines.append("; Lean: " + t.lean)
    lines.append(f"; Expected: {expected}")
    return "\n".join(lines)


def proof_text(t: Theorem) -> str:
    body = [header(t, "theorem", "unsat"), f"(set-logic {t.logic})", t.decls]
    body += [f"(assert {h})" for h in t.hyps]
    body += [f"(assert (not {t.claim}))", "(check-sat)", ""]
    return "\n".join(body)


def vacuity_text(t: Theorem) -> str:
    body = [header(t, "hypotheses are consistent", "sat"), f"(set-logic {t.logic})", t.decls]
    body += [f"(assert {h})" for h in t.hyps]
    body += ["(check-sat)", ""]
    return "\n".join(body)


def expected_files(theorems: Sequence[Theorem]) -> Dict[Path, str]:
    files: Dict[Path, str] = {}
    for t in theorems:
        files[PROOFS / f"{t.name}.smt2"] = proof_text(t)
        if t.hyps:
            files[VACUITY / f"{t.name}.smt2"] = vacuity_text(t)
    return files


def on_disk() -> List[Path]:
    return sorted(PROOFS.glob("*.smt2")) + sorted(VACUITY.glob("*.smt2"))


def check_files() -> List[str]:
    """Problems with the committed proof files: stale, missing or unknown."""
    problems = []
    files = expected_files(THEOREMS)
    for path, text in files.items():
        if not path.exists():
            problems.append(f"{path.relative_to(REPO)}: missing (run the suite to write it)")
        elif path.read_text() != text:
            problems.append(f"{path.relative_to(REPO)}: differs from the generator (run the suite to rewrite it)")
    for path in on_disk():
        if path not in files:
            problems.append(f"{path.relative_to(REPO)}: no theorem writes this file")
    return problems


def write_files() -> None:
    files = expected_files(THEOREMS)
    VACUITY.mkdir(parents=True, exist_ok=True)
    for path in on_disk():
        if path not in files:
            path.unlink()
    for path, text in files.items():
        path.write_text(text)


# ---------------------------------------------------------------------------
# Pins
# ---------------------------------------------------------------------------


def all_sources() -> List[str]:
    return sorted({source for t in THEOREMS for source in t.sources})


def current_pins(repo: Path) -> Tuple[Dict[str, str], List[str]]:
    pins, problems = {}, []
    for key in all_sources():
        try:
            pins[key] = fn_hash(repo, key)
        except (LookupError, OSError, ValueError) as error:
            problems.append(f"{key}: {error}")
    return pins, problems


def check_pins(repo: Path = REPO, pins_file: Path = PINS_FILE) -> List[str]:
    """Problems with the pins: a missing file, a changed function, a missing or stale entry."""
    pins, problems = current_pins(repo)
    if not pins_file.exists():
        return problems + [f"{pins_file.name} is missing; only --update-pins creates it"]
    try:
        recorded = json.loads(pins_file.read_text())
    except ValueError as error:
        return problems + [f"{pins_file.name} is not JSON: {error}"]
    for key, digest in pins.items():
        if key not in recorded:
            problems.append(f"{key}: not pinned")
        elif recorded[key] != digest:
            users = ", ".join(t.name for t in THEOREMS if key in t.sources)
            problems.append(f"{key}: source changed (pinned {recorded[key]}, now {digest}); review {users}")
    for key in recorded:
        if key not in pins and not any(p.startswith(key + ":") for p in problems):
            problems.append(f"{key}: pinned but no theorem models it")
    return problems


def update_pins() -> int:
    pins, problems = current_pins(REPO)
    if problems:
        print("\n".join("PIN ERROR " + p for p in problems))
        return 1
    PINS_FILE.write_text(json.dumps(pins, indent=2, sort_keys=True) + "\n")
    print(f"pinned {len(pins)} source functions in {PINS_FILE.relative_to(REPO)}")
    return 0


# ---------------------------------------------------------------------------
# Solving
# ---------------------------------------------------------------------------


def solve(text: str, timeout: int) -> str:
    """The solver's answer for `text`: `sat`, `unsat`, or a description of what went wrong."""
    z3 = shutil.which("z3")
    if not z3:
        return "z3 is not on PATH"
    with tempfile.NamedTemporaryFile("w", suffix=".smt2", delete=False) as handle:
        handle.write(text)
        path = handle.name
    try:
        done = subprocess.run([z3, f"-T:{timeout}", path], capture_output=True, text=True, timeout=timeout + 30)
    except subprocess.TimeoutExpired:
        return "timeout"
    finally:
        os.unlink(path)
    lines = done.stdout.strip().splitlines()
    answer = lines[0].strip() if lines else ""
    if answer in ("sat", "unsat") and len(lines) == 1 and done.returncode == 0:
        return answer
    return (done.stdout + done.stderr).strip().replace("\n", " ")[:200] or f"exit {done.returncode}"


def run_theorems(theorems: Sequence[Theorem], timeout: int, jobs: int) -> List[str]:
    """Runs every query. Returns one line per failure. Anything but the expected answer fails."""
    queries = []
    for t in theorems:
        queries.append((t.name, "unsat", proof_text(t)))
        if t.hyps:
            queries.append((t.name + " [vacuity]", "sat", vacuity_text(t)))
    failures = []
    def timed(query: Tuple[str, str, str]) -> Tuple[str, float]:
        started = time.monotonic()
        return solve(query[2], timeout), time.monotonic() - started

    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
        answers = list(pool.map(timed, queries))
    for (name, expected, _), (answer, seconds) in zip(queries, answers):
        ok = answer == expected
        print(f"  {'ok  ' if ok else 'FAIL'} {name}: {answer} ({seconds:.1f}s)")
        if not ok:
            failures.append(f"{name}: expected {expected}, got {answer}")
    return failures


# ---------------------------------------------------------------------------
# Self-test: the suite must fail closed
# ---------------------------------------------------------------------------


def self_test(timeout: int) -> int:
    failures = []

    def expect(label: str, condition: bool) -> None:
        print(f"  {'ok  ' if condition else 'FAIL'} {label}")
        if not condition:
            failures.append(label)

    recorded = json.loads(PINS_FILE.read_text())
    with tempfile.TemporaryDirectory() as scratch:
        scratch_dir = Path(scratch)
        # 1. A flipped pin is drift.
        flipped = dict(recorded)
        first = sorted(flipped)[0]
        flipped[first] = "0" * 16
        (scratch_dir / "flipped.json").write_text(json.dumps(flipped))
        expect("a flipped pin fails", any("source changed" in p for p in check_pins(REPO, scratch_dir / "flipped.json")))
        # 2. A missing pin file fails.
        expect("a missing pin file fails", bool(check_pins(REPO, scratch_dir / "absent.json")))
        # 3. A dropped pin fails.
        dropped = {k: v for k, v in recorded.items() if k != first}
        (scratch_dir / "dropped.json").write_text(json.dumps(dropped))
        expect("an unpinned source fails", any("not pinned" in p for p in check_pins(REPO, scratch_dir / "dropped.json")))
        # 4. A one-character edit of a modeled production function is drift.
        copy = scratch_dir / "repo"
        for key in all_sources():
            rel = key.split("::")[0]
            (copy / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPO / rel, copy / rel)
        target = copy / TAKEAWAY
        target.write_text(target.read_text().replace("take > 3", "take > 4"))
        drift = check_pins(copy, PINS_FILE)
        expect("an edited production function fails", any(p.startswith(f"{TAKEAWAY}::step: source changed") for p in drift))
        # 5. A renamed function fails instead of being skipped.
        target.write_text(target.read_text().replace("fn decode(", "fn decodeState("))
        expect("a removed production function fails", any("not found" in p for p in check_pins(copy, PINS_FILE)))
    # 6. A false claim is reported by the solver as a failure.
    wrong = dataclasses.replace(THEOREMS_BY_NAME["takeaway_step_u8_no_wrap"], name="mutant_false_claim",
                                hyps=tuple(h for h in _TAKE_GUARDS if "bvugt take remaining" not in h))
    expect("a theorem without its guard fails", bool(run_theorems([wrong], timeout, 1)))
    # 7. Contradictory hypotheses are reported by the vacuity query.
    vacuous = dataclasses.replace(THEOREMS_BY_NAME["takeaway_result_code_range"], name="mutant_vacuous",
                                  hyps=("(bvule remaining #x0d)", "(bvugt remaining #x0d)"))
    expect("contradictory hypotheses fail", bool(run_theorems([vacuous], timeout, 1)))
    print(f"self-test: {7 - len(failures)}/7 fail-closed checks passed")
    return 1 if failures else 0


THEOREMS_BY_NAME = {t.name: t for t in THEOREMS}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", "--check-pins", dest="check", action="store_true",
                    help="verify the pins and the committed proof files without a solver or any write")
    ap.add_argument("--update-pins", action="store_true", help="re-pin the modeled sources after review")
    ap.add_argument("--self-test", action="store_true", help="prove that drift and false claims fail")
    ap.add_argument("--emit-only", action="store_true", help="write the .smt2 files without solving")
    ap.add_argument("--list", action="store_true", help="list the theorems and exit")
    ap.add_argument("--only", default="", help="regex; solve only matching theorems")
    ap.add_argument("--timeout", type=int, default=120, help="per-query solver timeout in seconds")
    ap.add_argument("--jobs", type=int, default=os.cpu_count() or 1, help="parallel solver processes")
    args = ap.parse_args()

    if len(THEOREMS_BY_NAME) != len(THEOREMS):
        print("duplicate theorem name")
        return 1
    if args.list:
        for t in THEOREMS:
            print(f"{t.name}: {t.title}")
        return 0
    if args.update_pins:
        return update_pins()
    if args.self_test:
        return self_test(args.timeout)

    problems = ["PIN " + p for p in check_pins()]
    if args.check:
        problems += ["FILE " + p for p in check_files()]
        print("\n".join(problems))
        print(f"check: {len(THEOREMS)} theorems, {len(all_sources())} pinned source functions, "
              f"{len(problems)} problems")
        return 1 if problems else 0

    write_files()
    if args.emit_only:
        print(f"wrote {len(expected_files(THEOREMS))} files")
        return 1 if problems else 0
    selected = [t for t in THEOREMS if re.search(args.only, t.name)]
    if not selected:
        print("no theorem matches --only")
        return 1
    failures = run_theorems(selected, args.timeout, args.jobs)
    print("\n".join(problems))
    vacuity = sum(1 for t in selected if t.hyps)
    print(f"smt: {len(selected) - len({f.split(':')[0].replace(' [vacuity]', '') for f in failures})}/{len(selected)} "
          f"theorems proved, {vacuity} vacuity checks, {len(all_sources())} pinned source functions, "
          f"{len(problems)} pin problems")
    return 1 if failures or problems else 0


if __name__ == "__main__":
    sys.exit(main())
