//! Deterministic executor for Tevm Games rule modules.
//!
//! A game is one WebAssembly module. The browser, the Node agent, the Cloudflare Worker and
//! the SP1 guest all call [`run`] from this crate, built against the same pinned wasmi, so
//! every host derives the same bytes from the same module, state and move.
//!
//! Game ABI (version 1). A module has no imports, no start function, one memory of exactly
//! two pages exported as `memory`, and exactly five more exports, all functions over `i32`:
//!
//! ```text
//! game_abi() -> 1
//! game_buffer() -> pointer to a 5120-byte workspace
//! game_initial() -> length of the initial state written at buffer[0..]
//! game_step(stateLen, seat, moveLen) -> length of the next state written at buffer[0..]
//! game_result(stateLen) -> 0 running, 1 seat 0 won, 2 seat 1 won, 3 draw
//! ```
//!
//! The state is read from `buffer[0..stateLen]` and the move from `buffer[4096..4096+moveLen]`.
//! A negative return refuses the call. Each [`run`] uses a fresh instance and one fuel budget.

use wasmi::{Config, Engine, Linker, Module, Store, StoreLimits, StoreLimitsBuilder};

/// The value `game_abi()` must return.
pub const GAME_ABI: i32 = 1;
/// Largest accepted game module, in bytes.
pub const MAX_MODULE: usize = 65536;
/// Largest state, in bytes. The move is written this far into the workspace.
pub const MAX_STATE: usize = 4096;
/// Largest move, in bytes.
pub const MAX_MOVE: usize = 1024;
/// A game memory is exactly this many 64KiB pages, initially and at most.
pub const MEMORY_PAGES: u32 = 2;
/// A game memory in bytes.
pub const MEMORY_BYTES: usize = 131072;
/// Fuel for one [`run`]: instantiation and every call it makes.
pub const FUEL: u64 = 1_000_000;
/// `op` values of [`run`].
pub const OP_INITIAL: u32 = 0;
pub const OP_STEP: u32 = 1;
pub const OP_RESULT: u32 = 2;

/// Why a run produced no output. Every host reports the same variant for the same inputs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    /// The module is too large, malformed, uses a forbidden feature, or breaks the game ABI.
    Module,
    /// `op`, `seat`, the state length or the move length is out of range.
    Input,
    /// `game_step` or `game_result` returned a negative value: it refuses this state or move.
    Rejected,
    /// The game trapped or ran out of fuel.
    Trap,
    /// The game returned a length above 4096, a result above 3, or a negative `game_initial`.
    Output,
}

impl Error {
    /// The negative status the outer WebAssembly ABI returns for this error.
    pub const fn code(self) -> i32 {
        match self {
            Error::Module => -1,
            Error::Input => -2,
            Error::Rejected => -3,
            Error::Trap => -4,
            Error::Output => -5,
        }
    }
}

impl core::fmt::Display for Error {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(match self {
            Error::Module => "invalid game module",
            Error::Input => "input out of range",
            Error::Rejected => "the game refused the call",
            Error::Trap => "the game trapped or ran out of fuel",
            Error::Output => "the game returned an invalid value",
        })
    }
}

impl std::error::Error for Error {}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn done(&self) -> bool {
        self.at == self.bytes.len()
    }

    fn take(&mut self, length: usize) -> Result<&'a [u8], Error> {
        let end = self.at.checked_add(length).ok_or(Error::Module)?;
        let slice = self.bytes.get(self.at..end).ok_or(Error::Module)?;
        self.at = end;
        Ok(slice)
    }

    fn byte(&mut self) -> Result<u8, Error> {
        Ok(self.take(1)?[0])
    }

    /// Unsigned LEB128, at most 32 bits.
    fn u32(&mut self) -> Result<u32, Error> {
        let mut value = 0u32;
        for shift in [0u32, 7, 14, 21, 28] {
            let byte = self.byte()?;
            if shift == 28 && byte > 0x0f {
                return Err(Error::Module);
            }
            value |= u32::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err(Error::Module)
    }
}

/// Name and export kind (0 function, 2 memory) of every export a game has. Nothing else may be exported.
const EXPORTS: [(&str, u8); 6] = [
    ("memory", 2),
    ("game_abi", 0),
    ("game_buffer", 0),
    ("game_initial", 0),
    ("game_step", 0),
    ("game_result", 0),
];

