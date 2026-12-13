// Downloads-Seite: zeigt Warteschlange und Verlauf an und schickt Befehle an den Hintergrund-Runner.
import { getSettings, smartTitle } from "./lib/settings.js";
import { setLang, t, translateDom } from "./lib/i18n.js";
import { bindUrlForm } from "./lib/addurl.js";
import { downloadDiagnostics } from "./lib/diag.js";

let settings = await getSettings();
setLang(settings.language);
translateDom();
document.getElementById("ver").textContent = "v" + chrome.runtime.getManifest().version;

let jobs = [];
let history = [];

const $ = (id) => document.getElementById(id);
const el = (tag, { dataset, ...props } = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  if (dataset) Object.assign(e.dataset, dataset);
  e.append(...kids.filter((k) => k != null));
  return e;
};
const cmd = (command) => chrome.runtime.sendMessage({ type: "runner-cmd", command });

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
  const p = (n) => String(n).padStart(2, "0");
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h ? `${h}:${p(m)}:${p(sec % 60)}` : `${m}:${p(sec % 60)}`;
}

const niceTitle = (spec) => {
  const tt = spec?.title || "";
  return (settings.stripSiteName ? smartTitle(tt, spec?.pageUrl) : tt) || spec?.url || "";
};

function thumbEl(spec, cls) {
  const audio = spec.options?.output === "audio";
  const th = el("div", { className: `${cls} ${audio ? "audio" : spec.kind}` });
  if (spec.thumb && !audio) {
    const img = el("img", { src: spec.thumb, alt: "" });
    img.onerror = () => {
      img.remove();
      th.classList.add("noimg");
    };
    th.append(img);
  } else th.classList.add("noimg");
  return th;
}

const STATUS = () => ({
  queued: t("Wartet"), running: t("Läuft"), paused: t("Pausiert"), done: t("Fertig"), error: t("Fehler"), canceled: t("Abgebrochen"),
});

function btn(label, act, id, extra = {}) {
  return el("button", { textContent: label, dataset: { act, id }, ...extra });
}

