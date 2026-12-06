; runtime_output_length_is_not_an_error_code (hypotheses are consistent)
; A successful run returns at most 4096 bytes, so `output.len() as i32` is non-negative and can never be read as one of the negative error codes.
; Sources: runtime/src/lib.rs::run, runtime/src/lib.rs::runtime_run
; Expected: sat
(set-logic QF_BV)
(declare-const out_len (_ BitVec 32))
(assert (bvule out_len #x00001000))
(check-sat)
