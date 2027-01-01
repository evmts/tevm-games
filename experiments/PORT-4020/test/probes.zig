//! Small games that each break an assumption a fast executor might make. `options.kind` picks one.
const kind = @import("options").kind;

var buffer: [5120]u8 = undefined;
var notes: [64]u8 = [_]u8{0} ** 64;

export fn game_abi() i32 { return 1; }
export fn game_buffer() i32 { return @intCast(@intFromPtr(&buffer)); }

/// State: [amount left, seat to move].
export fn game_initial() i32 {
    buffer[0] = switch (kind) { .cycle => 2, .wide => 7, .stuck => 5, else => 9 };
    buffer[1] = 0;
    return 2;
}

export fn game_step(state_len: i32, seat: i32, move_len: i32) i32 {
    if (state_len != 2 or buffer[1] > 1) return -1;
    if (kind != .both and seat != buffer[1]) return -1;
    if (kind == .sneaky and move_len == 3) { buffer[0] = 0; buffer[1] = 1 - buffer[1]; return 2; }
    if (move_len != if (kind == .wide) 2 else 1) return -1;
    const left = buffer[0];
    var take: u32 = buffer[4096];
    if (kind == .tally or kind == .bulk) {
        // Notes kept between calls must never be visible: every call is a new instance.
        if (notes[7] != 0) return -1;
        if (kind == .bulk) @memset(notes[0 .. 8 + take % 50], 1) else notes[7] = 1;
    }
    if (kind == .wide) {
        const word = take + @as(u32, buffer[4097]) * 256;
        if (word % 100 != 0) return -1;
        take = word / 100;
    }
    if (kind == .cycle) {
        if (left == 0 or left >= 4 or take > 1) return -1;
        buffer[0] = if (take == 1) left + 1 else left - 1;
        buffer[1] = 1 - buffer[1];
        return 2;
    }
    if (take == 2 and kind == .crash) @trap();
    if (take == 2 and kind == .spin) while (true) { @as(*volatile u8, &notes[0]).* +%= 1; };
    if (kind == .stuck and take != 2) return -1;
    if (take == 0 or take > 3 or take > left) return -1;
    buffer[0] = left - @as(u8, @intCast(take));
    buffer[1] = 1 - buffer[1];
    return 2;
}

export fn game_result(state_len: i32) i32 {
    if (state_len != 2) return -1;
    if (kind == .cycle) return if (buffer[0] == 4) 1 else if (buffer[0] == 0) 2 else 0;
    return if (buffer[0] != 0) 0 else 2 - @as(i32, buffer[1]);
}
