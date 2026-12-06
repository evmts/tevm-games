; lobby_status_lifecycle (theorem)
; Status only moves forward (Open to Active or Refunded, Active to Settled or Refunded), and a Settled or Refunded game passes no status check, so its fees leave escrow at most once.
; Sources: contracts/src/GameLobby.sol::join, contracts/src/GameLobby.sol::refundUnfilled, contracts/src/GameLobby.sol::refundExpired, contracts/src/GameLobby.sol::settle, contracts/src/GameLobby.sol::_finalize
; Lean: TevmGames.Lobby.terminal_absorbing, no_double_settlement, no_settlement_after_refund
; Expected: unsat
(set-logic QF_BV)
(declare-const status (_ BitVec 8))
(assert (bvule status #x04))
(assert (not (let ((join (= status #x01)) (refund_unfilled (= status #x01)) (refund_expired (= status #x02)) (settle (= status #x02))) (and (=> (or (= status #x03) (= status #x04)) (not (or join refund_unfilled refund_expired settle))) (=> join (bvugt #x02 status)) (=> refund_unfilled (bvugt #x04 status)) (=> refund_expired (bvugt #x04 status)) (=> settle (bvugt #x03 status))))))
(check-sat)
