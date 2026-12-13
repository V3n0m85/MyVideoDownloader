// Zugriff auf Erweiterungs-APIs aus jedem Kontext. Das Offscreen-Dokument (Hintergrund-Runner)
// hat nur chrome.runtime; dort werden Aufrufe über den Service Worker weitergereicht.

const has = (ns) => {
  try {
    return ns.split(".").reduce((o, k) => o?.[k], chrome) != null;
  } catch {
    return false;
  }
};

async function proxy(ns, method, args) {
  const r = await chrome.runtime.sendMessage({ type: "proxy", ns, method, args });
  if (!r) throw new Error(`Proxy ${ns}.${method}: keine Antwort`);
  if (r.error) throw new Error(r.error);
  return r.result;
}

function call(ns, method, ...args) {
  if (has(ns)) {
    const obj = ns.split(".").reduce((o, k) => o[k], chrome);
    return obj[method](...args);
  }
  return proxy(ns, method, args);
}

export const ext = {
  storageGet: (keys) => call("storage.local", "get", keys),
  storageSet: (obj) => call("storage.local", "set", obj),
  download: (opts) => call("downloads", "download", opts),
  searchDownloads: (q) => call("downloads", "search", q),
  cancelDownload: (id) => call("downloads", "cancel", id),
  pauseDownload: (id) => call("downloads", "pause", id),
  resumeDownload: (id) => call("downloads", "resume", id),
  eraseDownloads: (q) => call("downloads", "erase", q),
  updateSessionRules: (o) => call("declarativeNetRequest", "updateSessionRules", o),
  notify: (...args) => call("notifications", "create", ...args),
  showDownload: (id) => call("downloads", "show", id),
};

// Vom Service Worker ausgeführte Aufrufe (Positivliste)
export const PROXY_ALLOWED = new Set([
  "storage.local.get", "storage.local.set",
  "downloads.download", "downloads.search", "downloads.cancel", "downloads.pause", "downloads.resume", "downloads.erase", "downloads.show",
  "declarativeNetRequest.updateSessionRules",
  "notifications.create",
]);
