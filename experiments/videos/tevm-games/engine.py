"""Small Pillow drawing kit: 2x supersampling, eased reveals, and a log of every text box for checks."""
import os
import re
from PIL import Image, ImageDraw, ImageFont, features

W, H, FPS, S = 1280, 720, 24, 2
BG, PANEL, LINE = "#14181f", "#1c222c", "#364152"
INK, MUTED = "#eef1f5", "#a3aebd"
SEAT0, SEAT1 = "#d95926", "#3987e5"  # orange, blue: validated as a pair on BG
GOOD, BAD = "#0aac23", "#eb6263"
CAPTION_TOP = 612

FONT_ROOT = os.environ.get("VIDEO_FONT_ROOT", "/usr/share/fonts/truetype")
FILES = {
    "sans": "liberation/LiberationSans-Regular.ttf", "bold": "liberation/LiberationSans-Bold.ttf",
    "mono": "jetbrains-mono/JetBrainsMono-Regular.ttf", "head": "jetbrains-mono/JetBrainsMono-ExtraBold.ttf",
}
_fonts = {}
# Show code as typed: JetBrains Mono would otherwise draw != and === as single signs.
PLAIN = ["-liga", "-calt"] if features.check("raqm") else None


def font(name, size):
    key = (name, size)
    if key not in _fonts:
        _fonts[key] = ImageFont.truetype(os.path.join(FONT_ROOT, FILES[name]), size * S)
    return _fonts[key]


def rgb(color):
    return tuple(int(color[i:i + 2], 16) for i in (1, 3, 5))


def mix(a, b, k):
    k = max(0.0, min(1.0, k))
    return "#%02x%02x%02x" % tuple(round(x + (y - x) * k) for x, y in zip(rgb(a), rgb(b)))


def ease(x):
    x = max(0.0, min(1.0, x))
    return 1 - (1 - x) ** 3


def width(text, name, size):
    return font(name, size).getlength(text) / S


def wrap(text, name, size, limit):
    lines, line = [], ""
    for word in text.split():
        trial = (line + " " + word).strip()
        if width(trial, name, size) > limit:
            lines.append(line)
            line = word
        else:
            line = trial
    return lines + [line]


