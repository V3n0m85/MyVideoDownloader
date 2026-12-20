// Popup bzw. Seitenleiste: erkannte Medien des aktiven Tabs, laufende Downloads, Filter, Aktionen.
import { getSettings, effectiveSettings, cleanName, hostOf, smartTitle, renderBase } from "./lib/settings.js";
import { nativePing } from "./lib/native.js";
import { mediaFor, isAudio } from "./lib/thumbs.js";
import { setLang, t, translateDom } from "./lib/i18n.js";
import { bindUrlForm } from "./lib/addurl.js";
import { helperSite } from "./lib/classify.js";

const params = new URLSearchParams(location.search);
if (params.has("panel")) document.body.classList.add("panel");

const MIME_EXT = {
  "video/mp4": "mp4", "video/webm": "webm", "video/x-matroska": "mkv", "video/quicktime": "mov",
  "video/x-flv": "flv", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac",
  "audio/ogg": "ogg", "audio/webm": "weba", "audio/wav": "wav", "audio/x-wav": "wav",
  "text/vtt": "vtt", "application/x-subrip": "srt",
};
const TYPES = () => [["all", t("Alle")], ["file", t("Datei")], ["hls", "HLS"], ["dash", "DASH"], ["subtitle", t("Untertitel")]];

const $ = (id) => document.getElementById(id);
const el = (tag, { dataset, ...props } = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  if (dataset) Object.assign(e.dataset, dataset);
  e.append(...kids.filter((k) => k != null));
  return e;
};

let settings = await getSettings();
setLang(settings.language);
translateDom();
$("ver").textContent = "v" + chrome.runtime.getManifest().version;
let es = settings; // Einstellungen inkl. Seitenregeln des aktuellen Tabs
let tab = null;
let items = [];
let meta = {};
let jobs = [];
let history = [];
let filter = "all";
try {
  filter = localStorage.getItem("mvd.filter") || "all";
  $("sort").value = localStorage.getItem("mvd.sort") || "time";
} catch {
  /* localStorage nicht verfügbar */
}

function extOf(item) {
  try {
    const m = /\.([a-z0-9]{2,5})$/i.exec(new URL(item.url).pathname);
    if (m && !/^(php|html?|aspx?|m3u8|mpd|jsp)$/i.test(m[1])) return m[1].toLowerCase();
  } catch {
    /* ignorieren */
  }
  return MIME_EXT[item.mime] || (item.kind === "subtitle" ? "vtt" : "mp4");
}

// decodeURIComponent wirft bei kaputten %-Folgen ("100%.mp4"); dann den Rohtext zeigen
function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function fmtSize(n) {
  if (!n) return "";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return n.toFixed(i ? 1 : 0) + " " + u[i];
}

