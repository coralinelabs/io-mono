// Single locale registry shared by site/build.ts, site/i18n/sync.ts, and Cloudflare Workers.
// Add a new language by adding one entry to LOCALES and running `deno task i18n:sync`.
export interface LocaleSpec {
  readonly code: string;
  /** Optional BCP 47 tag when the written language is more specific than the URL code. */
  readonly lang?: string;
  readonly label: string;
  readonly name: string;
  readonly prefix: string;
  readonly dir?: "ltr" | "rtl";
}

export const DEFAULT_LOCALE = "en";

export const LOCALES: readonly LocaleSpec[] = [
  { code: "en", label: "EN", name: "English", prefix: "" },
  { code: "ru", label: "RU", name: "Русский", prefix: "/ru" },
  { code: "zh", lang: "zh-Hans", label: "ZH", name: "中文", prefix: "/zh" },
] as const;

export const TARGET_LOCALES: readonly LocaleSpec[] = LOCALES.filter((l) => l.code !== DEFAULT_LOCALE);

export function localeByCode(code: string): LocaleSpec | undefined {
  return LOCALES.find((l) => l.code === code);
}

/** The extension matches the path exactly. Only the website's install fallback needs the locale. */
export function appPath(code: string, next: boolean): string {
  const path = next ? "/open/" : "/app/";
  const locale = localeByCode(code);
  return locale?.prefix ? `${path}?lang=${locale.code}` : path;
}

/** Converts an English root-relative path (e.g. "/", "/cyber/") to the target locale path. */
export function localePath(code: string, enPath: string): string {
  const loc = localeByCode(code);
  const clean = enPath.startsWith("/") ? enPath : `/${enPath}`;
  if (!loc || !loc.prefix) return clean;
  return clean === "/" ? `${loc.prefix}/` : `${loc.prefix}${clean}`;
}

/** Parses a public request pathname into its locale and canonical English path. */
export function localeFromPath(path: string): { locale: LocaleSpec; rest: string } {
  for (const loc of TARGET_LOCALES) {
    if (path === loc.prefix) return { locale: loc, rest: "/" };
    if (path.startsWith(`${loc.prefix}/`)) return { locale: loc, rest: path.slice(loc.prefix.length) };
  }
  return { locale: LOCALES[0], rest: path };
}
