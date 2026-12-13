// Einstellungen, Seitenregeln, Filter und Dateinamen (Templates, Smart Naming).
import { ext } from "./ext.js";

export const DEFAULTS = {
  language: "auto", // auto | de | en
  ui: "popup", // popup | sidepanel
  filenameTemplate: "{title}", // Tokens: {title} {domain} {date} {time} {quality} {id}
  subfolder: "", // relativ zum Download-Ordner, z. B. "Videos"
  stripSiteName: true, // " - YouTube" o. ä. am Titelende entfernen
  saveAs: false, // Speicherdialog für jeden Download
  maxJobs: 2, // parallele Jobs in der Warteschlange
  segmentConcurrency: 6, // parallele Segment-Downloads pro Job
  quality: "best", // best | 2160 | 1440 | 1080 | 720 | 480 | 360 | worst
  convertTs: true, // HLS-TS verlustfrei in MP4 umpacken
  audioFormat: "mp3", // mp3 | m4a (für "Audio"-Downloads)
  includeSubtitles: false, // Untertitel bei HLS/DASH automatisch mitladen
  subtitleLangs: "", // z. B. "de,en"; leer = Standard-/erste Spur
  directFilesViaBrowser: true, // Einzeldateien zuerst über den Download-Manager des Browsers
  minFileSizeKB: 100, // kleinere Dateien ignorieren
  types: { file: true, hls: true, dash: true, subtitle: true },
  showSubPlaylists: false, // Einzel-Playlists (Varianten, Audio, Untertitel) eines HLS-Masters zusätzlich anzeigen
  blockedDomains: "", // Medien dieser Domains ignorieren
  allowedDomains: "", // wenn gesetzt: nur diese Domains
  notifications: true,
  queueForeground: false, // Downloads-Seite beim ersten Job öffnen (läuft auch ohne sie im Hintergrund)
  autoResume: true, // unterbrochene Downloads nach Neustart automatisch fortsetzen
  segmentRetries: 5, // Wiederholungen pro Segment
  maxKBps: 0, // Bandbreitenbegrenzung in KB/s (0 = aus)
  maxMuxMB: 1800, // größere Spuren werden im Browser nicht zusammengeführt (Arbeitsspeicher)
  subtitleMode: "file", // file | embed | both
  subtitleFormat: "vtt", // vtt | srt
  convertPreset: "none", // none | 1080p | 720p | 480p | 360p | gif
  liveMaxMinutes: 240, // Live-Aufnahme spätestens nach dieser Zeit beenden
  siteRules: [], // [{ domain, subfolder, filenameTemplate, quality, audioFormat, preferNative: ""|"yes"|"no", subtitleMode, convertPreset,
  //                  autoDownload: ""|"video"|"audio", autoMinMB, autoKinds: "all"|"file"|"stream" }]
  embedMetadata: true, // Titel, Quelle, Datum und Cover in die Datei schreiben
  warnDuplicates: true, // Hinweis, wenn eine Quelle schon heruntergeladen wurde
  afterDownload: "none", // none | show (Ordner zeigen)
  syncSettings: false, // Einstellungen über das Chrome-Konto abgleichen
  incognitoNoHistory: true, // Downloads aus Inkognito-Fenstern nicht im Verlauf behalten
  adaptiveConcurrency: true, // parallele Segmente bei Fehlern automatisch drosseln
  checkUpdates: false,
  updateUrl: "", // URL zu einer JSON-Datei { version, url, notes } oder "github:besitzer/repo"
  preferNative: false, // HLS/DASH bevorzugt über den lokalen Helfer (ffmpeg)
  nativeHost: "net.myvideodownloader.host",
  historyLimit: 200,
};

export function normalize(s = {}) {
  return { ...DEFAULTS, ...s, types: { ...DEFAULTS.types, ...(s.types || {}) }, siteRules: Array.isArray(s.siteRules) ? s.siteRules : [] };
}

export async function getSettings() {
  return normalize((await ext.storageGet("settings")).settings || {});
}

export async function saveSettings(s) {
  await ext.storageSet({ settings: { ...s, updatedAt: Date.now() } });
}