function fmtDur(sec) {
  sec = Math.round(sec);
  const pad = (n) => String(n).padStart(2, "0");
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(sec % 60)}` : `${m}:${pad(sec % 60)}`;
}

function titleOf(item, m) {
  return (item.link && item.linkText) || m.title || tab.title || cleanName(hostOf(item.url));
}

function spec(item, options = {}, m = mediaFor(item, meta)) {
  return {
    id: crypto.randomUUID(),
    kind: item.kind,
    url: item.url,
    title: titleOf(item, m),
    thumb: m.img && m.img.length < 80000 ? m.img : "",
    pageUrl: tab.url || item.documentUrl || "",
    referer: item.documentUrl || tab.url || "",
    ext: extOf(item),
    incognito: !!tab.incognito,
    options,
  };
}

function downloadedBefore(item) {
  if (!settings.warnDuplicates) return null;
  return history.find((h) => h.url === item.url) || null;
}

async function enqueue(specs) {
  await chrome.runtime.sendMessage({ type: "enqueue", jobs: specs });
}

function flash(btn, text = t("In Warteschlange")) {
  btn.textContent = text;
  btn.disabled = true;
}

function estSize(item, m) {
  if (item.size && item.kind === "file") return item.size;
  const v = item.info?.variants?.[0];
  const d = item.info?.duration || m.duration;
  return v?.bandwidth && d ? (v.bandwidth * d) / 8 : 0;
}

function qualityLabel(v, duration) {
  const q = v.height ? `${v.height}p${v.width ? ` (${v.width}×${v.height})` : ""}` : `${Math.round(v.bandwidth / 1000)} kbit/s`;
  return q + (v.bandwidth && duration ? ` · ~${fmtSize((v.bandwidth * duration) / 8)}` : "");
}

// Index der Variante passend zur Einstellung "Bevorzugte Qualität" (Varianten absteigend sortiert)
function preferredIndex(vars) {
  const q = es.quality;
  if (q === "worst") return vars.length - 1;
  if (q === "best" || !vars.some((v) => v.height)) return 0;
  const i = vars.findIndex((v) => v.height && v.height <= Number(q));
  return i < 0 ? vars.length - 1 : i;
}

// Dateiname, unter dem der Download gespeichert wird
function targetName(item, m, variant) {
  const quality = variant?.height ? `${variant.height}p` : "";
  const base = renderBase(es, { title: titleOf(item, m), pageUrl: tab.url, url: item.url, quality });
  let ext;
  if (item.kind === "subtitle") ext = es.subtitleFormat;
  else if (es.convertPreset === "gif") ext = "gif";
  else if (item.kind === "file") ext = es.convertPreset !== "none" ? "mp4" : extOf(item);
  else ext = "mp4";
  return `${base}.${ext}`;
}

function itemRow(item) {
  const m = mediaFor(item, meta);
  const info = item.info || {};
  const audio = isAudio(item);
  const duration = info.duration || m.duration;
  const live = info.live || m.live;
  const drm = info.enc === "drm";
  const vars = (info.variants || []).filter((v) => v.height || v.bandwidth);
  const fileName = safeDecode(new URL(item.url).pathname.split("/").pop() || hostOf(item.url));

  // Vorschaubild mit Dauer
  const thumb = el("div", { className: `thumb ${audio ? "audio" : item.kind}` });
  if (m.img && item.kind !== "subtitle" && !item.link) {
    const img = el("img", { src: m.img, alt: "", decoding: "async" });
    img.onerror = () => {
      img.remove();
      thumb.classList.add("noimg");
    };
    thumb.append(img);
  } else thumb.classList.add("noimg");
  if (live) thumb.append(el("span", { className: "dur live", textContent: "LIVE" }));
  else if (duration) thumb.append(el("span", { className: "dur", textContent: fmtDur(duration) }));

  // Titel und Fakten
  const rawTitle = titleOf(item, m) || fileName;
  const title = (es.stripSiteName ? smartTitle(rawTitle, tab.url) : rawTitle) || fileName;
  const heights = [...new Set(vars.map((v) => v.height).filter(Boolean))];
  const ownH = info.height || (!audio && item.kind !== "subtitle" ? m.height : 0);
  const ownW = info.width || 0;
  const quality = heights.length ? heights.map((h) => h + "p").join(" · ") : ownH ? `${ownH}p${ownW ? ` (${ownW}×${ownH})` : ""}` : "";
  const size = estSize(item, m);
  const kindLabel = { file: audio ? t("Audio") : t("Video"), hls: "HLS", dash: "DASH", subtitle: t("Untertitel") }[item.kind] || item.kind;
  const facts = [
    quality,
    size ? (item.size && item.kind === "file" ? "" : "~") + fmtSize(size) : "",
    info.enc === "aes" ? t("verschlüsselt (AES-128)") : "",
    info.periods > 1 ? t("{0} Teile", info.periods) : "",
    item.link ? t("Link") : "",
    m.playing ? "▶ " + t("läuft gerade") : "",
    info.error ? t("Vorschau nicht möglich: {0}", info.error) : "",
  ].filter(Boolean);
  const dup = downloadedBefore(item);

  const target = el("div", { className: "src ellipsis target" });
  target.textContent = "→ " + targetName(item, m, vars[preferredIndex(vars)]);

  // Auswahl: Qualität, Audiospur, Untertitel
  const selects = [];
  const actions = [];
  let qSel = null;
  let aSel = null;
  let sSel = null;
  if (!drm) {
    if (vars.length > 1) {
      qSel = el("select", { title: t("Qualität"), dataset: { role: "quality" } }, ...vars.map((v, i) => el("option", { value: i, textContent: qualityLabel(v, duration) })));
      qSel.value = String(preferredIndex(vars));
      qSel.onchange = () => (target.textContent = "→ " + targetName(item, m, vars[qSel.value]));
      selects.push(qSel);
    }
    const audios = info.audios || [];
    if (audios.length > 1) {
      aSel = el("select", { title: t("Audiospur"), dataset: { role: "audio" } },
        ...audios.map((a, i) => el("option", { value: i, textContent: "🔊 " + ([a.name, a.lang].filter(Boolean).filter((x, j, arr) => arr.indexOf(x) === j).join(" · ") || t("Audio {0}", i + 1)) })));
      const def = audios.findIndex((a) => a.isDefault);
      aSel.value = String(def >= 0 ? def : 0);
      selects.push(aSel);
    }
    const subs = info.subtitleTracks || [];
    if (subs.length) {
      sSel = el("select", { title: t("Untertitel"), dataset: { role: "subs" } },
        el("option", { value: "none", textContent: t("CC: keine") }),
        ...subs.map((s, i) => el("option", { value: String(i), textContent: "CC: " + ([s.name, s.lang].filter(Boolean).filter((x, j, arr) => arr.indexOf(x) === j).join(" · ") || "?") })),
        subs.length > 1 ? el("option", { value: "all", textContent: t("CC: alle") }) : null);
      sSel.value = es.includeSubtitles ? "0" : "none";
      selects.push(sSel);
    }
  }
  const chosen = () => {
    const o = {};
    if (qSel) {
      const v = vars[qSel.value];
      if (item.kind === "hls") o.variantUrl = v.url;
      else o.videoRepId = v.id;
    }
    if (aSel) {
      const a = info.audios[aSel.value];
      if (item.kind === "hls") o.audioLang = a.lang || a.name;
      else o.audioRepId = a.id;
    }
    if (sSel) {
      const v = sSel.value;
      o.subtitles = v === "none" ? false : v === "all" ? "all" : [info.subtitleTracks[Number(v)].ref];
    }
    return o;
  };

  if (drm) {
    actions.push(el("span", { className: "err small", textContent: t("DRM-geschützt – Download nicht möglich") }));
  } else {
    const dl = el("button", { className: "primary", textContent: live ? t("Aufnehmen") : t("Download"), dataset: { act: "download" } });
    if (live) dl.prepend(el("span", { className: "recdot" }));
    dl.onclick = async () => {
      await enqueue([spec(item, { ...chosen(), ...(live ? { live: true } : {}) }, m)]);
      flash(dl);
    };
    actions.push(dl);
    if (!audio && item.kind !== "subtitle") {
      const fmt = es.audioFormat.toUpperCase();
      const au = el("button", { textContent: fmt, title: t("Nur die Tonspur als {0}", fmt), dataset: { act: "audio" } });
      au.onclick = async () => {
        await enqueue([spec(item, { ...chosen(), output: "audio", audioFormat: es.audioFormat, ...(live ? { live: true } : {}) }, m)]);
        flash(au);
      };
      actions.push(au);
    }
    if (item.kind !== "subtitle" && !audio) {
      const ch = el("button", { textContent: t("Mehr…"), title: t("Spuren, Untertitel, Umwandeln, Ausschnitt"), dataset: { act: "more" } });
      ch.onclick = () => {
        const s = spec(item, {}, m);
        const q = new URLSearchParams({ kind: s.kind, url: s.url, title: s.title, referer: s.referer, pageUrl: s.pageUrl, ext: s.ext, thumb: s.thumb.startsWith("data:") ? "" : s.thumb });
        chrome.tabs.create({ url: chrome.runtime.getURL("job.html?" + q) });
      };
      actions.push(ch);
    }
  }
  const copy = el("button", { textContent: "⧉", title: t("URL kopieren") });
  copy.onclick = async () => {
    await navigator.clipboard.writeText(item.url);
    copy.textContent = "✓";
  };
  actions.push(copy);

  const li = el(
    "li",
    { className: [item.parent ? "child" : "", m.playing ? "playing" : ""].filter(Boolean).join(" "), dataset: { url: item.url, kind: item.kind } },
    thumb,
    el("div", { className: "body" },
      el("div", { className: "title", textContent: title, title: rawTitle }),
      el("div", { className: "facts" },
        el("span", { className: "badge " + item.kind, textContent: kindLabel }),
        drm ? el("span", { className: "badge drm", textContent: "DRM" }) : null,
        ...facts.map((f) => el("span", { textContent: f, className: f.startsWith("▶") ? "nowplaying" : "" })),
        dup ? el("span", { className: "dup", textContent: "✓ " + t("geladen am {0}", new Date(dup.date).toLocaleDateString()), title: dup.files?.map((f) => f.filename).join("\n") || "" }) : null
      ),
      target,
      el("div", { className: "src muted ellipsis", textContent: `${t("Quelle")}: ${hostOf(item.url)} · ${fileName}`, title: item.url }),
      selects.length ? el("div", { className: "selects" }, ...selects) : null,
      el("div", { className: "actions" }, ...actions)
    )
  );
  if (m.img && item.kind !== "subtitle" && !item.link) li.style.setProperty("--art", `url("${m.img.replace(/"/g, "%22")}")`);
  return li;
}

