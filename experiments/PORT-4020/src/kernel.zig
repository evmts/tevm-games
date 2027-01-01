//! The search kernel. It knows nothing about any game: a position is a byte string, a move is a
//! short byte string, and the published module decides what is legal and who has won.
//!
//! `root.linked` picks the executor. Linked: the kernel calls the instrumented game directly,
//! WebAssembly to WebAssembly. Host: every call goes through JavaScript, which is how the
//! benchmark runs this same search on the interpreter that ships today.

const linked = @import("root").linked;

/// Largest position the search handles. The ABI allows 4096; longer ones are declined, not guessed.
pub const max_state = 512;
const illegal: i32 = -1;
const too_long: i32 = -100;

const game = struct {
    /// A step in a fresh instance whose state area is already filled. Low word: the game's answer.
    /// Bit 32: it wrote to the state area.
    extern "game" fn play(u32, u32, u32, u32) u64;
    extern "game" fn result(i32) i32;
    extern "game" fn peek(u32) u64;
    extern "game" fn poke(u32, u64) void;
    extern "game" fn poke8(u32, u32) void;
    /// Restores everything outside the state area to what a new instance holds.
    extern "game" fn fresh() void;
    /// Same, for the state area.
    extern "game" fn fresh_state() void;
};
/// A second instance of the game that also reports, in bit 33, whether a call read the move.
const watched = struct {
    extern "watched" fn play(u32, u32, u32, u32) u64;
    extern "watched" fn poke(u32, u64) void;
    extern "watched" fn poke8(u32, u32) void;
    extern "watched" fn fresh_state() void;
};
const host = struct {
    extern "host" fn load([*]const u8, u32) void;
    extern "host" fn attempt(i32, u32, u32, [*]u8) i32;
    extern "host" fn result([*]const u8, u32) i32;
};

var base: u32 = 0;
var held: [*]const u8 = undefined;
var held_len: u32 = 0;
var held_ok = false;
export var calls: u64 = 0;
export var io: [max_state + 8]u8 align(8) = undefined;
var next: [max_state + 8]u8 align(8) = undefined;

fn write(comptime into: type) void {
    into.fresh_state();
    var i: u32 = 0;
    while (i + 8 <= held_len) : (i += 8) into.poke(base + i, @as(*align(1) const u64, @ptrCast(held + i)).*);
    while (i < held_len) : (i += 1) into.poke8(base + i, held[i]);
}

fn hold(state: [*]const u8, len: u32) void {
    held = state;
    held_len = len;
    held_ok = false;
    if (!linked) host.load(state, len);
}

/// Plays a move on the held position. Fills `next` and returns its length, or a negative refusal.
fn attempt(seat: u32, bytes: u32, played: u32) i32 {
    calls += 1;
    if (!linked) return host.attempt(@intCast(seat), bytes, played, &next);
    if (!held_ok) write(game);
    held_ok = false; // stays so if the call traps
    const answer = game.play(held_len, seat, bytes, played);
    held_ok = answer >> 32 & 1 == 0;
    const len: i32 = @bitCast(@as(u32, @truncate(answer)));
    if (len < 0 or len > 4096) return illegal;
    if (len > max_state) return too_long;
    var i: u32 = 0;
    while (i < len) : (i += 8) @as(*align(1) u64, @ptrCast(next[i..].ptr)).* = game.peek(base + i);
    return len;
}

/// True when the game refuses this seat without reading the move. Calls are pure, so the same
/// refusal then holds for every move of this length, and none of them need trying.
fn barred(seat: u32) bool {
    if (!linked) return false;
    calls += 1;
    write(watched);
    const answer = watched.play(held_len, seat, move_len, 0);
    return answer >> 33 == 0 and @as(i32, @bitCast(@as(u32, @truncate(answer)))) < 0;
}

fn outcome(state: [*]const u8, len: u32) i32 {
    calls += 1;
    if (!linked) return host.result(state, len);
    const was = .{ held, held_len };
    held = state;
    held_len = len;
    game.fresh();
    write(game);
    const code = game.result(@intCast(len));
    held = was[0];
    held_len = was[1];
    held_ok = false;
    return code;
}

