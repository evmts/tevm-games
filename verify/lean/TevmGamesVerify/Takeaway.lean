import TevmGamesSpec.Takeaway

/-!
# Takeaway theorems

Every theorem is about `Takeaway.step` and `Takeaway.result`, the model of
`games/takeaway.zig` that `test/differential.mjs` checks against the compiled module.
-/

namespace TevmGames.Takeaway

variable {state move next : List Nat} {seat : Int} {code : Nat}

/-- The opening position is a running game. -/
theorem initial_running : result initial = .ok 0 := by
  rfl

/-- An accepted step has exactly one shape: a legal take by the seat to move. -/
theorem step_ok_inv (h : step state seat move = .ok next) :
    ∃ r s t, state = [r, s] ∧ move = [t] ∧ next = [r - t, 1 - s] ∧
      (r ≤ 13 ∧ s ≤ 1 ∧ r ≠ 0 ∧ seat = (s : Int) ∧ 1 ≤ t ∧ t ≤ 3 ∧ t ≤ r) := by
  unfold step at h
  repeat' split at h
  all_goals first
    | (cases h; done)
    | (injection h with h; subst h; exact ⟨_, _, _, rfl, rfl, rfl, by omega⟩)

/-- Every legal take is accepted. -/
theorem step_legal {r s t : Nat} (hr : r ≤ 13) (hs : s ≤ 1) (h0 : r ≠ 0) (h1 : 1 ≤ t) (h3 : t ≤ 3)
    (ht : t ≤ r) : step [r, s] (s : Int) [t] = .ok [r - t, 1 - s] := by
  simp only [step]
  repeat' split
  all_goals first
    | rfl
    | omega

/-- A step keeps the state well formed: two bytes, a pile of at most 13, a seat of 0 or 1. -/
theorem step_closed (h : step state seat move = .ok next) :
    ∃ r s, next = [r, s] ∧ r ≤ 13 ∧ s ≤ 1 := by
  obtain ⟨r, s, t, rfl, rfl, rfl, hx⟩ := step_ok_inv h
  exact ⟨_, _, rfl, by omega, by omega⟩

/-- `position.remaining - take` and `1 - position.next_seat` never wrap in `u8`. -/
theorem step_no_underflow (h : step state seat move = .ok next) :
    ∃ r s t, state = [r, s] ∧ move = [t] ∧ next = [r - t, 1 - s] ∧
      (r - t) + t = r ∧ (1 - s) + s = 1 ∧ r - t < 256 ∧ 1 - s < 256 := by
  obtain ⟨r, s, t, rfl, rfl, rfl, hx⟩ := step_ok_inv h
  exact ⟨_, _, _, rfl, rfl, rfl, by omega, by omega, by omega, by omega⟩

/-- Every accepted step shrinks the pile. -/
theorem step_decreases (h : step state seat move = .ok next) : remaining next < remaining state := by
  obtain ⟨r, s, t, rfl, rfl, rfl, hx⟩ := step_ok_inv h
  show r - t < r
  omega

/-- The turn passes to the other seat on every accepted step. -/
theorem step_alternates (h : step state seat move = .ok next) :
    ∃ r s r', state = [r, s] ∧ next = [r', 1 - s] ∧ seat = (s : Int) ∧ s ≤ 1 := by
  obtain ⟨r, s, t, rfl, rfl, rfl, hx⟩ := step_ok_inv h
  exact ⟨_, _, _, rfl, rfl, by omega, by omega⟩

/-- A result is 0, 1 or 2. Takeaway has no draw. -/
theorem result_range (h : result state = .ok code) : code ≤ 2 := by
  unfold result at h
  repeat' split at h
  all_goals first
    | (cases h; done)
    | (injection h with h; omega)

/-- The seat that takes the last one wins. -/
theorem winner_is_last_mover (h : step state seat move = .ok next) (hr : result next = .ok code)
    (hc : code ≠ 0) : (code : Int) = seat + 1 := by
  obtain ⟨r, s, t, rfl, rfl, rfl, hx⟩ := step_ok_inv h
  simp only [result] at hr
  repeat' split at hr
  all_goals first
    | (cases hr; done)
    | (injection hr with hr; omega)

/-- A finished game accepts no further move from any seat. -/
theorem terminal_rejects (h : result state = .ok code) (hc : code ≠ 0) (seat : Int)
    (move : List Nat) : step state seat move = .error .gameOver := by
  unfold result at h
  repeat' split at h
  all_goals first
    | (cases h; done)
    | skip
  all_goals injection h with h
  all_goals simp only [step]
  all_goals repeat' split
  all_goals first
    | rfl
    | omega

/-- A playout of `moves.length` accepted steps removes at least that many from the pile. -/
theorem run_bounded : ∀ (moves : List (Int × List Nat)) (s s' : List Nat),
    run s moves = .ok s' → remaining s' + moves.length ≤ remaining s
  | [], s, s', h => by
    simp only [run] at h
    injection h with h
    subst h
    exact Nat.le_refl _
  | (seat, mv) :: rest, s, s', h => by
    simp only [run] at h
    split at h
    · rename_i s1 h1
      have ih := run_bounded rest s1 s' h
      have hd := step_decreases h1
      simp only [List.length_cons]
      omega
    · cases h

/-- Every game ends: no playout from the opening position has more than 13 moves. -/
theorem playout_at_most_pile {moves : List (Int × List Nat)} {s : List Nat}
    (h : run initial moves = .ok s) : moves.length ≤ 13 := by
  have hb := run_bounded moves initial s h
  have hi : remaining initial = 13 := rfl
  omega

end TevmGames.Takeaway
