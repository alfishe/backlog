#!/usr/bin/env python3
"""Generate the application icon set for every desktop platform and size.

Icons are drawn from code at each target size, not downscaled from one master,
so small sizes use a simplified drawing with heavier strokes.

    python3 tools/icons/generate_icons.py atlas
    python3 tools/icons/generate_icons.py build --variant <shape> --palette <name>
    python3 tools/icons/generate_icons.py check --dir src-tauri/icons

Requires Python 3.10+ and Pillow. See tools/icons/README.md.
"""

import argparse
import io
import math
import struct
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[2]
UNIT = 1000          # drawings use a 1000 x 1000 coordinate space
SMALL = 32           # at or below this pixel size, use the simplified drawing
MAC_SCALE = 824 / 1024   # Apple's icon grid: 824 pt body on a 1024 pt canvas

# name: (tile top, tile bottom, letter, accent)
PALETTES = {
    "cobalt":   ((72, 138, 255), (22, 74, 226), (255, 255, 255), (158, 240, 255)),
    "emerald":  ((38, 196, 146), (6, 122, 98), (255, 255, 255), (212, 255, 148)),
    "graphite": ((56, 61, 71), (20, 22, 28), (255, 255, 255), (190, 242, 74)),
    "snow":     ((255, 255, 255), (226, 233, 243), (22, 34, 60), (36, 108, 255)),
    "sun":      ((255, 216, 74), (252, 172, 24), (32, 32, 40), (255, 255, 255)),
    "midnight": ((48, 58, 118), (16, 20, 54), (255, 255, 255), (255, 116, 112)),
}

# --- Output manifest -------------------------------------------------------

PNG_FILES = {            # Tauri bundle icons (Linux packages use these too)
    "32x32.png": 32, "64x64.png": 64, "128x128.png": 128,
    "128x128@2x.png": 256, "icon.png": 512,
}
STORE_FILES = {          # Windows Store / MSIX tiles
    **{f"Square{n}x{n}Logo.png": n for n in (30, 44, 71, 89, 107, 142, 150, 284, 310)},
    "StoreLogo.png": 50,
}
LINUX_SIZES = (16, 22, 24, 32, 48, 64, 128, 256, 512)
WEB_FILES = {
    "web/favicon-16.png": 16, "web/favicon-32.png": 32,
    "web/apple-touch-icon.png": 180, "web/icon-192.png": 192, "web/icon-512.png": 512,
}
ICO_SIZES = (32, 16, 24, 48, 64, 256)    # 32 first: Tauri uses the first layer in dev
FAVICON_SIZES = (16, 32, 48)
ICNS_TYPES = (           # (type, pixel size); ic04/ic05 hold raw ARGB, others PNG
    (b"ic04", 16), (b"ic05", 32), (b"ic11", 32), (b"ic12", 64), (b"ic07", 128),
    (b"ic13", 256), (b"ic08", 256), (b"ic14", 512), (b"ic09", 512), (b"ic10", 1024),
)

# --- Drawing ---------------------------------------------------------------