// ---- Memory. One bump region, sized once by `setup` or `mcts_setup`. ----

extern var __heap_base: u8;
var heap: usize = 0;

fn alloc(comptime T: type, count: usize) ?[*]T {
    if (heap == 0) heap = @intFromPtr(&__heap_base);
    heap = (heap + 15) & ~@as(usize, 15);
    const from = heap;
    const end = @as(u64, from) + @as(u64, count) * @sizeOf(T);
    if (end > 0xffff_0000) return null;
    const pages = (@as(usize, @intCast(end)) + 65535) >> 16;
    const now = @wasmMemorySize(0);
    if (pages > now and @wasmMemoryGrow(0, pages - now) < 0) return null;
    heap = @intCast(end);
    return @ptrFromInt(from);
}

export fn configure(address: u32) void {
    base = address;
}

/// A trap left the game instance mid-call. The next attempt starts from a restored one.
export fn recover() void {
    held_ok = false;
}

// ---- Exact solver: enumerate every reachable position, then solve backwards from the results. ----

pub const Status = enum(i32) { more = 0, done = 1, over_budget = 2, contested = 3, bad_result = 4, long_state = 5 };

var node_cap: u32 = 0;
var edge_cap: u32 = 0;
var arena_cap: u32 = 0;
var move_len: u32 = 1;
var table_mask: u32 = 0;
var table: [*]u32 = undefined;
var arena: [*]u8 = undefined;
var arena_used: u32 = 0;
export var at: [*]u32 = undefined; // arena offset of a position; at[n + 1] ends it
export var first: [*]u32 = undefined; // first edge of a position
export var child: [*]u32 = undefined;
export var move: [*]u16 = undefined;
var stamp: [*]u32 = undefined;
export var mover: [*]u8 = undefined; // 0, 1, or 2 when nobody can move
export var value: [*]u8 = undefined; // 1 seat 0 wins, 2 seat 1 wins, 3 draw
export var depth: [*]u16 = undefined; // plies to that win with best play
export var nodes: u32 = 0;
export var edges: u32 = 0;
export var terminals: u32 = 0;
/// Running positions where neither seat has a legal move: a match there can never finish.
export var stuck: u32 = 0;
var cursor: u32 = 0;
var opened = false;
var in_result = false;
var in_probe = false;
var seat_at: u32 = 0;
var move_at: u32 = 0;
var asked = false; // `barred` was called for this seat

export fn setup(node_max: u32, edge_max: u32, arena_max: u32, move_bytes: u32) i32 {
    node_cap = node_max;
    edge_cap = edge_max;
    arena_cap = arena_max;
    move_len = move_bytes;
    var size: u32 = 16;
    while (size < node_max * 2) size *= 2;
    table_mask = size - 1;
    table = alloc(u32, size) orelse return -1;
    arena = alloc(u8, arena_max + 8) orelse return -1;
    at = alloc(u32, node_max + 1) orelse return -1;
    first = alloc(u32, node_max + 1) orelse return -1;
    stamp = alloc(u32, node_max) orelse return -1;
    mover = alloc(u8, node_max) orelse return -1;
    value = alloc(u8, node_max) orelse return -1;
    depth = alloc(u16, node_max) orelse return -1;
    child = alloc(u32, edge_max) orelse return -1;
    move = alloc(u16, edge_max) orelse return -1;
    @memset(table[0..size], 0);
    return 0;
}

fn hash(bytes: [*]const u8, len: u32) u32 {
    var h: u64 = 0x9e3779b97f4a7c15 ^ @as(u64, len);
    var i: u32 = 0;
    while (i + 8 <= len) : (i += 8) h = mix(h ^ @as(*align(1) const u64, @ptrCast(bytes + i)).*);
    var tail: u64 = 0;
    while (i < len) : (i += 1) tail = tail << 8 | bytes[i];
    h = mix(h ^ tail);
    return @truncate(h ^ (h >> 32));
}
fn mix(x: u64) u64 {
    const y = (x ^ (x >> 32)) *% 0xd6e8feb86659fd93;
    return y ^ (y >> 32);
}
fn same(a: [*]const u8, b: [*]const u8, len: u32) bool {
    var i: u32 = 0;
    while (i < len) : (i += 1) if (a[i] != b[i]) return false;
    return true;
}

