// Job-Engine (läuft im Hintergrund-Runner, offscreen.js).
//
// Job-Spezifikation (serialisierbar):
// { id, kind: "file"|"hls"|"dash"|"subtitle"|"page", url, title, pageUrl, referer, ext, thumb,
//   options: { output: "video"|"audio", audioFormat: "mp3"|"m4a", quality: "best"|"worst"|Zahl,
//     variantUrl, audioUrl (null = ohne), audioLang, videoRepId, audioRepId (null = ohne),
//     convertTs, subtitles: true|false|"all"|[refs], subtitleMode: "file"|"embed"|"both", subtitleFormat,
//     preset: "none"|"720p"|…|"gif", trim: { start, end }, live: true|false, native: bool } }
//
// ctl: { signal (Abbruch/Pause, reason "pause"), stopSignal (Live-Aufnahme beenden), settings (für die Seite),
//        progress(done, total, stage), log(text), warn(text), state (Fortsetzungsdaten), checkpoint(), dir }
// Rückgabe: { files: [{ filename, path, size, downloadId }] }
//
// Spuren werden segmentweise ins private Dateisystem (OPFS) geschrieben. Der Stand (fertige Segmente,
// gesicherte Bytes) liegt in ctl.state; nach einer Unterbrechung geht es dort weiter.

import { applyHeaders, releaseHeaders } from "./headers.js";
import { fetchText, fetchBytes, ordered, sleep, throttle, rateLimited } from "./net.js";
import { parseMaster, parseMedia, decryptSegment } from "./hls.js";
import { parseMpd } from "./dash.js";
import { runFFmpeg } from "./mux.js";
import { mergeVtt, vttToSrt, ttmlDocsFromBytes, ttmlToCues, cuesToVtt, wvttTimescale, wvttCuesFromSegment, joinCues, iso3 } from "./subs.js";
import { nativeRun } from "./native.js";
import { renderBase, parseList, smartTitle } from "./settings.js";
import { presetInfo, trimArgs } from "./presets.js";
import { openFile, getFile } from "./opfs.js";
import { ext } from "./ext.js";
import { retime } from "./mp4fix.js";
import { t } from "./i18n.js";

const MIME = {
  mp4: "video/mp4", m4a: "audio/mp4", mp3: "audio/mpeg", webm: "video/webm", weba: "audio/webm", mkv: "video/x-matroska",
  ts: "video/mp2t", vtt: "text/vtt", srt: "application/x-subrip", gif: "image/gif",
};
const MB = 1024 * 1024;
const abortError = () => new DOMException("Abgebrochen", "AbortError");

// ---------- Hilfen ----------
export function pickQuality(list, q) {
  if (!list.length) return null;
  if (q == null || q === "best") return list[0];
  if (q === "worst") return list[list.length - 1];
  const h = Number(q);
  const fitting = list.filter((x) => x.height && x.height <= h).sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  return fitting[0] || list[list.length - 1];
}

// Wartet auf das Ende eines Browser-Downloads (Abfrage, da das Offscreen-Dokument keine Ereignisse erhält)
async function waitDownload(id, ctl, onProgress) {
  for (;;) {
    if (ctl.signal.aborted) {
      if (ctl.signal.reason === "pause") await ext.pauseDownload(id).catch(() => {});
      else await ext.cancelDownload(id).catch(() => {});
      throw abortError();
    }
    const [item] = await ext.searchDownloads({ id });
    if (!item) throw new Error(t("Download wurde entfernt."));
    if (item.state === "complete") return item;
    if (item.state === "interrupted") {
      throw Object.assign(new Error(t("Download fehlgeschlagen: {0}", item.error || "?")), { downloadError: item.error, canResume: item.canResume });
    }
    onProgress?.(item.bytesReceived, item.totalBytes);
    await new Promise((r) => setTimeout(r, 400));
  }
}

