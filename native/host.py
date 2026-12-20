#!/usr/bin/env python3
"""Native-Messaging-Helfer für "My Video Downloader".

Wird von Chrome gestartet (siehe install.sh / install.ps1) und nimmt genau eine Anfrage pro Verbindung an:
  {"action": "ping"}
  {"action": "download", "mode": "stream"|"ytdlp", "url": ..., "referer": ..., "userAgent": ...,
   "dir": "Unterordner", "name": "Dateiname ohne Endung", "audio": bool, "audioFormat": "mp3"|"m4a",
   "height": 1080|null, "preset": "none"|"1080p"|"720p"|"480p"|"360p"|"gif", "start": "1:00", "end": "2:30"}
Während des Downloads: {"action": "cancel"} bricht ab (Datei wird gelöscht),
{"action": "stop"} beendet eine Live-Aufnahme sauber (Datei bleibt erhalten).
Antworten: {"type": "pong"|"progress"|"done"|"error", ...}

Nur Python-Standardbibliothek. Benötigt ffmpeg (Modus "stream") bzw. yt-dlp (Modus "ytdlp") im PATH.
Zieldateien landen ausschließlich unterhalb des Download-Ordners (Standard ~/Downloads,
überschreibbar mit der Umgebungsvariable MVD_DOWNLOAD_DIR).
"""
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
from pathlib import Path

VERSION = "1.3.2"
_send_lock = threading.Lock()


def send(obj):
    data = json.dumps(obj).encode("utf-8")
    with _send_lock:
        sys.stdout.buffer.write(struct.pack("=I", len(data)) + data)
        sys.stdout.buffer.flush()


def read_message():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    (length,) = struct.unpack("=I", raw)
    return json.loads(sys.stdin.buffer.read(length).decode("utf-8"))


IS_WIN = os.name == "nt"
HERE = Path(__file__).resolve().parent
BIN = HERE / "bin"  # vom Installer mitgebrachte Programme
# Unter Windows keine Konsolenfenster für ffmpeg/yt-dlp öffnen
NO_WINDOW = {"creationflags": 0x08000000} if IS_WIN else {}


def find_tool(name):
    env = os.environ.get("MVD_" + name.upper().replace("-", "_"))
    if env and Path(env).exists():
        return env
    own = BIN / (name + (".exe" if IS_WIN else ""))
    if own.exists():
        return str(own)
    return shutil.which(name)


def tool_cmd(path):
    """Startbefehl für ein Programm. yt-dlp als Python-Zipapp (macOS) läuft mit dem Python des Helfers:
    so entpackt yt-dlp nichts in einen Temp-Ordner, das Gatekeeper sonst als "beschädigt" blockiert."""
    if not IS_WIN and path:
        try:
            with open(path, "rb") as f:
                if f.read(2) == b"#!" and "python" in f.readline().decode("latin-1"):
                    return [sys.executable, str(path)]
        except OSError:
            pass
    return [path]


def tool_version(path, args, pattern=None):
    if not path:
        return None
    try:
        out = subprocess.run(tool_cmd(path) + args, capture_output=True, text=True, timeout=15, **NO_WINDOW).stdout.strip()
        line = out.splitlines()[0] if out else ""
        m = re.search(pattern, line) if pattern else None
        return m.group(1) if m else line[:60] or None
    except Exception:
        return None


def update_ytdlp():
    path = find_tool("yt-dlp")
    if not path:
        raise RuntimeError("yt-dlp wurde nicht gefunden")
    if not str(path).startswith(str(BIN)):
        raise RuntimeError("yt-dlp wurde nicht vom Installer eingerichtet; bitte über die Paketverwaltung aktualisieren (z. B. pip, brew, winget)")
    p = subprocess.run(tool_cmd(path) + ["-U"], capture_output=True, text=True, timeout=300, **NO_WINDOW)
    out = (p.stdout + p.stderr).strip()
    if p.returncode != 0:
        raise RuntimeError("Aktualisierung fehlgeschlagen: " + " | ".join(out.splitlines()[-3:]))
    return out.splitlines()[-1] if out else "", tool_version(path, ["--version"])


def download_root():
    return Path(os.environ.get("MVD_DOWNLOAD_DIR") or (Path.home() / "Downloads")).expanduser().resolve()


def one_line(s):
    """Kein CR/LF in Werten, die als HTTP-Header weitergegeben werden (Header-Injection)."""
    return re.sub(r"[\r\n\x00]+", " ", str(s or "")).strip()


# Nur Netzwerkprotokolle: eine Playlist darf ffmpeg nicht auf lokale Dateien (file:) umlenken
PROTOCOLS = "http,https,tcp,tls,crypto,data,httpproxy"


def safe_part(s):
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', " ", str(s or "")).strip().strip(".")
    return re.sub(r"\s+", " ", s)[:150]


def target_dir(rel):
    root = download_root()
    parts = [safe_part(p) for p in re.split(r"[\\/]+", rel or "") if p and p not in (".", "..")]
    d = root.joinpath(*[p for p in parts if p]).resolve()
    if root != d and root not in d.parents:
        raise ValueError("Zielordner liegt außerhalb des Download-Ordners")
    d.mkdir(parents=True, exist_ok=True)
    return d


