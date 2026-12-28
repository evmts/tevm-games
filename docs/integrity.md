# Asset integrity

The web arcade runs a script, a stylesheet or a WebAssembly module only when its bytes match a SHA-384 pin recorded at build time. A mismatch stops that file from loading. It never falls back to unverified bytes.

`scripts/integrity.mjs` computes every pin from the files on disk in `dist/` after Vite has written them. A pin is a public hash. The build reads no key and signs nothing.

## Chain of pins

```text
 HTTPS  ──────────►  index.html                         trust root of a visit
                       │  integrity="sha384-…" on <script>, <link rel=stylesheet>,
                       │  <link rel=modulepreload>; import map "integrity" by URL
                       ▼
                     every script chunk and stylesheet   checked by the browser
                       │  pins compiled in (virtual:arcade-pins)
                       ▼
                     wasmi.wasm, raylib/arcade.mjs,      checked by runtime/pinned.mjs
                     raylib/arcade.wasm                  before compile or import

 HTTPS  ──────────►  sw.js                               trust root of the offline shell
                       │  pins of every shell file, in the worker's own source
                       ▼
                     Cache Storage                       checked at install and on every hit
```

No step fetches a manifest. Each pin travels inside a file that an earlier step already verified, or inside one of the two bootstrap files.

| File | Pinned by | Checked by | When |
| --- | --- | --- | --- |
| Entry script, stylesheet | `integrity` attribute in `index.html` | Browser | Before execution, first visit included |
| Static and dynamic chunks | `<link rel="modulepreload" integrity>` and the import map `integrity` field | Browser | Before execution, first visit included |
| `runtime/wasmi.wasm` | `interpreter` in `virtual:arcade-pins` | `compileRuntime` in `runtime/host.mjs` | Before `WebAssembly.compile` |
| `raylib/arcade.wasm` | `rendererWasm` | `loadRuntime` in `src/stage/stage.ts` | Before `WebAssembly.compile` |
| `raylib/arcade.mjs` | `rendererScript` | `importPinned` in `src/stage/stage.ts` | Before `import()`; the verified bytes are imported from a blob, so there is no second fetch |
| Every shell file, offline | `pins` in `sw.js` | `scripts/offline-worker.js` | At installation and on every cache hit |
| Built-in game modules | Inside a pinned chunk (`generated/games.json`) | Browser | With the chunk |
| Authored game modules | The game ID, the Keccak-256 of the module | `practiceSession`, `verifyRules` | Before the first call |

Every chunk under `/assets/` is preloaded with its pin, including chunks the page imports later. The browser stores the verified source in its module map before any script runs, so a later `import()` cannot fetch different bytes. The import map applies the same pins by URL in browsers that implement import map integrity. The preload costs one early request per chunk. The service worker downloads the same files on the first visit anyway.

## What a mismatch does

| Where | Result | Recovery |
| --- | --- | --- |
| Entry script or a chunk | The browser refuses it. The page stays on “Opening Arcade…”. | Reload once the host serves the release. |
| Stylesheet | The browser does not apply it. | Reload. |
| Interpreter | `fetchPinned` retries once past the HTTP cache, then throws `IntegrityError`. `GameRuntime` is unavailable and no game call runs. | Reload. |
| Renderer script or module | Same retry, then the stage hides itself. The accessible controls keep working. The next table tries again. | Open a table again or reload. |
| File during worker installation | Installation rejects and deletes its partial cache. The new worker never activates. The previous worker keeps serving its own verified cache. | The browser retries on its next update check. |
| Cache entry on a hit | The entry is deleted. The worker refetches the file past the HTTP cache, verifies it, caches it and serves it. | Automatic when the release is reachable. |
| Cache entry on a hit, offline or the host serves other bytes | `503` with a plain-text reason. | Reconnect and reload. |

The build fails when `index.html` loads an external or unknown script or stylesheet, contains an inline script, when an emitted stylesheet is not linked from the page, when a second HTML page is emitted, or when an emitted interpreter or renderer file differs from the pin compiled into the scripts.

## Trust boundaries

**Web.** The trust root is the HTTPS response for `index.html`, and for `sw.js` once a worker is installed. `/play/<game>` is the same page with another title and link preview, written by the server for each request. Its scripts and pins are identical, and an installed worker answers it with the pinned `index.html`. Subresource integrity cannot cover those two files. An attacker who controls the origin or its TLS can replace them. Everything they load is pinned. `crypto.subtle` exists only on secure origins, so the arcade loads no WASM over plain HTTP on a non-loopback host.

**Native.** A native bundle has no HTTPS bootstrap. Its trust root is the signature on the bundle, checked by the platform before any file runs. Signing is separate work and uses separate key material. `pinsOf(dist)` in `scripts/integrity.mjs` returns the pin of every emitted file for a bundle manifest to sign. The web build must not depend on a signing key, and a native bundle must not depend on the HTTPS bootstrap.

**Wallet.** The wallet is outside both. The page reaches it through the injected EIP-1193 provider (`window.ethereum`), which is not an arcade asset and has no pin. Asset integrity proves which arcade code asks for a signature. It proves nothing about the wallet, and the wallet does not vouch for the page. The wallet holds the keys and shows each transaction and EIP-712 message for approval. The arcade never reads key material. Seat fees and settlement are enforced by the Base contracts, not by these pins.

**Not pinned.** `/api/*` responses are data. The client validates them and replays signed moves in the pinned interpreter. `manifest.webmanifest` and the icons are pinned by the service worker only. They are not executable.

## Tests

```sh
bun run build
node --test test/integrity.test.mjs                 # in `bun run test`
PLAYWRIGHT_MODULE=… node test/browser/integrity.mjs  # Chromium against dist/
```

`test/integrity.test.mjs` seals a fixture build and checks the page, the import map and the worker against independently computed hashes. It runs the generated `sw.js` against an in-memory cache and network: clean installation and offline hits, a tampered script, stylesheet, page or WASM module at installation, a tampered cache entry offline and online, and a cache and network that both changed. It loads the real interpreter through a pinned URL and rejects a valid WebAssembly module with different bytes. When `dist/` exists it checks the real build the same way.

`test/browser/integrity.mjs` serves copies of `dist/` with one file changed after sealing. Chromium must refuse a changed entry script, every changed chunk on a first visit, a changed interpreter, a changed renderer script and module, a changed cache entry offline, and a worker installation over a changed file.
