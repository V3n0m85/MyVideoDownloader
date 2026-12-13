// Liest die Videoauflösung aus dem Anfang eines Segments:
// - fMP4/MP4 (Init-Segment): Track-Header (tkhd)
// - MPEG-TS: H.264-SPS aus dem Videostrom
// Liefert { width, height } oder null.

export function videoResolution(bytes) {
  if (!bytes?.length) return null;
  if (bytes[0] === 0x47 && (bytes.length < 189 || bytes[188] === 0x47)) return tsResolution(bytes);
  return mp4Resolution(bytes) || scanSps(bytes);
}

// ---------- MP4 ----------
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);

function mp4Resolution(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let best = null;
  const walk = (start, end) => {
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p);
      const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
      let hdr = 8;
      if (size === 1 && p + 16 <= end) {
        size = Number(dv.getBigUint64(p + 8));
        hdr = 16;
      } else if (size === 0) size = end - p;
      if (size < hdr || p + size > end + 1e9) return;
      const boxEnd = Math.min(end, p + size);
      if (CONTAINERS.has(type)) walk(p + hdr, boxEnd);
      else if (type === "tkhd" && boxEnd - p >= 92) {
        const v1 = b[p + hdr] === 1;
        const off = p + hdr + (v1 ? 88 : 76);
        if (off + 8 <= boxEnd) {
          const w = dv.getUint32(off) >>> 16;
          const h = dv.getUint32(off + 4) >>> 16;
          if (w && h && (!best || w * h > best.width * best.height)) best = { width: w, height: h };
        }
      }
      p += size;
    }
  };
  try {
    walk(0, b.length);
  } catch {
    return null;
  }
  return best;
}

// ---------- MPEG-TS ----------
function tsResolution(b) {
  const streams = new Map(); // pid -> Uint8Array-Teile
  for (let p = 0; p + 188 <= b.length; p += 188) {
    if (b[p] !== 0x47) break;
    const pid = ((b[p + 1] & 0x1f) << 8) | b[p + 2];
    if (pid === 0 || pid === 0x1fff) continue;
    const afc = (b[p + 3] >> 4) & 3;
    let off = p + 4;
    if (afc === 2) continue; // nur Adaptation Field
    if (afc === 3) off += 1 + b[off];
    if (off >= p + 188) continue;
    (streams.get(pid) || streams.set(pid, []).get(pid)).push(b.subarray(off, p + 188));
  }
  for (const parts of streams.values()) {
    const len = parts.reduce((n, x) => n + x.length, 0);
    const buf = new Uint8Array(len);
    let o = 0;
    for (const x of parts) {
      buf.set(x, o);
      o += x.length;
    }
    const r = scanSps(buf);
    if (r) return r;
  }
  return null;
}

// Sucht eine SPS-NAL nach einem Startcode: H.264 (Typ 7) oder HEVC (Typ 33)
function scanSps(b) {
  const ok = (r) => r && r.width >= 16 && r.height >= 16 && r.width <= 8192 && r.height <= 8192;
  for (let i = 0; i + 5 < b.length; i++) {
    if (b[i] !== 0 || b[i + 1] !== 0 || b[i + 2] !== 1) continue;
    const h = b[i + 3];
    try {
      if ((h & 0x80) === 0 && (h & 0x1f) === 7) {
        const r = parseSps(b.subarray(i + 4, Math.min(b.length, i + 4 + 256)));
        if (ok(r)) return { ...r, codec: "h264" };
      }
      if ((h & 0x81) === 0 && ((h >> 1) & 0x3f) === 33 && (b[i + 4] >> 3) === 0) {
        const r = parseHevcSps(b.subarray(i + 5, Math.min(b.length, i + 5 + 256)));
        if (ok(r)) return { ...r, codec: "hevc" };
      }
    } catch {
      /* weiter suchen */
    }
  }
  return null;
}

