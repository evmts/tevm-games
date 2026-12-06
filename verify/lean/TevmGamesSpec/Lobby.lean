/-!
# Lobby escrow ledger

Lean model of the money and status rules of `contracts/src/GameLobby.sol` for one game.
`other` is the escrow the contract holds for every other game. A transition returns
`none` where the contract reverts, including where Solidity's checked subtraction would.

Addresses are `Nat` values. 0 is the empty seat.
-/

namespace TevmGames.Lobby

inductive Status where
  | none
  | open_
  | active
  | settled
  | refunded
  deriving DecidableEq, Repr

structure Game where
  status : Status
  fee : Nat
  seat0 : Nat
  seat1 : Nat
  joinDeadline : Nat
  settleDeadline : Nat

structure State where
  balance : Nat
  escrowed : Nat
  totalCredits : Nat
  credits : Nat → Nat
  other : Nat
  game : Game

structure Config where
  hub : Nat
  payout : Nat
  joinWindow : Nat
  settleWindow : Nat

/-- The fees the contract holds for the game. -/
def held (g : Game) : Nat :=
  match g.status with
  | .open_ => g.fee
  | .active => 2 * g.fee
  | _ => 0

/-- The seat that paid while the game is open. -/
def seated (g : Game) : Nat := if g.seat0 = 0 then g.seat1 else g.seat0

/-- `_credit`. -/
def credit (s : State) (account amount : Nat) : State :=
  { s with
    credits := fun a => if a = account then s.credits a + amount else s.credits a
    totalCredits := s.totalCredits + amount }

/-- `create`: the caller takes `seat` and escrows exactly the fee. -/
def create (cfg : Config) (s : State) (sender fee value seat now : Nat) : Option State :=
  if s.game.status = .none ∧ seat ≤ 1 ∧ value = fee ∧ sender ≠ 0 then
    some { s with
      balance := s.balance + value
      escrowed := s.escrowed + value
      game := { status := .open_, fee := value,
                seat0 := if seat = 0 then sender else 0,
                seat1 := if seat = 0 then 0 else sender,
                joinDeadline := now + cfg.joinWindow, settleDeadline := 0 } }
  else none

/-- `join`: the other seat escrows the same fee and the channel opens. -/
def join (cfg : Config) (s : State) (sender value now : Nat) : Option State :=
  if s.game.status = .open_ ∧ now ≤ s.game.joinDeadline ∧ value = s.game.fee ∧
      seated s.game ≠ sender ∧ sender ≠ 0 then
    some { s with
      balance := s.balance + value
      escrowed := s.escrowed + value
      game := { s.game with
        status := .active
        seat0 := if s.game.seat0 = 0 then sender else s.game.seat0
        seat1 := if s.game.seat0 = 0 then s.game.seat1 else sender
        settleDeadline := now + cfg.settleWindow } }
  else none

/-- `refundUnfilled`: the seated player at any time, anyone after the join deadline. -/
def refundUnfilled (s : State) (sender now : Nat) : Option State :=
  if s.game.status = .open_ ∧ (sender = seated s.game ∨ now > s.game.joinDeadline) ∧
      s.game.fee ≤ s.escrowed then
    some (credit
      { s with escrowed := s.escrowed - s.game.fee, game := { s.game with status := .refunded } }
      (seated s.game) s.game.fee)
  else none

/-- `refundExpired`: both seats get their fee back after the settlement deadline. -/
def refundExpired (s : State) (now : Nat) : Option State :=
  if s.game.status = .active ∧ now > s.game.settleDeadline ∧ 2 * s.game.fee ≤ s.escrowed then
    some (credit (credit
      { s with escrowed := s.escrowed - 2 * s.game.fee, game := { s.game with status := .refunded } }
      s.game.seat0 s.game.fee) s.game.seat1 s.game.fee)
  else none

/-- `settle`: the hub settles a terminal result up to the deadline. Both fees go to the payout recipient. -/
def settle (cfg : Config) (s : State) (sender now code : Nat) : Option State :=
  if s.game.status = .active ∧ now ≤ s.game.settleDeadline ∧ 1 ≤ code ∧ code ≤ 3 ∧
      sender = cfg.hub ∧ 2 * s.game.fee ≤ s.escrowed then
    some (credit
      { s with escrowed := s.escrowed - 2 * s.game.fee, game := { s.game with status := .settled } }
      cfg.payout (2 * s.game.fee))
  else none

/-- `withdraw`: sends the whole credit of `account` out of the contract. -/
def withdraw (s : State) (account : Nat) : Option State :=
  if s.credits account ≠ 0 ∧ s.credits account ≤ s.totalCredits ∧ s.credits account ≤ s.balance then
    some { s with
      balance := s.balance - s.credits account
      totalCredits := s.totalCredits - s.credits account
      credits := fun a => if a = account then 0 else s.credits a }
  else none

/-- The contract's ETH equals escrow plus credits, and escrow covers this game's fees. -/
def Inv (s : State) : Prop :=
  s.balance = s.escrowed + s.totalCredits ∧ s.escrowed = s.other + held s.game

end TevmGames.Lobby
