; takeaway_result_code_range (theorem)
; On every state `decode` accepts, `result` is 0, 1 or 2, and is 0 exactly while the pile is not empty.
; Sources: games/takeaway.zig::result, games/takeaway.zig::decode
; Lean: TevmGames.Takeaway.result_range
; Expected: unsat
(set-logic QF_BV)
(declare-const remaining (_ BitVec 8))
(declare-const next_seat (_ BitVec 8))
(assert (bvule remaining #x0d))
(assert (bvule next_seat #x01))
(assert (not (let ((code (ite (not (= remaining #x00)) #x00 (bvsub #x02 next_seat)))) (and (bvule code #x02) (= (= code #x00) (not (= remaining #x00)))))))
(check-sat)