function bitReader(raw) {
  const d = [];
  for (let i = 0; i < raw.length; i++) {
    if (i >= 2 && raw[i] === 3 && raw[i - 1] === 0 && raw[i - 2] === 0) continue;
    d.push(raw[i]);
  }
  let pos = 0;
  const bit = () => {
    if (pos >= d.length * 8) throw new Error("SPS zu kurz");
    const v = (d[pos >> 3] >> (7 - (pos & 7))) & 1;
    pos++;
    return v;
  };
  const bits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + bit();
    return v;
  };
  const ue = () => {
    let z = 0;
    while (!bit()) if (++z > 31) throw new Error("ungültig");
    return 2 ** z - 1 + bits(z);
  };
  return { bit, bits, ue, skip: (n) => (pos += n) };
}

function parseHevcSps(raw) {
  const r = bitReader(raw);
  r.bits(4); // vps id
  const maxSub = r.bits(3);
  r.bit();
  // profile_tier_level
  r.skip(88);
  r.bits(8); // general_level_idc
  const subProfile = [];
  const subLevel = [];
  for (let i = 0; i < maxSub; i++) {
    subProfile.push(r.bit());
    subLevel.push(r.bit());
  }
  if (maxSub > 0) for (let i = maxSub; i < 8; i++) r.bits(2);
  for (let i = 0; i < maxSub; i++) {
    if (subProfile[i]) r.skip(88);
    if (subLevel[i]) r.skip(8);
  }
  r.ue(); // sps id
  const chroma = r.ue();
  if (chroma === 3) r.bit();
  let width = r.ue();
  let height = r.ue();
  if (r.bit()) {
    const sw = chroma === 1 || chroma === 2 ? 2 : 1;
    const sh = chroma === 1 ? 2 : 1;
    const [l, rr, t, b] = [r.ue(), r.ue(), r.ue(), r.ue()];
    width -= sw * (l + rr);
    height -= sh * (t + b);
  }
  return { width, height };
}

function parseSps(raw) {
  // Emulation-Prevention-Bytes (00 00 03) entfernen
  const d = [];
  for (let i = 0; i < raw.length; i++) {
    if (i >= 2 && raw[i] === 3 && raw[i - 1] === 0 && raw[i - 2] === 0) continue;
    d.push(raw[i]);
  }
  let pos = 0;
  const bit = () => {
    if (pos >= d.length * 8) throw new Error("SPS zu kurz");
    const v = (d[pos >> 3] >> (7 - (pos & 7))) & 1;
    pos++;
    return v;
  };
  const bits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | bit();
    return v;
  };
  const ue = () => {
    let z = 0;
    while (!bit()) if (++z > 31) throw new Error("ungültig");
    return (1 << z) - 1 + bits(z);
  };
  const se = () => {
    const k = ue();
    return k & 1 ? (k + 1) / 2 : -(k / 2);
  };

  const profile = bits(8);
  bits(16); // constraint flags + level
  ue(); // sps id
  let chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = ue();
    if (chroma === 3) bit();
    ue();
    ue();
    bit();
    if (bit()) {
      for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) {
        if (!bit()) continue;
        let last = 8;
        let next = 8;
        for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
          if (next !== 0) next = (last + se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }
  ue(); // log2_max_frame_num
  const poc = ue();
  if (poc === 0) ue();
  else if (poc === 1) {
    bit();
    se();
    se();
    const n = ue();
    for (let i = 0; i < n; i++) se();
  }
  ue(); // max_num_ref_frames
  bit();
  const wMbs = ue() + 1;
  const hMap = ue() + 1;
  const frameMbsOnly = bit();
  if (!frameMbsOnly) bit();
  bit();
  let [cl, cr, ct, cb] = [0, 0, 0, 0];
  if (bit()) [cl, cr, ct, cb] = [ue(), ue(), ue(), ue()];
  const cux = chroma === 0 || chroma === 3 ? 1 : 2;
  const cuy = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
  return {
    width: wMbs * 16 - (cl + cr) * cux,
    height: (2 - frameMbsOnly) * hMap * 16 - (ct + cb) * cuy,
  };
}
