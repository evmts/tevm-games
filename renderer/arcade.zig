//! The raylib renderer for a table.
//!
//! This file is compiled to a wasm32-freestanding object and linked by emcc
//! against a raylib static library built for PLATFORM_WEB. It calls the raylib
//! C API through the extern declarations below; there is no binding package.
//!
//! It draws what it is given and reports picks. It holds no game rules. The
//! JavaScript boundary (src/stage/stage.ts) passes scalars only, so no memory
//! is shared with the page:
//!
//!   stage_open(width, height) -> 1 when the window and GL context exist
//!   stage_resize(width, height)
//!   stage_palette(board, line, seat0, seat1, accent)      0xRRGGBB each
//!   stage_lines(cells, options, now, animate)             2 bits per cell
//!   stage_takeaway(remaining, total, options, now, animate)
//!   stage_scene_item(index, a, b)                         one authored record
//!   stage_scene(count)                                    show `count` records
//!   stage_pick(x, y) -> move byte under a framebuffer pixel, or -1
//!                       (authored scene: the record index, or -1)
//!   stage_hover(move)                                     -1 clears
//!   stage_draw(now) -> 1 while a transition still runs
//!   stage_close()
//!
//! `options` is a bit mask: bit n is set when move byte n may be played.
//! `now` is milliseconds on the page's performance clock.
//!
//! An authored scene is a list of up to 128 records, eight bytes each, packed
//! big-endian into two words: a = shape, x, y, width; b = height, palette,
//! seat, move. Shape is 0 rectangle or 1 ellipse. Positions and sizes are
//! 0..255 across a centred square. Palette is 0 board, 1 line, 2 seat0,
//! 3 seat1, 4 accent. Seat 0 or 1 marks a record that can be picked.

// ---- raylib 5.5 C API -------------------------------------------------------

const V2 = extern struct { x: f32, y: f32 };
const V3 = extern struct { x: f32, y: f32, z: f32 };
const Color = extern struct { r: u8, g: u8, b: u8, a: u8 };
const Camera3D = extern struct { position: V3, target: V3, up: V3, fovy: f32, projection: c_int };
const Ray = extern struct { position: V3, direction: V3 };
const BoundingBox = extern struct { min: V3, max: V3 };
const RayCollision = extern struct { hit: bool, distance: f32, point: V3, normal: V3 };
const Rectangle = extern struct { x: f32, y: f32, width: f32, height: f32 };

const LOG_NONE: c_int = 7;
const FLAG_MSAA_4X_HINT: c_uint = 0x20;
const CAMERA_PERSPECTIVE: c_int = 0;
const RL_TRIANGLES: c_int = 4;

extern fn SetTraceLogLevel(level: c_int) void;
extern fn SetConfigFlags(flags: c_uint) void;
extern fn InitWindow(width: c_int, height: c_int, title: [*:0]const u8) void;
extern fn IsWindowReady() bool;
extern fn CloseWindow() void;
extern fn SetWindowSize(width: c_int, height: c_int) void;
extern fn BeginDrawing() void;
extern fn EndDrawing() void;
extern fn ClearBackground(color: Color) void;
extern fn BeginMode3D(view: Camera3D) void;
extern fn EndMode3D() void;
extern fn GetScreenToWorldRayEx(position: V2, view: Camera3D, width: c_int, height: c_int) Ray;
extern fn GetRayCollisionBox(ray: Ray, bounds: BoundingBox) RayCollision;
extern fn DrawRectangleRec(rec: Rectangle, color: Color) void;
extern fn DrawEllipse(center_x: c_int, center_y: c_int, radius_h: f32, radius_v: f32, color: Color) void;

extern fn rlBegin(mode: c_int) void;
extern fn rlEnd() void;
extern fn rlVertex3f(x: f32, y: f32, z: f32) void;
extern fn rlColor4ub(r: u8, g: u8, b: u8, a: u8) void;
extern fn rlCheckRenderBatchLimit(vertex_count: c_int) bool;
extern fn rlDisableBackfaceCulling() void;

// Supplied by the Emscripten C library at link time.
extern fn sinf(x: f32) f32;
extern fn cosf(x: f32) f32;

