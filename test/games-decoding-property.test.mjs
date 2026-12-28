import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { decode, optionsOf } from "../src/games.ts"

// The view suggests controls even for states that the engine would not reach.
test("Lines view decodes every ternary board and offers only empty cells", () => {
  for (let board = 0; board < 3 ** 9; board++) {
    const cells = [...board.toString(3).padStart(9, "0")].map(Number)
    const state = "0x" + Buffer.from(cells).toString("hex")
    const view = decode("lines", state)
    assert.ok(view, state)
    assert.deepEqual(view.cells, cells)
    const empty = []
    for (let i = 0; i < cells.length; i++) if (cells[i] === 0) empty.push(i)
    assert.equal(view.turn, (9 - empty.length) % 2)
    assert.deepEqual(optionsOf("lines", view), empty)
  }
})

test("Takeaway view agrees with the Zig rules on every two-byte state", async () => {
  const { takeaway } = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url)))
  const { instance } = await WebAssembly.instantiate(Buffer.from(takeaway.runtime.slice(2), "hex"))
  const rules = instance.exports
  const input = new Uint8Array(rules.memory.buffer, rules.game_buffer(), 2)
  for (let remaining = 0; remaining < 256; remaining++) {
    for (let seat = 0; seat < 256; seat++) {
      const state = "0x" + Buffer.from([remaining, seat]).toString("hex")
      const view = decode("takeaway", state)
      input.set([remaining, seat])
      const result = rules.game_result(2)
      assert.equal(result, remaining > 13 || seat > 1 ? -2 : remaining === 0 ? 2 - seat : 0, state)
      if (result < 0) {
        assert.equal(view, null, state)
        continue
      }
      assert.ok(view, state)
      assert.equal(view.remaining, remaining)
      assert.equal(view.turn, seat)
      assert.deepEqual(optionsOf("takeaway", view), [1, 2, 3].slice(0, remaining))
    }
  }
})
