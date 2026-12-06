; channel_turn_counter_fits (theorem)
; A replayed log holds at most 16384 events, so every turn number is exact in a JavaScript number, fits the signed uint64 field, and `turn + 1` never wraps.
; Sources: channel/Channel.vibe::accept, channel/Channel.vibe::propose, channel/Journal.vibe::replayArchiveFrame
; Lean: TevmGames.Channel.replay_turn
; Expected: unsat
(set-logic QF_BV)
(declare-const turn (_ BitVec 64))
(declare-const events (_ BitVec 64))
(assert (bvule events #x0000000000004000))
(assert (bvult turn events))
(assert (not (let ((next (bvadd turn #x0000000000000001))) (and (bvugt next turn) (bvule next events) (bvult next #x0020000000000000)))))
(check-sat)
