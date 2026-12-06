; lobby_settle_and_expiry_refund_exclusive (theorem)
; At every block timestamp exactly one of `settle` and `refundExpired` passes its deadline check, so an active game is never open to both.
; Sources: contracts/src/GameLobby.sol::settle, contracts/src/GameLobby.sol::refundExpired
; Lean: TevmGames.Lobby.settle_refund_exclusive
; Expected: unsat
(set-logic QF_BV)
(declare-const timestamp (_ BitVec 256))
(declare-const deadline (_ BitVec 64))
(assert (not (let ((d ((_ zero_extend 192) deadline))) (xor (not (bvugt timestamp d)) (not (bvule timestamp d))))))
(check-sat)
