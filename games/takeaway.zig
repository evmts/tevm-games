//! Takeaway: take 1 to 3 from a pile. Whoever takes the last one wins.
//! State: exactly 2 bytes, [remaining, nextSeat]. After the last take, nextSeat is the loser.
//! Move:  exactly 1 byte, the amount taken (1..3, at most `remaining`).

const abi = @import("abi.zig");

/// The opening pile. A variant changes only this line.
pub const pile: u8 = 13;

const Position = struct { remaining: u8, next_seat: u8 };

fn decode(bytes: []const u8) abi.Reject!Position {
    if (bytes.len != 2) return error.BadState;
    if (bytes[0] > pile or bytes[1] > 1) return error.BadState;
    return .{ .remaining = bytes[0], .next_seat = bytes[1] };
}

pub fn initial(workspace: *[abi.state_max]u8) usize {
    workspace[0] = pile;
    workspace[1] = 0;
    return 2;
}

pub fn step(workspace: *[abi.state_max]u8, state_len: usize, seat: i32, move: []const u8) abi.Reject!usize {
    const position = try decode(workspace[0..state_len]);
    if (position.remaining == 0) return error.GameOver;
    if (seat < 0 or seat > 1) return error.BadSeat;
    if (seat != position.next_seat) return error.NotYourTurn;
    if (move.len != 1) return error.BadMove;
    const take = move[0];
    if (take == 0 or take > 3 or take > position.remaining) return error.BadMove;
    workspace[0] = position.remaining - take;
    workspace[1] = 1 - position.next_seat;
    return 2;
}

pub fn result(bytes: []const u8) abi.Reject!u8 {
    const position = try decode(bytes);
    if (position.remaining != 0) return 0;
    // next_seat is the loser: loser 1 -> seat 0 wins (1), loser 0 -> seat 1 wins (2).
    return 2 - position.next_seat;
}

const game = abi.Game(@This());

export fn game_abi() i32 {
    return abi.version;
}

export fn game_buffer() i32 {
    return game.address();
}

export fn game_initial() i32 {
    return game.initial();
}

export fn game_step(state_len: i32, seat: i32, move_len: i32) i32 {
    return game.step(state_len, seat, move_len);
}

export fn game_result(state_len: i32) i32 {
    return game.result(state_len);
}
