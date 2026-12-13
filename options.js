import { DEFAULTS, getSettings, saveSettings, normalize, renderBase } from "./lib/settings.js";
import { nativePing } from "./lib/native.js";
import { buildInstaller, bundledHostVersion } from "./lib/installer.js";
import { setLang, t, translateDom } from "./lib/i18n.js";
import { downloadDiagnostics } from "./lib/diag.js";

const $ = (id) => document.getElementById(id);
const el = (tag, { dataset, ...props } = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  if (dataset) Object.assign(e.dataset, dataset);
  e.append(...kids.filter((k) => k != null));
  return e;
};

const QUALITY = () => [["best", t("Beste")], ["2160", t("bis 2160p")], ["1440", t("bis 1440p")], ["1080", t("bis 1080p")], ["720", t("bis 720p")], ["480", t("bis 480p")], ["360", t("bis 360p")], ["worst", t("Niedrigste")]];
const PRESET_OPTS = () => [["none", t("Nicht umwandeln (Original)")], ["1080p", t("MP4 bis 1080p")], ["720p", t("MP4 bis 720p")], ["480p", t("MP4 bis 480p")], ["360p", t("MP4 bis 360p (klein)")], ["gif", t("GIF-Animation (ohne Ton)")]];
const SUBMODE = () => [["file", t("separate Datei")], ["embed", t("Spur im Video (einbetten)")], ["both", t("beides")]];

// Formularbeschreibung: [Schlüssel, Label, Typ, Optionen/Hilfe]
const SECTIONS = () => [
  [t("Oberfläche"), [
    ["language", t("Sprache"), "select", [["auto", t("Automatisch (Browsersprache)")], ["de", "Deutsch"], ["en", "English"]]],
    ["ui", t("Anzeige beim Klick auf das Symbol"), "select", [["popup", t("Popup")], ["sidepanel", t("Seitenleiste")]]],
    ["queueForeground", t("Downloads-Seite beim Start eines Downloads öffnen"), "checkbox", t("Downloads laufen auch ohne diese Seite im Hintergrund weiter")],
    ["notifications", t("Benachrichtigung bei Fertig/Fehler"), "checkbox", t("mit Knöpfen „Öffnen“ und „Im Ordner zeigen“")],
    ["afterDownload", t("Nach dem Download"), "select", [["none", t("nichts tun")], ["show", t("Ordner mit der Datei zeigen")]]],
    ["syncSettings", t("Einstellungen über das Chrome-Konto synchronisieren"), "checkbox", t("Gilt für alle Rechner, auf denen die Erweiterung mit demselben Konto läuft")],
  ]],
  [t("Dateinamen und Speichern"), [
    ["filenameTemplate", t("Dateinamen-Template"), "text", t("Tokens: {title} {domain} {date} {time} {quality} {id}; Ordner mit /, z. B. {domain}/{title} [{quality}]")],
    ["subfolder", t("Unterordner im Download-Ordner"), "text", t("leer = direkt im Download-Ordner")],
    ["stripSiteName", t("Seitennamen aus dem Titel entfernen (Smart Naming)"), "checkbox", t("„Mein Video - YouTube“ wird zu „Mein Video“")],
    ["saveAs", t("Für jeden Download nach dem Speicherort fragen"), "checkbox"],
    ["embedMetadata", t("Titel, Quelle, Datum und Cover in die Datei schreiben"), "checkbox", t("MP4, M4A und MP3; nicht bei Downloads über den Browser-Download-Manager")],
    ["warnDuplicates", t("Hinweis bei bereits heruntergeladenen Quellen"), "checkbox"],
    ["incognitoNoHistory", t("Downloads aus Inkognito-Fenstern nicht im Verlauf speichern"), "checkbox", t("Die Erweiterung muss unter chrome://extensions für Inkognito zugelassen sein")],
  ]],
  [t("Downloads"), [
    ["quality", t("Bevorzugte Qualität"), "select", QUALITY()],
    ["maxJobs", t("Parallele Jobs"), "number", { min: 1, max: 8 }],
    ["segmentConcurrency", t("Parallele Segmente pro Job"), "number", { min: 1, max: 16 }],
    ["segmentRetries", t("Wiederholungen bei Fehlern"), "number", { min: 1, max: 20 }],
    ["adaptiveConcurrency", t("Parallele Segmente automatisch anpassen"), "checkbox", t("Startet mit der Hälfte, erhöht bei Erfolg, halbiert bei Fehlern oder Drosselung durch den Server")],
    ["maxKBps", t("Bandbreite begrenzen (KB/s, 0 = aus)"), "number", { min: 0, max: 1000000 }],
    ["autoResume", t("Unterbrochene Downloads nach Neustart automatisch fortsetzen"), "checkbox"],
    ["convertTs", t("HLS-TS verlustfrei in MP4 umpacken"), "checkbox"],
    ["audioFormat", t("Format für „Audio“-Downloads"), "select", [["mp3", "MP3"], ["m4a", "M4A (AAC)"]]],
    ["convertPreset", t("Standard-Umwandlung"), "select", PRESET_OPTS()],
    ["directFilesViaBrowser", t("Einzeldateien über den Browser-Download-Manager (Fallback bei Ablehnung)"), "checkbox", t("Bei aktiver Bandbreitenbegrenzung lädt die Erweiterung selbst")],
    ["maxMuxMB", t("Im Browser höchstens zusammenführen (MB)"), "number", { min: 100, max: 3500 }],
    ["preferNative", t("HLS/DASH bevorzugt über den lokalen Helfer"), "checkbox", t("Fällt automatisch auf ffmpeg.wasm zurück, wenn der Helfer fehlt")],
    ["liveMaxMinutes", t("Live-Aufnahme spätestens beenden nach (Minuten)"), "number", { min: 1, max: 1440 }],
  ]],
  [t("Untertitel"), [
    ["includeSubtitles", t("Untertitel automatisch mitladen"), "checkbox"],
    ["subtitleLangs", t("Untertitel-Sprachen"), "text", t("z. B. de,en; leer = Standard- bzw. erste Spur")],
    ["subtitleMode", t("Untertitel speichern als"), "select", SUBMODE()],
    ["subtitleFormat", t("Dateiformat"), "select", [["vtt", "WebVTT (.vtt)"], ["srt", "SubRip (.srt)"]]],
  ]],
  [t("Erkennung und Filter"), [
    ["types.file", t("Dateien (MP4, WebM, MP3 …)"), "checkbox"],
    ["types.hls", t("HLS-Streams (.m3u8)"), "checkbox"],
    ["types.dash", t("DASH-Streams (.mpd)"), "checkbox"],
    ["types.subtitle", t("Untertitel (.vtt, .srt)"), "checkbox"],
    ["showSubPlaylists", t("Einzel-Playlists von HLS-Streams zusätzlich anzeigen"), "checkbox", t("Normalerweise erscheint pro Stream nur ein Eintrag mit Qualitätsauswahl")],
    ["minFileSizeKB", t("Mindestgröße für Dateien (KB)"), "number", { min: 0, max: 1000000 }],
    ["blockedDomains", t("Domains ignorieren"), "textarea", t("eine pro Zeile oder kommagetrennt, Subdomains eingeschlossen")],
    ["allowedDomains", t("Nur diese Domains"), "textarea", t("leer = alle")],
  ]],
  [t("Updates"), [
    ["checkUpdates", t("Regelmäßig nach Updates suchen"), "checkbox"],
    ["updateUrl", t("Update-Quelle"), "text", t("URL einer JSON-Datei {\"version\",\"url\",\"notes\"} oder github:besitzer/repo")],
  ]],
];

