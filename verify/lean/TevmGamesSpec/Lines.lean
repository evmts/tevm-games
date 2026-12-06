import TevmGamesSpec.Abi

/-!
# Lines

Lean model of `games/lines.zig`: three in a row on a 3x3 board. The state is 9 bytes,
row-major, each 0 (empty) or `seat + 1`. A move is one byte, the cell index. The turn is
derived from the number of filled cells. The checks run in the order the Zig source runs
them, so the reject codes agree.
-/

namespace TevmGames.Lines

/-- A board maps a cell index to its byte. Cells past the ninth are 0. -/
abbrev Board := Nat → Nat

/-- The byte at `i`, or 0 past the end. -/
def nth : List Nat → Nat → Nat
  | [], _ => 0
  | x :: _, 0 => x
  | _ :: xs, i + 1 => nth xs i

def ofBytes (bytes : List Nat) : Board := fun i => nth bytes i

def toBytes (b : Board) : List Nat := [b 0, b 1, b 2, b 3, b 4, b 5, b 6, b 7, b 8]

/-- The board after writing `v` to cell `c`. -/
def upd (b : Board) (c v : Nat) : Board := fun i => if i = c then v else b i

/-- How many of the first `n` cells hold `p`. -/
def cnt (b : Board) (p : Nat) : Nat → Nat
  | 0 => 0
  | n + 1 => cnt b p n + (if b n = p then 1 else 0)

/-- Whether each of the first `n` cells is 0, 1 or 2. -/
def allLe2 (b : Board) : Nat → Bool
  | 0 => true
  | n + 1 => allLe2 b n && decide (b n ≤ 2)

def filled (b : Board) : Nat := cnt b 1 9 + cnt b 2 9

/-- `lines.wins`, in source order. -/
def wins : List (Nat × Nat × Nat) :=
  [(0, 1, 2), (3, 4, 5), (6, 7, 8), (0, 3, 6), (1, 4, 7), (2, 5, 8), (0, 4, 8), (2, 4, 6)]

/-- `lines.filledCells`: the number of filled cells of a well-formed board. -/
def filledCells (bytes : List Nat) : Except Reject Nat :=
  if bytes.length = 9 then
    if allLe2 (ofBytes bytes) 9 then
      if cnt (ofBytes bytes) 1 9 = cnt (ofBytes bytes) 2 9 ∨
          cnt (ofBytes bytes) 1 9 = cnt (ofBytes bytes) 2 9 + 1 then
        .ok (filled (ofBytes bytes))
      else .error .badState
    else .error .badState
  else .error .badState

/-- The owner of one line, when all three cells hold the same non-empty byte. -/
def lineOwner (b : Board) (l : Nat × Nat × Nat) : Option Nat :=
  if b l.1 ≠ 0 ∧ b l.1 = b l.2.1 ∧ b l.1 = b l.2.2 then some (b l.1) else none

/-- The owner of the first owned line, scanning in source order. -/
def firstOwner (b : Board) : List (Nat × Nat × Nat) → Option Nat
  | [] => none
  | l :: ls =>
    match lineOwner b l with
    | some o => some o
    | none => firstOwner b ls

/-- `lines.outcome`: 0 running, 1 seat 0 won, 2 seat 1 won, 3 draw. -/
def outcome (b : Board) (filledCount : Nat) : Nat :=
  match firstOwner b wins with
  | some o => o
  | none => if filledCount = 9 then 3 else 0

/-- `lines.initial`. -/
def initial : List Nat := [0, 0, 0, 0, 0, 0, 0, 0, 0]

/-- `lines.step`. -/
def step (state : List Nat) (seat : Int) (move : List Nat) : Except Reject (List Nat) :=
  match filledCells state with
  | .error e => .error e
  | .ok f =>
    if outcome (ofBytes state) f ≠ 0 then .error .gameOver
    else if seat < 0 ∨ seat > 1 then .error .badSeat
    else if ((f % 2 : Nat) : Int) ≠ seat then .error .notYourTurn
    else
      match move with
      | [c] =>
        if c ≥ 9 then .error .badMove
        else if ofBytes state c ≠ 0 then .error .cellTaken
        else .ok (toBytes (upd (ofBytes state) c (seat.toNat + 1)))
      | _ => .error .badMove

/-- `lines.result`. -/
def result (state : List Nat) : Except Reject Nat :=
  match filledCells state with
  | .error e => .error e
  | .ok f => .ok (outcome (ofBytes state) f)

def rules : Rules := { initial := initial, step := step, result := result }

/-- Plays `moves` in order from `state`. Any rejected move rejects the playout. -/
def run : List Nat → List (Int × List Nat) → Except Reject (List Nat)
  | state, [] => .ok state
  | state, (seat, move) :: rest =>
    match step state seat move with
    | .ok next => run next rest
    | .error e => .error e

end TevmGames.Lines
