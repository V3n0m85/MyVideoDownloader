// Service Worker: Medien-Erkennung pro Tab, Filter, Badge, Hintergrund-Runner (Offscreen) und Proxy,
// Fortschritt am Symbol, Kontextmenü, Tastenkürzel, Link-Suche, Update-Prüfung, Popup/Seitenleiste.
import { DEFAULTS, getSettings, passesFilters, cleanName, hostOf, effectiveSettings } from "./lib/settings.js";
import { probeHls, probeDash } from "./lib/probe.js";
import { mediaFor } from "./lib/thumbs.js";
import { PROXY_ALLOWED } from "./lib/ext.js";
import { classify } from "./lib/classify.js";
import { applyHeaders, releaseHeaders } from "./lib/headers.js";
import { setLang, t } from "./lib/i18n.js";

let settings = DEFAULTS;
const ready = getSettings().then((s) => {
  settings = s;
  setLang(s.language);
  applyUiMode();
  scheduleUpdateChecks();
  pullSync();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) {
    getSettings().then((s) => {
      const langChanged = s.language !== settings.language;
      settings = s;
      setLang(s.language);
      applyUiMode();
      scheduleUpdateChecks();
      if (langChanged) createMenus();
      toRunner({ cmd: "settings" }, false);
    });
  }
  if (area === "local" && changes.jobs) showProgress(changes.jobs.newValue || []);
  if (area === "local" && changes.settings?.newValue) pushSync(changes.settings.newValue);
  if (area === "sync" && changes.settings?.newValue) applyRemote(changes.settings.newValue);
});

// ---------- Einstellungen über das Chrome-Konto abgleichen ----------
let lastSynced = "";
async function pushSync(s) {
  if (!s?.syncSettings) return;
  const j = JSON.stringify(s);
  if (j === lastSynced) return;
  lastSynced = j;
  await chrome.storage.sync.set({ settings: s }).catch((e) => console.warn("Sync:", e.message));
}
async function applyRemote(remote) {
  const local = (await chrome.storage.local.get("settings")).settings || {};
  if (!local.syncSettings || !remote.syncSettings) return;
  if ((remote.updatedAt || 0) <= (local.updatedAt || 0)) return;
  lastSynced = JSON.stringify(remote);
  await chrome.storage.local.set({ settings: remote });
}
async function pullSync() {
  if (!settings.syncSettings) return;
  const remote = (await chrome.storage.sync.get("settings").catch(() => ({}))).settings;
  if (remote) await applyRemote(remote);
  else pushSync(settings);
}

// ---------- Speicher pro Tab (serialisiert) ----------
let chain = Promise.resolve();
function serial(fn) {
  chain = chain.then(fn).catch(console.error);
  return chain;
}

function updateTab(tabId, fn) {
  return serial(async () => {
    const key = "t" + tabId;
    const data = (await chrome.storage.session.get(key))[key] || {};
    await fn(data);
    await chrome.storage.session.set({ [key]: data });
    // Unter-Playlists nicht mitzählen
    const n = Object.values(data).filter((i) => !i.parent && i.kind !== "image").length;
    try {
      await chrome.action.setBadgeText({ tabId, text: n ? String(n) : "" });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#2563eb" });
    } catch (_) {
      /* Tab geschlossen */
    }
  });
}

function header(headers, name) {
  return headers?.find((x) => x.name.toLowerCase() === name)?.value || "";
}

// Chrome liefert in webRequest keine documentUrl: URL des auslösenden Frames nachschlagen
async function resolveDocumentUrl(tabId, frameId) {
  try {
    const f = await chrome.webNavigation.getFrame({ tabId, frameId });
    if (f?.url && /^https?:/i.test(f.url)) return f.url;
  } catch (_) {
    /* Frame weg */
  }
  return "";
}

const incognitoTabs = new Map();
async function isIncognito(tabId) {
  if (!incognitoTabs.has(tabId)) incognitoTabs.set(tabId, !!(await chrome.tabs.get(tabId).catch(() => null))?.incognito);
  return incognitoTabs.get(tabId);
}

