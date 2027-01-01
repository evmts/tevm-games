"""The three storyboards. Captions are the narration; drawings read data/*.json and never retype results."""
import datetime as dt
import json
import pathlib
from engine import BG, GOOD, INK, LINE, MUTED, PANEL, SEAT0, SEAT1, Scene, mix, width
from excerpts import lines

DATA = pathlib.Path(__file__).parent / "data"
FACTS = json.loads((DATA / "facts.json").read_text())
PLAY = json.loads((DATA / "play.json").read_text())
SIGNED = json.loads((DATA / "signed-move.json").read_text())
SHA = FACTS["base"][:7]
SEATS = [SEAT0, SEAT1]


# ---------------------------------------------------------------- shared pieces
def counters(c, left, x=92, y=190, gone=None, k=1.0, gap=91, r=33):
    """Thirteen counters; `gone` = (how many are leaving, seat colour, progress)."""
    for i in range(13):
        cx = x + i * gap
        if i < left:
            c.disc(cx, y, r, INK, k)
        elif gone and i < left + gone[0]:
            c.disc(cx, y - 26 * gone[2], r, mix(gone[1], BG, gone[2]), k)
            c.disc(cx, y, r, BG, gone[2], ring=LINE)
        else:
            c.disc(cx, y, r, BG, k, ring=LINE)


def state_bytes(c, x, y, state, a=1.0, size=44):
    """0xRRSS with its two bytes labelled."""
    c.box(x, y, 250, 116, a=a)
    c.text(x + 24, y + 20, "0x", size, MUTED, "mono", a, under=PANEL)
    c.text(x + 24 + width("0x", "mono", size), y + 20, state[2:4], size, INK, "head", a, under=PANEL)
    c.text(x + 142, y + 20, state[4:6], size, INK, "head", a, under=PANEL)
    c.text(x + 76, y + 82, "left", 18, MUTED, a=a, under=PANEL)
    c.text(x + 142, y + 82, "next seat", 18, MUTED, a=a, under=PANEL)


def node(c, x, y, w, title, sub, a=1.0, edge=None):
    c.box(x, y, w, 84, a=a, edge=edge)
    c.text(x + 18, y + 14, title, 23, INK, "bold", a, under=PANEL)
    c.text(x + 18, y + 48, sub, 18, MUTED, "mono", a, under=PANEL)


def short(h):
    return h[:10] + "…" + h[-4:]


# ---------------------------------------------------------------- 1. state
def s_open(c, k):
    c.text(56, 150, "20", 150, INK, "head", k(0))
    c.text(270, 190, "utilities for Base, an", 34, INK, a=k(0))
    c.text(270, 234, "Ethereum layer 2 network", 34, INK, a=k(0))
    c.text(56, 340, "2", 150, INK, "head", k(0, .5))
    c.text(270, 380, "games: Lines and Takeaway,", 34, INK, a=k(0, .5))
    c.text(270, 424, "with rules written in Zig", 34, INK, a=k(0, .5))
    for i, (big, small) in enumerate([("Web", "games.tevm.sh"), ("Mac", "Apple silicon app, v0.1.0"), ("Agents", "through an MCP server")]):
        y = 160 + i * 124
        c.box(800, y, 424, 100, a=k(1, i * .25))
        c.text(824, y + 16, big, 28, INK, "bold", k(1, i * .25), under=PANEL)
        c.text(824, y + 56, small, 22, MUTED, a=k(1, i * .25), under=PANEL)


def s_flows(c, k):
    rows = [("Look up", "Explorer, tokens, names, gas, portfolio", "Reads Base; needs a connection"),
            ("Pay", "Send, receive, request USDC by QR", "Your wallet confirms each transaction"),
            ("Play", "Practice on one device", "Works offline once the web app is cached"),
            ("Build", "Compile a Zig game, call games/create", "The module's hash becomes the game's ID")]
    for i, (a, b, n) in enumerate(rows):
        v, y = k(0 if i < 2 else 1, (i % 2) * .5), 130 + i * 108
        c.box(56, y, 1168, 92, a=v)
        c.text(84, y + 28, a, 30, INK, "bold", v, under=PANEL)
        c.text(270, y + 14, b, 25, INK, a=v, under=PANEL)
        c.text(270, y + 50, n, 21, MUTED, a=v, under=PANEL)


