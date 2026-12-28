//! Volley: four in a row on a 5x5 board, where your column is their row.
//! State: exactly 26 bytes. Bytes 0..24 are the cells, row-major, each 0 (empty) or seat + 1.
//!        Byte 25 is the row the next stone must land in, or 5 for any row.
//! Move:  exactly 1 byte, the cell index 0..24.
//! Turn:  derived from the number of filled cells. Seat 0 moves first and may play anywhere.
//! End:   four in a row wins. A full board without one is a win for seat 1, so nothing draws.

const abi = @import("abi.zig");

const side: usize = 5;
const cells: usize = side * side;
const size: usize = cells + 1;
const anywhere: u8 = 5;

/// The 28 lines of four: 10 rows, 10 columns and 8 diagonals.
const wins = lines: {
    var found: [28][4]u8 = undefined;
    var count: usize = 0;
    for (0..side) |row| {
        for (0..side) |column| {
            const right = column + 3 < side;
            const down = row + 3 < side;
            if (right) add(&found, &count, row, column, 1);
            if (down) add(&found, &count, row, column, side);
            if (right and down) add(&found, &count, row, column, side + 1);
            if (down and column >= 3) add(&found, &count, row, column, side - 1);
        }
    }
    if (count != found.len) @compileError("a 5x5 board has 28 lines of four");
    break :lines found;
};

fn add(comptime found: *[28][4]u8, comptime count: *usize, comptime row: usize, comptime column: usize, comptime stride: usize) void {
    for (0..4) |step_index| found[count.*][step_index] = @intCast(row * side + column + step_index * stride);
    count.* += 1;
}

/// Returns the number of filled cells of a well-formed state.
fn filledCells(state: []const u8) abi.Reject!usize {
    if (state.len != size) return error.BadState;
    var first: usize = 0;
    var second: usize = 0;
    for (state[0..cells]) |cell| {
        switch (cell) {
            0 => {},
            1 => first += 1,
            2 => second += 1,
            else => return error.BadState,
        }
    }
    if (first != second and first != second + 1) return error.BadState;
    const row = state[cells];
    if (row > anywhere or (first == 0 and row != anywhere)) return error.BadState;
    if (row != anywhere and !rowOpen(state, row)) return error.BadState;
    return first + second;
}

fn rowOpen(state: []const u8, row: usize) bool {
    for (state[row * side ..][0..side]) |cell| {
        if (cell == 0) return true;
    }
    return false;
}

fn outcome(state: []const u8, filled: usize) u8 {
    for (wins) |line| {
        const owner = state[line[0]];
        if (owner != 0 and owner == state[line[1]] and owner == state[line[2]] and owner == state[line[3]]) return owner;
    }
    return if (filled == cells) 2 else 0;
}

pub fn initial(workspace: *[abi.state_max]u8) usize {
    for (workspace[0..cells]) |*cell| cell.* = 0;
    workspace[cells] = anywhere;
    return size;
}

pub fn step(workspace: *[abi.state_max]u8, state_len: usize, seat: i32, move: []const u8) abi.Reject!usize {
    const state = workspace[0..state_len];
    const filled = try filledCells(state);
    if (outcome(state, filled) != 0) return error.GameOver;
    if (seat < 0 or seat > 1) return error.BadSeat;
    if (filled % 2 != @as(usize, @intCast(seat))) return error.NotYourTurn;
    if (move.len != 1) return error.BadMove;
    const cell = move[0];
    if (cell >= cells) return error.BadMove;
    if (state[cells] != anywhere and cell / side != state[cells]) return error.BadMove;
    if (state[cell] != 0) return error.CellTaken;
    state[cell] = @intCast(seat + 1);
    const next = cell % side;
    state[cells] = if (rowOpen(state, next)) @intCast(next) else anywhere;
    return size;
}

pub fn result(state: []const u8) abi.Reject!u8 {
    return outcome(state, try filledCells(state));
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
