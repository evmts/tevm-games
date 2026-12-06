; lobby_join_seat_index (theorem)
; `join` picks seat 0 or 1 and reads the other seat with `1 - seat`, which cannot underflow and always names the other index.
; Sources: contracts/src/GameLobby.sol::join
; Lean: TevmGames.Lobby.join_distinct_seats
; Expected: unsat
(set-logic QF_BV)
(declare-const seat0 (_ BitVec 160))
(assert (not (let ((seat (ite (= seat0 (_ bv0 160)) (_ bv0 256) (_ bv1 256)))) (and (bvule seat (_ bv1 256)) (bvule (bvsub (_ bv1 256) seat) (_ bv1 256)) (not (= (bvsub (_ bv1 256) seat) seat))))))
(check-sat)
