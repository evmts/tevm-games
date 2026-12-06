; lobby_claim_accepts_exactly_terminal_codes (theorem)
; `_checkClaim` accepts a result exactly when it is a code the game ABI can return (at most 3) and the game is over (not 0).
; Sources: contracts/src/GameLobby.sol::_checkClaim, games/abi.zig::Game
; Expected: unsat
(set-logic QF_BV)
(declare-const result (_ BitVec 8))
(assert (not (= (not (or (= result #x00) (bvugt result #x03))) (and (not (bvugt result #x03)) (not (= result #x00))))))
(check-sat)
