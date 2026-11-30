// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice What the lobby and every client read from a published game.
interface IWasmGame {
    /// @return The exact WASM module bytes. Their Keccak-256 is the game's identity.
    function wasm() external view returns (bytes memory);

    function moduleHash() external view returns (bytes32);

    /// @return Keccak-256 of the state bytes `game_initial()` writes.
    function initialStateHash() external view returns (bytes32);
}

/// @notice Immutable publication of one game: a Zig-built WASM module and the hash of its
/// initial state. The contract holds no rules and runs nothing. Rules execute off-chain in the
/// pinned wasmi runtime, and on-chain truth comes from the hub or an SP1 proof.
///
/// The module ABI is five `i32` exports and no imports:
///   game_abi() -> 1
///   game_buffer() -> pointer to the state workspace (move bytes at pointer + 4096)
///   game_initial() -> state length
///   game_step(stateLen, seat, moveLen) -> state length, negative rejects
///   game_result(stateLen) -> 0 ongoing, 1 seat 0 wins, 2 seat 1 wins, 3 draw, negative rejects
///
/// Storage: the bytes live as the runtime code of at most two data contracts, each prefixed
/// with a STOP byte so it can never execute. Nothing can change or remove them. The constructor
/// also emits the bytes, so they are public in the deployment receipt.
///
/// Size: a module here is at most 49,150 bytes. EIP-3860 caps the deployment transaction's init
/// code (this contract's creation code plus the ABI-encoded module) at 49,152 bytes, so the
/// practical limit is slightly lower still.
contract WasmGame is IWasmGame {
    error EmptyModule();
    error ModuleTooLarge();
    error EmptyInitialState();
    error StoreFailed();

    event Published(bytes32 indexed moduleHash, bytes32 indexed initialStateHash, bytes module);

    /// @dev EIP-170 allows 24,576 bytes of runtime code. One byte is the STOP prefix.
    uint256 private constant CHUNK = 24575;
    uint256 public constant MAX_MODULE_BYTES = 2 * CHUNK;

    bytes32 public immutable moduleHash;
    bytes32 public immutable initialStateHash;
    /// @notice Length of the module in bytes.
    uint256 public immutable size;
    address private immutable _part0;
    address private immutable _part1;

    constructor(bytes memory moduleBytes, bytes32 initialStateHash_) {
        uint256 length = moduleBytes.length;
        if (length == 0) revert EmptyModule();
        if (length > MAX_MODULE_BYTES) revert ModuleTooLarge();
        if (initialStateHash_ == bytes32(0)) revert EmptyInitialState();

        bytes32 hash = keccak256(moduleBytes);
        moduleHash = hash;
        initialStateHash = initialStateHash_;
        size = length;
        _part0 = _store(moduleBytes, 0);
        _part1 = length > CHUNK ? _store(moduleBytes, CHUNK) : address(0);

        emit Published(hash, initialStateHash_, moduleBytes);
    }

    /// @inheritdoc IWasmGame
    function wasm() external view returns (bytes memory module) {
        uint256 length = size;
        module = new bytes(length);
        _load(_part0, module, 0);
        if (length > CHUNK) _load(_part1, module, CHUNK);
    }

    /// @dev Deploys `data[from : from + CHUNK]` as the code of a new contract, after a STOP byte.
    function _store(bytes memory data, uint256 from) private returns (address pointer) {
        uint256 length = data.length - from;
        if (length > CHUNK) length = CHUNK;
        // Init code: 11 bytes that return everything after them, then STOP, then the data.
        //   PUSH1 11, MSIZE, DUP2, CODESIZE, SUB, DUP1, SWAP3, MSIZE, CODECOPY, RETURN
        bytes memory code = new bytes(length + 12);
        assembly ("memory-safe") {
            mstore(add(code, 32), shl(160, 0x600b5981380380925939f300))
            mcopy(add(code, 44), add(add(data, 32), from), length)
            pointer := create(0, add(code, 32), add(length, 12))
        }
        if (pointer == address(0)) revert StoreFailed();
    }

    /// @dev Copies one stored chunk into `into` at byte offset `at`, skipping the STOP byte.
    function _load(address pointer, bytes memory into, uint256 at) private view {
        uint256 length = into.length - at;
        if (length > CHUNK) length = CHUNK;
        assembly ("memory-safe") {
            extcodecopy(pointer, add(add(into, 32), at), 1, length)
        }
    }
}
