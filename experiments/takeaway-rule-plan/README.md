# Takeaway rule-plan experiment
Scope: the game-rules part of local paid-match proof replay, for fixed Takeaway
rules only. This is not a prover, witness verifier, settlement authorization,
or a replacement for interpreting arbitrary registered games.

From a clean checkout with this experiment applied and Node installed:
```sh
sh experiments/takeaway-rule-plan/build.sh
sh experiments/takeaway-rule-plan/build.sh '' --bench
```
Pass a projection JSON path in place of the empty string to exercise a known
fixture: format is `{"pile":1,"moves":[[0,[1]]],"result":1}`.
The default example has the same shape but does not read production fixtures.

Three paths run the same normalized move tape and emit the initial and accepted
per-turn state and outcome plus the first gameplay rejection or terminal verdict:
- Fresh: original five-export WASM in Node/V8, constructed/instantiated per call,
  mirroring the guest's operation schedule (initial, result, then step/result).
- Cached: one WebAssembly.Module per replay, still a new Instance per operation.
- Plan: enumerate a bounded transition table for one pile and fuse step/result
  in one lookup. Plan construction is included in timings.
An independent arithmetic CPU oracle checks every output, including the rejected
turn. Tests cover the whole 13-piece game tree and negative/mutation controls.
The 255-piece workload is synthetic, not the shipped opening pile. Benchmarks
time interleaved post-warmup batch means, not individual match tail latency;
WASM fixture byte generation and input generation are outside timing.

Do not extrapolate V8 to wasmi, SP1 cycle counts or proving wall time. The
proxy exercises no cryptography, WASM resource policies, witness parsing,
proof generation, or on-chain interoperability. In a real pilot use the same
pinned guest and explicitly identified modules, preserve the general runtime,
and measure proof-ready wall time and byte-for-byte full public outputs. No
change here to deployed code, proof program keys, or acceptance behavior.