function jobCard(job, queuePos) {
  const s = job.spec;
  const p = job.progress || {};
  const recording = job.status === "running" && p.total === 0 && p.done > 0 && (p.stage === t("Aufnahme") || p.stage === "Aufnahme");
  const bar = el("progress");
  if (job.status === "running") {
    if (p.total) {
      bar.max = p.total;
      bar.value = Math.min(p.done, p.total);
    } else bar.removeAttribute("value");
  } else {
    bar.max = 1;
    bar.value = job.status === "done" ? 1 : 0;
  }
  let meta;
  if (recording) meta = el("span", { className: "rec", textContent: `${t("Aufnahme")} ${fmtDur(p.done)}` });
  else if (job.status === "running") meta = `${p.stage || ""}${p.total ? ` ${Math.round((p.done / p.total) * 100)} %` : ""}`;
  else if (job.status === "queued" && s.options?.schedule?.start > Date.now())
    meta = el("span", { className: "sched", textContent: "⏰ " + t("Geplant für {0}", new Date(s.options.schedule.start).toLocaleString()) });
  else if (job.status === "queued" && queuePos) meta = t("Position {0} in der Warteschlange", queuePos);
  else meta = job.error || "";

  const buttons = [];
  const id = s.id;
  if (job.status === "running") {
    if (recording) buttons.push(btn(t("Stopp & speichern"), "stop", id, { className: "primary" }));
    else buttons.push(btn(t("Pause"), "pause", id));
    buttons.push(btn(t("Abbrechen"), "cancel", id));
  } else if (job.status === "queued") {
    if (s.options?.schedule?.start > Date.now()) buttons.push(btn(t("Jetzt starten"), "start-now", id));
    buttons.push(btn("↑", "up", id, { title: t("Nach vorn") }), btn("↓", "down", id, { title: t("Nach hinten") }), btn(t("Pause"), "pause", id), btn(t("Abbrechen"), "cancel", id));
  } else if (job.status === "paused") {
    buttons.push(btn(t("Fortsetzen"), "resume", id, { className: "primary" }), btn(t("Abbrechen"), "cancel", id));
  } else if (job.status === "error") {
    buttons.push(btn(t("Erneut"), "retry", id, { className: "primary", title: t("Setzt an der gespeicherten Stelle fort") }), btn(t("Entfernen"), "remove", id));
  } else if (job.status === "canceled") {
    buttons.push(btn(t("Erneut"), "retry", id), btn(t("Entfernen"), "remove", id));
  } else {
    const dlId = job.files?.find((f) => f.downloadId != null)?.downloadId;
    if (dlId != null) {
      buttons.push(el("button", { textContent: t("Öffnen"), dataset: { open: String(dlId) }, onclick: () => chrome.downloads.open(dlId) }));
      buttons.push(el("button", { textContent: t("Im Ordner zeigen"), onclick: () => chrome.downloads.show(dlId) }));
    }
    buttons.push(btn(t("Entfernen"), "remove", id));
  }

  const o = s.options || {};
  const optsText = [
    o.output === "audio" ? `${t("Audio")} (${o.audioFormat || settings.audioFormat})` : null,
    o.preset && o.preset !== "none" ? t("Umwandeln: {0}", o.preset) : null,
    o.trim && (o.trim.start || o.trim.end) ? t("Ausschnitt {0}–{1}", o.trim.start || "0", o.trim.end || "…") : null,
    o.native ? t("Helfer") : null,
    o.schedule?.durationMin ? t("max. {0} min", o.schedule.durationMin) : null,
    s.auto ? t("automatisch") : null,
    s.incognito ? t("Inkognito") : null,
  ].filter(Boolean).join(" · ");

  const log = job.log || [];
  const statusCls = job.status === "error" ? "err" : job.status === "done" ? "ok" : "muted";
  return el(
    "div",
    { className: "job", dataset: { id, status: job.status } },
    thumbEl(s, "jthumb"),
    el("div", { className: "jbody" },
      el("div", { className: "row" },
        el("span", { className: "badge " + s.kind, textContent: s.kind }),
        el("span", { className: "title grow ellipsis", textContent: niceTitle(s), title: s.url }),
        el("span", { className: statusCls, textContent: STATUS()[job.status] || job.status })
      ),
      el("div", { className: "row" },
        el("div", { className: "meta muted ellipsis grow" }, meta, optsText ? " · " + optsText : ""),
        el("div", { className: "btns" }, ...buttons)
      ),
      bar,
      ...(job.warnings || []).map((w) => el("div", { className: "warn", textContent: w })),
      job.files?.length ? el("div", { className: "files muted" }, ...job.files.map((f) => el("div", { textContent: `${f.filename} ${fmtSize(f.size)}` }))) : null,
      log.length ? el("details", {}, el("summary", { textContent: t("Log") }), el("pre", { textContent: log.join("\n") })) : null
    )
  );
}

function render() {
  const list = $("jobs");
  const openDetails = new Set([...list.querySelectorAll("details[open]")].map((d) => d.closest(".job")?.dataset.id));
  const running = jobs.filter((j) => j.status === "running");
  const queued = jobs.filter((j) => j.status === "queued");
  const waiting = jobs.filter((j) => j.status === "paused" || j.status === "error");
  const finished = jobs.filter((j) => j.status === "done" || j.status === "canceled").sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  const section = (label, arr, pos = false) =>
    arr.length ? [el("div", { className: "group", textContent: label }), ...arr.map((j, i) => jobCard(j, pos ? i + 1 : 0))] : [];
  const nodes = [
    ...section(t("Aktiv"), running),
    ...section(t("Warteschlange"), queued, true),
    ...section(t("Pausiert oder unterbrochen"), waiting),
    ...section(t("Abgeschlossen"), finished),
  ];
  list.replaceChildren(...(nodes.length ? nodes : [el("div", { className: "empty muted glass", textContent: t("Keine Downloads. Starte einen über das Symbol in der Symbolleiste.") })]));
  list.querySelectorAll(".job").forEach((c) => {
    if (openDetails.has(c.dataset.id)) c.querySelector("details")?.setAttribute("open", "");
  });
  $("summary").textContent = running.length || queued.length ? t("{0} aktiv, {1} wartend", running.length, queued.length) : "";
  document.title = (running.length ? `(${running.length}) ` : "") + t("Downloads") + " – My Video Downloader";
  renderHistory();
}

