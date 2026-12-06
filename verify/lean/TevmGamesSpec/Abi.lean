/-!
# Game ABI, version 1

Lean model of `games/abi.zig`. A game is a WebAssembly module with five `i32` exports. The
host writes the state at `game_buffer()` and the move 4096 bytes later, then calls
`game_step(stateLen, seat, moveLen)`. A negative return value rejects the call.

Bytes are modelled as `Nat` values below 256. Lengths and the seat are `Int` because the
exports take raw `i32` arguments.
-/

namespace TevmGames

/-- `abi.Reject`, in declaration order. -/
inductive Reject where
  | badLength
  | badState
  | badSeat
  | badMove
  | notYourTurn
  | cellTaken
  | gameOver
  deriving DecidableEq, Repr

/-- `abi.reject`: the negative `i32` a rejected call returns. -/
def Reject.code : Reject → Int
  | .badLength => -1
  | .badState => -2
  | .badSeat => -3
  | .badMove => -4
  | .notYourTurn => -5
  | .cellTaken => -6
  | .gameOver => -7

/-- `abi.state_max`. -/
abbrev stateMax : Nat := 4096

/-- `abi.move_max`. -/
abbrev moveMax : Nat := 1024

/-- `abi.bounded`: a length argument is accepted only inside `0..=max`. -/
def bounded (len : Int) (max : Nat) : Option Nat :=
  if len < 0 then none else if len.toNat > max then none else some len.toNat

/--
The `len` bytes a game reads from a region the host wrote `bytes` into. Every call runs in
a fresh instance, so the bytes after the host's write are zero.
-/
def window (bytes : List Nat) (len : Nat) : List Nat :=
  (bytes ++ List.replicate len 0).take len

/-- The three functions a rules file declares (`initial`, `step`, `result`). -/
structure Rules where
  initial : List Nat
  step : List Nat → Int → List Nat → Except Reject (List Nat)
  result : List Nat → Except Reject Nat

/-- What a host observes: the returned `i32` and the bytes it may read back. -/
structure Outcome where
  status : Int
  output : List Nat
  deriving DecidableEq, Repr

/-- `abi.written`: a state longer than 4096 bytes is reported as `BadState`. -/
def emit (next : List Nat) : Outcome :=
  if next.length > 4096 then ⟨Reject.badState.code, []⟩ else ⟨(next.length : Int), next⟩

/-- `Game(Rules).initial`. -/
def gameInitial (r : Rules) : Outcome :=
  emit r.initial

/-- `Game(Rules).step`. -/
def gameStep (r : Rules) (stateLen : Int) (stateBytes : List Nat) (seat : Int) (moveLen : Int)
    (moveBytes : List Nat) : Outcome :=
  match bounded stateLen 4096, bounded moveLen 1024 with
  | some used, some sent =>
    match r.step (window stateBytes used) seat (window moveBytes sent) with
    | .ok next => emit next
    | .error e => ⟨e.code, []⟩
  | _, _ => ⟨Reject.badLength.code, []⟩

/-- `Game(Rules).result`. -/
def gameResult (r : Rules) (stateLen : Int) (stateBytes : List Nat) : Outcome :=
  match bounded stateLen 4096 with
  | some used =>
    match r.result (window stateBytes used) with
    | .ok code => if code > 3 then ⟨Reject.badState.code, []⟩ else ⟨(code : Int), []⟩
    | .error e => ⟨e.code, []⟩
  | none => ⟨Reject.badLength.code, []⟩

end TevmGames
