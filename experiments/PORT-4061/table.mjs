// Opens a match on the repository's committed GameLobby, next to a PlayerSettlement.
import { compile, creation } from "./aot.mjs"
import { abis, chain, deployment, encode, hex, keccak256, modules, player, reason, settlement, wasmi } from "./harness.mjs"

export const DAY = 86_400
export const accounts = {
  deployer: "0x00000000000000000000000000000000000000d1",
  hub: "0x00000000000000000000000000000000000000d2",
  payout: "0x00000000000000000000000000000000000000d3",
  watcher: "0x00000000000000000000000000000000000000d4",
}
const NONE = "0x" + "00".repeat(32)
const ZERO = "0x" + "00".repeat(20)

/** A chain with the lobby, one publication and referee per game, and the settlement contract. */
export async function arcade(games = modules) {
  const net = await chain()
  const seats = [player(1).address.toLowerCase(), player(2).address.toLowerCase()]
  for (const address of [...Object.values(accounts), ...seats]) await net.fund(address)
  const lobby = await net.deploy(accounts.deployer, deployment.GameLobby, abis.lobby, [{
    hub: accounts.hub, payoutRecipient: accounts.payout, zkVerifier: ZERO, feeTrustMeBro: 5n, feeZk: 10n, joinWindow: 3600n, settleWindow: 7200n,
  }])
  const settle = await net.deploy(accounts.deployer, settlement.creation, settlement.abi, [lobby.address, 3600n, BigInt(DAY)])
  const published = {}
  for (const [name, module] of Object.entries(games)) {
    const initial = wasmi(module, 0, new Uint8Array(0), 0, new Uint8Array(0)).output
    const rules = await net.deploy(accounts.deployer, deployment.WasmGame, abis.game, [hex(module), keccak256(initial)])
    const compiled = compile(module)
    const referee = await net.deploy(accounts.deployer, hex(creation(compiled.code)))
    published[name] = { module, compiled, rules, referee }
  }

  return {
    net, seats, lobby, settle, published,
    /** Both seats join. `terms: false` opens the game the way today's client does. */
    async open(name, { terms = true } = {}) {
      const { rules, referee } = published[name]
      const settingsHash = terms ? await net.call(settle.address, settlement.abi, "terms", [referee.address]) : NONE
      const create = await net.send(seats[0], lobby.address, encode(abis.lobby, "create", [rules.address, settingsHash, 0, 0]), 5n)
      const id = await net.call(lobby.address, abis.lobby, "gameCount")
      const join = await net.send(seats[1], lobby.address, encode(abis.lobby, "join", [id]), 5n)
      if (!create.ok || !join.ok) throw new Error("could not open: " + reason(abis.lobby, create.output + join.output))
      const record = await net.call(lobby.address, abis.lobby, "getGame", [id])
      return { id, record, create, join, opening: { chainId: 8453, lobby: lobby.address, openingHash: record.openingHash, keys: [1, 2] } }
    },
    async claim(from, id, name, stream) {
      const out = await net.send(from, settle.address, encode(settlement.abi, "claim", [id, published[name].referee.address, stream]))
      return { ...out, reason: out.ok ? null : reason(settlement.abi, out.output) }
    },
    async contest(from, args) {
      const out = await net.send(from, settle.address, encode(settlement.abi, "contest", args))
      return { ...out, reason: out.ok ? null : reason(settlement.abi, out.output) }
    },
    async hubSettle(from, id, match) {
      const claim = { eventStreamCommitment: match.head, eventCount: BigInt(match.turn), finalStateHash: match.stateHash, result: match.result }
      const out = await net.send(from, lobby.address, encode(abis.lobby, "settle", [id, claim, hex(match.state), "0x"]))
      return { ...out, reason: out.ok ? null : reason(abis.lobby, out.output) }
    },
    outcome: id => net.call(settle.address, settlement.abi, "outcome", [id]),
  }
}

/** Complete games of every length, as [seat, move byte]. */
const alternate = moves => moves.map((move, turn) => [turn % 2, move])
export const matches = {
  lines: {
    5: alternate([0, 3, 1, 4, 2]), 6: alternate([0, 3, 1, 4, 8, 5]), 7: alternate([0, 3, 1, 4, 8, 6, 2]),
    8: alternate([0, 3, 1, 4, 8, 2, 7, 5]), 9: alternate([0, 1, 2, 4, 3, 5, 7, 6, 8]),
  },
  takeaway: {
    5: alternate([3, 3, 3, 3, 1]), 7: alternate([3, 2, 2, 2, 2, 1, 1]), 9: alternate([2, 2, 2, 2, 1, 1, 1, 1, 1]),
    13: alternate(Array(13).fill(1)),
  },
}
