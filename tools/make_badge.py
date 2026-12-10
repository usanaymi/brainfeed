"""Erzeugt das kleine Benachrichtigungs-Symbol (Badge) für Android.

Android zeigt in der Statusleiste nur die Form eines Symbols: weiß auf transparent.
Ein buntes Icon wird dort zum weißen Quadrat – deshalb dieses eigene, einfarbige Symbol.

Aufruf (aus dem Versionsordner):  python tools/make_badge.py
Benötigt Pillow.
"""
import pathlib

from PIL import Image, ImageDraw, ImageFont

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "icons" / "badge-96.png"
SIZE = 96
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


def main():
    scale = 4
    s = SIZE * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    font = load_font(int(s * 0.78))
    # „B“ wie im App-Icon, mittig
    box = d.textbbox((0, 0), "B", font=font)
    w, h = box[2] - box[0], box[3] - box[1]
    x = (s - w) / 2 - box[0] - s * 0.04
    y = (s - h) / 2 - box[1]
    d.text((x, y), "B", font=font, fill=(255, 255, 255, 255))
    # kleiner Lichtpunkt oben rechts – wie die Partikel im Feed
    r = s * 0.075
    cx, cy = s * 0.84, s * 0.2
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 255, 255, 255))
    img = img.resize((SIZE, SIZE), Image.LANCZOS)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    img.save(OUT)
    print("gespeichert:", OUT)


if __name__ == "__main__":
    main()
