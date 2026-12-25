# Play any published game alone, and know if it is fair

An experiment beside the product. It changes no shipped file.

**The job.** Someone opens the arcade alone and wants a real game. Or they are about to publish a game, or pay for a seat, and want to know whether one side always wins. Today practice needs one person to play both seats, and nothing in the repository offers an opponent, a hint or a fairness check. Games are arbitrary WebAssembly modules, so an opponent cannot be written by hand for each one.

**The result.** Give this any game module. It answers "fair" or "one-sided", then plays: perfectly when the game was solved, strongly when it was not. It runs offline in the browser. For example, Takeaway with its pile of 13 is a forced win for whoever moves first.

## How it works

The shipped interpreter re-parses the module and builds a new instance for every call. That is right for replaying signed moves and too slow for search. Here the module is rewritten so that each call costs well under a microsecond and still behaves as if the instance were new:

- Every store records what it dirtied, and only those bytes are put back before the next call.
- Loops and calls draw on a budget, so a game cannot hang the page.
- A second copy records whether a call read the move. A refusal that never looked at the move holds for every move, which rules out the idle seat with one call.
- A Zig kernel calls the game directly, lists every reachable position and solves backwards. Past the time or size limit it switches to Monte Carlo tree search.

The shipped interpreter stays the authority. It replays the best line and a random sample of positions, with all 512 one-byte tries each, before a verdict is shown. It also plays every move the opponent makes. Any disagreement, unknown instruction or excessive work means no verdict.

## Run it

Needs Zig 0.16.0 (the repository's pin), Node 22 or later, and bun for the page. From the repository root:

```sh
node experiments/PORT-4020/build.mjs                  # set ZIG=/path/to/zig if it is not on PATH
node --test experiments/PORT-4020/test/oracle.test.mjs
node experiments/PORT-4020/judge-cli.mjs takeaway     # or a path to any game .wasm
node experiments/PORT-4020/demo/build.mjs             # writes out/play.html, one offline file
node experiments/PORT-4020/demo/browser.test.mjs      # plays it in Chrome with the network off
node experiments/PORT-4020/bench/run.mjs solve
node experiments/PORT-4020/bench/run.mjs strength 100 15
```

## Measurements

Time to solve a whole game with the same search on each executor. Median, one run where marked.

| Game | Positions | Shipped interpreter | Best sound option on today's stack¹ | This experiment | With the interpreter's audit |
| --- | ---: | ---: | ---: | ---: | ---: |
| Takeaway | 26 | 716 ms | 44 ms | 8.3 ms | 678 ms |
| Lines | 5,478 | 192.5 s² | 7.5 s | 107 ms | 1.02 s |
| Thaw 5x2 | 92,213 | about 45 min³ | about 125 s³ | 775 ms | 1.57 s |

¹ One V8 instance with its 128 KiB memory restored before each call. ² One run. ³ Projected from about 20 seconds of work.
All completed runs produced identical tables of positions, values and distances. On tiny games the audit, not the search, sets the time.

Playing strength on Thaw 5x5, which is too large to solve: the same tree search, 100 ms per move, 15 random openings each played from both sides. A draw counts half.

| Opponent runs on | Won, drawn, lost | Score | Median playouts per move, ours and theirs |
| --- | ---: | ---: | ---: |
| Shipped interpreter | 25, 2, 3 | 87% ± 11 | 7,807 and 13 |
| Best sound option on today's stack | 24, 4, 2 | 87% ± 9 | 7,679 and 229 |
| Itself, as a control | 15, 2, 13 | 53% ± 5 | 7,423 and 7,423 |

This experiment also makes about half as many calls, because it can rule out the idle seat. Reusing one V8 instance without restoring it took 230 ms on Lines and 2.6 s on Thaw 5x2, and a game that keeps notes between calls fools it. The tests include two such games: this experiment matches the interpreter on both.

Limits of these numbers: one shared 4-CPU Linux machine and desktop Chrome. No phone, Safari or Firefox was measured.

## Decision: EXPERIMENT

The capability is new and the gap is large, but the evidence covers two shipped games and one game written for this test. The advantage over the best option on today's stack matters for games people publish. For the two bundled games alone a small hand-written opponent would do.

**Promote** when, on 20 or more independently published modules and a mid-range phone:

- at least 80% get a verdict within 4 seconds or an opponent's reply within 300 ms, and
- comparing every call the search makes with the shipped interpreter finds no difference.

**Drop it** if any audited verdict proves wrong, or if the snapshot search on today's stack scores 45% or more against it at the same 100 ms per move.

## Not covered

- "Fair" and "one-sided" mean best play among moves of one length: the shortest the opening accepts, up to two bytes. The audit samples other lengths. It does not try them all.
- The audit samples positions, so it is strong evidence and not a proof that the rewriter is right.
- Positions over 512 bytes, moves over two bytes, and games where both seats may move at once get no verdict.
- The page shows raw move numbers for games it does not know. The product's own board views are not connected.
