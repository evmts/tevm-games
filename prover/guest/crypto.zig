//! Keccak-256 and Ethereum secp256k1 recovery for the settlement guest.
//! Zig std.crypto only. Built by ../guest/build.rs as a static library for
//! riscv64im (SP1 guest) and for the native target (host tests, native replay).
const std = @import("std");

const Secp = std.crypto.ecc.Secp256k1;
const Scalar = Secp.scalar.Scalar;
const Keccak256 = std.crypto.hash.sha3.Keccak256;

fn keccak(input: []const u8) [32]u8 {
    var out: [32]u8 = undefined;
    Keccak256.hash(input, &out, .{});
    return out;
}

/// Reduce a 32-byte big-endian integer modulo the group order.
fn reduce(bytes: [32]u8) Scalar {
    var wide = [_]u8{0} ** 48;
    @memcpy(wide[16..48], &bytes);
    return Scalar.fromBytes48(wide, .big);
}

fn addressOf(point: Secp) [20]u8 {
    const sec1 = point.toUncompressedSec1();
    const digest = keccak(sec1[1..65]);
    var out: [20]u8 = undefined;
    @memcpy(&out, digest[12..32]);
    return out;
}

/// Ethereum `ecrecover`: signature is r(32) s(32) v(1), v in {0, 1, 27, 28}.
/// r and s must be canonical non-zero scalars. High s is accepted, as the EVM precompile does.
fn recover(digest: [32]u8, sig: [65]u8) ![20]u8 {
    const odd = switch (sig[64]) {
        0, 27 => false,
        1, 28 => true,
        else => return error.BadRecoveryId,
    };
    const r = try Scalar.fromBytes(sig[0..32].*, .big);
    const s = try Scalar.fromBytes(sig[32..64].*, .big);
    if (r.isZero() or s.isZero()) return error.ZeroScalar;

    const x = try Secp.Fe.fromBytes(sig[0..32].*, .big);
    const y = try Secp.recoverY(x, odd);
    const big_r = try Secp.fromAffineCoordinates(.{ .x = x, .y = y });

    // Q = r^-1 * (s*R - z*G)
    const r_inv = r.invert();
    const digest_factor = reduce(digest).mul(r_inv).neg();
    const signature_factor = s.mul(r_inv);
    const q = try Secp.mulDoubleBasePublic(Secp.basePoint, digest_factor.toBytes(.big), big_r, signature_factor.toBytes(.big), .big);
    try q.rejectIdentity();
    return addressOf(q);
}

/// Deterministic signer for fixtures and tests. Nonce = keccak(secret || digest) mod n.
fn sign(digest: [32]u8, secret: [32]u8) ![65]u8 {
    const d = try Scalar.fromBytes(secret, .big);
    if (d.isZero()) return error.ZeroScalar;
    var seed: [64]u8 = undefined;
    @memcpy(seed[0..32], &secret);
    @memcpy(seed[32..64], &digest);
    const k = reduce(keccak(&seed));
    if (k.isZero()) return error.ZeroScalar;
    const point = try Secp.basePoint.mul(k.toBytes(.big), .big);
    const affine = point.affineCoordinates();
    const r = reduce(affine.x.toBytes(.big));
    const s = k.invert().mul(reduce(digest).add(r.mul(d)));
    if (r.isZero() or s.isZero()) return error.ZeroScalar;
    var out: [65]u8 = undefined;
    @memcpy(out[0..32], &r.toBytes(.big));
    @memcpy(out[32..64], &s.toBytes(.big));
    out[64] = if (affine.y.isOdd()) 28 else 27;
    return out;
}

export fn tg_keccak256(input: [*]const u8, len: usize, out: *[32]u8) void {
    out.* = keccak(input[0..len]);
}

/// Returns 0 and writes the 20-byte signer address, or -1 for an invalid signature.
export fn tg_ecrecover(digest: *const [32]u8, sig: *const [65]u8, out: *[20]u8) i32 {
    out.* = recover(digest.*, sig.*) catch return -1;
    return 0;
}

/// Returns 0 and writes r, s, v; -1 for an unusable key.
export fn tg_sign(digest: *const [32]u8, secret: *const [32]u8, out: *[65]u8) i32 {
    out.* = sign(digest.*, secret.*) catch return -1;
    return 0;
}

/// Returns 0 and writes the address of `secret`; -1 for an unusable key.
export fn tg_address(secret: *const [32]u8, out: *[20]u8) i32 {
    const point = Secp.basePoint.mul(secret.*, .big) catch return -1;
    out.* = addressOf(point);
    return 0;
}

test "keccak256 of the empty string" {
    var expected: [32]u8 = undefined;
    _ = try std.fmt.hexToBytes(&expected, "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
    try std.testing.expectEqualSlices(u8, &expected, &keccak(""));
}

test "address of secret key 1" {
    var secret = [_]u8{0} ** 32;
    secret[31] = 1;
    var expected: [20]u8 = undefined;
    _ = try std.fmt.hexToBytes(&expected, "7e5f4552091a69125d5dfcb7b8c2659029395bdf");
    var actual: [20]u8 = undefined;
    try std.testing.expectEqual(@as(i32, 0), tg_address(&secret, &actual));
    try std.testing.expectEqualSlices(u8, &expected, &actual);
}

test "recover returns the signer and rejects tampering" {
    var secret = [_]u8{0x42} ** 32;
    secret[0] = 0x01;
    const digest = keccak("tevm games");
    const sig = try sign(digest, secret);
    var signer: [20]u8 = undefined;
    try std.testing.expectEqual(@as(i32, 0), tg_address(&secret, &signer));
    try std.testing.expectEqualSlices(u8, &signer, &(try recover(digest, sig)));

    // v as 0/1 is the same signature.
    var low_v = sig;
    low_v[64] -= 27;
    try std.testing.expectEqualSlices(u8, &signer, &(try recover(digest, low_v)));

    // Another digest recovers another address.
    const other = try recover(keccak("tevm game"), sig);
    try std.testing.expect(!std.mem.eql(u8, &signer, &other));

    var bad_v = sig;
    bad_v[64] = 29;
    try std.testing.expectError(error.BadRecoveryId, recover(digest, bad_v));

    var zero_s = sig;
    @memset(zero_s[32..64], 0);
    try std.testing.expectError(error.ZeroScalar, recover(digest, zero_s));
}
