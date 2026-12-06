import TevmGamesSpec.Lines

/-!
# Lines theorems

Every theorem is about `Lines.step` and `Lines.result`, the model of `games/lines.zig`
that `test/differential.mjs` checks against the compiled module.
-/

namespace TevmGames.Lines

/-! ## Bytes and boards -/

theorem nth_ge : ∀ (bytes : List Nat) (i : Nat), bytes.length ≤ i → nth bytes i = 0
  | [], _, _ => by simp only [nth]
  | _ :: xs, 0, h => by
    simp only [List.length_cons] at h
    omega
  | _ :: xs, i + 1, h => by
    simp only [List.length_cons] at h
    simp only [nth]
    exact nth_ge xs i (by omega)

theorem upd_same (b : Board) (c v : Nat) : upd b c v c = v := by
  simp [upd]

theorem upd_other (b : Board) (c v i : Nat) (h : i ≠ c) : upd b c v i = b i := by
  simp [upd, h]

/-- A cell that holds `p` after writing a different value `v` held `p` before. -/
theorem upd_eq_of_ne {b : Board} {c v i p : Nat} (h : upd b c v i = p) (hp : p ≠ v) : b i = p := by
  unfold upd at h
  split at h
  · omega
  · exact h

/-- Decoding the encoded board returns the board. -/
theorem ofBytes_toBytes {b : Board} (hc : ∀ i, 9 ≤ i → b i = 0) : ofBytes (toBytes b) = b := by
  funext i
  by_cases hi : i < 9
  · have h9 : i = 0 ∨ i = 1 ∨ i = 2 ∨ i = 3 ∨ i = 4 ∨ i = 5 ∨ i = 6 ∨ i = 7 ∨ i = 8 := by omega
    rcases h9 with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;> rfl
  · have hlen : (toBytes b).length ≤ i := by
      show 9 ≤ i
      omega
    have h1 : ofBytes (toBytes b) i = 0 := nth_ge (toBytes b) i hlen
    rw [h1, hc i (by omega)]

theorem allLe2_spec (b : Board) : ∀ n, allLe2 b n = true → ∀ i, i < n → b i ≤ 2
  | 0, _, i, hi => by omega
  | n + 1, h, i, hi => by
    simp only [allLe2, Bool.and_eq_true, decide_eq_true_eq] at h
    by_cases hin : i = n
    · subst hin
      exact h.2
    · exact allLe2_spec b n h.1 i (by omega)

/-! ## Counting marks -/

theorem cnt_two_le (b : Board) : ∀ n, cnt b 1 n + cnt b 2 n ≤ n
  | 0 => by simp only [cnt]; omega
  | n + 1 => by
    have ih := cnt_two_le b n
    simp only [cnt]
    split <;> split <;> omega

theorem cnt_upd_ge (b : Board) (c v p : Nat) : ∀ n, n ≤ c → cnt (upd b c v) p n = cnt b p n
  | 0, _ => by simp only [cnt]
  | n + 1, h => by
    have ih := cnt_upd_ge b c v p n (by omega)
    simp only [cnt]
    rw [ih, upd_other b c v n (by omega)]

/-- Writing `v` over a cell that did not hold `p` adds one `p` exactly when `v = p`. -/
theorem cnt_upd (b : Board) (c v p : Nat) (hb : b c ≠ p) :
    ∀ n, c < n → cnt (upd b c v) p n = cnt b p n + (if v = p then 1 else 0)
  | 0, h => by omega
  | n + 1, h => by
    simp only [cnt]
    by_cases hc : n = c
    · subst hc
      rw [cnt_upd_ge b n v p n (Nat.le_refl n), upd_same, ite_eq_right hb]
      omega
    · rw [cnt_upd b c v p hb n (by omega), upd_other b c v n hc]
      omega

/-! ## Lines and the outcome -/

theorem lineOwner_eq_some {b : Board} {l : Nat × Nat × Nat} {p : Nat} :
    lineOwner b l = some p ↔ (p ≠ 0 ∧ b l.1 = p ∧ b l.2.1 = p ∧ b l.2.2 = p) := by
  unfold lineOwner
  constructor
  · intro h
    split at h
    · injection h with h
      omega
    · cases h
  · intro h
    have hc : b l.1 ≠ 0 ∧ b l.1 = b l.2.1 ∧ b l.1 = b l.2.2 := by omega
    rw [ite_eq_left hc, h.2.1]

