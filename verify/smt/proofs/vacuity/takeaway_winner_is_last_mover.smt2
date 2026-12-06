; takeaway_winner_is_last_mover (hypotheses are consistent)
; When a step takes the last one, `result` names the seat that moved, and `2 - next_seat` has no u8 borrow.
; Sources: games/takeaway.zig::step, games/takeaway.zig::result
; Lean: TevmGames.Takeaway.winner_is_last_mover
; Expected: sat
(set-logic QF_BV)
(declare-const remaining (_ BitVec 8))
(declare-const next_seat (_ BitVec 8))
(declare-const take (_ BitVec 8))
(declare-const seat (_ BitVec 32))
(assert (bvule remaining #x0d))
(assert (bvule next_seat #x01))
(assert (not (= remaining #x00)))
(assert (not (or (bvslt seat #x00000000) (bvsgt seat #x00000001))))
(assert (= seat ((_ zero_extend 24) next_seat)))
(assert (not (or (= take #x00) (bvugt take #x03) (bvugt take remaining))))
(assert (= (bvsub remaining take) #x00))
(check-sat)
