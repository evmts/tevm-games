import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

function run(t, ...gates) {
  const dir = mkdtempSync(join(tmpdir(), "tevm-gates-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = fileURLToPath(new URL("../scripts/verify-all.sh", import.meta.url))
  const result = spawnSync("bash", [script, ...gates], {
    cwd: dir,
    env: { ...process.env, VERIFY_LOG_DIR: dir },
    encoding: "utf8",
    timeout: 30000,
  })
  assert.ifError(result.error)
  return { ...result, files: readdirSync(dir).sort() }
}

test("a typo after a valid gate rejects the whole request before running any gate", t => {
  const result = run(t, "lean-hygiene", "lean-hygeine")
  assert.equal(result.status, 2)
  assert.match(result.stderr, /Unknown verification gate: lean-hygeine/)
  assert.match(result.stderr, /Available: .*lean-hygiene/)
  assert.equal(result.stdout, "")
  assert.deepEqual(result.files, [])
})

test("a named gate runs once and writes only its own log", t => {
  const result = run(t, "lean-hygiene", "lean-hygiene")
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^PASS lean-hygiene \(\d+s\)\n$/)
  assert.deepEqual(result.files, ["lean-hygiene.log"])
})
