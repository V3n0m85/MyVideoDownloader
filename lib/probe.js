// Wertet erkannte Playlists im Hintergrund aus (Service Worker, ohne DOMParser):
// Varianten/Auflösungen, Dauer, Untertitel, LIVE, Verschlüsselung/DRM und zugehörige Unter-Playlists.
import { applyHeaders, releaseHeaders } from "./headers.js";
import { fetchText, fetchBytes } from "./net.js";
import { parseMaster, parseMedia, inspectMedia, decryptSegment } from "./hls.js";
import { videoResolution } from "./mediainfo.js";

// Auflösung aus dem Anfang des ersten Segments (bzw. Init-Segments) einer Media-Playlist
async function segmentResolution(text, playlistUrl, referer) {
  const media = parseMedia(text, playlistUrl);
  const first = media.map || media.segs[0];
  if (!first) return null;
  const encrypted = !media.map && first.key;
  // Verschlüsselte Segmente müssen vollständig geladen werden (CBC-Padding), sonst reichen 256 KB
  const range = first.range || (encrypted ? undefined : "0-262143");
  return withHeaders([first.url, first.key?.uri].filter(Boolean), referer, async () => {
    let bytes = await fetchBytes(first.url, { range, retries: 1 });
    if (encrypted) bytes = await decryptSegment(bytes, first);
    return videoResolution(bytes);
  });
}

async function withHeaders(url, referer, fn) {
  const h = await applyHeaders(url, referer);
  try {
    return await fn();
  } finally {
    await releaseHeaders(h);
  }
}

export async function probeHls(url, referer) {
  const text = await withHeaders(url, referer, () => fetchText(url));
  if (!text.trimStart().startsWith("#EXTM3U")) return { invalid: true };
  const { variants, subtitles } = parseMaster(text, url);
  if (!variants.length) {
    const info = inspectMedia(text);
    if (info.enc !== "drm") {
      try {
        const r = await segmentResolution(text, url, referer);
        if (r) Object.assign(info, r);
      } catch {
        /* Auflösung bleibt unbekannt */
      }
    }
    return info;
  }

  const children = new Set();
  for (const v of variants) {
    children.add(v.url);
    v.audioGroup.forEach((a) => children.add(a.url));
  }
  subtitles.forEach((s) => children.add(s.url));
  for (const m of text.matchAll(/#EXT-X-I-FRAME-STREAM-INF:.*URI="([^"]+)"/g)) children.add(new URL(m[1], url).href);

  // Audiospuren über alle Gruppen, je Sprache/Name einmal
  const audios = [];
  for (const v of variants) {
    for (const a of v.audioGroup) {
      const key = (a.lang || "") + "|" + (a.name || "");
      if (!audios.some((x) => x.key === key)) audios.push({ key, lang: a.lang, name: a.name, isDefault: a.isDefault });
    }
  }
  const info = {
    master: true,
    variants: variants.map((v) => ({ url: v.url, width: v.width, height: v.height, bandwidth: v.bandwidth, codecs: v.codecs })),
    subtitles: [...new Set(subtitles.map((s) => s.lang || s.name).filter(Boolean))],
    subtitleTracks: subtitles.map((s) => ({ ref: s.url, lang: s.lang, name: s.name, isDefault: s.isDefault })),
    audios: audios.map(({ key, ...a }) => a),
    enc: inspectMedia(text).enc, // SESSION-KEY im Master
    children: [...children],
  };
  // Dauer/LIVE/Verschlüsselung aus der kleinsten Variante (schnellster Abruf)
  const probeUrl = variants[variants.length - 1].url;
  try {
    const mediaText = await withHeaders(probeUrl, referer, () => fetchText(probeUrl));
    const m = inspectMedia(mediaText);
    // Master ohne RESOLUTION-Angaben: Auflösung der einzigen Variante aus dem Segment lesen
    if (variants.length === 1 && !variants[0].height && m.enc !== "drm" && !/^mp4a|^ac-3|^ec-3/.test(variants[0].codecs)) {
      const r = await segmentResolution(mediaText, probeUrl, referer).catch(() => null);
      if (r) Object.assign(info.variants[0], r);
    }
    info.duration = m.duration;
    info.live = m.live;
    if (info.enc !== "drm") info.enc = m.enc === "none" ? info.enc : m.enc;
  } catch (e) {
    info.error = e.message;
  }
  return info;
}

function isoDuration(s) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(s || "");
  if (!m) return 0;
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (parseFloat(m[4]) || 0);
}

const attrOf = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];

export async function probeDash(url, referer) {
  const text = await withHeaders(url, referer, () => fetchText(url));
  if (!/<MPD[\s>]/.test(text)) return { invalid: true };
  const mpd = /<MPD\b[^>]*>/.exec(text)?.[0] || "";
  const variants = [];
  const subtitles = new Set();
  const subtitleTracks = [];
  const audios = [];
  // Erste Periode genügt für die Vorschau
  const firstPeriod = /<Period\b[\s\S]*?<\/Period>/.exec(text)?.[0] || text;
  for (const as of firstPeriod.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)) {
    const asTag = as[1];
    const firstRep = /<Representation\b[^>]*>/.exec(as[2])?.[0] || "";
    const mime = attrOf(asTag, "mimeType") || attrOf(firstRep, "mimeType") || "";
    const codecs = attrOf(asTag, "codecs") || attrOf(firstRep, "codecs") || "";
    const type = attrOf(asTag, "contentType") || mime.split("/")[0];
    const lang = (attrOf(asTag, "lang") || "").toLowerCase();
    if (type === "text" || /^text\/|ttml|vtt/.test(mime) || /^(stpp|wvtt)/.test(codecs)) {
      subtitles.add(lang || "?");
      subtitleTracks.push({ ref: attrOf(firstRep, "id") || "", lang, name: lang });
      continue;
    }
    if (type === "audio" || /^audio\//.test(mime)) {
      const best = [...as[2].matchAll(/<Representation\b[^>]*>/g)]
        .map((r) => ({ id: attrOf(r[0], "id") || "", bandwidth: parseInt(attrOf(r[0], "bandwidth") || "0", 10) }))
        .sort((a, b) => b.bandwidth - a.bandwidth)[0];
      if (best) audios.push({ id: best.id, lang, name: /<Label>([^<]*)<\/Label>/.exec(as[2])?.[1] || lang });
      continue;
    }
    for (const rep of as[2].matchAll(/<Representation\b[^>]*>/g)) {
      const t = rep[0];
      const mime = attrOf(t, "mimeType") || attrOf(asTag, "mimeType") || "";
      const height = parseInt(attrOf(t, "height") || attrOf(asTag, "height") || "0", 10);
      if (!(type === "video" || /^video\//.test(mime) || height)) continue;
      variants.push({
        id: attrOf(t, "id") || "",
        width: parseInt(attrOf(t, "width") || "0", 10),
        height,
        bandwidth: parseInt(attrOf(t, "bandwidth") || "0", 10),
      });
    }
  }
  variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  const periods = (text.match(/<Period\b/g) || []).length;
  return {
    master: true,
    variants,
    audios,
    subtitleTracks,
    periods,
    subtitles: [...subtitles],
    duration: isoDuration(attrOf(mpd, "mediaPresentationDuration")),
    live: attrOf(mpd, "type") === "dynamic",
    enc: /<(\w+:)?ContentProtection\b/.test(text) ? "drm" : "none",
  };
}