function shownItems() {
  return items.filter((i) => i.kind !== "image" && (es.showSubPlaylists || !i.parent));
}

function visibleItems() {
  const q = $("search").value.toLowerCase();
  const list = shownItems().filter((i) => (filter === "all" || i.kind === filter) && (!q || (i.url + " " + i.kind + " " + i.mime + " " + (i.linkText || "")).toLowerCase().includes(q)));
  const sort = $("sort").value;
  const mf = new Map(list.map((i) => [i, mediaFor(i, meta)]));
  const size = (i) => estSize(i, mf.get(i));
  // Neueste: zuerst das laufende Video, dann zuletzt abgespielte, dann nach Erkennungszeit
  const played = (i) => (mf.get(i).playing ? 2e15 : 0) + (mf.get(i).playedAt || 0);
  return list.sort((a, b) => (sort === "size" ? size(b) - size(a) : played(b) - played(a) || b.time - a.time));
}

// ---------- Laufende Downloads ----------
function renderActive() {
  const act = jobs.filter((j) => j.status === "running" || j.status === "queued" || j.status === "paused");
  const box = $("active");
  box.hidden = !act.length;
  if (!act.length) return;
  const rows = act.slice(0, 3).map((j) => {
    const p = j.progress || {};
    const bar = el("progress");
    if (j.status === "running" && p.total) {
      bar.max = p.total;
      bar.value = Math.min(p.done, p.total);
    } else if (j.status === "running") bar.removeAttribute("value");
    else bar.value = 0;
    const rec = j.status === "running" && !p.total && p.done > 0;
    const at = j.spec.options?.schedule?.start;
    const state = j.status === "queued" && at > Date.now() ? "⏰ " + new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : j.status === "queued" ? t("Wartet") : j.status === "paused" ? t("Pausiert") : rec ? `● ${fmtDur(p.done)}` : p.total ? `${Math.round((p.done / p.total) * 100)} %` : p.stage || "…";
    const title = (es.stripSiteName ? smartTitle(j.spec.title, j.spec.pageUrl) : j.spec.title) || j.spec.url;
    return el("div", { className: "arow", dataset: { id: j.spec.id } },
      el("div", { className: "row" }, el("span", { className: "grow ellipsis", textContent: title }), el("span", { className: rec ? "rectext" : "muted", textContent: state })),
      bar);
  });
  const more = act.length > 3 ? el("div", { className: "muted small", textContent: t("und {0} weitere", act.length - 3) }) : null;
  box.replaceChildren(...rows, ...(more ? [more] : []));
}

