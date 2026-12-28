import TevmGamesSpec.Abi

/-!
# Game ABI theorems

Properties of the wrapper in `games/abi.zig` that hold for every rules file.
-/

namespace TevmGames

/-- Every reject code is one of the seven negative values -7..-1. -/
theorem Reject.code_range (e : Reject) : -7 ≤ e.code ∧ e.code < 0 := by
  cases e <;> decide

/-- Distinct reject reasons return distinct codes. -/
theorem Reject.code_injective (a b : Reject) (h : a.code = b.code) : a = b := by
  cases a <;> cases b <;> first | rfl | exact absurd h (by decide)

/-- An accepted length is the `i32` argument itself, is non-negative and is at most `max`. -/
theorem bounded_some {len : Int} {max n : Nat} (h : bounded len max = some n) :
    0 ≤ len ∧ (n : Int) = len ∧ n ≤ max := by
  unfold bounded at h
  repeat' split at h
  all_goals first
    | (cases h; done)
    | (injection h with h; omega)

/-- A length is refused exactly when it is negative or above `max`. -/
theorem bounded_none_iff {len : Int} {max : Nat} :
    bounded len max = none ↔ (len < 0 ∨ (max : Int) < len) := by
  unfold bounded
  constructor
  · intro h
    repeat' split at h
    all_goals first
      | omega
      | (cases h; done)
  · intro h
    repeat' split
    all_goals first
      | rfl
      | omega

/-- The move slice `buffer[4096..][0..sent]` ends inside the 5120-byte workspace. -/
theorem move_slice_in_workspace {len : Int} {sent : Nat} (h : bounded len 1024 = some sent) :
    4096 + sent ≤ 4096 + 1024 := by
  have := bounded_some h
  omega

/-- The state slice `buffer[0..used]` never reaches the move region. -/
theorem state_slice_below_move {len : Int} {used : Nat} (h : bounded len 4096 = some used) :
    used ≤ 4096 := by
  have := bounded_some h
  omega

/-- A game reads exactly the number of bytes it was told to read. -/
theorem window_length (bytes : List Nat) (n : Nat) : (window bytes n).length = n := by
  simp [window] <;> omega

/-- When the host passes the length of what it wrote, the game reads those bytes. -/
theorem window_self (bytes : List Nat) : window bytes bytes.length = bytes := by
  simp [window]

/-- Once the host has written at least `len` bytes, further bytes cannot affect the window. -/
theorem window_suffix_irrelevant (bytes suffix : List Nat) (len : Nat) (h : len ≤ bytes.length) :
    window (bytes ++ suffix) len = window bytes len := by
  unfold window
  rw [List.append_assoc, List.take_append_of_le_length h, List.take_append_of_le_length h]

/--
`abi.written`: the status of a written state is its length, at most 4096, and the host
reads back exactly the state. Otherwise the status is `BadState` and nothing is read.
-/
theorem emit_status (next : List Nat) :
    (-7 ≤ (emit next).status ∧ (emit next).status ≤ 4096) ∧
    (0 ≤ (emit next).status →
      (emit next).status = ((emit next).output.length : Int) ∧ (emit next).output = next) ∧
    ((emit next).status < 0 → (emit next).output = []) := by
  unfold emit
  split
  · refine ⟨⟨?_, ?_⟩, ?_, ?_⟩ <;> simp [Reject.code]
  · dsimp only
    exact ⟨⟨by omega, by omega⟩, fun _ => ⟨rfl, rfl⟩, fun h => by omega⟩

/-- `game_initial` returns a value in -7..=4096 for every rules file. -/
theorem gameInitial_status_range (r : Rules) :
    -7 ≤ (gameInitial r).status ∧ (gameInitial r).status ≤ 4096 :=
  (emit_status r.initial).1

/--
`game_step` returns a value in -7..=4096 for every rules file and every `i32` argument,
so a host never sees a step length above the 4096-byte state limit.
-/
theorem gameStep_status_range (r : Rules) (stateLen : Int) (state : List Nat) (seat moveLen : Int)
    (move : List Nat) :
    -7 ≤ (gameStep r stateLen state seat moveLen move).status ∧
      (gameStep r stateLen state seat moveLen move).status ≤ 4096 := by
  unfold gameStep
  split
  · split
    · exact (emit_status _).1
    · rename_i e _
      have := Reject.code_range e
      dsimp only
      omega
  · have := Reject.code_range Reject.badLength
    dsimp only
    omega

/-- `game_result` returns a value in -7..=3 for every rules file and every `i32` argument. -/
theorem gameResult_status_range (r : Rules) (stateLen : Int) (state : List Nat) :
    -7 ≤ (gameResult r stateLen state).status ∧ (gameResult r stateLen state).status ≤ 3 := by
  unfold gameResult
  split
  · split
    · split
      · have := Reject.code_range Reject.badState
        dsimp only
        omega
      · dsimp only
        omega
    · rename_i e _
      have := Reject.code_range e
      dsimp only
      omega
  · have := Reject.code_range Reject.badLength
    dsimp only
    omega

/-- A length outside `0..=4096` is refused as `BadLength` before the rules run. -/
theorem gameStep_bad_state_length (r : Rules) (stateLen : Int) (state : List Nat)
    (seat moveLen : Int) (move : List Nat) (h : stateLen < 0 ∨ 4096 < stateLen) :
    gameStep r stateLen state seat moveLen move = ⟨-1, []⟩ := by
  have hb : bounded stateLen 4096 = none := bounded_none_iff.mpr (by omega)
  unfold gameStep
  rw [hb]
  rfl

/-- Bytes past the declared move length change neither the status nor the returned state. -/
theorem gameStep_move_suffix_irrelevant (r : Rules) (stateLen : Int) (state : List Nat)
    (seat moveLen : Int) (move suffix : List Nat) (h : moveLen ≤ (move.length : Int)) :
    gameStep r stateLen state seat moveLen (move ++ suffix) =
      gameStep r stateLen state seat moveLen move := by
  unfold gameStep
  split
  · rename_i used sent _ hsent
    have := bounded_some hsent
    rw [window_suffix_irrelevant move suffix sent (by omega)]
  · rfl

end TevmGames