/// Checks the module structure that wasmi's own validation does not constrain: size, no
/// imports, no start function, one fixed two-page memory, and exactly the game exports.
/// wasmi then validates the whole module, including section order and uniqueness.
pub fn inspect(module: &[u8]) -> Result<(), Error> {
    if module.len() > MAX_MODULE {
        return Err(Error::Module);
    }
    let mut reader = Reader { bytes: module, at: 0 };
    if reader.take(8)? != b"\0asm\x01\0\0\0" {
        return Err(Error::Module);
    }
    let mut memory = false;
    let mut exports = false;
    while !reader.done() {
        let id = reader.byte()?;
        let size = reader.u32()? as usize;
        let mut section = Reader { bytes: reader.take(size)?, at: 0 };
        match id {
            // Import section: only an empty one is allowed.
            2 => {
                if section.u32()? != 0 || !section.done() {
                    return Err(Error::Module);
                }
            }
            // Memory section: one memory, limits flag 0x01 (unshared, 32-bit, 64KiB pages, with a maximum).
            5 => {
                if memory
                    || section.u32()? != 1
                    || section.byte()? != 0x01
                    || section.u32()? != MEMORY_PAGES
                    || section.u32()? != MEMORY_PAGES
                    || !section.done()
                {
                    return Err(Error::Module);
                }
                memory = true;
            }
            // Export section.
            7 => {
                if exports || section.u32()? as usize != EXPORTS.len() {
                    return Err(Error::Module);
                }
                exports = true;
                let mut seen = 0u8;
                for _ in 0..EXPORTS.len() {
                    let length = section.u32()? as usize;
                    let name = section.take(length)?;
                    let kind = section.byte()?;
                    section.u32()?;
                    let index = EXPORTS
                        .iter()
                        .position(|(expected, expected_kind)| expected.as_bytes() == name && *expected_kind == kind)
                        .ok_or(Error::Module)?;
                    seen |= 1 << index;
                }
                if seen != 0b11_1111 || !section.done() {
                    return Err(Error::Module);
                }
            }
            // Start section.
            8 => return Err(Error::Module),
            _ => {}
        }
    }
    if memory && exports {
        Ok(())
    } else {
        Err(Error::Module)
    }
}

struct Host {
    limits: StoreLimits,
}

