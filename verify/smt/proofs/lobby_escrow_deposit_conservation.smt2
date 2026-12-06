; lobby_escrow_deposit_conservation (theorem)
; `create` and `join`: the checked `escrowed += msg.value` cannot revert, and the contract balance still equals escrow plus credits.
; Sources: contracts/src/GameLobby.sol::create, contracts/src/GameLobby.sol::join
; Lean: TevmGames.Lobby.create_inv, join_inv
; Expected: unsat
(set-logic QF_LIA)
(declare-const balance Int)
(declare-const escrowed Int)
(declare-const total Int)
(declare-const value Int)
(assert (and (<= 0 balance) (< balance 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 escrowed) (< escrowed 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 total) (< total 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (and (<= 0 value) (< value 115792089237316195423570985008687907853269984665640564039457584007913129639936)))
(assert (= balance (+ escrowed total)))
(assert (< (+ balance value) 115792089237316195423570985008687907853269984665640564039457584007913129639936))
(assert (not (and (< (+ escrowed value) 115792089237316195423570985008687907853269984665640564039457584007913129639936) (= (+ balance value) (+ (+ escrowed value) total)))))
(check-sat)
