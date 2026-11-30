// This bundle runs exclusively in a private JavaScriptCore context with no network/DOM bridge.
import { Effect, Layer } from "effect"
import { Abi, Address, Hex, Unit, Transaction } from "voltaire-effect/primitives"
import { SignerFromPrivateKey, Signer } from "voltaire-effect/signer"
import { Transport } from "voltaire-effect/transport"
const run=Effect.runSync
const usdc="0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
const weth="0x4200000000000000000000000000000000000006"
const approve={type:"function",name:"approve",inputs:[{type:"address"},{type:"uint256"}],outputs:[{type:"bool"}]}
const allowance={type:"function",name:"allowance",inputs:[{type:"address"},{type:"address"}],outputs:[{type:"uint256"}]}
const wrapped=[{type:"function",name:"deposit",inputs:[],outputs:[]},{type:"function",name:"withdraw",inputs:[{type:"uint256"}],outputs:[]}]
const erc20=[{type:"function",name:"transfer",inputs:[{type:"address"},{type:"uint256"}],outputs:[{type:"bool"}]},{type:"function",name:"balanceOf",inputs:[{type:"address"}],outputs:[{type:"uint256"}]}]
const oracle=[{type:"function",name:"getL1FeeUpperBound",inputs:[{type:"uint256"}],outputs:[{type:"uint256"}]}]
const offline=Layer.succeed(Transport,{request:()=>Effect.die("Offline signer"),requestBatch:()=>Effect.die("Offline signer")})
const q=n=>"0x"+n.toString(16)
function addr(s){
 if(typeof s!=="string"||!/^0x[0-9a-fA-F]{40}$/.test(s)||/^0x0{40}$/.test(s))throw Error("Invalid address")
 const canonical=Address.checksumAddressSync(s.toLowerCase())
 if(s!==s.toLowerCase()&&s.slice(2)!==s.slice(2).toUpperCase()&&s!==canonical)throw Error("Invalid checksum")
 return canonical
}
function baseIntent({asset,from,recipient,amount,contract}){
 const fromAddress=addr(from)
 if(asset==="Revoke"){
  if(amount!=="0")throw Error("Only zero approvals are supported")
  const spender=addr(recipient), token=addr(contract)
  return {asset,from:fromAddress,recipient:spender,contract:token,amount:"0",units:"0x0",to:token,value:"0x0",data:run(Abi.encodeFunctionData([approve],"approve",[spender,0n]))}
 }
 if(!["ETH","USDC","Wrap","Unwrap"].includes(asset))throw Error("Unknown asset")
 const wrapping=asset==="Wrap"||asset==="Unwrap"
 if(wrapping && recipient && addr(recipient)!==fromAddress)throw Error("Wrapped assets stay in this account")
 const recipientAddress=wrapping?fromAddress:addr(recipient)
 const decimals=asset==="USDC"?6:18
 if(!new RegExp("^(?:0|[1-9][0-9]{0,77})(?:\\.[0-9]{1,"+decimals+"})?$").test(amount))throw Error("Invalid amount")
 const units=run(Unit.parseUnits(amount,decimals))
 if(units<=0n||units>=(1n<<256n)||recipientAddress===usdc)throw Error("Invalid transfer")
 if(wrapping){
  return {asset,from:fromAddress,recipient:fromAddress,amount:run(Unit.formatEther(units)),units:q(units),to:weth,
   value:asset==="Wrap"?q(units):"0x0",data:asset==="Wrap"?run(Abi.encodeFunctionData(wrapped,"deposit",[])):run(Abi.encodeFunctionData(wrapped,"withdraw",[units]))}
 }
 const to=asset==="ETH"?recipientAddress:usdc
 return {asset,from:fromAddress,recipient:recipientAddress,amount:run(Unit.formatUnits(units,decimals)),units:q(units),to,
  value:asset==="ETH"?q(units):"0x0",data:asset==="ETH"?"0x":run(Abi.encodeFunctionData(erc20,"transfer",[recipientAddress,units]))}
}
const ops={
 address:({key})=>Address.toHex(run(Address.fromPrivateKey(run(Hex.toBytes(key))))),
 intent:baseIntent,
 allowanceData:({from,spender})=>run(Abi.encodeFunctionData([allowance],"allowance",[addr(from),addr(spender)])),
 balanceData:({from})=>run(Abi.encodeFunctionData(erc20,"balanceOf",[addr(from)])),
 l1Data:()=>run(Abi.encodeFunctionData(oracle,"getL1FeeUpperBound",[256n])),
 balances:({eth,token})=>run(Unit.formatEther(BigInt(eth)))+" ETH   ·   "+run(Unit.formatUnits(BigInt(token),6))+" USDC",
 quote({intent,nonce,estimate,price,tip,l1,eth,token}) {
  const uint=s=>{if(typeof s!=="string"||!/^0x[0-9a-fA-F]{1,64}$/.test(s))throw Error("Invalid chain response");return BigInt(s)}
  const gas=(uint(estimate)*110n+99n)/100n, cap=uint(price)*2n, priority=uint(tip), l1Fee=uint(l1)
  if(gas<21000n||gas>300000n||cap<=0n||priority>cap||cap>100000000000n)throw Error("Network fee outside wallet limits")
  if(uint(eth)<BigInt(intent.value)+gas*cap+l1Fee)throw Error("Insufficient ETH including fee")
  if(intent.asset==="USDC"&&uint(token)<BigInt(intent.units))throw Error("Insufficient USDC")
  return {nonce:q(uint(nonce)),gas:q(gas),price:q(cap),tip:q(priority),maxFee:run(Unit.formatEther(gas*cap))+" ETH",l1Estimate:run(Unit.formatEther(l1Fee))+" ETH",nonceText:uint(nonce).toString(),gasText:gas.toString(),priceText:cap.toString()+" wei/gas (priority "+priority.toString()+" wei/gas)"}
 },
 sign({intent,quote,key}){
  const recomputed=baseIntent(intent)
  if(recomputed.to!==intent.to||recomputed.value!==intent.value||recomputed.data!==intent.data)throw Error("Transfer changed")
  const bytes=run(Hex.toBytes(key))
  try{
   const raw=run(Signer.use(s=>{
    if(Address.toHex(s.address).toLowerCase()!==intent.from.toLowerCase())return Effect.die("Wrong account")
    return s.signTransaction({type:2,chainId:8453n,to:intent.to,nonce:BigInt(quote.nonce),gasLimit:BigInt(quote.gas),
      maxFeePerGas:BigInt(quote.price),maxPriorityFeePerGas:BigInt(quote.tip),value:BigInt(intent.value),data:intent.data})
   }).pipe(Effect.provide(SignerFromPrivateKey(bytes).pipe(Layer.provide(offline)))))
   return {raw, hash:run(Hex.fromBytes(run(Transaction.hash(run(Transaction.deserialize(raw))))))}
  }finally{bytes.fill(0)}
 }
}
globalThis.walletCall=(op,input)=>{
 try{return JSON.stringify({result:ops[op](JSON.parse(input))})}
 catch{return JSON.stringify({error:"Invalid wallet operation, amount, address, balance, or fee."})}
}
