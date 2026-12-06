import TevmGamesSpec.Abi

/-!
# Takeaway

Lean model of `games/takeaway.zig`. The state is `[remaining, nextSeat]`. A move is one
byte, the amount taken (1 to 3, at most `remaining`). Whoever takes the last one wins.
The checks run in the order the Zig source runs them, so the reject codes agree.
-/

namespace TevmGames.Takeaway

/-- `takeaway.pile`. `step` and `result` spell the bound out as 13. -/
abbrev pile : Nat := 13

/-- `takeaway.initial`. -/
def initial : List Nat := [pile, 0]

/-- The pile size of a state, or 0 for a malformed state. -/
def remaining : List Nat → Nat
  | r :: _ => r
  | [] => 0

/-- `takeaway.step`. -/
def step (state : List Nat) (seat : Int) (move : List Nat) : Except Reject (List Nat) :=
  match state with
  | [r, s] =>
    if r > 13 ∨ s > 1 then .error .badState
    else if r = 0 then .error .gameOver
    else if seat < 0 ∨ seat > 1 then .error .badSeat
    else if seat ≠ (s : Int) then .error .notYourTurn
    else
      match move with
      | [t] => if t = 0 ∨ t > 3 ∨ t > r then .error .badMove else .ok [r - t, 1 - s]
      | _ => .error .badMove
  | _ => .error .badState

/-- `takeaway.result`: 0 running, 1 seat 0 won, 2 seat 1 won. -/
def result (state : List Nat) : Except Reject Nat :=
  match state with
  | [r, s] =>
    if r > 13 ∨ s > 1 then .error .badState
    else if r ≠ 0 then .ok 0
    else .ok (2 - s)
  | _ => .error .badState

def rules : Rules := { initial := initial, step := step, result := result }

/-- Plays `moves` in order from `state`. Any rejected move rejects the playout. -/
def run : List Nat → List (Int × List Nat) → Except Reject (List Nat)
  | state, [] => .ok state
  | state, (seat, move) :: rest =>
    match step state seat move with
    | .ok next => run next rest
    | .error e => .error e

end TevmGames.Takeaway