def unique(path):
    if not path.exists():
        return path
    for i in range(1, 1000):
        p = path.with_name(f"{path.stem} ({i}){path.suffix}")
        if not p.exists():
            return p
    raise RuntimeError("Kein freier Dateiname gefunden")


class Job:
    def __init__(self):
        self.proc = None
        self.cancelled = False
        self.stopped = False

    def watch_stdin(self):
        # Chrome schließt stdin, wenn die Extension die Verbindung trennt -> Prozess beenden
        while True:
            msg = read_message()
            if msg is not None and msg.get("action") == "stop":
                # ffmpeg beendet sich mit "q" sauber und schließt die Datei ab
                self.stopped = True
                try:
                    if self.proc and self.proc.stdin:
                        self.proc.stdin.write("q")
                        self.proc.stdin.flush()
                    elif self.proc:
                        self.proc.terminate()
                except Exception:
                    pass
                continue
            if msg is None or msg.get("action") == "cancel":
                self.cancelled = True
                if self.proc and self.proc.poll() is None:
                    self.proc.terminate()
                return

    def run(self, cmd, stdin=False):
        self.proc = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            stdin=subprocess.PIPE if stdin else subprocess.DEVNULL,
            text=True, encoding="utf-8", errors="replace", bufsize=1, **NO_WINDOW,
        )
        return self.proc


def parse_time(v):
    s = str(v or "").strip().replace(",", ".")
    if not s or not re.match(r"^\d+(:\d{1,2}){0,2}(\.\d+)?$", s):
        return None
    total = 0.0
    for p in s.split(":"):
        total = total * 60 + float(p)
    return total


def preset_args(preset):
    """Gleiche Bedeutung wie lib/presets.js. Liefert (Videoargumente, Audioargumente|None, Endung) oder None."""
    m = re.match(r"^(\d+)p$", str(preset or ""))
    if m:
        h = int(m.group(1))
        return (["-vf", f"scale=-2:'min({h},ih)'", "-c:v", "libx264", "-preset", "veryfast",
                 "-crf", "28" if h <= 360 else "23", "-pix_fmt", "yuv420p"],
                ["-c:a", "aac", "-b:a", "96k" if h <= 360 else "128k"], "mp4")
    if preset == "gif":
        return (["-vf", "fps=12,scale='min(480,iw)':-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse"],
                None, "gif")
    return None


def probe_duration(ffprobe, url, headers, ua):
    if not ffprobe:
        return 0
    cmd = [ffprobe, "-v", "error", "-protocol_whitelist", PROTOCOLS, "-show_entries", "format=duration", "-of", "default=nw=1:nk=1"]
    if ua:
        cmd += ["-user_agent", ua]
    if headers:
        cmd += ["-headers", headers]
    try:
        out = subprocess.run(cmd + [url], capture_output=True, text=True, timeout=30, **NO_WINDOW).stdout.strip()
        return float(out) if out and out != "N/A" else 0
    except Exception:
        return 0


def do_stream(job, req):
    ffmpeg = find_tool("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg wurde nicht gefunden (PATH oder MVD_FFMPEG)")
    audio = bool(req.get("audio"))
    fmt = "m4a" if req.get("audioFormat") == "m4a" else "mp3"
    preset = None if audio else preset_args(req.get("preset"))
    ext = fmt if audio else (preset[2] if preset else "mp4")
    start = parse_time(req.get("start"))
    end = parse_time(req.get("end"))
    out = unique(target_dir(req.get("dir")) / f"{safe_part(req.get('name')) or 'video'}.{ext}")

    headers = ""
    referer = one_line(req.get("referer"))
    if referer:
        headers += f"Referer: {referer}\r\n"
        m = re.match(r"^(https?://[^/]+)", referer)
        if m:
            headers += f"Origin: {m.group(1)}\r\n"
    ua = one_line(req.get("userAgent"))
    duration = probe_duration(find_tool("ffprobe"), req["url"], headers, ua)

    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1"]
    if ua:
        cmd += ["-user_agent", ua]
    if headers:
        cmd += ["-headers", headers]
    if start:
        cmd += ["-ss", str(start)]
    cmd += ["-protocol_whitelist", PROTOCOLS, "-i", req["url"]]
    if audio:
        cmd += ["-vn", "-sn"] + (["-c:a", "aac", "-b:a", "192k"] if fmt == "m4a" else ["-c:a", "libmp3lame", "-q:a", "2"])
    elif preset:
        cmd += ["-sn", "-dn"] + preset[0] + (preset[1] if preset[1] else ["-an"])
        if ext == "mp4":
            cmd += ["-movflags", "+faststart"]
    else:
        cmd += ["-sn", "-dn", "-c", "copy", "-movflags", "+faststart"]
    if end is not None and end > (start or 0):
        cmd += ["-t", str(end - (start or 0))]
    if ext != "gif":
        if req.get("metaTitle"):
            cmd += ["-metadata", f"title={req['metaTitle']}"]
        if req.get("metaComment"):
            cmd += ["-metadata", f"comment={req['metaComment']}"]
    cmd.append(str(out))

    errors = []
    proc = job.run(cmd, stdin=True)
    for line in proc.stdout:
        line = line.strip()
        m = re.match(r"out_time_(?:us|ms)=(\d+)", line)
        if m:
            secs = int(m.group(1)) / 1_000_000
            send({"type": "progress", "seconds": secs, "percent": min(100.0, secs / duration * 100) if duration else None})
        elif line and "=" not in line:
            errors.append(line)
    code = proc.wait()
    if job.cancelled:
        out.unlink(missing_ok=True)
        raise RuntimeError("Abgebrochen")
    if code != 0 and not (job.stopped and out.exists() and out.stat().st_size > 0):
        out.unlink(missing_ok=True)
        raise RuntimeError("ffmpeg-Fehler: " + (" | ".join(errors[-5:]) or f"Code {code}"))
    return [str(out)]


