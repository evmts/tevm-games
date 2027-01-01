// A local Base-like EVM (chain 8453, Prague rules) that runs the repository's committed contract
// creation code, plus the client side of a match: opening, signing and packing.
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { createVM, runTx } from "@ethereumjs/vm"
import { Common, Hardfork, Mainnet, createCustomCommon } from "@ethereumjs/common"
import { createBlock } from "@ethereumjs/block"
import { createFeeMarket1559Tx } from "@ethereumjs/tx"
import { Account, createAddressFromString, hexToBytes as toBytes, bytesToHex } from "@ethereumjs/util"
import { decodeErrorResult, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, encodeDeployData, hashTypedData, keccak256 } from "viem"
import { privateKeyToAccount, sign } from "viem/accounts"
import { loadRuntime } from "./runtime.mjs"

const require = createRequire(import.meta.url)
export const root = process.env.TEVM_GAMES_ROOT ?? fileURLToPath(new URL("../../", import.meta.url))
export const read = path => readFileSync(root.replace(/\/?$/, "/") + path)
const json = path => JSON.parse(read(path))

export const hex = bytes => bytesToHex(Uint8Array.from(bytes))
export const unhex = text => toBytes(text)
export const deployment = json("generated/deployment.json")
export const abis = { lobby: json("generated/lobby.json"), game: json("generated/wasm-game.json"), adapter: json("generated/sp1-adapter.json") }
export const modules = Object.fromEntries(Object.entries(json("generated/games.json")).map(([name, game]) => [name, unhex(game.runtime)]))

/** The repository's own interpreter build: the reference for every comparison. */
export const wasmi = await loadRuntime(read("runtime/wasmi.wasm"))

/** Compiles Solidity sources with the repository's settings. */
export function solidity(sources) {
  const solc = require("solc")
  const output = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources: Object.fromEntries(Object.entries(sources).map(([name, content]) => [name, { content: String(content) }])),
    settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  })))
  const errors = (output.errors ?? []).filter(issue => issue.severity === "error")
  if (errors.length) throw new Error(errors.map(issue => issue.formattedMessage).join("\n"))
  return (file, name) => ({ abi: output.contracts[file][name].abi, creation: "0x" + output.contracts[file][name].evm.bytecode.object })
}

export const settlement = solidity({ "PlayerSettlement.sol": readFileSync(new URL("PlayerSettlement.sol", import.meta.url)) })("PlayerSettlement.sol", "PlayerSettlement")

export const player = n => privateKeyToAccount("0x" + n.toString(16).padStart(64, "0"))
const signer = n => "0x" + n.toString(16).padStart(64, "0")

export async function chain(start = 1_000_000) {
  const common = createCustomCommon({ chainId: 8453 }, Mainnet, { hardfork: Hardfork.Prague })
  const vm = await createVM({ common })
  let time = start
  const block = () => createBlock({ header: { timestamp: BigInt(time), gasLimit: 60_000_000n, baseFeePerGas: 0n, number: 1n } }, { common })
  const nonces = new Map()

  const api = {
    vm,
    get time() { return time },
    warp(to) { time = to },
    async fund(address, wei = 10n ** 20n) { await vm.stateManager.putAccount(createAddressFromString(address), new Account(nonces.get(address) ?? 0n, wei)) },
    /** One transaction with full intrinsic, calldata-floor and refund accounting. */
    async send(from, to, data, value = 0n) {
      const nonce = nonces.get(from) ?? 0n
      const tx = createFeeMarket1559Tx({ nonce, gasLimit: 30_000_000n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, to: to ?? undefined, data, value, chainId: 8453n }, { common, freeze: false })
      // The hub, seats and deployer are plain addresses here, so the sender is set and not recovered.
      const address = createAddressFromString(from)
      tx.getSenderAddress = () => address
      tx.isSigned = () => true
      tx.isValid = () => true
      const out = await runTx(vm, { tx, block: block(), skipBalance: false, skipBlockGasLimitValidation: true })
      nonces.set(from, nonce + 1n)
      return {
        ok: !out.execResult.exceptionError,
        gas: Number(out.totalGasSpent),
        bytes: (data.length - 2) / 2,
        address: out.createdAddress?.toString(),
        output: hex(out.execResult.returnValue),
      }
    },
    async deploy(from, creation, abi = [], args = []) {
      const out = await api.send(from, null, args.length ? encodeDeployData({ abi, bytecode: creation, args }) : creation)
      if (!out.ok) throw new Error("deployment reverted: " + out.output)
      return out
    },
    async call(to, abi, functionName, args = [], gas = 30_000_000n) {
      const out = await vm.evm.runCall({ to: createAddressFromString(to), data: toBytes(encodeFunctionData({ abi, functionName, args })), gasLimit: gas, block: block(), isStatic: true })
      if (out.execResult.exceptionError) throw new Error(functionName + " reverted: " + reason(abi, hex(out.execResult.returnValue)))
      return decodeFunctionResult({ abi, functionName, data: hex(out.execResult.returnValue) })
    },
    async code(address) { return vm.stateManager.getCode(createAddressFromString(address)) },
    async setCode(address, code) { await vm.stateManager.putCode(createAddressFromString(address), code) },
  }
  return api
}

