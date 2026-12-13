// Dateien im privaten Dateisystem des Browsers (OPFS): dauerhaft, ohne Arbeitsspeicher-Grenze.
let worker = null;
let seq = 0;
const pending = new Map();

function call(op, args, transfer = []) {
  if (!worker) {
    worker = new Worker(chrome.runtime.getURL("opfs-worker.js"));
    worker.onmessage = ({ data }) => {
      const p = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) p.reject(new Error("Dateisystem: " + data.error));
      else p.resolve(data.result);
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, args }, transfer);
  });
}

// Öffnet eine Datei zum Anhängen; truncate kürzt auf einen gesicherten Stand (Fortsetzen)
export async function openFile(path, truncate = null) {
  const { hid, size } = await call("open", { path, truncate });
  return {
    size,
    async write(u8) {
      const buf = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
      this.size = await call("write", { hid, buf }, [buf]);
    },
    async truncate(n) {
      this.size = await call("truncate", { hid, size: n });
    },
    flush: () => call("flush", { hid }),
    close: () => call("close", { hid }),
  };
}

export async function getFile(path) {
  const parts = path.split("/").filter(Boolean);
  const name = parts.pop();
  let d = await navigator.storage.getDirectory();
  for (const p of parts) d = await d.getDirectoryHandle(p);
  return (await d.getFileHandle(name)).getFile();
}

export async function writeWhole(path, data) {
  const f = await openFile(path, 0);
  try {
    await f.write(data instanceof Uint8Array ? data : new TextEncoder().encode(String(data)));
  } finally {
    await f.close();
  }
}

export const removePath = (path) => call("remove", { path });
export const listDir = (path) => call("list", { path });
