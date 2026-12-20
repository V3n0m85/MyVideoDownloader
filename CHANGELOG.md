# Änderungen

## 0.8.4
- **Downloads liefen gar nicht:** Im Repository fehlten Teile von ffmpeg.wasm (`vendor/ffmpeg/classes.js`, `const.js`, `errors.js`, `utils.js`, `ffmpeg-core.wasm`). Dadurch startete der Hintergrund-Runner nicht und die Warteschlange blieb leer. Die Dateien sind wieder da (ffmpeg.wasm 0.12.15, Core 0.12.10); ffmpeg.wasm wird außerdem erst bei Bedarf geladen, damit ein Fehler dort nicht alle Downloads blockiert.
- **Speicher:** Der Verlauf (mit Vorschaubildern) wird nur noch gespeichert, wenn er sich ändert – nicht mehr bei jeder Fortschrittsmeldung alle 350 ms.
- **Segmente mit Byte-Bereich:** Ignoriert ein Server die Range-Anfrage, wird der richtige Ausschnitt selbst herausgeschnitten (vorher landete die ganze Datei in jedem Segment).
- **Referer-Regeln:** Parallele Downloads vom selben Host mit verschiedenen Seiten überschreiben bzw. entfernen sich nicht mehr gegenseitig die Referer-Regel.
- **Bandbreitenbegrenzung:** Speicherleck behoben (Abbruch-Listener wurden nie entfernt).
- **Popup:** Stürzte bei Adressen mit kaputten %-Folgen ab ("100%.mp4") und zeigte dann gar nichts an.
- **URL einfügen:** Lädt zur Typ-Erkennung nur noch den Anfang, auch wenn der Server die Range-Anfrage ignoriert.
- **Kontextmenü:** "In der Seitenleiste öffnen" funktioniert (die Nutzergeste ging vorher verloren).
- **Nach Update der Erweiterung:** Alte Content-Scripts in offenen Tabs schalten sich ab, statt alle 2 s Fehler zu werfen; Videobeschreibungen werden kurz zwischengespeichert (weniger Last auf Seiten mit Videos).
- **Sicherheit:** Steuerbefehle (Warteschlange, API-Weiterleitung, Update-Prüfung) werden nur noch von Seiten der Erweiterung angenommen, nicht von Content-Scripts.
- **Helfer 1.3.2:** ffmpeg/ffprobe nur mit Netzwerkprotokollen (keine lokalen Dateien über manipulierte Playlists), Zeilenumbrüche in Referer/User-Agent werden entfernt, `%` in Titel und Pfad wird für yt-dlp maskiert, URL nach `--`. Installationsdatei in den Optionen neu erzeugen und ausführen.

## 0.8.3
- **Bilder-Download entfernt:** Die Erweiterung erkennt nur noch Videos, Audio und Untertitel.

## 0.8.2
- **Titel:** Texte aus der Bedienung des Players (Tastenkürzel-Hilfe, Menüs, Tooltips) werden nicht mehr als Videotitel übernommen.
- **Optionen:** Ist der Helfer nicht erreichbar, steht der Grund dabei.

## 0.8.1
- **macOS:** Die Meldung "Python.framework ist beschädigt" ist behoben. yt-dlp läuft jetzt als Python-Zipapp mit dem Python des Helfers und entpackt nichts mehr in einen Temp-Ordner. Die Installationsdatei erneut ausführen; sie ersetzt die alte yt-dlp-Fassung automatisch.

## 0.8
- **Helfer aus der Erweiterung installieren:** ein Klick in den Optionen, dann einmal ausführen – Windows, macOS und Linux, ohne Vorinstallation und ohne Administratorrechte. Status mit Versionen, yt-dlp-Update per Knopf, Hinweis bei neuer Helfer-Version.

