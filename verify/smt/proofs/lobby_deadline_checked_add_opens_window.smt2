; lobby_deadline_checked_add_opens_window (theorem)
; When the checked uint64 add of a deadline does not revert, the deadline is strictly after the current timestamp, so a new game can be joined and a new channel can be settled.
; Sources: contracts/src/GameLobby.sol::create, contracts/src/GameLobby.sol::join
; Expected: unsat
(set-logic QF_BV)
(declare-const timestamp (_ BitVec 256))
(declare-const window (_ BitVec 64))
(assert (bvult timestamp (_ bv18446744073709551616 256)))
(assert (not (= window (_ bv0 64))))
(assert (= ((_ extract 64 64) (bvadd ((_ zero_extend 1) ((_ extract 63 0) timestamp)) ((_ zero_extend 1) window))) #b0))
(assert (not (let ((deadline (bvadd ((_ extract 63 0) timestamp) window))) (and (not (bvugt timestamp ((_ zero_extend 192) deadline))) (bvugt ((_ zero_extend 192) deadline) timestamp)))))
(check-sat)
