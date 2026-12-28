//! Runs games/volley.zig natively with Zig's safety checks on (Debug), against a second model
//! written with bit masks instead of cell loops. A 5x5 board has too many states to enumerate,
//! so this covers three seeded sets: complete matches, arbitrary byte states, and states that
//! are legal except for one field.
//!
//!   zig test --dep rules -Mroot=test/zig/volley_model.zig -Mrules=games/volley.zig

const std = @import("std");
const rules = @import("rules");

const full: u32 = (1 << 25) - 1;

const Model = struct {
    seats: [2]u32 = .{ 0, 0 },
    row: u8 = 5,
    wellformed: bool = true,

    fn read(state: [26]u8) Model {
        var model = Model{ .row = state[25] };
        for (state[0..25], 0..) |cell, at| {
            const bit = @as(u32, 1) << @intCast(at);
            if (cell == 1) model.seats[0] |= bit;
            if (cell == 2) model.seats[1] |= bit;
            if (cell > 2) model.wellformed = false;
        }
        const first = @popCount(model.seats[0]);
        const second = @popCount(model.seats[1]);
        if (first < second or first > second + 1) model.wellformed = false;
        if (model.row > 5) model.wellformed = false;
        if (model.row < 5 and (first == 0 or model.free() & band(model.row) == 0)) model.wellformed = false;
        return model;
    }

    fn band(row: u8) u32 {
        return @as(u32, 31) << @intCast(@as(u32, row) * 5);
    }

    fn free(model: Model) u32 {
        return full & ~(model.seats[0] | model.seats[1]);
    }

    /// Four in a row by shifting the mask onto itself. `columns` keeps a run from wrapping around an edge.
    fn wins(mask: u32) bool {
        const from_left: u32 = 0b00011_00011_00011_00011_00011;
        const from_right: u32 = 0b11000_11000_11000_11000_11000;
        for ([_]struct { u5, u32 }{ .{ 1, from_left }, .{ 5, full }, .{ 6, from_left }, .{ 4, from_right } }) |way| {
            const by = way[0];
            if (mask & (mask >> by) & (mask >> (by * 2)) & (mask >> (by * 3)) & way[1] != 0) return true;
        }
        return false;
    }

    /// Null when both seats own a line. No match reaches such a board.
    fn outcome(model: Model) ?u8 {
        const a = wins(model.seats[0]);
        const b = wins(model.seats[1]);
        if (a and b) return null;
        if (a) return 1;
        if (b) return 2;
        return if (model.free() == 0) 2 else 0;
    }

    fn legal(model: Model, seat: i32, move: []const u8) bool {
        if (!model.wellformed or (model.outcome() orelse 1) != 0) return false;
        if (seat != @as(i32, @popCount(model.seats[0])) - @as(i32, @popCount(model.seats[1]))) return false;
        if (move.len != 1 or move[0] > 24) return false;
        const allowed = if (model.row == 5) model.free() else model.free() & band(model.row);
        return allowed & (@as(u32, 1) << @intCast(move[0])) != 0;
    }
};

var calls: u64 = 0;
var accepted: u64 = 0;

/// One call to `step` and one to `result`, both compared with the model. Returns the new state.
fn compare(state: [26]u8, seat: i32, move: []const u8) !?[26]u8 {
    const model = Model.read(state);
    var workspace: [4096]u8 = undefined;
    @memset(&workspace, 0xaa);
    @memcpy(workspace[0..26], &state);
    calls += 1;
    if (rules.result(&state)) |code| {
        try std.testing.expect(model.wellformed);
        if (model.outcome()) |expected| try std.testing.expectEqual(expected, code);
    } else |reason| {
        try std.testing.expect(!model.wellformed);
        try std.testing.expectEqual(error.BadState, reason);
    }
    const len = rules.step(&workspace, 26, seat, move) catch {
        try std.testing.expect(!model.legal(seat, move));
        try std.testing.expectEqualSlices(u8, &state, workspace[0..26]);
        return null;
    };
    try std.testing.expect(model.legal(seat, move));
    try std.testing.expectEqual(@as(usize, 26), len);
    accepted += 1;
    var expected = state;
    expected[move[0]] = @intCast(seat + 1);
    const column = move[0] % 5;
    expected[25] = if (Model.read(expected).free() & Model.band(column) != 0) column else 5;
    try std.testing.expectEqualSlices(u8, &expected, workspace[0..26]);
    // Nothing outside the state is touched.
    for (workspace[26..64]) |byte| try std.testing.expectEqual(@as(u8, 0xaa), byte);
    return expected;
}

