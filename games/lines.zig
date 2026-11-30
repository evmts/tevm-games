//! Lines: three in a row on a 3x3 board.
//! State: exactly 9 bytes, row-major. Each cell is 0 (empty) or seat + 1.
//! Move:  exactly 1 byte, the cell index 0..8.
//! Turn:  derived from the number of filled cells. Seat 0 moves first.

const abi = @import("abi.zig");

const cells: usize = 9;
const wins = [8][3]u8{
    .{ 0, 1, 2 }, .{ 3, 4, 5 }, .{ 6, 7, 8 },
    .{ 0, 3, 6 }, .{ 1, 4, 7 }, .{ 2, 5, 8 },
    .{ 0, 4, 8 }, .{ 2, 4, 6 },
};

/// Returns the number of filled cells of a well-formed board.
fn filledCells(board: []const u8) abi.Reject!usize {
    if (board.len != cells) return error.BadState;
    var first: usize = 0;
    var second: usize = 0;
    for (board) |cell| {
        switch (cell) {
            0 => {},
            1 => first += 1,
            2 => second += 1,
            else => return error.BadState,
        }
    }
    if (first != second and first != second + 1) return error.BadState;
    return first + second;
}

fn outcome(board: []const u8, filled: usize) u8 {
    for (wins) |line| {
        const owner = board[line[0]];
        if (owner != 0 and owner == board[line[1]] and owner == board[line[2]]) return owner;
    }
    return if (filled == cells) 3 else 0;
}

pub fn initial(workspace: *[abi.state_max]u8) usize {
    for (workspace[0..cells]) |*cell| cell.* = 0;
    return cells;
}

pub fn step(workspace: *[abi.state_max]u8, state_len: usize, seat: i32, move: []const u8) abi.Reject!usize {
    const board = workspace[0..state_len];
    const filled = try filledCells(board);
    if (outcome(board, filled) != 0) return error.GameOver;
    if (seat < 0 or seat > 1) return error.BadSeat;
    if (filled % 2 != @as(usize, @intCast(seat))) return error.NotYourTurn;
    if (move.len != 1) return error.BadMove;
    const cell = move[0];
    if (cell >= cells) return error.BadMove;
    if (board[cell] != 0) return error.CellTaken;
    board[cell] = @intCast(seat + 1);
    return cells;
}

pub fn result(board: []const u8) abi.Reject!u8 {
    return outcome(board, try filledCells(board));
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
