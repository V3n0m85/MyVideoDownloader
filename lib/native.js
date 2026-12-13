// Client für den lokalen Native-Messaging-Helfer (native/host.py).
// Im Offscreen-Dokument gibt es kein connectNative; dort läuft die Verbindung über den Service Worker.

function connect(host) {
  if (chrome.runtime.connectNative) {
    const p = chrome.runtime.connectNative(host);
    return { port: p, relay: false };
  }
  const p = chrome.runtime.connect({ name: "native-relay" });
  p.postMessage({ relayHost: host });
  return { port: p, relay: true };
}

export function nativeRun(host, request, { onProgress, signal, stopSignal } = {}) {
  return new Promise((resolve, reject) => {
    let port;
    let gotMessage = false;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      stopSignal?.removeEventListener("abort", onStop);
      try {
        port?.disconnect();
      } catch {
        /* schon getrennt */
      }
      fn(value);
    };
    const onAbort = () => {
      try {
        port.postMessage({ action: "cancel" });
      } catch {
        /* ignorieren */
      }
      setTimeout(() => finish(reject, new DOMException("Abgebrochen", "AbortError")), 300);
    };
    // Live-Aufnahme beenden: ffmpeg schließt die Datei sauber ab und meldet "done"
    const onStop = () => {
      try {
        port.postMessage({ action: "stop" });
      } catch {
        /* ignorieren */
      }
    };

    try {
      ({ port } = connect(host));
    } catch (e) {
      return reject(Object.assign(new Error(e.message), { nativeUnavailable: true }));
    }
    signal?.addEventListener("abort", onAbort);
    stopSignal?.addEventListener("abort", onStop);

    port.onMessage.addListener((m) => {
      if (m.type === "relay-error") return finish(reject, Object.assign(new Error("Helfer: " + m.message), { nativeUnavailable: !gotMessage }));
      gotMessage = true;
      if (m.type === "progress") onProgress?.(m);
      else if (m.type === "done" || m.type === "pong") finish(resolve, m);
      else if (m.type === "error") finish(reject, new Error(m.message));
    });
    port.onDisconnect.addListener(() => {
      const msg = chrome.runtime.lastError?.message || "Verbindung zum Helfer beendet";
      finish(reject, Object.assign(new Error("Helfer: " + msg), { nativeUnavailable: !gotMessage }));
    });
    port.postMessage(request);
  });
}

export async function nativePing(host, timeoutMs = 4000, details = false) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await nativeRun(host, { action: "ping", details }, { signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}
