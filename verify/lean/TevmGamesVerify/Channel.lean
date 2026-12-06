import TevmGamesSpec.Channel
import TevmGamesSpec.Takeaway
import TevmGamesSpec.Lines
import TevmGamesVerify.Takeaway
import TevmGamesVerify.Lines

/-!
# Channel replay theorems

Properties of `channel/Channel.vibe` and `channel/Journal.vibe` for every rules file, then
for the two first-party games.
-/

namespace TevmGames.Channel

variable {r : Rules} {hash : Hash} {opening : Nat} {f f' : Frame} {e : Event}

/-- An accepted move is exactly one rules step from an open frame. -/
theorem accept_inv (h : accept r hash f e = some f') :
    f.result = 0 ∧ e.seat ≤ 1 ∧ ∃ next code,
      r.step f.state (e.seat : Int) e.data = .ok next ∧ r.result next = .ok code ∧
      f' = { turn := f.turn + 1, head := hash f.head (f.turn + 1) e.seat e.data next code,
             state := next, result := code } := by
  unfold accept at h
  split at h
  · rename_i hc
    split at h
    · rename_i next hn
      split at h
      · rename_i code hcode
        injection h with h
        exact ⟨hc.1, hc.2, next, code, hn, hcode, h.symm⟩
      · cases h
    · cases h
  · cases h

/-- A closed channel accepts no move: a terminal result is final. -/
theorem accept_closed (h : f.result ≠ 0) (e : Event) : accept r hash f e = none := by
  unfold accept
  rw [ite_eq_right (fun hc => h hc.1)]

/-- Only seats 0 and 1 can move. -/
theorem accept_unknown_seat (h : 1 < e.seat) : accept r hash f e = none := by
  unfold accept
  rw [ite_eq_right (fun hc => by omega)]

/-- Replaying a longer log is replaying the shorter one and accepting one more move. -/
theorem replay_cons (e : Event) (older : List Event) :
    replay r hash opening (e :: older) =
      (match replay r hash opening older with
       | some f => accept r hash f e
       | none => none) := by
  rfl

/-- A replayed log of `n` events ends at turn `n`. -/
theorem replay_turn : ∀ (log : List Event) (f : Frame),
    replay r hash opening log = some f → f.turn = log.length
  | [], f, h => by
    simp only [replay] at h
    unfold openChannel at h
    split at h
    · injection h with h
      subst h
      rfl
    · cases h
  | e :: older, f, h => by
    simp only [replay] at h
    split at h
    · rename_i g hg
      have ih := replay_turn older g hg
      obtain ⟨_, _, next, code, _, _, hf⟩ := accept_inv h
      subst hf
      simp only [List.length_cons]
      omega
    · cases h

/-- No event can follow a terminal frame, so a log that replays ends at its only terminal frame. -/
theorem replay_after_terminal {older : List Event} (h : replay r hash opening older = some f)
    (hr : f.result ≠ 0) (e : Event) : replay r hash opening (e :: older) = none := by
  simp only [replay]
  rw [h]
  exact accept_closed hr e

/-- Every frame before the last one of a replayed log is still running. -/
theorem replay_prefix_running {older : List Event} (h : replay r hash opening (e :: older) = some f') :
    ∃ g, replay r hash opening older = some g ∧ g.result = 0 := by
  simp only [replay] at h
  split at h
  · rename_i g hg
    exact ⟨g, hg, (accept_inv h).1⟩
  · cases h

/--
The head commits to the whole log. If the move hash is collision free, two logs that replay
to the same turn and the same head are the same log.
-/
theorem head_binds_log
    (hinj : ∀ p t s d st c p' t' s' d' st' c',
      hash p t s d st c = hash p' t' s' d' st' c' → p = p' ∧ s = s' ∧ d = d') :
    ∀ (l1 l2 : List Event) (f1 f2 : Frame),
      replay r hash opening l1 = some f1 → replay r hash opening l2 = some f2 →
      f1.turn = f2.turn → f1.head = f2.head → l1 = l2
  | [], [], _, _, _, _, _, _ => rfl
  | [], e2 :: o2, f1, f2, h1, h2, ht, _ => by
    have t1 := replay_turn [] f1 h1
    have t2 := replay_turn (e2 :: o2) f2 h2
    simp only [List.length_cons, List.length_nil] at t1 t2
    omega
  | e1 :: o1, [], f1, f2, h1, h2, ht, _ => by
    have t1 := replay_turn (e1 :: o1) f1 h1
    have t2 := replay_turn [] f2 h2
    simp only [List.length_cons, List.length_nil] at t1 t2
    omega
  | e1 :: o1, e2 :: o2, f1, f2, h1, h2, ht, hh => by
    simp only [replay] at h1 h2
    split at h1
    · rename_i g1 hg1
      split at h2
      · rename_i g2 hg2
        obtain ⟨_, _, n1, c1, _, _, hf1⟩ := accept_inv h1
        obtain ⟨_, _, n2, c2, _, _, hf2⟩ := accept_inv h2
        subst hf1
        subst hf2
        have hturn : g1.turn = g2.turn := by
          simp only at ht
          omega
        obtain ⟨hp, hs, hd⟩ := hinj _ _ _ _ _ _ _ _ _ _ _ _ hh
        have ih := head_binds_log hinj o1 o2 g1 g2 hg1 hg2 hturn hp
        have he : e1 = e2 := by
          cases e1
          cases e2
          simp only at hs hd
          rw [hs, hd]
        rw [ih, he]
      · cases h2
    · cases h1

/-! ## The first-party games -/

/-- A Takeaway channel never outlives the pile: turn plus pile size is at most 13. -/
theorem takeaway_replay_bound : ∀ (log : List Event) (f : Frame),
    replay Takeaway.rules hash opening log = some f → Takeaway.remaining f.state + f.turn ≤ 13
  | [], f, h => by
    simp only [replay] at h
    unfold openChannel at h
    split at h
    · injection h with h
      subst h
      show Takeaway.remaining Takeaway.initial + 0 ≤ 13
      decide
    · cases h
  | e :: older, f, h => by
    simp only [replay] at h
    split at h
    · rename_i g hg
      have ih := takeaway_replay_bound older g hg
      obtain ⟨_, _, next, code, hstep, _, hf⟩ := accept_inv h
      subst hf
      have hd := Takeaway.step_decreases hstep
      show Takeaway.remaining next + (g.turn + 1) ≤ 13
      omega
    · cases h

/-- A Takeaway log that replays has at most 13 signed moves. -/
theorem takeaway_log_length {log : List Event} (h : replay Takeaway.rules hash opening log = some f) :
    log.length ≤ 13 := by
  have hb := takeaway_replay_bound log f h
  have ht := replay_turn log f h
  omega

/-- In a Lines channel the turn is the number of filled cells. -/
theorem lines_replay_filled : ∀ (log : List Event) (f : Frame),
    replay Lines.rules hash opening log = some f → Lines.filled (Lines.ofBytes f.state) = f.turn
  | [], f, h => by
    simp only [replay] at h
    unfold openChannel at h
    split at h
    · injection h with h
      subst h
      show Lines.filled (Lines.ofBytes Lines.initial) = 0
      decide
    · cases h
  | e :: older, f, h => by
    simp only [replay] at h
    split at h
    · rename_i g hg
      have ih := lines_replay_filled older g hg
      obtain ⟨_, _, next, code, hstep, _, hf⟩ := accept_inv h
      subst hf
      have hd := Lines.step_filled hstep
      show Lines.filled (Lines.ofBytes next) = g.turn + 1
      omega
    · cases h

/-- A Lines log that replays has at most 9 signed moves. -/
theorem lines_log_length {log : List Event} (h : replay Lines.rules hash opening log = some f) :
    log.length ≤ 9 := by
  have hb := lines_replay_filled log f h
  have ht := replay_turn log f h
  have hle := Lines.cnt_two_le (Lines.ofBytes f.state) 9
  unfold Lines.filled at hb
  omega

end TevmGames.Channel