// ---- state ------------------------------------------------------------------

const Game = enum(u8) { none, lines, takeaway, scene };
const Rgb = struct { r: u8, g: u8, b: u8 };

const Palette = struct {
    board: Rgb = .{ .r = 0xda, .g = 0xdc, .b = 0xda },
    line: Rgb = .{ .r = 0x9b, .g = 0x9f, .b = 0x9c },
    seat0: Rgb = .{ .r = 0x54, .g = 0x5b, .b = 0x5b },
    seat1: Rgb = .{ .r = 0x23, .g = 0x25, .b = 0x25 },
    accent: Rgb = .{ .r = 0xc2, .g = 0x51, .b = 0x2b },
};

const max_tokens = 64;
const max_records = 128;
const tween_ms: f64 = 220;
const tau: f32 = 6.2831853;

const State = struct {
    ready: bool = false,
    width: c_int = 0,
    height: c_int = 0,
    game: Game = .none,
    options: u32 = 0,
    hover: i32 = -1,
    animating: bool = false,
    // Lines: seat per cell (-1 empty) and when its piece started to grow.
    cell_seat: [9]i8 = [_]i8{-1} ** 9,
    cell_start: [9]f64 = [_]f64{-1} ** 9,
    // Takeaway: the pile, and when each token last changed visibility.
    total: usize = 0,
    remaining: usize = 0,
    token_shown: [max_tokens]bool = [_]bool{false} ** max_tokens,
    token_start: [max_tokens]f64 = [_]f64{-1} ** max_tokens,
    // Authored scene: two packed words per record.
    records: [max_records][2]u32 = [_][2]u32{.{ 0, 0 }} ** max_records,
    record_count: usize = 0,
};

var st = State{};
var pal = Palette{};

fn rgb(hex: u32) Rgb {
    return .{
        .r = @as(u8, @truncate(hex >> 16)),
        .g = @as(u8, @truncate(hex >> 8)),
        .b = @as(u8, @truncate(hex)),
    };
}

fn blend(from: Rgb, to: Rgb, amount: f32) Rgb {
    return .{
        .r = lerp8(from.r, to.r, amount),
        .g = lerp8(from.g, to.g, amount),
        .b = lerp8(from.b, to.b, amount),
    };
}

fn lerp8(from: u8, to: u8, amount: f32) u8 {
    const a: f32 = @floatFromInt(from);
    const b: f32 = @floatFromInt(to);
    return @intFromFloat(a + (b - a) * amount);
}

fn allows(move: i32) bool {
    if (move < 0 or move > 31) return false;
    const bit: u5 = @intCast(move);
    return ((st.options >> bit) & 1) == 1;
}

fn camera() Camera3D {
    const eye = if (st.game == .takeaway)
        V3{ .x = 0, .y = 4.6, .z = 6.4 }
    else
        V3{ .x = 0, .y = 5.4, .z = 4.3 };
    return .{
        .position = eye,
        .target = .{ .x = 0, .y = 0, .z = 0 },
        .up = .{ .x = 0, .y = 1, .z = 0 },
        .fovy = 36,
        .projection = CAMERA_PERSPECTIVE,
    };
}

/// Eased progress of a transition in 0..1. Marks the frame as animating
/// while the transition is unfinished.
fn tween(start: f64, now: f64) f32 {
    if (start < 0) return 1;
    const linear: f32 = @floatCast((now - start) / tween_ms);
    if (linear >= 1) return 1;
    st.animating = true;
    const rest: f32 = 1 - (if (linear < 0) 0 else linear);
    return 1 - rest * rest * rest;
}

fn cellX(index: usize) f32 {
    return @as(f32, @floatFromInt(index % 3)) - 1;
}

fn cellZ(index: usize) f32 {
    return @as(f32, @floatFromInt(index / 3)) - 1;
}

fn tokenGap() f32 {
    const count: f32 = @floatFromInt(if (st.total == 0) 1 else st.total);
    const spread = 5 / count;
    return if (spread < 0.4) spread else 0.4;
}

