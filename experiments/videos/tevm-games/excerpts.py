"""Short project excerpts shown on screen. checks.py confirms each one is still in the source."""
EXCERPTS = {
    "propose": ("channel/Channel.vibe", """
  const state = try stateAfter(rules, { state: frame.state, seat, data })
  const codec = try AbiCodec
  const move: Move = { turn: frame.turn + 1, previous: frame.head, seat, data,
    stateHash: try codec.keccak256(state), result: try resultOf(rules, state) }
  return { move, state }"""),
    "fuel": ("runtime/src/lib.rs", """
    config
        .consume_fuel(true)
        .floats(false)
        .wasm_tail_call(false)
        .wasm_extended_const(false);"""),
    "rule": ("games/takeaway.zig", """
    if (seat != position.next_seat) return error.NotYourTurn;
    if (move.len != 1) return error.BadMove;
    const take = move[0];
    if (take == 0 or take > 3 or take > position.remaining) return error.BadMove;
    workspace[0] = position.remaining - take;
    workspace[1] = 1 - position.next_seat;
    return 2;"""),
    "accept": ("channel/Channel.vibe", """
  if (!(try Eip712.verifyTypedData(sig, statement, signer))) {
    throw new InvalidChannelEvent({ reason: "wrong signer" })
  }
  const derived = try propose(rules, frame, move.seat, move.data)
  if (derived.move.stateHash !== move.stateHash || derived.move.result !== move.result) {
    throw new InvalidChannelEvent({ reason: "claimed transition differs from Zig WASM replay" })
  }"""),
    "append": ("network/store.vibe", """
  INSERT INTO events (match_id, turn, previous, head, body)
  SELECT ?, ?, ?, ?, ?
  WHERE ? = CASE WHEN ? = 1
    THEN (SELECT head FROM matches WHERE id = ?)
    ELSE (SELECT head FROM events WHERE match_id = ? AND turn = ? - 1) END
  ON CONFLICT (match_id, turn) DO NOTHING
  RETURNING turn"""),
    "pile": ("games/takeaway.zig", """
/// The opening pile. A variant changes only this line.
pub const pile: u8 = 13;"""),
}


def lines(name):
    """The excerpt, without its first blank line and with the common indent removed."""
    rows = EXCERPTS[name][1].strip("\n").split("\n")
    indent = min(len(r) - len(r.lstrip()) for r in rows)
    return [r[indent:] for r in rows]
