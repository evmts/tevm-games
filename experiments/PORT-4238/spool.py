"""Portable single-owner proof inbox. It never verifies or submits a settlement."""
import argparse
from contextlib import contextmanager
from pathlib import Path
import os
import re
import sqlite3
import subprocess
from tempfile import TemporaryDirectory

SCHEMA = """CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY NOT NULL, witness BLOB NOT NULL, public BLOB NOT NULL,
  vkey TEXT NOT NULL, proof BLOB
)"""
SELECTOR = bytes.fromhex("4388a21c")  # Released SP1 v6.1 Groth16 artifact format.


@contextmanager
def open_spool(path, create=False):
    if not create and not Path(path).is_file():
        raise ValueError("inbox does not exist")
    con = sqlite3.connect(path, timeout=1)
    try:
        with con:
            yield con
    finally:
        con.close()


def request(witness, public, key):
    vkey = Path(key).read_text(encoding="ascii").strip()
    blob, expected = Path(witness).read_bytes(), Path(public).read_bytes()
    if not blob.startswith(b"TGW1") or len(expected) != 160:
        raise ValueError("expected a TGW1 witness and 160 independently replayed public bytes")
    if not re.fullmatch(r"0x[0-9a-fA-F]{64}", vkey):
        raise ValueError("expected a pinned program key")
    return blob, expected, vkey.lower()


def stage(path, job, inputs):
    with open_spool(path, create=True) as con:
        con.execute(SCHEMA)
        con.execute("BEGIN IMMEDIATE")
        prior = con.execute("SELECT witness,public,vkey FROM jobs WHERE id=?", (job,)).fetchone()
        if prior is None:
            con.execute("INSERT INTO jobs VALUES (?,?,?,?,NULL)", (job, *inputs))
        elif prior != inputs:
            raise ValueError("job ID already names different inputs")


def invoke(command, inputs, timeout):
    witness, expected, pinned = inputs
    with TemporaryDirectory(prefix="proof-inbox-") as tmp:
        root = Path(tmp)
        (root / "witness.bin").write_bytes(witness)
        subprocess.run([*command, "--prove", "--witness", str(root / "witness.bin"),
                        "--out", str(root)], env={**os.environ, "SP1_PROVER": "cpu"},
                       check=True, timeout=timeout)
        if (root / "public.bin").read_bytes() != expected:
            raise ValueError("prover public values differ from independent replay")
        if (root / "vkey.txt").read_text(encoding="ascii").strip().lower() != pinned:
            raise ValueError("prover program key differs from the request")
        proof = (root / "proof.bin").read_bytes()
        if len(proof) <= len(SELECTOR) or not proof.startswith(SELECTOR):
            raise ValueError("prover output is not in the expected artifact format")
        return proof


def work(path, command, limit=None, job=None, timeout=3600):
    done = 0
    while limit is None or done < limit:
        with open_spool(path) as con:
            # One active writer. Readers can see prior committed jobs.
            # If the writer dies, only this transaction rolls back.
            con.execute("BEGIN IMMEDIATE")
            row = con.execute("""SELECT id,witness,public,vkey FROM jobs
                WHERE proof IS NULL AND (? IS NULL OR id=?) ORDER BY rowid LIMIT 1""",
                              (job, job)).fetchone()
            if row is None:
                break
            identity, *inputs = row
            proof = invoke(command, inputs, timeout)
            con.execute("UPDATE jobs SET proof=? WHERE id=?", (proof, identity))
        done += 1
    return done


def collect(path, job, inputs):
    with open_spool(path) as con:
        row = con.execute("SELECT witness,public,vkey,proof FROM jobs WHERE id=?", (job,)).fetchone()
    if row is None or row[:3] != inputs:
        raise ValueError("returned inbox does not contain the original request")
    if row[3] is None:
        raise ValueError("proof pending")
    if len(row[3]) <= len(SELECTOR) or not row[3].startswith(SELECTOR):
        raise ValueError("returned artifact has the wrong format")
    return row[3]


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="action", required=True)
    for action in ("stage", "collect"):
        args = sub.add_parser(action)
        for name in ("inbox", "id", "witness", "public", "key"):
            args.add_argument(name)
        if action == "collect":
            args.add_argument("output")
    worker = sub.add_parser("work")
    worker.add_argument("--limit", type=int)
    worker.add_argument("--job")
    worker.add_argument("--timeout", type=float, default=3600)
    worker.add_argument("inbox")
    worker.add_argument("command", nargs=argparse.REMAINDER, help="local prover argv after --")
    args = cli.parse_args()
    try:
        if args.action == "work":
            command = args.command
            if command[:1] == ["--"]:
                command = command[1:]
            if not command or args.timeout <= 0 or (args.limit is not None and args.limit < 1):
                raise ValueError("work requires a local prover and positive timeout/limit")
            print(f"completed {work(args.inbox, command, args.limit, args.job, args.timeout)}")
        else:
            inputs = request(args.witness, args.public, args.key)
            if args.action == "stage":
                stage(args.inbox, args.id, inputs)
            else:
                proof = collect(args.inbox, args.id, inputs)
                with open(args.output, "xb") as out:
                    out.write(proof)
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError) as exc:
        cli.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
