; runtime_output_length_is_not_an_error_code (theorem)
; A successful run returns at most 4096 bytes, so `output.len() as i32` is non-negative and can never be read as one of the negative error codes.
; Sources: runtime/src/lib.rs::run, runtime/src/lib.rs::runtime_run
; Expected: unsat
(set-logic QF_BV)
(declare-const out_len (_ BitVec 32))
(assert (bvule out_len #x00001000))
(assert (not (and (bvsge out_len #x00000000) (bvsle out_len #x00001000) (not (and (bvsge out_len #xfffffffb) (bvslt out_len #x00000000))))))
(check-sat)