def do_ytdlp(job, req):
    ytdlp = find_tool("yt-dlp")
    if not ytdlp:
        raise RuntimeError("yt-dlp wurde nicht gefunden (PATH oder MVD_YT_DLP)")
    d = target_dir(req.get("dir"))
    name = safe_part(req.get("name"))
    # yt-dlp liest -o als Vorlage: ein "%" im Titel oder Pfad ("50% Rabatt") muss als "%%" stehen
    esc = lambda x: str(x).replace("%", "%%")
    template = esc(d) + os.sep + (esc(name) if name else "%(title)s") + ".%(ext)s"
    cmd = tool_cmd(ytdlp) + ["--no-playlist", "--newline", "--no-colors", "--progress",
           "--progress-template", "download:MVD %(progress._percent_str)s",
           "--print", "after_move:filepath", "-o", template]
    if one_line(req.get("referer")):
        cmd += ["--add-header", f"Referer:{one_line(req['referer'])}"]
    if one_line(req.get("userAgent")):
        cmd += ["--user-agent", one_line(req["userAgent"])]
    if req.get("audio"):
        cmd += ["-x", "--audio-format", "m4a" if req.get("audioFormat") == "m4a" else "mp3"]
    else:
        h = req.get("height")
        if h:
            cmd += ["-f", f"bv*[height<={int(h)}]+ba/b[height<={int(h)}]/b"]
        cmd += ["--merge-output-format", "mp4"]
    ffmpeg = find_tool("ffmpeg")
    if ffmpeg:
        cmd += ["--ffmpeg-location", ffmpeg]
    cmd += ["--", req["url"]]

    files, tail = [], []
    proc = job.run(cmd)
    for line in proc.stdout:
        line = line.rstrip("\n")
        m = re.search(r"MVD\s+([\d.]+)%", line)
        if m:
            send({"type": "progress", "percent": float(m.group(1))})
            continue
        if line and os.path.isabs(line.strip()) and Path(line.strip()).exists():
            files.append(line.strip())
        elif line.strip():
            tail.append(line.strip())
    code = proc.wait()
    if job.cancelled:
        raise RuntimeError("Abgebrochen")
    if code != 0 or not files:
        raise RuntimeError("yt-dlp-Fehler: " + (" | ".join(tail[-5:]) or f"Code {code}"))
    return files


def main():
    req = read_message()
    if req is None:
        return
    action = req.get("action")
    try:
        if action == "ping":
            info = {"type": "pong", "version": VERSION, "ffmpeg": find_tool("ffmpeg"), "ytdlp": find_tool("yt-dlp"),
                    "downloadDir": str(download_root()), "managed": BIN.exists(), "installDir": str(HERE),
                    "python": sys.version.split()[0], "platform": sys.platform}
            if req.get("details"):
                info["ytdlpVersion"] = tool_version(info["ytdlp"], ["--version"])
                info["ffmpegVersion"] = tool_version(info["ffmpeg"], ["-version"], r"ffmpeg version (\S+)")
            send(info)
            return
        if action == "update":
            line, version = update_ytdlp()
            send({"type": "done", "files": [], "message": line, "ytdlpVersion": version})
            return
        if action != "download":
            raise ValueError(f"Unbekannte Aktion: {action}")
        if not re.match(r"^https?://", str(req.get("url", ""))):
            raise ValueError("Nur http(s)-URLs erlaubt")
        job = Job()
        threading.Thread(target=job.watch_stdin, daemon=True).start()
        files = do_ytdlp(job, req) if req.get("mode") == "ytdlp" else do_stream(job, req)
        send({"type": "done", "files": [{"path": f, "size": os.path.getsize(f)} for f in files]})
    except Exception as e:  # noqa: BLE001 - Fehler an die Extension melden
        send({"type": "error", "message": str(e)})


if __name__ == "__main__":
    main()
    sys.stdout.flush()
    os._exit(0)  # Lesethread blockiert evtl. noch auf stdin; sauber ohne Interpreter-Shutdown beenden