def day(s):
    return dt.date.fromisoformat(s)


def s_dates(c, k):
    x0, x1, a, b = 110, 1160, day("2026-11-27"), day("2026-12-26")

    def px(d):
        return x0 + (x1 - x0) * (day(d) - a).days / (b - a).days
    c.line(x0, 350, x0 + (x1 - x0) * k(0, 0, 1.5), 350, MUTED, 2)
    items = [("2026-11-30", 0, 170, "30 Nov", ["Commit tagged v0.1.0", "One proof accepted by Base's", "public verifier (project report)"], 0),
             ("2026-12-11", 1, 400, "11 Dec", ["@tevm/voltaire 0.7.0", "on npm"], 0),
             ("2026-12-18", 1, 170, "18 Dec", ["@tevm/effect 2.0.1 on npm;", "main adopts it", "25 minutes later"], 0),
             ("2026-12-25", 1, 400, "25 Dec", ["This snapshot"], -60)]
    for i, (d, cue, y, label, body, dx) in enumerate(items):
        v, x = k(cue, .4 * i), px(d)
        c.line(x, 350, x, y + 120 if y < 350 else y - 8, LINE, 1, v)
        c.disc(x, 350, 8, SEAT0, v, ring=BG)
        c.text(x - 12 + dx, y, label, 26, INK, "bold", v)
        for j, line in enumerate(body):
            c.text(x - 12 + dx, y + 36 + j * 27, line, 21, MUTED, a=v)


def s_growth(c, k):
    c.text(56, 118, "Net new files by folder, v0.1.0 (30 Nov) to main (18 Dec)", 23, MUTED)
    peak = 74
    for i, (name, n) in enumerate(FACTS["net_new_files"]):
        y, v = 166 + i * 46, k(0, i * .12, 1)
        c.text(236, y + 1, name, 21, INK, anchor="ra")
        w = 560 * n / peak * v
        c.bar(252, y, w, 24, SEAT1)
        c.text(252 + w + 12, y, str(n), 21, INK, "bold", v)
    c.line(252, 158, 252, 430, MUTED, 1)
    c.text(960, 170, f"{FACTS['files']['v0.1.0']} to {FACTS['files']['main']}", 44, INK, "head", k(0, .6))
    c.text(960, 228, "files in the repository", 22, MUTED, a=k(0, .6))
    c.para(960, 300, "verify/ holds machine-checked proofs. It did not exist at v0.1.0.", 23, 264, INK, a=k(1))
    c.text(56, 478, "Counts files, not lines or effort.", 20, MUTED, a=k(1))