function render() {
  // gemerkter Filter ohne Treffer auf dieser Seite (z. B. „Untertitel“ auf einer Seite ohne Untertitel): alle zeigen
  const all0 = shownItems();
  if (filter !== "all" && all0.length && !all0.some((i) => i.kind === filter)) filter = "all";
  $("chips").replaceChildren(
    ...TYPES().map(([k, label]) => {
      const all = shownItems();
      const n = k === "all" ? all.length : all.filter((i) => i.kind === k).length;
      const b = el("button", { className: "chip" + (filter === k ? " on" : ""), textContent: `${label} ${n}`, dataset: { kind: k } });
      b.onclick = () => {
        filter = k;
        try {
          localStorage.setItem("mvd.filter", k);
        } catch {
          /* ignorieren */
        }
        render();
      };
      return b;
    })
  );
  const vis = visibleItems();
  $("list").replaceChildren(...vis.map(itemRow));
  $("empty").hidden = shownItems().length > 0;
  $("footer").hidden = vis.length < 2;
  $("count").textContent = t("{0} von {1}", vis.length, shownItems().length);
  renderActive();
}

async function loadTab() {
  const forced = Number(params.get("tabId"));
  tab = forced ? await chrome.tabs.get(forced).catch(() => null) : null;
  tab ||= (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab) return;
  es = effectiveSettings(settings, tab.url);
  const st = await chrome.storage.session.get(["t" + tab.id, "m" + tab.id]);
  items = Object.values(st["t" + tab.id] || {});
  meta = st["m" + tab.id] || {};
  render();
}