// Dateinamen in ASCII umschreiben (für Systeme, deren Dateisystem-Kodierung keine Umlaute erlaubt)
export function asciiName(path) {
  const map = { ä: "ae", ö: "oe", ü: "ue", Ä: "Ae", Ö: "Oe", Ü: "Ue", ß: "ss", "–": "-", "—": "-", "„": '"', "“": '"', "”": '"', "‘": "'", "’": "'", "…": "..." };
  return path
    .replace(/[äöüÄÖÜß–—„“”‘’…]/g, (c) => map[c])
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["']/g, "");
}

// chrome.downloads.download mit Rückfall auf einen ASCII-Dateinamen bei "Invalid filename"
async function startDownload(opts, ctl) {
  try {
    return await ext.download(opts);
  } catch (err) {
    if (!/invalid filename/i.test(err.message) || !opts.filename) throw err;
    const alt = asciiName(opts.filename);
    if (alt === opts.filename) throw err;
    ctl?.log?.(t("Dateiname vom System abgelehnt, verwende: {0}", alt));
    return ext.download({ ...opts, filename: alt });
  }
}

async function saveBlob(blob, relPath, ctl) {
  const url = URL.createObjectURL(blob);
  try {
    const id = await startDownload({ url, filename: relPath, saveAs: !!ctl.settings.saveAs, conflictAction: "uniquify" }, ctl);
    const item = await waitDownload(id, { ...ctl, signal: new AbortController().signal });
    return { filename: relPath, path: item.filename, size: item.fileSize || blob.size, downloadId: id };
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }
}

// Wartet ms, endet früher bei Stopp (auflösen) oder Abbruch (Fehler)
function waitOrStop(ms, ctl) {
  return new Promise((resolve, reject) => {
    if (ctl.stopSignal?.aborted) return resolve();
    const tm = setTimeout(done, ms);
    function done() {
      clearTimeout(tm);
      ctl.stopSignal?.removeEventListener("abort", done);
      ctl.signal.removeEventListener("abort", fail);
      resolve();
    }
    function fail() {
      clearTimeout(tm);
      reject(abortError());
    }
    ctl.stopSignal?.addEventListener("abort", done, { once: true });
    ctl.signal.addEventListener("abort", fail, { once: true });
  });
}

const stopped = (ctl) => !!ctl.stopSignal?.aborted;

function base(job, ctl, quality) {
  return renderBase(ctl.settings, { title: job.title, pageUrl: job.pageUrl, url: job.url, quality });
}

async function getChunk(c, ctl, onRetry) {
  const data = await fetchBytes(c.url, { range: c.range, signal: ctl.signal, onRetry });
  return c.key ? decryptSegment(data, c, { signal: ctl.signal }) : data;
}

// Lädt alle Chunks eines Tracks geordnet und parallel auf die Platte, mit Sicherungspunkten
async function downloadTrack(track, idx, ctl, counter) {
  const tracks = (ctl.state.tracks ||= []);
  let st = tracks[idx];
  if (!st || st.count !== track.chunks.length) st = tracks[idx] = { done: 0, bytes: 0, count: track.chunks.length };
  const path = `${ctl.dir}/t${idx}.${track.inExt}`;
  const f = await openFile(path, st.bytes);
  if (f.size < st.bytes) {
    // Datei kürzer als gesichert (sollte nicht vorkommen): Track neu laden
    st.done = 0;
    st.bytes = 0;
    await f.truncate(0);
  }
  counter.done += st.done;
  if (st.done) ctl.log(t("Setze Spur {0} bei Segment {1} von {2} fort.", idx + 1, st.done + 1, st.count));
  let sinceFlush = 0;
  // Adaptive Parallelität: halbieren bei Fehlern/Drosselung, langsam wieder erhöhen
  const max = Math.max(1, ctl.settings.segmentConcurrency || 6);
  const adaptive = ctl.settings.adaptiveConcurrency !== false;
  const lim = { cur: adaptive ? Math.max(1, Math.ceil(max / 2)) : max, ok: 0 };
  const onRetry = (err) => {
    if (!adaptive || lim.cur <= 1) return;
    lim.cur = Math.max(1, Math.floor(lim.cur / 2));
    lim.ok = 0;
    ctl.log(t("Fehler beim Laden ({0}), weniger parallele Segmente: {1}", err.message, lim.cur));
  };
  try {
    await ordered(
      track.chunks.slice(st.done),
      () => lim.cur,
      (c) =>
        getChunk(c, ctl, onRetry).then((d) => {
          if (adaptive && ++lim.ok >= 6 && lim.cur < max) {
            lim.cur++;
            lim.ok = 0;
          }
          return d;
        }),
      async (data) => {
        if (track.rebase) retime(data, (st.retime ||= { next: 0, trexDur: 0 }));
        await f.write(data);
        st.done++;
        counter.done++;
        ctl.progress(counter.done, counter.total, `${t("Segmente")} · ${lim.cur}×`);
        if (++sinceFlush >= 6) {
          await f.flush();
          st.bytes = f.size;
          sinceFlush = 0;
          ctl.checkpoint();
        }
      }
    );
    await f.flush();
    st.bytes = f.size;
    ctl.checkpoint();
  } catch (e) {
    // gesicherten Stand festhalten, damit Pause/Fortsetzen nichts doppelt lädt
    try {
      await f.flush();
      st.bytes = f.size;
      ctl.checkpoint();
    } catch {
      /* ignorieren */
    }
    throw e;
  } finally {
    await f.close();
  }
  return { path, kind: track.kind, inExt: track.inExt, ext: track.ext, rebase: track.rebase };
}

// ---------- Untertitel ----------
function wantedSubtitles(list, opt, settings) {
  if (!list.length || opt === false) return [];
  if (opt === "all") return list;
  if (Array.isArray(opt)) return list.filter((s) => opt.includes(s.ref));
  const auto = opt === true || (opt === undefined && settings.includeSubtitles);
  if (!auto) return [];
  const langs = parseList(settings.subtitleLangs);
  if (langs.length) return list.filter((s) => langs.some((l) => s.lang === l || s.lang.startsWith(l + "-")));
  return [list.find((s) => s.isDefault) || list[0]];
}

async function subtitleText(sub, ctl) {
  const bytes = async (c) => fetchBytes(c.url, { range: c.range, signal: ctl.signal });
  if (sub.dash) {
    const rep = sub.dash;
    if (rep.mp4 === "wvtt") {
      const ts = rep.init ? wvttTimescale(await bytes(rep.init)) : 1000;
      const cues = [];
      for (const s of rep.segments) if (!s.init) cues.push(...wvttCuesFromSegment(await bytes(s), ts));
      return cuesToVtt(joinCues(cues));
    }
    const chunks = [];
    for (const s of rep.segments) if (!s.init) chunks.push(await bytes(s));
    if (rep.mp4 === "stpp" || /ttml|xml/.test(rep.mime)) return cuesToVtt(joinCues(ttmlToCues(ttmlDocsFromBytes(chunks))));
    const texts = chunks.map((c) => new TextDecoder().decode(c));
    return texts.length > 1 ? mergeVtt(texts) : texts[0];
  }
  const raw = await fetchText(sub.url, { signal: ctl.signal });
  if (raw.trimStart().startsWith("#EXTM3U")) {
    const media = parseMedia(raw, sub.url);
    const texts = [];
    for (const s of media.segs) texts.push(new TextDecoder().decode(await bytes(s)));
    return mergeVtt(texts);
  }
  if (/<tt[\s>]/.test(raw)) return cuesToVtt(ttmlToCues([raw]));
  if (/^\s*\d+\s*\n\d{2}:\d{2}:\d{2},\d{3}/.test(raw)) {
    // SRT -> VTT
    return "WEBVTT\n\n" + raw.replace(/\r\n?/g, "\n").replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2").replace(/^\d+\n(?=\d{2}:)/gm, "");
  }
  return raw;
}

async function loadSubtitles(list, job, ctl) {
  const out = [];
  for (const sub of list) {
    const urls = sub.dash ? [sub.dash.init?.url, ...sub.dash.segments.map((s) => s.url)].filter(Boolean) : [sub.url];
    const h = await applyHeaders(urls, job.referer);
    try {
      out.push({ lang: sub.lang || "", name: sub.name || sub.lang || "sub", vtt: await subtitleText(sub, ctl) });
    } catch (e) {
      if (e.name === "AbortError") throw e;
      ctl.warn(t("Untertitel {0} fehlgeschlagen: {1}", sub.lang || sub.name || "", e.message));
    } finally {
      await releaseHeaders(h);
    }
  }
  return out;
}

// ---------- Metadaten und Cover ----------
function metadataArgs(job, ctl) {
  const s = ctl.settings;
  const title = (s.stripSiteName ? smartTitle(job.title, job.pageUrl) : job.title) || "";
  const src = job.pageUrl || job.url || "";
  const date = new Date().toISOString().slice(0, 10);
  const a = [];
  if (title) a.push("-metadata", `title=${title}`);
  if (src) a.push("-metadata", `comment=${src}`, "-metadata", `description=${src}`);
  a.push("-metadata", `date=${date}`);
  return a;
}

async function loadCover(job, ctl) {
  const thumb = job.thumb || "";
  if (!thumb) return null;
  if (thumb.startsWith("data:image/")) {
    const [head, b64] = thumb.split(",");
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return { bytes: u8, ext: /png/.test(head) ? "png" : "jpg" };
  }
  if (!/^https?:/i.test(thumb)) return null;
  const h = await applyHeaders(thumb, job.referer);
  try {
    const bytes = await fetchBytes(thumb, { signal: ctl.signal, retries: 2 });
    if (bytes.length > 3 * MB) return null;
    const ext = bytes[0] === 0x89 && bytes[1] === 0x50 ? "png" : bytes[0] === 0xff && bytes[1] === 0xd8 ? "jpg" : "img";
    return { bytes, ext };
  } finally {
    await releaseHeaders(h);
  }
}

// ---------- Abschluss: Spuren + Untertitel -> Datei(en) ----------
async function finish(job, ctl, { tracks, subs = [], quality = "" }) {
  const s = ctl.settings;
  const o = job.options || {};
  const output = o.output || "video";
  const audioFormat = o.audioFormat || s.audioFormat;
  const preset = output === "audio" ? null : presetInfo(o.preset ?? s.convertPreset);
  const trim = trimArgs(o.trim);
  const subMode = o.subtitleMode || s.subtitleMode;
  const subFormat = o.subtitleFormat || s.subtitleFormat;
  const gif = preset?.ext === "gif";
  const embed = output === "video" && !gif && subs.length > 0 && subMode !== "file";
  const subFiles = subs.length > 0 && (subMode !== "embed" || output === "audio" || gif);
  const convertTs = o.convertTs ?? s.convertTs;

  const files = await Promise.all(tracks.map((tr) => getFile(tr.path)));
  const totalBytes = files.reduce((n, f) => n + f.size, 0);
  const basePath = base(job, ctl, output === "audio" ? "audio" : quality + (preset && !gif ? "" : ""));
  const results = [];

  let mode;
  if (output === "audio") mode = "audio";
  else if (preset || trim.active || embed || tracks.length > 1 || tracks.some((tr) => tr.rebase) || (tracks[0].inExt === "ts" && convertTs)) mode = "ffmpeg";
  else mode = "raw";
  // Metadaten/Cover brauchen einen ffmpeg-Durchlauf (ohne Neukodierung)
  const metaFormats = ["mp4", "m4a", "mp3"];
  if (mode === "raw" && s.embedMetadata && metaFormats.includes(tracks[0].ext) && totalBytes <= s.maxMuxMB * MB) mode = "ffmpeg";

  if (mode === "ffmpeg" && !preset && totalBytes > s.maxMuxMB * MB) {
    ctl.warn(t("Zu groß zum Zusammenführen im Browser ({0} MB): Spuren werden einzeln gespeichert. Mit dem lokalen Helfer entsteht eine Datei.", Math.round(totalBytes / MB)));
    mode = tracks.length > 1 ? "separate" : "raw";
  }

  ctl.progress(0, 0, t("Wird gespeichert"));
  if (mode === "raw") {
    results.push(await saveBlob(files[0], `${basePath}.${tracks[0].ext}`, ctl));
  } else if (mode === "separate") {
    for (let i = 0; i < tracks.length; i++) {
      const tr = tracks[i];
      const e = tr.kind === "a" ? (tr.inExt === "webm" ? "weba" : tr.inExt === "mp4" ? "m4a" : tr.inExt) : tr.ext;
      results.push(await saveBlob(files[i], `${basePath}.${tr.kind === "a" ? "audio" : "video"}.${e}`, ctl));
    }
  } else {
    // ffmpeg-Befehl aufbauen
    const inputs = [];
    const args = [];
    tracks.forEach((tr, i) => {
      const name = `t${i}.${tr.inExt}`;
      inputs.push({ name, blob: files[i] });
      args.push(...trim.pre, "-i", `{in:${name}}`);
    });
    if (embed) {
      subs.forEach((sub, j) => {
        const name = `s${j}.vtt`;
        inputs.push({ name, blob: new Blob([sub.vtt], { type: "text/vtt" }) });
        args.push(...trim.pre, "-i", `{in:${name}}`);
      });
    }
    const ai = tracks.findIndex((tr) => tr.kind === "a");
    const vi = Math.max(0, tracks.findIndex((tr) => tr.kind !== "a"));
    let outExt;
    if (mode === "audio") outExt = audioFormat === "m4a" ? "m4a" : "mp3";
    else outExt = preset ? preset.ext : tracks.every((tr) => tr.inExt === "webm") ? "webm" : tracks.some((tr) => tr.inExt === "webm") ? "mkv" : "mp4";

    // Cover als zusätzliche Eingabe (nur MP4/M4A/MP3)
    let coverIdx = -1;
    if (s.embedMetadata && metaFormats.includes(outExt)) {
      try {
        const cover = await loadCover(job, ctl);
        if (cover) {
          coverIdx = tracks.length + (embed ? subs.length : 0);
          const name = `cover.${cover.ext}`;
          inputs.push({ name, blob: new Blob([cover.bytes]) });
          args.push("-i", `{in:${name}}`);
        }
      } catch (err) {
        if (err.name === "AbortError") throw err;
        ctl.log(t("Cover konnte nicht geladen werden: {0}", err.message));
      }
    }

    if (mode === "audio") {
      const src = ai >= 0 ? ai : 0;
      args.push("-map", `${src}:a:0`);
      if (outExt === "mp3") args.push("-c:a", "libmp3lame", "-q:a", "2");
      else args.push("-c:a", "copy");
      if (coverIdx >= 0) {
        args.push("-map", `${coverIdx}:0`, "-c:v:0", "mjpeg", "-disposition:v:0", "attached_pic");
        if (outExt === "mp3") args.push("-id3v2_version", "3");
      }
    } else {
      args.push("-map", `${vi}:v:0`);
      if (!gif) args.push("-map", ai >= 0 ? `${ai}:a:0` : `${vi}:a:0?`);
      if (embed) subs.forEach((_, j) => args.push("-map", `${tracks.length + j}:0`));
      if (preset) args.push(...preset.video, ...(preset.audio || ["-an"]));
      else args.push("-c:v:0", "copy", "-c:a", "copy");
      if (embed) {
        args.push("-c:s", outExt === "mp4" ? "mov_text" : outExt === "webm" ? "webvtt" : "srt");
        subs.forEach((sub, j) => args.push(`-metadata:s:s:${j}`, `language=${iso3(sub.lang)}`, `-metadata:s:s:${j}`, `title=${sub.name}`));
      }
      if (coverIdx >= 0) args.push("-map", `${coverIdx}:0`, "-c:v:1", "mjpeg", "-disposition:v:1", "attached_pic");
    }
    if (s.embedMetadata && outExt !== "gif") args.push(...metadataArgs(job, ctl));
    args.push(...trim.post);
    if (outExt === "mp4" || outExt === "m4a") args.push("-movflags", "+faststart");
    const out = `out.${outExt}`;
    const stage = mode === "audio" ? t("Audio extrahieren") : preset ? t("Umwandeln") : t("Zusammenführen");
    const run = (a) =>
      runFFmpeg({
        inputs,
        args: [...a, out],
        out,
        type: MIME[outExt],
        signal: ctl.signal,
        onLog: (m) => ctl.log(m),
        onProgress: (p) => ctl.progress(Math.max(0, Math.min(1, p)) * 100, 100, stage),
      });
    ctl.progress(0, 100, stage);
    let blob;
    try {
      blob = await run(args);
    } catch (e) {
      if (e.name === "AbortError" || mode !== "audio" || outExt !== "m4a") throw e;
      ctl.log(t("Audio kann nicht direkt kopiert werden, kodiere nach AAC."));
      const i = args.indexOf("-c:a");
      args.splice(i, 2, "-c:a", "aac", "-b:a", "192k");
      blob = await run(args);
    }
    ctl.progress(1, 1, t("Wird gespeichert"));
    results.push(await saveBlob(blob, `${basePath}.${outExt}`, ctl));
  }

  if (subFiles) {
    for (const sub of subs) {
      const lang = (sub.lang || sub.name || "sub").replace(/[^\w-]+/g, "_");
      const text = subFormat === "srt" ? vttToSrt(sub.vtt) : sub.vtt;
      results.push(await saveBlob(new Blob([text], { type: MIME[subFormat] }), `${basePath}.${lang}.${subFormat}`, ctl));
    }
  }
  return { files: results };
}

// ---------- Live-Aufnahme ----------
async function recordLoop(track, idx, ctl, fetchNew) {
  const st = (ctl.state.tracks ||= [])[idx] || (ctl.state.tracks[idx] = { done: 0, bytes: 0, seconds: 0, seen: [] });
  const path = `${ctl.dir}/t${idx}.${track.inExt}`;
  const f = await openFile(path, st.bytes);
  const seen = new Set(st.seen);
  const maxSec = (ctl.settings.liveMaxMinutes || 240) * 60;
  let first = !st.done;
  try {
    while (!stopped(ctl)) {
      const { segs, init, ended, wait } = await fetchNew();
      if (init && !st.init) {
        await f.write(await getChunk(init, ctl));
        st.init = true;
      }
      let fresh = segs.filter((s) => !seen.has(s.uid));
      if (first) fresh = fresh.slice(-3); // am Live-Rand beginnen
      first = false;
      for (const s of fresh) {
        if (stopped(ctl)) break;
        let data;
        try {
          data = await getChunk(s, ctl);
        } catch (e) {
          if (e.name === "AbortError") throw e;
          ctl.log(t("Segment übersprungen: {0}", e.message));
          seen.add(s.uid);
          continue;
        }
        await f.write(data);
        await f.flush();
        seen.add(s.uid);
        st.done++;
        st.bytes = f.size;
        st.seconds += s.dur || 0;
        st.seen = [...seen].slice(-500);
        ctl.checkpoint();
        if (idx === 0) ctl.progress(st.seconds, 0, t("Aufnahme"));
      }
      if (ended || st.seconds >= maxSec) break;
      await waitOrStop(wait, ctl);
    }
  } finally {
    await f.close();
  }
  return { path, kind: track.kind, inExt: track.inExt, ext: track.ext };
}

async function recordHls(urls, kinds, job, ctl) {
  ctl.state.live = true;
  const loops = urls.map((u, i) => {
    let inExt = "ts";
    const fetchNew = async () => {
      const media = parseMedia(await fetchText(u, { signal: ctl.signal }), u);
      if (media.map) inExt = "mp4";
      return {
        segs: media.segs.map((s) => ({ ...s, uid: String(s.seq) })),
        init: media.map,
        ended: !media.live,
        wait: Math.max(1000, (media.targetDuration || 4) * 500),
      };
    };
    return { u, i, fetchNew, get inExt() { return inExt; } };
  });
  // erste Abfrage bestimmt das Format
  for (const l of loops) await l.fetchNew();
  ctl.state.liveTracks = loops.map((l) => ({ kind: kinds[l.i], inExt: l.inExt, ext: l.inExt }));
  ctl.checkpoint();
  const tracks = await Promise.all(loops.map((l) => recordLoop(ctl.state.liveTracks[l.i], l.i, ctl, l.fetchNew)));
  return tracks;
}

async function recordDash(job, ctl, pick) {
  ctl.state.live = true;
  const reps = pick(parseMpd(await fetchText(job.url, { signal: ctl.signal }), job.url));
  ctl.state.liveTracks = reps.map((r) => {
    const webm = /webm/i.test(r.mime);
    return { kind: r.type === "audio" ? "a" : "v", inExt: webm ? "webm" : "mp4", ext: webm ? "webm" : "mp4", id: r.id };
  });
  ctl.checkpoint();
  return Promise.all(
    ctl.state.liveTracks.map((tr, i) =>
      recordLoop(tr, i, ctl, async () => {
        const mpd = parseMpd(await fetchText(job.url, { signal: ctl.signal }), job.url, { now: Date.now() });
        const rep = [...mpd.video, ...mpd.audio].find((r) => r.id === tr.id);
        if (!rep) throw new Error(t("Spur {0} ist nicht mehr in der MPD.", tr.id));
        return {
          segs: rep.segments.filter((s) => !s.init).map((s) => ({ ...s, uid: s.url })),
          init: rep.init,
          ended: !mpd.live,
          wait: Math.max(1000, (mpd.minimumUpdatePeriod || 2) * 1000),
        };
      })
    )
  );
}

// Bei geplanten Aufnahmen ist der Stream zum Start evtl. noch nicht online: bis zu waitMin Minuten warten
async function fetchPlaylist(job, ctl) {
  const sch = job.options?.schedule;
  const deadline = sch ? (sch.start || Date.now()) + (sch.waitMin ?? 30) * 60000 : 0;
  for (;;) {
    try {
      return await fetchText(job.url, { signal: ctl.signal });
    } catch (e) {
      if (e.name === "AbortError" || !sch || Date.now() > deadline || stopped(ctl)) throw e;
      ctl.progress(0, 0, t("Warte auf Stream"));
      ctl.log(t("Stream noch nicht verfügbar ({0}), neuer Versuch in 20 s.", e.message));
      await waitOrStop(20000, ctl);
    }
  }
}

// ---------- Job-Typen ----------
function hlsTrack(media, kind) {
  const chunks = [];
  if (media.map) chunks.push({ url: media.map.url, range: media.map.range });
  chunks.push(...media.segs);
  const e = media.map ? "mp4" : "ts";
  return { chunks, ext: e, inExt: e, kind };
}

async function runHls(job, ctl) {
  const o = job.options || {};
  const handle = await applyHeaders(job.url, job.referer);
  try {
    const text = await fetchPlaylist(job, ctl);
    const { variants, subtitles } = parseMaster(text, job.url);
    const choice = (ctl.state.choice ||= {});
    let videoUrl = job.url;
    let audioUrl = null;
    let quality = "";
    if (variants.length) {
      const v =
        (choice.variantUrl && variants.find((x) => x.url === choice.variantUrl)) ||
        (o.variantUrl && variants.find((x) => x.url === o.variantUrl)) ||
        pickQuality(variants, o.quality ?? ctl.settings.quality);
      videoUrl = v.url;
      if (choice.audioUrl !== undefined) audioUrl = choice.audioUrl;
      else if (o.audioUrl !== undefined) audioUrl = o.audioUrl;
      else if (o.audioLang) {
        const a = v.audioGroup.find((x) => x.lang === o.audioLang || x.name === o.audioLang);
        audioUrl = (a || v.audio)?.url || null;
      } else audioUrl = v.audio?.url || null;
      quality = v.height ? `${v.height}p` : "";
      Object.assign(choice, { variantUrl: v.url, audioUrl });
    }
    const audioOnly = o.output === "audio" && audioUrl;
    const urls = audioOnly ? [audioUrl] : [videoUrl, audioUrl].filter(Boolean);
    const kinds = audioOnly ? ["a"] : urls.length > 1 ? ["v", "a"] : ["av"];
    await applyHeaders(urls, job.referer).then((h) => handle.ids.push(...h.ids));

    const subList = wantedSubtitles(subtitles.map((s) => ({ ...s, ref: s.url })), o.subtitles, ctl.settings);

    let tracks;
    if (ctl.state.live && ctl.state.liveTracks && ctl.resumed) {
      // Unterbrochene Live-Aufnahme: vorhandenes Material abschließen
      tracks = ctl.state.liveTracks.map((tr, i) => ({ ...tr, path: `${ctl.dir}/t${i}.${tr.inExt}` }));
    } else {
      const medias = [];
      for (const u of urls) medias.push(parseMedia(await fetchText(u, { signal: ctl.signal }), u));
      if (!medias[0].segs.length) throw new Error(t("Keine Segmente in der Playlist gefunden."));
      if (medias.some((m) => m.live) && o.live !== false) {
        ctl.log(t("Live-Stream: Aufnahme läuft bis „Stopp“."));
        tracks = await recordHls(urls, kinds, job, ctl);
      } else {
        const list = medias.map((m, i) => hlsTrack(m, kinds[i]));
        const counter = { done: 0, total: list.reduce((n, tr) => n + tr.chunks.length, 0) };
        tracks = [];
        for (let i = 0; i < list.length; i++) tracks.push(await downloadTrack(list[i], i, ctl, counter));
      }
    }
    const subs = await loadSubtitles(subList, job, ctl);
    return await finish(job, ctl, { tracks, subs, quality });
  } finally {
    await releaseHeaders(handle);
  }
}

function dashTrack(rep, kind) {
  const webm = /webm/i.test(rep.mime);
  const audioOnly = kind === "a";
  return {
    rebase: !webm && !!rep.periodInits, // mehrere Perioden: Zeitstempel springen an den Grenzen
    chunks: [...(rep.init ? [rep.init] : []), ...rep.segments],
    inExt: webm ? "webm" : "mp4",
    ext: webm ? (audioOnly ? "weba" : "webm") : audioOnly ? "m4a" : "mp4",
    kind,
  };
}

async function runDash(job, ctl) {
  const o = job.options || {};
  const handle = await applyHeaders(job.url, job.referer);
  try {
    const mpd = parseMpd(await fetchPlaylist(job, ctl), job.url, { now: Date.now() });
    mpd.warnings.forEach((w) => ctl.log(t("Hinweis: {0}", w)));
    const choice = (ctl.state.choice ||= {});
    const audioOnly = o.output === "audio";
    const pick = (m) => {
      let video = null;
      if (!audioOnly) {
        const vid = choice.videoRepId ?? o.videoRepId;
        video = vid !== undefined ? m.video.find((r) => r.id === vid) || null : pickQuality(m.video, o.quality ?? ctl.settings.quality);
      }
      const aid = choice.audioRepId ?? o.audioRepId;
      const audio =
        aid !== undefined
          ? m.audio.find((r) => r.id === aid) || null
          : (o.audioLang && m.audio.find((r) => r.lang === o.audioLang)) || m.audio[0] || null;
      Object.assign(choice, { videoRepId: video?.id ?? null, audioRepId: audio?.id ?? null });
      return [video, audio].filter(Boolean);
    };
    const reps = pick(mpd);
    if (!reps.length) throw new Error(t("Keine passende Spur gefunden."));
    const allUrls = reps.flatMap((r) => [r.init?.url, ...r.segments.map((s) => s.url)]).filter(Boolean);
    await applyHeaders(allUrls.slice(0, 50), job.referer).then((h) => handle.ids.push(...h.ids));
    const video = reps.find((r) => r.type === "video");

    const textList = mpd.text.map((r) => ({ ref: r.id, lang: r.lang, name: r.label || r.lang, dash: r, isDefault: false }));
    const subList = wantedSubtitles(textList, o.subtitles, ctl.settings);

    let tracks;
    if (ctl.state.live && ctl.state.liveTracks && ctl.resumed) {
      tracks = ctl.state.liveTracks.map((tr, i) => ({ ...tr, path: `${ctl.dir}/t${i}.${tr.inExt}` }));
    } else if (mpd.live && o.live !== false) {
      ctl.log(t("Live-Stream: Aufnahme läuft bis „Stopp“."));
      tracks = await recordDash(job, ctl, pick);
    } else {
      const list = reps.map((r) => dashTrack(r, r.type === "audio" ? "a" : reps.length > 1 ? "v" : "av"));
      const counter = { done: 0, total: list.reduce((n, tr) => n + tr.chunks.length, 0) };
      tracks = [];
      for (let i = 0; i < list.length; i++) tracks.push(await downloadTrack(list[i], i, ctl, counter));
    }
    const subs = await loadSubtitles(subList, job, ctl);
    return await finish(job, ctl, { tracks, subs, quality: video?.height ? `${video.height}p` : "" });
  } finally {
    await releaseHeaders(handle);
  }
}

// Einzeldatei per fetch auf die Platte, fortsetzbar über Range-Anfragen
async function fetchFileToDisk(job, ctl, path) {
  const st = (ctl.state.file ||= { bytes: 0 });
  const handle = await applyHeaders(job.url, job.referer);
  const f = await openFile(path, st.bytes);
  try {
    let attempts = 0;
    for (;;) {
      try {
        const headers = st.bytes ? { Range: `bytes=${st.bytes}-` } : undefined;
        const r = await fetch(job.url, { credentials: "include", signal: ctl.signal, headers });
        if (st.bytes && r.status === 200) {
          ctl.log(t("Server unterstützt kein Fortsetzen, beginne von vorn."));
          await f.truncate(0);
          st.bytes = 0;
        } else if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
        const len = parseInt(r.headers.get("content-length") || "0", 10);
        const total = len ? len + (r.status === 206 ? st.bytes : 0) : 0;
        if (st.bytes && r.status === 206) ctl.log(t("Setze bei {0} MB fort.", (st.bytes / MB).toFixed(1)));
        const reader = r.body.getReader();
        let buf = [];
        let bufLen = 0;
        let sinceFlush = 0;
        const flushBuf = async () => {
          if (!bufLen) return;
          const out = new Uint8Array(bufLen);
          let o = 0;
          for (const p of buf) {
            out.set(p, o);
            o += p.length;
          }
          buf = [];
          bufLen = 0;
          await f.write(out);
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await throttle(value.length, ctl.signal);
          buf.push(value);
          bufLen += value.length;
          if (bufLen >= MB) {
            await flushBuf();
            sinceFlush += MB;
            if (sinceFlush >= 8 * MB) {
              await f.flush();
              st.bytes = f.size;
              sinceFlush = 0;
              ctl.checkpoint();
            }
          }
          ctl.progress(f.size + bufLen, total, t("Laden"));
        }
        await flushBuf();
        await f.flush();
        st.bytes = f.size;
        ctl.checkpoint();
        return;
      } catch (e) {
        await f.flush().catch(() => {});
        st.bytes = f.size;
        ctl.checkpoint();
        if (e.name === "AbortError" || ctl.signal.aborted) throw e.name === "AbortError" ? e : abortError();
        if ((e.status >= 400 && e.status < 500) || ++attempts >= (ctl.settings.segmentRetries || 5)) throw e;
        ctl.log(t("Verbindung unterbrochen ({0}), neuer Versuch …", e.message));
        await sleep(Math.min(15000, 800 * 2 ** attempts), ctl.signal);
      }
    }
  } finally {
    await f.close();
    await releaseHeaders(handle);
  }
}

async function runFile(job, ctl) {
  const o = job.options || {};
  const e = job.ext || "mp4";
  const needsFfmpeg = (o.output === "audio" || (o.preset && o.preset !== "none") || trimArgs(o.trim).active || (ctl.settings.convertPreset !== "none" && o.preset === undefined));
  const viaBrowser = ctl.settings.directFilesViaBrowser && !needsFfmpeg && !rateLimited() && !ctl.state.file;

  if (viaBrowser) {
    const basePath = base(job, ctl, "");
    try {
      let id = ctl.state.downloadId;
      let resumed = false;
      if (id != null) {
        const [item] = await ext.searchDownloads({ id });
        if (item?.state === "complete") return { files: [{ filename: `${basePath}.${e}`, path: item.filename, size: item.fileSize, downloadId: id }] };
        if (item && (item.paused || item.canResume)) {
          await ext.resumeDownload(id);
          resumed = true;
        } else id = null;
      }
      if (!resumed) {
        id = await startDownload({ url: job.url, filename: `${basePath}.${e}`, saveAs: !!ctl.settings.saveAs, conflictAction: "uniquify" }, ctl);
        ctl.state.downloadId = id;
        ctl.checkpoint();
      }
      const item = await waitDownload(id, ctl, (got, total) => ctl.progress(got, total, t("Browser-Download")));
      return { files: [{ filename: `${basePath}.${e}`, path: item.filename, size: item.fileSize, downloadId: id }] };
    } catch (err) {
      if (err.name === "AbortError") throw err;
      if (!/^(SERVER_|NETWORK_)/.test(err.downloadError || "")) throw err;
      ctl.log(t("Browser-Download abgelehnt ({0}), lade über die Erweiterung mit Referer.", err.downloadError));
      if (ctl.state.downloadId != null) await ext.eraseDownloads({ id: ctl.state.downloadId }).catch(() => {});
      delete ctl.state.downloadId;
    }
  }
  const path = `${ctl.dir}/file.${e}`;
  await fetchFileToDisk(job, ctl, path);
  return finish(job, ctl, { tracks: [{ path, kind: "av", inExt: e, ext: e }] });
}

async function runSubtitleFile(job, ctl) {
  const handle = await applyHeaders(job.url, job.referer);
  try {
    const vtt = await subtitleText({ url: job.url }, ctl);
    const fmt = job.options?.subtitleFormat || ctl.settings.subtitleFormat;
    const text = fmt === "srt" ? vttToSrt(vtt) : vtt;
    return { files: [await saveBlob(new Blob([text], { type: MIME[fmt] }), `${base(job, ctl, "")}.${fmt}`, ctl)] };
  } finally {
    await releaseHeaders(handle);
  }
}

async function runNative(job, ctl) {
  const o = job.options || {};
  const basePath = base(job, ctl, "");
  const parts = basePath.split("/");
  const name = parts.pop();
  const q = o.quality ?? ctl.settings.quality;
  const res = await nativeRun(
    ctl.settings.nativeHost,
    {
      action: "download",
      mode: job.kind === "page" ? "ytdlp" : "stream",
      url: job.url,
      referer: job.referer || "",
      userAgent: navigator.userAgent,
      dir: parts.join("/"),
      name,
      audio: o.output === "audio",
      audioFormat: o.audioFormat || ctl.settings.audioFormat,
      height: /^\d+$/.test(String(q)) ? Number(q) : null,
      preset: o.preset ?? ctl.settings.convertPreset,
      start: o.trim?.start || "",
      end: o.trim?.end || "",
      metaTitle: ctl.settings.embedMetadata ? (ctl.settings.stripSiteName ? smartTitle(job.title, job.pageUrl) : job.title) || "" : "",
      metaComment: ctl.settings.embedMetadata ? job.pageUrl || job.url : "",
    },
    {
      signal: ctl.signal,
      stopSignal: ctl.stopSignal,
      onProgress: (m) =>
        m.percent != null ? ctl.progress(m.percent, 100, t("Helfer")) : ctl.progress(m.seconds || 0, 0, t("Helfer")),
    }
  );
  return { files: res.files.map((f) => ({ filename: f.path.split(/[\\/]/).pop(), path: f.path, size: f.size })) };
}

// ---------- Einstieg ----------
export async function runJob(job, ctl) {
  const o = job.options || {};
  ctl.state ||= {};
  const s = ctl.settings;
  const useNative = job.kind === "page" || o.native || (s.preferNative && (job.kind === "hls" || job.kind === "dash") && o.native !== false);
  if (useNative && !ctl.state.tracks) {
    try {
      return await runNative(job, ctl);
    } catch (e) {
      if (job.kind === "page" || !e.nativeUnavailable) throw e;
      ctl.log(t("Helfer nicht erreichbar, nutze ffmpeg.wasm im Browser: {0}", e.message));
    }
  }
  switch (job.kind) {
    case "hls":
      return runHls(job, ctl);
    case "dash":
      return runDash(job, ctl);
    case "subtitle":
      return runSubtitleFile(job, ctl);
    case "file":
      return runFile(job, ctl);
    default:
      throw new Error(t("Unbekannter Job-Typ: {0}", job.kind));
  }
}
