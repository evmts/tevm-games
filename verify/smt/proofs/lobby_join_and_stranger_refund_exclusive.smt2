; lobby_join_and_stranger_refund_exclusive (theorem)
; At every block timestamp exactly one of `join` and a refund by someone other than the seated player passes the join-deadline check.
; Sources: contracts/src/GameLobby.sol::join, contracts/src/GameLobby.sol::refundUnfilled
; Expected: unsat
(set-logic QF_BV)
(declare-const timestamp (_ BitVec 256))
(declare-const deadline (_ BitVec 64))
(declare-const sender (_ BitVec 160))
(declare-const seated (_ BitVec 160))
(assert (not (= sender seated)))
(assert (not (let ((d ((_ zero_extend 192) deadline))) (xor (not (bvugt timestamp d)) (not (and (not (= sender seated)) (bvule timestamp d)))))))
(check-sat)
