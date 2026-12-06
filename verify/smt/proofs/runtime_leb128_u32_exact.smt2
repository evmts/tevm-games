; runtime_leb128_u32_exact (theorem)
; With the fifth-byte guard (`byte > 0x0f` is refused), the 32-bit LEB128 reader loses no bits: the wrapped u32 equals the exact value, which is below 2^32.
; Sources: runtime/src/lib.rs::u32
; Expected: unsat
(set-logic QF_BV)
(declare-const b0 (_ BitVec 8))
(declare-const b1 (_ BitVec 8))
(declare-const b2 (_ BitVec 8))
(declare-const b3 (_ BitVec 8))
(declare-const b4 (_ BitVec 8))
(assert (not (bvugt b4 #x0f)))
(assert (not (and (= ((_ zero_extend 32) (bvor (bvshl ((_ zero_extend 24) (bvand b0 #x7f)) #x00000000) (bvshl ((_ zero_extend 24) (bvand b1 #x7f)) #x00000007) (bvshl ((_ zero_extend 24) (bvand b2 #x7f)) #x0000000e) (bvshl ((_ zero_extend 24) (bvand b3 #x7f)) #x00000015) (bvshl ((_ zero_extend 24) (bvand b4 #x7f)) #x0000001c))) (bvadd (bvmul ((_ zero_extend 56) (bvand b0 #x7f)) #x0000000000000001) (bvmul ((_ zero_extend 56) (bvand b1 #x7f)) #x0000000000000080) (bvmul ((_ zero_extend 56) (bvand b2 #x7f)) #x0000000000004000) (bvmul ((_ zero_extend 56) (bvand b3 #x7f)) #x0000000000200000) (bvmul ((_ zero_extend 56) (bvand b4 #x7f)) #x0000000010000000))) (bvult (bvadd (bvmul ((_ zero_extend 56) (bvand b0 #x7f)) #x0000000000000001) (bvmul ((_ zero_extend 56) (bvand b1 #x7f)) #x0000000000000080) (bvmul ((_ zero_extend 56) (bvand b2 #x7f)) #x0000000000004000) (bvmul ((_ zero_extend 56) (bvand b3 #x7f)) #x0000000000200000) (bvmul ((_ zero_extend 56) (bvand b4 #x7f)) #x0000000010000000)) #x0000000100000000))))
(check-sat)
