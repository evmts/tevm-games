import assert from "node:assert/strict"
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

test("Takeaway view accepts only the two seats and caps the displayed takes", () => {
  for (let remaining = 0; remaining < 256; remaining++) {
    for (let seat = 0; seat < 256; seat++) {
      const state = "0x" + Buffer.from([remaining, seat]).toString("hex")
      const view = decode("takeaway", state)
      if (seat > 1) {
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
