// Setzt Referer/Origin für fetch()-Requests von Extension-Seiten über declarativeNetRequest-Session-Regeln.
// Normale Seitenzugriffe im Browser bleiben unberührt. Regeln werden pro Host angelegt und
// referenzgezählt, damit parallele Jobs sich nicht gegenseitig die Regeln entfernen.
// Hinweis: chrome.downloads übernimmt den Referer nicht; dafür gibt es den fetch-Fallback.
import { ext } from "./ext.js";

const refs = new Map(); // ruleId -> Anzahl Nutzer
const keyOf = new Map(); // ruleId -> "host|referer"
const idOf = new Map(); // "host|referer" -> ruleId

// Jeder Kontext (Service Worker, Runner, Auswahlseite …) hat eine eigene Zählung. Damit sich die Kontexte
// nicht gegenseitig Regeln überschreiben oder entfernen, bekommt jeder einen eigenen Zufallsanteil.
const SALT = Math.random().toString(36).slice(2);

function hash(str) {
  let h = 0;
  for (const c of str) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (h % 1000000) + 1;
}

// Regel-ID je Host und Referer; bei Kollision die nächste freie ID dieses Kontexts
function ruleId(key) {
  if (idOf.has(key)) return idOf.get(key);
  let id = hash(SALT + key);
  while (keyOf.has(id) && keyOf.get(id) !== key) id = (id % 1000000) + 1;
  keyOf.set(id, key);
  idOf.set(key, id);
  return id;
}

function forget(id) {
  const key = keyOf.get(id);
  keyOf.delete(id);
  if (key != null) idOf.delete(key);
}

// urls: einzelne URL oder Liste. Gibt ein Handle für releaseHeaders() zurück.
export async function applyHeaders(urls, referer) {
  const handle = { ids: [] };
  if (!referer) return handle;
  let origin;
  try {
    origin = new URL(referer).origin;
  } catch {
    return handle;
  }
  const hosts = new Set();
  for (const u of [].concat(urls)) {
    try {
      hosts.add(new URL(u).hostname);
    } catch {
      /* ungültige URL ignorieren */
    }
  }
  const action = {
    type: "modifyHeaders",
    requestHeaders: [
      { header: "Referer", operation: "set", value: referer },
      { header: "Origin", operation: "set", value: origin },
    ],
  };
  const addRules = [];
  for (const host of hosts) {
    const id = ruleId(host + "|" + referer);
    handle.ids.push(id);
    const n = refs.get(id) || 0;
    refs.set(id, n + 1);
    if (n > 0) continue; // Regel besteht schon (gleicher Host und Referer)
    addRules.push({
      id,
      priority: 1,
      action,
      condition: {
        requestDomains: [host],
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: ["xmlhttprequest", "media", "other"],
      },
    });
  }
  if (addRules.length) {
    await ext.updateSessionRules({ removeRuleIds: addRules.map((r) => r.id), addRules });
  }
  return handle;
}

export async function releaseHeaders(handle) {
  if (!handle?.ids.length) return;
  const removeRuleIds = [];
  for (const id of handle.ids) {
    const n = (refs.get(id) || 1) - 1;
    if (n <= 0) {
      refs.delete(id);
      forget(id);
      removeRuleIds.push(id);
    } else refs.set(id, n);
  }
  handle.ids = [];
  if (removeRuleIds.length) await ext.updateSessionRules({ removeRuleIds });
}

// Entfernt alle Regeln, die diese Seite angelegt hat (z. B. beim Schließen)
export async function releaseAll() {
  const removeRuleIds = [...refs.keys()];
  refs.clear();
  keyOf.clear();
  idOf.clear();
  if (removeRuleIds.length) await ext.updateSessionRules({ removeRuleIds });
}