async function addItem(tabId, item) {
  await ready;
  if (await isIncognito(tabId)) item.incognito = true;
  const ok = passesFilters(settings, item);
  let added = false;
  let sizeUpdated = false;
  await updateTab(tabId, async (data) => {
    const old = data[item.url];
    if (old) {
      // DOM-Meldung kam zuerst (ohne Größe): Größe nachtragen und Filter erneut prüfen
      if (!old.size && item.size) {
        old.size = item.size;
        old.mime ||= item.mime;
        sizeUpdated = true;
        if (!passesFilters(settings, old)) delete data[item.url];
      }
      return;
    }
    if (!ok) return;
    const parents = (await chrome.storage.session.get("c" + tabId))["c" + tabId] || {};
    if (parents[item.url]) item.parent = parents[item.url];
    data[item.url] = item;
    added = true;
  });
  if (added && !item.parent && (item.kind === "hls" || item.kind === "dash")) probe(tabId, item);
  else if ((added || sizeUpdated) && item.kind === "file") maybeAuto(tabId, item.url);
}

// ---------- Automatische Downloads (Seitenregeln) ----------
const MB = 1024 * 1024;
async function maybeAuto(tabId, url) {
  await ready;
  const data = (await chrome.storage.session.get("t" + tabId))["t" + tabId] || {};
  const item = data[url];
  if (!item || item.parent || item.link || item.kind === "subtitle") return;
  const es = effectiveSettings(settings, item.documentUrl || url);
  if (!es.autoDownload) return;
  const info = item.info || {};
  if (info.enc === "drm" || info.live || info.error) return;
  const kinds = es.autoKinds || "all";
  if ((kinds === "file" && item.kind !== "file") || (kinds === "stream" && item.kind === "file")) return;
  let size = item.size || 0;
  if (!size && info.variants?.[0]?.bandwidth && info.duration) size = (info.variants[0].bandwidth * info.duration) / 8;
  const minB = (Number(es.autoMinMB) || 0) * MB;
  if (minB && size < minB) return;
  if (settings.warnDuplicates) {
    const { history = [] } = await chrome.storage.local.get("history");
    if (history.some((h) => h.url === url)) return;
  }
  // je Tab nur einmal pro Quelle
  let fresh = false;
  await serial(async () => {
    const ak = "a" + tabId;
    const done = (await chrome.storage.session.get(ak))[ak] || [];
    if (done.includes(url)) return;
    done.push(url);
    await chrome.storage.session.set({ [ak]: done });
    fresh = true;
  });
  if (!fresh) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const options = es.autoDownload === "audio" ? { output: "audio", audioFormat: es.audioFormat } : {};
  const spec = specFor({ url, kind: item.kind, tab, referer: item.documentUrl || tab?.url, options, media: mediaFor(item, await tabMeta(tabId)) });
  spec.auto = true;
  await enqueue([spec]);
  notify(t("Automatisch gestartet"), spec.title);
}

// ---------- Streams auswerten (Vorschau: Qualitäten, Dauer, DRM) ----------
const probing = new Set();
async function probe(tabId, item) {
  const key = tabId + " " + item.url;
  if (probing.has(key)) return;
  probing.add(key);
  try {
    const info = item.kind === "hls" ? await probeHls(item.url, item.documentUrl) : await probeDash(item.url, item.documentUrl);
    const children = info.children || [];
    delete info.children;
    await updateTab(tabId, async (data) => {
      if (info.invalid) {
        delete data[item.url];
        return;
      }
      if (data[item.url]) data[item.url].info = info;
      if (!children.length) return;
      const ck = "c" + tabId;
      const parents = (await chrome.storage.session.get(ck))[ck] || {};
      for (const u of children) {
        parents[u] = item.url;
        if (data[u] && u !== item.url) data[u].parent = item.url;
      }
      await chrome.storage.session.set({ [ck]: parents });
    });
    maybeAuto(tabId, item.url);
  } catch (e) {
    await updateTab(tabId, (data) => {
      if (data[item.url]) data[item.url].info = { error: e.message };
    });
  } finally {
    probing.delete(key);
  }
}

