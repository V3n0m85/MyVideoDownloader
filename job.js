// Auswahlseite: Qualität, Audio- und Untertitelspuren, Umwandeln/Ausschnitt, Live-Aufnahme.
// Legt den gewählten Download in die Warteschlange.
import { applyHeaders, releaseAll } from "./lib/headers.js";
import { fetchText } from "./lib/net.js";
import { parseMaster, parseMedia } from "./lib/hls.js";
import { parseMpd } from "./lib/dash.js";
import { getSettings, effectiveSettings } from "./lib/settings.js";
import { nativePing } from "./lib/native.js";
import { PRESETS, parseTime } from "./lib/presets.js";
import { setLang, t, translateDom } from "./lib/i18n.js";

const params = new URLSearchParams(location.search);
const kind = params.get("kind");
const srcUrl = params.get("url");
const referer = params.get("referer") || "";
const pageUrl = params.get("pageUrl") || referer;
const title = params.get("title") || "video";
const ext = params.get("ext") || "mp4";
const thumb = params.get("thumb") || "";
const base = await getSettings();
setLang(base.language);
translateDom();
const settings = effectiveSettings(base, pageUrl);

const $ = (id) => document.getElementById(id);
const el = (tag, { dataset, ...props } = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  if (dataset) Object.assign(e.dataset, dataset);
  e.append(...kids.filter((k) => k != null));
  return e;
};

$("title").textContent = title;
$("url").textContent = srcUrl;
window.addEventListener("pagehide", () => releaseAll());
$("form").addEventListener("submit", (e) => e.preventDefault());

function setStatus(text, err = false) {
  $("status").textContent = text;
  $("status").className = err ? "err" : "";
}

function fieldset(legend, ...kids) {
  const f = el("fieldset", {}, el("legend", { textContent: legend }), ...kids);
  $("form").append(f);
  return f;
}

function select(label, options, selectedIndex = 0, role = "") {
  const s = el("select", { dataset: { role } });
  options.forEach((o, i) => s.append(el("option", { value: i, textContent: o.text, selected: i === selectedIndex })));
  return { node: el("label", {}, label, s), get value() { return options[s.value]?.value; }, el: s };
}

function check(label, checked, value) {
  const c = el("input", { type: "checkbox", checked });
  c.dataset.value = value ?? "";
  return { node: el("label", { className: "inline" }, c, label), el: c };
}

const kbit = (b) => (b ? Math.round(b / 1000) + " kbit/s" : "");

// ---------- gemeinsame Bereiche ----------
function outputOptions() {
  const video = el("input", { type: "radio", name: "out", value: "video", checked: true });
  const audio = el("input", { type: "radio", name: "out", value: "audio" });
  const fmt = select(t("Audioformat"), [
    { value: "mp3", text: "MP3" },
    { value: "m4a", text: t("M4A (AAC, meist ohne Neukodierung)") },
  ], settings.audioFormat === "m4a" ? 1 : 0, "audioFormat");
  const native = check(t("Über den lokalen Helfer (ffmpeg) laden – für sehr große Dateien"), settings.preferNative);
  native.el.disabled = true;
  nativePing(settings.nativeHost, 1500)
    .then((info) => (native.el.disabled = !info.ffmpeg))
    .catch(() => (native.node.title = t("Helfer nicht installiert (siehe Optionen)")));
  fieldset(t("Ausgabe"), el("label", { className: "inline" }, video, t("Video")), el("label", { className: "inline" }, audio, t("Nur Audio")), fmt.node, kind === "file" ? null : native.node);
  return {
    get output() { return audio.checked ? "audio" : "video"; },
    get audioFormat() { return fmt.value; },
    get native() { return native.el.checked && !native.el.disabled; },
  };
}

function editOptions() {
  const labels = { none: t("Nicht umwandeln (Original)"), "1080p": t("MP4 bis 1080p"), "720p": t("MP4 bis 720p"), "480p": t("MP4 bis 480p"), "360p": t("MP4 bis 360p (klein)"), gif: t("GIF-Animation (ohne Ton)") };
  const p = select(t("Umwandeln"), PRESETS.map((k) => ({ value: k, text: labels[k] })), Math.max(0, PRESETS.indexOf(settings.convertPreset)), "preset");
  const start = el("input", { type: "text", placeholder: "0:00", dataset: { role: "start" } });
  const end = el("input", { type: "text", placeholder: t("Ende"), dataset: { role: "end" } });
  fieldset(t("Bearbeiten"),
    p.node,
    el("div", { className: "hint", textContent: t("Umwandeln kodiert neu und dauert im Browser länger; mit dem lokalen Helfer geht es schneller.") }),
    el("div", { className: "two" }, el("label", {}, t("Ausschnitt ab"), start), el("label", {}, t("bis"), end)),
    el("div", { className: "hint", textContent: t("Zeit als Sekunden oder m:ss bzw. h:mm:ss. Ohne Umwandeln wird an Keyframes geschnitten.") })
  );
  return {
    get preset() { return p.value; },
    get trim() {
      const s = start.value.trim();
      const e = end.value.trim();
      if (s && parseTime(s) == null) throw new Error(t("Ungültige Startzeit."));
      if (e && parseTime(e) == null) throw new Error(t("Ungültige Endzeit."));
      return s || e ? { start: s, end: e } : undefined;
    },
  };
}

