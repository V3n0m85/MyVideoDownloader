// Worker für dauerhaftes Schreiben ins private Dateisystem des Browsers (OPFS).
// Synchrone Zugriffs-Handles schreiben direkt auf die Platte; flush() macht den Stand dauerhaft.
const handles = new Map();
let next = 1;

async function dirFor(path, create) {
  const parts = path.split("/").filter(Boolean);
  const name = parts.pop();
  let d = await navigator.storage.getDirectory();
  for (const p of parts) d = await d.getDirectoryHandle(p, { create });
  return [d, name];
}

onmessage = async ({ data: { id, op, args } }) => {
  try {
    let result = null;
    if (op === "open") {
      const [d, n] = await dirFor(args.path, true);
      const fh = await d.getFileHandle(n, { create: true });
      const h = await fh.createSyncAccessHandle();
      if (args.truncate != null && h.getSize() > args.truncate) h.truncate(args.truncate);
      const hid = next++;
      handles.set(hid, h);
      result = { hid, size: h.getSize() };
    } else if (op === "write") {
      const h = handles.get(args.hid);
      const b = new Uint8Array(args.buf);
      const at = h.getSize();
      let w = 0;
      while (w < b.length) w += h.write(b.subarray(w), { at: at + w });
      result = h.getSize();
    } else if (op === "truncate") {
      handles.get(args.hid).truncate(args.size);
      result = args.size;
    } else if (op === "flush") {
      handles.get(args.hid)?.flush();
    } else if (op === "close") {
      const h = handles.get(args.hid);
      if (h) {
        h.flush();
        h.close();
        handles.delete(args.hid);
      }
    } else if (op === "remove") {
      try {
        const [d, n] = await dirFor(args.path, false);
        await d.removeEntry(n, { recursive: true });
      } catch {
        /* existiert nicht */
      }
    } else if (op === "list") {
      const out = [];
      try {
        const [d, n] = await dirFor(args.path + "/x", false);
        void n;
        for await (const [name] of d.entries()) out.push(name);
      } catch {
        /* leer */
      }
      result = out;
    }
    postMessage({ id, result });
  } catch (e) {
    postMessage({ id, error: e.message || String(e) });
  }
};