// ---------- Vorschaudaten (Bilder, Dauer, Seitentitel) pro Tab ----------
function updateMeta(tabId, fn) {
  return serial(async () => {
    const key = "m" + tabId;
    const m = (await chrome.storage.session.get(key))[key] || { pages: {}, videos: {} };
    fn(m);
    const vids = Object.entries(m.videos);
    if (vids.length > 24) {
      vids.sort((a, b) => a[1].time - b[1].time).slice(0, vids.length - 24).forEach(([k]) => delete m.videos[k]);
    }
    await chrome.storage.session.set({ [key]: m });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type};base64,${btoa(s)}`;
}

// Ausschnitt des sichtbaren Tabs (für Videos fremder Herkunft, deren Frames nicht lesbar sind).
// Chrome erlaubt höchstens 2 Aufnahmen pro Sekunde, daher serialisiert.
let captureChain = Promise.resolve();
let lastCapture = 0;
function captureRect(tab, rect) {
  const run = captureChain.then(async () => {
    const wait = lastCapture + 600 - Date.now();
    if (wait > 0) await sleep(wait);
    lastCapture = Date.now();
    const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
    if (active?.id !== tab.id) return "";
    const shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 85 });
    const bmp = await createImageBitmap(await (await fetch(shot)).blob());
    const scale = bmp.width / rect.vw;
    const sx = Math.max(0, rect.x * scale);
    const sy = Math.max(0, rect.y * scale);
    const sw = Math.min(bmp.width - sx, rect.w * scale);
    const sh = Math.min(bmp.height - sy, rect.h * scale);
    if (sw < 20 || sh < 20) return "";
    const w = Math.min(320, Math.round(sw));
    const h = Math.max(1, Math.round((w * sh) / sw));
    const oc = new OffscreenCanvas(w, h);
    const g = oc.getContext("2d", { willReadFrequently: true });
    g.drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h);
    // Leere Aufnahme (einfarbig weiß/schwarz: Video noch nicht gezeichnet): verwerfen, später erneut versuchen
    const px = g.getImageData(0, 0, w, h).data;
    let sum = 0;
    let sq = 0;
    let cnt = 0;
    for (let i = 0; i < px.length; i += 4 * 37) {
      const l = (px[i] * 3 + px[i + 1] * 6 + px[i + 2]) / 10;
      sum += l;
      sq += l * l;
      cnt++;
    }
    const mean = sum / cnt;
    if (sq / cnt - mean * mean < 25 && (mean > 235 || mean < 20)) return "";
    return blobToDataUrl(await oc.convertToBlob({ type: "image/jpeg", quality: 0.72 }));
  });
  captureChain = run.catch(() => "");
  return run.catch(() => "");
}

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    if (d.tabId < 0) return;
    if (d.statusCode !== 200 && d.statusCode !== 206) return;
    const mime = header(d.responseHeaders, "content-type").split(";")[0].trim().toLowerCase();
    const kind = classify(d.url, mime);
    if (!kind) return;
    let size = parseInt(header(d.responseHeaders, "content-length") || "0", 10);
    const range = /\/(\d+)$/.exec(header(d.responseHeaders, "content-range"));
    if (range) size = parseInt(range[1], 10);
    const url = d.url.split("#")[0];
    resolveDocumentUrl(d.tabId, d.frameId).then((documentUrl) =>
      addItem(d.tabId, { url, kind, mime, size, frameId: d.frameId, documentUrl, time: Date.now() })
    );
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["responseHeaders"]
);

chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  serial(() => chrome.storage.session.remove(["c" + d.tabId, "m" + d.tabId]));
  updateTab(d.tabId, (data) => {
    for (const k of Object.keys(data)) delete data[k];
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  incognitoTabs.delete(tabId);
  chrome.storage.session.remove(["t" + tabId, "c" + tabId, "m" + tabId, "a" + tabId]);
});

// ---------- Hintergrund-Runner (Offscreen-Dokument) ----------
const QUEUE_URL = chrome.runtime.getURL("queue.html");
let creating = null;

async function ensureRunner() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (ctx.length) return;
  creating ||= chrome.offscreen
    .createDocument({ url: "offscreen.html", reasons: ["BLOBS", "WORKERS"], justification: "Downloads im Hintergrund zusammenführen und speichern" })
    .catch((e) => {
      if (!/single offscreen|already/i.test(e.message)) throw e;
    })
    .finally(() => (creating = null));
  await creating;
}

// Befehl an den Runner; startet ihn bei Bedarf
async function toRunner(msg, start = true) {
  if (!start) {
    const ctx = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    if (!ctx.length) return null;
  } else await ensureRunner();
  for (let i = 0; i < 20; i++) {
    try {
      const r = await chrome.runtime.sendMessage({ ...msg, target: "runner" });
      if (r !== undefined) return r;
    } catch {
      /* Runner lädt noch */
    }
    await sleep(150);
  }
  return null;
}

async function openQueue(focus = true) {
  const [existing] = await chrome.tabs.query({ url: QUEUE_URL });
  if (existing) {
    if (focus) {
      await chrome.tabs.update(existing.id, { active: true });
      await chrome.windows.update(existing.windowId, { focused: true });
    }
    return existing;
  }
  return chrome.tabs.create({ url: QUEUE_URL, active: focus });
}

function enqueue(jobs) {
  for (const j of jobs) {
    const at = j.options?.schedule?.start;
    if (at && at > Date.now() && chrome.alarms) chrome.alarms.create("sched:" + j.id, { when: at });
  }
  return serial(async () => {
    const pending = (await chrome.storage.local.get("pending")).pending || [];
    pending.push(...jobs);
    await chrome.storage.local.set({ pending });
  }).then(async () => {
    await toRunner({ cmd: "drain" });
    if (settings.queueForeground) {
      const [existing] = await chrome.tabs.query({ url: QUEUE_URL });
      if (!existing) await openQueue(true);
    }
  });
}

function drain() {
  let result = [];
  return serial(async () => {
    result = (await chrome.storage.local.get("pending")).pending || [];
    await chrome.storage.local.set({ pending: [] });
  }).then(() => result);
}

// Nach Browserstart: offene oder unterbrochene Jobs wieder aufnehmen
async function resumeOnStartup() {
  await ready;
  const { jobs = [], pending = [] } = await chrome.storage.local.get(["jobs", "pending"]);
  if (pending.length || jobs.some((j) => j.status === "running" || j.status === "queued")) await toRunner({ cmd: "ping" });
}
chrome.runtime.onStartup.addListener(resumeOnStartup);

// ---------- Fortschritt am Symbol ----------
let baseIcon = null;
let iconBusy = false;
async function showProgress(jobs) {
  const active = jobs.filter((j) => j.status === "running");
  const queued = jobs.filter((j) => j.status === "queued").length;
  if (!active.length) {
    if (iconBusy) {
      iconBusy = false;
      await chrome.action.setIcon({ path: { 16: "icons/icon16.png", 32: "icons/icon32.png" } }).catch(() => {});
      await chrome.action.setTitle({ title: "My Video Downloader" }).catch(() => {});
    }
    return;
  }
  let done = 0;
  let total = 0;
  let live = 0;
  for (const j of active) {
    const p = j.progress || {};
    if (p.total > 0) {
      done += Math.min(p.done, p.total) / p.total;
      total += 1;
    } else if (p.done > 0) live++;
  }
  const frac = total ? done / total : null;
  try {
    if (!baseIcon) baseIcon = await createImageBitmap(await (await fetch(chrome.runtime.getURL("icons/icon32.png"))).blob());
    const draw = (size) => {
      const c = new OffscreenCanvas(size, size);
      const g = c.getContext("2d");
      const pad = size * 0.16;
      g.drawImage(baseIcon, pad, pad, size - 2 * pad, size - 2 * pad);
      const r = size / 2 - size * 0.06;
      g.lineWidth = size * 0.12;
      g.strokeStyle = "rgba(120,120,140,.35)";
      g.beginPath();
      g.arc(size / 2, size / 2, r, 0, Math.PI * 2);
      g.stroke();
      g.strokeStyle = live && frac == null ? "#ff2d55" : "#30d158";
      g.lineCap = "round";
      g.beginPath();
      const f = frac == null ? 1 : Math.max(0.03, frac);
      g.arc(size / 2, size / 2, r, -Math.PI / 2, -Math.PI / 2 + f * Math.PI * 2);
      g.stroke();
      return g.getImageData(0, 0, size, size);
    };
    await chrome.action.setIcon({ imageData: { 16: draw(16), 32: draw(32) } });
    iconBusy = true;
  } catch (e) {
    console.warn("Symbol:", e);
  }
  const pct = frac == null ? "" : ` – ${Math.round(frac * 100)} %`;
  await chrome.action
    .setTitle({ title: `My Video Downloader – ${t("{0} aktiv, {1} wartend", active.length, queued)}${pct}` })
    .catch(() => {});
}

// ---------- Helfer-Verbindung für das Offscreen-Dokument ----------
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "native-relay") return;
  let native = null;
  port.onMessage.addListener((m) => {
    if (!native) {
      try {
        native = chrome.runtime.connectNative(m.relayHost);
      } catch (e) {
        port.postMessage({ type: "relay-error", message: e.message });
        port.disconnect();
        return;
      }
      native.onMessage.addListener((x) => port.postMessage(x));
      native.onDisconnect.addListener(() => {
        const err = chrome.runtime.lastError?.message;
        if (err) port.postMessage({ type: "relay-error", message: err });
        try {
          port.disconnect();
        } catch {
          /* schon getrennt */
        }
      });
      return;
    }
    native.postMessage(m);
  });
  port.onDisconnect.addListener(() => native?.disconnect());
});

// ---------- Links auf der Seite (Galerie) ----------
async function addLinks(tabId, frameId, documentUrl, links) {
  const found = [];
  for (const l of links.slice(0, 500)) {
    const kind = classify(l.url, "");
    if (!kind) continue;
    const item = { url: l.url.split("#")[0], kind, mime: "", size: 0, frameId, documentUrl, time: Date.now(), link: true, linkText: l.text || "" };
    found.push(item);
    await addItem(tabId, item);
  }
  // Größe und Typ für Dateien nachschlagen (HEAD), damit Filter und Anzeige stimmen
  const files = found.filter((i) => i.kind === "file").slice(0, 60);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const item = files[next++];
      const h = await applyHeaders(item.url, documentUrl);
      try {
        const r = await fetch(item.url, { method: "HEAD", credentials: "include" });
        if (!r.ok) continue;
        const size = parseInt(r.headers.get("content-length") || "0", 10);
        const mime = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        await updateTab(tabId, (data) => {
          const it = data[item.url];
          if (!it) return;
          Object.assign(it, { size: size || it.size, mime: mime || it.mime });
          if (!passesFilters(settings, it)) delete data[item.url];
        });
      } catch {
        /* ignorieren */
      } finally {
        await releaseHeaders(h);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

// ---------- Update-Prüfung ----------
function newer(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

async function checkUpdate() {
  await ready;
  settings = await getSettings(); // frisch lesen: die Optionsseite speichert direkt vor der Prüfung
  const src = String(settings.updateUrl || "").trim();
  if (!src) return { error: t("Keine Update-Quelle eingetragen.") };
  const current = chrome.runtime.getManifest().version;
  try {
    let info;
    const gh = /^github:([\w.-]+\/[\w.-]+)$/.exec(src);
    if (gh) {
      const r = await fetch(`https://api.github.com/repos/${gh[1]}/releases/latest`, { headers: { Accept: "application/vnd.github+json" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      info = { version: String(j.tag_name || "").replace(/^v/i, ""), url: j.html_url, notes: j.body || "" };
    } else {
      const r = await fetch(src, { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      info = { version: String(j.version || ""), url: j.url || src, notes: j.notes || "" };
    }
    const available = !!info.version && newer(info.version, current);
    const prev = (await chrome.storage.local.get("update")).update;
    const update = { ...info, available, current, checked: Date.now() };
    await chrome.storage.local.set({ update });
    if (available && prev?.version !== info.version) notify(t("Update verfügbar"), t("Version {0} ist verfügbar (installiert: {1}).", info.version, current));
    return update;
  } catch (e) {
    const update = { error: e.message, current, checked: Date.now() };
    await chrome.storage.local.set({ update });
    return update;
  }
}

function scheduleUpdateChecks() {
  if (!chrome.alarms) return;
  if (settings.checkUpdates && settings.updateUrl) chrome.alarms.create("update-check", { delayInMinutes: 1, periodInMinutes: 720 });
  else chrome.alarms.clear("update-check");
}
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === "update-check") checkUpdate();
  else if (a.name.startsWith("sched:")) toRunner({ cmd: "ping" }); // geplanten Job starten (Runner prüft Startzeiten)
});

