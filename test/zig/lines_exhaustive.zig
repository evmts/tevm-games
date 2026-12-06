//! Runs games/lines.zig natively with Zig's safety checks on (Debug), over every board
//! whose cells are 0..3, every seat and every move shape. The shipped module is
//! ReleaseSmall, where an overflow, a bad @intCast or an out-of-bounds index would be
//! silent, so this is where they would trap.
//!
//!   zig test --dep rules -Mroot=test/zig/lines_exhaustive.zig -Mrules=games/lines.zig

const std = @import("std");
const rules = @import("rules");

// Bit i is cell i. The eight lines of a 3x3 board.
const line_masks = [_]u16{ 0o007, 0o070, 0o700, 0o111, 0o222, 0o444, 0o421, 0o124 };

const Board = struct {
    cells: [9]u8,
    seat0: u16 = 0,
    seat1: u16 = 0,
    wellformed: bool = true,

    fn decode(index: u32) Board {
        var board = Board{ .cells = undefined };
        var rest = index;
        for (0..9) |i| {
            const cell: u8 = @intCast(rest & 3);
            rest >>= 2;
            board.cells[i] = cell;
            if (cell == 1) board.seat0 |= @as(u16, 1) << @intCast(i);
            if (cell == 2) board.seat1 |= @as(u16, 1) << @intCast(i);
            if (cell > 2) board.wellformed = false;
        }
        const first = @popCount(board.seat0);
        const second = @popCount(board.seat1);
        if (first != second and first != second + 1) board.wellformed = false;
        return board;
    }

    fn filled(board: Board) u32 {
        return @popCount(board.seat0) + @popCount(board.seat1);
    }

    fn wins(mask: u16) bool {
        for (line_masks) |line| {
            if (mask & line == line) return true;
        }
        return false;
    }

    /// 0 running, 1 seat 0 won, 2 seat 1 won, 3 draw, by bit masks rather than by scanning cells.
    fn outcome(board: Board) ?u8 {
        const a = wins(board.seat0);
        const b = wins(board.seat1);
        // Both seats own a line only on boards no game reaches. The rules scan order decides those.
        if (a and b) return null;
        if (a) return 1;
        if (b) return 2;
        return if (board.filled() == 9) 3 else 0;
    }
};

const seats = [_]i32{ std.math.minInt(i32), -1, 0, 1, 2, std.math.maxInt(i32) };

test "every board over cells 0..3, seat and move: accepted exactly when legal, never writes on refusal" {
    var workspace: [4096]u8 = undefined;
    var calls: u64 = 0;
    var accepted: u64 = 0;
    var index: u32 = 0;
    while (index < (1 << 18)) : (index += 1) {
        const board = Board.decode(index);
        const outcome = board.outcome();
        for (seats) |seat| {
            var m: u16 = 0;
            // 0..11 and 255 are one-byte moves, 256 is the empty move, 257 is a two-byte move.
            while (m < 258) : (m += if (m == 11) 244 else 1) {
                const bytes = [2]u8{ @intCast(m & 0xff), 0 };
                const move: []const u8 = if (m < 256) bytes[0..1] else if (m == 256) bytes[0..0] else bytes[0..2];
                @memcpy(workspace[0..9], &board.cells);
                calls += 1;
                const legal = board.wellformed and outcome != null and outcome.? == 0 and
                    (seat == 0 or seat == 1) and board.filled() % 2 == @as(u32, @intCast(@max(seat, 0))) and
                    move.len == 1 and move[0] < 9 and board.cells[@min(move[0], 8)] == 0;
                if (rules.step(&workspace, 9, seat, move)) |len| {
                    if (outcome != null) try std.testing.expect(legal);
                    try std.testing.expectEqual(@as(usize, 9), len);
                    for (0..9) |i| {
                        const expected: u8 = if (i == move[0]) @intCast(seat + 1) else board.cells[i];
                        try std.testing.expectEqual(expected, workspace[i]);
                    }
                    accepted += 1;
                } else |_| {
                    try std.testing.expect(!legal);
                    try std.testing.expectEqualSlices(u8, &board.cells, workspace[0..9]);
                }
            }
        }
        if (rules.result(&board.cells)) |code| {
            try std.testing.expect(board.wellformed);
            if (outcome) |expected| try std.testing.expectEqual(expected, code);
            try std.testing.expect(code <= 3);
        } else |reason| {
            try std.testing.expect(!board.wellformed);
            try std.testing.expectEqual(error.BadState, reason);
        }
    }
    try std.testing.expectEqual(@as(u64, (1 << 18) * 6 * 15), calls);
    std.debug.print("lines exhaustive: {d} step calls, {d} accepted, {d} result calls\n", .{ calls, accepted, @as(u64, 1 << 18) });
}

