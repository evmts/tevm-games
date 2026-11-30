import assert from "node:assert/strict"
import test from "node:test"
import {nativeArcade,nativeIntent} from "../src/home/native.ts"
import {nativeDownload,nativeReleaseResponse} from "../worker/native-release.ts"
import record from "../generated/native-release.json" with {type:"json"}

const recipient="0x1234567890123456789012345678901234567890"
const token="0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"

test("native intents preserve exact amounts and only expose supported wallet actions",()=>{
  assert.equal(nativeArcade,false)
  assert.equal(nativeIntent("receive",{}),"tevm-arcade://receive")
  assert.equal(nativeIntent("send",{}),"tevm-arcade://send")
  assert.equal(nativeIntent("send",{asset:"usdc",to:recipient,amount:"0.000001"}),"tevm-arcade://transfer?asset=USDC&recipient="+recipient+"&amount=0.000001")
  for (const bad of ["0","0.0000001","1e2","-1","1&amount=2"]) {
    assert.equal(nativeIntent("send",{asset:"usdc",to:recipient,amount:bad}),"")
  }
  assert.equal(nativeIntent("wrap",{amount:"0.000000000000000001"}),"tevm-arcade://wrap?amount=0.000000000000000001")
  assert.equal(nativeIntent("unwrap",{amount:"1.5"}),"tevm-arcade://unwrap?amount=1.5")
  assert.equal(nativeIntent("revoke",{token,spender:recipient}),"tevm-arcade://revoke?token="+token+"&spender="+recipient)
  assert.equal(nativeIntent("revoke",{token:"0x"+"0".repeat(40),spender:recipient}),"")
  assert.equal(nativeIntent("approve",{}),"")
})

test("the release endpoint publishes the archive digest and only redirects to the tagged official download",async()=>{
  const info=await nativeReleaseResponse("/api/native-release","GET").json()
  assert.equal(info.available,true)
  assert.equal(info.sha256,record.sha256)
  assert.equal(info.bytes,record.bytes)
  assert.equal(info.notarized,record.notarized)
  assert.equal(info.url,nativeDownload)
  const response=nativeReleaseResponse(info.url,"HEAD")
  assert.equal(response.status,302)
  assert.equal(response.headers.get("location"),"https://github.com/evmts/tevm-games/releases/download/"+record.tag+"/Tevm-Arcade-macOS-arm64.zip")
  assert.equal(nativeReleaseResponse(info.url,"POST").status,405)
  assert.equal(nativeReleaseResponse("/downloads/unlisted.zip","GET"),undefined)
})