/// Full bytes are compared, so a hash collision can never merge two positions.
fn find(bytes: [*]const u8, len: u32, insert: bool) ?u32 {
    var slot = hash(bytes, len) & table_mask;
    while (table[slot] != 0) : (slot = (slot + 1) & table_mask) {
        const n = table[slot] - 1;
        if (at[n + 1] - at[n] == len and same(arena + at[n], bytes, len)) return n;
    }
    if (!insert or nodes == node_cap or arena_used + len > arena_cap) return null;
    var i: u32 = 0;
    while (i < len) : (i += 1) arena[arena_used + i] = bytes[i];
    at[nodes] = arena_used;
    arena_used += len;
    at[nodes + 1] = arena_used;
    stamp[nodes] = 0;
    nodes += 1;
    table[slot] = nodes;
    return nodes - 1;
}

/// Index of the position in `io`, or -1.
export fn lookup(len: u32) i32 {
    return if (find(&io, len, false)) |n| @intCast(n) else -1;
}
/// Copies a position to `io` and returns its length.
export fn read(n: u32) u32 {
    const len = at[n + 1] - at[n];
    for (0..len) |i| io[i] = arena[at[n] + i];
    return len;
}
/// Starts from the position in `io`.
export fn start(len: u32) i32 {
    return if (len <= max_state and find(&io, len, true) != null) 0 else -1;
}
/// Called after a trap. A trapping step is a refused move, exactly as on the shipped
/// interpreter. A trapping result is a broken game. Returns 1 when the search can go on.
export fn skip() i32 {
    recover();
    if (in_result) return 0;
    if (in_probe) { // nothing learned: try every move
        in_probe = false;
        return 1;
    }
    move_at += 1;
    return 1;
}

/// Expands up to `budget` positions. Re-entrant: all progress is in memory, so a trap in the
/// game or a pause to report progress loses nothing.
export fn expand(budget: u32) i32 {
    const s = run(budget);
    return @intFromEnum(s);
}
fn run(budget: u32) Status {
    const universe = @as(u32, 1) << @intCast(8 * move_len);
    var left = budget;
    while (cursor < nodes) {
        const n = cursor;
        const state = arena + at[n];
        const len = at[n + 1] - at[n];
        if (!opened) {
            if (left == 0) return .more;
            left -= 1;
            first[n] = edges;
            mover[n] = 2;
            depth[n] = 0;
            in_result = true;
            const code = outcome(state, len);
            in_result = false;
            if (code < 0 or code > 3) return .bad_result;
            value[n] = @intCast(code);
            if (code != 0) {
                terminals += 1;
                cursor += 1;
                continue;
            }
            seat_at = 0;
            move_at = 0;
            asked = false;
            opened = true;
        }
        hold(state, len);
        while (seat_at < 2) : ({ seat_at += 1; move_at = 0; asked = false; }) {
            if (!asked) {
                asked = true;
                in_probe = true;
                const none = barred(seat_at);
                in_probe = false;
                if (none) continue;
            }
            while (move_at < universe) : (move_at += 1) {
                const size = attempt(seat_at, move_len, move_at);
                if (size < 0) {
                    if (size == too_long) return .long_state;
                    continue;
                }
                if (mover[n] != 2 and mover[n] != seat_at) return .contested;
                mover[n] = @intCast(seat_at);
                const to = find(&next, @intCast(size), true) orelse return .over_budget;
                if (stamp[to] == n + 1) continue; // another spelling of a move already listed
                stamp[to] = n + 1;
                if (edges == edge_cap) return .over_budget;
                child[edges] = to;
                move[edges] = @intCast(move_at);
                edges += 1;
            }
        }
        if (mover[n] == 2) stuck += 1;
        opened = false;
        cursor += 1;
    }
    first[nodes] = edges;
    return .done;
}

