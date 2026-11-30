import assert from "node:assert/strict"
import test from "node:test"
import { Effect, Layer } from "effect"
import { AbiCodec } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { Address } from "voltaire-effect/primitives"
import { SignerFromPrivateKey } from "voltaire-effect/signer"
import { HttpTransportFetch } from "voltaire-effect/transport"
import { signApproved } from "../network/roleSigner.vibe"

test("the signer emits canonical EIP-1559 bytes for both parities and a short signature scalar", async ()=>{
  // Independent Foundry decode accepted these exact transactions. 0.4.0 padded zero integers in RLP.
  const key=new Uint8Array(32)
  key[31]=17
  const address=Address.toHex(await Effect.runPromise(Address.fromPrivateKey(key))).toLowerCase()
  const layer=SignerFromPrivateKey(key).pipe(Layer.provide(HttpTransportFetch("http://127.0.0.1:1")))
  try {
    for (const [nonce,hash] of [
      [0n,"0x4b121eeba70489cc6bb1ba4f87111d73cdd42cce751815f570dfca740dc377a4"],
      [1n,"0xce7d5a8c59aaedfce1546e1be832dc5d189b0f47df4a471bb70ee94ab1dc0fde"],
      [218n,"0xc86e77bb0ead6409b6b561af90bac87f45aa21a6554a985abfcec11ece264fb2"]
    ]) {
      const tx={type:2,chainId:8453n,nonce,gasLimit:80000n,maxFeePerGas:2000000000n,maxPriorityFeePerGas:1n,value:0n,data:"0x60006000f3"}
      const raw=await Effect.runPromise(signApproved(address,tx).pipe(Effect.provide(layer)))
      const digest=await Effect.runPromise(AbiCodec.use(codec=>codec.keccak256(raw)).pipe(Effect.provide(VoltaireAbiCodecLive)))
      assert.equal(digest,hash)
    }
  } finally { key.fill(0) }
})