/// Runs one game call in a fresh instance.
///
/// - `op` 0 (`initial`): returns the initial state. `state`, `seat` and `data` are ignored.
/// - `op` 1 (`step`): returns the state after `seat` plays the move `data` on `state`.
/// - `op` 2 (`result`): returns one byte, 0 to 3. `seat` and `data` are ignored.
///
/// The function is pure: the same arguments give the same `Result` on every host.
pub fn run(module: &[u8], op: u32, state: &[u8], seat: u32, data: &[u8]) -> Result<Vec<u8>, Error> {
    if op > OP_RESULT || seat > 255 || state.len() > MAX_STATE || data.len() > MAX_MOVE {
        return Err(Error::Input);
    }
    inspect(module)?;

    // Floating point is the only non-deterministic part of WebAssembly (NaN bit patterns), so
    // a module that contains any float type or operator is invalid. Tail calls and extended
    // constant expressions are off because no game toolchain setting needs them.
    let mut config = Config::default();
    config
        .consume_fuel(true)
        .floats(false)
        .wasm_tail_call(false)
        .wasm_extended_const(false);
    let engine = Engine::new(&config);
    let parsed = Module::new(&engine, module).map_err(|_| Error::Module)?;

    let limits = StoreLimitsBuilder::new()
        .instances(1)
        .memories(1)
        .tables(1)
        .memory_size(MEMORY_BYTES)
        // A game may hold at most 4096 table elements.
        .table_elements(4096)
        .build();
    let mut store = Store::new(&engine, Host { limits });
    store.limiter(|host| &mut host.limits);
    store.set_fuel(FUEL).map_err(|_| Error::Trap)?;

    let linker = Linker::<Host>::new(&engine);
    let instance = linker
        .instantiate(&mut store, &parsed)
        .map_err(|_| Error::Module)?
        .ensure_no_start(&mut store)
        .map_err(|_| Error::Module)?;

    let memory = instance.get_memory(&store, "memory").ok_or(Error::Module)?;
    let abi = instance
        .get_typed_func::<(), i32>(&store, "game_abi")
        .map_err(|_| Error::Module)?;
    let buffer = instance
        .get_typed_func::<(), i32>(&store, "game_buffer")
        .map_err(|_| Error::Module)?;
    let initial = instance
        .get_typed_func::<(), i32>(&store, "game_initial")
        .map_err(|_| Error::Module)?;
    let step = instance
        .get_typed_func::<(i32, i32, i32), i32>(&store, "game_step")
        .map_err(|_| Error::Module)?;
    let result = instance
        .get_typed_func::<i32, i32>(&store, "game_result")
        .map_err(|_| Error::Module)?;

    if abi.call(&mut store, ()).map_err(|_| Error::Trap)? != GAME_ABI {
        return Err(Error::Module);
    }
    let base = buffer.call(&mut store, ()).map_err(|_| Error::Trap)?;
    let base = usize::try_from(base).map_err(|_| Error::Module)?;
    if base > MEMORY_BYTES - MAX_STATE - MAX_MOVE {
        return Err(Error::Module);
    }

    if op == OP_RESULT {
        memory.write(&mut store, base, state).map_err(|_| Error::Trap)?;
        let code = result
            .call(&mut store, state.len() as i32)
            .map_err(|_| Error::Trap)?;
        return match code {
            0..=3 => Ok(vec![code as u8]),
            code if code < 0 => Err(Error::Rejected),
            _ => Err(Error::Output),
        };
    }

    let length = if op == OP_INITIAL {
        let length = initial.call(&mut store, ()).map_err(|_| Error::Trap)?;
        // A game without an initial state is broken, not refusing a move.
        if length < 0 {
            return Err(Error::Output);
        }
        length
    } else {
        memory.write(&mut store, base, state).map_err(|_| Error::Trap)?;
        memory
            .write(&mut store, base + MAX_STATE, data)
            .map_err(|_| Error::Trap)?;
        let length = step
            .call(&mut store, (state.len() as i32, seat as i32, data.len() as i32))
            .map_err(|_| Error::Trap)?;
        if length < 0 {
            return Err(Error::Rejected);
        }
        length
    };
    let length = length as usize;
    if length > MAX_STATE {
        return Err(Error::Output);
    }
    let mut output = vec![0u8; length];
    memory.read(&store, base, &mut output).map_err(|_| Error::Trap)?;
    Ok(output)
}

/// The outer ABI for JavaScript hosts. It has no imports and no allocator calls from the host:
/// the host copies its inputs into four fixed arenas and reads the output from the fourth.
///
/// ```text
/// runtime_abi() -> 1
/// runtime_module() -> pointer, 65536 bytes: the game module
/// runtime_state()  -> pointer, 4096 bytes: the state
/// runtime_data()   -> pointer, 1024 bytes: the move
/// runtime_output() -> pointer, 4096 bytes: the output of the last successful run
/// runtime_run(moduleLen, op, stateLen, seat, dataLen) -> output length, or a negative Error code
/// ```
#[cfg(target_arch = "wasm32")]
mod outer {
    use super::{run, Error, MAX_MODULE, MAX_MOVE, MAX_STATE};
    use core::ptr::addr_of_mut;

    static mut MODULE: [u8; MAX_MODULE] = [0; MAX_MODULE];
    static mut STATE: [u8; MAX_STATE] = [0; MAX_STATE];
    static mut DATA: [u8; MAX_MOVE] = [0; MAX_MOVE];
    static mut OUTPUT: [u8; MAX_STATE] = [0; MAX_STATE];

    #[no_mangle]
    pub extern "C" fn runtime_abi() -> i32 {
        1
    }

    #[no_mangle]
    #[allow(unused_unsafe)]
    pub extern "C" fn runtime_module() -> *mut u8 {
        unsafe { addr_of_mut!(MODULE) as *mut u8 }
    }

    #[no_mangle]
    #[allow(unused_unsafe)]
    pub extern "C" fn runtime_state() -> *mut u8 {
        unsafe { addr_of_mut!(STATE) as *mut u8 }
    }

    #[no_mangle]
    #[allow(unused_unsafe)]
    pub extern "C" fn runtime_data() -> *mut u8 {
        unsafe { addr_of_mut!(DATA) as *mut u8 }
    }

    #[no_mangle]
    #[allow(unused_unsafe)]
    pub extern "C" fn runtime_output() -> *mut u8 {
        unsafe { addr_of_mut!(OUTPUT) as *mut u8 }
    }

