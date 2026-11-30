//! Settlement statement for one Tevm Games match.
//!
//! `verify(witness)` replays a signed event stream through the game's Wasm module and returns
//! the 160 bytes `abi.encode(openingHash, head, count, stateHash, result)` that
//! `Sp1SettlementVerifier.publicValues` builds on Base.
//!
//! It proves, in order:
//!   1. `openingHash` is `GameLobby._openingHash` over the witness fields, with
//!      `rulesCodeHash = keccak256(module)` and `initialStateHash = keccak256(game_initial())`.
//!      The lobby compares the committed `openingHash` with its stored one, so every field,
//!      the module and both seat addresses are bound to the Base game.
//!   2. Event `n` (turn `n`, 1-based) was applied to a non-terminal state by `game_step`, and its
//!      EIP-712 `Move` digest over (openingHash, turn, previous head, seat, data,
//!      keccak256(new state), game_result(new state)) is signed by `seats[seat]`.
//!   3. Each digest is the next head. The last head, the event count, the hash of the last state
//!      and its terminal result are the public values.
//!
//! Witness layout (big-endian, no padding, no trailing bytes). `witness.mjs` writes it.
//!
//! ```text
//! offset size  field
//!      0    4  magic "TGW1"
//!      4    8  chainId            uint64
//!     12   20  lobby              address
//!     32   32  gameId             uint256
//!     64   20  rules              address
//!     84   32  settingsHash       bytes32
//!    116    1  mode               0 TrustMeBro, 1 Zk
//!    117   20  verifier           address
//!    137   32  feePerSeat         uint256
//!    169   20  hub                address
//!    189   20  seat0              address
//!    209   20  seat1              address
//!    229    8  openedAt           uint64
//!    237    8  settleDeadline     uint64
//!    245    4  moduleLen          uint32, 1..=65536
//!    249    m  module             Wasm bytes
//!      .    4  eventCount         uint32, >= 1
//!   then per event:
//!           1  seat               0 or 1
//!           2  dataLen            uint16, <= 1024
//!           d  data
//!          65  signature          r, s, v (v in 0, 1, 27, 28)
//! ```

pub const MAGIC: &[u8; 4] = b"TGW1";
pub const HEADER_LEN: usize = 245;
pub const MAX_MODULE_BYTES: usize = 64 * 1024;
pub const MAX_MOVE_BYTES: usize = 1024;
pub const PUBLIC_VALUES_LEN: usize = 160;

pub const OPENING_TYPE: &[u8] = b"TevmGames.WasmOpening.v1";
pub const DOMAIN_TYPE: &[u8] =
    b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
pub const MOVE_TYPE: &[u8] =
    b"Move(bytes32 openingHash,uint64 turn,bytes32 previous,uint8 seat,bytes data,bytes32 stateHash,uint8 result)";
pub const DOMAIN_NAME: &[u8] = b"Tevm Games";
pub const DOMAIN_VERSION: &[u8] = b"1";

const OP_INITIAL: u32 = 0;
const OP_STEP: u32 = 1;
const OP_RESULT: u32 = 2;

pub type Word = [u8; 32];
pub type Address = [u8; 20];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reject {
    /// The buffer ended early, had trailing bytes, or a bad magic.
    Malformed,
    Mode,
    ModuleSize,
    NoEvents,
    Seat { turn: u64 },
    MoveSize { turn: u64 },
    /// The runtime rejected `game_initial`.
    Initial,
    /// The runtime rejected `game_result`, or returned something other than one byte 0..=3.
    Result { turn: u64 },
    /// An event follows a terminal state.
    Closed { turn: u64 },
    /// The runtime rejected `game_step`.
    Step { turn: u64 },
    /// The signature is invalid or was not made by the seat's address.
    Signature { turn: u64 },
    /// The last state is not terminal.
    NotTerminal,
}

pub struct Event<'a> {
    pub seat: u8,
    pub data: &'a [u8],
    pub signature: &'a [u8; 65],
}

pub struct Witness<'a> {
    pub chain_id: u64,
    pub lobby: Address,
    pub game_id: Word,
    pub rules: Address,
    pub settings_hash: Word,
    pub mode: u8,
    pub verifier: Address,
    pub fee_per_seat: Word,
    pub hub: Address,
    pub seats: [Address; 2],
    pub opened_at: u64,
    pub settle_deadline: u64,
    pub module: &'a [u8],
    pub events: Vec<Event<'a>>,
}

