; runtime_leb128_u32_exact (hypotheses are consistent)
; With the fifth-byte guard (`byte > 0x0f` is refused), the 32-bit LEB128 reader loses no bits: the wrapped u32 equals the exact value, which is below 2^32.
; Sources: runtime/src/lib.rs::u32
; Expected: sat
(set-logic QF_BV)
(declare-const b0 (_ BitVec 8))
(declare-const b1 (_ BitVec 8))
(declare-const b2 (_ BitVec 8))
(declare-const b3 (_ BitVec 8))
(declare-const b4 (_ BitVec 8))
(assert (not (bvugt b4 #x0f)))
(check-sat)