function renderHistory() {
  const q = $("histSearch").value.toLowerCase();
  const rows = history
    .filter((h) => !q || (h.title + " " + h.files.map((f) => f.filename).join(" ") + " " + h.url).toLowerCase().includes(q))
    .slice(0, settings.historyLimit)
    .map((h) =>
      el("tr", {},
        el("td", { className: "muted", textContent: new Date(h.date).toLocaleString() }),
        el("td", {}, el("div", { className: "hrow" }, thumbEl(h.spec || {}, "hthumb"),
          el("div", {}, el("div", { textContent: niceTitle(h.spec || h) }), ...h.files.map((f) => el("div", { className: "muted", textContent: f.filename }))))),
        el("td", { textContent: fmtSize(h.files.reduce((n, f) => n + (f.size || 0), 0)) }),
        el("td", {},
          el("button", { textContent: t("Erneut laden"), onclick: () => cmd({ cmd: "again", spec: h.spec }) }),
          " ",
          el("button", { textContent: t("Seite öffnen"), onclick: () => h.pageUrl && chrome.tabs.create({ url: h.pageUrl }) })
        )
      )
    );
  $("history").replaceChildren(...rows);
}

async function storageInfo() {
  try {
    const est = await navigator.storage.estimate();
    $("storageInfo").textContent = t("Zwischenspeicher für laufende Downloads: {0}", fmtSize(est.usageDetails?.fileSystem ?? est.usage ?? 0) || "0 B");
  } catch {
    /* nicht verfügbar */
  }
}

// ---------- Aktionen ----------
$("jobs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const { act, id } = b.dataset;
  b.disabled = true;
  if (act === "up" || act === "down") cmd({ cmd: "move", id, dir: act });
  else cmd({ cmd: act, id });
});
$("pauseAll").onclick = () => jobs.filter((j) => j.status === "running" || j.status === "queued").forEach((j) => cmd({ cmd: "pause", id: j.spec.id }));
$("resumeAll").onclick = () => jobs.filter((j) => j.status === "paused").forEach((j) => cmd({ cmd: "resume", id: j.spec.id }));
$("clearDone").onclick = () => cmd({ cmd: "clear-done" });
$("clearHistory").onclick = () => confirm(t("Verlauf wirklich löschen?")) && cmd({ cmd: "clear-history" });
$("openOptions").onclick = () => chrome.runtime.openOptionsPage();
$("diag").onclick = async () => {
  if (!confirm(t("Die Diagnosedatei enthält Einstellungen, Logs und die Adressen erkannter Medien (ohne Vorschaubilder). Adressen können Zugangsschlüssel enthalten – vor dem Weitergeben prüfen. Fortfahren?"))) return;
  await downloadDiagnostics();
};
bindUrlForm({ input: $("urlInput"), go: $("urlGo"), choose: $("urlChoose"), status: $("urlStatus"), t });
// geplante Jobs: Anzeige aktuell halten
setInterval(() => jobs.some((j) => j.spec.options?.schedule?.start) && scheduleRender(), 30000);
$("histSearch").oninput = renderHistory;

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    render();
  }, 120);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.jobs) jobs = changes.jobs.newValue || [];
  if (changes.history) history = changes.history.newValue || [];
  if (changes.settings) {
    getSettings().then((s) => {
      settings = s;
      setLang(s.language);
      translateDom();
      render();
    });
  }
  if (changes.jobs || changes.history) scheduleRender();
});

const st = await chrome.storage.local.get(["jobs", "history"]);
jobs = st.jobs || [];
history = st.history || [];
render();
storageInfo();
setInterval(storageInfo, 5000);
// Runner wecken, falls noch etwas ansteht (z. B. nach Neustart)
chrome.runtime.sendMessage({ type: "runner-cmd", command: { cmd: "ping" } });
document.body.dataset.ready = "1";