// ---------------------------------------------------------------- crypto (crypto.zig)

extern "C" {
    fn tg_keccak256(input: *const u8, len: usize, out: *mut u8);
    fn tg_ecrecover(digest: *const u8, sig: *const u8, out: *mut u8) -> i32;
    fn tg_sign(digest: *const u8, secret: *const u8, out: *mut u8) -> i32;
    fn tg_address(secret: *const u8, out: *mut u8) -> i32;
}

pub fn keccak256(input: &[u8]) -> Word {
    let mut out = [0u8; 32];
    // SAFETY: `input` is a valid slice and `out` holds the 32 bytes the helper writes.
    unsafe { tg_keccak256(input.as_ptr(), input.len(), out.as_mut_ptr()) };
    out
}

/// Ethereum `ecrecover`. `None` for an invalid signature.
pub fn ecrecover(digest: &Word, signature: &[u8; 65]) -> Option<Address> {
    let mut out = [0u8; 20];
    // SAFETY: all three pointers reference buffers of the exact sizes the helper uses.
    let code = unsafe { tg_ecrecover(digest.as_ptr(), signature.as_ptr(), out.as_mut_ptr()) };
    (code == 0).then_some(out)
}

/// Deterministic signature for fixtures and tests. Not used by `verify`.
pub fn sign(digest: &Word, secret: &Word) -> Option<[u8; 65]> {
    let mut out = [0u8; 65];
    // SAFETY: as above.
    let code = unsafe { tg_sign(digest.as_ptr(), secret.as_ptr(), out.as_mut_ptr()) };
    (code == 0).then_some(out)
}

/// Address of a secret key, for fixtures and tests. Not used by `verify`.
pub fn address_of(secret: &Word) -> Option<Address> {
    let mut out = [0u8; 20];
    // SAFETY: as above.
    let code = unsafe { tg_address(secret.as_ptr(), out.as_mut_ptr()) };
    (code == 0).then_some(out)
}

// ---------------------------------------------------------------- ABI words

fn word_address(a: &Address) -> Word {
    let mut w = [0u8; 32];
    w[12..].copy_from_slice(a);
    w
}

fn word_u64(v: u64) -> Word {
    let mut w = [0u8; 32];
    w[24..].copy_from_slice(&v.to_be_bytes());
    w
}

fn word_u8(v: u8) -> Word {
    let mut w = [0u8; 32];
    w[31] = v;
    w
}

/// keccak256(abi.encode(words...)) for static words.
fn hash_words(words: &[Word]) -> Word {
    let mut buf = Vec::with_capacity(words.len() * 32);
    for w in words {
        buf.extend_from_slice(w);
    }
    keccak256(&buf)
}

// ---------------------------------------------------------------- witness parsing

struct Reader<'a> {
    bytes: &'a [u8],
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], Reject> {
        if self.bytes.len() < n {
            return Err(Reject::Malformed);
        }
        let (head, tail) = self.bytes.split_at(n);
        self.bytes = tail;
        Ok(head)
    }
    fn array<const N: usize>(&mut self) -> Result<[u8; N], Reject> {
        let mut out = [0u8; N];
        out.copy_from_slice(self.take(N)?);
        Ok(out)
    }
    fn u8(&mut self) -> Result<u8, Reject> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, Reject> {
        Ok(u16::from_be_bytes(self.array()?))
    }
    fn u32(&mut self) -> Result<u32, Reject> {
        Ok(u32::from_be_bytes(self.array()?))
    }
    fn u64(&mut self) -> Result<u64, Reject> {
        Ok(u64::from_be_bytes(self.array()?))
    }
}