function subtitleOptions(list, label) {
  if (!list.length) return null;
  const boxes = list.map((s, i) => check(label(s), settings.includeSubtitles && (s.isDefault || i === 0), s.ref));
  const mode = select(t("Untertitel als"), [
    { value: "file", text: t("separate Datei") },
    { value: "embed", text: t("Spur im Video (einbetten)") },
    { value: "both", text: t("beides") },
  ], ["file", "embed", "both"].indexOf(settings.subtitleMode), "subMode");
  const format = select(t("Dateiformat"), [{ value: "vtt", text: "WebVTT (.vtt)" }, { value: "srt", text: "SubRip (.srt)" }], settings.subtitleFormat === "srt" ? 1 : 0, "subFormat");
  fieldset(t("Untertitel"), el("div", {}, ...boxes.map((b) => b.node)), el("div", { className: "two" }, mode.node, format.node));
  return {
    get refs() { return boxes.filter((b) => b.el.checked).map((b) => b.el.dataset.value); },
    get mode() { return mode.value; },
    get format() { return format.value; },
  };
}

function liveOptions(isLive) {
  if (!isLive) return null;
  const rec = check(t("Live-Stream aufnehmen, bis ich „Stopp“ drücke"), true);
  fieldset(t("Live"), rec.node, el("div", { className: "hint", textContent: t("Ohne Aufnahme wird nur der gerade verfügbare Ausschnitt geladen.") }));
  return { get live() { return rec.el.checked; } };
}

function scheduleOptions() {
  const later = el("input", { type: "checkbox", dataset: { role: "later" } });
  const when = el("input", { type: "datetime-local", dataset: { role: "when" } });
  const dur = el("input", { type: "number", min: 1, max: 1440, placeholder: t("unbegrenzt"), dataset: { role: "duration" } });
  // Vorschlag: nächste volle Viertelstunde
  const d = new Date(Date.now() + 15 * 60000);
  d.setMinutes(Math.ceil(d.getMinutes() / 15) * 15, 0, 0);
  when.value = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  when.disabled = true;
  later.onchange = () => (when.disabled = !later.checked);
  fieldset(t("Zeitplan"),
    el("label", { className: "inline" }, later, t("Später starten")),
    el("div", { className: "two" }, el("label", {}, t("Startzeit"), when), el("label", {}, t("Aufnahme beenden nach (Minuten)"), dur)),
    el("div", { className: "hint", textContent: t("Ist der Stream zur Startzeit noch nicht online, wird bis zu 30 Minuten gewartet. Der Browser muss laufen.") })
  );
  return {
    get value() {
      const s = {};
      if (later.checked) {
        const ts = new Date(when.value).getTime();
        if (!Number.isFinite(ts)) throw new Error(t("Ungültige Startzeit."));
        s.start = ts;
        s.waitMin = 30;
      }
      const m = parseInt(dur.value, 10);
      if (m > 0) s.durationMin = m;
      return Object.keys(s).length ? s : undefined;
    },
  };
}

async function submit(options) {
  const spec = { id: crypto.randomUUID(), kind, url: srcUrl, title, pageUrl, referer, ext, thumb, options };
  await chrome.runtime.sendMessage({ type: "enqueue", jobs: [spec] });
  setStatus(t("Zur Warteschlange hinzugefügt."));
  document.body.dataset.done = "1";
  $("form").querySelectorAll("button,select,input").forEach((e) => (e.disabled = true));
  if (!params.has("keep")) {
    setTimeout(async () => {
      const tb = await chrome.tabs.getCurrent();
      if (tb) chrome.tabs.remove(tb.id);
    }, 900);
  }
}

function addButton(collect) {
  sched = scheduleOptions();
  const b = el("button", { type: "button", className: "primary", textContent: t("Zur Warteschlange hinzufügen") });
  b.onclick = async () => {
    try {
      await submit(collect());
    } catch (e) {
      setStatus(t("Fehler: {0}", e.message), true);
    }
  };
  $("form").append(b);
}

