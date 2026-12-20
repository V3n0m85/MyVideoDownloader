// Hintergrund-Runner (Offscreen-Dokument): führt die Warteschlange aus, unabhängig von offenen Tabs.
// Zustand liegt in storage.local ("jobs", "history"); Oberflächen lesen ihn und schicken Befehle.
import { runJob } from "./lib/engine.js";
import { getSettings, effectiveSettings } from "./lib/settings.js";
import { ext } from "./lib/ext.js";
import { setRateLimit, setRetries } from "./lib/net.js";
import { removePath } from "./lib/opfs.js";
import { setLang, t } from "./lib/i18n.js";

let settings;
let jobs = [];
let history = [];
const running = new Map(); // id -> { ac, stop }

function applySettings(s) {
  settings = s;
  setRateLimit(s.maxKBps);
  setRetries(s.segmentRetries);
  setLang(s.language);
}

// ---------- Persistenz ----------
// Der Verlauf (mit Vorschaubildern, bis zu einigen MB) wird nur geschrieben, wenn er sich geändert hat –
// nicht bei jeder Fortschrittsmeldung. Sonst würde er alle 350 ms neu gespeichert und an jede offene Seite verteilt.
let persistTimer = null;
let historyDirty = false;
function persist(immediate = false) {
  if (persistTimer && !immediate) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    const slim = jobs.map((j) => ({
      spec: j.spec, status: j.status, error: j.error || null, warnings: j.warnings || [], files: j.files || null,
      progress: j.progress || null, startedAt: j.startedAt, finishedAt: j.finishedAt, state: j.state || null,
      resumed: !!j.resumed, log: (j.log || []).slice(-60),
    }));
    const data = { jobs: slim };
    if (historyDirty) {
      historyDirty = false;
      history = history.slice(0, settings.historyLimit);
      data.history = history;
    }
    await ext.storageSet(data).catch(console.error);
  }, immediate ? 0 : 350);
}

async function load() {
  applySettings(await getSettings());
  const st = await ext.storageGet(["jobs", "history"]);
  history = st.history || [];
  jobs = (st.jobs || []).map((j) => {
    if (j.status !== "running") return j;
    // Browser/Erweiterung wurde während des Downloads beendet
    return settings.autoResume
      ? { ...j, status: "queued", resumed: true }
      : { ...j, status: "paused", error: t("Unterbrochen – „Fortsetzen“ macht an derselben Stelle weiter.") };
  });
}

// ---------- Jobs annehmen ----------
function duplicateOf(spec) {
  return history.find((h) => h.url === spec.url && (h.spec?.options?.output || "video") === (spec.options?.output || "video"));
}

async function drain() {
  const specs = (await chrome.runtime.sendMessage({ type: "queue-drain" }).catch(() => [])) || [];
  for (const spec of specs) {
    if (jobs.some((j) => j.spec.id === spec.id)) continue;
    const job = { spec, status: "queued", progress: null, state: {}, warnings: [] };
    const dup = settings.warnDuplicates && duplicateOf(spec);
    if (dup) job.warnings.push(t("Bereits am {0} heruntergeladen.", new Date(dup.date).toLocaleString()));
    jobs.push(job);
  }
  if (specs.length) {
    persist(true);
    pump();
  }
}

// ---------- Ausführung ----------
const startAt = (j) => j.spec.options?.schedule?.start || 0;
let pumpTimer = null;

function pump() {
  const now = Date.now();
  while ([...running.keys()].length < Math.max(1, settings.maxJobs)) {
    const next = jobs.find((j) => j.status === "queued" && startAt(j) <= now);
    if (!next) break;
    start(next);
  }
  // geplante Jobs: zum nächsten Startzeitpunkt erneut prüfen
  clearTimeout(pumpTimer);
  const upcoming = jobs.filter((j) => j.status === "queued" && startAt(j) > now).map(startAt);
  if (upcoming.length) pumpTimer = setTimeout(pump, Math.min(2 ** 31 - 1, Math.max(500, Math.min(...upcoming) - now + 50)));
  persist();
}

