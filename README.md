# BrainFeed – Web-App (aus v8.0)

Installierbare Web-App (PWA): läuft im Handy-Browser, lässt sich auf den Home-Bildschirm legen und funktioniert danach auch offline.

## Aufbau

| Pfad | Inhalt |
|---|---|
| `index.html` | Markup, App-Angaben für Handy (Manifest, Icons, iOS-Vollbild) |
| `css/styles.css` | alle Styles |
| `js/app.js` | gesamte App-Logik inkl. In-App-Tests (Studio → Tests) |
| `js/pwa.js` | registriert den Service Worker, bittet um dauerhaften Speicher |
| `sw.js` | Service Worker: Netz zuerst, ohne Netz aus dem Cache |
| `manifest.webmanifest` | Name, Farben, Icons, Vollbild-Modus |
| `fonts/inter.woff2` | Schrift Inter (SIL Open Font License) |
| `icons/` | App-Icons (192, 512, maskable, Apple, SVG) |
| `tools/` | Hilfsskripte, werden auf dem Host nicht gebraucht |

## Hochladen

1. Den **Inhalt** dieses Ordners (ohne `tools/`) zu einem statischen Host mit **HTTPS** hochladen, z. B. GitHub Pages, Netlify oder Cloudflare Pages. Ohne HTTPS gibt es keinen Offline-Modus und keine Installation.
2. Die Adresse auf dem Handy öffnen.
   - **Android (Chrome):** Menü ⋮ → „App installieren“ bzw. „Zum Startbildschirm hinzufügen“.
   - **iPhone (Safari):** Teilen-Symbol → „Zum Home-Bildschirm“.

## Wichtig

- Der Lernstand liegt **nur auf dem jeweiligen Gerät** im Browser-Speicher, es gibt keinen Sync.
- Auf dem iPhone hat die Home-Bildschirm-App einen **eigenen** Speicher, getrennt von Safari.
- **Nach einem Update:** in `sw.js` `CACHE_VERSION` hochzählen (z. B. `brainfeed-v8-2`), dann hochladen.
- Direkt als Datei geöffnet (`file://`) läuft die App auch, nur ohne Offline-Modus und Installation.

## Aus einer Single-File-Version neu erzeugen

```
python -I tools/split_single_file.py ../BrainFeed_v8.0.html
python tools/make_icons.py
```

Das erste Skript überschreibt `index.html`, `css/`, `js/app.js` und `fonts/`; `sw.js`, `js/pwa.js`, Manifest und Icons bleiben unberührt.