    #[no_mangle]
    pub extern "C" fn runtime_run(module_len: u32, op: u32, state_len: u32, seat: u32, data_len: u32) -> i32 {
        let (module_len, state_len, data_len) = (module_len as usize, state_len as usize, data_len as usize);
        if module_len > MAX_MODULE {
            return Error::Module.code();
        }
        if state_len > MAX_STATE || data_len > MAX_MOVE {
            return Error::Input.code();
        }
        // The module is single-threaded and the lengths are within the arenas, so these
        // slices are valid and unaliased for the duration of the call.
        let outcome = unsafe {
            let module = core::slice::from_raw_parts(runtime_module() as *const u8, module_len);
            let state = core::slice::from_raw_parts(runtime_state() as *const u8, state_len);
            let data = core::slice::from_raw_parts(runtime_data() as *const u8, data_len);
            run(module, op, state, seat, data)
        };
        match outcome {
            Ok(output) => {
                unsafe { core::ptr::copy_nonoverlapping(output.as_ptr(), runtime_output(), output.len()) };
                output.len() as i32
            }
            Err(error) => error.code(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leb(mut value: usize) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let byte = (value & 0x7f) as u8;
            value >>= 7;
            if value == 0 {
                out.push(byte);
                return out;
            }
            out.push(byte | 0x80);
        }
    }

    fn section(id: u8, body: Vec<u8>) -> Vec<u8> {
        let mut out = vec![id];
        out.extend(leb(body.len()));
        out.extend(body);
        out
    }

    fn list(items: &[Vec<u8>]) -> Vec<u8> {
        let mut out = leb(items.len());
        for item in items {
            out.extend(item);
        }
        out
    }

    fn export(name: &str, kind: u8, index: u8) -> Vec<u8> {
        let mut out = leb(name.len());
        out.extend(name.as_bytes());
        out.extend([kind, index]);
        out
    }

    fn body(code: &[u8]) -> Vec<u8> {
        let mut out = leb(code.len() + 2);
        out.push(0x00);
        out.extend(code);
        out.push(0x0b);
        out
    }

    struct Parts {
        import: bool,
        start: bool,
        pages: (u8, u8),
        extra_export: bool,
        initial: Vec<u8>,
        result: Vec<u8>,
    }

    impl Default for Parts {
        fn default() -> Self {
            Parts {
                import: false,
                start: false,
                pages: (2, 2),
                extra_export: false,
                // state[0] = 0; return 1
                initial: vec![0x41, 0x80, 0x08, 0x41, 0x00, 0x3a, 0x00, 0x00, 0x41, 0x01],
                // state[0] >= 3
                result: vec![0x41, 0x80, 0x08, 0x2d, 0x00, 0x00, 0x41, 0x03, 0x4f],
            }
        }
    }

    /// A counter game. The state is one byte, the turn. A seat may move when it equals the
    /// turn's parity. Seat 0 wins once the turn reaches 3. The workspace is at 1024.
    fn game(parts: Parts) -> Vec<u8> {
        let mut out = b"\0asm\x01\0\0\0".to_vec();
        out.extend(section(1, list(&[
            vec![0x60, 0x00, 0x01, 0x7f],
            vec![0x60, 0x03, 0x7f, 0x7f, 0x7f, 0x01, 0x7f],
            vec![0x60, 0x01, 0x7f, 0x01, 0x7f],
        ])));
        if parts.import {
            let mut import = leb(3);
            import.extend(b"env");
            import.extend(leb(1));
            import.extend(b"f");
            import.extend([0x00, 0x00]);
            out.extend(section(2, list(&[import])));
        }
        let offset = u8::from(parts.import);
        out.extend(section(3, list(&[vec![0], vec![0], vec![0], vec![1], vec![2]])));
        out.extend(section(5, list(&[vec![0x01, parts.pages.0, parts.pages.1]])));
        let mut exports = vec![
            export("memory", 2, 0),
            export("game_abi", 0, offset),
            export("game_buffer", 0, offset + 1),
            export("game_initial", 0, offset + 2),
            export("game_step", 0, offset + 3),
            export("game_result", 0, offset + 4),
        ];
        if parts.extra_export {
            exports.push(export("extra", 0, offset));
        }
        out.extend(section(7, list(&exports)));
        if parts.start {
            // Not a valid start function type, but the section alone must already be refused.
            out.extend(section(8, vec![offset]));
        }
        out.extend(section(10, list(&[
            body(&[0x41, 0x01]),
            body(&[0x41, 0x80, 0x08]),
            body(&parts.initial),
            // if (seat != (state[0] & 1)) return -1; state[0] += 1; return 1
            body(&[
                0x20, 0x01, 0x41, 0x80, 0x08, 0x2d, 0x00, 0x00, 0x41, 0x01, 0x71, 0x47, 0x04, 0x40, 0x41, 0x7f,
                0x0f, 0x0b, 0x41, 0x80, 0x08, 0x41, 0x80, 0x08, 0x2d, 0x00, 0x00, 0x41, 0x01, 0x6a, 0x3a, 0x00,
                0x00, 0x41, 0x01,
            ]),
            body(&parts.result),
        ])));
        out
    }

    #[test]
    fn plays_a_game() {
        let module = game(Parts::default());
        let mut state = run(&module, OP_INITIAL, &[], 0, &[]).unwrap();
        assert_eq!(state, [0]);
        assert_eq!(run(&module, OP_RESULT, &state, 0, &[]).unwrap(), [0]);
        assert_eq!(run(&module, OP_STEP, &state, 1, &[1]), Err(Error::Rejected));
        for turn in 0..3 {
            state = run(&module, OP_STEP, &state, turn % 2, &[1]).unwrap();
        }
        assert_eq!(state, [3]);
        assert_eq!(run(&module, OP_RESULT, &state, 0, &[]).unwrap(), [1]);
    }

    #[test]
    fn refuses_inputs_out_of_range() {
        let module = game(Parts::default());
        assert_eq!(run(&module, 3, &[], 0, &[]), Err(Error::Input));
        assert_eq!(run(&module, OP_STEP, &[0; MAX_STATE + 1], 0, &[]), Err(Error::Input));
        assert_eq!(run(&module, OP_STEP, &[0], 0, &[0; MAX_MOVE + 1]), Err(Error::Input));
        assert_eq!(run(&module, OP_STEP, &[0], 256, &[1]), Err(Error::Input));
        // Inputs are checked before the module.
        assert_eq!(run(&[0; MAX_MODULE + 1], 3, &[], 0, &[]), Err(Error::Input));
    }

    #[test]
    fn refuses_modules_outside_the_game_abi() {
        let refused = |parts: Parts| assert_eq!(run(&game(parts), OP_INITIAL, &[], 0, &[]), Err(Error::Module));
        refused(Parts { import: true, ..Parts::default() });
        refused(Parts { start: true, ..Parts::default() });
        refused(Parts { pages: (1, 2), ..Parts::default() });
        refused(Parts { pages: (2, 3), ..Parts::default() });
        refused(Parts { extra_export: true, ..Parts::default() });
        // f32.const 0; drop; i32.const 0
        refused(Parts { result: vec![0x43, 0, 0, 0, 0, 0x1a, 0x41, 0x00], ..Parts::default() });
        assert_eq!(run(&[0; MAX_MODULE + 1], OP_INITIAL, &[], 0, &[]), Err(Error::Module));
        assert_eq!(run(b"\0asm\x01\0\0\0", OP_INITIAL, &[], 0, &[]), Err(Error::Module));
    }

    #[test]
    fn stops_a_game_that_does_not_halt() {
        // loop br 0 end; i32.const 0
        let module = game(Parts { result: vec![0x03, 0x40, 0x0c, 0x00, 0x0b, 0x41, 0x00], ..Parts::default() });
        assert_eq!(run(&module, OP_INITIAL, &[], 0, &[]).unwrap(), [0]);
        assert_eq!(run(&module, OP_RESULT, &[0], 0, &[]), Err(Error::Trap));
    }

    #[test]
    fn reports_invalid_results() {
        // i32.const 4
        let module = game(Parts { result: vec![0x41, 0x04], ..Parts::default() });
        assert_eq!(run(&module, OP_RESULT, &[0], 0, &[]), Err(Error::Output));
        // i32.const -1
        let module = game(Parts { initial: vec![0x41, 0x7f], ..Parts::default() });
        assert_eq!(run(&module, OP_INITIAL, &[], 0, &[]), Err(Error::Output));
    }
}
