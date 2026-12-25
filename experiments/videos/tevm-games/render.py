"""Render the videos: python3 render.py state|product|engineering|all [--out DIR]
Stills: python3 render.py state --stills DIR writes the last frame of every scene."""
import argparse
import pathlib
import subprocess
from engine import FPS, H, W, vtt
from scenes import VIDEOS

HERE = pathlib.Path(__file__).parent


def frames(scenes):
    total, at = sum(s.total for s in scenes), 0
    for scene in scenes:
        for f in range(scene.total):
            at += 1
            yield scene, f, scene.render(f, at / total)


def render(name, out):
    out.mkdir(parents=True, exist_ok=True)
    target = out / f"tevm-games-{name}.mp4"
    command = ["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS),
               "-i", "-", "-an", "-vf", "scale=out_color_matrix=bt709:out_range=tv", "-c:v", "libx264", "-preset", "medium",
               "-crf", "18", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
               "-threads", "1", "-movflags", "+faststart", str(target)]
    process = subprocess.Popen(command, stdin=subprocess.PIPE)
    for _, _, (image, _) in frames(VIDEOS[name]):
        process.stdin.write(image.tobytes())
    process.stdin.close()
    if process.wait():
        raise SystemExit(f"ffmpeg failed for {name}")
    print(target)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("video", choices=[*VIDEOS, "all"])
    p.add_argument("--out", type=pathlib.Path, default=HERE / "out")
    p.add_argument("--stills", type=pathlib.Path)
    p.add_argument("--captions-only", action="store_true")
    args = p.parse_args()
    for name in VIDEOS if args.video == "all" else [args.video]:
        (HERE / "captions").mkdir(exist_ok=True)
        (HERE / "captions" / f"{name}.vtt").write_text(vtt(VIDEOS[name]))
        if args.stills:
            args.stills.mkdir(parents=True, exist_ok=True)
            for i, s in enumerate(VIDEOS[name]):
                s.render(s.total - 1, (i + 1) / len(VIDEOS[name]))[0].save(args.stills / f"{name}-{i + 1}.png")
        elif not args.captions_only:
            render(name, args.out)