// ---------- Knöpfe in Benachrichtigungen ----------
async function openOrShow(id, open) {
  if (open) {
    try {
      await chrome.downloads.open(id);
      return;
    } catch {
      /* Öffnen nur mit Nutzergeste möglich: Ordner zeigen */
    }
  }
  chrome.downloads.show(id);
}
chrome.notifications.onButtonClicked.addListener((nid, idx) => {
  const m = /^dl:(\d+):/.exec(nid);
  if (!m) return;
  openOrShow(Number(m[1]), idx === 0);
  chrome.notifications.clear(nid);
});
chrome.notifications.onClicked.addListener((nid) => {
  const m = /^dl:(\d+):/.exec(nid);
  if (m) chrome.downloads.show(Number(m[1]));
  chrome.notifications.clear(nid);
});

// ---------- Nachrichten ----------
// Nur Seiten der Erweiterung (Popup, Downloads, Optionen, Offscreen) dürfen steuern.
// Content-Scripts haben dieselbe Erweiterungs-ID, laufen aber in fremden Seiten.
const EXT_ORIGIN = chrome.runtime.getURL("");
const fromExtensionPage = (sender) => sender.id === chrome.runtime.id && String(sender.url || "").startsWith(EXT_ORIGIN);
const PRIVILEGED = new Set(["proxy", "enqueue", "queue-drain", "runner-cmd", "open-queue", "check-update"]);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target === "runner") return; // für das Offscreen-Dokument
  if (PRIVILEGED.has(msg?.type) && !fromExtensionPage(sender)) {
    sendResponse({ error: "nicht erlaubt" });
    return;
  }
  if (msg?.type === "proxy") {
    const key = `${msg.ns}.${msg.method}`;
    if (!PROXY_ALLOWED.has(key)) {
      sendResponse({ error: "nicht erlaubt: " + key });
      return;
    }
    const obj = msg.ns.split(".").reduce((o, k) => o[k], chrome);
    Promise.resolve()
      .then(() => obj[msg.method](...(msg.args || [])))
      .then((result) => sendResponse({ result: result ?? null }), (e) => sendResponse({ error: e.message }));
    return true;
  }
  if (msg?.type === "dom-media" && sender.tab) {
    const kind = classify(msg.url, "") || "file";
    addItem(sender.tab.id, { url: msg.url, kind, mime: "", size: 0, frameId: sender.frameId, documentUrl: sender.url || "", time: Date.now() });
    return;
  }
  if (msg?.type === "dom-video" && sender.tab) {
    updateMeta(sender.tab.id, (m) => {
      if (msg.page) m.pages[sender.frameId] = msg.page;
      const k = sender.frameId + ":" + msg.key;
      const old = m.videos[k] || {};
      const sameSrc = old.src === msg.src;
      // dasselbe Element mit anderer Quelle (wiederverwendeter Player): ältere Einträge laufen nicht mehr
      const elem = sender.frameId + ":" + msg.key.split("-")[0] + "-";
      if (msg.playing) for (const [vk, v] of Object.entries(m.videos)) if (vk !== k && vk.startsWith(elem)) v.playing = false;
      m.videos[k] = {
        frameId: sender.frameId,
        src: msg.src,
        blob: msg.blob,
        thumb: msg.thumb || (sameSrc ? old.thumb : "") || "",
        poster: msg.poster,
        duration: msg.duration || (sameSrc ? old.duration : 0) || 0,
        width: msg.width,
        height: msg.height,
        area: msg.area,
        playing: msg.playing,
        visible: msg.visible ?? 0,
        // Beschreibung nur übernehmen, wenn neu oder das Video gerade läuft (Feeds tauschen Texte beim Wechsel)
        label: (msg.playing || !old.label ? msg.label : old.label) || old.label || "",
        playedAt: msg.playing ? Date.now() : old.playedAt || 0,
        time: Date.now(),
      };
    });
    return;
  }
  if (msg?.type === "page-info" && sender.tab) {
    updateMeta(sender.tab.id, (m) => {
      m.pages[sender.frameId] = msg.page;
    });
    return;
  }
  if (msg?.type === "capture-rect" && sender.tab) {
    captureRect(sender.tab, msg.rect).then(sendResponse);
    return true;
  }
  if (msg?.type === "links-found" && sender.tab) {
    addLinks(sender.tab.id, sender.frameId, sender.url || "", msg.links || []);
    return;
  }
  if (msg?.type === "enqueue") {
    enqueue(msg.jobs || []).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "queue-drain") {
    drain().then(sendResponse);
    return true;
  }
  if (msg?.type === "runner-cmd") {
    toRunner(msg.command).then(sendResponse);
    return true;
  }
  if (msg?.type === "open-queue") {
    openQueue(true).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "check-update") {
    checkUpdate().then(sendResponse);
    return true;
  }
});