pub fn parse(bytes: &[u8]) -> Result<Witness<'_>, Reject> {
    let mut r = Reader { bytes };
    if r.take(4)? != MAGIC {
        return Err(Reject::Malformed);
    }
    let chain_id = r.u64()?;
    let lobby = r.array()?;
    let game_id = r.array()?;
    let rules = r.array()?;
    let settings_hash = r.array()?;
    let mode = r.u8()?;
    if mode > 1 {
        return Err(Reject::Mode);
    }
    let verifier = r.array()?;
    let fee_per_seat = r.array()?;
    let hub = r.array()?;
    let seats = [r.array()?, r.array()?];
    let opened_at = r.u64()?;
    let settle_deadline = r.u64()?;

    let module_len = r.u32()? as usize;
    if module_len == 0 || module_len > MAX_MODULE_BYTES {
        return Err(Reject::ModuleSize);
    }
    let module = r.take(module_len)?;

    let count = r.u32()? as usize;
    if count == 0 {
        return Err(Reject::NoEvents);
    }
    // Each event is at least 68 bytes, so a forged count cannot reserve more than the input holds.
    if count > r.bytes.len() / 68 {
        return Err(Reject::Malformed);
    }
    let mut events = Vec::with_capacity(count);
    for i in 0..count {
        let turn = i as u64 + 1;
        let seat = r.u8()?;
        if seat > 1 {
            return Err(Reject::Seat { turn });
        }
        let data_len = r.u16()? as usize;
        if data_len > MAX_MOVE_BYTES {
            return Err(Reject::MoveSize { turn });
        }
        let data = r.take(data_len)?;
        let signature: &[u8; 65] = r.take(65)?.try_into().map_err(|_| Reject::Malformed)?;
        events.push(Event { seat, data, signature });
    }
    if !r.bytes.is_empty() {
        return Err(Reject::Malformed);
    }
    Ok(Witness {
        chain_id,
        lobby,
        game_id,
        rules,
        settings_hash,
        mode,
        verifier,
        fee_per_seat,
        hub,
        seats,
        opened_at,
        settle_deadline,
        module,
        events,
    })
}

// ---------------------------------------------------------------- hashes

/// `GameLobby._openingHash`, with the Wasm module hash in `rulesCodeHash`.
pub fn opening_hash(w: &Witness<'_>, module_hash: &Word, initial_state_hash: &Word) -> Word {
    let config = hash_words(&[
        word_address(&w.rules),
        *module_hash,
        *initial_state_hash,
        w.settings_hash,
        word_u8(w.mode),
        word_address(&w.verifier),
        w.fee_per_seat,
    ]);
    let parties = hash_words(&[
        word_address(&w.hub),
        word_address(&w.seats[0]),
        word_address(&w.seats[1]),
        word_u64(w.opened_at),
        word_u64(w.settle_deadline),
    ]);
    hash_words(&[
        keccak256(OPENING_TYPE),
        word_u64(w.chain_id),
        word_address(&w.lobby),
        w.game_id,
        config,
        parties,
    ])
}

/// EIP-712 domain separator of `Channel.vibe`'s `moveMessage`.
pub fn domain_separator(chain_id: u64, lobby: &Address) -> Word {
    hash_words(&[
        keccak256(DOMAIN_TYPE),
        keccak256(DOMAIN_NAME),
        keccak256(DOMAIN_VERSION),
        word_u64(chain_id),
        word_address(lobby),
    ])
}

pub struct MoveFields<'a> {
    pub opening_hash: &'a Word,
    pub turn: u64,
    pub previous: &'a Word,
    pub seat: u8,
    pub data: &'a [u8],
    pub state_hash: &'a Word,
    pub result: u8,
}

/// The EIP-712 digest a seat signs for one move. It is also the head after that move.
pub fn move_digest(domain: &Word, move_type_hash: &Word, m: &MoveFields<'_>) -> Word {
    let structure = hash_words(&[
        *move_type_hash,
        *m.opening_hash,
        word_u64(m.turn),
        *m.previous,
        word_u8(m.seat),
        keccak256(m.data),
        *m.state_hash,
        word_u8(m.result),
    ]);
    let mut buf = [0u8; 66];
    buf[0] = 0x19;
    buf[1] = 0x01;
    buf[2..34].copy_from_slice(domain);
    buf[34..66].copy_from_slice(&structure);
    keccak256(&buf)
}

/// `abi.encode(bytes32, bytes32, uint64, bytes32, uint8)`.
pub fn public_values(opening: &Word, head: &Word, count: u64, state_hash: &Word, result: u8) -> [u8; PUBLIC_VALUES_LEN] {
    let mut out = [0u8; PUBLIC_VALUES_LEN];
    out[0..32].copy_from_slice(opening);
    out[32..64].copy_from_slice(head);
    out[64..96].copy_from_slice(&word_u64(count));
    out[96..128].copy_from_slice(state_hash);
    out[128..160].copy_from_slice(&word_u8(result));
    out
}

// ---------------------------------------------------------------- replay

fn result_of(module: &[u8], state: &[u8], turn: u64) -> Result<u8, Reject> {
    let out = tevm_game_runtime::run(module, OP_RESULT, state, 0, &[]).map_err(|_| Reject::Result { turn })?;
    match out.as_slice() {
        [r] if *r <= 3 => Ok(*r),
        _ => Err(Reject::Result { turn }),
    }
}