fn tokenX(index: usize) f32 {
    const middle = (@as(f32, @floatFromInt(st.total)) - 1) / 2;
    return (@as(f32, @floatFromInt(index)) - middle) * tokenGap();
}

// ---- shaded geometry ----------------------------------------------------------
//
// raylib's default shader has no lights, so each vertex colour carries a
// Lambert term computed here. Shapes are emitted in a local frame; `place`
// sets the turn about Y, the uniform scale and the position that follow.

const Pose = struct { x: f32 = 0, y: f32 = 0, z: f32 = 0, c: f32 = 1, s: f32 = 0, k: f32 = 1 };

var pose = Pose{};
var ink = Rgb{ .r = 255, .g = 255, .b = 255 };

// normalize(2.5, 6, 3.5)
const sun = V3{ .x = 0.3386, .y = 0.8127, .z = 0.4741 };

fn place(x: f32, y: f32, z: f32, turn: f32, scale: f32) void {
    pose = .{ .x = x, .y = y, .z = z, .c = cosf(turn), .s = sinf(turn), .k = scale };
}

fn tone(channel: u8, lit: f32) u8 {
    return @intFromFloat(@as(f32, @floatFromInt(channel)) * lit);
}

fn emit(px: f32, py: f32, pz: f32, nx: f32, ny: f32, nz: f32) void {
    const wx = (px * pose.c + pz * pose.s) * pose.k;
    const wz = (pz * pose.c - px * pose.s) * pose.k;
    const lx = nx * pose.c + nz * pose.s;
    const lz = nz * pose.c - nx * pose.s;
    const facing = lx * sun.x + ny * sun.y + lz * sun.z;
    const raw = 0.55 + 0.55 * (if (facing > 0) facing else 0);
    const lit: f32 = if (raw > 1) 1 else raw;
    rlColor4ub(tone(ink.r, lit), tone(ink.g, lit), tone(ink.b, lit), 255);
    rlVertex3f(pose.x + wx, pose.y + py * pose.k, pose.z + wz);
}

fn box(width: f32, height: f32, length: f32) void {
    const half = [3]f32{ width / 2, height / 2, length / 2 };
    _ = rlCheckRenderBatchLimit(36);
    rlBegin(RL_TRIANGLES);
    for (0..3) |axis| {
        const u = (axis + 1) % 3;
        const v = (axis + 2) % 3;
        for ([_]f32{ -1, 1 }) |sign| {
            var normal = [3]f32{ 0, 0, 0 };
            normal[axis] = sign;
            var corners: [4][3]f32 = undefined;
            for (0..4) |k| {
                const su: f32 = if (k == 0 or k == 3) -1 else 1;
                const sv: f32 = if (k < 2) -1 else 1;
                corners[k][axis] = sign * half[axis];
                corners[k][u] = su * half[u];
                corners[k][v] = sv * half[v];
            }
            for ([_]usize{ 0, 1, 2, 0, 2, 3 }) |k| {
                emit(corners[k][0], corners[k][1], corners[k][2], normal[0], normal[1], normal[2]);
            }
        }
    }
    rlEnd();
}

fn torusVertex(ring: f32, tube: f32, around: f32, across: f32) void {
    const ca = cosf(around);
    const sa = sinf(around);
    const cb = cosf(across);
    const sb = sinf(across);
    const reach = ring + tube * cb;
    emit(reach * ca, tube * sb, reach * sa, cb * ca, sb, cb * sa);
}

/// A torus lying flat, its axis along Y.
fn torus(ring: f32, tube: f32) void {
    const around_steps = 32;
    const across_steps = 12;
    _ = rlCheckRenderBatchLimit(around_steps * across_steps * 6);
    rlBegin(RL_TRIANGLES);
    for (0..around_steps) |i| {
        const a0 = tau * @as(f32, @floatFromInt(i)) / around_steps;
        const a1 = tau * @as(f32, @floatFromInt(i + 1)) / around_steps;
        for (0..across_steps) |j| {
            const b0 = tau * @as(f32, @floatFromInt(j)) / across_steps;
            const b1 = tau * @as(f32, @floatFromInt(j + 1)) / across_steps;
            torusVertex(ring, tube, a0, b0);
            torusVertex(ring, tube, a1, b0);
            torusVertex(ring, tube, a1, b1);
            torusVertex(ring, tube, a0, b0);
            torusVertex(ring, tube, a1, b1);
            torusVertex(ring, tube, a0, b1);
        }
    }
    rlEnd();
}