## 0.7.1
- **Feeds (TikTok & Co.):** Das gerade laufende Video steht oben und ist markiert; jedes Video hat seinen eigenen Titel (aus der Videobeschreibung) und sein eigenes Vorschaubild, auch wenn der Player ein Video-Element für das nächste Video wiederverwendet. "Bestes Video" (Kürzel, Kontextmenü) nimmt das laufende Video.
- **YouTube:** deutlicher Hinweis im Popup, dass YouTube nur über den lokalen Helfer (yt-dlp) geladen werden kann – mit Qualitätswahl, wenn der Helfer installiert ist, sonst Link zur Anleitung. Die nicht ladbaren Teilstücke von YouTube erscheinen nicht mehr in der Liste.
- **Dateinamen:** Lehnt das System Umlaute ab, wird der Name automatisch in ASCII umgeschrieben (ü → ue).

## 0.7
- **URL einfügen** (＋ im Popup, Feld auf der Downloads-Seite): Link zu Datei, `.m3u8` oder `.mpd` – auch ohne Endung, der Typ wird am Inhalt erkannt. "Auswählen…" öffnet die Auswahlseite (Qualität, Spuren, Zeitplan).
- **Metadaten und Cover:** Titel, Quelle, Datum und das Vorschaubild als Cover in MP4, M4A und MP3 (abschaltbar).
- **Duplikate:** "✓ geladen am …" im Popup, Hinweis im Job.
- **Diagnose-Export** (Downloads-Seite, Optionen): JSON mit Version, Einstellungen, Jobs samt Log und erkannten Medien aller Tabs, ohne Vorschaubilder. Adressen können Zugangsschlüssel enthalten – vor dem Weitergeben prüfen.
- **Automatische Downloads** per Seitenregel: Video oder Audio, nur Dateien / nur Streams, ab Mindestgröße; ohne DRM, ohne Live, nicht doppelt.
- **Zeitplan:** Start zu einer Uhrzeit und/oder Aufnahme nach X Minuten beenden; ist der Stream noch nicht online, wird bis zu 30 Minuten gewartet. Der Browser muss laufen.
- **Nach dem Download:** Benachrichtigung mit "Öffnen" und "Im Ordner zeigen", Knopf "Öffnen" auf der Downloads-Seite, optional Ordner automatisch zeigen.
- **Sync:** Einstellungen und Seitenregeln über das Chrome-Konto abgleichen.
- **Inkognito:** nach Freigabe unter `chrome://extensions` nutzbar; solche Downloads landen nicht im Verlauf und verschwinden nach Abschluss aus der Liste.
- **Adaptive Parallelität:** startet mit der Hälfte der Segmente, erhöht bei Erfolg, halbiert bei Fehlern; `Retry-After` (429/503) wird beachtet.

## 0.6
- Hintergrund-Runner (Offscreen-Dokument), Segmente auf der Platte (OPFS) statt im Arbeitsspeicher, Fortsetzen nach Pause, Fehler oder Neustart
- Live-Aufnahme für HLS und DASH
- Untertitel als Datei (VTT/SRT) oder eingebettet, Auswahl von Audiospur und Untertiteln im Popup, auch aus MP4-Untertitelspuren (wvtt, stpp)
- Umwandeln (Voreinstellungen, GIF) und Ausschnitt
- Link-Suche, Seitenregeln, Pause und Prioritäten, Bandbreitenbegrenzung
- Auflösung auch für HEVC, DASH mit mehreren Perioden
- Englische Oberfläche, Update-Prüfung

## 0.5 und früher
- Erkennung von Dateien, HLS und DASH mit Referer-Behandlung und Zusammenführen von Video und Audio
- Warteschlange, Optionen, Dateinamen-Vorlagen, Audio-Extraktion, Kontextmenü, Tastenkürzel, Filter, Seitenleiste, Benachrichtigungen, lokaler Helfer
- Vorschaubilder, lesbare Titel und Auflösungsauswahl für Streams
- Design im Glas-Stil mit hellem und dunklem Modus
