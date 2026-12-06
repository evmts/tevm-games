; runtime_status_decoding_in_range (theorem)
; Every negative status of runtime_run indexes one of the five reasons in runtime/host.mjs.
; Sources: runtime/src/lib.rs::code, runtime/host.mjs::loadRuntime
; Expected: unsat
(set-logic QF_BV)
(declare-const status (_ BitVec 32))
(assert (bvsge status #xfffffffb))
(assert (bvslt status #x00000000))
(assert (not (let ((index (bvsub (bvneg status) #x00000001))) (and (bvsge index #x00000000) (bvsle index #x00000004)))))
(check-sat)
