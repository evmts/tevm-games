import TevmGamesSpec.Lobby

/-!
# Lobby escrow theorems

Properties of the ledger in `contracts/src/GameLobby.sol`: solvency, liveness of refunds
and settlement, exclusive deadlines, and terminal statuses.
-/

namespace TevmGames.Lobby

variable {cfg : Config} {s s' : State}

/-! ## Solvency: every transition keeps `balance = escrowed + totalCredits` -/

theorem create_inv {sender fee value seat now : Nat} (hi : Inv s)
    (h : create cfg s sender fee value seat now = some s') : Inv s' := by
  unfold create at h
  split at h
  · rename_i hc
    injection h with h
    subst h
    obtain ⟨hb, he⟩ := hi
    simp only [held, hc.1] at he
    simp only [Inv, held]
    omega
  · cases h

theorem join_inv {sender value now : Nat} (hi : Inv s) (h : join cfg s sender value now = some s') :
    Inv s' := by
  unfold join at h
  split at h
  · rename_i hc
    injection h with h
    subst h
    obtain ⟨hb, he⟩ := hi
    simp only [held, hc.1] at he
    simp only [Inv, held]
    omega
  · cases h

theorem refundUnfilled_inv {sender now : Nat} (hi : Inv s)
    (h : refundUnfilled s sender now = some s') : Inv s' := by
  unfold refundUnfilled at h
  split at h
  · rename_i hc
    injection h with h
    subst h
    obtain ⟨hb, he⟩ := hi
    simp only [held, hc.1] at he
    simp only [Inv, held, credit]
    omega
  · cases h

theorem refundExpired_inv {now : Nat} (hi : Inv s) (h : refundExpired s now = some s') : Inv s' := by
  unfold refundExpired at h
  split at h
  · rename_i hc
    injection h with h
    subst h
    obtain ⟨hb, he⟩ := hi
    simp only [held, hc.1] at he
    simp only [Inv, held, credit]
    omega
  · cases h

theorem settle_inv {sender now code : Nat} (hi : Inv s)
    (h : settle cfg s sender now code = some s') : Inv s' := by
  unfold settle at h
  split at h
  · rename_i hc
    injection h with h
    subst h
    obtain ⟨hb, he⟩ := hi
    simp only [held, hc.1] at he
    simp only [Inv, held, credit]
    omega
  · cases h

theorem withdraw_inv {account : Nat} (hi : Inv s) (h : withdraw s account = some s') : Inv s' := by
  unfold withdraw at h
  split at h
  · rename_i hc
    injection h with h
    subst h
    obtain ⟨hb, he⟩ := hi
    simp only [Inv]
    omega
  · cases h

/-- A successful withdrawal debits exactly the account's credit, leaving
    other accounts, escrow and the game unchanged. -/
theorem withdraw_effects {account : Nat} (h : withdraw s account = some s') :
    s'.balance + s.credits account = s.balance ∧
    s'.totalCredits + s.credits account = s.totalCredits ∧
    s'.credits account = 0 ∧
    (∀ a, a ≠ account → s'.credits a = s.credits a) ∧
    s'.escrowed = s.escrowed ∧ s'.game = s.game := by
  unfold withdraw at h
  split at h
  · rename_i hc
    injection h with heq
    subst s'
    refine ⟨Nat.sub_add_cancel hc.2.2, Nat.sub_add_cancel hc.2.1, ?_, ?_, rfl, rfl⟩
    · simp
    · intro a ha
      simp [ha]
  · cases h

theorem no_repeat_withdraw {account : Nat} (h : withdraw s account = some s') :
    withdraw s' account = none := by
  simp [withdraw, (withdraw_effects h).2.2.1]

/-! ## Liveness: the checked subtraction of escrow never reverts -/

/-- The hub can always settle an active game with a terminal result before the deadline. -/
theorem settle_live {now code : Nat} (hi : Inv s) (hs : s.game.status = .active)
    (hn : now ≤ s.game.settleDeadline) (h1 : 1 ≤ code) (h3 : code ≤ 3) :
    ∃ s', settle cfg s cfg.hub now code = some s' := by
  obtain ⟨_, he⟩ := hi
  simp only [held, hs] at he
  unfold settle
  rw [ite_eq_left ⟨hs, hn, h1, h3, rfl, by omega⟩]
  exact ⟨_, rfl⟩

/-- Anyone can always refund an active game after its settlement deadline. -/
theorem refundExpired_live {now : Nat} (hi : Inv s) (hs : s.game.status = .active)
    (hn : now > s.game.settleDeadline) : ∃ s', refundExpired s now = some s' := by
  obtain ⟨_, he⟩ := hi
  simp only [held, hs] at he
  unfold refundExpired
  rw [ite_eq_left ⟨hs, hn, by omega⟩]
  exact ⟨_, rfl⟩

/-- The seated player can always refund an open game. -/
theorem refundUnfilled_live {now : Nat} (hi : Inv s) (hs : s.game.status = .open_) :
    ∃ s', refundUnfilled s (seated s.game) now = some s' := by
  obtain ⟨_, he⟩ := hi
  simp only [held, hs] at he
  unfold refundUnfilled
  rw [ite_eq_left ⟨hs, Or.inl rfl, by omega⟩]
  exact ⟨_, rfl⟩

/-- In a solvent open game, an outsider can trigger a refund exactly when
    the join deadline has passed. The deadline itself still permits joining. -/
theorem refundUnfilled_outsider_iff {sender now : Nat} (hi : Inv s)
    (hs : s.game.status = .open_) (hne : sender ≠ seated s.game) :
    (∃ next, refundUnfilled s sender now = some next) ↔ now > s.game.joinDeadline := by
  obtain ⟨_, he⟩ := hi
  simp only [held, hs] at he
  have funded : s.game.fee ≤ s.escrowed := by omega
  by_cases expired : now > s.game.joinDeadline <;>
    simp [refundUnfilled, hs, hne, funded, expired]

/-! ## Disputes: one deadline, one outcome -/

/-- At any one time an active game can be settled or refunded, never both. -/
theorem settle_refund_exclusive {sender now code : Nat} {s1 : State}
    (h : settle cfg s sender now code = some s1) : refundExpired s now = none := by
  unfold settle at h
  split at h
  · rename_i hc
    unfold refundExpired
    rw [ite_eq_right (fun hr => by omega)]
  · cases h

/-- Settlement moves the game to `settled` and pays exactly both fees to the payout recipient. -/
theorem settle_pays_payout {sender now code : Nat} (h : settle cfg s sender now code = some s') :
    s'.game.status = .settled ∧
      s'.credits cfg.payout = s.credits cfg.payout + 2 * s.game.fee ∧
      (∀ a, a ≠ cfg.payout → s'.credits a = s.credits a) ∧ sender = cfg.hub := by
  unfold settle at h
  split at h
  · rename_i hc
    injection h with h
    subst h
    refine ⟨rfl, ?_, ?_, hc.2.2.2.2.1⟩
    · simp only [credit, ↓reduceIte]
    · intro a ha
      simp only [credit]
      rw [ite_eq_right ha]
  · cases h

/-- An expired game moves to `refunded` and returns each seat exactly its own fee. -/
theorem refundExpired_returns_fees {now : Nat} (h : refundExpired s now = some s')
    (hd : s.game.seat0 ≠ s.game.seat1) :
    s'.game.status = .refunded ∧
      s'.credits s.game.seat0 = s.credits s.game.seat0 + s.game.fee ∧
      s'.credits s.game.seat1 = s.credits s.game.seat1 + s.game.fee := by
  unfold refundExpired at h
  split at h
  · injection h with h
    subst h
    refine ⟨rfl, ?_, ?_⟩
    · simp [credit, hd]
    · simp [credit, Ne.symm hd]
  · cases h

/-- Joining seats two different players. -/
theorem join_distinct_seats {sender value now : Nat} (h : join cfg s sender value now = some s') :
    s'.game.status = .active ∧ s'.game.seat0 ≠ s'.game.seat1 := by
  unfold join at h
  split at h
  · rename_i hc
    injection h with h
    subst h
    refine ⟨rfl, ?_⟩
    have hne := hc.2.2.2.1
    have hs0 := hc.2.2.2.2
    unfold seated at hne
    dsimp only
    split at hne <;> split <;> omega
  · cases h

/-! ## Terminal statuses: fees leave escrow at most once -/

/-- A settled or refunded game accepts no join, refund or settlement. -/
theorem terminal_absorbing (h : s.game.status = .settled ∨ s.game.status = .refunded)
    (sender value now code : Nat) :
    join cfg s sender value now = none ∧ refundUnfilled s sender now = none ∧
      refundExpired s now = none ∧ settle cfg s sender now code = none := by
  have hopen : s.game.status ≠ .open_ := by
    rcases h with h | h <;> rw [h] <;> decide
  have hactive : s.game.status ≠ .active := by
    rcases h with h | h <;> rw [h] <;> decide
  refine ⟨?_, ?_, ?_, ?_⟩
  · unfold join
    rw [ite_eq_right (fun hc => hopen hc.1)]
  · unfold refundUnfilled
    rw [ite_eq_right (fun hc => hopen hc.1)]
  · unfold refundExpired
    rw [ite_eq_right (fun hc => hactive hc.1)]
  · unfold settle
    rw [ite_eq_right (fun hc => hactive hc.1)]

/-- After a settlement the same game can be neither settled again nor refunded. -/
theorem no_double_settlement {sender now code : Nat} (h : settle cfg s sender now code = some s')
    (sender' now' code' : Nat) :
    settle cfg s' sender' now' code' = none ∧ refundExpired s' now' = none := by
  have hs := (settle_pays_payout h).1
  have ht := terminal_absorbing (cfg := cfg) (Or.inl hs) sender' 0 now' code'
  exact ⟨ht.2.2.2, ht.2.2.1⟩

/-- After a refund the same game can be neither settled nor refunded again. -/
theorem no_settlement_after_refund {now : Nat} (h : refundExpired s now = some s')
    (sender' now' code' : Nat) :
    settle cfg s' sender' now' code' = none ∧ refundExpired s' now' = none := by
  have hs : s'.game.status = .refunded := by
    unfold refundExpired at h
    split at h
    · injection h with h
      subst h
      rfl
    · cases h
  have ht := terminal_absorbing (cfg := cfg) (Or.inr hs) sender' 0 now' code'
  exact ⟨ht.2.2.2, ht.2.2.1⟩

end TevmGames.Lobby