const get = (obj, path) => path.split(".").reduce((o, k) => o?.[k], obj);
const set = (obj, path, v) => {
  const ks = path.split(".");
  const last = ks.pop();
  ks.reduce((o, k) => (o[k] ||= {}), obj)[last] = v;
};

let inputs = new Map();
let rules = [];
const updateRow = $("updateRow");

function build(settings) {
  inputs = new Map();
  $("sections").replaceChildren(
    ...SECTIONS().map(([title, fields]) =>
      el("section", {}, el("h2", { textContent: title }),
        ...fields.map(([key, label, type, extra]) => {
          let input;
          if (type === "checkbox") input = el("input", { type: "checkbox", checked: !!get(settings, key) });
          else if (type === "select") {
            input = el("select", {}, ...extra.map(([v, tx]) => el("option", { value: v, textContent: tx })));
            input.value = String(get(settings, key));
          } else if (type === "textarea") input = el("textarea", { value: get(settings, key) || "" });
          else input = el("input", { type, value: get(settings, key) ?? "", ...(typeof extra === "object" ? extra : {}) });
          input.id = "f_" + key;
          inputs.set(key, { input, type });
          const help = typeof extra === "string" ? el("div", { className: "help", textContent: extra }) : null;
          return el("div", { className: "field" }, el("label", { htmlFor: input.id, textContent: label }), input, help);
        })
      )
    )
  );
  // Prüfen-Knopf in den Abschnitt „Updates“ verschieben
  $("f_updateUrl").closest("section").append(updateRow);
  updateRow.hidden = false;
  const preview = el("div", { className: "help", id: "preview" });
  $("f_filenameTemplate").closest(".field").append(preview);
  const upd = () => {
    const s = collect();
    preview.textContent = t("Beispiel: {0}", renderBase(s, { title: "Mein Video - YouTube", pageUrl: "https://www.youtube.com/watch?v=x", quality: "1080p" }) + ".mp4");
  };
  ["filenameTemplate", "subfolder"].forEach((k) => inputs.get(k).input.addEventListener("input", upd));
  inputs.get("stripSiteName").input.addEventListener("change", upd);
  upd();
  rules = (settings.siteRules || []).map((r) => ({ ...r }));
  renderRules();
}

