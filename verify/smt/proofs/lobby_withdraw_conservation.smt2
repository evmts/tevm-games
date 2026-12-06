; lobby_withdraw_conservation (theorem)
; `_withdrawTo`: the contract always holds the credit it sends, `totalCredits -= amount` cannot revert, and the balance still equals escrow plus credits.
; Sources: contracts/src/GameLobby.sol::_withdrawTo
; Lean: TevmGames.Lobby.withdraw_inv
; Expected: unsat
(set-logic QF_LIA)
(declare-const balance Int)
(declare-const escrowed Int)
(declare-const total Int)
(declare-const amount Int)
(assert (and (<= 0 balance) (< balance 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 escrowed) (< escrowed 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 total) (< total 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 amount) (< amount 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (= balance (+ escrowed total)))
(assert (<= amount total))
(assert (not (= amount 0)))
(assert (not (and (<= amount balance) (>= total amount) (= (- balance amount) (+ escrowed (- total amount))))))
(check-sat)