/// An upright cylinder centred on the pose, with a top cap.
fn cylinder(radius: f32, height: f32) void {
    const sides = 24;
    const top = height / 2;
    _ = rlCheckRenderBatchLimit(sides * 9);
    rlBegin(RL_TRIANGLES);
    for (0..sides) |i| {
        const a0 = tau * @as(f32, @floatFromInt(i)) / sides;
        const a1 = tau * @as(f32, @floatFromInt(i + 1)) / sides;
        const c0 = cosf(a0);
        const s0 = sinf(a0);
        const c1 = cosf(a1);
        const s1 = sinf(a1);
        emit(radius * c0, -top, radius * s0, c0, 0, s0);
        emit(radius * c1, -top, radius * s1, c1, 0, s1);
        emit(radius * c1, top, radius * s1, c1, 0, s1);
        emit(radius * c0, -top, radius * s0, c0, 0, s0);
        emit(radius * c1, top, radius * s1, c1, 0, s1);
        emit(radius * c0, top, radius * s0, c0, 0, s0);
        emit(0, top, 0, 0, 1, 0);
        emit(radius * c0, top, radius * s0, 0, 1, 0);
        emit(radius * c1, top, radius * s1, 0, 1, 0);
    }
    rlEnd();
}

// ---- boards -------------------------------------------------------------------

fn drawLines(now: f64) void {
    ink = pal.board;
    place(0, -0.12, 0, 0, 1);
    box(3.5, 0.24, 3.5);

    ink = pal.line;
    for ([_]f32{ -0.5, 0.5 }) |offset| {
        place(offset, 0.02, 0, 0, 1);
        box(0.05, 0.04, 3.1);
        place(0, 0.02, offset, 0, 1);
        box(3.1, 0.04, 0.05);
    }

    if (st.hover >= 0 and st.hover < 9 and allows(st.hover)) {
        const index: usize = @intCast(st.hover);
        ink = blend(pal.board, pal.accent, 0.3);
        place(cellX(index), 0.012, cellZ(index), 0, 1);
        box(0.9, 0.02, 0.9);
    }

    for (0..9) |index| {
        const seat = st.cell_seat[index];
        if (seat < 0) continue;
        const scale = tween(st.cell_start[index], now);
        if (scale <= 0.001) continue;
        if (seat == 0) {
            ink = pal.seat0;
            place(cellX(index), 0.1, cellZ(index), 0, scale);
            torus(0.27, 0.07);
        } else {
            ink = pal.seat1;
            place(cellX(index), 0.08, cellZ(index), tau / 8, scale);
            box(0.72, 0.12, 0.14);
            place(cellX(index), 0.08, cellZ(index), -tau / 8, scale);
            box(0.72, 0.12, 0.14);
        }
    }
}

fn drawTakeaway(now: f64) void {
    ink = pal.board;
    place(0, -0.12, 0, 0, 1);
    box(5.6, 0.24, 1.6);

    const take: usize = if (st.hover > 0 and allows(st.hover)) @intCast(st.hover) else 0;
    for (0..st.total) |index| {
        const progress = tween(st.token_start[index], now);
        const scale = if (st.token_shown[index]) progress else 1 - progress;
        if (scale <= 0.001) continue;
        const hot = index < st.remaining and index + take >= st.remaining;
        ink = if (hot) pal.accent else pal.seat1;
        place(tokenX(index), 0.25, 0, 0, scale);
        cylinder(0.14, 0.5);
    }
}

// ---- authored scene -----------------------------------------------------------

fn byteOf(word: u32, shift: u5) f32 {
    return @floatFromInt((word >> shift) & 0xff);
}

