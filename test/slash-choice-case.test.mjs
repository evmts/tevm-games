import assert from "node:assert/strict"
import { test } from "node:test"
import { parseSlash } from "../src/commands/registry.ts"

test("choice arguments ignore case in positional and named form", () => {
  for (const text of ["/play Lines", "/play game=Lines", '/play game="LINES"']) {
    const command = parseSlash(text)
    assert.equal(command.name, "game.practice")
    assert.deepEqual(command.arguments, { game: "lines" })
  }
})

test("an unlisted named choice is still refused", () => {
  assert.throws(() => parseSlash("/play game=Chess"), /Choose a listed game/)
})
