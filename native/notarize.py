#!/usr/bin/env python3
"""Submit a signed staging copy through Apple's notarization service, then staple and re-archive."""
import json
import os
import pathlib
import pty
import re
import select
import subprocess
import sys
import termios
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
TOOL = "/Applications/Xcode.app/Contents/Developer/usr/bin/notarytool"
ARCHIVE = ROOT / "native/dist/Tevm-Arcade-macOS-arm64.zip"


def call_notary(arguments):
    profile = os.getenv("ARCADE_NOTARY_PROFILE")
    if profile:
        result = subprocess.run([TOOL, *arguments, "--keychain-profile", profile, "--output-format", "json"],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True)
        return json.loads(result.stdout)
    # notarytool receives its password only after turning off terminal echo. Do not put the
    # credential on argv, in a file, in the tool's environment, or in the parent terminal.
    required = ["APPLE_ID", "APPLE_TEAM_ID", "APPLE_APP_PASSWORD"]
    if any(not os.getenv(name) for name in required):
        raise RuntimeError("Apple notarization credentials are unavailable.")
    env = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "LANG") if k in os.environ}
    env["TERM"] = "dumb"
    reader, writer = os.pipe()
    pid, master = pty.fork()
    if pid == 0:
        os.close(reader)
        os.dup2(writer, 1)
        os.close(writer)
        os.execve(TOOL, [TOOL, *arguments, "--apple-id", os.environ["APPLE_ID"], "--team-id",
                        os.environ["APPLE_TEAM_ID"], "--output-format", "json"], env)
    os.close(writer)
    # stdout is separate JSON. The controlling terminal is used solely for the secure prompt.
    sent = False
    transcript = b""
    output = bytearray()
    prompt_limit = time.monotonic() + 40
    limit = time.monotonic() + 1200
    status = None
    try:
        while status is None and time.monotonic() < limit:
            if not sent and time.monotonic()>prompt_limit: raise RuntimeError("Apple notarytool did not provide a secure password prompt.")
            ready = select.select([master, reader], [], [], .2)[0]
            if master in ready:
                try: data = os.read(master, 4096)
                except OSError: data = b""
                transcript = (transcript + data)[-4096:]
            if reader in ready:
                output.extend(os.read(reader, 8192))
                if len(output) > 4_000_000: raise RuntimeError("Unexpected response from Apple notarytool.")
            if not sent and b"password" in transcript.lower() and not termios.tcgetattr(master)[3] & termios.ECHO:
                os.write(master, os.environ["APPLE_APP_PASSWORD"].encode("utf-8")+b"\n")
                sent = True
            ended, raw = os.waitpid(pid, os.WNOHANG)
            if ended: status = os.waitstatus_to_exitcode(raw)
        if status != 0:
            # Never display Apple's raw diagnostic, which may include an account name or an argument.
            diagnostic=(transcript+output).lower().decode("utf-8",errors="ignore")
            known=["a required agreement is missing or has expired","required agreement is missing","updated your agreements","invalid credentials","invalid username","not a member","agreement","401","403","connection","could not read","no password","not found","unable to locate","unrecognized option","keychain"]
            category=next((word for word in known if word in diagnostic),"unclassified")
            code=re.search(r"(?<![0-9])(401|403|404|409)(?![0-9])",diagnostic)
            if code:category+=" HTTP "+code[1]
            raise RuntimeError("Apple notarytool failed ("+category+", secure prompt "+("answered" if sent else "unavailable")+").")
        while True:
            rest=os.read(reader,32768)
            if not rest: break
            output.extend(rest)
        return json.loads(output)
    finally:
        if status is None:
            os.kill(pid, 9)
            os.waitpid(pid, 0)
        os.close(master)
        os.close(reader)


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--check"]:
            call_notary(["history"])
            print("Apple notarization authentication verified.")
        elif not sys.argv[1:]:
            app = pathlib.Path((ROOT / "native/.build/signed-app-path").read_text().strip())
            accepted = call_notary(["submit", str(ARCHIVE), "--wait"])
            if accepted.get("status") != "Accepted":
                raise RuntimeError("Apple did not accept the notarization submission.")
            stapler="/Applications/Xcode.app/Contents/Developer/usr/bin/stapler"
            subprocess.run([stapler,"staple",str(app)],check=True)
            subprocess.run([stapler,"validate",str(app)],check=True)
            subprocess.run(["/usr/bin/codesign","--verify","--deep","--strict",str(app)],check=True)
            rebuilt=app.parent / "stapled.zip"
            subprocess.run(["/usr/bin/ditto","-c","-k","--sequesterRsrc","--keepParent",str(app),str(rebuilt)],check=True)
            rebuilt.replace(ARCHIVE)
            print("Apple accepted submission "+accepted["id"])
            subprocess.run(["/usr/bin/shasum","-a","256",str(ARCHIVE)],check=True)
        else:
            raise RuntimeError("Usage: notarize.py [--check]")
    except Exception as err:
        print(str(err) if isinstance(err,RuntimeError) else "Notarization command failed.",file=sys.stderr)
        sys.exit(1)