/// Retrograde analysis. Works for cyclic games and for games where a seat moves twice.
/// Returns the value of the start position, or -1 when memory runs out.
export fn solve() i32 {
    const back = alloc(u32, nodes + 1) orelse return -1;
    const parent = alloc(u32, edges + 1) orelse return -1;
    const open = alloc(u32, nodes) orelse return -1;
    const queue = alloc(u32, nodes) orelse return -1;
    @memset(back[0 .. nodes + 1], 0);
    for (0..edges) |e| back[child[e]] += 1;
    var sum: u32 = 0;
    for (0..nodes) |n| {
        sum += back[n];
        back[n] = sum;
        open[n] = first[n + 1] - first[n];
    }
    back[nodes] = sum;
    var n = nodes;
    while (n > 0) {
        n -= 1;
        for (first[n]..first[n + 1]) |e| {
            back[child[e]] -= 1;
            parent[back[child[e]]] = n;
        }
    }
    var head: u32 = 0;
    var tail: u32 = 0;
    for (0..nodes) |i| if (value[i] == 1 or value[i] == 2) {
        queue[tail] = @intCast(i);
        tail += 1;
    };
    while (head < tail) : (head += 1) {
        const won = queue[head];
        for (back[won]..back[won + 1]) |p| {
            const from = parent[p];
            if (value[from] != 0) continue;
            if (mover[from] + 1 != value[won]) {
                open[from] -= 1;
                if (open[from] != 0) continue;
            }
            value[from] = value[won];
            depth[from] = depth[won] + 1;
            queue[tail] = from;
            tail += 1;
        }
    }
    for (0..nodes) |i| if (value[i] == 0) {
        value[i] = 3;
    };
    return value[0];
}

/// Best edge of a solved position: win soonest, else draw, else lose latest. -1 when it has none.
export fn best(n: u32) i32 {
    const me = mover[n] + 1;
    var pick: i32 = -1;
    var top: i32 = -1;
    for (first[n]..first[n + 1]) |e| {
        const c = child[e];
        const d: i32 = depth[c];
        const score: i32 = if (value[c] == me) 300000 - d else if (value[c] == 3) 150000 else d;
        if (score > top) {
            top = score;
            pick = @intCast(e);
        }
    }
    return pick;
}

// ---- Monte Carlo tree search, for games too large to enumerate. ----

const Node = extern struct { state: u32, len: u32, parent: u32, first: u32, count: u32, visits: u32, score: f32, move: u16, seat: u8, code: u8 };
const unexpanded = 0xffff_ffff;
var tree: [*]Node = undefined;
var tree_cap: u32 = 0;
var tree_used: u32 = 0;
var known: [65536 / 32]u32 = undefined;
var letters: [1024]u16 = undefined;
var letter_count: u32 = 0;
var seed: u64 = 1;
var roll: [max_state + 8]u8 align(8) = undefined;
export var playouts: u32 = 0;
export var broken: i32 = 0;

fn random(limit: u32) u32 {
    seed ^= seed << 13;
    seed ^= seed >> 7;
    seed ^= seed << 17;
    return @intCast(((seed >> 32) * limit) >> 32);
}