/** The name and arguments of a revert, such as "NotHub" or "WrongSigner(2)". */
export function reason(abi, output) {
  if (output === "0x") return "(no data)"
  try {
    const error = decodeErrorResult({ abi, data: output })
    return error.errorName + (error.args?.length ? "(" + error.args.join(",") + ")" : "")
  } catch { return output }
}

export const encode = (abi, functionName, args) => encodeFunctionData({ abi, functionName, args })

/** channel/Channel.vibe `moveMessage`. test.mjs checks this digest against the committed SP1 fixture. */
export function moveDigest(opening, move) {
  return hashTypedData({
    domain: { name: "Tevm Games", version: "1", chainId: opening.chainId, verifyingContract: opening.lobby },
    types: { Move: [
      { name: "openingHash", type: "bytes32" }, { name: "turn", type: "uint64" }, { name: "previous", type: "bytes32" },
      { name: "seat", type: "uint8" }, { name: "data", type: "bytes" }, { name: "stateHash", type: "bytes32" }, { name: "result", type: "uint8" },
    ] },
    primaryType: "Move",
    message: { openingHash: opening.openingHash, ...move, turn: BigInt(move.turn) },
  })
}

const must = outcome => { if (!outcome.ok) throw new Error("wasmi refused: " + outcome.reason); return outcome.output }

/** Plays `moves` ([seat, ...bytes]) as two clients do: wasmi derives each state, the seat signs it. */
export async function play(opening, module, moves, from) {
  let state = from?.state ?? must(wasmi(module, 0, new Uint8Array(0), 0, new Uint8Array(0)))
  let head = from?.head ?? opening.openingHash
  let turn = from?.turn ?? 0
  const events = [...(from?.events ?? [])]
  for (const [seat, ...bytes] of moves) {
    const data = Uint8Array.from(bytes)
    state = must(wasmi(module, 1, state, seat, data))
    const result = must(wasmi(module, 2, state, 0, new Uint8Array(0)))[0]
    const move = { turn: ++turn, previous: head, seat, data: hex(data), stateHash: keccak256(state), result }
    events.push(await signMove(opening, move))
    head = events.at(-1).head
  }
  return { state, head, turn, events, result: events.at(-1)?.result ?? 0, stateHash: keccak256(state) }
}

export async function signMove(opening, move, key = opening.keys[move.seat]) {
  const head = moveDigest(opening, move)
  const { r, s, yParity } = await sign({ hash: head, privateKey: signer(key) })
  return { ...move, head, r, s, parity: yParity }
}

export const pack = events => "0x" + events.map(({ seat, data, r, s, parity }) => {
  const length = (data.length - 2) / 2
  return (seat | parity << 1).toString(16).padStart(2, "0") + length.toString(16).padStart(4, "0") + data.slice(2) + r.slice(2) + s.slice(2)
}).join("")

/** The two arguments `contest` takes for a signed move. */
export const evidence = event => ({ dataHash: keccak256(event.data), stateHash: event.stateHash, result: event.result, parity: event.parity, r: event.r, s: event.s })

export { encodeAbiParameters, keccak256 }