class Canvas:
    """Supersampled canvas. Shapes are masks in UNIT coordinates."""

    def __init__(self, size, palette):
        self.size = size
        self.small = size <= SMALL
        self.top, self.bottom, self.fg, self.accent = PALETTES[palette]
        ss = 16 if size <= 64 else 8 if size <= 256 else 4 if size <= 512 else 2
        self.px = size * ss
        self.k = self.px / UNIT
        self.img = Image.new("RGBA", (self.px, self.px), (0, 0, 0, 0))

    def _mask(self, paint):
        mask = Image.new("L", self.img.size, 0)
        paint(ImageDraw.Draw(mask))
        return mask

    def _box(self, *v):
        return [x * self.k for x in v]

    def fill(self, mask, color, alpha=1.0):
        layer = Image.new("RGBA", self.img.size, (*color, 255))
        layer.putalpha(mask if alpha == 1 else mask.point(lambda v: int(v * alpha)))
        self.img.alpha_composite(layer)

    def tile(self):
        """Full-canvas superellipse with a vertical gradient."""
        pts = []
        for i in range(720):
            c, s = math.cos(math.tau * i / 720), math.sin(math.tau * i / 720)
            pts.append((500 + 500 * math.copysign(abs(c) ** 0.4, c),
                        500 + 500 * math.copysign(abs(s) ** 0.4, s)))
        ramp = Image.linear_gradient("L").resize(self.img.size)
        layer = Image.composite(Image.new("RGBA", self.img.size, (*self.bottom, 255)),
                                Image.new("RGBA", self.img.size, (*self.top, 255)), ramp)
        layer.putalpha(self._mask(lambda d: d.polygon([(x * self.k, y * self.k) for x, y in pts], fill=255)))
        self.img.alpha_composite(layer)

    def line(self, pts, w):
        """Polyline with round caps and joins."""
        def paint(d):
            p, r = [(x * self.k, y * self.k) for x, y in pts], w * self.k / 2
            # Pillow rounds wide lines to whole pixels, which leaves notches at
            # the caps, so each segment is drawn as an exact quad instead.
            for (x0, y0), (x1, y1) in zip(p, p[1:]):
                n = math.hypot(x1 - x0, y1 - y0) or 1
                dx, dy = (y1 - y0) / n * r, (x0 - x1) / n * r
                d.polygon([(x0 + dx, y0 + dy), (x1 + dx, y1 + dy),
                           (x1 - dx, y1 - dy), (x0 - dx, y0 - dy)], fill=255)
            for x, y in p:
                d.ellipse((x - r, y - r, x + r, y + r), fill=255)
        return self._mask(paint)

    def check(self, x, y, s, w):
        """Check mark centered on (x, y), s wide."""
        return self.line([(x - s * .5, y + s * .02), (x - s * .14, y + s * .36), (x + s * .5, y - s * .36)], w)

    def disc(self, x, y, r):
        return self._mask(lambda d: d.ellipse(self._box(x - r, y - r, x + r, y + r), fill=255))

    def frame(self, x0, y0, x1, y1, r, w):
        """Rounded rectangle outline; coordinates follow the stroke center."""
        def paint(d):
            for g, val in ((w / 2, 255), (-w / 2, 0)):
                d.rounded_rectangle(self._box(x0 - g, y0 - g, x1 + g, y1 + g), max(0, r + g) * self.k, fill=val)
        return self._mask(paint)

    def tab(self, x0, y0, x1, y1, left):
        """Bar with a fully round right end and a small radius on the left."""
        def paint(d):
            r = (y1 - y0) / 2
            d.rounded_rectangle(self._box(x0, y0, x1 - r, y1), left * self.k, fill=255,
                                corners=(True, False, False, True))
            d.ellipse(self._box(x1 - 2 * r, y0, x1, y1), fill=255)
        return self._mask(paint)

    def arc(self, x, y, r, w, start, end):
        """Arc with round caps; angles in degrees, clockwise from the right."""
        n = max(2, int(abs(end - start) * 2))
        angles = (math.radians(start + (end - start) * i / n) for i in range(n + 1))
        return self.line([(x + r * math.cos(t), y + r * math.sin(t)) for t in angles], w)

    def result(self):
        return self.img.resize((self.size, self.size), Image.Resampling.LANCZOS)


# --- Variants: letter shapes, drawn over the tile --------------------------


def draw_box(c):
    """A checkbox with a tall left side becomes the letter b."""
    w = 124 if c.small else 100
    x0, x1 = (260, 750) if c.small else (285, 725)
    stem = c.line([(x0, 190), (x0, 650)], w)
    c.fill(ImageChops.lighter(stem, c.frame(x0, 390, x1, 810, 110, w)), c.fg)
    if c.size > 16:
        c.fill(c.check((x0 + x1) / 2 + 4, 600, 170, 78 if c.small else 66), c.accent)


def draw_rows(c):
    """Two task rows stacked into a capital B; the lower one is done."""
    gap = 25 if c.small else 18
    c.fill(c.tab(245, 185, 705, 500 - gap, 70), c.fg)
    c.fill(c.tab(245, 500 + gap, 785, 815, 70), c.accent)
    if c.size > 16:
        dark = c.bottom if sum(c.accent) > 420 else (255, 255, 255)
        c.fill(c.check(515, 658, 165, 62 if c.small else 50), dark)


def draw_ring(c):
    """Letter b whose bowl is a progress ring, three quarters complete."""
    w = 132 if c.small else 108
    c.fill(c.arc(535, 600, 212, w, 0, 360), c.fg, 0.28)
    c.fill(c.arc(535, 600, 212, w, -90, 180), c.accent)
    c.fill(c.line([(323, 190), (323, 812)], w), c.fg)


