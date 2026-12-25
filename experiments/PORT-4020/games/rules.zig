//! Thaw, an original two-seat game written for this experiment. Speaks the repo's game ABI, version 1.
//!
//! Seats alternate placing one ember on an empty cell of a width x height grid. After a placement,
//! each orthogonally adjacent rival ember with no empty orthogonal neighbour goes cold: its cell
//! stays used but counts for nobody. When the grid is full, the seat with more live embers wins.
//!
//! State: one byte per cell, 0 empty, 1 or 2 live ember of seat 0 or 1, 3 cold. Move: one byte, the cell.
//! Every placement fills one cell for good, so the seat to move is the parity of the used cells.

pub fn Thaw(comptime width: usize, comptime height: usize) type {
    return struct {
        const cells = width * height;
        var buffer: [4096 + 1024]u8 align(16) = [_]u8{0} ** (4096 + 1024);

        fn neighbours(cell: usize, out: *[4]u8) usize {
            var n: usize = 0;
            if (cell % width != 0) { out[n] = @intCast(cell - 1); n += 1; }
            if (cell % width != width - 1) { out[n] = @intCast(cell + 1); n += 1; }
            if (cell >= width) { out[n] = @intCast(cell - width); n += 1; }
            if (cell + width < cells) { out[n] = @intCast(cell + width); n += 1; }
            return n;
        }

        fn used() i32 {
            var n: i32 = 0;
            for (buffer[0..cells]) |c| {
                if (c > 3) return -1;
                if (c != 0) n += 1;
            }
            return n;
        }

        fn abi() callconv(.c) i32 { return 1; }
        fn address() callconv(.c) i32 { return @intCast(@intFromPtr(&buffer)); }
        fn initial() callconv(.c) i32 {
            for (buffer[0..cells]) |*c| c.* = 0;
            return cells;
        }

        fn step(state_len: i32, seat: i32, move_len: i32) callconv(.c) i32 {
            if (state_len != cells or move_len != 1) return -1;
            const filled = used();
            if (filled < 0 or filled == cells) return -2;
            if (seat != @mod(filled, 2)) return -5;
            const cell: usize = buffer[4096];
            if (cell >= cells) return -4;
            if (buffer[cell] != 0) return -6;
            const rival: u8 = @intCast(2 - seat);
            buffer[cell] = @intCast(seat + 1);
            var near: [4]u8 = undefined;
            for (near[0..neighbours(cell, &near)]) |other| {
                if (buffer[other] != rival) continue;
                var around: [4]u8 = undefined;
                var open = false;
                for (around[0..neighbours(other, &around)]) |c| {
                    if (buffer[c] == 0) open = true;
                }
                if (!open) buffer[other] = 3;
            }
            return cells;
        }

        fn result(state_len: i32) callconv(.c) i32 {
            if (state_len != cells) return -1;
            const filled = used();
            if (filled < 0) return -2;
            if (filled != cells) return 0;
            var lead: i32 = 0;
            for (buffer[0..cells]) |c| {
                if (c == 1) lead += 1;
                if (c == 2) lead -= 1;
            }
            return if (lead > 0) 1 else if (lead < 0) 2 else 3;
        }

        pub fn publish() void {
            @export(&abi, .{ .name = "game_abi" });
            @export(&address, .{ .name = "game_buffer" });
            @export(&initial, .{ .name = "game_initial" });
            @export(&step, .{ .name = "game_step" });
            @export(&result, .{ .name = "game_result" });
        }
    };
}
