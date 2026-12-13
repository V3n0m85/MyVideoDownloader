// HLS: Master-/Media-Playlist parsen, AES-128 entschlüsseln.
import { fetchBytes } from "./net.js";

export function parseAttrs(s) {
  const out = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = m[3] !== undefined ? m[3] : m[2];
  return out;
}

// "len@off" -> "off-(off+len-1)"
function byteRange(spec, prevEnd) {
  const [len, off] = spec.split("@").map(Number);
  const start = Number.isFinite(off) ? off : prevEnd;
  return { range: `${start}-${start + len - 1}`, end: start + len };
}

// Liefert { variants, subtitles }. Varianten nach Bandbreite absteigend sortiert.
export function parseMaster(text, base) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const audios = {};
  const subtitles = [];
  for (const l of lines) {
    if (!l.startsWith("#EXT-X-MEDIA:")) continue;
    const a = parseAttrs(l.slice(13));
    if (!a.URI) continue;
    const entry = {
      url: new URL(a.URI, base).href,
      name: a.NAME || "",
      lang: (a.LANGUAGE || "").toLowerCase(),
      isDefault: a.DEFAULT === "YES",
    };
    if (a.TYPE === "AUDIO") (audios[a["GROUP-ID"]] ||= []).push(entry);
    else if (a.TYPE === "SUBTITLES") subtitles.push(entry);
  }
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
    const a = parseAttrs(lines[i].slice(18));
    const uri = lines.slice(i + 1).find((l) => l && !l.startsWith("#"));
    if (!uri) continue;
    const group = audios[a.AUDIO];
    const [w, h] = (a.RESOLUTION || "").split("x").map((n) => parseInt(n, 10) || 0);
    variants.push({
      url: new URL(uri, base).href,
      bandwidth: parseInt(a.BANDWIDTH || "0", 10),
      resolution: a.RESOLUTION || "",
      width: w || 0,
      height: h || 0,
      codecs: a.CODECS || "",
      audio: group ? group.find((g) => g.isDefault) || group[0] : null,
      audioGroup: group || [],
    });
  }
  variants.sort((x, y) => y.bandwidth - x.bandwidth);
  return { variants, subtitles };
}

export function parseMedia(text, base) {
  const segs = [];
  let key = null;
  let map = null;
  let seq = 0;
  let live = true;
  let pendingRange = null;
  let prevEnd = 0;
  let dur = 0;
  let targetDuration = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = parseInt(line.split(":")[1], 10) || 0;
    else if (line.startsWith("#EXT-X-TARGETDURATION:")) targetDuration = parseFloat(line.split(":")[1]) || 0;
    else if (line.startsWith("#EXTINF:")) dur = parseFloat(line.slice(8)) || 0;
    else if (line.startsWith("#EXT-X-ENDLIST")) live = false;
    else if (line.startsWith("#EXT-X-KEY:")) {
      const a = parseAttrs(line.slice(11));
      if (a.METHOD === "NONE") key = null;
      else if (a.METHOD === "AES-128") key = { uri: new URL(a.URI, base).href, iv: a.IV || null };
      else throw new Error(`Verschlüsselung ${a.METHOD} wird nicht unterstützt (DRM).`);
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const a = parseAttrs(line.slice(11));
      map = { url: new URL(a.URI, base).href };
      if (a.BYTERANGE) map.range = byteRange(a.BYTERANGE, 0).range;
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      const r = byteRange(line.slice(17), prevEnd);
      pendingRange = r.range;
      prevEnd = r.end;
    } else if (line && !line.startsWith("#")) {
      segs.push({ url: new URL(line, base).href, range: pendingRange || undefined, key, seq: seq++, dur });
      pendingRange = null;
      dur = 0;
    }
  }
  return { segs, map, live, targetDuration };
}

// Schnelle Auswertung einer Media-Playlist für die Vorschau (ohne Fehler bei DRM)
export function inspectMedia(text) {
  let duration = 0;
  let segments = 0;
  let live = true;
  let enc = "none";
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith("#EXTINF:")) {
      duration += parseFloat(l.slice(8)) || 0;
      segments++;
    } else if (l.startsWith("#EXT-X-ENDLIST") || l === "#EXT-X-PLAYLIST-TYPE:VOD") live = false;
    else if (l.startsWith("#EXT-X-KEY:") || l.startsWith("#EXT-X-SESSION-KEY:")) {
      const a = parseAttrs(l.slice(l.indexOf(":") + 1));
      if (a.METHOD === "AES-128" && !/widevine|playready|streamingkeydelivery/i.test(a.KEYFORMAT || "")) {
        if (enc === "none") enc = "aes";
      } else if (a.METHOD && a.METHOD !== "NONE") enc = "drm";
    }
  }
  return { duration, segments, live, enc };
}

const keyCache = new Map();

export async function decryptSegment(data, seg, { signal } = {}) {
  if (!seg.key) return data;
  if (!keyCache.has(seg.key.uri)) {
    keyCache.set(
      seg.key.uri,
      fetchBytes(seg.key.uri, { signal }).then((raw) =>
        crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["decrypt"])
      )
    );
  }
  const cryptoKey = await keyCache.get(seg.key.uri);
  const iv = new Uint8Array(16);
  if (seg.key.iv) {
    const hex = seg.key.iv.replace(/^0x/i, "").padStart(32, "0");
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else {
    new DataView(iv.buffer).setUint32(12, seg.seq);
  }
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, data));
}