def draw_cut(c):
    """Solid b with a check cut through the bowl."""
    w = 130
    body = ImageChops.lighter(c.line([(310, 195), (310, 775)], w), c.disc(530, 575, 265))
    cut = c.line([(415, 585), (510, 680), (850, 330)], 104 if c.small else 78)
    c.fill(ImageChops.subtract(body, cut), c.fg)


def draw_cyrillic(c):
    """The checkbox idea as a Cyrillic letter, with an accent top bar."""
    w = 124 if c.small else 100
    x0, x1 = (260, 750) if c.small else (285, 725)
    c.fill(c.line([(x0, 215), (x1 - 40, 215)], w), c.accent)
    stem = c.line([(x0, 215), (x0, 650)], w)
    c.fill(ImageChops.lighter(stem, c.frame(x0, 440, x1, 800, 110, w)), c.fg)


VARIANTS = {"box": draw_box, "rows": draw_rows, "ring": draw_ring,
            "cut": draw_cut, "cyrillic": draw_cyrillic}


def render(variant, palette, size, mac=False):
    """Render one icon. mac=True adds Apple's margin and drop shadow."""
    if not mac:
        canvas = Canvas(size, palette)
        canvas.tile()
        VARIANTS[variant](canvas)
        return canvas.result()
    body = round(size * (MAC_SCALE if size > SMALL else 0.875))
    body += (size - body) % 2    # keep it exactly centered
    icon, off = render(variant, palette, body), (size - body) // 2
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    if size > SMALL:
        shadow = Image.new("L", (size, size), 0)
        shadow.paste(icon.getchannel("A"), (off, off + max(1, size // 100)))
        shadow = shadow.filter(ImageFilter.GaussianBlur(size / 100)).point(lambda v: int(v * .3))
        out.putalpha(shadow)
    out.alpha_composite(icon, (off, off))
    return out


# --- Containers ------------------------------------------------------------


def png_bytes(img):
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    return buf.getvalue()


def ico_bytes(images):
    """ICO with BMP layers, and PNG only at 256 px for tool compatibility."""
    head, body = struct.pack("<HHH", 0, 1, len(images)), b""
    offset = 6 + 16 * len(images)
    for img in images:
        n = img.width
        if n >= 256:
            data = png_bytes(img)
        else:
            pixels = img.transpose(Image.Transpose.FLIP_TOP_BOTTOM).tobytes("raw", "BGRA")
            mask = bytes(((n + 31) // 32) * 4 * n)    # unused: alpha channel wins
            data = struct.pack("<IiiHHIIiiII", 40, n, n * 2, 1, 32, 0, len(pixels) + len(mask), 0, 0, 0, 0)
            data += pixels + mask
        head += struct.pack("<BBBBHHII", n % 256, n % 256, 0, 0, 1, 32, len(data), offset + len(body))
        body += data
    return head + body


def argb_bytes(img):
    """ICNS 'ARGB' payload: four channels in PackBits-like literal runs.

    macOS expects premultiplied color here, unlike in PNG layers.
    """
    out = b"ARGB"
    r, g, b, a = img.split()
    for channel in (a, *(ImageChops.multiply(c, a) for c in (r, g, b))):
        raw = channel.tobytes()
        for i in range(0, len(raw), 128):
            run = raw[i:i + 128]
            out += bytes([len(run) - 1]) + run
    return out


def icns_bytes(variant, palette):
    body = b""
    for kind, size in ICNS_TYPES:
        img = render(variant, palette, size, mac=True)
        data = argb_bytes(img) if kind in (b"ic04", b"ic05") else png_bytes(img)
        body += kind + struct.pack(">I", len(data) + 8) + data
    return b"icns" + struct.pack(">I", len(body) + 8) + body


# --- Commands --------------------------------------------------------------


def png_manifest():
    linux = {f"linux/hicolor/{n}x{n}/apps/personal-backlog.png": n for n in LINUX_SIZES}
    return {**PNG_FILES, **STORE_FILES, **linux, **WEB_FILES}


def build(variant, palette, out):
    files = {name: png_bytes(render(variant, palette, size)) for name, size in png_manifest().items()}
    files["icon.ico"] = ico_bytes([render(variant, palette, n) for n in ICO_SIZES])
    files["web/favicon.ico"] = ico_bytes([render(variant, palette, n) for n in FAVICON_SIZES])
    files["icon.icns"] = icns_bytes(variant, palette)
    for name, data in files.items():
        path = out / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    print(f"{variant}/{palette}: wrote {len(files)} files to {out}")
    return check(out)


def check(out):
    """Verify that every expected file exists with the right sizes."""
    errors = []

    def ico_layers(data):
        count = struct.unpack_from("<H", data, 4)[0]
        return [data[6 + 16 * i] or 256 for i in range(count)]

    def icns_types(data):
        pos, found = 8, []
        while pos < len(data):
            found.append(data[pos:pos + 4])
            pos += struct.unpack_from(">I", data, pos + 4)[0]
        return found

    for name, size in png_manifest().items():
        try:
            with Image.open(out / name) as img:
                img.load()
                if img.size != (size, size) or img.mode != "RGBA":
                    errors.append(f"{name}: got {img.size} {img.mode}, want {size}px RGBA")
        except OSError as e:
            errors.append(f"{name}: {e}")
    containers = (("icon.ico", ico_layers, list(ICO_SIZES)),
                  ("web/favicon.ico", ico_layers, list(FAVICON_SIZES)),
                  ("icon.icns", icns_types, [t for t, _ in ICNS_TYPES]))
    for name, read, want in containers:
        try:
            got = read((out / name).read_bytes())
            if got != want:
                errors.append(f"{name}: got layers {got}, want {want}")
        except (OSError, struct.error) as e:
            errors.append(f"{name}: {e}")
    print("\n".join(errors) if errors else "check: ok")
    return not errors


def atlas(out):
    """One sheet: every shape in every palette, plus small sizes."""
    out.mkdir(parents=True, exist_ok=True)
    big, small, cell, row, left = 176, (48, 32, 16), 216, 290, 300
    ink, muted = (28, 30, 36), (112, 116, 126)
    sheet = Image.new("RGBA", (left + cell * len(PALETTES) + 30, 120 + row * len(VARIANTS)), (246, 247, 249, 255))
    d = ImageDraw.Draw(sheet)
    title, text, note = (ImageFont.load_default(n) for n in (34, 26, 18))
    d.text((30, 26), "Personal Backlog: letter icons", ink, title)
    for j, name in enumerate(PALETTES):
        d.text((left + j * cell + cell / 2, 92), f"{j + 1}. {name}", ink, text, anchor="mm")
    for i, (shape, draw) in enumerate(VARIANTS.items()):
        y = 120 + i * row
        d.text((30, y + 40), f"{chr(65 + i)}. {shape}", ink, text)
        line, ty = "", y + 84
        for word in draw.__doc__.split() + [None]:
            if word is None or d.textlength(f"{line} {word}", note) > left - 60:
                d.text((30, ty), line, muted, note)
                line, ty = "", ty + 26
            line = f"{line} {word}".strip()
        for j, palette in enumerate(PALETTES):
            x = left + j * cell
            sheet.alpha_composite(render(shape, palette, big, mac=True), (x + (cell - big) // 2, y + 8))
            sx = x + (cell - sum(small) - 28) // 2
            for n in small:
                sheet.alpha_composite(render(shape, palette, n), (sx, y + 226 - n // 2))
                sx += n + 14
    sheet.convert("RGB").save(out / "atlas.png")
    print(f"wrote {out / 'atlas.png'}")
    return True


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("atlas", help="draw all variants for comparison")
    p.add_argument("--out", type=Path, default=ROOT / "build/icon-atlas")
    p = sub.add_parser("build", help="write the full icon set for one shape and palette")
    p.add_argument("--variant", required=True, choices=VARIANTS)
    p.add_argument("--palette", required=True, choices=PALETTES)
    p.add_argument("--out", type=Path, default=ROOT / "src-tauri/icons")
    p = sub.add_parser("check", help="verify an existing icon set")
    p.add_argument("--dir", type=Path, default=ROOT / "src-tauri/icons")
    a = ap.parse_args()
    ok = atlas(a.out) if a.cmd == "atlas" else build(a.variant, a.palette, a.out) if a.cmd == "build" else check(a.dir)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