// ---------- Seitenregeln ----------
function ruleRow(r, i) {
  const field = (label, node) => el("label", {}, label, node);
  const txt = (key, ph) => {
    const inp = el("input", { type: "text", value: r[key] || "", placeholder: ph, dataset: { rule: String(i), key } });
    inp.oninput = () => (r[key] = inp.value.trim());
    return inp;
  };
  const sel = (key, opts) => {
    const first = key === "autoDownload" ? t("aus") : key === "autoKinds" ? t("alle") : t("(global)");
    const s = el("select", { dataset: { rule: String(i), key } }, el("option", { value: "", textContent: first }), ...opts.map(([v, tx]) => el("option", { value: v, textContent: tx })));
    s.value = r[key] || "";
    s.onchange = () => (r[key] = s.value);
    return s;
  };
  const del = el("button", { textContent: "✕", title: t("Regel entfernen") });
  del.onclick = () => {
    rules.splice(i, 1);
    renderRules();
  };
  return el("div", { className: "rule" },
    field(t("Domain"), txt("domain", "example.com")),
    field(t("Unterordner"), txt("subfolder", t("(global)"))),
    field(t("Dateinamen-Template"), txt("filenameTemplate", t("(global)"))),
    field(t("Qualität"), sel("quality", QUALITY())),
    del,
    field(t("Audioformat"), sel("audioFormat", [["mp3", "MP3"], ["m4a", "M4A"]])),
    field(t("Umwandeln"), sel("convertPreset", PRESET_OPTS())),
    field(t("Untertitel als"), sel("subtitleMode", SUBMODE())),
    field(t("Lokaler Helfer"), sel("preferNative", [["yes", t("immer")], ["no", t("nie")]])),
    el("span"),
    field(t("Automatisch laden"), sel("autoDownload", [["video", t("Video")], ["audio", t("Audio")]])),
    field(t("Typen"), sel("autoKinds", [["file", t("nur Dateien")], ["stream", t("nur Streams")]])),
    field(t("ab Größe (MB)"), txt("autoMinMB", "0")),
    el("span"),
    el("span")
  );
}

function renderRules() {
  $("rules").dataset.empty = t("Keine Regeln.");
  $("rules").replaceChildren(...rules.map(ruleRow));
}

$("addRule").onclick = () => {
  rules.push({ domain: "" });
  renderRules();
  $("rules").querySelector(".rule:last-child input")?.focus();
};

function collect() {
  const s = structuredClone(DEFAULTS);
  for (const [key, { input, type }] of inputs) {
    let v = type === "checkbox" ? input.checked : input.value;
    if (type === "number") v = Math.max(Number(input.min || 0), Math.min(Number(input.max || 1e9), parseInt(v, 10) || 0));
    set(s, key, v);
  }
  s.siteRules = rules.filter((r) => r.domain).map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== "" && v != null)));
  return s;
}

async function save() {
  let s = collect();
  // Sync gerade eingeschaltet: vorhandene Einstellungen aus dem Konto übernehmen?
  const before = (await chrome.storage.local.get("settings")).settings || {};
  if (s.syncSettings && !before.syncSettings) {
    const remote = (await chrome.storage.sync.get("settings").catch(() => ({}))).settings;
    if (remote && confirm(t("Im Chrome-Konto sind bereits Einstellungen gespeichert. Diese übernehmen? (Abbrechen = die Einstellungen dieses Rechners hochladen)"))) {
      s = { ...remote, syncSettings: true };
    }
  }
  await saveSettings(s);
  setLang(s.language);
  translateDom();
  build(s);
  $("saved").textContent = t("Gespeichert");
  setTimeout(() => ($("saved").textContent = ""), 1500);
}

