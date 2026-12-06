; runtime_status_decoding_in_range (hypotheses are consistent)
; Every negative status of runtime_run indexes one of the five reasons in runtime/host.mjs.
; Sources: runtime/src/lib.rs::code, runtime/host.mjs::loadRuntime
; Expected: sat
(set-logic QF_BV)
(declare-const status (_ BitVec 32))
(assert (bvsge status #xfffffffb))
(assert (bvslt status #x00000000))
(check-sat)
