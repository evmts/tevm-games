# Arcade Sync

Arcade Sync shows a move the moment a player makes it, keeps the move through a lost connection or a reload, and tells the player what happened to it. It is for turn-based games with one ordered log per match.

| What happens | What the player sees |
| --- | --- |
| The player moves | The board changes before `play()` returns. No request has finished yet. |
| The answer is lost | The move stays on the board as `undelivered`. The same move is sent again until the log answers. |
| The page reloads offline | The saved move is back on the board and is still waiting. |
| Another device took the turn | The board shows the winning move. The losing move is returned in `outcomes`, with the move that beat it. |
| The game refuses the move | The board returns to the confirmed state. The move is returned with the reason. |

The [lab](../sync/lab/lab.html) shows these cases on two simulated devices. Build it into one page that works without a server:

```sh
node sync/lab/build.mjs sync-lab.html
```

## Quickstart

[`sync/sync.mjs`](../sync/sync.mjs) has no dependencies. It is not on npm. Copy it and [`sync/sync.d.mts`](../sync/sync.d.mts) into your project, or run this file from the root of this repository. It needs Node 22 or later.

```js
// quickstart.mjs
import { createAuthority, createReplica } from "./sync/sync.mjs"

// Players take turns adding 1 or 2.
const rules = {
  initial: { total: 0, next: 0 },
  step(state, seat, data) {
    if (seat !== state.next) return { ok: false, reason: "It is not your turn." }
    if (data !== 1 && data !== 2) return { ok: false, reason: "Add 1 or 2." }
    return { ok: true, state: { total: state.total + data, next: 1 - seat } }
  }
}

const match = createAuthority({ rules })

// Two devices for the same player. Each has its own connection.
function device() {
  const link = { up: true }
  const request = async (answer) => {
    if (!link.up) throw new Error("No connection.")
    return answer()
  }
  const replica = createReplica({
    rules,
    seat: 0,
    transport: {
      pull: () => request(() => match.pull()),
      push: (move) => request(() => match.push(move))
    }
  })
  return { link, replica }
}

const phone = device()
const laptop = device()
await Promise.all([phone.replica.start(), laptop.replica.start()])

phone.link.up = false
phone.replica.play(1)
console.log("Phone shows", phone.replica.view().state.total)

laptop.replica.play(2)
await laptop.replica.sync()
console.log("Laptop confirmed", laptop.replica.view().confirmed.total)

phone.link.up = true
await phone.replica.sync()
const { state, outcomes } = phone.replica.view()
console.log("Phone shows", state.total)
console.log(`Your ${outcomes[0].move.data} lost to ${outcomes[0].winner.data}: ${outcomes[0].kind}`)

phone.replica.close()
laptop.replica.close()
```

```sh
node quickstart.mjs
```

```text
Phone shows 1
Laptop confirmed 2
Phone shows 2
Your 1 lost to 2: conflict
```

## Connect it to a server

The server appends each accepted move to a log. `store` is your database. `store.append` must reject when the turn already exists, for example with a primary key on match and turn. `seatOf` returns the seat that the request's credentials own. It must throw when a session has expired, because the player can sign in again and the move is still good.

```js
// http.mjs
import { createAuthority } from "./sync/sync.mjs"

export function matchHandler({ rules, store, seatOf }) {
  return async (request) => {
    const authority = createAuthority({ rules, log: await store.read() })
    if (request.method === "GET") return Response.json(authority.pull())
    const move = await request.json()
    if (move?.seat !== await seatOf(request)) {
      return Response.json({ status: "refused", reason: "You do not hold this seat." })
    }
    const answer = authority.push(move)
    if (answer.status === "appended") await store.append(authority.pull().at(-1))
    return Response.json(answer)
  }
}

export function httpTransport(url, token) {
  const ask = async (init) => {
    const response = await fetch(url, { ...init, headers: { authorization: token } })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json()
  }
  return { pull: () => ask(), push: (move) => ask({ method: "POST", body: JSON.stringify(move) }) }
}
```

In the browser, give the replica storage and tell it when the connection returns:

```js
// match.mjs
import { createReplica } from "./sync/sync.mjs"
import { httpTransport } from "./http.mjs"

export function openMatch({ rules, matchId, seat, token, draw }) {
  const key = `sync:${matchId}:${seat}`
  const replica = createReplica({
    rules,
    seat,
    transport: httpTransport(`/matches/${matchId}`, token),
    storage: {
      read: () => localStorage.getItem(key),
      write: (text) => localStorage.setItem(key, text)
    }
  })
  replica.subscribe(draw)
  draw(replica.view())
  addEventListener("online", replica.sync)
  void replica.start()
  return replica
}
```

Three rules keep this correct:

- **Check the seat on the server.** The replica sends its seat number. It does not prove who is playing.
- **Reject when you do not know.** A timeout, a 500 or a rate limit must reject. The replica then sends the same move again. Return `refused` only when the answer is final.
- **Save before you answer.** A move that was confirmed and then lost leaves every player ahead of the server.

