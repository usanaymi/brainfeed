(function () {
  'use strict';

  // =========================================================================
  // 1. CONSTANTS, SAFE STORAGE & UTILITIES
  // =========================================================================
  var STORE_KEY = 'brainfeed_store_v2';
  var TEST_TMP_KEY = 'brainfeed_test_tmp';
  var STORE_VERSION = 2;
  var DAY_MS = 86400000;
  var FENCE = String.fromCharCode(96, 96, 96);

  var ALLOWED_TYPES = { info: true, swipe: true, tap_error: true, tap_choice: true, recall: true, exam_task: true };
  var TYPE_LABELS = {
    info: 'Fakt',
    swipe: 'Bullshit-Check',
    tap_error: 'Fehler-Scan',
    tap_choice: 'Quick-Choice',
    recall: 'Freier Abruf',
    exam_task: 'Jetzt auf Papier'
  };
  // B1: Formate, mit denen ein neues Konzept als Schätzfrage/These starten kann
  var PRETEST_TYPES = { swipe: true, tap_choice: true, tap_error: true };
  // B6/B9: selbst bewertete, freie Formate
  var SELF_RATED_TYPES = { recall: true, exam_task: true };
  // B5: Tageszeit der Prüfung (lokal) und Obergrenze neuer Konzepte pro Tag
  var EXAM_HOUR = 8;
  var MAX_NEW_PER_DAY = 20;
  // C1: Feed-Sitzung endet nach Inaktivität; Checkpoint alle N Slides
  var SESSION_IDLE_MS = 45 * 60000;
  var CHECKPOINT_EVERY = 12;
  // B2: Swipe-Schwellen (px): ab COMMIT zählt die Antwort, ab SURE gilt sie als sicher
  var SWIPE_COMMIT_PX = 82;
  var SWIPE_SURE_PX = 165;
  var SETTINGS_KEY = 'brainfeed_settings_v1';
  // v11: Adresse des KI-Servers (Cloudflare Worker). Leer = die App fragt einmal danach.
  var AI_SERVER_URL = 'https://brainfeed-ki.dry-lake-4679.workers.dev';
  // v10: Aufwärmer nach so vielen falschen Antworten in Folge; Chance auf einen Aufwärmer beim Kaltstart
  var WARMUP_AFTER_WRONG = 2;
  var COLD_START_WARMUP_CHANCE = 0.6;

  // C4: eine einzige Zuordnung für Wischen, Buttons, Randleuchten und Pfeiltasten
  var SWIPE_MAP = { right: 'true', left: 'bullshit' };
  function swipeDirIsBullshit(dir) { return (dir > 0 ? SWIPE_MAP.right : SWIPE_MAP.left) === 'bullshit'; }
  function keyToSwipeDir(key) { return key === 'ArrowRight' ? 1 : (key === 'ArrowLeft' ? -1 : 0); }
  // B2: kurz gewischt = unsicher, weit gewischt = sicher, zu kurz = keine Antwort
  function swipeConfidence(absDx) { return absDx < SWIPE_COMMIT_PX ? null : (absDx >= SWIPE_SURE_PX ? 'sure' : 'unsure'); }

  var STAGE_LABELS = {
    0: { label: 'Nie gesehen', cls: 'pill-stage-0' },
    1: { label: 'Wacklig', cls: 'pill-stage-1' },
    2: { label: 'Im Aufbau', cls: 'pill-stage-2' },
    3: { label: 'Sitzt', cls: 'pill-stage-3' }
  };

  var SafeStorage = (function () {
    var mem = {};
    return {
      getItem: function (key) {
        try {
          var val = window.localStorage.getItem(key);
          if (val !== null) return val;
        } catch (e) {}
        return Object.prototype.hasOwnProperty.call(mem, key) ? mem[key] : null;
      },
      setItem: function (key, value) {
        var s = String(value);
        mem[key] = s;
        try { window.localStorage.setItem(key, s); } catch (e) {}
        return true;
      },
      removeItem: function (key) {
        delete mem[key];
        try { window.localStorage.removeItem(key); } catch (e) {}
      }
    };
  })();

  function generateUUID() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBold(str) {
    return escapeHtml(str).replace(/\*\*(.+?)\*\*/g, '<span class="hl">$1</span>');
  }

  function normalizeWord(word) {
    return String(word == null ? '' : word)
      .trim()
      .toLowerCase()
      .replace(/^[^a-z0-9\u00e4\u00f6\u00fc\u00df]+|[^a-z0-9\u00e4\u00f6\u00fc\u00df]+$/gi, '');
  }

  /** Entfernt Zeilen, die nur aus einem Code-Zaun bestehen (```json …) – auch mitten im Text. */
  function stripFenceLines(text) {
    return String(text == null ? '' : text).split(/\r?\n/).filter(function (line) {
      return !/^\s*```[\w-]*\s*$/.test(line);
    }).join('\n');
  }

  function stripCodeFences(rawText) {
    var s = stripFenceLines(rawText).trim();
    if (s.indexOf(FENCE) === 0) {
      var nl = s.indexOf('\n');
      s = nl !== -1 ? s.slice(nl + 1) : s.slice(3);
    }
    s = s.trim();
    if (s.length >= 3 && s.slice(-3) === FENCE) s = s.slice(0, -3);
    return s.trim();
  }

  /**
   * v9: Struktur-Check für JSON-Text. truncated = endet mit offenen Klammern oder offenem String
   * (typisch, wenn die KI-Antwort zu lang war); extraAfterEnd = nach dem ersten JSON folgt noch etwas.
   */
  function jsonStructureInfo(text) {
    var s = String(text == null ? '' : text);
    var depth = 0, inStr = false, esc = false, started = false, closedAt = -1;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{' || ch === '[') { depth++; started = true; }
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0 && started && closedAt === -1) closedAt = i;
      }
    }
    return {
      truncated: started && (depth > 0 || inStr),
      extraAfterEnd: closedAt !== -1 && s.slice(closedAt + 1).trim().length > 0
    };
  }

  /** Zustand des Import-Textes für die Live-Anzeige unter dem Eingabefeld. */
  function analyzeImportText(raw) {
    var chars = String(raw == null ? '' : raw).length;
    var text = stripCodeFences(raw);
    if (!text) return { state: 'empty', chars: 0 };
    try {
      var data = JSON.parse(text);
      return {
        state: 'ok',
        chars: chars,
        concepts: data && Array.isArray(data.concepts) ? data.concepts.length : 0,
        listed: data && Array.isArray(data.conceptList) ? data.conceptList.length : 0
      };
    } catch (err) {
      var info = jsonStructureInfo(text);
      if (info.truncated) return { state: 'truncated', chars: chars };
      if (info.extraAfterEnd) return { state: 'double', chars: chars };
      return { state: 'invalid', chars: chars, message: err.message };
    }
  }

  /**
   * Hängt die Fortsetzung einer abgeschnittenen KI-Antwort an: Code-Zäune fallen weg,
   * ein am Übergang wiederholtes Stück wird nur einmal übernommen. Kein Trennzeichen,
   * denn die Fortsetzung kann mitten in einem Wort oder String beginnen.
   */
  function appendContinuation(existing, addition) {
    var a = stripFenceLines(existing).replace(/[\r\n]+$/, '');
    var b = stripFenceLines(addition).replace(/^[\r\n]+/, '');
    if (!a) return b;
    var max = Math.min(600, a.length, b.length), overlap = 0;
    for (var k = max; k >= 12; k--) {
      if (a.slice(-k) === b.slice(0, k)) { overlap = k; break; }
    }
    return a + b.slice(overlap);
  }

  function copyToClipboard(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    var copied = false;
    try { copied = document.execCommand('copy'); } catch (e) { copied = false; }
    document.body.removeChild(ta);
    if (!copied && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () {});
    }
  }

  // =========================================================================
  // 2. DEMO DECK (4 CONCEPTS, 15 SLIDES — KEIN ZEIGARNIK-MYTHOS, B8)
  // =========================================================================
  function createDemoDeckSource() {
    return {
      title: 'Kognitive Lernfallen – Demo',
      concepts: [
        {
          id: 'c1',
          title: 'Kompetenz-Illusion',
          sourceRef: 'Kap. 1, S. 2–4',
          slides: [
            {
              id: 'd1',
              type: 'info',
              text: 'Vertrautheit beim Lesen ist **kein Können**.',
              subtext: 'Wenn du ein Skript dreimal liest, wirkt jeder Satz bekannt. Dein Gehirn verwechselt dieses leichte Wiedererkennen aber mit echtem, frei abrufbarem Wissen.',
              sourceRef: 'Kap. 1, S. 2',
              comments: [
                { author: '@alltag', text: 'Wie ein Song im Radio: Mitsingen klappt sofort, aber ohne Musik fehlt dir die zweite Zeile.' },
                { author: '@eselsbrücke', text: 'Wiedererkennen = passiv. Abrufen = Klausur.' }
              ]
            },
            {
              id: 'd2',
              type: 'swipe',
              text: 'Wenn sich ein Kapitel beim dritten Durchlesen völlig vertraut anfühlt, kannst du es in der Prüfung sicher frei reproduzieren.',
              is_bullshit: true,
              fix: 'Bullshit: Vertrautheit misst nur Wiedererkennung (Fluency), nicht die freie Abrufstärke ohne Vorlage.',
              sourceRef: 'Kap. 1, S. 3',
              comments: [
                { author: '@einwand', text: 'Einmal lesen ist als Überblick gut – aber erst das Zuklappen zeigt, was wirklich sitzt.' },
                { author: '@alltag', text: 'Deshalb scheitern viele trotz bunter Textmarker-Seiten.' }
              ]
            },
            {
              id: 'd3',
              type: 'tap_choice',
              text: 'Welche Lernhandlung entlarvt die Kompetenz-Illusion am schnellsten?',
              options: [
                'Die wichtigsten Sätze farbig markieren',
                'Das Skript schließen und die Kernidee frei erklären',
                'Das Kapitel direkt noch einmal langsam lesen'
              ],
              correct_index: 1,
              fix: 'Nur das freie Abrufen ohne Vorlage trennt echtes Wissen von bloßer Vertrautheit.',
              sourceRef: 'Kap. 1, S. 4',
              comments: [
                { author: '@eselsbrücke', text: 'Deckel zu = Realitätscheck.' },
                { author: '@alltag', text: 'Ein kurzes Stocken beim Erklären ist Gold wert: Dort liegt die echte Lücke.' }
              ]
            },
            {
              id: 'd4',
              type: 'recall',
              prompt: 'Was ist die „Kompetenz-Illusion“ beim Lernen und wie durchbrichst du sie?',
              answer: 'Man verwechselt flüssiges Wiedererkennen beim erneuten Lesen mit abrufbarem Wissen. Durchbrochen wird sie durch aktives Selbsttesten ohne Vorlage.',
              keypoints: [
                'Verwechslung von Vertrautheit mit Abrufstärke',
                'Entsteht durch passives Wiederlesen oder Markieren',
                'Gegenmittel: Skript schließen und frei abrufen'
              ],
              sourceRef: 'Kap. 1, S. 2–4',
              comments: [
                { author: '@alltag', text: 'Spätestens beim leeren Prüfungsblatt platzt die Illusion.' },
                { author: '@eselsbrücke', text: 'Leicht beim Lesen = oft schwer in der Prüfung.' }
              ]
            }
          ]
        },
        {
          id: 'c2',
          title: 'Testing-Effekt (Active Recall)',
          sourceRef: 'Kap. 2, S. 8–10',
          slides: [
            {
              id: 'd5',
              type: 'info',
              text: 'Abfragen ist **Training**, keine bloße Messung.',
              subtext: 'Jeder aktive Abruf aus dem Gedächtnis stärkt den neuronalen Pfad zur Information deutlich wirksamer als erneutes Nachlesen.',
              sourceRef: 'Kap. 2, S. 8',
              comments: [
                { author: '@alltag', text: 'Darum vergisst du Fragen aus einer verhauenen Probeklausur oft monatelang nicht.' },
                { author: '@eselsbrücke', text: 'Ein Test im Kopf ist kein Thermometer, sondern eine Hantel.' }
              ]
            },
            {
              id: 'd6',
              type: 'tap_error',
              text: 'Aktives Abrufen wirkt vor allem deshalb so stark, weil dein Gehirn den Stoff völlig mühelos kopiert.',
              wrong_phrase: 'völlig mühelos',
              fix: 'Gerade die aktive Anstrengung beim Rekonstruieren festigt die Gedächtnisspur.',
              sourceRef: 'Kap. 2, S. 9',
              comments: [
                { author: '@eselsbrücke', text: 'Ohne Reibung im Kopf keine stabile Spur im Gedächtnis.' },
                { author: '@einwand', text: 'Auch ein gescheiterter Abruf hilft – sofern die richtige Lösung direkt danach kommt.' }
              ]
            },
            {
              id: 'd7',
              type: 'recall',
              prompt: 'Warum schlägt der Testing-Effekt (Active Recall) wiederholtes Lesen deutlich?',
              answer: 'Weil das aktive Rekonstruieren aus dem Gedächtnis die Gedächtnisspur selbst stabilisiert und Wissenslücken sofort sichtbar macht.',
              keypoints: [
                'Aktives Rekonstruieren stärkt den Abrufpfad',
                'Tieferes Verarbeiten statt passivem Konsum',
                'Deckt echte Wissenslücken unmittelbar auf'
              ],
              sourceRef: 'Kap. 2, S. 8–10',
              comments: [
                { author: '@eselsbrücke', text: 'Rausziehen trainiert stärker als Reinschütten.' },
                { author: '@alltag', text: 'Selbst 30 Sekunden freies Erinnern schlagen 5 Minuten Nachlesen.' }
              ]
            }
          ]
        },
        {
          id: 'c3',
          title: 'Spacing-Effekt',
          sourceRef: 'Kap. 3, S. 14–16',
          slides: [
            {
              id: 'd8',
              type: 'info',
              text: 'Leichtes **Vergessen** macht dich langfristig stärker.',
              subtext: 'Wer Lernzeit auf mehrere Tage verteilt (Spacing), muss beim nächsten Abruf minimal kämpfen. Genau diese erwünschte Schwierigkeit verankert Langzeitwissen.',
              sourceRef: 'Kap. 3, S. 14',
              comments: [
                { author: '@alltag', text: 'Bulimielernen klappt vielleicht bis morgen früh – eine Woche später ist alles weg.' },
                { author: '@eselsbrücke', text: '3×20 Minuten verteilt schlagen 1×60 Minuten am Stück.' }
              ]
            },
            {
              id: 'd9',
              type: 'swipe',
              text: 'Drei Stunden am Stück dasselbe Thema zu pauken erzeugt stabileres Langzeitwissen als je eine Stunde an drei verschiedenen Tagen.',
              is_bullshit: true,
              fix: 'Bullshit: Geblocktes Pauken erzeugt nur kurzfristige Vertrautheit. Verteilte Wiederholung (Spacing) gewinnt langfristig klar.',
              sourceRef: 'Kap. 3, S. 15',
              comments: [
                { author: '@einwand', text: 'Deshalb hebt BrainFeed Lernstufen nicht innerhalb derselben Sitzung an.' },
                { author: '@alltag', text: 'Schlaf zwischen den Sitzungen wirkt wie ein kostenloser Speicher-Boost.' }
              ]
            },
            {
              id: 'd10',
              type: 'tap_choice',
              text: 'Warum hebt BrainFeed ein Konzept innerhalb derselben Sitzung nicht auf die nächste Stufe?',
              options: [
                'Weil die App sonst zu wenige Slides hat',
                'Weil erst ein Abruf nach zeitlichem Abstand echtes Behalten zeigt',
                'Weil man pro Tag nur ein Konzept lernen darf'
              ],
              correct_index: 1,
              fix: 'Kurzzeit-Wiederholung testet nur das Arbeitsgedächtnis; erst zeitlicher Abstand prüft langfristige Abrufstärke.',
              sourceRef: 'Kap. 3, S. 15',
              comments: [
                { author: '@eselsbrücke', text: 'Heute gewusst = Kurzzeit. Morgen gewusst = Langzeit.' },
                { author: '@einwand', text: 'Wiederholungen in der Sitzung helfen trotzdem beim ersten Festigen.' }
              ]
            },
            {
              id: 'd11',
              type: 'recall',
              prompt: 'Warum wirkt der Spacing-Effekt besser als geblocktes Lernen am Stück?',
              answer: 'Zwischen den Sitzungen setzt leichtes Vergessen ein. Der erneute Abruf erfordert mehr Anstrengung und verankert das Wissen stabiler im Langzeitgedächtnis.',
              keypoints: [
                'Zeitliche Abstände erzeugen leichtes Vergessen',
                'Erneuter Abruf wird zur erwünschten Schwierigkeit',
                'Stabilere Konsolidierung im Langzeitgedächtnis'
              ],
              sourceRef: 'Kap. 3, S. 14–16',
              comments: [
                { author: '@alltag', text: 'Lieber kurz und verteilt als ein einziger Marathon.' },
                { author: '@eselsbrücke', text: 'Pause + Abruf = Langzeitkleber.' }
              ]
            },
            {
              id: 'd15',
              type: 'exam_task',
              task: 'Du hast 6 Tage bis zur Klausur und 3 Kapitel Stoff. Skizziere einen Lernplan, der Spacing und Abruf nutzt, und begründe ihn in zwei Sätzen.',
              solution: 'Jedes Kapitel früh einmal einführen (Tag 1–3), dann in wachsenden Abständen wiederholen (z. B. +1, +2 Tage), jede Einheit mit freiem Abruf statt Lesen. Begründung: Abstände erzeugen erwünschtes Vergessen, der Abruf festigt die Gedächtnisspur.',
              rubric: [
                'Kapitel verteilt statt geblockt',
                'Wachsende Abstände zwischen Wiederholungen',
                'Abruf statt Wiederlesen',
                'Begründung über Vergessen und Abruf'
              ],
              sourceRef: 'Kap. 3, S. 16',
              comments: [
                { author: '@einwand', text: 'Am Vortag nur noch abrufen, nichts Neues mehr anfangen.' }
              ]
            }
          ]
        },
        {
          id: 'c4',
          title: 'Interleaving (Verschachteln)',
          sourceRef: 'Kap. 4, S. 20–22',
          slides: [
            {
              id: 'd12',
              type: 'info',
              text: 'Themen **mischen** schlägt stumpfen Block-Autopilot.',
              subtext: 'Beim Interleaving wechselst du zwischen verwandten Konzepten. Das fühlt sich kurz anstrengender an, trainiert aber genau die Auswahl der richtigen Strategie in der Klausur.',
              sourceRef: 'Kap. 4, S. 20',
              comments: [
                { author: '@alltag', text: 'In der Klausur steht über Aufgabe 3 ja auch nicht drüber, welches Kapitel gemeint ist.' },
                { author: '@eselsbrücke', text: 'Blocken trainiert Ausführung, Mischen trainiert Erkennen.' }
              ]
            },
            {
              id: 'd13',
              type: 'tap_error',
              text: 'Interleaving verhindert den Autopilot-Modus, indem man zwanzig identische Aufgaben direkt hintereinander löst.',
              wrong_phrase: 'identische',
              fix: 'Interleaving mischt gezielt verschiedene Aufgabentypen oder Konzepte, statt identische Aufgaben zu blocken.',
              sourceRef: 'Kap. 4, S. 21',
              comments: [
                { author: '@einwand', text: 'Genau deshalb zeigt BrainFeed nie dasselbe Konzept zweimal direkt hintereinander.' },
                { author: '@alltag', text: 'Beim Sport trainiert man auch nicht nur einen einzigen Schlag 200-mal am Stück.' }
              ]
            },
            {
              id: 'd14',
              type: 'recall',
              prompt: 'Was ist Interleaving und warum bereitet es besser auf echte Prüfungen vor?',
              answer: 'Interleaving mischt verschiedene Themen oder Aufgabentypen statt sie geblockt zu üben. Dadurch trainiert man das Erkennen und Auswählen der passenden Methode.',
              keypoints: [
                'Mischen verwandter Themen/Aufgabentypen',
                'Verhindert mechanischen Autopilot',
                'Trainiert Strategieauswahl wie in der Klausur'
              ],
              sourceRef: 'Kap. 4, S. 20–22',
              comments: [
                { author: '@eselsbrücke', text: 'Erst erkennen, welches Werkzeug passt – dann anwenden.' },
                { author: '@alltag', text: 'Fühlt sich beim Üben schwerer an, bringt aber bessere Noten.' }
              ]
            }
          ]
        }
      ]
    };
  }

  // =========================================================================
  // 3. A3 PROMPTS & EXAMPLES
  // =========================================================================
  var IMPORT_PROMPT = [
    'Erstelle aus dem angehängten Skript (PDF) ein Lerndeck für die App BrainFeed.',
    'Antworte AUSSCHLIESSLICH mit gültigem JSON, ohne Erklärtext.',
    '',
    'VORGEHEN:',
    '1. Lies das Skript vollständig. Liste zuerst in "conceptList" ALLE prüfungsrelevanten Konzepte mit Skriptstelle (Kapitel und Seite). Lass Organisatorisches, Gliederung und Literaturlisten weg.',
    '2. Erstelle dann in "concepts" zu JEDEM Eintrag der Liste die Slides, mit derselben "id".',
    '3. Lange Skripte in Teilen: Liefere pro Antwort höchstens 8 Konzepte vollständig mit allen Slides. "conceptList" enthält trotzdem IMMER die vollständige Liste aller Konzepte. Trage die IDs der noch fehlenden Konzepte in "remaining" ein (z. B. "c9, c10, c11"). Wenn ich "weiter" schreibe, lieferst du die nächsten Konzepte wieder als vollständiges, gültiges JSON nach demselben Schema. Ist alles geliefert, bleibt "remaining" leer.',
    '4. Brich nie mitten im JSON ab – lieber weniger Konzepte pro Antwort.',
    '',
    'PFLICHTREGELN:',
    '- Verwende ausschließlich Inhalte aus dem Skript. Erfinde nichts dazu.',
    '- Je Konzept mindestens 3 Slides: genau 1x "info", mindestens 1x "swipe", "tap_error" oder "tap_choice", mindestens 1x "recall".',
    '- Frage vor Erklärung: Mindestens eine "swipe"- oder "tap_choice"-Slide pro Konzept muss sich auch OHNE Vorwissen als Schätzfrage oder These beantworten lassen. Die "info"-Slide ist die Auflösung dazu.',
    '- Wechsle die Wiedererkennen-Typen ab. Bei "swipe" mische wahre und falsche Aussagen.',
    '- "wrong_phrase" ist die falsche Stelle aus "text" (1 bis 4 aufeinanderfolgende Wörter, exakt wie im Text). Kommt die Phrase mehrfach vor, gib mit "wrong_occurrence" an, das wievielte Vorkommen gemeint ist (ab 1).',
    '- "correct_index" zählt ab 0.',
    '- "answer" hat höchstens 400 Zeichen, "keypoints" 2 bis 4 Stichpunkte.',
    '- Jede Slide bekommt "sourceRef" mit der genauen Skriptstelle.',
    '- Alle Konzept-IDs und alle Slide-IDs sind im ganzen JSON eindeutig.',
    '',
    'KLAUSURNAHE AUFGABEN (wenn das Skript Rechenwege, Fälle oder Argumentationen enthält):',
    '- Ergänze je passendem Konzept 1 Slide "exam_task" im Format der Klausur, mit "task", ausführlicher Musterlösung "solution" und 2 bis 5 Bewertungspunkten "rubric".',
    '- Anwendungsfälle als "swipe", "tap_choice" oder "tap_error" markierst du mit "apply": true. Sie erscheinen erst ab Lernstufe 2.',
    '',
    'SCHEMA:',
    '{',
    '  "title": "Titel des Decks",',
    '  "conceptList": [ { "id": "c1", "title": "Konzeptname", "sourceRef": "Kap. 1.1, S. 3" } ],',
    '  "concepts": [',
    '    {',
    '      "id": "c1",',
    '      "title": "Konzeptname",',
    '      "sourceRef": "Kap. 1.1, S. 3",',
    '      "slides": [',
    '        { "id": "c1s1", "type": "info", "text": "Kernpunkt mit **Fokus**", "subtext": "Kurze Erklärung.", "comments": [ { "author": "@eselsbruecke", "text": "Merksatz" } ] },',
    '        { "id": "c1s2", "type": "swipe", "text": "Prüfaussage.", "is_bullshit": true, "fix": "Korrektur in 1 Satz." },',
    '        { "id": "c1s3", "type": "tap_error", "text": "Satz mit einer völlig falschen Stelle.", "wrong_phrase": "völlig falschen", "fix": "Korrektur." },',
    '        { "id": "c1s4", "type": "tap_choice", "text": "Frage?", "options": ["A", "B", "C"], "correct_index": 0, "fix": "Begründung." },',
    '        { "id": "c1s5", "type": "recall", "prompt": "Offene Frage?", "answer": "Kompakte Musterlösung.", "keypoints": ["Kernpunkt 1", "Kernpunkt 2"] },',
    '        { "id": "c1s6", "type": "exam_task", "task": "Klausuraufgabe (optional).", "solution": "Musterlösung mit Rechenweg.", "rubric": ["Schritt 1", "Schritt 2"] }',
    '      ]',
    '    }',
    '  ],',
    '  "remaining": ""',
    '}'
  ].join('\n');

  var STEP1_EXAMPLE = JSON.stringify([
    { id: 'c1', title: 'Verwaltungsakt (§ 35 VwVfG)', sourceRef: 'Kap. 1.1, S. 2' },
    { id: 'c2', title: 'Verhältnismäßigkeitsprinzip', sourceRef: 'Kap. 1.2, S. 6' }
  ], null, 2);

  var STEP2_EXAMPLE = JSON.stringify({
    conceptList: [{ id: 'c1', title: 'Beispiel', sourceRef: 'Kap. 1' }],
    title: 'Verwaltungsrecht – Grundlagen',
    concepts: [
      {
        id: 'c1',
        title: 'Verwaltungsakt (§ 35 VwVfG)',
        sourceRef: 'Kap. 1.1, S. 2',
        slides: [
          {
            id: 'vr1',
            type: 'info',
            text: 'Ein **Verwaltungsakt** regelt einen Einzelfall mit Außenwirkung.',
            subtext: 'Nach § 35 S. 1 VwVfG handelt eine Behörde hoheitlich auf dem Gebiet des öffentlichen Rechts mit unmittelbarer Rechtswirkung nach außen.',
            sourceRef: 'Kap. 1.1, S. 2',
            comments: [{ author: '@alltag', text: 'Klassiker: Bußgeldbescheid, Baugenehmigung oder Prüfungsbescheid.' }]
          },
          {
            id: 'vr2',
            type: 'tap_error',
            text: 'Ein Verwaltungsakt entfaltet grundsätzlich nur verwaltungsinterne Innenwirkung gegenüber der Behörde.',
            wrong_phrase: 'verwaltungsinterne Innenwirkung',
            fix: 'Ein Verwaltungsakt ist zwingend auf unmittelbare Rechtswirkung nach außen (Außenwirkung) gerichtet.',
            sourceRef: 'Kap. 1.1, S. 3',
            comments: []
          },
          {
            id: 'vr3',
            type: 'recall',
            prompt: 'Nenne die wesentlichen Merkmale eines Verwaltungsakts nach § 35 S. 1 VwVfG.',
            answer: 'Hoheitliche Maßnahme einer Behörde auf dem Gebiet des öffentlichen Rechts zur Regelung eines Einzelfalls mit unmittelbarer Rechtswirkung nach außen.',
            keypoints: ['Hoheitliche Maßnahme einer Behörde', 'Öffentliches Recht', 'Regelung eines Einzelfalls', 'Unmittelbare Außenwirkung'],
            sourceRef: 'Kap. 1.1, S. 2',
            comments: []
          }
        ]
      },
      {
        id: 'c2',
        title: 'Verhältnismäßigkeitsprinzip',
        sourceRef: 'Kap. 1.2, S. 6',
        slides: [
          {
            id: 'vr4',
            type: 'info',
            text: 'Vier Stufen: Zweck, **geeignet**, **erforderlich**, **angemessen**.',
            subtext: 'Jeder staatliche Eingriff in Grundrechte muss dieses Prüfungsschema vollständig bestehen.',
            sourceRef: 'Kap. 1.2, S. 6',
            comments: [{ author: '@eselsbrücke', text: 'Z-G-E-A: Zweck, Geeignet, Erforderlich, Angemessen.' }]
          },
          {
            id: 'vr5',
            type: 'tap_choice',
            text: 'Wann gilt eine Maßnahme als „erforderlich“?',
            options: [
              'Wenn sie den Zweck irgendwie fördert',
              'Wenn kein milderes, gleich wirksames Mittel existiert',
              'Wenn die Behörde sie kostengünstig findet'
            ],
            correct_index: 1,
            fix: 'Erforderlichkeit verlangt das mildeste unter allen gleich wirksamen Mitteln.',
            sourceRef: 'Kap. 1.2, S. 7',
            comments: []
          },
          {
            id: 'vr6',
            type: 'recall',
            prompt: 'Wie lautet das 4-stufige Prüfungsschema der Verhältnismäßigkeit?',
            answer: '1. Legitimer Zweck, 2. Geeignetheit, 3. Erforderlichkeit (mildestes gleich wirksames Mittel), 4. Angemessenheit (Verhältnismäßigkeit i.e.S.).',
            keypoints: ['Legitimer Zweck', 'Geeignetheit', 'Erforderlichkeit', 'Angemessenheit'],
            sourceRef: 'Kap. 1.2, S. 6',
            comments: []
          }
        ]
      }
    ]
  }, null, 2);

  // =========================================================================
  // 4. DATA MODEL (A1) & LEARNING ENGINE (A2)
  // =========================================================================
  function createEmptyStore() {
    return {
      version: STORE_VERSION,
      activeDeckId: null,
      decks: [],
      conceptStates: {},
      slideSeenAt: {},
      userComments: {},
      attempts: [],
      savedRetries: {},
      choiceOrders: {},
      collections: []
    };
  }

  function normalizeTimestamp(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number' && isFinite(v)) return v;
    var p = Date.parse(v);
    return isFinite(p) ? p : null;
  }

  function normalizeConceptState(conceptId, raw) {
    var st = {
      conceptId: conceptId,
      stage: 0,
      dueAt: null,
      lastSeenAt: null,
      lastProgressAt: null,
      lastSessionId: null,
      intervalMs: null,
      huh: false,
      saved: false,
      huhSlides: {},
      savedSlides: {},
      sureWrong: false,
      pendingNextSession: false,
      deferredSessionId: null
    };
    if (!raw || typeof raw !== 'object') return st;
    var stageNum = Number(raw.stage);
    st.stage = (Math.floor(stageNum) === stageNum && stageNum >= 0 && stageNum <= 3) ? stageNum : 0;
    st.dueAt = normalizeTimestamp(raw.dueAt);
    st.lastSeenAt = normalizeTimestamp(raw.lastSeenAt);
    st.lastProgressAt = normalizeTimestamp(raw.lastProgressAt);
    st.lastSessionId = (typeof raw.lastSessionId === 'string' && raw.lastSessionId) ? raw.lastSessionId : null;
    st.intervalMs = (typeof raw.intervalMs === 'number' && isFinite(raw.intervalMs) && raw.intervalMs > 0) ? raw.intervalMs : null;
    // v10: Hä? und Merken gehören zur einzelnen Karte (Slide-ID → Zeitpunkt); huh/saved sagen nur,
    // ob im Thema irgendeine Karte markiert ist (für Wiederholung und Lernlogik).
    st.huhSlides = copySlideMarks(raw.huhSlides);
    st.savedSlides = copySlideMarks(raw.savedSlides);
    st.huh = Boolean(raw.huh) || Object.keys(st.huhSlides).length > 0;
    st.saved = Boolean(raw.saved) || Object.keys(st.savedSlides).length > 0;
    st.sureWrong = Boolean(raw.sureWrong);
    st.pendingNextSession = Boolean(raw.pendingNextSession);
    st.deferredSessionId = (typeof raw.deferredSessionId === 'string' && raw.deferredSessionId) ? raw.deferredSessionId : null;
    return st;
  }

  function copySlideMarks(raw) {
    var out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      Object.keys(raw).forEach(function (k) { if (k && raw[k]) out[k] = typeof raw[k] === 'number' ? raw[k] : 1; });
    }
    return out;
  }

  // ---- v10: Hä? und Merken pro Karte ---------------------------------------------------
  var MARK_KEYS = { huh: 'huhSlides', saved: 'savedSlides' };

  function isSlideMarked(st, kind, slideId) {
    var m = st && st[MARK_KEYS[kind]];
    return Boolean(m && slideId && m[slideId]);
  }

  function markedSlideIds(st, kind) {
    return Object.keys((st && st[MARK_KEYS[kind]]) || {});
  }

  /** Markiert genau diese Karte (oder hebt die Markierung auf); das Themen-Flag folgt automatisch. */
  function setSlideMark(st, kind, slideId, on, now) {
    var key = MARK_KEYS[kind];
    if (!st[key] || typeof st[key] !== 'object') st[key] = {};
    if (on) st[key][slideId] = now || Date.now();
    else delete st[key][slideId];
    st[kind] = Object.keys(st[key]).length > 0;
    return Boolean(on);
  }

  /**
   * Ältere Stände kannten Hä?/Merken nur pro Thema: die Markierung wandert auf die erste Frage des Themas.
   * Markierungen gelöschter Karten werden aufgeräumt.
   */
  function migrateConceptMarks(targetStore, concept) {
    var st = ensureConceptState(targetStore, concept.id);
    var ids = {};
    (concept.slides || []).forEach(function (sl) { ids[sl.id] = true; });
    ['huh', 'saved'].forEach(function (kind) {
      markedSlideIds(st, kind).forEach(function (id) { if (!ids[id]) setSlideMark(st, kind, id, false); });
      if (st[kind] && markedSlideIds(st, kind).length === 0) {
        var q = (concept.slides || []).filter(function (sl) { return sl.type !== 'info'; })[0] || (concept.slides || [])[0];
        if (q) setSlideMark(st, kind, q.id, true, 1);
        else st[kind] = false;
      }
    });
    return st;
  }

  function ensureConceptState(targetStore, conceptId) {
    if (!targetStore.conceptStates || typeof targetStore.conceptStates !== 'object') {
      targetStore.conceptStates = {};
    }
    targetStore.conceptStates[conceptId] = normalizeConceptState(conceptId, targetStore.conceptStates[conceptId]);
    return targetStore.conceptStates[conceptId];
  }

  // ---- B5: Prüfungsdatum ----------------------------------------------------
  /** 'YYYY-MM-DD' → Prüfungszeitpunkt (lokal, EXAM_HOUR Uhr) oder null. */
  function parseExamDate(iso) {
    if (typeof iso !== 'string') return null;
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (!m) return null;
    var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), EXAM_HOUR, 0, 0, 0);
    return isFinite(d.getTime()) ? d.getTime() : null;
  }

  // ---- v9: Sammlungen (Notebooks mit mehreren Decks) ----------------------------
  function findCollection(targetStore, id) {
    var cols = (targetStore && targetStore.collections) || [];
    for (var i = 0; i < cols.length; i++) if (cols[i].id === id) return cols[i];
    return null;
  }

  function createCollection(targetStore, title) {
    if (!Array.isArray(targetStore.collections)) targetStore.collections = [];
    var n = targetStore.collections.length + 1;
    var col = {
      id: generateUUID(),
      title: (typeof title === 'string' && title.trim()) ? title.trim() : 'Sammlung ' + n,
      examDate: null,
      inFeed: true,
      createdAt: Date.now()
    };
    targetStore.collections.push(col);
    return col;
  }

  function decksInCollection(targetStore, colId) {
    return (targetStore.decks || []).filter(function (d) { return d.collectionId === colId; });
  }

  /** Sammlung auflösen: die Decks bleiben erhalten und stehen danach ohne Sammlung da. */
  function removeCollection(targetStore, colId) {
    var cols = targetStore.collections || [];
    for (var i = 0; i < cols.length; i++) {
      if (cols[i].id === colId) {
        cols.splice(i, 1);
        decksInCollection(targetStore, colId).forEach(function (d) { d.collectionId = null; });
        return true;
      }
    }
    return false;
  }

  /** Ein Deck ist im Feed, wenn es selbst und seine Sammlung aktiv sind. */
  function isDeckActive(targetStore, deck) {
    if (!deck || !deck.inFeed) return false;
    var col = deck.collectionId ? findCollection(targetStore, deck.collectionId) : null;
    return !col || col.inFeed !== false;
  }

  /**
   * Welcher Prüfungstermin gilt für ein Deck: ein eigenes Datum, sonst das seiner Sammlung.
   * Bei einem Sammlungs-Datum planen alle Decks der Sammlung ohne eigenes Datum gemeinsam.
   */
  function examScopeForDeck(deck, targetStore) {
    if (!deck) return null;
    var own = parseExamDate(deck.examDate);
    if (own) return { key: deck.id, examAt: own, decks: [deck], label: deck.title, kind: 'deck' };
    var ts = targetStore || store;
    var col = deck.collectionId ? findCollection(ts, deck.collectionId) : null;
    var colAt = col ? parseExamDate(col.examDate) : null;
    if (!colAt) return null;
    var decks = decksInCollection(ts, col.id).filter(function (d) { return !parseExamDate(d.examDate); });
    return { key: 'col:' + col.id, examAt: colAt, decks: decks, label: col.title, kind: 'collection' };
  }

  /** Prüfungszeitpunkt eines Decks (eigenes Datum oder das der Sammlung) oder null. */
  function examAtForDeck(deck, targetStore) {
    var scope = examScopeForDeck(deck, targetStore);
    return scope ? scope.examAt : null;
  }

  /** Keine Fälligkeit hinter der Prüfung: zu späte Termine rücken auf die Mitte der Restzeit. */
  function clampDueToExam(dueAt, now, examAt) {
    if (dueAt === null || !examAt || now >= examAt || dueAt < examAt) return dueAt;
    return now + Math.floor((examAt - now) / 2);
  }

  function findDeckForConcept(targetStore, conceptId) {
    var decks = (targetStore && targetStore.decks) || [];
    for (var i = 0; i < decks.length; i++) {
      var cs = decks[i].concepts || [];
      for (var j = 0; j < cs.length; j++) if (cs[j].id === conceptId) return decks[i];
    }
    return null;
  }

  function startOfLocalDay(ms) {
    var d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  /**
   * B5: Lernplan bis zur Prüfung. Neue Konzepte werden über die Lerntage verteilt,
   * der letzte Tag vor der Prüfung bleibt fürs Wiederholen.
   */
  function computeExamPlan(deck, targetStore, nowMs) {
    return computeExamPlanForScope(examScopeForDeck(deck, targetStore), targetStore, nowMs);
  }

  /** Plan für eine Sammlung (nur deren Datum, alle Decks ohne eigenes Datum). */
  function computeCollectionPlan(col, targetStore, nowMs) {
    var at = col ? parseExamDate(col.examDate) : null;
    if (!at) return null;
    var decks = decksInCollection(targetStore, col.id).filter(function (d) { return !parseExamDate(d.examDate); });
    return computeExamPlanForScope({ key: 'col:' + col.id, examAt: at, decks: decks, label: col.title, kind: 'collection' }, targetStore, nowMs);
  }

  function computeExamPlanForScope(scope, targetStore, nowMs) {
    if (!scope) return null;
    var examAt = scope.examAt;
    var now = typeof nowMs === 'number' ? nowMs : Date.now();
    var concepts = [];
    scope.decks.forEach(function (d) { concepts = concepts.concat(d.concepts || []); });
    var deck = { concepts: concepts };
    var newCount = 0, openCount = 0;
    for (var i = 0; i < concepts.length; i++) {
      var st = ensureConceptState(targetStore, concepts[i].id);
      if (st.stage === 0) newCount++;
      if (st.stage < 3) openCount++;
    }
    if (now >= examAt) {
      return { examAt: examAt, past: true, daysLeft: 0, learnDays: 0, newCount: newCount, openCount: openCount, newPerDay: 0, introducedToday: 0, tooTight: false, scopeKey: scope.key, label: scope.label, kind: scope.kind };
    }
    var daysLeft = Math.round((startOfLocalDay(examAt) - startOfLocalDay(now)) / DAY_MS);
    var learnDays = Math.max(0, daysLeft - 1) + (daysLeft <= 1 ? 1 : 0);
    var introducedToday = countIntroducedOnDay(deck, targetStore, now);
    var toPlace = newCount + introducedToday;
    var newPerDay = learnDays > 0 ? Math.ceil(toPlace / learnDays) : toPlace;
    var tooTight = (newCount > 0 && daysLeft < 1) || newPerDay > MAX_NEW_PER_DAY || (openCount > 0 && daysLeft < 1);
    return {
      examAt: examAt, past: false, daysLeft: daysLeft, learnDays: learnDays,
      newCount: newCount, openCount: openCount, newPerDay: newPerDay,
      introducedToday: introducedToday, tooTight: tooTight,
      scopeKey: scope.key, label: scope.label, kind: scope.kind
    };
  }

  /** Anzahl der Konzepte eines Decks, deren allererster Versuch am Kalendertag von nowMs lag. */
  function countIntroducedOnDay(deck, targetStore, nowMs) {
    var ids = {};
    (deck.concepts || []).forEach(function (c) { ids[c.id] = true; });
    var first = {};
    var list = targetStore.attempts || [];
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      if (!ids[a.conceptId] || a.special) continue;
      if (first[a.conceptId] === undefined || a.timestamp < first[a.conceptId]) first[a.conceptId] = a.timestamp;
    }
    var day = startOfLocalDay(nowMs), n = 0;
    Object.keys(first).forEach(function (cid) { if (startOfLocalDay(first[cid]) === day) n++; });
    return n;
  }

  function describeExamPlan(plan) {
    if (!plan) return '';
    if (plan.past) return 'Prüfungstermin ist vorbei.';
    var dayTxt = plan.daysLeft === 0 ? 'Prüfung heute' : (plan.daysLeft === 1 ? 'Prüfung morgen' : 'Noch ' + plan.daysLeft + ' Tage');
    if (plan.tooTight) {
      return 'Zeit wird knapp: ' + plan.openCount + ' ' + (plan.openCount === 1 ? 'Konzept ist' : 'Konzepte sind') +
        ' noch offen (' + plan.newCount + ' davon nie gesehen). ' + dayTxt + ' – realistisch schaffst du nicht alles. Setz Schwerpunkte.';
    }
    return dayTxt + ' · ' + plan.openCount + ' offen · ' +
      (plan.newCount > 0 ? 'bis zu ' + plan.newPerDay + ' neue pro Tag' : 'alles eingeführt, jetzt festigen');
  }

  /**
   * A2-Übergangsfunktion, rein und deterministisch.
   * Erweiterungen: B1 (Vorab-Frage wirkt nicht negativ), B2 (unsicher hebt keine Stufe,
   * sicher+falsch merkt sich Vorrang), B5 (Intervalle enden vor der Prüfung).
   */
  function applyAttempt(state, attempt, nowMs, sessionId, options) {
    var opts = options || {};
    var next = normalizeConceptState(state.conceptId, state);
    var now = (typeof nowMs === 'number' && isFinite(nowMs)) ? nowMs : Date.now();
    var sess = sessionId || null;
    var res = attempt && attempt.result;
    var type = attempt && attempt.type;
    var conf = (attempt && attempt.confidence) || '';
    var examAt = opts.examAt || null;

    function schedule(intervalMs, progress) {
      var due = clampDueToExam(now + intervalMs, now, examAt);
      next.dueAt = due;
      if (progress) {
        next.lastProgressAt = now;
        next.lastSessionId = sess;
        next.intervalMs = due - now;
      }
    }
    // Erforderlicher Abstand für einen Aufstieg; verkürzt sich mit, wenn B5 die Intervalle kürzt
    function requiredGap(std) {
      if (next.intervalMs && next.intervalMs < std) return Math.min(std, Math.max(next.intervalMs, 4 * 3600000));
      return std;
    }
    function extendIfDue() {
      if (next.dueAt !== null && next.dueAt <= now) {
        next.dueAt = clampDueToExam(Math.max((next.lastProgressAt || now) + DAY_MS, now + DAY_MS), now, examAt);
      }
    }

    next.lastSeenAt = now;
    next.pendingNextSession = false;
    next.deferredSessionId = null;

    // B1: Die Schätzfrage vor der Erklärung führt das Konzept ein, ein Fehler zählt nicht negativ.
    if (attempt && attempt.pretest) {
      if (next.stage === 0) {
        next.stage = 1;
        schedule(DAY_MS, true);
      }
      return next;
    }

    if (res === 'wrong' || res === 'unknown') {
      next.stage = 1;
      next.sureWrong = (res === 'wrong' && conf === 'sure');
      schedule(DAY_MS, true);
      return next;
    }

    if (res === 'correct') {
      next.sureWrong = false;
      if (next.stage === 0) {
        next.stage = 1;
        schedule(DAY_MS, true);
        return next;
      }

      // Same-session repetitions are logged but NEVER raise stage
      if (sess && next.lastSessionId && next.lastSessionId === sess) {
        return next;
      }

      // B2: Ab Stufe 1 hebt "richtig, aber unsicher" keine Stufe – baldige Kontrolle statt Aufstieg
      if (conf === 'unsure') {
        next.dueAt = clampDueToExam(now + DAY_MS, now, examAt);
        return next;
      }

      var elapsed = now - (next.lastProgressAt || 0);

      if (next.stage === 1) {
        if (elapsed >= requiredGap(DAY_MS)) {
          next.stage = 2;
          schedule(3 * DAY_MS, true);
        } else {
          extendIfDue();
        }
        return next;
      }

      if (next.stage === 2) {
        if (elapsed >= requiredGap(2 * DAY_MS)) {
          // Freier Abruf (recall) oder selbst bewertete Klausuraufgabe (B6) heben auf Stufe 3
          if (SELF_RATED_TYPES[type]) {
            next.stage = 3;
            schedule(7 * DAY_MS, true);
          } else {
            next.stage = 2;
            schedule(3 * DAY_MS, true);
          }
        } else {
          extendIfDue();
        }
        return next;
      }

      if (next.stage === 3) {
        if (elapsed >= requiredGap(DAY_MS)) {
          next.stage = 3;
          schedule(7 * DAY_MS, true);
        } else {
          extendIfDue();
        }
        return next;
      }
    }

    return next;
  }

  function recordAttemptInStore(targetStore, params) {
    var now = (typeof params.now === 'number' && isFinite(params.now)) ? params.now : Date.now();
    var sess = params.sessionId !== undefined ? params.sessionId : currentSessionId;
    var attempt = {
      id: generateUUID(),
      conceptId: params.conceptId,
      slideId: params.slideId,
      timestamp: now,
      type: params.type,
      result: params.result,
      confidence: params.confidence || ''
    };
    if (params.pretest) attempt.pretest = true;
    if (params.special) attempt.special = params.special;
    if (!Array.isArray(targetStore.attempts)) targetStore.attempts = [];
    targetStore.attempts.push(attempt);

    var curr = ensureConceptState(targetStore, params.conceptId);
    // C3: Sonder-Slides werden protokolliert, verändern aber den Lernplan nicht
    if (params.special) return { attempt: attempt, state: curr, prevStage: curr.stage };

    var examAt = params.examAt !== undefined ? params.examAt : examAtForDeck(findDeckForConcept(targetStore, params.conceptId), targetStore);
    var updated = applyAttempt(curr, attempt, now, sess, { examAt: examAt });
    targetStore.conceptStates[params.conceptId] = updated;
    attempt.fromStage = curr.stage;
    attempt.toStage = updated.stage;
    return { attempt: attempt, state: updated, prevStage: curr.stage };
  }

  // ---- B7: Fortschritt je Deck ------------------------------------------------
  function computeDeckProgress(deck, targetStore) {
    var out = { never: 0, shaky: 0, building: 0, solid: 0, total: 0, mastery: 0 };
    if (!deck || !Array.isArray(deck.concepts)) return out;
    var sum = 0;
    for (var i = 0; i < deck.concepts.length; i++) {
      var st = ensureConceptState(targetStore, deck.concepts[i].id);
      out.total++;
      sum += st.stage;
      if (st.stage === 0) out.never++;
      else if (st.stage === 1) out.shaky++;
      else if (st.stage === 2) out.building++;
      else out.solid++;
    }
    out.mastery = out.total > 0 ? sum / (3 * out.total) : 0;
    return out;
  }

  // ---- v10: Tagesbilanz ------------------------------------------------------
  /**
   * „Heute“ gilt für den ganzen Kalendertag, auch wenn die App zwischendurch geschlossen war:
   * gezählt wird aus den gespeicherten Antworten (Schätzfragen und Sonder-Slides wie in der Sitzung nicht).
   * startStages: Stufe jedes heute geübten Themas zu Tagesbeginn.
   */
  function todayStats(targetStore, now) {
    var dayStart = startOfLocalDay(typeof now === 'number' ? now : Date.now());
    var out = { answered: 0, correct: 0, newLearned: 0, stageUps: 0, newlySolid: 0, startStages: {} };
    var list = (targetStore && targetStore.attempts) || [];
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      if (!a || typeof a.timestamp !== 'number' || a.timestamp < dayStart) continue;
      if (typeof a.fromStage === 'number' && !(a.conceptId in out.startStages)) out.startStages[a.conceptId] = a.fromStage;
      if (a.special) continue;
      if (!a.pretest) {
        out.answered += 1;
        if (a.result === 'correct') out.correct += 1;
      }
      if (typeof a.fromStage !== 'number' || typeof a.toStage !== 'number') continue;
      if (a.fromStage === 0 && a.toStage >= 1) out.newLearned += 1;
      if (a.toStage === 3 && a.fromStage < 3) out.newlySolid += 1;
      else if (a.toStage > a.fromStage && a.fromStage > 0) out.stageUps += 1;
    }
    return out;
  }

  /** Fortschritt der Decks, wie er zu Tagesbeginn war (heute geübte Themen auf ihrer Anfangsstufe). */
  function dayStartProgress(decks, targetStore, today) {
    var shadow = { conceptStates: {} };
    allConceptsOf(decks).concepts.forEach(function (c) {
      var st = ensureConceptState(targetStore, c.id);
      var start = today.startStages[c.id];
      shadow.conceptStates[c.id] = { stage: typeof start === 'number' ? start : st.stage };
    });
    return computeDeckProgress(allConceptsOf(decks), shadow);
  }

  // ---- B9: Abrufquote ---------------------------------------------------------
  function isoWeekKey(ms) {
    var d = new Date(ms);
    var t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    var day = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - day);
    var yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    var week = Math.ceil(((t - yearStart) / DAY_MS + 1) / 7);
    return { key: t.getUTCFullYear() + '-W' + ('0' + week).slice(-2), label: 'KW ' + week + '/' + t.getUTCFullYear() };
  }

  /**
   * Anteil richtiger erster Antworten auf Konzepte, die mindestens 2 Tage nicht gesehen wurden.
   * Freier Abruf (selbst bewertet) und Auswahlformate getrennt, je Kalenderwoche mit Fallzahl.
   */
  function computeRecallRate(deck, targetStore) {
    var ids = {};
    (deck && deck.concepts || []).forEach(function (c) { ids[c.id] = true; });
    var list = (targetStore.attempts || []).filter(function (a) { return ids[a.conceptId]; })
      .slice().sort(function (a, b) { return a.timestamp - b.timestamp; });
    var lastSeen = {}, weeks = {}, order = [];
    var total = { free: { n: 0, correct: 0 }, choice: { n: 0, correct: 0 } };
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      var prev = lastSeen[a.conceptId];
      lastSeen[a.conceptId] = a.timestamp;
      if (a.special || a.pretest || prev === undefined) continue;
      if (a.timestamp - prev < 2 * DAY_MS) continue;
      var wk = isoWeekKey(a.timestamp);
      if (!weeks[wk.key]) {
        weeks[wk.key] = { key: wk.key, label: wk.label, free: { n: 0, correct: 0 }, choice: { n: 0, correct: 0 } };
        order.push(wk.key);
      }
      var bucket = SELF_RATED_TYPES[a.type] ? 'free' : 'choice';
      weeks[wk.key][bucket].n++;
      total[bucket].n++;
      if (a.result === 'correct') { weeks[wk.key][bucket].correct++; total[bucket].correct++; }
    }
    return { weeks: order.map(function (k) { return weeks[k]; }), total: total };
  }

  // =========================================================================
  // 5. MILESTONE A5: INTELLIGENT FEED SELECTION ENGINE (FeedSelector)
  // =========================================================================
  function shuffledOrder(n, rng) {
    var indices = [];
    for (var i = 0; i < n; i++) indices.push(i);
    for (var j = indices.length - 1; j > 0; j--) {
      var k = Math.floor(rng() * (j + 1));
      var tmp = indices[j];
      indices[j] = indices[k];
      indices[k] = tmp;
    }
    return indices;
  }

  /**
   * Mischt die Antwortoptionen. Mit prevOrder (Reihenfolge beim letzten Mal) gilt bei Wiederholungen:
   * andere Reihenfolge UND die richtige Antwort steht an einer anderen Stelle – man lernt den Inhalt,
   * nicht die Position.
   */
  function shuffleChoiceOptions(options, correctIndex, rngFn, prevOrder) {
    var rng = typeof rngFn === 'function' ? rngFn : Math.random;
    var n = options.length;
    var indices = shuffledOrder(n, rng);
    var hasPrev = Array.isArray(prevOrder) && prevOrder.length === n && n >= 2;
    if (hasPrev) {
      var prevPos = prevOrder.indexOf(correctIndex);
      var tooSimilar = function (ord) {
        return ord.join(',') === prevOrder.join(',') || ord.indexOf(correctIndex) === prevPos;
      };
      for (var t = 0; t < 12 && tooSimilar(indices); t++) indices = shuffledOrder(n, rng);
      // Rückfall: alles um eine Stelle rotieren – jede Option (auch die richtige) wechselt garantiert den Platz
      if (tooSimilar(indices)) indices = prevOrder.slice(1).concat(prevOrder[0]);
    }
    var displayOptions = indices.map(function (origIdx) { return options[origIdx]; });
    var displayCorrectIndex = indices.indexOf(correctIndex);
    return { displayOptions: displayOptions, displayCorrectIndex: displayCorrectIndex, order: indices };
  }

  /** Mischt eine tap_choice-Slide und merkt sich die Reihenfolge für die nächste Wiederholung. */
  function shuffleForSlide(targetStore, slide, rngFn) {
    if (!targetStore.choiceOrders || typeof targetStore.choiceOrders !== 'object') targetStore.choiceOrders = {};
    var prev = slide.synthetic ? null : targetStore.choiceOrders[slide.id];
    var sh = shuffleChoiceOptions(slide.options, slide.correct_index, rngFn, prev);
    if (!slide.synthetic) targetStore.choiceOrders[slide.id] = sh.order;
    return sh;
  }

  function stripMarkup(str) {
    return String(str == null ? '' : str).replace(/\*\*(.+?)\*\*/g, '$1').trim();
  }

  /**
   * Deterministischer Feed-Selektor (A5), injizierbar mit nowFn und rngFn.
   * Nimmt ein Deck oder eine Liste aktiver Decks (C1) und wendet die Regeln deckübergreifend an.
   */
  function FeedSelector(deckOrDecks, storeRef, options) {
    var opts = options || {};
    var decks = Array.isArray(deckOrDecks) ? deckOrDecks.filter(Boolean) : (deckOrDecks ? [deckOrDecks] : []);
    this.decks = decks;
    if (decks.length === 1) {
      this.deck = decks[0];
    } else {
      var merged = [];
      for (var di = 0; di < decks.length; di++) merged = merged.concat(decks[di].concepts || []);
      this.deck = { id: 'feed:multi', concepts: merged };
    }
    this.conceptDeck = {};
    for (var dj = 0; dj < decks.length; dj++) {
      var dcs = decks[dj].concepts || [];
      for (var dk = 0; dk < dcs.length; dk++) this.conceptDeck[dcs[dk].id] = decks[dj];
    }
    this.store = storeRef;
    this.nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : function () { return Date.now(); };
    this.rngFn = typeof opts.rngFn === 'function' ? opts.rngFn : Math.random;
    this.freePractice = Boolean(opts.freePractice);
    this.sessionId = opts.sessionId || null;
    this.specials = Boolean(opts.specials);
    // v10: Aufwärmer – leichte Fragen aus Themen, die schon sitzen (zählen nicht für den Lernstand)
    this.warmups = Boolean(opts.warmups);
    this.warmupAtStep = opts.warmupAtStart || 0;
    this.wrongStreak = 0;

    this.servedCount = 0;
    this.lastConceptId = null;
    this.lastServedType = null;
    this.nonNewStreak = 0;
    this.sessionRetries = [];
    this.infoOnlyDoneConceptIds = {};
    this.freePracticeServed = {};
    this.pretestedIds = {};
    this.newStartedIds = {};
    this.nextSpecialAt = this.specials ? this._randomSpecialGap() : Infinity;
    this.nextWarmupAt = this.warmups ? this._randomWarmupGap() : Infinity;

    // FIX 4 (A5): Rescue persisted mid-session retries from previous reload (F5)
    if (this.store) {
      if (!this.store.savedRetries || typeof this.store.savedRetries !== 'object') {
        this.store.savedRetries = {};
      }
      var keys = [this.deck.id].concat(decks.map(function (d) { return d.id; }));
      for (var ki = 0; ki < keys.length; ki++) {
        var rescued = this.store.savedRetries[keys[ki]];
        if (Array.isArray(rescued) && rescued.length > 0) {
          for (var ri = 0; ri < rescued.length; ri++) {
            if (rescued[ri] && rescued[ri].conceptId) {
              ensureConceptState(this.store, rescued[ri].conceptId).pendingNextSession = true;
            }
          }
          this.store.savedRetries[keys[ki]] = [];
        }
      }
    }
  }

  FeedSelector.prototype._randomSpecialGap = function () {
    // C3: selten und unregelmäßig – alle 7 bis 13 Slides
    return this.servedCount + 7 + Math.floor(this.rngFn() * 7);
  };

  FeedSelector.prototype._syncSavedRetries = function () {
    if (!this.store) return;
    if (!this.store.savedRetries || typeof this.store.savedRetries !== 'object') {
      this.store.savedRetries = {};
    }
    this.store.savedRetries[this.deck.id] = this.sessionRetries.map(function (r) {
      return { conceptId: r.conceptId, triggerSlideId: r.triggerSlideId, priority: r.priority || 0 };
    });
  };

  /**
   * Plant eine Wiederholung frühestens nach 3 anderen Slides.
   * opts.priority > 0: sicher und falsch (B2) kommt zuerst. opts.followUp: Kontrolle nach der Vorab-Frage (B1).
   */
  FeedSelector.prototype.scheduleRetry = function (conceptId, triggerSlideId, opts) {
    if (!conceptId) return;
    var o = opts || {};
    for (var i = 0; i < this.sessionRetries.length; i++) {
      var ex = this.sessionRetries[i];
      if (ex.conceptId === conceptId) {
        if (triggerSlideId) ex.triggerSlideId = triggerSlideId;
        ex.priority = Math.max(ex.priority || 0, o.priority || 0);
        ex.followUp = Boolean(ex.followUp && o.followUp);
        this._syncSavedRetries();
        return;
      }
    }
    var queuedAt = this.servedCount;
    // e.g. queued after slide #1 -> slides #2, #3, #4 are other slides -> eligible at slide #5 (1 + 4)
    this.sessionRetries.push({
      conceptId: conceptId,
      queuedAtStep: queuedAt,
      eligibleAtStep: queuedAt + 4,
      triggerSlideId: triggerSlideId || null,
      priority: o.priority || 0,
      followUp: Boolean(o.followUp)
    });
    this._syncSavedRetries();
  };

  /** Leitet aus einer Antwort die Wiederholungsplanung ab (B1, B2). */
  FeedSelector.prototype._randomWarmupGap = function () {
    // gelegentlich: alle 8 bis 12 Slides, nur wenn gerade nichts Fälliges wartet
    return this.servedCount + 8 + Math.floor(this.rngFn() * 5);
  };

  /** Leichte Frage: Wiedererkennen aus einem Thema, das schon sitzt (notfalls im Aufbau). */
  FeedSelector.prototype._makeWarmup = function (now) {
    var self = this;
    function pool(minStage) {
      return (self.deck.concepts || []).filter(function (c) {
        var st = ensureConceptState(self.store, c.id);
        return c.id !== self.lastConceptId && !self._isConceptInRetries(c.id) && st.stage >= minStage && !st.sureWrong &&
          (c.slides || []).some(function (s) { return s.type !== 'info'; });
      });
    }
    var cands = pool(3);
    if (!cands.length) cands = pool(2);
    if (!cands.length) return null;
    var c = cands[Math.floor(this.rngFn() * cands.length)];
    var stage = ensureConceptState(this.store, c.id).stage;
    var allowed = (c.slides || []).filter(function (s) { return self._slideAllowed(s, stage) && s.type !== 'info'; });
    var easy = allowed.filter(function (s) { return PRETEST_TYPES[s.type]; });
    var slide = this._leastRecentlySeen(easy.length ? easy : allowed, null);
    if (!slide) return null;
    return this._buildServedPayload(c, slide, false, 'warmup', { special: 'warmup' });
  };

  FeedSelector.prototype.onAnswered = function (item, result, confidence) {
    // Serie falscher Antworten (Schätzfragen und Sonder-Slides zählen nicht)
    if (item && item.slide && !item.isPretest && !item.special) {
      this.wrongStreak = result === 'correct' ? 0 : this.wrongStreak + 1;
    }
    if (!item || !item.slide || item.special) return;
    if (item.isPretest) {
      this.scheduleRetry(item.conceptId, item.slide.id, { followUp: true });
      return;
    }
    if (result === 'wrong' || result === 'unknown') {
      this.scheduleRetry(item.conceptId, item.slide.id, { priority: (result === 'wrong' && confidence === 'sure') ? 2 : 0 });
    }
  };

  /** C1: Neue Sitzung im laufenden Feed – offene Wiederholungen wandern in die neue Sitzung. */
  FeedSelector.prototype.rollSession = function (newSessionId) {
    for (var i = 0; i < this.sessionRetries.length; i++) {
      var st = ensureConceptState(this.store, this.sessionRetries[i].conceptId);
      st.pendingNextSession = true;
      st.deferredSessionId = this.sessionId;
    }
    this.sessionRetries = [];
    this._syncSavedRetries();
    this.sessionId = newSessionId || null;
    this.nonNewStreak = 0;
  };

  FeedSelector.prototype._slideAllowed = function (s, stage) {
    return (s.minStage || 0) <= stage;
  };

  FeedSelector.prototype._pickVariantForConcept = function (concept, triggerSlideId, pickMode, conceptState, nowMs) {
    var self = this;
    var stage = conceptState ? conceptState.stage : 0;
    // B6: Anwendungsfälle und Klausuraufgaben erst ab ihrer Mindeststufe
    var slides = (concept.slides || []).filter(function (s) { return self._slideAllowed(s, stage); });
    if (slides.length === 0) return null;
    if (!this.store.slideSeenAt || typeof this.store.slideSeenAt !== 'object') {
      this.store.slideSeenAt = {};
    }

    var candidates = slides;
    var mode = pickMode || 'new';
    var now = typeof nowMs === 'number' ? nowMs : this.nowFn();

    // FIX 3 (A5): Avoid info-slide dead-ends on due/retry concepts
    if (mode === 'due' || mode === 'retry' || stage >= 1) {
      var interactive = slides.filter(function (s) { return s.type !== 'info'; });
      if (interactive.length > 0) candidates = interactive;
    }

    // Stufe 2, bereit für Stufe 3 (>= 2 Tage): freier Abruf oder Klausuraufgabe bevorzugen
    if (mode === 'due' && conceptState && conceptState.stage === 2 && (now - (conceptState.lastProgressAt || 0)) >= 2 * DAY_MS) {
      var recalls = candidates.filter(function (s) { return SELF_RATED_TYPES[s.type]; });
      if (recalls.length > 0) candidates = recalls;
    }

    return this._leastRecentlySeen(candidates, triggerSlideId);
  };

  FeedSelector.prototype._leastRecentlySeen = function (candidates, triggerSlideId) {
    var seenMap = this.store.slideSeenAt || {};
    var best = null;
    var bestScore = Infinity;
    for (var i = 0; i < candidates.length; i++) {
      var s = candidates[i];
      var seenAt = typeof seenMap[s.id] === 'number' ? seenMap[s.id] : 0;
      // Tie-break: if unseen (0) on a retry, slightly prefer a slide !== triggerSlideId
      var tiePenalty = (seenAt === 0 && triggerSlideId && s.id === triggerSlideId) ? 0.5 : 0;
      var score = seenAt + tiePenalty;
      if (score < bestScore) {
        bestScore = score;
        best = s;
      }
    }
    return best;
  };

  /**
   * B1: Ein neues Konzept beginnt mit einer Schätzfrage oder These; die Erklärung ist die Auflösung.
   * Liefert { slide, pretest, resolution }.
   */
  FeedSelector.prototype._pickNewSlide = function (concept, state, now) {
    var self = this;
    if (state.stage === 0 && !this.pretestedIds[concept.id]) {
      var pre = (concept.slides || []).filter(function (s) { return PRETEST_TYPES[s.type] && self._slideAllowed(s, 0); });
      if (pre.length > 0) {
        var info = null;
        for (var i = 0; i < concept.slides.length; i++) {
          if (concept.slides[i].type === 'info') { info = concept.slides[i]; break; }
        }
        return { slide: this._leastRecentlySeen(pre, null), pretest: true, resolution: info };
      }
    }
    var s = this._pickVariantForConcept(concept, null, 'new', state, now);
    return s ? { slide: s, pretest: false, resolution: null } : null;
  };

  FeedSelector.prototype._buildServedPayload = function (concept, slide, isRetry, sourceCategory, extra) {
    var now = this.nowFn();
    var ex = extra || {};
    if (!this.store.slideSeenAt || typeof this.store.slideSeenAt !== 'object') {
      this.store.slideSeenAt = {};
    }
    if (!slide.synthetic) this.store.slideSeenAt[slide.id] = now;
    if (ex.resolution) this.store.slideSeenAt[ex.resolution.id] = now;
    this.servedCount += 1;
    this.lastConceptId = concept.id;
    this.lastServedType = slide.type;

    // If concept has ONLY info slides, mark it done for this session and clear pendingNextSession so it doesn't loop
    var hasInteractive = (concept.slides || []).some(function (s) { return s.type !== 'info'; });
    if (!hasInteractive) {
      this.infoOnlyDoneConceptIds[concept.id] = true;
      ensureConceptState(this.store, concept.id).pendingNextSession = false;
    }

    var deck = this.conceptDeck[concept.id] || null;
    var item = {
      done: false,
      slide: slide,
      conceptId: concept.id,
      conceptTitle: concept.title,
      deckId: deck ? deck.id : null,
      isRetry: Boolean(isRetry),
      followUp: Boolean(ex.followUp),
      isPretest: Boolean(ex.pretest),
      resolutionInfo: ex.resolution || null,
      special: ex.special || null,
      sourceCategory: sourceCategory,
      resolved: slide.type === 'info',
      recallPhase: SELF_RATED_TYPES[slide.type] ? 'prompt' : null,
      isCorrect: null,
      guess: false
    };

    if (slide.type === 'tap_choice' && Array.isArray(slide.options)) {
      var shuffled = shuffleForSlide(this.store, slide, this.rngFn);
      item.displayOptions = shuffled.displayOptions;
      item.displayCorrectIndex = shuffled.displayCorrectIndex;
    }

    return item;
  };

  FeedSelector.prototype._isConceptInRetries = function (conceptId) {
    for (var i = 0; i < this.sessionRetries.length; i++) {
      if (this.sessionRetries[i].conceptId === conceptId) return true;
    }
    return false;
  };

  FeedSelector.prototype._findConceptById = function (conceptId) {
    if (!this.deck || !Array.isArray(this.deck.concepts)) return null;
    for (var i = 0; i < this.deck.concepts.length; i++) {
      if (this.deck.concepts[i].id === conceptId) return this.deck.concepts[i];
    }
    return null;
  };

  /** B5: Ist das Tageskontingent neuer Konzepte für das Deck dieses Konzepts erschöpft? */
  FeedSelector.prototype._newCapReached = function (conceptId, now, cache) {
    if (this.freePractice) return false;
    var deck = this.conceptDeck[conceptId];
    // v9: Termin des Decks oder seiner Sammlung; bei einer Sammlung teilen sich alle Decks das Kontingent
    var scope = examScopeForDeck(deck, this.store);
    if (!scope) return false;
    var key = scope.key;
    if (cache[key] === undefined) {
      var plan = computeExamPlanForScope(scope, this.store, now);
      if (!plan || plan.past) {
        cache[key] = false;
      } else {
        var started = this.newStartedIds[key] || {};
        var pendingStarted = 0;
        for (var cid in started) {
          if (Object.prototype.hasOwnProperty.call(started, cid) && ensureConceptState(this.store, cid).stage === 0) pendingStarted++;
        }
        cache[key] = (plan.introducedToday + pendingStarted) >= plan.newPerDay;
      }
    }
    return cache[key];
  };

  FeedSelector.prototype._isDueForSession = function (st, now) {
    var pendingHere = st.pendingNextSession && !(this.sessionId && st.deferredSessionId && st.deferredSessionId === this.sessionId);
    return pendingHere || (st.stage >= 1 && (st.dueAt === null || st.dueAt <= now));
  };

  /** Nächster fälliger Zeitpunkt im Feed (für die „Nichts fällig“-Slide). */
  FeedSelector.prototype.nextDueAt = function () {
    var min = null;
    var cs = this.deck.concepts || [];
    for (var i = 0; i < cs.length; i++) {
      var st = ensureConceptState(this.store, cs[i].id);
      if (st.stage >= 1 && st.dueAt !== null && (min === null || st.dueAt < min)) min = st.dueAt;
    }
    return min;
  };

  /** C3: Boss-Frage, Plot-Twist oder Querbezug aus bereits gelernten Konzepten. */
  FeedSelector.prototype._makeSpecial = function (now) {
    var self = this;
    var seen = (this.deck.concepts || []).filter(function (c) {
      return c.id !== self.lastConceptId && !self._isConceptInRetries(c.id) && ensureConceptState(self.store, c.id).stage >= 1;
    });
    if (seen.length === 0) return null;
    function allowed(c) {
      var stage = ensureConceptState(self.store, c.id).stage;
      return (c.slides || []).filter(function (s) { return self._slideAllowed(s, stage); });
    }
    var options = [];
    var bossPool = seen.filter(function (c) { return allowed(c).some(function (s) { return SELF_RATED_TYPES[s.type]; }); });
    if (bossPool.length) options.push('boss');
    var twistPool = seen.filter(function (c) { return allowed(c).some(function (s) { return s.type === 'swipe' && s.is_bullshit; }); });
    if (twistPool.length) options.push('twist');
    var allSeenTitles = {};
    (this.deck.concepts || []).forEach(function (c) {
      if (ensureConceptState(self.store, c.id).stage >= 1) allSeenTitles[c.title] = true;
    });
    var crossPool = seen.filter(function (c) { return (c.slides || []).some(function (s) { return s.type === 'info'; }); });
    if (crossPool.length && Object.keys(allSeenTitles).length >= 2) options.push('cross');
    if (options.length === 0) return null;

    var kind = options[Math.floor(this.rngFn() * options.length)];
    function pickConcept(pool) { return pool[Math.floor(self.rngFn() * pool.length)]; }

    if (kind === 'boss') {
      var bc = pickConcept(bossPool);
      var bs = this._leastRecentlySeen(allowed(bc).filter(function (s) { return SELF_RATED_TYPES[s.type]; }), null);
      return this._buildServedPayload(bc, bs, false, 'special', { special: 'boss' });
    }
    if (kind === 'twist') {
      var tc = pickConcept(twistPool);
      var ts = this._leastRecentlySeen(allowed(tc).filter(function (s) { return s.type === 'swipe' && s.is_bullshit; }), null);
      return this._buildServedPayload(tc, ts, false, 'special', { special: 'twist' });
    }
    var cc = pickConcept(crossPool);
    var info = (cc.slides || []).filter(function (s) { return s.type === 'info'; })[0];
    var others = Object.keys(allSeenTitles).filter(function (t) { return t !== cc.title; });
    var distractors = [];
    while (others.length && distractors.length < 2) {
      distractors.push(others.splice(Math.floor(this.rngFn() * others.length), 1)[0]);
    }
    var crossSlide = {
      id: 'cross::' + cc.id + '::' + this.servedCount,
      conceptId: cc.id,
      type: 'tap_choice',
      synthetic: true,
      text: '„' + stripMarkup(info.text) + '“ – zu welchem Konzept gehört das?',
      options: [cc.title].concat(distractors),
      correct_index: 0,
      fix: 'Das gehört zu „' + cc.title + '“.' + (info.subtext ? ' ' + info.subtext : ''),
      sourceRef: info.sourceRef || cc.sourceRef || '',
      comments: []
    };
    return this._buildServedPayload(cc, crossSlide, false, 'special', { special: 'cross' });
  };

  FeedSelector.prototype._pickFromPool = function (pool, mode, now, strict) {
    for (var i = 0; i < pool.length; i++) {
      var entry = pool[i];
      var pick = mode === 'new'
        ? this._pickNewSlide(entry.concept, entry.state, now)
        : (function (self) {
            var s = self._pickVariantForConcept(entry.concept, null, mode, entry.state, now);
            return s ? { slide: s, pretest: false, resolution: null } : null;
          })(this);
      if (!pick || !pick.slide) continue;
      // B1: nie zwei info-Slides direkt hintereinander
      if (strict && this.lastServedType === 'info' && pick.slide.type === 'info') continue;
      return { entry: entry, pick: pick };
    }
    return null;
  };

  FeedSelector.prototype._serve = function (found, category) {
    var c = found.entry.concept;
    if (found.pick.pretest) this.pretestedIds[c.id] = true;
    if (category === 'new') {
      var deck = this.conceptDeck[c.id];
      if (deck) {
        var sc = examScopeForDeck(deck, this.store);
        var sk = sc ? sc.key : deck.id;
        if (!this.newStartedIds[sk]) this.newStartedIds[sk] = {};
        this.newStartedIds[sk][c.id] = true;
      }
    }
    return this._buildServedPayload(c, found.pick.slide, false, category, {
      pretest: found.pick.pretest,
      resolution: found.pick.resolution
    });
  };

  FeedSelector.prototype.next = function () {
    if (!this.deck || !Array.isArray(this.deck.concepts) || this.deck.concepts.length === 0) {
      return { done: true, deferredCount: 0, deferredConceptIds: [] };
    }

    var self = this;
    var now = this.nowFn();
    var nextSlideNum = this.servedCount + 1;
    var concepts = this.deck.concepts;

    // v10: Kaltstart-Aufwärmer (1. oder 2. Karte) und Ventil nach einer Fehlerserie – je eine leichte Frage
    if (this.warmupAtStep && nextSlideNum >= this.warmupAtStep) {
      this.warmupAtStep = 0;
      var wStart = this._makeWarmup(now);
      if (wStart) return wStart;
    }
    if (this.warmups && this.wrongStreak >= WARMUP_AFTER_WRONG) {
      this.wrongStreak = 0;
      var wRelief = this._makeWarmup(now);
      if (wRelief) return wRelief;
    }

    // 1. PRIORITY 1: Eligible session retries (sure+wrong first, then oldest; never back-to-back)
    var eligibleRetryIdx = -1;
    for (var ri = 0; ri < this.sessionRetries.length; ri++) {
      var r = this.sessionRetries[ri];
      if (nextSlideNum >= r.eligibleAtStep && r.conceptId !== this.lastConceptId) {
        if (eligibleRetryIdx === -1) { eligibleRetryIdx = ri; continue; }
        var best = this.sessionRetries[eligibleRetryIdx];
        if ((r.priority || 0) > (best.priority || 0) ||
            ((r.priority || 0) === (best.priority || 0) && r.queuedAtStep < best.queuedAtStep)) {
          eligibleRetryIdx = ri;
        }
      }
    }

    if (eligibleRetryIdx !== -1) {
      var chosenRetry = this.sessionRetries.splice(eligibleRetryIdx, 1)[0];
      this._syncSavedRetries();
      var retryConcept = this._findConceptById(chosenRetry.conceptId);
      if (retryConcept) {
        var retryState = ensureConceptState(this.store, retryConcept.id);
        var retrySlide = this._pickVariantForConcept(retryConcept, chosenRetry.triggerSlideId, 'retry', retryState, now);
        if (retrySlide) {
          this.nonNewStreak += 1;
          return this._buildServedPayload(retryConcept, retrySlide, true, 'retry', { followUp: chosenRetry.followUp });
        }
      }
    }

    // 2. Build Due Pool & New Pool
    var allDue = [];
    var eligibleDue = [];
    var eligibleNew = [];
    var capCache = {};

    for (var ci = 0; ci < concepts.length; ci++) {
      var c = concepts[ci];
      if (!c.slides || c.slides.length === 0) continue;
      if (this._isConceptInRetries(c.id)) continue;

      var st = ensureConceptState(this.store, c.id);
      if (this._isDueForSession(st, now)) {
        allDue.push({ concept: c, state: st });
        if (c.id !== this.lastConceptId) {
          eligibleDue.push({ concept: c, state: st });
        }
      } else if (st.stage === 0 && !st.pendingNextSession) {
        if (!this.infoOnlyDoneConceptIds[c.id] && c.id !== this.lastConceptId && !this._newCapReached(c.id, now, capCache)) {
          eligibleNew.push({ concept: c, state: st });
        }
      }
    }

    // Sort Due: sicher+falsch (B2) -> pendingNextSession -> lowest stage -> longest overdue -> oldest lastSeenAt
    eligibleDue.sort(function (a, b) {
      var swA = a.state.sureWrong ? 0 : 1;
      var swB = b.state.sureWrong ? 0 : 1;
      if (swA !== swB) return swA - swB;
      var pendA = a.state.pendingNextSession ? 0 : 1;
      var pendB = b.state.pendingNextSession ? 0 : 1;
      if (pendA !== pendB) return pendA - pendB;
      if (a.state.stage !== b.state.stage) return a.state.stage - b.state.stage;
      var dueA = a.state.dueAt === null ? 0 : a.state.dueAt;
      var dueB = b.state.dueAt === null ? 0 : b.state.dueAt;
      if (dueA !== dueB) return dueA - dueB;
      var seenA = a.state.lastSeenAt === null ? 0 : a.state.lastSeenAt;
      var seenB = b.state.lastSeenAt === null ? 0 : b.state.lastSeenAt;
      return seenA - seenB;
    });

    // v10: gelegentlicher Aufwärmer – ebenfalls nur, wenn nichts Fälliges ansteht
    if (this.warmups && nextSlideNum >= this.nextWarmupAt && eligibleDue.length === 0) {
      this.nextWarmupAt = this._randomWarmupGap();
      var wSome = this._makeWarmup(now);
      if (wSome) return wSome;
    }

    // C3: Sonder-Slide nur, wenn gerade nichts Fälliges ansteht (verdrängt nie Fälliges)
    if (this.specials && nextSlideNum >= this.nextSpecialAt && eligibleDue.length === 0) {
      var sp = this._makeSpecial(now);
      this.nextSpecialAt = this._randomSpecialGap();
      if (sp) return sp;
    }

    // 3. PRIORITY 2 & 3: Due vs New (New rate-limited to at most every 3rd slide when due exists)
    function tryPools(strict) {
      if (allDue.length > 0) {
        if (eligibleNew.length > 0 && (self.nonNewStreak >= 2 || eligibleDue.length === 0)) {
          var fNew = self._pickFromPool(eligibleNew, 'new', now, strict);
          if (fNew) { self.nonNewStreak = 0; return self._serve(fNew, 'new'); }
        }
        if (eligibleDue.length > 0) {
          var fDue = self._pickFromPool(eligibleDue, 'due', now, strict);
          if (fDue) { self.nonNewStreak += 1; return self._serve(fDue, 'due'); }
        }
      } else if (eligibleNew.length > 0) {
        var fFree = self._pickFromPool(eligibleNew, 'new', now, strict);
        if (fFree) { self.nonNewStreak = 0; return self._serve(fFree, 'new'); }
      }
      return null;
    }
    var served = tryPools(true) || tryPools(false);
    if (served) return served;

    // Optional Free Practice fallback (only when user explicitly clicked "Freies Üben")
    if (this.freePractice) {
      var fpCandidates = concepts.filter(function (fc) {
        return fc.id !== self.lastConceptId && !self.freePracticeServed[fc.id] && fc.slides && fc.slides.length > 0;
      });
      for (var fi = 0; fi < fpCandidates.length; fi++) {
        var fpConcept = fpCandidates[fi];
        var fpState = ensureConceptState(this.store, fpConcept.id);
        var fpSlide = this._pickVariantForConcept(fpConcept, null, 'practice', fpState, now);
        if (!fpSlide || (this.lastServedType === 'info' && fpSlide.type === 'info' && fi < fpCandidates.length - 1)) continue;
        this.freePracticeServed[fpConcept.id] = true;
        this.nonNewStreak += 1;
        return this._buildServedPayload(fpConcept, fpSlide, false, 'practice');
      }
    }

    // 4. INSUFFICIENT SPACING -> DEFER REMAINING RETRIES TO NEXT SESSION (without corrupting dueAt!)
    var deferredIds = [];
    if (this.sessionRetries.length > 0) {
      for (var di = 0; di < this.sessionRetries.length; di++) {
        var rem = this.sessionRetries[di];
        var remState = ensureConceptState(this.store, rem.conceptId);
        remState.pendingNextSession = true;
        remState.deferredSessionId = this.sessionId;
        deferredIds.push(rem.conceptId);
      }
      this.sessionRetries = [];
      this._syncSavedRetries();
    }

    return {
      done: true,
      deferredCount: deferredIds.length,
      deferredConceptIds: deferredIds
    };
  };

  // =========================================================================
  // 6. MILESTONE A3: IMPORT VALIDATOR (+ B4 PHRASEN-FEHLERSCAN)
  // =========================================================================
  /** B4: Fehlerstelle einer tap_error-Slide; wrong_word bleibt als Alias für alte Decks gültig. */
  function getWrongPhrase(slide) {
    if (!slide) return '';
    if (typeof slide.wrong_phrase === 'string' && slide.wrong_phrase.trim()) return slide.wrong_phrase.trim();
    if (typeof slide.wrong_word === 'string' && slide.wrong_word.trim()) return slide.wrong_word.trim();
    return '';
  }

  function tokenizeSentence(text) {
    var parts = String(text == null ? '' : text).split(/(\s+)/);
    var words = [];
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i] || /^\s+$/.test(parts[i])) continue;
      var norm = normalizeWord(parts[i]);
      if (norm) words.push({ partIdx: i, norm: norm });
    }
    return { parts: parts, words: words };
  }

  function phraseMatchStarts(words, phraseWords) {
    var starts = [];
    for (var i = 0; i + phraseWords.length <= words.length; i++) {
      var ok = true;
      for (var j = 0; j < phraseWords.length; j++) {
        if (words[i + j].norm !== phraseWords[j]) { ok = false; break; }
      }
      if (ok) starts.push(i);
    }
    return starts;
  }

  function countPhraseOccurrences(text, phrase) {
    var pw = String(phrase || '').split(/\s+/).map(normalizeWord).filter(Boolean);
    if (pw.length === 0) return 0;
    return phraseMatchStarts(tokenizeSentence(text).words, pw).length;
  }

  /**
   * B4: Liefert die Wortteile des Satzes und die Indizes, die zum markierten Vorkommen
   * der Fehlerphrase gehören. Jedes Wort der Phrase zählt als Treffer, gleiche Wörter
   * an anderer Stelle nicht.
   */
  function findPhraseTargets(text, phrase, occurrence) {
    var tk = tokenizeSentence(text);
    var pw = String(phrase || '').split(/\s+/).map(normalizeWord).filter(Boolean);
    var targets = {};
    if (pw.length > 0) {
      var occ = (typeof occurrence === 'number' && occurrence >= 1) ? Math.floor(occurrence) : 1;
      var starts = phraseMatchStarts(tk.words, pw);
      var start = starts[occ - 1];
      if (start !== undefined) {
        for (var j = 0; j < pw.length; j++) targets[tk.words[start + j].partIdx] = true;
      }
    }
    return { parts: tk.parts, targets: targets };
  }

  var ImportValidator = {
    /**
     * options.existingSourceIds: Konzept-IDs, die schon im Ziel-Deck stehen (stückweiser Import).
     * Fehlen Konzepte der Liste, ist das nur dann ok, wenn die KI noch etwas in "remaining" ankündigt;
     * sie werden dann als "pending" zurückgegeben.
     */
    validateFullImport: function (rawText, options) {
      var opts = options || {};
      var existing = opts.existingSourceIds || {};
      var base = this.validateSlideImport(rawText);
      var data = null;
      try { data = JSON.parse(stripCodeFences(rawText)); } catch (err) { return base; }
      if (!data || !Array.isArray(data.conceptList) || data.conceptList.length === 0) {
        return { ok: false, errors: ['Feld "conceptList" fehlt: Ohne Konzeptliste kann die Vollständigkeit nicht geprüft werden.'].concat(base.errors), parsed: null };
      }
      var list = this.validateConceptList(JSON.stringify(data.conceptList));
      if (!list.ok) return { ok: false, errors: list.errors.concat(base.errors), parsed: null };
      var remaining = [].concat(data.remaining || []).join(', ').trim();
      var mustCover = list.concepts.filter(function (c) { return !existing[c.id]; });
      var full = this.validateSlideImport(rawText, { expectedConcepts: remaining ? [] : mustCover });
      var covered = {};
      (Array.isArray(data.concepts) ? data.concepts : []).forEach(function (c) {
        if (c && typeof c.id === 'string') covered[c.id.trim()] = true;
      });
      full.conceptList = list.concepts;
      full.remaining = remaining;
      full.covered = covered;
      full.pending = mustCover.filter(function (c) { return !covered[c.id]; });
      full.alreadyImported = list.concepts.filter(function (c) { return existing[c.id]; });
      return full;
    },

    validateConceptList: function (rawText) {
      var cleaned = stripCodeFences(rawText);
      if (!cleaned) return { ok: false, errors: ['Bitte füge zuerst eine JSON-Konzeptliste ein.'], concepts: [] };
      var parsed;
      try { parsed = JSON.parse(cleaned); } catch (err) {
        return { ok: false, errors: ['Ungültiges JSON: ' + err.message], concepts: [] };
      }
      var arr = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray(parsed.concepts) ? parsed.concepts : null);
      if (!arr || arr.length === 0) {
        return { ok: false, errors: ['Erwartet wird ein nicht-leeres JSON-Array (oder Objekt mit "concepts").'], concepts: [] };
      }
      var errors = [], seen = {}, concepts = [];
      for (var i = 0; i < arr.length; i++) {
        var c = arr[i], lbl = 'Konzept #' + (i + 1);
        if (!c || typeof c !== 'object') { errors.push(lbl + ': Kein gültiges Objekt.'); continue; }
        var id = typeof c.id === 'string' ? c.id.trim() : '';
        var title = typeof c.title === 'string' ? c.title.trim() : '';
        var sourceRef = typeof c.sourceRef === 'string' ? c.sourceRef.trim() : '';
        if (!id) errors.push(lbl + ': Fehlende "id".');
        else if (seen[id]) errors.push(lbl + ': Doppelte Konzept-ID "' + id + '".');
        else seen[id] = true;
        if (!title) errors.push(lbl + ': Fehlender "title".');
        if (!sourceRef) errors.push(lbl + ': Fehlende Skriptstelle ("sourceRef").');
        concepts.push({ id: id, title: title, sourceRef: sourceRef });
      }
      return { ok: errors.length === 0, errors: errors, concepts: errors.length === 0 ? concepts : [] };
    },

    validateSlideImport: function (rawText, options) {
      var opts = options || {};
      var expected = Array.isArray(opts.expectedConcepts) && opts.expectedConcepts.length > 0 ? opts.expectedConcepts : null;
      var cleaned = stripCodeFences(rawText);
      if (!cleaned) return { ok: false, errors: ['Bitte füge zuerst das Slide-JSON ein.'], parsed: null };

      var parsed;
      try { parsed = JSON.parse(cleaned); } catch (err) {
        var info = jsonStructureInfo(cleaned);
        if (info.truncated) {
          return { ok: false, truncated: true, errors: ['Der JSON-Text endet mittendrin (' + cleaned.length.toLocaleString('de-DE') + ' Zeichen) – die KI-Antwort wurde abgeschnitten. Schreib der KI „weiter“ und hänge die Antwort mit „Fortsetzung anhängen“ an, oder lass sie das Skript in Teilen liefern (steht so im Prompt).'], parsed: null };
        }
        if (info.extraAfterEnd) {
          return { ok: false, errors: ['Hier stehen zwei JSON-Antworten hintereinander. Bitte jede Antwort einzeln importieren (Ziel: dasselbe Deck).'], parsed: null };
        }
        return { ok: false, errors: ['Ungültiges JSON: ' + err.message], parsed: null };
      }

      if (Array.isArray(parsed)) {
        return {
          ok: false,
          errors: ['Flaches Slide-Array nicht zulässig: Schritt 2 erfordert ein Objekt mit "concepts": [...] und allen Pflichtvarianten je Konzept.'],
          parsed: null
        };
      }

      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.concepts) || parsed.concepts.length === 0) {
        return {
          ok: false,
          errors: ['Ungültige Struktur: JSON muss ein Objekt mit einem nicht-leeren "concepts"-Array sein.'],
          parsed: null
        };
      }

      var errors = [], seenConcepts = {}, seenSlides = {};

      for (var ci = 0; ci < parsed.concepts.length; ci++) {
        var c = parsed.concepts[ci], cLabel = 'Konzept #' + (ci + 1);
        if (!c || typeof c !== 'object') { errors.push(cLabel + ': Ungültiger Eintrag.'); continue; }

        var cid = typeof c.id === 'string' ? c.id.trim() : '';
        var cTitle = typeof c.title === 'string' ? c.title.trim() : '';
        if (!cid) errors.push(cLabel + ': Fehlende Konzept-ID ("id").');
        else if (seenConcepts[cid]) errors.push('Doppelte Konzept-ID "' + cid + '" im Import.');
        else seenConcepts[cid] = true;

        if (!cTitle) errors.push(cLabel + ': Fehlender Konzept-Titel ("title").');
        if (!Array.isArray(c.slides) || c.slides.length < 3) {
          errors.push('Konzept "' + (cid || cLabel) + '": Mindestens 3 Varianten (Slides) erforderlich.');
          if (!Array.isArray(c.slides)) continue;
        }

        var hasInfo = false, hasRecognition = false, hasRecall = false;
        for (var si = 0; si < c.slides.length; si++) {
          var s = c.slides[si], sLabel = 'Slide #' + (si + 1) + ' in "' + (cid || cLabel) + '"';
          if (!s || typeof s !== 'object') { errors.push(sLabel + ': Ungültiger Eintrag.'); continue; }

          var sid = typeof s.id === 'string' ? s.id.trim() : '';
          if (!sid) errors.push(sLabel + ': Fehlende Slide-ID ("id").');
          else if (seenSlides[sid]) errors.push('Doppelte Slide-ID "' + sid + '" im Import.');
          else seenSlides[sid] = true;

          var type = typeof s.type === 'string' ? s.type.trim() : '';
          if (!ALLOWED_TYPES[type]) { errors.push('Slide "' + (sid || sLabel) + '": Unbekannter Typ "' + type + '".'); continue; }

          if (type === 'info') {
            hasInfo = true;
            if (!(typeof s.text === 'string' && s.text.trim()) && !(typeof s.headline === 'string' && s.headline.trim())) {
              errors.push('Slide "' + (sid || sLabel) + '" (info): Feld "text" fehlt.');
            }
          } else if (type === 'swipe') {
            hasRecognition = true;
            if (typeof s.text !== 'string' || !s.text.trim()) errors.push('Slide "' + (sid || sLabel) + '" (swipe): Feld "text" fehlt.');
            if (typeof s.is_bullshit !== 'boolean') errors.push('Slide "' + (sid || sLabel) + '" (swipe): "is_bullshit" muss boolean sein.');
          } else if (type === 'tap_choice') {
            hasRecognition = true;
            if (typeof s.text !== 'string' || !s.text.trim()) errors.push('Slide "' + (sid || sLabel) + '" (tap_choice): Feld "text" fehlt.');
            var optsArr = Array.isArray(s.options) ? s.options : [];
            var validOpts = optsArr.filter(function (o) { return typeof o === 'string' && o.trim().length > 0; });
            if (validOpts.length < 2 || validOpts.length !== optsArr.length) {
              errors.push('Slide "' + (sid || sLabel) + '" (tap_choice): Mind. 2 nicht-leere Optionen nötig.');
            } else {
              var idx = s.correct_index;
              if (typeof idx !== 'number' || Math.floor(idx) !== idx || idx < 0 || idx >= optsArr.length) {
                errors.push('Slide "' + (sid || sLabel) + '" (tap_choice): Ungültiger correct_index (' + String(idx) + ').');
              }
            }
          } else if (type === 'tap_error') {
            hasRecognition = true;
            var tStr = typeof s.text === 'string' ? s.text.trim() : '';
            var wStr = getWrongPhrase(s);
            if (!tStr) errors.push('Slide "' + (sid || sLabel) + '" (tap_error): Feld "text" fehlt.');
            if (!wStr) errors.push('Slide "' + (sid || sLabel) + '" (tap_error): Feld "wrong_phrase" fehlt.');
            if (s.wrong_occurrence !== undefined && !(typeof s.wrong_occurrence === 'number' && Math.floor(s.wrong_occurrence) === s.wrong_occurrence && s.wrong_occurrence >= 1)) {
              errors.push('Slide "' + (sid || sLabel) + '" (tap_error): "wrong_occurrence" muss eine ganze Zahl ab 1 sein.');
            } else if (tStr && wStr) {
              var occCount = countPhraseOccurrences(tStr, wStr);
              var wantOcc = s.wrong_occurrence || 1;
              if (occCount === 0) {
                errors.push('Slide "' + (sid || sLabel) + '" (tap_error): Fehlerstelle "' + wStr + '" kommt im Text nicht vor.');
              } else if (wantOcc > occCount) {
                errors.push('Slide "' + (sid || sLabel) + '" (tap_error): "wrong_occurrence" ' + wantOcc + ', aber "' + wStr + '" kommt nur ' + occCount + 'x vor.');
              }
            }
          } else if (type === 'exam_task') {
            // B6: klausurnahe Aufgabe – zählt nicht als Pflichtvariante, wird aber geprüft
            var taskStr = typeof s.task === 'string' ? s.task.trim() : (typeof s.prompt === 'string' ? s.prompt.trim() : '');
            if (!taskStr) errors.push('Slide "' + (sid || sLabel) + '" (exam_task): Feld "task" fehlt.');
            if (typeof s.solution !== 'string' || !s.solution.trim()) errors.push('Slide "' + (sid || sLabel) + '" (exam_task): Feld "solution" (Musterlösung) fehlt.');
            if (s.rubric !== undefined && !Array.isArray(s.rubric)) errors.push('Slide "' + (sid || sLabel) + '" (exam_task): "rubric" muss eine Liste sein.');
          } else if (type === 'recall') {
            hasRecall = true;
            if (typeof s.prompt !== 'string' || !s.prompt.trim()) errors.push('Slide "' + (sid || sLabel) + '" (recall): Feld "prompt" fehlt.');
            if (typeof s.answer !== 'string' || !s.answer.trim()) errors.push('Slide "' + (sid || sLabel) + '" (recall): Feld "answer" fehlt.');
            var kps = Array.isArray(s.keypoints) ? s.keypoints.filter(function (k) { return typeof k === 'string' && k.trim(); }) : [];
            if (kps.length < 1) errors.push('Slide "' + (sid || sLabel) + '" (recall): Mind. 1 Keypoint nötig.');
          }
        }

        if (!hasInfo) {
          errors.push('Konzept "' + (cid || cLabel) + '": Mindestens 1 Erklärungs-Slide (type: "info") erforderlich.');
        }
        if (!hasRecognition) {
          errors.push('Konzept "' + (cid || cLabel) + '": Mindestens 1 Wiedererkennen-Slide ("swipe", "tap_error" oder "tap_choice") erforderlich.');
        }
        if (!hasRecall) {
          errors.push('Konzept "' + (cid || cLabel) + '": Mindestens 1 freie Abruf-Slide (type: "recall") erforderlich.');
        }
      }

      if (expected) {
        for (var ei = 0; ei < expected.length; ei++) {
          var ec = expected[ei];
          if (!seenConcepts[ec.id]) {
            errors.push('Fehlendes Konzept aus der Konzeptliste: "' + ec.id + '" (' + ec.title + ') nicht abgedeckt.');
          }
        }
      }

      return { ok: errors.length === 0, errors: errors, parsed: errors.length === 0 ? parsed : null };
    }
  };

  // =========================================================================
  // 7. STORE PERSISTENCE, IMPORT, APPEND & LEGACY MIGRATION
  // =========================================================================
  function normalizeComments(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var c = raw[i];
      if (!c || typeof c !== 'object') continue;
      var txt = typeof c.text === 'string' ? c.text.trim() : '';
      if (!txt) continue;
      var auth = typeof c.author === 'string' && c.author.trim() ? c.author.trim() : '@hinweis';
      out.push({ author: auth, text: txt });
    }
    return out;
  }

  function buildSlide(raw, deckId, conceptId, fallbackSourceId) {
    var type = String(raw.type || '').trim();
    var s = {
      id: deckId + '::s::' + generateUUID(),
      sourceId: (typeof raw.id === 'string' && raw.id.trim()) ? raw.id.trim() : fallbackSourceId,
      conceptId: conceptId,
      type: type,
      sourceRef: typeof raw.sourceRef === 'string' ? raw.sourceRef.trim() : '',
      comments: normalizeComments(raw.comments)
    };
    if (type === 'info') {
      s.text = typeof raw.text === 'string' && raw.text.trim() ? raw.text.trim() : String(raw.headline || '').trim();
      s.subtext = typeof raw.subtext === 'string' ? raw.subtext.trim() : (raw.headline && raw.text ? raw.text.trim() : '');
      if (raw.headline && raw.text && !raw.subtext) {
        s.text = raw.headline.trim();
        s.subtext = raw.text.trim();
      }
    } else if (type === 'swipe') {
      s.text = String(raw.text || '').trim();
      s.is_bullshit = Boolean(raw.is_bullshit);
      s.fix = typeof raw.fix === 'string' ? raw.fix.trim() : '';
    } else if (type === 'tap_error') {
      s.text = String(raw.text || '').trim();
      s.wrong_phrase = getWrongPhrase(raw);
      s.wrong_occurrence = (typeof raw.wrong_occurrence === 'number' && raw.wrong_occurrence >= 1) ? Math.floor(raw.wrong_occurrence) : 1;
      s.fix = typeof raw.fix === 'string' ? raw.fix.trim() : '';
    } else if (type === 'exam_task') {
      s.task = String(raw.task || raw.prompt || '').trim();
      s.solution = String(raw.solution || '').trim();
      s.rubric = (Array.isArray(raw.rubric) ? raw.rubric : []).map(function (k) { return String(k).trim(); }).filter(Boolean);
      s.format = typeof raw.format === 'string' ? raw.format.trim() : '';
      s.minStage = 2;
    } else if (type === 'tap_choice') {
      s.text = String(raw.text || '').trim();
      s.options = (raw.options || []).map(function (o) { return String(o).trim(); });
      s.correct_index = Number(raw.correct_index);
      s.fix = typeof raw.fix === 'string' ? raw.fix.trim() : '';
    } else if (type === 'recall') {
      s.prompt = String(raw.prompt || '').trim();
      s.answer = String(raw.answer || '').trim();
      s.keypoints = (raw.keypoints || []).map(function (k) { return String(k).trim(); }).filter(Boolean);
    }
    // B6: Anwendungsfälle erscheinen erst ab Stufe 2
    if (raw.apply === true && type !== 'info') s.minStage = 2;
    return s;
  }

  function importDeckIntoStore(targetStore, parsedDeck, options) {
    var opts = options || {};
    var existingDeck = null;
    if (opts.appendToDeckId) {
      for (var i = 0; i < targetStore.decks.length; i++) {
        if (targetStore.decks[i].id === opts.appendToDeckId) {
          existingDeck = targetStore.decks[i];
          break;
        }
      }
    }
    var deckId = existingDeck ? existingDeck.id : generateUUID();
    var addedConcepts = [];
    var skipped = [];
    // v9: Beim stückweisen Import nichts doppelt anlegen, was schon im Deck steht
    var known = {};
    if (existingDeck) (existingDeck.concepts || []).forEach(function (c) { if (c.sourceId) known[c.sourceId] = true; });

    var rawConcepts = parsedDeck.concepts || [];
    for (var ci = 0; ci < rawConcepts.length; ci++) {
      var rc = rawConcepts[ci];
      var srcId = (typeof rc.id === 'string' && rc.id.trim()) ? rc.id.trim() : '';
      if (srcId && known[srcId]) { skipped.push(srcId); continue; }
      var cid = deckId + '::c::' + generateUUID();
      var cRef = typeof rc.sourceRef === 'string' ? rc.sourceRef.trim() : '';
      var slides = [];
      var rawSlides = rc.slides || [];
      for (var si = 0; si < rawSlides.length; si++) {
        var sl = buildSlide(rawSlides[si], deckId, cid, 's' + (si + 1));
        if (!sl.sourceRef && cRef) sl.sourceRef = cRef;
        slides.push(sl);
      }
      addedConcepts.push({
        id: cid,
        sourceId: (typeof rc.id === 'string' && rc.id.trim()) ? rc.id.trim() : ('c' + (ci + 1)),
        title: (typeof rc.title === 'string' && rc.title.trim()) ? rc.title.trim() : ('Konzept ' + (ci + 1)),
        sourceRef: cRef,
        slides: slides
      });
      ensureConceptState(targetStore, cid);
    }

    if (existingDeck) {
      existingDeck.concepts = existingDeck.concepts.concat(addedConcepts);
      if (opts.activate !== false) {
        targetStore.activeDeckId = existingDeck.id;
        existingDeck.inFeed = true;
      }
      return { deck: existingDeck, addedConcepts: addedConcepts, appended: true, skipped: skipped };
    }

    var deckTitle = (typeof opts.titleOverride === 'string' && opts.titleOverride.trim())
      ? opts.titleOverride.trim()
      : ((typeof parsedDeck.title === 'string' && parsedDeck.title.trim()) ? parsedDeck.title.trim() : 'Neues Deck');

    var newDeck = {
      id: deckId,
      title: deckTitle,
      examDate: null,
      inFeed: opts.activate !== false,
      collectionId: (opts.collectionId && findCollection(targetStore, opts.collectionId)) ? opts.collectionId : null,
      createdAt: Date.now(),
      concepts: addedConcepts
    };
    targetStore.decks.push(newDeck);
    if (opts.activate !== false || !targetStore.activeDeckId) {
      targetStore.activeDeckId = newDeck.id;
    }
    return { deck: newDeck, addedConcepts: addedConcepts, appended: false };
  }

  function deleteDeckFromStore(targetStore, deckId) {
    var idx = -1;
    for (var i = 0; i < targetStore.decks.length; i++) {
      if (targetStore.decks[i].id === deckId) { idx = i; break; }
    }
    if (idx === -1) return false;
    var deck = targetStore.decks[idx];
    var removedConcepts = {};
    for (var ci = 0; ci < (deck.concepts || []).length; ci++) {
      var c = deck.concepts[ci];
      removedConcepts[c.id] = true;
      delete targetStore.conceptStates[c.id];
      for (var si = 0; si < (c.slides || []).length; si++) {
        delete targetStore.userComments[c.slides[si].id];
        if (targetStore.slideSeenAt) delete targetStore.slideSeenAt[c.slides[si].id];
        if (targetStore.choiceOrders) delete targetStore.choiceOrders[c.slides[si].id];
      }
    }
    targetStore.attempts = (targetStore.attempts || []).filter(function (a) {
      return !removedConcepts[a.conceptId];
    });
    if (targetStore.savedRetries) delete targetStore.savedRetries[deckId];
    targetStore.decks.splice(idx, 1);
    if (targetStore.activeDeckId === deckId) {
      targetStore.activeDeckId = targetStore.decks.length > 0 ? targetStore.decks[0].id : null;
    }
    return true;
  }

  function saveStore(targetStore, key) {
    var ok = SafeStorage.setItem(key || STORE_KEY, JSON.stringify(targetStore));
    // v12-5: Änderungen am echten Stand für den Geräte-Sync vormerken
    if ((!key || key === STORE_KEY) && targetStore === store) syncNoteChange();
    return ok;
  }

  function loadStore(key) {
    var raw = SafeStorage.getItem(key || STORE_KEY);
    if (!raw) return null;
    return parseStoreText(raw);
  }

  // ---- v12: Absicherung beim Laden (gespeicherte Daten und Sicherungsdateien) ----
  var UNSAFE_KEYS = { '__proto__': true, 'constructor': true, 'prototype': true };

  /** Kopiert eine Zuordnung Schlüssel → Wert; ungültige Werte (Rückgabe undefined) und gefährliche Schlüssel fallen weg. */
  function safeMap(raw, fix) {
    var out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    Object.keys(raw).forEach(function (k) {
      if (UNSAFE_KEYS[k]) return;
      var v = fix(raw[k]);
      if (v !== undefined) out[k] = v;
    });
    return out;
  }

  /** Bringt die Felder einer Karte in die Form, die die Darstellung erwartet. false = Karte unbrauchbar. */
  function coerceSlideFields(sl) {
    ['text', 'subtext', 'prompt', 'answer', 'fix', 'task', 'solution', 'sourceRef', 'wrong_phrase', 'wrong_word'].forEach(function (k) {
      if (sl[k] != null && typeof sl[k] !== 'string') sl[k] = String(sl[k]);
    });
    if (sl.id != null && typeof sl.id !== 'string') sl.id = String(sl.id);
    ['keypoints', 'rubric'].forEach(function (k) {
      if (sl[k] == null) return;
      sl[k] = Array.isArray(sl[k]) ? sl[k].filter(function (x) { return x != null; }).map(String) : [];
    });
    if (Array.isArray(sl.comments)) {
      sl.comments = sl.comments.filter(function (c) { return c && typeof c === 'object' && typeof c.text === 'string'; });
    }
    if (sl.type === 'tap_choice') {
      if (!Array.isArray(sl.options) || sl.options.length < 2) return false;
      sl.options = sl.options.map(function (o) { return String(o == null ? '' : o); });
      var ci = Number(sl.correct_index);
      if (!Number.isInteger(ci) || ci < 0 || ci >= sl.options.length) return false;
      sl.correct_index = ci;
    }
    if (sl.type === 'swipe') sl.is_bullshit = sl.is_bullshit === true || sl.is_bullshit === 'true';
    if (sl.wrong_occurrence != null && !Number.isInteger(sl.wrong_occurrence)) sl.wrong_occurrence = parseInt(sl.wrong_occurrence, 10) || 1;
    return true;
  }

  /** v12: prüft und bereinigt gespeicherte Daten – auch aus einer Sicherungsdatei. null bei ungültigen Daten. */
  function parseStoreText(raw) {
    try {
      var parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.decks)) return null;

      var clean = createEmptyStore();
      for (var di = 0; di < parsed.decks.length; di++) {
        var d = parsed.decks[di];
        if (!d || typeof d !== 'object' || !Array.isArray(d.concepts)) continue;
        var deckId = (typeof d.id === 'string' && d.id) ? d.id : generateUUID();
        var cleanConcepts = [];
        for (var ci = 0; ci < d.concepts.length; ci++) {
          var c = d.concepts[ci];
          if (!c || typeof c !== 'object' || !Array.isArray(c.slides)) continue;
          var cid = (typeof c.id === 'string' && c.id) ? c.id : (deckId + '::c::' + generateUUID());
          var cleanSlides = [];
          for (var si = 0; si < c.slides.length; si++) {
            var s = c.slides[si];
            if (!s || typeof s !== 'object' || !ALLOWED_TYPES[s.type]) continue;
            var sl = Object.assign({}, s);
            // v12: Felder in die erwartete Form bringen – kaputte Daten (z. B. aus einer fremden Sicherung) dürfen nichts abstürzen lassen
            if (!coerceSlideFields(sl)) continue;
            if (!sl.id) sl.id = deckId + '::s::' + generateUUID();
            sl.conceptId = cid;
            if (!Array.isArray(sl.comments)) sl.comments = [];
            // B4: alte Decks mit wrong_word weiter nutzbar
            if (sl.type === 'tap_error' && !sl.wrong_phrase) sl.wrong_phrase = getWrongPhrase(sl);
            if (sl.type === 'exam_task' && !sl.minStage) sl.minStage = 2;
            cleanSlides.push(sl);
          }
          if (cleanSlides.length > 0) {
            cleanConcepts.push({
              id: cid,
              sourceId: c.sourceId || '',
              title: (typeof c.title === 'string' && c.title) ? c.title : 'Konzept',
              sourceRef: typeof c.sourceRef === 'string' ? c.sourceRef : '',
              slides: cleanSlides
            });
          }
        }
        if (cleanConcepts.length > 0) {
          clean.decks.push({
            id: deckId,
            title: (typeof d.title === 'string' && d.title) ? d.title : 'Deck',
            examDate: (typeof d.examDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.examDate)) ? d.examDate : null,
            // C1: ältere Stände kannten nur ein aktives Deck – nur dieses startet im Feed
            inFeed: typeof d.inFeed === 'boolean' ? d.inFeed : (d.id === parsed.activeDeckId),
            collectionId: (typeof d.collectionId === 'string' && d.collectionId) ? d.collectionId : null,
            createdAt: typeof d.createdAt === 'number' ? d.createdAt : Date.now(),
            concepts: cleanConcepts
          });
        }
      }
      if (clean.decks.length === 0) return null;

      var rawStates = (parsed.conceptStates && typeof parsed.conceptStates === 'object') ? parsed.conceptStates : {};
      Object.keys(rawStates).forEach(function (cid) {
        if (UNSAFE_KEYS[cid]) return;
        clean.conceptStates[cid] = normalizeConceptState(cid, rawStates[cid]);
      });
      clean.decks.forEach(function (d) {
        d.concepts.forEach(function (c) { migrateConceptMarks(clean, c); });
      });

      clean.slideSeenAt = safeMap(parsed.slideSeenAt, function (v) { return typeof v === 'number' && isFinite(v) ? v : undefined; });
      clean.userComments = safeMap(parsed.userComments, function (list) {
        if (!Array.isArray(list)) return undefined;
        var notes = list.filter(function (n) { return n && typeof n === 'object' && typeof n.text === 'string'; }).map(function (n) {
          return Object.assign({}, n, { id: typeof n.id === 'string' && n.id ? n.id : generateUUID() });
        });
        return notes.length ? notes : undefined;
      });
      if (Array.isArray(parsed.attempts)) {
        clean.attempts = parsed.attempts.filter(function (a) {
          return a && typeof a === 'object' && typeof a.conceptId === 'string' && typeof a.timestamp === 'number' && isFinite(a.timestamp);
        });
      }
      clean.savedRetries = safeMap(parsed.savedRetries, function (list) {
        return Array.isArray(list) ? list.filter(function (r) { return r && typeof r === 'object' && typeof r.conceptId === 'string'; }) : undefined;
      });
      clean.choiceOrders = safeMap(parsed.choiceOrders, function (order) {
        return Array.isArray(order) && order.every(function (x) { return Number.isInteger(x) && x >= 0; }) ? order : undefined;
      });
      // v9: Sammlungen übernehmen; Decks mit unbekannter Sammlung stehen danach ohne Sammlung da
      if (Array.isArray(parsed.collections)) {
        parsed.collections.forEach(function (c) {
          if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !c.id) return;
          clean.collections.push({
            id: c.id,
            title: (typeof c.title === 'string' && c.title.trim()) ? c.title.trim() : 'Sammlung',
            examDate: parseExamDate(c.examDate) ? c.examDate : null,
            inFeed: c.inFeed !== false,
            createdAt: typeof c.createdAt === 'number' ? c.createdAt : Date.now()
          });
        });
      }
      clean.decks.forEach(function (d) {
        if (d.collectionId && !findCollection(clean, d.collectionId)) d.collectionId = null;
      });

      if (parsed.legacyV3Imported) clean.legacyV3Imported = true;
      var foundActive = clean.decks.some(function (d) { return d.id === parsed.activeDeckId; });
      clean.activeDeckId = foundActive ? parsed.activeDeckId : clean.decks[0].id;
      if (!clean.decks.some(function (d) { return d.inFeed; })) {
        clean.decks.forEach(function (d) { if (d.id === clean.activeDeckId) d.inFeed = true; });
      }
      return clean;
    } catch (err) {
      return null;
    }
  }

  function toIdSet(raw) {
    var set = {};
    if (Array.isArray(raw)) {
      for (var i = 0; i < raw.length; i++) {
        if (typeof raw[i] === 'string' && raw[i]) set[raw[i]] = true;
      }
    } else if (raw && typeof raw === 'object') {
      Object.keys(raw).forEach(function (k) { if (raw[k]) set[k] = true; });
    }
    return set;
  }

  /**
   * FIX 1 (A1): Real Legacy Storage Migration (v1 combined or separate keys -> brainfeed_store_v2).
   */
  function migrateLegacyStorage(storageRef) {
    var stg = storageRef || SafeStorage;
    try {
      var rawDeck = null, rawHuh = null, rawSaved = null, rawComments = null;

      // a) Check combined v1 keys
      var combinedKeys = ['brainfeed_store_v1', 'brainfeed_state_v1', 'brainfeed_v1'];
      for (var ci = 0; ci < combinedKeys.length; ci++) {
        var rawComb = stg.getItem(combinedKeys[ci]);
        if (!rawComb) continue;
        try {
          var parsedComb = JSON.parse(rawComb);
          if (parsedComb && typeof parsedComb === 'object') {
            rawDeck = parsedComb.deck || parsedComb.slides || (Array.isArray(parsedComb.concepts) ? parsedComb : null);
            rawHuh = parsedComb.huh || null;
            rawSaved = parsedComb.saved || null;
            rawComments = parsedComb.userComments || parsedComb.comments || null;
            if (rawDeck) break;
          }
        } catch (e) {}
      }

      // b) Check separate legacy keys if no combined payload found
      if (!rawDeck) {
        var deckStr = stg.getItem('brainfeed_deck') || stg.getItem('brainfeed_slides');
        if (deckStr) {
          try { rawDeck = JSON.parse(deckStr); } catch (e) { rawDeck = null; }
        }
        var huhStr = stg.getItem('brainfeed_huh');
        if (huhStr) { try { rawHuh = JSON.parse(huhStr); } catch (e) {} }
        var savedStr = stg.getItem('brainfeed_saved');
        if (savedStr) { try { rawSaved = JSON.parse(savedStr); } catch (e) {} }
        var commStr = stg.getItem('brainfeed_comments') || stg.getItem('brainfeed_user_comments');
        if (commStr) { try { rawComments = JSON.parse(commStr); } catch (e) {} }
      }

      if (!rawDeck) return { migrated: false, store: null };

      var parsedDeck = { title: 'Migriertes Deck', concepts: [] };
      if (Array.isArray(rawDeck)) {
        var validSlides = rawDeck.filter(function (s) { return s && typeof s === 'object' && ALLOWED_TYPES[s.type]; });
        if (validSlides.length === 0) return { migrated: false, store: null };
        var grouped = {}, groupOrder = [];
        for (var si = 0; si < validSlides.length; si++) {
          var sl = validSlides[si];
          var gk = (typeof sl.conceptId === 'string' && sl.conceptId.trim()) ? sl.conceptId.trim() : ('legacy_c_' + (si + 1));
          if (!grouped[gk]) {
            grouped[gk] = {
              id: gk,
              title: sl.conceptTitle || sl.title || ('Konzept ' + (groupOrder.length + 1)),
              sourceRef: sl.sourceRef || '',
              slides: []
            };
            groupOrder.push(gk);
          }
          grouped[gk].slides.push(sl);
        }
        parsedDeck.concepts = groupOrder.map(function (k) { return grouped[k]; });
      } else if (typeof rawDeck === 'object') {
        if (typeof rawDeck.title === 'string' && rawDeck.title.trim()) parsedDeck.title = rawDeck.title.trim();
        if (Array.isArray(rawDeck.concepts) && rawDeck.concepts.length > 0) {
          parsedDeck.concepts = rawDeck.concepts;
        } else if (Array.isArray(rawDeck.slides) && rawDeck.slides.length > 0) {
          var validObjSlides = rawDeck.slides.filter(function (s) { return s && typeof s === 'object' && ALLOWED_TYPES[s.type]; });
          if (validObjSlides.length === 0) return { migrated: false, store: null };
          parsedDeck.concepts = validObjSlides.map(function (sl, idx) {
            return { id: 'legacy_c_' + (idx + 1), title: 'Konzept ' + (idx + 1), sourceRef: sl.sourceRef || '', slides: [sl] };
          });
        }
      }

      if (parsedDeck.concepts.length === 0) return { migrated: false, store: null };

      var migratedStore = createEmptyStore();
      var imp = importDeckIntoStore(migratedStore, parsedDeck, { activate: true });

      var huhSet = toIdSet(rawHuh);
      var savedSet = toIdSet(rawSaved);
      var commMap = (rawComments && typeof rawComments === 'object' && !Array.isArray(rawComments)) ? rawComments : {};

      for (var cIdx = 0; cIdx < imp.deck.concepts.length; cIdx++) {
        var concept = imp.deck.concepts[cIdx];
        var st = ensureConceptState(migratedStore, concept.id);
        for (var sIdx = 0; sIdx < concept.slides.length; sIdx++) {
          var newSlide = concept.slides[sIdx];
          var oldId = newSlide.sourceId;
          if (!oldId) continue;
          if (huhSet[oldId]) setSlideMark(st, 'huh', newSlide.id, true);
          if (savedSet[oldId]) setSlideMark(st, 'saved', newSlide.id, true);
          if (Array.isArray(commMap[oldId]) && commMap[oldId].length > 0) {
            var normNotes = [];
            for (var nIdx = 0; nIdx < commMap[oldId].length; nIdx++) {
              var rawNote = commMap[oldId][nIdx];
              var noteText = typeof rawNote === 'string' ? rawNote.trim() : (rawNote && typeof rawNote.text === 'string' ? rawNote.text.trim() : '');
              if (!noteText) continue;
              normNotes.push({
                id: generateUUID(),
                author: (rawNote && typeof rawNote.author === 'string' && rawNote.author.trim()) ? rawNote.author.trim() : '@du',
                text: noteText,
                createdAt: (rawNote && typeof rawNote.createdAt === 'number') ? rawNote.createdAt : Date.now()
              });
            }
            if (normNotes.length > 0) migratedStore.userComments[newSlide.id] = normNotes;
          }
        }
      }

      stg.setItem(STORE_KEY, JSON.stringify(migratedStore));
      return { migrated: true, store: migratedStore };
    } catch (err) {
      return { migrated: false, store: null };
    }
  }

  var store = createEmptyStore();
  var currentSessionId = 'sess_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  var migratedOnBoot = false;

  var LEGACY_V3_KEY = 'brainfeed_v3_state';

  /** Adds the original app's deck as an extra deck. Runs once; the old entry stays untouched. */
  function importLegacyV3(targetStore, storageRef, activate) {
    if (targetStore.legacyV3Imported) return null;
    try {
      var old = JSON.parse((storageRef || SafeStorage).getItem(LEGACY_V3_KEY));
      if (!old || !Array.isArray(old.deck)) return null;
      var slides = old.deck.filter(function (s) { return s && typeof s === 'object' && ALLOWED_TYPES[s.type]; });
      if (slides.length === 0) return null;
      var imp = importDeckIntoStore(targetStore, {
        title: 'Altes Deck (übernommen)',
        concepts: slides.map(function (sl, i) {
          return { id: 'old_c' + (i + 1), title: sl.tag || ('Konzept ' + (i + 1)), slides: [sl] };
        })
      }, { activate: Boolean(activate) });
      var huh = old.huhIds || {}, saved = old.savedIds || {}, notes = old.userComments || {};
      imp.deck.concepts.forEach(function (concept, i) {
        var oldId = slides[i].id;
        if (!oldId) return;
        var st = ensureConceptState(targetStore, concept.id);
        if (huh[oldId]) setSlideMark(st, 'huh', concept.slides[0].id, true);
        if (saved[oldId]) setSlideMark(st, 'saved', concept.slides[0].id, true);
        var list = (Array.isArray(notes[oldId]) ? notes[oldId] : []).filter(function (n) { return n && typeof n.text === 'string' && n.text.trim(); });
        if (list.length > 0) {
          targetStore.userComments[concept.slides[0].id] = list.map(function (n) {
            return { id: generateUUID(), author: n.author || '@du', text: n.text.trim(), createdAt: Date.now() };
          });
        }
      });
      targetStore.legacyV3Imported = true;
      return imp.deck;
    } catch (err) {
      return null;
    }
  }

  function initializeStore() {
    var loaded = loadStore(STORE_KEY);
    // v12: Gibt es Daten, die nicht lesbar sind, werden sie beiseitegelegt, bevor irgendetwas neu angelegt wird
    var rawBefore = SafeStorage.getItem(STORE_KEY);
    if (rawBefore && !(loaded && loaded.decks.length > 0)) rescueRawData(rawBefore);
    if (loaded && loaded.decks.length > 0) {
      store = loaded;
      if (importLegacyV3(store, SafeStorage, false)) {
        saveStore(store, STORE_KEY);
        migratedOnBoot = true;
      }
      return;
    }
    var fromV3 = createEmptyStore();
    if (importLegacyV3(fromV3, SafeStorage, true)) {
      store = fromV3;
      migratedOnBoot = true;
      saveStore(store, STORE_KEY);
      return;
    }
    var mig = migrateLegacyStorage(SafeStorage);
    if (mig.migrated && mig.store) {
      store = mig.store;
      migratedOnBoot = true;
      return;
    }
    store = createEmptyStore();
    importDeckIntoStore(store, createDemoDeckSource(), { activate: true });
    saveStore(store, STORE_KEY);
  }

  function getActiveDeck() {
    if (!store || !Array.isArray(store.decks) || store.decks.length === 0) return null;
    for (var i = 0; i < store.decks.length; i++) {
      if (store.decks[i].id === store.activeDeckId) return store.decks[i];
    }
    return store.decks[0];
  }

  /** C1: alle Decks, die sich im Feed mischen (mindestens das fokussierte Deck). */
  function getFeedDecks() {
    if (!store || !Array.isArray(store.decks)) return [];
    // v9: Deck und seine Sammlung müssen aktiv sein
    var list = store.decks.filter(function (d) { return isDeckActive(store, d); });
    if (list.length === 0) {
      var a = getActiveDeck();
      if (a) list = [a];
    }
    return list;
  }

  function getDeckById(id) {
    for (var i = 0; i < (store.decks || []).length; i++) if (store.decks[i].id === id) return store.decks[i];
    return null;
  }

  function countDeckSlides(deck) {
    var total = 0;
    if (!deck || !Array.isArray(deck.concepts)) return 0;
    for (var i = 0; i < deck.concepts.length; i++) total += (deck.concepts[i].slides || []).length;
    return total;
  }

  function countConceptAttempts(targetStore, conceptId) {
    var n = 0;
    var list = targetStore.attempts || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].conceptId === conceptId) n++;
    }
    return n;
  }

  // =========================================================================
  // 8. B7: HINTERGRUND – STRUKTUR ZEIGT BEHERRSCHUNG, FARBE ZEIGT DAS THEMA
  // =========================================================================
  var bokehCanvas = document.getElementById('bokehCanvas');
  var bokehCtx = bokehCanvas.getContext('2d');
  var motionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var reducedMotion = Boolean(motionQuery && motionQuery.matches);
  var bgDirty = true;
  if (motionQuery) {
    var onMotionChange = function (e) { reducedMotion = Boolean(e.matches); bgDirty = true; };
    if (motionQuery.addEventListener) motionQuery.addEventListener('change', onMotionChange);
    else if (motionQuery.addListener) motionQuery.addListener(onMotionChange);
  }

  // Ruhige Themenfarben (bewusst ohne Alarmrot)
  /*
   * v12: Themenfarben. Gelb und Orange dazu; Rot, Grün und Lila nur als sanfte, entsättigte Abwandlung –
   * die kräftigen Statusfarben (Puls grün/rot/lila) stechen so weiterhin hervor.
   * h = Farbton, s = Sättigungsfaktor, l = Helligkeitszuschlag.
   */
  var TOPIC_PALETTE = [
    { name: 'Indigo', h: 228, s: 1, l: 0 },
    { name: 'Gelb', h: 48, s: 0.9, l: 0.06 },
    { name: 'Cyan', h: 192, s: 1, l: 0 },
    { name: 'Orange', h: 26, s: 0.95, l: 0.04 },
    { name: 'Sanftes Lila', h: 268, s: 0.45, l: 0.02 },
    { name: 'Blau', h: 208, s: 1, l: 0 },
    { name: 'Sanftes Grün', h: 150, s: 0.42, l: 0.02 },
    { name: 'Magenta', h: 310, s: 0.8, l: 0 },
    { name: 'Sanftes Rot', h: 352, s: 0.45, l: 0.02 }
  ];
  var TOPIC_HUES = TOPIC_PALETTE.map(function (p) { return p.h; });
  var ORB_COUNT = 24;
  // Kleine, hellere Funken: driften immer frei (auch im geordneten Gitter) und flackern sanft
  var SPARK_COUNT = 12;
  var canvasW = window.innerWidth || 360;
  var canvasH = window.innerHeight || 640;
  var orbs = [];
  // Puls läuft als Welle durch die Partikel (kein Vollbild-Aufleuchten)
  var PULSE_MS = 950;
  var PULSE_SPREAD_MS = 320;
  var pulseState = { color: [52, 211, 153], strength: 0, start: 0 };
  // Schwung in Scrollrichtung: vel = Drift pro Frame, offset = federnde Verschiebung, drag = Finger-Parallaxe
  // target = gewünschte Driftgeschwindigkeit (klingt langsam ab), vel folgt ihr weich (kein Ruck),
  // sway = sanfter Versatz des geordneten Gitters, der langsam zurückschwingt
  var FLOW_KICK = 3.4;
  var FLOW_MAX = 7;
  var flow = { vel: 0, target: 0, sway: 0, lastT: 0 };
  var bg = { mastery: 0, hue: TOPIC_HUES[0], targetMastery: 0, targetHue: TOPIC_HUES[0], sat: 1, targetSat: 1, light: 0, targetLight: 0 };

  function hashString(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul ? Math.imul(h, 16777619) : (h * 16777619) | 0;
    }
    return h >>> 0;
  }

  /** Farbe zeigt das Thema: Decks einer Sammlung teilen sich ihre Farbe. */
  function deckPalette(deck) {
    if (!deck) return TOPIC_PALETTE[0];
    return TOPIC_PALETTE[hashString(String(deck.collectionId || deck.id)) % TOPIC_PALETTE.length];
  }
  function deckHue(deck) { return deckPalette(deck).h; }

  /** Ordnungsgrad 0 (Nebel) … 1 (Gitter) aus der Beherrschung eines Decks. */
  function masteryToOrder(m) {
    var x = Math.max(0, Math.min(1, m));
    return x * x * (3 - 2 * x);
  }

  function backgroundParamsFor(deck, targetStore) {
    var prog = computeDeckProgress(deck, targetStore || store);
    return { mastery: prog.mastery, order: masteryToOrder(prog.mastery), hue: deckHue(deck) };
  }

  function setBackgroundForDeck(deck) {
    if (!deck) return;
    var p = backgroundParamsFor(deck, store);
    var pal = deckPalette(deck);
    bg.targetMastery = p.mastery;
    bg.targetHue = p.hue;
    bg.targetSat = pal.s;
    bg.targetLight = pal.l;
    bgDirty = true;
  }

  /** v10: Jedes Thema im Deck bekommt einen leichten eigenen Farbstich (±27°) – beim Wischen wechselt die Farbe sanft mit. */
  function conceptHueOffset(conceptId) {
    if (!conceptId) return 0;
    return ((hashString(String(conceptId)) % 7) - 3) * 9;
  }

  function setBackgroundForItem(item, deckHint) {
    if (!item) return;
    var deck = deckHint || getDeckById(item.deckId) || findDeckForConcept(store, item.conceptId);
    if (!deck) return;
    setBackgroundForDeck(deck);
    bg.targetHue = (deckHue(deck) + conceptHueOffset(item.conceptId) + 360) % 360;
  }

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    var r, g, b;
    if (s === 0) { r = g = b = l; } else {
      var hue2rgb = function (p, q, t) {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
      };
      var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      var p = 2 * l - q;
      r = hue2rgb(p, q, h + 1 / 3);
      g = hue2rgb(p, q, h);
      b = hue2rgb(p, q, h - 1 / 3);
    }
    return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
  }

  function layoutOrbHomes() {
    var cols = Math.max(3, Math.round(Math.sqrt(ORB_COUNT * canvasW / Math.max(1, canvasH))));
    var rows = Math.ceil(ORB_COUNT / cols);
    for (var i = 0; i < orbs.length; i++) {
      if (orbs[i].spark) continue;
      var cx = i % cols, cy = Math.floor(i / cols);
      var offset = (cy % 2) ? 0.5 : 0;
      orbs[i].col = cx;
      orbs[i].row = cy;
      // v12: Zielplatz merken; die Lichtpunkte gleiten dorthin (kein Springen bei Tastatur/Adressleiste)
      orbs[i].thx = ((cx + 0.25 + offset * 0.5) / cols) * canvasW + canvasW * 0.12 / cols;
      orbs[i].thy = ((cy + 0.5) / rows) * canvasH;
      if (orbs[i].hx === undefined) { orbs[i].hx = orbs[i].thx; orbs[i].hy = orbs[i].thy; }
    }
  }

  /**
   * v12: Sichtbarkeit am Rand. Ein Lichtpunkt, der den Bildschirm verlässt, wird ausgeblendet, bevor er auf die
   * Gegenseite springt, und dort wieder eingeblendet. Vorher passierte der Sprung bei gut sitzenden Decks
   * mitten im Bild (gezeichnete Position = Mischung aus Wander- und Gitterplatz) – Punkte verschwanden ruckartig.
   */
  function orbEdgeFade(o, w, hgt) {
    var m = Math.max(1, o.rFog);
    var out = Math.max(0, -o.wx, o.wx - w, -o.wy, o.wy - hgt) / m;
    var f = 1 - Math.min(1, out);
    return f * f * (3 - 2 * f);
  }

  /**
   * Jedes Partikel wandert in sanften Bögen (angle dreht sich langsam) und „atmet“ in der Helligkeit
   * (tw = eigene Phase, twSpeed = eigenes Tempo von einigen Sekunden). Ruhig, aber erkennbar lebendig.
   */
  function makeOrb(spark) {
    var r = Math.random;
    return {
      spark: spark,
      wx: r() * canvasW,
      wy: r() * canvasH,
      angle: r() * Math.PI * 2,
      speed: spark ? 0.35 + r() * 0.3 : 0.2 + r() * 0.22,
      seed: r() * 1000,
      rFog: spark ? 14 + r() * 22 : 80 + r() * 150,
      rOrd: spark ? 10 + r() * 10 : 16 + r() * 8,
      alphaFog: spark ? 0.28 + r() * 0.2 : 0.12 + r() * 0.14,
      phase: r() * Math.PI * 2,
      tw: r() * Math.PI * 2,
      twSpeed: (Math.PI * 2) / ((spark ? 2.6 + r() * 2.4 : 4 + r() * 4) * 60),
      twAmp: spark ? 0.6 + r() * 0.25 : 0.35 + r() * 0.2,
      shade: r() * 2 - 1,
      depth: spark ? 1.1 + r() * 0.8 : 0.55 + r() * 0.9
    };
  }

  function initOrbs() {
    orbs = [];
    for (var i = 0; i < ORB_COUNT; i++) orbs.push(makeOrb(false));
    for (var j = 0; j < SPARK_COUNT; j++) orbs.push(makeOrb(true));
    layoutOrbHomes();
  }

  function resizeBokeh() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvasW = window.innerWidth || 360;
    canvasH = window.innerHeight || 640;
    bokehCanvas.width = Math.floor(canvasW * dpr);
    bokehCanvas.height = Math.floor(canvasH * dpr);
    bokehCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (orbs.length === 0) initOrbs();
    else layoutOrbHomes();
    bgDirty = true;
  }

  /** Indirektes Feedback: die Partikel pulsieren kurz grün (richtig), rot (falsch) oder violett (geschätzt, kein Fehler). */
  function pulseBokeh(kind) {
    if (kind === 'correct') {
      pulseState.color = [52, 211, 153];
      pulseState.strength = 1;
    } else if (kind === 'neutral') {
      pulseState.color = [167, 139, 250];
      pulseState.strength = 0.8;
    } else {
      pulseState.color = [248, 113, 113];
      pulseState.strength = 0.85;
    }
    pulseState.start = (window.performance && performance.now) ? performance.now() : Date.now();
    bgDirty = true;
  }

  /** Intensität des Pulses für ein Partikel: Welle von der Bildschirmmitte nach außen. */
  function pulseAt(nowT, x, y) {
    if (pulseState.strength <= 0) return 0;
    var dx = x - canvasW / 2, dy = y - canvasH / 2;
    var maxD = Math.hypot(canvasW / 2, canvasH / 2) || 1;
    var delay = reducedMotion ? 0 : (Math.hypot(dx, dy) / maxD) * PULSE_SPREAD_MS;
    var t = (nowT - pulseState.start - delay) / PULSE_MS;
    if (t <= 0 || t >= 1) return 0;
    var env = t < 0.14 ? t / 0.14 : Math.pow(1 - (t - 0.14) / 0.86, 2);
    return env * pulseState.strength;
  }

  /**
   * Sanftes Schweben beim Wechsel der Slide: nächste Slide = Partikel gleiten nach oben, zurück = nach unten.
   * Es wird nur ein Ziel gesetzt; die Geschwindigkeit läuft im Zeichnen weich an und wieder aus.
   */
  function nudgeParticles(dir) {
    if (reducedMotion || !dir) return;
    flow.target = Math.max(-FLOW_MAX, Math.min(FLOW_MAX, flow.target - dir * FLOW_KICK));
    bgDirty = true;
  }

  /** Ein Zeitschritt der Drift, normiert auf 60 fps (f = 1 entspricht 16,7 ms). */
  function stepFlow(f) {
    flow.vel += (flow.target - flow.vel) * (1 - Math.pow(0.95, f));
    flow.target *= Math.pow(0.965, f);
    flow.sway = (flow.sway + flow.vel * f) * Math.pow(0.985, f);
    if (Math.abs(flow.target) < 0.002 && Math.abs(flow.vel) < 0.002) { flow.target = 0; flow.vel = 0; }
    if (Math.abs(flow.sway) < 0.05 && flow.vel === 0) flow.sway = 0;
  }

  // v10: Belohnung – die Partikel ziehen sich kurz zu einem Ring zusammen und lösen sich wieder
  var gather = { start: 0, dur: 1700, strength: 0 };

  function gatherParticles(strength) {
    if (reducedMotion) return false;
    gather.start = (window.performance && performance.now) ? performance.now() : Date.now();
    gather.strength = Math.max(0, Math.min(1, strength || 1));
    bgDirty = true;
    return true;
  }

  /** Verlauf des Rings: 0 → 1 (einziehen), kurz halten, 1 → 0 (lösen). */
  function gatherEnvelope(nowT) {
    if (gather.strength <= 0) return 0;
    var t = (nowT - gather.start) / gather.dur;
    if (t <= 0 || t >= 1) { if (t >= 1) gather.strength = 0; return 0; }
    var e = t < 0.32 ? t / 0.32 : (t < 0.55 ? 1 : 1 - (t - 0.55) / 0.45);
    e = e * e * (3 - 2 * e);
    return e * gather.strength;
  }

  function hueStep(from, to, k) {
    var d = ((to - from + 540) % 360) - 180;
    return (from + d * k + 360) % 360;
  }

  function drawBokehFrame() {
    var nowT = (window.performance && performance.now) ? performance.now() : Date.now();
    var f = flow.lastT ? Math.min(3, Math.max(0.25, (nowT - flow.lastT) / 16.667)) : 1;
    flow.lastT = nowT;
    var dm = bg.targetMastery - bg.mastery;
    var dh = ((bg.targetHue - bg.hue + 540) % 360) - 180;
    if (reducedMotion) {
      bg.mastery = bg.targetMastery;
      bg.hue = bg.targetHue;
      bg.sat = bg.targetSat;
      bg.light = bg.targetLight;
      flow.vel = 0; flow.target = 0; flow.sway = 0;
    } else {
      bg.mastery += dm * 0.035;
      bg.hue = hueStep(bg.hue, bg.targetHue, 0.05);
      bg.sat += (bg.targetSat - bg.sat) * 0.05;
      bg.light += (bg.targetLight - bg.light) * 0.05;
      stepFlow(f);
    }
    var pulseLive = pulseState.strength > 0 && (nowT - pulseState.start) < PULSE_MS + PULSE_SPREAD_MS;
    if (!pulseLive) pulseState.strength = 0;

    var animating = Math.abs(dm) > 0.002 || Math.abs(dh) > 0.3 || pulseLive || gather.strength > 0;
    // Reduzierte Bewegung: nur neu zeichnen, wenn sich wirklich etwas ändert
    if (reducedMotion && !animating && !bgDirty) {
      window.requestAnimationFrame(drawBokehFrame);
      return;
    }
    bgDirty = false;

    bokehCtx.clearRect(0, 0, canvasW, canvasH);
    var bgGrad = bokehCtx.createLinearGradient(0, 0, 0, canvasH);
    bgGrad.addColorStop(0, '#06070d');
    bgGrad.addColorStop(1, '#090c18');
    bokehCtx.fillStyle = bgGrad;
    bokehCtx.fillRect(0, 0, canvasW, canvasH);

    var order = masteryToOrder(bg.mastery);
    var pts = [];
    var gEnv = gatherEnvelope(nowT);
    var ringR = Math.min(canvasW, canvasH) * 0.3;
    bokehCtx.globalCompositeOperation = 'screen';
    for (var i = 0; i < orbs.length; i++) {
      var o = orbs[i];
      // Funken bleiben immer frei beweglich; große Partikel ordnen sich mit der Beherrschung
      var ord = o.spark ? 0 : order;
      if (!reducedMotion) {
        var calm = o.spark ? 1 : (1 - order * 0.7);
        // sanfte Bögen statt gerader Linien
        o.angle += Math.sin(nowT * 0.00023 + o.seed) * 0.006 * f;
        o.wx += Math.cos(o.angle) * o.speed * calm * f;
        // Drift in Scrollrichtung, tiefere Partikel und Funken bewegen sich stärker (Parallaxe)
        o.wy += Math.sin(o.angle) * o.speed * calm * f + flow.vel * o.depth * f;
        o.phase += 0.008 * f;
        o.tw += o.twSpeed * f;
        if (o.wx < -o.rFog) o.wx = canvasW + o.rFog;
        if (o.wx > canvasW + o.rFog) o.wx = -o.rFog;
        if (o.wy < -o.rFog) o.wy = canvasH + o.rFog;
        if (o.wy > canvasH + o.rFog) o.wy = -o.rFog;
      }
      if (o.thx !== undefined) {
        o.hx += (o.thx - o.hx) * (reducedMotion ? 1 : 0.04 * f);
        o.hy += (o.thy - o.hy) * (reducedMotion ? 1 : 0.04 * f);
      }
      var edge = orbEdgeFade(o, canvasW, canvasH);
      var breathe = reducedMotion ? 0 : Math.sin(o.phase) * 2.5 * ord;
      // Helligkeit atmet langsam (heller/dunkler), bei reduzierter Bewegung ruhig
      var glow = reducedMotion ? 1 : 1 + o.twAmp * Math.sin(o.tw);
      // Nebel driftet dauerhaft weiter, das geordnete Gitter schwingt sanft aus und zurück
      var x = o.wx + ((o.hx || o.wx) - o.wx) * ord;
      var y = o.wy * (1 - ord) + ((o.hy || o.wy) + flow.sway * o.depth) * ord + breathe;
      if (gEnv > 0) {
        var ang = (i / orbs.length) * Math.PI * 2 + nowT * 0.0005;
        var rr = o.spark ? ringR * 0.72 : ringR;
        x += (canvasW / 2 + Math.cos(ang) * rr - x) * gEnv;
        y += (canvasH / 2 + Math.sin(ang) * rr - y) * gEnv;
      }
      var p = pulseAt(nowT, x, y);
      var rad = (o.rFog + (o.rOrd - o.rFog) * ord) * (1 + p * (reducedMotion ? 0 : 0.18)) * (reducedMotion ? 1 : 1 + 0.06 * Math.sin(o.tw * 0.7));
      var rgb = o.spark
        ? hslToRgb(bg.hue + o.shade * 24, 0.7 * bg.sat, 0.6 + bg.light)
        : hslToRgb(bg.hue + o.shade * 16, (0.55 + 0.2 * order) * bg.sat, 0.3 + 0.16 * order + bg.light);
      var mix = p * 0.85;
      var r = Math.round(rgb[0] * (1 - mix) + pulseState.color[0] * mix);
      var g = Math.round(rgb[1] * (1 - mix) + pulseState.color[1] * mix);
      var b = Math.round(rgb[2] * (1 - mix) + pulseState.color[2] * mix);
      var a = Math.min(0.9, (o.alphaFog * (1 - ord) + 0.34 * ord) * glow + p * (0.16 + 0.24 * ord) + gEnv * 0.14) * edge;
      if (a < 0.003) { continue; }
      var col = r + ',' + g + ',' + b;
      var rg = bokehCtx.createRadialGradient(x, y, 0, x, y, rad);
      rg.addColorStop(0, 'rgba(' + col + ',' + a.toFixed(3) + ')');
      rg.addColorStop(o.spark ? 0.35 : 0.45 + 0.35 * ord, 'rgba(' + col + ',' + (a * (o.spark ? 0.45 : 0.35 + 0.4 * ord)).toFixed(3) + ')');
      rg.addColorStop(1, 'rgba(' + col + ',0)');
      bokehCtx.fillStyle = rg;
      bokehCtx.beginPath();
      bokehCtx.arc(x, y, rad, 0, Math.PI * 2);
      bokehCtx.fill();
      if (!o.spark) pts.push({ x: x, y: y, col: o.col, row: o.row, edge: edge });
    }
    bokehCtx.globalCompositeOperation = 'source-over';

    // Struktur: je höher die Beherrschung, desto deutlicher die Verbindungen im Gitter
    if (order > 0.15 && settings.bgLines !== false) {
      var lineRgb = hslToRgb(bg.hue, 0.6 * bg.sat, 0.62);
      bokehCtx.strokeStyle = 'rgba(' + lineRgb.join(',') + ',' + ((order - 0.15) * 0.22).toFixed(3) + ')';
      bokehCtx.lineWidth = 1;
      bokehCtx.beginPath();
      for (var pi = 0; pi < pts.length; pi++) {
        for (var q = pi + 1; q < pts.length; q++) {
          var adj = (pts[q].row === pts[pi].row && pts[q].col === pts[pi].col + 1) ||
                    (pts[q].col === pts[pi].col && pts[q].row === pts[pi].row + 1);
          if (!adj || pts[pi].edge < 0.5 || pts[q].edge < 0.5) continue;
          bokehCtx.moveTo(pts[pi].x, pts[pi].y);
          bokehCtx.lineTo(pts[q].x, pts[q].y);
        }
      }
      bokehCtx.stroke();
    }
    window.requestAnimationFrame(drawBokehFrame);
  }

  // =========================================================================
  // 9. DOM REFERENCES & APP STATE
  // =========================================================================
  var feedViewportEl = document.getElementById('feedViewport');
  var feedTrackEl = document.getElementById('feedTrack');
  var progressBarEl = document.getElementById('progressBar');
  var edgeGlowLeftEl = document.getElementById('edgeGlowLeft');
  var edgeGlowRightEl = document.getElementById('edgeGlowRight');

  var deckPillBtn = document.getElementById('deckPillBtn');
  var deckPillTitleEl = document.getElementById('deckPillTitle');
  var openStoffBtn = document.getElementById('openStoffBtn');
  var tabHuhBadgeEl = document.getElementById('tabHuhBadge');
  var tabSavedBadgeEl = document.getElementById('tabSavedBadge');

  var actionRailEl = document.getElementById('actionRail');
  var railHuhBtn = document.getElementById('railHuhBtn');
  var railHuhSvg = document.getElementById('railHuhSvg');
  var railCommentBtn = document.getElementById('railCommentBtn');
  var railCommentCountEl = document.getElementById('railCommentCount');
  var railSaveBtn = document.getElementById('railSaveBtn');
  var railSaveSvg = document.getElementById('railSaveSvg');
  var railSaveLabelEl = document.getElementById('railSaveLabel');

  var commentsOverlayEl = document.getElementById('commentsOverlay');
  var drawerHandleEl = document.getElementById('drawerHandle');
  var commentsTitleEl = document.getElementById('commentsTitle');
  var commentsListEl = document.getElementById('commentsList');
  var closeCommentsBtn = document.getElementById('closeCommentsBtn');
  var commentFormEl = document.getElementById('commentForm');
  var commentInputEl = document.getElementById('commentInput');

  var modalOverlayEl = document.getElementById('modalOverlay');
  var closeModalBtn = document.getElementById('closeModalBtn');
  var decksListEl = document.getElementById('decksList');
  var deckDetailEl = document.getElementById('deckDetail');
  var addDemoBtn = document.getElementById('addDemoBtn');
  var goToImportBtn = document.getElementById('goToImportBtn');
  var addCollectionBtn = document.getElementById('addCollectionBtn');
  var inspectorToggleBtn = document.getElementById('inspectorToggleBtn');
  var inspectorSummaryEl = document.getElementById('inspectorSummary');
  var inspectorListEl = document.getElementById('inspectorList');
  var soundToggleBtn = document.getElementById('soundToggleBtn');
  var vibrationToggleBtn = document.getElementById('vibrationToggleBtn');
  var vibrationLabelEl = document.getElementById('vibrationLabel');
  var readingToggleBtn = document.getElementById('readingToggleBtn');
  var readingSpeedRowEl = document.getElementById('readingSpeedRow');
  var readingSpeedInputEl = document.getElementById('readingSpeedInput');
  var readingSpeedLabelEl = document.getElementById('readingSpeedLabel');
  var readingPreviewEl = document.getElementById('readingPreview');

  // Import DOM
  var targetDeckSelectEl = document.getElementById('targetDeckSelect');
  var newDeckTitleWrapEl = document.getElementById('newDeckTitleWrap');
  var newDeckTitleInputEl = document.getElementById('newDeckTitleInput');
  var promptPreviewEl = document.getElementById('promptPreview');
  var copyPromptBtn = document.getElementById('copyPromptBtn');
  var step2InputEl = document.getElementById('step2Input');
  var loadStep2ExampleBtn = document.getElementById('loadStep2ExampleBtn');
  var step2ErrorBoxEl = document.getElementById('step2ErrorBox');
  var step2ErrorTitleEl = document.getElementById('step2ErrorTitle');
  var step2ErrorListEl = document.getElementById('step2ErrorList');
  var copyFixPromptBtn = document.getElementById('copyFixPromptBtn');
  var copyNextPromptBtn = document.getElementById('copyNextPromptBtn');
  var newDeckCollectionWrapEl = document.getElementById('newDeckCollectionWrap');
  var newDeckCollectionSelectEl = document.getElementById('newDeckCollectionSelect');
  var pasteJsonBtn = document.getElementById('pasteJsonBtn');
  var appendJsonBtn = document.getElementById('appendJsonBtn');
  var fileJsonBtn = document.getElementById('fileJsonBtn');
  var fileJsonInputEl = document.getElementById('fileJsonInput');
  var clearJsonBtn = document.getElementById('clearJsonBtn');
  var jsonStatusEl = document.getElementById('jsonStatus');
  var importSlidesBtn = document.getElementById('importSlidesBtn');

  // Test DOM
  var runAllTestsBtn = document.getElementById('runAllTestsBtn');
  var runA1Btn = document.getElementById('runA1Btn');
  var runA2Btn = document.getElementById('runA2Btn');
  var runA3Btn = document.getElementById('runA3Btn');
  var runA4Btn = document.getElementById('runA4Btn');
  var runA5Btn = document.getElementById('runA5Btn');
  var runBBtn = document.getElementById('runBBtn');
  var runCBtn = document.getElementById('runCBtn');
  var resA1El = document.getElementById('resA1');
  var resA2El = document.getElementById('resA2');
  var resA3El = document.getElementById('resA3');
  var resA4El = document.getElementById('resA4');
  var resA5El = document.getElementById('resA5');
  var resBEl = document.getElementById('resB');
  var resCEl = document.getElementById('resC');

  var toastPillEl = document.getElementById('toastPill');
  var fatalBannerEl = document.getElementById('fatalBanner');
  var fatalMsgEl = document.getElementById('fatalMsg');
  var fatalResetBtn = document.getElementById('fatalResetBtn');

  var currentMode = 'feed';
  var feedSelector = null;
  var feedItems = [];
  var currentIndex = 0;
  var feedIdle = false;
  var sessionStats = createSessionStats();
  var checkpointBase = createSessionStats();
  var coldStartPending = true;
  var checkpointProgress = null;
  var sessionProgressStart = null;
  var dayDoneShown = false;
  var sinceCheckpoint = 0;
  var streak = 0;
  var lastActivityAt = Date.now();

  var isModalOpen = false;
  var isCommentsOpen = false;
  var toastTimer = null;
  var feedDirty = false;

  var reviewedImportText = null;

  var lastStep2Errors = [];
  var pendingDeleteDeckId = null;
  var pendingDeleteTimer = null;
  var inspectorExpanded = true;

  function createSessionStats() {
    return { answered: 0, correct: 0, newLearned: 0, stageUps: 0, newlySolid: 0 };
  }

  function newSessionId() {
    return 'sess_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  }

  function showToast(msg) {
    toastPillEl.textContent = msg;
    toastPillEl.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastPillEl.classList.remove('is-visible');
    }, 2400);
  }

  // ---- C2: Töne und Vibration (abschaltbar, rein ergänzend) ------------------
  // Mitlese-Tempo: Faktor auf das Sprechtempo (1 ≈ 160 Wörter/Min.)
  var READING_SPEEDS = [0.75, 1, 1.35, 1.7];
  var READING_SPEED_NAMES = ['Langsam', 'Normal', 'Schnell', 'Sehr schnell'];

  function loadSettings() {
    var s = null;
    try { s = JSON.parse(SafeStorage.getItem(SETTINGS_KEY)); } catch (e) { s = null; }
    return {
      sound: s && typeof s.sound === 'boolean' ? s.sound : true,
      vibration: s && typeof s.vibration === 'boolean' ? s.vibration : true,
      reading: s && typeof s.reading === 'boolean' ? s.reading : true,
      readingSpeed: s && READING_SPEEDS.indexOf(s.readingSpeed) !== -1 ? s.readingSpeed : 1,
      aiCode: s && typeof s.aiCode === 'string' ? s.aiCode : '',
      aiServer: s && typeof s.aiServer === 'string' ? s.aiServer : '',
      aiConsent: Boolean(s && s.aiConsent === true),
      aiDetail: s && s.aiDetail === 'detailed' ? 'detailed' : 'compact',
      bgLines: !(s && s.bgLines === false),
      pushOn: Boolean(s && s.pushOn === true),
      pushHour: s && Number.isInteger(s.pushHour) && s.pushHour >= 0 && s.pushHour <= 23 ? s.pushHour : 19,
      pushExam: !(s && s.pushExam === false),
      pushPause: !(s && s.pushPause === false),
      lastBackupAt: s && typeof s.lastBackupAt === 'number' && isFinite(s.lastBackupAt) ? s.lastBackupAt : null
    };
  }
  var settings = loadSettings();
  function saveSettings() { SafeStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
  var vibrationSupported = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';

  var Signals = {
    ctx: null,
    PATTERNS: {
      correct: { notes: [[660, 0, 0.09], [880, 0.08, 0.13]], wave: 'sine', vib: [14] },
      wrong: { notes: [[262, 0, 0.18]], wave: 'triangle', vib: [26, 60, 26] },
      streak: { notes: [[660, 0, 0.08], [830, 0.07, 0.08], [990, 0.14, 0.18]], wave: 'sine', vib: [16, 40, 16, 40, 32] }
    },
    audio: function () {
      if (!this.ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        try { this.ctx = new AC(); } catch (e) { return null; }
      }
      if (this.ctx.state === 'suspended' && this.ctx.resume) { try { this.ctx.resume(); } catch (e) {} }
      return this.ctx;
    },
    tone: function (ctx, freq, start, dur, wave) {
      var o = ctx.createOscillator();
      var g = ctx.createGain();
      o.type = wave;
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, start);
      g.gain.exponentialRampToValueAtTime(0.06, start + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
      o.connect(g);
      g.connect(ctx.destination);
      o.start(start);
      o.stop(start + dur + 0.03);
    },
    /** Spielt ein Signal; liefert, was tatsächlich ausgegeben wurde. */
    play: function (kind, cfg) {
      var c = cfg || settings;
      var p = this.PATTERNS[kind];
      var out = { sound: false, vibration: false };
      if (!p) return out;
      if (c.sound) {
        var ctx = this.audio();
        if (ctx) {
          var t0 = ctx.currentTime + 0.01;
          for (var i = 0; i < p.notes.length; i++) this.tone(ctx, p.notes[i][0], t0 + p.notes[i][1], p.notes[i][2], p.wave);
          out.sound = true;
        }
      }
      var activated = !navigator.userActivation || navigator.userActivation.hasBeenActive;
      if (c.vibration && vibrationSupported && activated) {
        try { out.vibration = Boolean(navigator.vibrate(p.vib)); } catch (e) {}
      }
      return out;
    }
  };

  /** Serien-Logik: liefert das Signal für eine Antwort ('correct' | 'wrong' | 'streak' | null). */
  // ---- Mitlesen: Wörter im Sprechtempo hervorheben (Untertitel ohne Stimme) ---------
  var READ_SELECTORS = '.slide-headline, .slide-body';
  var Reader = { timer: null, sectionEl: null, words: [], idx: 0 };

  function readingEnabled() { return Boolean(settings.reading) && !reducedMotion; }

  /** Dauer eines Wortes in ms: etwa Sprechtempo (~160 Wörter/Min.), lange Wörter länger, Pausen an Satzzeichen. */
  function wordDuration(word, speed) {
    var w = String(word || '');
    var letters = w.replace(/[^A-Za-z0-9ÄÖÜäöüß]/g, '').length;
    var d = Math.max(260, Math.min(720, 170 + letters * 32));
    if (/[.!?…]["“”»«)]*$/.test(w)) d += 300;
    else if (/[,;:–—]["“”»«)]*$/.test(w)) d += 160;
    var f = speed || settings.readingSpeed || 1;
    return Math.round(d / f);
  }

  function readingSpeedLabel(speed) {
    var i = READING_SPEEDS.indexOf(speed);
    var wpm = Math.round(160 * speed / 10) * 10;
    return (READING_SPEED_NAMES[i] || 'Normal') + ' · ≈ ' + wpm + ' Wörter/Min.';
  }

  /** Zerlegt den Text eines Elements einmalig in Wort-Spans (.rw); Markierungen wie .hl bleiben erhalten. */
  function wrapWords(el) {
    if (!el || el.dataset.rwReady) return false;
    el.dataset.rwReady = '1';
    (function walk(node) {
      var kids = Array.prototype.slice.call(node.childNodes);
      for (var i = 0; i < kids.length; i++) {
        var k = kids[i];
        if (k.nodeType === 3) {
          var parts = k.nodeValue.split(/(\s+)/);
          var frag = document.createDocumentFragment();
          for (var j = 0; j < parts.length; j++) {
            var p = parts[j];
            if (!p) continue;
            if (/^\s+$/.test(p)) { frag.appendChild(document.createTextNode(p)); continue; }
            var s = document.createElement('span');
            s.className = 'rw';
            s.textContent = p;
            frag.appendChild(s);
          }
          node.replaceChild(frag, k);
        } else if (k.nodeType === 1) {
          // Fehler-Scan: jedes antippbare Wort ist selbst ein Lese-Wort
          if (k.classList.contains('error-word')) k.classList.add('rw');
          else walk(k);
        }
      }
    })(el);
    return true;
  }

  /** Neue Slides starten mit gedimmtem Text, damit nichts aufblitzt. */
  function prepareSlideReading(sectionEl) {
    if (!readingEnabled()) return;
    var els = sectionEl.querySelectorAll(READ_SELECTORS);
    for (var i = 0; i < els.length; i++) {
      if (wrapWords(els[i])) {
        var ws = els[i].querySelectorAll('.rw');
        for (var j = 0; j < ws.length; j++) ws[j].classList.add('rw-wait');
      }
    }
  }

  function renderSlide(item) {
    var el = createSlideElement(item);
    prepareSlideReading(el);
    return el;
  }

  /** Beendet das laufende Mitlesen: alle Wörter gelten als gelesen. */
  function finishReading() {
    clearTimeout(Reader.timer);
    Reader.timer = null;
    for (var i = 0; i < Reader.words.length; i++) Reader.words[i].classList.remove('rw-wait', 'rw-now');
    Reader.words = [];
    Reader.idx = 0;
  }

  function readingStep() {
    var w = Reader.words;
    if (Reader.idx > 0 && w[Reader.idx - 1]) w[Reader.idx - 1].classList.remove('rw-now');
    if (Reader.idx >= w.length) { Reader.words = []; Reader.idx = 0; Reader.timer = null; return; }
    var cur = w[Reader.idx];
    cur.classList.remove('rw-wait');
    cur.classList.add('rw-now');
    Reader.idx += 1;
    Reader.timer = setTimeout(readingStep, wordDuration(cur.textContent));
  }

  /** Hebt die Wörter der gewählten Elemente einer Slide nacheinander im Sprechtempo hervor. */
  function startReading(sectionEl, selector, delay) {
    finishReading();
    Reader.sectionEl = sectionEl || null;
    if (!sectionEl) return;
    var els = sectionEl.querySelectorAll(selector);
    var pending = [];
    for (var i = 0; i < els.length; i++) {
      var fresh = wrapWords(els[i]);
      var ws = els[i].querySelectorAll('.rw');
      for (var j = 0; j < ws.length; j++) {
        if (!readingEnabled()) { ws[j].classList.remove('rw-wait', 'rw-now'); continue; }
        if (fresh) ws[j].classList.add('rw-wait');
        if (ws[j].classList.contains('rw-wait')) pending.push(ws[j]);
      }
    }
    if (pending.length === 0) return;
    Reader.words = pending;
    Reader.idx = 0;
    if (delay > 0) Reader.timer = setTimeout(readingStep, delay);
    else readingStep();
  }

  /** Beim Wechsel der Slide: vorherige fertig, aktuelle vorlesen (nur ungelesene Wörter). */
  function readCurrentSlide() {
    var el = feedTrackEl.children[currentIndex];
    if (!el || el === Reader.sectionEl) return;
    startReading(el, READ_SELECTORS, 280);
  }

  function nextStreakSignal(prevStreak, result) {
    if (result === 'correct') {
      var s = prevStreak + 1;
      return { streak: s, signal: (s % 5 === 0) ? 'streak' : 'correct' };
    }
    return { streak: 0, signal: result === 'wrong' ? 'wrong' : null };
  }

  // =========================================================================
  // 10. SLIDE RENDERING & INTERACTIONS
  // =========================================================================
  var NON_CONTENT_TYPES = { session_done: true, checkpoint: true, feed_idle: true };
  var SPECIAL_LABELS = { boss: 'Boss-Frage', twist: 'Plot-Twist', cross: 'Querbezug' };

  function isGateLockedForItem(item) {
    if (!item || !item.slide) return false;
    var t = item.slide.type;
    if (NON_CONTENT_TYPES[t] || t === 'info') return false;
    if (SELF_RATED_TYPES[t]) return item.recallPhase !== 'rated';
    return !item.resolved;
  }

  /** B3: Vor der Antwort sind weder KI- noch eigene Kommentare lesbar. */
  function isCommentsLockedForItem(item) {
    if (!item || !item.slide) return false;
    var t = item.slide.type;
    if (SELF_RATED_TYPES[t]) return item.recallPhase === 'prompt';
    if (t === 'swipe' || t === 'tap_error' || t === 'tap_choice') return !item.resolved;
    return false;
  }

  function getSlideHeight() {
    return feedViewportEl.clientHeight || window.innerHeight || 640;
  }

  function syncSlideHeights() {
    var h = getSlideHeight();
    var children = feedTrackEl.children;
    for (var i = 0; i < children.length; i++) children[i].style.height = h + 'px';
    snapToIndex(currentIndex, false);
  }

  /** B4: jedes Wort des markierten Vorkommens der Fehlerphrase ist ein Treffer. */
  function buildTapErrorHtml(sentence, phrase, occurrence) {
    var r = findPhraseTargets(sentence, phrase, occurrence);
    return r.parts.map(function (tok, idx) {
      if (!tok) return '';
      if (/^\s+$/.test(tok)) return tok;
      var isTarget = Boolean(r.targets[idx]);
      return '<span class="error-word interactive-el" data-word-idx="' + idx + '" data-is-target="' + (isTarget ? '1' : '0') + '">' + escapeHtml(tok) + '</span>';
    }).join('');
  }

  function evaluateTapError(slide, partIdx) {
    return Boolean(findPhraseTargets(slide.text, getWrongPhrase(slide), slide.wrong_occurrence).targets[partIdx]);
  }

  function auxRowHtml(item, withGuess) {
    return '<div class="aux-row">' +
      '<button type="button" class="aux-btn interactive-el" data-action="no-clue">Kein Plan</button>' +
      (withGuess ? '<button type="button" class="aux-btn guess-chip interactive-el" data-action="guess" aria-pressed="false">geraten</button>' : '') +
    '</div>';
  }

  function swipeMeterHtml() {
    var half = 50 / 210;
    var commit = SWIPE_COMMIT_PX * half, sure = SWIPE_SURE_PX * half;
    return '<div class="swipe-meter" aria-hidden="true">' +
      '<span class="swipe-meter-label"></span>' +
      '<span class="swipe-meter-track"></span>' +
      '<span class="swipe-meter-fill"></span>' +
      '<span class="swipe-meter-tick is-commit" style="left:' + (50 - commit).toFixed(1) + '%"></span>' +
      '<span class="swipe-meter-tick is-commit" style="left:' + (50 + commit).toFixed(1) + '%"></span>' +
      '<span class="swipe-meter-tick" style="left:' + (50 - sure).toFixed(1) + '%"></span>' +
      '<span class="swipe-meter-tick" style="left:' + (50 + sure).toFixed(1) + '%"></span>' +
    '</div>';
  }

  function pickLabel(pick) { return pick === 'bullshit' ? 'Bullshit' : 'Stimmt'; }

  function createSlideElement(item) {
    var slide = item.slide;
    var section = document.createElement('section');
    section.className = 'feed-slide';
    section.style.height = getSlideHeight() + 'px';
    section.dataset.slideId = slide.id || slide.type;
    if (item.deckId) section.dataset.deckId = item.deckId;

    if (slide.type === 'checkpoint' || slide.type === 'feed_idle') {
      section.innerHTML = '<div class="slide-inner">' + (slide.type === 'checkpoint' ? checkpointHtml(item) : idleHtml(item)) + '</div>';
      return section;
    }

    var metaHtml =
      '<div class="slide-meta">' +
        (slide.builder ? '' : '<span class="concept-pill">' + escapeHtml(item.conceptTitle) + '</span>') +
        '<span class="type-pill">' + escapeHtml(TYPE_LABELS[slide.type] || slide.type) + '</span>' +
        (item.isRetry ? '<span class="repeat-pill">' + (item.followUp ? 'Check' : 'Wiederholung') + '</span>' : '') +
        (item.isPretest ? '<span class="pretest-pill">Erst schätzen</span>' : '') +
        (item.special && SPECIAL_LABELS[item.special] ? '<span class="special-pill">' + escapeHtml(SPECIAL_LABELS[item.special]) + '</span>' : '') +
      '</div>';
    if (item.special && SPECIAL_LABELS[item.special]) section.classList.add('is-special');

    if (slide.type === 'info') {
      var bodyHtml = slide.subtext ? '<p class="slide-body">' + escapeHtml(slide.subtext) + '</p>' : '';
      section.innerHTML =
        '<div class="slide-inner">' +
          metaHtml +
          '<h2 class="slide-headline">' + formatBold(slide.text) + '</h2>' +
          bodyHtml +
          (slide.sourceRef ? '<div class="source-line">Quelle: ' + escapeHtml(slide.sourceRef) + '</div>' : '') +
        '</div>';
      return section;
    }

    var withGuess = !item.isPretest;

    if (slide.type === 'swipe') {
      var leftPick = SWIPE_MAP.left, rightPick = SWIPE_MAP.right;
      var lead = item.special === 'twist' ? '<p class="exam-hint">Achtung, Plot-Twist: Stimmt das wirklich?</p>' : '';
      section.innerHTML =
        '<div class="slide-inner">' +
          metaHtml + lead +
          '<div class="swipe-stage">' +
            '<p class="slide-headline">' + formatBold(slide.text) + '</p>' +
          '</div>' +
          swipeMeterHtml() +
          '<div class="after-mount"></div>' +
        '</div>' +
        '<div class="gate-controls thumb-zone">' +
          auxRowHtml(item, withGuess) +
          '<div class="swipe-hint">← ' + pickLabel(leftPick) + ' · wischen · ' + pickLabel(rightPick) + ' → &nbsp;|&nbsp; weit wischen = sicher</div>' +
          '<div class="btn-row-2">' +
            '<button type="button" class="pill-btn ' + (leftPick === 'bullshit' ? 'pill-btn-coral' : 'pill-btn-green') + ' interactive-el" data-action="swipe" data-pick="' + leftPick + '">' + pickLabel(leftPick) + '</button>' +
            '<button type="button" class="pill-btn ' + (rightPick === 'bullshit' ? 'pill-btn-coral' : 'pill-btn-green') + ' interactive-el" data-action="swipe" data-pick="' + rightPick + '">' + pickLabel(rightPick) + '</button>' +
          '</div>' +
        '</div>';
      section.classList.add('has-thumb');
      return section;
    }

    if (slide.type === 'tap_error') {
      section.innerHTML =
        '<div class="slide-inner">' +
          metaHtml +
          '<p class="slide-headline tap-sentence">' + buildTapErrorHtml(slide.text, getWrongPhrase(slide), slide.wrong_occurrence) + '</p>' +
          '<div class="swipe-hint tap-hint">Tippe auf die falsche Stelle</div>' +
          '<div class="after-mount"></div>' +
          auxRowHtml(item, withGuess) +
        '</div>';
      return section;
    }

    if (slide.type === 'tap_choice') {
      var opts = item.displayOptions || slide.options || [];
      var optButtons = opts.map(function (opt, idx) {
        return '<button type="button" class="pill-btn choice-btn interactive-el" data-action="choice" data-idx="' + idx + '">' + escapeHtml(opt) + '</button>';
      }).join('');

      section.innerHTML =
        '<div class="slide-inner">' +
          metaHtml +
          '<p class="slide-headline">' + formatBold(slide.text) + '</p>' +
          '<div class="after-mount"></div>' +
        '</div>' +
        '<div class="gate-controls thumb-zone is-choice">' + optButtons + auxRowHtml(item, withGuess) + '</div>';
      section.classList.add('has-thumb');
      return section;
    }

    section.classList.add('is-recall');

    if (slide.type === 'exam_task') {
      // B6: Jetzt auf Papier – Musterlösung erst nach dem Aufdecken im DOM
      section.innerHTML =
        '<div class="slide-inner">' +
          metaHtml +
          '<p class="slide-headline">' + formatBold(slide.task) + '</p>' +
          '<p class="exam-hint">Löse die Aufgabe auf Papier. Dann Musterlösung aufdecken und ehrlich selbst bewerten.</p>' +
          '<div class="gate-controls recall-prompt-controls">' +
            '<button type="button" class="pill-btn pill-btn-accent interactive-el" data-action="recall-reveal">Musterlösung zeigen</button>' +
            auxRowHtml(item, false) +
          '</div>' +
          '<div class="recall-mount"></div>' +
          '<div class="after-mount"></div>' +
        '</div>';
      return section;
    }

    // recall (A4: Antwort und Kernpunkte erst nach dem Aufdecken im DOM)
    section.innerHTML =
      '<div class="slide-inner">' +
        metaHtml +
        '<p class="slide-headline">' + formatBold(slide.prompt) + '</p>' +
        '<div class="gate-controls recall-prompt-controls">' +
          '<button type="button" class="pill-btn pill-btn-accent interactive-el" data-action="recall-reveal">Aufdecken</button>' +
          auxRowHtml(item, false) +
        '</div>' +
        '<div class="recall-mount"></div>' +
        '<div class="after-mount"></div>' +
      '</div>';
    return section;
  }

  /** Knappe Pläne der aktiven Decks – je Prüfungstermin nur einmal (Sammlung oder Deck). */
  function tightPlans(decks, now) {
    var seen = {}, out = [];
    decks.forEach(function (d) {
      var plan = computeExamPlan(d, store, now);
      if (!plan || !plan.tooTight || seen[plan.scopeKey]) return;
      seen[plan.scopeKey] = true;
      out.push(plan);
    });
    return out;
  }

  function tightNotesHtml() {
    return tightPlans(getFeedDecks(), Date.now()).map(function (plan) {
      return '<div class="tight-note"><strong>' + escapeHtml(plan.label) + ':</strong> ' + escapeHtml(describeExamPlan(plan)) + '</div>';
    }).join('');
  }

  /** v10: Stärke der Belohnung – echter Fortschritt (neu sitzend / Stufe höher) zählt mehr als bloßes Antworten. */
  function checkpointTier(delta) {
    if (!delta) return 0;
    if (delta.newlySolid > 0 || delta.stageUps > 0) return 2;
    return delta.answered > 0 ? 1 : 0;
  }

  /** Fortschritt aller Decks im Feed zusammen (für den wachsenden Balken). */
  function feedProgress() {
    return computeDeckProgress(allConceptsOf(getFeedDecks()), store);
  }

  /** Balken, der von „vorher“ auf „jetzt“ wächst; die Zielbreiten stehen in data-to. */
  function rewardStackHtml(from, to) {
    var total = Math.max(1, to.total || from.total || 1);
    function seg(key, cls) {
      var a = ((from[key] || 0) / total * 100).toFixed(2), b = ((to[key] || 0) / total * 100).toFixed(2);
      return '<span class="' + cls + '" style="width:' + a + '%" data-to="' + b + '"></span>';
    }
    return '<div class="progress-stack cp-stack" aria-hidden="true">' +
      seg('solid', 'seg-3') + seg('building', 'seg-2') + seg('shaky', 'seg-1') + seg('never', 'seg-0') + '</div>';
  }

  function gainHtml(delta) {
    var n = 0, label = '';
    if (delta.newlySolid > 0) { n = delta.newlySolid; label = 'sitzen neu'; }
    else if (delta.stageUps > 0) { n = delta.stageUps; label = delta.stageUps === 1 ? 'Thema eine Stufe weiter' : 'Themen eine Stufe weiter'; }
    else if (delta.newLearned > 0) { n = delta.newLearned; label = delta.newLearned === 1 ? 'neues Thema' : 'neue Themen'; }
    if (!n) return '';
    return '<div class="cp-gain">+<span class="cp-count" data-to="' + n + '">0</span> ' + escapeHtml(label) + '</div>';
  }

  function checkpointHtml(item) {
    var d = item.delta;
    var headline, sub;
    if (d.newlySolid > 0) {
      headline = d.newlySolid + ' ' + (d.newlySolid === 1 ? 'Konzept sitzt' : 'Konzepte sitzen') + ' neu';
    } else if (d.stageUps > 0) {
      headline = d.stageUps + ' ' + (d.stageUps === 1 ? 'Konzept' : 'Konzepte') + ' eine Stufe weiter';
    } else if (d.newLearned > 0) {
      headline = d.newLearned + ' ' + (d.newLearned === 1 ? 'neues Konzept' : 'neue Konzepte') + ' angelegt';
    } else {
      headline = d.correct + ' von ' + d.answered + ' richtig';
    }
    sub = d.answered + (d.answered === 1 ? ' Antwort' : ' Antworten') + ' seit dem letzten Checkpoint, ' + d.correct + ' richtig. Wisch weiter – der Feed läuft.';
    return '<span class="type-pill">Checkpoint</span>' +
      '<p class="checkpoint-big">' + escapeHtml(headline) + '</p>' +
      (item.progFrom && item.progTo ? '<div class="cp-reward">' + rewardStackHtml(item.progFrom, item.progTo) + gainHtml(d) + '</div>' : '') +
      '<p class="checkpoint-sub">' + escapeHtml(sub) + '</p>' +
      tightNotesHtml() +
      '<div class="swipe-on-hint">↑ weiter wischen</div>';
  }


  /**
   * Spielt die Belohnung einmal ab, sobald Checkpoint oder „Für heute geschafft“ sichtbar wird:
   * Balken wächst, Zahl zählt hoch; ab echtem Fortschritt zusätzlich Partikel-Ring, Puls und leiser Ton.
   */
  function celebrateItem(item, el) {
    if (!item || item.celebrated || !el) return 0;
    item.celebrated = true;
    var tier = item.slide.type === 'feed_idle' ? (item.dayDone ? (item.celebrate ? 3 : 1) : 0) : checkpointTier(item.delta);
    if (!tier) return 0;
    el.classList.add('is-celebrated');
    var segs = el.querySelectorAll('.cp-stack > span');
    for (var i = 0; i < segs.length; i++) segs[i].style.width = segs[i].dataset.to + '%';
    var counters = el.querySelectorAll('.cp-count');
    Array.prototype.forEach.call(counters, function (c) {
      var target = Number(c.dataset.to) || 0;
      if (reducedMotion || target <= 1) { c.textContent = String(target); return; }
      var step = 0, steps = Math.min(target, 12);
      var iv = setInterval(function () {
        step += 1;
        c.textContent = String(Math.round(target * step / steps));
        if (step >= steps) clearInterval(iv);
      }, 700 / steps);
    });
    if (tier >= 2) {
      gatherParticles(tier === 3 ? 1 : 0.75);
      pulseBokeh('correct');
      Signals.play(tier === 3 ? 'streak' : 'correct');
    }
    return tier;
  }


  function formatRelative(ms, now) {
    var diff = ms - now;
    if (diff <= 0) return 'jetzt';
    var mins = Math.ceil(diff / 60000);
    if (mins < 60) return 'in ' + mins + ' Min.';
    var hours = Math.round(diff / 3600000);
    if (hours < 24) return 'in ' + hours + ' Std.';
    var days = Math.round(diff / DAY_MS);
    return days <= 1 ? 'morgen' : 'in ' + days + ' Tagen';
  }

  function todayLine(t) {
    return t.answered + (t.answered === 1 ? ' Antwort, ' : ' Antworten, ') + t.correct + ' richtig.';
  }

  function idleHtml(item) {
    var now = Date.now();
    var nextDue = feedSelector ? feedSelector.nextDueAt() : null;
    var when = nextDue ? 'Nächste Wiederholung ' + formatRelative(nextDue, now) + '.' : 'Alles, was es gibt, hast du gesehen.';
    var deferredHtml = item.deferredCount > 0
      ? '<div class="deferred-note">' + item.deferredCount + ' ' + (item.deferredCount === 1 ? 'Wiederholung wandert' : 'Wiederholungen wandern') + ' wegen des Abstands in die nächste Sitzung.</div>'
      : '';
    // v10: Wer heute gelernt hat, bekommt hier die stärkste Belohnung – fürs Aufhören dürfen
    var done = item.dayDone;
    var headline = done ? 'Für heute geschafft.' : 'Gerade nichts fällig und nichts Neues.';
    var reward = done && item.progFrom && item.progTo
      ? '<div class="cp-reward">' + rewardStackHtml(item.progFrom, item.progTo) + gainHtml(item.delta || {}) + '</div>'
      : '';
    return '<span class="type-pill">' + (done ? 'Geschafft' : 'Pause') + '</span>' +
      '<h2 class="slide-headline' + (done ? ' checkpoint-big' : '') + '">' + headline + '</h2>' +
      reward +
      '<p class="checkpoint-sub">' + escapeHtml(when) + ' Heute: ' + todayLine(item.today || todayStats(store, now)) + '</p>' +
      deferredHtml +
      tightNotesHtml() +
      '<div class="gate-controls" style="margin-top:8px;">' +
        '<button type="button" class="pill-btn interactive-el" style="width:100%;max-width:280px;" data-action="free-practice">Trotzdem weiterüben</button>' +
        '<button type="button" class="pill-btn interactive-el" style="width:100%;max-width:280px;" data-action="open-decks">Weitere Decks in den Feed</button>' +
      '</div>';
  }

  /** A4/B6: deckt die Lösung eines selbst bewerteten Formats auf – als schlichter Text, ohne Boxen. */
  function revealRecallItem(item, sectionEl, noClue) {
    if (!item || !item.slide || !SELF_RATED_TYPES[item.slide.type] || item.recallPhase !== 'prompt') return false;
    item.recallPhase = 'revealed';
    var slide = item.slide;
    var isExam = slide.type === 'exam_task';

    var promptControls = sectionEl.querySelector('.recall-prompt-controls');
    if (promptControls) promptControls.style.display = 'none';

    var mountEl = sectionEl.querySelector('.recall-mount');
    if (mountEl) {
      var points = isExam ? (slide.rubric || []) : (slide.keypoints || []);
      var listHtml = points.length
        ? '<ul class="reveal-points">' + points.map(function (kp) { return '<li>' + escapeHtml(kp) + '</li>'; }).join('') + '</ul>'
        : '';
      var rateHtml = noClue ? '' : (isExam
        ? '<div class="btn-row-3 rate-row">' +
            '<button type="button" class="pill-btn pill-btn-green interactive-el" data-action="recall-rate" data-rate="correct">Gelöst</button>' +
            '<button type="button" class="pill-btn interactive-el" data-action="recall-rate" data-rate="partial">Teilweise</button>' +
            '<button type="button" class="pill-btn pill-btn-coral interactive-el" data-action="recall-rate" data-rate="wrong">Nicht gelöst</button>' +
          '</div>'
        : '<div class="btn-row-2 rate-row">' +
            '<button type="button" class="pill-btn pill-btn-green interactive-el" data-action="recall-rate" data-rate="correct">Gewusst</button>' +
            '<button type="button" class="pill-btn pill-btn-coral interactive-el" data-action="recall-rate" data-rate="wrong">Nicht gewusst</button>' +
          '</div>');

      mountEl.innerHTML =
        '<div class="recall-answer-wrap">' +
          (isExam ? '<span class="reveal-label">Musterlösung</span>' : '') +
          '<p class="reveal-answer' + (isExam ? ' is-solution' : '') + '">' + escapeHtml(isExam ? slide.solution : slide.answer) + '</p>' +
          listHtml +
          rateHtml +
        '</div>';
    }
    sectionEl.classList.add('is-revealed');
    startReading(sectionEl, '.reveal-answer', 120);
    syncActionRail();
    return true;
  }

  /** Merkt sich das Urteil einer Antwort; angezeigt wird es von renderAfterAnswer. */
  function setVerdict(item, kind, title) {
    item.verdict = { kind: kind, title: title };
  }

  function truthLabel(slide) { return slide.is_bullshit ? 'Bullshit' : 'Stimmt'; }

  /** Kurzes Urteil (B1: Vorab-Frage neutral, B2: Kein Plan/sicher). */
  function feedbackFor(item, result, confidence) {
    if (result === 'unknown') return { kind: 'neutral', title: 'Kein Plan' };
    if (item.isPretest) {
      return result === 'correct' ? { kind: 'ok', title: 'Gut geschätzt' } : { kind: 'neutral', title: 'Nicht ganz' };
    }
    if (result === 'correct') return { kind: 'ok', title: confidence === 'unsure' ? 'Richtig · geraten' : 'Richtig' };
    return { kind: 'err', title: confidence === 'sure' ? 'Sicher, aber daneben' : 'Daneben' };
  }

  /**
   * Nach der Antwort: ein farbiges Status-Wort, EIN erklärender Satz, der Rest hinter „Mehr dazu“.
   * B1: bei der Vorab-Frage ist der Merksatz der Erklärung die Auflösung. B8: Skriptstelle.
   * C3: Plot-Twist wird sofort aufgelöst.
   */
  function renderAfterAnswer(item, sectionEl) {
    var mount = sectionEl.querySelector('.after-mount');
    if (!mount) return;
    var slide = item.slide;
    var info = item.resolutionInfo;
    var isSelf = Boolean(SELF_RATED_TYPES[slide.type]);
    var v = item.verdict || null;

    var status = v ? v.title : '';
    var kind = v ? v.kind : 'neutral';
    if (item.special === 'twist') status = 'Plot-Twist aufgelöst' + (status ? ' · ' + status : '');

    var main = '';
    var extra = [];
    if (isSelf) {
      if (info) { extra.push(formatBold(info.text)); if (info.subtext) extra.push(escapeHtml(info.subtext)); }
    } else if (item.isPretest && info) {
      main = formatBold(info.text);
      if (slide.fix) extra.push(escapeHtml(slide.fix));
      if (info.subtext) extra.push(escapeHtml(info.subtext));
    } else {
      main = slide.fix ? escapeHtml(slide.fix) : '';
      if (info) { extra.push(formatBold(info.text)); if (info.subtext) extra.push(escapeHtml(info.subtext)); }
      if (!main && extra.length) main = extra.shift();
    }

    var src = slide.sourceRef || (info && info.sourceRef) || '';
    var srcHtml = src ? '<span class="source-line">' + escapeHtml(src) + '</span>' : '';

    mount.innerHTML =
      '<div class="reveal">' +
        (status ? '<span class="reveal-status is-' + kind + '">' + escapeHtml(status) + '</span>' : '') +
        (main ? '<p class="reveal-main">' + main + '</p>' : '') +
        (extra.length
          ? '<button type="button" class="reveal-more interactive-el" data-action="reveal-more" aria-expanded="false">Mehr dazu</button>' +
            '<div class="reveal-extra" hidden>' + extra.map(function (t) { return '<p>' + t + '</p>'; }).join('') + srcHtml + '</div>'
          : srcHtml) +
      '</div>';
    // Mitlesen: die Frage gilt als gelesen, jetzt führt die Hervorhebung durch die Auflösung
    if (main) startReading(sectionEl, '.reveal-main', 120);
    else finishReading();
  }

  function hideAuxRow(sectionEl) {
    var rows = sectionEl.querySelectorAll('.aux-row');
    for (var i = 0; i < rows.length; i++) rows[i].classList.add('is-answered');
  }

  function finalizeInteractiveAnswer(item, sectionEl, result, confidence) {
    ensureSessionFresh();
    item.resolved = true;
    item.result = result;
    item.isCorrect = result === 'correct';
    item.confidence = confidence || '';

    var rec = recordAttemptInStore(store, {
      conceptId: item.conceptId || item.slide.conceptId,
      slideId: item.slide.id,
      type: item.slide.type,
      result: result,
      confidence: confidence || '',
      pretest: item.isPretest,
      special: item.special,
      now: Date.now(),
      sessionId: currentSessionId
    });

    if (!item.isPretest && !item.special) {
      sessionStats.answered += 1;
      if (result === 'correct') sessionStats.correct += 1;
    }
    if (rec.prevStage === 0 && rec.state.stage >= 1) sessionStats.newLearned += 1;
    if (rec.state.stage === 3 && rec.prevStage < 3) sessionStats.newlySolid += 1;
    else if (rec.state.stage > rec.prevStage && rec.prevStage > 0) sessionStats.stageUps += 1;

    if (currentMode === 'feed' && feedSelector) feedSelector.onAnswered(item, result, confidence);
    if (sectionEl) {
      sectionEl.classList.add('is-answered');
      hideAuxRow(sectionEl);
      renderAfterAnswer(item, sectionEl);
    }
    saveStore(store, STORE_KEY);
    schedulePushSync();

    // C2 + B7: Signale ergänzen nur – alles ist auch sichtbar
    if (item.isPretest) {
      // B1: richtiges Schätzen wird belohnt, ein Fehler bleibt ohne negatives Signal
      if (result === 'correct') { Signals.play('correct'); pulseBokeh('correct'); }
      else pulseBokeh('neutral');
    } else {
      var sig = nextStreakSignal(streak, result);
      streak = sig.streak;
      pulseBokeh(result === 'correct' ? 'correct' : 'wrong');
      if (sig.signal) Signals.play(sig.signal);
      if (sig.signal === 'streak') showToast('Serie: ' + streak + ' richtig in Folge');
    }
    var deck = getDeckById(item.deckId) || findDeckForConcept(store, item.conceptId);
    if (deck) setBackgroundForItem(item, deck);
    syncActionRail();
  }

  function selectionConfidence(item) {
    return item.guess ? 'unsure' : '';
  }

  function handleSwipePick(item, sectionEl, pickedBullshit, confidence) {
    if (!item || item.resolved) return;
    var isCorrect = pickedBullshit === Boolean(item.slide.is_bullshit);
    var conf = item.guess ? 'unsure' : (confidence || '');
    var btns = sectionEl.querySelectorAll('[data-action="swipe"]');
    for (var i = 0; i < btns.length; i++) btns[i].disabled = true;
    var zone = sectionEl.querySelector('.thumb-zone');
    if (zone) zone.classList.add('is-answered');
    var result = isCorrect ? 'correct' : 'wrong';
    var fb = feedbackFor(item, result, conf);
    setVerdict(item, fb.kind, fb.title + ' · ' + truthLabel(item.slide));
    finalizeInteractiveAnswer(item, sectionEl, result, conf);
  }

  function handleTapErrorPick(item, sectionEl, wordEl) {
    if (!item || item.resolved) return;
    var isTarget = wordEl.dataset.isTarget === '1';
    var trueEls = sectionEl.querySelectorAll('.error-word[data-is-target="1"]');
    for (var i = 0; i < trueEls.length; i++) trueEls[i].classList.add('is-correct-word');
    if (!isTarget) wordEl.classList.add('is-wrong-word');
    var conf = selectionConfidence(item);
    var result = isTarget ? 'correct' : 'wrong';
    var fb = feedbackFor(item, result, conf);
    setVerdict(item, fb.kind, fb.title);
    finalizeInteractiveAnswer(item, sectionEl, result, conf);
  }

  function markChoiceButtons(sectionEl, correctIdx, pickedIdx) {
    var btns = sectionEl.querySelectorAll('[data-action="choice"]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      b.disabled = true;
      var idx = Number(b.dataset.idx);
      if (idx === correctIdx) b.classList.add('is-correct');
      else if (idx === pickedIdx) b.classList.add('is-wrong');
      else b.classList.add('is-dimmed');
    }
  }

  function handleChoicePick(item, sectionEl, pickedIdx) {
    if (!item || item.resolved) return;
    var correctIdx = typeof item.displayCorrectIndex === 'number' ? item.displayCorrectIndex : item.slide.correct_index;
    var isCorrect = pickedIdx === correctIdx;
    markChoiceButtons(sectionEl, correctIdx, isCorrect ? -1 : pickedIdx);
    var conf = selectionConfidence(item);
    var result = isCorrect ? 'correct' : 'wrong';
    var fb = feedbackFor(item, result, conf);
    setVerdict(item, fb.kind, fb.title);
    finalizeInteractiveAnswer(item, sectionEl, result, conf);
  }

  /** rate: 'correct' | 'partial' | 'wrong' (B6: Teilweise = richtig, aber unsicher – hebt keine Stufe). */
  function handleRecallRating(item, sectionEl, rate) {
    if (!item || item.resolved || item.recallPhase !== 'revealed') return;
    if (rate === true) rate = 'correct';
    if (rate === false) rate = 'wrong';
    item.recallPhase = 'rated';

    var row = sectionEl.querySelector('.rate-row');
    if (row) row.style.display = 'none';
    var isExam = item.slide.type === 'exam_task';
    var verdicts = {
      correct: { kind: 'ok', title: isExam ? 'Gelöst' : 'Gewusst' },
      partial: { kind: 'neutral', title: 'Teilweise · noch nicht sicher' },
      wrong: { kind: 'err', title: (isExam ? 'Nicht gelöst' : 'Nicht gewusst') + ' · kommt wieder' }
    };
    setVerdict(item, verdicts[rate].kind, verdicts[rate].title);
    finalizeInteractiveAnswer(item, sectionEl, rate === 'wrong' ? 'wrong' : 'correct', rate === 'partial' ? 'unsure' : '');
  }

  /** B2: „Kein Plan“ zeigt die Lösung, protokolliert unknown und plant eine andere Variante ein. */
  function handleNoClue(item, sectionEl) {
    if (!item || item.resolved || item.recallPhase === 'rated') return;
    var slide = item.slide;
    if (slide.type === 'swipe') {
      var btns = sectionEl.querySelectorAll('[data-action="swipe"]');
      for (var i = 0; i < btns.length; i++) btns[i].disabled = true;
      var zone = sectionEl.querySelector('.thumb-zone');
      if (zone) zone.classList.add('is-answered');
      setVerdict(item, 'neutral', 'Kein Plan · ' + truthLabel(slide));
    } else if (slide.type === 'tap_error') {
      var trueEls = sectionEl.querySelectorAll('.error-word[data-is-target="1"]');
      for (var j = 0; j < trueEls.length; j++) trueEls[j].classList.add('is-correct-word');
      setVerdict(item, 'neutral', 'Kein Plan');
    } else if (slide.type === 'tap_choice') {
      var correctIdx = typeof item.displayCorrectIndex === 'number' ? item.displayCorrectIndex : slide.correct_index;
      markChoiceButtons(sectionEl, correctIdx, -1);
      setVerdict(item, 'neutral', 'Kein Plan');
    } else if (SELF_RATED_TYPES[slide.type]) {
      revealRecallItem(item, sectionEl, true);
      item.recallPhase = 'rated';
      setVerdict(item, 'neutral', 'Kein Plan · kommt wieder');
    } else {
      return;
    }
    finalizeInteractiveAnswer(item, sectionEl, 'unknown', '');
  }

  function itemForSection(sectionEl) {
    var slideIdx = Array.prototype.indexOf.call(feedTrackEl.children, sectionEl);
    return feedItems[slideIdx] || null;
  }

  // Event delegation for all interactive slide controls
  feedTrackEl.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-action], .error-word, #backToFeedBtn');
    if (!btn) return;

    if (btn.id === 'backToFeedBtn') {
      returnToFeed();
      return;
    }

    var action = btn.dataset.action;
    if (action === 'restart-session') {
      buildFeed('feed', false);
      return;
    }
    if (action === 'free-practice') {
      if (feedSelector && currentMode === 'feed') {
        feedSelector.freePractice = true;
        resumeFeed(true);
      } else {
        buildFeed('feed', true);
      }
      return;
    }
    if (action === 'open-decks') {
      openModal('decks');
      return;
    }

    var sectionEl = btn.closest('.feed-slide');
    if (!sectionEl) return;
    var item = itemForSection(sectionEl);
    if (!item) return;

    if (btn.classList.contains('error-word')) {
      handleTapErrorPick(item, sectionEl, btn);
      return;
    }

    if (action === 'swipe') {
      handleSwipePick(item, sectionEl, btn.dataset.pick === 'bullshit', '');
    } else if (action === 'choice') {
      handleChoicePick(item, sectionEl, Number(btn.dataset.idx));
    } else if (action === 'recall-reveal') {
      revealRecallItem(item, sectionEl);
    } else if (action === 'toggle-kp') {
      btn.classList.toggle('is-checked');
    } else if (action === 'recall-rate') {
      handleRecallRating(item, sectionEl, btn.dataset.rate);
    } else if (action === 'no-clue') {
      handleNoClue(item, sectionEl);
    } else if (action === 'reveal-more') {
      var extraEl = btn.nextElementSibling;
      if (extraEl) {
        var open = extraEl.hasAttribute('hidden');
        if (open) extraEl.removeAttribute('hidden'); else extraEl.setAttribute('hidden', '');
        btn.textContent = open ? 'Weniger' : 'Mehr dazu';
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
    } else if (action === 'guess') {
      item.guess = !item.guess;
      btn.classList.toggle('is-on', item.guess);
      btn.setAttribute('aria-pressed', item.guess ? 'true' : 'false');
    }
  });

  // ---- C1: Endlos-Feed ---------------------------------------------------------
  function ensureSessionFresh() {
    var now = Date.now();
    if (now - lastActivityAt > SESSION_IDLE_MS || startOfLocalDay(now) !== startOfLocalDay(lastActivityAt)) {
      currentSessionId = newSessionId();
      if (feedSelector) feedSelector.rollSession(currentSessionId);
    }
    lastActivityAt = now;
  }

  function statsDelta() {
    var d = {};
    Object.keys(sessionStats).forEach(function (k) { d[k] = sessionStats[k] - (checkpointBase[k] || 0); });
    return d;
  }

  function pushFeedItem(item) {
    feedItems.push(item);
    feedTrackEl.appendChild(renderSlide(item));
  }

  function appendNextFromSelector() {
    if (!feedSelector) return false;
    // Statt „Runde durch“: ein überswipebarer Checkpoint
    if (sinceCheckpoint >= CHECKPOINT_EVERY) {
      sinceCheckpoint = 0;
      var progNow = feedProgress();
      var cp = { slide: { id: 'checkpoint_' + feedItems.length, type: 'checkpoint' }, resolved: true, delta: statsDelta(),
        progFrom: checkpointProgress || progNow, progTo: progNow };
      checkpointProgress = progNow;
      checkpointBase = Object.assign({}, sessionStats);
      pushFeedItem(cp);
      return true;
    }
    var nextRes = feedSelector.next();
    saveStore(store, STORE_KEY);

    if (nextRes.done) {
      feedIdle = true;
      var today = todayStats(store, Date.now());
      var dayDone = today.answered > 0 && !dayDoneShown;
      if (dayDone) dayDoneShown = true;
      pushFeedItem({
        slide: { id: 'feed_idle_' + feedItems.length, type: 'feed_idle' },
        conceptTitle: '',
        deferredCount: nextRes.deferredCount || 0,
        resolved: true,
        dayDone: dayDone,
        // Partikel und Ton nur, wenn in dieser Sitzung gelernt wurde – nicht schon beim bloßen Öffnen
        celebrate: sessionStats.answered > 0,
        today: today,
        progFrom: dayDone ? dayStartProgress(getFeedDecks(), store, today) : null,
        progTo: dayDone ? feedProgress() : null,
        delta: today
      });
      return true;
    }

    feedIdle = false;
    sinceCheckpoint += 1;
    pushFeedItem(nextRes);
    return true;
  }

  /** Vom „Nichts fällig“-Zustand aus weitermachen, ohne den Feed neu zu starten. */
  function resumeFeed(stepAfter) {
    ensureSessionFresh();
    var res = feedSelector.next();
    saveStore(store, STORE_KEY);
    if (res.done) {
      showToast('Gerade nichts fällig – schau später wieder rein');
      snapToIndex(currentIndex, true);
      return false;
    }
    feedIdle = false;
    sinceCheckpoint += 1;
    pushFeedItem(res);
    if (stepAfter) snapToIndex(feedItems.length - 1, true);
    return true;
  }

  function feedDeckLabel(decks) {
    if (decks.length === 1) return decks[0].title;
    return decks.length + ' Decks';
  }

  function buildReviewItems(decks, mode) {
    var items = [];
    decks.forEach(function (deck) {
      (deck.concepts || []).forEach(function (concept) {
        var st = ensureConceptState(store, concept.id);
        // v10: genau die Karten, die markiert wurden – in der Reihenfolge des Themas
        var marked = markedSlideIds(st, mode);
        if (marked.length === 0) return;
        var info = null;
        concept.slides.forEach(function (sl) { if (sl.type === 'info' && !info) info = sl; });
        var ordered = concept.slides.filter(function (sl) { return marked.indexOf(sl.id) !== -1; });
        ordered.forEach(function (sl) {
          var item = {
            slide: sl,
            conceptId: concept.id,
            conceptTitle: concept.title,
            deckId: deck.id,
            isRetry: false,
            resolved: sl.type === 'info',
            recallPhase: SELF_RATED_TYPES[sl.type] ? 'prompt' : null,
            resolutionInfo: (sl.type !== 'info' && info) ? info : null,
            isCorrect: null,
            guess: false
          };
          if (sl.type === 'tap_choice') {
            var sh = shuffleForSlide(store, sl, Math.random);
            item.displayOptions = sh.displayOptions;
            item.displayCorrectIndex = sh.displayCorrectIndex;
          }
          items.push(item);
        });
      });
    });
    // B1: nie zwei info-Slides direkt hintereinander
    for (var i = 1; i < items.length; i++) {
      if (items[i].slide.type === 'info' && items[i - 1].slide.type === 'info') {
        for (var j = i + 1; j < items.length; j++) {
          if (items[j].slide.type !== 'info') {
            var tmp = items[i]; items[i] = items[j]; items[j] = tmp;
            break;
          }
        }
      }
    }
    return items;
  }

  // v10: Wer kurz in Hä?/Gespeichert schaut, findet den Feed danach genau so wieder (Karte, Zähler, Wiederholungen)
  var feedStash = null;

  function stashFeed() {
    var nodes = [];
    while (feedTrackEl.firstChild) nodes.push(feedTrackEl.removeChild(feedTrackEl.firstChild));
    feedStash = {
      items: feedItems, nodes: nodes, index: currentIndex, selector: feedSelector,
      sessionId: currentSessionId, sessionStats: sessionStats, checkpointBase: checkpointBase,
      sinceCheckpoint: sinceCheckpoint, checkpointProgress: checkpointProgress,
      sessionProgressStart: sessionProgressStart, dayDoneShown: dayDoneShown, streak: streak, feedIdle: feedIdle
    };
  }

  function syncModeTabs() {
    var modeBtns = document.querySelectorAll('.mode-tab');
    for (var m = 0; m < modeBtns.length; m++) {
      modeBtns[m].classList.toggle('is-active', modeBtns[m].dataset.mode === currentMode);
    }
  }

  /** Zurück in den Feed: gemerkten Stand wiederherstellen, sonst neu aufbauen. */
  function returnToFeed() {
    if (currentMode === 'feed') return false;
    var st = feedStash;
    if (!st || feedDirty) { buildFeed('feed', false); return false; }
    feedStash = null;
    currentMode = 'feed';
    scheduleHistorySync();
    syncModeTabs();
    finishReading();
    feedItems = st.items;
    feedTrackEl.innerHTML = '';
    st.nodes.forEach(function (n) { feedTrackEl.appendChild(n); });
    currentIndex = st.index;
    feedSelector = st.selector;
    currentSessionId = st.sessionId;
    sessionStats = st.sessionStats;
    checkpointBase = st.checkpointBase;
    sinceCheckpoint = st.sinceCheckpoint;
    checkpointProgress = st.checkpointProgress;
    sessionProgressStart = st.sessionProgressStart;
    dayDoneShown = st.dayDoneShown;
    streak = st.streak;
    feedIdle = st.feedIdle;
    var decks = getFeedDecks();
    deckPillTitleEl.textContent = decks.length ? feedDeckLabel(decks) : 'BrainFeed';
    actionRailEl.classList.remove('is-hidden');
    syncSlideHeights();
    var curr = feedItems[currentIndex];
    if (curr && curr.deckId) setBackgroundForItem(curr);
    updateModeBadges();
    syncActionRail();
    updateProgressBar();
    return true;
  }

  function buildFeed(mode, freePractice) {
    var nextMode = mode || 'feed';
    if (currentMode === 'feed' && nextMode !== 'feed' && feedSelector && feedItems.length && !feedDirty) stashFeed();
    else if (nextMode === 'feed' || feedDirty) feedStash = null;
    currentMode = nextMode;
    scheduleHistorySync();
    currentSessionId = newSessionId();
    lastActivityAt = Date.now();
    feedDirty = false;
    var decks = getFeedDecks();
    deckPillTitleEl.textContent = decks.length ? feedDeckLabel(decks) : 'BrainFeed';

    syncModeTabs();

    feedItems = [];
    feedTrackEl.innerHTML = '';
    currentIndex = 0;
    feedIdle = false;
    sessionStats = createSessionStats();
    checkpointBase = createSessionStats();
    sinceCheckpoint = 0;
    sessionProgressStart = feedProgress();
    checkpointProgress = sessionProgressStart;
    dayDoneShown = false;
    streak = 0;
    feedSelector = null;
    setBackgroundForDeck(decks[0] || getActiveDeck());

    if (currentMode === 'feed' && decks.length) {
      var warmupAtStart = 0;
      if (coldStartPending) {
        coldStartPending = false;
        // Nach dem kompletten Schließen: mit 60 % ist die 1. oder 2. Karte eine leichte Frage
        if (Math.random() < COLD_START_WARMUP_CHANCE) warmupAtStart = Math.random() < 0.5 ? 1 : 2;
      }
      feedSelector = new FeedSelector(decks, store, { freePractice: Boolean(freePractice), sessionId: currentSessionId, specials: true, warmups: true, warmupAtStart: warmupAtStart });
      appendNextFromSelector();
      snapToIndex(0, false);
      updateModeBadges();
      syncActionRail();
      updateProgressBar();
      announceTightPlans(decks);
      return;
    }

    feedItems = buildReviewItems(decks, currentMode);

    if (feedItems.length === 0) {
      var emptySec = document.createElement('section');
      emptySec.className = 'feed-slide';
      emptySec.style.height = getSlideHeight() + 'px';
      var title = currentMode === 'huh' ? 'Alles klar bisher' : 'Merkliste ist leer';
      var copy = currentMode === 'huh'
        ? 'Doppeltippe auf eine Karte oder tippe rechts auf „Hä?“, um Karten zu sammeln, die du nicht verstanden hast.'
        : 'Tippe rechts auf das Lesezeichen, um wichtige Karten für später zu merken.';
      emptySec.innerHTML =
        '<div class="slide-inner">' +
          '<h2 class="slide-headline" style="font-size:1.45rem;">' + escapeHtml(title) + '</h2>' +
          '<p class="slide-body">' + escapeHtml(copy) + '</p>' +
          '<button type="button" id="backToFeedBtn" class="pill-btn interactive-el" style="margin-top:8px;">Zurück zum Feed</button>' +
        '</div>';
      feedTrackEl.appendChild(emptySec);
      actionRailEl.classList.add('is-hidden');
      snapToIndex(0, false);
      updateModeBadges();
      updateProgressBar();
      return;
    }

    var frag = document.createDocumentFragment();
    for (var fi = 0; fi < feedItems.length; fi++) frag.appendChild(renderSlide(feedItems[fi]));
    feedTrackEl.appendChild(frag);
    actionRailEl.classList.remove('is-hidden');
    snapToIndex(0, false);
    updateModeBadges();
    syncActionRail();
    updateProgressBar();
  }

  /** B5: Wird die Zeit zu knapp, sagt die App das offen. */
  function announceTightPlans(decks) {
    var plans = tightPlans(decks, Date.now());
    if (plans.length) showToast(plans[0].label + ': ' + plans[0].openCount + ' Konzepte offen – Zeit wird knapp');
  }

  // =========================================================================
  // 11. DRAG PHYSICS, WHEEL, KEYBOARD & DOUBLE-TAP "HÄ?"
  // =========================================================================
  function snapToIndex(targetIdx, animate) {
    var maxIdx = Math.max(0, feedItems.length - 1);
    var prevIndex = currentIndex;
    currentIndex = Math.max(0, Math.min(maxIdx, targetIdx));
    if (currentIndex !== prevIndex && currentMode === 'feed') countScroll(Math.abs(currentIndex - prevIndex) * getSlideHeight());
    if (animate && currentIndex !== prevIndex) nudgeParticles(currentIndex > prevIndex ? 1 : -1);
    readCurrentSlide();
    var y = -currentIndex * getSlideHeight();
    feedTrackEl.style.transition = (animate && !reducedMotion) ? 'transform 0.32s cubic-bezier(0.22, 1, 0.36, 1)' : 'none';
    feedTrackEl.style.transform = 'translate3d(0, ' + y + 'px, 0)';
    var curr = feedItems[currentIndex];
    if (curr && curr.deckId) setBackgroundForItem(curr);
    if (curr && (curr.slide.type === 'checkpoint' || curr.slide.type === 'feed_idle') && !curr.celebrated) {
      var shownEl = feedTrackEl.children[currentIndex];
      setTimeout(function () { celebrateItem(curr, shownEl); }, animate && !reducedMotion ? 320 : 30);
    }
    syncActionRail();
    updateProgressBar();
  }

  function updateProgressBar() {
    if (feedItems.length === 0) { progressBarEl.style.width = '0%'; return; }
    var pct;
    if (currentMode === 'feed') {
      // C1: Fortschritt bis zum nächsten Checkpoint
      var curr = feedItems[currentIndex];
      if (curr && curr.slide.type === 'feed_idle') pct = 100;
      else {
        var n = 0;
        for (var i = currentIndex; i >= 0; i--) {
          if (feedItems[i].slide.type === 'checkpoint') break;
          n++;
        }
        pct = Math.min(100, (n / CHECKPOINT_EVERY) * 100);
      }
    } else {
      pct = ((currentIndex + 1) / feedItems.length) * 100;
    }
    progressBarEl.style.width = pct + '%';
  }

  function shakeGateAndWarn(item) {
    var slideEl = feedTrackEl.children[currentIndex];
    if (slideEl && !reducedMotion) {
      var target = slideEl.querySelector('.gate-controls') || slideEl.querySelector('.recall-answer-wrap') || slideEl.querySelector('.slide-inner');
      if (target) {
        target.classList.remove('animate-shake');
        void target.offsetWidth;
        target.classList.add('animate-shake');
      }
    }
    if (item && SELF_RATED_TYPES[item.slide.type]) {
      showToast(item.recallPhase === 'prompt' ? 'Erst aufdecken und bewerten' : 'Bitte erst ehrlich bewerten');
    } else {
      showToast('Erst beantworten – oder „Kein Plan“');
    }
  }

  function tryStepSlide(dir) {
    if (feedItems.length === 0) return;
    if (dir > 0) {
      var curr = feedItems[currentIndex];
      if (isGateLockedForItem(curr)) {
        shakeGateAndWarn(curr);
        snapToIndex(currentIndex, true);
        return;
      }
      if (currentIndex === feedItems.length - 1 && currentMode === 'feed' && feedSelector) {
        ensureSessionFresh();
        if (curr && curr.slide.type === 'feed_idle') {
          resumeFeed(true);
          return;
        }
        appendNextFromSelector();
      }
      snapToIndex(Math.min(feedItems.length - 1, currentIndex + 1), true);
    } else if (dir < 0) {
      snapToIndex(Math.max(0, currentIndex - 1), true);
    }
  }

  function spawnHuhBurst(x, y) {
    if (reducedMotion) return;
    var div = document.createElement('div');
    div.className = 'tap-huh-burst';
    div.style.left = x + 'px';
    div.style.top = y + 'px';
    div.style.setProperty('--tilt', (Math.random() * 28 - 14).toFixed(1) + 'deg');
    div.innerHTML =
      '<svg width="86" height="86" viewBox="0 0 36 36" fill="none">' +
        '<circle cx="18" cy="18" r="15.5" fill="#ff6b4a" stroke="#ff6b4a" stroke-width="2" />' +
        '<path d="M14.3 14.2C14.3 12 16 10.5 18.2 10.5C20.4 10.5 22 11.9 22 13.8C22 15.3 21 16.3 19.6 17C18.5 17.6 18 18.2 18 19.4V20.1" stroke="#070912" stroke-width="2.6" stroke-linecap="round" />' +
        '<circle cx="18" cy="24.5" r="1.65" fill="#070912" />' +
      '</svg>';
    document.body.appendChild(div);
    setTimeout(function () { if (div.parentNode) div.parentNode.removeChild(div); }, 740);
  }

  function isContentItem(item) {
    return Boolean(item && item.slide && !NON_CONTENT_TYPES[item.slide.type]);
  }

  function triggerDoubleTapHuh(x, y) {
    var curr = feedItems[currentIndex];
    if (!isContentItem(curr)) return;
    spawnHuhBurst(x, y);
    var st = ensureConceptState(store, curr.conceptId || curr.slide.conceptId);
    setSlideMark(st, 'huh', curr.slide.id, true);
    if (currentMode === 'feed' && feedSelector) {
      feedSelector.scheduleRetry(curr.conceptId || curr.slide.conceptId, curr.slide.id);
    }
    saveStore(store, STORE_KEY);
    animateIconPop(railHuhSvg);
    syncActionRail();
    updateModeBadges();
    showToast('Als „Hä?“ markiert – kommt später nochmal');
  }

  var DRAG_BLOCK_SELECTOR = 'input, textarea, select, .action-rail, .top-bar, .modal-overlay, .drawer-overlay';
  var CONTROL_SELECTOR = 'button, a, .interactive-el';
  var SWIPE_MAX_PX = 210;
  var suppressClickUntil = 0;

  function getScrollableInner(dir) {
    var slideEl = feedTrackEl.children[currentIndex];
    var inner = slideEl ? slideEl.querySelector('.slide-inner') : null;
    if (!inner) return null;
    var max = inner.scrollHeight - inner.clientHeight;
    if (max <= 1) return null;
    if (dir > 0 && inner.scrollTop >= max - 1) return null;
    if (dir < 0 && inner.scrollTop <= 0) return null;
    return inner;
  }

  /** B2: zeigt beim Wischen Richtung und ob die Schwelle für „sicher“ erreicht ist. */
  function updateSwipeMeter(sectionEl, dx) {
    var meter = sectionEl ? sectionEl.querySelector('.swipe-meter') : null;
    if (!meter) return;
    var abs = Math.min(SWIPE_MAX_PX, Math.abs(dx));
    var dir = dx >= 0 ? 1 : -1;
    var isBs = swipeDirIsBullshit(dir);
    var label = isBs ? 'Bullshit' : 'Stimmt';
    var txt = abs < SWIPE_COMMIT_PX ? label + ' …' : (abs < SWIPE_SURE_PX ? label + ' · unsicher' : label + ' · sicher');
    meter.querySelector('.swipe-meter-label').textContent = txt;
    var fill = meter.querySelector('.swipe-meter-fill');
    var w = (abs / SWIPE_MAX_PX) * 50;
    fill.style.width = w.toFixed(1) + '%';
    fill.style.left = (dir > 0 ? 50 : 50 - w).toFixed(1) + '%';
    meter.classList.toggle('is-bullshit', isBs);
    meter.classList.toggle('is-true', !isBs);
    meter.classList.toggle('is-sure', abs >= SWIPE_SURE_PX);
  }

  /** C4: Randleuchte passend zur Wischrichtung (rechts = Stimmt). */
  function glowElForDir(dir) { return dir > 0 ? edgeGlowRightEl : edgeGlowLeftEl; }

  // A swipe that started on a button must not also press it
  feedViewportEl.addEventListener('click', function (e) {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  var drag = { active: false, pointerId: null, startX: 0, startY: 0, lastX: 0, lastY: 0, startTime: 0, axis: null, moved: false };
  var lastTapTime = 0, lastTapX = 0, lastTapY = 0;

  // NEVER preventDefault on pointerdown!
  feedViewportEl.addEventListener('pointerdown', function (e) {
    if (isModalOpen || isCommentsOpen || isEditorOpen || isActionsOpen) return;
    if (e.button !== undefined && e.button !== 0) return;
    if (feedItems.length === 0) return;
    if (e.target && e.target.closest && e.target.closest(DRAG_BLOCK_SELECTOR)) return;
    suppressClickUntil = 0;
    drag.onControl = Boolean(e.target && e.target.closest && e.target.closest(CONTROL_SELECTOR));
    drag.scroller = null;

    drag.active = true;
    drag.pointerId = e.pointerId;
    drag.startX = drag.lastX = e.clientX;
    drag.startY = drag.lastY = e.clientY;
    drag.startTime = Date.now();
    drag.axis = null;
    drag.moved = false;
    // D: langer Druck auf eine Slide öffnet „Bearbeiten · Variante · Löschen“
    clearTimeout(drag.longTimer);
    drag.longFired = false;
    var pressed = feedItems[currentIndex];
    if (isContentItem(pressed)) {
      drag.longTimer = setTimeout(function () {
        if (!drag.active || drag.moved) return;
        drag.longFired = true;
        suppressClickUntil = Date.now() + 700;
        openSlideActions(pressed);
      }, LONG_PRESS_MS);
    }
  });

  feedViewportEl.addEventListener('pointermove', function (e) {
    if (!drag.active || e.pointerId !== drag.pointerId) return;
    var dx = e.clientX - drag.startX;
    var dy = e.clientY - drag.startY;
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;

    if (!drag.axis) {
      if (Math.abs(dx) <= 8 && Math.abs(dy) <= 8) return;
      drag.moved = true;
      clearTimeout(drag.longTimer);
      var curr = feedItems[currentIndex];
      var allowHoriz = curr && curr.slide.type === 'swipe' && !curr.resolved;
      drag.axis = (allowHoriz && Math.abs(dx) > Math.abs(dy) * 1.15) ? 'x' : 'y';
      if (drag.axis === 'y') {
        drag.scroller = getScrollableInner(dy < 0 ? 1 : -1);
        if (drag.scroller) drag.scrollStart = drag.scroller.scrollTop;
      }
      try { feedViewportEl.setPointerCapture(e.pointerId); } catch (err) {}
    }

    if (drag.axis === 'y' && drag.scroller) {
      drag.scroller.scrollTop = drag.scrollStart - dy;
    } else if (drag.axis === 'y') {
      var baseY = -currentIndex * getSlideHeight();
      var currY = feedItems[currentIndex];
      var effDy = dy;
      var atBottomEnd = currentIndex >= feedItems.length - 1 && currentMode !== 'feed';
      if (dy < 0 && (isGateLockedForItem(currY) || atBottomEnd)) {
        effDy = Math.max(-72, dy * 0.2);
      } else if (dy > 0 && currentIndex === 0) {
        effDy = Math.min(72, dy * 0.2);
      }
      feedTrackEl.style.transition = 'none';
      feedTrackEl.style.transform = 'translate3d(0, ' + (baseY + effDy) + 'px, 0)';
    } else if (drag.axis === 'x') {
      var slideEl = feedTrackEl.children[currentIndex];
      var stage = slideEl ? slideEl.querySelector('.swipe-stage') : null;
      var clamped = Math.max(-SWIPE_MAX_PX, Math.min(SWIPE_MAX_PX, dx));
      if (stage) {
        stage.classList.add('is-dragging');
        stage.style.transform = reducedMotion
          ? 'translate3d(' + (clamped * 0.35).toFixed(1) + 'px, 0, 0)'
          : 'translate3d(' + clamped + 'px, 0, 0) rotate(' + (clamped * 0.03).toFixed(2) + 'deg)';
      }
      if (slideEl) {
        slideEl.classList.add('is-swiping');
        updateSwipeMeter(slideEl, clamped);
      }
      var intensity = Math.min(1, Math.abs(dx) / 130);
      var on = glowElForDir(dx >= 0 ? 1 : -1);
      var off = glowElForDir(dx >= 0 ? -1 : 1);
      on.style.opacity = intensity.toFixed(2);
      off.style.opacity = '0';
    }
  });

  function finishDrag(e) {
    if (!drag.active || (e.pointerId !== undefined && e.pointerId !== drag.pointerId)) return;
    var dx = drag.lastX - drag.startX;
    var dy = drag.lastY - drag.startY;
    var dt = Math.max(1, Date.now() - drag.startTime);
    var axis = drag.axis;
    var moved = drag.moved;
    var tapX = e.clientX || drag.startX;
    var tapY = e.clientY || drag.startY;

    drag.active = false;
    drag.axis = null;
    clearTimeout(drag.longTimer);
    if (drag.longFired) {
      drag.longFired = false;
      try { if (feedViewportEl.hasPointerCapture(drag.pointerId)) feedViewportEl.releasePointerCapture(drag.pointerId); } catch (err) {}
      return;
    }
    if (moved) suppressClickUntil = Date.now() + 350;
    try {
      if (feedViewportEl.hasPointerCapture(drag.pointerId)) feedViewportEl.releasePointerCapture(drag.pointerId);
    } catch (err) {}
    edgeGlowLeftEl.style.opacity = '0';
    edgeGlowRightEl.style.opacity = '0';

    if (!moved) {
      if (drag.onControl) return;
      var now = Date.now();
      if (now - lastTapTime <= 340 && Math.hypot(tapX - lastTapX, tapY - lastTapY) <= 72) {
        triggerDoubleTapHuh(tapX, tapY);
        lastTapTime = 0;
        return;
      }
      lastTapTime = now;
      lastTapX = tapX;
      lastTapY = tapY;
      return;
    }

    if (axis === 'y' && drag.scroller) {
      drag.scroller = null;
      return;
    }

    if (axis === 'y') {
      var thresh = Math.min(105, getSlideHeight() * 0.16);
      var vel = dy / dt;
      if (dy < -thresh || vel < -0.45) tryStepSlide(1);
      else if (dy > thresh || vel > 0.45) tryStepSlide(-1);
      else snapToIndex(currentIndex, true);
    } else if (axis === 'x') {
      var slideEl = feedTrackEl.children[currentIndex];
      var stage = slideEl ? slideEl.querySelector('.swipe-stage') : null;
      if (stage) {
        stage.classList.remove('is-dragging');
        stage.style.transform = '';
      }
      if (slideEl) slideEl.classList.remove('is-swiping');
      var curr = feedItems[currentIndex];
      var abs = Math.abs(dx);
      var conf = swipeConfidence(abs);
      if (curr && curr.slide.type === 'swipe' && !curr.resolved && conf) {
        // B2: kurz = unsicher, lang = sicher; C4: Richtung aus SWIPE_MAP
        handleSwipePick(curr, slideEl, swipeDirIsBullshit(dx > 0 ? 1 : -1), conf);
      }
    }
  }

  feedViewportEl.addEventListener('pointerup', finishDrag);
  feedViewportEl.addEventListener('pointercancel', finishDrag);

  var lastWheelAt = 0;
  feedViewportEl.addEventListener('wheel', function (e) {
    if (isModalOpen || isCommentsOpen) return;
    e.preventDefault();
    var scroller = getScrollableInner(e.deltaY > 0 ? 1 : -1);
    if (scroller) {
      scroller.scrollTop += e.deltaY;
      lastWheelAt = Date.now();
      return;
    }
    var now = Date.now();
    if (now - lastWheelAt < 380 || Math.abs(e.deltaY) < 22) return;
    lastWheelAt = now;
    tryStepSlide(e.deltaY > 0 ? 1 : -1);
  }, { passive: false });

  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (isEditorOpen) { if (composerKey) closeComposer(); else closeEditor(); }
      else if (isActionsOpen) closeSlideActions();
      else if (isModalOpen) closeModal();
      else if (isCommentsOpen) { if (editingNoteId) cancelEditComment(true); else closeComments(); }
      return;
    }
    if (isModalOpen || isCommentsOpen || isEditorOpen || isActionsOpen) return;
    var tag = document.activeElement ? document.activeElement.tagName : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    var curr = feedItems[currentIndex];
    var slideEl = feedTrackEl.children[currentIndex];
    var isSelf = curr && curr.slide && SELF_RATED_TYPES[curr.slide.type];

    if (e.key === 'ArrowDown' || e.key === 'PageDown') {
      e.preventDefault();
      tryStepSlide(1);
    } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
      e.preventDefault();
      tryStepSlide(-1);
    } else if ((e.key === ' ' || e.key === 'Enter') && isSelf && curr.recallPhase === 'prompt') {
      e.preventDefault();
      revealRecallItem(curr, slideEl);
    } else if (keyToSwipeDir(e.key) !== 0 && curr && curr.slide.type === 'swipe' && !curr.resolved) {
      // C4: Pfeiltasten nutzen dieselbe Zuordnung wie Wischen und Buttons
      e.preventDefault();
      handleSwipePick(curr, slideEl, swipeDirIsBullshit(keyToSwipeDir(e.key)), '');
    } else if ((e.key === '1' || e.key === '2' || e.key === '3') && isSelf && curr.recallPhase === 'revealed') {
      e.preventDefault();
      var isExam = curr.slide.type === 'exam_task';
      var rate = e.key === '1' ? 'correct' : (isExam ? (e.key === '2' ? 'partial' : 'wrong') : (e.key === '2' ? 'wrong' : null));
      if (rate) handleRecallRating(curr, slideEl, rate);
    }
  });

  window.addEventListener('resize', function () {
    resizeBokeh();
    syncSlideHeights();
  });

  // =========================================================================
  // 12. ACTION RAIL, MODE TABS & COMMENTS DRAWER
  // =========================================================================
  function animateIconPop(el) {
    if (reducedMotion) return;
    el.classList.remove('animate-pop');
    void el.offsetWidth;
    el.classList.add('animate-pop');
  }

  function updateModeBadges() {
    var huhCount = 0, savedCount = 0;
    getFeedDecks().forEach(function (deck) {
      for (var i = 0; i < deck.concepts.length; i++) {
        var st = ensureConceptState(store, deck.concepts[i].id);
        huhCount += markedSlideIds(st, 'huh').length;
        savedCount += markedSlideIds(st, 'saved').length;
      }
    });
    tabHuhBadgeEl.textContent = String(huhCount);
    tabHuhBadgeEl.classList.toggle('is-visible', huhCount > 0);
    tabSavedBadgeEl.textContent = String(savedCount);
    tabSavedBadgeEl.classList.toggle('is-visible', savedCount > 0);
  }

  function getSlideCommentCount(slide) {
    if (!slide || NON_CONTENT_TYPES[slide.type]) return 0;
    var ai = Array.isArray(slide.comments) ? slide.comments.length : 0;
    var usr = Array.isArray(store.userComments[slide.id]) ? store.userComments[slide.id].length : 0;
    return ai + usr;
  }

  function syncActionRail() {
    var curr = feedItems[currentIndex];
    if (!isContentItem(curr)) {
      actionRailEl.classList.add('is-hidden');
      return;
    }
    actionRailEl.classList.remove('is-hidden');

    var st = ensureConceptState(store, curr.conceptId || curr.slide.conceptId);
    var huhOn = isSlideMarked(st, 'huh', curr.slide.id);
    var savedOn = isSlideMarked(st, 'saved', curr.slide.id);
    railHuhBtn.classList.toggle('is-huh-active', huhOn);
    var huhCircle = railHuhSvg.querySelector('.huh-circle');
    var huhQ = railHuhSvg.querySelector('.huh-q');
    var huhDot = railHuhSvg.querySelector('.huh-dot');
    huhCircle.setAttribute('fill', huhOn ? '#ff6b4a' : 'none');
    huhCircle.setAttribute('stroke', huhOn ? '#ff6b4a' : '#ffffff');
    huhQ.setAttribute('stroke', huhOn ? '#070912' : '#ffffff');
    huhDot.setAttribute('fill', huhOn ? '#070912' : '#ffffff');

    var locked = isCommentsLockedForItem(curr);
    railCommentBtn.classList.toggle('is-locked', locked);
    railCommentBtn.dataset.locked = locked ? 'true' : 'false';
    railCommentBtn.setAttribute('aria-label', locked ? 'Kommentare gesperrt bis zur Antwort' : 'Kommentare öffnen');
    railCommentCountEl.textContent = String(getSlideCommentCount(curr.slide));

    railSaveBtn.classList.toggle('is-save-active', savedOn);
    var savePath = railSaveSvg.querySelector('.save-path');
    savePath.setAttribute('fill', savedOn ? '#facc15' : 'none');
    savePath.setAttribute('stroke', savedOn ? '#facc15' : '#ffffff');
    railSaveLabelEl.textContent = savedOn ? 'Gemerkt' : 'Merken';
  }

  railHuhBtn.addEventListener('click', function () {
    var curr = feedItems[currentIndex];
    if (!isContentItem(curr)) return;
    var cid = curr.conceptId || curr.slide.conceptId;
    var st = ensureConceptState(store, cid);
    var huhOn = setSlideMark(st, 'huh', curr.slide.id, !isSlideMarked(st, 'huh', curr.slide.id));
    if (huhOn && currentMode === 'feed' && feedSelector) {
      feedSelector.scheduleRetry(cid, curr.slide.id);
    }
    saveStore(store, STORE_KEY);
    animateIconPop(railHuhSvg);
    syncActionRail();
    updateModeBadges();
    if (huhOn) showToast('Als „Hä?“ markiert – kommt später nochmal');
    else {
      // Im Hä?-Tab bleibt die Karte stehen (kein Sprung an den Anfang); beim nächsten Öffnen ist sie weg
      showToast('„Hä?“ entfernt');
    }
  });

  railSaveBtn.addEventListener('click', function () {
    var curr = feedItems[currentIndex];
    if (!isContentItem(curr)) return;
    var st = ensureConceptState(store, curr.conceptId || curr.slide.conceptId);
    var savedOn = setSlideMark(st, 'saved', curr.slide.id, !isSlideMarked(st, 'saved', curr.slide.id));
    saveStore(store, STORE_KEY);
    animateIconPop(railSaveSvg);
    syncActionRail();
    updateModeBadges();
    if (savedOn) showToast('Karte gemerkt');
    else {
      showToast('Aus Merken entfernt');
    }
  });

  document.querySelectorAll('.mode-tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      if (tab.dataset.mode === 'feed') returnToFeed();
      else buildFeed(tab.dataset.mode, false);
    });
  });

  // ---- Kommentare (v9): weich ein-/ausklappen, Senden mit Animation, Tastatur bleibt offen, Bearbeiten ----
  var commentsSheetEl = commentsOverlayEl.querySelector('.drawer-sheet');
  var commentEditBarEl = document.getElementById('commentEditBar');
  var commentEditCancelBtn = document.getElementById('commentEditCancelBtn');
  var commentSendBtn = document.getElementById('commentSendBtn');
  var editingNoteId = null;
  var lastChangedNoteId = null;
  var commentsCloseTimer = null;
  var COMMENTS_CLOSE_MS = 400;

  /** Eigene Notiz anlegen (rein, testbar). */
  function addUserComment(targetStore, slideId, text, now) {
    var t = String(text == null ? '' : text).trim();
    if (!t || !slideId) return null;
    if (!targetStore.userComments || typeof targetStore.userComments !== 'object') targetStore.userComments = {};
    if (!Array.isArray(targetStore.userComments[slideId])) targetStore.userComments[slideId] = [];
    var note = { id: generateUUID(), author: '@du', text: t, createdAt: now || Date.now() };
    targetStore.userComments[slideId].push(note);
    return note;
  }

  /** Eigene Notiz ändern; merkt sich, wann sie bearbeitet wurde. */
  function editUserComment(targetStore, slideId, noteId, text, now) {
    var t = String(text == null ? '' : text).trim();
    var list = targetStore.userComments && targetStore.userComments[slideId];
    if (!t || !Array.isArray(list)) return null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === noteId) {
        if (list[i].text !== t) {
          list[i].text = t;
          list[i].editedAt = now || Date.now();
        }
        return list[i];
      }
    }
    return null;
  }

  function deleteUserComment(targetStore, slideId, noteId) {
    var list = targetStore.userComments && targetStore.userComments[slideId];
    if (!Array.isArray(list)) return false;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === noteId) {
        list.splice(i, 1);
        if (list.length === 0) delete targetStore.userComments[slideId];
        return true;
      }
    }
    return false;
  }

  function currentCommentSlide() {
    var curr = feedItems[currentIndex];
    return curr && curr.slide ? curr.slide : null;
  }

  function renderComments() {
    var slide = currentCommentSlide();
    if (!slide) return;
    var aiList = Array.isArray(slide.comments) ? slide.comments : [];
    var userList = Array.isArray(store.userComments[slide.id]) ? store.userComments[slide.id] : [];
    // ältere Notizen ohne ID nachrüsten, damit Bearbeiten/Löschen eindeutig ist
    var patched = false;
    userList.forEach(function (n) { if (!n.id) { n.id = generateUUID(); patched = true; } });
    if (patched) saveStore(store, STORE_KEY);
    var total = aiList.length + userList.length;
    commentsTitleEl.textContent = total + ' ' + (total === 1 ? 'Kommentar' : 'Kommentare');

    if (total === 0) {
      commentsListEl.innerHTML = '<p style="text-align:center;color:var(--text-dim);font-size:13px;padding:24px 0;">Noch keine Kommentare. Ergänze unten deine eigene Eselsbrücke.</p>';
      return;
    }

    var html = '';
    for (var i = 0; i < aiList.length; i++) {
      var c = aiList[i];
      var init = (c.author.replace(/^@/, '')[0] || 'K').toUpperCase();
      html +=
        '<div class="comment-row">' +
          '<div class="comment-avatar">' + escapeHtml(init) + '</div>' +
          '<div class="comment-content">' +
            '<div class="comment-meta"><span class="comment-author">' + escapeHtml(c.author) + '</span></div>' +
            '<p class="comment-text">' + escapeHtml(c.text) + '</p>' +
          '</div>' +
        '</div>';
    }
    for (var u = 0; u < userList.length; u++) {
      var note = userList[u];
      var cls = 'comment-row is-own' + (note.id === lastChangedNoteId ? ' is-new' : '') + (note.id === editingNoteId ? ' is-being-edited' : '');
      var open = note.id === openNoteActionsId;
      var confirmDel = note.id === pendingNoteDeleteId;
      html +=
        '<div class="' + cls + '" data-note-id="' + escapeHtml(note.id) + '">' +
          '<div class="comment-avatar is-user">D</div>' +
          '<div class="comment-content">' +
            '<div class="comment-bubble' + (open ? ' is-open' : '') + '" data-note-bubble="' + escapeHtml(note.id) + '">' +
              '<div class="comment-meta">' +
                '<span class="comment-author">' + escapeHtml(note.author || '@du') +
                  (note.editedAt ? '<span class="comment-edited">· bearbeitet</span>' : '') +
                '</span>' +
                '<button type="button" class="comment-more-btn" data-note-more="' + escapeHtml(note.id) + '" aria-label="Optionen" aria-expanded="' + (open ? 'true' : 'false') + '">⋯</button>' +
              '</div>' +
              '<p class="comment-text">' + escapeHtml(note.text) + '</p>' +
            '</div>' +
            (open
              ? '<div class="comment-actions-row">' +
                  '<button type="button" class="comment-act" data-edit-note="' + escapeHtml(note.id) + '">Bearbeiten</button>' +
                  '<button type="button" class="comment-act is-danger' + (confirmDel ? ' is-confirm' : '') + '" data-del-note="' + escapeHtml(note.id) + '">' +
                    (confirmDel ? 'Wirklich löschen?' : 'Löschen') +
                  '</button>' +
                '</div>'
              : '') +
          '</div>' +
        '</div>';
    }
    commentsListEl.innerHTML = html;
    lastChangedNoteId = null;
  }

  function setEditMode(noteId) {
    editingNoteId = noteId || null;
    commentFormEl.classList.toggle('is-editing', Boolean(editingNoteId));
    commentEditBarEl.hidden = !editingNoteId;
    commentSendBtn.setAttribute('aria-label', editingNoteId ? 'Änderung speichern' : 'Notiz senden');
  }

  function startEditComment(noteId) {
    var slide = currentCommentSlide();
    var list = slide && store.userComments[slide.id];
    if (!Array.isArray(list)) return;
    var note = list.filter(function (n) { return n.id === noteId; })[0];
    if (!note) return;
    setEditMode(noteId);
    commentInputEl.value = note.text;
    renderComments();
    commentInputEl.focus();
    try { commentInputEl.setSelectionRange(note.text.length, note.text.length); } catch (err) {}
  }

  function cancelEditComment(keepFocus) {
    if (!editingNoteId) return;
    setEditMode(null);
    commentInputEl.value = '';
    renderComments();
    if (keepFocus) commentInputEl.focus();
  }

  // v10: Aktionen für eigene Kommentare – per „⋯“ oder langem Druck auf die Sprechblase
  var openNoteActionsId = null;
  var pendingNoteDeleteId = null;
  var noteLongPress = { timer: null, x: 0, y: 0, fired: false };

  function toggleNoteActions(id) {
    openNoteActionsId = openNoteActionsId === id ? null : id;
    pendingNoteDeleteId = null;
    renderComments();
    var row = commentsListEl.querySelector('[data-note-id="' + id + '"]');
    if (row && openNoteActionsId) row.scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
  }

  commentsListEl.addEventListener('pointerdown', function (e) {
    var bubble = e.target.closest('[data-note-bubble]');
    if (!bubble || e.target.closest('button')) return;
    clearTimeout(noteLongPress.timer);
    noteLongPress.x = e.clientX;
    noteLongPress.y = e.clientY;
    noteLongPress.fired = false;
    var id = bubble.dataset.noteBubble;
    noteLongPress.timer = setTimeout(function () {
      noteLongPress.fired = true;
      if (settings.vibration && vibrationSupported) { try { navigator.vibrate(8); } catch (err) {} }
      openNoteActionsId = null;
      toggleNoteActions(id);
    }, LONG_PRESS_MS);
  });
  commentsListEl.addEventListener('pointermove', function (e) {
    if (Math.abs(e.clientX - noteLongPress.x) > 8 || Math.abs(e.clientY - noteLongPress.y) > 8) clearTimeout(noteLongPress.timer);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (ev) {
    commentsListEl.addEventListener(ev, function () { clearTimeout(noteLongPress.timer); });
  });
  commentsListEl.addEventListener('contextmenu', function (e) {
    if (e.target.closest('[data-note-bubble]')) e.preventDefault();
  });

  commentsListEl.addEventListener('click', function (e) {
    var slide = currentCommentSlide();
    if (!slide) return;
    var more = e.target.closest('[data-note-more]');
    if (more) { toggleNoteActions(more.dataset.noteMore); return; }
    var editBtn = e.target.closest('[data-edit-note]');
    if (editBtn) {
      openNoteActionsId = null;
      startEditComment(editBtn.dataset.editNote);
      return;
    }
    var delBtn = e.target.closest('[data-del-note]');
    if (!delBtn) return;
    var id = delBtn.dataset.delNote;
    // Löschen fragt einmal nach
    if (pendingNoteDeleteId !== id) { pendingNoteDeleteId = id; renderComments(); return; }
    pendingNoteDeleteId = null;
    openNoteActionsId = null;
    if (deleteUserComment(store, slide.id, id)) {
      if (editingNoteId === id) { setEditMode(null); commentInputEl.value = ''; }
      saveStore(store, STORE_KEY);
      renderComments();
      syncActionRail();
    }
  });
  commentEditCancelBtn.addEventListener('pointerdown', function (e) { e.preventDefault(); });
  commentEditCancelBtn.addEventListener('click', function () { cancelEditComment(true); });

  function openCommentsForItem(item) {
    if (!isContentItem(item)) return false;
    if (isCommentsLockedForItem(item)) {
      showToast(SELF_RATED_TYPES[item.slide.type] ? 'Erst aufdecken, dann Kommentare ansehen.' : 'Erst antworten, dann Kommentare ansehen.');
      return false;
    }
    clearTimeout(commentsCloseTimer);
    isCommentsOpen = true;
    scheduleHistorySync();
    openNoteActionsId = null;
    pendingNoteDeleteId = null;
    setEditMode(null);
    commentInputEl.value = '';
    renderComments();
    commentsSheetEl.classList.remove('is-dragging');
    commentsSheetEl.style.transform = '';
    commentsOverlayEl.style.opacity = '';
    commentsOverlayEl.classList.remove('is-hidden');
    // Startzustand festschreiben, damit das Hereingleiten als Übergang läuft
    void commentsOverlayEl.offsetWidth;
    commentsOverlayEl.classList.add('is-open');
    return true;
  }

  /** Gleitet weich hinaus – auch aus einer halb heruntergezogenen Position heraus. */
  function closeComments() {
    if (commentsOverlayEl.classList.contains('is-hidden')) { isCommentsOpen = false; return; }
    isCommentsOpen = false;
    scheduleHistorySync();
    if (editingNoteId) { setEditMode(null); commentInputEl.value = ''; }
    commentInputEl.blur();
    commentsSheetEl.classList.remove('is-dragging');
    commentsOverlayEl.style.transition = '';
    commentsSheetEl.style.transform = '';
    commentsOverlayEl.style.opacity = '';
    commentsOverlayEl.classList.remove('is-open');
    clearTimeout(commentsCloseTimer);
    commentsCloseTimer = setTimeout(function () {
      if (!isCommentsOpen) commentsOverlayEl.classList.add('is-hidden');
    }, reducedMotion ? 0 : COMMENTS_CLOSE_MS);
  }

  railCommentBtn.addEventListener('click', function () { openCommentsForItem(feedItems[currentIndex]); });
  closeCommentsBtn.addEventListener('click', closeComments);
  commentsOverlayEl.addEventListener('click', function (e) { if (e.target === commentsOverlayEl) closeComments(); });

  // Am Griff herunterziehen: das Blatt folgt dem Finger, Loslassen entscheidet (weit/schnell = schließen)
  var sheetDrag = null;
  drawerHandleEl.addEventListener('pointerdown', function (e) {
    if (e.target.closest('button')) return;
    sheetDrag = { startY: e.clientY, dy: 0, t: Date.now(), id: e.pointerId };
    try { drawerHandleEl.setPointerCapture(e.pointerId); } catch (err) {}
    commentsSheetEl.classList.add('is-dragging');
    commentsOverlayEl.style.transition = 'none';
  });
  drawerHandleEl.addEventListener('pointermove', function (e) {
    if (!sheetDrag || e.pointerId !== sheetDrag.id) return;
    var raw = e.clientY - sheetDrag.startY;
    sheetDrag.dy = raw > 0 ? raw : raw * 0.15;
    commentsSheetEl.style.transform = 'translate3d(0,' + sheetDrag.dy.toFixed(1) + 'px,0)';
    var h = commentsSheetEl.offsetHeight || 400;
    commentsOverlayEl.style.opacity = String(Math.max(0.35, 1 - Math.max(0, sheetDrag.dy) / h));
  });
  function endSheetDrag(e) {
    if (!sheetDrag || (e && e.pointerId !== sheetDrag.id)) return;
    var d = sheetDrag;
    sheetDrag = null;
    try { drawerHandleEl.releasePointerCapture(d.id); } catch (err) {}
    var vel = d.dy / Math.max(1, Date.now() - d.t);
    var h = commentsSheetEl.offsetHeight || 400;
    if (d.dy > Math.max(90, h * 0.25) || (d.dy > 30 && vel > 0.6)) {
      closeComments();
    } else {
      commentsSheetEl.classList.remove('is-dragging');
      commentsOverlayEl.style.transition = '';
      commentsSheetEl.style.transform = '';
      commentsOverlayEl.style.opacity = '';
    }
  }
  drawerHandleEl.addEventListener('pointerup', endSheetDrag);
  drawerHandleEl.addEventListener('pointercancel', endSheetDrag);

  function playSendAnimation() {
    if (reducedMotion) return;
    commentSendBtn.classList.remove('is-sending');
    void commentSendBtn.offsetWidth;
    commentSendBtn.classList.add('is-sending');
    setTimeout(function () { commentSendBtn.classList.remove('is-sending'); }, 600);
  }

  // Tastatur bleibt offen: Der Senden-Knopf nimmt dem Eingabefeld nie den Fokus
  commentSendBtn.addEventListener('pointerdown', function (e) { e.preventDefault(); });
  commentSendBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });

  commentFormEl.addEventListener('submit', function (e) {
    e.preventDefault();
    var slide = currentCommentSlide();
    if (!slide) return;
    var text = commentInputEl.value.trim();
    if (!text) { commentInputEl.focus(); return; }
    var wasEdit = Boolean(editingNoteId);
    var note = wasEdit
      ? editUserComment(store, slide.id, editingNoteId, text, Date.now())
      : addUserComment(store, slide.id, text, Date.now());
    if (!note) return;
    saveStore(store, STORE_KEY);
    commentInputEl.value = '';
    editingNoteId = null;
    commentEditBarEl.hidden = true;
    commentSendBtn.setAttribute('aria-label', 'Notiz senden');
    lastChangedNoteId = note.id;
    renderComments();
    syncActionRail();
    playSendAnimation();
    // nach dem Bearbeiten kurz den Haken zeigen, dann wieder den Papierflieger
    setTimeout(function () { if (!editingNoteId) commentFormEl.classList.remove('is-editing'); }, wasEdit && !reducedMotion ? 450 : 0);
    var row = commentsListEl.querySelector('[data-note-id="' + note.id + '"]');
    if (row && wasEdit) row.scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
    else commentsListEl.scrollTo({ top: commentsListEl.scrollHeight, behavior: reducedMotion ? 'auto' : 'smooth' });
    commentInputEl.focus();
  });

  // =========================================================================
  // 12b. KARTEN SELBST BAUEN (A) & IM FEED BEARBEITEN (D)
  // =========================================================================
  var LONG_PRESS_MS = 550;
  var MAX_WRONGS = 3;
  var isEditorOpen = false;
  var isActionsOpen = false;

  function cleanText(v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); }

  function shortTitle(q) {
    var t = cleanText(q);
    return t.length > 60 ? t.slice(0, 57) + '…' : t;
  }

  function findConceptInDeck(deck, conceptId) {
    var cs = (deck && deck.concepts) || [];
    for (var i = 0; i < cs.length; i++) if (cs[i].id === conceptId) return cs[i];
    return null;
  }

  function normalizeCard(card) {
    var c = card || {};
    return {
      question: cleanText(c.question),
      answer: cleanText(c.answer),
      wrongs: (Array.isArray(c.wrongs) ? c.wrongs : []).map(cleanText).filter(Boolean).slice(0, MAX_WRONGS),
      explanation: cleanText(c.explanation),
      falseClaim: cleanText(c.falseClaim),
      wrongPhrase: cleanText(c.wrongPhrase),
      wrongOccurrence: (typeof c.wrongOccurrence === 'number' && c.wrongOccurrence >= 1) ? Math.floor(c.wrongOccurrence) : 1
    };
  }

  /** Antworten anderer selbst gebauter Karten im Deck – als falsche Optionen, wenn keine eingetragen sind. */
  function autoDistractors(deck, excludeConceptId, answer, n) {
    var out = [], seen = {};
    seen[cleanText(answer).toLowerCase()] = true;
    ((deck && deck.concepts) || []).forEach(function (c) {
      if (c.id === excludeConceptId || !c.card) return;
      var a = cleanText(c.card.answer);
      var k = a.toLowerCase();
      if (a && !seen[k]) { seen[k] = true; out.push(a); }
    });
    return out.slice(0, n);
  }

  function validateCard(card, deck, conceptId) {
    var c = normalizeCard(card);
    var errors = [];
    if (!c.question) errors.push('Bitte eine Frage eintragen.');
    if (!c.answer) errors.push('Bitte die richtige Antwort eintragen.');
    if (c.answer && c.wrongs.filter(function (w) { return w.toLowerCase() !== c.answer.toLowerCase(); }).length === 0 &&
        autoDistractors(deck, conceptId, c.answer, 1).length === 0) {
      errors.push('Bitte mindestens eine falsche Antwort eintragen – im Deck gibt es noch keine anderen Karten, aus denen die App welche nehmen kann.');
    }
    if (c.falseClaim && c.wrongPhrase && countPhraseOccurrences(c.falseClaim, c.wrongPhrase) === 0) {
      errors.push('Die markierte falsche Stelle passt nicht mehr zum Satz – bitte neu antippen.');
    }
    return errors;
  }

  /**
   * A: Aus einer Karte (Frage, Antwort, falsche Antworten, Erklärung, falsche Behauptung) werden die Slides
   * eines Konzepts. Rollen: info, choice, recall, claim, scan. Gleiche Rolle behält beim Bearbeiten ihre ID,
   * damit Kommentare und „zuletzt gesehen“ erhalten bleiben.
   */
  function buildCardSlides(card, deck, conceptId, existing, opts) {
    var o = opts || {};
    var c = normalizeCard(card);
    var byRole = {};
    (existing || []).forEach(function (s) { if (s.role) byRole[s.role] = s; });
    var deckId = deck ? deck.id : 'deck';
    var prefix = o.rolePrefix || '';
    function make(role, fields) {
      var key = prefix + role;
      var prev = byRole[key];
      return Object.assign({
        id: prev ? prev.id : deckId + '::s::' + generateUUID(),
        sourceId: 'eigen-' + key,
        conceptId: conceptId,
        role: key,
        builder: o.markBuilder !== false,
        sourceRef: '',
        comments: []
      }, fields);
    }
    var wrongs = c.wrongs.filter(function (w) { return w.toLowerCase() !== c.answer.toLowerCase(); });
    var auto = false;
    if (wrongs.length === 0) { wrongs = autoDistractors(deck, conceptId, c.answer, 2); auto = true; }
    var fix = c.explanation || ('Richtig: ' + c.answer);
    var slides = [];
    if (o.withInfo !== false) slides.push(make('info', { type: 'info', text: c.answer, subtext: c.explanation }));
    slides.push(make('choice', { type: 'tap_choice', text: c.question, options: [c.answer].concat(wrongs.slice(0, MAX_WRONGS)), correct_index: 0, fix: fix, autoDistractors: auto }));
    slides.push(make('recall', { type: 'recall', prompt: c.question, answer: c.answer, keypoints: c.explanation ? [c.explanation] : [] }));
    if (c.falseClaim) {
      slides.push(make('claim', { type: 'swipe', text: c.falseClaim, is_bullshit: true, fix: fix }));
      if (c.wrongPhrase && countPhraseOccurrences(c.falseClaim, c.wrongPhrase) > 0) {
        var occ = Math.min(c.wrongOccurrence, countPhraseOccurrences(c.falseClaim, c.wrongPhrase));
        slides.push(make('scan', { type: 'tap_error', text: c.falseClaim, wrong_phrase: c.wrongPhrase, wrong_occurrence: occ, fix: fix }));
      }
    }
    return slides;
  }

  /** Vergisst alles, was an Slide-IDs hängt (Kommentare, gesehen, Reihenfolgen). */
  function forgetSlides(targetStore, ids) {
    ids.forEach(function (id) {
      if (targetStore.userComments) delete targetStore.userComments[id];
      if (targetStore.slideSeenAt) delete targetStore.slideSeenAt[id];
      if (targetStore.choiceOrders) delete targetStore.choiceOrders[id];
    });
    Object.keys(targetStore.conceptStates || {}).forEach(function (cid) {
      var st = targetStore.conceptStates[cid];
      ['huh', 'saved'].forEach(function (kind) {
        ids.forEach(function (id) { if (isSlideMarked(st, kind, id)) setSlideMark(st, kind, id, false); });
      });
    });
  }

  function createOwnDeck(targetStore, title, collectionId) {
    var deck = {
      id: generateUUID(),
      title: cleanText(title) || 'Eigene Karten',
      examDate: null,
      inFeed: true,
      collectionId: collectionId && findCollection(targetStore, collectionId) ? collectionId : null,
      createdAt: Date.now(),
      concepts: []
    };
    targetStore.decks.push(deck);
    return deck;
  }

  /** Legt eine Karte als neues Konzept an oder aktualisiert eine bestehende (Lernstand bleibt erhalten). */
  function saveCardToStore(targetStore, deck, card, conceptId) {
    var clean = normalizeCard(card);
    var concept = conceptId ? findConceptInDeck(deck, conceptId) : null;
    if (!concept) {
      concept = {
        id: deck.id + '::c::' + generateUUID(),
        sourceId: 'eigen-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        title: shortTitle(clean.question),
        sourceRef: '',
        builder: true,
        card: clean,
        slides: []
      };
      concept.slides = buildCardSlides(clean, deck, concept.id, [], {});
      deck.concepts.push(concept);
      ensureConceptState(targetStore, concept.id);
      return { concept: concept, created: true, removed: [] };
    }
    var next = buildCardSlides(clean, deck, concept.id, concept.slides, {});
    var keep = {};
    next.forEach(function (s) { keep[s.id] = true; });
    var removed = concept.slides.filter(function (s) { return !keep[s.id]; }).map(function (s) { return s.id; });
    forgetSlides(targetStore, removed);
    concept.slides = next;
    concept.card = clean;
    concept.title = shortTitle(clean.question);
    return { concept: concept, created: false, removed: removed };
  }

  /** D: Neue Variante (Quiz + Abruf, ggf. Bullshit-Check/Fehler-Scan) für ein bestehendes Konzept. */
  function addVariantToConcept(targetStore, deck, concept, card) {
    var hasInfo = concept.slides.some(function (s) { return s.type === 'info'; });
    var slides = buildCardSlides(card, deck, concept.id, [], {
      withInfo: !hasInfo,
      rolePrefix: 'v' + Date.now().toString(36) + '-',
      markBuilder: Boolean(concept.builder)
    });
    concept.slides = concept.slides.concat(slides);
    return slides;
  }

  function removeConceptFromStore(targetStore, deck, conceptId) {
    var concept = findConceptInDeck(deck, conceptId);
    if (!concept) return false;
    deck.concepts.splice(deck.concepts.indexOf(concept), 1);
    forgetSlides(targetStore, concept.slides.map(function (s) { return s.id; }));
    if (targetStore.conceptStates) delete targetStore.conceptStates[conceptId];
    targetStore.attempts = (targetStore.attempts || []).filter(function (a) { return a.conceptId !== conceptId; });
    Object.keys(targetStore.savedRetries || {}).forEach(function (k) {
      if (Array.isArray(targetStore.savedRetries[k])) {
        targetStore.savedRetries[k] = targetStore.savedRetries[k].filter(function (r) { return r.conceptId !== conceptId; });
      }
    });
    return true;
  }

  /** Löscht eine Slide; ist danach nichts mehr übrig (oder ist es eine eigene Karte), geht das ganze Konzept. */
  function deleteSlideFromStore(targetStore, deck, conceptId, slideId) {
    var concept = findConceptInDeck(deck, conceptId);
    if (!concept) return null;
    if (concept.builder) return { conceptRemoved: removeConceptFromStore(targetStore, deck, conceptId) };
    var idx = -1;
    for (var i = 0; i < concept.slides.length; i++) if (concept.slides[i].id === slideId) idx = i;
    if (idx === -1) return null;
    concept.slides.splice(idx, 1);
    forgetSlides(targetStore, [slideId]);
    if (concept.slides.length === 0) return { conceptRemoved: removeConceptFromStore(targetStore, deck, conceptId) };
    return { conceptRemoved: false };
  }

  function splitLines(v) {
    return String(v == null ? '' : v).split(/\n+/).map(cleanText).filter(Boolean);
  }

  /** D: Eine Slide direkt bearbeiten. Liefert Fehlermeldungen; ohne Fehler ist die Slide aktualisiert. */
  function applySlideEdit(slide, v) {
    var errors = [];
    function req(val, label) { var t = cleanText(val); if (!t) errors.push(label + ' fehlt.'); return t; }
    var next = {};
    if (slide.type === 'info') {
      next.text = req(v.text, 'Die Kernaussage');
      next.subtext = cleanText(v.subtext);
    } else if (slide.type === 'swipe') {
      next.text = req(v.text, 'Die Aussage');
      next.is_bullshit = Boolean(v.is_bullshit);
      next.fix = cleanText(v.fix);
    } else if (slide.type === 'tap_choice') {
      next.text = req(v.text, 'Die Frage');
      var correct = req(v.answer, 'Die richtige Antwort');
      var wrongs = (v.wrongs || []).map(cleanText).filter(function (w) { return w && w.toLowerCase() !== correct.toLowerCase(); });
      if (correct && wrongs.length === 0) errors.push('Mindestens eine falsche Antwort ist nötig.');
      next.options = [correct].concat(wrongs.slice(0, 5));
      next.correct_index = 0;
      next.fix = cleanText(v.fix);
    } else if (slide.type === 'tap_error') {
      next.text = req(v.text, 'Der Satz');
      next.wrong_phrase = req(v.wrong_phrase, 'Die falsche Stelle (im Satz antippen)');
      var n = next.text && next.wrong_phrase ? countPhraseOccurrences(next.text, next.wrong_phrase) : 0;
      if (next.text && next.wrong_phrase && n === 0) errors.push('Die falsche Stelle kommt im Satz nicht vor.');
      next.wrong_occurrence = Math.max(1, Math.min(n || 1, Number(v.wrong_occurrence) || 1));
      next.fix = cleanText(v.fix);
    } else if (slide.type === 'recall') {
      next.prompt = req(v.prompt, 'Die Frage');
      next.answer = req(v.answer, 'Die Antwort');
      next.keypoints = splitLines(v.keypoints);
    } else if (slide.type === 'exam_task') {
      next.task = req(v.task, 'Die Aufgabe');
      next.solution = String(v.solution == null ? '' : v.solution).trim();
      if (!next.solution) errors.push('Die Musterlösung fehlt.');
      next.rubric = splitLines(v.rubric);
    } else {
      errors.push('Diese Slide lässt sich nicht bearbeiten.');
    }
    if (errors.length) return errors;
    Object.keys(next).forEach(function (k) { slide[k] = next[k]; });
    return [];
  }

  /** Neue Konzepte während einer laufenden Sitzung bekannt machen – ohne den Feed neu zu starten. */
  FeedSelector.prototype.registerConcept = function (concept, deck) {
    if (!concept || !deck || this.decks.indexOf(deck) === -1) return false;
    if (this.deck !== deck && this.deck.concepts.indexOf(concept) === -1) this.deck.concepts.push(concept);
    this.conceptDeck[concept.id] = deck;
    return true;
  };

  // ---- Wortauswahl für die falsche Stelle (Fehler-Scan) -------------------------------
  /** Auswahl = zusammenhängender Bereich von Wörtern; liefert Phrase und welches Vorkommen gemeint ist. */
  function phraseFromSelection(text, sel) {
    if (!sel || sel.start < 0) return { phrase: '', occurrence: 1 };
    var tk = tokenizeSentence(text);
    if (sel.end >= tk.words.length) return { phrase: '', occurrence: 1 };
    var fromPart = tk.words[sel.start].partIdx, toPart = tk.words[sel.end].partIdx;
    var phrase = tk.parts.slice(fromPart, toPart + 1).join('').replace(/^[^\wÄÖÜäöüß]+|[^\wÄÖÜäöüß]+$/g, '');
    var pw = phrase.split(/\s+/).map(normalizeWord).filter(Boolean);
    var starts = phraseMatchStarts(tk.words, pw);
    var occ = starts.indexOf(sel.start) + 1;
    return { phrase: phrase, occurrence: occ > 0 ? occ : 1 };
  }

  function selectionFromPhrase(text, phrase, occurrence) {
    var tk = tokenizeSentence(text);
    var pw = String(phrase || '').split(/\s+/).map(normalizeWord).filter(Boolean);
    if (!pw.length) return { start: -1, end: -1 };
    var starts = phraseMatchStarts(tk.words, pw);
    var st = starts[(occurrence || 1) - 1];
    return st === undefined ? { start: -1, end: -1 } : { start: st, end: st + pw.length - 1 };
  }

  /** Tippen auf ein Wort: erweitert den Bereich an den Rändern, verkleinert ihn am Rand, sonst neuer Bereich. */
  function toggleWordSelection(sel, i) {
    if (!sel || sel.start < 0) return { start: i, end: i };
    if (i === sel.start && i === sel.end) return { start: -1, end: -1 };
    if (i === sel.start) return { start: i + 1, end: sel.end };
    if (i === sel.end) return { start: sel.start, end: i - 1 };
    if (i === sel.start - 1) return { start: i, end: sel.end };
    if (i === sel.end + 1) return { start: sel.start, end: i };
    return { start: i, end: i };
  }

  // ---- Editor im Feed-Look -------------------------------------------------------------
  var editorOverlayEl = document.getElementById('editorOverlay');
  var editorCardEl = document.getElementById('editorCard');
  var editorScrollEl = document.getElementById('editorScroll');
  var editorSaveBtn = document.getElementById('editorSaveBtn');
  var editorSaveNextBtn = document.getElementById('editorSaveNextBtn');
  var editorCancelBtn = document.getElementById('editorCancelBtn');
  var actionsOverlayEl = document.getElementById('slideActionsOverlay');
  var actionsTitleEl = document.getElementById('slideActionsTitle');
  var actionsListEl = document.getElementById('slideActionsList');
  var editorState = null;
  var actionsItem = null;
  var actionsConfirmDelete = false;
  var editorCloseTimer = null;
  var actionsCloseTimer = null;

  function edVal(id) { var el = document.getElementById(id); return el ? el.value : ''; }

  function defaultOwnDeckId() {
    var own = store.decks.filter(function (d) { return /^Eigene Karten/.test(d.title); });
    return own.length ? own[own.length - 1].id : '__NEW__';
  }

  function deckSelectHtml(selectedId) {
    return '<select id="edDeck" class="ed-deck-select" aria-label="In welches Deck">' +
      '<option value="__NEW__"' + (selectedId === '__NEW__' ? ' selected' : '') + '>Neues Deck „Eigene Karten“</option>' +
      store.decks.map(function (d) {
        return '<option value="' + escapeHtml(d.id) + '"' + (d.id === selectedId ? ' selected' : '') + '>' + escapeHtml(d.title) + '</option>';
      }).join('') +
    '</select>';
  }

  /**
   * Felder des Editors als Datenmodell. kind bestimmt das Aussehen der Kachel (wie auf der späteren Slide),
   * multiline erlaubt Zeilenumbrüche im Schreibfeld, after hängt Wortauswahl oder Stimmt/Bullshit an.
   */
  function editorFieldDefs() {
    var st = editorState;
    if (!st) return [];
    if (st.mode !== 'slide') {
      return [
        { key: 'question', label: 'Frage', ph: 'Deine Frage …', kind: 'headline' },
        { key: 'answer', label: 'Richtige Antwort', ph: 'Die richtige Antwort', kind: 'correct', section: 'Richtige Antwort' },
        { key: 'wrong0', label: 'Falsche Antwort 1', ph: 'Falsche Antwort 1', kind: 'option', section: 'Falsche Antworten', hint: 'optional – sonst nimmt die App Antworten deiner anderen Karten' },
        { key: 'wrong1', label: 'Falsche Antwort 2', ph: 'Falsche Antwort 2', kind: 'option' },
        { key: 'wrong2', label: 'Falsche Antwort 3', ph: 'Falsche Antwort 3', kind: 'option' },
        { key: 'explanation', label: 'Erklärung', ph: 'Warum ist das so? (1–2 Sätze)', kind: 'body', section: 'Erklärung', hint: 'erscheint nach der Antwort als Auflösung' },
        { key: 'falseClaim', label: 'Falsche Behauptung', ph: 'Ein typischer Irrtum zum Thema …', kind: 'body', section: 'Falsche Behauptung', hint: 'für Bullshit-Check und Fehler-Scan', hidden: !st.showClaim, after: 'words' }
      ];
    }
    var t = st.slide.type;
    if (t === 'info') return [
      { key: 'text', label: 'Kernaussage', ph: 'Kernaussage', kind: 'headline' },
      { key: 'subtext', label: 'Erklärung', ph: 'Erklärung', kind: 'body', section: 'Erklärung' }];
    if (t === 'swipe') return [
      { key: 'text', label: 'Aussage', ph: 'Aussage', kind: 'headline', after: 'truth' },
      { key: 'fix', label: 'Auflösung', ph: 'Auflösung', kind: 'body', section: 'Auflösung' }];
    if (t === 'tap_choice') {
      var defs = [
        { key: 'text', label: 'Frage', ph: 'Frage', kind: 'headline' },
        { key: 'answer', label: 'Richtige Antwort', ph: 'Richtige Antwort', kind: 'correct', section: 'Richtige Antwort' }];
      for (var i = 0; i < st.wrongSlots; i++) {
        defs.push({ key: 'wrong' + i, label: 'Falsche Antwort ' + (i + 1), ph: 'Falsche Antwort ' + (i + 1), kind: 'option', section: i === 0 ? 'Falsche Antworten' : '' });
      }
      defs.push({ key: 'fix', label: 'Erklärung', ph: 'Erklärung', kind: 'body', section: 'Erklärung' });
      return defs;
    }
    if (t === 'tap_error') return [
      { key: 'text', label: 'Satz mit einer falschen Stelle', ph: 'Satz mit einer falschen Stelle', kind: 'headline', after: 'words' },
      { key: 'fix', label: 'Auflösung', ph: 'Auflösung', kind: 'body', section: 'Auflösung' }];
    if (t === 'recall') return [
      { key: 'prompt', label: 'Frage', ph: 'Frage', kind: 'headline' },
      { key: 'answerText', label: 'Musterantwort', ph: 'Musterantwort', kind: 'body', section: 'Musterantwort' },
      { key: 'keypoints', label: 'Kernpunkte', ph: 'Ein Kernpunkt je Zeile', kind: 'body', section: 'Kernpunkte', hint: 'eine Zeile je Punkt', multiline: true }];
    if (t === 'exam_task') return [
      { key: 'task', label: 'Aufgabe', ph: 'Aufgabe', kind: 'headline' },
      { key: 'solution', label: 'Musterlösung', ph: 'Musterlösung', kind: 'body', section: 'Musterlösung', multiline: true },
      { key: 'rubric', label: 'Bewertungspunkte', ph: 'Ein Punkt je Zeile', kind: 'body', section: 'Bewertungspunkte', hint: 'eine Zeile je Punkt', multiline: true }];
    return [];
  }

  function fieldsFromState(st) {
    var f = {};
    if (st.mode !== 'slide') {
      var c = st.card || {};
      var w = c.wrongs || [];
      f = { question: c.question || '', answer: c.answer || '', wrong0: w[0] || '', wrong1: w[1] || '', wrong2: w[2] || '',
        explanation: c.explanation || '', falseClaim: c.falseClaim || '' };
      st.showClaim = Boolean(c.falseClaim);
      return f;
    }
    var s = st.slide;
    if (s.type === 'tap_choice') {
      var opts = s.options || [];
      var wrongs = opts.filter(function (o, i) { return i !== s.correct_index; });
      st.wrongSlots = Math.max(MAX_WRONGS, wrongs.length);
      f.answer = opts[s.correct_index] || '';
      for (var i = 0; i < st.wrongSlots; i++) f['wrong' + i] = wrongs[i] || '';
    }
    f.text = s.text || '';
    f.subtext = s.subtext || '';
    f.fix = s.fix || '';
    f.prompt = s.prompt || '';
    f.answerText = s.type === 'recall' ? (s.answer || '') : '';
    f.keypoints = (s.keypoints || []).join('\n');
    f.task = s.task || '';
    f.solution = s.solution || '';
    f.rubric = (s.rubric || []).join('\n');
    return f;
  }

  function slotInnerHtml(def) {
    var v = editorState.fields[def.key] || '';
    return v ? escapeHtml(v).replace(/\n/g, '<br>') : '<span class="ed-ph">' + escapeHtml(def.ph) + '</span>';
  }

  function slotHtml(def) {
    var v = editorState.fields[def.key] || '';
    var extra = '';
    if (def.after === 'words') extra = '<span class="ed-hint">Tippe die falsche Stelle an' + (editorState.mode === 'slide' ? '' : ' (für den Fehler-Scan)') + ':</span><div id="edClaimWords" class="ed-words"></div>';
    if (def.after === 'truth') {
      extra = '<span class="ed-label">Die Aussage ist …</span><div class="ed-switch-row">' +
        '<button type="button" class="pill-btn pill-btn-green ed-truth' + (!editorState.truthBullshit ? ' is-picked' : '') + '" data-truth="true">Stimmt</button>' +
        '<button type="button" class="pill-btn pill-btn-coral ed-truth' + (editorState.truthBullshit ? ' is-picked' : '') + '" data-truth="bullshit">Bullshit</button></div>';
    }
    return (def.section ? '<span class="ed-label">' + escapeHtml(def.section) + (def.hint ? '<small>' + escapeHtml(def.hint) + '</small>' : '') + '</span>' : '') +
      '<button type="button" class="ed-slot ed-slot-' + def.kind + (v ? '' : ' is-empty') + (composerKey === def.key ? ' is-active' : '') + '" data-field="' + def.key + '" aria-label="' + escapeHtml(def.label) + ' bearbeiten">' +
        slotInnerHtml(def) +
      '</button>' + extra;
  }

  function renderEditor() {
    var st = editorState;
    var title, deckHtml = '';
    if (st.mode === 'card-new') { title = 'Neue Karte'; deckHtml = ' · ' + deckSelectHtml(st.deckId); }
    else if (st.mode === 'card-edit') title = 'Karte bearbeiten';
    else if (st.mode === 'variant') title = 'Neue Variante · ' + escapeHtml(st.conceptTitle || '');
    else title = escapeHtml(TYPE_LABELS[st.slide.type] || 'Slide') + ' bearbeiten';
    var defs = editorFieldDefs();
    editorCardEl.innerHTML =
      '<div class="editor-meta">' + title + deckHtml + '</div>' +
      defs.filter(function (d) { return !d.hidden; }).map(slotHtml).join('') +
      (st.mode !== 'slide' && !st.showClaim ? '<button type="button" id="edClaimToggle" class="ed-toggle">+ Falsche Behauptung (für Bullshit-Check und Fehler-Scan)</button>' : '') +
      (st.mode !== 'slide' ? '<div id="edVariants" class="ed-variants"></div>' : '') +
      '<div id="edErrors" class="ed-errors" aria-live="polite"></div>';
    editorSaveNextBtn.hidden = st.mode !== 'card-new';
    renderClaimWords();
    renderVariantChips();
  }

  /** Text, aus dem die Fehlerstelle gewählt wird: falsche Behauptung (Karte) oder Satz (Fehler-Scan). */
  function claimSourceKey() {
    if (!editorState) return null;
    if (editorState.mode === 'slide') return editorState.slide.type === 'tap_error' ? 'text' : null;
    return 'falseClaim';
  }

  function renderClaimWords() {
    var box = document.getElementById('edClaimWords');
    var key = claimSourceKey();
    if (!box || !key) return;
    var tk = tokenizeSentence(editorState.fields[key] || '');
    var sel = editorState.sel || { start: -1, end: -1 };
    box.innerHTML = tk.words.length
      ? tk.words.map(function (w, i) {
          var on = sel.start >= 0 && i >= sel.start && i <= sel.end;
          return '<button type="button" class="ed-word' + (on ? ' is-marked' : '') + '" data-word="' + i + '">' + escapeHtml(tk.parts[w.partIdx]) + '</button>';
        }).join('')
      : '<span class="ed-hint">Erst den Satz schreiben.</span>';
  }

  function collectCard() {
    var f = editorState.fields;
    var claim = editorState.showClaim ? (f.falseClaim || '') : '';
    var ph = phraseFromSelection(claim, editorState.sel);
    return { question: f.question, answer: f.answer, wrongs: [f.wrong0, f.wrong1, f.wrong2], explanation: f.explanation,
      falseClaim: claim, wrongPhrase: claim ? ph.phrase : '', wrongOccurrence: ph.occurrence };
  }

  function renderVariantChips() {
    var box = document.getElementById('edVariants');
    if (!box || editorState.mode === 'slide') return;
    var c = normalizeCard(collectCard());
    var items = [
      [editorState.mode !== 'variant' || !editorState.hasInfo, 'Erklärung', Boolean(c.answer)],
      [true, 'Quiz', Boolean(c.question && c.answer)],
      [true, 'Freier Abruf', Boolean(c.question && c.answer)],
      [true, 'Bullshit-Check', Boolean(c.falseClaim)],
      [true, 'Fehler-Scan', Boolean(c.falseClaim && c.wrongPhrase)]
    ].filter(function (x) { return x[0]; });
    box.innerHTML = '<span class="ed-hint">Daraus werden:</span>' + items.map(function (x) {
      return '<span class="ed-chip' + (x[2] ? ' is-on' : '') + '">' + (x[2] ? '✓ ' : '') + x[1] + '</span>';
    }).join('');
  }

  // ---- Schreibfeld über der Tastatur ------------------------------------------------------
  var composerEl = document.getElementById('composer');
  var composerInputEl = document.getElementById('composerInput');
  var composerLabelEl = document.getElementById('composerLabel');
  var composerStepEl = document.getElementById('composerStep');
  var composerNextBtn = document.getElementById('composerNextBtn');
  var composerDoneBtn = document.getElementById('composerDoneBtn');
  var composerKey = null;

  /** Höhe der eingeblendeten Tastatur aus dem sichtbaren Bereich (iOS schiebt die Seite, Android schrumpft sie). */
  function keyboardOffset(innerH, vvHeight, vvOffsetTop) {
    return Math.max(0, Math.round(innerH - vvHeight - vvOffsetTop));
  }

  function syncKeyboardOffset() {
    var vv = window.visualViewport;
    var kb = vv ? keyboardOffset(window.innerHeight, vv.height, vv.offsetTop) : 0;
    editorOverlayEl.style.setProperty('--kb', kb + 'px');
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncKeyboardOffset);
    window.visualViewport.addEventListener('scroll', syncKeyboardOffset);
  }

  function composerOrder() {
    return editorFieldDefs().filter(function (d) { return !d.hidden; });
  }

  function defByKey(key) {
    return composerOrder().filter(function (d) { return d.key === key; })[0] || null;
  }

  function autoGrowComposer() {
    composerInputEl.style.height = 'auto';
    composerInputEl.style.height = Math.min(composerInputEl.scrollHeight + 2, Math.round(window.innerHeight * 0.38)) + 'px';
  }

  function updateSlot(key) {
    var def = defByKey(key);
    var slot = editorCardEl.querySelector('[data-field="' + key + '"]');
    if (!def || !slot) return;
    slot.innerHTML = slotInnerHtml(def);
    slot.classList.toggle('is-empty', !editorState.fields[key]);
  }

  function markActiveSlot() {
    var slots = editorCardEl.querySelectorAll('[data-field]');
    for (var i = 0; i < slots.length; i++) slots[i].classList.toggle('is-active', slots[i].dataset.field === composerKey);
    var active = editorCardEl.querySelector('.ed-slot.is-active');
    if (active) active.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
  }

  /** Öffnet das große Schreibfeld für ein Feld; die Karte dahinter wird abgedunkelt. */
  function openComposer(key) {
    var order = composerOrder();
    var idx = -1;
    for (var i = 0; i < order.length; i++) if (order[i].key === key) idx = i;
    if (idx === -1) return;
    var def = order[idx];
    var isLast = idx === order.length - 1;
    composerKey = key;
    scheduleHistorySync();
    composerLabelEl.textContent = def.label;
    composerStepEl.textContent = (idx + 1) + ' / ' + order.length;
    composerInputEl.value = editorState.fields[key] || '';
    composerInputEl.placeholder = def.ph;
    composerInputEl.setAttribute('enterkeyhint', def.multiline ? 'enter' : (isLast ? 'done' : 'next'));
    composerNextBtn.textContent = isLast ? 'Fertig' : 'Weiter ›';
    syncKeyboardOffset();
    composerEl.hidden = false;
    composerEl.classList.remove('is-hidden');
    void composerEl.offsetWidth;
    composerEl.classList.add('is-open');
    autoGrowComposer();
    composerInputEl.focus();
    try { composerInputEl.setSelectionRange(composerInputEl.value.length, composerInputEl.value.length); } catch (err) {}
    markActiveSlot();
  }

  function closeComposer() {
    if (!composerKey) return;
    composerKey = null;
    scheduleHistorySync();
    composerEl.classList.remove('is-open');
    composerInputEl.blur();
    composerEl.classList.add('is-hidden');
    composerEl.hidden = true;
    markActiveSlot();
  }

  /** Weiter zum nächsten Feld – das Schreibfeld bleibt fokussiert, die Tastatur bleibt offen. */
  function composerNext() {
    if (!composerKey) return;
    var order = composerOrder();
    for (var i = 0; i < order.length; i++) {
      if (order[i].key === composerKey) {
        if (i + 1 < order.length) openComposer(order[i + 1].key);
        else closeComposer();
        return;
      }
    }
    closeComposer();
  }

  composerInputEl.addEventListener('input', function () {
    if (!composerKey || !editorState) return;
    editorState.fields[composerKey] = composerInputEl.value;
    if (composerKey === claimSourceKey()) {
      // Satz geändert: Auswahl zurücksetzen, damit keine falsche Stelle stehen bleibt
      editorState.sel = { start: -1, end: -1 };
      renderClaimWords();
    }
    updateSlot(composerKey);
    renderVariantChips();
    autoGrowComposer();
    var err = document.getElementById('edErrors');
    if (err) err.textContent = '';
  });
  composerInputEl.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.shiftKey) return;
    var def = defByKey(composerKey);
    if (def && def.multiline) return;
    e.preventDefault();
    composerNext();
  });
  // Knöpfe nehmen dem Schreibfeld nie den Fokus – so klappt die Tastatur zwischen den Feldern nicht zu
  [composerNextBtn, composerDoneBtn].forEach(function (b) {
    b.addEventListener('pointerdown', function (e) { e.preventDefault(); });
    b.addEventListener('mousedown', function (e) { e.preventDefault(); });
  });
  composerNextBtn.addEventListener('click', composerNext);
  composerDoneBtn.addEventListener('click', closeComposer);
  composerEl.addEventListener('click', function (e) {
    if (e.target.classList && e.target.classList.contains('composer-backdrop')) closeComposer();
  });

  function openEditor(state) {
    editorState = state;
    editorState.sel = { start: -1, end: -1 };
    editorState.fields = fieldsFromState(editorState);
    if (editorState.card && editorState.card.falseClaim) {
      editorState.sel = selectionFromPhrase(editorState.card.falseClaim, editorState.card.wrongPhrase, editorState.card.wrongOccurrence);
    } else if (editorState.mode === 'slide' && editorState.slide.type === 'tap_error') {
      editorState.sel = selectionFromPhrase(editorState.slide.text, getWrongPhrase(editorState.slide), editorState.slide.wrong_occurrence);
    }
    if (editorState.mode === 'slide' && editorState.slide.type === 'swipe') editorState.truthBullshit = Boolean(editorState.slide.is_bullshit);
    composerKey = null;
    scheduleHistorySync();
    composerEl.classList.add('is-hidden');
    composerEl.hidden = true;
    composerEl.classList.remove('is-open');
    renderEditor();
    clearTimeout(editorCloseTimer);
    isEditorOpen = true;
    scheduleHistorySync();
    finishReading();
    editorOverlayEl.hidden = false;
    editorOverlayEl.classList.remove('is-hidden');
    void editorOverlayEl.offsetWidth;
    editorOverlayEl.classList.add('is-open');
    editorScrollEl.scrollTop = 0;
    // Neue Karte: direkt mit der Frage loslegen
    if (state.mode === 'card-new' || state.mode === 'variant') openComposer('question');
  }

  function closeEditor() {
    if (!isEditorOpen) return;
    isEditorOpen = false;
    scheduleHistorySync();
    closeComposer();
    var active = document.activeElement;
    if (active && editorOverlayEl.contains(active)) active.blur();
    editorOverlayEl.classList.remove('is-open');
    clearTimeout(editorCloseTimer);
    editorCloseTimer = setTimeout(function () {
      if (!isEditorOpen) { editorOverlayEl.classList.add('is-hidden'); editorOverlayEl.hidden = true; }
    }, reducedMotion ? 0 : 280);
    editorState = null;
  }

  editorCardEl.addEventListener('click', function (e) {
    var slot = e.target.closest('[data-field]');
    if (slot) { openComposer(slot.dataset.field); return; }
    var w = e.target.closest('[data-word]');
    if (w) {
      editorState.sel = toggleWordSelection(editorState.sel, Number(w.dataset.word));
      renderClaimWords();
      renderVariantChips();
      return;
    }
    if (e.target.id === 'edClaimToggle') {
      editorState.showClaim = true;
      renderEditor();
      openComposer('falseClaim');
      return;
    }
    var truth = e.target.closest('[data-truth]');
    if (truth) {
      editorState.truthBullshit = truth.dataset.truth === 'bullshit';
      var btns = editorCardEl.querySelectorAll('[data-truth]');
      for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('is-picked', btns[i] === truth);
    }
  });

  function showEditorErrors(errors) {
    var box = document.getElementById('edErrors');
    if (box) {
      box.innerHTML = errors.map(function (m) { return '<div>' + escapeHtml(m) + '</div>'; }).join('');
      box.scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
    }
  }

  function slideEditValues(slide) {
    var f = editorState.fields;
    var wrongs = [];
    for (var i = 0; i < (editorState.wrongSlots || 0); i++) wrongs.push(f['wrong' + i]);
    var ph = phraseFromSelection(f.text || '', editorState.sel);
    return {
      text: f.text, subtext: f.subtext, fix: f.fix,
      is_bullshit: editorState.truthBullshit,
      answer: slide.type === 'recall' ? f.answerText : f.answer, wrongs: wrongs,
      wrong_phrase: ph.phrase, wrong_occurrence: ph.occurrence,
      prompt: f.prompt, keypoints: f.keypoints,
      task: f.task, solution: f.solution, rubric: f.rubric
    };
  }

  function deckActiveInFeed(deck) {
    return Boolean(feedSelector && feedSelector.registerConcept && getFeedDecks().indexOf(deck) !== -1);
  }

  function saveEditor(andNext) {
    var st = editorState;
    if (!st) return;
    if (st.mode === 'slide') {
      var before = JSON.stringify(st.slide);
      var errs = applySlideEdit(st.slide, slideEditValues(st.slide));
      if (errs.length) { showEditorErrors(errs); return; }
      saveStore(store, STORE_KEY);
      var item = st.item;
      closeEditor();
      if (before !== JSON.stringify(item.slide)) rerenderFeedItem(item, item.slide);
      showToast('Slide gespeichert');
      return;
    }

    var card = collectCard();
    var deck = st.mode === 'card-new' ? (edVal('edDeck') === '__NEW__' ? null : getDeckById(edVal('edDeck'))) : getDeckById(st.deckId);
    var errors = validateCard(card, deck, st.conceptId || null);
    if (errors.length) { showEditorErrors(errors); return; }

    if (st.mode === 'variant') {
      var concept = findConceptInDeck(deck, st.conceptId);
      if (!concept) { closeEditor(); return; }
      var added = addVariantToConcept(store, deck, concept, card);
      saveStore(store, STORE_KEY);
      closeEditor();
      showToast(added.length + ' neue Varianten für „' + concept.title + '“');
      return;
    }

    if (st.mode === 'card-edit') {
      var res = saveCardToStore(store, deck, card, st.conceptId);
      saveStore(store, STORE_KEY);
      var it = st.item;
      closeEditor();
      if (it) {
        var same = res.concept.slides.filter(function (s) { return s.id === it.slide.id; })[0] ||
          res.concept.slides.filter(function (s) { return s.type !== 'info'; })[0];
        if (same) rerenderFeedItem(it, same);
      }
      showToast('Karte gespeichert · ' + res.concept.slides.length + ' Varianten');
      return;
    }

    // card-new
    if (!deck) {
      deck = createOwnDeck(store, 'Eigene Karten', focusCollectionId);
      store.activeDeckId = deck.id;
      feedDirty = true;
    }
    var created = saveCardToStore(store, deck, card, null);
    saveStore(store, STORE_KEY);
    if (deckActiveInFeed(deck)) feedSelector.registerConcept(created.concept, deck);
    else if (!feedDirty) feedDirty = true;
    showToast('Karte gespeichert · ' + created.concept.slides.length + ' Varianten' + (isDeckActive(store, deck) ? '' : ' (Deck ist pausiert)'));
    if (andNext) {
      // Nächste Karte: gleiches Deck, leere Felder, Schreibfeld bleibt auf – Tastatur bleibt offen
      editorState = { mode: 'card-new', deckId: deck.id, card: null, sel: { start: -1, end: -1 } };
      editorState.fields = fieldsFromState(editorState);
      renderEditor();
      editorScrollEl.scrollTop = 0;
      openComposer('question');
      return;
    }
    closeEditor();
    if (feedDirty && !isModalOpen) buildFeed(currentMode === 'feed' ? 'feed' : currentMode, false);
  }

  editorSaveBtn.addEventListener('click', function () { saveEditor(false); });
  editorSaveNextBtn.addEventListener('click', function () { saveEditor(true); });
  editorCancelBtn.addEventListener('click', closeEditor);

  /** Zeigt eine geänderte Slide an derselben Stelle im Feed. War sie schon beantwortet, als Vorschau mit Lösung. */
  function rerenderFeedItem(item, slide) {
    var idx = feedItems.indexOf(item);
    if (idx === -1) return;
    var wasResolved = Boolean(item.resolved && slide.type !== 'info');
    item.slide = slide;
    item.resolved = slide.type === 'info';
    item.recallPhase = SELF_RATED_TYPES[slide.type] ? 'prompt' : null;
    item.verdict = null;
    item.guess = false;
    if (slide.type === 'tap_choice') {
      var sh = shuffleForSlide(store, slide, Math.random);
      item.displayOptions = sh.displayOptions;
      item.displayCorrectIndex = sh.displayCorrectIndex;
    }
    var oldEl = feedTrackEl.children[idx];
    var el = renderSlide(item);
    feedTrackEl.replaceChild(el, oldEl);
    if (wasResolved) {
      // Schon beantwortet: nicht nochmal abfragen, sondern die neue Fassung mit Lösung zeigen
      item.resolved = true;
      if (SELF_RATED_TYPES[slide.type]) { revealRecallItem(item, el, true); item.recallPhase = 'rated'; }
      if (slide.type === 'swipe') { var z = el.querySelector('.thumb-zone'); if (z) z.classList.add('is-answered'); }
      if (slide.type === 'tap_choice') markChoiceButtons(el, item.displayCorrectIndex, -1);
      if (slide.type === 'tap_error') {
        var t = el.querySelectorAll('.error-word[data-is-target="1"]');
        for (var i = 0; i < t.length; i++) t[i].classList.add('is-correct-word');
      }
      el.classList.add('is-answered');
      hideAuxRow(el);
      setVerdict(item, 'neutral', 'Gespeichert');
      renderAfterAnswer(item, el);
      finishReading();
    } else {
      Reader.sectionEl = null;
      if (idx === currentIndex) readCurrentSlide();
    }
    syncActionRail();
  }

  function removeCurrentFeedItem() {
    var el = feedTrackEl.children[currentIndex];
    feedItems.splice(currentIndex, 1);
    if (el) feedTrackEl.removeChild(el);
    if (currentMode === 'feed' && feedSelector && currentIndex >= feedItems.length) appendNextFromSelector();
    if (feedItems.length === 0) { buildFeed(currentMode, false); return; }
    Reader.sectionEl = null;
    snapToIndex(Math.min(currentIndex, feedItems.length - 1), false);
  }

  // ---- Aktionsmenü (langer Druck) ------------------------------------------------------
  function itemContext(item) {
    if (!item || !item.slide || item.slide.synthetic) return null;
    var deck = getDeckById(item.deckId) || findDeckForConcept(store, item.conceptId || item.slide.conceptId);
    var concept = deck ? findConceptInDeck(deck, item.conceptId || item.slide.conceptId) : null;
    return concept ? { deck: deck, concept: concept } : null;
  }

  function renderSlideActions() {
    var ctx = itemContext(actionsItem);
    if (!ctx) return;
    var isCard = Boolean(ctx.concept.builder);
    var rows = isCard
      ? [['edit-card', 'Karte bearbeiten']]
      : [['edit-slide', 'Diese Slide bearbeiten'], ['add-variant', 'Variante hinzufügen']];
    rows.push(['new-card', 'Neue Karte in diesem Deck']);
    rows.push(['delete', actionsConfirmDelete
      ? 'Wirklich löschen? Nochmal tippen'
      : (isCard ? 'Karte löschen' : 'Diese Slide löschen')]);
    actionsTitleEl.textContent = (isCard ? 'Eigene Karte' : (TYPE_LABELS[actionsItem.slide.type] || 'Slide')) + ' · ' + ctx.concept.title;
    actionsListEl.innerHTML = rows.map(function (r) {
      return '<button type="button" class="action-item' + (r[0] === 'delete' ? ' is-danger' : '') + (r[0] === 'delete' && actionsConfirmDelete ? ' is-confirm' : '') + '" data-slide-action="' + r[0] + '">' + escapeHtml(r[1]) + '</button>';
    }).join('');
  }

  function openSlideActions(item) {
    if (isActionsOpen || isEditorOpen || isModalOpen || isCommentsOpen) return;
    if (!itemContext(item)) {
      if (item && item.slide && item.slide.synthetic) showToast('Sonder-Slides lassen sich nicht bearbeiten');
      return;
    }
    actionsItem = item;
    actionsConfirmDelete = false;
    renderSlideActions();
    clearTimeout(actionsCloseTimer);
    isActionsOpen = true;
    scheduleHistorySync();
    actionsOverlayEl.hidden = false;
    actionsOverlayEl.classList.remove('is-hidden');
    void actionsOverlayEl.offsetWidth;
    actionsOverlayEl.classList.add('is-open');
    if (settings.vibration && vibrationSupported) { try { navigator.vibrate(8); } catch (err) {} }
  }

  function closeSlideActions() {
    if (!isActionsOpen) return;
    isActionsOpen = false;
    scheduleHistorySync();
    actionsOverlayEl.classList.remove('is-open');
    clearTimeout(actionsCloseTimer);
    actionsCloseTimer = setTimeout(function () {
      if (!isActionsOpen) { actionsOverlayEl.classList.add('is-hidden'); actionsOverlayEl.hidden = true; }
    }, reducedMotion ? 0 : 400);
  }

  actionsOverlayEl.addEventListener('click', function (e) {
    if (e.target === actionsOverlayEl) { closeSlideActions(); return; }
    var btn = e.target.closest('[data-slide-action]');
    if (!btn || !actionsItem) return;
    var item = actionsItem;
    var ctx = itemContext(item);
    if (!ctx) { closeSlideActions(); return; }
    var action = btn.dataset.slideAction;
    if (action === 'delete') {
      if (!actionsConfirmDelete) { actionsConfirmDelete = true; renderSlideActions(); return; }
      var res = deleteSlideFromStore(store, ctx.deck, ctx.concept.id, item.slide.id);
      saveStore(store, STORE_KEY);
      closeSlideActions();
      if (feedItems[currentIndex] === item) removeCurrentFeedItem();
      showToast(res && res.conceptRemoved ? 'Gelöscht – das Konzept ist weg' : 'Slide gelöscht');
      updateModeBadges();
      return;
    }
    closeSlideActions();
    if (action === 'edit-card') {
      openEditor({ mode: 'card-edit', deckId: ctx.deck.id, conceptId: ctx.concept.id, card: ctx.concept.card, item: item });
    } else if (action === 'edit-slide') {
      openEditor({ mode: 'slide', slide: item.slide, item: item });
    } else if (action === 'add-variant') {
      openEditor({ mode: 'variant', deckId: ctx.deck.id, conceptId: ctx.concept.id, conceptTitle: ctx.concept.title,
        hasInfo: ctx.concept.slides.some(function (s) { return s.type === 'info'; }), card: null });
    } else if (action === 'new-card') {
      openEditor({ mode: 'card-new', deckId: ctx.deck.id, card: null });
    }
  });

  // Rechtsklick am Computer öffnet dasselbe Menü wie langer Druck am Handy
  feedViewportEl.addEventListener('contextmenu', function (e) {
    e.preventDefault();
    if (drag.longFired) return;
    openSlideActions(feedItems[currentIndex]);
  });

  // =========================================================================
  // 12c. ZURÜCK-TASTE DES HANDYS (v10)
  // =========================================================================
  /*
   * Jede offene Ebene (Hä?-/Gespeichert-Tab, Menü, Kommentare, Aktionsmenü, Editor, Schreibfeld) ist ein
   * Eintrag im Browserverlauf. Die Zurück-Taste schließt so immer die oberste Ebene; erst im Feed ist
   * nichts mehr im Verlauf, und die App schließt wie gewohnt.
   */
  var navDepth = 0;
  var ignorePops = 0;
  var historySyncTimer = null;

  function desiredNavDepth() {
    return (currentMode !== 'feed' ? 1 : 0) + (isModalOpen ? 1 : 0) + (isCommentsOpen ? 1 : 0) +
      (isActionsOpen ? 1 : 0) + (isEditorOpen ? 1 : 0) + (composerKey ? 1 : 0) + (isPrivacyOpen ? 1 : 0);
  }

  /** Mehrere Änderungen im selben Moment (z. B. Menü zu, Editor auf) werden zu einem Abgleich zusammengefasst. */
  function scheduleHistorySync() {
    if (historySyncTimer !== null) return;
    historySyncTimer = setTimeout(function () { historySyncTimer = null; syncHistory(); }, 0);
  }

  function syncHistory() {
    if (!window.history || typeof history.pushState !== 'function') return;
    var want = desiredNavDepth();
    while (navDepth < want) {
      navDepth += 1;
      history.pushState({ brainfeed: true, depth: navDepth }, '');
    }
    if (navDepth > want) {
      var n = navDepth - want;
      navDepth = want;
      ignorePops += 1;
      history.go(-n);
    }
  }

  /** Schließt die oberste offene Ebene (Reihenfolge: Schreibfeld → Editor → Aktionsmenü → Kommentare → Menü → Tab). */
  function closeTopLayer() {
    if (isPrivacyOpen) { closePrivacy(); return true; }
    if (composerKey) { closeComposer(); return true; }
    if (isEditorOpen) { closeEditor(); return true; }
    if (isActionsOpen) { closeSlideActions(); return true; }
    if (isCommentsOpen) { closeComments(); return true; }
    if (isModalOpen) { closeModal(); return true; }
    if (currentMode !== 'feed') { returnToFeed(); return true; }
    return false;
  }

  window.addEventListener('popstate', function (e) {
    var depth = e.state && typeof e.state.depth === 'number' ? e.state.depth : 0;
    navDepth = depth;
    if (ignorePops > 0) { ignorePops -= 1; return; }
    // Zurück gedrückt: so viele Ebenen schließen, bis die App zum Verlauf passt
    var guard = 8;
    while (desiredNavDepth() > navDepth && guard-- > 0) {
      if (!closeTopLayer()) break;
    }
  });

  // =========================================================================
  // 13. MODAL: MEINE DECKS (B5, B7, B9, C1, C2), STOFF LADEN (A3) & TESTS
  // =========================================================================
  function setModalTab(tabName) {
    document.querySelectorAll('.modal-tab-btn').forEach(function (b) {
      b.classList.toggle('is-active', b.dataset.modalTab === tabName);
    });
    document.getElementById('panelDecks').classList.toggle('is-active', tabName === 'decks');
    document.getElementById('panelImport').classList.toggle('is-active', tabName === 'import');
    if (tabName === 'import' && aiQuotaEl && aiReady()) aiRefreshQuota();
    document.getElementById('panelSettings').classList.toggle('is-active', tabName === 'settings');
    document.getElementById('panelStats').classList.toggle('is-active', tabName === 'stats');
    if (tabName === 'stats') renderStats();
    if (tabName === 'decks') { renderDecksList(); renderDeckDetail(); renderInspector(); }
    else if (tabName === 'import') { refreshImportUI(); }
    else if (tabName === 'settings') { renderSettings(); renderBackup(); renderSync(); renderTrash(); renderDisplaySettings(); }
    syncSettingsDot();
  }

  function openModal(tabName) {
    if (isCommentsOpen) closeComments();
    isModalOpen = true;
    scheduleHistorySync();
    pendingDeleteDeckId = null;
    setModalTab(tabName || 'decks');
    modalOverlayEl.classList.remove('is-hidden');
  }

  function closeModal() {
    isModalOpen = false;
    scheduleHistorySync();
    pendingDeleteDeckId = null;
    modalOverlayEl.classList.add('is-hidden');
    if (feedDirty) {
      buildFeed('feed', false);
    }
  }

  function formatDueDate(state, now) {
    if (!state || state.stage === 0 || state.dueAt === null) return 'Sofort verfügbar';
    if (state.pendingNextSession) return 'Nächste Sitzung fällig';
    var diff = state.dueAt - now;
    if (diff <= 0) return 'Jetzt fällig';
    var hours = Math.ceil(diff / 3600000);
    if (hours < 24) return 'in ' + hours + ' Std.';
    var days = Math.round(diff / DAY_MS);
    var d = new Date(state.dueAt);
    var dateStr = ('0' + d.getDate()).slice(-2) + '.' + ('0' + (d.getMonth() + 1)).slice(-2) + '.';
    return (days <= 1 ? 'in 1 Tag' : 'in ' + days + ' Tagen') + ' (' + dateStr + ')';
  }

  /** B7: Übersicht nie gesehen / wacklig / im Aufbau / sitzt. */
  function progressStackHtml(prog) {
    var total = Math.max(1, prog.total);
    function seg(n, cls) { return n > 0 ? '<span class="' + cls + '" style="width:' + (n / total * 100).toFixed(2) + '%"></span>' : ''; }
    return '<div class="progress-stack" role="img" aria-label="' + prog.solid + ' sitzen, ' + prog.building + ' im Aufbau, ' + prog.shaky + ' wacklig, ' + prog.never + ' nie gesehen">' +
      seg(prog.solid, 'seg-3') + seg(prog.building, 'seg-2') + seg(prog.shaky, 'seg-1') + seg(prog.never, 'seg-0') +
    '</div>';
  }

  function progressLegendHtml(prog) {
    function item(cls, n, label) { return '<span><span class="legend-dot ' + cls + '"></span>' + n + ' ' + label + '</span>'; }
    return '<div class="progress-legend">' +
      item('seg-0', prog.never, 'nie gesehen') + item('seg-1', prog.shaky, 'wacklig') +
      item('seg-2', prog.building, 'im Aufbau') + item('seg-3', prog.solid, 'sitzt') +
    '</div>';
  }

  // ---- v9: Deck-Panel mit Sammlungen ------------------------------------------------
  var focusCollectionId = null;
  var pendingRemoveCollectionId = null;

  function allConceptsOf(decks) {
    var out = [];
    decks.forEach(function (d) { out = out.concat(d.concepts || []); });
    return { concepts: out };
  }

  function activeDeckCount() {
    return store.decks.filter(function (d) { return isDeckActive(store, d); }).length;
  }

  function deckRowHtml(deck) {
    var isActive = !focusCollectionId && deck.id === store.activeDeckId;
    var isConfirm = pendingDeleteDeckId === deck.id;
    var prog = computeDeckProgress(deck, store);
    var col = deck.collectionId ? findCollection(store, deck.collectionId) : null;
    var colPaused = col && col.inFeed === false;
    return (
      '<div class="deck-row ' + (isActive ? 'is-active' : '') + (colPaused ? ' is-muted' : '') + '">' +
        '<button type="button" class="deck-select-btn" data-select-deck="' + escapeHtml(deck.id) + '">' +
          '<div class="deck-title-line">' +
            '<span class="deck-title-text">' + escapeHtml(deck.title) + '</span>' +
          '</div>' +
          '<div class="deck-meta">' +
            '<span>' + deck.concepts.length + ' Konzepte</span><span>·</span>' +
            '<span>' + prog.solid + ' sitzen</span>' +
            (deck.examDate ? '<span>·</span><span>Prüfung ' + escapeHtml(formatExamDate(deck.examDate)) + '</span>' : '') +
          '</div>' +
          progressStackHtml(prog) +
        '</button>' +
        '<button type="button" class="feed-toggle ' + (deck.inFeed ? 'is-on' : '') + '" data-feed-toggle="' + escapeHtml(deck.id) + '" aria-pressed="' + (deck.inFeed ? 'true' : 'false') + '">' +
          (deck.inFeed ? 'Im Feed' : 'Pausiert') +
        '</button>' +
        '<button type="button" class="deck-del-btn ' + (isConfirm ? 'is-confirm' : '') + '" data-delete-deck="' + escapeHtml(deck.id) + '">' +
          (isConfirm ? 'Wirklich?' : 'Löschen') +
        '</button>' +
      '</div>'
    );
  }

  function renderDecksList() {
    var cols = store.collections || [];
    var html = cols.map(function (col) {
      var decks = decksInCollection(store, col.id);
      var prog = computeDeckProgress(allConceptsOf(decks), store);
      var paused = col.inFeed === false;
      return (
        '<div class="collection-block' + (paused ? ' is-paused' : '') + (focusCollectionId === col.id ? ' is-focused' : '') + '">' +
          '<div class="collection-head">' +
            '<button type="button" class="collection-select-btn" data-select-collection="' + escapeHtml(col.id) + '">' +
              '<span class="collection-title">' + escapeHtml(col.title) + '</span>' +
              '<span class="collection-meta">' + decks.length + (decks.length === 1 ? ' Deck' : ' Decks') +
                ' · ' + prog.solid + '/' + prog.total + ' sitzen' +
                (col.examDate ? ' · Prüfung ' + escapeHtml(formatExamDate(col.examDate)) : '') +
              '</span>' +
            '</button>' +
            '<button type="button" class="feed-toggle ' + (paused ? '' : 'is-on') + '" data-collection-toggle="' + escapeHtml(col.id) + '" aria-pressed="' + (paused ? 'false' : 'true') + '">' +
              (paused ? 'Pausiert' : 'Im Feed') +
            '</button>' +
          '</div>' +
          '<div class="collection-decks">' +
            (decks.length ? decks.map(deckRowHtml).join('')
              : '<p class="collection-empty">Noch leer. Neue Decks beim Import hier einordnen oder ein Deck antippen und unter „Sammlung“ zuordnen.</p>') +
          '</div>' +
        '</div>'
      );
    }).join('');
    var loose = store.decks.filter(function (d) { return !d.collectionId; });
    if (loose.length) {
      html += (cols.length ? '<div class="collection-loose-title">Ohne Sammlung</div>' : '') + loose.map(deckRowHtml).join('');
    }
    decksListEl.innerHTML = html;
  }

  function formatExamDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
    return m ? m[3] + '.' + m[2] + '.' + m[1] : '';
  }

  /** B9: Abrufquote je Woche mit Fallzahl. */
  function recallRateHtml(deck) {
    var rate = computeRecallRate(deck, store);
    function cell(b) { return b.n === 0 ? '–' : b.correct + '/' + b.n + ' · ' + Math.round(b.correct / b.n * 100) + ' %'; }
    if (rate.weeks.length === 0) {
      return '<p class="plan-note">Noch keine Daten. Gezählt wird die erste Antwort auf ein Konzept, das du mindestens 2 Tage nicht gesehen hast.</p>';
    }
    return '<table class="rate-table"><thead><tr><th>Woche</th><th>Freier Abruf</th><th>Auswahl</th></tr></thead><tbody>' +
      rate.weeks.slice(-6).reverse().map(function (w) {
        return '<tr><td>' + escapeHtml(w.label) + '</td><td>' + cell(w.free) + '</td><td>' + cell(w.choice) + '</td></tr>';
      }).join('') +
      '</tbody></table>' +
      '<p class="plan-note">Freier Abruf ist selbst bewertet, Auswahl (Bullshit-Check, Quick-Choice, Fehler-Scan) automatisch.</p>';
  }

  function planNoteHtml(plan, fallback) {
    return plan
      ? '<p class="plan-note ' + (plan.tooTight ? 'is-tight' : '') + '">' + escapeHtml(describeExamPlan(plan)) + '</p>'
      : '<p class="plan-note">' + escapeHtml(fallback) + '</p>';
  }

  function collectionOptionsHtml(selectedId) {
    return '<option value="">Ohne Sammlung</option>' + (store.collections || []).map(function (c) {
      return '<option value="' + escapeHtml(c.id) + '"' + (c.id === selectedId ? ' selected' : '') + '>' + escapeHtml(c.title) + '</option>';
    }).join('');
  }

  function renderCollectionDetail(col) {
    var decks = decksInCollection(store, col.id);
    var all = allConceptsOf(decks);
    var prog = computeDeckProgress(all, store);
    var ownDated = decks.filter(function (d) { return parseExamDate(d.examDate); }).length;
    var confirm = pendingRemoveCollectionId === col.id;
    deckDetailEl.innerHTML =
      '<span class="panel-section-title">Sammlung</span>' +
      '<input id="collectionTitleInput" class="field-input" type="text" maxlength="80" value="' + escapeHtml(col.title) + '" aria-label="Name der Sammlung" />' +
      progressStackHtml(prog) + progressLegendHtml(prog) +
      '<span class="field-label" style="margin-top:6px;">Prüfungsdatum der Sammlung</span>' +
      '<div class="exam-row">' +
        '<input id="collectionExamInput" class="field-input" type="date" value="' + escapeHtml(col.examDate || '') + '" />' +
        (col.examDate ? '<button type="button" id="collectionExamClearBtn" class="ui-btn ui-btn-secondary" style="padding:8px 10px;">Entfernen</button>' : '') +
      '</div>' +
      planNoteHtml(computeCollectionPlan(col, store, Date.now()),
        'Gilt für alle Decks dieser Sammlung ohne eigenes Datum. Ihre neuen Konzepte werden gemeinsam über die Tage bis zur Prüfung verteilt.') +
      (ownDated ? '<p class="plan-note">' + ownDated + (ownDated === 1 ? ' Deck hat' : ' Decks haben') + ' ein eigenes Datum und plant' + (ownDated === 1 ? '' : 'en') + ' separat.</p>' : '') +
      '<span class="field-label" style="margin-top:6px;">Abrufquote der Sammlung</span>' +
      recallRateHtml(all) +
      '<button type="button" id="collectionRemoveBtn" class="ui-btn ' + (confirm ? 'ui-btn-coral' : 'ui-btn-secondary') + '" style="margin-top:6px;">' +
        (confirm ? 'Wirklich auflösen? Decks bleiben erhalten' : 'Sammlung auflösen') +
      '</button>';
  }

  function renderDeckDetail() {
    if (focusCollectionId) {
      var focused = findCollection(store, focusCollectionId);
      if (focused) { renderCollectionDetail(focused); return; }
      focusCollectionId = null;
    }
    var deck = getActiveDeck();
    if (!deck) { deckDetailEl.innerHTML = ''; return; }
    var prog = computeDeckProgress(deck, store);
    var plan = computeExamPlan(deck, store, Date.now());
    var col = deck.collectionId ? findCollection(store, deck.collectionId) : null;
    var inherits = !deck.examDate && col && col.examDate;
    deckDetailEl.innerHTML =
      '<span class="panel-section-title">' + escapeHtml(deck.title) + '</span>' +
      progressStackHtml(prog) + progressLegendHtml(prog) +
      ((store.collections || []).length
        ? '<span class="field-label" style="margin-top:6px;">Sammlung</span>' +
          '<select id="deckCollectionSelect" class="field-select">' + collectionOptionsHtml(deck.collectionId) + '</select>'
        : '') +
      '<span class="field-label" style="margin-top:6px;">Prüfungsdatum (optional)</span>' +
      '<div class="exam-row">' +
        '<input id="examDateInput" class="field-input" type="date" value="' + escapeHtml(deck.examDate || '') + '" />' +
        (deck.examDate ? '<button type="button" id="examDateClearBtn" class="ui-btn ui-btn-secondary" style="padding:8px 10px;">Entfernen</button>' : '') +
      '</div>' +
      (inherits ? '<p class="plan-note">Es gilt die Prüfung der Sammlung „' + escapeHtml(col.title) + '“ am ' + escapeHtml(formatExamDate(col.examDate)) + '. Ein eigenes Datum hat Vorrang.</p>' : '') +
      planNoteHtml(plan, 'Mit Datum verteilt BrainFeed neue Konzepte über die Tage bis zur Prüfung und legt keine Wiederholung dahinter.') +
      '<span class="field-label" style="margin-top:6px;">Abrufquote</span>' +
      recallRateHtml(deck) +
      shareSectionHtml(deck);
  }

  function refreshDeckPanel() {
    renderDecksList();
    renderDeckDetail();
    renderInspector();
  }

  deckDetailEl.addEventListener('change', function (e) {
    var t = e.target;
    if (!t) return;
    var deck = getActiveDeck();
    var col = focusCollectionId ? findCollection(store, focusCollectionId) : null;
    if (t.id === 'examDateInput' && deck) {
      deck.examDate = /^\d{4}-\d{2}-\d{2}$/.test(t.value) ? t.value : null;
    } else if (t.id === 'deckCollectionSelect' && deck) {
      deck.collectionId = t.value && findCollection(store, t.value) ? t.value : null;
      showToast(deck.collectionId ? 'Deck einsortiert' : 'Deck ohne Sammlung');
    } else if (t.id === 'collectionTitleInput' && col) {
      col.title = t.value.trim() || col.title;
    } else if (t.id === 'collectionExamInput' && col) {
      col.examDate = /^\d{4}-\d{2}-\d{2}$/.test(t.value) ? t.value : null;
    } else {
      return;
    }
    saveStore(store, STORE_KEY);
    feedDirty = true;
    refreshDeckPanel();
  });

  deckDetailEl.addEventListener('click', function (e) {
    var id = e.target && e.target.id;
    var deck = getActiveDeck();
    var col = focusCollectionId ? findCollection(store, focusCollectionId) : null;
    if (id === 'examDateClearBtn' && deck) {
      deck.examDate = null;
    } else if (id === 'collectionExamClearBtn' && col) {
      col.examDate = null;
    } else if (id === 'collectionRemoveBtn' && col) {
      if (pendingRemoveCollectionId !== col.id) {
        pendingRemoveCollectionId = col.id;
        renderDeckDetail();
        return;
      }
      pendingRemoveCollectionId = null;
      removeCollection(store, col.id);
      focusCollectionId = null;
      showToast('Sammlung aufgelöst – die Decks sind noch da');
    } else {
      return;
    }
    saveStore(store, STORE_KEY);
    feedDirty = true;
    refreshDeckPanel();
  });

  decksListEl.addEventListener('click', function (e) {
    var colToggle = e.target.closest('[data-collection-toggle]');
    if (colToggle) {
      var tc = findCollection(store, colToggle.dataset.collectionToggle);
      if (!tc) return;
      if (tc.inFeed !== false) {
        var others = store.decks.filter(function (d) { return d.collectionId !== tc.id && isDeckActive(store, d); }).length;
        if (others === 0) { showToast('Mindestens ein Deck bleibt im Feed'); return; }
      }
      tc.inFeed = tc.inFeed === false;
      saveStore(store, STORE_KEY);
      feedDirty = true;
      renderDecksList();
      return;
    }
    var feedBtn = e.target.closest('[data-feed-toggle]');
    if (feedBtn) {
      var fd = getDeckById(feedBtn.dataset.feedToggle);
      if (!fd) return;
      if (isDeckActive(store, fd) && activeDeckCount() <= 1) { showToast('Mindestens ein Deck bleibt im Feed'); return; }
      fd.inFeed = !fd.inFeed;
      saveStore(store, STORE_KEY);
      feedDirty = true;
      renderDecksList();
      return;
    }
    var delBtn = e.target.closest('[data-delete-deck]');
    if (delBtn) {
      var id = delBtn.dataset.deleteDeck;
      if (pendingDeleteDeckId !== id) {
        pendingDeleteDeckId = id;
        clearTimeout(pendingDeleteTimer);
        pendingDeleteTimer = setTimeout(function () { pendingDeleteDeckId = null; renderDecksList(); }, 3500);
        renderDecksList();
        return;
      }
      clearTimeout(pendingDeleteTimer);
      pendingDeleteDeckId = null;
      // v12: erst in den Papierkorb legen, dann löschen
      var bundle = makeTrashBundle(store, id);
      if (bundle) {
        trashAdd(bundle).then(function () { renderTrash(); }).catch(function () {});
      }
      deleteDeckFromStore(store, id);
      if (store.decks.length === 0) importDeckIntoStore(store, createDemoDeckSource(), { activate: true });
      if (activeDeckCount() === 0) {
        var a = getActiveDeck();
        if (a) {
          a.inFeed = true;
          var ac = a.collectionId ? findCollection(store, a.collectionId) : null;
          if (ac) ac.inFeed = true;
        }
      }
      saveStore(store, STORE_KEY);
      feedDirty = true;
      refreshDeckPanel();
      showToast('Deck im Papierkorb – 30 Tage unter Einstellungen wiederherstellbar');
      return;
    }
    var colBtn = e.target.closest('[data-select-collection]');
    if (colBtn) {
      focusCollectionId = colBtn.dataset.selectCollection;
      pendingRemoveCollectionId = null;
      refreshDeckPanel();
      return;
    }
    var selBtn = e.target.closest('[data-select-deck]');
    if (selBtn) {
      focusCollectionId = null;
      store.activeDeckId = selBtn.dataset.selectDeck;
      saveStore(store, STORE_KEY);
      refreshDeckPanel();
    }
  });

  /** Was das Panel gerade zeigt: eine Sammlung oder das gewählte Deck. */
  function focusScope() {
    var col = focusCollectionId ? findCollection(store, focusCollectionId) : null;
    if (col) return { title: col.title, concepts: allConceptsOf(decksInCollection(store, col.id)).concepts };
    var deck = getActiveDeck();
    return deck ? { title: deck.title, concepts: deck.concepts || [] } : null;
  }

  function renderInspector() {
    var deck = focusScope();
    if (!deck || !deck.concepts) {
      inspectorSummaryEl.textContent = '0/0 sitzt';
      inspectorListEl.innerHTML = '';
      return;
    }
    var now = Date.now(), sitting = 0;
    inspectorListEl.innerHTML = deck.concepts.map(function (c) {
      var st = ensureConceptState(store, c.id);
      if (st.stage === 3) sitting++;
      var meta = STAGE_LABELS[st.stage] || STAGE_LABELS[0];
      var attempts = countConceptAttempts(store, c.id);
      var defTag = st.pendingNextSession ? '<span class="pill-mini pill-deferred" style="margin-right:4px;">Verschoben</span>' : '';
      return (
        '<div class="inspector-row">' +
          '<div style="min-width:0;flex:1;">' +
            '<div class="inspector-name">' + escapeHtml(c.title) + '</div>' +
            '<div class="inspector-sub">' + attempts + ' ' + (attempts === 1 ? 'Versuch' : 'Versuche') + ' · ' + escapeHtml(formatDueDate(st, now)) + (c.sourceRef ? ' · ' + escapeHtml(c.sourceRef) : '') + '</div>' +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:4px;">' + defTag + '<span class="pill-mini ' + meta.cls + '">' + escapeHtml(meta.label) + '</span></div>' +
        '</div>'
      );
    }).join('');
    inspectorSummaryEl.textContent = sitting + '/' + deck.concepts.length + ' sitzt';
    inspectorListEl.classList.toggle('is-collapsed', !inspectorExpanded);
  }

  // --- C2: Signale ---
  function renderSettings() {
    soundToggleBtn.setAttribute('aria-checked', settings.sound ? 'true' : 'false');
    vibrationToggleBtn.setAttribute('aria-checked', (settings.vibration && vibrationSupported) ? 'true' : 'false');
    vibrationToggleBtn.disabled = !vibrationSupported;
    vibrationLabelEl.textContent = vibrationSupported ? 'Vibration' : 'Vibration (von diesem Browser nicht unterstützt)';
    readingToggleBtn.setAttribute('aria-checked', settings.reading ? 'true' : 'false');
    readingSpeedInputEl.value = String(Math.max(0, READING_SPEEDS.indexOf(settings.readingSpeed)));
    readingSpeedLabelEl.textContent = readingSpeedLabel(settings.readingSpeed);
    readingSpeedRowEl.classList.toggle('is-off', !settings.reading);
    readingSpeedInputEl.disabled = !settings.reading;
  }

  var PREVIEW_TEXT = 'So schnell wandert die Markierung durch deinen Text.';
  /** Spielt das gewählte Tempo einmal am Beispielsatz vor. */
  function playReadingPreview() {
    readingPreviewEl.textContent = PREVIEW_TEXT;
    delete readingPreviewEl.dataset.rwReady;
    if (!readingEnabled()) return;
    startReading(readingSpeedRowEl, '.reading-preview', 0);
  }

  readingSpeedInputEl.addEventListener('input', function () {
    var i = Math.max(0, Math.min(READING_SPEEDS.length - 1, Number(readingSpeedInputEl.value) || 0));
    settings.readingSpeed = READING_SPEEDS[i];
    saveSettings();
    readingSpeedLabelEl.textContent = readingSpeedLabel(settings.readingSpeed);
  });
  readingSpeedInputEl.addEventListener('change', playReadingPreview);
  readingToggleBtn.addEventListener('click', function () {
    settings.reading = !settings.reading;
    saveSettings();
    renderSettings();
    if (!settings.reading) {
      finishReading();
      var waiting = feedTrackEl.querySelectorAll('.rw-wait, .rw-now');
      for (var i = 0; i < waiting.length; i++) waiting[i].classList.remove('rw-wait', 'rw-now');
    }
  });
  soundToggleBtn.addEventListener('click', function () {
    settings.sound = !settings.sound;
    saveSettings();
    renderSettings();
    if (settings.sound) Signals.play('correct', { sound: true, vibration: false });
  });
  vibrationToggleBtn.addEventListener('click', function () {
    if (!vibrationSupported) return;
    settings.vibration = !settings.vibration;
    saveSettings();
    renderSettings();
    if (settings.vibration) Signals.play('correct', { sound: false, vibration: true });
  });

  // --- A3 IMPORT UI (v9: Sammlungen, Datei, Fortsetzung, Teil-Import) ---
  promptPreviewEl.textContent = IMPORT_PROMPT;
  var NEXT_PROMPT = 'weiter – liefere die nächsten (höchstens 8) Konzepte aus "remaining" als vollständiges, gültiges JSON nach demselben Schema, mit derselben vollständigen "conceptList".';
  var MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
  function pluralKonzept(n) { return n + (n === 1 ? ' Konzept' : ' Konzepte'); }

  function refreshImportUI() {
    var prev = targetDeckSelectEl.value || '__NEW__';
    var opts = '<option value="__NEW__">Neues Deck erstellen</option>';
    for (var i = 0; i < store.decks.length; i++) {
      opts += '<option value="' + escapeHtml(store.decks[i].id) + '">An bestehendes Deck anhängen: ' + escapeHtml(store.decks[i].title) + '</option>';
    }
    targetDeckSelectEl.innerHTML = opts;
    if (prev === '__NEW__' || store.decks.some(function (d) { return d.id === prev; })) targetDeckSelectEl.value = prev;
    // Sammlung für neue Decks: vorbelegt mit der gerade fokussierten Sammlung
    var prevCol = newDeckCollectionSelectEl.value;
    newDeckCollectionSelectEl.innerHTML = collectionOptionsHtml(null);
    var preset = focusCollectionId || prevCol || '';
    if (preset && findCollection(store, preset)) newDeckCollectionSelectEl.value = preset;
    syncImportTargetUI();
    promptPreviewEl.textContent = IMPORT_PROMPT;
    updateJsonStatus();
  }

  function syncImportTargetUI() {
    var isNew = targetDeckSelectEl.value === '__NEW__';
    newDeckTitleWrapEl.style.display = isNew ? 'flex' : 'none';
    newDeckCollectionWrapEl.style.display = isNew && (store.collections || []).length ? 'flex' : 'none';
  }

  function updateJsonStatus() {
    var a = analyzeImportText(step2InputEl.value);
    var n = a.chars ? a.chars.toLocaleString('de-DE') + ' Zeichen' : '';
    var cls = '', txt = '';
    if (a.state === 'ok') {
      cls = 'is-ok';
      txt = '✓ Vollständiges JSON · ' + n + (a.concepts ? ' · ' + a.concepts + (a.concepts === 1 ? ' Konzept' : ' Konzepte') : '') +
        (a.listed && a.listed > a.concepts ? ' (von ' + a.listed + ' in der Liste)' : '');
    } else if (a.state === 'truncated') {
      cls = 'is-warn';
      txt = '✕ Endet mitten im JSON (' + n + ') – die KI-Antwort wurde abgeschnitten. Schreib der KI „weiter“ und nutze „Fortsetzung anhängen“.';
    } else if (a.state === 'double') {
      cls = 'is-warn';
      txt = 'Zwei JSON-Antworten hintereinander – bitte einzeln importieren.';
    } else if (a.state === 'invalid') {
      cls = 'is-err';
      txt = 'Kein gültiges JSON (' + n + '): ' + a.message;
    }
    jsonStatusEl.className = 'json-status ' + cls;
    jsonStatusEl.textContent = txt;
    return a;
  }

  var jsonStatusTimer = null;
  step2InputEl.addEventListener('input', function () {
    clearTimeout(jsonStatusTimer);
    jsonStatusTimer = setTimeout(updateJsonStatus, 250);
  });

  function setImportText(text, how) {
    step2InputEl.value = text;
    step2ErrorBoxEl.classList.remove('is-visible');
    var a = updateJsonStatus();
    if (how) showToast(how + ' · ' + (a.chars || 0).toLocaleString('de-DE') + ' Zeichen');
  }

  function readClipboard() {
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') return Promise.reject(new Error('unsupported'));
    return navigator.clipboard.readText();
  }

  pasteJsonBtn.addEventListener('click', function () {
    readClipboard().then(function (t) {
      if (!t) { showToast('Zwischenablage ist leer'); return; }
      setImportText(t, 'Eingefügt');
    }).catch(function () {
      step2InputEl.focus();
      showToast('Bitte lange ins Feld tippen und „Einfügen“ wählen');
    });
  });

  appendJsonBtn.addEventListener('click', function () {
    readClipboard().then(function (t) {
      if (!t) { showToast('Zwischenablage ist leer'); return; }
      setImportText(appendContinuation(step2InputEl.value, t), 'Fortsetzung angehängt');
    }).catch(function () {
      // Ohne Zugriff auf die Zwischenablage: Cursor ans Ende, dann selbst einfügen
      step2InputEl.focus();
      var end = step2InputEl.value.length;
      try { step2InputEl.setSelectionRange(end, end); } catch (err) {}
      step2InputEl.scrollTop = step2InputEl.scrollHeight;
      showToast('Cursor steht am Ende – jetzt die Fortsetzung einfügen');
    });
  });

  clearJsonBtn.addEventListener('click', function () {
    setImportText('', '');
    reviewedImportText = null;
    step2InputEl.focus();
  });

  function loadImportFile(file) {
    if (!file) return;
    if (file.size > MAX_IMPORT_FILE_BYTES) { showToast('Datei zu groß (max. 5 MB)'); return; }
    var reader = new FileReader();
    reader.onload = function () { setImportText(String(reader.result || ''), 'Datei „' + file.name + '“ geladen'); };
    reader.onerror = function () { showToast('Datei konnte nicht gelesen werden'); };
    reader.readAsText(file, 'utf-8');
  }

  fileJsonBtn.addEventListener('click', function () { fileJsonInputEl.value = ''; fileJsonInputEl.click(); });
  fileJsonInputEl.addEventListener('change', function () { loadImportFile(fileJsonInputEl.files && fileJsonInputEl.files[0]); });
  step2InputEl.addEventListener('dragover', function (e) {
    if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') !== -1) {
      e.preventDefault();
      step2InputEl.classList.add('is-dragover');
    }
  });
  step2InputEl.addEventListener('dragleave', function () { step2InputEl.classList.remove('is-dragover'); });
  step2InputEl.addEventListener('drop', function (e) {
    step2InputEl.classList.remove('is-dragover');
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) { e.preventDefault(); loadImportFile(f); }
  });

  copyPromptBtn.addEventListener('click', function () { copyToClipboard(IMPORT_PROMPT); showToast('Prompt kopiert – häng dein PDF an'); });
  loadStep2ExampleBtn.addEventListener('click', function () { setImportText(STEP2_EXAMPLE, ''); });
  targetDeckSelectEl.addEventListener('change', syncImportTargetUI);
  copyFixPromptBtn.addEventListener('click', function () {
    if (lastStep2Errors.length === 0) return;
    copyToClipboard('Korrigiere bitte exakt folgende Fehler in deinem JSON und gib nur das korrigierte JSON zurueck:\n- ' + lastStep2Errors.join('\n- '));
    showToast('Korrektur-Prompt kopiert');
  });
  copyNextPromptBtn.addEventListener('click', function () {
    copyToClipboard(NEXT_PROMPT);
    showToast('„Weiter“-Nachricht kopiert');
  });

  function showImportBox(kind, title, items, opts) {
    var o = opts || {};
    step2ErrorBoxEl.classList.remove('is-info');
    step2ErrorTitleEl.textContent = title;
    step2ErrorListEl.innerHTML = items.join('');
    copyFixPromptBtn.style.display = o.fix ? '' : 'none';
    copyNextPromptBtn.hidden = !o.next;
    step2ErrorBoxEl.classList.add('is-visible');
    if (kind === 'info') step2ErrorBoxEl.classList.add('is-info');
    step2ErrorBoxEl.scrollIntoView({ block: 'nearest' });
  }

  importSlidesBtn.addEventListener('click', function () {
    step2ErrorBoxEl.classList.remove('is-visible');
    lastStep2Errors = [];
    var appendId = targetDeckSelectEl.value !== '__NEW__' ? targetDeckSelectEl.value : null;
    var existingIds = {};
    var target = appendId ? getDeckById(appendId) : null;
    if (target) (target.concepts || []).forEach(function (c) { if (c.sourceId) existingIds[c.sourceId] = true; });
    var val = ImportValidator.validateFullImport(step2InputEl.value, { existingSourceIds: existingIds });
    if (!val.ok) {
      lastStep2Errors = val.errors.slice();
      showImportBox('error', 'Import abgelehnt (' + val.errors.length + ' Fehler):',
        val.errors.map(function (e) { return '<li>' + escapeHtml(e) + '</li>'; }), { fix: !val.truncated });
      return;
    }
    if (reviewedImportText !== step2InputEl.value) {
      // Schritt 1: Konzeptliste zur Kontrolle – mit Stand je Konzept
      reviewedImportText = step2InputEl.value;
      var pendingIds = {};
      val.pending.forEach(function (c) { pendingIds[c.id] = true; });
      var nNow = val.conceptList.filter(function (c) { return val.covered[c.id] && !existingIds[c.id]; }).length;
      var items = val.conceptList.map(function (c) {
        var mark = existingIds[c.id] ? '↺ schon im Deck · ' : (pendingIds[c.id] ? '… folgt noch · ' : '✓ ');
        return '<li>' + escapeHtml(mark + c.title + ' (' + c.sourceRef + ')') + '</li>';
      });
      showImportBox('info',
        nNow + (nNow === 1 ? ' Konzept' : ' Konzepte') + ' in dieser Antwort' +
          (val.pending.length ? ', ' + val.pending.length + (val.pending.length === 1 ? ' folgt noch' : ' folgen noch') : '') +
          '. Fehlt etwas aus dem Skript? Sonst nochmal tippen.', items);
      return;
    }
    reviewedImportText = null;
    var res = importDeckIntoStore(store, val.parsed, {
      titleOverride: appendId ? '' : newDeckTitleInputEl.value.trim(),
      appendToDeckId: appendId,
      collectionId: appendId ? null : (newDeckCollectionSelectEl.value || null),
      activate: true
    });
    saveStore(store, STORE_KEY);
    feedDirty = true;
    step2InputEl.value = '';
    newDeckTitleInputEl.value = '';
    updateJsonStatus();
    var skippedTxt = res.skipped && res.skipped.length ? ' (' + res.skipped.length + (res.skipped.length === 1 ? ' schon vorhandenes' : ' schon vorhandene') + ' übersprungen)' : '';

    if (val.pending.length) {
      // Teil-Import: im Import bleiben, Ziel steht schon auf diesem Deck – nächste Antwort einfach einfügen
      refreshImportUI();
      targetDeckSelectEl.value = res.deck.id;
      syncImportTargetUI();
      showImportBox('info',
        pluralKonzept(res.addedConcepts.length) + ' in „' + res.deck.title + '“ übernommen' + skippedTxt + '. Noch offen: ' + val.pending.length + '.',
        ['<li>Schreib der KI „weiter“ (Knopf unten kopiert die Nachricht) und füge die nächste Antwort hier ein – das Ziel-Deck ist schon eingestellt.</li>']
          .concat(val.pending.map(function (c) { return '<li>' + escapeHtml('… ' + c.title) + '</li>'; })),
        { next: true });
      return;
    }
    closeModal();
    showToast(res.appended
      ? (pluralKonzept(res.addedConcepts.length) + ' angehängt' + skippedTxt)
      : ('Deck „' + res.deck.title + '“ importiert und im Feed'));
  });


  // =========================================================================
  // v12: DATENSCHUTZ IN DER APP, DARSTELLUNG, STATISTIK
  // =========================================================================
  // ---- E1: Datenschutzerklärung als Ebene (die Zurück-Taste schließt nur sie) ----
  var isPrivacyOpen = false;
  var privacyOverlayEl = document.getElementById('privacyOverlay');
  var privacyBodyEl = document.getElementById('privacyBody');
  var privacyLoaded = false;

  /** Lädt den Inhalt aus datenschutz.html (eigene Datei, offline im App-Speicher) – eine Quelle für Seite und App. */
  function loadPrivacyText() {
    if (privacyLoaded) return Promise.resolve();
    return fetch('datenschutz.html', { cache: 'no-cache' }).then(function (r) { return r.text(); }).then(function (html) {
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var main = doc.querySelector('main');
      if (!main) throw new Error('kein Inhalt');
      Array.prototype.forEach.call(main.querySelectorAll('script, a.back'), function (n) { n.parentNode.removeChild(n); });
      Array.prototype.forEach.call(main.querySelectorAll('a[href^="http"]'), function (a) { a.target = '_blank'; a.rel = 'noopener'; });
      privacyBodyEl.innerHTML = '';
      Array.prototype.forEach.call(main.childNodes, function (n) { privacyBodyEl.appendChild(document.importNode(n, true)); });
      privacyLoaded = true;
    }).catch(function () {
      privacyBodyEl.innerHTML = '<p class="settings-desc">Die Datenschutzerklärung konnte gerade nicht geladen werden. Bitte später nochmal versuchen.</p>';
    });
  }

  function openPrivacy() {
    isPrivacyOpen = true;
    scheduleHistorySync();
    privacyOverlayEl.classList.remove('is-hidden');
    privacyBodyEl.scrollTop = 0;
    if (!privacyLoaded) privacyBodyEl.innerHTML = '<p class="settings-desc">Lädt …</p>';
    return loadPrivacyText();
  }

  function closePrivacy() {
    isPrivacyOpen = false;
    scheduleHistorySync();
    privacyOverlayEl.classList.add('is-hidden');
  }

  document.getElementById('closePrivacyBtn').addEventListener('click', closePrivacy);
  // Alle Links auf die Datenschutzerklärung öffnen die Ebene statt eine eigene Seite
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href$="datenschutz.html"]');
    if (!a || privacyOverlayEl.contains(a)) return;
    e.preventDefault();
    openPrivacy();
  });

  // ---- F1: Verbindungslinien ein/aus ----
  var bgLinesToggleBtn = document.getElementById('bgLinesToggleBtn');
  function renderDisplaySettings() {
    bgLinesToggleBtn.setAttribute('aria-checked', settings.bgLines !== false ? 'true' : 'false');
  }
  bgLinesToggleBtn.addEventListener('click', function () {
    settings.bgLines = settings.bgLines === false;
    saveSettings();
    renderDisplaySettings();
    bgDirty = true;
  });

  // ---- F3: Statistik ----
  var SCROLL_STATS_KEY = 'brainfeed_scroll_v1';
  var MM_PER_CSS_PX = 0.17;   // typisches Handy: ≈ 812 CSS-Pixel auf ≈ 14 cm Bildschirmhöhe
  var scrollStats = (function () {
    var s0 = null;
    try { s0 = JSON.parse(SafeStorage.getItem(SCROLL_STATS_KEY)); } catch (err) { s0 = null; }
    return {
      slides: s0 && Number(s0.slides) > 0 ? Number(s0.slides) : 0,
      px: s0 && Number(s0.px) > 0 ? Number(s0.px) : 0,
      since: s0 && typeof s0.since === 'number' ? s0.since : Date.now()
    };
  })();
  var scrollDirty = 0;

  function saveScrollStats() {
    scrollDirty = 0;
    SafeStorage.setItem(SCROLL_STATS_KEY, JSON.stringify(scrollStats));
  }
  function countScroll(px) {
    scrollStats.slides += 1;
    scrollStats.px += Math.max(0, px || 0);
    scrollDirty += 1;
    if (scrollDirty >= 5) saveScrollStats();
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden' && scrollDirty) saveScrollStats();
  });

  function formatDistance(px) {
    var m = px * MM_PER_CSS_PX / 1000;
    if (m >= 1000) return (m / 1000).toLocaleString('de-DE', { maximumFractionDigits: 2 }) + ' km';
    if (m >= 10) return Math.round(m).toLocaleString('de-DE') + ' m';
    return m.toLocaleString('de-DE', { maximumFractionDigits: 1 }) + ' m';
  }

  function formatDuration(ms) {
    var min = Math.round(ms / 60000);
    if (min < 1) return 'unter 1 Min.';
    if (min < 60) return min + ' Min.';
    var hgt = Math.floor(min / 60), rest = min % 60;
    return hgt + ' Std.' + (rest ? ' ' + rest + ' Min.' : '');
  }

  function dayKey(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }

  /**
   * Kennzahlen aus den gespeicherten Antworten. Lernzeit ist geschätzt: Abstände zwischen zwei Antworten zählen bis
   * 3 Minuten voll, längere Pausen zählen als 20 Sekunden für die neue Karte.
   */
  function computeStats(targetStore, now) {
    var att = (targetStore.attempts || []).filter(function (a) { return a && typeof a.timestamp === 'number'; })
      .slice().sort(function (x, y) { return x.timestamp - y.timestamp; });
    var real = att.filter(function (a) { return !a.special && !a.pretest; });
    var correct = real.filter(function (a) { return a.result === 'correct'; }).length;
    var timeMs = 0;
    for (var i = 0; i < att.length; i++) {
      var gap = i ? att[i].timestamp - att[i - 1].timestamp : Infinity;
      timeMs += gap <= 3 * 60000 ? gap : 20000;
    }
    var days = {};
    att.forEach(function (a) { days[dayKey(a.timestamp)] = true; });
    var dayList = Object.keys(days).sort();
    var longest = 0, run = 0, prev = null;
    dayList.forEach(function (k) {
      var t = Date.parse(k + 'T12:00:00');
      run = prev !== null && Math.round((t - prev) / DAY_MS) === 1 ? run + 1 : 1;
      longest = Math.max(longest, run);
      prev = t;
    });
    var current = 0;
    var cursor = new Date(now);
    if (!days[dayKey(cursor.getTime())]) cursor.setDate(cursor.getDate() - 1);
    while (days[dayKey(cursor.getTime())]) { current += 1; cursor.setDate(cursor.getDate() - 1); }
    var weekAgo = now - 7 * DAY_MS;
    var week = att.filter(function (a) { return a.timestamp >= weekAgo; }).length;
    var prog = { solid: 0, total: 0 };
    (targetStore.decks || []).forEach(function (d) {
      var p = computeDeckProgress(d, targetStore);
      prog.solid += p.solid;
      prog.total += p.total;
    });
    var huh = 0, saved = 0;
    Object.keys(targetStore.conceptStates || {}).forEach(function (k) {
      var st = targetStore.conceptStates[k];
      huh += markedSlideIds(st, 'huh').length;
      saved += markedSlideIds(st, 'saved').length;
    });
    var notes = 0;
    Object.keys(targetStore.userComments || {}).forEach(function (k) {
      if (Array.isArray(targetStore.userComments[k])) notes += targetStore.userComments[k].length;
    });
    return {
      answers: att.length, correct: correct, rate: real.length ? correct / real.length : null,
      timeMs: timeMs, days: dayList.length, streak: current, longestStreak: longest, week: week,
      solid: prog.solid, topics: prog.total, huh: huh, saved: saved, notes: notes
    };
  }

  function statTile(label, value, caption) {
    return '<div class="stat-tile"><span class="stat-label">' + escapeHtml(label) + '</span>' +
      '<span class="stat-value">' + escapeHtml(value) + '</span>' +
      (caption ? '<span class="stat-caption">' + escapeHtml(caption) + '</span>' : '') + '</div>';
  }

  function renderStats() {
    var now = Date.now();
    var st = computeStats(store, now);
    var tiles = [
      statTile('Lernzeit', formatDuration(st.timeMs), 'geschätzt aus deinen Antworten'),
      statTile('Karten beantwortet', st.answers.toLocaleString('de-DE'), st.week.toLocaleString('de-DE') + ' in den letzten 7 Tagen'),
      statTile('Richtig', st.rate === null ? '–' : Math.round(st.rate * 100) + ' %', 'ohne Schätzfragen · ' + st.correct.toLocaleString('de-DE') + ' richtig'),
      statTile('Lerntage', st.days.toLocaleString('de-DE'), 'Tage mit mindestens einer Antwort'),
      statTile('Serie', st.streak + (st.streak === 1 ? ' Tag' : ' Tage'), 'längste: ' + st.longestStreak + (st.longestStreak === 1 ? ' Tag' : ' Tage')),
      statTile('Gescrollt', formatDistance(scrollStats.px), scrollStats.slides.toLocaleString('de-DE') + ' Karten weitergewischt'),
      statTile('Themen, die sitzen', st.solid + ' von ' + st.topics, 'über alle Decks'),
      statTile('Hä?-Karten', String(st.huh), st.saved + ' gemerkt · ' + st.notes + (st.notes === 1 ? ' eigene Notiz' : ' eigene Notizen'))
    ];
    document.getElementById('statsGrid').innerHTML = tiles.join('');
    document.getElementById('statsNote').textContent = 'Gescrollt wird seit dem ' + new Date(scrollStats.since).toLocaleDateString('de-DE') +
      ' gezählt (ca.-Wert: eine Karte entspricht etwa einer Bildschirmhöhe). Alles bleibt auf deinem Gerät.';
  }

  // =========================================================================
  // v12: SICHERUNG, PAPIERKORB, SPEICHER-SCHUTZ
  // =========================================================================
  /*
   * Stufe 1 ohne Server: Sicherungsdatei speichern/laden, Papierkorb für gelöschte Decks (30 Tage),
   * Bitte an den Browser, die Daten nicht aufzuräumen, und Rettung unlesbarer Daten statt Überschreiben.
   * Papierkorb und Rückgängig-Stand liegen in IndexedDB (viel mehr Platz als localStorage).
   */
  var RESCUE_KEY = 'brainfeed_rescue_v1';
  var TRASH_DAYS = 30;
  var BACKUP_REMIND_DAYS = 14;
  var BACKUP_SETTING_KEYS = ['sound', 'vibration', 'reading', 'readingSpeed', 'pushHour', 'pushExam', 'pushPause'];
  var backupPending = null;   // geprüfter Inhalt einer gewählten Datei (Vorschau)
  var settingsTabDotEl = document.getElementById('settingsTabDot');

  /** Kleiner Speicher in IndexedDB; ohne IndexedDB nur für diese Sitzung im Arbeitsspeicher. */
  var SafetyDB = (function () {
    var mem = {};
    var dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise(function (resolve) {
        try {
          if (!window.indexedDB) { resolve(null); return; }
          var req = indexedDB.open('brainfeed-safety', 1);
          req.onupgradeneeded = function () { req.result.createObjectStore('kv'); };
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { resolve(null); };
        } catch (err) { resolve(null); }
      });
      return dbp;
    }
    function tx(mode, fn) {
      return open().then(function (db) {
        if (!db) return fn(null);
        return new Promise(function (resolve, reject) {
          var t = db.transaction('kv', mode);
          var r = fn(t.objectStore('kv'));
          t.oncomplete = function () { resolve(r && 'result' in r ? r.result : undefined); };
          t.onerror = function () { reject(t.error); };
          t.onabort = function () { reject(t.error); };
        });
      });
    }
    return {
      get: function (k) { return tx('readonly', function (os) { if (!os) return { result: mem[k] }; return os.get(k); }); },
      set: function (k, v) { return tx('readwrite', function (os) { if (!os) { mem[k] = v; return null; } return os.put(v, k); }); },
      del: function (k) { return tx('readwrite', function (os) { if (!os) { delete mem[k]; return null; } return os.delete(k); }); }
    };
  })();

  function dateStamp(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }
  function formatDateTime(ts) {
    var d = new Date(ts);
    return ('0' + d.getDate()).slice(-2) + '.' + ('0' + (d.getMonth() + 1)).slice(-2) + '.' + d.getFullYear() +
      ', ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ' Uhr';
  }
  function isTouchDevice() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  /** Unlesbare Rohdaten beiseitelegen (nie überschreiben, ohne sie zu behalten). */
  function rescueRawData(raw) {
    if (!raw) return;
    try { SafeStorage.setItem(RESCUE_KEY, raw); } catch (err) {}
  }

  // ---- Sicherungsdatei ------------------------------------------------------
  function backupPayload(targetStore, targetSettings, now) {
    var picked = {};
    BACKUP_SETTING_KEYS.forEach(function (k) { if (targetSettings && k in targetSettings) picked[k] = targetSettings[k]; });
    return { app: 'BrainFeed', kind: 'backup', format: 1, createdAt: now || Date.now(), store: targetStore, settings: picked };
  }

  function backupFileName(ts) { return 'BrainFeed-Sicherung-' + dateStamp(ts) + '.json'; }

  /** Liest eine Sicherungsdatei (oder gerettete Rohdaten) und prüft sie. */
  function parseBackupText(text) {
    var obj = null;
    try { obj = JSON.parse(String(text || '').replace(/^﻿/, '')); } catch (err) {
      return { ok: false, error: 'Die Datei ist keine gültige BrainFeed-Sicherung (kein lesbares JSON).' };
    }
    var rawStore = obj && obj.app === 'BrainFeed' && obj.store ? obj.store : (obj && Array.isArray(obj.decks) ? obj : null);
    if (!rawStore) return { ok: false, error: 'Diese Datei ist keine BrainFeed-Sicherung. Gesucht ist eine Datei „BrainFeed-Sicherung-….json“.' };
    var clean = parseStoreText(rawStore);
    if (!clean || !clean.decks.length) return { ok: false, error: 'Die Sicherung enthält keine lesbaren Decks.' };
    var concepts = clean.decks.reduce(function (n, d) { return n + (d.concepts || []).length; }, 0);
    return {
      ok: true, store: clean, settings: (obj && obj.settings) || {},
      createdAt: obj && typeof obj.createdAt === 'number' ? obj.createdAt : null,
      summary: { decks: clean.decks.length, concepts: concepts, attempts: (clean.attempts || []).length }
    };
  }

  function backupSummaryText(p) {
    var s = p.summary;
    return (p.createdAt ? 'Sicherung vom ' + formatDateTime(p.createdAt) : 'Gerettete Daten') + ' · ' +
      s.decks + (s.decks === 1 ? ' Deck' : ' Decks') + ' · ' + s.concepts + (s.concepts === 1 ? ' Thema' : ' Themen') + ' · ' +
      s.attempts.toLocaleString('de-DE') + (s.attempts === 1 ? ' Antwort' : ' Antworten');
  }

  /** Datei übergeben: auf dem Handy über das Teilen-Menü (z. B. „In Dateien sichern“), sonst als Download. */
  function deliverTextFile(text, name) {
    var blob = new Blob([text], { type: 'application/json' });
    function download() {
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(url); if (a.parentNode) a.parentNode.removeChild(a); }, 1500);
      return Promise.resolve(true);
    }
    try {
      var file = new File([blob], name, { type: 'application/json' });
      if (isTouchDevice() && navigator.canShare && navigator.canShare({ files: [file] })) {
        return navigator.share({ files: [file], title: name }).then(function () { return true; }).catch(function (err) {
          if (err && err.name === 'AbortError') return false;
          return download();
        });
      }
    } catch (err) {}
    return download();
  }

  function requestPersistence() {
    if (!navigator.storage || typeof navigator.storage.persist !== 'function') return Promise.resolve(false);
    return navigator.storage.persist().catch(function () { return false; }).then(function (r) { renderStorageStatus(); return r; });
  }

  function backupSave() {
    var text = JSON.stringify(backupPayload(store, settings, Date.now()));
    return deliverTextFile(text, backupFileName(Date.now())).then(function (done) {
      if (done) {
        settings.lastBackupAt = Date.now();
        saveSettings();
        showToast('Sicherung gespeichert');
      }
      requestPersistence();
      renderBackup();
      return done;
    });
  }

  function backupNeedsReminder(now) {
    var answered = (store.attempts || []).length;
    if (!settings.lastBackupAt) return answered >= 20;
    return answered > 0 && (now - settings.lastBackupAt) > BACKUP_REMIND_DAYS * DAY_MS;
  }

  function backupStatusText(lastAt, now) {
    if (!lastAt) return 'Noch keine Sicherung gespeichert.';
    var days = Math.floor((now - lastAt) / DAY_MS);
    var when = days <= 0 ? 'heute' : (days === 1 ? 'gestern' : 'vor ' + days + ' Tagen');
    return 'Letzte Sicherung: ' + when + (days > BACKUP_REMIND_DAYS ? ' – Zeit für eine neue.' : '.');
  }

  function syncSettingsDot() {
    if (settingsTabDotEl) settingsTabDotEl.hidden = !(backupNeedsReminder(Date.now()) || (typeof syncConflict !== 'undefined' && syncConflict));
  }

  function renderStorageStatus() {
    var el = document.getElementById('storageStatus');
    var btn = document.getElementById('storagePersistBtn');
    if (!el) return;
    var iosTab = pushIsIOS() && !pushIsStandalone();
    if (!navigator.storage || typeof navigator.storage.persisted !== 'function') {
      el.innerHTML = 'Speicher' + '<small>' + (iosTab
        ? 'Leg BrainFeed auf den Home-Bildschirm – im Safari-Tab löscht das iPhone die Daten nach 7 Tagen ohne Besuch.'
        : 'Regelmäßig sichern schützt vor Datenverlust.') + '</small>';
      btn.hidden = true;
      return;
    }
    navigator.storage.persisted().then(function (yes) {
      el.innerHTML = (yes ? 'Speicher geschützt' : 'Speicher nicht geschützt') + '<small>' + (yes
        ? 'Der Browser räumt deine Daten nicht von selbst auf.'
        : (iosTab ? 'Leg BrainFeed auf den Home-Bildschirm – im Safari-Tab löscht das iPhone die Daten nach 7 Tagen ohne Besuch.'
          : 'Bei Platzmangel darf der Browser die Daten aufräumen. „Schützen“ bittet ihn, das nicht zu tun.')) + '</small>';
      btn.hidden = yes;
    }).catch(function () {});
  }

  function renderBackup() {
    var statusEl = document.getElementById('backupStatus');
    if (!statusEl) return;
    var now = Date.now();
    statusEl.textContent = backupStatusText(settings.lastBackupAt || null, now);
    statusEl.classList.toggle('is-warn', backupNeedsReminder(now));
    document.getElementById('rescueRow').hidden = !SafeStorage.getItem(RESCUE_KEY);
    renderStorageStatus();
    syncSettingsDot();
  }

  function showBackupPreview(p) {
    backupPending = p;
    document.getElementById('backupPreviewText').textContent = backupSummaryText(p);
    document.getElementById('backupPreview').hidden = false;
    document.getElementById('backupUndoRow').hidden = true;
  }

  function hideBackupPreview() {
    backupPending = null;
    document.getElementById('backupPreview').hidden = true;
  }

  /** Ersetzt den Stand durch die Sicherung – der bisherige Stand wird vorher für „Rückgängig“ aufgehoben. */
  function backupRestore() {
    if (!backupPending) return Promise.resolve(false);
    var p = backupPending;
    var before = JSON.stringify(store);
    return SafetyDB.set('undo-restore', { at: Date.now(), store: before }).catch(function () {}).then(function () {
      store = p.store;
      BACKUP_SETTING_KEYS.forEach(function (k) { if (k in p.settings) settings[k] = p.settings[k]; });
      settings = Object.assign(settings, loadSettingsFrom(settings));
      saveSettings();
      saveStore(store, STORE_KEY);
      feedDirty = true;
      hideBackupPreview();
      renderSettings();
      if (typeof renderPush === 'function') renderPush();
      document.getElementById('backupUndoText').textContent = 'Sicherung wiederhergestellt.';
      document.getElementById('backupUndoRow').hidden = false;
      renderBackup();
      renderTrash();
      showToast('Sicherung wiederhergestellt');
      requestPersistence();
      return true;
    });
  }

  function backupUndo() {
    return SafetyDB.get('undo-restore').then(function (snap) {
      var back = snap && parseStoreText(snap.store);
      if (!back) { showToast('Kein vorheriger Stand mehr vorhanden'); return false; }
      store = back;
      saveStore(store, STORE_KEY);
      feedDirty = true;
      document.getElementById('backupUndoRow').hidden = true;
      renderBackup();
      showToast('Vorheriger Stand zurückgeholt');
      return SafetyDB.del('undo-restore').then(function () { return true; });
    });
  }

  /** Bereinigt Einstellungswerte wie beim Laden (falsche Werte aus einer Datei fallen auf Standard zurück). */
  function loadSettingsFrom(obj) {
    var saved = SafeStorage.getItem(SETTINGS_KEY);
    SafeStorage.setItem(SETTINGS_KEY, JSON.stringify(obj));
    var clean = loadSettings();
    if (saved !== null) SafeStorage.setItem(SETTINGS_KEY, saved);
    return clean;
  }

  // ---- v12-5: Geräte-Sync und Teilen ------------------------------------------
  /*
   * Alles wird auf dem Gerät mit einem Schlüssel verschlüsselt, der aus dem Code abgeleitet ist.
   * Der Server bekommt nur eine Kennung (Hash), einen Schreib-Nachweis (Hash) und Datensalat.
   * Sync-Code (16 Zeichen): lesen und schreiben. Teilen-Code (12 Zeichen): nur lesen, eine Kopie eines Decks.
   */
  var SYNC_KEY = 'brainfeed_sync_v1';
  var SHARES_KEY = 'brainfeed_shares_v1';
  var CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var SYNC_CODE_LEN = 16, SHARE_CODE_LEN = 12;
  var SYNC_FIRST_DELAY_MS = 60000;   // erste Änderung → spätestens nach einer Minute hochladen
  var SYNC_MIN_GAP_MS = 180000;      // beim Dauerlernen höchstens alle 3 Minuten (Gratis-Speicher: 1.000 Schreibvorgänge am Tag)
  var syncState = loadSyncState();
  var syncTimer = null, syncBusy = false, syncApplying = false;
  var syncConflict = null;           // { rev, updatedAt, device } – zwei Stände, die Person entscheidet
  var syncPreview = null;            // Vorschau beim Verbinden
  var syncShowCode = false, syncUndoVisible = false, syncDeleteArmed = false, syncMsg = null;
  var syncSupported = Boolean(window.crypto && window.crypto.subtle && window.TextEncoder);

  function loadSyncState() {
    var s = null;
    try { s = JSON.parse(SafeStorage.getItem(SYNC_KEY)); } catch (e) { s = null; }
    if (!s || typeof s !== 'object' || typeof s.code !== 'string' || !isValidCode(s.code, SYNC_CODE_LEN)) return { code: '' };
    return {
      code: s.code,
      rev: Number.isInteger(s.rev) ? s.rev : 0,
      at: typeof s.at === 'number' ? s.at : null,
      pushedAt: typeof s.pushedAt === 'number' ? s.pushedAt : 0,
      dirty: s.dirty === true,
      seq: Number.isInteger(s.seq) ? s.seq : 0,
      base: typeof s.base === 'string' ? s.base : '',
      conflict: s.conflict && typeof s.conflict === 'object' ? s.conflict : null
    };
  }
  function saveSyncState() {
    if (syncState) syncState.conflict = syncConflict;
    SafeStorage.setItem(SYNC_KEY, JSON.stringify(syncState || { code: '' }));
  }

  // -- Codes --
  function makeCode(len) {
    var b = crypto.getRandomValues(new Uint8Array(len)), out = '';
    for (var i = 0; i < len; i++) out += CODE_ALPHABET[b[i] & 31];   // 256 / 32 – gleich verteilt
    return out;
  }
  function formatCode(code) { return String(code || '').replace(/(.{4})(?=.)/g, '$1-'); }
  /** Nimmt Eingaben wie „abcd efgh-…“ oder einen ganzen Link („…#deck=ABCD-…“). */
  function normalizeCode(input) {
    var s = String(input || '');
    var m = s.match(/#deck=([A-Za-z0-9-]+)/);
    return (m ? m[1] : s).toUpperCase().replace(/[^A-Z0-9]/g, '');
  }
  function isValidCode(code, len) {
    return typeof code === 'string' && code.length === len && new RegExp('^[' + CODE_ALPHABET + ']+$').test(code);
  }

  // -- Verschlüsselung --
  function bytesToHex(u8) { var s = ''; for (var i = 0; i < u8.length; i++) s += ('0' + u8[i].toString(16)).slice(-2); return s; }
  function bytesToB64(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function b64ToBytes(b64) {
    var s = atob(b64), u8 = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
    return u8;
  }
  function sha256(str) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)).then(function (b) { return new Uint8Array(b); });
  }
  /** Aus einem Code: Kennung für den Server, Schreib-Nachweis und Schlüssel – keiner lässt sich aus dem anderen zurückrechnen. */
  function deriveCodeKeys(code, kind) {
    var base = 'brainfeed:' + kind + ':';
    return Promise.all([sha256(base + 'id:' + code), sha256(base + 'write:' + code), sha256(base + 'key:' + code)]).then(function (h) {
      return crypto.subtle.importKey('raw', h[2], { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']).then(function (key) {
        return { id: bytesToHex(h[0]).slice(0, 32), writeToken: bytesToHex(h[1]), key: key };
      });
    });
  }
  function streamBytes(u8, transform) {
    return new Response(new Blob([u8]).stream().pipeThrough(transform)).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }
  function encryptPayload(obj, key, kind) {
    var plain = new TextEncoder().encode(JSON.stringify(obj));
    var canZip = typeof CompressionStream === 'function';
    return (canZip ? streamBytes(plain, new CompressionStream('gzip')) : Promise.resolve(plain)).then(function (data) {
      var iv = crypto.getRandomValues(new Uint8Array(12));
      return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: new TextEncoder().encode('BrainFeed-' + kind) }, key, data).then(function (ct) {
        var c = new Uint8Array(ct), out = new Uint8Array(14 + c.length);
        out[0] = 1; out[1] = canZip ? 1 : 0; out.set(iv, 2); out.set(c, 14);
        return bytesToB64(out);
      });
    });
  }
  function decryptPayload(blob, key, kind) {
    var u8 = b64ToBytes(blob);
    if (u8[0] !== 1) return Promise.reject(new Error('format'));
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: u8.subarray(2, 14), additionalData: new TextEncoder().encode('BrainFeed-' + kind) }, key, u8.subarray(14)).then(function (pt) {
      var data = new Uint8Array(pt);
      if (u8[1] === 1) {
        if (typeof DecompressionStream !== 'function') throw new Error('old_device');
        return streamBytes(data, new DecompressionStream('gzip'));
      }
      return data;
    }).then(function (data) { return JSON.parse(new TextDecoder().decode(data)); });
  }

  function deviceLabel() {
    var ua = navigator.userAgent || '';
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad';
    if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android-Handy' : 'Android-Tablet';
    if (/Mac/.test(ua)) return 'Mac';
    if (/Windows/.test(ua)) return 'Windows-PC';
    if (/Linux/.test(ua)) return 'Linux-Rechner';
    return 'Gerät';
  }
  function agoText(ts, now) {
    if (!ts) return 'noch nie';
    var min = Math.round((now - ts) / 60000);
    if (min < 1) return 'gerade eben';
    if (min < 60) return 'vor ' + min + ' Min.';
    var h = Math.round(min / 60);
    if (h < 24) return 'vor ' + h + ' Std.';
    return 'am ' + formatDateTime(ts);
  }
  function inviteCodeFor(inputId) {
    var el = inputId && document.getElementById(inputId);
    var typed = el && el.value ? el.value.trim().toUpperCase() : '';
    if (typed && typed !== settings.aiCode) { settings.aiCode = typed; saveSettings(); if (aiCodeInputEl) aiCodeInputEl.value = typed; }
    return settings.aiCode || '';
  }
  function syncErrorText(status, body) {
    var err = body && body.error;
    if (status === 0) return 'Keine Verbindung zum Server. Bitte später noch einmal.';
    if (err === 'invalid_code') return 'Der Einladungscode stimmt nicht.';
    if (err === 'not_found') return 'Zu diesem Code gibt es nichts (mehr) auf dem Server.';
    if (err === 'decrypt') return 'Der Code passt nicht – bitte genau prüfen.';
    if (err === 'old_device') return 'Dieser Browser ist zu alt zum Entpacken. Bitte BrainFeed aktualisieren bzw. einen neueren Browser nutzen.';
    if (err === 'forbidden') return 'Keine Berechtigung für diese Daten.';
    if (status === 413) return 'Zu viele Daten für den Sync-Speicher.';
    return 'Das hat nicht geklappt (' + (err || status) + ').';
  }
  function syncPost(path, payload) {
    return aiPost(path, payload).catch(function () { return { status: 0, body: { error: 'offline' } }; }).then(function (r) {
      // Abgelehnten Einladungscode nicht behalten – sonst verschwindet das Eingabefeld und er lässt sich nicht korrigieren
      if (r.status === 401 && r.body && r.body.error === 'invalid_code' && payload && payload.code === settings.aiCode) {
        settings.aiCode = '';
        saveSettings();
        if (aiCodeInputEl) aiCodeInputEl.value = '';
      }
      return r;
    });
  }

  // -- Abgleich --
  /** Fingerabdruck ohne Nebensachen (wann eine Karte zuletzt sichtbar war, gemischte Reihenfolge) –
   *  nur Ansehen gilt so nicht als Änderung: keine Schein-Konflikte, keine unnötigen Uploads. */
  function syncFingerprint(s) {
    var copy = Object.assign({}, s);
    delete copy.slideSeenAt; delete copy.choiceOrders;
    var str = JSON.stringify(copy), h1 = 0x811c9dc5, h2 = 7;
    for (var i = 0; i < str.length; i++) { var c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = (Math.imul(h2, 31) + c) | 0; }
    return (h1 >>> 0).toString(16) + '.' + (h2 >>> 0).toString(16) + '.' + str.length;
  }
  /** Gibt es seit dem letzten Abgleich echte Änderungen hier? */
  function syncHasRealChanges() {
    if (!syncState.dirty) return false;
    if (syncState.base && syncFingerprint(store) === syncState.base) {
      syncState.dirty = false;
      saveSyncState();
      return false;
    }
    return true;
  }
  function syncMarkBase() { syncState.base = syncFingerprint(store); }
  function syncPayload() { return { app: 'BrainFeed', kind: 'sync', format: 1, createdAt: Date.now(), store: store }; }

  function syncNoteChange() {
    if (!syncState || !syncState.code || syncApplying) return;
    syncState.dirty = true;
    syncState.seq = (syncState.seq || 0) + 1;
    saveSyncState();
    if (!syncTimer && !syncConflict) {
      var wait = Math.max(SYNC_FIRST_DELAY_MS, SYNC_MIN_GAP_MS - (Date.now() - (syncState.pushedAt || 0)));
      syncTimer = setTimeout(function () { syncTimer = null; syncPush(false); }, wait);
    }
  }

  function syncPush(force) {
    if (!syncState.code || syncBusy || (syncConflict && !force)) return Promise.resolve(false);
    if (!force && !syncHasRealChanges()) return Promise.resolve(false);
    syncBusy = true;
    var seq = syncState.seq, base = syncFingerprint(store);
    return deriveCodeKeys(syncState.code, 'sync').then(function (k) {
      return encryptPayload(syncPayload(), k.key, 'sync').then(function (blob) {
        return syncPost('/sync/push', { id: k.id, writeToken: k.writeToken, baseRev: syncState.rev, blob: blob, device: deviceLabel(), force: Boolean(force) });
      });
    }).then(function (r) {
      syncBusy = false;
      if (r.status === 200) {
        syncState.rev = r.body.rev;
        syncState.at = syncState.pushedAt = Date.now();
        syncState.base = base;
        if (syncState.seq === seq) syncState.dirty = false;
        else syncNoteChange();
        if (force) { syncConflict = null; syncSettingsDotSync(); }
        saveSyncState();
        renderSync();
        return true;
      }
      if (r.status === 409 && r.body && r.body.error === 'conflict') {
        if (!force && syncState.seq === seq && syncFingerprint(store) === syncState.base) {
          return deriveCodeKeys(syncState.code, 'sync').then(function (k) { return syncPullApply(k, 'Neuer Stand von ' + (r.body.device || 'einem anderen Gerät') + ' geholt'); });
        }
        syncSetConflict(r.body);
        return false;
      }
      if (r.status === 429) { setTimeout(function () { syncPush(force); }, 20000); return false; }
      if (r.status === 404 || r.status === 403) { syncLost(); return false; }
      return false;   // offline o. Ä.: beim nächsten Öffnen erneut
    }).catch(function () { syncBusy = false; return false; });
  }

  /** Beim Start und beim Zurückkehren: Gibt es auf dem Server einen neueren Stand? */
  function syncCheck() {
    if (!syncState.code || syncBusy || syncConflict || !syncSupported) return Promise.resolve(null);
    syncBusy = true;
    return deriveCodeKeys(syncState.code, 'sync').then(function (k) {
      return syncPost('/sync/meta', { id: k.id }).then(function (r) {
        syncBusy = false;
        if (r.status === 404) { syncLost(); return 'lost'; }
        if (r.status !== 200) return null;
        if (r.body.rev > syncState.rev) {
          if (syncHasRealChanges()) { syncSetConflict(r.body); return 'conflict'; }
          return syncPullApply(k, 'Neuer Stand von ' + (r.body.device || 'einem anderen Gerät') + ' geholt').then(function () { return 'pulled'; });
        }
        syncState.at = Date.now();
        saveSyncState();
        if (syncState.dirty) syncPush(false);
        renderSync();
        return 'same';
      });
    }).catch(function () { syncBusy = false; return null; });
  }

  function syncFetch(k) {
    return syncPost('/sync/pull', { id: k.id }).then(function (r) {
      if (r.status !== 200) return { error: syncErrorText(r.status, r.body), status: r.status };
      return decryptPayload(r.body.blob, k.key, 'sync').then(function (payload) {
        var clean = payload && payload.kind === 'sync' ? parseStoreText(payload.store) : null;
        if (!clean) return { error: 'Der Stand auf dem Server ist nicht lesbar.' };
        return { store: clean, rev: r.body.rev, updatedAt: r.body.updatedAt, device: r.body.device };
      }, function (err) {
        return { error: syncErrorText(0, { error: err && err.message === 'old_device' ? 'old_device' : 'decrypt' }) };
      });
    });
  }

  /** Ersetzt den Stand hier durch den vom Server – der bisherige bleibt für „Rückgängig“ liegen. */
  function syncReplaceStore(newStore, rev) {
    var before = JSON.stringify(store);
    return SafetyDB.set('undo-sync', { at: Date.now(), store: before }).catch(function () {}).then(function () {
      syncApplying = true;
      store = newStore;
      saveStore(store, STORE_KEY);
      syncApplying = false;
      syncState.rev = rev;
      syncState.at = Date.now();
      syncState.dirty = false;
      syncMarkBase();
      saveSyncState();
      feedDirty = true;
      if (!isModalOpen) buildFeed(currentMode === 'feed' ? 'feed' : currentMode, false);
      else { renderDecksList(); renderDeckDetail(); }
    });
  }

  function syncPullApply(k, toastText) {
    syncBusy = true;
    return syncFetch(k).then(function (res) {
      syncBusy = false;
      if (res.error) { if (res.status === 404) syncLost(); return false; }
      return syncReplaceStore(res.store, res.rev).then(function () {
        renderSync();
        if (toastText) showToast(toastText);
        return true;
      });
    }).catch(function () { syncBusy = false; return false; });
  }

  function syncSetConflict(info) {
    syncConflict = { rev: info.rev, updatedAt: info.updatedAt, device: info.device || 'einem anderen Gerät' };
    saveSyncState();
    syncSettingsDotSync();
    renderSync();
    showToast('Sync: zwei verschiedene Stände – bitte in den Einstellungen wählen');
  }

  function syncLost() {
    syncState = { code: '' };
    syncConflict = null;
    syncMsg = { kind: 'warn', text: 'Der Sync wurde auf einem anderen Gerät beendet. Dein Stand hier bleibt erhalten.' };
    saveSyncState();
    syncSettingsDotSync();
    renderSync();
  }

  function syncSettingsDotSync() { syncSettingsDot(); }

  // -- Einrichten, Verbinden, Beenden --
  function syncSetup() {
    var invite = inviteCodeFor('syncInviteInput');
    if (!invite) { syncMsg = { kind: 'error', text: 'Zum Einrichten brauchst du deinen Einladungscode.' }; renderSync(); return Promise.resolve(false); }
    var code = makeCode(SYNC_CODE_LEN), base = syncFingerprint(store);
    syncMsg = { kind: '', text: 'Wird eingerichtet …' }; renderSync();
    return deriveCodeKeys(code, 'sync').then(function (k) {
      return encryptPayload(syncPayload(), k.key, 'sync').then(function (blob) {
        return syncPost('/sync/create', { code: invite, id: k.id, writeToken: k.writeToken, blob: blob, device: deviceLabel() });
      });
    }).then(function (r) {
      if (r.status !== 200) { syncMsg = { kind: 'error', text: syncErrorText(r.status, r.body) }; renderSync(); return false; }
      syncState = { code: code, rev: r.body.rev, at: Date.now(), pushedAt: Date.now(), dirty: false, seq: 0, base: base };
      syncConflict = null;
      syncShowCode = true;
      syncMsg = null;
      saveSyncState();
      renderSync();
      showToast('Sync eingerichtet');
      return true;
    });
  }

  function syncConnectPreview() {
    var input = document.getElementById('syncCodeInput');
    var code = normalizeCode(input && input.value);
    if (isValidCode(code, SHARE_CODE_LEN)) { syncMsg = { kind: 'error', text: 'Das ist ein Teilen-Code für ein Deck. Den gibst du unter „Stoff laden“ → „Geteiltes Deck laden“ ein.' }; renderSync(); return Promise.resolve(false); }
    if (!isValidCode(code, SYNC_CODE_LEN)) { syncMsg = { kind: 'error', text: 'Ein Sync-Code hat 16 Zeichen, z. B. ABCD-EFGH-JKLM-NPQR.' }; renderSync(); return Promise.resolve(false); }
    syncMsg = { kind: '', text: 'Wird geholt …' }; renderSync();
    return deriveCodeKeys(code, 'sync').then(function (k) { return syncFetch(k); }).then(function (res) {
      if (res.error) { syncMsg = { kind: 'error', text: res.error }; renderSync(); return false; }
      res.code = code;
      syncPreview = res;
      syncMsg = null;
      renderSync();
      return true;
    });
  }

  function syncConnectConfirm() {
    var p = syncPreview;
    if (!p) return Promise.resolve(false);
    syncState = { code: p.code, rev: p.rev, at: Date.now(), pushedAt: 0, dirty: false, seq: 0 };
    syncConflict = null;
    syncPreview = null;
    return syncReplaceStore(p.store, p.rev).then(function () {
      syncUndoVisible = true;
      renderSync();
      renderBackup();
      showToast('Verbunden – Stand übernommen');
      return true;
    });
  }

  function syncResolve(choice) {
    if (!syncConflict) return Promise.resolve(false);
    if (choice === 'mine') return syncPush(true).then(function (ok) { if (ok) showToast('Stand von hier gilt jetzt überall'); return ok; });
    return deriveCodeKeys(syncState.code, 'sync').then(function (k) {
      return syncFetch(k).then(function (res) {
        if (res.error) { syncMsg = { kind: 'error', text: res.error }; renderSync(); return false; }
        syncConflict = null;
        return syncReplaceStore(res.store, res.rev).then(function () {
          syncUndoVisible = true;
          syncSettingsDotSync();
          renderSync();
          showToast('Stand von ' + (res.device || 'dem anderen Gerät') + ' übernommen');
          return true;
        });
      });
    });
  }

  function syncUndo() {
    return SafetyDB.get('undo-sync').then(function (snap) {
      var back = snap && parseStoreText(snap.store);
      if (!back) { showToast('Kein vorheriger Stand mehr vorhanden'); return false; }
      store = back;
      saveStore(store, STORE_KEY);   // zählt als Änderung → wird beim nächsten Abgleich hochgeladen
      feedDirty = true;
      syncUndoVisible = false;
      renderSync();
      renderDecksList(); renderDeckDetail();
      showToast('Vorheriger Stand zurückgeholt');
      return SafetyDB.del('undo-sync').then(function () { return true; });
    });
  }

  function syncLeave(deleteOnServer) {
    var code = syncState.code;
    var done = function () {
      syncState = { code: '' };
      syncConflict = null; syncShowCode = false; syncDeleteArmed = false;
      if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
      saveSyncState();
      syncSettingsDotSync();
      renderSync();
      showToast(deleteOnServer ? 'Sync gelöscht – deine Daten hier bleiben' : 'Sync auf diesem Gerät beendet');
      return true;
    };
    if (!deleteOnServer || !code) return Promise.resolve(done());
    return deriveCodeKeys(code, 'sync').then(function (k) {
      return syncPost('/sync/delete', { id: k.id, writeToken: k.writeToken });
    }).then(function (r) {
      if (r.status === 200 || r.status === 404) return done();
      syncMsg = { kind: 'error', text: syncErrorText(r.status, r.body) }; renderSync();
      return false;
    });
  }

  function storeSummary(s) {
    var concepts = s.decks.reduce(function (n, d) { return n + (d.concepts || []).length; }, 0);
    var answers = (s.attempts || []).length;
    return s.decks.length + (s.decks.length === 1 ? ' Deck' : ' Decks') + ' · ' + concepts + (concepts === 1 ? ' Thema' : ' Themen') + ' · ' +
      answers.toLocaleString('de-DE') + (answers === 1 ? ' Antwort' : ' Antworten');
  }

  function renderSync() {
    var el = document.getElementById('syncBody');
    if (!el) return;
    var now = Date.now(), h = '';
    var msg = syncMsg ? '<p class="sync-msg' + (syncMsg.kind ? ' is-' + syncMsg.kind : '') + '">' + escapeHtml(syncMsg.text) + '</p>' : '';
    var inviteField = settings.aiCode ? '' :
      '<label class="field-label" for="syncInviteInput">Einladungscode</label>' +
      '<input id="syncInviteInput" class="field-input" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="z. B. LENA-7K3M" />';
    if (!syncSupported) {
      el.innerHTML = '<p class="settings-desc">Dieser Browser kann nicht verschlüsseln – Sync geht hier leider nicht.</p>';
      return;
    }
    if (!syncState.code) {
      h += '<p class="settings-desc">Lerne auf Handy, Tablet und Laptop mit demselben Stand. Deine Daten werden auf dem Gerät verschlüsselt – der Server sieht nur Datensalat.</p>';
      if (syncPreview) {
        h += '<div class="backup-preview"><p class="backup-preview-text">Stand von ' + escapeHtml(syncPreview.device || 'einem Gerät') + ' (' + escapeHtml(agoText(syncPreview.updatedAt, now)) + ')<br>' + escapeHtml(storeSummary(syncPreview.store)) + '</p>' +
          '<p class="settings-desc">Dieser Stand ersetzt, was gerade auf diesem Gerät ist. Dein jetziger Stand wird vorher zwischengespeichert – du kannst es rückgängig machen.</p>' +
          '<div class="settings-actions"><button type="button" class="ui-btn ui-btn-secondary" data-sync="cancel">Abbrechen</button>' +
          '<button type="button" class="ui-btn ui-btn-primary" data-sync="connect-confirm">Übernehmen &amp; verbinden</button></div></div>';
      } else {
        h += '<span class="field-label">Schon auf einem anderen Gerät eingerichtet?</span>' +
          '<div class="sync-row"><input id="syncCodeInput" class="field-input" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="Sync-Code (16 Zeichen)" />' +
          '<button type="button" class="ui-btn ui-btn-secondary" data-sync="connect">Verbinden</button></div>' +
          '<span class="field-label" style="margin-top:14px;">Oder hier neu einrichten</span>' + inviteField +
          '<div class="settings-actions"><button type="button" class="ui-btn ui-btn-primary" data-sync="setup">Sync einrichten</button></div>';
      }
      el.innerHTML = h + msg;
      return;
    }
    if (syncConflict) {
      h += '<div class="backup-preview sync-conflict"><p class="backup-preview-text">Zwei verschiedene Stände</p>' +
        '<p class="settings-desc">Auf ' + escapeHtml(syncConflict.device) + ' wurde ' + escapeHtml(agoText(syncConflict.updatedAt, now)) + ' gelernt, und hier gibt es Änderungen, die noch nicht abgeglichen sind. Welcher Stand soll gelten? Der andere wird ersetzt (der Stand von hier bleibt zum Rückgängigmachen liegen).</p>' +
        '<div class="settings-actions"><button type="button" class="ui-btn ui-btn-secondary" data-sync="keep-mine">Stand von hier</button>' +
        '<button type="button" class="ui-btn ui-btn-primary" data-sync="take-theirs">Stand von ' + escapeHtml(syncConflict.device) + '</button></div></div>';
    }
    var status = syncHasRealChanges() ? 'Verbunden · Änderungen werden gleich hochgeladen' : 'Verbunden · abgeglichen ' + agoText(syncState.at, now);
    h += '<p class="backup-status">' + escapeHtml(status) + '</p>' +
      '<p class="settings-desc">Auf jedem weiteren Gerät: Einstellungen → Geräte-Sync → Sync-Code eingeben. Wer den Code hat, kann deinen Stand lesen und ändern – gib ihn niemandem.</p>';
    h += syncShowCode
      ? '<div class="sync-code-row"><code class="sync-code">' + escapeHtml(formatCode(syncState.code)) + '</code><button type="button" class="ui-btn ui-btn-secondary" data-sync="copy">Kopieren</button></div>'
      : '';
    h += '<div class="settings-actions">' +
      '<button type="button" class="ui-btn ui-btn-secondary" data-sync="toggle-code">' + (syncShowCode ? 'Code verbergen' : 'Sync-Code anzeigen') + '</button>' +
      '<button type="button" class="ui-btn ui-btn-secondary" data-sync="now">Jetzt abgleichen</button></div>';
    if (syncUndoVisible) h += '<div class="backup-undo"><span>Stand übernommen.</span><button type="button" class="ui-btn ui-btn-secondary" data-sync="undo">Rückgängig</button></div>';
    h += '<div class="settings-actions sync-leave">' +
      '<button type="button" class="ui-btn ui-btn-secondary" data-sync="leave">Auf diesem Gerät beenden</button>' +
      '<button type="button" class="ui-btn ui-btn-secondary' + (syncDeleteArmed ? ' is-danger' : '') + '" data-sync="delete">' + (syncDeleteArmed ? 'Wirklich überall löschen?' : 'Sync löschen') + '</button></div>';
    el.innerHTML = h + msg;
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
    return Promise.resolve(false);
  }

  document.getElementById('syncBox').addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-sync]') : null;
    if (!btn) return;
    var a = btn.getAttribute('data-sync');
    if (a !== 'delete') syncDeleteArmed = false;
    if (a !== 'connect' && a !== 'setup') syncMsg = null;
    if (a === 'setup') syncSetup();
    else if (a === 'connect') syncConnectPreview();
    else if (a === 'connect-confirm') syncConnectConfirm();
    else if (a === 'cancel') { syncPreview = null; renderSync(); }
    else if (a === 'keep-mine') syncResolve('mine');
    else if (a === 'take-theirs') syncResolve('theirs');
    else if (a === 'toggle-code') { syncShowCode = !syncShowCode; renderSync(); }
    else if (a === 'copy') copyText(formatCode(syncState.code)).then(function (ok) { showToast(ok ? 'Sync-Code kopiert' : 'Kopieren ging nicht – bitte abschreiben'); });
    else if (a === 'now') {
      syncMsg = { kind: '', text: 'Wird abgeglichen …' }; renderSync();
      var run = syncHasRealChanges() ? syncCheck().then(function (r) { return r === 'same' || r === null ? syncPush(false) : r; }) : syncCheck();
      run.then(function () { syncMsg = null; renderSync(); });
    }
    else if (a === 'undo') syncUndo();
    else if (a === 'leave') syncLeave(false);
    else if (a === 'delete') { if (!syncDeleteArmed) { syncDeleteArmed = true; renderSync(); } else syncLeave(true); }
  });

  document.addEventListener('visibilitychange', function () {
    if (!syncState.code) return;
    if (document.visibilityState === 'hidden') { if (syncState.dirty && !syncConflict) syncPush(false); }
    else syncCheck();
  });
  window.addEventListener('online', function () { if (syncState.code) syncCheck(); });

  // -- Deck teilen (nur lesen) --
  function loadShares() {
    var list = null;
    try { list = JSON.parse(SafeStorage.getItem(SHARES_KEY)); } catch (e) { list = null; }
    if (!Array.isArray(list)) return [];
    var now = Date.now();
    return list.filter(function (s) { return s && typeof s.deckId === 'string' && isValidCode(s.code, SHARE_CODE_LEN) && typeof s.writeToken === 'string' && s.expiresAt > now; });
  }
  function saveShares(list) { SafeStorage.setItem(SHARES_KEY, JSON.stringify(list)); }
  function shareFor(deckId) { return loadShares().filter(function (s) { return s.deckId === deckId; })[0] || null; }
  function shareLink(code) { return location.href.split('#')[0].split('?')[0] + '#deck=' + formatCode(code); }

  /** Nur die Karten – kein Lernstand, keine eigenen Notizen, kein Prüfungsdatum, keine Kennungen. */
  function sharePayload(deck) {
    return {
      app: 'BrainFeed', kind: 'share', format: 1, createdAt: Date.now(),
      deck: {
        title: deck.title,
        concepts: (deck.concepts || []).map(function (c) {
          return {
            sourceId: c.sourceId || '', title: c.title, sourceRef: c.sourceRef || '',
            slides: (c.slides || []).map(function (sl) {
              var o = Object.assign({}, sl);
              delete o.id; delete o.conceptId;
              return o;
            })
          };
        })
      }
    };
  }

  /** Geteiltes Deck prüfen und als neue Kopie (eigene Kennungen) vorbereiten. */
  function parseSharedDeck(payload) {
    if (!payload || payload.app !== 'BrainFeed' || payload.kind !== 'share' || !payload.deck) return null;
    var d = payload.deck;
    var clean = parseStoreText({ decks: [{ title: d.title, inFeed: true, concepts: (Array.isArray(d.concepts) ? d.concepts : []).map(function (c) {
      return { sourceId: c && c.sourceId, title: c && c.title, sourceRef: c && c.sourceRef, slides: c && Array.isArray(c.slides) ? c.slides.map(function (sl) {
        var o = Object.assign({}, sl); delete o.id; delete o.conceptId; return o;
      }) : [] };
    }) }] });
    return clean && clean.decks.length === 1 ? clean.decks[0] : null;
  }

  function addSharedDeck(targetStore, deck, collectionId) {
    deck.inFeed = true;
    deck.createdAt = Date.now();
    deck.examDate = null;
    deck.collectionId = collectionId && findCollection(targetStore, collectionId) ? collectionId : null;
    var titles = {};
    targetStore.decks.forEach(function (d) { titles[d.title] = true; });
    if (titles[deck.title]) { var n = 2; while (titles[deck.title + ' (' + n + ')']) n++; deck.title = deck.title + ' (' + n + ')'; }
    targetStore.decks.push(deck);
    deck.concepts.forEach(function (c) { ensureConceptState(targetStore, c.id); });
    targetStore.activeDeckId = deck.id;
    return deck;
  }

  var shareBusy = false;
  function shareCreate(deck) {
    if (shareBusy) return Promise.resolve(false);
    var invite = inviteCodeFor('shareInviteInput');
    if (!invite) { showToast('Zum Teilen brauchst du deinen Einladungscode'); renderDeckDetail(); return Promise.resolve(false); }
    var code = makeCode(SHARE_CODE_LEN);
    var wt = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));   // nur dieses Gerät kann das Teilen beenden
    shareBusy = true;
    return deriveCodeKeys(code, 'share').then(function (k) {
      return encryptPayload(sharePayload(deck), k.key, 'share').then(function (blob) {
        return syncPost('/share/create', { code: invite, id: k.id, writeToken: wt, blob: blob });
      });
    }).then(function (r) {
      shareBusy = false;
      if (r.status !== 200) { showToast(syncErrorText(r.status, r.body)); return false; }
      var list = loadShares().filter(function (s) { return s.deckId !== deck.id; });
      list.push({ deckId: deck.id, title: deck.title, code: code, writeToken: wt, createdAt: Date.now(), expiresAt: r.body.expiresAt });
      saveShares(list);
      renderDeckDetail();
      showToast('Deck geteilt');
      return true;
    }).catch(function () { shareBusy = false; showToast('Teilen hat nicht geklappt'); return false; });
  }

  function shareStop(deckId) {
    var s = shareFor(deckId);
    if (!s) return Promise.resolve(false);
    return deriveCodeKeys(s.code, 'share').then(function (k) {
      return syncPost('/share/delete', { id: k.id, writeToken: s.writeToken });
    }).then(function (r) {
      if (r.status !== 200 && r.status !== 404) { showToast(syncErrorText(r.status, r.body)); return false; }
      saveShares(loadShares().filter(function (x) { return x.deckId !== deckId; }));
      renderDeckDetail();
      showToast('Teilen beendet – der Code gilt nicht mehr');
      return true;
    });
  }

  function shareSend(deckId) {
    var s = shareFor(deckId);
    if (!s) return;
    var text = 'Lerndeck „' + s.title + '“ für BrainFeed – öffnen oder in BrainFeed unter „Stoff laden“ den Code ' + formatCode(s.code) + ' eingeben:';
    if (navigator.share && isTouchDevice()) {
      navigator.share({ title: s.title, text: text, url: shareLink(s.code) }).catch(function () {});
      return;
    }
    copyText(text + ' ' + shareLink(s.code)).then(function (ok) { showToast(ok ? 'Link kopiert' : 'Kopieren ging nicht'); });
  }

  function shareSectionHtml(deck) {
    var s = shareFor(deck.id);
    var h = '<span class="field-label" style="margin-top:6px;">Teilen</span>';
    if (!s) {
      return h + '<p class="plan-note">Andere bekommen eine Kopie der Karten – ohne deinen Lernstand, deine Markierungen und Notizen. Der Code gilt 90 Tage.</p>' +
        (settings.aiCode ? '' : '<input id="shareInviteInput" class="field-input" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="Einladungscode" style="margin-bottom:8px;" />') +
        '<button type="button" class="ui-btn ui-btn-secondary" data-share="create">' + (shareBusy ? 'Wird geteilt …' : 'Deck teilen') + '</button>';
    }
    return h + '<div class="sync-code-row"><code class="sync-code">' + escapeHtml(formatCode(s.code)) + '</code>' +
      '<button type="button" class="ui-btn ui-btn-secondary" data-share="send">Senden</button></div>' +
      '<p class="plan-note">Gilt bis ' + escapeHtml(formatDateTime(s.expiresAt).split(',')[0]) + '. Spätere Änderungen am Deck sind nicht enthalten – dafür beenden und neu teilen.</p>' +
      '<button type="button" class="ui-btn ui-btn-secondary" data-share="stop">Teilen beenden</button>';
  }

  deckDetailEl.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-share]') : null;
    if (!btn) return;
    var deck = getActiveDeck();
    if (!deck) return;
    var a = btn.getAttribute('data-share');
    if (a === 'create') { if (!syncSupported) { showToast('Dieser Browser kann nicht verschlüsseln'); return; } btn.textContent = 'Wird geteilt …'; shareCreate(deck); }
    else if (a === 'send') shareSend(deck.id);
    else if (a === 'stop') shareStop(deck.id);
  });

  // -- Geteiltes Deck empfangen (ohne Einladungscode) --
  var sharePending = null;
  function shareReceivePreview(raw) {
    var code = normalizeCode(raw);
    var msgEl = document.getElementById('shareImportMsg');
    function fail(t) { sharePending = null; renderShareImport(); msgEl.textContent = t; msgEl.className = 'sync-msg is-error'; return false; }
    if (isValidCode(code, SYNC_CODE_LEN)) return Promise.resolve(fail('Das ist ein Sync-Code. Den gibst du unter Einstellungen → Geräte-Sync ein.'));
    if (!isValidCode(code, SHARE_CODE_LEN)) return Promise.resolve(fail('Ein Teilen-Code hat 12 Zeichen, z. B. ABCD-EFGH-JKLM.'));
    if (!syncSupported) return Promise.resolve(fail('Dieser Browser kann nicht entschlüsseln.'));
    msgEl.textContent = 'Wird geholt …'; msgEl.className = 'sync-msg';
    return deriveCodeKeys(code, 'share').then(function (k) {
      return syncPost('/share/get', { id: k.id }).then(function (r) {
        if (r.status !== 200) return fail(r.status === 404 ? 'Zu diesem Code gibt es kein Deck (mehr). Geteilte Decks gelten 90 Tage.' : syncErrorText(r.status, r.body));
        return decryptPayload(r.body.blob, k.key, 'share').then(function (payload) {
          var deck = parseSharedDeck(payload);
          if (!deck) return fail('Das geteilte Deck ist nicht lesbar.');
          sharePending = deck;
          msgEl.textContent = ''; msgEl.className = 'sync-msg';
          renderShareImport();
          return true;
        }, function () { return fail('Der Code passt nicht – bitte genau prüfen.'); });
      });
    });
  }

  function renderShareImport() {
    var box = document.getElementById('shareImportPreview');
    if (!box) return;
    if (!sharePending) { box.hidden = true; box.innerHTML = ''; return; }
    var d = sharePending;
    var cards = d.concepts.reduce(function (n, c) { return n + c.slides.length; }, 0);
    var cols = store.collections || [];
    box.innerHTML = '<p class="backup-preview-text">„' + escapeHtml(d.title) + '“<br>' + d.concepts.length + (d.concepts.length === 1 ? ' Thema' : ' Themen') + ' · ' + cards + ' Karten</p>' +
      (cols.length ? '<label class="field-label" for="shareCollectionSelect">In Sammlung</label><select id="shareCollectionSelect" class="field-select">' + collectionOptionsHtml(null) + '</select>' : '') +
      '<div class="settings-actions"><button type="button" class="ui-btn ui-btn-secondary" data-share-in="cancel">Abbrechen</button>' +
      '<button type="button" class="ui-btn ui-btn-primary" data-share-in="add">Deck übernehmen</button></div>';
    box.hidden = false;
  }

  document.getElementById('shareImportBtn').addEventListener('click', function () {
    shareReceivePreview(document.getElementById('shareCodeInput').value);
  });
  document.getElementById('shareCodeInput').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); shareReceivePreview(e.target.value); }
  });
  document.getElementById('shareImportPreview').addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-share-in]') : null;
    if (!btn) return;
    if (btn.getAttribute('data-share-in') === 'add' && sharePending) {
      var sel = document.getElementById('shareCollectionSelect');
      var deck = addSharedDeck(store, sharePending, sel ? sel.value : null);
      saveStore(store, STORE_KEY);
      feedDirty = true;
      sharePending = null;
      document.getElementById('shareCodeInput').value = '';
      renderShareImport();
      showToast('„' + deck.title + '“ übernommen');
      setModalTab('decks');
      return;
    }
    sharePending = null;
    renderShareImport();
  });

  /** Link „…#deck=CODE“: Studio öffnen und das Deck gleich anzeigen. */
  function shareCheckLink() {
    var m = String(location.hash || '').match(/#deck=([A-Za-z0-9-]+)/);
    if (!m) return;
    if (window.history && history.replaceState) history.replaceState(history.state, '', location.pathname + location.search);
    openModal('import');
    var input = document.getElementById('shareCodeInput');
    input.value = formatCode(normalizeCode(m[1]));
    shareReceivePreview(input.value).then(function () {
      var sec = document.getElementById('shareImportSection');
      if (sec && sec.scrollIntoView) sec.scrollIntoView({ block: 'start' });
    });
  }

  // ---- Papierkorb -------------------------------------------------------------
  /** Alles, was zu einem Deck gehört, als Paket – damit es samt Lernstand zurückkommen kann. */
  function makeTrashBundle(targetStore, deckId) {
    var deck = null;
    for (var i = 0; i < targetStore.decks.length; i++) if (targetStore.decks[i].id === deckId) deck = targetStore.decks[i];
    if (!deck) return null;
    var conceptIds = {}, slideIds = {};
    (deck.concepts || []).forEach(function (c) {
      conceptIds[c.id] = true;
      (c.slides || []).forEach(function (sl) { slideIds[sl.id] = true; });
    });
    function pick(map, ids) {
      var out = {};
      Object.keys(map || {}).forEach(function (k) { if (ids[k]) out[k] = map[k]; });
      return out;
    }
    return JSON.parse(JSON.stringify({
      id: generateUUID(),
      deletedAt: Date.now(),
      title: deck.title,
      conceptCount: (deck.concepts || []).length,
      deck: deck,
      conceptStates: pick(targetStore.conceptStates, conceptIds),
      userComments: pick(targetStore.userComments, slideIds),
      slideSeenAt: pick(targetStore.slideSeenAt, slideIds),
      choiceOrders: pick(targetStore.choiceOrders, slideIds),
      attempts: (targetStore.attempts || []).filter(function (a) { return a && conceptIds[a.conceptId]; }),
      savedRetries: targetStore.savedRetries ? targetStore.savedRetries[deckId] || null : null
    }));
  }

  /** Legt ein Paket aus dem Papierkorb zurück in den Speicher. */
  function restoreTrashBundle(targetStore, b) {
    if (!b || !b.deck || targetStore.decks.some(function (d) { return d.id === b.deck.id; })) return false;
    var deck = b.deck;
    if (deck.collectionId && !findCollection(targetStore, deck.collectionId)) deck.collectionId = null;
    deck.inFeed = true;
    targetStore.decks.push(deck);
    ['conceptStates', 'userComments', 'slideSeenAt', 'choiceOrders'].forEach(function (k) {
      if (!targetStore[k] || typeof targetStore[k] !== 'object') targetStore[k] = {};
      Object.keys(b[k] || {}).forEach(function (id) { if (!UNSAFE_KEYS[id]) targetStore[k][id] = b[k][id]; });
    });
    targetStore.attempts = (targetStore.attempts || []).concat(b.attempts || []).sort(function (x, y) { return (x.timestamp || 0) - (y.timestamp || 0); });
    if (b.savedRetries) {
      if (!targetStore.savedRetries) targetStore.savedRetries = {};
      targetStore.savedRetries[deck.id] = b.savedRetries;
    }
    return true;
  }

  function trashList() {
    return SafetyDB.get('trash').then(function (list) {
      var now = Date.now();
      var all = Array.isArray(list) ? list : [];
      var fresh = all.filter(function (b) { return b && now - b.deletedAt < TRASH_DAYS * DAY_MS; });
      if (fresh.length !== all.length) return SafetyDB.set('trash', fresh).then(function () { return fresh; });
      return fresh;
    }).catch(function () { return []; });
  }
  var trashQueue = Promise.resolve();
  /** Papierkorb-Änderungen laufen nacheinander – sonst überschreibt eine schnelle zweite Löschung die erste. */
  function trashUpdate(fn) {
    var run = trashQueue.then(function () { return trashList(); }).then(function (list) { return SafetyDB.set('trash', fn(list)); });
    trashQueue = run.catch(function () {});
    return run;
  }
  function trashAdd(bundle) {
    return trashUpdate(function (list) { return [bundle].concat(list); });
  }
  function trashRemove(id) {
    return trashUpdate(function (list) { return list.filter(function (b) { return b.id !== id; }); });
  }

  function renderTrash() {
    var ul = document.getElementById('trashList');
    if (!ul) return Promise.resolve();
    return trashList().then(function (list) {
      if (!list.length) { ul.innerHTML = '<li class="trash-empty">Leer.</li>'; return; }
      var now = Date.now();
      ul.innerHTML = list.map(function (b) {
        var left = Math.max(1, TRASH_DAYS - Math.floor((now - b.deletedAt) / DAY_MS));
        return '<li class="trash-item"><span class="settings-label">' + escapeHtml(b.title || 'Deck') +
          '<small>' + b.conceptCount + (b.conceptCount === 1 ? ' Thema' : ' Themen') + ' · noch ' + left + (left === 1 ? ' Tag' : ' Tage') + '</small></span>' +
          '<button type="button" class="ui-btn ui-btn-secondary trash-btn" data-trash-restore="' + escapeHtml(b.id) + '">Zurückholen</button></li>';
      }).join('');
    });
  }

  document.getElementById('trashList').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-trash-restore]');
    if (!btn) return;
    var id = btn.dataset.trashRestore;
    btn.disabled = true;
    trashList().then(function (list) {
      var b = list.filter(function (x) { return x.id === id; })[0];
      if (!b || !restoreTrashBundle(store, b)) { showToast('Konnte nicht zurückgeholt werden'); btn.disabled = false; return; }
      saveStore(store, STORE_KEY);
      feedDirty = true;
      return trashRemove(id).then(function () {
        renderTrash();
        showToast('„' + (b.title || 'Deck') + '“ ist wieder da');
      });
    });
  });

  document.getElementById('backupSaveBtn').addEventListener('click', function () { backupSave(); });
  document.getElementById('backupLoadBtn').addEventListener('click', function () {
    var inp = document.getElementById('backupFileInput');
    inp.value = '';
    inp.click();
  });
  document.getElementById('backupFileInput').addEventListener('change', function () {
    var f = this.files && this.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      var p = parseBackupText(String(reader.result || ''));
      if (!p.ok) { hideBackupPreview(); showToast(p.error); document.getElementById('backupStatus').textContent = p.error; return; }
      showBackupPreview(p);
    };
    reader.onerror = function () { showToast('Datei konnte nicht gelesen werden'); };
    reader.readAsText(f, 'utf-8');
  });
  document.getElementById('backupCancelBtn').addEventListener('click', hideBackupPreview);
  document.getElementById('backupRestoreBtn').addEventListener('click', function () { backupRestore(); });
  document.getElementById('backupUndoBtn').addEventListener('click', function () { backupUndo(); });
  document.getElementById('storagePersistBtn').addEventListener('click', function () { requestPersistence(); });
  document.getElementById('rescueSaveBtn').addEventListener('click', function () {
    var raw = SafeStorage.getItem(RESCUE_KEY);
    if (raw) deliverTextFile(raw, 'BrainFeed-Rettung-' + dateStamp(Date.now()) + '.json');
  });
  document.getElementById('rescueDropBtn').addEventListener('click', function () {
    SafeStorage.removeItem(RESCUE_KEY);
    renderBackup();
    showToast('Beiseitegelegte Daten verworfen');
  });

  // =========================================================================
  // v11: ERINNERUNGEN (Web Push über den BrainFeed-Server)
  // =========================================================================
  /*
   * Die App meldet dem Server nur Zeitpunkte: wann Karten fällig werden, wann zuletzt gelernt wurde und
   * Prüfungstermine (mit der Zahl der Themen, die noch nicht sitzen) – keine Inhalte, keine Deck-Namen.
   * Der Server schaut stündlich nach und schickt höchstens eine Nachricht am Tag.
   */
  var PUSH_HOURS = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22];
  var pushToggleBtn = document.getElementById('pushToggleBtn');
  var pushOptionsEl = document.getElementById('pushOptions');
  var pushHourSelectEl = document.getElementById('pushHourSelect');
  var pushExamToggleBtn = document.getElementById('pushExamToggleBtn');
  var pushPauseToggleBtn = document.getElementById('pushPauseToggleBtn');
  var pushTestBtn = document.getElementById('pushTestBtn');
  var pushHintEl = document.getElementById('pushHint');
  var pushSyncTimer = null;
  var pushBusy = false;
  var pushLastStatus = 0;   // v12-7: 401 = Einladungscode fehlt oder ungültig

  function pushSupported() {
    return Boolean(window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);
  }
  function pushIsIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function pushIsStandalone() {
    return window.navigator.standalone === true || Boolean(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  }
  function pushUnsupportedText() {
    if (pushIsIOS() && !pushIsStandalone()) {
      return 'Auf dem iPhone gehen Erinnerungen nur, wenn BrainFeed auf dem Home-Bildschirm liegt: im Browser auf „Teilen“ → „Zum Home-Bildschirm“, dann BrainFeed von dort öffnen.';
    }
    return 'Dieser Browser kann leider keine Erinnerungen empfangen.';
  }
  function pushHourLabel(h) { return ('0' + h).slice(-2) + ':00 Uhr'; }
  function pushServerUrl() { return aiServerUrl(); }

  function pushSetHint(text, kind) {
    pushHintEl.textContent = text || '';
    pushHintEl.className = 'push-hint' + (kind ? ' is-' + kind : '');
  }

  function renderPush() {
    pushToggleBtn.setAttribute('aria-checked', settings.pushOn ? 'true' : 'false');
    pushOptionsEl.hidden = !settings.pushOn;
    pushHourSelectEl.value = String(settings.pushHour);
    pushExamToggleBtn.setAttribute('aria-checked', settings.pushExam ? 'true' : 'false');
    pushPauseToggleBtn.setAttribute('aria-checked', settings.pushPause ? 'true' : 'false');
    pushToggleBtn.disabled = pushBusy;
  }

  /** Was der Server braucht – nur Zeitpunkte und Zahlen. */
  function pushCollectData(targetStore, decks, now) {
    var due = [], exams = {}, lastLearned = null;
    (decks || []).forEach(function (deck) {
      var examAt = examAtForDeck(deck, targetStore);
      (deck.concepts || []).forEach(function (c) {
        var st = targetStore.conceptStates ? targetStore.conceptStates[c.id] : null;
        if (st && st.stage >= 1 && typeof st.dueAt === 'number') due.push(st.dueAt);
        if (examAt && examAt > now) {
          var k = String(examAt);
          if (!exams[k]) exams[k] = { at: examAt, open: 0 };
          if (!st || st.stage < 3) exams[k].open += 1;
        }
      });
    });
    var list = targetStore.attempts || [];
    for (var i = list.length - 1; i >= 0; i--) {
      if (list[i] && typeof list[i].timestamp === 'number') { lastLearned = list[i].timestamp; break; }
    }
    due.sort(function (a, b) { return a - b; });
    return {
      due: due.slice(0, 600),
      exams: Object.keys(exams).map(function (k) { return exams[k]; }).sort(function (a, b) { return a.at - b.at; }).slice(0, 30),
      lastLearned: lastLearned
    };
  }

  function pushTimeZone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin'; } catch (err) { return 'Europe/Berlin'; }
  }

  function pushGetSubscription() {
    if (!pushSupported()) return Promise.resolve(null);
    return navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); });
  }

  function pushPost(path, payload, keepalive) {
    return fetch(pushServerUrl() + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: Boolean(keepalive)
    });
  }

  /** Meldet den aktuellen Stand an den Server (nur wenn Erinnerungen an sind). */
  function pushSync(urgent) {
    clearTimeout(pushSyncTimer);
    pushSyncTimer = null;
    if (!settings.pushOn || !pushServerUrl()) return Promise.resolve(false);
    return pushGetSubscription().then(function (sub) {
      if (!sub) return false;
      var data = pushCollectData(store, getFeedDecks(), Date.now());
      return pushPost('/push/sync', {
        code: settings.aiCode,
        subscription: sub.toJSON(), hour: settings.pushHour, tz: pushTimeZone(),
        exam: settings.pushExam, pause: settings.pushPause,
        due: data.due, exams: data.exams, lastLearned: data.lastLearned
      }, urgent).then(function (r) {
        pushLastStatus = r.status;
        if (r.status === 401) pushSetHint(PUSH_CODE_HINT, 'error');
        return r.ok;
      });
    }).catch(function () { return false; });
  }
  var PUSH_CODE_HINT = 'Erinnerungen brauchen einen gültigen Einladungscode. Trag ihn unter „Stoff laden“ ein (Feld „Einladungscode“) – danach geht es von selbst weiter.';

  function schedulePushSync() {
    if (!settings.pushOn) return;
    clearTimeout(pushSyncTimer);
    // v12-6: erst nach 2 Min. Ruhe melden (beim Verlassen der App sofort) – spart Schreibvorgänge auf dem Server
    pushSyncTimer = setTimeout(function () { pushSync(false); }, 120000);
  }

  function pushKeyBytes(b64url) {
    var t = String(b64url).replace(/-/g, '+').replace(/_/g, '/');
    while (t.length % 4) t += '=';
    var bin = atob(t), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function pushSameBytes(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function pushEnable() {
    if (!pushSupported()) { pushSetHint(pushUnsupportedText(), 'error'); return Promise.resolve(false); }
    if (!pushServerUrl()) { pushSetHint('Der BrainFeed-Server ist nicht eingerichtet.', 'error'); return Promise.resolve(false); }
    if (!settings.aiCode) { pushSetHint('Erinnerungen brauchen deinen Einladungscode. Trag ihn unter „Stoff laden“ ein (Feld „Einladungscode“) und schalte sie dann hier ein.', 'error'); return Promise.resolve(false); }
    pushBusy = true;
    renderPush();
    pushSetHint('Einen Moment …', '');
    return Promise.resolve(Notification.requestPermission()).then(function (perm) {
      if (perm !== 'granted') {
        pushSetHint('Benachrichtigungen sind für BrainFeed nicht erlaubt. Erlaube sie in den Einstellungen des Handys bzw. Browsers und versuch es dann nochmal.', 'error');
        return false;
      }
      return Promise.all([
        navigator.serviceWorker.ready,
        fetch(pushServerUrl() + '/push/key').then(function (r) { return r.json(); })
      ]).then(function (res) {
        var reg = res[0], key = res[1] && res[1].publicKey;
        if (!key) throw new Error('no key');
        var want = pushKeyBytes(key);
        return reg.pushManager.getSubscription().then(function (sub) {
          // Hat der Server einen anderen Schlüssel als die alte Anmeldung, neu anmelden
          var have = sub && sub.options && sub.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
          if (sub && have && !pushSameBytes(have, want)) return sub.unsubscribe().then(function () { return null; });
          return sub;
        }).then(function (sub) {
          return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
        });
      }).then(function () {
        settings.pushOn = true;
        saveSettings();
        return pushSync(false);
      }).then(function (ok) {
        if (!ok && pushLastStatus === 401) {
          // Code abgelehnt: gar nicht erst als „an“ stehen lassen
          settings.pushOn = false;
          saveSettings();
          pushSetHint('Dein Einladungscode wurde nicht angenommen. Prüf ihn unter „Stoff laden“ und schalte die Erinnerungen dann nochmal ein.', 'error');
          return false;
        }
        pushSetHint(ok
          ? 'An – BrainFeed erinnert dich um ' + pushHourLabel(settings.pushHour) + ', wenn etwas ansteht.'
          : 'Eingeschaltet, aber der Server war gerade nicht erreichbar – das holt die App beim nächsten Lernen nach.', ok ? 'ok' : 'error');
        return true;
      });
    }).catch(function () {
      pushSetHint('Erinnerungen konnten nicht eingeschaltet werden. Bist du online?', 'error');
      return false;
    }).then(function (r) { pushBusy = false; renderPush(); return r; });
  }

  function pushDisable() {
    settings.pushOn = false;
    saveSettings();
    renderPush();
    pushSetHint('Aus – es kommen keine Erinnerungen mehr.', '');
    return pushGetSubscription().then(function (sub) {
      if (!sub) return;
      var endpoint = sub.endpoint;
      return pushPost('/push/unsubscribe', { endpoint: endpoint }).catch(function () {}).then(function () { return sub.unsubscribe(); });
    }).catch(function () {});
  }

  pushHourSelectEl.innerHTML = PUSH_HOURS.map(function (hh) { return '<option value="' + hh + '">' + pushHourLabel(hh) + '</option>'; }).join('');
  pushToggleBtn.addEventListener('click', function () {
    if (pushBusy) return;
    if (settings.pushOn) pushDisable(); else pushEnable();
  });
  pushHourSelectEl.addEventListener('change', function () {
    settings.pushHour = Number(pushHourSelectEl.value);
    saveSettings();
    pushSync(false);
    pushSetHint('Erinnerung um ' + pushHourLabel(settings.pushHour) + '.', 'ok');
  });
  pushExamToggleBtn.addEventListener('click', function () {
    settings.pushExam = !settings.pushExam;
    saveSettings(); renderPush(); pushSync(false);
  });
  pushPauseToggleBtn.addEventListener('click', function () {
    settings.pushPause = !settings.pushPause;
    saveSettings(); renderPush(); pushSync(false);
  });
  pushTestBtn.addEventListener('click', function () {
    pushTestBtn.disabled = true;
    pushGetSubscription().then(function (sub) {
      if (!sub) throw new Error('no sub');
      return pushSync(false).then(function () { return pushPost('/push/test', { endpoint: sub.endpoint }); });
    }).then(function (r) {
      if (r.status === 200) pushSetHint('Testnachricht ist unterwegs – sie sollte gleich erscheinen.', 'ok');
      else if (r.status === 429) pushSetHint('Bitte eine halbe Minute warten, dann nochmal.', '');
      else pushSetHint('Die Testnachricht hat nicht geklappt (Fehler ' + r.status + '). Schalte die Erinnerungen einmal aus und wieder an.', 'error');
    }).catch(function () {
      pushSetHint('Die Testnachricht hat nicht geklappt. Schalte die Erinnerungen einmal aus und wieder an.', 'error');
    }).then(function () { pushTestBtn.disabled = false; });
  });
  // Beim Verlassen der App den Stand sofort melden (zählt für „zuletzt gelernt“ und fällige Karten)
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden' && settings.pushOn) pushSync(true);
  });
  renderPush();
  if (!pushSupported()) pushSetHint(pushUnsupportedText(), '');
  else if (settings.pushOn && window.Notification && Notification.permission === 'denied') {
    pushSetHint('Benachrichtigungen wurden im Handy ausgeschaltet – Erinnerungen kommen erst wieder, wenn du sie dort erlaubst.', 'error');
  }

  // =========================================================================
  // v11: KI-IMPORT – Fotos/PDF → fertiges Deck über den BrainFeed-Server
  // =========================================================================
  /*
   * Ein Knopf, ein Deck: Die App schickt Fotos (verkleinert) oder PDFs einmal an den eigenen Server.
   * Der lässt die KI erst die Themen gliedern, dann die Karten in kleinen Paketen bauen, und schickt ein
   * fertiges Deck zurück. Die App prüft jedes Thema einzeln (fehlerhafte fallen heraus) und zeigt eine
   * Vorschau – erst „Ins Deck übernehmen“ legt die Karten an.
   */
  var AI_MAX_FILES = 30;
  var AI_MAX_PAGES = 30;
  var AI_MAX_PDF_BYTES = 15 * 1024 * 1024;
  var AI_IMAGE_MAX_SIDE = 1568;
  var AI_SOURCE_HINT = 'Die angehängten Dateien (Fotos oder PDF) sind das Skript – Fotos in der Reihenfolge der Seiten. ' +
    'Ist keine Seitenzahl erkennbar, nenne als Skriptstelle „Foto N“ (N = Nummer des Bildes).';

  /**
   * D5: Gliederungs-Auftrag mit klarer Körnung. „Kompakt“ fasst zu Kernthemen zusammen (Richtwert ≈ 0,6 Themen je Seite),
   * „Ausführlich“ macht auch wichtige Details zu eigenen Themen (≈ 1,5 je Seite).
   */
  function aiOutlinePrompt(detail, pages) {
    var p = Math.max(1, pages || 1);
    var compact = detail !== 'detailed';
    var target = compact ? Math.min(25, Math.max(3, Math.round(p * 0.6))) : Math.min(60, Math.max(6, Math.round(p * 1.5)));
    var max = compact ? Math.min(30, target + 5) : 60;
    return [
      'Erstelle die Gliederung für ein Lerndeck der App BrainFeed.',
      AI_SOURCE_HINT,
      compact
        ? 'Fasse den Stoff zu Kernthemen zusammen: Ein Thema ist ein prüfbarer Kerngedanke, den man in 1–2 Sätzen erklären kann. ' +
          'Details, Beispiele, Aufzählungen und Unterpunkte gehören zum passenden Thema und sind kein eigenes Thema. Mehrere Folien zum selben Gedanken ergeben ein Thema.'
        : 'Gliedere ausführlich: Jeder prüfungsrelevante Gedanke wird ein eigenes Thema, auch wichtige Details, Definitionen und Unterscheidungen. Kleinigkeiten ohne Prüfungswert lässt du weg.',
      'Richtwert für dieses Dokument (' + p + (p === 1 ? ' Seite' : ' Seiten') + '): etwa ' + target + ' Themen, höchstens ' + max + '.',
      'Lass Organisatorisches, Gliederung und Literaturlisten weg.',
      'Gib zu jedem Thema die genaue Skriptstelle an (Kapitel und Seite).',
      'Antworte AUSSCHLIESSLICH mit gültigem JSON, ohne Erklärtext:',
      '{ "title": "Kurzer Titel des Decks", "conceptList": [ { "id": "c1", "title": "Konzeptname", "sourceRef": "Kap. 1.1, S. 3" } ] }'
    ].join('\n');
  }

  /** Regeln und Konzept-Schema kommen aus dem bewährten Import-Prompt – so gibt es nur eine Quelle. */
  var AI_CARDS_PROMPT = (function () {
    var rules = IMPORT_PROMPT.slice(IMPORT_PROMPT.indexOf('PFLICHTREGELN:'), IMPORT_PROMPT.indexOf('SCHEMA:')).trim();
    var from = IMPORT_PROMPT.indexOf('\n', IMPORT_PROMPT.indexOf('"concepts": [')) + 1;
    var schema = IMPORT_PROMPT.slice(from, IMPORT_PROMPT.indexOf('\n  ],\n  "remaining"'));
    return [
      'Erstelle Lernkarten für die App BrainFeed aus dem angehängten Skript.',
      AI_SOURCE_HINT,
      'Erstelle die Slides NUR für diese Konzepte (gleiche "id", "title" und "sourceRef"):',
      '{{KONZEPTE}}',
      'Antworte AUSSCHLIESSLICH mit gültigem JSON, ohne Erklärtext.',
      '',
      rules,
      '',
      'SCHEMA:',
      '{',
      '  "concepts": [',
      schema,
      '  ]',
      '}'
    ].join('\n');
  })();

  var aiCodeInputEl = document.getElementById('aiCodeInput');
  var aiServerWrapEl = document.getElementById('aiServerWrap');
  var aiServerInputEl = document.getElementById('aiServerInput');
  var aiCameraBtn = document.getElementById('aiCameraBtn');
  var aiPickBtn = document.getElementById('aiPickBtn');
  var aiCameraInputEl = document.getElementById('aiCameraInput');
  var aiPickInputEl = document.getElementById('aiPickInput');
  var aiFileListEl = document.getElementById('aiFileList');
  var aiConsentInputEl = document.getElementById('aiConsentInput');
  var aiGenerateBtn = document.getElementById('aiGenerateBtn');
  var aiStatusEl = document.getElementById('aiStatus');
  var aiQuotaEl = document.getElementById('aiQuota');
  var aiPreviewEl = document.getElementById('aiPreview');
  var aiPreviewTitleEl = document.getElementById('aiPreviewTitle');
  var aiPreviewStatsEl = document.getElementById('aiPreviewStats');
  var aiPreviewListEl = document.getElementById('aiPreviewList');
  var aiPreviewNoteEl = document.getElementById('aiPreviewNote');
  var aiTargetSelectEl = document.getElementById('aiTargetSelect');
  var aiTitleWrapEl = document.getElementById('aiTitleWrap');
  var aiTitleInputEl = document.getElementById('aiTitleInput');
  var aiDiscardBtn = document.getElementById('aiDiscardBtn');
  var aiAcceptBtn = document.getElementById('aiAcceptBtn');
  var aiResumeBtn = document.getElementById('aiResumeBtn');
  var aiRetryBtn = document.getElementById('aiRetryBtn');
  var aiCollectionWrapEl = document.getElementById('aiCollectionWrap');
  var aiCollectionSelectEl = document.getElementById('aiCollectionSelect');
  var aiDetailHintEl = document.getElementById('aiDetailHint');
  var aiJob = null;          // laufender/fertiger Import: { jobId, title, list, concepts, attempted, missing, … }
  var aiJobFiles = null;     // Dateien des Imports (für das Fortsetzen; liegen nur auf dem Gerät)
  var aiStreamError = null;
  var aiProgress = null;     // { done, of }

  var aiFiles = [];        // { name, kind: 'image'|'pdf', mediaType, data (base64), pages, thumb }
  var aiResult = null;     // { parsed, dropped } – geprüftes Deck für die Vorschau
  var aiBusy = false;
  var aiQuota = null;      // { used, limit, month }
  var aiTimer = null;
  var aiStartedAt = 0;

  function aiServerUrl() { return String(AI_SERVER_URL || settings.aiServer || '').trim().replace(/\/+$/, ''); }
  function aiReady() { return Boolean(aiServerUrl() && settings.aiCode); }
  function aiPages(list) { return (list || aiFiles).reduce(function (n, f) { return n + (f.pages || 1); }, 0); }

  /** Seiten eines PDFs grob zählen (Seitenobjekte „/Type /Page“, nicht „/Pages“). Mindestens 1. */
  function countPdfPagesFromBinary(bin) {
    var m = String(bin || '').match(/\/Type\s*\/Page(?![a-zA-Z])/g);
    return m && m.length ? m.length : 1;
  }

  /** Nur das Nötigste geht an den Server: Code, die beiden Aufträge, Dateien (ohne Namen/Vorschaubild), ggf. Fortsetzung. */
  function aiBuildPayload(files, extra) {
    return Object.assign({
      code: settings.aiCode,
      outlinePrompt: aiOutlinePrompt(settings.aiDetail, aiPages(files)),
      cardsPrompt: AI_CARDS_PROMPT,
      files: files.map(function (f) { return { mediaType: f.mediaType, data: f.data }; })
    }, extra || {});
  }

  function aiQuotaText(q) {
    if (!q) return '';
    var left = Math.max(0, q.limit - q.used);
    return 'Noch ' + left + ' von ' + q.limit + ' Seiten';
  }

  function aiErrorMessage(status, body) {
    var b = body || {};
    switch (b.error) {
      case 'invalid_code': return 'Einladungscode ungültig – bitte prüfen.';
      case 'origin_not_allowed': return 'Der Server kennt diese App-Adresse nicht (ALLOWED_ORIGINS im Worker prüfen).';
      case 'limit_reached':
        return 'Monatslimit erreicht: ' + (b.quota ? b.quota.used + ' von ' + b.quota.limit : 'alle') + ' Seiten verbraucht' +
          (b.cost ? ', dieser Upload bräuchte ' + b.cost + '.' : '.');
      case 'too_many_pages': return 'Zu viele Seiten auf einmal' + (b.max ? ' (höchstens ' + b.max + ')' : '') + ' – teile das Skript auf.';
      case 'too_large': return 'Die Dateien sind zusammen zu groß – bitte weniger auf einmal.';
      case 'paused': return 'Die KI-Funktion ist gerade pausiert.';
      case 'ai_busy': return 'Die KI ist gerade ausgelastet – bitte in einer Minute nochmal. Es wurden keine Seiten berechnet.';
      case 'refused': return 'Die KI hat diese Anfrage abgelehnt. Es wurden keine Seiten berechnet.';
      case 'ai_config': return 'Der Server kann die KI nicht erreichen (API-Schlüssel oder Guthaben prüfen).';
      case 'ai_rejected': return 'Die KI konnte die Datei nicht verarbeiten' + (b.message ? ': ' + b.message : '.');
      case 'empty_answer': return 'Die KI hat nichts zurückgegeben – bitte nochmal versuchen.';
      case 'not_configured': return 'Der Server ist noch nicht fertig eingerichtet (Schlüssel oder Speicher fehlt).';
      case 'no_concepts': return 'Die KI hat in den Dateien keine Lerninhalte gefunden. Es wurden keine Seiten berechnet.';
      case 'generation_failed': return 'Die KI konnte keine Karten erstellen – bitte nochmal versuchen. Es wurden keine Seiten berechnet.';
      case 'job_expired': return 'Der unterbrochene Import ist abgelaufen (älter als 2 Stunden).';
      case 'job_mismatch': return 'Die Dateien passen nicht mehr zum unterbrochenen Import.';
      case 'job_exhausted': return 'Der Import wurde zu oft unterbrochen.';
      case 'bad_file_type': return 'Dieses Dateiformat geht nicht – bitte Foto (JPG/PNG) oder PDF.';
    }
    return 'Fehler beim KI-Server (' + status + ').';
  }

  function aiSetStatus(kind, text) {
    aiStatusEl.className = 'ai-status' + (kind ? ' is-' + kind : '');
    aiStatusEl.textContent = text || '';
  }

  function aiElapsed() {
    var sec = Math.max(0, Math.round((Date.now() - aiStartedAt) / 1000));
    return Math.floor(sec / 60) + ':' + ('0' + (sec % 60)).slice(-2);
  }

  function aiSyncUI() {
    aiServerWrapEl.style.display = AI_SERVER_URL ? 'none' : '';
    var pages = aiPages();
    aiGenerateBtn.disabled = aiBusy || aiFiles.length === 0;
    aiGenerateBtn.textContent = aiBusy ? 'KI arbeitet …' : (aiFiles.length ? 'Karten erstellen (' + pages + (pages === 1 ? ' Seite)' : ' Seiten)') : 'Karten erstellen');
    aiCameraBtn.disabled = aiBusy;
    aiPickBtn.disabled = aiBusy;
    aiPreviewEl.hidden = !aiResult;
    aiResumeBtn.hidden = !(aiJob && !aiJob.ready && !aiBusy);
    aiRetryBtn.disabled = aiBusy;
    aiQuotaEl.textContent = aiQuotaText(aiQuota);
    var detail = settings.aiDetail === 'detailed' ? 'detailed' : 'compact';
    Array.prototype.forEach.call(document.querySelectorAll('[data-ai-detail]'), function (b) {
      var on = b.dataset.aiDetail === detail;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.disabled = aiBusy;
    });
    aiDetailHintEl.textContent = detail === 'detailed'
      ? 'Mehr Themen – auch wichtige Details und Definitionen einzeln.'
      : 'Wenige, zusammengefasste Kernthemen – gut für den Überblick.';
  }

  function aiRenderFiles() {
    aiFileListEl.innerHTML = aiFiles.map(function (f, i) {
      var pic = f.thumb
        ? '<img class="ai-thumb" src="' + f.thumb + '" alt="" />'
        : '<span class="ai-thumb ai-thumb-pdf">PDF</span>';
      return '<li class="ai-file">' + pic +
        '<span class="ai-file-name">' + escapeHtml(f.name) + ' · ' + f.pages + (f.pages === 1 ? ' Seite' : ' Seiten') + '</span>' +
        '<button type="button" class="ai-file-remove" data-ai-remove="' + i + '" aria-label="Entfernen">×</button></li>';
    }).join('');
    aiSyncUI();
  }

  function readAsDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result || '')); };
      r.onerror = function () { reject(new Error('Datei konnte nicht gelesen werden')); };
      r.readAsDataURL(file);
    });
  }

  /** Foto verkleinern (lange Seite höchstens 1568 px) und als JPEG kodieren – spart Kosten und Zeit. */
  function aiPrepareImage(file) {
    return readAsDataUrl(file).then(function (src) {
      return new Promise(function (resolve, reject) {
        var img = new Image();
        img.onload = function () {
          var w = img.naturalWidth || img.width, hgt = img.naturalHeight || img.height;
          var k = Math.min(1, AI_IMAGE_MAX_SIDE / Math.max(w, hgt));
          var c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(w * k));
          c.height = Math.max(1, Math.round(hgt * k));
          var ctx = c.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.drawImage(img, 0, 0, c.width, c.height);
          var t = document.createElement('canvas');
          var tk = 96 / Math.max(c.width, c.height);
          t.width = Math.max(1, Math.round(c.width * tk));
          t.height = Math.max(1, Math.round(c.height * tk));
          t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
          resolve({
            name: file.name || 'Foto', kind: 'image', mediaType: 'image/jpeg',
            data: c.toDataURL('image/jpeg', 0.85).split(',')[1], pages: 1,
            thumb: t.toDataURL('image/jpeg', 0.7)
          });
        };
        img.onerror = function () { reject(new Error('„' + (file.name || 'Bild') + '“ kann nicht gelesen werden – bitte als JPG oder PNG.')); };
        img.src = src;
      });
    });
  }

  function aiPreparePdf(file) {
    if (file.size > AI_MAX_PDF_BYTES) return Promise.reject(new Error('„' + file.name + '“ ist zu groß (höchstens 15 MB).'));
    return readAsDataUrl(file).then(function (src) {
      var b64 = src.split(',')[1] || '';
      var pages = 1;
      try { pages = countPdfPagesFromBinary(atob(b64)); } catch (err) {}
      return { name: file.name || 'Dokument.pdf', kind: 'pdf', mediaType: 'application/pdf', data: b64, pages: pages, thumb: '' };
    });
  }

  function aiAddFiles(fileList) {
    var list = Array.prototype.slice.call(fileList || []);
    if (!list.length) return;
    aiSetStatus('busy', 'Bereite ' + list.length + (list.length === 1 ? ' Datei' : ' Dateien') + ' vor …');
    var chain = Promise.resolve();
    var problems = [];
    list.forEach(function (file) {
      chain = chain.then(function () {
        if (aiFiles.length >= AI_MAX_FILES) { problems.push('Höchstens ' + AI_MAX_FILES + ' Dateien auf einmal.'); return; }
        var isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
        var p = isPdf ? aiPreparePdf(file) : aiPrepareImage(file);
        return p.then(function (f) {
          if (aiPages() + f.pages > AI_MAX_PAGES) { problems.push('„' + f.name + '“ passt nicht mehr dazu (höchstens ' + AI_MAX_PAGES + ' Seiten je Durchgang).'); return; }
          aiFiles.push(f);
        }).catch(function (err) { problems.push(err.message); });
      });
    });
    chain.then(function () {
      aiRenderFiles();
      if (problems.length) aiSetStatus('error', problems.join(' '));
      else aiSetStatus('', '');
    });
  }

  function aiPost(path, payload) {
    return fetch(aiServerUrl() + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) { return { status: res.status, body: body }; });
    });
  }

  function aiRefreshQuota() {
    if (!aiReady()) { aiQuota = null; aiSyncUI(); return Promise.resolve(null); }
    return aiPost('/quota', { code: settings.aiCode }).then(function (r) {
      if (r.status === 200 && r.body && r.body.quota) aiQuota = r.body.quota;
      else if (r.status === 401) { aiQuota = null; aiSetStatus('error', aiErrorMessage(r.status, r.body)); }
      aiSyncUI();
      return aiQuota;
    }).catch(function () { aiSyncUI(); return null; });
  }

  // ---- D4: Themen reparieren statt verwerfen ----------------------------------
  function aiStr(v) { return typeof v === 'string' && v.trim().length > 0; }
  function aiPlain(t) { return String(t || '').replace(/\*\*/g, '').trim(); }
  function aiSentences(t) {
    var m = aiPlain(t).match(/[^.!?]+[.!?]?/g) || [];
    return m.map(function (x) { return x.trim(); }).filter(function (x) { return x.length > 2; });
  }
  /** Sucht eine Phrase locker (Groß/klein, Leerzeichen, Satzzeichen am Rand) und liefert die genaue Stelle im Text. */
  function aiFindLoosePhrase(text, phrase) {
    var words = String(phrase || '').replace(/^[\s„“"'.,;:!?()]+|[\s„“"'.,;:!?()]+$/g, '').split(/\s+/).filter(Boolean);
    if (!words.length) return '';
    var re;
    try { re = new RegExp(words.map(function (w) { return w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('\\s+'), 'i'); } catch (err) { return ''; }
    var m = re.exec(String(text || ''));
    return m ? m[0] : '';
  }

  /**
   * Repariert ein Thema: kaputte Karten werden korrigiert oder einzeln weggelassen, fehlende Pflichtkarten aus
   * vorhandenen ergänzt. Liefert { concept, repaired } oder { reason } wenn es nicht zu retten ist.
   */
  function aiRepairConcept(c) {
    if (!c || typeof c !== 'object') return { reason: 'keine Karten' };
    var repaired = 0, out = [];
    var raw = (Array.isArray(c.slides) ? c.slides : []).filter(function (x) { return x && typeof x === 'object'; });
    raw.forEach(function (orig, idx) {
      var sl = Object.assign({}, orig);
      sl.type = String(sl.type || '').trim();
      if (!ALLOWED_TYPES[sl.type]) { repaired++; return; }
      if (!aiStr(sl.id)) sl.id = c.id + 'k' + (idx + 1);
      ['text', 'subtext', 'prompt', 'answer', 'fix', 'task', 'solution', 'wrong_phrase', 'sourceRef'].forEach(function (k) {
        if (sl[k] != null && typeof sl[k] !== 'string') { sl[k] = String(sl[k]); repaired++; }
      });
      var t = sl.type;
      if (t === 'info') {
        if (!aiStr(sl.text) && aiStr(sl.subtext)) { sl.text = sl.subtext; sl.subtext = ''; repaired++; }
        if (!aiStr(sl.text)) { repaired++; return; }
      } else if (t === 'swipe') {
        if (!aiStr(sl.text)) { repaired++; return; }
        if (typeof sl.is_bullshit !== 'boolean') { sl.is_bullshit = sl.is_bullshit === 'true' || sl.is_bullshit === 1; repaired++; }
      } else if (t === 'tap_choice') {
        var opts = Array.isArray(sl.options) ? sl.options.map(function (o) { return String(o == null ? '' : o).trim(); }) : [];
        var ci = Number(sl.correct_index);
        var correct = Number.isInteger(ci) && ci >= 0 && ci < opts.length ? opts[ci] : '';
        if (!aiStr(sl.text) || !correct) { repaired++; return; }
        var clean = opts.filter(Boolean);
        if (clean.length < 2) { repaired++; return; }
        if (clean.length !== opts.length || sl.correct_index !== clean.indexOf(correct)) repaired++;
        sl.options = clean;
        sl.correct_index = clean.indexOf(correct);
      } else if (t === 'tap_error') {
        if (!aiStr(sl.text)) { repaired++; return; }
        var phrase = getWrongPhrase(sl);
        if (!phrase || countPhraseOccurrences(sl.text, phrase) === 0) {
          var found = phrase ? aiFindLoosePhrase(sl.text, phrase) : '';
          if (found) {
            sl.wrong_phrase = found;
            delete sl.wrong_word;
            delete sl.wrong_occurrence;
          } else {
            // Fehlerstelle nicht auffindbar: als Bullshit-Check weiterverwenden (die Aussage ist ja falsch)
            sl = { id: sl.id, type: 'swipe', text: sl.text, is_bullshit: true, fix: sl.fix || '', sourceRef: sl.sourceRef, apply: sl.apply };
          }
          repaired++;
        } else if (sl.wrong_occurrence !== undefined) {
          var wo = parseInt(sl.wrong_occurrence, 10);
          var cnt = countPhraseOccurrences(sl.text, phrase);
          if (!(wo >= 1 && wo <= cnt)) { delete sl.wrong_occurrence; repaired++; } else sl.wrong_occurrence = wo;
        }
      } else if (t === 'recall') {
        if (!aiStr(sl.prompt) || !aiStr(sl.answer)) { repaired++; return; }
        var kps = Array.isArray(sl.keypoints) ? sl.keypoints.map(function (k) { return String(k == null ? '' : k).trim(); }).filter(Boolean) : [];
        if (!kps.length) { kps = aiSentences(sl.answer).slice(0, 3); if (!kps.length) kps = [aiPlain(sl.answer)]; repaired++; }
        sl.keypoints = kps;
      } else if (t === 'exam_task') {
        if (!(aiStr(sl.task) || aiStr(sl.prompt)) || !aiStr(sl.solution)) { repaired++; return; }
        if (sl.rubric !== undefined && !Array.isArray(sl.rubric)) { sl.rubric = []; repaired++; }
      }
      out.push(sl);
    });
    var first = function (ty) { for (var i = 0; i < out.length; i++) if (out[i].type === ty) return out[i]; return null; };
    var info = first('info'), recall = first('recall');
    var hasRecog = out.some(function (x) { return x.type === 'swipe' || x.type === 'tap_choice' || x.type === 'tap_error'; });
    if (!info && !recall) return { reason: out.length ? 'Erklärung und Abrufkarte fehlen' : 'keine brauchbaren Karten' };
    if (!info) { info = { id: c.id + 'xi', type: 'info', text: aiPlain(recall.answer), sourceRef: recall.sourceRef || c.sourceRef }; out.push(info); repaired++; }
    if (!recall) {
      var pts = aiSentences(info.text + (info.subtext ? ' ' + info.subtext : '')).slice(0, 3);
      out.push({ id: c.id + 'xr', type: 'recall', prompt: 'Erkläre in eigenen Worten: ' + (c.title || 'dieses Thema'),
        answer: aiPlain(info.text) + (info.subtext ? ' ' + aiPlain(info.subtext) : ''), keypoints: pts.length ? pts : [aiPlain(info.text)], sourceRef: info.sourceRef || c.sourceRef });
      repaired++;
    }
    if (!hasRecog) {
      out.push({ id: c.id + 'xs', type: 'swipe', text: aiPlain(info.text), is_bullshit: false, fix: 'Stimmt so.', sourceRef: info.sourceRef || c.sourceRef });
      repaired++;
    }
    if (out.length < 3) return { reason: 'zu wenige Karten' };
    return { concept: Object.assign({}, c, { title: aiStr(c.title) ? c.title : 'Thema', slides: out }), repaired: repaired };
  }

  /**
   * Prüft das Deck Thema für Thema: erst reparieren, dann mit der normalen Import-Prüfung kontrollieren.
   * Liefert { parsed, dropped: [{ id, title, reason }], repaired }.
   */
  function aiPrepareDeck(deck) {
    if (!deck || !Array.isArray(deck.concepts)) return { parsed: null, dropped: [], repaired: 0 };
    var list = Array.isArray(deck.conceptList) ? deck.conceptList : [];
    function entryFor(c) {
      for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === c.id) return list[i];
      return { id: c.id, title: c.title, sourceRef: c.sourceRef || 'Skript' };
    }
    var keep = [], dropped = [], repaired = 0;
    deck.concepts.forEach(function (c) {
      if (!c || typeof c !== 'object') return;
      var title = String(c.title || c.id || 'Thema');
      var rep = aiRepairConcept(c);
      if (!rep.concept) { dropped.push({ id: c.id, title: title, reason: rep.reason }); return; }
      var one = ImportValidator.validateFullImport(JSON.stringify({ title: deck.title, conceptList: [entryFor(c)], concepts: [rep.concept], remaining: '' }));
      if (!one.ok) { dropped.push({ id: c.id, title: title, reason: 'Karten unvollständig' }); return; }
      keep.push(rep.concept);
      repaired += rep.repaired;
    });
    if (!keep.length) return { parsed: null, dropped: dropped, repaired: repaired };
    var rest = ImportValidator.validateFullImport(JSON.stringify({ title: deck.title, conceptList: keep.map(entryFor), concepts: keep, remaining: '' }));
    return { parsed: rest.ok ? rest.parsed : null, dropped: dropped, repaired: repaired };
  }

  function aiCountSlides(concepts) {
    return concepts.reduce(function (n, c) { return n + ((c.slides || []).length); }, 0);
  }

  function aiCheckedConcepts() {
    if (!aiResult) return [];
    var boxes = aiPreviewListEl.querySelectorAll('[data-ai-concept]');
    var out = [];
    for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) out.push(aiResult.parsed.concepts[Number(boxes[i].dataset.aiConcept)]);
    return out;
  }

  function aiUpdatePreviewStats() {
    var chosen = aiCheckedConcepts();
    var n = chosen.length, k = aiCountSlides(chosen);
    aiPreviewStatsEl.textContent = n + (n === 1 ? ' Thema' : ' Themen') + ' · ' + k + (k === 1 ? ' Karte' : ' Karten');
    aiAcceptBtn.disabled = n === 0;
  }

  function aiSyncTarget() {
    var isNew = aiTargetSelectEl.value === '__NEW__';
    aiTitleWrapEl.style.display = isNew ? '' : 'none';
    aiCollectionWrapEl.style.display = isNew && (store.collections || []).length ? '' : 'none';
  }

  function aiShowPreview() {
    var p = aiResult.parsed;
    aiPreviewTitleEl.textContent = p.title || 'Neues Deck';
    aiPreviewListEl.innerHTML = p.concepts.map(function (c, i) {
      var k = (c.slides || []).length;
      return '<li><label class="ai-preview-item"><input type="checkbox" data-ai-concept="' + i + '" checked />' +
        '<span class="ai-preview-name">' + escapeHtml(c.title || ('Thema ' + (i + 1))) + '</span>' +
        '<span class="ai-preview-count">' + k + (k === 1 ? ' Karte' : ' Karten') + '</span></label></li>';
    }).join('');
    var d = aiResult.dropped || [];
    var notes = [];
    if (aiResult.repaired) notes.push(aiResult.repaired + (aiResult.repaired === 1 ? ' Karte wurde' : ' Karten wurden') + ' automatisch repariert.');
    if (d.length) {
      notes.push('Weggelassen: ' + d.map(function (x) {
        return typeof x === 'string' ? x : (x.title + (x.reason ? ' (' + x.reason + ')' : ''));
      }).join(', ') + '.');
    }
    aiPreviewNoteEl.textContent = notes.join(' ');
    aiPreviewNoteEl.hidden = !notes.length;
    aiRetryBtn.hidden = !(d.length && aiJob && d.some(function (x) { return x && x.id; }));
    aiCollectionSelectEl.innerHTML = collectionOptionsHtml(focusCollectionId && findCollection(store, focusCollectionId) ? focusCollectionId : null);
    var opts = '<option value="__NEW__">Neues Deck</option>';
    for (var i = 0; i < store.decks.length; i++) {
      opts += '<option value="' + escapeHtml(store.decks[i].id) + '">An bestehendes Deck anhängen: ' + escapeHtml(store.decks[i].title) + '</option>';
    }
    aiTargetSelectEl.innerHTML = opts;
    aiTargetSelectEl.value = '__NEW__';
    aiTitleInputEl.value = p.title || '';
    aiSyncTarget();
    aiUpdatePreviewStats();
    aiSyncUI();
  }

  // ---- D2: Import mit Paketen – lässt sich unterbrechen und fortsetzen ----------------
  function aiSaveJob() {
    if (!aiJob) return Promise.resolve();
    return SafetyDB.set('ai-job', aiJob).catch(function () {});
  }
  function aiClearJob() {
    aiJob = null;
    aiJobFiles = null;
    return Promise.all([SafetyDB.del('ai-job'), SafetyDB.del('ai-job-files')]).catch(function () {});
  }
  function aiOpenTodo() {
    if (!aiJob) return [];
    return aiJob.list.filter(function (e) { return !aiJob.attempted[e.id]; });
  }

  /** Verarbeitet eine Zeile des Servers (outline, resume, batch, pause, done, error). */
  function aiHandleLine(line) {
    if (!line || typeof line !== 'object') return;
    if (line.quota) aiQuota = line.quota;
    if (line.type === 'outline') {
      aiJob = { jobId: line.jobId, title: line.title || 'Neues Deck', list: line.conceptList || [], concepts: {}, attempted: {}, missing: {},
        createdAt: Date.now(), resumes: 0, ready: false };
      aiProgress = { done: 0, of: Math.max(1, Math.ceil(aiJob.list.length / 5)) };
      aiSaveJob();
    } else if (line.type === 'resume') {
      aiProgress = { done: 0, of: Math.max(1, Math.ceil((line.todo || []).length / 5)) };
    } else if (line.type === 'batch' && aiJob) {
      (line.concepts || []).forEach(function (c) { if (c && c.id) aiJob.concepts[c.id] = c; });
      (line.attempted || []).forEach(function (id) { aiJob.attempted[id] = true; });
      (line.missing || []).forEach(function (m) { if (m && m.id) aiJob.missing[m.id] = true; });
      aiProgress = { done: line.done || 0, of: line.of || (aiProgress && aiProgress.of) || 1 };
      aiSaveJob();
    } else if (line.type === 'error') {
      aiStreamError = line;
    }
  }

  /** Liest die Zeilen der Server-Antwort nacheinander. */
  function aiReadLines(body, onLine) {
    var reader = body.getReader(), dec = new TextDecoder(), buf = '';
    function feed(text) {
      buf += text;
      var parts = buf.split('\n');
      buf = parts.pop();
      parts.forEach(function (p) { if (p.trim()) { try { onLine(JSON.parse(p)); } catch (err) {} } });
    }
    function pump() {
      return reader.read().then(function (r) {
        if (r.done) { feed(dec.decode() + '\n'); return; }
        feed(dec.decode(r.value, { stream: true }));
        return pump();
      });
    }
    return pump();
  }

  function aiBusyText() {
    var p = aiProgress, t = aiElapsed();
    var leave = ' · Du kannst die App kurz verlassen – es geht weiter, sobald du zurück bist.';
    if (!aiJob) return 'Die KI liest dein Dokument … ' + t + leave;
    var n = aiJob.list.length;
    return n + (n === 1 ? ' Thema' : ' Themen') + ' gefunden – erstelle Karten' + (p ? ': Paket ' + Math.min(p.of, p.done + 1) + ' von ' + p.of : '') + ' … ' + t + leave;
  }

  function aiRunStream(payload) {
    aiBusy = true;
    aiStreamError = null;
    aiSetStatus('busy', aiBusyText());
    clearInterval(aiTimer);
    aiTimer = setInterval(function () { if (aiBusy) aiSetStatus('busy', aiBusyText()); }, 1000);
    aiSyncUI();
    return fetch(aiServerUrl() + '/deck/stream', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    }).then(function (res) {
      var ct = res.headers.get('Content-Type') || '';
      if (!res.ok || ct.indexOf('ndjson') === -1 || !res.body) {
        return res.json().catch(function () { return {}; }).then(function (b) { aiStreamFailed(res.status, b); });
      }
      return aiReadLines(res.body, aiHandleLine).then(aiStreamEnded, aiStreamEnded);
    }).catch(function () { aiStreamEnded(); });
  }

  function aiStop() {
    aiBusy = false;
    clearInterval(aiTimer);
  }

  /** Der Server hat gleich zu Beginn abgelehnt (Code, Limit, abgelaufener Auftrag …). */
  function aiStreamFailed(status, b) {
    aiStop();
    if (b && b.quota) aiQuota = b.quota;
    if (aiJob && (b.error === 'job_expired' || b.error === 'job_mismatch' || b.error === 'job_exhausted')) {
      var have = Object.keys(aiJob.concepts).length;
      if (have) { aiFinishJob(); aiSetStatus('error', aiErrorMessage(status, b) + ' Fertig gewordene Themen stehen in der Vorschau.'); }
      else {
        if (aiJobFiles) { aiFiles = aiJobFiles.slice(); aiRenderFiles(); }
        aiClearJob();
        aiSetStatus('error', aiErrorMessage(status, b) + ' Tippe auf „Karten erstellen“, um neu zu starten.');
      }
    } else {
      aiSetStatus('error', aiErrorMessage(status, b));
    }
    aiSyncUI();
  }

  /** Antwort zu Ende (fertig, Pause oder abgebrochene Verbindung). */
  function aiStreamEnded() {
    aiStop();
    if (!aiJob) {
      aiSetStatus('error', aiStreamError ? aiErrorMessage(0, aiStreamError) : 'Die Verbindung ist abgerissen, bevor die Gliederung fertig war. Bitte nochmal versuchen.');
      if (aiJobFiles && !aiFiles.length) { aiFiles = aiJobFiles.slice(); aiRenderFiles(); }
      aiSyncUI();
      return;
    }
    if (aiStreamError) {
      aiSetStatus('error', aiErrorMessage(0, aiStreamError) + ' Mit „Weitermachen“ geht es weiter.');
      aiSyncUI();
      return;
    }
    if (!aiOpenTodo().length) { aiFinishJob(); return; }
    if (document.visibilityState === 'visible') {
      aiSetStatus('busy', 'Mache weiter …');
      setTimeout(function () { aiResume(); }, 800);
    } else {
      aiSetStatus('busy', 'Pausiert – geht weiter, sobald BrainFeed wieder offen ist.');
    }
    aiSyncUI();
  }

  function aiLoadJobFiles() {
    if (aiJobFiles) return Promise.resolve(aiJobFiles);
    return SafetyDB.get('ai-job-files').then(function (f) { aiJobFiles = Array.isArray(f) ? f : null; return aiJobFiles; }).catch(function () { return null; });
  }

  /** Setzt den Import fort – mit den offenen Themen oder (ids) gezielt mit bestimmten. */
  function aiResume(ids) {
    if (aiBusy || !aiJob) return;
    aiLoadJobFiles().then(function (files) {
      if (!files || !files.length) {
        if (Object.keys(aiJob.concepts).length) aiFinishJob();
        else { aiClearJob(); aiSetStatus('error', 'Die Dateien des unterbrochenen Imports sind nicht mehr da – bitte neu starten.'); aiSyncUI(); }
        return;
      }
      var todo = ids ? aiJob.list.filter(function (e) { return ids[e.id]; }) : aiOpenTodo();
      if (!todo.length) { aiFinishJob(); return; }
      if (!aiStartedAt) aiStartedAt = Date.now();
      aiJob.resumes = (aiJob.resumes || 0) + 1;
      aiJob.ready = false;
      aiResult = null;
      aiSaveJob();
      aiRunStream(aiBuildPayload(files, { jobId: aiJob.jobId, todo: todo }));
    });
  }

  /** Neuer Import mit den gewählten Dateien. */
  function aiGenerate() {
    if (aiBusy) return;
    if (!aiServerUrl()) { aiSetStatus('error', 'Bitte zuerst die Server-Adresse eintragen.'); return; }
    if (!settings.aiCode) { aiSetStatus('error', 'Bitte zuerst deinen Einladungscode eingeben.'); aiCodeInputEl.focus(); return; }
    if (!settings.aiConsent) { aiSetStatus('error', 'Bitte erst den Datenschutz-Hinweis bestätigen (Häkchen).'); return; }
    if (!aiFiles.length) { aiSetStatus('error', 'Erst ein Foto aufnehmen oder eine Datei wählen.'); return; }
    var files = aiFiles.slice();
    aiClearJob().then(function () {
      aiJobFiles = files;
      // Dateien bleiben bis zum Abschluss auf dem Gerät – damit ein unterbrochener Import weiterlaufen kann
      SafetyDB.set('ai-job-files', files).catch(function () {});
      aiResult = null;
      aiProgress = null;
      aiStartedAt = Date.now();
      aiFiles = [];
      aiRenderFiles();
      aiRunStream(aiBuildPayload(files));
    });
  }

  /** Alles beisammen: Themen reparieren, prüfen und die Vorschau zeigen. */
  function aiFinishJob() {
    if (!aiJob) return;
    aiStop();
    var concepts = [], missingDropped = [];
    aiJob.list.forEach(function (e) {
      var c = aiJob.concepts[e.id];
      if (c) concepts.push(c);
      else missingDropped.push({ id: e.id, title: e.title, reason: aiJob.attempted[e.id] ? 'KI hat es nicht geliefert' : 'nicht fertig geworden' });
    });
    var prep = aiPrepareDeck({ title: aiJob.title, conceptList: aiJob.list, concepts: concepts });
    aiJob.ready = true;
    aiSaveJob();
    if (!prep.parsed) {
      aiResult = null;
      aiSetStatus('error', 'Die KI hat keine brauchbaren Karten geliefert – mit „Weitermachen“ kannst du es nochmal versuchen.');
      aiJob.ready = false;
      aiJob.attempted = {};
      aiJob.concepts = {};
      aiSaveJob();
      aiSyncUI();
      return;
    }
    aiResult = { parsed: prep.parsed, dropped: missingDropped.concat(prep.dropped), repaired: prep.repaired };
    aiShowPreview();
    aiSetStatus('ok', 'Fertig' + (aiStartedAt ? ' nach ' + aiElapsed() : '') + ' – wähle aus, was ins Deck soll.');
    aiSyncUI();
  }

  /** Weggelassene Themen gezielt nochmal anfragen (ohne erneute Abrechnung). */
  function aiRetryDropped() {
    if (!aiResult || !aiJob) return;
    var ids = {};
    (aiResult.dropped || []).forEach(function (d) {
      if (d && d.id) { ids[d.id] = true; delete aiJob.concepts[d.id]; delete aiJob.attempted[d.id]; delete aiJob.missing[d.id]; }
    });
    if (!Object.keys(ids).length) return;
    aiStartedAt = Date.now();
    aiResume(ids);
  }

  /** Beim Start bzw. Zurückkommen: unterbrochenen oder fertigen Import wieder aufnehmen. */
  function aiRestoreJob() {
    return SafetyDB.get('ai-job').then(function (job) {
      if (!job || !job.jobId || !Array.isArray(job.list)) return;
      aiJob = job;
      if (job.ready) {
        aiFinishJob();
        showToast('Dein KI-Deck ist fertig – unter + → Stoff laden');
      } else if (aiServerUrl() && settings.aiCode) {
        showToast('Der KI-Import wird fortgesetzt');
        aiResume();
      }
      aiSyncUI();
    }).catch(function () {});
  }

  function aiAccept() {
    if (!aiResult) return;
    var chosen = aiCheckedConcepts();
    if (!chosen.length) { showToast('Mindestens ein Thema auswählen'); return; }
    var ids = {};
    chosen.forEach(function (c) { ids[c.id] = true; });
    var p = aiResult.parsed;
    var deck = Object.assign({}, p, {
      concepts: chosen,
      conceptList: (p.conceptList || []).filter(function (e) { return ids[e.id]; })
    });
    var target = aiTargetSelectEl.value;
    var isNew = target === '__NEW__';
    var col = isNew && aiCollectionSelectEl.value && findCollection(store, aiCollectionSelectEl.value) ? aiCollectionSelectEl.value : null;
    var res = importDeckIntoStore(store, deck, {
      titleOverride: isNew ? aiTitleInputEl.value.trim() : '',
      appendToDeckId: isNew ? null : target,
      collectionId: col,
      activate: true
    });
    saveStore(store, STORE_KEY);
    feedDirty = true;
    aiResult = null;
    aiClearJob();
    aiSetStatus('', '');
    aiSyncUI();
    closeModal();
    var n = res.addedConcepts.length;
    showToast(res.appended
      ? (n + (n === 1 ? ' Thema' : ' Themen') + ' an „' + res.deck.title + '“ angehängt')
      : ('Deck „' + res.deck.title + '“ mit ' + n + (n === 1 ? ' Thema' : ' Themen') + ' im Feed'));
  }

  aiCodeInputEl.value = settings.aiCode;
  aiServerInputEl.value = settings.aiServer;
  aiConsentInputEl.checked = settings.aiConsent;
  aiCodeInputEl.addEventListener('change', function () {
    settings.aiCode = aiCodeInputEl.value.trim().toUpperCase();
    aiCodeInputEl.value = settings.aiCode;
    saveSettings();
    aiRefreshQuota();
    // v12-7: neuer Code → Erinnerungen gleich wieder anmelden
    if (settings.pushOn) pushSync(false).then(function (ok) { if (ok) pushSetHint('An – BrainFeed erinnert dich um ' + pushHourLabel(settings.pushHour) + ', wenn etwas ansteht.', 'ok'); });
  });
  aiServerInputEl.addEventListener('change', function () {
    settings.aiServer = aiServerInputEl.value.trim().replace(/\/+$/, '');
    aiServerInputEl.value = settings.aiServer;
    saveSettings();
    aiRefreshQuota();
  });
  aiConsentInputEl.addEventListener('change', function () {
    settings.aiConsent = aiConsentInputEl.checked;
    saveSettings();
  });
  aiCameraBtn.addEventListener('click', function () { aiCameraInputEl.value = ''; aiCameraInputEl.click(); });
  aiPickBtn.addEventListener('click', function () { aiPickInputEl.value = ''; aiPickInputEl.click(); });
  aiCameraInputEl.addEventListener('change', function () { aiAddFiles(aiCameraInputEl.files); });
  aiPickInputEl.addEventListener('change', function () { aiAddFiles(aiPickInputEl.files); });
  aiFileListEl.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-ai-remove]');
    if (!btn || aiBusy) return;
    aiFiles.splice(Number(btn.dataset.aiRemove), 1);
    aiRenderFiles();
  });
  aiGenerateBtn.addEventListener('click', aiGenerate);
  aiPreviewListEl.addEventListener('change', aiUpdatePreviewStats);
  aiTargetSelectEl.addEventListener('change', aiSyncTarget);
  aiDiscardBtn.addEventListener('click', function () { aiResult = null; aiClearJob(); aiSetStatus('', ''); aiSyncUI(); });
  aiResumeBtn.addEventListener('click', function () { aiStartedAt = Date.now(); aiResume(); });
  aiRetryBtn.addEventListener('click', aiRetryDropped);
  Array.prototype.forEach.call(document.querySelectorAll('[data-ai-detail]'), function (b) {
    b.addEventListener('click', function () {
      if (aiBusy) return;
      settings.aiDetail = b.dataset.aiDetail === 'detailed' ? 'detailed' : 'compact';
      saveSettings();
      aiSyncUI();
    });
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && aiJob && !aiJob.ready && !aiBusy && !aiStreamError) aiResume();
  });
  setTimeout(aiRestoreJob, 1500);
  aiAcceptBtn.addEventListener('click', aiAccept);
  aiSyncUI();

  // A: Neue Karte aus dem Deck-Panel – Ziel ist das gewählte Deck bzw. „Eigene Karten“
  var addCardBtn = document.getElementById('addCardBtn');
  addCardBtn.addEventListener('click', function () {
    var preset = defaultOwnDeckId();
    if (!focusCollectionId && store.activeDeckId && /^Eigene Karten/.test((getActiveDeck() || {}).title || '')) preset = store.activeDeckId;
    closeModal();
    openEditor({ mode: 'card-new', deckId: preset, card: null });
  });

  addCollectionBtn.addEventListener('click', function () {
    var col = createCollection(store, '');
    saveStore(store, STORE_KEY);
    focusCollectionId = col.id;
    refreshDeckPanel();
    var inp = document.getElementById('collectionTitleInput');
    if (inp) { inp.focus(); inp.select(); }
    showToast('Sammlung angelegt – gib ihr einen Namen');
  });

  deckPillBtn.addEventListener('click', function () { openModal('decks'); });
  openStoffBtn.addEventListener('click', function () { openModal('decks'); });
  closeModalBtn.addEventListener('click', closeModal);
  modalOverlayEl.addEventListener('click', function (e) { if (e.target === modalOverlayEl) closeModal(); });
  document.querySelectorAll('.modal-tab-btn').forEach(function (btn) {
    btn.addEventListener('click', function () { setModalTab(btn.dataset.modalTab); });
  });
  addDemoBtn.addEventListener('click', function () {
    importDeckIntoStore(store, createDemoDeckSource(), { activate: true });
    saveStore(store, STORE_KEY);
    feedDirty = true;
    renderDecksList();
    renderDeckDetail();
    renderInspector();
    showToast('Neues Demo-Deck angelegt und im Feed');
  });
  goToImportBtn.addEventListener('click', function () { setModalTab('import'); });
  inspectorToggleBtn.addEventListener('click', function () {
    inspectorExpanded = !inspectorExpanded;
    inspectorListEl.classList.toggle('is-collapsed', !inspectorExpanded);
  });

  // =========================================================================
  // 14. ISOLATED SELF-TEST SUITES (A1–A5, B1–B9, C1–C4)
  // =========================================================================
  function renderTestResult(el, title, checks) {
    var passed = checks.filter(function (c) { return c.ok; }).length;
    var allOk = passed === checks.length;
    el.classList.add('is-visible');
    el.innerHTML =
      '<div class="test-summary">' +
        '<span class="' + (allOk ? 'test-badge-ok' : 'test-badge-fail') + '">' + escapeHtml(title + (allOk ? ' bestanden' : ' fehlgeschlagen')) + '</span>' +
        '<span style="color:var(--text-dim);">' + passed + '/' + checks.length + '</span>' +
      '</div>' +
      checks.map(function (c) {
        return (
          '<div class="test-item">' +
            '<span class="' + (c.ok ? 'test-badge-ok' : 'test-badge-fail') + '">' + (c.ok ? '✓' : '✕') + '</span>' +
            '<span style="color:' + (c.ok ? 'rgba(248,250,252,0.88)' : '#fecdd3') + ';">' + escapeHtml(c.label) + '</span>' +
          '</div>'
        );
      }).join('');
  }

  function runA1Tests() {
    var checks = [];
    try {
      var ts = createEmptyStore();
      var src = { title: 'Identisch', concepts: [{ id: 'c1', title: 'K1', slides: [{ id: 's1', type: 'info', text: 'Fakt' }] }] };
      var impA = importDeckIntoStore(ts, src, { titleOverride: 'Deck A', activate: true });
      var impB = importDeckIntoStore(ts, src, { titleOverride: 'Deck B', activate: false });
      var cA = impA.deck.concepts[0], sA = cA.slides[0];
      var cB = impB.deck.concepts[0], sB = cB.slides[0];

      checks.push({ ok: impA.deck.id !== impB.deck.id && cA.id !== cB.id && sA.id !== sB.id, label: '1. UUID-Isolation bei identischen Quell-IDs (c1/s1)' });
      ensureConceptState(ts, cA.id).huh = true;
      ensureConceptState(ts, cA.id).saved = true;
      checks.push({ ok: ts.conceptStates[cA.id].huh && !ensureConceptState(ts, cB.id).huh && !ensureConceptState(ts, cB.id).saved, label: '2. Getrennte huh & saved States zwischen Decks' });
      ts.userComments[sA.id] = [{ id: generateUUID(), author: '@du', text: 'Nur A', createdAt: Date.now() }];
      checks.push({ ok: Boolean(ts.userComments[sA.id]) && !ts.userComments[sB.id], label: '3. Getrennte userComments zwischen Decks' });
      checks.push({ ok: ts.decks.length === 2, label: '4. Multi-Deck-Import überschreibt bestehende Decks nicht' });
      saveStore(ts, TEST_TMP_KEY);
      var re = loadStore(TEST_TMP_KEY);
      checks.push({ ok: Boolean(re) && re.decks.length === 2 && re.conceptStates[cA.id].huh && !re.conceptStates[cB.id].huh, label: '5. localStorage-Roundtrip erhält Decks, States & Notizen' });

      // 6. Legacy-Migration (isolated mock storage)
      var mockMap = {};
      var mockStg = {
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(mockMap, k) ? mockMap[k] : null; },
        setItem: function (k, v) { mockMap[k] = String(v); },
        removeItem: function (k) { delete mockMap[k]; }
      };
      mockStg.setItem('brainfeed_deck', JSON.stringify([{ id: 'old_s1', type: 'info', text: 'Alt-Slide' }]));
      mockStg.setItem('brainfeed_huh', JSON.stringify(['old_s1']));
      mockStg.setItem('brainfeed_saved', JSON.stringify({ old_s1: true }));
      mockStg.setItem('brainfeed_comments', JSON.stringify({ old_s1: [{ author: '@du', text: 'Alte Notiz' }] }));
      var mig = migrateLegacyStorage(mockStg);
      var migSlide = mig.migrated && mig.store.decks[0].concepts[0].slides[0];
      var migState = migSlide && mig.store.conceptStates[migSlide.conceptId];
      var migNotes = migSlide && mig.store.userComments[migSlide.id];
      var migOk = Boolean(mig.migrated && migSlide && migSlide.id !== 'old_s1' && migState.huh && migState.saved && migNotes && migNotes[0].text === 'Alte Notiz' && mockMap[STORE_KEY]);
      checks.push({ ok: migOk, label: '6. Legacy-Migration (brainfeed_deck/huh/saved/comments) in v2 mit frischen UUIDs' });

      mockStg.setItem(LEGACY_V3_KEY, JSON.stringify({ deck: [{ id: 'd1', type: 'info', text: 'Alt' }], huhIds: { d1: true }, savedIds: {}, userComments: { d1: [{ author: '@du', text: 'Notiz v3' }] } }));
      var v3 = createEmptyStore();
      var v3Deck = importLegacyV3(v3, mockStg, true);
      var v3Slide = v3Deck && v3Deck.concepts[0].slides[0];
      var v3Again = importLegacyV3(v3, mockStg, true);
      checks.push({ ok: Boolean(v3Slide && v3.conceptStates[v3Slide.conceptId].huh && v3.userComments[v3Slide.id][0].text === 'Notiz v3' && v3Again === null && v3.decks.length === 1), label: '7. Übernahme von brainfeed_v3_state, genau einmal' });
    } catch (err) {
      checks.push({ ok: false, label: 'Fehler: ' + err.message });
    } finally {
      SafeStorage.removeItem(TEST_TMP_KEY);
    }
    renderTestResult(resA1El, 'A1-Test', checks);
  }

  function runA2Tests() {
    var checks = [], T0 = Date.UTC(2026, 10, 30, 10, 0, 0), H = 3600000;
    try {
      var s0 = normalizeConceptState('c1', null);
      var r1c = applyAttempt(s0, { type: 'swipe', result: 'correct' }, T0, 's1');
      checks.push({ ok: r1c.stage === 1 && r1c.dueAt === T0 + DAY_MS, label: '1. Stufe 0 → 1 bei correct (+1 Tag)' });
      var r1w = applyAttempt(s0, { type: 'swipe', result: 'wrong' }, T0, 's1');
      var r1u = applyAttempt(s0, { type: 'swipe', result: 'unknown' }, T0, 's1');
      checks.push({ ok: r1w.stage === 1 && r1u.stage === 1, label: '2. Stufe 0 → 1 bei wrong & unknown (+1 Tag)' });
      var rSame = applyAttempt(r1c, { type: 'swipe', result: 'correct' }, T0 + 25 * H, 's1');
      checks.push({ ok: rSame.stage === 1, label: '3. Sitzungsschutz: gleiche Sitzung hebt Stufe nicht an' });
      var rEarly = applyAttempt(r1c, { type: 'swipe', result: 'correct' }, T0 + 23 * H, 's2');
      checks.push({ ok: rEarly.stage === 1, label: '4. Stufe 1 → 2 blockiert bei < 1 Tag' });
      var t1 = T0 + 24 * H;
      var r2 = applyAttempt(r1c, { type: 'swipe', result: 'correct' }, t1, 's2');
      checks.push({ ok: r2.stage === 2 && r2.dueAt === t1 + 3 * DAY_MS, label: '5. Stufe 1 → 2 nach >= 1 Tag & neuer Sitzung (+3 Tage)' });
      var t3 = t1 + 48 * H;
      var r2non = applyAttempt(r2, { type: 'swipe', result: 'correct' }, t3, 's3');
      checks.push({ ok: r2non.stage === 2 && r2non.dueAt === t3 + 3 * DAY_MS, label: '6. Non-recall auf Stufe 2 bleibt Stufe 2 (+3 Tage)' });
      var r2early = applyAttempt(r2, { type: 'recall', result: 'correct' }, t1 + 47 * H, 's4');
      checks.push({ ok: r2early.stage === 2, label: '7. Stufe 2 → 3 blockiert bei < 2 Tagen trotz recall' });
      var r3 = applyAttempt(r2, { type: 'recall', result: 'correct' }, t3, 's5');
      checks.push({ ok: r3.stage === 3 && r3.dueAt === t3 + 7 * DAY_MS, label: '8. Stufe 2 → 3 mit recall ab 2 Tagen (+7 Tage)' });
      var t10 = t3 + 7 * DAY_MS;
      var r3hold = applyAttempt(r3, { type: 'recall', result: 'correct' }, t10, 's6');
      var rDrop = applyAttempt(r3hold, { type: 'swipe', result: 'wrong' }, t10 + DAY_MS, 's7');
      checks.push({ ok: r3hold.stage === 3 && r3hold.dueAt === t10 + 7 * DAY_MS && rDrop.stage === 1, label: '9. Stufe 3 bleibt 3 (+7d); wrong/unknown setzt auf Stufe 1' });

      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, createDemoDeckSource(), { activate: true });
      recordAttemptInStore(ts, { conceptId: imp.deck.concepts[0].id, slideId: imp.deck.concepts[0].slides[0].id, type: 'swipe', result: 'correct', now: T0, sessionId: 'p1' });
      saveStore(ts, TEST_TMP_KEY);
      var re = loadStore(TEST_TMP_KEY);
      checks.push({ ok: Boolean(re) && re.conceptStates[imp.deck.concepts[0].id].stage === 1 && re.attempts.length === 1, label: '10. Persistenz-Roundtrip für ConceptState & Attempts' });

      // 11. Stage 3 Cooldown (< 1 day with new sessionId does NOT extend dueAt)
      var r3Cool = applyAttempt(r3, { type: 'recall', result: 'correct' }, t3 + 2 * H, 's_tab_switch');
      checks.push({ ok: r3Cool.stage === 3 && r3Cool.dueAt === r3.dueAt, label: '11. Stufe-3-Cooldown: < 1 Tag verlängert dueAt trotz neuer Sitzung nicht' });
    } catch (err) {
      checks.push({ ok: false, label: 'Fehler: ' + err.message });
    } finally {
      SafeStorage.removeItem(TEST_TMP_KEY);
    }
    renderTestResult(resA2El, 'A2-Test', checks);
  }

  function runA3Tests() {
    var checks = [];
    try {
      var vList = ImportValidator.validateConceptList(STEP1_EXAMPLE);
      checks.push({ ok: vList.ok && vList.concepts.length === 2, label: '1. Konzeptliste aus Schritt 1 wird sauber geparst' });
      var noRef = ImportValidator.validateConceptList(JSON.stringify([{ id: 'c1', title: 'Ohne Quelle' }]));
      checks.push({ ok: !noRef.ok, label: '2. Konzeptliste ohne Skriptstelle (sourceRef) wird abgelehnt' });
      var vCov = ImportValidator.validateSlideImport(STEP2_EXAMPLE, { expectedConcepts: [{ id: 'c1', title: 'A' }, { id: 'c99', title: 'Fehlend' }] });
      checks.push({ ok: !vCov.ok, label: '3. Fehlendes Konzept aus Schritt 1 wird abgelehnt' });
      var tooFew = JSON.parse(STEP2_EXAMPLE);
      tooFew.concepts[0].slides = tooFew.concepts[0].slides.slice(0, 2);
      checks.push({ ok: !ImportValidator.validateSlideImport(JSON.stringify(tooFew)).ok, label: '4. Konzept mit < 3 Varianten wird abgelehnt' });
      var noInfo = JSON.parse(STEP2_EXAMPLE);
      noInfo.concepts[0].slides[0] = { id: 'x_info', type: 'swipe', text: 'Kein Info', is_bullshit: false, fix: 'ok' };
      checks.push({ ok: !ImportValidator.validateSlideImport(JSON.stringify(noInfo)).ok, label: '5. Konzept ohne Erklärungs-Slide (info) wird abgelehnt' });
      var noRecog = JSON.parse(STEP2_EXAMPLE);
      noRecog.concepts[0].slides[1] = { id: 'x_recog', type: 'info', text: 'Zweite Info' };
      checks.push({ ok: !ImportValidator.validateSlideImport(JSON.stringify(noRecog)).ok, label: '6. Konzept ohne Wiedererkennen-Slide wird abgelehnt' });
      var noRec = JSON.parse(STEP2_EXAMPLE);
      noRec.concepts[0].slides[2] = { id: 'x1', type: 'swipe', text: 'T', is_bullshit: false, fix: 'ok' };
      checks.push({ ok: !ImportValidator.validateSlideImport(JSON.stringify(noRec)).ok, label: '7. Fehlendes recall-Slide wird abgelehnt' });
      var dup = JSON.parse(STEP2_EXAMPLE);
      dup.concepts[1].slides[0].id = 'vr1';
      checks.push({ ok: !ImportValidator.validateSlideImport(JSON.stringify(dup)).ok, label: '8. Doppelte IDs werden abgelehnt' });
      var badIdx = JSON.parse(STEP2_EXAMPLE);
      badIdx.concepts[1].slides[1].correct_index = 5;
      checks.push({ ok: !ImportValidator.validateSlideImport(JSON.stringify(badIdx)).ok, label: '9. Ungültiger correct_index wird abgelehnt' });
      var badWord = JSON.parse(STEP2_EXAMPLE);
      badWord.concepts[0].slides[1].wrong_phrase = 'FehltImSatz';
      checks.push({ ok: !ImportValidator.validateSlideImport(JSON.stringify(badWord)).ok, label: '10. Fehlendes wrong_word im Text wird abgelehnt' });
      var flatArr = ImportValidator.validateSlideImport(JSON.stringify([{ id: 'f1', type: 'info', text: 'Bypass' }]));
      checks.push({ ok: !flatArr.ok, label: '11. Flaches Array ohne concepts-Struktur wird abgelehnt (kein Bypass)' });
      var ts = createEmptyStore();
      var base = importDeckIntoStore(ts, ImportValidator.validateSlideImport(STEP2_EXAMPLE).parsed, { activate: true });
      var more = JSON.parse(STEP2_EXAMPLE);
      more.concepts.forEach(function (c, i) { c.id = 'neu' + i; c.slides.forEach(function (s, j) { s.id = 'neu' + i + '_' + j; }); });
      var app = importDeckIntoStore(ts, ImportValidator.validateSlideImport(JSON.stringify(more)).parsed, { appendToDeckId: base.deck.id, activate: true });
      // v9: dieselben Konzepte nochmal anhängen legt nichts doppelt an
      var again = importDeckIntoStore(ts, ImportValidator.validateSlideImport(STEP2_EXAMPLE).parsed, { appendToDeckId: base.deck.id, activate: true });
      checks.push({ ok: app.appended && again.skipped.length === 2 && base.deck.concepts.length === 4, label: '12. Anhängen an bestehendes Deck funktioniert sauber (ohne Doppelungen)' });
    } catch (err) {
      checks.push({ ok: false, label: 'Fehler: ' + err.message });
    }
    renderTestResult(resA3El, 'A3-Test', checks);
  }

  function runA4Tests() {
    var checks = [];
    try {
      var ts = createEmptyStore();
      var src = {
        title: 'A4',
        concepts: [{
          id: 'c1', title: 'K1', slides: [{
            id: 'r1', type: 'recall', prompt: 'Frage?', answer: 'GEHEIM_A4', keypoints: ['KP_1_A4', 'KP_2_A4'],
            comments: [{ author: '@alltag', text: 'SPOILER' }]
          }]
        }]
      };
      var imp = importDeckIntoStore(ts, src, { activate: true });
      var sl = imp.deck.concepts[0].slides[0];
      var item = { slide: sl, conceptTitle: 'K1', isRetry: false, resolved: false, recallPhase: 'prompt', isCorrect: null };
      var el = createSlideElement(item);

      checks.push({ ok: (el.textContent || '').indexOf('GEHEIM_A4') === -1 && (el.textContent || '').indexOf('KP_1_A4') === -1, label: '1. Prompt-Phase hat weder Antwort noch Keypoints im DOM' });
      checks.push({ ok: isCommentsLockedForItem(item) === true && isGateLockedForItem(item) === true, label: '2. Kommentare & Weiterswipen sind in Phase "prompt" gesperrt' });
      revealRecallItem(item, el);
      checks.push({ ok: (el.textContent || '').indexOf('GEHEIM_A4') !== -1 && (el.textContent || '').indexOf('KP_1_A4') !== -1 && !isCommentsLockedForItem(item), label: '3. Aufdecken rendert Antwort & Keypoints und entsperrt Kommentare' });
      checks.push({ ok: isGateLockedForItem(item) === true, label: '4. Weiterswipen bleibt bis zur Bewertung gesperrt' });
      item.recallPhase = 'rated';
      item.resolved = true;
      var rec = recordAttemptInStore(ts, { conceptId: sl.conceptId, slideId: sl.id, type: 'recall', result: 'correct', now: Date.now(), sessionId: 'a4s1' });
      checks.push({ ok: !isGateLockedForItem(item) && rec.attempt.type === 'recall' && rec.attempt.result === 'correct', label: '5. Bewertung loggt recall-Attempt & entsperrt Weiterswipen' });
      var sel = new FeedSelector(imp.deck, ts);
      sel.servedCount = 1;
      sel.scheduleRetry(sl.conceptId, sl.id);
      checks.push({ ok: sel.sessionRetries.length === 1 && sel.sessionRetries[0].eligibleAtStep === 5, label: '6. "Nicht gewusst" plant A5-Wiederholung nach 3 anderen Slides' });
    } catch (err) {
      checks.push({ ok: false, label: 'Fehler: ' + err.message });
    }
    renderTestResult(resA4El, 'A4-Test', checks);
  }

  function makeSyntheticDeck(numConcepts) {
    var concepts = [];
    for (var i = 1; i <= numConcepts; i++) {
      concepts.push({
        id: 'c' + i,
        title: 'Konzept ' + i,
        slides: [
          { id: 'c' + i + '_s1', type: 'swipe', text: 'Aussage ' + i, is_bullshit: false, fix: 'OK' },
          { id: 'c' + i + '_s2', type: 'tap_choice', text: 'Frage ' + i, options: ['A', 'B', 'C', 'D'], correct_index: 2, fix: 'C' },
          { id: 'c' + i + '_s3', type: 'recall', prompt: 'Recall ' + i, answer: 'Antwort ' + i, keypoints: ['KP ' + i] }
        ]
      });
    }
    return { title: 'A5 Test Deck', concepts: concepts };
  }

  function runA5Tests() {
    var checks = [];
    var T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
    try {
      // 1. Wrong answer retries earliest after 3 other slides (not at steps 1-3, fires at step 4)
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(5), { activate: true });
        var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var p1 = sel.next();
        recordAttemptInStore(ts, { conceptId: p1.conceptId, slideId: p1.slide.id, type: p1.slide.type, result: 'wrong', now: T0, sessionId: 'a5_1' });
        sel.scheduleRetry(p1.conceptId, p1.slide.id);
        var p2 = sel.next(), p3 = sel.next(), p4 = sel.next(), p5 = sel.next();
        var ok = p2.conceptId !== p1.conceptId && p3.conceptId !== p1.conceptId && p4.conceptId !== p1.conceptId &&
                 p5.conceptId === p1.conceptId && p5.isRetry === true;
        checks.push({ ok: ok, label: '1. Falsche Antwort kommt frühestens nach 3 anderen Slides (Step 5)' });
      })();

      // 2. Hä? mark triggers retry earliest after 3 other slides
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(5), { activate: true });
        var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var p1 = sel.next();
        ensureConceptState(ts, p1.conceptId).huh = true;
        sel.scheduleRetry(p1.conceptId, p1.slide.id);
        var p2 = sel.next(), p3 = sel.next(), p4 = sel.next(), p5 = sel.next();
        var ok = p2.conceptId !== p1.conceptId && p3.conceptId !== p1.conceptId && p4.conceptId !== p1.conceptId &&
                 p5.conceptId === p1.conceptId && p5.isRetry === true;
        checks.push({ ok: ok, label: '2. „Hä?“-Markierung plant Wiederholung frühestens nach 3 anderen Slides' });
      })();

      // 3. Due concepts strictly prioritized by lowest stage first, then longest overdue first
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(4), { activate: true });
        var cs = imp.deck.concepts;
        // c0: stage 2, very overdue (-10d); c1: stage 1, overdue (-2d); c2: stage 1, overdue (-5d); c3: stage 3, overdue (-20d)
        ts.conceptStates[cs[0].id] = normalizeConceptState(cs[0].id, { stage: 2, dueAt: T0 - 10 * DAY_MS });
        ts.conceptStates[cs[1].id] = normalizeConceptState(cs[1].id, { stage: 1, dueAt: T0 - 2 * DAY_MS });
        ts.conceptStates[cs[2].id] = normalizeConceptState(cs[2].id, { stage: 1, dueAt: T0 - 5 * DAY_MS });
        ts.conceptStates[cs[3].id] = normalizeConceptState(cs[3].id, { stage: 3, dueAt: T0 - 20 * DAY_MS });

        var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var o1 = sel.next();
        ts.conceptStates[o1.conceptId].dueAt = T0 + DAY_MS;
        var o2 = sel.next();
        ts.conceptStates[o2.conceptId].dueAt = T0 + DAY_MS;
        var o3 = sel.next();
        ts.conceptStates[o3.conceptId].dueAt = T0 + DAY_MS;
        var o4 = sel.next();
        var ok = o1.conceptId === cs[2].id && o2.conceptId === cs[1].id && o3.conceptId === cs[0].id && o4.conceptId === cs[3].id;
        checks.push({ ok: ok, label: '3. Fällige Konzepte: niedrigste Stufe zuerst, dann längste Überfälligkeit' });
      })();

      // 4. New concepts rate-limited to at most every 3rd slide when due material exists
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(6), { activate: true });
        var cs = imp.deck.concepts;
        // 4 due (c0..c3), 2 new (c4..c5)
        for (var i = 0; i < 4; i++) {
          ts.conceptStates[cs[i].id] = normalizeConceptState(cs[i].id, { stage: 1, dueAt: T0 - (4 - i) * DAY_MS });
        }
        var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var cats = [];
        for (var k = 0; k < 6; k++) {
          var p = sel.next();
          cats.push(p.sourceCategory);
          ts.conceptStates[p.conceptId].stage = 2;
          ts.conceptStates[p.conceptId].dueAt = T0 + 3 * DAY_MS;
        }
        // Expect: due, due, new, due, due, new
        var ok = cats[0] === 'due' && cats[1] === 'due' && cats[2] === 'new' && cats[3] === 'due' && cats[4] === 'due' && cats[5] === 'new';
        checks.push({ ok: ok, label: '4. Neue Konzepte bei fälligem Stoff höchstens jede 3. Slide' });
      })();

      // 5. Never serves the same concept twice in a row
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(3), { activate: true });
        var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var prev = null, noRepeat = true;
        for (var i = 0; i < 8; i++) {
          var p = sel.next();
          if (p.done) break;
          if (p.conceptId === prev) { noRepeat = false; break; }
          prev = p.conceptId;
        }
        checks.push({ ok: noRepeat, label: '5. Nie dasselbe Konzept zweimal direkt hintereinander' });
      })();

      // 6. Picks least-recently-seen slide variant (unseen first, then oldest timestamp)
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true });
        var c0 = imp.deck.concepts[0];
        ts.slideSeenAt[c0.slides[0].id] = T0 - 1000;
        ts.slideSeenAt[c0.slides[1].id] = T0 - 5000;
        // c0.slides[2] is unseen (0). c0 ist fällig – bei neuen Konzepten gilt zuerst B1 (Schätzfrage).
        ts.conceptStates[c0.id] = normalizeConceptState(c0.id, { stage: 1, dueAt: T0 - DAY_MS, lastProgressAt: T0 - 2 * DAY_MS });
        var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var pick1 = sel.next();
        var other = sel.next(); // c1
        // Now all 3 slides of c0 have timestamps; slides[1] has oldest (T0 - 5000)
        var pick2 = sel.next();
        var ok = pick1.slide.id === c0.slides[2].id && pick2.slide.id === c0.slides[1].id;
        checks.push({ ok: ok, label: '6. Wählt am längsten nicht gesehene Variante (ungesehen → ältester Zeitstempel)' });
      })();

      // 7. tap_choice options shuffled without mutating original slide & displayCorrectIndex matches
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(1), { activate: true });
        var origSlide = imp.deck.concepts[0].slides[1];
        var origOrder = origSlide.options.slice();
        var trueAnswer = origSlide.options[origSlide.correct_index];
        ts.slideSeenAt[imp.deck.concepts[0].slides[0].id] = T0 - 100;
        ts.slideSeenAt[imp.deck.concepts[0].slides[2].id] = T0 - 100;
        // Deterministic rng that reverses order
        var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; }, rngFn: function () { return 0; } });
        var p = sel.next();
        var unchangedOrig = JSON.stringify(origSlide.options) === JSON.stringify(origOrder);
        var changedDisplay = JSON.stringify(p.displayOptions) !== JSON.stringify(origOrder);
        var correctMatches = p.displayOptions[p.displayCorrectIndex] === trueAnswer;
        checks.push({ ok: unchangedOrig && changedDisplay && correctMatches, label: '7. tap_choice-Optionen gemischt ohne Original zu mutieren; Index stimmt' });
      })();

      // 8. Insufficient spacing (<3 slides left) defers retry to next session & surfaces immediately next session
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true });
        var sel1 = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var p1 = sel1.next();
        recordAttemptInStore(ts, { conceptId: p1.conceptId, slideId: p1.slide.id, type: p1.slide.type, result: 'wrong', now: T0, sessionId: 'def1' });
        sel1.scheduleRetry(p1.conceptId, p1.slide.id);
        var p2 = sel1.next();
        recordAttemptInStore(ts, { conceptId: p2.conceptId, slideId: p2.slide.id, type: p2.slide.type, result: 'correct', now: T0, sessionId: 'def1' });
        var p3 = sel1.next(); // Only 1 other slide was served; cannot satisfy 3-slide gap -> defer!
        var deferredOk = p3.done === true && p3.deferredCount === 1 && ts.conceptStates[p1.conceptId].pendingNextSession === true;

        // Next session immediately picks deferred concept
        var sel2 = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0 + 60000; } });
        var nextSessPick = sel2.next();
        var ok = deferredOk && !nextSessPick.done && nextSessPick.conceptId === p1.conceptId;
        checks.push({ ok: ok, label: '8. Zu kleiner Abstand verschiebt Wiederholung in nächste Sitzung & holt sie dort sofort' });
      })();

      // 9. Combined mixed-deck simulation (due + new + wrong answers) passes all invariants
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(6), { activate: true });
        var cs = imp.deck.concepts;
        ts.conceptStates[cs[0].id] = normalizeConceptState(cs[0].id, { stage: 1, dueAt: T0 - 4 * DAY_MS });
        ts.conceptStates[cs[1].id] = normalizeConceptState(cs[1].id, { stage: 2, dueAt: T0 - 2 * DAY_MS });
        var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var prev = null, noBackToBack = true, retriedProperly = false, wrongConcept = null, stepsSinceWrong = 0;

        for (var step = 1; step <= 10; step++) {
          var p = sel.next();
          if (p.done) break;
          if (p.conceptId === prev) noBackToBack = false;
          prev = p.conceptId;
          if (wrongConcept) {
            if (p.conceptId === wrongConcept) {
              retriedProperly = (stepsSinceWrong >= 3 && p.isRetry === true);
              wrongConcept = null;
            } else {
              stepsSinceWrong++;
            }
          }
          if (step === 1) {
            wrongConcept = p.conceptId;
            stepsSinceWrong = 0;
            recordAttemptInStore(ts, { conceptId: p.conceptId, slideId: p.slide.id, type: p.slide.type, result: 'wrong', now: T0, sessionId: 'mix1' });
            sel.scheduleRetry(p.conceptId, p.slide.id);
          } else {
            recordAttemptInStore(ts, { conceptId: p.conceptId, slideId: p.slide.id, type: p.slide.type, result: 'correct', now: T0, sessionId: 'mix1' });
          }
        }
        checks.push({ ok: noBackToBack && retriedProperly, label: '9. Kombi-Simulation (fällig + neu + falsch) erfüllt alle A5-Invarianten' });
      })();

      // 10. Deferred retry (pendingNextSession) finishes cleanly in Session 2 without infinite loop
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true });
        var sel1 = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var p1 = sel1.next();
        recordAttemptInStore(ts, { conceptId: p1.conceptId, slideId: p1.slide.id, type: p1.slide.type, result: 'wrong', now: T0, sessionId: 'loop1' });
        var dueAfterWrong = ts.conceptStates[p1.conceptId].dueAt;
        sel1.scheduleRetry(p1.conceptId, p1.slide.id);
        var p2 = sel1.next();
        recordAttemptInStore(ts, { conceptId: p2.conceptId, slideId: p2.slide.id, type: p2.slide.type, result: 'correct', now: T0, sessionId: 'loop1' });
        var end1 = sel1.next(); // Defers p1 without corrupting dueAt!
        var dueUnchanged = ts.conceptStates[p1.conceptId].dueAt === dueAfterWrong;

        var sel2 = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0 + 600000; } });
        var s2p1 = sel2.next();
        recordAttemptInStore(ts, { conceptId: s2p1.conceptId, slideId: s2p1.slide.id, type: s2p1.slide.type, result: 'correct', now: T0 + 600000, sessionId: 'loop2' });
        var end2 = sel2.next();
        var ok = end1.done && dueUnchanged && s2p1.conceptId === p1.conceptId && end2.done === true;
        checks.push({ ok: ok, label: '10. Verschobene Wiederholung endet nach richtiger Antwort sauber ohne Endlosschleife' });
      })();

      // 11. Due concept skips info slide; Stage 2 (>= 2d) prefers recall
      (function () {
        var ts = createEmptyStore();
        var src = {
          title: 'InfoSkip',
          concepts: [{
            id: 'c1',
            title: 'K1',
            slides: [
              { id: 's_info', type: 'info', text: 'Erklärung' },
              { id: 's_swipe', type: 'swipe', text: 'Aussage', is_bullshit: false, fix: 'ok' },
              { id: 's_recall', type: 'recall', prompt: 'Frage?', answer: 'Antwort', keypoints: ['KP'] }
            ]
          }]
        };
        var imp = importDeckIntoStore(ts, src, { activate: true });
        var c0 = imp.deck.concepts[0];
        // Stage 1 due: s_info is unseen (0), s_swipe & s_recall seen -> must STILL skip s_info!
        ts.slideSeenAt[c0.slides[1].id] = T0 - 2000;
        ts.slideSeenAt[c0.slides[2].id] = T0 - 1000;
        ts.conceptStates[c0.id] = normalizeConceptState(c0.id, { stage: 1, dueAt: T0 - DAY_MS, lastProgressAt: T0 - 2 * DAY_MS });
        var selA = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var pickA = selA.next();

        // Stage 2 due >= 2d: s_swipe is older than s_recall -> must STILL prefer s_recall!
        ts.slideSeenAt[c0.slides[1].id] = T0 - 5000;
        ts.slideSeenAt[c0.slides[2].id] = T0 - 1000;
        ts.conceptStates[c0.id] = normalizeConceptState(c0.id, { stage: 2, dueAt: T0 - DAY_MS, lastProgressAt: T0 - 3 * DAY_MS });
        var selB = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var pickB = selB.next();
        checks.push({ ok: pickA.slide.type !== 'info' && pickB.slide.type === 'recall', label: '11. Fälliges Konzept überspringt info-Slide; Stufe 2 (>= 2d) bevorzugt recall' });
      })();

      // 12. F5 reload mid-session rescues queued retries via savedRetries -> pendingNextSession
      (function () {
        var ts = createEmptyStore();
        var imp = importDeckIntoStore(ts, makeSyntheticDeck(5), { activate: true });
        var sel1 = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
        var p1 = sel1.next();
        recordAttemptInStore(ts, { conceptId: p1.conceptId, slideId: p1.slide.id, type: p1.slide.type, result: 'wrong', now: T0, sessionId: 'f5_1' });
        sel1.scheduleRetry(p1.conceptId, p1.slide.id);
        saveStore(ts, TEST_TMP_KEY);

        // Simulate page reload (F5)
        var reloaded = loadStore(TEST_TMP_KEY);
        SafeStorage.removeItem(TEST_TMP_KEY);
        var sel2 = new FeedSelector(reloaded.decks[0], reloaded, { nowFn: function () { return T0 + 5000; } });
        var rescuedPick = sel2.next();
        var ok = !rescuedPick.done && rescuedPick.conceptId === p1.conceptId && reloaded.savedRetries[reloaded.decks[0].id].length === 0;
        checks.push({ ok: ok, label: '12. F5-Reload rettet geplante Wiederholungen über savedRetries in nächste Sitzung' });
      })();
    } catch (err) {
      checks.push({ ok: false, label: 'Fehler: ' + err.message });
    }
    renderTestResult(resA5El, 'A5-Test', checks);
  }

  function localIsoDate(ms) {
    var d = new Date(ms);
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }

  /** Simuliert tägliche Sitzungen bis zur Prüfung; jede Antwort richtig. */
  function simulateExamRun(daysLead, nConcepts) {
    var ts = createEmptyStore();
    var imp = importDeckIntoStore(ts, makeSyntheticDeck(nConcepts), { activate: true });
    var start = new Date(2026, 11, 1, 10, 0, 0).getTime();
    imp.deck.examDate = localIsoDate(start + daysLead * DAY_MS);
    var examAt = examAtForDeck(imp.deck);
    var out = { plan0: computeExamPlan(imp.deck, ts, start), dueBeforeExam: true, capRespected: true, perDay: [], examAt: examAt };
    for (var day = 0; day < daysLead; day++) {
      var now = start + day * DAY_MS;
      var dayPlan = computeExamPlan(imp.deck, ts, now);
      var sessionId = 'sim_' + day;
      var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return now; }, sessionId: sessionId });
      var introduced = 0;
      for (var k = 0; k < 400; k++) {
        var p = sel.next();
        if (p.done) break;
        if (ensureConceptState(ts, p.conceptId).stage === 0) introduced++;
        var rec = recordAttemptInStore(ts, { conceptId: p.conceptId, slideId: p.slide.id, type: p.slide.type, result: 'correct', pretest: p.isPretest, now: now, sessionId: sessionId });
        sel.onAnswered(p, 'correct', '');
        if (rec.state.dueAt !== null && rec.state.dueAt > examAt) out.dueBeforeExam = false;
        now += 60000;
      }
      if (introduced > dayPlan.newPerDay) out.capRespected = false;
      out.perDay.push(introduced);
    }
    var cs = imp.deck.concepts;
    out.allIntroduced = cs.every(function (c) { return ts.conceptStates[c.id].stage >= 1; });
    out.progress = computeDeckProgress(imp.deck, ts);
    return out;
  }

  function runBTests() {
    var checks = [];
    var T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
    function test(label, fn) {
      try { checks.push({ ok: Boolean(fn()), label: label }); }
      catch (err) { checks.push({ ok: false, label: label + ' – Fehler: ' + err.message }); }
    }
    function answerAll(sel, ts, steps, resultFn, now) {
      var served = [];
      for (var i = 0; i < steps; i++) {
        var p = sel.next();
        if (p.done) break;
        served.push(p);
        if (p.slide.type === 'info') continue;
        var r = resultFn ? resultFn(p, i) : 'correct';
        recordAttemptInStore(ts, { conceptId: p.conceptId, slideId: p.slide.id, type: p.slide.type, result: r, pretest: p.isPretest, now: now, sessionId: 'b_sess' });
        sel.onAnswered(p, r, '');
      }
      return served;
    }

    // ---- B1 ----
    test('B1.1 Neue Konzepte starten mit Schätzfrage/These, die Erklärung ist die Auflösung', function () {
      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, createDemoDeckSource(), { activate: true });
      var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
      var served = answerAll(sel, ts, 40, null, T0);
      var firstPerConcept = {};
      served.forEach(function (p) { if (!firstPerConcept[p.conceptId]) firstPerConcept[p.conceptId] = p; });
      return Object.keys(firstPerConcept).length === 4 && Object.keys(firstPerConcept).every(function (cid) {
        var f = firstPerConcept[cid];
        return f.isPretest && f.slide.type !== 'info' && f.resolutionInfo && f.resolutionInfo.type === 'info';
      });
    });
    test('B1.2 Nie zwei info-Slides direkt hintereinander (Demo + reine Info-Konzepte)', function () {
      var ts = createEmptyStore();
      var src = {
        title: 'Gemischt',
        concepts: [
          { id: 'a', title: 'A', slides: [{ id: 'a1', type: 'info', text: 'Nur Info A' }] },
          { id: 'b', title: 'B', slides: [{ id: 'b1', type: 'info', text: 'Nur Info B' }] },
          { id: 'c', title: 'C', slides: [{ id: 'c1', type: 'info', text: 'Info C' }, { id: 'c2', type: 'swipe', text: 'These', is_bullshit: false, fix: 'ok' }, { id: 'c3', type: 'recall', prompt: 'P', answer: 'A', keypoints: ['K'] }] }
        ]
      };
      var imp = importDeckIntoStore(ts, src, { activate: true });
      var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
      var s1 = answerAll(sel, ts, 20, null, T0);
      var ts2 = createEmptyStore();
      var imp2 = importDeckIntoStore(ts2, createDemoDeckSource(), { activate: true });
      var sel2 = new FeedSelector(imp2.deck, ts2, { nowFn: function () { return T0; } });
      var s2 = answerAll(sel2, ts2, 40, function (p, i) { return i % 3 === 0 ? 'wrong' : 'correct'; }, T0);
      function noDoubleInfo(list) {
        for (var i = 1; i < list.length; i++) if (list[i].slide.type === 'info' && list[i - 1].slide.type === 'info') return false;
        return true;
      }
      return s1.length >= 3 && noDoubleInfo(s1) && noDoubleInfo(s2);
    });
    test('B1.3 Erste Antwort wird protokolliert, ein Fehler wirkt nicht negativ', function () {
      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, makeSyntheticDeck(5), { activate: true });
      var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
      var p = sel.next();
      var rec = recordAttemptInStore(ts, { conceptId: p.conceptId, slideId: p.slide.id, type: p.slide.type, result: 'wrong', confidence: 'sure', pretest: p.isPretest, now: T0, sessionId: 'b1' });
      sel.onAnswered(p, 'wrong', 'sure');
      var retry = sel.sessionRetries[0];
      return p.isPretest && rec.attempt.pretest === true && rec.attempt.result === 'wrong' &&
        rec.state.stage === 1 && rec.state.sureWrong === false && retry && retry.followUp === true && retry.priority === 0;
    });

    // ---- B2 ----
    test('B2.1 Jede Frage hat „Kein Plan“ (swipe, tap_error, tap_choice, recall, exam_task)', function () {
      var types = [
        { id: 'x1', type: 'swipe', text: 'T', is_bullshit: true, fix: 'F', conceptId: 'c' },
        { id: 'x2', type: 'tap_error', text: 'Ein Satz', wrong_phrase: 'Satz', fix: 'F', conceptId: 'c' },
        { id: 'x3', type: 'tap_choice', text: 'Q', options: ['a', 'b'], correct_index: 0, fix: 'F', conceptId: 'c' },
        { id: 'x4', type: 'recall', prompt: 'P', answer: 'A', keypoints: ['K'], conceptId: 'c' },
        { id: 'x5', type: 'exam_task', task: 'T', solution: 'S', rubric: ['R'], conceptId: 'c' }
      ];
      return types.every(function (s) {
        var el = createSlideElement({ slide: s, conceptTitle: 'K', resolved: false, recallPhase: SELF_RATED_TYPES[s.type] ? 'prompt' : null });
        return Boolean(el.querySelector('[data-action="no-clue"]'));
      });
    });
    test('B2.2 „Kein Plan“ = unknown: Stufe 1 und Wiederholung mit anderer Variante', function () {
      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, makeSyntheticDeck(5), { activate: true });
      var cs = imp.deck.concepts;
      ts.conceptStates[cs[0].id] = normalizeConceptState(cs[0].id, { stage: 2, dueAt: T0 - DAY_MS, lastProgressAt: T0 - 3 * DAY_MS });
      var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
      var p1 = sel.next();
      var rec = recordAttemptInStore(ts, { conceptId: p1.conceptId, slideId: p1.slide.id, type: p1.slide.type, result: 'unknown', now: T0, sessionId: 'b2' });
      sel.onAnswered(p1, 'unknown', '');
      var later = [sel.next(), sel.next(), sel.next(), sel.next()];
      var back = later[3];
      return rec.state.stage === 1 && rec.attempt.result === 'unknown' && back.conceptId === p1.conceptId && back.isRetry && back.slide.id !== p1.slide.id;
    });
    test('B2.3 Wischen: kurz = unsicher, weit = sicher, unter der Schwelle keine Antwort', function () {
      return swipeConfidence(40) === null && swipeConfidence(SWIPE_COMMIT_PX) === 'unsure' &&
        swipeConfidence(SWIPE_SURE_PX - 1) === 'unsure' && swipeConfidence(SWIPE_SURE_PX) === 'sure' &&
        Boolean(createSlideElement({ slide: { id: 'm', type: 'swipe', text: 'T', is_bullshit: false, conceptId: 'c' }, conceptTitle: 'K' }).querySelector('.swipe-meter'));
    });
    test('B2.4 Chip „geraten“ bei Buttons; confidence landet im Attempt', function () {
      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, makeSyntheticDeck(1), { activate: true });
      var sl = imp.deck.concepts[0].slides[1];
      var el = createSlideElement({ slide: sl, conceptTitle: 'K', resolved: false, isPretest: false });
      var item = { guess: true };
      var a = recordAttemptInStore(ts, { conceptId: sl.conceptId, slideId: sl.id, type: sl.type, result: 'correct', confidence: selectionConfidence(item), now: T0, sessionId: 'x' });
      var b = recordAttemptInStore(ts, { conceptId: sl.conceptId, slideId: sl.id, type: sl.type, result: 'wrong', confidence: 'sure', now: T0, sessionId: 'x' });
      return Boolean(el.querySelector('.guess-chip')) && ts.attempts[0].confidence === 'unsure' && ts.attempts[1].confidence === 'sure' && a && b;
    });
    test('B2.5 Ab Stufe 1: richtig und unsicher hebt keine Stufe', function () {
      var s1 = normalizeConceptState('c', { stage: 1, dueAt: T0, lastProgressAt: T0 - DAY_MS, lastSessionId: 'old', intervalMs: DAY_MS });
      var unsure = applyAttempt(s1, { type: 'swipe', result: 'correct', confidence: 'unsure' }, T0, 'new');
      var sure = applyAttempt(s1, { type: 'swipe', result: 'correct', confidence: 'sure' }, T0, 'new');
      var s0 = applyAttempt(normalizeConceptState('d', null), { type: 'swipe', result: 'correct', confidence: 'unsure' }, T0, 'new');
      return unsure.stage === 1 && sure.stage === 2 && s0.stage === 1;
    });
    test('B2.6 Sicher und falsch bekommt höchste Priorität', function () {
      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, makeSyntheticDeck(8), { activate: true });
      var cs = imp.deck.concepts;
      for (var i = 0; i < 8; i++) ts.conceptStates[cs[i].id] = normalizeConceptState(cs[i].id, { stage: 2, dueAt: T0 + DAY_MS });
      var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
      sel.servedCount = 1;
      sel.scheduleRetry(cs[0].id, cs[0].slides[0].id, { priority: 0 });
      sel.servedCount = 2;
      sel.scheduleRetry(cs[1].id, cs[1].slides[0].id, { priority: 2 });
      sel.servedCount = 6;
      sel.lastConceptId = null;
      var first = sel.next();
      // Fällige: sicher+falsch vor niedrigerer Stufe
      var ts2 = createEmptyStore();
      var imp2 = importDeckIntoStore(ts2, makeSyntheticDeck(2), { activate: true });
      var c2 = imp2.deck.concepts;
      ts2.conceptStates[c2[0].id] = normalizeConceptState(c2[0].id, { stage: 1, dueAt: T0 - 5 * DAY_MS });
      ts2.conceptStates[c2[1].id] = normalizeConceptState(c2[1].id, { stage: 1, dueAt: T0 - DAY_MS, sureWrong: true });
      var sel2 = new FeedSelector(imp2.deck, ts2, { nowFn: function () { return T0; } });
      return first.conceptId === cs[1].id && sel2.next().conceptId === c2[1].id;
    });

    // ---- B3 ----
    test('B3.1 Kommentare vor der Antwort gesperrt (alle Fragetypen), danach frei', function () {
      var mk = function (type, extra) { return Object.assign({ slide: { id: 'q', type: type, conceptId: 'c' }, resolved: false, recallPhase: SELF_RATED_TYPES[type] ? 'prompt' : null }, extra || {}); };
      var lockedBefore = ['swipe', 'tap_error', 'tap_choice', 'recall', 'exam_task'].every(function (t) { return isCommentsLockedForItem(mk(t)); });
      var openAfter = ['swipe', 'tap_error', 'tap_choice'].every(function (t) { return !isCommentsLockedForItem(mk(t, { resolved: true })); }) &&
        !isCommentsLockedForItem(mk('recall', { recallPhase: 'revealed' })) && !isCommentsLockedForItem(mk('info', { resolved: true }));
      return lockedBefore && openAfter && openCommentsForItem(mk('swipe')) === false && !isCommentsOpen;
    });

    // ---- B4 ----
    test('B4.1 „völlig mühelos“: jedes Wort der Phrase zählt als Treffer', function () {
      var slide = { text: 'Aktives Abrufen wirkt so stark, weil dein Gehirn den Stoff völlig mühelos kopiert.', wrong_phrase: 'völlig mühelos' };
      var parts = slide.text.split(/(\s+)/);
      var iV = parts.indexOf('völlig'), iM = parts.indexOf('mühelos'), iS = parts.indexOf('Stoff');
      return evaluateTapError(slide, iV) && evaluateTapError(slide, iM) && !evaluateTapError(slide, iS);
    });
    test('B4.2 Doppeltes Wort: nur das markierte Vorkommen zählt', function () {
      var s1 = { text: 'Der Hund beißt den Hund.', wrong_phrase: 'Hund', wrong_occurrence: 2 };
      var p1 = s1.text.split(/(\s+)/);
      var s2 = { text: 'Die Katze jagt die Maus', wrong_phrase: 'die Maus' };
      var p2 = s2.text.split(/(\s+)/);
      return !evaluateTapError(s1, p1.indexOf('Hund')) && evaluateTapError(s1, p1.indexOf('Hund.')) &&
        !evaluateTapError(s2, 0) && evaluateTapError(s2, p2.lastIndexOf('die')) && evaluateTapError(s2, p2.indexOf('Maus'));
    });
    test('B4.3 Import prüft Phrase und Vorkommen; altes wrong_word bleibt gültig', function () {
      function deckWith(slide) {
        var d = JSON.parse(STEP2_EXAMPLE);
        d.concepts[0].slides[1] = Object.assign({ id: 'vr2', type: 'tap_error', fix: 'F' }, slide);
        return JSON.stringify(d);
      }
      var okPhrase = ImportValidator.validateSlideImport(deckWith({ text: 'Er ist völlig mühelos.', wrong_phrase: 'völlig mühelos' })).ok;
      var okLegacy = ImportValidator.validateSlideImport(deckWith({ text: 'Er ist mühelos.', wrong_word: 'mühelos' })).ok;
      var badOcc = ImportValidator.validateSlideImport(deckWith({ text: 'Ein Hund.', wrong_phrase: 'Hund', wrong_occurrence: 2 })).ok;
      var missing = ImportValidator.validateSlideImport(deckWith({ text: 'Ein Hund.', wrong_phrase: 'Katze' })).ok;
      var built = buildSlide({ id: 'x', type: 'tap_error', text: 'Ein Hund.', wrong_word: 'Hund' }, 'd', 'c', 's1');
      return okPhrase && okLegacy && !badOcc && !missing && built.wrong_phrase === 'Hund';
    });

    // ---- B5 ----
    test('B5.1 Prüfung in 3 Tagen: gültiger Plan, nichts fällig nach der Prüfung', function () {
      var r = simulateExamRun(3, 12);
      return r.plan0 && !r.plan0.tooTight && r.plan0.newPerDay === 6 && r.allIntroduced && r.dueBeforeExam && r.capRespected && r.perDay[0] <= 6;
    });
    test('B5.2 Prüfung in 30 Tagen: neue Konzepte verteilt, Intervalle vor der Prüfung', function () {
      var r = simulateExamRun(30, 40);
      return r.plan0 && !r.plan0.tooTight && r.plan0.newPerDay === 2 && r.allIntroduced && r.dueBeforeExam && r.capRespected && r.progress.solid > 0;
    });
    test('B5.3 Zu knapp: App sagt es offen mit Anzahl offener Konzepte', function () {
      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, makeSyntheticDeck(80), { activate: true });
      var start = new Date(2026, 11, 1, 10, 0, 0).getTime();
      imp.deck.examDate = localIsoDate(start + 3 * DAY_MS);
      var plan = computeExamPlan(imp.deck, ts, start);
      var txt = describeExamPlan(plan);
      return plan.tooTight && txt.indexOf('80') !== -1 && /knapp/i.test(txt);
    });
    test('B5.4 Intervalle kürzen sich vor der Prüfung (Stufe 2 → Fälligkeit vor Termin)', function () {
      var examAt = T0 + 2 * DAY_MS;
      var s = normalizeConceptState('c', { stage: 1, dueAt: T0, lastProgressAt: T0 - DAY_MS, intervalMs: DAY_MS });
      var up = applyAttempt(s, { type: 'swipe', result: 'correct' }, T0, 'x', { examAt: examAt });
      var free = applyAttempt(s, { type: 'swipe', result: 'correct' }, T0, 'x', {});
      return up.stage === 2 && up.dueAt < examAt && up.dueAt > T0 && free.dueAt === T0 + 3 * DAY_MS;
    });

    // ---- B6 ----
    test('B6.1 Import nimmt Klausuraufgaben (exam_task, apply) an', function () {
      var d = JSON.parse(STEP2_EXAMPLE);
      d.concepts[0].slides.push({ id: 'ex1', type: 'exam_task', task: 'Prüfe den Fall.', solution: 'Lösungsweg …', rubric: ['Schritt 1'] });
      d.concepts[1].slides.push({ id: 'ap1', type: 'tap_choice', apply: true, text: 'Fall?', options: ['a', 'b'], correct_index: 1, fix: 'b' });
      var v = ImportValidator.validateSlideImport(JSON.stringify(d));
      var bad = JSON.parse(JSON.stringify(d));
      bad.concepts[0].slides[3].solution = '';
      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, v.parsed, { activate: true });
      var ex = imp.deck.concepts[0].slides.filter(function (s) { return s.type === 'exam_task'; })[0];
      var ap = imp.deck.concepts[1].slides.filter(function (s) { return s.minStage === 2; })[0];
      return v.ok && !ImportValidator.validateSlideImport(JSON.stringify(bad)).ok && ex && ex.minStage === 2 && ex.solution && ap;
    });
    test('B6.2 Klausuraufgaben erst ab Stufe 2; Lösung erst nach dem Aufdecken im DOM', function () {
      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, createDemoDeckSource(), { activate: true });
      var c3 = imp.deck.concepts[2];
      var ex = c3.slides.filter(function (s) { return s.type === 'exam_task'; })[0];
      var sel = new FeedSelector(imp.deck, ts, { nowFn: function () { return T0; } });
      var earlyServed = answerAll(sel, ts, 40, null, T0).some(function (p) { return p.slide.type === 'exam_task'; });
      var st2 = normalizeConceptState(c3.id, { stage: 2, dueAt: T0 - DAY_MS, lastProgressAt: T0 - 3 * DAY_MS });
      var pick = new FeedSelector(imp.deck, ts)._pickVariantForConcept(c3, null, 'due', st2, T0);
      var item = { slide: ex, conceptTitle: 'K', resolved: false, recallPhase: 'prompt' };
      var el = createSlideElement(item);
      var hidden = el.textContent.indexOf(ex.solution.slice(0, 30)) === -1;
      revealRecallItem(item, el);
      var shown = el.textContent.indexOf(ex.solution.slice(0, 30)) !== -1 && Boolean(el.querySelector('[data-rate="partial"]'));
      return !earlyServed && SELF_RATED_TYPES[pick.type] && hidden && shown;
    });
    test('B6.3 Selbstbewertung fließt in den Lernstand (Gelöst → Stufe 3, Teilweise hebt nicht)', function () {
      var s2 = normalizeConceptState('c', { stage: 2, dueAt: T0, lastProgressAt: T0 - 3 * DAY_MS, intervalMs: 3 * DAY_MS, lastSessionId: 'old' });
      var solved = applyAttempt(s2, { type: 'exam_task', result: 'correct', confidence: '' }, T0, 'new');
      var partial = applyAttempt(s2, { type: 'exam_task', result: 'correct', confidence: 'unsure' }, T0, 'new');
      var failed = applyAttempt(s2, { type: 'exam_task', result: 'wrong', confidence: '' }, T0, 'new');
      return solved.stage === 3 && partial.stage === 2 && failed.stage === 1;
    });

    // ---- B7 ----
    test('B7.1 Übersicht je Deck: nie gesehen, wacklig, im Aufbau, sitzt', function () {
      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, makeSyntheticDeck(4), { activate: true });
      var cs = imp.deck.concepts;
      for (var i = 1; i < 4; i++) ts.conceptStates[cs[i].id] = normalizeConceptState(cs[i].id, { stage: i });
      var p = computeDeckProgress(imp.deck, ts);
      var html = progressLegendHtml(p);
      return p.never === 1 && p.shaky === 1 && p.building === 1 && p.solid === 1 && /nie gesehen/.test(html) && /wacklig/.test(html) && /im Aufbau/.test(html) && /sitzt/.test(html);
    });
    test('B7.2 Zwei Lernstände deutlich unterscheidbar (Nebel vs. Gitter), Farbe je Deck stabil', function () {
      var ts = createEmptyStore();
      var a = importDeckIntoStore(ts, makeSyntheticDeck(5), { activate: true }).deck;
      var b = importDeckIntoStore(ts, makeSyntheticDeck(5), { activate: false }).deck;
      b.concepts.forEach(function (c) { ts.conceptStates[c.id] = normalizeConceptState(c.id, { stage: 3 }); });
      var pa = backgroundParamsFor(a, ts), pb = backgroundParamsFor(b, ts);
      return pa.order === 0 && pb.order === 1 && backgroundParamsFor(a, ts).hue === pa.hue && TOPIC_HUES.indexOf(pa.hue) !== -1;
    });
    test('B7.3 Fehler als kurzer Partikelpuls statt Vollbild-Aufleuchten; Text ohne Alarmrot', function () {
      var saved = { color: pulseState.color.slice(), strength: pulseState.strength, start: pulseState.start };
      pulseBokeh('wrong');
      var t0 = pulseState.start;
      // Welle: Mitte reagiert früher als der Rand, nach Ablauf ist der Puls vorbei
      var center = pulseAt(t0 + 120, canvasW / 2, canvasH / 2);
      var edgeEarly = reducedMotion ? 0 : pulseAt(t0 + 20, 0, 0);
      var after = pulseAt(t0 + PULSE_MS + PULSE_SPREAD_MS + 50, canvasW / 2, canvasH / 2);
      var wave = center > 0.5 && edgeEarly === 0 && after === 0;
      pulseState.color = saved.color; pulseState.strength = saved.strength; pulseState.start = saved.start;
      var probe = document.createElement('div');
      probe.className = 'reveal';
      probe.innerHTML = '<span class="reveal-status is-err">x</span>';
      document.body.appendChild(probe);
      var col = getComputedStyle(probe.querySelector('.reveal-status')).color;
      document.body.removeChild(probe);
      var m = col.match(/\d+/g).map(Number);
      var noOverlay = String(drawBokehFrame).indexOf('fillRect(0, 0, canvasW, canvasH)') === String(drawBokehFrame).lastIndexOf('fillRect(0, 0, canvasW, canvasH)');
      return wave && noOverlay && !(m[0] > 200 && m[1] < 130);
    });
    test('B7.4 Partikel schweben sanft in Scrollrichtung – ohne Sprung, weich an und aus', function () {
      if (reducedMotion) return true;
      var saved = { vel: flow.vel, target: flow.target, sway: flow.sway };
      function run(dir) {
        flow.vel = 0; flow.target = 0; flow.sway = 0;
        nudgeParticles(dir);
        var noJump = flow.vel === 0 && flow.sway === 0;
        var v = [], maxStep = 0, prev = 0;
        for (var k = 0; k < 240; k++) {
          stepFlow(1);
          v.push(flow.vel);
          maxStep = Math.max(maxStep, Math.abs(flow.vel - prev));
          prev = flow.vel;
        }
        var peakIdx = 0;
        for (var j = 1; j < v.length; j++) if (Math.abs(v[j]) > Math.abs(v[peakIdx])) peakIdx = j;
        return {
          noJump: noJump,
          dirOk: Math.sign(v[peakIdx]) === -dir,
          rampsUp: peakIdx >= 10,
          // höchstens ~6 % der Stoßstärke pro Frame: kein Ruck, auch bei kräftigem Schwung
          smooth: maxStep < FLOW_KICK * 0.06,
          settles: Math.abs(v[v.length - 1]) < 0.02
        };
      }
      var a = run(1), b = run(-1);
      flow.vel = saved.vel; flow.target = saved.target; flow.sway = saved.sway;
      return [a, b].every(function (r) { return r.noJump && r.dirOk && r.rampsUp && r.smooth && r.settles; });
    });

    // ---- B8 ----
    test('B8.1 Skriptstelle erst nach der Antwort sichtbar', function () {
      var sl = { id: 'q8', type: 'swipe', text: 'T', is_bullshit: false, fix: 'F', sourceRef: 'QUELLE_B8_S7', conceptId: 'c' };
      var item = { slide: sl, conceptTitle: 'K', resolved: false };
      var el = createSlideElement(item);
      var before = el.textContent.indexOf('QUELLE_B8_S7') === -1;
      renderAfterAnswer(item, el);
      return before && el.textContent.indexOf('QUELLE_B8_S7') !== -1;
    });
    test('B8.2 Keine Demo-Slide behauptet Zeigarnik-Vorteil oder sofortiges Löschen Erledigter', function () {
      var txt = JSON.stringify(createDemoDeckSource());
      return !/zeigarnik/i.test(txt) && !/erledigt[^"]{0,80}lösch|lösch[^"]{0,80}erledigt/i.test(txt);
    });

    // ---- B9 ----
    test('B9.1 Abrufquote je Woche mit Fallzahl, freier Abruf und Auswahl getrennt', function () {
      var ts = createEmptyStore();
      var imp = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true });
      var cx = imp.deck.concepts[0], cy = imp.deck.concepts[1];
      var base = new Date(2026, 10, 30, 10, 0, 0).getTime();
      function att(c, dayOff, type, result, extra) {
        ts.attempts.push(Object.assign({ id: generateUUID(), conceptId: c.id, slideId: 's', timestamp: base + dayOff * DAY_MS, type: type, result: result, confidence: '' }, extra || {}));
      }
      att(cx, 0, 'swipe', 'correct', { pretest: true });
      att(cx, 3, 'recall', 'correct');
      att(cx, 3.05, 'swipe', 'wrong');
      att(cx, 6, 'swipe', 'wrong');
      att(cy, 0, 'swipe', 'correct');
      att(cy, 1, 'tap_choice', 'correct');
      att(cy, 4, 'exam_task', 'correct', { special: 'boss' });
      var r = computeRecallRate(imp.deck, ts);
      var nWeeks = r.weeks.reduce(function (s, w) { return s + w.free.n + w.choice.n; }, 0);
      return r.total.free.n === 1 && r.total.free.correct === 1 && r.total.choice.n === 1 && r.total.choice.correct === 0 &&
        nWeeks === 2 && /^KW \d+\/\d{4}$/.test(r.weeks[0].label);
    });

    renderTestResult(resBEl, 'B-Tests', checks);
    return checks;
  }

  function runCTests() {
    var checks = [];
    var T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
    function test(label, fn) {
      try { checks.push({ ok: Boolean(fn()), label: label }); }
      catch (err) { checks.push({ ok: false, label: label + ' – Fehler: ' + err.message }); }
    }

    // ---- C1 ----
    test('C1.1 Aktive Decks mischen sich; A5-Regeln gelten deckübergreifend', function () {
      var ts = createEmptyStore();
      var a = importDeckIntoStore(ts, makeSyntheticDeck(4), { activate: true }).deck;
      var b = importDeckIntoStore(ts, makeSyntheticDeck(4), { activate: true }).deck;
      ts.conceptStates[b.concepts[2].id] = normalizeConceptState(b.concepts[2].id, { stage: 1, dueAt: T0 - DAY_MS });
      var sel = new FeedSelector([a, b], ts, { nowFn: function () { return T0; } });
      var first = sel.next();
      recordAttemptInStore(ts, { conceptId: first.conceptId, slideId: first.slide.id, type: first.slide.type, result: 'correct', now: T0, sessionId: 'c1' });
      var served = [first], prev = first.conceptId, noRepeat = true, wrongC = null, wrongAt = -1, retryGap = -1;
      for (var i = 1; i < 14; i++) {
        var p = sel.next();
        if (p.done) break;
        if (p.conceptId === prev) noRepeat = false;
        prev = p.conceptId;
        served.push(p);
        var r = (i === 1) ? 'wrong' : 'correct';
        if (wrongC && p.conceptId === wrongC && p.isRetry) retryGap = i - wrongAt - 1;
        recordAttemptInStore(ts, { conceptId: p.conceptId, slideId: p.slide.id, type: p.slide.type, result: r, pretest: p.isPretest && r === 'correct', now: T0, sessionId: 'c1' });
        sel.onAnswered(p, r, '');
        if (i === 1) { wrongC = p.conceptId; wrongAt = i; }
      }
      var decksSeen = {};
      served.forEach(function (p) { decksSeen[p.deckId] = true; });
      return first.conceptId === b.concepts[2].id && decksSeen[a.id] && decksSeen[b.id] && noRepeat && retryGap >= 3;
    });
    test('C1.2 Feed läuft ohne Neustart weiter, sobald wieder etwas fällig ist', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true }).deck;
      var now = T0;
      var sel = new FeedSelector(d, ts, { nowFn: function () { return now; }, sessionId: 's1' });
      var guard = 0, res;
      while (guard++ < 20) {
        res = sel.next();
        if (res.done) break;
        recordAttemptInStore(ts, { conceptId: res.conceptId, slideId: res.slide.id, type: res.slide.type, result: 'correct', pretest: res.isPretest, now: now, sessionId: 's1' });
        sel.onAnswered(res, 'correct', '');
      }
      var idleAgain = sel.next().done;
      now = T0 + 2 * DAY_MS;
      var resumed = sel.next();
      return res.done && idleAgain && !resumed.done && resumed.sourceCategory === 'due';
    });
    test('C1.3 Verschobene Wiederholungen kommen nicht in derselben, aber in der nächsten Sitzung', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true }).deck;
      var sel = new FeedSelector(d, ts, { nowFn: function () { return T0; }, sessionId: 'sA' });
      var p1 = sel.next();
      recordAttemptInStore(ts, { conceptId: p1.conceptId, slideId: p1.slide.id, type: p1.slide.type, result: 'wrong', now: T0, sessionId: 'sA' });
      sel.scheduleRetry(p1.conceptId, p1.slide.id);
      var p2 = sel.next();
      recordAttemptInStore(ts, { conceptId: p2.conceptId, slideId: p2.slide.id, type: p2.slide.type, result: 'correct', now: T0, sessionId: 'sA' });
      var end = sel.next();
      var stillIdle = sel.next().done;
      sel.rollSession('sB');
      var back = sel.next();
      return end.done && end.deferredCount === 1 && stillIdle && !back.done && back.conceptId === p1.conceptId;
    });
    test('C1.4 Checkpoint statt „Runde durch“ (überswipebar, z. B. „3 Konzepte sitzen neu“)', function () {
      var html = checkpointHtml({ delta: { newlySolid: 3, stageUps: 1, newLearned: 2, answered: 12, correct: 10 } });
      var cp = { slide: { id: 'cp', type: 'checkpoint' }, resolved: true, delta: { newlySolid: 0, stageUps: 0, newLearned: 0, answered: 0, correct: 0 } };
      return /3 Konzepte sitzen neu/.test(html) && !isGateLockedForItem(cp) && CHECKPOINT_EVERY > 0;
    });

    // ---- C2 ----
    test('C2.1 Stumm und ohne Vibration: keine Ausgabe, Rückmeldung bleibt sichtbar', function () {
      var out = Signals.play('correct', { sound: false, vibration: false });
      var allVisible = ['correct', 'wrong', 'unknown'].every(function (r) { return feedbackFor({}, r, '').title.length > 0; });
      return !out.sound && !out.vibration && allVisible;
    });
    test('C2.2 Unterschiedliche Signale für richtig, falsch und Serie', function () {
      var s = 0, sigs = [];
      ['correct', 'correct', 'correct', 'correct', 'correct', 'wrong', 'correct'].forEach(function (r) {
        var n = nextStreakSignal(s, r);
        s = n.streak;
        sigs.push(n.signal);
      });
      var P = Signals.PATTERNS;
      return sigs[4] === 'streak' && sigs[3] === 'correct' && sigs[5] === 'wrong' && sigs[6] === 'correct' &&
        P.correct.notes.length !== P.streak.notes.length && P.correct.wave !== P.wrong.wave;
    });
    test('C2.3 Vibration nur, wo der Browser sie unterstützt', function () {
      renderSettings();
      var switchOk = vibrationToggleBtn.disabled === !vibrationSupported;
      if (vibrationSupported) return switchOk;
      return switchOk && Signals.play('wrong', { sound: false, vibration: true }).vibration === false;
    });

    // ---- C3 ----
    test('C3.1 Sonder-Slides verdrängen nie Fälliges', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(12), { activate: true }).deck;
      d.concepts.forEach(function (c, i) {
        ts.conceptStates[c.id] = normalizeConceptState(c.id, { stage: 1 + (i % 3), dueAt: i < 8 ? T0 - DAY_MS : T0 + 5 * DAY_MS, lastProgressAt: T0 - 4 * DAY_MS });
      });
      var sel = new FeedSelector(d, ts, { nowFn: function () { return T0; }, rngFn: function () { return 0; }, specials: true });
      var violated = false, specials = 0;
      for (var i = 0; i < 30; i++) {
        var dueWaiting = d.concepts.some(function (c) {
          return c.id !== sel.lastConceptId && !sel._isConceptInRetries(c.id) && sel._isDueForSession(ensureConceptState(ts, c.id), T0);
        });
        var p = sel.next();
        if (p.done) break;
        if (p.special) { specials++; if (dueWaiting) violated = true; }
        recordAttemptInStore(ts, { conceptId: p.conceptId, slideId: p.slide.id, type: p.slide.type, result: 'correct', special: p.special, now: T0, sessionId: 'c3' });
        sel.onAnswered(p, 'correct', '');
      }
      return !violated && specials >= 1;
    });
    test('C3.2 Plot-Twist löst die Falschaussage sofort nach der Antwort auf', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, createDemoDeckSource(), { activate: true }).deck;
      d.concepts.forEach(function (c) { ts.conceptStates[c.id] = normalizeConceptState(c.id, { stage: 2, dueAt: T0 + DAY_MS }); });
      var picks = [0.4, 0.0, 0.0, 0.0];
      var k = 0;
      var sel = new FeedSelector(d, ts, { nowFn: function () { return T0; }, rngFn: function () { return picks[(k++) % picks.length]; } });
      var tw = sel._makeSpecial(T0);
      var el = createSlideElement(tw);
      var before = el.textContent.indexOf('Plot-Twist aufgelöst') === -1;
      renderAfterAnswer(tw, el);
      return tw.special === 'twist' && tw.slide.is_bullshit === true && before && el.textContent.indexOf('Plot-Twist aufgelöst') !== -1 && el.textContent.indexOf(tw.slide.fix.slice(0, 20)) !== -1;
    });
    test('C3.3 Boss-Frage und Querbezug; Sonder-Slides ändern den Lernplan nicht', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, createDemoDeckSource(), { activate: true }).deck;
      d.concepts.forEach(function (c) { ts.conceptStates[c.id] = normalizeConceptState(c.id, { stage: 2, dueAt: T0 + DAY_MS }); });
      var kinds = {};
      [0.0, 0.99].forEach(function (v) {
        var sel = new FeedSelector(d, ts, { nowFn: function () { return T0; }, rngFn: function () { return v; } });
        var sp = sel._makeSpecial(T0);
        if (sp) kinds[sp.special] = sp;
      });
      var boss = kinds.boss, cross = kinds.cross;
      var before = JSON.stringify(ts.conceptStates[boss.conceptId]);
      recordAttemptInStore(ts, { conceptId: boss.conceptId, slideId: boss.slide.id, type: boss.slide.type, result: 'wrong', special: 'boss', now: T0, sessionId: 'c3b' });
      var unchanged = JSON.stringify(ts.conceptStates[boss.conceptId]) === before;
      return boss && SELF_RATED_TYPES[boss.slide.type] && cross && cross.slide.options.length >= 2 &&
        cross.displayOptions[cross.displayCorrectIndex] === cross.conceptTitle && unchanged;
    });

    // ---- C4 ----
    test('C4.1 Rechts = Stimmt, links = Bullshit – Wischen, Buttons, Randleuchten, Pfeiltasten', function () {
      var swipeOk = swipeDirIsBullshit(1) === false && swipeDirIsBullshit(-1) === true;
      var keysOk = swipeDirIsBullshit(keyToSwipeDir('ArrowRight')) === false && swipeDirIsBullshit(keyToSwipeDir('ArrowLeft')) === true;
      var el = createSlideElement({ slide: { id: 'c4', type: 'swipe', text: 'T', is_bullshit: false, conceptId: 'c' }, conceptTitle: 'K' });
      var btns = el.querySelectorAll('[data-action="swipe"]');
      var buttonsOk = btns.length === 2 && btns[0].dataset.pick === 'bullshit' && btns[1].dataset.pick === 'true' &&
        btns[0].textContent === 'Bullshit' && btns[1].textContent === 'Stimmt';
      var rightGlow = getComputedStyle(glowElForDir(1)).backgroundImage;
      var leftGlow = getComputedStyle(glowElForDir(-1)).backgroundImage;
      var glowOk = glowElForDir(1) === edgeGlowRightEl && /16,\s*185,\s*129/.test(rightGlow) && /255,\s*107,\s*74/.test(leftGlow);
      var hintOk = /← Bullshit.*Stimmt →/.test(el.querySelector('.swipe-hint').textContent);
      return swipeOk && keysOk && buttonsOk && glowOk && hintOk;
    });

    // ---- v8: Wischen auf Text & Mitlesen ----
    test('v8.1 Wischen auf Text: Text-Zone überlässt Gesten dem Feed (touch-action: none)', function () {
      var probe = document.createElement('section');
      probe.className = 'feed-slide';
      probe.style.position = 'absolute';
      probe.style.visibility = 'hidden';
      probe.innerHTML = '<div class="slide-inner"><p class="slide-headline">Text</p></div>';
      feedTrackEl.appendChild(probe);
      var ta = getComputedStyle(probe.querySelector('.slide-inner')).touchAction;
      var tb = getComputedStyle(probe.querySelector('.slide-headline')).touchAction;
      feedTrackEl.removeChild(probe);
      return ta === 'none' && tb === 'none';
    });
    test('v8.2 Mitlesen zerlegt Text in Wörter, ohne Inhalt oder Hervorhebungen zu verändern', function () {
      var p = document.createElement('p');
      p.innerHTML = formatBold('Ein **modulares Baukastensystem** für Prozesse.');
      var before = p.textContent;
      wrapWords(p);
      var words = p.querySelectorAll('.rw');
      var err = document.createElement('p');
      err.innerHTML = buildTapErrorHtml('Der Hund bellt.', 'Hund', 1);
      wrapWords(err);
      return p.textContent === before && words.length === 5 && p.querySelectorAll('.hl .rw').length === 2 &&
        err.querySelectorAll('.error-word.rw').length === 3 && wrapWords(p) === false;
    });
    test('v8.3 Sprechtempo: lange Wörter länger, Pausen an Satzzeichen', function () {
      // Grundtempo (Faktor 1) – unabhängig von der gewählten Einstellung
      return wordDuration('Baukastensystem', 1) > wordDuration('und', 1) && wordDuration('und', 1) >= 260 &&
        wordDuration('Prozesse.', 1) > wordDuration('Prozesse', 1) && wordDuration('Netze,', 1) > wordDuration('Netze', 1) &&
        wordDuration('Systeme.', 1) > wordDuration('Systeme,', 1);
    });
    test('v8.4 Hervorhebung läuft Wort für Wort und endet sauber (abschaltbar)', function () {
      if (reducedMotion) return true;
      var savedReading = settings.reading;
      settings.reading = true;
      var el = createSlideElement({ slide: { id: 'rd', type: 'info', text: 'Eins zwei drei.', conceptId: 'c' }, conceptTitle: 'K', resolved: true });
      startReading(el, READ_SELECTORS, 0);
      var ws = el.querySelectorAll('.slide-headline .rw');
      var running = ws[0].classList.contains('rw-now') && ws[1].classList.contains('rw-wait') && ws[2].classList.contains('rw-wait');
      finishReading();
      var done = el.querySelectorAll('.rw-wait, .rw-now').length === 0;
      settings.reading = false;
      var el2 = createSlideElement({ slide: { id: 'rd2', type: 'info', text: 'Eins zwei.', conceptId: 'c' }, conceptTitle: 'K', resolved: true });
      prepareSlideReading(el2);
      var off = el2.querySelectorAll('.rw-wait').length === 0;
      settings.reading = savedReading;
      Reader.sectionEl = null;
      readCurrentSlide();
      return running && done && off;
    });

    test('v8.5 Lesetempo-Regler: vier Stufen, Faktor wirkt auf jedes Wort, Wahl wird gespeichert', function () {
      var saved = settings.readingSpeed;
      var slow = wordDuration('Baukastensystem', 0.75), normal = wordDuration('Baukastensystem', 1), fast = wordDuration('Baukastensystem', 1.7);
      settings.readingSpeed = 1.35;
      var viaSetting = wordDuration('Baukastensystem') === wordDuration('Baukastensystem', 1.35);
      renderSettings();
      var uiOk = readingSpeedInputEl.value === '2' && /Schnell/.test(readingSpeedLabelEl.textContent) && /220 Wörter/.test(readingSpeedLabelEl.textContent);
      settings.readingSpeed = saved;
      renderSettings();
      return slow > normal && normal > fast && Math.abs(normal / fast - 1.7) < 0.02 && viaSetting && uiOk && READING_SPEEDS.length === 4;
    });

    test('S1 Sicherheit: präpariertes Deck schleust kein HTML/Skript ein', function () {
      var X = '<img src=x onerror="window.__bfXss=1"><script>window.__bfXss=1<\/script>';
      var src = {
        title: 'Deck ' + X,
        concepts: [{
          id: 'c1', title: 'Konzept ' + X, sourceRef: 'S. 1 ' + X,
          slides: [
            { id: 's1', type: 'info', text: 'Info **' + X + '**', subtext: X, sourceRef: X, comments: [{ author: '@' + X, text: X }] },
            { id: 's2', type: 'swipe', text: X, is_bullshit: true, fix: X },
            { id: 's3', type: 'tap_error', text: 'Satz ' + X, wrong_phrase: 'Satz', fix: X },
            { id: 's4', type: 'tap_choice', text: X, options: [X, 'b'], correct_index: 0, fix: X },
            { id: 's5', type: 'recall', prompt: X, answer: X, keypoints: [X] },
            { id: 's6', type: 'exam_task', task: X, solution: X, rubric: [X] }
          ]
        }]
      };
      var ts = createEmptyStore();
      var deck = importDeckIntoStore(ts, src, { activate: true }).deck;
      var c = deck.concepts[0];
      var host = document.createElement('div');
      c.slides.forEach(function (sl, i) {
        var item = { slide: sl, conceptId: c.id, conceptTitle: c.title, resolved: false, recallPhase: SELF_RATED_TYPES[sl.type] ? 'prompt' : null,
          resolutionInfo: i === 1 ? c.slides[0] : null, isPretest: i === 1, special: i === 1 ? 'twist' : null,
          displayOptions: sl.options, displayCorrectIndex: 0 };
        var el = createSlideElement(item);
        if (SELF_RATED_TYPES[sl.type]) revealRecallItem(item, el);
        setVerdict(item, 'err', 'Daneben');
        renderAfterAnswer(item, el);
        wrapWords(el.querySelector('.slide-headline'));
        host.appendChild(el);
      });
      host.innerHTML += progressStackHtml(computeDeckProgress(deck, ts)) + progressLegendHtml(computeDeckProgress(deck, ts)) + recallRateHtml(deck);
      var bad = host.querySelectorAll('img, script, iframe, object, [onerror], [onload], [onclick]').length;
      return bad === 0 && !window.__bfXss && host.textContent.indexOf('onerror') !== -1;
    });

    // ---- v9 ----
    test('v9.1 Kommentarspalte gleitet weich auf und zu', function () {
      var item = { slide: { id: 'v91', type: 'info', text: 'T', conceptId: 'c', comments: [] }, conceptId: 'c', resolved: true };
      var opened = openCommentsForItem(item);
      var isOpen = commentsOverlayEl.classList.contains('is-open') && !commentsOverlayEl.classList.contains('is-hidden');
      var dur = parseFloat(getComputedStyle(commentsSheetEl).transitionDuration) || 0;
      closeComments();
      var closing = !commentsOverlayEl.classList.contains('is-open') && !isCommentsOpen && commentsCloseTimer !== null;
      return opened && isOpen && closing && (reducedMotion || dur >= 0.3);
    });
    test('v9.2 Senden nimmt dem Eingabefeld nicht den Fokus (Tastatur bleibt offen)', function () {
      var pd = new PointerEvent('pointerdown', { bubbles: true, cancelable: true });
      var md = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      commentSendBtn.dispatchEvent(pd);
      commentSendBtn.dispatchEvent(md);
      return pd.defaultPrevented && md.defaultPrevented && Boolean(commentSendBtn.querySelector('.send-icon-plane'));
    });
    test('v9.3 Eigene Kommentare bearbeiten (Text, „bearbeitet“, ID bleibt) und löschen', function () {
      var ts = createEmptyStore();
      var n = addUserComment(ts, 's1', '  Erste Fassung ', 1000);
      var firstText = n.text;
      var same = editUserComment(ts, 's1', n.id, 'Erste Fassung', 2000);
      var noEditMark = same && !same.editedAt;
      var e = editUserComment(ts, 's1', n.id, 'Zweite Fassung', 3000);
      var empty = editUserComment(ts, 's1', n.id, '   ', 4000);
      var ok = firstText === 'Erste Fassung' && noEditMark && e.id === n.id && e.text === 'Zweite Fassung' && e.editedAt === 3000 && empty === null &&
        ts.userComments.s1.length === 1;
      var del = deleteUserComment(ts, 's1', n.id);
      return ok && del && !ts.userComments.s1 && addUserComment(ts, 's1', '   ') === null;
    });
    test('v9.4 Quick-Choice: bei Wiederholung andere Reihenfolge, richtige Antwort an anderer Stelle', function () {
      var allOk = true;
      [2, 3, 4].forEach(function (n) {
        var opts = []; for (var i = 0; i < n; i++) opts.push('O' + i);
        var slide = { id: 'q' + n, type: 'tap_choice', options: opts, correct_index: 1 };
        var ts = createEmptyStore();
        var prev = shuffleForSlide(ts, slide, Math.random);
        for (var k = 0; k < 40; k++) {
          var next = shuffleForSlide(ts, slide, Math.random);
          if (next.order.join() === prev.order.join() || next.displayCorrectIndex === prev.displayCorrectIndex) allOk = false;
          if (next.displayOptions[next.displayCorrectIndex] !== 'O1') allOk = false;
          prev = next;
        }
        // auch mit einem Zufall, der immer dasselbe liefert, greift der Rückfall
        var stuck = function () { return 0; };
        var a = shuffleForSlide(ts, slide, stuck), b = shuffleForSlide(ts, slide, stuck);
        if (a.order.join() === b.order.join() || a.displayCorrectIndex === b.displayCorrectIndex) allOk = false;
      });
      // gemerkt über Neuladen hinweg
      var ts2 = createEmptyStore();
      importDeckIntoStore(ts2, makeSyntheticDeck(1), { activate: true });
      var sl = ts2.decks[0].concepts[0].slides[1];
      var first = shuffleForSlide(ts2, sl, Math.random);
      saveStore(ts2, TEST_TMP_KEY);
      var re = loadStore(TEST_TMP_KEY);
      SafeStorage.removeItem(TEST_TMP_KEY);
      var again = shuffleForSlide(re, re.decks[0].concepts[0].slides[1], Math.random);
      return allOk && again.displayCorrectIndex !== first.displayCorrectIndex;
    });
    test('v9.5 Wiederholung im Feed zeigt die Optionen neu gemischt', function () {
      var ts = createEmptyStore();
      var src = { title: 'R', concepts: [
        { id: 'a', title: 'A', slides: [{ id: 'a1', type: 'tap_choice', text: 'Q?', options: ['w', 'x', 'y', 'z'], correct_index: 2, fix: 'y' }] },
        { id: 'b', title: 'B', slides: [{ id: 'b1', type: 'swipe', text: 'T', is_bullshit: false, fix: 'f' }] },
        { id: 'c', title: 'C', slides: [{ id: 'c1', type: 'swipe', text: 'T', is_bullshit: false, fix: 'f' }] },
        { id: 'd', title: 'D', slides: [{ id: 'd1', type: 'swipe', text: 'T', is_bullshit: false, fix: 'f' }] }
      ] };
      var d = importDeckIntoStore(ts, src, { activate: true }).deck;
      var T = Date.UTC(2026, 11, 1, 10);
      var sel = new FeedSelector(d, ts, { nowFn: function () { return T; } });
      var first = sel.next();
      recordAttemptInStore(ts, { conceptId: first.conceptId, slideId: first.slide.id, type: first.slide.type, result: 'wrong', now: T, sessionId: 'r' });
      sel.onAnswered(Object.assign({}, first, { isPretest: false }), 'wrong', '');
      var again = null;
      for (var i = 0; i < 6; i++) { var p = sel.next(); if (p.done) break; if (p.conceptId === first.conceptId) { again = p; break; } }
      return first.slide.type === 'tap_choice' && again && again.isRetry &&
        again.displayOptions.join() !== first.displayOptions.join() && again.displayCorrectIndex !== first.displayCorrectIndex;
    });
    test('v9.6 Hintergrund lebt: Funken flackern sanft, Scroll-Schwung deutlich stärker', function () {
      var sparks = orbs.filter(function (o) { return o.spark; });
      var calmPeriods = orbs.every(function (o) {
        var periodS = (Math.PI * 2) / o.twSpeed / 60;
        return periodS >= 2.5 && periodS <= 8.1 && o.twAmp > 0.3 && o.twAmp < 0.9;
      });
      return sparks.length === SPARK_COUNT && calmPeriods && FLOW_KICK >= 3 && FLOW_MAX >= 2 * FLOW_KICK;
    });

    test('v9.7 Sammlungen: Decks bündeln, Sammlung pausieren, auflösen ohne Datenverlust', function () {
      var ts = createEmptyStore();
      var col = createCollection(ts, 'Jura');
      var a = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true, collectionId: col.id }).deck;
      var b = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true, collectionId: col.id }).deck;
      var c = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true }).deck;
      var grouped = decksInCollection(ts, col.id).length === 2 && c.collectionId === null;
      col.inFeed = false;
      var paused = !isDeckActive(ts, a) && !isDeckActive(ts, b) && isDeckActive(ts, c);
      col.inFeed = true;
      saveStore(ts, TEST_TMP_KEY);
      var re = loadStore(TEST_TMP_KEY);
      SafeStorage.removeItem(TEST_TMP_KEY);
      var persisted = re.collections.length === 1 && re.collections[0].title === 'Jura' && re.decks[0].collectionId === col.id;
      removeCollection(re, col.id);
      var dissolved = re.collections.length === 0 && re.decks.length === 3 && re.decks.every(function (d) { return d.collectionId === null; });
      return grouped && paused && persisted && dissolved && /Sammlung 2/.test(createCollection(ts, '').title);
    });
    test('v9.8 Prüfungsdatum der Sammlung: gilt für alle Decks, neue Konzepte gemeinsam verteilt', function () {
      var ts = createEmptyStore();
      var col = createCollection(ts, 'Klausur');
      var start = new Date(2026, 11, 1, 10, 0, 0).getTime();
      col.examDate = localIsoDate(start + 3 * DAY_MS);
      var a = importDeckIntoStore(ts, makeSyntheticDeck(5), { activate: true, collectionId: col.id }).deck;
      var b = importDeckIntoStore(ts, makeSyntheticDeck(5), { activate: true, collectionId: col.id }).deck;
      var own = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true, collectionId: col.id }).deck;
      own.examDate = localIsoDate(start + 10 * DAY_MS);
      var sa = examScopeForDeck(a, ts), so = examScopeForDeck(own, ts);
      var plan = computeExamPlan(a, ts, start);
      var shared = sa.key === 'col:' + col.id && so.key === own.id && plan.newPerDay === 5 && plan.newCount === 10;
      var examAt = parseExamDate(col.examDate);
      var sel = new FeedSelector([a, b], ts, { nowFn: function () { return start; }, sessionId: 'x' });
      var introduced = 0, lateDue = false;
      for (var i = 0; i < 40; i++) {
        var p = sel.next();
        if (p.done) break;
        if (ensureConceptState(ts, p.conceptId).stage === 0) introduced++;
        var rec = recordAttemptInStore(ts, { conceptId: p.conceptId, slideId: p.slide.id, type: p.slide.type, result: 'correct', pretest: p.isPretest, now: start, sessionId: 'x' });
        sel.onAnswered(p, 'correct', '');
        if (rec.state.dueAt > examAt) lateDue = true;
      }
      return shared && introduced === 5 && !lateDue && computeCollectionPlan(col, ts, start).newCount === 5;
    });
    test('v9.9 Abgeschnittenes JSON wird erkannt, Fortsetzung sauber angehängt', function () {
      var full = STEP2_EXAMPLE;
      var cut = Math.floor(full.length * 0.6);
      var part1 = FENCE + 'json\n' + full.slice(0, cut);
      var part2 = FENCE + 'json\n' + full.slice(cut - 40) + '\n' + FENCE;
      var a = analyzeImportText(part1);
      var v = ImportValidator.validateSlideImport(part1);
      var joined = appendContinuation(part1, part2);
      var ok = analyzeImportText(joined).state === 'ok' && stripCodeFences(joined) === full;
      var dbl = analyzeImportText(full + '\n' + full).state === 'double';
      return a.state === 'truncated' && !v.ok && v.truncated && /abgeschnitten/.test(v.errors[0]) && ok && dbl;
    });
    test('v9.10 Lange Skripte in Teilen importieren (remaining), ohne Doppelungen', function () {
      var d = JSON.parse(STEP2_EXAMPLE);
      d.conceptList = [{ id: 'c1', title: 'A', sourceRef: 'S. 1' }, { id: 'c2', title: 'B', sourceRef: 'S. 2' }];
      var part1 = JSON.parse(JSON.stringify(d));
      part1.concepts = [d.concepts[0]];
      part1.remaining = 'c2';
      var v1 = ImportValidator.validateFullImport(JSON.stringify(part1));
      var ts = createEmptyStore();
      var deck = importDeckIntoStore(ts, v1.parsed, { activate: true }).deck;
      var known = {};
      deck.concepts.forEach(function (c) { known[c.sourceId] = true; });
      var part2 = JSON.parse(JSON.stringify(d));
      part2.remaining = '';
      var v2 = ImportValidator.validateFullImport(JSON.stringify(part2), { existingSourceIds: known });
      var res2 = importDeckIntoStore(ts, v2.parsed, { activate: true, appendToDeckId: deck.id });
      var noRemaining = JSON.parse(JSON.stringify(part1));
      noRemaining.remaining = '';
      var strict = ImportValidator.validateFullImport(JSON.stringify(noRemaining));
      return v1.ok && v1.pending.length === 1 && v1.pending[0].id === 'c2' &&
        v2.ok && v2.pending.length === 0 && res2.skipped.length === 1 && deck.concepts.length === 2 && !strict.ok;
    });
    test('v9.11 Datei-Import und großes Eingabefeld vorhanden', function () {
      var acc = fileJsonInputEl.getAttribute('accept') || '';
      return /\.json/.test(acc) && /\.txt/.test(acc) && step2InputEl.classList.contains('json-input') &&
        step2InputEl.getAttribute('maxlength') === null && Boolean(appendJsonBtn) && Boolean(pasteJsonBtn);
    });

    // ---- v9: Karten selbst bauen (A) & im Feed bearbeiten (D) ----
    function ownDeck(ts) { return createOwnDeck(ts, 'Eigene Karten', null); }
    test('A.1 Karte → Erklärung, Quiz mit Frage, freier Abruf; Erklärung wird Auflösung', function () {
      var ts = createEmptyStore(), d = ownDeck(ts);
      var r = saveCardToStore(ts, d, { question: 'Wann ist eine Maßnahme erforderlich?', answer: 'Wenn kein milderes, gleich wirksames Mittel existiert', wrongs: ['Wenn sie günstig ist'], explanation: 'Erforderlich heißt: das mildeste unter gleich wirksamen Mitteln.' });
      var roles = r.concept.slides.map(function (s) { return s.role; }).join();
      var ch = r.concept.slides[1], info = r.concept.slides[0];
      return roles === 'info,choice,recall' && ch.type === 'tap_choice' && ch.text === 'Wann ist eine Maßnahme erforderlich?' &&
        ch.options.length === 2 && ch.options[ch.correct_index] === 'Wenn kein milderes, gleich wirksames Mittel existiert' &&
        /mildeste/.test(ch.fix) && info.text === ch.options[0] && /mildeste/.test(info.subtext) &&
        r.concept.builder && r.concept.card.question && ensureConceptState(ts, r.concept.id).stage === 0;
    });
    test('A.2 Falsche Behauptung → Bullshit-Check und Fehler-Scan mit angetippter Stelle', function () {
      var ts = createEmptyStore(), d = ownDeck(ts);
      var claim = 'Eine Maßnahme ist erforderlich, wenn sie kostengünstig ist.';
      var sel = toggleWordSelection(toggleWordSelection(null, 6), 7);
      var ph = phraseFromSelection(claim, sel);
      var r = saveCardToStore(ts, d, { question: 'Q?', answer: 'A', wrongs: ['B'], falseClaim: claim, wrongPhrase: ph.phrase, wrongOccurrence: ph.occurrence });
      var sw = r.concept.slides.filter(function (s) { return s.role === 'claim'; })[0];
      var sc = r.concept.slides.filter(function (s) { return s.role === 'scan'; })[0];
      var parts = claim.split(/(\s+)/);
      return ph.phrase === 'kostengünstig ist' && sw && sw.is_bullshit === true && sc &&
        evaluateTapError(sc, parts.indexOf('kostengünstig')) && !evaluateTapError(sc, parts.indexOf('Maßnahme'));
    });
    test('A.3 Ohne falsche Antworten: Antworten anderer Karten als Optionen; sonst klare Meldung', function () {
      var ts = createEmptyStore(), d = ownDeck(ts);
      var lonely = validateCard({ question: 'Q1?', answer: 'A1' }, d, null);
      saveCardToStore(ts, d, { question: 'Q1?', answer: 'A1', wrongs: ['X'] });
      saveCardToStore(ts, d, { question: 'Q2?', answer: 'A2', wrongs: ['Y'] });
      var ok = validateCard({ question: 'Q3?', answer: 'A3' }, d, null);
      var r = saveCardToStore(ts, d, { question: 'Q3?', answer: 'A3' });
      var ch = r.concept.slides[1];
      return lonely.length === 1 && /falsche Antwort/.test(lonely[0]) && ok.length === 0 &&
        ch.options.length === 3 && ch.options.indexOf('A1') !== -1 && ch.options.indexOf('A2') !== -1 && ch.autoDistractors;
    });
    test('D.1 Karte bearbeiten: gleiche Slide-IDs, Lernstand bleibt, entfallene Varianten verschwinden', function () {
      var ts = createEmptyStore(), d = ownDeck(ts);
      var r = saveCardToStore(ts, d, { question: 'Q?', answer: 'A', wrongs: ['B'], falseClaim: 'Falsch ist das hier.' });
      var choiceId = r.concept.slides[1].id, claimId = r.concept.slides[3].id;
      ts.userComments[claimId] = [{ id: 'n', author: '@du', text: 'x' }];
      ts.userComments[choiceId] = [{ id: 'm', author: '@du', text: 'bleibt' }];
      ts.conceptStates[r.concept.id] = normalizeConceptState(r.concept.id, { stage: 2 });
      var e = saveCardToStore(ts, d, { question: 'Neue Frage?', answer: 'A', wrongs: ['B', 'C'], falseClaim: '' }, r.concept.id);
      return !e.created && e.concept.slides.length === 3 && e.concept.slides[1].id === choiceId && e.concept.slides[1].options.length === 3 &&
        e.removed.indexOf(claimId) !== -1 && !ts.userComments[claimId] && ts.userComments[choiceId] &&
        ts.conceptStates[r.concept.id].stage === 2 && e.concept.title === 'Neue Frage?' && d.concepts.length === 1;
    });
    test('D.2 Variante zu einem KI-Konzept: Quiz + Abruf dazu, keine zweite Erklärung', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, createDemoDeckSource(), { activate: true }).deck;
      var c = d.concepts[0], before = c.slides.length;
      var added = addVariantToConcept(ts, d, c, { question: 'Neue Frage?', answer: 'Antwort', wrongs: ['Falsch'] });
      return added.length === 2 && c.slides.length === before + 2 && added.every(function (s) { return !s.builder && s.type !== 'info'; }) &&
        c.slides.filter(function (s) { return s.type === 'info'; }).length === 1;
    });
    test('D.3 Einzelne Slide bearbeiten – mit Prüfung (Fehlerstelle, falsche Antworten)', function () {
      var te = { type: 'tap_error', text: 'Der Hund bellt.', wrong_phrase: 'Hund', fix: '' };
      var bad = applySlideEdit(te, { text: 'Die Katze miaut.', wrong_phrase: 'Hund' });
      var good = applySlideEdit(te, { text: 'Die Katze miaut laut.', wrong_phrase: 'laut', fix: 'leise' });
      var tc = { type: 'tap_choice', text: 'F?', options: ['a', 'b'], correct_index: 0 };
      var noWrong = applySlideEdit(tc, { text: 'F?', answer: 'a', wrongs: ['', ' '] });
      var sw = { type: 'swipe', text: 'T', is_bullshit: false };
      applySlideEdit(sw, { text: 'Neu', is_bullshit: true, fix: 'f' });
      return bad.length === 1 && te.text === 'Die Katze miaut laut.' && te.wrong_phrase === 'laut' && good.length === 0 &&
        noWrong.length === 1 && tc.options.join() === 'a,b' && sw.is_bullshit === true && sw.text === 'Neu';
    });
    test('D.4 Löschen: Slide weg, letzte Slide nimmt das Konzept samt Lernstand mit', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true }).deck;
      var c = d.concepts[0], s0 = c.slides[0];
      ts.userComments[s0.id] = [{ id: 'x', text: 't' }];
      recordAttemptInStore(ts, { conceptId: c.id, slideId: s0.id, type: s0.type, result: 'correct', now: 1, sessionId: 's' });
      var r1 = deleteSlideFromStore(ts, d, c.id, s0.id);
      deleteSlideFromStore(ts, d, c.id, c.slides[0].id);
      var r3 = deleteSlideFromStore(ts, d, c.id, c.slides[0].id);
      var own = ownDeck(ts);
      var card = saveCardToStore(ts, own, { question: 'Q?', answer: 'A', wrongs: ['B'] });
      var r4 = deleteSlideFromStore(ts, own, card.concept.id, card.concept.slides[1].id);
      return !r1.conceptRemoved && !ts.userComments[s0.id] && r3.conceptRemoved && d.concepts.length === 1 &&
        !ts.conceptStates[c.id] && ts.attempts.every(function (a) { return a.conceptId !== c.id; }) &&
        r4.conceptRemoved && own.concepts.length === 0;
    });
    test('D.5 Falsche Stelle antippen: Bereich wächst/schrumpft, doppelte Wörter richtig zugeordnet', function () {
      var t = 'Der Hund beißt den Hund';
      var second = phraseFromSelection(t, toggleWordSelection(null, 4));
      var grow = toggleWordSelection(toggleWordSelection(null, 1), 2);
      var shrink = toggleWordSelection(grow, 1);
      var back = selectionFromPhrase(t, 'Hund', 2);
      return second.phrase === 'Hund' && second.occurrence === 2 && grow.start === 1 && grow.end === 2 &&
        shrink.start === 2 && shrink.end === 2 && back.start === 4 && phraseFromSelection(t, grow).phrase === 'Hund beißt';
    });
    test('D.6 Neue Karte erscheint im laufenden Feed – ohne Neustart, auch deckübergreifend', function () {
      var ts = createEmptyStore();
      var a = importDeckIntoStore(ts, makeSyntheticDeck(1), { activate: true }).deck;
      var b = ownDeck(ts);
      var sel = new FeedSelector([a, b], ts, { nowFn: function () { return 1000; } });
      var p1 = sel.next();
      recordAttemptInStore(ts, { conceptId: p1.conceptId, slideId: p1.slide.id, type: p1.slide.type, result: 'correct', now: 1000, sessionId: 's' });
      var idle = sel.next().done;
      var card = saveCardToStore(ts, b, { question: 'Neu?', answer: 'Ja', wrongs: ['Nein'] });
      var reg = sel.registerConcept(card.concept, b);
      var p2 = sel.next();
      return idle && reg && !p2.done && p2.conceptId === card.concept.id && p2.deckId === b.id;
    });
    test('D.7 Langer Druck: Menü „Bearbeiten · Variante · Löschen“ passt zur Slide', function () {
      var ts = store;
      var deck = getFeedDecks()[0];
      var c = deck && deck.concepts[0];
      if (!c) return false;
      var item = { slide: c.slides[1] || c.slides[0], conceptId: c.id, deckId: deck.id, conceptTitle: c.title, resolved: false };
      // Die Tests laufen im geöffneten Menü – dort öffnet sich das Aktionsmenü absichtlich nicht; kurz „draußen“ prüfen
      var modalWasOpen = isModalOpen;
      isModalOpen = false;
      openSlideActions(item);
      var labels = Array.prototype.map.call(actionsListEl.querySelectorAll('[data-slide-action]'), function (b) { return b.dataset.slideAction; }).join();
      var open = isActionsOpen && actionsOverlayEl.classList.contains('is-open');
      closeSlideActions();
      isModalOpen = modalWasOpen;
      var synth = itemContext({ slide: { id: 'cross::x', synthetic: true, type: 'tap_choice' } }) === null;
      return open && (labels === 'edit-slide,add-variant,new-card,delete' || labels === 'edit-card,new-card,delete') && !isActionsOpen && synth && ts === store && LONG_PRESS_MS >= 400;
    });
    test('D.8 Sicherheit: Eingaben im Editor werden nur als Text gezeigt', function () {
      var X = '"><img src=x onerror="window.__bfXss=1">';
      openEditor({ mode: 'card-edit', deckId: 'x', conceptId: 'y', card: { question: X, answer: X, wrongs: [X], explanation: X, falseClaim: X + ' wort' } });
      var bad = editorCardEl.querySelectorAll('img, script, [onerror]').length;
      var kept = editorState.fields.answer === X && editorCardEl.querySelector('[data-field="answer"]').textContent === X;
      closeEditor();
      return bad === 0 && kept && !window.__bfXss;
    });

    test('D.9 Schreibfeld über der Tastatur: Weiter-Kette, Kacheln zeigen den ganzen Text', function () {
      openEditor({ mode: 'card-new', deckId: '__NEW__', card: null });
      var startsOnQuestion = composerKey === 'question' && composerEl.classList.contains('is-open');
      composerInputEl.value = 'Eine ziemlich lange Frage, die früher im Feld abgeschnitten worden wäre?';
      composerInputEl.dispatchEvent(new Event('input'));
      var slotText = editorCardEl.querySelector('[data-field="question"]').textContent;
      composerInputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      var movedOn = composerKey === 'answer' && composerInputEl.value === '';
      var nextDown = new PointerEvent('pointerdown', { bubbles: true, cancelable: true });
      composerNextBtn.dispatchEvent(nextDown);
      composerDoneBtn.click();
      var closed = composerKey === null && composerEl.classList.contains('is-hidden');
      var kept = editorState.fields.question.length > 40;
      closeEditor();
      return startsOnQuestion && /abgeschnitten worden wäre\?$/.test(slotText) && movedOn && nextDown.defaultPrevented && closed && kept;
    });
    test('D.10 Tastaturhöhe: Schreibfeld sitzt direkt über der Tastatur (iOS und Android)', function () {
      return keyboardOffset(812, 500, 0) === 312 && keyboardOffset(812, 500, 100) === 212 &&
        keyboardOffset(812, 812, 0) === 0 && keyboardOffset(500, 500, 0) === 0 &&
        /interactive-widget=resizes-content/.test(document.querySelector('meta[name="viewport"]').content);
    });

    test('v9.12 Updates: CSS und JS mit derselben Versionskennung (kein Mischmasch alt/neu)', function () {
      var css = document.querySelector('link[rel="stylesheet"]').getAttribute('href');
      var js = document.querySelector('script[src*="app.js"]').getAttribute('src');
      var pwa = document.querySelector('script[src*="pwa.js"]').getAttribute('src');
      var v = (css.match(/\?v=([\w.-]+)$/) || [])[1];
      return Boolean(v) && js === 'js/app.js?v=' + v && pwa === 'js/pwa.js?v=' + v;
    });

    // ---- v10: Hä? und Merken gehören zur Karte ----
    test('v10.1 Hä?/Merken markieren genau eine Karte – andere Fragen desselben Themas bleiben frei', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(1), { activate: true }).deck;
      var c = d.concepts[0], st = ensureConceptState(ts, c.id);
      setSlideMark(st, 'huh', c.slides[1].id, true);
      setSlideMark(st, 'saved', c.slides[2].id, true);
      saveStore(ts, TEST_TMP_KEY);
      var re = loadStore(TEST_TMP_KEY);
      SafeStorage.removeItem(TEST_TMP_KEY);
      var rs = re.conceptStates[c.id];
      var off = setSlideMark(rs, 'huh', c.slides[1].id, false);
      return isSlideMarked(st, 'huh', c.slides[1].id) && !isSlideMarked(st, 'huh', c.slides[0].id) && !isSlideMarked(st, 'huh', c.slides[2].id) &&
        isSlideMarked(rs, 'saved', c.slides[2].id) && !isSlideMarked(rs, 'saved', c.slides[1].id) &&
        off === false && rs.huh === false && rs.saved === true;
    });
    test('v10.2 Gemeldeter Fehler: nach Neuladen leuchtet Hä? nur an der markierten Karte', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(5), { activate: true }).deck;
      var sel = new FeedSelector(d, ts, { nowFn: function () { return 1000; } });
      sel.next(); sel.next();
      var third = sel.next();
      setSlideMark(ensureConceptState(ts, third.conceptId), 'huh', third.slide.id, true);
      sel.scheduleRetry(third.conceptId, third.slide.id);
      saveStore(ts, TEST_TMP_KEY);
      var re = loadStore(TEST_TMP_KEY);
      SafeStorage.removeItem(TEST_TMP_KEY);
      var sel2 = new FeedSelector(re.decks[0], re, { nowFn: function () { return 2000; } });
      var first = sel2.next();
      var stR = re.conceptStates[third.conceptId];
      // Wie gemeldet kommt das Thema zuerst wieder (als andere Frage) – die Markierung bleibt aber an der Ursprungskarte
      return first.conceptId === third.conceptId && first.slide.id !== third.slide.id &&
        !isSlideMarked(stR, 'huh', first.slide.id) && isSlideMarked(stR, 'huh', third.slide.id);
    });
    test('v10.3 Alte Stände (Hä? pro Thema) werden auf eine Karte übertragen', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, createDemoDeckSource(), { activate: true }).deck;
      var c = d.concepts[0];
      ts.conceptStates[c.id] = { conceptId: c.id, stage: 1, huh: true, saved: true };
      saveStore(ts, TEST_TMP_KEY);
      var re = loadStore(TEST_TMP_KEY);
      SafeStorage.removeItem(TEST_TMP_KEY);
      var st = re.conceptStates[c.id];
      var firstQuestion = c.slides.filter(function (s) { return s.type !== 'info'; })[0];
      return markedSlideIds(st, 'huh').length === 1 && isSlideMarked(st, 'huh', firstQuestion.id) &&
        markedSlideIds(st, 'saved').length === 1 && st.stage === 1;
    });
    test('v10.4 Gelöschte Karte nimmt ihre Hä?-Markierung mit', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(1), { activate: true }).deck;
      var c = d.concepts[0], st = ensureConceptState(ts, c.id);
      setSlideMark(st, 'huh', c.slides[0].id, true);
      setSlideMark(st, 'huh', c.slides[1].id, true);
      deleteSlideFromStore(ts, d, c.id, c.slides[0].id);
      var st2 = ts.conceptStates[c.id];
      return markedSlideIds(st2, 'huh').length === 1 && st2.huh === true;
    });

    test('v10.5 Zurück-Taste schließt immer die oberste Ebene (Schreibfeld → Editor → …)', function () {
      var base = desiredNavDepth();
      openEditor({ mode: 'card-new', deckId: '__NEW__', card: null });
      var withEditor = desiredNavDepth();
      var c1 = closeTopLayer();
      var afterFirst = desiredNavDepth();
      var composerClosedFirst = composerKey === null && isEditorOpen;
      var c2 = closeTopLayer();
      return withEditor === base + 2 && c1 && afterFirst === base + 1 && composerClosedFirst && c2 && !isEditorOpen && desiredNavDepth() === base;
    });

    // ---- v10: Belohnung, Farbe, Aufwärmer, Sprechblasen ----
    function warmDeck(n, solidCount) {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(n), { activate: true }).deck;
      for (var i = 0; i < solidCount; i++) {
        var st = ensureConceptState(ts, d.concepts[i].id);
        st.stage = 3; st.dueAt = 9e15; st.lastSeenAt = 1;
      }
      return { ts: ts, d: d };
    }
    test('v10.14 Hä?-Tab und zurück: Feed bleibt auf derselben Karte, Zähler und Wiederholungen bleiben', function () {
      if (currentMode !== 'feed') returnToFeed();
      if (!feedSelector || !feedItems.length || feedDirty) buildFeed('feed', false);
      var items = feedItems, idx = currentIndex, sel = feedSelector, sid = currentSessionId, stats = sessionStats;
      var node = feedTrackEl.children[idx];
      buildFeed('huh', false);
      var inTab = currentMode === 'huh' && feedItems !== items;
      var back = returnToFeed();
      var ok = inTab && back && currentMode === 'feed' && feedItems === items && currentIndex === idx && feedSelector === sel &&
        currentSessionId === sid && sessionStats === stats && feedTrackEl.children[idx] === node;
      // Tab „Feed“ im Feed baut nichts neu auf
      document.querySelector('.mode-tab[data-mode="feed"]').click();
      return ok && feedSelector === sel && feedItems === items;
    });
    test('v10.15 Hä? im Tab entfernen: Karte bleibt stehen, kein Sprung an den Anfang', function () {
      if (currentMode !== 'feed') returnToFeed();
      var content = feedItems.filter(isContentItem);
      if (content.length < 1) return false;
      var a = content[0], b = content[content.length - 1];
      var stA = ensureConceptState(store, a.conceptId), stB = ensureConceptState(store, b.conceptId);
      var hadA = isSlideMarked(stA, 'huh', a.slide.id), hadB = isSlideMarked(stB, 'huh', b.slide.id);
      setSlideMark(stA, 'huh', a.slide.id, true);
      setSlideMark(stB, 'huh', b.slide.id, true);
      buildFeed('huh', false);
      var pos = -1;
      for (var i = 0; i < feedItems.length; i++) if (feedItems[i].slide.id === b.slide.id) pos = i;
      if (pos < 0) return false;
      snapToIndex(pos, false);
      var count = feedItems.length;
      railHuhBtn.click();
      var ok = currentMode === 'huh' && currentIndex === pos && feedItems.length === count &&
        !isSlideMarked(ensureConceptState(store, b.conceptId), 'huh', b.slide.id) && !railHuhBtn.classList.contains('is-huh-active');
      buildFeed('huh', false);
      var gone = feedItems.every(function (it) { return it.slide.id !== b.slide.id; });
      setSlideMark(ensureConceptState(store, a.conceptId), 'huh', a.slide.id, hadA);
      setSlideMark(ensureConceptState(store, b.conceptId), 'huh', b.slide.id, hadB);
      saveStore(store, STORE_KEY);
      returnToFeed();
      updateModeBadges();
      return ok && gone && currentMode === 'feed';
    });
    test('v10.16 „Heute“ zählt den ganzen Tag – auch über Schließen und Neuöffnen hinweg', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(3), { activate: true }).deck;
      var day = new Date(2026, 11, 3, 0, 0, 0).getTime();
      var c0 = d.concepts[0].id, c1 = d.concepts[1].id;
      // gestern: zählt nicht
      recordAttemptInStore(ts, { conceptId: c1, slideId: 'x', type: 'tap_choice', result: 'correct', now: day - 3600000, sessionId: 'gestern' });
      // morgens (Sitzung 1), abends nach Neuöffnen (Sitzung 2)
      recordAttemptInStore(ts, { conceptId: c0, slideId: 'a', type: 'tap_choice', result: 'correct', now: day + 8 * 3600000, sessionId: 'morgens' });
      recordAttemptInStore(ts, { conceptId: c0, slideId: 'b', type: 'swipe', result: 'wrong', now: day + 8 * 3600000 + 60000, sessionId: 'morgens' });
      recordAttemptInStore(ts, { conceptId: c1, slideId: 'c', type: 'tap_choice', result: 'correct', now: day + 20 * 3600000, sessionId: 'abends' });
      recordAttemptInStore(ts, { conceptId: c1, slideId: 'd', type: 'swipe', result: 'wrong', pretest: true, now: day + 20 * 3600000, sessionId: 'abends' });
      recordAttemptInStore(ts, { conceptId: c1, slideId: 'e', type: 'swipe', result: 'correct', special: 'warmup', now: day + 20 * 3600000, sessionId: 'abends' });
      saveStore(ts, TEST_TMP_KEY);
      var re = loadStore(TEST_TMP_KEY);
      SafeStorage.removeItem(TEST_TMP_KEY);
      var t = todayStats(re, day + 21 * 3600000);
      var start = dayStartProgress([re.decks[0]], re, t);
      return t.answered === 3 && t.correct === 2 && t.newLearned === 1 &&
        t.startStages[c0] === 0 && t.startStages[c1] === 1 &&
        start.never === 2 && start.shaky === 1 && todayLine(t) === '3 Antworten, 2 richtig.';
    });
    // ---- v11: KI-Import ----
    test('v11.1 PDF-Seiten zählen: „/Type /Page“ zählt, „/Pages“ nicht', function () {
      var pdf = '%PDF-1.7 1 0 obj << /Type /Catalog /Pages 2 0 R >> 2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] >> ' +
        '3 0 obj << /Type /Page >> 4 0 obj << /Type/Page >> 5 0 obj <</Type /Page/Parent 2 0 R>>';
      return countPdfPagesFromBinary(pdf) === 3 && countPdfPagesFromBinary('kein pdf') === 1;
    });
    test('v11.2 Anfrage an den Server: Code, Gliederungs- und Karten-Auftrag, Dateien ohne Namen', function () {
      var saved = settings.aiCode;
      settings.aiCode = 'TEST-CODE';
      var p = aiBuildPayload([{ name: 'geheim.jpg', thumb: 'data:x', kind: 'image', mediaType: 'image/jpeg', data: 'QUJD', pages: 1 }]);
      settings.aiCode = saved;
      var f = p.files[0];
      return p.code === 'TEST-CODE' && Object.keys(p).sort().join(',') === 'cardsPrompt,code,files,outlinePrompt' &&
        p.outlinePrompt.indexOf('conceptList') !== -1 && p.outlinePrompt.indexOf('Foto N') !== -1 &&
        p.cardsPrompt.indexOf('{{KONZEPTE}}') !== -1 &&
        Object.keys(f).sort().join(',') === 'data,mediaType' && f.data === 'QUJD' && JSON.stringify(p).indexOf('geheim') === -1;
    });
    test('v11.5 Karten-Auftrag übernimmt Regeln und Schema aus dem Import-Prompt (eine Quelle)', function () {
      var c = AI_CARDS_PROMPT;
      return c.indexOf('PFLICHTREGELN:') !== -1 && c.indexOf('KLAUSURNAHE AUFGABEN') !== -1 &&
        c.indexOf('"type": "recall"') !== -1 && c.indexOf('"type": "tap_error"') !== -1 &&
        c.indexOf('"remaining"') === -1 && c.indexOf('"conceptList"') === -1 && /"concepts": \[\n    \{/.test(c);
    });
    function aiTestDeck(n) {
      var concepts = [];
      for (var i = 1; i <= n; i++) {
        concepts.push({ id: 'c' + i, title: 'Thema ' + i, sourceRef: 'Kap. ' + i, slides: [
          { id: 'c' + i + 's1', type: 'info', text: 'Kernpunkt ' + i, subtext: 'Erklärung.', sourceRef: 'Kap. ' + i },
          { id: 'c' + i + 's2', type: 'swipe', text: 'Aussage ' + i + '.', is_bullshit: false, fix: 'Stimmt so.', sourceRef: 'Kap. ' + i },
          { id: 'c' + i + 's3', type: 'recall', prompt: 'Erkläre ' + i + '?', answer: 'Antwort ' + i + '.', keypoints: ['Punkt A', 'Punkt B'], sourceRef: 'Kap. ' + i }
        ] });
      }
      return { title: 'T', conceptList: concepts.map(function (c) { return { id: c.id, title: c.title, sourceRef: c.sourceRef }; }), concepts: concepts };
    }
    test('v11.6 Fehlertolerant: Unrettbares fällt mit Grund heraus, der Rest kommt ins Deck', function () {
      var src = aiTestDeck(3), good = src.concepts, list = src.conceptList;
      var broken = JSON.parse(JSON.stringify(good[1]));
      broken.slides = [{ id: 'x1', type: 'swipe', text: '', is_bullshit: true }, { id: 'x2', type: 'quatsch', text: 'a' }];
      var r = aiPrepareDeck({ title: 'T', conceptList: list, concepts: [good[0], broken, good[2]] });
      var all = aiPrepareDeck({ title: 'T', conceptList: list, concepts: good });
      return r.parsed && r.parsed.concepts.length === 2 && r.dropped.length === 1 && r.dropped[0].title === good[1].title &&
        /keine brauchbaren Karten/.test(r.dropped[0].reason) &&
        all.parsed && all.parsed.concepts.length === 3 && all.dropped.length === 0 && all.repaired === 0 && aiPrepareDeck(null).parsed === null;
    });
    test('v11.7 Vorschau: abgewählte Themen bleiben draußen, neues Deck mit eigenem Namen', function () {
      var src = aiTestDeck(3);
      var prep = aiPrepareDeck({ title: 'Vorschau-Test', conceptList: src.conceptList, concepts: src.concepts });
      var before = store.decks.length, wasOpen = isModalOpen;
      aiResult = { parsed: prep.parsed, dropped: [{ title: 'Kaputtes Thema', reason: 'zu wenige Karten' }], repaired: 2 };
      aiShowPreview();
      var statsAll = aiPreviewStatsEl.textContent;
      aiPreviewListEl.querySelector('[data-ai-concept="1"]').checked = false;
      aiUpdatePreviewStats();
      var statsTwo = aiPreviewStatsEl.textContent;
      var note = aiPreviewNoteEl.textContent;
      aiTitleInputEl.value = 'Vorschau-Test (bitte löschen)';
      aiAccept();
      var deck = store.decks[store.decks.length - 1];
      var ok = store.decks.length === before + 1 && deck.title === 'Vorschau-Test (bitte löschen)' && deck.concepts.length === 2 &&
        /^3 Themen/.test(statsAll) && /^2 Themen/.test(statsTwo) && aiPreviewEl.hidden && /Kaputtes Thema \(zu wenige Karten\)/.test(note) && /2 Karten wurden automatisch repariert/.test(note);
      deleteDeckFromStore(store, deck.id);
      saveStore(store, STORE_KEY);
      if (wasOpen && !isModalOpen) openModal('settings');
      return ok;
    });
    test('v11.3 Verständliche Fehlermeldungen (Code, Limit, Überlastung, Ablehnung)', function () {
      var lim = aiErrorMessage(429, { error: 'limit_reached', quota: { used: 48, limit: 50 }, cost: 5 });
      return /Einladungscode/.test(aiErrorMessage(401, { error: 'invalid_code' })) &&
        /48 von 50/.test(lim) && /5/.test(lim) &&
        /keine Seiten berechnet/.test(aiErrorMessage(503, { error: 'ai_busy' })) &&
        /abgelehnt/.test(aiErrorMessage(422, { error: 'refused' })) &&
        /500/.test(aiErrorMessage(500, {}));
    });
    test('v11.4 KI-Bereich: Kamera, PDF, Datenschutz-Häkchen, Server darf angesprochen werden', function () {
      var csp = (document.querySelector('meta[http-equiv="Content-Security-Policy"]') || {}).content || '';
      var link = document.querySelector('.ai-consent a[href="datenschutz.html"]');
      return Boolean(aiCameraInputEl.getAttribute('capture')) && /application\/pdf/.test(aiPickInputEl.accept) &&
        Boolean(link) && /connect-src 'self' https:\/\/\*\.workers\.dev/.test(csp) && aiQuotaText({ used: 12, limit: 50 }) === 'Noch 38 von 50 Seiten';
    });
    test('v11.8 Erinnerungen: an den Server gehen nur Zeiten und Zahlen (fällig, zuletzt gelernt, Prüfung)', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(4), { activate: true }).deck;
      var now = Date.UTC(2026, 11, 10, 12, 0, 0);
      var c = d.concepts;
      ensureConceptState(ts, c[0].id).stage = 1; ts.conceptStates[c[0].id].dueAt = now - 1000;
      ensureConceptState(ts, c[1].id).stage = 3; ts.conceptStates[c[1].id].dueAt = now + 5 * 86400000;
      d.examDate = '2026-12-20';
      recordAttemptInStore(ts, { conceptId: c[2].id, slideId: c[2].slides[0].id, type: 'swipe', result: 'correct', now: now - 3600000, sessionId: 's' });
      var data = pushCollectData(ts, [d], now);
      var json = JSON.stringify(data);
      return data.due.length >= 2 && data.due[0] === now - 1000 && data.lastLearned === now - 3600000 &&
        data.exams.length === 1 && data.exams[0].open === 3 && data.exams[0].at === parseExamDate('2026-12-20') &&
        json.indexOf('Konzept') === -1 && json.indexOf(d.title) === -1;
    });
    test('v11.9 Erinnerungs-Einstellungen: Uhrzeit 6–22 Uhr, Standard 19 Uhr, Prüfung/Pause an', function () {
      var opts = pushHourSelectEl.querySelectorAll('option');
      var fresh = (function () { var saved = SafeStorage.getItem(SETTINGS_KEY); SafeStorage.removeItem(SETTINGS_KEY); var f = loadSettings(); if (saved !== null) SafeStorage.setItem(SETTINGS_KEY, saved); return f; })();
      return opts.length === 17 && opts[0].textContent === '06:00 Uhr' && opts[16].value === '22' &&
        fresh.pushOn === false && fresh.pushHour === 19 && fresh.pushExam === true && fresh.pushPause === true &&
        typeof pushSupported() === 'boolean' && /Home-Bildschirm|Browser/.test(pushUnsupportedText());
    });
    // ---- v12: Sicherung & Papierkorb ----
    test('v12.1 Sicherungsdatei: alles drin (Decks, Lernstand, Einstellungen), aber kein Einladungscode', function () {
      var ts = createEmptyStore();
      importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true });
      var p = backupPayload(ts, { sound: false, readingSpeed: 1.25, aiCode: 'GEHEIM-1', pushHour: 8, pushOn: true }, Date.UTC(2026, 11, 10, 9, 0, 0));
      var txt = JSON.stringify(p);
      return p.app === 'BrainFeed' && p.format === 1 && p.store.decks.length === 1 && p.settings.sound === false && p.settings.pushHour === 8 &&
        txt.indexOf('GEHEIM-1') === -1 && !('pushOn' in p.settings) && /^BrainFeed-Sicherung-\d{4}-\d{2}-\d{2}\.json$/.test(backupFileName(Date.now()));
    });
    test('v12.2 Sicherung laden: prüft die Datei, zeigt eine Zusammenfassung, lehnt Fremdes ab', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(3), { activate: true }).deck;
      recordAttemptInStore(ts, { conceptId: d.concepts[0].id, slideId: d.concepts[0].slides[0].id, type: 'swipe', result: 'correct', now: 1000, sessionId: 's' });
      var at = Date.UTC(2026, 11, 10, 13, 30, 0);
      var ok = parseBackupText(JSON.stringify(backupPayload(ts, {}, at)));
      var raw = parseBackupText(JSON.stringify(ts));
      var bad = parseBackupText('{ kaputt');
      var foreign = parseBackupText('{"hallo": 1}');
      return ok.ok && ok.summary.decks === 1 && ok.summary.concepts === 3 && ok.summary.attempts === 1 &&
        /^Sicherung vom \d{2}\.12\.2026, \d{2}:30 Uhr · 1 Deck · 3 Themen · 1 Antwort$/.test(backupSummaryText(ok)) &&
        raw.ok && /^Gerettete Daten/.test(backupSummaryText(raw)) &&
        !bad.ok && /kein lesbares JSON/.test(bad.error) && !foreign.ok && /keine BrainFeed-Sicherung/.test(foreign.error);
    });
    test('v12.3 Papierkorb: gelöschtes Deck kommt samt Lernstand, Markierungen und Kommentaren zurück', function () {
      var ts = createEmptyStore();
      var keep = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true }).deck;
      var d = importDeckIntoStore(ts, makeSyntheticDeck(3), { activate: true }).deck;
      var c = d.concepts[1], sl = c.slides[0];
      recordAttemptInStore(ts, { conceptId: c.id, slideId: sl.id, type: 'swipe', result: 'correct', now: 5000, sessionId: 's' });
      setSlideMark(ensureConceptState(ts, c.id), 'huh', sl.id, true);
      addUserComment(ts, sl.id, 'Merksatz', 6000);
      var before = JSON.stringify({ st: ts.conceptStates[c.id], com: ts.userComments[sl.id], n: ts.attempts.length });
      var b = makeTrashBundle(ts, d.id);
      deleteDeckFromStore(ts, d.id);
      var gone = ts.decks.length === 1 && !ts.conceptStates[c.id] && ts.attempts.length === 0;
      var ok = restoreTrashBundle(ts, b);
      var after = JSON.stringify({ st: ts.conceptStates[c.id], com: ts.userComments[sl.id], n: ts.attempts.length });
      return b && b.title === d.title && b.conceptCount === 3 && gone && ok && ts.decks.length === 2 && before === after &&
        isSlideMarked(ts.conceptStates[c.id], 'huh', sl.id) && !restoreTrashBundle(ts, b) && keep.id !== d.id;
    });
    test('v12.4 Einstellungen haben einen eigenen Tab (Sicherung, Papierkorb, Erinnerungen, Signale, Tests)', function () {
      var tabs = Array.prototype.map.call(document.querySelectorAll('.modal-tab-btn'), function (b) { return b.dataset.modalTab; }).join(',');
      var panel = document.getElementById('panelSettings');
      return tabs === 'decks,import,stats,settings' && panel.contains(document.getElementById('backupBox')) && panel.contains(document.getElementById('trashBox')) &&
        panel.contains(document.getElementById('pushBox')) && panel.contains(document.getElementById('settingsBox')) &&
        panel.contains(document.getElementById('runAllTestsBtn')) && !document.getElementById('panelTests') &&
        !document.getElementById('panelDecks').contains(document.getElementById('pushBox'));
    });
    test('v12.5 Erinnerung ans Sichern: erst ab 20 Antworten, dann alle 14 Tage', function () {
      var now = Date.UTC(2026, 11, 10, 12, 0, 0);
      return backupStatusText(null, now) === 'Noch keine Sicherung gespeichert.' &&
        backupStatusText(now - 3600000, now) === 'Letzte Sicherung: heute.' &&
        backupStatusText(now - DAY_MS, now) === 'Letzte Sicherung: gestern.' &&
        backupStatusText(now - 16 * DAY_MS, now) === 'Letzte Sicherung: vor 16 Tagen – Zeit für eine neue.';
    });
    test('v12.6 Unlesbare Daten werden beiseitegelegt statt überschrieben', function () {
      var saved = SafeStorage.getItem(RESCUE_KEY);
      rescueRawData('{"decks": [kaputt');
      var ok = SafeStorage.getItem(RESCUE_KEY) === '{"decks": [kaputt' && parseStoreText('{"decks": [kaputt') === null;
      if (saved !== null) SafeStorage.setItem(RESCUE_KEY, saved); else SafeStorage.removeItem(RESCUE_KEY);
      return ok && Boolean(document.getElementById('fatalSaveBtn'));
    });
    test('v12.7 Kaputte Sicherung: falsche Felder werden repariert oder verworfen, nichts stürzt ab', function () {
      var bad = {
        decks: [{ id: 'd1', title: 'X', concepts: [{ id: 'c1', title: 'K', slides: [
          { id: 's1', type: 'tap_choice', text: 'Frage', options: 'kein Array', correct_index: 0 },
          { id: 's2', type: 'tap_choice', text: 'Frage', options: ['A', 2, null], correct_index: '1' },
          { id: 's3', type: 'recall', prompt: 42, answer: 'a', keypoints: 'kein Array' },
          { id: 's4', type: 'swipe', text: 'Satz', is_bullshit: 'true', comments: [null, { text: 'ok' }, 5] }
        ] }] }],
        conceptStates: JSON.parse('{"__proto__": {"stage": 3}, "c1": {"stage": 1}}'),
        attempts: [null, 'x', { conceptId: 'c1', timestamp: 5 }, { conceptId: 7, timestamp: 1 }],
        userComments: { s4: [null, { text: 'Notiz' }], s2: 'kein Array' },
        slideSeenAt: { s1: 'gestern', s2: 100 },
        choiceOrders: { s2: [0, 'x'] }
      };
      var st = parseStoreText(JSON.stringify(bad));
      var slides = st.decks[0].concepts[0].slides;
      var byId = {}; slides.forEach(function (x) { byId[x.id] = x; });
      return slides.length === 3 && !byId.s1 && byId.s2.options.join('|') === 'A|2|' && byId.s2.correct_index === 1 &&
        byId.s3.prompt === '42' && byId.s3.keypoints.length === 0 && byId.s4.is_bullshit === true && byId.s4.comments.length === 1 &&
        Object.getPrototypeOf(st.conceptStates) === Object.prototype && st.conceptStates.c1.stage === 1 &&
        st.attempts.length === 1 && st.userComments.s4.length === 1 && !st.userComments.s2 &&
        st.slideSeenAt.s2 === 100 && !('s1' in st.slideSeenAt) && !st.choiceOrders.s2;
    });
    // ---- v12: KI-Import D1–D5 ----
    test('v12.8 D5 Körnung: „Kompakt“ fasst zusammen (≈ 0,6 Themen je Seite), „Ausführlich“ gliedert fein', function () {
      var c = aiOutlinePrompt('compact', 30), d = aiOutlinePrompt('detailed', 30), one = aiOutlinePrompt('compact', 1);
      return /Kerngedanke/.test(c) && /etwa 18 Themen, höchstens 23/.test(c) && /ausführlich/.test(d) && /etwa 45 Themen, höchstens 60/.test(d) &&
        /1 Seite\): etwa 3 Themen/.test(one) && /conceptList/.test(c) && /Foto N/.test(c);
    });
    test('v12.9 D4 Reparieren statt verwerfen: Fehlerstelle, Antwortindex, fehlende Pflichtkarten', function () {
      var r1 = aiRepairConcept({ id: 'k1', title: 'T1', slides: [
        { id: 'a', type: 'info', text: 'Lernen braucht Pausen.' },
        { id: 'b', type: 'tap_error', text: 'Lernen braucht KEINE Pausen.', wrong_phrase: 'keine pausen' },
        { id: 'c', type: 'recall', prompt: 'Warum Pausen?', answer: 'Weil Abstand das Behalten stärkt. Das zeigt die Forschung.' }
      ] });
      var r2 = aiRepairConcept({ id: 'k2', title: 'T2', slides: [
        { id: 'a', type: 'info', text: 'Kern.' },
        { id: 'b', type: 'tap_error', text: 'Ganz anderer Satz.', wrong_phrase: 'gibt es nicht', fix: 'So nicht.' },
        { id: 'c', type: 'tap_choice', text: 'Frage?', options: ['A', '', 'B'], correct_index: '2' }
      ] });
      var r3 = aiRepairConcept({ id: 'k3', title: 'Nur erklärt', slides: [{ id: 'a', type: 'info', text: 'Ein Satz. Noch ein Satz.' }] });
      var r4 = aiRepairConcept({ id: 'k4', title: 'Leer', slides: [{ id: 'a', type: 'swipe', text: '' }] });
      var b1 = r1.concept.slides[1], s2 = r2.concept.slides;
      var ch = s2.filter(function (x) { return x.type === 'tap_choice'; })[0];
      var t3 = r3.concept ? r3.concept.slides.map(function (x) { return x.type; }).sort().join(',') : '';
      return b1.type === 'tap_error' && countPhraseOccurrences(b1.text, getWrongPhrase(b1)) === 1 && r1.concept.slides[2].keypoints.length === 2 &&
        s2.some(function (x) { return x.type === 'swipe' && x.is_bullshit === true && x.text === 'Ganz anderer Satz.'; }) &&
        ch.options.join('|') === 'A|B' && ch.correct_index === 1 && r2.concept.slides.some(function (x) { return x.type === 'recall'; }) &&
        t3 === 'info,recall,swipe' && !r4.concept && /keine brauchbaren Karten/.test(r4.reason) &&
        aiPrepareDeck({ title: 'T', conceptList: [{ id: 'k3', title: 'Nur erklärt', sourceRef: 'S. 1' }], concepts: [{ id: 'k3', title: 'Nur erklärt', sourceRef: 'S. 1', slides: [{ id: 'a', type: 'info', text: 'Ein Satz. Noch ein Satz.' }] }] }).parsed !== null;
    });
    test('v12.10 D2 Import in Paketen: Unterbrechung merkt sich Offenes, fertige Pakete gehen nicht verloren', function () {
      var savedJob = aiJob, savedResult = aiResult, savedProgress = aiProgress;
      var deck = aiTestDeck(7);
      var list = deck.conceptList.map(function (e) { return { id: 'J-' + e.id, title: e.title, sourceRef: e.sourceRef }; });
      var cs = deck.concepts.map(function (c) { return Object.assign({}, c, { id: 'J-' + c.id }); });
      aiHandleLine({ type: 'outline', jobId: 'J', title: 'Paket-Test', conceptList: list, pagesCharged: 3 });
      aiHandleLine({ type: 'batch', done: 1, of: 2, concepts: cs.slice(0, 4), missing: [list[4]], attempted: list.slice(0, 5).map(function (e) { return e.id; }) });
      var open = aiOpenTodo().map(function (e) { return e.id; }).join(',');
      var progress = aiBusyText();
      aiHandleLine({ type: 'batch', done: 2, of: 2, concepts: cs.slice(5), missing: [], attempted: list.slice(5).map(function (e) { return e.id; }) });
      var open2 = aiOpenTodo().length;
      aiFinishJob();
      var ok = open === 'J-c6,J-c7' && /7 Themen gefunden/.test(progress) && /Paket 2 von 2/.test(progress) && /verlassen/.test(progress) && open2 === 0 &&
        aiResult && aiResult.parsed.concepts.length === 6 && aiResult.dropped.length === 1 && aiResult.dropped[0].reason === 'KI hat es nicht geliefert' &&
        !aiRetryBtn.hidden;
      aiJob = savedJob; aiResult = savedResult; aiProgress = savedProgress;
      if (!aiJob) SafetyDB.del('ai-job');
      aiSyncUI();
      return ok;
    });
    test('v12.11 D3 Sammlung beim KI-Import wählen', function () {
      var col = createCollection(store, 'Test-Sammlung (bitte löschen)');
      var src = aiTestDeck(2);
      var prep = aiPrepareDeck({ title: 'Sammlungs-Test', conceptList: src.conceptList, concepts: src.concepts });
      var savedJob = aiJob, wasOpen = isModalOpen;
      aiJob = null;
      aiResult = { parsed: prep.parsed, dropped: [], repaired: 0 };
      aiShowPreview();
      var visible = aiCollectionWrapEl.style.display !== 'none';
      aiCollectionSelectEl.value = col.id;
      aiTitleInputEl.value = 'Sammlungs-Test (bitte löschen)';
      aiAccept();
      var deck = store.decks[store.decks.length - 1];
      var ok = visible && deck.title === 'Sammlungs-Test (bitte löschen)' && deck.collectionId === col.id;
      deleteDeckFromStore(store, deck.id);
      store.collections = store.collections.filter(function (c) { return c.id !== col.id; });
      saveStore(store, STORE_KEY);
      aiJob = savedJob;
      if (wasOpen && !isModalOpen) openModal('settings');
      return ok;
    });
    test('v12.12 D1 Vorschau-Liste ohne eigenen Scrollbereich (Finger bleibt nicht hängen)', function () {
      var cs = getComputedStyle(aiPreviewListEl);
      return cs.maxHeight === 'none' && cs.overflowY === 'visible';
    });
    // ---- v12: E und F ----
    test('v12.13 E1 Datenschutz als Ebene: Zurück-Taste schließt nur sie, nicht die App', function () {
      var base = desiredNavDepth();
      openPrivacy();
      var opened = isPrivacyOpen && !privacyOverlayEl.classList.contains('is-hidden') && desiredNavDepth() === base + 1;
      var closed = closeTopLayer();
      var link = document.querySelector('.ai-consent a[href="datenschutz.html"]') && document.querySelector('#panelSettings a[href="datenschutz.html"]');
      return opened && closed && !isPrivacyOpen && privacyOverlayEl.classList.contains('is-hidden') && desiredNavDepth() === base && Boolean(link);
    });
    test('v12.14 E2 Lichtpunkte blenden am Rand weich aus statt zu springen; Gitterplätze gleiten', function () {
      var o = { rFog: 100, wx: 50, wy: 50 };
      var inside = orbEdgeFade(o, 400, 800);
      o.wx = 450; var half = orbEdgeFade(o, 400, 800);
      o.wx = 500; var atWrap = orbEdgeFade(o, 400, 800);
      o.wx = -100; var afterWrap = orbEdgeFade(o, 400, 800);
      var anyOrb = orbs.filter(function (x) { return !x.spark; })[0];
      return inside === 1 && half > 0.3 && half < 0.7 && atWrap === 0 && afterWrap === 0 &&
        anyOrb && typeof anyOrb.thx === 'number' && typeof anyOrb.hx === 'number';
    });
    test('v12.15 F1 Verbindungslinien: Standard an, per Schalter aus', function () {
      var saved = SafeStorage.getItem(SETTINGS_KEY);
      SafeStorage.removeItem(SETTINGS_KEY);
      var fresh = loadSettings();
      if (saved !== null) SafeStorage.setItem(SETTINGS_KEY, saved);
      var before = settings.bgLines;
      bgLinesToggleBtn.click();
      var toggled = settings.bgLines === !(before !== false);
      bgLinesToggleBtn.click();
      return fresh.bgLines === true && toggled && settings.bgLines === (before !== false) && Boolean(document.getElementById('displayBox'));
    });
    test('v12.16 F2 Farben: Gelb und Orange dazu, Rot/Grün/Lila nur sanft – Statusfarben bleiben kräftig', function () {
      var byName = {}; TOPIC_PALETTE.forEach(function (p) { byName[p.name] = p; });
      var softOk = ['Sanftes Rot', 'Sanftes Grün', 'Sanftes Lila'].every(function (n) { return byName[n] && byName[n].s <= 0.5; });
      var saved = pulseState.color.slice(), savedS = pulseState.strength;
      pulseBokeh('correct'); var green = pulseState.color.slice();
      pulseBokeh('wrong'); var red = pulseState.color.slice();
      pulseState.color = saved; pulseState.strength = savedS;
      return byName.Gelb && byName.Orange && softOk && TOPIC_HUES.length === TOPIC_PALETTE.length &&
        green.join() === '52,211,153' && red.join() === '248,113,113';
    });
    test('v12.18 Sync-Codes: Länge, Alphabet ohne Verwechsler, Eingabe mit Leerzeichen/klein/als Link', function () {
      var a = makeCode(16), b = makeCode(12);
      var link = 'https://usanaymi.github.io/BrainFeed/#deck=ABCD-EFGH-JK23';
      return isValidCode(a, 16) && isValidCode(b, 12) && a !== makeCode(16) && !/[IO01]/.test(a + b) &&
        formatCode('ABCDEFGHJKLMNPQR') === 'ABCD-EFGH-JKLM-NPQR' &&
        normalizeCode(' abcd efgh-jklm npqr ') === 'ABCDEFGHJKLMNPQR' && normalizeCode(link) === 'ABCDEFGHJK23' &&
        !isValidCode('ABCDEFGHJKLMNPQ0', 16) && !isValidCode('ABCD', 16) && !isValidCode(a, 12);
    });
    test('v12.19 Teilen: nur Karten – kein Lernstand, keine Notizen, kein Datum; Empfang legt eine neue Kopie an', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(3), { activate: true }).deck;
      d.examDate = '2027-01-15';
      var c = d.concepts[0];
      recordAttemptInStore(ts, { conceptId: c.id, slideId: c.slides[0].id, type: 'swipe', result: 'correct', now: 1000, sessionId: 'x' });
      ts.userComments[c.slides[0].id] = [{ id: 'n1', text: 'PRIVATE-NOTIZ' }];
      var p = sharePayload(d), txt = JSON.stringify(p);
      var clean = txt.indexOf('PRIVATE-NOTIZ') === -1 && txt.indexOf('2027-01-15') === -1 && txt.indexOf(d.id) === -1 && txt.indexOf(c.id) === -1 &&
        !('attempts' in p) && !('conceptStates' in p) && p.deck.concepts.length === 3;
      // Empfang in denselben Speicher (eigenes Deck noch einmal): neue Kennungen, Name mit (2), aktiv im Feed, ohne Lernstand
      var copy = parseSharedDeck(JSON.parse(txt));
      var added = addSharedDeck(ts, copy, null);
      var copy2 = addSharedDeck(ts, parseSharedDeck(JSON.parse(txt)), null);
      var ids = {};
      ts.decks.forEach(function (x) { x.concepts.forEach(function (cc) { ids[cc.id] = (ids[cc.id] || 0) + 1; }); });
      var unique = Object.keys(ids).every(function (k) { return ids[k] === 1; });
      var st = ts.conceptStates[added.concepts[0].id];
      return clean && unique && ts.decks.length === 3 && added.id !== d.id && added.title === d.title + ' (2)' && copy2.title === d.title + ' (3)' &&
        added.inFeed === true && added.examDate === null && st && st.stage === 0 && ts.activeDeckId === copy2.id &&
        added.concepts[0].slides.length === c.slides.length && parseSharedDeck({ app: 'BrainFeed', kind: 'sync', deck: p.deck }) === null;
    });
    test('v12.20 Sync merkt nur Änderungen am echten Stand vor – und nur, wenn Sync an ist', function () {
      var saved = syncState, savedTimer = syncTimer, savedConflict = syncConflict;
      syncConflict = null;
      syncState = { code: '', rev: 0 };
      saveStore(createEmptyStore(), 'brainfeed_test_tmp');
      var offOk = !syncState.dirty;
      syncState = { code: 'ABCDEFGHJKLMNPQR', rev: 3, dirty: false, seq: 0, pushedAt: 0 };
      syncTimer = 1;   // kein echter Upload im Test
      var other = createEmptyStore();
      saveStore(other, 'brainfeed_test_tmp');
      var otherOk = !syncState.dirty;
      syncApplying = true; syncNoteChange(); syncApplying = false;
      var applyOk = !syncState.dirty;
      syncNoteChange();
      var onOk = syncState.dirty === true && syncState.seq === 1;
      SafeStorage.removeItem('brainfeed_test_tmp');
      syncState = saved; syncTimer = savedTimer; syncConflict = savedConflict;
      saveSyncState();
      // Nur angesehen (slideSeenAt) zählt nicht als echte Änderung, eine Antwort schon
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true }).deck;
      var f0 = syncFingerprint(ts);
      ts.slideSeenAt[d.concepts[0].slides[0].id] = 12345;
      var seenOk = syncFingerprint(ts) === f0;
      recordAttemptInStore(ts, { conceptId: d.concepts[0].id, slideId: d.concepts[0].slides[0].id, type: 'swipe', result: 'correct', now: 2000, sessionId: 'f' });
      var answerOk = syncFingerprint(ts) !== f0;
      return offOk && otherOk && applyOk && onOk && seenOk && answerOk;
    });
    test('v12.17 F3 Statistik: Lernzeit, Lerntage, Serie, Trefferquote, Gescrollt', function () {
      var ts = createEmptyStore();
      var d = importDeckIntoStore(ts, makeSyntheticDeck(2), { activate: true }).deck;
      var c = d.concepts[0], now = new Date(2026, 11, 10, 20, 0, 0).getTime();
      function at(daysAgo, minutes, result) {
        recordAttemptInStore(ts, { conceptId: c.id, slideId: c.slides[0].id, type: 'swipe', result: result, now: now - daysAgo * DAY_MS + minutes * 60000, sessionId: 's' + daysAgo });
      }
      at(2, 0, 'correct'); at(2, 1, 'wrong'); at(2, 2, 'correct');   // vorgestern: 3 Antworten im Minutentakt
      at(1, 0, 'correct');                                          // gestern
      at(0, -60, 'correct'); at(0, -59, 'correct');                 // heute
      at(5, 0, 'correct');                                          // vor 5 Tagen (Lücke)
      var st = computeStats(ts, now);
      return st.answers === 7 && st.correct === 6 && Math.round(st.rate * 100) === 86 && st.days === 4 && st.streak === 3 && st.longestStreak === 3 &&
        st.timeMs === (4 * 20000 + 2 * 60000 + 60000) && st.week === 7 &&
        formatDistance(100000) === '17 m' && formatDistance(10000000) === '1,7 km' && formatDuration(95 * 60000) === '1 Std. 35 Min.';
    });
    test('v10.6 Kaltstart: mit Aufwärmer ist Karte 1 bzw. 2 eine leichte Frage aus einem sitzenden Thema', function () {
      var ok = true;
      [1, 2].forEach(function (at) {
        var w = warmDeck(6, 2);
        var sel = new FeedSelector(w.d, w.ts, { nowFn: function () { return 1000; }, warmups: true, warmupAtStart: at });
        var a = sel.next(), b = sel.next();
        var warm = at === 1 ? a : b, other = at === 1 ? b : a;
        var st = w.ts.conceptStates[warm.conceptId];
        ok = ok && warm.special === 'warmup' && st.stage === 3 && other.special !== 'warmup';
      });
      // ohne Aufwärmer beim Start: keiner in den ersten beiden Karten
      var w0 = warmDeck(6, 2);
      var sel0 = new FeedSelector(w0.d, w0.ts, { nowFn: function () { return 1000; }, warmups: true, warmupAtStart: 0 });
      ok = ok && sel0.next().special !== 'warmup' && sel0.next().special !== 'warmup';
      return ok && COLD_START_WARMUP_CHANCE === 0.6;
    });
    test('v10.7 Nach 2 falschen Antworten in Folge kommt ein Aufwärmer – er zählt nicht für den Lernstand', function () {
      var w = warmDeck(6, 2);
      var sel = new FeedSelector(w.d, w.ts, { nowFn: function () { return 1000; }, warmups: true });
      var a = sel.next(); a.isPretest = false; sel.onAnswered(a, 'wrong');
      var b = sel.next(); b.isPretest = false; sel.onAnswered(b, 'wrong');
      var c = sel.next();
      if (c.special !== 'warmup') return false;
      var before = JSON.stringify(w.ts.conceptStates[c.conceptId]);
      recordAttemptInStore(w.ts, { conceptId: c.conceptId, slideId: c.slide.id, type: c.slide.type, result: 'wrong', special: c.special, now: 1000, sessionId: 'v10_7' });
      sel.onAnswered(c, 'wrong');
      var st = w.ts.conceptStates[c.conceptId];
      return st.stage === 3 && JSON.parse(before).stage === 3 && sel.wrongStreak === 0 && sel.next().special !== 'warmup';
    });
    test('v10.8 Gelegentliche Aufwärmer nur, wenn nichts fällig ist – ohne Kennzeichnung', function () {
      // Nichts fällig (nur Neues): nach 8 bis 12 Slides ein Aufwärmer
      var w = warmDeck(30, 2);
      var sel = new FeedSelector(w.d, w.ts, { nowFn: function () { return 1000; }, warmups: true });
      var warm = 0, firstAt = 0;
      for (var i = 0; i < 14; i++) { var p = sel.next(); if (p.done) break; if (p.special === 'warmup') { warm++; if (!firstAt) firstAt = i + 1; } }
      // Mit viel Neuem/Fälligem: kein gelegentlicher Aufwärmer
      var w2 = warmDeck(30, 2);
      w2.d.concepts.slice(2).forEach(function (c) {
        var st = ensureConceptState(w2.ts, c.id);
        st.stage = 1; st.dueAt = 1; st.lastSeenAt = 1;
      });
      var sel2 = new FeedSelector(w2.d, w2.ts, { nowFn: function () { return 1000; }, warmups: true });
      var warm2 = 0;
      for (var j = 0; j < 14; j++) { var q = sel2.next(); if (q.done) break; if (q.special === 'warmup') warm2++; }
      return !SPECIAL_LABELS.warmup && warm2 === 0 && warm === 1 && firstAt >= 8 && firstAt <= 12;
    });
    test('v10.9 Farbe: jedes Thema verschiebt den Deckton leicht (höchstens ±27°), nicht alle gleich', function () {
      var seen = {}, inRange = true;
      for (var i = 0; i < 40; i++) {
        var o = conceptHueOffset('concept_' + i);
        if (Math.abs(o) > 27) inRange = false;
        seen[o] = true;
      }
      return inRange && Object.keys(seen).length >= 4 && conceptHueOffset(null) === 0 && conceptHueOffset('x') === conceptHueOffset('x');
    });
    test('v10.10 Schätzfrage falsch: neutraler violetter Puls statt rot', function () {
      var saved = pulseState.color.slice(), savedS = pulseState.strength;
      pulseBokeh('neutral');
      var c = pulseState.color.slice();
      pulseState.color = saved; pulseState.strength = savedS;
      return c[0] === 167 && c[1] === 139 && c[2] === 250;
    });
    test('v10.11 Checkpoint: Belohnung stärker bei echtem Fortschritt, Balken wächst von vorher auf jetzt', function () {
      var t0 = checkpointTier({ answered: 0 }), t1 = checkpointTier({ answered: 4, correct: 2 }),
          t2 = checkpointTier({ answered: 4, stageUps: 1 }), t3 = checkpointTier({ answered: 4, newlySolid: 2 });
      var html = rewardStackHtml({ total: 10, solid: 1, building: 0, shaky: 0, never: 9 }, { total: 10, solid: 3, building: 1, shaky: 0, never: 6 });
      var box = document.createElement('div');
      box.innerHTML = checkpointHtml({ delta: { answered: 5, correct: 4, newlySolid: 2, stageUps: 0, newLearned: 0 },
        progFrom: { total: 10, solid: 1, never: 9 }, progTo: { total: 10, solid: 3, never: 7 } });
      var seg = box.querySelector('.cp-stack .seg-3');
      return t0 === 0 && t1 === 1 && t2 === 2 && t3 === 2 &&
        html.indexOf('width:10.00%') !== -1 && html.indexOf('data-to="30.00"') !== -1 &&
        seg && seg.style.width === '10%' && seg.dataset.to === '30.00' &&
        box.querySelector('.cp-count').dataset.to === '2' && box.textContent.indexOf('sitzen neu') !== -1;
    });
    test('v10.12 „Für heute geschafft“ erscheint nur nach echtem Lernen und spielt die Belohnung einmal', function () {
      var savedStats = sessionStats;
      sessionStats = Object.assign(createSessionStats(), { answered: 6, correct: 5, newlySolid: 1 });
      var item = { slide: { id: 'x', type: 'feed_idle' }, resolved: true, dayDone: true, celebrate: true, deferredCount: 0,
        today: { answered: 6, correct: 5 },
        progFrom: { total: 4, solid: 1, never: 3 }, progTo: { total: 4, solid: 2, never: 2 }, delta: { newlySolid: 1 } };
      var el = document.createElement('div');
      el.innerHTML = idleHtml(item);
      var text = el.textContent;
      var calm = document.createElement('div');
      calm.innerHTML = idleHtml({ slide: { id: 'y', type: 'feed_idle' }, resolved: true, dayDone: false, deferredCount: 0 });
      var savedGather = gather.strength;
      var tier = celebrateItem(item, el), again = celebrateItem(item, el);
      // Nur geöffnet, heute aber schon gelernt: Balken ja, Partikel und Ton nein
      var quiet = celebrateItem({ slide: { id: 'z', type: 'feed_idle' }, dayDone: true, celebrate: false }, document.createElement('div'));
      gather.strength = savedGather;
      sessionStats = savedStats;
      return text.indexOf('Für heute geschafft.') !== -1 && !el.querySelector('.cp-reward') === false &&
        calm.textContent.indexOf('Gerade nichts fällig') !== -1 && !calm.querySelector('.cp-reward') &&
        tier === 3 && again === 0 && quiet === 1 && text.indexOf('Heute: 6 Antworten, 5 richtig.') !== -1 && el.classList.contains('is-celebrated') &&
        el.querySelector('.seg-3').style.width === '50%';
    });
    test('v10.13 Eigene Kommentare als Sprechblase; Bearbeiten/Löschen erst nach „⋯“, Löschen fragt nach', function () {
      var slide = currentCommentSlide();
      if (!slide) return false;
      var note = addUserComment(store, slide.id, 'Testblase v10.13');
      openNoteActionsId = null; pendingNoteDeleteId = null;
      renderComments();
      var row = commentsListEl.querySelector('[data-note-id="' + note.id + '"]');
      var closedOk = row && row.classList.contains('is-own') && row.querySelector('.comment-bubble') && !row.querySelector('[data-del-note]');
      toggleNoteActions(note.id);
      row = commentsListEl.querySelector('[data-note-id="' + note.id + '"]');
      var del = row.querySelector('[data-del-note]');
      var openOk = del && row.querySelector('[data-edit-note]') && row.querySelector('.comment-bubble.is-open');
      del.click();
      row = commentsListEl.querySelector('[data-note-id="' + note.id + '"]');
      var confirmBtn = row && row.querySelector('[data-del-note].is-confirm');
      var askOk = confirmBtn && confirmBtn.textContent.indexOf('Wirklich') !== -1;
      confirmBtn.click();
      var gone = !commentsListEl.querySelector('[data-note-id="' + note.id + '"]');
      return Boolean(closedOk && openOk && askOk && gone);
    });

    renderTestResult(resCEl, 'C-Tests', checks);
    return checks;
  }

  runA1Btn.addEventListener('click', runA1Tests);
  runA2Btn.addEventListener('click', runA2Tests);
  runA3Btn.addEventListener('click', runA3Tests);
  runA4Btn.addEventListener('click', runA4Tests);
  runA5Btn.addEventListener('click', runA5Tests);
  runBBtn.addEventListener('click', runBTests);
  runCBtn.addEventListener('click', runCTests);
  runAllTestsBtn.addEventListener('click', function () {
    runA1Tests();
    runA2Tests();
    runA3Tests();
    runA4Tests();
    runA5Tests();
    runBTests();
    runCTests();
  });

  // =========================================================================
  // 15. SAFE BOOTSTRAP & RECOVERY
  // =========================================================================
  document.getElementById('fatalSaveBtn').addEventListener('click', function () {
    var raw = SafeStorage.getItem(STORE_KEY) || SafeStorage.getItem(RESCUE_KEY) || '';
    if (!raw) { showToast('Keine Daten zum Sichern gefunden'); return; }
    deliverTextFile(raw, 'BrainFeed-Rettung-' + dateStamp(Date.now()) + '.json');
  });

  fatalResetBtn.addEventListener('click', function () {
    var rawOld = SafeStorage.getItem(STORE_KEY);
    if (rawOld) rescueRawData(rawOld);
    SafeStorage.removeItem(STORE_KEY);
    fatalBannerEl.classList.remove('is-visible');
    store = createEmptyStore();
    importDeckIntoStore(store, createDemoDeckSource(), { activate: true });
    saveStore(store, STORE_KEY);
    buildFeed('feed', false);
    showToast('Demo-Deck wiederhergestellt');
  });

  function boot() {
    try {
      resizeBokeh();
      drawBokehFrame();
      if (window.history && history.replaceState) history.replaceState({ brainfeed: true, depth: 0 }, '');
      initializeStore();
      buildFeed('feed', false);
      if (settings.pushOn) setTimeout(function () { pushSync(false); }, 4000);
      // v12-5: Sync – offener Konflikt bleibt bestehen, sonst beim Start abgleichen; geteilter Link öffnet das Deck
      if (syncState.code && syncState.conflict) { syncConflict = syncState.conflict; syncSettingsDot(); showToast('Sync: zwei verschiedene Stände – bitte in den Einstellungen wählen'); }
      else if (syncState.code) setTimeout(syncCheck, 1500);
      setTimeout(shareCheckLink, 300);
      // Themenfarbe sofort setzen; nur die Ordnung des Nebels baut sich sichtbar auf
      bg.hue = bg.targetHue;
      if (migratedOnBoot) showToast('Alte Daten übernommen – Decks findest du über das +');
    } catch (err) {
      fatalMsgEl.textContent = 'Startfehler: ' + (err && err.message ? err.message : 'Unbekannter Fehler');
      fatalBannerEl.classList.add('is-visible');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
