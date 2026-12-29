import en from "../i18n/en.json" with { type: "json" };
import ru from "../i18n/ru.json" with { type: "json" };
import zh from "../i18n/zh.json" with { type: "json" };

export const catalogs: Record<Language, Record<string, string>> = { en, ru, zh };
export type Language = "en" | "ru" | "zh";
const isLanguage = (value: unknown): value is Language => value === "en" || value === "ru" || value === "zh";

export function language(preference?: unknown, handoff?: unknown, browser?: string): Language {
  if (isLanguage(preference)) return preference;
  if (isLanguage(handoff)) return handoff;
  const base = browser?.split("-")[0].toLowerCase();
  return isLanguage(base) ? base : "en";
}

const preference = "io-app.language";
const doc = (globalThis as { document?: { documentElement?: { lang: string } } }).document;
function choose(): Language {
  if (!doc) return "en";
  const requested = new URLSearchParams(location.search).get("lang");
  try {
    const selected = language(localStorage.getItem(preference), requested ?? localStorage.getItem("io-app.siteLanguage"), navigator.language);
    if (isLanguage(requested)) localStorage.setItem("io-app.siteLanguage", requested);
    return selected;
  } catch { return language(null, requested, navigator.language); }
}
export const lang = choose();
export const locale = lang === "zh" ? "zh-Hans" : lang;
export const guidePath = lang === "en" ? "" : "/" + lang;
if (doc?.documentElement) doc.documentElement.lang = locale;

export function t(message: string, values: Record<string, string | number> = {}): string {
  const catalog = catalogs[lang];
  const format = Object.hasOwn(catalog, message) ? catalog[message] : message;
  return format.replace(/\{(\w+)\}/g, (token, key) => Object.hasOwn(values, key) ? String(values[key]) : token);
}

export function checkAppCatalogs(): void {
  const keys = Object.keys(en).sort();
  const slots = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join(",");
  for (const [code, messages] of Object.entries(catalogs)) {
    if (JSON.stringify(Object.keys(messages).sort()) !== JSON.stringify(keys)) throw new Error("App catalog keys differ in " + code);
    for (const key of keys) {
      if (!messages[key]?.trim() || slots(messages[key]) !== slots(key)) throw new Error("Check " + code + " app translation for " + key);
    }
  }
}
