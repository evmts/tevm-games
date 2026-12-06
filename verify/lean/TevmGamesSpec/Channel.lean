import TevmGamesSpec.Abi

/-!
# Channel replay

Lean model of `channel/Channel.vibe` (`openChannel`, `propose`, `accept`) and of the saved
log replay in `channel/Journal.vibe` (`replayArchiveFrame`).

Signatures are outside this model: `accept` here is the part of the protocol that runs
after the signer check. `hash prev turn seat data state result` stands for the EIP-712
hash of the signed `Move`, which becomes the head the next player signs.

A log is stored newest event first, so `e :: older` extends `older` by `e`.
-/

namespace TevmGames.Channel

structure Event where
  seat : Nat
  data : List Nat
  deriving DecidableEq, Repr

structure Frame where
  turn : Nat
  head : Nat
  state : List Nat
  result : Nat
  deriving DecidableEq, Repr

/-- The hash of a signed move: previous head, turn, seat, move data, next state, result. -/
abbrev Hash := Nat → Nat → Nat → List Nat → List Nat → Nat → Nat

/-- `openChannel`: turn 0, the initial state, and the opening hash as the first head. -/
def openChannel (r : Rules) (opening : Nat) : Option Frame :=
  match r.result r.initial with
  | .ok code => some { turn := 0, head := opening, state := r.initial, result := code }
  | .error _ => none

/-- `accept`: a move extends an open channel only when the rules replay accepts it. -/
def accept (r : Rules) (hash : Hash) (f : Frame) (e : Event) : Option Frame :=
  if f.result = 0 ∧ e.seat ≤ 1 then
    match r.step f.state (e.seat : Int) e.data with
    | .ok next =>
      match r.result next with
      | .ok code =>
        some { turn := f.turn + 1, head := hash f.head (f.turn + 1) e.seat e.data next code,
               state := next, result := code }
      | .error _ => none
    | .error _ => none
  else none

/-- `replayArchiveFrame`: opens the channel, then accepts every saved event in order. -/
def replay (r : Rules) (hash : Hash) (opening : Nat) : List Event → Option Frame
  | [] => openChannel r opening
  | e :: older =>
    match replay r hash opening older with
    | some f => accept r hash f e
    | none => none

end TevmGames.Channel
