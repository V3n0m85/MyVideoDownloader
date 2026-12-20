// Erkennt den Typ einer eingefügten URL: an der Endung, sonst am Inhalt (erste Bytes) bzw. Content-Type.
import { applyHeaders, releaseHeaders } from "./headers.js";
import { t } from "./i18n.js";

const EXT = [
  [/\.m3u8(?:$|[?#])/i, "hls"],
  [/\.mpd(?:$|[?#])/i, "dash"],
  [/\.(vtt|srt)(?:$|[?#])/i, "subtitle"],
  [/\.(mp4|m4v|webm|mkv|mov|flv|mp3|m4a|aac|ogg|oga|opus|wav|flac|ts)(?:$|[?#])/i, "file"],
];

export function kindFromUrl(url) {
  for (const [re, k] of EXT) if (re.test(url)) return k;
  return null;
}

export function fileExt(url, mime = "") {
  try {
    const m = /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname);
    if (m && !/^(php|html?|aspx?|m3u8|mpd|jsp)$/i.test(m[1])) return m[1].toLowerCase();
  } catch {
    /* ignorieren */
  }
  const map = { "video/mp4": "mp4", "video/webm": "webm", "audio/mpeg": "mp3", "audio/mp4": "m4a", "video/x-matroska": "mkv", "text/vtt": "vtt" };
  return map[mime] || "mp4";
}

const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export function titleFromUrl(url) {
  try {
    const u = new URL(url);
    const last = safeDecode(u.pathname.split("/").filter(Boolean).pop() || u.hostname);
    const base = last.replace(/\.[a-z0-9]{2,5}$/i, "");
    // generische Playlist-Namen: Ordnernamen davor verwenden
    if (/^(index|master|playlist|manifest|chunklist|stream)(_\w+)?$/i.test(base)) {
      const parts = u.pathname.split("/").filter(Boolean);
      return safeDecode(parts[parts.length - 2] || u.hostname);
    }
    return base || u.hostname;
  } catch {
    return "video";
  }
}

async function readHead(r, n) {
  const reader = r.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const out = new Uint8Array(n);
  let len = 0;
  try {
    while (len < n) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.subarray(0, n - len);
      out.set(take, len);
      len += take.length;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return out.subarray(0, len);
}

// Liefert { kind, url, mime, ext, title } oder wirft einen Fehler
export async function detectUrl(raw, referer = "") {
  const url = String(raw || "").trim();
  if (!/^https?:\/\//i.test(url)) throw new Error(t("Bitte eine http(s)-Adresse einfügen."));
  new URL(url); // wirft bei ungültiger Adresse
  let kind = kindFromUrl(url);
  let mime = "";
  if (!kind) {
    const h = await applyHeaders(url, referer || new URL(url).origin + "/");
    try {
      const r = await fetch(url, { credentials: "include", headers: { Range: "bytes=0-4095" } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      mime = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      // nur den Anfang lesen: ignoriert der Server den Range-Header, käme sonst die ganze Datei
      const head = new TextDecoder().decode(await readHead(r, 4096));
      if (/mpegurl/.test(mime) || head.trimStart().startsWith("#EXTM3U")) kind = "hls";
      else if (/dash\+xml/.test(mime) || /<MPD[\s>]/.test(head)) kind = "dash";
      else if (/^text\/vtt|x-subrip/.test(mime) || head.startsWith("WEBVTT")) kind = "subtitle";
      else if (/^(video|audio)\//.test(mime) || /octet-stream/.test(mime)) kind = "file";
    } finally {
      await releaseHeaders(h);
    }
  }
  if (!kind) throw new Error(t("Unter dieser Adresse wurde keine Mediendatei oder Playlist erkannt."));
  return { kind, url, mime, ext: kind === "subtitle" ? (/\.srt/i.test(url) ? "srt" : "vtt") : fileExt(url, mime), title: titleFromUrl(url) };
}
