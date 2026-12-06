; lobby_settle_conservation (theorem)
; `settle` on an active game: `feePerSeat * 2`, `escrowed -= total` and both credit additions cannot revert, and the balance still equals escrow plus credits.
; Sources: contracts/src/GameLobby.sol::settle, contracts/src/GameLobby.sol::_finalize, contracts/src/GameLobby.sol::_credit
; Lean: TevmGames.Lobby.settle_inv, settle_live
; Expected: unsat
(set-logic QF_LIA)
(declare-const balance Int)
(declare-const escrowed Int)
(declare-const total Int)
(declare-const fee Int)
(declare-const other Int)
(declare-const credit Int)
(assert (and (<= 0 balance) (< balance 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 escrowed) (< escrowed 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 total) (< total 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 fee) (< fee 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 other) (< other 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 credit) (< credit 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (= balance (+ escrowed total)))
(assert (= escrowed (+ other fee fee)))
(assert (<= credit total))
(assert (not (and (< (* 2 fee) 115792089237316195423570985008687907853269984665640564039457584007913129639936) (>= escrowed (* 2 fee)) (< (+ credit (* 2 fee)) 115792089237316195423570985008687907853269984665640564039457584007913129639936) (< (+ total (* 2 fee)) 115792089237316195423570985008687907853269984665640564039457584007913129639936) (= balance (+ (- escrowed (* 2 fee)) (+ total (* 2 fee)))))))
(check-sat)
