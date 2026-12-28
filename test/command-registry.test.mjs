import test from "node:test"
import assert from "node:assert/strict"
import {commandCatalog,commandMatches,searchEnter,formatSlash,parseSlash,validateCommand} from "../src/commands/registry.ts"
import {utilities} from "../src/utilities/catalog.ts"
test("all twenty utilities use the form registry and can round-trip through slash commands",()=>{
  const all=commandCatalog()
  assert.equal(new Set(all.map(x=>x.id)).size,all.length)
  assert.equal(utilities.length,20)
  for(const {id} of utilities) {
    const name="utility."+id
    const {item,args}=validateCommand(name)
    assert.deepEqual(parseSlash(formatSlash(name,args)),{name,arguments:args})
    assert.equal(item.id,name)
  }
})
test("public positional commands and quoted MCP arguments validate identically",()=>{
  assert.deepEqual(parseSlash("/explorer 45000000"),{name:"explorer.lookup",arguments:{query:"45000000"}})
  assert.deepEqual(parseSlash("/request 12.50 USDC"),{name:"utility.request",arguments:{amount:"12.50"}})
  assert.deepEqual(parseSlash("/play takeaway"),{name:"game.practice",arguments:{game:"takeaway"}})
  assert.deepEqual(parseSlash("/play takeaway computer"),{name:"game.practice",arguments:{game:"takeaway",opponent:"computer"}})
  assert.deepEqual(parseSlash("/play volley computer"),{name:"game.practice",arguments:{game:"volley",opponent:"computer"}})
  // Practice without an opponent still means both seats.
  assert.equal(validateCommand("game.practice",{game:"lines"}).args.opponent,"self")
  assert.deepEqual(parseSlash("/invite volley"),{name:"game.invite",arguments:{game:"volley"}})
  assert.deepEqual(parseSlash('/utility.tokens query="USD Coin"').arguments,{query:"USD Coin"})
  assert.deepEqual(parseSlash("/send 5 USDC to 0xabcd").arguments,{amount:"5",asset:"usdc",to:"0xabcd"})
  for(const text of ["/nope","/play malformed","/play lines takeaway","/request amount=2 amount=3","/send arbitrary=0","/wallet constructor=oops"]) assert.throws(()=>parseSlash(text))
  assert.throws(()=>parseSlash('/tokens query="bad\\x41"'),/Check the command arguments/)
  assert.equal(validateCommand("utility.send",{asset:" usdc ",to:"0xabcd",amount:"1"}).args.asset,"usdc")
  for(const key of ["__proto__","constructor","transaction","sign","confirm"]) assert.throws(()=>validateCommand("utility.send",{[key]:"foo"}))
})
test("Enter opens the highlighted command and asks the agent only when none matches",()=>{
  const enter=(query,selected=0)=>searchEnter(query,commandMatches(query.replace(/^\/(\S*).*$/,"$1")),selected)
  // Part of a name highlights a command, so nothing typed here may leave the device.
  const [first,second]=commandMatches("table")
  assert.ok(first && second)
  assert.deepEqual(enter("table"),{kind:"command",id:first.id,args:{}})
  assert.deepEqual(enter("table",1),{kind:"command",id:second.id,args:{}})
  assert.deepEqual(enter("/invite volley"),{kind:"command",id:"game.invite",args:{game:"volley"}})
  assert.equal(enter("/invite").id,"game.invite")
  assert.deepEqual(enter("why did my last move lose the game?"),{kind:"ask",text:"why did my last move lose the game?"})
  assert.deepEqual(enter("/zzzz"),{kind:"none"})
  assert.deepEqual(searchEnter("  ",[],0),{kind:"none"})
})
