# Tevm Games videos

Three silent, captioned videos (1280x720, 24 fps) drawn with Pillow and encoded with ffmpeg.

| Video | Length | Story |
| --- | --- | --- |
| `state` | 79.9 s | What Base Arcade is, what changed since v0.1.0, and which adoption figures are missing |
| `product` | 69.6 s | A full game of Takeaway against the real rules, from one command |
| `engineering` | 88.2 s | One signed move through the rules, signature, relay check and event store |

Captions are drawn into the picture and saved as WebVTT in `captions/`. Both come from the same list in `scenes.py`, so a voiceover can use the VTT timings.

## Render

Needs Python 3.13, Pillow 13.0.0 (`requirements.txt`), and ffmpeg with libx264 (6.1.1 was used). It also needs the Liberation Sans and JetBrains Mono fonts under `/usr/share/fonts/truetype`. Set `VIDEO_FONT_ROOT` if yours are elsewhere. Run from this folder:

```sh
python3 render.py all                     # MP4s in out/, one encoder thread
python3 render.py state --stills /tmp/s   # last frame of each scene
python3 checks.py --videos out            # captions, layout, excerpts and MP4s
python3 checks.py --examples              # also reruns both examples
```

`examples/play.mjs` needs only Node 22. `examples/signed-move.mjs` needs the repository's npm packages. Run it from the repository root:

```sh
node experiments/videos/tevm-games/examples/play.mjs
node --import=vibelang/register experiments/videos/tevm-games/examples/signed-move.mjs
```

It signs with the public dummy keys 1 and 2 from `test/channel.test.mjs`. It never opens a network connection.

## Files

- `scenes.py`: storyboards, captions and drawings. `engine.py`: drawing kit and caption timing.
- `excerpts.py`: project code shown on screen. `checks.py` compares it with the source.
- `data/play.json`, `data/signed-move.json`: recorded example output. `data/facts.json`: cited figures.

## Sources

All read on 25 December 2026. Project files are from commit `d407bf0ca3fb42e7fea546048c9c5dd94cf33066`.

| Claim | Source |
| --- | --- |
| Utilities, games, workflows, paid play not yet offered | `README.md`, `docs/arcade.md`, `docs/command-k.md` |
| 248 files at v0.1.0 (commit dated 30 Nov 2026), 374 on main (18 Dec 2026) | Source archives of [v0.1.0](https://github.com/evmts/tevm-games/archive/refs/tags/v0.1.0.tar.gz) and [main](https://github.com/evmts/tevm-games/archive/d407bf0ca3fb42e7fea546048c9c5dd94cf33066.tar.gz) |
| Proof accepted by Base's gateway on 30 Nov 2026 (project report) | `contracts/proof-test/sp1/README.md` |
| 85 theorems | Counted in `verify/lean`; also stated in `README.md` |
| 99 of 99 scopes, 0 drift | `python3 scripts/check-memory-audit.py`, rerun |
| 52 Node tests, 87 contract tests, benchmark medians (project report) | `README.md` |
| Package dates | npm registry: [@tevm/effect](https://registry.npmjs.org/@tevm%2feffect), [@tevm/voltaire](https://registry.npmjs.org/@tevm%2fvoltaire), [colyseus](https://registry.npmjs.org/colyseus), [boardgame.io](https://registry.npmjs.org/boardgame.io), [@latticexyz/world](https://registry.npmjs.org/@latticexyz%2fworld), [@dojoengine/core](https://registry.npmjs.org/@dojoengine%2fcore) |

## Limits

- Players, matches and visits: no public figure found. GitHub stars, forks, issues and release downloads could not be read from the sandbox, so the state video marks them as unavailable.
- The choice of comparable projects is ours. Release dates show activity, not popularity.
- The HTTP relay, Durable Object, browser wallet, Base contracts and SP1 prover were read in source, not run.
- The benchmark chart uses the project's published medians. Timings vary by machine.
