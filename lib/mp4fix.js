// Fortlaufende Zeitstempel für aneinandergehängte fMP4-Fragmente (DASH mit mehreren Perioden):
// tfdt jedes Fragments wird auf die laufende Summe der Sample-Dauern gesetzt, sidx-Boxen werden
// zu "free" umbenannt (sonst richten sich Abspieler und ffmpeg nach den alten Zeiten).
// state ({ next, trexDur }) wird für das Fortsetzen gespeichert.

function walk(b, start, end, fn) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    let hdr = 8;
    if (size === 1) {
      size = Number(dv.getBigUint64(p + 8));
      hdr = 16;
    } else if (size === 0) size = end - p;
    if (size < hdr) return;
    const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    fn(type, p, p + hdr, Math.min(end, p + size), dv);
    p += size;
  }
}

export function retime(bytes, state) {
  const b = bytes;
  walk(b, 0, b.length, (type, start, data, end, dv) => {
    if (type === "sidx") {
      b.set([0x66, 0x72, 0x65, 0x65], start + 4); // "free"
    } else if (type === "moov") {
      walk(b, data, end, (t2, s2, d2, e2) => {
        if (t2 !== "mvex") return;
        walk(b, d2, e2, (t3, s3, d3) => {
          if (t3 === "trex") state.trexDur = dv.getUint32(d3 + 12);
        });
      });
    } else if (type === "moof") {
      let fragDur = 0;
      const tfdts = [];
      walk(b, data, end, (t2, s2, d2, e2) => {
        if (t2 !== "traf") return;
        let defDur = state.trexDur || 0;
        let trafDur = 0;
        walk(b, d2, e2, (t3, s3, d3) => {
          if (t3 === "tfhd") {
            const fl = dv.getUint32(d3) & 0xffffff;
            let p = d3 + 8;
            if (fl & 0x01) p += 8;
            if (fl & 0x02) p += 4;
            if (fl & 0x08) defDur = dv.getUint32(p);
          } else if (t3 === "tfdt") tfdts.push(d3);
          else if (t3 === "trun") {
            const fl = dv.getUint32(d3) & 0xffffff;
            const count = dv.getUint32(d3 + 4);
            let p = d3 + 8;
            if (fl & 0x01) p += 4;
            if (fl & 0x04) p += 4;
            for (let i = 0; i < count; i++) {
              trafDur += fl & 0x100 ? dv.getUint32(p) : defDur;
              if (fl & 0x100) p += 4;
              if (fl & 0x200) p += 4;
              if (fl & 0x400) p += 4;
              if (fl & 0x800) p += 4;
            }
          }
        });
        fragDur = Math.max(fragDur, trafDur);
      });
      for (const d of tfdts) {
        if (b[d] === 1) dv.setBigUint64(d + 4, BigInt(state.next));
        else dv.setUint32(d + 4, state.next >>> 0);
      }
      state.next += fragDur;
    }
  });
  return b;
}