function notify(title, message, { downloadId } = {}) {
  if (!settings.notifications) return;
  const opts = { type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"), title, message: String(message).slice(0, 300) };
  if (downloadId != null) {
    opts.buttons = [{ title: t("Öffnen") }, { title: t("Im Ordner zeigen") }];
    // Kennung mit Download-ID, damit der Service Worker die Knöpfe zuordnen kann
    ext.notify(`dl:${downloadId}:${Date.now()}`, opts).catch(() => {});
  } else ext.notify(opts).catch(() => {});
}

async function start(job) {
  const ac = new AbortController();
  const stop = new AbortController();
  running.set(job.spec.id, { ac, stop });
  job.state ||= {};
  job.log ||= [];
  job.warnings ||= []; // Hinweise vom Einreihen (z. B. Duplikat) bleiben erhalten
  Object.assign(job, { status: "running", error: null, startedAt: job.startedAt || Date.now(), progress: { done: 0, total: 0, stage: t("Start") } });
  persist(true);
  const dir = `jobs/${job.spec.id}`;
  // Aufnahmedauer begrenzen (Zeitplan): danach sauber stoppen
  const durMin = Number(job.spec.options?.schedule?.durationMin) || 0;
  const durTimer = durMin > 0 ? setTimeout(() => stop.abort(), durMin * 60000) : null;
  const ctl = {
    signal: ac.signal,
    stopSignal: stop.signal,
    settings: effectiveSettings(settings, job.spec.pageUrl || job.spec.url),
    state: job.state,
    resumed: !!job.resumed,
    dir,
    progress: (done, total, stage) => {
      job.progress = { done, total, stage };
      persist();
    },
    log: (text) => {
      job.log.push(String(text));
      if (job.log.length > 200) job.log.splice(0, job.log.length - 200);
    },
    warn: (text) => {
      job.warnings.push(String(text));
      job.log.push("⚠ " + text);
    },
    checkpoint: () => persist(),
  };
  try {
    const res = await runJob(job.spec, ctl);
    Object.assign(job, { status: "done", files: res.files, finishedAt: Date.now(), state: null, resumed: false });
    const priv = job.spec.incognito && settings.incognitoNoHistory;
    if (!priv) historyDirty = true;
    if (!priv) history.unshift({ id: job.spec.id, date: Date.now(), title: job.spec.title, url: job.spec.url, pageUrl: job.spec.pageUrl, files: res.files, spec: job.spec });
    const dlId = res.files.find((f) => f.downloadId != null)?.downloadId;
    notify(t("Download fertig"), priv ? t("Privater Download abgeschlossen.") : res.files.map((f) => f.filename).join("\n"), { downloadId: dlId });
    if (settings.afterDownload === "show" && dlId != null) ext.showDownload(dlId).catch(() => {});
    // Inkognito: keine Spuren in der Liste hinterlassen
    if (priv) jobs = jobs.filter((j) => j !== job);
    removePath(dir).catch(() => {});
  } catch (e) {
    const reason = ac.signal.aborted ? ac.signal.reason : null;
    if (reason === "pause") {
      Object.assign(job, { status: "paused", error: null, resumed: true });
    } else if (ac.signal.aborted || e.name === "AbortError") {
      Object.assign(job, { status: "canceled", error: t("Abgebrochen"), finishedAt: Date.now(), state: {}, resumed: false });
      removePath(dir).catch(() => {});
    } else {
      // Stand bleibt erhalten: „Erneut“ setzt dort fort
      Object.assign(job, { status: "error", error: e.message, finishedAt: Date.now(), resumed: true });
      job.log.push("✖ " + e.message);
      notify(t("Download fehlgeschlagen"), `${job.spec.title}: ${e.message}`);
      console.warn(e);
    }
  } finally {
    clearTimeout(durTimer);
    running.delete(job.spec.id);
    persist(true);
    pump();
  }
}

// ---------- Befehle ----------
function find(id) {
  return jobs.find((j) => j.spec.id === id);
}

function move(id, dir) {
  const job = find(id);
  if (!job || job.status !== "queued") return;
  const queued = jobs.filter((j) => j.status === "queued");
  const qi = queued.indexOf(job);
  const target = dir === "top" ? queued[0] : dir === "up" ? queued[qi - 1] : queued[qi + 1];
  if (!target || target === job) return;
  jobs.splice(jobs.indexOf(job), 1);
  const ti = jobs.indexOf(target);
  jobs.splice(dir === "down" ? ti + 1 : ti, 0, job);
}

async function command(msg) {
  const job = msg.id ? find(msg.id) : null;
  const ctl = msg.id ? running.get(msg.id) : null;
  switch (msg.cmd) {
    case "drain":
      await drain();
      break;
    case "cancel":
      if (ctl) ctl.ac.abort("cancel");
      else if (job && ["queued", "paused", "error"].includes(job.status)) {
        Object.assign(job, { status: "canceled", error: t("Abgebrochen"), state: {}, resumed: false });
        removePath(`jobs/${job.spec.id}`).catch(() => {});
      }
      break;
    case "pause":
      if (ctl) ctl.ac.abort("pause");
      else if (job?.status === "queued") job.status = "paused";
      break;
    case "resume":
    case "retry":
      if (job && ["paused", "error", "canceled"].includes(job.status)) {
        Object.assign(job, { status: "queued", error: null, files: null, resumed: job.status !== "canceled" });
        if (!job.resumed) job.state = {};
      }
      break;
    case "stop":
      ctl?.stop.abort();
      break;
    case "start-now":
      if (job?.status === "queued" && job.spec.options?.schedule) job.spec.options.schedule.start = 0;
      break;
    case "remove":
      if (ctl) ctl.ac.abort("cancel");
      if (job) {
        jobs = jobs.filter((j) => j !== job);
        removePath(`jobs/${job.spec.id}`).catch(() => {});
      }
      break;
    case "move":
      move(msg.id, msg.dir);
      break;
    case "clear-done":
      for (const j of jobs.filter((x) => ["done", "canceled"].includes(x.status))) removePath(`jobs/${j.spec.id}`).catch(() => {});
      jobs = jobs.filter((j) => !["done", "canceled"].includes(j.status));
      break;
    case "clear-history":
      history = [];
      historyDirty = true;
      break;
    case "again":
      jobs.push({ spec: { ...msg.spec, id: crypto.randomUUID() }, status: "queued", state: {} });
      break;
    case "settings":
      applySettings(await getSettings());
      break;
    case "ping":
      return { ok: true, running: running.size };
  }
  persist(true);
  pump();
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== "runner") return;
  ready.then(() => command(msg)).then(sendResponse, (e) => sendResponse({ error: e.message }));
  return true;
});

const ready = load().then(() => {
  persist(true);
  pump();
  return drain();
});
