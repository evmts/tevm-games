; abi_bounded_accepts_exactly_the_range (theorem)
; `bounded` accepts an i32 length exactly when 0 <= len <= max, and the accepted @intCast is exact.
; Sources: games/abi.zig::bounded
; Lean: TevmGames.bounded_some, TevmGames.bounded_none_iff
; Expected: unsat
(set-logic QF_BV)
(declare-const len (_ BitVec 32))
(declare-const max (_ BitVec 32))
(assert (or (= max #x00001000) (= max #x00000400)))
(assert (not (let ((code (and (not (bvslt len #x00000000)) (not (bvugt len max)))) (spec (and (bvsge len #x00000000) (bvsle len max)))) (and (= code spec) (=> code (= ((_ extract 31 31) len) #b0))))))
(check-sat)
