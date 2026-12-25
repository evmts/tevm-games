// Emit a small original WASM module for the rules-only CPU comparison.
// The functions use the game ABI's workspace and move offset; no upstream WASM runs.
const uleb = n => {
  const out = []
  do {
    const byte = n&127
    n >>>= 7
    out.push(byte|(n?128:0))
  } while (n)
  return out
}
const i32 = n => {
  const out = [0x41]
  for (;;) {
    const byte = n&127
    n >>= 7
    const done = (n===0&&!(byte&64)) || (n===-1&&(byte&64))
    out.push(byte|(done?0:128))
    if (done) return out
  }
}
const sized = body => [...uleb(body.length),...body]
const section = (id,body) => [id,...sized(body)]
const get = i => [0x20,i]
const tee = i => [0x22,i]
const load = address => [...i32(address),0x2d,0,0]
const store = (address,value) => [...i32(address),...value,0x3a,0,0]
const retIf = value => [0x04,0x40,...i32(value),0x0f,0x0b]
const body = (locals,...ops) => sized([...(locals?[1,locals,0x7f]:[0]),...ops.flat(),0x0b])
function fnType(args) {
  return [0x60,args,...Array(args).fill(0x7f),1,0x7f]
}
const exp = (name,kind,index) => [...sized([...name].map(c=>c.charCodeAt(0))),kind,index]

export function makeWasm(pile) {
  if (!Number.isInteger(pile)||pile<1||pile>255) throw new RangeError('pile outside u8')
  const step = body(2,
    get(0),i32(2),0x47,retIf(-1),             // state width
    load(0),tee(3),0x45,retIf(-1),            // live pile
    get(1),load(1),0x47,retIf(-1),           // expected seat
    get(2),i32(1),0x47,retIf(-1),            // move width
    load(4096),tee(4),0x45,retIf(-1),        // amount >= 1
    get(4),i32(3),0x4b,retIf(-1),           // amount <= 3
    get(4),get(3),0x4b,retIf(-1),           // amount <= remaining
    store(0,[...get(3),...get(4),0x6b]),
    store(1,[...get(1),...i32(1),0x73]),i32(2))
  const result = body(0,load(0),0x45,0x45,retIf(0),i32(2),load(1),0x6b)
  return Uint8Array.from([
    0,97,115,109,1,0,0,0,
    ...section(1,[3,...fnType(0),...fnType(3),...fnType(1)]),
    ...section(3,[5,0,0,0,1,2]),
    ...section(5,[1,1,1,1]),
    ...section(7,[6,...exp('memory',2,0),...exp('game_abi',0,0),...exp('game_buffer',0,1),
      ...exp('game_initial',0,2),...exp('game_step',0,3),...exp('game_result',0,4)]),
    ...section(10,[5,...body(0,i32(1)),...body(0,i32(0)),
      ...body(0,store(0,i32(pile)),store(1,i32(0)),i32(2)),...step,...result])
  ])
}