// ---------- Hilfen für Kontextmenü und Kürzel ----------
const EXT_OF = (url) => {
  try {
    const m = /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname);
    return m ? m[1].toLowerCase() : "mp4";
  } catch {
    return "mp4";
  }
};

function specFor({ url, kind, tab, referer, options = {}, media = {} }) {
  return {
    incognito: !!tab?.incognito,
    id: crypto.randomUUID(),
    kind,
    url,
    thumb: media.img && media.img.length < 80000 ? media.img : "",
    title: media.title || tab?.title || cleanName(hostOf(url)),
    pageUrl: tab?.url || referer || "",
    referer: referer || tab?.url || "",
    ext: EXT_OF(url),
    options,
  };
}

async function tabMeta(tabId) {
  return (await chrome.storage.session.get("m" + tabId))["m" + tabId] || {};
}

async function bestItem(tabId) {
  const data = (await chrome.storage.session.get("t" + tabId))["t" + tabId] || {};
  const meta = await tabMeta(tabId);
  const list = Object.values(data).filter((i) => i.kind !== "subtitle" && !i.parent && i.info?.enc !== "drm");
  // zuerst das Video, das gerade läuft (Feeds laden die nächsten Videos vorab)
  const playing = list.filter((i) => mediaFor(i, meta).playing);
  const rank = { hls: 3, dash: 3, file: 1 };
  const pool = playing.length ? playing : list;
  return pool.sort((a, b) => (rank[b.kind] || 0) - (rank[a.kind] || 0) || (b.size || 0) - (a.size || 0) || b.time - a.time)[0];
}

