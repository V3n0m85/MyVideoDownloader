// DASH: MPD parsen und Segmentlisten für Video-, Audio- und Textspuren aufbauen.
// - SegmentTemplate (Number/Time, SegmentTimeline), SegmentList, BaseURL/SegmentBase (Einzeldatei)
// - mehrere Perioden: passende Spuren werden aneinandergehängt
// - Live (type="dynamic"): verfügbare Segmente nach SegmentTimeline bzw. Uhrzeit
// - Textspuren: eigenständige Dateien (VTT/TTML) oder in MP4 verpackt (stpp/wvtt, Feld mp4)
// Nicht unterstützt: DRM (ContentProtection).

const kids = (el, n) => Array.from(el?.children || []).filter((c) => c.localName === n);
const kid = (el, n) => kids(el, n)[0];
const attr = (n, ...els) => {
  for (const e of els) {
    const v = e?.getAttribute(n);
    if (v != null) return v;
  }
  return null;
};

export function isoDuration(s) {
  if (!s) return 0;
  const m = /^-?P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(s);
  if (!m) return 0;
  const [, , , d, h, mi, sec] = m.map((x) => parseFloat(x || 0));
  return ((d || 0) * 24 + (h || 0)) * 3600 + (mi || 0) * 60 + (sec || 0);
}

function baseUrl(parent, el) {
  const b = kid(el, "BaseURL")?.textContent.trim();
  return b ? new URL(b, parent).href : parent;
}

function expand(tpl, { id, bandwidth, number, time }) {
  return tpl.replace(/\$(RepresentationID|Number|Bandwidth|Time)?(?:%0(\d+)d)?\$/g, (m, name, width) => {
    if (!name) return "$";
    const s = String({ RepresentationID: id, Bandwidth: bandwidth, Number: number, Time: time }[name]);
    return width ? s.padStart(+width, "0") : s;
  });
}

