// Independent answers, written from each game's prose rules. They share no code with the games or the kernel.

/** Thaw by plain memoised minimax. Returns Map(position string -> [value for seat 0: 1, 0, -1, plies]). */
export function thaw(width, height) {
  const cells = width * height, memo = new Map()
  const near = Array.from({ length: cells }, (_, i) => {
    const x = i % width, y = Math.floor(i / width)
    return [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]].filter(([a, b]) => a >= 0 && b >= 0 && a < width && b < height).map(([a, b]) => b * width + a)
  })
  const visit = (board, turn) => {
    const key = board.join("")
    const known = memo.get(key)
    if (known) return known
    let answer
    if (turn === cells) {
      const lead = board.filter(c => c === 1).length - board.filter(c => c === 2).length
      answer = [Math.sign(lead), 0]
    } else {
      const me = turn % 2 + 1, sign = me === 1 ? 1 : -1
      for (let i = 0; i < cells; i++) if (board[i] === 0) {
        const after = board.slice()
        after[i] = me
        for (const j of near[i]) if (after[j] === 3 - me && near[j].every(k => after[k] !== 0)) after[j] = 3
        const [v, d] = visit(after, turn + 1)
        const better = !answer || v * sign > answer[0] * sign || (v === answer[0] && v !== 0 && (v === sign ? d + 1 < answer[1] : d + 1 > answer[1]))
        if (better) answer = [v, v === 0 ? 0 : d + 1]
      }
    }
    memo.set(key, answer)
    return answer
  }
  visit(Array(cells).fill(0), 0)
  return memo
}

/** Lines by the same method: 3x3, three in a row wins. */
export function lines() {
  const memo = new Map(), rows = ["012", "345", "678", "036", "147", "258", "048", "246"].map(r => [...r].map(Number))
  const visit = (board, turn) => {
    const key = board.join("")
    if (memo.has(key)) return memo.get(key)
    const row = rows.find(r => board[r[0]] && r.every(i => board[i] === board[r[0]]))
    let answer
    if (row) answer = [board[row[0]] === 1 ? 1 : -1, 0]
    else if (turn === 9) answer = [0, 0]
    else {
      const sign = turn % 2 ? -1 : 1
      const kids = board.flatMap((c, i) => c ? [] : [visit(board.with(i, turn % 2 + 1), turn + 1)])
      const v = sign * Math.max(...kids.map(k => k[0] * sign))
      const plies = kids.filter(k => k[0] === v).map(k => k[1])
      answer = [v, v === 0 ? 0 : 1 + (v === sign ? Math.min(...plies) : Math.max(...plies))]
    }
    memo.set(key, answer)
    return answer
  }
  visit(Array(9).fill(0), 0)
  return memo
}