class Canvas:
    def __init__(self):
        self.image = Image.new("RGB", (W * S, H * S), BG)
        self.d = ImageDraw.Draw(self.image)
        self.texts = []  # (text, x0, y0, x1, y1) in 1280x720 units
        self.panels = []

    def text(self, x, y, text, size=24, color=INK, name="sans", a=1.0, anchor="la", under=BG):
        if a <= 0.02 or not text:
            return
        f = font(name, size)
        if name in ("mono", "head"):
            y -= size * 0.11  # sit on the same baseline as Liberation Sans
        self.d.text((x * S, y * S), text, font=f, fill=mix(under, color, a), anchor=anchor, features=PLAIN)
        box = [v / S for v in self.d.textbbox((x * S, y * S), text, font=f, anchor=anchor, features=PLAIN)]
        self.texts.append((text, *box))

    def para(self, x, y, text, size, limit, color=INK, name="sans", a=1.0, lead=1.35, under=BG):
        for i, line in enumerate(wrap(text, name, size, limit)):
            self.text(x, y + i * size * lead, line, size, color, name, a, under=under)

    def box(self, x, y, w, h, fill=PANEL, a=1.0, r=10, edge=None):
        if a <= 0.02:
            return
        self.panels.append((x, y, x + w, y + h))
        self.d.rounded_rectangle([x * S, y * S, (x + w) * S, (y + h) * S], r * S, fill=mix(BG, fill, a),
                                 outline=mix(BG, edge, a) if edge else None, width=2 * S)

    def bar(self, x, y, w, h, fill):
        """Square at the baseline, rounded at the data end."""
        if w < 1:
            return
        r = min(4, w / 2)
        self.d.rounded_rectangle([x * S, y * S, (x + w) * S, (y + h) * S], r * S, fill=fill,
                                 corners=(False, True, True, False))

    def line(self, x0, y0, x1, y1, color=LINE, w=1, a=1.0):
        if a > 0.02:
            self.d.line([x0 * S, y0 * S, x1 * S, y1 * S], fill=mix(BG, color, a), width=round(w * S))

    def disc(self, x, y, r, fill, a=1.0, ring=None):
        if a <= 0.02 or r <= 0:
            return
        self.d.ellipse([(x - r) * S, (y - r) * S, (x + r) * S, (y + r) * S], fill=mix(BG, fill, a),
                       outline=ring, width=2 * S)

    def arrow(self, x0, y0, x1, y1, k=1.0, color=MUTED, w=2):
        """Horizontal or vertical arrow that grows with k."""
        if k <= 0.02:
            return
        x, y = x0 + (x1 - x0) * k, y0 + (y1 - y0) * k
        self.line(x0, y0, x, y, color, w)
        n = 9
        if abs(x1 - x0) > abs(y1 - y0):
            q = n if x1 > x0 else -n
            tip = [(x, y), (x - q, y - 6), (x - q, y + 6)]
        else:
            q = n if y1 > y0 else -n
            tip = [(x, y), (x - 6, y - q), (x + 6, y - q)]
        self.d.polygon([(px * S, py * S) for px, py in tip], fill=color)

    def mark(self, x, y, ok, a=1.0):
        """Tick or cross, always used next to a word."""
        c = mix(BG, GOOD if ok else BAD, a)
        if a <= 0.02:
            return
        runs = [(-8, 0, -2, 7), (-2, 7, 9, -7)] if ok else [(-7, -7, 7, 7), (-7, 7, 7, -7)]
        for x0, y0, x1, y1 in runs:
            self.d.line([(x + x0) * S, (y + y0) * S, (x + x1) * S, (y + y1) * S], fill=c, width=3 * S)

    def code(self, x, y, lines, size=19, a=1.0, lit=(), lead=1.5, w=None):
        """Code panel. `lit` holds indexes of the lines to emphasise; empty means all."""
        w = w or max(width(line, "mono", size) for line in lines) + 48
        self.box(x, y, w, len(lines) * size * lead + 36, a=a)
        for i, line in enumerate(lines):
            on = not lit or i in lit
            top = y + 20 + i * size * lead
            if lit and on and a > 0.5:
                self.d.rectangle([(x + 6) * S, (top - 2) * S, (x + 10) * S, (top + size * 1.2) * S], fill=SEAT0)
            comment = re.match(r"\s*//", line)
            self.text(x + 24, top, line, size, MUTED if comment or not on else INK, "mono", a, under=PANEL)

    def finish(self, header, source, caption, progress):
        self.text(56, 40, header, 32, INK, "head")
        self.text(56, 576, "Source: " + source, 16, MUTED)
        self.d.rectangle([0, CAPTION_TOP * S, W * S, H * S], fill="#0b0e13")
        self.d.rectangle([0, CAPTION_TOP * S, W * S * progress, (CAPTION_TOP + 3) * S], fill=SEAT0)
        lines = wrap(caption, "sans", 27, 1160)
        assert len(lines) <= 2, caption
        if len(lines) == 2:  # balance the two lines
            limit = 1160
            while len(wrap(caption, "sans", 27, limit - 20)) == 2:
                limit -= 20
            lines = wrap(caption, "sans", 27, limit)
        top = 664 - len(lines) * 18
        for i, line in enumerate(lines):
            self.text(640, top + i * 36, line, 27, INK, "sans", anchor="ma", under="#0b0e13")
        return self.image.reduce(S)


class Scene:
    """`cues` are the captions. Each cue lasts long enough to read; `draw(canvas, k)` gets k(i),
    the eased 0..1 reveal that starts with cue i, optionally delayed by `late` seconds."""

    def __init__(self, header, source, cues, draw):
        self.header, self.source, self.cues, self.draw = header, source, cues, draw
        self.frames = [round(max(3.0, len(c) / 17 + 0.4) * FPS) for c in cues]
        self.total = sum(self.frames)

    def render(self, frame, done):
        starts = [sum(self.frames[:i]) for i in range(len(self.cues))]
        now = max(i for i, s in enumerate(starts) if frame >= s)
        canvas = Canvas()

        def k(i, late=0.0, take=0.6):
            return ease(((frame - starts[i]) / FPS - late) / take)
        self.draw(canvas, k)
        image = canvas.finish(self.header, self.source, self.cues[now], done)
        return image, canvas


def cues_of(scenes):
    """Every caption as (start seconds, end seconds, text)."""
    out, at = [], 0
    for scene in scenes:
        for n, text in zip(scene.frames, scene.cues):
            out.append((at / FPS, (at + n) / FPS, text))
            at += n
    return out


def vtt(scenes):
    def stamp(t):
        ms = round(t * 1000)
        return "%02d:%02d:%02d.%03d" % (ms // 3600000, ms // 60000 % 60, ms // 1000 % 60, ms % 1000)
    return "WEBVTT\n\n" + "\n".join(f"{i}\n{stamp(a)} --> {stamp(b)}\n{t}\n" for i, (a, b, t) in enumerate(cues_of(scenes), 1))