theorem firstOwner_some {b : Board} {o : Nat} : ∀ (ls : List (Nat × Nat × Nat)),
    firstOwner b ls = some o → ∃ l, l ∈ ls ∧ lineOwner b l = some o
  | [], h => by
    simp only [firstOwner] at h
    cases h
  | l :: ls, h => by
    simp only [firstOwner] at h
    split at h
    · rename_i o' ho
      injection h with h
      subst h
      exact ⟨l, by simp, ho⟩
    · obtain ⟨l', hl', ho⟩ := firstOwner_some ls h
      exact ⟨l', by simp [hl'], ho⟩

theorem firstOwner_none {b : Board} : ∀ (ls : List (Nat × Nat × Nat)),
    firstOwner b ls = none → ∀ l, l ∈ ls → lineOwner b l = none
  | [], _, l, hl => by cases hl
  | l0 :: ls, h, l, hl => by
    simp only [firstOwner] at h
    split at h
    · cases h
    · rename_i hnone
      rcases List.mem_cons.mp hl with rfl | hl'
      · exact hnone
      · exact firstOwner_none ls h l hl'

/-- A running board has no owned line. -/
theorem outcome_zero_no_line {b : Board} {f : Nat} (h : outcome b f = 0) :
    ∀ l, l ∈ wins → lineOwner b l = none := by
  unfold outcome at h
  split at h
  · rename_i o ho
    obtain ⟨l, _, hl⟩ := firstOwner_some wins ho
    have := (lineOwner_eq_some.mp hl).1
    omega
  · rename_i hn
    exact firstOwner_none wins hn

/-- A full board is never running: it is a win or a draw. -/
theorem full_board_terminal (b : Board) : outcome b 9 ≠ 0 := by
  have key : ∀ x, outcome b 9 = x → x ≠ 0 := by
    intro x hx
    unfold outcome at hx
    split at hx
    · rename_i o ho
      obtain ⟨l, _, hlo⟩ := firstOwner_some wins ho
      have := (lineOwner_eq_some.mp hlo).1
      omega
    · rw [ite_eq_left rfl] at hx
      omega
  exact key _ rfl

/-! ## Well-formed boards and legal placements -/

/-- What `filledCells` accepts: cells are 0, 1 or 2 and seat 0 is level or one mark ahead. -/
structure WF (b : Board) : Prop where
  cells : ∀ i, b i ≤ 2
  canon : ∀ i, 9 ≤ i → b i = 0
  turn : cnt b 1 9 = cnt b 2 9 ∨ cnt b 1 9 = cnt b 2 9 + 1

theorem filledCells_ok_inv {bytes : List Nat} {f : Nat} (h : filledCells bytes = .ok f) :
    bytes.length = 9 ∧ WF (ofBytes bytes) ∧ f = filled (ofBytes bytes) := by
  unfold filledCells at h
  repeat' split at h
  all_goals first
    | (cases h; done)
    | skip
  rename_i h1 h2 h3
  injection h with h
  refine ⟨h1, ⟨?_, ?_, h3⟩, h.symm⟩
  · intro i
    by_cases hi : i < 9
    · exact allLe2_spec _ 9 h2 i hi
    · have h0 : ofBytes bytes i = 0 := nth_ge bytes i (by omega)
      omega
  · intro i hi
    exact nth_ge bytes i (by omega)

/-- Seat `s` may place a mark on cell `c` of board `b`. -/
structure Legal (b : Board) (s c : Nat) : Prop where
  wf : WF b
  running : outcome b (filled b) = 0
  seat : s ≤ 1
  turn : filled b % 2 = s
  cell : c < 9
  empty : b c = 0

/-- The board after seat `s` marks cell `c`. -/
abbrev place (b : Board) (s c : Nat) : Board := upd b c (s + 1)

/-- The mark counts after a legal placement: the mover gains one, the other seat none. -/
theorem place_counts {b : Board} {s c : Nat} (h : Legal b s c) :
    cnt (place b s c) 1 9 = cnt b 1 9 + (if s = 0 then 1 else 0) ∧
    cnt (place b s c) 2 9 = cnt b 2 9 + (if s = 0 then 0 else 1) := by
  have h1 := cnt_upd b c (s + 1) 1 (by rw [h.empty]; decide) 9 h.cell
  have h2 := cnt_upd b c (s + 1) 2 (by rw [h.empty]; decide) 9 h.cell
  have hs := h.seat
  constructor
  · show cnt (upd b c (s + 1)) 1 9 = _
    rw [h1]
    split <;> split <;> omega
  · show cnt (upd b c (s + 1)) 2 9 = _
    rw [h2]
    split <;> split <;> omega

/-- A legal placement fills exactly one more cell. -/
theorem place_filled {b : Board} {s c : Nat} (h : Legal b s c) :
    filled (place b s c) = filled b + 1 := by
  obtain ⟨h1, h2⟩ := place_counts h
  unfold filled
  rw [h1, h2]
  split <;> omega