/// Replays the witness. Returns the public values, or the first reason it is not a valid match.
pub fn verify(witness: &[u8]) -> Result<[u8; PUBLIC_VALUES_LEN], Reject> {
    let w = parse(witness)?;

    let module_hash = keccak256(w.module);
    let mut state = tevm_game_runtime::run(w.module, OP_INITIAL, &[], 0, &[]).map_err(|_| Reject::Initial)?;
    let mut state_hash = keccak256(&state);
    let opening = opening_hash(&w, &module_hash, &state_hash);
    let mut result = result_of(w.module, &state, 0)?;

    let domain = domain_separator(w.chain_id, &w.lobby);
    let move_type_hash = keccak256(MOVE_TYPE);
    let mut head = opening;

    for (i, event) in w.events.iter().enumerate() {
        let turn = i as u64 + 1;
        if result != 0 {
            return Err(Reject::Closed { turn });
        }
        state = tevm_game_runtime::run(w.module, OP_STEP, &state, event.seat as u32, event.data)
            .map_err(|_| Reject::Step { turn })?;
        state_hash = keccak256(&state);
        result = result_of(w.module, &state, turn)?;

        let digest = move_digest(
            &domain,
            &move_type_hash,
            &MoveFields {
                opening_hash: &opening,
                turn,
                previous: &head,
                seat: event.seat,
                data: event.data,
                state_hash: &state_hash,
                result,
            },
        );
        match ecrecover(&digest, event.signature) {
            Some(signer) if signer == w.seats[event.seat as usize] => {}
            _ => return Err(Reject::Signature { turn }),
        }
        head = digest;
    }

    if result == 0 {
        return Err(Reject::NotTerminal);
    }
    Ok(public_values(&opening, &head, w.events.len() as u64, &state_hash, result))
}

// ---------------------------------------------------------------- fixtures

