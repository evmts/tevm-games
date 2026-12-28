# Free tables

A free table is a match between two people who share a link. It needs no account, wallet, payment or blockchain. Each device makes a signing key for the table, and every move is signed, so the finished match can be checked by anybody.

```text
  you                         table host                     friend
   | PUT  /api/tables/<id>        |                             |
   |----------------------------->|                             |
   |              /play/volley#/games/t/<id>, sent by you       |
   |- - - - - - - - - - - - - - - - - - - - - - - - - - - - - ->|
   |                              |   POST /api/tables/<id>/join |
   |                              |<----------------------------|
   | signed move                  |  GET ...?after=<rev> waits   |
   |----------------------------->|---------------------------->|
   |                              |                             |
   +---- both devices replay every move and check every signature ----+
```

## Volley

Volley is played on five rows and five columns. Four in a row wins, in any direction.

- The column you play is the row your opponent must play next.
- If that row is full, they may play anywhere.
- If the board fills without a line, the second player wins. Nothing draws.

The first player has a forced win under perfect play, found by an exhaustive search outside this repository. A rematch swaps the seats. Games with a "your move limits my reply" rule exist, among them Ultimate Tic-Tac-Toe and Kamisado. We searched for this row and column rule and did not find it published. That search was short and does not prove the rule is new.

## Invite somebody

Choose **Play a friend** on a game, or type `/invite volley` in Command-K. Send the link or let them scan the code.

- A chat shows "Play Volley with me" and a picture of the board. `/play/<game>` is the arcade's page with that title and preview ([`src/invite.ts`](../src/invite.ts)). The table ID is after the `#`, which browsers and chat previews do not send to a server.
- The first person to choose **Take your seat** plays. Everybody else with the link watches.
- Your seat belongs to the browser that opened the table. Clearing its site data gives up the seat, and there is no recovery.
- A table closes seven days after its last move. A saved match file and a replay link keep working.
- While you wait, the page title says when it is your move. There are no push notifications.
- **Send a reminder** appears while your friend is to move. It opens the share sheet, or copies a message, with the link to the table. Send it where you sent the invitation. The link opens their seat on the device they played on, in a rematch too.

## Dropped connections

The device saves a signed move before it sends it. If the answer is lost, the page reloads or the network is away, the same signed move is sent again, and the host stores it once. The device never signs a second move for the same turn while one is waiting.

The device keeps the last position it verified, so an open match is still readable offline. When it reconnects, it checks that the host has not changed a player, a move or the history. If the host has, the table stops with the reason.

## Check a match yourself

**Save match file** writes the rules module and every signed move to one JSON file. From a checkout of this repository:

```sh
node agent/replay.mjs volley-1a2b3c4d.json
```

Without a checkout, copy the command that a finished match prints under **Save match file**. It downloads the script from the page's own host, compares its SHA-256 with the one the page was built with, and stops if they differ. From a server started with `bun start` it looks like this:

```sh
curl -fsSO http://127.0.0.1:4376/downloads/replay.mjs && echo '<sha256> *replay.mjs' | shasum -a 256 -c - && node replay.mjs volley-1a2b3c4d.json
```

It prints the winner, the number of moves, the rules hash, both keys and the final position. It exits with 0 when the match replays, 1 when it does not and 2 for wrong usage. [`agent/replay.mjs`](../agent/replay.mjs) is one file that imports only Node. It has its own Keccak-256 and secp256k1 and runs the rules in V8, so it shares no code with the arcade.

A replay link (`#/games/r/...`) carries the moves in the link itself. The page replays it without asking the table host.

| The check shows | The check does not show |
| --- | --- |
| The two keys signed exactly these moves, in this order | Who held the keys |
| Every move was legal and the result follows from the rules in the file | When the match was played |
| No move was added, changed, removed from the middle or reordered | That later moves were not left off the end |

## Limits

- The table host sees both addresses, every move and the IP addresses of the requests. The link is the only secret: anybody who has it can watch, or take an empty seat.
- There is no clock. A player can stop answering, and nobody wins by timeout.
- One network can open 20 tables a minute. Cloudflare counts per location and approximately, and one IPv6 /64 counts as one network. Joining, moving and watching are never refused. People behind one shared address share the limit. A server started with `bun start` has no limit.
- Lines, Takeaway and Volley only. Games you [create](../README.md#create-a-game) cannot use free tables yet.

## What was measured

The tests assert the behavior. The figures are from the run on 28 December 2026, and the tests print them again on every run.

| Claim | Evidence |
| --- | --- |
| In Chromium, WebKit and Firefox, a guest with no history or wallet joins on a phone, plays offline, reloads, finishes, and a stranger replays the file. The phone is a phone-sized window, not a device | [`test/browser/guest.mjs`](../test/browser/guest.mjs) |
| A move is neither lost nor played twice across lost answers, outages, full storage, two tabs and host restarts | [`test/guest.test.mjs`](../test/guest.test.mjs), [`test/guest-store.test.mjs`](../test/guest-store.test.mjs) |
| The production Worker holds the table across a restart. The median time from signing to the opponent's screen was 73 ms with both players and the Worker on one machine, so it excludes the network | [`test/guest-worker.test.mjs`](../test/guest-worker.test.mjs) |
| One network is refused its 21st table in a minute, and its open tables keep working. The test counts exactly; Cloudflare counts approximately | [`test/guest-worker.test.mjs`](../test/guest-worker.test.mjs) |
| Changing any byte of a signature, a move, a seat or the rules hash fails both verifiers | [`test/guest.test.mjs`](../test/guest.test.mjs) |
| The Volley rules match a second model on 13,559,156 calls | [`test/zig/volley_model.zig`](../test/zig/volley_model.zig) |
| Volley never leaves a player without a move, and a move never completes the opponent's line | [`verify/smt`](../verify/smt) |
| Between equal players that look 0 to 5 moves ahead, the first player won 51.0% to 54.9% | Self-play outside the repository on 28 December 2026 |
