; runtime_workspace_inside_memory (theorem)
; A workspace address the runtime accepts keeps every state and move write inside the two-page (131072-byte) game memory, with no 32-bit wraparound.
; Sources: runtime/src/lib.rs::run, scripts/compile-games.mjs::checkGame
; Expected: unsat
(set-logic QF_BV)
(declare-const base (_ BitVec 32))
(declare-const state_len (_ BitVec 32))
(declare-const move_len (_ BitVec 32))
(assert (bvsge base #x00000000))
(assert (not (bvugt base (bvsub (bvsub #x00020000 #x00001000) #x00000400))))
(assert (bvule state_len #x00001000))
(assert (bvule move_len #x00000400))
(assert (not (let ((b ((_ zero_extend 1) base)) (s ((_ zero_extend 1) state_len)) (m ((_ zero_extend 1) move_len))) (and (bvule (bvadd b s) #b000000000000000100000000000000000) (bvule (bvadd (bvadd b #b000000000000000000001000000000000) m) #b000000000000000100000000000000000)))))
(check-sat)
