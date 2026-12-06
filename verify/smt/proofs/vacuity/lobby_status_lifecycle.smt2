; lobby_status_lifecycle (hypotheses are consistent)
; Status only moves forward (Open to Active or Refunded, Active to Settled or Refunded), and a Settled or Refunded game passes no status check, so its fees leave escrow at most once.
; Sources: contracts/src/GameLobby.sol::join, contracts/src/GameLobby.sol::refundUnfilled, contracts/src/GameLobby.sol::refundExpired, contracts/src/GameLobby.sol::settle, contracts/src/GameLobby.sol::_finalize
; Lean: TevmGames.Lobby.terminal_absorbing, no_double_settlement, no_settlement_after_refund
; Expected: sat
(set-logic QF_BV)
(declare-const status (_ BitVec 8))
(assert (bvule status #x04))
(check-sat)