/// The record's bounds in framebuffer pixels, inside a centred square.
fn recordBounds(index: usize) Rectangle {
    const width: f32 = @floatFromInt(st.width);
    const height: f32 = @floatFromInt(st.height);
    const side = if (width < height) width else height;
    const unit = side / 255;
    const a = st.records[index][0];
    return .{
        .x = (width - side) / 2 + byteOf(a, 16) * unit,
        .y = (height - side) / 2 + byteOf(a, 8) * unit,
        .width = byteOf(a, 0) * unit,
        .height = byteOf(st.records[index][1], 24) * unit,
    };
}

fn isEllipse(index: usize) bool {
    return (st.records[index][0] >> 24) == 1;
}

fn playable(index: usize) bool {
    return ((st.records[index][1] >> 8) & 0xff) < 2;
}

fn paletteColour(index: u32) Rgb {
    return switch (index) {
        0 => pal.board,
        1 => pal.line,
        2 => pal.seat0,
        3 => pal.seat1,
        else => pal.accent,
    };
}

fn drawScene() void {
    for (0..st.record_count) |index| {
        const palette = (st.records[index][1] >> 16) & 0xff;
        var colour = paletteColour(palette);
        if (st.hover >= 0 and @as(usize, @intCast(st.hover)) == index and playable(index)) {
            colour = blend(colour, if (palette >= 4) pal.board else pal.accent, 0.45);
        }
        const tint = Color{ .r = colour.r, .g = colour.g, .b = colour.b, .a = 255 };
        const bounds = recordBounds(index);
        if (isEllipse(index)) {
            DrawEllipse(
                @intFromFloat(bounds.x + bounds.width / 2),
                @intFromFloat(bounds.y + bounds.height / 2),
                bounds.width / 2,
                bounds.height / 2,
                tint,
            );
        } else {
            DrawRectangleRec(bounds, tint);
        }
    }
}

/// The topmost playable record under a pixel, or -1. Later records draw on top.
fn pickScene(x: f32, y: f32) i32 {
    var index = st.record_count;
    while (index > 0) {
        index -= 1;
        if (!playable(index)) continue;
        const bounds = recordBounds(index);
        if (bounds.width <= 0 or bounds.height <= 0) continue;
        const dx = (x - bounds.x) / bounds.width - 0.5;
        const dy = (y - bounds.y) / bounds.height - 0.5;
        const inside = if (isEllipse(index))
            dx * dx + dy * dy <= 0.25
        else
            dx >= -0.5 and dx <= 0.5 and dy >= -0.5 and dy <= 0.5;
        if (inside) return @intCast(index);
    }
    return -1;
}

fn probe(ray: Ray, cx: f32, cy: f32, cz: f32, hx: f32, hy: f32, hz: f32) f32 {
    const hit = GetRayCollisionBox(ray, .{
        .min = .{ .x = cx - hx, .y = cy - hy, .z = cz - hz },
        .max = .{ .x = cx + hx, .y = cy + hy, .z = cz + hz },
    });
    return if (hit.hit) hit.distance else -1;
}

// ---- exports ------------------------------------------------------------------

export fn stage_open(width: i32, height: i32) i32 {
    if (st.ready) return 1;
    st.width = if (width < 1) 1 else width;
    st.height = if (height < 1) 1 else height;
    SetTraceLogLevel(LOG_NONE);
    SetConfigFlags(FLAG_MSAA_4X_HINT);
    InitWindow(st.width, st.height, "");
    if (!IsWindowReady()) return 0;
    rlDisableBackfaceCulling();
    st.ready = true;
    return 1;
}

export fn stage_resize(width: i32, height: i32) void {
    if (!st.ready or width < 1 or height < 1) return;
    if (width == st.width and height == st.height) return;
    st.width = width;
    st.height = height;
    SetWindowSize(width, height);
}

export fn stage_palette(board: u32, line: u32, seat0: u32, seat1: u32, accent: u32) void {
    pal = .{
        .board = rgb(board),
        .line = rgb(line),
        .seat0 = rgb(seat0),
        .seat1 = rgb(seat1),
        .accent = rgb(accent),
    };
}