export fn mcts_setup(node_max: u32, arena_max: u32, move_bytes: u32) i32 {
    tree_cap = node_max;
    arena_cap = arena_max;
    move_len = move_bytes;
    tree = alloc(Node, node_max) orelse return -1;
    arena = alloc(u8, arena_max + 8) orelse return -1;
    return 0;
}
/// Starts a search from the position in `io`.
export fn mcts_start(len: u32, seed_value: u32) i32 {
    tree_used = 0;
    arena_used = 0;
    playouts = 0;
    broken = 0;
    letter_count = 0;
    @memset(&known, 0);
    seed = mix(@as(u64, seed_value) + 1) | 1;
    if (len > max_state) return -1;
    const code = outcome(&io, len);
    if (code < 0 or code > 3) return -1;
    return if (add(&io, len, 0, 0, 0, @intCast(code))) 0 else -1;
}
fn add(bytes: [*]const u8, len: u32, parent: u32, played: u32, seat: u32, code: u8) bool {
    if (tree_used == tree_cap or arena_used + len > arena_cap) return false;
    for (0..len) |i| arena[arena_used + i] = bytes[i];
    tree[tree_used] = .{ .state = arena_used, .len = len, .parent = parent, .first = unexpanded, .count = 0, .visits = 0, .score = 0, .move = @intCast(played), .seat = @intCast(seat), .code = code };
    arena_used += len;
    tree_used += 1;
    return true;
}
/// Tries every move, so the tree itself never misses a legal one. `code` stays 255 until visited.
fn grow(n: u32) bool {
    const begin = tree_used;
    const universe = @as(u32, 1) << @intCast(8 * move_len);
    hold(arena + tree[n].state, tree[n].len);
    var seat: u32 = 0;
    while (seat < 2) : (seat += 1) {
        if (barred(seat)) continue;
        for (0..universe) |m| {
            const size = attempt(seat, move_len, m);
            if (size == too_long) broken = 1;
            if (size < 0) continue;
            if (known[m >> 5] >> @intCast(m & 31) & 1 == 0 and letter_count < letters.len) {
                known[m >> 5] |= @as(u32, 1) << @intCast(m & 31);
                letters[letter_count] = @intCast(m);
                letter_count += 1;
            }
            if (!add(&next, @intCast(size), n, m, seat, 255)) {
                tree_used = begin;
                return false;
            }
        }
        if (tree_used != begin) break;
    }
    tree[n].first = begin;
    tree[n].count = tree_used - begin;
    return true;
}
fn playout(state: [*]const u8, size: u32) u8 {
    var len = size;
    for (0..len) |i| roll[i] = state[i];
    var seat: u32 = random(2);
    for (0..1024) |_| {
        const code = outcome(&roll, len);
        if (code < 0 or code > 3) broken = 1;
        if (code != 0) return if (code > 0 and code < 4) @intCast(code) else 3;
        hold(&roll, len);
        const from = random(letter_count);
        var moved: i32 = -1;
        for (0..2) |_| {
            for (0..letter_count) |k| {
                const i = from + @as(u32, @intCast(k));
                moved = attempt(seat, move_len, letters[if (i < letter_count) i else i - letter_count]);
                if (moved >= 0) break;
            }
            seat = 1 - seat; // the other seat is the likely next mover
            if (moved >= 0) break;
        }
        if (moved < 0) return 3;
        len = @intCast(moved);
        for (0..len) |i| roll[i] = next[i];
    }
    return 3;
}
/// Runs `count` iterations. Returns 0 when memory is full.
export fn mcts_run(count: u32) i32 {
    for (0..count) |_| {
        var n: u32 = 0;
        while (true) {
            const node = &tree[n];
            if (node.code == 255) {
                const code = outcome(arena + node.state, node.len);
                if (code < 0 or code > 3) broken = 1;
                node.code = if (code < 0 or code > 3) 3 else @intCast(code);
            }
            if (node.code != 0) break;
            if (node.first == unexpanded) {
                if (node.visits == 0 and n != 0) break;
                if (!grow(n)) return 0;
            }
            if (node.count == 0) break;
            const lead = 1.96 * @log(@as(f32, @floatFromInt(node.visits + 1)));
            var top: f32 = -1;
            var pick = node.first;
            for (node.first..node.first + node.count) |c| {
                const v: f32 = @floatFromInt(tree[c].visits);
                const s = if (tree[c].visits == 0) 1e6 + @as(f32, @floatFromInt(random(1000))) else tree[c].score / v + @sqrt(lead / v);
                if (s > top) {
                    top = s;
                    pick = @intCast(c);
                }
            }
            n = pick;
        }
        const code = if (tree[n].code != 0) tree[n].code else playout(arena + tree[n].state, tree[n].len);
        playouts += 1;
        while (true) {
            tree[n].visits += 1;
            tree[n].score += if (code == 3) 0.5 else if (code == tree[n].seat + 1) 1 else 0;
            if (n == 0) break;
            n = tree[n].parent;
        }
    }
    return 1;
}
/// Most visited root move: seat << 16 | move, or -1.
export fn mcts_best() i32 {
    if (tree[0].first == unexpanded) return -1;
    var pick: i32 = -1;
    var top: u32 = 0;
    for (tree[0].first..tree[0].first + tree[0].count) |c| if (tree[c].visits > top) {
        top = tree[c].visits;
        pick = @intCast(@as(u32, tree[c].seat) << 16 | tree[c].move);
    };
    return pick;
}