$("save").onclick = save;
$("reset").onclick = async () => {
  if (!confirm(t("Alle Einstellungen zurücksetzen?"))) return;
  await saveSettings(structuredClone(DEFAULTS));
  build(await getSettings());
};
$("export").onclick = () => {
  const a = el("a", {
    href: URL.createObjectURL(new Blob([JSON.stringify(collect(), null, 2)], { type: "application/json" })),
    download: "my-video-downloader-settings.json",
  });
  a.click();
};
$("import").onclick = () => $("importFile").click();
$("importFile").onchange = async () => {
  const f = $("importFile").files[0];
  if (!f) return;
  try {
    await saveSettings(normalize(JSON.parse(await f.text())));
    const s = await getSettings();
    setLang(s.language);
    translateDom();
    build(s);
    $("saved").textContent = t("Importiert");
  } catch (e) {
    alert(t("Import fehlgeschlagen: {0}", e.message));
  }
};
$("extId").textContent = chrome.runtime.id;
$("diag").onclick = async () => {
  if (!confirm(t("Die Diagnosedatei enthält Einstellungen, Logs und die Adressen erkannter Medien (ohne Vorschaubilder). Adressen können Zugangsschlüssel enthalten – vor dem Weitergeben prüfen. Fortfahren?"))) return;
  await downloadDiagnostics();
};
// ---------- Lokaler Helfer: Status, Installation, Aktualisierung ----------
let bundledVersion = "";
let helperInfo = null;
const cmpVer = (a, b) => {
  const pa = String(a || "0").split(".").map(Number);
  const pb = String(b || "0").split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
};

async function checkHelper(quiet = false) {
  const box = $("helperStatus");
  if (!quiet) box.textContent = t("Prüfe …");
  try {
    const info = await nativePing(collect().nativeHost || DEFAULTS.nativeHost, 20000, true);
    helperInfo = info;
    const outdated = bundledVersion && cmpVer(info.version, bundledVersion) < 0;
    box.className = "helperstatus " + (info.ytdlp && info.ffmpeg && !outdated ? "ok" : "bad");
    box.replaceChildren(
      el("div", {}, el("b", { textContent: "✓ " + t("Helfer {0} ist installiert.", info.version) })),
      el("div", { textContent: `yt-dlp: ${info.ytdlpVersion || (info.ytdlp ? "?" : t("fehlt"))} · ffmpeg: ${info.ffmpegVersion || (info.ffmpeg ? "?" : t("fehlt"))} · Python ${info.python || "?"}` }),
      el("div", { className: "muted", textContent: t("Ziel: {0}", info.downloadDir) }),
      ...(outdated ? [el("div", { textContent: t("Neuere Helfer-Version {0} verfügbar – „Helfer installieren“ erneut ausführen.", bundledVersion) })] : [])
    );
    $("installHelper").textContent = outdated ? t("Helfer aktualisieren") : t("Erneut installieren");
    $("installHelper").classList.toggle("primary", !!outdated);
    $("updateYtdlp").hidden = !info.managed;
    $("installSteps").hidden = true;
    stopPolling();
    return info;
  } catch (e) {
    helperInfo = null;
    box.className = "helperstatus bad";
    box.replaceChildren(
      el("div", { textContent: t("Nicht installiert oder nicht erreichbar.") }),
      ...(e?.message ? [el("div", { className: "muted", textContent: e.message })] : [])
    );
    $("installHelper").textContent = t("Helfer installieren");
    $("installHelper").classList.add("primary");
    $("updateYtdlp").hidden = true;
    return null;
  }
}

let pollTimer = null;
function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
}
function startPolling() {
  stopPolling();
  const until = Date.now() + 15 * 60000;
  let busy = false;
  pollTimer = setInterval(async () => {
    if (Date.now() > until) return stopPolling();
    // nie mehrere Prüfungen gleichzeitig (eine hängende Prüfung würde sonst Helfer-Prozesse stapeln)
    if (busy) return;
    busy = true;
    const info = await checkHelper(true).finally(() => (busy = false));
    if (info) {
      $("pingResult").className = "ok";
      $("pingResult").textContent = t("Installation erkannt.");
    }
  }, 3000);
}

function copyRow(text) {
  const b = el("button", { textContent: t("Kopieren") });
  b.onclick = async () => {
    await navigator.clipboard.writeText(text);
    b.textContent = "✓";
  };
  return el("div", { className: "cmdline" }, el("code", { textContent: text }), b);
}

