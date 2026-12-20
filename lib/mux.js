// ffmpeg.wasm (lokal gebündelt). Eingaben werden per WORKERFS eingebunden und direkt aus den
// Dateien (z. B. im privaten Dateisystem) gelesen, statt sie in den Arbeitsspeicher zu kopieren.
// Aufrufe laufen nacheinander, weil sie sich Instanz, Dateisystem und Ereignisse teilen.

let ffmpeg = null;
let logSink = () => {};
let progressSink = () => {};
let lock = Promise.resolve();
let runNo = 0;

async function getFFmpeg() {
  if (ffmpeg) return ffmpeg;
  // erst bei Bedarf laden: fehlt ffmpeg.wasm, scheitert nur das Zusammenführen, nicht der ganze Runner
  let FFmpeg;
  try {
    ({ FFmpeg } = await import("../vendor/ffmpeg/index.js"));
  } catch (e) {
    throw new Error(`ffmpeg.wasm fehlt oder ist unvollständig (vendor/ffmpeg): ${e.message}`);
  }
  const ff = new FFmpeg();
  ff.on("log", ({ message }) => logSink(message));
  ff.on("progress", ({ progress }) => progressSink(progress));
  await ff.load({
    coreURL: chrome.runtime.getURL("vendor/ffmpeg/ffmpeg-core.js"),
    wasmURL: chrome.runtime.getURL("vendor/ffmpeg/ffmpeg-core.wasm"),
  });
  ffmpeg = ff;
  return ff;
}

const abortErr = () => new DOMException("Abgebrochen", "AbortError");

// inputs: [{ name, blob }] (Blob/File); args: Argumente mit Platzhalter {in:NAME} für Eingabepfade;
// out: Name der Ausgabedatei
async function runInner({ inputs, args, out, type, onLog, onProgress, signal }) {
  if (signal?.aborted) throw abortErr();
  logSink = onLog || (() => {});
  progressSink = onProgress || (() => {});
  const ff = await getFFmpeg();
  const dir = `/in${++runNo}`;
  let mounted = false;
  const onAbort = () => {
    ff.terminate(); // hart beenden; die Instanz wird beim nächsten Aufruf neu geladen
    if (ffmpeg === ff) ffmpeg = null;
  };
  signal?.addEventListener("abort", onAbort);
  try {
    await ff.createDir(dir);
    await ff.mount("WORKERFS", { files: inputs.map((i) => new File([i.blob], i.name)) }, dir);
    mounted = true;
    const real = args.map((a) => String(a).replace(/\{in:([^}]+)\}/g, (m, n) => `${dir}/${n}`));
    const code = await ff.exec(real);
    if (code !== 0) throw new Error(`ffmpeg wurde mit Code ${code} beendet.`);
    const data = await ff.readFile(out);
    return new Blob([data], { type });
  } catch (e) {
    if (signal?.aborted) throw abortErr();
    throw e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (ffmpeg === ff) {
      try {
        await ff.deleteFile(out);
      } catch {
        /* nicht vorhanden */
      }
      if (mounted) {
        try {
          await ff.unmount(dir);
          await ff.deleteDir(dir);
        } catch {
          /* ignorieren */
        }
      }
    }
    logSink = () => {};
    progressSink = () => {};
  }
}

export function runFFmpeg(opts) {
  const run = lock.then(() => runInner(opts));
  lock = run.catch(() => {});
  return run;
}
