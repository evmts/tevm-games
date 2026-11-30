//! The view SDK, version 1: a board the author draws.
//!
//! A view is a second module that speaks the game ABI in abi.zig. It is presentation only:
//! it never decides a move, and no host hashes, signs or proves what it returns. The host
//! calls `game_step(stateLen, 0, 0)` with the latest canonical state and no move. The view
//! answers with zero to 128 records of eight bytes each:
//!
//!   [shape, x, y, width, height, palette, seat, move]
//!
//!   shape     0 rectangle, 1 ellipse inside the same box
//!   x..height 0..255, a fraction of the board (0 is left or top, 255 is right or bottom)
//!   palette   0 board, 1 line, 2 seat 0, 3 seat 1, 4 accent
//!   seat      0 or 1: pressing the shape plays `move` for that seat. 255: not a control.
//!   move      the one-byte move a control plays
//!
//! A view that refuses, traps or returns anything else leaves the host's default board.
//! scripts/attach-view.mjs stores the view in the custom section `tevm.view.v1` of the game.

const abi = @import("abi.zig");

pub const version: i32 = abi.version;
pub const max_commands: usize = 128;
pub const record_size: usize = 8;

pub const Palette = enum(u8) { board = 0, line = 1, seat0 = 2, seat1 = 3, accent = 4 };

/// A control: pressing the shape plays the one-byte `move` for `seat`.
pub const Hit = struct { seat: u1, move: u8 };

pub const Scene = struct {
    out: *[abi.state_max]u8,
    count: usize = 0,
    overflow: bool = false,

    pub fn rect(self: *Scene, x: u8, y: u8, width: u8, height: u8, palette: Palette, hit: ?Hit) void {
        self.put(0, x, y, width, height, palette, hit);
    }

    pub fn ellipse(self: *Scene, x: u8, y: u8, width: u8, height: u8, palette: Palette, hit: ?Hit) void {
        self.put(1, x, y, width, height, palette, hit);
    }

    /// An ellipse centred on (cx, cy). It is round on a square board.
    pub fn circle(self: *Scene, cx: u8, cy: u8, radius: u8, palette: Palette, hit: ?Hit) void {
        self.put(1, cx -| radius, cy -| radius, radius *| 2, radius *| 2, palette, hit);
    }

    fn put(self: *Scene, shape: u8, x: u8, y: u8, width: u8, height: u8, palette: Palette, hit: ?Hit) void {
        if (self.count == max_commands) {
            self.overflow = true;
            return;
        }
        const seat: u8 = if (hit) |target| target.seat else 255;
        const played: u8 = if (hit) |target| target.move else 0;
        const record = [record_size]u8{ shape, x, y, width, height, @intFromEnum(palette), seat, played };
        self.out[self.count * record_size ..][0..record_size].* = record;
        self.count += 1;
    }
};

/// Binds a board to the game ABI. `Board` declares:
///
///   draw(state: []const u8, scene: *Scene) abi.Reject!void
///
/// The view file exports the five functions exactly as a game does, from the returned type.
pub fn View(comptime Board: type) type {
    return abi.Game(struct {
        // The scene is written over the workspace, so the state is read from a copy.
        var canonical: [abi.state_max]u8 = [_]u8{0} ** abi.state_max;

        pub fn initial(workspace: *[abi.state_max]u8) usize {
            _ = workspace;
            return 0;
        }

        pub fn step(workspace: *[abi.state_max]u8, state_len: usize, seat: i32, move: []const u8) abi.Reject!usize {
            _ = seat;
            if (move.len != 0) return error.BadMove;
            for (canonical[0..state_len], workspace[0..state_len]) |*to, from| to.* = from;
            var scene = Scene{ .out = workspace };
            try Board.draw(canonical[0..state_len], &scene);
            if (scene.overflow) return error.BadState;
            return scene.count * record_size;
        }

        pub fn result(state: []const u8) abi.Reject!u8 {
            _ = state;
            return 0;
        }
    });
}
