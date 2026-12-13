// Diagnose-Export: Version, Einstellungen, Jobs mit Log, erkannte Medien aller Tabs (ohne Vorschaubilder).
import { nativePing } from "./native.js";

const shorten = (v) => (typeof v === "string" && v.startsWith("data:") ? `[data-URL, ${v.length} Zeichen]` : v);

function strip(obj, depth = 0) {
  if (depth > 6 || obj == null) return obj;
  if (Array.isArray(obj)) return obj.slice(0, 200).map((x) => strip(x, depth + 1));
  if (typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === "seen") out[k] = Array.isArray(v) ? `[${v.length} Einträge]` : v;
      else out[k] = strip(shorten(v), depth + 1);
    }
    return out;
  }
  return shorten(obj);
}

export async function buildDiagnostics() {
  const local = await chrome.storage.local.get(null);
  const session = await chrome.storage.session.get(null).catch(() => ({}));
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const tabInfo = Object.fromEntries(tabs.map((t) => [t.id, { url: t.url, title: t.title, incognito: t.incognito }]));
  const detected = {};
  for (const [k, v] of Object.entries(session)) {
    const m = /^([tmc])(\d+)$/.exec(k);
    if (!m) continue;
    const id = m[2];
    detected[id] ||= { tab: tabInfo[id] || null };
    detected[id][{ t: "items", m: "preview", c: "subPlaylists" }[m[1]]] = strip(v);
  }
  let helper;
  try {
    helper = await nativePing((local.settings || {}).nativeHost || "net.myvideodownloader.host", 1500);
  } catch (e) {
    helper = { error: e.message };
  }
  let storage = null;
  try {
    storage = await navigator.storage.estimate();
  } catch {
    /* nicht verfügbar */
  }
  const rules = await chrome.declarativeNetRequest.getSessionRules().catch(() => []);
  return {
    created: new Date().toISOString(),
    extension: { version: chrome.runtime.getManifest().version, id: chrome.runtime.id },
    browser: navigator.userAgent,
    language: navigator.language,
    settings: local.settings || {},
    update: local.update || null,
    helper,
    storage,
    sessionRules: rules.length,
    jobs: strip(local.jobs || []),
    historyCount: (local.history || []).length,
    pending: (local.pending || []).length,
    detected,
  };
}

export async function downloadDiagnostics() {
  const data = await buildDiagnostics();
  const name = `my-video-downloader-diagnose-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
  const a = Object.assign(document.createElement("a"), {
    href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" })),
    download: name,
  });
  document.body.append(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 5000);
  return name;
}
