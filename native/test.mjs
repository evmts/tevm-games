import assert from "node:assert/strict"
import {spawn,execFileSync} from "node:child_process"
import { createServer } from "node:net"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import {Effect} from "effect"
import {Abi} from "voltaire-effect/primitives"
const root=fileURLToPath(new URL("../",import.meta.url))
const bin=process.env.ANVIL||"anvil"
const probe=createServer().listen(0,"127.0.0.1");await once(probe,"listening");const port=probe.address().port;await new Promise(resolve=>probe.close(resolve))
const node=spawn(bin,["--host","127.0.0.1","--port",String(port),"--chain-id","8453"],{stdio:["ignore","pipe","pipe"]})
const rpc="http://127.0.0.1:"+port
try{
 await new Promise((ok,fail)=>{node.on("error",fail);node.once("exit",()=>fail(Error("Anvil quit")));for(const pipe of [node.stdout,node.stderr])pipe.on("data",d=>{if(String(d).includes("Listening on"))ok()})})
 async function call(method,params=[]){const reply=await(await fetch(rpc,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})})).json();assert.equal(reply.error,undefined);return reply.result}
 const sender="0x252dae0a4b9d9b80f504f6418acd2d364c0c59cd", recipient="0x0000000000000000000000000000000000001234"
 const token="0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",gasOracle="0x420000000000000000000000000000000000000F"
 const weth="0x4200000000000000000000000000000000000006"
 const source='pragma solidity ^0.8.20; contract LocalUSDC {mapping(address=>uint) public balanceOf;function mint(address a,uint n) public{balanceOf[a]=n;}function transfer(address a,uint n) public returns(bool){balanceOf[msg.sender]-=n;balanceOf[a]+=n;return true;}mapping(address=>mapping(address=>uint)) public allowance;function seed(address a,address b,uint n) public{allowance[a][b]=n;}function approve(address spender,uint amount) public returns(bool){allowance[msg.sender][spender]=amount;return true;}} contract LocalWETH {mapping(address=>uint) public balanceOf;function deposit() external payable{balanceOf[msg.sender]+=msg.value;}function withdraw(uint n) external{balanceOf[msg.sender]-=n;payable(msg.sender).transfer(n);}}'
 const solc=JSON.parse(execFileSync("solc",["--standard-json"],{input:JSON.stringify({language:"Solidity",sources:{"Local.sol":{content:source}},settings:{evmVersion:"paris",outputSelection:{"*":{"*":["abi","evm.deployedBytecode.object"]}}}})}))
 const contract=solc.contracts["Local.sol"].LocalUSDC
 const wrapped=solc.contracts["Local.sol"].LocalWETH
 await call("anvil_setCode",[weth,"0x"+wrapped.evm.deployedBytecode.object])
 await call("anvil_setCode",[token,"0x"+contract.evm.deployedBytecode.object])
 await call("anvil_setCode",[gasOracle,"0x600760005260206000f3"])
 await call("anvil_setBalance",[sender,"0xde0b6b3a7640000"])
 const [payer]=await call("eth_accounts")
 await call("eth_sendTransaction",[{from:payer,to:token,data:Effect.runSync(Abi.encodeFunctionData(contract.abi,"mint",[sender,10000000n]))}])
 await call("eth_sendTransaction",[{from:payer,to:token,data:Effect.runSync(Abi.encodeFunctionData(contract.abi,"seed",[sender,recipient,500n]))}])
 await call("anvil_mine",["0x2"])
 const app=spawn(root+"/native/.build/wallet-tests",[root+"/native/.build/js/wallet.js",root+"/native/.build/zevm-preview",rpc],{stdio:["ignore","pipe","pipe"]})
 let stdout="",stderr="";app.stdout.on("data",s=>stdout+=s);app.stderr.on("data",s=>stderr+=s)
 assert.equal((await once(app,"exit"))[0],0,stderr.slice(0,700))
 assert.equal(BigInt(await call("eth_getBalance",[recipient,"latest"])),1000000000000n)
 const tokenBalance=await call("eth_call",[{to:token,data:Effect.runSync(Abi.encodeFunctionData(contract.abi,"balanceOf",[recipient]))},"latest"])
 assert.equal(BigInt(tokenBalance),1250000n)
 const allowance=await call("eth_call",[{to:token,data:Effect.runSync(Abi.encodeFunctionData(contract.abi,"allowance",[sender,recipient]))},"latest"])
 assert.equal(BigInt(allowance),0n)
 const wrappedBalance=await call("eth_call",[{to:weth,data:Effect.runSync(Abi.encodeFunctionData(wrapped.abi,"balanceOf",[sender]))},"latest"])
 assert.equal(BigInt(wrappedBalance),1000000000000n)
 console.log(stdout.trim())
}finally{node.kill()}