def s_checks(c, k):
    tiles = [("85", "Lean theorems", "Counted in source", 0), ("99 / 99", "audited code scopes", "Rerun here: 0 drift", 0),
             ("52", "Node tests passing", "Project report; 7 skipped", 1), ("87", "contract tests passing", "Project report", 1)]
    for i, (n, what, how, cue) in enumerate(tiles):
        x, y, v = 56 + (i % 2) * 594, 134 + (i // 2) * 212, k(cue, (i % 2) * .4)
        c.box(x, y, 574, 192, a=v)
        c.text(x + 30, y + 22, n, 62, INK, "head", v, under=PANEL)
        c.text(x + 30, y + 104, what, 27, INK, a=v, under=PANEL)
        c.text(x + 30, y + 144, how, 21, MUTED, a=v, under=PANEL)


def s_unknown(c, k):
    rows = [("Players, matches, visits", "No public figure found"), ("GitHub stars, forks, issues", "Not readable from this sandbox"),
            ("Mac app downloads", "Not readable from this sandbox"), ("npm downloads", "None possible: the app is not on npm")]
    for i, (a, b) in enumerate(rows):
        y, v = 140 + i * 66, k(0, i * .35)
        c.text(56, y, a, 27, INK, "bold", v)
        c.text(520, y, b, 27, MUTED, a=v)
        c.line(56, y + 48, 1224, y + 48, LINE, 1, v)
    c.box(56, 426, 1168, 124, a=k(1))
    c.text(84, 444, "Paid tables", 28, INK, "bold", k(1), under=PANEL)
    c.text(84, 484, "The README says production offers free practice until the operator", 23, MUTED, a=k(1), under=PANEL)
    c.text(84, 514, "funds the hub and sets a verified payout address.", 23, MUTED, a=k(1), under=PANEL)


def s_field(c, k):
    c.text(56, 116, "First npm publish to latest stable release (our selection, not a ranking)", 23, MUTED)
    x0, x1 = 290, 1130
    a, b = day("2015-01-01"), day("2027-01-01")

    def px(d):
        return x0 + (x1 - x0) * (day(d) - a).days / (b - a).days
    for year in range(2015, 2028, 2):
        x = px(f"{year}-01-01")
        c.line(x, 164, x, 476, LINE)
        c.text(x, 484, str(year), 19, MUTED, anchor="ma")
    rows = [(p["name"], p["first"], p["latest"]) for p in FACTS["npm"]]
    for i, (name, first, last) in enumerate(rows + [("Tevm Games", "2026-11-30", None)]):
        y, v = 190 + i * 60, k(0 if i < 4 else 1, (i % 4) * .3, 1)
        c.text(270, y - 13, name, 22, INK, "bold" if last is None else "sans", v, anchor="ra")
        if last is None:
            c.disc(px(first), y, 9, SEAT0, v, ring=BG)
            c.text(px(first) - 18, y - 12, "Git tag v0.1.0, Nov 2026", 20, INK, a=v, anchor="ra")
        else:
            end = px(first) + (px(last) - px(first)) * v
            c.line(px(first), y, end, y, SEAT1, 4)
            c.disc(px(first), y, 6, SEAT1, v, ring=BG)
            c.disc(end, y, 8, SEAT1, v, ring=BG)
            c.text(px(last), y - 34, day(last).strftime("%b %Y"), 18, MUTED, a=k(0, .9 + i * .3), anchor="ma")
    c.text(56, 530, "The four libraries help you build a game. Tevm Games is a playable arcade with its own game format.", 21, MUTED, a=k(1))


def s_watch(c, k):
    rows = ["A published count of matches or players", "A live paid lobby with a funded hub", "A third game made by someone else"]
    for i, r in enumerate(rows):
        v, y = k(0, i * .7), 160 + i * 116
        c.text(56, y, str(i + 1), 60, SEAT0, "head", v)
        c.text(130, y + 18, r, 36, INK, "bold", v)


GH = "github.com/evmts/tevm-games"
STATE = [
    Scene("Base Arcade, December 2026", f"README.md and docs/arcade.md at {SHA}, read 25 Dec 2026",
          ["Tevm Games appears to its users as Base Arcade: twenty Base utilities and two small games.",
           "You can use it on the web, as a Mac app, or through an agent."], s_open),
    Scene("What people can do with it", f"README.md, docs/arcade.md, docs/command-k.md at {SHA}",
          ["The utilities look up chain data and prepare payments that your own wallet confirms.",
           "The games run locally for practice, and anyone can add a game by compiling one."], s_flows),
    Scene("From release to latest change", f"archive dates for v0.1.0 and {SHA}; npm registry; contracts/proof-test/sp1/README.md",
          ["Version 0.1.0 dates from 30 November 2026, when the project also reports a proof check on Base.",
           "Main last changed on 18 December, moving to a newly published Tevm package."], s_dates),
    Scene("Growth went into verification", f"file counts from the v0.1.0 and {SHA} source archives",
          ["The repository grew from 248 files to 374, and most of the new files are proofs and tests.",
           "The largest addition is a verification folder that was absent from the release."], s_growth),
    Scene("What has been checked", f"verify/lean, scripts/check-memory-audit.py, README.md at {SHA}",
          ["We counted 85 theorems in the source and reran the memory audit, which reported no drift.",
           "The project reports 52 Node and 87 contract tests passing. We did not rerun those suites in full."], s_checks),
    Scene("Adoption: no figures to cite", f"README.md at {SHA}; registry.npmjs.org (tevm-games: not found), 25 Dec 2026",
          ["We found no usage figures. GitHub counts could not be read here, so they stay blank.",
           "Paid play is not open either: the README says it waits for a funded operator."], s_unknown),
    Scene("Who else works nearby", "registry.npmjs.org publish dates, read 25 Dec 2026",
          ["Colyseus, boardgame.io, MUD and Dojo are established tools for multiplayer or on-chain games.",
           "Tevm Games is weeks old, and it ships finished games as well as a format for new ones."], s_field),
    Scene("What would show real use", "our reading of the gaps above",
          ["Watch for match counts, a live paid lobby, and a game from an outside author."], s_watch),
]


# ---------------------------------------------------------------- 2. product
def p_goal(c, k):
    counters(c, 13, k=k(0))
    c.text(56, 270, "Take 1, 2 or 3 counters in turn.", 38, INK, "bold", k(0, .5))
    c.text(56, 322, "Whoever takes the last one wins.", 38, INK, "bold", k(0, .9))
    for i, (h, b) in enumerate([("You need", "Node 22 and the source"), ("You give", "five moves: 3, 3, 3, 3, 1"), ("You get", "the winner, step by step")]):
        x, v = 56 + i * 396, k(1, i * .4)
        c.box(x, 420, 376, 116, a=v)
        c.text(x + 24, 438, h, 21, MUTED, a=v, under=PANEL)
        c.text(x + 24, 474, b, 25, INK, "bold", v, under=PANEL)


def p_run(c, k):
    c.code(56, 134, ["$ cd tevm-games", "$ node experiments/videos/tevm-games/examples/play.mjs"], 25, k(0), w=1168)
    c.text(56, 300, "The script loads two files already in the repository", 26, INK, "bold", k(1))
    for i, (f, b) in enumerate([("runtime/wasmi.wasm", "The interpreter that the browser, server and agent share"),
                                ("generated/games.json", f"The compiled rules. Takeaway is {PLAY['moduleBytes']:,} bytes")]):
        y, v = 350 + i * 100, k(1, .3 + i * .4)
        c.box(56, y, 1168, 84, a=v)
        c.text(80, y + 26, f, 25, INK, "mono", v, under=PANEL)
        c.text(450, y + 27, b, 24, MUTED, a=v, under=PANEL)


def p_state(c, k):
    counters(c, 13)
    state_bytes(c, 56, 290, PLAY["initial"], k(0))
    c.arrow(330, 330, 400, 330, k(1))
    c.text(420, 312, "0d is hexadecimal for 13 counters", 30, INK, a=k(1))
    c.text(420, 362, "00 means seat 0 moves next", 30, INK, a=k(1, .7))
    c.text(56, 470, "Seat 0", 24, INK, "bold", k(1, 1.2))
    c.disc(152, 485, 11, SEAT0, k(1, 1.2))
    c.text(220, 470, "Seat 1", 24, INK, "bold", k(1, 1.2))
    c.disc(316, 485, 11, SEAT1, k(1, 1.2))


def p_refuse(c, k):
    counters(c, 13)
    labels = ["Seat 0 tries to take 4", "Seat 1 tries to go first"]
    for i, r in enumerate(PLAY["refused"]):
        y, v = 270 + i * 92, k(0, i * 1.2)
        c.box(56, y, 1168, 76, a=v)
        c.disc(90, y + 38, 11, SEATS[r["seat"]], v)
        c.text(120, y + 22, labels[i], 27, INK, a=v, under=PANEL)
        c.mark(850, y + 38, False, k(0, .5 + i * 1.2))
        c.text(880, y + 22, r["reason"], 27, INK, "mono", k(0, .5 + i * 1.2), under=PANEL)
    c.text(56, 484, f"State is still {PLAY['initial']}, so the game can carry on.", 28, INK, "bold", k(1))


def play_table(c, k_of):
    for i, m in enumerate(PLAY["moves"]):
        y, v = 268 + i * 58, k_of(i)
        c.line(56, y + 48, 1224, y + 48, LINE, 1, v)
        c.disc(74, y + 20, 11, SEATS[m["seat"]], v)
        c.text(104, y + 4, f"Seat {m['seat']} takes {m['take']}", 27, INK, a=v)
        c.text(470, y + 4, m["state"], 27, INK, "mono", v)
        c.text(700, y + 4, f"{m['left']} left", 27, INK, a=v)
        c.text(900, y + 4, "running" if m["result"] == 0 else "result 1", 27, MUTED if m["result"] == 0 else INK,
               "sans" if m["result"] == 0 else "bold", v)


def p_moves(c, k):
    # Moves 1-2 on cue 0, 3-4 on cue 1, the last on cue 2.
    timing = [(0, .5), (0, 2.2), (1, .4), (1, 2.0), (2, .5)]
    steps = [k(cue, late, .8) for cue, late in timing]
    current = sum(1 for s in steps if s > 0)
    if not current:
        counters(c, 13)
    else:
        m = PLAY["moves"][current - 1]
        counters(c, m["left"], gone=(m["take"], SEATS[m["seat"]], steps[current - 1]))
    play_table(c, lambda i: steps[i])


def p_win(c, k):
    counters(c, 0)
    state_bytes(c, 56, 270, PLAY["moves"][-1]["state"], k(0))
    c.text(350, 286, "Nothing left, and seat 1 would be next.", 30, INK, a=k(0, .4))
    c.text(350, 332, "So seat 0 took the last counter and wins.", 30, INK, "bold", k(0, .9))
    checks = ["Both illegal moves were refused", "Final state is 0x0001", "Result code is 1, and the script prints PASS"]
    for i, t in enumerate(checks):
        v = k(1, i * .6)
        c.mark(72, 440 + i * 44, True, v)
        c.text(100, 426 + i * 44, t, 26, INK, a=v)


def p_browser(c, k):
    c.text(56, 122, "In the browser", 28, INK, "bold", k(0))
    c.code(56, 166, ["/play takeaway", "/move 2"], 25, k(0), w=520)
    c.para(616, 176, "Press Command-K or Ctrl-K, then type these. Practice runs on your device.", 25, 600, MUTED, a=k(0, .3))
    c.text(56, 330, "In your own version", 28, INK, "bold", k(1))
    c.code(56, 374, lines("pile"), 23, k(1), lit=(1,), w=800)
    c.text(56, 504, "Changed rules compile to a new module, and its hash is a new game ID.", 25, MUTED, a=k(1, .6))


ME = "examples/play.mjs in this bundle"
PRODUCT = [
    Scene("Play Takeaway in five moves", f"games/takeaway.zig and test/games.test.mjs at {SHA}",
          ["Takeaway starts with thirteen counters. Take up to three at a time, and the last take wins.",
           "We will play a full game using the project's own test example."], p_goal),
    Scene("Run one command", f"{ME}, written for this video; it uses runtime/host.mjs",
          ["From the source folder, run this small script. It needs Node 22 and no installation.",
           "It feeds the compiled Takeaway rules to the same interpreter that the web app uses."], p_run),
    Scene("Read the starting state", f"output of {ME}, 25 Dec 2026; games/takeaway.zig",
          ["The rules answer with two bytes: the whole state of the game.",
           "The first byte is the number of counters left. The second says whose turn it is."], p_state),
    Scene("Try to break the rules", f"output of {ME}, 25 Dec 2026",
          ["First, two illegal moves. Taking four is refused, and so is playing out of turn.",
           "A refused move changes nothing."], p_refuse),
    Scene("Play it out", f"output of {ME}, 25 Dec 2026",
          ["Now the real game. Each side takes three, which leaves ten and then seven.",
           "Two more threes bring the pile to four, and then to one.",
           "Seat 0 takes the last counter, and the result changes from running to 1."], p_moves),
    Scene("Check that it worked", f"output of {ME}, 25 Dec 2026; test/games.test.mjs",
          ["The final state is zero left with seat 1 to move, which means seat 0 has won.",
           "Three things confirm it: the refusals, the final state, and the result code."], p_win),
    Scene("Where to go next", f"docs/command-k.md, games/takeaway.zig, README.md at {SHA}",
          ["In the arcade itself, the same game opens from the command palette.",
           "To make a variant, change the opening pile and compile it with Zig 0.16.0."], p_browser),
]


# ---------------------------------------------------------------- 3. engineering
MAP = [("Player's browser", "client.vibe", 56, 150), ("Wallet", "EIP-712 signature", 474, 150), ("Relay", "relay.vibe", 892, 150),
       ("Event store", "store.vibe", 892, 390), ("Opponent's browser", "client.vibe", 56, 390)]


def e_map(c, k):
    for i, (t, s, x, y) in enumerate(MAP):
        node(c, x, y, 332, t, s, k(0 if i < 3 else 1, (i % 3) * .5))
    c.arrow(392, 192, 470, 192, k(0, .5))
    c.arrow(810, 192, 888, 192, k(0, 1.0))
    c.arrow(1058, 238, 1058, 386, k(1, 0))
    c.arrow(888, 432, 392, 432, k(1, .6))
    c.text(1040, 300, "append", 20, MUTED, a=k(1), anchor="ra")
    c.text(640, 400, "GET the signed moves", 20, MUTED, a=k(1, .6), anchor="ma")
    c.box(474, 258, 332, 116, a=k(1, 1.2), edge=SEAT0)
    c.text(640, 274, "Zig rules in wasmi", 25, INK, "bold", k(1, 1.2), anchor="ma", under=PANEL)
    c.text(640, 312, "run by both browsers", 20, MUTED, a=k(1, 1.2), anchor="ma", under=PANEL)
    c.text(640, 338, "and by the relay", 20, MUTED, a=k(1, 1.2), anchor="ma", under=PANEL)


def e_propose(c, k):
    c.code(56, 124, lines("propose"), 20, k(0), lit=(0,) if k(1) < .3 else (2, 3), w=1168)
    m = SIGNED["move"]
    rows = [("before", SIGNED["before"]["state"], "13 left, seat 0 next"), ("data", m["data"], "take 3"),
            ("after", SIGNED["after"]["state"], "10 left, seat 1 next"), ("stateHash", short(m["stateHash"]), "Keccak-256 of the new state")]
    for i, (a, b, n) in enumerate(rows):
        y, v = 344 + i * 54, k(0 if i < 3 else 1, .5 + i * .4 if i < 3 else .5)
        c.text(56, y, a, 24, MUTED, "mono", v)
        c.text(270, y, b, 26, INK, "mono", v)
        c.text(620, y, n, 24, MUTED, a=v)


def e_sandbox(c, k):
    for i, (x, y, w, h, t, s) in enumerate([(56, 126, 560, 428, "JavaScript host", "runtime/host.mjs"),
                                            (86, 216, 500, 308, "wasmi interpreter", "runtime/wasmi.wasm"),
                                            (116, 306, 440, 188, "Game rules", "takeaway, from Zig")]):
        v = k(0, i * .5)
        fill = [PANEL, "#262e3a", "#323c4b"][i]
        c.box(x, y, w, h, fill, v)
        c.text(x + 24, y + 16, t, 26, INK, "bold", v, under=fill)
        c.text(x + 24, y + 50, s, 19, MUTED, "mono", v, under=fill)
    c.text(140, 404, "New instance for every call", 22, INK, a=k(0, 1.6), under="#323c4b")
    c.text(140, 438, "No imports, clock or network", 22, INK, a=k(0, 1.6), under="#323c4b")
    c.code(656, 126, lines("fuel"), 20, k(1), lit=(1, 2), w=568)
    for i, (n, t) in enumerate([("1,000,000", "fuel units per run"), ("128 KiB", "memory, fixed"), ("4,096", "bytes of state at most")]):
        c.text(890, 338 + i * 66, n, 32, INK, "head", k(1, .4 + i * .3), anchor="ra")
        c.text(914, 344 + i * 66, t, 25, MUTED, a=k(1, .4 + i * .3))


def e_rule(c, k):
    c.code(56, 124, lines("rule"), 21, k(0), lit=(0, 1, 2, 3) if k(1) < .3 else (4, 5), w=1168)
    v = k(1)
    state_bytes(c, 56, 424, SIGNED["before"]["state"], v)
    c.arrow(330, 482, 560, 482, k(1, .4))
    c.text(445, 446, "seat 0 takes 3", 22, MUTED, a=k(1, .4), anchor="ma")
    state_bytes(c, 584, 424, SIGNED["after"]["state"], k(1, 1.0))
    c.text(870, 450, "0a is 10 in hex", 24, MUTED, a=k(1, 1.2))
    c.text(870, 484, "01 is seat 1", 24, MUTED, a=k(1, 1.2))


def e_sign(c, k):
    m = SIGNED["move"]
    rows = [("openingHash", short(SIGNED["before"]["head"]), "the Base opening (test value)"), ("turn", str(m["turn"]), "one more than the last"),
            ("previous", short(m["previous"]), "the head being extended"), ("seat", str(m["seat"]), "whose key must sign"),
            ("data", m["data"], "the move"), ("stateHash", short(m["stateHash"]), "the claimed new state"), ("result", str(m["result"]), "still running")]
    c.box(56, 122, 1168, 340, a=k(0))
    for i, (a, b, n) in enumerate(rows):
        y, v = 138 + i * 45, k(0, .2 + i * .15)
        hot = a == "previous" and k(1) > .3
        c.text(84, y, a, 23, INK if hot else MUTED, "mono", v, under=PANEL)
        c.text(330, y, b, 23, INK, "mono", v, under=PANEL)
        c.text(660, y, n, 23, INK if hot else MUTED, a=v, under=PANEL)
    a, b = short(SIGNED["before"]["head"]), short(SIGNED["after"]["head"])
    c.text(56, 484, "head 0", 20, MUTED, a=k(1))
    c.text(56, 512, a, 25, INK, "mono", k(1))
    c.arrow(330, 527, 600, 527, k(1, .5))
    c.text(465, 494, "hash of signed move", 20, MUTED, a=k(1, .5), anchor="ma")
    c.text(624, 484, "head 1", 20, MUTED, a=k(1, 1.0))
    c.text(624, 512, b, 25, INK, "mono", k(1, 1.0))


def e_accept(c, k):
    c.code(56, 124, lines("accept"), 19, k(0), lit=(0, 1, 2) if k(1) < .3 else (3, 4, 5, 6), w=1168)
    for i, r in enumerate(SIGNED["refused"]):
        y, v = 388 + i * 56, k(2, i * .5)
        c.mark(72, y + 14, False, v)
        c.text(100, y, r["label"], 24, INK, "bold", v)
        c.text(350, y, r["reason"], 22, MUTED, "mono", v)


def e_store(c, k):
    c.code(56, 122, lines("append"), 19, k(0), lit=(2, 3, 4) if k(1) < .3 else (5,), w=1168)
    what = ["The move extends the head", "The same move sent again", "A different move for turn 1"]
    for i, r in enumerate(SIGNED["stored"]):
        x, v = 56 + i * 396, k(1, i * .5)
        c.box(x, 390, 376, 140, a=v)
        c.text(x + 24, 412, what[i], 23, MUTED, a=v, under=PANEL)
        c.text(x + 24, 458, r, 36, INK, "head", v, under=PANEL)


def e_cost(c, k):
    c.text(56, 116, "Median time in microseconds, 40 samples each", 23, MUTED)
    c.box(850, 110, 20, 20, SEAT0, r=4)
    c.text(880, 107, "wasmi (shipped)", 21)
    c.box(1066, 110, 20, 20, SEAT1, r=4)
    c.text(1096, 107, "V8 (baseline)", 21)
    x0, scale = 290, 760 / 600
    for v in range(0, 601, 200):
        c.line(x0 + v * scale, 156, x0 + v * scale, 500, LINE)
        c.text(x0 + v * scale, 508, str(v), 19, MUTED, anchor="ma")
    for i, (name, a, b) in enumerate(FACTS["bench_us"]):
        y = 168 + i * 84
        c.text(270, y + 12, name, 22, INK, anchor="ra")
        for j, (n, color) in enumerate([(a, SEAT0), (b, SEAT1)]):
            v = k(0, .15 * i, 1)
            c.bar(x0, y + j * 26, n * scale * v, 24, color)
            c.text(x0 + n * scale * v + 10, y + j * 26 + 1, f"{n:.0f}", 19, INK, a=v)
    c.text(56, 542, "One run by the project in a 4-vCPU Linux container. Times on your machine will differ.", 20, MUTED, a=k(1))


def e_end(c, k):
    c.text(56, 124, "Run for this video", 28, INK, "bold", k(0))
    c.text(660, 124, "Read in source only", 28, INK, "bold", k(1))
    for i, t in enumerate(["Zig rules in wasmi", "Signing and all three refusals", "Hash chain", "SQLite event store"]):
        c.mark(72, 200 + i * 56, True, k(0, i * .3))
        c.text(102, 185 + i * 56, t, 27, INK, a=k(0, i * .3))
    for i, t in enumerate(["HTTP relay and Durable Object", "Browser wallet prompt", "Base opening and settlement", "SP1 zero-knowledge proof"]):
        c.disc(674, 200 + i * 56, 5, MUTED, k(1, i * .3))
        c.text(702, 185 + i * 56, t, 27, INK, a=k(1, i * .3))
    c.text(56, 460, "Both players and the relay replay each move before accepting it.", 30, INK, "bold", k(1, 1.4))


OUT = "output of examples/signed-move.mjs, 25 Dec 2026"
ENGINEERING = [
    Scene("One move, checked three times", f"network/client.vibe, relay.vibe and store.vibe at {SHA}",
          ["Seat 0 takes three counters. The browser proposes the move, a wallet signs, and a relay receives it.",
           "The relay stores it for the opponent. All three run the same rules before they accept it."], e_map),
    Scene("The browser works out the move", f"channel/Channel.vibe, propose; {OUT}",
          ["Channel.propose runs the rules: thirteen becomes ten.",
           "It then hashes the new state, so the player signs an exact outcome."], e_propose),
    Scene("The rules run in a sealed box", "runtime/src/lib.rs and runtime/host.mjs",
          ["The game is WebAssembly. The wasmi interpreter starts a fresh instance per call.",
           "Fuel stops endless loops. Floating point is off, so every machine gets the same bytes."], e_sandbox),
    Scene("Zig decides", f"games/takeaway.zig, step; {OUT}",
          ["The step function checks turn and amount before it writes.",
           "Then it writes two bytes: the counters left, and the other seat."], e_rule),
    Scene("The signature binds the history", f"channel/Channel.vibe, moveMessage; {OUT}, public test keys",
          ["The signed message names the opening, turn, move and claimed new state.",
           "It also names the previous head, and its own hash becomes the next one."], e_sign),
    Scene("The receiver checks it all again", f"channel/Channel.vibe, accept; {OUT}",
          ["Channel.accept first checks the seat's signature.",
           "Then it replays the move and compares the state hash with its own.",
           "In our run, a stale head, the wrong key and a false state were each refused."], e_accept),
    Scene("One event per turn", f"network/store.vibe, APPEND; {OUT}",
          ["A single SQL insert adds the move only if it extends the current head.",
           "Resending the same move is harmless. A different move for that turn is a conflict."], e_store),
    Scene("What the interpreter costs", f"README.md benchmark table at {SHA}, reported by the project",
          ["The project reports about half a millisecond for a thirteen-move replay in wasmi.",
           "V8 was faster in all four, but wasmi gives every host the same interpreter."], e_cost),
    Scene("What this trace covered", "this bundle's README lists every command",
          ["We ran the rules, the signatures, the hash chain and the event store.",
           "The live relay, wallet and settlement were only read in source."], e_end),
]

VIDEOS = {"state": STATE, "product": PRODUCT, "engineering": ENGINEERING}