async function showUpdate() {
  const { update } = await chrome.storage.local.get("update");
  const box = $("update");
  box.hidden = !update?.available;
  if (!update?.available) return;
  box.replaceChildren(
    el("span", { className: "grow", textContent: t("Version {0} ist verfügbar.", update.version) }),
    el("button", { textContent: t("Ansehen"), onclick: () => chrome.tabs.create({ url: update.url }) })
  );
}

// Live-Aktualisierung
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && tab && (changes["t" + tab.id] || changes["m" + tab.id])) {
    if (changes["t" + tab.id]) items = Object.values(changes["t" + tab.id].newValue || {});
    if (changes["m" + tab.id]) meta = changes["m" + tab.id].newValue || {};
    scheduleRender();
  }
  if (area === "local" && changes.jobs) {
    jobs = changes.jobs.newValue || [];
    renderActive();
  }
  if (area === "local" && changes.update) showUpdate();
  if (area === "local" && changes.history) {
    history = changes.history.newValue || [];
    scheduleRender();
  }
  if (area === "local" && changes.settings) {
    getSettings().then((s) => {
      settings = s;
      es = effectiveSettings(s, tab?.url);
      setLang(s.language);
      translateDom();
      render();
    });
  }
});
if (document.body.classList.contains("panel")) {
  chrome.tabs.onActivated.addListener(loadTab);
  chrome.tabs.onUpdated.addListener((id, info) => id === tab?.id && info.status === "complete" && loadTab());
}

// Neu zeichnen gebündelt, damit offene Auswahllisten nicht ständig zurückspringen
let renderTimer = null;
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    if (document.activeElement?.tagName === "SELECT") return scheduleRender();
    render();
  }, 250);
}

