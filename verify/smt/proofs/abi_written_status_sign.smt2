; abi_written_status_sign (theorem)
; `written` returns a negative status exactly for a state above 4096 bytes. Otherwise the i32 status is the length, so the @intCast cannot overflow.
; Sources: games/abi.zig::written, games/abi.zig::reject
; Lean: TevmGames.emit_status
; Expected: unsat
(set-logic QF_BV)
(declare-const len (_ BitVec 32))
(assert (not (let ((status (ite (bvugt len #x00001000) #xfffffffe len))) (and (= (bvslt status #x00000000) (bvugt len #x00001000)) (=> (bvsge status #x00000000) (and (= status len) (bvsle status #x00001000)))))))
(check-sat)
