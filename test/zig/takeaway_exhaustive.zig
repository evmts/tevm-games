//! Runs games/takeaway.zig natively with Zig's safety checks on (Debug), over every input
//! the rules can tell apart. The shipped module is ReleaseSmall, where an overflow, a bad
//! @intCast or an out-of-bounds index would be silent, so this is where they would trap.
//!
//!   zig test --dep rules -Mroot=test/zig/takeaway_exhaustive.zig -Mrules=games/takeaway.zig

const std = @import("std");
const rules = @import("rules");

const seats = [_]i32{ std.math.minInt(i32), -1, 0, 1, 2, std.math.maxInt(i32) };

fn accepts(s0: u8, s1: u8, seat: i32, move: []const u8) bool {
    if (s0 == 0 or s0 > 13 or s1 > 1) return false;
    if (seat != @as(i32, s1)) return false;
    if (move.len != 1) return false;
    return move[0] >= 1 and move[0] <= 3 and move[0] <= s0;
}

test "every two-byte state, seat and move: accepted exactly when legal, never writes on refusal" {
    var workspace: [4096]u8 = undefined;
    var calls: u64 = 0;
    var accepted: u64 = 0;
    var s0: u16 = 0;
    while (s0 < 256) : (s0 += 1) {
        var s1: u16 = 0;
        while (s1 < 256) : (s1 += 1) {
            for (seats) |seat| {
                var m: u16 = 0;
                // 0..255 are one-byte moves, 256 is the empty move, 257 is a two-byte move.
                while (m < 258) : (m += 1) {
                    const bytes = [2]u8{ @intCast(m & 0xff), 1 };
                    const move: []const u8 = if (m < 256) bytes[0..1] else if (m == 256) bytes[0..0] else bytes[0..2];
                    workspace[0] = @intCast(s0);
                    workspace[1] = @intCast(s1);
                    calls += 1;
                    const legal = accepts(@intCast(s0), @intCast(s1), seat, move);
                    if (rules.step(&workspace, 2, seat, move)) |len| {
                        try std.testing.expect(legal);
                        try std.testing.expectEqual(@as(usize, 2), len);
                        try std.testing.expectEqual(@as(u16, s0), @as(u16, workspace[0]) + move[0]);
                        try std.testing.expectEqual(@as(u16, 1), @as(u16, workspace[1]) + s1);
                        accepted += 1;
                    } else |_| {
                        try std.testing.expect(!legal);
                        try std.testing.expectEqual(@as(u16, s0), @as(u16, workspace[0]));
                        try std.testing.expectEqual(@as(u16, s1), @as(u16, workspace[1]));
                    }
                }
            }
        }
    }
    // 13 piles x 2 seats, with min(3, pile) legal takes each: 2 * (1 + 2 + 3 * 11).
    try std.testing.expectEqual(@as(u64, 72), accepted);
    try std.testing.expectEqual(@as(u64, 256 * 256 * 6 * 258), calls);
    std.debug.print("takeaway exhaustive: {d} step calls, {d} accepted\n", .{ calls, accepted });
}

test "every state length and byte pair: result is defined exactly on decoded states" {
    var calls: u64 = 0;
    var bytes = [_]u8{0} ** 5;
    for (0..6) |len| {
        var s0: u16 = 0;
        while (s0 < 256) : (s0 += 1) {
            var s1: u16 = 0;
            while (s1 < 256) : (s1 += 1) {
                bytes[0] = @intCast(s0);
                bytes[1] = @intCast(s1);
                calls += 1;
                const decoded = len == 2 and s0 <= 13 and s1 <= 1;
                if (rules.result(bytes[0..len])) |code| {
                    try std.testing.expect(decoded);
                    const expected: u8 = if (s0 != 0) 0 else if (s1 == 1) 1 else 2;
                    try std.testing.expectEqual(expected, code);
                } else |reason| {
                    try std.testing.expect(!decoded);
                    try std.testing.expectEqual(error.BadState, reason);
                }
            }
        }
    }
    std.debug.print("takeaway exhaustive: {d} result calls\n", .{calls});
}

const Tree = struct { games: u64 = 0, seat0: u64 = 0, seat1: u64 = 0, longest: u32 = 0 };

fn play(state: [2]u8, depth: u32, tree: *Tree) !void {
    const code = try rules.result(&state);
    if (code != 0) {
        tree.games += 1;
        if (code == 1) tree.seat0 += 1 else tree.seat1 += 1;
        tree.longest = @max(tree.longest, depth);
        // The last mover is the seat at even depth minus one.
        try std.testing.expectEqual(@as(u8, if (depth % 2 == 1) 1 else 2), code);
        return;
    }
    var take: u8 = 1;
    while (take <= 3 and take <= state[0]) : (take += 1) {
        var workspace: [4096]u8 = undefined;
        workspace[0] = state[0];
        workspace[1] = state[1];
        const len = try rules.step(&workspace, 2, state[1], &[_]u8{take});
        try std.testing.expectEqual(@as(usize, 2), len);
        try play(.{ workspace[0], workspace[1] }, depth + 1, tree);
    }
}

test "the whole game tree: 1705 playouts, none longer than 13 moves" {
    var workspace: [4096]u8 = undefined;
    try std.testing.expectEqual(@as(usize, 2), rules.initial(&workspace));
    var tree = Tree{};
    try play(.{ workspace[0], workspace[1] }, 0, &tree);
    // The compositions of 13 into parts of 1, 2 and 3.
    try std.testing.expectEqual(@as(u64, 1705), tree.games);
    try std.testing.expectEqual(tree.games, tree.seat0 + tree.seat1);
    try std.testing.expectEqual(@as(u32, 13), tree.longest);
    std.debug.print("takeaway game tree: {d} playouts, seat 0 wins {d}, seat 1 wins {d}\n", .{ tree.games, tree.seat0, tree.seat1 });
}
