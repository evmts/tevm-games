; takeaway_step_u8_no_wrap (theorem)
; An accepted step never wraps: `remaining - take` and `1 - next_seat` have no u8 borrow, the next state decodes again, the pile shrinks and the turn passes.
; Sources: games/takeaway.zig::step, games/takeaway.zig::decode
; Lean: TevmGames.Takeaway.step_no_underflow, step_closed, step_decreases, step_alternates
; Expected: unsat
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
(assert (not (let ((nr (bvsub remaining take)) (ns (bvsub #x01 next_seat))) (and (bvuge remaining take) (bvuge #x01 next_seat) (bvule nr #x0d) (bvule ns #x01) (bvult nr remaining) (not (= ns next_seat))))))
(check-sat)
