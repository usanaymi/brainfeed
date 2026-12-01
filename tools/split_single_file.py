"""Teilt eine Single-File-Version von BrainFeed in die Web-App-Struktur auf.

Aufruf (aus dem Ordner BrainFeed_v8_web):
    python -I tools/split_single_file.py ../BrainFeed_v8.0.html

Erzeugt bzw. überschreibt:
    css/styles.css      – alle Styles (Schrift als Datei verlinkt)
    js/app.js           – die gesamte App-Logik inkl. In-App-Tests
    fonts/inter.woff2   – die zuvor eingebettete Schrift (SIL Open Font License)
    index.html          – Markup + Verweise + PWA-Angaben

manifest.webmanifest, sw.js, js/pwa.js und icons/ werden nicht angefasst.
"""
import base64
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

HEAD_EXTRA = """  <meta name="theme-color" content="#06070d" />
  <meta name="color-scheme" content="dark" />
  <meta name="description" content="BrainFeed – Lern-Feed für die Prüfungsvorbereitung" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-title" content="BrainFeed" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <link rel="manifest" href="manifest.webmanifest" />
  <link rel="icon" href="icons/icon.svg" type="image/svg+xml" />
  <link rel="icon" href="icons/icon-192.png" type="image/png" sizes="192x192" />
  <link rel="apple-touch-icon" href="icons/apple-touch-icon.png" />
  <link rel="preload" href="fonts/inter.woff2" as="font" type="font/woff2" crossorigin />
  <link rel="stylesheet" href="css/styles.css" />
"""


def main(src_path: str) -> None:
    src = pathlib.Path(src_path).read_text(encoding="utf-8")

    style_match = re.search(r"\n?[ \t]*<style>\n(.*?)\n[ \t]*</style>\n?", src, re.S)
    script_match = re.search(r"\n?[ \t]*<script>\n(.*?)\n[ \t]*</script>\n?", src, re.S)
    if not style_match or not script_match:
        sys.exit("<style> oder <script> nicht gefunden")

    css = style_match.group(1)
    font_match = re.search(r"url\(data:font/woff2;base64,([A-Za-z0-9+/=]+)\)", css)
    if font_match:
        (ROOT / "fonts").mkdir(exist_ok=True)
        (ROOT / "fonts" / "inter.woff2").write_bytes(base64.b64decode(font_match.group(1)))
        css = css.replace(font_match.group(0), "url('../fonts/inter.woff2')")
        css = css.replace("/* Inter (SIL Open Font License), eingebettet */", "/* Inter (SIL Open Font License), siehe fonts/ */")

    (ROOT / "css").mkdir(exist_ok=True)
    (ROOT / "css" / "styles.css").write_text(_dedent(css) + "\n", encoding="utf-8", newline="\n")

    (ROOT / "js").mkdir(exist_ok=True)
    (ROOT / "js" / "app.js").write_text(_dedent(script_match.group(1)) + "\n", encoding="utf-8", newline="\n")

    html = src.replace(style_match.group(0), "\n" + HEAD_EXTRA, 1)
    html = html.replace(
        script_match.group(0),
        '\n  <script src="js/app.js"></script>\n  <script src="js/pwa.js" defer></script>\n',
        1,
    )
    (ROOT / "index.html").write_text(html, encoding="utf-8", newline="\n")
    print("ok:", ", ".join(["index.html", "css/styles.css", "js/app.js", "fonts/inter.woff2"]))


def _dedent(block: str) -> str:
    lines = block.split("\n")
    indents = [len(l) - len(l.lstrip(" ")) for l in lines if l.strip()]
    cut = min(indents) if indents else 0
    return "\n".join(l[cut:] if l.strip() else "" for l in lines)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else str(ROOT.parent / "BrainFeed_v8.0.html"))