let sched = null;
const common = (out, edit, subs, live) => {
  const o = { output: out.output, audioFormat: out.audioFormat, native: out.native };
  const sv = sched?.value;
  if (sv) o.schedule = sv;
  if (edit) {
    o.preset = edit.preset;
    const tr = edit.trim;
    if (tr) o.trim = tr;
  }
  if (subs) {
    o.subtitles = subs.refs;
    o.subtitleMode = subs.mode;
    o.subtitleFormat = subs.format;
  }
  if (live) o.live = live.live;
  return o;
};

// ---------- HLS ----------
async function initHls() {
  const text = await fetchText(srcUrl);
  const { variants, subtitles } = parseMaster(text, srcUrl);
  const out = outputOptions();
  const convert = check(t("TS verlustfrei in MP4 umpacken"), settings.convertTs);
  if (!variants.length) {
    const media = parseMedia(text, srcUrl);
    fieldset(t("Optionen"), convert.node);
    const live = liveOptions(media.live);
    const edit = editOptions();
    addButton(() => ({ ...common(out, edit, null, live), convertTs: convert.el.checked }));
    return;
  }
  let isLive = false;
  try {
    isLive = parseMedia(await fetchText(variants[variants.length - 1].url), variants[variants.length - 1].url).live;
  } catch {
    /* ignorieren */
  }
  const vSel = select(
    t("Qualität"),
    variants.map((v) => ({ value: v, text: [v.resolution || t("Audio/unbekannt"), kbit(v.bandwidth), v.codecs].filter(Boolean).join(" · ") })),
    0,
    "quality"
  );
  const audioBox = el("div");
  let aSel = null;
  const renderAudio = () => {
    const v = vSel.value;
    if (!v.audioGroup.length) {
      aSel = null;
      audioBox.replaceChildren(el("div", { className: "muted", textContent: t("Audio ist in der Videospur enthalten.") }));
      return;
    }
    const opts = v.audioGroup.map((a) => ({ value: a.url, text: [a.name, a.lang].filter(Boolean).join(" · ") || t("Audio") }));
    opts.push({ value: null, text: t("Ohne separates Audio") });
    aSel = select(t("Audiospur"), opts, Math.max(0, v.audioGroup.findIndex((a) => a.isDefault)), "audio");
    audioBox.replaceChildren(aSel.node);
  };
  vSel.el.onchange = renderAudio;
  renderAudio();
  fieldset(t("Spuren"), vSel.node, audioBox, convert.node);
  const subs = subtitleOptions(subtitles.map((s) => ({ ...s, ref: s.url })), (s) => [s.name, s.lang].filter(Boolean).join(" · ") || t("Untertitel"));
  const live = liveOptions(isLive);
  const edit = editOptions();
  addButton(() => ({
    ...common(out, edit, subs, live),
    variantUrl: vSel.value.url,
    audioUrl: aSel ? aSel.value : null,
    convertTs: convert.el.checked,
  }));
}

// ---------- DASH ----------
async function initDash() {
  const mpd = parseMpd(await fetchText(srcUrl), srcUrl);
  mpd.warnings.forEach((w) => $("warnings").append(el("div", { className: "warn", textContent: w })));
  const label = (r) => [r.width && `${r.width}x${r.height}`, kbit(r.bandwidth), r.codecs, r.lang].filter(Boolean).join(" · ");
  const out = outputOptions();
  const v = select(t("Video"), [...mpd.video.map((r) => ({ value: r.id, text: label(r) })), { value: null, text: t("Kein Video") }], 0, "video");
  const a = select(t("Audio"), [...mpd.audio.map((r) => ({ value: r.id, text: label(r) })), { value: null, text: t("Kein Audio") }], 0, "audio");
  fieldset(t("Spuren"), v.node, a.node);
  const subs = subtitleOptions(mpd.text.map((r) => ({ ref: r.id, lang: r.lang, name: r.label, mime: r.mime, mp4: r.mp4 })), (r) => [r.name, r.lang, r.mp4 ? r.mp4 : r.mime].filter(Boolean).join(" · "));
  const live = liveOptions(mpd.live);
  const edit = editOptions();
  addButton(() => ({
    ...common(out, edit, subs, live),
    videoRepId: out.output === "audio" ? null : v.value,
    audioRepId: a.value,
  }));
}

// ---------- Einzeldatei ----------
async function initFile() {
  const out = outputOptions();
  const edit = editOptions();
  addButton(() => common(out, edit, null, null));
}

try {
  await applyHeaders(srcUrl, referer);
  if (kind === "hls") await initHls();
  else if (kind === "dash") await initDash();
  else if (kind === "file") await initFile();
  else throw new Error(t("Unbekannter Typ: {0}", kind));
  $("form").hidden = false;
  setStatus(t("Auswahl treffen:"));
  await releaseAll();
  document.body.dataset.ready = "1";
} catch (e) {
  setStatus(t("Fehler: {0}", e.message), true);
  document.body.dataset.error = e.message;
  await releaseAll();
}