/-- A legal placement keeps the board well formed. -/
theorem place_wf {b : Board} {s c : Nat} (h : Legal b s c) : WF (place b s c) := by
  obtain ⟨h1, h2⟩ := place_counts h
  have ht := h.turn
  have hw := h.wf.turn
  have hs := h.seat
  have hc := h.cell
  unfold filled at ht
  refine ⟨?_, ?_, ?_⟩
  · intro i
    by_cases hi : i = c
    · subst hi
      show upd b i (s + 1) i ≤ 2
      rw [upd_same]
      omega
    · show upd b c (s + 1) i ≤ 2
      rw [upd_other b c (s + 1) i hi]
      exact h.wf.cells i
  · intro i hi
    show upd b c (s + 1) i = 0
    rw [upd_other b c (s + 1) i (by omega)]
    exact h.wf.canon i hi
  · rw [h1, h2]
    repeat' split
    all_goals omega

/-- After a legal placement, every owned line belongs to the mover. -/
theorem place_no_opponent_line {b : Board} {s c : Nat} (h : Legal b s c) {l : Nat × Nat × Nat}
    (hl : l ∈ wins) {p : Nat} (hp : lineOwner (place b s c) l = some p) : p = s + 1 := by
  by_cases hne : p = s + 1
  · exact hne
  · exfalso
    obtain ⟨hp0, h1, h2, h3⟩ := lineOwner_eq_some.mp hp
    have hold : lineOwner b l = some p :=
      lineOwner_eq_some.mpr ⟨hp0, upd_eq_of_ne h1 hne, upd_eq_of_ne h2 hne, upd_eq_of_ne h3 hne⟩
    have hnone := outcome_zero_no_line h.running l hl
    rw [hnone] at hold
    cases hold

