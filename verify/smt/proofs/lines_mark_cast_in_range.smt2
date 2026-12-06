; lines_mark_cast_in_range (theorem)
; `@intCast(seat + 1)` writes 1 or 2: the i32 add cannot overflow and the result fits a u8.
; Sources: games/lines.zig::step
; Lean: TevmGames.Lines.step_writes_mark
; Expected: unsat
(set-logic QF_BV)
(declare-const seat (_ BitVec 32))
(assert (not (or (bvslt seat #x00000000) (bvsgt seat #x00000001))))
(assert (not (let ((mark (bvadd seat #x00000001))) (and (bvsgt mark seat) (bvsge mark #x00000001) (bvsle mark #x00000002)))))
(check-sat)
