; lobby_refund_unfilled_conservation (theorem)
; `refundUnfilled` on an open game: `escrowed -= feePerSeat` and the seat credit cannot revert, and the balance still equals escrow plus credits.
; Sources: contracts/src/GameLobby.sol::refundUnfilled, contracts/src/GameLobby.sol::_credit
; Lean: TevmGames.Lobby.refundUnfilled_inv, refundUnfilled_live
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
(assert (= escrowed (+ other fee)))
(assert (<= credit total))
(assert (not (and (>= escrowed fee) (< (+ credit fee) 115792089237316195423570985008687907853269984665640564039457584007913129639936) (< (+ total fee) 115792089237316195423570985008687907853269984665640564039457584007913129639936) (= balance (+ (- escrowed fee) (+ total fee))))))
(check-sat)
