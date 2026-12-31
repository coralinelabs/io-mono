// The English homepage SVG is also the master illustration. The build emits
// all the vector editions. PNG rendering is an offline authoring step only.
import { readFileSync } from "node:fs";

export const cardPages = ["index", "teams", "download"] as const;
export type CardPage = typeof cardPages[number];

// Character counts mark phrase breaks in the translated headings. The
// download title fits on one line and has a fixed browser caption below.
const layouts: Record<string, Record<CardPage, { split: number; size: number }>> = {
  en: { index: { split: 8, size: 86 }, teams: { split: 11, size: 86 }, download: { split: 0, size: 76 } },
  ru: { index: { split: 10, size: 76 }, teams: { split: 8, size: 65 }, download: { split: 0, size: 76 } },
  zh: { index: { split: 4, size: 68 }, teams: { split: 6, size: 68 }, download: { split: 0, size: 76 } },
};
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function cardSvg(page: CardPage, locale: string): string {
  const { split, size } = layouts[locale][page];
  const master = readFileSync(new URL("./io/cards/home-en.svg", import.meta.url), "utf8");
  const en = locale === "en";
  const zh = locale === "zh";
  const catalog = JSON.parse(readFileSync(new URL(`./i18n/${locale}.json`, import.meta.url), "utf8"));
  const key = `pages/${page}.html:` + (page === "index" ? "h1#intro.0" : "h1.0");
  const heading: string = (en ? catalog.segments[key].en : catalog.entries[key].text).replace("{{client}}", "Io");
  const lines = page === "download"
    ? [heading, "Firefox · Chrome"]
    : [heading.slice(0, split).trim(), heading.slice(split).trim()];
  return master.replace('lang="en"', `lang="${locale}"`)
    .replace(
      /<title id="title">.*?<\/title>/,
      () => `<title id="title">Io · ${escape(lines.join(zh ? "" : " "))}</title>`,
    )
    .replace('font-size="86"', `font-size="${size}"`)
    .replace('y="304">An agent', () => `y="304">${escape(lines[0])}`)
    .replace(
      'y="397">of your own.',
      () =>
        (page === "download" ? 'y="385" font-size="46" letter-spacing="-1" fill="#b1ceff">' : 'y="397">') +
        escape(lines[1]),
    );
}