$("search").oninput = render;
$("sort").onchange = () => {
  try {
    localStorage.setItem("mvd.sort", $("sort").value);
  } catch {
    /* ignorieren */
  }
  render();
};
$("openQueue").onclick = () => chrome.runtime.sendMessage({ type: "open-queue" });
$("active").onclick = () => chrome.runtime.sendMessage({ type: "open-queue" });
$("openOptions").onclick = () => chrome.runtime.openOptionsPage();
$("scanLinks").onclick = async () => {
  if (!tab) return;
  $("scanLinks").disabled = true;
  await chrome.tabs.sendMessage(tab.id, { type: "scan-links" }).catch(() => {});
  setTimeout(() => ($("scanLinks").disabled = false), 1500);
};
$("all").onclick = async () => {
  await enqueue(visibleItems().filter((i) => i.info?.enc !== "drm" && !i.info?.live).map((i) => spec(i)));
  flash($("all"));
};

({ jobs = [], history = [] } = await chrome.storage.local.get(["jobs", "history"]));
$("addUrlBtn").onclick = () => {
  $("addUrl").hidden = !$("addUrl").hidden;
  if (!$("addUrl").hidden) $("urlInput").focus();
};
bindUrlForm({ input: $("urlInput"), go: $("urlGo"), choose: $("urlChoose"), status: $("urlStatus"), t });
await loadTab();
showUpdate();
document.body.dataset.ready = "1";

// Seiten-Download über yt-dlp anbieten, wenn der Helfer installiert ist.
// Auf Seiten, die sich nur so laden lassen (YouTube), zusätzlich ein deutlicher Hinweis.
const site = tab ? helperSite(tab.url) : null;
function showSiteHint(helperOk) {
  if (!site) return;
  const box = $("siteHint");
  box.hidden = false;
  const kids = [
    el("strong", { textContent: t("{0}: Download nur über den lokalen Helfer", site.name) }),
    el("div", { className: "muted", textContent: t("{0} liefert Videos verschlüsselt in vielen Teilstücken aus; die Erweiterung allein kann sie nicht speichern. Der lokale Helfer lädt sie mit yt-dlp.", site.name) }),
  ];
  if (!helperOk) {
    kids.push(el("div", { className: "row" }, el("button", { className: "primary", textContent: t("Helfer einrichten"), onclick: () => chrome.tabs.create({ url: chrome.runtime.getURL("options.html#helper") }) })));
  } else {
    kids.push(el("div", { className: "muted", textContent: t("Helfer gefunden – Qualität wählen und unten auf „Video“ oder „Audio“ klicken.") }));
  }
  box.replaceChildren(...kids);
}
if (tab && /^https?:/.test(tab.url || "")) {
  nativePing(settings.nativeHost, 1500)
    .then((info) => {
      showSiteHint(!!info.ytdlp);
      if (!info.ytdlp) return;
      $("pageAction").hidden = false;
      $("pageQuality").value = /^\d+$/.test(String(es.quality)) && ["2160", "1080", "720", "480"].includes(String(es.quality)) ? String(es.quality) : "best";
      const pageSpec = (options) => ({
        id: crypto.randomUUID(), kind: "page", url: tab.url, title: tab.title, pageUrl: tab.url, referer: tab.url, ext: "mp4",
        thumb: meta.pages?.[0]?.image || "", incognito: !!tab.incognito, options: { quality: $("pageQuality").value, ...options },
      });
      $("pageVideo").onclick = async () => {
        await enqueue([pageSpec({})]);
        flash($("pageVideo"));
      };
      $("pageAudio").onclick = async () => {
        await enqueue([pageSpec({ output: "audio", audioFormat: es.audioFormat })]);
        flash($("pageAudio"));
      };
    })
    .catch(() => showSiteHint(false));
}
