import { createHash } from "node:crypto"
import { readdir, readFile, writeFile } from "node:fs/promises"

const root = new URL("../dist/", import.meta.url)
const files = (await readdir(root, { recursive: true, withFileTypes: true }))
  .filter(file => file.isFile() && file.name !== "sw.js")
  .map(file => (file.parentPath + "/" + file.name).slice(root.pathname.length - 1))
  .map(path => "/" + path.replace(/^\/+/, "")).sort()
const digest = createHash("sha256")
for (const path of files) digest.update(path).update(await readFile(new URL("." + path, root)))
const navigationAssets = files.map(path => path === "/index.html" ? "/" : path)
const cacheName = "tevm-arcade-v2-" + digest.digest("hex").slice(0, 16)
await writeFile(new URL("sw.js", root), `
const cacheName = ${JSON.stringify(cacheName)};
const assets = ${JSON.stringify(navigationAssets)};
self.addEventListener("install", event => event.waitUntil(
  caches.open(cacheName).then(cache => cache.addAll(assets)).then(() => self.skipWaiting())
));
self.addEventListener("activate", event => event.waitUntil((async () => {
  for (const key of await caches.keys()) {
    if (key.startsWith("tevm-arcade-") && key !== cacheName) await caches.delete(key);
  }
  await self.clients.claim();
})()));
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  const key = url.pathname === "/index.html" ? "/" : url.pathname;
  if (!assets.includes(key) || (url.search && key !== "/")) return;
  event.respondWith(caches.open(cacheName).then(async cache => await cache.match(key) || fetch(event.request)));
});
`)
