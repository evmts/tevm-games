; abi_bounded_accepts_exactly_the_range (hypotheses are consistent)
; `bounded` accepts an i32 length exactly when 0 <= len <= max, and the accepted @intCast is exact.
; Sources: games/abi.zig::bounded
; Lean: TevmGames.bounded_some, TevmGames.bounded_none_iff
; Expected: sat
(set-logic QF_BV)
(declare-const len (_ BitVec 32))
(declare-const max (_ BitVec 32))
(assert (or (= max #x00001000) (= max #x00000400)))
(check-sat)
