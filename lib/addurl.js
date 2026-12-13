// Eingefügte URL laden: Typ erkennen und direkt einreihen oder die Auswahlseite öffnen.
import { detectUrl } from "./detect.js";

export async function addUrl(raw, { choose = false, options = {} } = {}) {
  const d = await detectUrl(raw);
  const referer = new URL(d.url).origin + "/";
  if (choose && d.kind !== "subtitle") {
    const q = new URLSearchParams({ kind: d.kind, url: d.url, title: d.title, referer, pageUrl: d.url, ext: d.ext });
    await chrome.tabs.create({ url: chrome.runtime.getURL("job.html?" + q) });
    return { ...d, opened: true };
  }
  const spec = { id: crypto.randomUUID(), kind: d.kind, url: d.url, title: d.title, pageUrl: d.url, referer, ext: d.ext, thumb: "", options };
  await chrome.runtime.sendMessage({ type: "enqueue", jobs: [spec] });
  return { ...d, queued: true, id: spec.id };
}

// Bindet ein Eingabefeld mit Knöpfen „Laden“ und „Auswählen…“ an
export function bindUrlForm({ input, go, choose, status, t }) {
  const run = async (asChoice) => {
    status.className = "muted small";
    status.textContent = t("Prüfe Adresse …");
    go.disabled = choose.disabled = true;
    try {
      const r = await addUrl(input.value, { choose: asChoice });
      status.className = "ok small";
      status.textContent = r.opened ? t("Auswahlseite geöffnet.") : t("{0} erkannt, zur Warteschlange hinzugefügt.", r.kind.toUpperCase());
      input.value = "";
    } catch (e) {
      status.className = "err small";
      status.textContent = e.message;
    } finally {
      go.disabled = choose.disabled = false;
    }
  };
  go.onclick = () => run(false);
  choose.onclick = () => run(true);
  input.addEventListener("keydown", (e) => e.key === "Enter" && run(false));
  input.addEventListener("paste", () => setTimeout(() => (status.textContent = ""), 0));
}
