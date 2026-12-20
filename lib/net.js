// Netzwerk: Abrufe mit Wiederholung (exponentielles Warten, Warten auf Netz), globale
// Bandbreitenbegrenzung und geordnete Parallelität.

// Der Abbruch-Listener wird nach Ablauf wieder entfernt: sonst sammeln sich bei Bandbreitenbegrenzung
// (ein sleep pro gelesenem Stück) Tausende Listener am Signal eines Jobs.
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Abgebrochen", "AbortError"));
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("Abgebrochen", "AbortError"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

let defaultRetries = 5;
export function setRetries(n) {
  defaultRetries = Math.max(1, Math.min(20, Number(n) || 5));
}

// ---------- Bandbreitenbegrenzung (Token-Bucket, für alle Jobs gemeinsam) ----------
let rate = 0; // Bytes pro Sekunde, 0 = unbegrenzt
let tokens = 0;
let last = 0;
export function setRateLimit(kbps) {
  rate = kbps > 0 ? kbps * 1024 : 0;
  tokens = 0;
  last = performance.now();
}
export const rateLimited = () => rate > 0;

async function take(n, signal) {
  if (!rate) return;
  const now = performance.now();
  tokens = Math.min(rate, tokens + ((now - last) / 1000) * rate);
  last = now;
  tokens -= n;
  if (tokens < 0) await sleep((-tokens / rate) * 1000, signal);
}

async function waitOnline(signal) {
  if (typeof navigator === "undefined" || navigator.onLine !== false) return;
  await new Promise((resolve) => {
    const done = () => {
      removeEventListener("online", done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    addEventListener("online", done, { once: true });
    signal?.addEventListener("abort", done, { once: true });
  });
}

// Liest den Antwortkörper (gedrosselt) und ruft onChunk für jedes Stück auf
export async function readBody(r, { signal, onChunk } = {}) {
  if (!rate && !onChunk) return new Uint8Array(await r.arrayBuffer());
  const reader = r.body.getReader();
  const parts = [];
  let len = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    await take(value.length, signal);
    parts.push(value);
    len += value.length;
    onChunk?.(value);
  }
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function httpError(r, url) {
  const ra = r.headers.get("retry-after");
  let retryAfter = 0;
  if (ra) retryAfter = /^\d+$/.test(ra) ? Number(ra) * 1000 : Math.max(0, Date.parse(ra) - Date.now()) || 0;
  return Object.assign(new Error(`HTTP ${r.status} bei ${url}`), { status: r.status, retryAfter });
}

// Nicht wiederholenswerte Fehler: 4xx außer 408/425/429 (Token abgelaufen o. ä. kommt mit 403 – zweimal probieren)
const permanent = (e) => e.status >= 400 && e.status < 500 && ![403, 408, 425, 429].includes(e.status);

async function withRetry(fn, { signal, retries, onRetry }) {
  let lastErr;
  const n = retries ?? defaultRetries;
  for (let attempt = 0; attempt < n; attempt++) {
    try {
      await waitOnline(signal);
      return await fn();
    } catch (e) {
      if (e.name === "AbortError" || signal?.aborted) throw e.name === "AbortError" ? e : new DOMException("Abgebrochen", "AbortError");
      lastErr = e;
      if (permanent(e) || (e.status === 403 && attempt >= 1)) break;
      if (attempt < n - 1) {
        onRetry?.(e);
        // Retry-After (429/503) beachten, höchstens 60 s
        await sleep(Math.min(60000, Math.max(Math.min(15000, 400 * 2 ** attempt), e.retryAfter || 0)), signal);
      }
    }
  }
  throw lastErr;
}

export async function fetchText(url, { signal, retries = 3 } = {}) {
  return withRetry(async () => {
    const r = await fetch(url, { credentials: "include", signal });
    if (!r.ok) throw httpError(r, url);
    return r.text();
  }, { signal, retries });
}

// range im Format "start-ende" (wie in HLS/DASH), optional
export async function fetchBytes(url, { range, signal, retries, onRetry } = {}) {
  return withRetry(async () => {
    const r = await fetch(url, {
      credentials: "include",
      headers: range ? { Range: "bytes=" + range } : undefined,
      signal,
    });
    if (!r.ok) throw httpError(r, url);
    const body = await readBody(r, { signal });
    // Server ignoriert Range (200 statt 206): gewünschten Ausschnitt selbst herausschneiden,
    // sonst landet bei EXT-X-BYTERANGE/SegmentBase die ganze Datei in jedem Segment
    if (range && r.status === 200) {
      const [a, b] = range.split("-").map((x) => (x === "" ? NaN : Number(x)));
      if (Number.isFinite(a)) return body.subarray(a, Number.isFinite(b) ? b + 1 : body.length);
    }
    return body;
  }, { signal, retries, onRetry });
}

// Führt work() für alle Elemente mit höchstens `limit` parallelen Aufgaben aus (Zahl oder Funktion,
// die laufend neu gelesen wird), ruft sink() aber strikt in der ursprünglichen Reihenfolge auf.
export async function ordered(items, limitArg, work, sink) {
  const limit = typeof limitArg === "function" ? limitArg : () => limitArg;
  const promises = [];
  let started = 0;
  let consumed = 0;
  const startMore = () => {
    while (started < items.length && started - consumed < Math.max(1, limit())) {
      const i = started++;
      promises[i] = work(items[i], i);
      promises[i].catch(() => {}); // Fehler erst beim Abholen melden
    }
  };
  startMore();
  for (let i = 0; i < items.length; i++) {
    const result = await promises[i];
    promises[i] = null;
    consumed = i + 1;
    startMore();
    await sink(result, i);
  }
}

export { sleep, take as throttle };
