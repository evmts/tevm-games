"""Independent fixture transport tests and timed retry comparison; no SP1 execution."""
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

import spool

SELF = str(Path(__file__).resolve())
CLI = str(Path(spool.__file__).resolve())
N = 6
CUT = 3


def fixture_worker(root, mode, log, args):
    assert len(args) == 5 and args[0] == "--prove" and args[1] == "--witness" and args[3] == "--out"
    assert os.environ["SP1_PROVER"] == "cpu"
    assert Path(args[2]).read_bytes() == (root / "witness.bin").read_bytes()
    out = Path(args[4])
    with Path(log).open("a") as f:
        f.write("attempt\n")
    time.sleep(0.025)  # Fixed service delay, NOT a measurement of proving.
    for name in ("public.bin", "proof.bin", "vkey.txt"):
        b = (root / name).read_bytes()
        if mode == "wrong-public" and name == "public.bin":
            b = bytes([b[0] ^ 1]) + b[1:]
        if mode == "wrong-key" and name == "vkey.txt":
            b = b"0x" + b"0" * 64
        if name == "proof.bin":
            if mode == "missing":
                continue
            if mode == "empty":
                b = b""
        (out / name).write_bytes(b)
    if mode == "failed":
        sys.exit(77)


def rejects(expected, operation):
    try:
        operation()
    except expected:
        return
    raise AssertionError("negative control passed")


def command(fixture, log, mode="ok"):
    return [sys.executable, SELF, "worker", str(fixture), mode, str(log)]


def test(root, fixture, inputs, proof):
    inbox, portable, returned = [root / name for name in ("request", "portable", "returned")]
    files = [str(fixture / n) for n in ("witness.bin", "public.bin", "vkey.txt")]
    stage = [sys.executable, CLI, "stage", str(inbox), "one", *files]
    subprocess.run(stage, check=True)
    subprocess.run(stage, check=True)
    spool.stage(inbox, "two", inputs)
    other = (inputs[0] + b"x", *inputs[1:])
    rejects(ValueError, lambda: spool.stage(inbox, "one", other))
    rejects(ValueError, lambda: spool.collect(inbox, "one", inputs))
    shutil.copyfile(inbox, portable)
    log = root / "calls"
    def run_cli(*argv, mode="ok"):
        return subprocess.run([sys.executable, CLI, "work", *argv, str(portable), "--",
                               *command(fixture, log, mode)], capture_output=True, check=True)
    for mode in ("wrong-public", "wrong-key", "missing", "empty", "failed"):
        rejects(subprocess.CalledProcessError, lambda: run_cli("--limit", "1", mode=mode))
        rejects(ValueError, lambda: spool.collect(portable, "one", inputs))
    log.write_text("")
    assert b"completed 1" in run_cli("--limit", "1").stdout
    # Exit this owned worker process after its backend returned but before SQLite commits.
    dead = subprocess.run([sys.executable, SELF, "cut", str(portable), *command(fixture, log)])
    assert dead.returncode == 73
    assert spool.collect(portable, "one", inputs) == proof
    rejects(ValueError, lambda: spool.collect(portable, "two", inputs))
    assert b"completed 1" in run_cli().stdout
    assert b"completed 0" in run_cli().stdout
    assert len(log.read_text().splitlines()) == 3
    rejects(ValueError, lambda: spool.collect(inbox, "one", inputs))
    shutil.copyfile(portable, returned)
    rejects(ValueError, lambda: spool.collect(returned, "one", other))
    assert spool.collect(returned, "two", inputs) == proof
    output = root / "delivered.bin"
    subprocess.run([sys.executable, CLI, "collect", str(returned), "one", *files, str(output)],
                   check=True)
    assert output.read_bytes() == proof
    print("PASS fixture bytes, file handoff, immutable input, duplicate intake, restart, retry scope,"
          " 5 failed-output controls and wrong-request/pending rejection")


def trial(path, plan, cut, fixture, inputs, proof):
    log = path / "calls"
    cmd = command(fixture, log)
    ids = list(map(str, range(N)))
    begin = time.perf_counter_ns()
    if plan == "inbox":
        outgoing, worker_db, returned = [path / f for f in ("outgoing", "worker", "returned")]
        for i in ids:
            spool.stage(outgoing, i, inputs)
        shutil.copyfile(outgoing, worker_db)
        if cut:
            assert spool.work(worker_db, cmd, CUT) == CUT
            # Equivalent lost attempt used for all timed paths. The separate
            # correctness test exercises process death and journal recovery.
            spool.invoke(cmd, inputs, 30)
            begin = time.perf_counter_ns()
        assert spool.work(worker_db, cmd) == (N - CUT if cut else N)
        shutil.copyfile(worker_db, returned)
        actual = [spool.collect(returned, i, inputs) for i in ids]
    else:
        # Equal backend and gate for both controls; only retention differs.
        def batch(items, keep):
            out = []
            for i in items:
                receipt = path / i  # Fixed immutable test requests on one station.
                value = receipt.read_bytes() if keep and receipt.exists() else spool.invoke(cmd, inputs, 30)
                if keep and not receipt.exists():
                    tmp = receipt.with_suffix(".partial")
                    tmp.write_bytes(value)
                    tmp.replace(receipt)
                out.append(value)
            return out
        keep = plan == "local-receipts"
        if cut:
            batch(ids[:CUT], keep)
            spool.invoke(cmd, inputs, 30)
            begin = time.perf_counter_ns()
        actual = batch(ids, keep)
    ms = (time.perf_counter_ns() - begin) / 1e6
    assert actual == [proof] * N
    calls = len(log.read_text().splitlines())
    assert calls == (N if not cut else (N + CUT + 1 if plan == "direct" else N + 1))
    return ms, calls


def run(fixture):
    fixture = fixture.resolve()
    inputs = spool.request(*(fixture / name for name in ("witness.bin", "public.bin", "vkey.txt")))
    proof = (fixture / "proof.bin").read_bytes()
    assert len(inputs[0]) == 1057 and len(proof) == 356
    plans = ["direct", "local-receipts", "inbox"]
    with TemporaryDirectory() as scratch:
        root = Path(scratch)
        test(root, fixture, inputs, proof)
        for cut in (False, True):
            rows = {p: [] for p in plans}
            for rep in range(7):
                for p in plans[rep % 3:] + plans[:rep % 3]:
                    with TemporaryDirectory(dir=root) as folder:
                        rows[p].append(trial(Path(folder), p, cut, fixture, inputs, proof))
            for p, values in rows.items():
                times, calls = zip(*values)
                print(f"{'retry' if cut else 'clean':5} {p:14} median {statistics.median(times):7.2f} ms "
                      f"range {min(times):.2f}..{max(times):.2f} ms; total backend calls {calls[0]}")
    print("PASS all 42 timed trials returned byte-identical fixture proofs")


if __name__ == "__main__":
    if sys.argv[1] == "worker":
        fixture_worker(Path(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5:])
    elif sys.argv[1] == "cut":
        invoke = spool.invoke
        def lose_commit(*args):
            invoke(*args)
            os._exit(73)
        spool.invoke = lose_commit
        spool.work(sys.argv[2], sys.argv[3:])
    else:
        run(Path(sys.argv[1]))
