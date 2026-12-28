import test from "node:test"
import assert from "node:assert/strict"

const key = "tevm.arcade.conversation.v1"
const outbox = key + ".pending.local"
const first = {id:"first",text:"One"}
const second = {id:"second",text:"Two"}
const answer = {id:"prior",text:"Earlier",reply:{text:"Ready"}}
let serial = 0

async function setup(t, waiting = [first]) {
  const saved = new Map([[key, JSON.stringify({id:"local", owner:"fixture"})],[outbox, JSON.stringify(waiting)]])
  const env = {
    location:{protocol:"http:"}, document:new EventTarget(), window:new EventTarget(),
    localStorage:{getItem:k=>saved.get(k)??null, setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)}
  }
  for (const [name,value] of Object.entries(env)) {
    const old = Object.getOwnPropertyDescriptor(globalThis,name)
    Object.defineProperty(globalThis,name,{configurable:true,value})
    t.after(()=>{if(old) Object.defineProperty(globalThis,name,old);else delete globalThis[name]})
  }
  const calls = []
  const server = {turns:[answer], post:()=>Response.json({error:"Conversation is full"},{status:409})}
  const online = Object.getOwnPropertyDescriptor(navigator,"onLine")
  Object.defineProperty(navigator,"onLine",{configurable:true,value:true})
  t.after(()=>{if(online) Object.defineProperty(navigator,"onLine",online);else delete navigator.onLine})
  t.mock.method(globalThis,"fetch", async (url,opts)=>{
    if(opts.method==="POST") {
      const {id}=JSON.parse(opts.body)
      calls.push("post "+id)
      return server.post(id)
    }
    calls.push("read")
    return Response.json({agent:null,pairing:null,turns:server.turns})
  })
  const {arcadeChat:chat} = await import("../src/commands/conversation.ts?test="+serial++)
  return {chat,calls,server,pending:()=>JSON.parse(saved.get(outbox))}
}

test("a refused post still fetches earlier replies and keeps the message cancellable", async t=>{
  const {chat,calls,pending}=await setup(t)
  await chat.open()
  assert.deepEqual(calls,["post first","read"])
  assert.deepEqual(chat.snapshot().turns.map(x=>[x.id,x.status,x.answer]),[["prior","answered","Ready"],["first","queued",""]])
  assert.equal(chat.snapshot().error,"Conversation is full")
  assert.deepEqual(pending(),[first])
})

test("a posting failure keeps FIFO order without hiding the rest of the queue", async t=>{
  const {chat,calls,pending}=await setup(t,[first,second])
  await chat.open()
  assert.deepEqual(calls,["post first","read"])
  assert.deepEqual(chat.snapshot().turns.map(x=>x.id),["prior","first","second"])
  assert.deepEqual(pending(),[first,second])
})

test("a partial flush removes only acknowledged turns", async t=>{
  const {chat,server,pending}=await setup(t,[first,second])
  const refuse=server.post
  server.post=id=>id==="first"?Response.json({}):refuse()
  server.turns.push({...first,reply:null})
  await chat.open()
  assert.deepEqual(pending(),[second])
  assert.deepEqual(chat.snapshot().turns.map(x=>x.status),["answered","pending","queued"])
})

test("losing a response cannot duplicate a delivered message", async t=>{
  const {chat,server}=await setup(t)
  server.post=()=>{throw Error("Reply lost")}
  server.turns.push({...first,reply:{text:"Got it"}})
  await chat.open()
  assert.deepEqual(chat.snapshot().turns.map(x=>x.answer),["Ready","Got it"])
})

test("cancelling a refused turn leaves the earlier replies intact", async t=>{
  const {chat,calls,pending}=await setup(t)
  await chat.open()
  await chat.cancel("first")
  assert.deepEqual(pending(),[])
  assert.deepEqual(calls,["post first","read","read"])
  assert.equal(chat.snapshot().turns[0].answer,"Ready")
  assert.equal(chat.snapshot().error,"")
})

test("a later successful retry clears the error and shows the new reply once", async t=>{
  const {chat,server,pending}=await setup(t)
  await chat.open()
  server.post=()=>Response.json({})
  server.turns.push({...first,reply:{text:"Done"}})
  await chat.refresh()
  assert.equal(chat.snapshot().error,"")
  assert.deepEqual(pending(),[])
  assert.deepEqual(chat.snapshot().turns.map(x=>x.answer),["Ready","Done"])
})

test("offline refresh keeps unsent turns without requests", async t=>{
  const {chat,calls}=await setup(t)
  Object.defineProperty(navigator,"onLine",{value:false})
  await chat.open()
  assert.deepEqual(calls,[])
  assert.equal(chat.snapshot().turns[0].status,"queued")
})

test("another refusal refreshes edited replies without appending a second copy", async t=>{
  const {chat,server}=await setup(t)
  await chat.open()
  server.turns=[{...answer,reply:{text:"Updated"}}]
  await chat.refresh()
  assert.deepEqual(chat.snapshot().turns.map(x=>[x.id,x.answer]),[["prior","Updated"],["first",""]])
})

test("a transient posting error preserves pending messages and action suggestions", async t=>{
  const {chat,server,pending}=await setup(t)
  server.post=()=>Response.json({error:{message:"Try later"}},{status:503})
  server.turns=[{...answer,reply:{text:"Try this",actions:[{name:"game.table",arguments:{}}]}}]
  await chat.open()
  assert.equal(chat.snapshot().turns[0].actions[0].command,"/game.table")
  assert.equal(chat.snapshot().error,"Try later")
  assert.deepEqual(pending(),[first])
})

test("a refresh without pending messages only reads", async t=>{
  const {chat,calls}=await setup(t,[])
  await chat.open()
  assert.deepEqual(calls,["read"])
  assert.equal(chat.snapshot().error,"")
  assert.equal(chat.snapshot().turns[0].answer,"Ready")
})
