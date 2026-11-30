import { pathToFileURL } from "node:url"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpTransport } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { readTreasury, registrationQuote, verifiedTreasury } from "../network/treasury.vibe"

const publicEthereum = "https://ethereum-rpc.publicnode.com"
function run(program, rpc) {
  return Effect.runPromise(Effect.provide(program, Layer.merge(VoltaireAbiCodecLive,
    HttpTransport(rpc || publicEthereum).pipe(Layer.provide(FetchHttpClient.layer)))))
}
export function checkPayout(owner, recipient, rpc = process.env.ETHEREUM_RPC_URL) {
  return run(verifiedTreasury(owner,recipient),rpc)
}
export async function verifyTreasuryRecipient(recipient, env = process.env) {
  const owner = env.ARCADE_ENS_OWNER
  if (!/^0x[0-9a-f]{40}$/i.test(owner || "") || !/^0x[0-9a-f]{40}$/i.test(recipient || "")) {
    throw Error("Set ARCADE_ENS_OWNER to Tevm's verified ENS owner and provide the expected Base payout address.")
  }
  return checkPayout(owner,recipient,env.ETHEREUM_RPC_URL || publicEthereum)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const record = await run(process.argv.includes("--quote") ? registrationQuote() : readTreasury(),process.env.ETHEREUM_RPC_URL)
  console.log(JSON.stringify({...record, expires: new Date(record.expires * 1000).toISOString()},null,2))
}