/// `cells` packs nine cells, two bits each: 0 empty, otherwise seat + 1.
/// The first board of a game appears without a transition.
export fn stage_lines(cells: u32, options: u32, now: f64, animate: i32) void {
    const fresh = st.game != .lines;
    st.game = .lines;
    st.options = options;
    st.hover = -1;
    for (0..9) |index| {
        const shift: u5 = @intCast(index * 2);
        const raw: i8 = @intCast((cells >> shift) & 3);
        const seat: i8 = if (raw > 2) 1 else raw - 1;
        if (fresh or st.cell_seat[index] != seat) {
            st.cell_seat[index] = seat;
            st.cell_start[index] = if (!fresh and seat >= 0 and animate != 0) now else -1;
        }
    }
}

export fn stage_takeaway(remaining: i32, total: i32, options: u32, now: f64, animate: i32) void {
    const limit: i32 = max_tokens;
    var pile: i32 = if (total > remaining) total else remaining;
    if (pile < 0) pile = 0;
    if (pile > limit) pile = limit;
    var left: i32 = remaining;
    if (left < 0) left = 0;
    if (left > pile) left = pile;
    const pile_size: usize = @intCast(pile);
    const left_size: usize = @intCast(left);

    const fresh = st.game != .takeaway or st.total != pile_size;
    st.game = .takeaway;
    st.options = options;
    st.hover = -1;
    st.total = pile_size;
    st.remaining = left_size;
    for (0..max_tokens) |index| {
        const shown = index < left_size;
        if (fresh) {
            st.token_shown[index] = shown;
            st.token_start[index] = -1;
        } else if (st.token_shown[index] != shown) {
            st.token_shown[index] = shown;
            st.token_start[index] = if (animate != 0) now else -1;
        }
    }
}

/// Stores one authored record. `stage_scene` shows the stored records.
export fn stage_scene_item(index: i32, a: u32, b: u32) void {
    if (index < 0 or index >= max_records) return;
    st.records[@intCast(index)] = .{ a, b };
}

export fn stage_scene(count: i32) void {
    st.game = .scene;
    st.hover = -1;
    st.record_count = if (count < 0) 0 else if (count > max_records) max_records else @intCast(count);
}

/// The move byte under a framebuffer pixel, or -1. For an authored scene,
/// the index of the record instead.
export fn stage_pick(x: f32, y: f32) i32 {
    if (!st.ready or st.game == .none) return -1;
    if (st.game == .scene) return pickScene(x, y);
    const ray = GetScreenToWorldRayEx(.{ .x = x, .y = y }, camera(), st.width, st.height);
    var best: i32 = -1;
    var nearest: f32 = 1.0e30;
    if (st.game == .lines) {
        for (0..9) |index| {
            const move: i32 = @intCast(index);
            if (!allows(move)) continue;
            const distance = probe(ray, cellX(index), 0.012, cellZ(index), 0.45, 0.012, 0.45);
            if (distance >= 0 and distance < nearest) {
                nearest = distance;
                best = move;
            }
        }
    } else {
        const reach = tokenGap() / 2;
        const half_width: f32 = if (reach > 0.14) reach else 0.14;
        for (0..st.remaining) |index| {
            const move: i32 = @intCast(st.remaining - index);
            if (!allows(move)) continue;
            const distance = probe(ray, tokenX(index), 0.25, 0, half_width, 0.25, 0.2);
            if (distance >= 0 and distance < nearest) {
                nearest = distance;
                best = move;
            }
        }
    }
    return best;
}

export fn stage_hover(move: i32) void {
    st.hover = move;
}

/// Draws one frame. Returns 1 while a transition still runs.
export fn stage_draw(now: f64) i32 {
    if (!st.ready) return 0;
    st.animating = false;
    BeginDrawing();
    ClearBackground(.{ .r = 0, .g = 0, .b = 0, .a = 0 });
    if (st.game == .scene) {
        drawScene();
    } else {
        BeginMode3D(camera());
        switch (st.game) {
            .lines => drawLines(now),
            .takeaway => drawTakeaway(now),
            else => {},
        }
        EndMode3D();
    }
    EndDrawing();
    return @intFromBool(st.animating);
}

export fn stage_close() void {
    if (!st.ready) return;
    st.ready = false;
    CloseWindow();
}