// ---------- Kontextmenü ----------
async function createMenus() {
  await ready;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "mvd-media", title: t("Mit My Video Downloader laden"), contexts: ["video", "audio", "link"] });
    chrome.contextMenus.create({ id: "mvd-media-audio", title: t("Nur Audio laden"), contexts: ["video", "audio", "link"] });
    chrome.contextMenus.create({ id: "mvd-best", title: t("Bestes Video dieser Seite laden"), contexts: ["page", "frame"] });
    chrome.contextMenus.create({ id: "mvd-links", title: t("Links zu Medien auf dieser Seite suchen"), contexts: ["page", "frame"] });
    chrome.contextMenus.create({ id: "mvd-page", title: t("Seite mit yt-dlp laden (lokaler Helfer)"), contexts: ["page", "frame"] });
    chrome.contextMenus.create({ id: "mvd-queue", title: t("Downloads anzeigen"), contexts: ["action"] });
    chrome.contextMenus.create({ id: "mvd-panel", title: t("In der Seitenleiste öffnen"), contexts: ["action"] });
  });
}
chrome.runtime.onInstalled.addListener(createMenus);
chrome.runtime.onStartup.addListener(createMenus);

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  // sidePanel.open() braucht die Nutzergeste: vor jedem await aufrufen
  if (info.menuItemId === "mvd-panel") {
    if (tab) chrome.sidePanel.open({ windowId: tab.windowId }).catch((e) => console.warn("Seitenleiste:", e.message));
    return;
  }
  await ready;
  const referer = info.frameUrl || info.pageUrl || tab?.url;
  if (info.menuItemId === "mvd-media" || info.menuItemId === "mvd-media-audio") {
    const url = info.srcUrl || info.linkUrl;
    if (!url || !/^https?:/i.test(url)) return; // blob:-Quellen können nicht direkt geladen werden
    const kind = classify(url, "") || "file";
    const options = info.menuItemId === "mvd-media-audio" ? { output: "audio", audioFormat: settings.audioFormat } : {};
    await enqueue([specFor({ url, kind, tab, referer, options })]);
  } else if (info.menuItemId === "mvd-best") {
    const item = tab && (await bestItem(tab.id));
    if (item) await enqueue([specFor({ url: item.url, kind: item.kind, tab, referer: item.documentUrl || referer, media: mediaFor(item, await tabMeta(tab.id)) })]);
    else notify(t("Keine Medien erkannt"), t("Starte zuerst die Wiedergabe des Videos."));
  } else if (info.menuItemId === "mvd-links" && tab) {
    chrome.tabs.sendMessage(tab.id, { type: "scan-links" }).catch(() => {});
  } else if (info.menuItemId === "mvd-page") {
    const url = info.pageUrl || tab?.url;
    if (url && /^https?:/i.test(url)) await enqueue([specFor({ url, kind: "page", tab, referer })]);
  } else if (info.menuItemId === "mvd-queue") {
    await openQueue(true);
  }
});

// ---------- Tastenkürzel ----------
chrome.commands.onCommand.addListener(async (command, tab) => {
  await ready;
  if (command === "open-queue") return openQueue(true);
  tab ||= (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab) return;
  if (command === "download-best" || command === "download-audio") {
    const item = await bestItem(tab.id);
    if (!item) return notify(t("Keine Medien erkannt"), t("Starte zuerst die Wiedergabe des Videos."));
    const options = command === "download-audio" ? { output: "audio", audioFormat: settings.audioFormat } : {};
    await enqueue([specFor({ url: item.url, kind: item.kind, tab, referer: item.documentUrl || tab.url, options, media: mediaFor(item, await tabMeta(tab.id)) })]);
  }
});

function notify(title, message) {
  if (!settings.notifications) return;
  chrome.notifications.create({ type: "basic", iconUrl: "icons/icon128.png", title, message });
}

// ---------- Popup oder Seitenleiste ----------
async function applyUiMode() {
  const panel = settings.ui === "sidepanel";
  try {
    await chrome.action.setPopup({ popup: panel ? "" : "popup.html" });
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: panel });
  } catch (e) {
    console.warn("UI-Modus:", e);
  }
}
