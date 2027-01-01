import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {makeWasm} from './wasm.mjs'
import {makePlan, reference, replay, wasmRunner} from './replay.mjs'

const args = process.argv.slice(2)
const fixture = args[0]
  ? JSON.parse(readFileSync(args[0], 'utf8'))
  : {pile:1,moves:[[0,[1]]],result:1}
const move = (seat, ...bytes) => ({seat,data:Uint8Array.from(bytes)})
const takes = (...xs) => xs.map((x,i) => move(i%2,x))
const projected = fixture.moves.map(([seat,bytes]) => move(seat,...bytes))
const cases = [
  ['fixture',fixture.pile,projected,'terminal',1,fixture.result],
  ['short',13,takes(3,3,3,3,1),'terminal',5,1],
  ['max',13,takes(...Array(13).fill(1)),'terminal',13,1],
  ['wrong-seat-last',13,[...takes(...Array(12).fill(1)),move(1,1)],'step',13,0],
  ['closed',1,takes(1,1),'closed',2,1],
  ['overshoot',1,takes(2),'step',1,0],
  ['zero',13,takes(0),'step',1,0],
  ['too-many',13,takes(4),'step',1,0],
  ['width',13,[move(0,1,1)],'step',1,0],
  ['no-data',13,[move(0)],'step',1,0],
  ['open',13,takes(1,2),'open',2,0],
  ['empty',13,[],'empty',0,0],
  ['other-winner',4,takes(1,3),'terminal',2,2],
  ['wide-state',255,takes(...Array(255).fill(1)),'terminal',255,1]
]
function methods(pile) {
  const bytes = makeWasm(pile)
  return [
    ['fresh',() => wasmRunner(bytes,false)],
    ['cached',() => wasmRunner(bytes,true)],
    ['plan',() => makePlan(pile)]
  ]
}
function compare(pile,moves,engines) {
  const expected = reference(pile,moves)
  for (const [name,make] of engines) {
    assert.deepEqual(replay(make(),moves),expected,name)
  }
  return expected
}
for (const [label,pile,moves,tag,turn,result] of cases) {
  const got = compare(pile,moves,methods(pile))
  assert.deepEqual([got.tag,got.turn,got.result],[tag,turn,result],label)
}
let prefixes = 0
let terminals = 0
const all = methods(13)
function walk(remaining,path) {
  const r = compare(13,path,all)
  ++prefixes
  if (!remaining) {
    ++terminals
    assert.equal(r.tag,'terminal')
  }
  for (let x=1;x<=Math.min(3,remaining);x++) {
    walk(remaining-x,[...path,move(path.length%2,x)])
  }
}
walk(13,[])
assert.equal(terminals,1705)
const expected = reference(fixture.pile,projected)
const wrong = replay(makePlan(fixture.pile),projected)
wrong.trace.at(-1)[1] ^= 1
assert.throws(() => assert.deepEqual(wrong,expected), {code:'ERR_ASSERTION'})
const swapped = replay(makePlan(fixture.pile),projected)
swapped.result = 3 - swapped.result
assert.throws(() => assert.deepEqual(swapped,expected), {code:'ERR_ASSERTION'})
console.log(JSON.stringify({tests:cases.length,prefixes,terminals,engines:3,mutationControls:2}))
console.log('DEMO',JSON.stringify({fixture:expected,lateReject:reference(13,cases[3][2])}))

if (args[1] === '--bench') {
  const samples = 41
  const batch = 32
  let guard = 0
  const timed = (make,moves,n) => {
    const before = process.hrtime.bigint()
    for (let i=0;i<n;i++) {
      const r = replay(make(),moves)
      guard += r.turn+r.result+r.trace.length
    }
    return Number(process.hrtime.bigint()-before)/n/1000
  }
  const q = (v,f) => +v.slice().sort((a,b)=>a-b)[Math.ceil(v.length*f)-1].toFixed(2)
  for (const [label,pile,moves] of [...cases.slice(0,4),cases.at(-1)]) {
    const engines = methods(pile)
    const times = engines.map(() => [])
    for (const [,make] of engines) timed(make,moves,128)
    for (let s=0;s<samples;s++) {
      for (let j=0;j<engines.length;j++) {
        const i = (s+j)%engines.length
        times[i].push(timed(engines[i][1],moves,batch))
      }
    }
    console.log(JSON.stringify({label,unit:'us/match',samples,batch,
      ...Object.fromEntries(engines.map(([name],i)=>[name,{p50:q(times[i],.5),p95:q(times[i],.95)}]))
    }))
  }
  console.log('BENCH_GUARD',guard)
}
