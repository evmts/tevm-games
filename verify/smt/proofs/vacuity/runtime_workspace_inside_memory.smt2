; runtime_workspace_inside_memory (hypotheses are consistent)
; A workspace address the runtime accepts keeps every state and move write inside the two-page (131072-byte) game memory, with no 32-bit wraparound.
; Sources: runtime/src/lib.rs::run, scripts/compile-games.mjs::checkGame
; Expected: sat
(set-logic QF_BV)
(declare-const base (_ BitVec 32))
(declare-const state_len (_ BitVec 32))
(declare-const move_len (_ BitVec 32))
(assert (bvsge base #x00000000))
(assert (not (bvugt base (bvsub (bvsub #x00020000 #x00001000) #x00000400))))
(assert (bvule state_len #x00001000))
(assert (bvule move_len #x00000400))
(check-sat)
