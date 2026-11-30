import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

test("light and dark components share the design system's colors, spacing and borders", async () => {
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8")
  const components = css.slice(css.indexOf("*::after {"))
  assert.ok(components.includes("body {"))
  assert.doesNotMatch(components, /#[0-9a-f]{3,8}\b|\brgba?\(/i)
  for (const match of components.matchAll(/(?:^|\s)(?:gap|padding|margin|border-radius)\s*:\s*([^;{}]+);/g)) {
    assert.doesNotMatch(match[1], /\b\d+(?:\.\d+)?(?:px|rem)\b/, match[0])
  }
})
