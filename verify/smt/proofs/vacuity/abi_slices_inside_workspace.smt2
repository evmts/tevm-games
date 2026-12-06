; abi_slices_inside_workspace (hypotheses are consistent)
; The state slice buffer[0..used] and the move slice buffer[4096..][0..sent] stay inside the 5120-byte workspace and never overlap.
; Sources: games/abi.zig::bounded, games/abi.zig::Game
; Lean: TevmGames.move_slice_in_workspace, TevmGames.state_slice_below_move
; Expected: sat
(set-logic QF_BV)
(declare-const used (_ BitVec 32))
(declare-const sent (_ BitVec 32))
(assert (bvule used #x00001000))
(assert (bvule sent #x00000400))
(check-sat)