function representations(period, ctx) {
  const { mpdUrl, mpd, periodStart, periodDur, live, now } = ctx;
  const periodBase = baseUrl(baseUrl(mpdUrl, mpd), period);
  const out = [];
  for (const as of kids(period, "AdaptationSet")) {
    const asBase = baseUrl(periodBase, as);
    for (const rep of kids(as, "Representation")) {
      const mime = attr("mimeType", rep, as) || "";
      const codecs = attr("codecs", rep, as) || "";
      let type = as.getAttribute("contentType") || mime.split("/")[0];
      let mp4Text = false;
      if (/^text\//.test(mime) || /ttml/.test(mime)) type = "text";
      if (/mp4/.test(mime) && /^(stpp|wvtt)/.test(codecs)) {
        type = "text";
        mp4Text = codecs.startsWith("wvtt") ? "wvtt" : "stpp";
      }
      if (type === "application" && /ttml|vtt/.test(mime)) type = "text";
      if (type !== "video" && type !== "audio" && type !== "text") continue;

      const repBase = baseUrl(asBase, rep);
      const id = rep.getAttribute("id") || "";
      const bandwidth = parseInt(rep.getAttribute("bandwidth") || "0", 10);
      const st = kid(rep, "SegmentTemplate");
      const ast = kid(as, "SegmentTemplate");
      const sl = kid(rep, "SegmentList") || kid(as, "SegmentList");
      let init = null;
      const segments = [];

      if (st || ast) {
        const g = (n) => attr(n, st, ast);
        const timescale = parseFloat(g("timescale") || "1");
        const startNumber = g("startNumber") != null ? parseInt(g("startNumber"), 10) : 1;
        const pto = parseFloat(g("presentationTimeOffset") || "0");
        const mediaT = g("media");
        const initT = g("initialization");
        if (!mediaT) throw new Error("SegmentTemplate ohne media-Attribut.");
        if (initT) init = { url: new URL(expand(initT, { id, bandwidth }), repBase).href };
        const url = (number, time) => new URL(expand(mediaT, { id, bandwidth, number, time }), repBase).href;
        const tl = kid(st, "SegmentTimeline") || kid(ast, "SegmentTimeline");
        if (tl) {
          let t = 0;
          let n = startNumber;
          const limit = periodDur ? periodDur * timescale + pto : Infinity;
          for (const s of kids(tl, "S")) {
            if (s.getAttribute("t") != null) t = parseInt(s.getAttribute("t"), 10);
            const d = parseInt(s.getAttribute("d"), 10);
            let r = parseInt(s.getAttribute("r") || "0", 10);
            if (r < 0) r = Number.isFinite(limit) ? Math.max(0, Math.ceil((limit - t) / d) - 1) : 0;
            for (let i = 0; i <= r; i++) {
              segments.push({ url: url(n, t), dur: d / timescale });
              t += d;
              n++;
            }
          }
        } else {
          const dur = parseFloat(g("duration"));
          if (!dur) throw new Error("Segmentdauer fehlt in der MPD.");
          const segSec = dur / timescale;
          if (live) {
            // Verfügbare Segmente aus der Uhrzeit (availabilityStartTime + Periodenbeginn)
            const ast0 = Date.parse(mpd.getAttribute("availabilityStartTime") || "") || 0;
            const elapsed = (now - ast0) / 1000 - periodStart;
            const latest = Math.floor(elapsed / segSec) - 1;
            const depth = isoDuration(mpd.getAttribute("timeShiftBufferDepth")) || 30;
            const first = Math.max(0, latest - Math.ceil(depth / segSec));
            for (let i = first; i <= latest; i++) segments.push({ url: url(startNumber + i, i * dur), dur: segSec });
          } else {
            if (!periodDur) throw new Error("Gesamtdauer fehlt in der MPD.");
            const count = Math.ceil((periodDur * timescale) / dur);
            for (let i = 0; i < count; i++) segments.push({ url: url(startNumber + i, i * dur), dur: segSec });
          }
        }
      } else if (sl) {
        const ini = kid(sl, "Initialization");
        if (ini) {
          const src = ini.getAttribute("sourceURL");
          init = { url: src ? new URL(src, repBase).href : repBase, range: ini.getAttribute("range") || undefined };
        }
        for (const s of kids(sl, "SegmentURL")) {
          const media = s.getAttribute("media");
          segments.push({ url: media ? new URL(media, repBase).href : repBase, range: s.getAttribute("mediaRange") || undefined });
        }
      } else {
        if (repBase === mpdUrl) continue; // keine Segmentinformationen
        segments.push({ url: repBase });
      }

      out.push({
        id,
        type,
        bandwidth,
        width: parseInt(attr("width", rep, as) || "0", 10),
        height: parseInt(attr("height", rep, as) || "0", 10),
        codecs,
        mime,
        mp4: mp4Text,
        lang: (as.getAttribute("lang") || "").toLowerCase(),
        label: kid(as, "Label")?.textContent.trim() || "",
        init,
        segments,
      });
    }
  }
  return out;
}

// Passende Spur einer späteren Periode zu einer Spur der ersten Periode
function counterpart(rep, list) {
  const same = list.filter((r) => r.type === rep.type);
  return (
    same.find((r) => r.id === rep.id) ||
    same.find((r) => r.type === "text" && r.lang === rep.lang) ||
    same
      .filter((r) => rep.type !== "audio" || !rep.lang || r.lang === rep.lang || !r.lang)
      .sort((a, b) => Math.abs(a.height - rep.height) - Math.abs(b.height - rep.height) || Math.abs(a.bandwidth - rep.bandwidth) - Math.abs(b.bandwidth - rep.bandwidth))[0]
  );
}

export function parseMpd(text, mpdUrl, { now = Date.now() } = {}) {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("MPD konnte nicht gelesen werden.");
  if (doc.getElementsByTagNameNS("*", "ContentProtection").length) {
    throw new Error("Der Stream ist DRM-geschützt (ContentProtection) und kann nicht geladen werden.");
  }
  const mpd = doc.documentElement;
  const live = mpd.getAttribute("type") === "dynamic";
  const total = isoDuration(mpd.getAttribute("mediaPresentationDuration"));
  const periods = kids(mpd, "Period");
  if (!periods.length) throw new Error("Keine Period in der MPD gefunden.");

  const warnings = [];
  const perPeriod = [];
  let start = 0;
  for (let i = 0; i < periods.length; i++) {
    const p = periods[i];
    if (p.getAttribute("start") != null) start = isoDuration(p.getAttribute("start"));
    const nextStart = periods[i + 1]?.getAttribute("start");
    const dur = isoDuration(p.getAttribute("duration")) || (nextStart != null ? isoDuration(nextStart) - start : total ? total - start : 0);
    perPeriod.push(representations(p, { mpdUrl, mpd, periodStart: start, periodDur: dur, live, now }));
    start += dur;
  }
  // Live: nur die letzte Periode; VOD: alle aneinanderhängen
  let reps = live ? perPeriod[perPeriod.length - 1] : perPeriod[0];
  if (!live && perPeriod.length > 1) {
    warnings.push(`${perPeriod.length} Perioden werden aneinandergehängt.`);
    reps = reps.map((rep) => {
      const merged = { ...rep, segments: [...rep.segments], periodInits: [] };
      for (const later of perPeriod.slice(1)) {
        const c = counterpart(rep, later);
        if (!c) continue;
        // neues Init-Segment nur einfügen, wenn es sich unterscheidet
        if (c.init && c.init.url !== rep.init?.url) merged.segments.push({ ...c.init, init: true });
        merged.segments.push(...c.segments);
      }
      return merged;
    });
  }
  if (live) warnings.push("Live-Stream.");

  const out = { video: [], audio: [], text: [], warnings, duration: total, live, minimumUpdatePeriod: isoDuration(mpd.getAttribute("minimumUpdatePeriod")) };
  for (const r of reps) out[r.type].push(r);
  out.video.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  out.audio.sort((a, b) => b.bandwidth - a.bandwidth);
  return out;
}
