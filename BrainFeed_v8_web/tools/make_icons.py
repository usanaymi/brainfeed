"""Erzeugt die App-Icons für BrainFeed (PNG + SVG).

Aufruf (aus dem Ordner BrainFeed_v8_web):  python -I tools/make_icons.py
Benötigt Pillow. Motiv: dunkler Grund, weiche Lichtpunkte wie der Feed-Hintergrund, ein „B“.
"""
import pathlib

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "icons"
BG = (6, 7, 13)
ORBS = [  # (x, y, radius, rgb) relativ zur Kantenlänge
    (0.30, 0.32, 0.30, (67, 56, 202)),
    (0.72, 0.30, 0.24, (14, 116, 144)),
    (0.62, 0.74, 0.30, (88, 28, 135)),
    (0.28, 0.76, 0.20, (30, 58, 138)),
]
FONT_CANDIDATES = [
    "C:/Windows/Fonts/segoeuib.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]


def load_font(size):
    for path in FONT_CANDIDATES:
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default()


def render(size, safe=1.0, rounded=True):
    """safe < 1 verkleinert das Motiv (maskable Icons brauchen eine Schutzzone)."""
    scale = 4
    s = size * scale
    img = Image.new("RGB", (s, s), BG)
    glow = Image.new("RGB", (s, s), (0, 0, 0))
    gd = ImageDraw.Draw(glow)
    for x, y, r, rgb in ORBS:
        cx, cy, rr = (0.5 + (x - 0.5) * safe) * s, (0.5 + (y - 0.5) * safe) * s, r * safe * s
        gd.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], fill=rgb)
    glow = glow.filter(ImageFilter.GaussianBlur(s * 0.09))
    img = Image.blend(img, glow, 0.85)

    d = ImageDraw.Draw(img)
    font = load_font(int(s * 0.56 * safe))
    box = d.textbbox((0, 0), "B", font=font)
    tw, th = box[2] - box[0], box[3] - box[1]
    pos = ((s - tw) / 2 - box[0], (s - th) / 2 - box[1])
    # sanfter Schein hinter dem Buchstaben
    halo = Image.new("L", (s, s), 0)
    ImageDraw.Draw(halo).text(pos, "B", font=font, fill=150)
    halo = halo.filter(ImageFilter.GaussianBlur(s * 0.03))
    img.paste((165, 180, 252), (0, 0), halo)
    d = ImageDraw.Draw(img)
    d.text(pos, "B", font=font, fill=(248, 250, 252))

    img = img.resize((size, size), Image.LANCZOS)
    if rounded:
        mask = Image.new("L", (size * scale, size * scale), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, size * scale - 1, size * scale - 1], radius=int(size * scale * 0.22), fill=255)
        mask = mask.resize((size, size), Image.LANCZOS)
        out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        out.paste(img, (0, 0), mask)
        return out
    return img


SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="46"/></filter>
    <clipPath id="r"><rect width="512" height="512" rx="112"/></clipPath>
  </defs>
  <g clip-path="url(#r)">
    <rect width="512" height="512" fill="#06070d"/>
    <g filter="url(#b)" opacity="0.85">
      <circle cx="154" cy="164" r="154" fill="#4338ca"/>
      <circle cx="369" cy="154" r="123" fill="#0e7490"/>
      <circle cx="317" cy="379" r="154" fill="#581c87"/>
      <circle cx="143" cy="389" r="102" fill="#1e3a8a"/>
    </g>
    <text x="256" y="356" text-anchor="middle" font-family="Inter, 'Segoe UI', Arial, sans-serif" font-weight="800" font-size="290" fill="#f8fafc">B</text>
  </g>
</svg>
"""


def main():
    OUT.mkdir(exist_ok=True)
    render(192).save(OUT / "icon-192.png")
    render(512).save(OUT / "icon-512.png")
    render(512, safe=0.72, rounded=False).save(OUT / "icon-maskable-512.png")
    render(180, rounded=False).save(OUT / "apple-touch-icon.png")
    (OUT / "icon.svg").write_text(SVG, encoding="utf-8")
    print("ok:", sorted(p.name for p in OUT.iterdir()))


if __name__ == "__main__":
    main()