## How a move is decided

Each move names its turn: its position in the log. The log alone decides.

```text
play()     saved      sent                       log at that turn
  |          |          |                                |
  v          v          v                                v
board  -> storage -> authority -- no answer --> empty           send the same bytes again
changes                                         the same move   confirmed
                                                another move    conflict: return the move
```

A failed request decides nothing, because the server may have accepted the move before the connection dropped. The replica never sends two different moves for one turn. If an earlier move loses, later moves made on top of it are returned as `dropped` and are not played, because the player chose them for a board that never existed.

| `outcomes[].kind` | Meaning |
| --- | --- |
| `conflict` | Another move holds the turn. `winner` is that move. |
| `refused` | The rules or the server said no. `reason` says why. |
| `declined` | The player did not sign the move, or you called `cancel()`. It never left the device. |
| `dropped` | It followed a move that was not accepted, or another tab had already played. |

Outcomes are saved with the match and stay until you call `dismiss()`. Tabs that share a storage key also share waiting moves and outcomes. `dismiss()` clears only what this page has shown.

| `link` | Meaning |
| --- | --- |
| `connecting` | The first read has not finished. |
| `online` | The last read succeeded. |
| `offline` | The last read failed. The replica retries with a growing delay, up to `maxDelay`. |
| `behind` | The server returned fewer turns than this device has confirmed. The copy is old, or the server lost its log. |

`broken` holds a message when a confirmed turn changed or the log breaks the rules. The replica stops and keeps the last state it checked. To start over, close it and remove its storage key.

## Options

| Option | Use |
| --- | --- |
| `sign(move, state)` | Ask the wallet for a signature. It runs once per move, including after a reload. The result is sent as `move.proof`, and the server must verify it. |
| `rebase(data, context)` | Called when another move took the turn. Return `true` to play the same data on the next turn. Use it only when order does not matter, such as adding a sticker. It cannot be combined with `sign`. The move gets a new ID, its first ID followed by the new turn: `id#7`. |
| `storage` | Synchronous `read` and `write`. Use one key per match and seat. Tabs that share the key share the waiting move. Without storage, a reload forgets it and `durable` is `false`. |
| `cancel()` | A method. Takes back the move that waits for a signature, for a wallet that never answers. A signature that arrives later is not used. |
| `receive(log)` | A method. Hand over a log that arrived over a WebSocket instead of waiting for the next read. |

[`sync.d.mts`](../sync/sync.d.mts) documents every option and type. [`sync/wasm.mjs`](../sync/wasm.mjs) turns a compiled arcade game into `rules`.

## In Base Arcade

Paid tables use the same rule through `fateOf`. The browser saves a signed move before it reaches the hub. Every table sends it again by itself while its page is open, including after a reload. The wallet does not ask twice, and the page refuses a different move for a turn that is already signed. At an authored table the board also shows the move while the wallet is still asking. If you decline, or press **Take back the move**, the move leaves the board. A signature that arrives after you take it back is not used. A player who signed two moves for one turn would leave the hub to choose between them.

What the page does with each answer:

| Answer to a sent move | Result |
| --- | --- |
| `200` with `status` `appended` or `duplicate` | The move is recorded. |
| `409` | The page reads the log. If another move holds the turn, yours is dropped and the page says which move won. |
| `400`, `413` or `422` with the hub's code `event`, `too-large` or `move` | The move is dropped and the page says that the hub refused it. |
| Anything else, such as a timeout, a `5xx` or a page from a proxy | Nothing is decided. The page sends the same bytes again. |

If the hub returns an older log than the browser has seen, the board and the saved move stay, and the page asks for no new signature until the hub catches up. If the browser cannot save a signed move, for example because its storage is full, the page tells the player to keep it open.

## Limits

- It is for turn-based games. Each read returns the whole log, and the default read interval is one second. For action games with prediction at every tick, use a rollback engine.
- One server orders each match. There is no peer-to-peer mode.
- `rules.step` must be deterministic. Do not read the clock or use randomness in it.
- A server that can see a hidden hand must not send it. The log is visible to every player.

## Tests

```sh
node --test test/sync.test.mjs test/sync-docs.test.mjs
SYNC_RUNS=500 SYNC_SEED=1 node --test test/sync-simulation.test.mjs
```

[`test/sync-simulation.test.mjs`](../test/sync-simulation.test.mjs) runs matches on a simulated network with lost, late and repeated answers, old reads, several tabs, and crashes. After each match it checks that every device shows the same board, that every move ended in the log or in `outcomes`, and that no device sent two moves for one turn. It also explores every order of events for a short match. A failure prints its seed.
[`test/multiplayer.test.mjs`](../test/multiplayer.test.mjs) interrupts signed moves in a real match on a local chain.
