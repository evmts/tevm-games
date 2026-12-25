// A finished match whose hub has gone away, on the original lobby and with the candidate beside it.
import { abis, encode, modules, pack, play } from "./harness.mjs"
import { arcade } from "./table.mjs"

const say = (label, text) => console.log(label.padEnd(34), text)
const table = await arcade()
const { id, opening } = await table.open("lines")
const match = await play(opening, modules.lines, [[0, 0], [1, 3], [0, 1], [1, 4], [0, 2]])
say("match", `${match.turn} signed moves, seat ${match.result - 1} won, hub offline`)

const today = await table.hubSettle(table.seats[0], id, match)
say("original: winner calls settle", "reverts " + today.reason)

const claim = await table.claim(table.seats[0], id, "lines", pack(match.events))
say("candidate: winner calls claim", claim.ok ? `accepted, ${claim.gas} gas, ${claim.bytes} bytes` : claim.reason)

table.net.warp(table.net.time + 7201)
const refund = await table.net.send(table.seats[0], table.lobby.address, encode(abis.lobby, "refundExpired", [id]))
const settlement = await table.net.call(table.lobby.address, abis.lobby, "getSettlement", [id])
const [outcome, isFinal] = await table.outcome(id)
say("after the deadline, original", `fees refunded: ${refund.ok}, recorded result: ${settlement.result || "none"}`)
say("after the deadline, candidate", `recorded result: seat ${outcome.result - 1} won, final: ${isFinal}`)