/--
The winner is unique: after a legal placement any two owned lines have the same owner, so
`outcome` does not depend on the order in which it scans `wins`.
-/
theorem place_unique_winner {b : Board} {s c : Nat} (h : Legal b s c) {l l' : Nat × Nat × Nat}
    (hl : l ∈ wins) (hl' : l' ∈ wins) {p q : Nat} (hp : lineOwner (place b s c) l = some p)
    (hq : lineOwner (place b s c) l' = some q) : p = q := by
  have h1 := place_no_opponent_line h hl hp
  have h2 := place_no_opponent_line h hl' hq
  omega

/-- After a legal placement the game is running, won by the mover, or drawn. -/
theorem outcome_place {b : Board} {s c : Nat} (h : Legal b s c) (f : Nat) :
    outcome (place b s c) f = 0 ∨ outcome (place b s c) f = s + 1 ∨ outcome (place b s c) f = 3 := by
  have key : ∀ x, outcome (place b s c) f = x → x = 0 ∨ x = s + 1 ∨ x = 3 := by
    intro x hx
    unfold outcome at hx
    split at hx
    · rename_i o ho
      obtain ⟨l, hl, hlo⟩ := firstOwner_some wins ho
      have := place_no_opponent_line h hl hlo
      omega
    · split at hx <;> omega
  exact key _ rfl

/-! ## Steps on encoded states -/

variable {state move next : List Nat} {seat : Int} {code : Nat}

/-- The opening board is a running game. -/
theorem initial_running : result initial = .ok 0 := by
  rfl

/-- An accepted step has exactly one shape: a legal placement by the seat to move. -/
theorem step_ok_inv (h : step state seat move = .ok next) :
    ∃ s c : Nat, seat = (s : Int) ∧ move = [c] ∧ state.length = 9 ∧ Legal (ofBytes state) s c ∧
      next = toBytes (place (ofBytes state) s c) := by
  unfold step at h
  split at h
  · cases h
  · rename_i f hf
    obtain ⟨hlen, hwf, hfeq⟩ := filledCells_ok_inv hf
    subst hfeq
    repeat' split at h
    all_goals first
      | (cases h; done)
      | skip
    injection h with h
    exact ⟨seat.toNat, _, by omega, rfl, hlen,
      ⟨hwf, by omega, by omega, by omega, by omega, by omega⟩, h.symm⟩

/-- A step keeps the state well formed: nine bytes that `filledCells` accepts. -/
theorem step_wf (h : step state seat move = .ok next) : next.length = 9 ∧ WF (ofBytes next) := by
  obtain ⟨s, c, _, _, _, hl, rfl⟩ := step_ok_inv h
  have hw := place_wf hl
  rw [ofBytes_toBytes hw.canon]
  exact ⟨rfl, hw⟩

/-- Every accepted step fills exactly one more cell. -/
theorem step_filled (h : step state seat move = .ok next) :
    filled (ofBytes next) = filled (ofBytes state) + 1 := by
  obtain ⟨s, c, _, _, _, hl, rfl⟩ := step_ok_inv h
  rw [ofBytes_toBytes (place_wf hl).canon]
  exact place_filled hl

/-- `@intCast(seat + 1)` writes 1 or 2, and only to the chosen cell. -/
theorem step_writes_mark (h : step state seat move = .ok next) :
    ∃ s c : Nat, seat = (s : Int) ∧ move = [c] ∧ c < 9 ∧ s + 1 ≤ 2 ∧
      ofBytes next c = s + 1 ∧ ∀ i, i ≠ c → ofBytes next i = ofBytes state i := by
  obtain ⟨s, c, hs, hm, _, hl, rfl⟩ := step_ok_inv h
  rw [ofBytes_toBytes (place_wf hl).canon]
  have hseat := hl.seat
  exact ⟨s, c, hs, hm, hl.cell, by omega, upd_same _ _ _, fun i hi => upd_other _ _ _ i hi⟩

/-- Only the mover can win on their own move: the result is running, the mover, or a draw. -/
theorem step_result_mover_or_draw (h : step state seat move = .ok next)
    (hr : result next = .ok code) : code = 0 ∨ (code : Int) = seat + 1 ∨ code = 3 := by
  obtain ⟨s, c, hs, _, _, hl, rfl⟩ := step_ok_inv h
  unfold result at hr
  split at hr
  · cases hr
  · rename_i f hf
    injection hr with hr
    rw [ofBytes_toBytes (place_wf hl).canon] at hr
    have := outcome_place hl f
    omega

/-- A finished game accepts no further move from any seat. -/
theorem terminal_rejects (h : result state = .ok code) (hc : code ≠ 0) (seat : Int)
    (move : List Nat) : step state seat move = .error .gameOver := by
  unfold result at h
  split at h
  · cases h
  · rename_i f hf
    injection h with h
    unfold step
    split
    · rename_i e he
      rw [hf] at he
      cases he
    · rename_i f' hf'
      rw [hf] at hf'
      injection hf' with hf'
      subst hf'
      split
      · rfl
      · omega

/-- A result is 0, 1, 2 or 3 on every state `filledCells` accepts. -/
theorem result_range (h : result state = .ok code) : code ≤ 3 := by
  unfold result at h
  split at h
  · cases h
  · rename_i f hf
    injection h with h
    obtain ⟨_, hwf, _⟩ := filledCells_ok_inv hf
    have key : ∀ x, outcome (ofBytes state) f = x → x ≤ 3 := by
      intro x hx
      unfold outcome at hx
      split at hx
      · rename_i o ho
        obtain ⟨l, _, hlo⟩ := firstOwner_some wins ho
        have h1 := (lineOwner_eq_some.mp hlo).2.1
        have h2 := hwf.cells l.1
        omega
      · split at hx <;> omega
    exact key code h

/-- A playout of `moves.length` accepted steps fills exactly that many cells. -/
theorem run_filled : ∀ (moves : List (Int × List Nat)) (s s' : List Nat),
    run s moves = .ok s' → filled (ofBytes s') = filled (ofBytes s) + moves.length
  | [], s, s', h => by
    simp only [run] at h
    injection h with h
    subst h
    rfl
  | (seat, mv) :: rest, s, s', h => by
    simp only [run] at h
    split at h
    · rename_i s1 h1
      have ih := run_filled rest s1 s' h
      have hd := step_filled h1
      simp only [List.length_cons]
      omega
    · cases h

/-- Every game ends: no playout from the opening board has more than 9 moves. -/
theorem playout_at_most_nine {moves : List (Int × List Nat)} {s : List Nat}
    (h : run initial moves = .ok s) : moves.length ≤ 9 := by
  have hf := run_filled moves initial s h
  have hle := cnt_two_le (ofBytes s) 9
  unfold filled at hf
  omega

/-- A playout of nine accepted moves always ends the game. -/
theorem nine_moves_terminal {moves : List (Int × List Nat)} {s : List Nat}
    (h : run initial moves = .ok s) (h9 : moves.length = 9) (hr : result s = .ok code) :
    code ≠ 0 := by
  have hf := run_filled moves initial s h
  have h0 : filled (ofBytes initial) = 0 := by decide
  unfold result at hr
  split at hr
  · cases hr
  · rename_i f hfc
    injection hr with hr
    obtain ⟨_, _, hfeq⟩ := filledCells_ok_inv hfc
    have hf9 : f = 9 := by omega
    subst hf9
    have := full_board_terminal (ofBytes s)
    omega

end TevmGames.Lines
