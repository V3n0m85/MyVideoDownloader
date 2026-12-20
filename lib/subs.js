// Untertitel: WebVTT zusammenführen, nach SRT wandeln, TTML/WebVTT aus MP4-Segmenten (stpp/wvtt) lesen.

export function mergeVtt(texts) {
  const seen = new Set();
  const cues = [];
  for (const raw of texts) {
    const text = String(raw).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    let blocks = text.split(/\n{2,}/);
    if (blocks[0].startsWith("WEBVTT")) blocks = blocks.slice(1); // Header (inkl. X-TIMESTAMP-MAP)
    for (const b of blocks) {
      const block = b.trim();
      if (!block || /^(STYLE|REGION|NOTE)\b/.test(block)) continue;
      if (seen.has(block)) continue; // Cues an Segmentgrenzen kommen oft doppelt vor
      seen.add(block);
      cues.push(block);
    }
  }
  return "WEBVTT\n\n" + cues.join("\n\n") + "\n";
}

const pad = (n, w = 2) => String(n).padStart(w, "0");
export function fmtTime(sec, sep = ".") {
  sec = Math.max(0, sec);
  const ms = Math.round(sec * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)}${sep}${pad(ms % 1000, 3)}`;
}

function vttTime(t) {
  const p = t.trim().split(":");
  if (p.length === 2) p.unshift("0");
  return Number(p[0]) * 3600 + Number(p[1]) * 60 + parseFloat(p[2]);
}

export function parseVtt(text) {
  const cues = [];
  for (const block of String(text).replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const [a, b] = lines[i].split("-->");
    const start = vttTime(a);
    const end = vttTime(b.trim().split(/\s+/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    cues.push({ start, end, text: lines.slice(i + 1).join("\n") });
  }
  return cues;
}

export function cuesToVtt(cues) {
  return "WEBVTT\n\n" + cues.map((c) => `${fmtTime(c.start)} --> ${fmtTime(c.end)}\n${c.text}`).join("\n\n") + "\n";
}

export function vttToSrt(text) {
  return (
    parseVtt(text)
      .map((c, i) => {
        const body = c.text
          .replace(/<v(?:\.[^\s>]*)?\s+[^>]*>/g, "")
          .replace(/<\/?(?:c|v|lang|ruby|rt)(?:\.[^>]*)?(?:\s[^>]*)?>/g, "")
          .replace(/<\d{2}:[\d:.]+>/g, "");
        return `${i + 1}\n${fmtTime(c.start, ",")} --> ${fmtTime(c.end, ",")}\n${body}`;
      })
      .join("\n\n") + "\n"
  );
}

// ---------- TTML ----------
function ttmlTime(v, tickRate, frameRate) {
  if (!v) return null;
  let m = /^(\d+):(\d{2}):(\d{2})(?:([.:])(\d+))?$/.exec(v);
  if (m) {
    let s = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    if (m[5]) s += m[4] === "." ? parseFloat("0." + m[5]) : Number(m[5]) / frameRate;
    return s;
  }
  m = /^([\d.]+)(h|m|s|ms|f|t)$/.exec(v);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return { h: n * 3600, m: n * 60, s: n, ms: n / 1000, f: n / frameRate, t: n / tickRate }[m[2]];
}

const decodeEntities = (s) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(n)).replace(/&amp;/g, "&");

export function ttmlToCues(docs) {
  const cues = [];
  const seen = new Set();
  for (const doc of docs) {
    const tickRate = Number(/ttp:tickRate="(\d+)"/.exec(doc)?.[1] || 10000000);
    const frameRate = Number(/ttp:frameRate="(\d+)"/.exec(doc)?.[1] || 30);
    for (const m of doc.matchAll(/<(?:\w+:)?p\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?p>/g)) {
      const attrs = m[1];
      const start = ttmlTime(/\bbegin="([^"]+)"/.exec(attrs)?.[1], tickRate, frameRate);
      let end = ttmlTime(/\bend="([^"]+)"/.exec(attrs)?.[1], tickRate, frameRate);
      const dur = ttmlTime(/\bdur="([^"]+)"/.exec(attrs)?.[1], tickRate, frameRate);
      if (start == null) continue;
      if (end == null && dur != null) end = start + dur;
      if (end == null) continue;
      const text = decodeEntities(m[2].replace(/<(?:\w+:)?br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "")).replace(/[ \t]+/g, " ").trim();
      const key = `${start}|${end}|${text}`;
      if (!text || seen.has(key)) continue;
      seen.add(key);
      cues.push({ start, end, text });
    }
  }
  return cues.sort((a, b) => a.start - b.start);
}

export function ttmlDocsFromBytes(chunks) {
  const docs = [];
  for (const c of chunks) {
    const s = new TextDecoder("utf-8", { fatal: false }).decode(c);
    for (const m of s.matchAll(/<(?:\w+:)?tt[\s>][\s\S]*?<\/(?:\w+:)?tt>/g)) docs.push(m[0]);
  }
  return docs;
}

// ---------- WebVTT in MP4 (wvtt) ----------
function boxes(b, start, end) {
  const out = [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    let hdr = 8;
    if (size === 1) {
      size = Number(dv.getBigUint64(p + 8));
      hdr = 16;
    } else if (size === 0) size = end - p;
    if (size < hdr) break;
    out.push({ type: String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]), start: p, data: p + hdr, end: Math.min(end, p + size) });
    p += size;
  }
  return out;
}
const find = (b, list, path) => {
  let cur = list;
  let box = null;
  for (const t of path) {
    box = cur.find((x) => x.type === t);
    if (!box) return null;
    cur = boxes(b, box.data, box.end);
  }
  return box;
};

export function wvttTimescale(init) {
  const top = boxes(init, 0, init.length);
  const mdhd = find(init, top, ["moov", "trak", "mdia", "mdhd"]);
  if (!mdhd) return 1000;
  const dv = new DataView(init.buffer, init.byteOffset, init.byteLength);
  const v1 = init[mdhd.data] === 1;
  return dv.getUint32(mdhd.data + (v1 ? 20 : 12));
}

export function wvttCuesFromSegment(seg, timescale) {
  const cues = [];
  const dv = new DataView(seg.buffer, seg.byteOffset, seg.byteLength);
  const top = boxes(seg, 0, seg.length);
  for (let i = 0; i < top.length; i++) {
    const moof = top[i];
    if (moof.type !== "moof") continue;
    const mdat = top.slice(i + 1).find((x) => x.type === "mdat");
    for (const traf of boxes(seg, moof.data, moof.end).filter((x) => x.type === "traf")) {
      const kids = boxes(seg, traf.data, traf.end);
      const tfhd = kids.find((x) => x.type === "tfhd");
      const tfdt = kids.find((x) => x.type === "tfdt");
      let defDur = 0;
      let defSize = 0;
      let baseOffset = moof.start;
      if (tfhd) {
        const fl = dv.getUint32(tfhd.data) & 0xffffff;
        let p = tfhd.data + 8;
        if (fl & 0x01) {
          baseOffset = Number(dv.getBigUint64(p));
          p += 8;
        }
        if (fl & 0x02) p += 4;
        if (fl & 0x08) {
          defDur = dv.getUint32(p);
          p += 4;
        }
        if (fl & 0x10) defSize = dv.getUint32(p);
      }
      let t = 0;
      if (tfdt) t = seg[tfdt.data] === 1 ? Number(dv.getBigUint64(tfdt.data + 4)) : dv.getUint32(tfdt.data + 4);
      for (const trun of kids.filter((x) => x.type === "trun")) {
        const fl = dv.getUint32(trun.data) & 0xffffff;
        const count = dv.getUint32(trun.data + 4);
        let p = trun.data + 8;
        let off = mdat ? mdat.data : 0;
        if (fl & 0x01) {
          off = baseOffset + dv.getInt32(p);
          p += 4;
        }
        if (fl & 0x04) p += 4;
        for (let s = 0; s < count; s++) {
          let dur = defDur;
          let size = defSize;
          let cto = 0;
          if (fl & 0x100) {
            dur = dv.getUint32(p);
            p += 4;
          }
          if (fl & 0x200) {
            size = dv.getUint32(p);
            p += 4;
          }
          if (fl & 0x400) p += 4;
          if (fl & 0x800) {
            cto = dv.getInt32(p);
            p += 4;
          }
          const start = (t + cto) / timescale;
          for (const vb of boxes(seg, off, Math.min(seg.length, off + size))) {
            if (vb.type !== "vttc") continue;
            const payl = boxes(seg, vb.data, vb.end).find((x) => x.type === "payl");
            if (!payl) continue;
            const text = new TextDecoder().decode(seg.subarray(payl.data, payl.end)).trim();
            if (text) cues.push({ start, end: start + dur / timescale, text });
          }
          off += size;
          t += dur;
        }
      }
    }
  }
  return cues;
}

// Aufeinanderfolgende gleiche Cues (über Segmentgrenzen geteilt) zusammenfassen
export function joinCues(cues) {
  const out = [];
  for (const c of cues.sort((a, b) => a.start - b.start)) {
    const prev = out[out.length - 1];
    if (prev && prev.text === c.text && Math.abs(prev.end - c.start) < 0.05) prev.end = Math.max(prev.end, c.end);
    else out.push({ ...c });
  }
  return out;
}

// ISO 639-1 -> 639-2 für die Sprachangabe eingebetteter Spuren
const ISO3 = {
  de: "deu", en: "eng", fr: "fra", es: "spa", it: "ita", nl: "nld", pl: "pol", pt: "por", ru: "rus", tr: "tur", ja: "jpn",
  zh: "zho", ko: "kor", ar: "ara", sv: "swe", da: "dan", no: "nor", nb: "nob", fi: "fin", cs: "ces", hu: "hun", el: "ell",
  uk: "ukr", ro: "ron", bg: "bul", hr: "hrv", sk: "slk", sl: "slv", he: "heb", hi: "hin", th: "tha", vi: "vie", id: "ind",
};
export function iso3(lang) {
  const l = String(lang || "").toLowerCase().split(/[-_]/)[0];
  return l.length === 3 ? l : ISO3[l] || "und";
}
