// Replay-only projection. No signatures, witness verification or settlement output.
// Token = 8*remaining + 4*nextSeat + result. -1 means the step was refused.
const view = token => [token >> 3,(token >> 2)&1,token&3]
const report = (tag,turn,trace) => ({tag,turn,result:trace.at(-1)[2],trace})

export function replay(runner,moves) {
  let token = runner.initial()
  const trace = [view(token)]
  if (!moves.length) return report('empty',0,trace)
  for (const {seat,data} of moves) {
    const turn = trace.length
    if (token&3) return report('closed',turn,trace)
    token = runner.next(token,seat,data)
    if (token<0) return report('step',turn,trace)
    trace.push(view(token))
  }
  return report(token&3?'terminal':'open',moves.length,trace)
}

// Independent scalar oracle. Derive the seat from the turn, not the input state.
export function reference(pile,moves) {
  let consumed = 0
  const trace = [[pile,0,0]]
  if (!moves.length) return report('empty',0,trace)
  for (let i=0;i<moves.length;i++) {
    const {seat,data} = moves[i]
    if (consumed===pile) return report('closed',i+1,trace)
    const amount = data[0]
    if (seat!==i%2 || data.length!==1 || !(amount>=1&&amount<=3) || consumed+amount>pile)
      return report('step',i+1,trace)
    consumed += amount
    trace.push([pile-consumed,(i+1)%2,consumed===pile?1+i%2:0])
  }
  return report(consumed===pile?'terminal':'open',moves.length,trace)
}

// Ahead-of-replay finite-state specialization, rebuilt per match in the benchmark.
// Never use this for arbitrary WASM modules.
export function makePlan(pile) {
  const table = new Int16Array((pile+1)*16).fill(-1)
  for (let left=1;left<=pile;left++) {
    for (let actor=0;actor<2;actor++) {
      for (let x=1;x<=Math.min(left,3);x++) {
        table[16*left+8*actor+4*actor+x] =
          8*(left-x)+4*(1-actor)+(left===x?actor+1:0)
      }
    }
  }
  return {
    initial:() => 8*pile,
    next:(token,seat,data) => {
      if (data.length!==1 || data[0]>3 || (seat!==0&&seat!==1)) return -1
      return table[2*(token&~3)+4*seat+data[0]]
    }
  }
}

// First-party proxy for the shipped call shape, with V8 in place of wasmi.
export function wasmRunner(bytes,cacheModule) {
  const module = cacheModule ? new WebAssembly.Module(bytes) : null
  function call(op,token=0,seat=0,data) {
    const {exports:x} = new WebAssembly.Instance(module ?? new WebAssembly.Module(bytes))
    const offset = x.game_buffer()
    if (x.game_abi()!==1) throw new Error('unexpected ABI')
    const mem = new Uint8Array(x.memory.buffer)
    if (op==='initial') x.game_initial()
    else {
      mem[offset] = token>>3
      mem[offset+1] = (token>>2)&1
      if (op==='result') return x.game_result(2)
      mem.set(data,offset+4096)
      if (x.game_step(2,seat,data.length)!==2) return -1
    }
    return 8*mem[offset]+4*mem[offset+1]
  }
  const run = (op,token,seat,data) => {
    const state = call(op,token,seat,data)
    return state<0 ? -1 : state+call('result',state)
  }
  return {
    initial:() => run('initial'),
    next:(token,seat,data) => run('step',token,seat,data)
  }
}
