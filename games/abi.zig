//! The shared game ABI, version 1.
//!
//! A game is a WebAssembly module with no imports, one fixed two-page memory
//! and five i32 exports:
//!
//!   game_abi()                          -> 1
//!   game_buffer()                       -> address of the workspace
//!   game_initial()                      -> length of the initial state
//!   game_step(stateLen, seat, moveLen)  -> length of the next state
//!   game_result(stateLen)               -> 0 ongoing, 1 seat 0 wins, 2 seat 1 wins, 3 draw
//!
//! The host writes the state at `game_buffer()` and the move at
//! `game_buffer() + state_max`. A game writes its answer over the state. Any
//! negative return value rejects the call. Hosts use a fresh instance for
//! every call, so a game keeps nothing between calls.

pub const version: i32 = 1;
pub const state_max: usize = 4096;
pub const move_max: usize = 1024;

pub const Reject = error{
    BadLength,
    BadState,
    BadSeat,
    BadMove,
    NotYourTurn,
    CellTaken,
    GameOver,
};

var buffer: [state_max + move_max]u8 align(16) = [_]u8{0} ** (state_max + move_max);

fn reject(reason: Reject) i32 {
    return switch (reason) {
        error.BadLength => -1,
        error.BadState => -2,
        error.BadSeat => -3,
        error.BadMove => -4,
        error.NotYourTurn => -5,
        error.CellTaken => -6,
        error.GameOver => -7,
    };
}

fn bounded(len: i32, max: usize) ?usize {
    if (len < 0) return null;
    const size: usize = @intCast(len);
    return if (size > max) null else size;
}

fn written(len: usize) i32 {
    return if (len > state_max) reject(error.BadState) else @intCast(len);
}

/// Binds rules to the workspace. `Rules` declares:
///
///   initial(workspace: *[state_max]u8) usize
///   step(workspace: *[state_max]u8, state_len: usize, seat: i32, move: []const u8) Reject!usize
///   result(state: []const u8) Reject!u8
///
/// `step` reads the state from the workspace and writes the next state over
/// it, so it validates before it writes.
pub fn Game(comptime Rules: type) type {
    return struct {
        pub fn address() i32 {
            return @intCast(@intFromPtr(&buffer));
        }

        pub fn initial() i32 {
            return written(Rules.initial(buffer[0..state_max]));
        }

        pub fn step(state_len: i32, seat: i32, move_len: i32) i32 {
            const used = bounded(state_len, state_max) orelse return reject(error.BadLength);
            const sent = bounded(move_len, move_max) orelse return reject(error.BadLength);
            const move: []const u8 = buffer[state_max..][0..sent];
            const next = Rules.step(buffer[0..state_max], used, seat, move) catch |reason| return reject(reason);
            return written(next);
        }

        pub fn result(state_len: i32) i32 {
            const used = bounded(state_len, state_max) orelse return reject(error.BadLength);
            const code = Rules.result(buffer[0..used]) catch |reason| return reject(reason);
            return if (code > 3) reject(error.BadState) else code;
        }
    };
}
