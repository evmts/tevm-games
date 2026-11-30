// Run the native WebKit composer against the built production Worker and SQLite Durable Object.
import { startWorker } from "../test/worker.mjs"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
const root=fileURLToPath(new URL("../",import.meta.url))
const cleanup=[]
try {
  const api=await startWorker({after:handler=>cleanup.unshift(handler)},{rpc:"http://127.0.0.1:8545"})
  const child=spawn("native/test-commands.sh",["--chat",api.origin],{cwd:root,stdio:"inherit"})
  process.exitCode=(await once(child,"exit"))[0]??1
} finally {
  for (const finish of cleanup) await finish()
}
