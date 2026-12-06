; takeaway_result_code_range (hypotheses are consistent)
; On every state `decode` accepts, `result` is 0, 1 or 2, and is 0 exactly while the pile is not empty.
; Sources: games/takeaway.zig::result, games/takeaway.zig::decode
; Lean: TevmGames.Takeaway.result_range
; Expected: sat
(set-logic QF_BV)
(declare-const remaining (_ BitVec 8))
(declare-const next_seat (_ BitVec 8))
(assert (bvule remaining #x0d))
(assert (bvule next_seat #x01))
(check-sat)