/// Witness encoder, byte-identical to `witness.mjs`. Used by tests and fixture tools.
pub fn encode(w: &Witness<'_>) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&w.chain_id.to_be_bytes());
    out.extend_from_slice(&w.lobby);
    out.extend_from_slice(&w.game_id);
    out.extend_from_slice(&w.rules);
    out.extend_from_slice(&w.settings_hash);
    out.push(w.mode);
    out.extend_from_slice(&w.verifier);
    out.extend_from_slice(&w.fee_per_seat);
    out.extend_from_slice(&w.hub);
    out.extend_from_slice(&w.seats[0]);
    out.extend_from_slice(&w.seats[1]);
    out.extend_from_slice(&w.opened_at.to_be_bytes());
    out.extend_from_slice(&w.settle_deadline.to_be_bytes());
    out.extend_from_slice(&(w.module.len() as u32).to_be_bytes());
    out.extend_from_slice(w.module);
    out.extend_from_slice(&(w.events.len() as u32).to_be_bytes());
    for e in &w.events {
        out.push(e.seat);
        out.extend_from_slice(&(e.data.len() as u16).to_be_bytes());
        out.extend_from_slice(e.data);
        out.extend_from_slice(e.signature);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    fn sample<'a>(module: &'a [u8], events: Vec<Event<'a>>) -> Witness<'a> {
        Witness {
            chain_id: 8453,
            lobby: [0x11; 20],
            game_id: word_u64(7),
            rules: [0x22; 20],
            settings_hash: [0x33; 32],
            mode: 1,
            verifier: [0x44; 20],
            fee_per_seat: word_u64(1_000_000),
            hub: [0x55; 20],
            seats: [[0x66; 20], [0x77; 20]],
            opened_at: 1_700_000_000,
            settle_deadline: 1_700_003_600,
            module,
            events,
        }
    }

    #[test]
    fn keccak_matches_known_vectors() {
        assert_eq!(keccak256(b"").to_vec(), hex("c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"));
        assert_eq!(keccak256(b"abc").to_vec(), hex("4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"));
    }

    #[test]
    fn recovers_the_signer() {
        let mut secret = [0u8; 32];
        secret[31] = 1;
        let signer = address_of(&secret).unwrap();
        assert_eq!(signer.to_vec(), hex("7e5f4552091a69125d5dfcb7b8c2659029395bdf"));

        let digest = keccak256(b"move");
        let signature = sign(&digest, &secret).unwrap();
        assert_eq!(ecrecover(&digest, &signature), Some(signer));
        assert_ne!(ecrecover(&keccak256(b"other"), &signature), Some(signer));

        let mut bad = signature;
        bad[64] = 31;
        assert_eq!(ecrecover(&digest, &bad), None);
    }

    #[test]
    fn witness_round_trips() {
        let module = [0u8, 0x61, 0x73, 0x6d];
        let sig_a = [0xaa; 65];
        let sig_b = [0xbb; 65];
        let w = sample(
            &module,
            vec![Event { seat: 0, data: &[1, 2, 3], signature: &sig_a }, Event { seat: 1, data: &[], signature: &sig_b }],
        );
        let bytes = encode(&w);
        assert_eq!(bytes.len(), HEADER_LEN + 4 + module.len() + 4 + (1 + 2 + 3 + 65) + (1 + 2 + 65));
        let back = parse(&bytes).unwrap();
        assert_eq!(back.chain_id, 8453);
        assert_eq!(back.seats, w.seats);
        assert_eq!(back.module, &module);
        assert_eq!(back.events.len(), 2);
        assert_eq!(back.events[0].data, &[1, 2, 3]);
        assert_eq!(back.events[1].seat, 1);
        assert_eq!(encode(&back), bytes);
    }

    #[test]
    fn malformed_witnesses_are_rejected() {
        let module = [0u8, 0x61, 0x73, 0x6d];
        let sig = [0xaa; 65];
        let good = encode(&sample(&module, vec![Event { seat: 0, data: &[9], signature: &sig }]));

        let mut trailing = good.clone();
        trailing.push(0);
        assert_eq!(parse(&trailing).err(), Some(Reject::Malformed));
        assert_eq!(parse(&good[..good.len() - 1]).err(), Some(Reject::Malformed));

        let mut magic = good.clone();
        magic[3] = b'2';
        assert_eq!(parse(&magic).err(), Some(Reject::Malformed));

        let mut mode = good.clone();
        mode[116] = 2;
        assert_eq!(parse(&mode).err(), Some(Reject::Mode));

        let mut seat = good.clone();
        seat[HEADER_LEN + 4 + module.len() + 4] = 2;
        assert_eq!(parse(&seat).err(), Some(Reject::Seat { turn: 1 }));

        let none = encode(&sample(&module, vec![]));
        assert_eq!(parse(&none).err(), Some(Reject::NoEvents));

        let mut huge = none.clone();
        let at = huge.len() - 4;
        huge[at..].copy_from_slice(&u32::MAX.to_be_bytes());
        assert_eq!(parse(&huge).err(), Some(Reject::Malformed));
    }

    #[test]
    fn public_values_are_five_abi_words() {
        let out = public_values(&[1; 32], &[2; 32], 9, &[3; 32], 2);
        assert_eq!(out.len(), 160);
        assert_eq!(&out[0..32], &[1; 32]);
        assert_eq!(&out[32..64], &[2; 32]);
        assert_eq!(&out[64..95], &[0; 31]);
        assert_eq!(out[95], 9);
        assert_eq!(&out[96..128], &[3; 32]);
        assert_eq!(&out[128..159], &[0; 31]);
        assert_eq!(out[159], 2);
    }

    #[test]
    fn opening_and_move_hashes_bind_every_field() {
        let module = [0u8, 0x61, 0x73, 0x6d];
        let w = sample(&module, vec![]);
        let base = opening_hash(&w, &[8; 32], &[9; 32]);
        assert_ne!(base, opening_hash(&w, &[7; 32], &[9; 32]));
        assert_ne!(base, opening_hash(&w, &[8; 32], &[7; 32]));
        let mut other = sample(&module, vec![]);
        other.seats.swap(0, 1);
        assert_ne!(base, opening_hash(&other, &[8; 32], &[9; 32]));

        let domain = domain_separator(8453, &w.lobby);
        assert_ne!(domain, domain_separator(84532, &w.lobby));
        let ty = keccak256(MOVE_TYPE);
        let state = [4; 32];
        let field = |turn, seat, data: &'static [u8], result| {
            move_digest(&domain, &ty, &MoveFields { opening_hash: &base, turn, previous: &base, seat, data, state_hash: &state, result })
        };
        let m = field(1, 0, b"a", 0);
        assert_ne!(m, field(2, 0, b"a", 0));
        assert_ne!(m, field(1, 1, b"a", 0));
        assert_ne!(m, field(1, 0, b"b", 0));
        assert_ne!(m, field(1, 0, b"a", 1));
    }
}
