# BrainFeed

**Lernen wie im Feed – aber so, dass es in der Prüfung auch sitzt.**

BrainFeed verpackt deinen Prüfungsstoff in kurze Slides, durch die du wischst wie durch einen Social-Media-Feed. Der Unterschied: Hinter dem Feed steckt Lernpsychologie. Statt endlos Neues zu zeigen, fragt BrainFeed dich ab, wiederholt mit wachsendem Abstand und zeigt ehrlich, was wirklich sitzt.

Die App läuft komplett im Browser, lässt sich aufs Handy legen wie eine normale App und funktioniert danach auch offline. Kein Konto, kein Server, keine Werbung.

---

## Was BrainFeed anders macht

- **Erst abrufen, dann zeigen.** Neue Themen starten mit einer Schätzfrage. Die Erklärung kommt als Auflösung danach, so bleibt sie besser hängen.
- **Wiederholen mit Abstand.** Jedes Konzept hat eine Lernstufe: *nie gesehen → wacklig → im Aufbau → sitzt*. Aufgestiegen wird nur nach Pausen von Tagen, nicht durch fünfmal hintereinander richtig.
- **Kein Raten erzwungen.** Jede Frage hat „Kein Plan“. Beim Wischen gilt: kurz = unsicher, weit = sicher. Wer sicher ist und trotzdem falsch liegt, bekommt das Thema bevorzugt zurück.
- **Gemischt statt geblockt.** Themen und Fragetypen wechseln sich ab, nie kommt dasselbe Konzept zweimal direkt hintereinander.
- **Prüfungsdatum.** Gib ein Datum ein, dann verteilt BrainFeed neue Themen über die verbleibenden Tage. Wird es knapp, sagt die App das offen.
- **Ehrlicher Fortschritt.** Je Deck siehst du, was sitzt und was wackelt, und wie gut du Gelerntes nach ein paar Tagen Pause wirklich abrufen kannst.

## Fragetypen

| Typ | So funktioniert's |
|---|---|
| **Bullshit-Check** | Stimmt die Aussage? Nach rechts wischen = Stimmt, nach links = Bullshit. |
| **Quick-Choice** | Mehrfachauswahl, bei jeder Wiederholung neu gemischt. |
| **Fehler-Scan** | Tippe auf die falsche Stelle im Satz. |
| **Freier Abruf** | Erst im Kopf antworten, dann aufdecken und ehrlich bewerten. |
| **Jetzt auf Papier** | Klausurnahe Aufgabe mit Musterlösung und Selbstbewertung (ab Lernstufe 2). |
| **Fakt** | Kurze Erklärung, meist als Auflösung nach einer Frage. |

Ab und zu tauchen Sonder-Slides auf: Boss-Frage, Plot-Twist und Querbezug zwischen Themen.

## So kommt dein Stoff in die App

1. **Mit einer KI aus deinem Skript.** Unter **+ → Stoff laden** gibt es einen fertigen Prompt. Kopieren, zusammen mit deinem Skript (z. B. als PDF) an eine KI deiner Wahl schicken und die Antwort einfügen oder als Datei laden. Lange Skripte gehen in Teilen: Die App merkt sich, was fehlt, und hängt jeden weiteren Teil an.
2. **Eigene Karten.** Unter **+ → + Karte** schreibst du Frage, richtige Antwort, ein paar falsche Antworten und eine kurze Erklärung. Daraus baut BrainFeed automatisch Quiz, freien Abruf und Erklärung. Mit einer typischen falschen Behauptung entstehen zusätzlich Bullshit-Check und Fehler-Scan.
3. **Demo-Deck.** Zum Ausprobieren gibt es ein Deck über typische Lernfallen.

Decks lassen sich in **Sammlungen** bündeln, etwa eine pro Fach. Ganze Sammlungen kannst du pausieren und mit einem gemeinsamen Prüfungsdatum versehen.

## Bedienung

| Geste | Wirkung |
|---|---|
| Nach oben wischen | nächste Slide (offene Fragen erst beantworten oder „Kein Plan“) |
| Nach rechts / links wischen | beim Bullshit-Check: Stimmt / Bullshit |
| Doppeltippen | „Hä?“ – Thema verstanden? Nein → kommt bald wieder |
| Lange drücken | Slide bearbeiten, Variante hinzufügen, neue Karte, löschen |
| Sprechblase rechts | Kommentare und eigene Eselsbrücken, erst nach der Antwort lesbar |

Weitere Einstellungen unter **+ → Meine Decks**: Wörter im Sprechtempo hervorheben (mit Tempo-Regler), Töne, Vibration.

## Aufs Handy holen

Die Seite im Handy-Browser öffnen, dann:

- **Android (Chrome):** Menü ⋮ → „App installieren“ bzw. „Zum Startbildschirm hinzufügen“
- **iPhone (Safari):** Teilen-Symbol → „Zum Home-Bildschirm“

Danach startet BrainFeed wie eine normale App, im Vollbild und auch ohne Internet.

## Deine Daten

- Alles bleibt **auf deinem Gerät** im Speicher des Browsers. Es gibt kein Konto, keinen Server und kein Tracking.
- Es gibt deshalb auch **keinen Abgleich zwischen Geräten und kein Backup**. Löschst du die Browserdaten, ist der Lernstand weg.
- Auf dem iPhone hat die installierte App einen eigenen Speicher, getrennt von Safari.

---

## Für Entwickler

Reines HTML, CSS und JavaScript, ohne Framework, ohne Build-Schritt, ohne externe Abhängigkeiten.

| Pfad | Inhalt |
|---|---|
| `index.html` | Seitenaufbau und App-Angaben fürs Handy |
| `css/styles.css` | alle Styles |
| `js/app.js` | gesamte App-Logik inklusive In-App-Tests |
| `js/pwa.js` | Offline-Modus (Service Worker) und dauerhafter Speicher |
| `sw.js` | Service Worker: Netz zuerst, ohne Netz aus dem Cache |
| `manifest.webmanifest` | Name, Farben, Icons, Vollbild-Modus |
| `fonts/inter.woff2` | Schrift Inter |
| `icons/` | App-Icons |
| `tools/` | Hilfsskripte (Icons erzeugen, Single-File-Version aufteilen) |

**Lokal starten:** Im Ordner einen einfachen Webserver starten, z. B.

```
python -m http.server 8765
```

und `http://localhost:8765` öffnen. Direkt als Datei geöffnet läuft die App auch, nur ohne Offline-Modus und Installation.

**Tests:** In der App unter **+ → Tests → Alle Tests ausführen**. Sie laufen isoliert und verändern weder Decks noch Lernstand.

**Neue Version veröffentlichen:** In `sw.js` die `CACHE_VERSION` hochzählen **und** in `index.html` die Kennung `?v=…` an `styles.css`, `app.js` und `pwa.js` gleich mitziehen. Dann alle geänderten Dateien zusammen hochladen, sonst mischt das Handy alte und neue Dateien.

**Sicherheit:** Eine Content-Security-Policy in `index.html` erlaubt nur eigene Dateien. Eingefügte Decks und eigene Texte werden ausschließlich als Text dargestellt, In-App-Tests prüfen das mit präparierten Eingaben.

## Credits

Schrift: [Inter](https://rsms.me/inter/) von Rasmus Andersson, SIL Open Font License 1.1.