fn initial() ![26]u8 {
    var workspace: [4096]u8 = undefined;
    try std.testing.expectEqual(@as(usize, 26), rules.initial(&workspace));
    return workspace[0..26].*;
}

test "complete matches: every move on every position agrees with the model" {
    var prng = std.Random.DefaultPrng.init(0x20261228);
    const random = prng.random();
    var ends = [_]u32{ 0, 0, 0 };
    var boards_filled: u32 = 0;
    var shortest: u32 = 99;
    var longest: u32 = 0;
    for (0..20_000) |_| {
        var state = try initial();
        var turn: u32 = 0;
        while (true) {
            const seat: i32 = @intCast(turn % 2);
            var next: ?[26]u8 = null;
            var seen: u32 = 0;
            for (0..27) |cell| {
                const after = try compare(state, seat, &[_]u8{@intCast(cell)}) orelse continue;
                seen += 1;
                if (random.uintLessThan(u32, seen) == 0) next = after;
            }
            _ = try compare(state, 1 - seat, &[_]u8{@intCast(random.uintLessThan(u8, 25))});
            const code = try rules.result(&state);
            // A running match always offers a move, and a finished one never does.
            try std.testing.expectEqual(code == 0, next != null);
            state = next orelse {
                ends[code] += 1;
                if (Model.read(state).free() == 0) boards_filled += 1;
                break;
            };
            turn += 1;
        }
        shortest = @min(shortest, turn);
        longest = @max(longest, turn);
    }
    try std.testing.expect(ends[1] > 0 and ends[2] > 0 and boards_filled > 0);
    try std.testing.expect(shortest >= 7 and longest == 25);
    std.debug.print("volley matches: {d} first, {d} second, {d} full boards, {d}-{d} moves\n", .{ ends[1], ends[2], boards_filled, shortest, longest });
}

test "arbitrary states, seats and move shapes agree with the model" {
    var prng = std.Random.DefaultPrng.init(0x5eed);
    const random = prng.random();
    const seats = [_]i32{ 0, 1, 0, 1, -1, 2, std.math.minInt(i32), std.math.maxInt(i32) };
    for (0..2_000_000) |round| {
        var state: [26]u8 = undefined;
        if (round % 4 == 0) {
            for (&state) |*byte| byte.* = random.uintLessThan(u8, 4);
        } else {
            // Balanced stones, then at most one damaged field.
            @memset(&state, 0);
            const stones = random.uintLessThan(u8, 26);
            var placed: u8 = 0;
            while (placed < stones) {
                const at = random.uintLessThan(u8, 25);
                if (state[at] != 0) continue;
                state[at] = placed % 2 + 1;
                placed += 1;
            }
            state[25] = random.uintLessThan(u8, 6);
            if (round % 4 == 1) state[random.uintLessThan(u8, 26)] = random.int(u8);
        }
        const move = [2]u8{ if (round % 8 == 0) random.int(u8) else random.uintLessThan(u8, 25), 0 };
        const len: usize = if (round % 32 == 0) round / 32 % 3 else 1;
        _ = try compare(state, seats[random.uintLessThan(usize, seats.len)], move[0..len]);
    }
    try std.testing.expect(accepted > 100_000);
    std.debug.print("volley model: {d} step calls, {d} accepted\n", .{ calls, accepted });
}

test "every state length: only 26 bytes decode" {
    var workspace: [4096]u8 = undefined;
    for (0..64) |len| {
        @memset(workspace[0..64], 0);
        if (len > 25) workspace[25] = 5;
        if (len == 26) {
            try std.testing.expectEqual(@as(u8, 0), try rules.result(workspace[0..len]));
        } else {
            try std.testing.expectError(error.BadState, rules.result(workspace[0..len]));
            try std.testing.expectError(error.BadState, rules.step(&workspace, len, 0, &[_]u8{4}));
        }
    }
}
