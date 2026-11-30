//! The board of Takeaway (takeaway.zig): the pile, and one control per legal take.
//! State: [remaining, nextSeat]. A control plays the one-byte move it shows as pips.

const abi = @import("abi.zig");
const view = @import("view.zig");

/// The opening pile of takeaway.zig.
const pile: u8 = 13;

pub fn draw(state: []const u8, scene: *view.Scene) abi.Reject!void {
    if (state.len != 2 or state[0] > pile or state[1] > 1) return error.BadState;
    const remaining = state[0];
    const seat: u1 = @intCast(state[1]);
    const colour: view.Palette = if (seat == 0) .seat0 else .seat1;

    scene.rect(0, 0, 255, 255, .board, null);

    // The pile: seven pieces to a row.
    var piece: u8 = 0;
    while (piece < remaining) : (piece += 1) {
        scene.circle(28 + 33 * (piece % 7), 60 + 44 * (piece / 7), 13, .line, null);
    }

    // The controls: take 1, 2 or 3, never more than the pile holds.
    var take: u8 = 1;
    while (take <= 3 and take <= remaining) : (take += 1) {
        const hit = view.Hit{ .seat = seat, .move = take };
        const left = take * 64 - 40;
        scene.rect(left, 190, 48, 40, colour, hit);
        var pip: u8 = 0;
        while (pip < take) : (pip += 1) {
            scene.circle(left + 12 + 12 * pip, 210, 4, .accent, hit);
        }
    }
}

const board = view.View(@This());

export fn game_abi() i32 {
    return view.version;
}

export fn game_buffer() i32 {
    return board.address();
}

export fn game_initial() i32 {
    return board.initial();
}

export fn game_step(state_len: i32, seat: i32, move_len: i32) i32 {
    return board.step(state_len, seat, move_len);
}

export fn game_result(state_len: i32) i32 {
    return board.result(state_len);
}
