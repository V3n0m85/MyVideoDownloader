// Content-Script: meldet Medienquellen und Vorschaudaten pro Video (Frame-Bild, Poster, Dauer, Beschreibung,
// läuft gerade / sichtbar) sowie Seitentitel/-bild. Wird ein Video-Element für eine neue Quelle
// wiederverwendet (Feeds wie TikTok), gilt das als neues Video mit eigenem Bild und Titel.
(() => {
  const isTop = window === window.top;
  // Nach Update/Neuladen der Erweiterung ist dieses Skript verwaist: chrome.runtime.sendMessage wirft dann
  // synchron ("Extension context invalidated"). Dann alle Zeitgeber und Ereignisse abschalten.
  const timers = new Set();
  let dead = false;
  const alive = () => {
    if (!dead && !chrome.runtime?.id) {
      dead = true;
      timers.forEach((t) => clearInterval(t));
      timers.clear();
    }
    return !dead;
  };
  const rpc = (msg) => {
    if (!alive()) return Promise.resolve(undefined);
    try {
      return chrome.runtime.sendMessage(msg).catch(() => undefined);
    } catch {
      alive();
      return Promise.resolve(undefined);
    }
  };
  const send = (msg) => void rpc(msg);
  const meta = (sel) => document.querySelector(sel)?.getAttribute("content") || "";
  const abs = (u) => {
    try {
      return u ? new URL(u, location.href).href : "";
    } catch {
      return "";
    }
  };

  // ---------- Quellen von <video>/<audio> ----------
  const seenSrc = new Set();
  function reportSrc(el) {
    const urls = [el.currentSrc, el.src, ...Array.from(el.querySelectorAll?.("source") || []).map((s) => s.src)];
    for (const u of urls) {
      if (!u || !/^https?:/i.test(u) || seenSrc.has(u)) continue;
      seenSrc.add(u);
      send({ type: "dom-media", url: u });
    }
  }

  function pageInfo() {
    return {
      title: meta('meta[property="og:title"]') || meta('meta[name="twitter:title"]') || document.title || "",
      image: abs(meta('meta[property="og:image"]') || meta('meta[property="og:image:url"]') || meta('meta[name="twitter:image"]')),
    };
  }

  // Beschreibung eines einzelnen Videos: nächstgelegener Beschreibungstext im eigenen Container,
  // aber nie aus einem Container, der mehrere Videos enthält (sonst gehört er zu einem anderen Video)
  const DESC = '[data-e2e*="video-desc"], [data-e2e*="browse-video-desc"], [data-e2e*="desc"], [class*="video-desc" i], [class*="description" i], [itemprop="name"], figcaption, h1, h2, h3';
  // Player-Bedienelemente (Tastenkürzel-Hilfe, Menüs, Tooltips, Einstellungen) sind kein Titel
  const UI_PARTS = '[role="dialog"], [role="menu"], [role="tooltip"], [role="toolbar"], [aria-hidden="true"], [hidden], ' +
    '[class*="shortcut" i], [class*="hotkey" i], [class*="keyboard" i], [class*="tooltip" i], [class*="menu" i], ' +
    '[class*="settings" i], [class*="control" i], [class*="overlay" i], [class*="modal" i], [class*="popup" i]';
  const UI_TEXT = /shortcut|tastenk(ü|ue)rzel|tastatur|keyboard|leertaste|spacebar|vollbild|fullscreen|lautst(ä|ae)rke|volume|play\s*\/\s*pause|spielen\s*\/\s*pause/i;
  function usableText(d) {
    if (d.closest(UI_PARTS) || d.querySelector("kbd, button, input, select")) return "";
    // nicht angezeigte Elemente (innerText fiele sonst auf den versteckten Text zurück)
    if (!d.getClientRects().length) return "";
    const cs = getComputedStyle(d);
    if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) return "";
    const txt = (d.innerText || "").replace(/\s+/g, " ").trim();
    if (txt.length <= 2 || UI_TEXT.test(txt)) return "";
    return txt;
  }

  // Beschreibung kurz zwischenspeichern: die Suche im DOM ist teuer und läuft für laufende Videos alle 2 s
  const labels = new WeakMap(); // video -> { src, text, at }
  function labelFor(v) {
    const c = labels.get(v);
    if (c && c.src === srcOf(v) && Date.now() - c.at < 5000) return c.text;
    const text = findLabel(v);
    labels.set(v, { src: srcOf(v), text, at: Date.now() });
    return text;
  }

  function findLabel(v) {
    const direct = v.getAttribute("aria-label") || v.getAttribute("title");
    if (direct && direct.trim().length > 2) return direct.trim().slice(0, 150);
    let el = v;
    for (let i = 0; i < 10; i++) {
      el = el.parentElement;
      if (!el || el === document.body) break;
      if (el.querySelectorAll("video").length > 1) break;
      for (const d of el.querySelectorAll(DESC)) {
        if (d.contains(v)) continue;
        const txt = usableText(d);
        if (txt) return txt.slice(0, 150);
      }
    }
    return "";
  }

  // ---------- Vorschaubilder ----------
  const ids = new WeakMap();
  const shots = new WeakMap(); // video -> { src, tries, good, busy }
  const lastSent = new WeakMap();
  let nextId = 1;

  const srcOf = (v) => v.currentSrc || v.src || "";
  function keyOf(v) {
    if (!ids.has(v)) ids.set(v, nextId++);
    // Element + Quelle: ein wiederverwendetes Element mit neuer Quelle ist ein neues Video
    let h = 0;
    for (const c of srcOf(v)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return `${ids.get(v)}-${h.toString(36)}`;
  }

  function shotState(v) {
    let st = shots.get(v);
    if (!st || st.src !== srcOf(v)) {
      st = { src: srcOf(v), tries: 0, good: false, busy: false };
      shots.set(v, st);
    }
    return st;
  }

  function frameShot(v) {
    const w = Math.min(320, v.videoWidth);
    const h = Math.max(1, Math.round((w * v.videoHeight) / v.videoWidth));
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(v, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data; // wirft bei fremder Quelle ohne CORS ("tainted")
    let sum = 0;
    let n = 0;
    for (let i = 0; i < d.length; i += 4 * 53) {
      sum += d[i] + d[i + 1] + d[i + 2];
      n++;
    }
    return { url: c.toDataURL("image/jpeg", 0.72), dark: sum / n / 3 < 14 };
  }

  function visibleRect(v) {
    const r = v.getBoundingClientRect();
    const x = Math.max(0, r.left);
    const y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x;
    const h = Math.min(innerHeight, r.bottom) - y;
    if (w < 80 || h < 45) return null;
    return { x, y, w, h, vw: innerWidth };
  }

  // Anteil des Videos im sichtbaren Bereich (0..1)
  function visibility(v) {
    if (document.hidden) return 0;
    const r = v.getBoundingClientRect();
    if (!r.width || !r.height) return 0;
    const w = Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left));
    const h = Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
    return Math.round(((w * h) / (r.width * r.height)) * 100) / 100;
  }

  function sendVideo(v, thumb, force = false) {
    if (!v.isConnected) return;
    // Quellwechsel läuft noch (src schon neu, currentSrc noch alt): nichts melden, sonst bekäme
    // das alte Video die Beschreibung des neuen
    if (v.currentSrc && v.getAttribute("src") && v.currentSrc !== v.src) return;
    const src = [v.currentSrc, v.src].find((u) => u && /^https?:/i.test(u)) || "";
    const r = v.getBoundingClientRect();
    const msg = {
      type: "dom-video",
      key: keyOf(v),
      src,
      blob: /^(blob|mediasource):/i.test(srcOf(v)),
      thumb: thumb || undefined,
      poster: abs(v.getAttribute("poster")),
      duration: Number.isFinite(v.duration) ? v.duration : v.duration === Infinity ? -1 : 0,
      width: v.videoWidth || 0,
      height: v.videoHeight || 0,
      area: Math.round(r.width * r.height),
      playing: !v.paused && !v.ended && v.readyState > 2,
      visible: visibility(v),
      label: labelFor(v),
      page: pageInfo(),
    };
    // Unverändertes nicht erneut senden (außer Bild oder Lebenszeichen für laufende Videos)
    const sig = JSON.stringify([msg.key, msg.playing, msg.visible, msg.label, msg.duration, msg.width]);
    if (!thumb && !force && lastSent.get(v) === sig) return;
    lastSent.set(v, sig);
    send(msg);
  }

  async function capture(v) {
    const st = shotState(v);
    if (st.good || st.busy || st.tries >= 5) return;
    if (!v.videoWidth || v.readyState < 2) return;
    st.tries++;
    st.busy = true;
    let thumb = "";
    try {
      const s = frameShot(v);
      thumb = s.url;
      st.good = !s.dark;
    } catch {
      // Fremde Quelle ohne CORS: Ausschnitt aus dem sichtbaren Tab (nur Hauptframe, nur sichtbar)
      const rect = isTop && !document.hidden && visibility(v) > 0.6 && visibleRect(v);
      if (rect) {
        thumb = (await rpc({ type: "capture-rect", rect })) || "";
        st.good = !!thumb;
      }
    } finally {
      st.busy = false;
    }
    // Quelle hat während der Aufnahme gewechselt: Bild verwerfen
    if (st.src !== srcOf(v)) return;
    sendVideo(v, thumb);
  }

  const later = (fn, ms) => setTimeout(() => alive() && fn(), ms);
  const isVideo = (t) => t instanceof HTMLVideoElement;

  document.addEventListener("loadedmetadata", (e) => {
    if (!(e.target instanceof HTMLMediaElement)) return;
    reportSrc(e.target);
    if (isVideo(e.target)) sendVideo(e.target);
  }, true);
  document.addEventListener("loadeddata", (e) => isVideo(e.target) && later(() => capture(e.target), 400), true);
  document.addEventListener("playing", (e) => {
    if (!isVideo(e.target)) return;
    sendVideo(e.target);
    later(() => capture(e.target), 1200);
  }, true);
  for (const ev of ["pause", "ended", "emptied"]) document.addEventListener(ev, (e) => isVideo(e.target) && sendVideo(e.target), true);
  document.addEventListener("seeked", (e) => isVideo(e.target) && later(() => capture(e.target), 300), true);

  function scan() {
    if (!alive()) return;
    document.querySelectorAll("video, audio").forEach((el) => {
      reportSrc(el);
      if (!isVideo(el)) return;
      // laufende Videos melden sich regelmäßig (Lebenszeichen), andere nur bei Änderungen
      sendVideo(el, undefined, !el.paused);
      if (!el.paused || el.readyState >= 2) capture(el);
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    scan();
    if (isTop) send({ type: "page-info", page: pageInfo() });
  });
  window.addEventListener("load", scan);
  // Feeds wechseln Video und Adresse ohne Neuladen: Titel neu melden, Videos neu prüfen
  let lastHref = location.href;
  timers.add(setInterval(() => {
    if (!alive()) return;
    if (isTop && location.href !== lastHref) {
      lastHref = location.href;
      send({ type: "page-info", page: pageInfo() });
    }
    if (!document.hidden && document.querySelector("video, audio")) scan();
  }, 2000));
  document.addEventListener("scroll", () => {
    clearTimeout(scan.t);
    scan.t = setTimeout(scan, 400);
  }, { passive: true, capture: true });

  // ---------- Links zu Medien auf der Seite einsammeln (Galerie, Download-Listen) ----------
  const MEDIA_LINK = /\.(mp4|m4v|webm|mkv|mov|mp3|m4a|aac|ogg|oga|opus|wav|flac|m3u8|mpd|vtt|srt)(?:$|[?#])/i;
  chrome.runtime.onMessage.addListener((m) => {
    if (m?.type !== "scan-links" || !alive()) return;
    const found = new Map();
    const add = (u, text) => {
      const a = abs(u);
      if (a && /^https?:/i.test(a) && !found.has(a)) found.set(a, String(text || "").replace(/\s+/g, " ").trim().slice(0, 150));
    };
    document.querySelectorAll("a[href]").forEach((a) => MEDIA_LINK.test(a.href) && add(a.href, a.textContent || a.title || a.getAttribute("download")));
    document.querySelectorAll("video[src], audio[src], source[src], track[src]").forEach((e) => add(e.src, e.title || e.label));
    ['meta[property="og:video"]', 'meta[property="og:video:url"]', 'meta[property="og:video:secure_url"]', 'meta[property="og:audio"]'].forEach((sel) => {
      const v = meta(sel);
      if (v) add(v, pageInfo().title);
    });
    send({ type: "links-found", links: [...found].map(([url, text]) => ({ url, text })) });
  });
})();
