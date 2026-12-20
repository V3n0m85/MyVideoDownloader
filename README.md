<p align="center">
  <img src="icons/icon128.png" width="96" alt="">
</p>

<h1 align="center">My Video Downloader</h1>

<p align="center">
  Chrome-Erweiterung, die Videos, Audio und Streams (HLS, DASH, Live) auf Webseiten erkennt und herunterlädt –<br>
  mit Warteschlange im Hintergrund, Fortsetzen, Live-Aufnahme, Untertiteln und optionalem lokalen Helfer.
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-0.8.3-0a84ff">
  <img alt="Manifest V3" src="https://img.shields.io/badge/Chrome-Manifest%20V3-34a853">
  <img alt="Plattformen" src="https://img.shields.io/badge/Helfer-Windows%20%7C%20macOS%20%7C%20Linux-8e8e93">
</p>

<p align="center">
  <img src="docs/screenshots/popup-light.png" width="380" alt="Popup mit erkannten Videos">
  &nbsp;
  <img src="docs/screenshots/popup-dark.png" width="380" alt="Popup im dunklen Modus">
</p>

---

## Inhalt
- [Funktionen](#funktionen)
- [Screenshots](#screenshots)
- [Installation](#installation)
- [Lokaler Helfer](#lokaler-helfer-optional)
- [Bedienung](#bedienung)
- [Grenzen](#grenzen)
- [Aufbau des Projekts](#aufbau-des-projekts)
- [Hinweise](#hinweise)

## Funktionen

**Erkennen**
- Videos, Audio, HLS (`.m3u8`), DASH (`.mpd`) und Untertitel auf jeder Seite, auch in eingebetteten Frames
- Vorschaubild, lesbarer Titel, Dauer, Auflösung und geschätzte Größe pro Eintrag
- Auswahl von Qualität, Audiospur und Untertiteln direkt im Popup
- Feeds wie TikTok: das gerade laufende Video steht oben, jedes Video hat seinen eigenen Titel und sein eigenes Bild
- Link per Hand einfügen (Datei, `.m3u8`, `.mpd`, auch ohne Endung) und Links zu Mediendateien auf der Seite einsammeln

**Herunterladen**
- Warteschlange im Hintergrund: läuft weiter, wenn Popup und Downloads-Seite geschlossen sind
- Segmente werden auf der Platte zwischengespeichert, nicht im Arbeitsspeicher; große Streams sind kein Problem
- Pause, Fortsetzen (auch nach Absturz oder Browser-Neustart), Prioritäten, Bandbreitenbegrenzung
- Automatische Wiederholung mit Wartezeiten, beachtet `Retry-After`; Parallelität passt sich an
- Referer- und Origin-Header werden passend gesetzt, damit geschützte Streams laden

**Streams und Live**
- HLS: Qualitätsstufen, Audiogruppen, AES-128, fMP4, Byte-Ranges
- DASH: SegmentTemplate, SegmentTimeline, SegmentList, mehrere Perioden
- Live-Aufnahme für HLS und DASH mit „Stopp & speichern“ oder Höchstdauer
- Zeitplan: Aufnahme zu einer Uhrzeit starten und nach X Minuten beenden

**Nachbearbeiten**
- Video und Audio zu einer MP4 zusammenführen (ffmpeg.wasm im Browser)
- Nur Audio als MP3 oder M4A
- Untertitel als Datei (VTT, SRT) oder als Spur im Video
- Umwandeln auf 1080p/720p/480p/360p oder GIF, Ausschnitt von–bis
- Titel, Quelle, Datum und Vorschaubild als Metadaten und Cover

**Komfort**
- Popup oder Seitenleiste, Kontextmenü, Tastenkürzel, Benachrichtigungen mit „Öffnen“ und „Im Ordner zeigen“
- Dateinamen-Vorlagen, Seitenregeln pro Website (Ordner, Qualität, automatischer Download …)
- Hinweis auf bereits geladene Videos, Diagnose-Export, Einstellungen über das Chrome-Konto synchronisieren
- Inkognito-Unterstützung ohne Verlaufseintrag
- Deutsch und Englisch, heller und dunkler Modus

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/popup-hls.png" alt="HLS-Stream mit Auswahl der Auflösung"></td>
    <td width="50%"><img src="docs/screenshots/popup-feed.png" alt="Feed mit laufendem Video"></td>
  </tr>
  <tr>
    <td align="center"><sub>Streams mit Auflösungen, Größe und Untertitel-Auswahl</sub></td>
    <td align="center"><sub>Feeds: das laufende Video steht oben, jedes mit eigenem Titel</sub></td>
  </tr>
</table>

**Downloads-Seite** – Warteschlange, geplante Aufnahmen, Fortschritt und Verlauf

<img src="docs/screenshots/downloads.png" alt="Downloads-Seite">

**Optionen für einen Download** („Mehr…“) – Spuren, Untertitel, Umwandeln, Ausschnitt, Zeitplan

<img src="docs/screenshots/optionen-download.png" width="640" alt="Auswahlseite für einen Download">

**Lokaler Helfer** – Installation und Status direkt in den Optionen

<img src="docs/screenshots/helfer.png" width="640" alt="Status des lokalen Helfers">

## Installation

Die Erweiterung ist nicht im Chrome Web Store und wird als entpackte Erweiterung geladen.

1. Unter [Releases](../../releases) die ZIP-Datei der neuesten Version herunterladen und entpacken (oder das Repository klonen).
2. `chrome://extensions` öffnen und oben rechts den **Entwicklermodus** einschalten.
3. **Entpackte Erweiterung laden** und den entpackten Ordner wählen (der Ordner, in dem `manifest.json` liegt).
4. Das Symbol an die Symbolleiste anheften.

Funktioniert auch in Edge, Brave, Vivaldi und anderen Chromium-Browsern.

**Aktualisieren:** neue Version über den bestehenden Ordner entpacken und auf der Karte der Erweiterung ↻ klicken. Einstellungen und Verlauf bleiben erhalten. In den Optionen lässt sich unter „Updates“ `github:<besitzer>/<repo>` eintragen; dann weist die Erweiterung auf neue Releases hin.

Die Erweiterungs-ID ist über den `key` im Manifest fest (`dkkpgpepddmogpogcbckdimfagfmdcno`), damit der lokale Helfer sie zuverlässig erkennt.

## Lokaler Helfer (optional)

Für YouTube und andere Plattformen, die sich nur mit [yt-dlp](https://github.com/yt-dlp/yt-dlp) laden lassen, und für sehr große Streams. Der Helfer lädt mit yt-dlp und ffmpeg direkt auf die Festplatte.

**Installation aus der Erweiterung:** Optionen → „Lokaler Helfer“ → **Helfer installieren**. Die Erweiterung erzeugt eine Installationsdatei für dein System:

| System | Ausführen |
|---|---|
| Windows | `MyVideoDownloader-Helfer-Setup.cmd` doppelklicken (bei SmartScreen: „Weitere Informationen“ → „Trotzdem ausführen“) |
| macOS / Linux | im Terminal `bash ~/Downloads/myvideodownloader-helfer-setup.sh` – die Optionsseite zeigt den genauen Befehl zum Kopieren |

Die Installation
- bringt alles mit (portables Python, yt-dlp, ffmpeg – alles von GitHub), nichts muss vorher installiert sein,
- braucht keine Administratorrechte und installiert in den Benutzerordner:
  Windows `%LOCALAPPDATA%\MyVideoDownloader`, macOS `~/Library/Application Support/MyVideoDownloader`, Linux `~/.local/share/my-video-downloader`,
- registriert den Helfer für Chrome, Edge, Brave, Chromium und Vivaldi,
- testet sich am Ende selbst.

Die Optionsseite erkennt den Helfer automatisch, zeigt die Versionen und bietet „yt-dlp aktualisieren“. Bringt eine neue Version der Erweiterung einen neueren Helfer mit, erscheint „Helfer aktualisieren“. Entfernen: Installationsdatei mit `--uninstall` ausführen.

Der Helfer speichert nur unterhalb des Download-Ordners (änderbar über `MVD_DOWNLOAD_DIR`), lädt nur `http(s)` und startet keine Shell. Manuelle Installation ohne Erweiterung: `native/install.sh` bzw. `native/install.ps1` (Python, ffmpeg und yt-dlp müssen dann vorhanden sein).

## Bedienung

| | |
|---|---|
| **Popup / Seitenleiste** | Erkannte Medien der aktuellen Seite. „Download“, „MP3“, „Mehr…“ (alle Optionen), bei Live-Streams „Aufnehmen“. ＋ fügt einen Link hinzu. |
| **Downloads-Seite** | Aktiv, Warteschlange, Pausiert, Abgeschlossen. Pause, Fortsetzen, Abbrechen, Reihenfolge, Log, Verlauf mit Suche. |
| **Kontextmenü** | Rechtsklick auf ein Video oder einen Link: laden oder nur Audio. Auf der Seite: bestes Video laden, Links zu Medien suchen, Seite mit yt-dlp laden (Helfer). Am Symbol: Downloads, Seitenleiste. |
| **Tastenkürzel** | `Alt+Shift+V` Popup · `Alt+Shift+D` bestes Video · `Alt+Shift+A` Audio des besten Videos · `Alt+Shift+Q` Downloads – änderbar unter `chrome://extensions/shortcuts` |
| **Symbol** | Zahl der erkannten Medien; während Downloads ein Fortschrittsring. |

## Grenzen

- Kein DRM (Widevine, FairPlay, PlayReady, SAMPLE-AES). Geschützte Streams werden erkannt und markiert, aber nicht geladen.
- YouTube und ähnliche Plattformen nur über den lokalen Helfer (yt-dlp). Plattform-Extraktoren sind bewusst nicht eingebaut.
- Umwandeln im Browser (ffmpeg.wasm) ist deutlich langsamer als mit dem Helfer.
- Live-Aufnahmen werden nach einem Browser-Neustart nicht fortgesetzt; das bis dahin Aufgenommene wird gespeichert.
- Geplante Aufnahmen brauchen einen laufenden Browser.
- Metadaten und Cover werden nicht in Dateien geschrieben, die der Browser-Download-Manager direkt lädt.
- Fehlermeldungen von Servern und ffmpeg erscheinen in deren Originalsprache.

## Aufbau des Projekts

| Pfad | Zweck |
|---|---|
| `manifest.json` | Manifest V3, Berechtigungen, Tastenkürzel |
| `background.js` | Erkennung, Filter, Symbol, Kontextmenü, Kürzel, Verwaltung des Hintergrund-Runners |
| `offscreen.*` | Hintergrund-Runner: Warteschlange, Pause/Fortsetzen, Verlauf |
| `content.js` | Medienquellen, Vorschaubilder, Titel, Link-Suche auf der Seite |
| `popup.*`, `queue.*`, `job.*`, `options.*`, `ui.css` | Oberflächen |
| `lib/engine.js` | Download-Jobs: Datei, HLS, DASH, Live, Untertitel, Umwandeln, Helfer |
| `lib/hls.js`, `lib/dash.js`, `lib/probe.js`, `lib/mediainfo.js` | Parser, Vorschau-Auswertung, Auflösung aus Segmenten |
| `lib/subs.js`, `lib/mp4fix.js`, `lib/presets.js`, `lib/mux.js` | Untertitel, fMP4-Zeitstempel, Umwandeln, ffmpeg.wasm |
| `lib/net.js`, `lib/headers.js`, `lib/opfs.js`, `opfs-worker.js` | Netzwerk, Referer-Regeln, Zwischenspeicher auf der Platte |
| `lib/installer.js`, `lib/native.js`, `native/` | Lokaler Helfer (`host.py`) und Installationsdateien |
| `lib/settings.js`, `lib/i18n*.js`, `_locales/` | Einstellungen, Seitenregeln, Übersetzungen |
| `vendor/ffmpeg/` | ffmpeg.wasm 0.12 |

Änderungen je Version: [CHANGELOG.md](CHANGELOG.md)

## Hinweise

- Nur für Inhalte verwenden, die du herunterladen darfst. Nutzungsbedingungen der Websites und Urheberrecht beachten.
- `vendor/ffmpeg/` enthält ffmpeg.wasm; dessen Lizenzbedingungen (ffmpeg.wasm und FFmpeg) gelten bei Weitergabe.
- `vendor/ffmpeg/ffmpeg-core.wasm` ist rund 32 MB groß. Über „Add files via upload“ auf GitHub lässt sie sich nicht hochladen (Grenze 25 MB); per `git push` geht es (Grenze 100 MB). Ohne diese Datei funktioniert das Zusammenführen im Browser nicht.
- Der lokale Helfer lädt bei der Installation Python ([python-build-standalone](https://github.com/astral-sh/python-build-standalone)), [yt-dlp](https://github.com/yt-dlp/yt-dlp) und ffmpeg ([FFmpeg-Builds](https://github.com/yt-dlp/FFmpeg-Builds), unter macOS [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static)) von GitHub.