test "every state length: only nine bytes decode" {
    const bytes = [_]u8{0} ** 12;
    var workspace: [4096]u8 = undefined;
    for (0..13) |len| {
        @memset(workspace[0..12], 0);
        if (len == 9) {
            try std.testing.expectEqual(@as(u8, 0), try rules.result(bytes[0..len]));
            try std.testing.expectEqual(@as(usize, 9), try rules.step(&workspace, len, 0, &[_]u8{4}));
        } else {
            try std.testing.expectError(error.BadState, rules.result(bytes[0..len]));
            try std.testing.expectError(error.BadState, rules.step(&workspace, len, 0, &[_]u8{4}));
        }
    }
}

const Tree = struct {
    games: u64 = 0,
    seat0: u64 = 0,
    seat1: u64 = 0,
    draws: u64 = 0,
    longest: u32 = 0,
    positions: u32 = 0,
    terminal: u32 = 0,
    seen: [19683]bool = [_]bool{false} ** 19683,
};

fn key(cells: [9]u8) u32 {
    var value: u32 = 0;
    for (0..9) |i| value = value * 3 + cells[8 - i];
    return value;
}

fn play(cells: [9]u8, depth: u32, tree: *Tree) !void {
    const code = try rules.result(&cells);
    const k = key(cells);
    if (!tree.seen[k]) {
        tree.seen[k] = true;
        tree.positions += 1;
        if (code != 0) tree.terminal += 1;
    }
    if (code != 0) {
        tree.games += 1;
        switch (code) {
            1 => tree.seat0 += 1,
            2 => tree.seat1 += 1,
            else => tree.draws += 1,
        }
        tree.longest = @max(tree.longest, depth);
        // Only the seat that just moved can have won.
        if (code == 1) try std.testing.expect(depth % 2 == 1);
        if (code == 2) try std.testing.expect(depth % 2 == 0);
        if (code == 3) try std.testing.expectEqual(@as(u32, 9), depth);
        return;
    }
    for (0..9) |cell| {
        if (cells[cell] != 0) continue;
        var workspace: [4096]u8 = undefined;
        @memcpy(workspace[0..9], &cells);
        const seat: i32 = @intCast(depth % 2);
        const len = try rules.step(&workspace, 9, seat, &[_]u8{@intCast(cell)});
        try std.testing.expectEqual(@as(usize, 9), len);
        try play(workspace[0..9].*, depth + 1, tree);
    }
}

test "the whole game tree: 255168 games over 5478 positions, none longer than 9 moves" {
    var workspace: [4096]u8 = undefined;
    try std.testing.expectEqual(@as(usize, 9), rules.initial(&workspace));
    var tree = Tree{};
    try play(workspace[0..9].*, 0, &tree);
    // The published counts for three in a row on a 3x3 board.
    try std.testing.expectEqual(@as(u64, 255168), tree.games);
    try std.testing.expectEqual(@as(u64, 131184), tree.seat0);
    try std.testing.expectEqual(@as(u64, 77904), tree.seat1);
    try std.testing.expectEqual(@as(u64, 46080), tree.draws);
    try std.testing.expectEqual(@as(u32, 5478), tree.positions);
    try std.testing.expectEqual(@as(u32, 958), tree.terminal);
    try std.testing.expectEqual(@as(u32, 9), tree.longest);
    std.debug.print("lines game tree: {d} games, {d} positions, {d} terminal\n", .{ tree.games, tree.positions, tree.terminal });
}
