// Übersetzung: Deutsch ist die Ausgangssprache, Englisch über das Wörterbuch in i18n-en.js.
import { EN } from "./i18n-en.js";

let lang = "de";

export function setLang(pref) {
  if (!pref || pref === "auto") {
    const nav = (typeof navigator !== "undefined" && navigator.language) || "de";
    lang = nav.toLowerCase().startsWith("de") ? "de" : "en";
  } else lang = pref === "en" ? "en" : "de";
  if (typeof document !== "undefined") document.documentElement.lang = lang;
  return lang;
}

export const getLang = () => lang;

// t("Segment {0} von {1}", 3, 10)
export function t(s, ...args) {
  const r = lang === "en" ? EN[s] ?? s : s;
  return args.length ? r.replace(/\{(\d+)\}/g, (m, i) => (args[i] ?? "")) : r;
}

// Übersetzt statische Texte in HTML: data-i18n (Text), data-i18n-title, data-i18n-placeholder
export function translateDom(root = document) {
  root.querySelectorAll("[data-i18n]").forEach((e) => (e.textContent = t(e.dataset.i18n)));
  root.querySelectorAll("[data-i18n-title]").forEach((e) => (e.title = t(e.dataset.i18nTitle)));
  root.querySelectorAll("[data-i18n-placeholder]").forEach((e) => (e.placeholder = t(e.dataset.i18nPlaceholder)));
}
