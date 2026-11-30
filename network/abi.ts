import deployment from "../generated/deployment.json" with { type: "json" }
import lobbyAbi from "../generated/lobby.json" with { type: "json" }
import wasmGameAbi from "../generated/wasm-game.json" with { type: "json" }
// ABIs compiled from GameLobby.sol and WasmGame.sol, and fragments transcribed from GameLobby.sol.
import type { Abi, Hex } from "@tevm/effect"

const fn = (
  name: string,
  inputs: ReadonlyArray<readonly [string, string]>,
  outputs: ReadonlyArray<Readonly<Record<string, unknown>>>,
  stateMutability: "pure" | "view" | "payable"
) => ({
  type: "function",
  name,
  stateMutability,
  inputs: inputs.map(([argument, type]) => ({ name: argument, type })),
  outputs
})

/** Order of `GameLobby.Game`. Used when a codec decodes the struct positionally. */
export const GAME_FIELDS = [
  "rules", "rulesCodeHash", "initialStateHash", "settingsHash", "mode", "status", "verifier",
  "feePerSeat", "seats", "joinDeadline", "openedAt", "settleDeadline", "openingHash"
] as const

export const LOBBY_ABI: Abi = lobbyAbi

/**
 * `WasmGame`: `constructor(bytes moduleBytes, bytes32 initialStateHash)`, `wasm()`,
 * `moduleHash()`, `initialStateHash()`. A game has no other on-chain interface. Its rules are
 * the five exports of the module `wasm()` returns.
 */
export const WASM_GAME_ABI: Abi = wasmGameAbi

/** Creation code of `WasmGame`, without constructor arguments. */
export const WASM_GAME_BYTECODE = (deployment as Readonly<Record<string, string | undefined>>)["WasmGame"] as Hex | undefined

/** Largest module the game protocol runs, in bytes. `GameLobby.MAX_MODULE_BYTES`. */
export const MAX_WASM_BYTES = 65536

/**
 * Largest module one `WasmGame` can publish, in bytes. `WasmGame.MAX_MODULE_BYTES`.
 * EIP-3860 caps a deployment's init code at 49,152 bytes, so the limit in practice is this
 * minus the size of the creation code and the ABI framing.
 */
export const MAX_PUBLISHED_WASM_BYTES = 49150
// The two constructor arguments use three ABI words plus the module padded to a full word.
const publisherBytes = WASM_GAME_BYTECODE ? (WASM_GAME_BYTECODE.length - 2) / 2 : 49152
export const MAX_SINGLE_TX_GAME_BYTES = Math.max(0, Math.min(MAX_PUBLISHED_WASM_BYTES,
  32 * Math.floor((49152 - publisherBytes - 96) / 32)))

/**
 * Argument lists of the three `abi.encode` calls in `GameLobby._openingHash`.
 * Encoding one of these as call data and dropping the 4-byte selector yields `abi.encode(...)`.
 * `rulesCodeHash` is the Keccak-256 of the WASM module bytes.
 */
export const OPENING_ABI: Abi = [
  fn("config", [
    ["rules", "address"], ["rulesCodeHash", "bytes32"], ["initialStateHash", "bytes32"],
    ["settingsHash", "bytes32"], ["mode", "uint8"], ["verifier", "address"], ["feePerSeat", "uint256"]
  ], [], "pure"),
  fn("parties", [
    ["hub", "address"], ["seat0", "address"], ["seat1", "address"],
    ["openedAt", "uint64"], ["settleDeadline", "uint64"]
  ], [], "pure"),
  fn("opening", [
    ["typeHash", "bytes32"], ["chainId", "uint256"], ["lobby", "address"],
    ["id", "uint256"], ["configHash", "bytes32"], ["partiesHash", "bytes32"]
  ], [], "pure")
]

export const OPENING_TYPE = "TevmGames.WasmOpening.v1"
