// Capture the binary embedded in Smithers' locked single-file QuickJS build. The Worker
// imports those same bytes as a compiled module, as required by workerd's WASM policy.
import {join} from "node:path"
import {writeFile} from "node:fs/promises"
import {Effect} from "effect"
import {QuickJsRunner} from "@smthrs/chain"
const instantiate=WebAssembly.instantiate
let binary
WebAssembly.instantiate=async function(source,imports){
  if(ArrayBuffer.isView(source)||source instanceof ArrayBuffer)binary=Buffer.from(source)
  return instantiate.call(WebAssembly,source,imports)
}
try {await Effect.runPromise(QuickJsRunner.make())} finally {WebAssembly.instantiate=instantiate}
if(!binary || !WebAssembly.validate(binary))throw Error("Could not extract the pinned Smithers interpreter.")
const output = process.argv[2] ? join(process.argv[2],"arcade-quickjs.wasm") : new URL("../worker-dist/arcade-quickjs.wasm",import.meta.url)
await writeFile(output,binary)
