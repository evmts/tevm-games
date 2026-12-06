; lines_mark_cast_in_range (hypotheses are consistent)
; `@intCast(seat + 1)` writes 1 or 2: the i32 add cannot overflow and the result fits a u8.
; Sources: games/lines.zig::step
; Lean: TevmGames.Lines.step_writes_mark
; Expected: sat
(set-logic QF_BV)
(declare-const seat (_ BitVec 32))
(assert (not (or (bvslt seat #x00000000) (bvsgt seat #x00000001))))
(check-sat)