// Einstellungen für eine bestimmte Seite: passende Seitenregeln überschreiben die globalen Werte
// (spezifischste Domain zuletzt, gewinnt also).
const RULE_KEYS = ["subfolder", "filenameTemplate", "quality", "audioFormat", "subtitleMode", "convertPreset", "autoDownload", "autoMinMB", "autoKinds"];
export function matchingRules(s, url) {
  const host = hostOf(url);
  if (!host) return [];
  return (s.siteRules || [])
    .filter((r) => r && r.domain && hostMatches(host, parseList(r.domain)))
    .sort((a, b) => a.domain.length - b.domain.length);
}

export function effectiveSettings(s, url) {
  const out = { ...s };
  for (const r of matchingRules(s, url)) {
    for (const k of RULE_KEYS) if (r[k] != null && r[k] !== "") out[k] = r[k];
    if (r.preferNative === "yes") out.preferNative = true;
    if (r.preferNative === "no") out.preferNative = false;
  }
  return out;
}

// ---------- Filter ----------
export function parseList(str) {
  return String(str || "")
    .toLowerCase()
    .split(/[\s,;]+/)
    .map((s) => s.replace(/^\*?\./, ""))
    .filter(Boolean);
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function hostMatches(host, list) {
  return list.some((d) => host === d || host.endsWith("." + d));
}

export function passesFilters(s, { url, documentUrl, kind, size }) {
  if (s.types[kind] === false) return false;
  if (kind === "file" && size && size < s.minFileSizeKB * 1024) return false;
  const hosts = [url, documentUrl].map(hostOf).filter(Boolean);
  const block = parseList(s.blockedDomains);
  const allow = parseList(s.allowedDomains);
  if (hosts.some((h) => hostMatches(h, block))) return false;
  if (allow.length && !hosts.some((h) => hostMatches(h, allow))) return false;
  return true;
}

// ---------- Dateinamen ----------
const ILLEGAL = /[\\/:*?"<>|\u0000-\u001f]/g;

export function cleanName(s) {
  return String(s || "")
    .replace(ILLEGAL, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .slice(0, 150);
}

// Entfernt einen Seitennamen am Ende/Anfang ("Mein Video - YouTube" -> "Mein Video"),
// aber nur, wenn er zum Hostnamen passt.
export function smartTitle(title, pageUrl) {
  title = String(title || "").replace(/^\(\d+\)\s*/, "").trim(); // "(3) Titel" (Benachrichtigungszähler)
  const host = hostOf(pageUrl).replace(/^www\./, "");
  const label = host.split(".").slice(-2, -1)[0] || host.split(".")[0] || "";
  if (!label) return title;
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const parts = title.split(/\s+[-|–—·:]\s+/);
  if (parts.length < 2) return title;
  const last = parts[parts.length - 1];
  const first = parts[0];
  if (norm(last).includes(norm(label)) || norm(label).includes(norm(last))) {
    if (norm(last).length) return title.slice(0, title.lastIndexOf(last)).replace(/\s+[-|–—·:]\s*$/, "").trim();
  }
  if (norm(first).length && (norm(first).includes(norm(label)) || norm(label).includes(norm(first)))) {
    return title.slice(first.length).replace(/^\s*[-|–—·:]\s+/, "").trim();
  }
  return title;
}

// Liefert den relativen Pfad ohne Endung (Ordner aus Template/Unterordner + Dateiname)
export function renderBase(s, { title, pageUrl, url, quality = "" }) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const t = s.stripSiteName ? smartTitle(title, pageUrl) : title;
  const tokens = {
    title: cleanName(t) || "video",
    domain: hostOf(pageUrl || url).replace(/^www\./, ""),
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`,
    quality,
    id: Math.random().toString(36).slice(2, 8),
  };
  const rendered = String(s.filenameTemplate || "{title}")
    .replace(/\{(\w+)\}/g, (m, k) => (k in tokens ? tokens[k] : m))
    .replace(/\s*[[(]\s*[\])]/g, ""); // leere Klammern bei fehlenden Tokens entfernen
  const folders = String(s.subfolder || "")
    .split(/[\\/]+/)
    .map(cleanName)
    .filter((p) => p && p !== "..");
  const parts = rendered.split("/").map(cleanName).filter((p) => p && p !== "..");
  const name = parts.pop() || tokens.title;
  return [...folders, ...parts, name].join("/");
}
