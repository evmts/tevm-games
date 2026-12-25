# PORT-4238 — a portable proof inbox

**Experiment, not a verifier or production integration.** Job: finish a
terminal match and get the exact settlement artifact back even when the client
cannot run SP1. The current agent obtains a replay, invokes the CPU host
and waits for the proof inside a flow keyed by match/head. Durable flow results
may already be reusable on the same station; the missing product surface is a
portable, resumable batch that needs no agent, chain access, or SP1 install on
the requesting machine. The host CLI can already prove a manually copied raw
witness; this experiment packages the original replay expectation, pinned
program identity, and atomic completion state alongside it.

- **Today:** blocking proof subprocess in the local agent; direct CLI handoff
  possible manually. The CPU host still needs a provisioned toolchain/runtime.
- **Improve in place:** pre-arm the keyed flow at the terminal move, or keep
  checked local receipts for retry on one station. Likely the right answer if
  the agent and installed prover are colocated.
- **Alternative:** stage independently replayed requests on a Python/SQLite
  client, carry a single closed inbox to a provisioned worker, process jobs,
  and bring back the same inbox. Commit after each checked result. Restart
  never redoes committed jobs; the interrupted job still reruns from scratch.
  This changes where proof work can happen, not proving itself.

## Offline fixture demo and benchmark

From the repository root with Python 3.9+ (no installs for the fixture run):

    python3 experiments/PORT-4238/bench.py test/proof/fixture

The test drives the CLI, copies a closed inbox both ways, and uses the public
fixture bytes as a local subprocess response. No fixture binaries are executed.
The benchmark uses six independently labeled jobs with identical fixture
bytes, a 25 ms synthetic backend delay, and seven rotated samples per case.
The direct comparison models unacknowledged replies, not the actual durable
flow. The local-receipt control retains checked results for an immutable batch.
Retry time starts after three completions and a lost fourth result, at retry
entry; call counts include pre-interruption work. Timed cut is simulated;
the separate restart test really exits before a database commit.

## Adapter demo on provisioned machines (not tested here)

Use real inputs with public values from the original local replay and the
released key pinned independently. Assuming the requester has those in files:

    python3 spool.py stage inbox.sqlite game-1 witness.bin expected.bin pinned-vkey.txt
    python3 spool.py work inbox.sqlite -- /absolute/path/to/tevm-games-prover
    python3 spool.py collect inbox.sqlite game-1 witness.bin expected.bin pinned-vkey.txt proof.bin

Run from this experiment directory; carry the **closed** inbox to the worker
for the middle step, then back for collection. Use a single trusted writable
copy at a time on a local filesystem; don't copy a live DB or journal, or merge
two diverged copies. The worker uses CPU mode; offline proving still needs the
already provisioned released host, Docker-compatible wrapper and local SP1
parameters. Only trust worker-generated artifacts within the operator's
existing verification workflow; byte/format checks are not proof verification.
A bad job stops the batch; retry after fixing the worker or use
    python3 spool.py work --job game-1 inbox.sqlite -- /absolute/path/to/tevm-games-prover

No remote service, network transfer, proof algorithm changes, or settlement
sends are implemented.

**Pilot gate:** finish a 10-match independent replay batch across two distinct
requester platforms, with the requester not able to launch SP1 and with a
disconnected, pre-provisioned worker. All 10 must independently verify with the
existing verifier and after worker death at job 6 only the unfinished job may
repeat. Require no missing or mismatched results, one inbox per direction, and
under 1 s p95 of extra local staging plus collection time versus local receipts.
If the existing stack meets the same portability and recovery gate with no
extra operator steps, stay on it. No claim about live host, GPU, or proof speed.