function showSteps(os, path, filename) {
  const box = $("installSteps");
  box.hidden = false;
  const q = (p) => (/[\s'"]/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p);
  let steps;
  if (os === "win") {
    steps = [
      el("li", { textContent: t("Die Datei {0} im Download-Ordner doppelklicken.", filename) }),
      el("li", { textContent: t("Falls Windows warnt („Der Computer wurde durch Windows geschützt“): „Weitere Informationen“ → „Trotzdem ausführen“.") }),
      el("li", { textContent: t("Warten, bis „Fertig“ erscheint (lädt ca. 150 MB), dann das Fenster schließen.") }),
    ];
  } else {
    const cmd = `bash ${q(path || "~/Downloads/" + filename)}`;
    steps = [
      el("li", {}, os === "mac" ? t("Das Programm „Terminal“ öffnen (Spotlight: Terminal).") : t("Ein Terminal öffnen."), copyRow(cmd)),
      el("li", { textContent: t("Den Befehl einfügen und mit Enter ausführen.") }),
      el("li", { textContent: t("Warten, bis „Fertig“ erscheint (lädt ca. 150 MB).") }),
    ];
  }
  box.replaceChildren(
    el("b", { textContent: t("So geht es weiter:") }),
    el("ol", {}, ...steps),
    el("div", { className: "muted", textContent: t("Diese Seite erkennt den Helfer automatisch, sobald er eingerichtet ist. Ein Neustart des Browsers ist nicht nötig.") })
  );
}

$("installHelper").onclick = async () => {
  const btn = $("installHelper");
  btn.disabled = true;
  try {
    const inst = await buildInstaller();
    const url = URL.createObjectURL(new Blob([inst.content], { type: "application/octet-stream" }));
    const id = await chrome.downloads.download({ url, filename: inst.filename, conflictAction: "overwrite", saveAs: false });
    let path = "";
    for (let i = 0; i < 40; i++) {
      const [d] = await chrome.downloads.search({ id });
      if (d?.state === "complete") {
        path = d.filename;
        break;
      }
      if (d?.state === "interrupted") throw new Error(d.error || "Download");
      await new Promise((r) => setTimeout(r, 250));
    }
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    showSteps(inst.os, path, inst.filename);
    document.body.dataset.installer = path;
    startPolling();
  } catch (e) {
    $("pingResult").className = "err";
    $("pingResult").textContent = t("Fehler: {0}", e.message);
  } finally {
    btn.disabled = false;
  }
};

$("updateYtdlp").onclick = async () => {
  const btn = $("updateYtdlp");
  btn.disabled = true;
  $("pingResult").className = "muted";
  $("pingResult").textContent = t("Aktualisiere yt-dlp …");
  try {
    const { nativeRun } = await import("./lib/native.js");
    const r = await nativeRun(collect().nativeHost || DEFAULTS.nativeHost, { action: "update", what: "ytdlp" });
    $("pingResult").className = "ok";
    $("pingResult").textContent = t("yt-dlp ist aktuell: {0}", r.ytdlpVersion || r.message || "");
    checkHelper(true);
  } catch (e) {
    $("pingResult").className = "err";
    $("pingResult").textContent = e.message;
  } finally {
    btn.disabled = false;
  }
};

$("ping").onclick = () => {
  $("pingResult").textContent = "";
  checkHelper();
};

(async () => {
  bundledVersion = await bundledHostVersion();
  const { os } = await chrome.runtime.getPlatformInfo();
  $("uninstallHint").textContent =
    os === "win"
      ? t("Entfernen: in der Eingabeaufforderung die Installationsdatei mit --uninstall starten, z. B. {0}", '"%USERPROFILE%\\Downloads\\MyVideoDownloader-Helfer-Setup.cmd" --uninstall')
      : t("Entfernen: im Terminal {0}", "bash ~/Downloads/myvideodownloader-helfer-setup.sh --uninstall");
  checkHelper();
  if (location.hash === "#helper") $("helper").scrollIntoView({ block: "start" });
})();

function showUpdate(u) {
  const r = $("updateResult");
  if (!u) return (r.textContent = "");
  if (u.error) {
    r.className = "err";
    r.textContent = t("Prüfung fehlgeschlagen: {0}", u.error);
  } else if (u.available) {
    r.className = "ok";
    r.replaceChildren(t("Version {0} ist verfügbar.", u.version) + " ", el("a", { href: u.url, target: "_blank", textContent: t("Ansehen") }));
  } else {
    r.className = "muted";
    r.textContent = t("Aktuell (installiert: {0}, verfügbar: {1}).", u.current, u.version);
  }
}
$("checkNow").onclick = async () => {
  await saveSettings(collect());
  $("updateResult").textContent = "…";
  showUpdate(await chrome.runtime.sendMessage({ type: "check-update" }));
};

const initial = await getSettings();
setLang(initial.language);
translateDom();
build(initial);
showUpdate((await chrome.storage.local.get("update")).update);
document.body.dataset.ready = "1";
