"""Checks for the bundle and the rendered files.
python3 checks.py                 captions, layout and source excerpts
python3 checks.py --examples      also rerun examples/*.mjs and compare with data/*.json
python3 checks.py --videos DIR    also inspect the MP4s in DIR with ffprobe/ffmpeg
"""
import argparse
import json
import pathlib
import subprocess
import sys
from PIL import Image, ImageChops, ImageStat
from engine import CAPTION_TOP, FPS, H, W, cues_of, vtt
from excerpts import EXCERPTS
from scenes import FACTS, VIDEOS

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parents[2]
STEP = 6  # layout is checked on every 6th frame and on the last frame of each scene


def layout(name):
    """No text may leave its area, cross the panel it starts in, or touch other text."""
    problems, count = set(), 0
    for number, scene in enumerate(VIDEOS[name], 1):
        for f in [*range(0, scene.total, STEP), scene.total - 1]:
            _, c = scene.render(f, 0.5)
            count += 1
            for i, (text, x0, y0, x1, y1) in enumerate(c.texts):
                caption = y0 > CAPTION_TOP
                if x0 < 40 or x1 > W - 40 or y0 < 24 or y1 > (H - 8 if caption else CAPTION_TOP - 4):
                    problems.add((number, "outside", text))
                inside = [p for p in c.panels if p[0] <= x0 <= p[2] and p[1] <= y0 <= p[3]]
                if inside:
                    p = min(inside, key=lambda p: (p[2] - p[0]) * (p[3] - p[1]))
                    if x1 > p[2] - 8 or y1 > p[3] - 4:
                        problems.add((number, "leaves its panel", text))
                for other in c.texts[i + 1:]:
                    if min(x1, other[3]) - max(x0, other[1]) > 1 and min(y1, other[4]) - max(y0, other[2]) > 1:
                        problems.add((number, "overlaps " + other[0], text))
    assert not problems, sorted(problems)
    return f"{count} frames, no clipped or overlapping text"


def captions(name):
    scenes = VIDEOS[name]
    cues, total = cues_of(scenes), sum(s.total for s in scenes) / FPS
    assert (HERE / "captions" / f"{name}.vtt").read_text() == vtt(scenes), "VTT is stale: run render.py --captions-only"
    assert cues[0][0] == 0 and cues[-1][1] == total and all(a[1] == b[0] for a, b in zip(cues, cues[1:]))
    fastest = max(len(t) / (b - a) for a, b, t in cues)
    assert fastest <= 17 and 45 <= total <= 90, (fastest, total)
    return f"{len(cues)} cues cover 0 to {total:.2f}s, at most {fastest:.1f} characters per second"


def excerpts():
    for path, text in EXCERPTS.values():
        assert text.strip("\n") in (REPO / path).read_text(), "excerpt differs from " + path
    readme = (REPO / "README.md").read_text()
    for _, a, b in FACTS["bench_us"]:
        assert f"{a:.2f} us" in readme and f"{b:.2f} us" in readme
    grown = sum(n for _, n in FACTS["net_new_files"])
    assert grown == FACTS["files"]["main"] - FACTS["files"]["v0.1.0"]
    theorems = sum(line.startswith("theorem") for p in (REPO / "verify/lean").rglob("*.lean") for line in p.read_text().split("\n"))
    assert theorems == 85, theorems
    return f"{len(EXCERPTS)} excerpts and the benchmark figures match the source; {theorems} theorems"


def examples():
    for command, data in ((["examples/play.mjs", "--json"], "play"), (["--import=vibelang/register", "examples/signed-move.mjs"], "signed-move")):
        command = [str(HERE / c) if c.startswith("examples") else c for c in command]
        run = subprocess.run(["node", *command], cwd=REPO, capture_output=True, text=True)
        assert run.returncode == 0, run.stderr
        assert json.loads(run.stdout) == json.loads((HERE / "data" / f"{data}.json").read_text()), data
    return "both examples reproduce the recorded data"


def video(name, folder):
    path = folder / f"tevm-games-{name}.mp4"
    info = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", path]))
    total = sum(s.total for s in VIDEOS[name])
    assert [s["codec_type"] for s in info["streams"]] == ["video"], "expected one video stream and no audio"
    s = info["streams"][0]
    assert (s["width"], s["height"], s["avg_frame_rate"], int(s["nb_read_frames"])) == (W, H, f"{FPS}/1", total), s
    assert abs(float(info["format"]["duration"]) - total / FPS) < 0.05
    # Decode the last frame of every scene and compare it with a fresh drawing.
    at, worst = 0, 0
    for scene in VIDEOS[name]:
        at += scene.total
        raw = subprocess.check_output(["ffmpeg", "-v", "error", "-threads", "1", "-ss", f"{(at - 1) / FPS - 0.01:.4f}", "-i", path, "-frames:v", "1",
                                       "-vf", "scale=in_color_matrix=bt709:in_range=tv", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
        shown = Image.frombytes("RGB", (W, H), raw)
        drawn, _ = scene.render(scene.total - 1, at / total)
        worst = max(worst, max(ImageStat.Stat(ImageChops.difference(shown, drawn)).mean))
    assert worst < 2, worst
    return f"{total} frames, {total / FPS:.2f}s, {W}x{H} at {FPS} fps, no audio; decoded scene ends differ by at most {worst:.2f}/255"


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--examples", action="store_true")
    p.add_argument("--videos", type=pathlib.Path)
    args = p.parse_args()
    jobs = [("source", excerpts)] + [(f"{n} captions", lambda n=n: captions(n)) for n in VIDEOS] + [(f"{n} layout", lambda n=n: layout(n)) for n in VIDEOS]
    if args.examples:
        jobs.append(("examples", examples))
    if args.videos:
        jobs += [(f"{n} video", lambda n=n: video(n, args.videos)) for n in VIDEOS]
    failed = 0
    for label, job in jobs:
        try:
            print("PASS", label + ":", job())
        except (AssertionError, FileNotFoundError, subprocess.CalledProcessError) as error:
            failed = 1
            print("FAIL", label + ":", error)
    sys.exit(failed)
