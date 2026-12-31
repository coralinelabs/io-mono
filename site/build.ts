// Builds the two websites of the deployment this repository carries into site/dist: Io's homepage (served at the
// service's domain) in dist/home with alternate views in dist/scenes (and localized editions under dist/home/<lang>
// and dist/scenes/<lang>), and its operator's own site in dist/org. Plain pages: each one is a fragment in io/pages
// or org/pages, or its own io/<name>/index.html, wrapped here in its site's frame. Relative links let the same
// build serve at a draft path and at the root.
//   deno run --allow-read --allow-write site/build.ts --extension FOLDER [--next] [--draft] [--legal-drafts] [--app URL] [--io URL]
//       [--org URL] [--deployment FILE] [--installer FILE] [--fonts FOLDER]
import { stripTypeScriptTypes } from "node:module";
import { type CardPage, cardPages, cardSvg } from "./cards.ts";
import { homepageFile, type Place, places } from "./places.ts";
import { languagePicker } from "./i18n/picker.ts";
import { appPath, DEFAULT_LOCALE, LOCALES, localePath } from "./i18n/locales.ts";
import { escapeAttrValue as esc, type ExtractedSegment, type LocaleCatalog, processHtml, renderMasked, type TagSpec, validateTranslation } from "./i18n/pipeline.ts";
import { EN_STRINGS, type StringKey } from "./i18n/strings.en.ts";
import { NEXT_VERSION, VERSION } from "../app/ext/manifest.ts";
import { deployment } from "../deploy/deployment.ts";
import { installLine } from "../src/core/setup.ts";

const here = new URL(".", import.meta.url).pathname;
const next = Deno.args.includes("--next");
const flag = (name: string, otherwise: string) => {
  const at = Deno.args.indexOf(`--${name}`);
  return at >= 0 && Deno.args[at + 1] ? Deno.args[at + 1] : otherwise;
};
// An explicit installer selects a local preview, including for Next. Keep it out of the deployment directory.
const installerPath = flag("installer", "");
if (Deno.args.includes("--installer") && (!installerPath || installerPath.startsWith("--"))) throw new Error("--installer takes a file");
const fonts = flag("fonts", `${here}../app/fonts`);
const out = next && !installerPath ? new URL("../deploy/next-cf/dist", import.meta.url).pathname : `${here}dist`;
const draft = next || !!installerPath || Deno.args.includes("--draft"), legalDrafts = draft || Deno.args.includes("--legal-drafts");
// Deployment scripts pass the bare opener path explicitly. It still needs the page's language.
const OPENER = next ? "/open/" : "/app/";
const APP = flag("app", OPENER);
/** The service's domain: what a name's address ends in, where a page writes one. */
const operator = await deployment(flag("deployment", "") || undefined);
const DOMAIN = operator.domain, SITE = next ? `next.${DOMAIN}` : DOMAIN;
const CLIENT = next ? "Io Next" : "Io";

const INSTALLER = await Deno.readFile(installerPath || `${here}../deploy/${next ? "next-cf/.host" : "relay-cf"}/install.sh`).then(
  async (f) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", f))].map((b) => b.toString(16).padStart(2, "0")).join(""),
  () => {
    if (installerPath) throw new Error(`Cannot read installer for preview: ${installerPath}`);
    throw new Error("the installer is not built, and the page for recovering a name names it: sh deploy/relay-cf/build-package.sh" + (next ? " --next" : ""));
  },
);

const EXTENSION = flag("extension", "");
if (!EXTENSION) throw new Error("--extension: the folder of the extension's packages (io-chrome.zip, io-firefox.zip), which the page for adding it names: deploy/site-cf/build.sh builds them");
const PACKAGES = { chrome: "io-chrome.zip", firefox: "io-firefox.zip" };
const sha256 = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))].map((b) => b.toString(16).padStart(2, "0")).join("");
const SUMS = { chromeSha: await sha256(await Deno.readFile(`${EXTENSION}/${PACKAGES.chrome}`)), firefoxSha: await sha256(await Deno.readFile(`${EXTENSION}/${PACKAGES.firefox}`)) };

const read = (path: string) => Deno.readTextFile(`${here}${path}`);

// The recovery page uses the same installer and command as the extension.
const RELAY_HERE = `https://${DOMAIN}/relay`, A_NAME = "@NAME@";
const DOWNLOAD = next ? `https://${SITE}/host` : RELAY_HERE;
const LINES = {
  updateLine: esc(installLine(DOWNLOAD, INSTALLER)),
  recoverLine: esc(installLine(DOWNLOAD, INSTALLER, `IO_RECOVER=${A_NAME} IO_RELAY=${RELAY_HERE}`)).replace(A_NAME, "<b data-name>you</b>"),
};

/** A short mark of a file's content, so a changed stylesheet or script is fetched again. */
async function stamp(path: string): Promise<string> {
  return (await sha256(await Deno.readFile(`${here}${path}`))).slice(0, 10);
}

const hash = async (text: string) => (await sha256(new TextEncoder().encode(text))).slice(0, 10);

// Stamp the combined sheet so changes to shared tokens invalidate both sites.
async function stylesheet(path: string, dest: string): Promise<string> {
  await Deno.mkdir(dest, { recursive: true });
  let sheet = await read("shore.css") + "\n" + await read(path);
  if (path === "io/site.css") {
    const art = "io/shore/contours.svg";
    sheet = sheet.replace("contours.svg", `contours.svg?v=${await stamp(art)}`);
    await Deno.copyFile(here + art, `${dest}/contours.svg`);
  }
  await Deno.writeTextFile(`${dest}/${path.split("/").pop()}`, sheet);
  return await hash(sheet);
}

interface Page {
  name: string; // "index", "cyber"
  title: string;
  description: string;
  body: string;
  flags: Set<string>;
}

/** Loads a target locale's catalog (`site/i18n/<code>.json`) if present. */
async function loadCatalog(code: string): Promise<LocaleCatalog | undefined> {
  if (code === DEFAULT_LOCALE) return undefined;
  try {
    return JSON.parse(await read(`i18n/${code}.json`)) as LocaleCatalog;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
}

function makeTranslator(catalog?: LocaleCatalog) {
  const lookup = (seg: ExtractedSegment): string | undefined => {
    if (!catalog) return undefined;
    const entry = catalog.entries[seg.key];
    if (!entry || entry.stale || entry.hash !== seg.hash) return undefined;
    if (validateTranslation(seg, entry.text)) return undefined;
    return entry.text;
  };
  const str = (key: StringKey, vars?: Record<string, string>): string => {
    const en = EN_STRINGS[key];
    let text: string = en;
    const entry = catalog?.entries[key];
    if (entry && !entry.stale && entry.text && !validateTranslation({ key, en }, entry.text)) {
      text = entry.text;
    }
    if (vars) for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{{${k}}}`, v);
    return text;
  };
  return { lookup, str };
}

/** A page file: a comment of `key: value` lines, then the page's own markup (localized when `lookup` is given). */
async function page(dir: string, file: string, lookup?: (seg: ExtractedSegment) => string | undefined): Promise<Page> {
  const source = file.endsWith("/index.html") ? file : `pages/${file}`;
  const raw = await read(`${dir}/${source}`);
  const text = lookup ? (await processHtml(source, raw, lookup)).html : raw;
  const head = text.match(/^<!--\n([\s\S]*?)\n-->\n/);
  if (!head) throw new Error(`${dir}/${source} has no heading comment`);
  const meta = new Map(head[1].replaceAll("{{domain}}", DOMAIN).replaceAll("{{client}}", CLIENT).split("\n").map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()]));
  return {
    name: file.replace(/(?:\/index)?\.html$/, ""),
    title: meta.get("title") ?? "",
    description: meta.get("description") ?? "",
    flags: new Set((meta.get("flags") ?? "").split(/\s+/).filter(Boolean)),
    body: text.slice(head[0].length),
  };
}

/** Stamps each non-first table cell with its localized column heading for mobile stacked layouts. */
function labelTables(htmlText: string): string {
  return htmlText.replace(/<table\b[^>]*>[\s\S]*?<\/table>/g, (table) => {
    const thead = table.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/);
    if (!thead) return table;
    const headers = [...thead[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)]
      .map((m) => m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
    if (headers.length < 2) return table;
    return table.replace(/<tbody\b[^>]*>[\s\S]*?<\/tbody>/, (tbody) =>
      tbody.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/g, (row) => {
        let col = 0;
        return row.replace(/<(td|th)(\b[^>]*)>/g, (tag, cell, attrs) => {
          const i = col++;
          if (i === 0 || i >= headers.length || /\bdata-label=/.test(attrs)) return tag;
          return `<${cell}${attrs} data-label="${esc(headers[i])}">`;
        });
      }));
  });
}

/** Fills a page's `{{name}}` places: links, and pieces kept in the site's partials folder. */
async function fill(
  dir: string,
  text: string,
  vars: Record<string, string>,
  lookup?: (seg: ExtractedSegment) => string | undefined,
): Promise<string> {
  let outText = text;
  for (const m of text.matchAll(/\{\{> ([\w-]+)\}\}/g)) {
    const partialRaw = await read(`${dir}/partials/${m[1]}.html`);
    const partial = lookup ? (await processHtml(`partials/${m[1]}.html`, partialRaw, lookup)).html : partialRaw;
    outText = outText.replace(m[0], () => partial);
  }
  // Select the channel's install instructions before substituting values. Blocks never nest.
  outText = outText.replace(/\{\{#(next|stable)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, channel, copy) => (channel === "next") === next ? copy : "");
  return labelTables(outText.replace(/\{\{(\w+)\}\}/g, (all, k) => vars[k] ?? all));
}

async function copyDir(from: string, to: string): Promise<void> {
  await Deno.mkdir(to, { recursive: true });
  for await (const f of Deno.readDir(from)) {
    if (f.isDirectory) await copyDir(`${from}/${f.name}`, `${to}/${f.name}`);
    else await Deno.copyFile(`${from}/${f.name}`, `${to}/${f.name}`);
  }
}

const MARK =
  '<svg class="org-mark" viewBox="14 14 72 72" fill="currentColor" aria-hidden="true"><path d="M78.292 29.068A34 34 0 1 0 78.292 70.932A2.879 2.879 0 0 0 73.756 67.388A27.000 27.000 0 1 1 73.756 32.612A2.879 2.879 0 0 0 78.292 29.068Z"/><path d="M67.260 37.687A20 20 0 1 0 67.260 62.313A2.462 2.462 0 0 0 63.381 59.282A14.000 14.000 0 1 1 63.381 40.718A2.462 2.462 0 0 0 67.260 37.687Z"/><circle cx="51.5" cy="50" r="7"/></svg>';
const ICON = (fill: string) =>
  `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' rx='24' fill='%23${fill}'/%3E%3Cpath d='M83.626 25.681A39.5 39.5 0 1 0 83.626 74.319A3.643 3.643 0 0 0 77.885 69.833A31.200 31.200 0 1 1 77.885 30.167A3.643 3.643 0 0 0 83.626 25.681Z' fill='%23fff'/%3E%3Cpath d='M70.230 36.148A22.5 22.5 0 1 0 70.230 63.852A3.312 3.312 0 0 0 65.010 59.774A15.100 15.100 0 1 1 65.010 40.226A3.312 3.312 0 0 0 70.230 36.148Z' fill='%23fff'/%3E%3Ccircle cx='52.5' cy='50' r='7.6' fill='%23ffe6bd'/%3E%3C/svg%3E`;

// Ship Io's committed 1200 × 630 raster beside the vector master.
// Building the site never requires a browser.
async function publishCard(dest: string, page: CardPage, code: string) {
  const key = `${page}-${code}`;
  const png = `io/cards/${key}.png`;
  const path = `img/io-${key}-${await stamp(png)}`;
  await Deno.copyFile(here + png, `${dest}/${path}.png`);
  await Deno.writeTextFile(`${dest}/${path}.svg`, cardSvg(page, code));
  return path + ".png";
}

const ogLocales: Record<string, string> = { en: "en_US", ru: "ru_RU", zh: "zh_CN" };

function preview(p: Pick<Page, "title" | "description">, url: string, image: string, alt: string, code = DEFAULT_LOCALE): string {
  const imgUrl = esc(new URL("/" + image, url).href);
  return `
<link rel="canonical" href="${esc(url)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="coralinelabs">
<meta property="og:locale" content="${ogLocales[code]}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:title" content="${esc(p.title)}">
<meta property="og:description" content="${esc(p.description)}">
<meta property="og:image" content="${imgUrl}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(alt)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(p.title)}">
<meta name="twitter:description" content="${esc(p.description)}">
<meta name="twitter:image" content="${imgUrl}">
<meta name="twitter:image:alt" content="${esc(alt)}">`;
}

async function sitemap(dest: string, urls: Set<string>) {
  const entries = [...urls].sort().map((url) => `  <url><loc>${esc(url)}</loc></url>`);
  await Deno.writeTextFile(`${dest}/sitemap.xml`, `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.join("\n")}
</urlset>
`);
}

function head(
  p: Page,
  assetRoot: string,
  css: string,
  cssStamp: string,
  icon: string,
  extra = "",
  lang = DEFAULT_LOCALE,
  themeColor?: string,
): string {
  const subset = lang === "ru" ? "-cyrillic" : "";
  const theme = themeColor
    ? `<meta name="theme-color" content="${themeColor}">`
    : `<meta name="theme-color" media="(prefers-color-scheme: light)" content="#faf9f5">
<meta name="theme-color" content="#0b1425">`;
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(p.title)}</title>
<meta name="description" content="${esc(p.description)}">
${draft || p.flags.has("noindex") ? '<meta name="robots" content="noindex">\n' : ""}<meta name="referrer" content="no-referrer">
${theme}
<link rel="icon" href="${icon}">
<link rel="apple-touch-icon" sizes="180x180" href="${assetRoot}apple-touch-icon.png">
<link rel="preload" href="${assetRoot}fonts/inter${subset}.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="${assetRoot}fonts/serif${subset}.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${assetRoot}${css}?v=${cssStamp}">${extra}
</head>`;
}

const SCANS_LINK = '<a href="https://polyhaven.com/">Poly Haven</a>';
const PLANTS_LINK = '<a href="https://www.blendkit.com/asset-gallery-detail/c7b6fdeb-38a3-4b3c-8373-5e1062d8b5ea/">EB Adventure Photoscans</a>';

function localizedCredits(place: Place, assetRoot: string, str: (k: StringKey, vars?: Record<string, string>) => string): string {
  const mapTags: Record<string, TagSpec> = {
    "1": { kind: "pair", open: `<a download href="${assetRoot}places/${"map" in place ? place.map : ""}">`, close: "</a>" },
    "2": { kind: "pair", open: '<a href="https://www.openstreetmap.org/copyright">', close: "</a>" },
    "3": { kind: "pair", open: '<a href="https://opendatacommons.org/licenses/odbl/1-0/">', close: "</a>" },
  };
  const mapLine = renderMasked(str("places.mapCredit"), mapTags);
  if (place.slug === "mont-saint-michel") {
    const licTags: Record<string, TagSpec> = {
      "1": { kind: "pair", open: '<a href="https://www.etalab.gouv.fr/licence-ouverte-open-licence/">', close: "</a>" },
    };
    const lines = [
      esc(str("places.mont-saint-michel.credit.0")),
      esc(str("places.mont-saint-michel.credit.1")).replaceAll("{{scans}}", SCANS_LINK).replaceAll("{{plants}}", PLANTS_LINK),
      renderMasked(str("places.mont-saint-michel.credit.2"), licTags),
      mapLine,
    ];
    return lines.map((line) => `  <p>${line}</p>`).join("\n");
  }
  if (place.slug === "landwasser") {
    const lines = [
      esc(str("places.landwasser.credit.0")),
      esc(str("places.landwasser.credit.1")).replaceAll("{{scans}}", SCANS_LINK).replaceAll("{{plants}}", PLANTS_LINK),
      mapLine,
    ];
    return lines.map((line) => `  <p>${line}</p>`).join("\n");
  }
  return "";
}

const withSlash = (value: string) => value.endsWith("/") ? value : value + "/";

// ---- Io's homepage, and what stands behind it ----
async function io(): Promise<void> {
  const dir = "io", dest = `${out}/home`, org = withSlash(flag("org", (!draft || next) && operator.org ? `https://${operator.org}/` : "../org/"));
  const css = await stylesheet("io/site.css", dest), js = await stamp("io/site.js");
  let coastStyle = await read("io/home.css") + "\n" + await read("io/showcase.css") + "\n" + await read("io/story.css");
  const clock = `./ambience.js?v=${await stamp("io/ambience.js")}`;
  let film = (await read("io/film.js")).replace("./ambience.js", clock);
  const coastAssets: string[] = [];
  for (const hour of ["day", "night"]) {
    for (const ext of [".webp", ".webm", ".mp4", "-phone.webp", "-phone.webm", "-phone.mp4"]) {
      const file = `img/golden-gate-${hour}${ext}`;
      const url = `${file}?v=${await stamp("io/" + file)}`;
      coastAssets.push(file);
      if (ext.endsWith(".webp")) coastStyle = coastStyle.replaceAll(file, url);
      else film = film.replaceAll(file, url);
    }
  }
  const homeStyleHash = await hash(coastStyle);
  // Ship the same sensitive-text guard as the app, before enabling the public composer.
  const homeJs = [
    await read("../app/src/sensitive.js"),
    await read("io/home.js"),
    stripTypeScriptTypes(await read("io/showcase.ts")),
    stripTypeScriptTypes(await read("io/story.ts")),
  ].join("\n;\n");
  const homeJsHash = await hash(homeJs);
  const filmJsHash = await hash(film);

  const players = (await read("io/partials/players.html")).trimEnd();
  const crossingRaw = (await read("io/partials/crossing.html")).trimEnd();
  let views = await read("io/places.css");
  await Deno.mkdir(dest, { recursive: true });
  await Deno.mkdir(`${out}/scenes`, { recursive: true });
  await Deno.mkdir(`${dest}/places`, { recursive: true });
  await Deno.mkdir(`${dest}/img`, { recursive: true });
  const prints: Record<string, string> = {};
  for (const [key, file] of Object.entries({ tide: "low-tide-day", moon: "low-tide-moon", guide: "between-tides", map: "heron-island" })) {
    const original = `io/shore/${file}.webp`;
    prints[key] = `img/${file}-${await stamp(original)}.webp`;
    await Deno.copyFile(here + original, `${dest}/${prints[key]}`);
  }
  const sceneHashes = new Map<string, string>();
  for (const place of places) {
    if (place.slug === "crossing") continue;
    const { slug, map } = place;
    await Deno.copyFile(`${here}io/places/${map}`, `${dest}/places/${map}`);
    let scene = (await read(`io/${slug}.js`)).replace("./ambience.js", clock);
    for (const file of new Set(scene.match(/img\/[a-z0-9-]+\.webp/g))) {
      coastAssets.push(file);
      scene = scene.replaceAll(file, `${file}?v=${await stamp("io/" + file)}`);
    }
    await Deno.writeTextFile(`${dest}/${slug}.js`, scene);
    sceneHashes.set(slug, await hash(scene));
    const selector = `.opening[data-view="${slug}"]`;
    for (const phone of [false, true]) {
      const pair: string[] = [];
      for (const hour of ["day", "night"]) {
        const file = `img/${slug}-${hour}${phone ? "-phone" : ""}.webp`;
        coastAssets.push(file);
        pair.push(`--${hour}:url("${file}?v=${await stamp("io/" + file)}")`);
      }
      const rule = `${selector}{${pair.join(";")}}`;
      views += (phone ? `@media(max-aspect-ratio:2/3){${rule}}` : rule) + "\n";
    }
  }
  const placeStyleHash = await hash(views);

  async function poster(slug: string, light: string, assetRoot: string) {
    const file = `img/${slug}-${light}.webp`;
    return `${assetRoot}${file}?v=${await stamp("io/" + file)}`;
  }

  // Load each inner page’s interactive tools only on that page.
  const features = new Map<string, { style: string; script: string }>();
  const sections = ["docs", "showcase", "compare"];
  for (const name of ["teams", "download", ...sections]) {
    const source = sections.includes(name) ? `io/${name}/${name}` : `io/${name}`;
    await Deno.copyFile(here + `${source}.css`, `${dest}/${name}.css`);
    let script = sections.includes(name) ? stripTypeScriptTypes(await read(`${source}.ts`)) : await read(`${source}.js`);
    if (name === "teams") {
      const model = stripTypeScriptTypes(await read("io/economics.ts"));
      await Deno.writeTextFile(`${dest}/economics.js`, model);
      const explorer = stripTypeScriptTypes(await read("io/explorer.ts"));
      script += "\n" + explorer.replace("./economics.ts", `./economics.js?v=${await hash(model)}`);
    }
    await Deno.writeTextFile(`${dest}/${name}.js`, script);
    features.set(name, { style: await stamp(`${source}.css`), script: await hash(script) });
  }

  const files = ["teams.html", ...sections.map((name) => `${name}/index.html`), "open-source.html", "download.html", "cyber.html", "privacy.html", "terms.html", "recover.html", "extension.html", "app.html", "404.html"];
  const pages: { file: string; place?: Place }[] = files.map((file) => ({ file }));
  for (const place of places) pages.push({ file: "index.html", place });

  const urls = new Set<string>();
  for (const loc of LOCALES) {
    const isDefault = loc.code === DEFAULT_LOCALE;
    const catalog = await loadCatalog(loc.code);
    const { lookup, str } = makeTranslator(catalog);

    const images = new Map<string, string>();
    for (const page of cardPages) images.set(page, await publishCard(dest, page, loc.code));
    const cover = images.get("index")!;
    if (isDefault) {
      // Keep the archive script-free and retain its original noindex policy.
      const archive = await read("io/old/index.html");
      const title = archive.match(/<title>(.+)<\/title>/)![1];
      const description = "An archived view of Io’s start screen, projects and chats from October 18, 2026.";
      const social = preview({ title, description }, `https://${SITE}/old/`, cover, str("chrome.ogAlt"));
      await Deno.mkdir(`${dest}/old`, { recursive: true });
      await Deno.copyFile(here + "io/old/old.css", `${dest}/old/old.css`);
      await Deno.writeTextFile(`${dest}/old/index.html`, archive.replace("</head>", () => `<meta name="description" content="${esc(description)}">${social}\n</head>`));
    }

    // Emit external static JS dictionary for non-English locales (zero inline scripts -> strict CSP)
    let dictTag = "";
    if (!isDefault) {
      const clientDict: Record<string, string> = {};
      for (const key of Object.keys(EN_STRINGS) as StringKey[]) {
        if (!key.startsWith("site.") && !key.startsWith("home.")) continue;
        const val = str(key);
        if (val !== EN_STRINGS[key]) clientDict[key] = val;
      }
      const dictJs = `globalThis.__IO_I18N__=${JSON.stringify(clientDict)};\n`;
      await Deno.mkdir(`${dest}/i18n`, { recursive: true });
      await Deno.writeTextFile(`${dest}/i18n/${loc.code}.js`, dictJs);
      const dictHash = await hash(dictJs);
      dictTag = `i18n/${loc.code}.js?v=${dictHash}`;
    }

    const crossingLocalized = isDefault ? crossingRaw : (await processHtml("partials/crossing.html", crossingRaw, lookup)).html;
    const localeDest = isDefault ? dest : `${dest}/${loc.code}`;
    await Deno.mkdir(localeDest, { recursive: true });
    if (!isDefault) await Deno.mkdir(`${out}/scenes/${loc.code}`, { recursive: true });

    for (const { file, place } of pages) {
      const p = await page(dir, file, isDefault ? undefined : lookup);
      const home = p.name === "index", lost = p.name === "404";
      // `root`: locale-relative root for internal page links (e.g. `./`, `../`, `/ru/`).
      // `assetRoot`: shared English-root path for static assets (CSS, JS, fonts, images, extension ZIPs).
      const opener = p.name === "app";
      const root = lost || opener ? `${loc.prefix}/` : home ? "./" : "../";
      const assetRoot = lost ? "/" : isDefault ? (home ? "./" : "../") : (home ? "../" : "../../");
      const orgHref = /^(https?:)?\/\//.test(org) || org.startsWith("/") ? org : lost ? org : `${assetRoot}${org}`;
      const zipRoot = isDefault && p.name === "extension" ? "" : `${assetRoot}extension/`;
      const downloadRoot = p.name === "extension" ? "" : `${root}extension/`;
      const vars = {
        root,
        downloadRoot,
        zipRoot,
        setupLink: esc(`https://${SITE}${loc.prefix}/extension/`),
        mark: MARK,
        version: VERSION,
        client: CLIENT,
        buildVersion: next ? NEXT_VERSION : VERSION,
        zipPrefix: next ? "io-next" : "io",
        app: esc(APP === OPENER ? appPath(loc.code, next) : APP),
        org: esc(orgHref),
        domain: DOMAIN,
        installer: INSTALLER,
        ...LINES,
        ...SUMS,
        ...Object.fromEntries(Object.entries(prints).map(([key, file]) => [key, assetRoot + file])),
        draft: legalDrafts ? `<p class="draft">${esc(str("chrome.draft"))}</p>` : "",
      };
      const landscape = place && place.slug !== "crossing" ? place : undefined;
      const localizedPlaceName = place ? str(`places.${place.slug}.name` as StringKey) : "";
      const viewName = place
        ? (landscape ? localizedPlaceName : str("places.crossing.viewName"))
        : "";
      const view: Record<string, string> = place ? {
        view: place.slug,
        sceneName: esc(localizedPlaceName),
        motionLabel: esc(str("home.scene.motion")),
        viewName: esc(viewName),
        studyTitle: esc(localizedPlaceName).replace("Mont-Saint-Michel", "Mont-<br>Saint-Michel"),
        paletteDay: await poster(landscape?.slug ?? "golden-gate", "day", assetRoot),
        paletteNight: await poster(landscape?.slug ?? "golden-gate", "night", assetRoot),
        paletteDayPhone: await poster(landscape?.slug ?? "golden-gate", "day-phone", assetRoot),
        paletteNightPhone: await poster(landscape?.slug ?? "golden-gate", "night-phone", assetRoot),
        players: landscape ? "" : players,
        creditType: landscape ? "scene" : "film",
        closeCredits: esc(str(landscape ? "chrome.closeCredits.scene" : "chrome.closeCredits.film")),
        viewCredits: landscape ? localizedCredits(landscape, assetRoot, str) : crossingLocalized,
      } : {};

      const canonicalPath = home ? "/" : lost ? "/404.html" : opener ? OPENER : `/${p.name}/`;
      const alternates = lost ? "" : "\n" + [
        ...LOCALES.map((other) => `<link rel="alternate" hreflang="${other.lang ?? other.code}" href="https://${SITE}${opener ? appPath(other.code, next) : localePath(other.code, canonicalPath)}">`),
        `<link rel="alternate" hreflang="x-default" href="https://${SITE}${canonicalPath}">`,
      ].join("\n");

      const langLinks = languagePicker(LOCALES, loc, str("chrome.nav.language"), (other) => {
        if (opener) return appPath(other.code, next);
        const prefix = other.code === DEFAULT_LOCALE ? "" : `${other.code}/`;
        const suffix = home || lost ? "" : `${p.name}/`;
        return `${assetRoot}${prefix}${suffix}`;
      });

      const url = `https://${SITE}${opener ? appPath(loc.code, next) : localePath(loc.code, canonicalPath)}`;
      // Draft previews also emit the production route inventory for inspection.
      // Daily scene files share their locale's single public homepage.
      if (!p.flags.has("noindex")) urls.add(url);
      const image = images.get(p.name) ?? cover;
      const social = preview(p, url, image, image === cover ? str("chrome.ogAlt") : p.title, loc.code);
      const feature = features.get(p.name);
      const featureStyle = feature ? `<link rel="stylesheet" href="${assetRoot}${p.name}.css?v=${feature.style}">` : "";
      const featureScript = feature ? `<script type="module" src="${assetRoot}${p.name}.js?v=${feature.script}" defer></script>` : "";
      const homeStyle = `<link rel="stylesheet" href="${assetRoot}home.css?v=${homeStyleHash}">`;
      const placeStyle = `<link rel="stylesheet" href="${assetRoot}places.css?v=${placeStyleHash}">`;
      const homeScript = `<script src="${assetRoot}home.js?v=${homeJsHash}" defer></script>`;
      const sceneScript = landscape ? `<script type="module" src="${assetRoot}${landscape.slug}.js?v=${sceneHashes.get(landscape.slug)}"></script>` : `<script type="module" src="${assetRoot}film.js?v=${filmJsHash}"></script>`;
      const i18nScript = dictTag ? `<script src="${assetRoot}${dictTag}" defer></script>\n` : "";

      const html = `${
        head(
          p,
          assetRoot,
          "site.css",
          css,
          ICON("3c5a94"),
          alternates + featureStyle + (home ? homeStyle + (landscape ? placeStyle : "") : "") + social,
          loc.lang ?? loc.code,
        )
      }
<body class="${home ? "home" : "inner"}">
<div class="page">
<a class="skip" href="#main">${esc(str("chrome.skip"))}</a>
<header class="top wrap">
  <a class="brand" href="${root}" aria-label="${esc(str("chrome.brandAria", { client: CLIENT }))}">${MARK}<span>${CLIENT}</span></a>
  <nav class="top-nav" aria-label="${esc(str("chrome.navAria"))}">
    <a class="nav-teams" href="${root}teams/"${p.name === "teams" ? ' aria-current="page"' : ""}>${esc(str("chrome.nav.teams"))}</a>
    <a href="${root}docs/"${p.name === "docs" ? ' aria-current="page"' : ""}>${esc(str("chrome.nav.docs"))}</a>
    <a href="${root}showcase/"${p.name === "showcase" ? ' aria-current="page"' : ""}>${esc(str("chrome.nav.showcase"))}</a>
    <a class="nav-source" href="${root}open-source/"${p.name === "open-source" ? ' aria-current="page"' : ""}>${esc(str("chrome.nav.openSource"))}</a>
    <a class="nav-cyber" href="${root}cyber/"${p.name === "cyber" ? ' aria-current="page"' : ""}>${esc(str("chrome.nav.cyber"))}</a>
    ${langLinks}
    ${home || p.name === "download" ? "" : `<a class="nav-download" href="${root}download/">${esc(str("chrome.footer.download", { client: CLIENT }))}</a>`}
  </nav>
</header>
<main id="main" tabindex="-1">
${await fill(dir, p.body, { ...vars, ...view }, isDefault ? undefined : lookup)}
</main>
<footer class="foot wrap">
  <span>© 2026 <a href="${esc(orgHref)}">coralinelabs</a></span>
  <nav aria-label="${esc(str(home ? "chrome.footerAria.home" : "chrome.footerAria.inner"))}">
    <a href="${root}teams/">${esc(str("chrome.nav.teams"))}</a>
    <a href="${root}docs/">${esc(str("chrome.nav.docs"))}</a>
    <a href="${root}showcase/">${esc(str("chrome.nav.showcase"))}</a>
    <a href="${root}compare/"${p.name === "compare" ? ' aria-current="page"' : ""}>${esc(str("chrome.nav.compare"))}</a>
    <a class="nav-cyber" href="${root}cyber/">${esc(str("chrome.nav.cyber"))}</a>
    <a class="nav-source" href="${root}open-source/">${esc(str("chrome.nav.openSource"))}</a>
    <a href="${root}privacy/">${esc(str("chrome.footer.privacy"))}</a>
    <a href="${root}terms/">${esc(str("chrome.footer.terms"))}</a>
    <a href="${root}recover/">${esc(str("chrome.footer.recover"))}</a>
    ${home ? "" : `<a href="${root}download/">${esc(str("chrome.footer.download", { client: CLIENT }))}</a>`}${
        home ? `\n    <button type="button" popovertarget="film-credits">${esc(str(landscape ? "chrome.footer.sceneCredits" : "chrome.footer.filmCredits"))}</button>` : ""
      }
  </nav>
</footer>
</div>
${i18nScript}<script src="${assetRoot}site.js?v=${js}" defer></script>
${home ? homeScript + sceneScript : featureScript}
</body>
</html>
`;
      const to = home || lost ? localeDest : `${localeDest}/${p.name}`;
      await Deno.mkdir(to, { recursive: true });
      const target = place ? out + homepageFile(place, loc.code) : lost ? `${to}/404.html` : `${to}/index.html`;
      await Deno.writeTextFile(target, html);
    }
  }

  await Deno.writeTextFile(`${dest}/places.css`, views);
  await Deno.writeTextFile(`${dest}/home.css`, coastStyle);
  await Deno.writeTextFile(`${dest}/film.js`, film);
  await Deno.writeTextFile(`${dest}/home.js`, homeJs);
  for (const f of ["site.js", "ambience.js"]) await Deno.copyFile(`${here}io/${f}`, `${dest}/${f}`);
  await sitemap(dest, urls);
  for (const pkg of Object.values(PACKAGES)) await Deno.copyFile(`${EXTENSION}/${pkg}`, `${dest}/extension/${pkg}`);
  await Deno.writeTextFile(`${dest}/favicon.svg`, decodeURIComponent(ICON("3c5a94").slice("data:image/svg+xml,".length)));
  await Deno.copyFile(`${here}io/favicon.ico`, `${dest}/favicon.ico`);
  await Deno.copyFile(`${here}io/apple-touch-icon.png`, `${dest}/apple-touch-icon.png`);
  const robots = (await read("io/agents.txt")).replaceAll("{{domain}}", DOMAIN) + `\nSitemap: https://${SITE}/sitemap.xml\n`;
  await Deno.writeTextFile(`${dest}/agents.txt`, robots);
  await Deno.writeTextFile(`${dest}/robots.txt`, robots);
  await copyDir(fonts, `${dest}/fonts`);
  await copyDir(`${here}io/fonts`, `${dest}/fonts`);
  for (const view of ["hero", "io-window"]) {
    for (const mode of ["light", "dark"]) {
      const file = `img/old-${view}-${mode}.webp`;
      await Deno.copyFile(`${here}io/${file}`, `${dest}/${file}`);
    }
  }
  for (const file of coastAssets) await Deno.copyFile(`${here}io/${file}`, `${dest}/${file}`);
}

// ---- the operator's own site: the lab ----
async function org(): Promise<void> {
  const dir = "org", dest = `${out}/org`, ioHref = esc(withSlash(flag("io", !draft ? `https://${DOMAIN}/` : "../home/")));
  const css = await stylesheet("org/org.css", dest);
  await Deno.copyFile(here + "org/org.js", dest + "/org.js");
  const p = await page(dir, "index.html");
  const url = `https://${operator.org ?? DOMAIN}/`;
  await Deno.mkdir(`${dest}/img`, { recursive: true });
  const image = `img/lab-${await stamp("org/lab.png")}.png`;
  await Deno.copyFile(here + "org/lab.png", dest + "/" + image);
  const alt = "Five principles orbit a star above the water beside the coralinelabs mission statement.";
  const profiles = ["https://github.com/coralinelabs", "https://huggingface.co/coralinelabs"];
  // JSON-LD is data. Escape markup delimiters without introducing HTML entities into the JSON.
  const organization = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "ResearchOrganization",
    name: "coralinelabs",
    url,
    description: p.description,
    image: new URL(image, url).href,
    sameAs: profiles,
  }).replaceAll("<", "\\u003c");
  const social = `${preview(p, url, image, alt)}
<script type="application/ld+json">${organization}</script>`;
  await Deno.writeTextFile(`${dest}/favicon.svg`, decodeURIComponent(ICON("122440").slice("data:image/svg+xml,".length)));
  await Deno.copyFile(`${here}org/favicon.ico`, `${dest}/favicon.ico`);
  await Deno.copyFile(`${here}org/apple-touch-icon.png`, `${dest}/apple-touch-icon.png`);
  const html = `${head(p, "./", "org.css", css, ICON("122440"), social, DEFAULT_LOCALE, "#091427")}
<body>
<div class="page">
<a class="skip" href="#main">Skip to content</a>
<header class="top wrap glass">
  <a class="brand" href="./" aria-label="coralinelabs, home">${MARK}<span>coralinelabs</span></a>
  <nav class="top-nav" aria-label="Main">
    <div id="sections">
      <a href="#work">Work</a>
      <a href="#principles">Principles</a>
      <a href="#research">Research</a>
    </div>
    <a class="visit" href="${ioHref}">Io<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13 13 3M4 3h9v9"/></svg></a>
    <button id="theme" type="button" aria-label="Daylight" aria-pressed="false" hidden>
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11 1.5 1.5M5 19l1.5-1.5m11-11L19 5"/></svg>
      <span>Daylight</span>
    </button>
    <button id="menu" type="button" aria-expanded="false" aria-controls="sections" aria-label="Sections" hidden>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h16M4 16h16"/></svg>
    </button>
  </nav>
</header>
<main id="main" tabindex="-1">
${await fill(dir, p.body, { io: ioHref, app: esc(APP), mark: MARK, domain: DOMAIN })}
</main>
<footer class="foot wrap">
  <span>${MARK} © 2026 coralinelabs</span>
  <nav aria-label="Elsewhere">
    <a href="${profiles[0]}" rel="noopener">GitHub</a>
    <a href="${profiles[1]}" rel="noopener">Hugging Face</a>
    <a href="${ioHref}">Io <span aria-hidden="true">↗</span></a>
  </nav>
</footer>
</div>
<script src="./org.js?v=${await stamp("org/org.js")}" defer></script>
</body>
</html>
`;
  await sitemap(dest, new Set([url]));
  await Deno.writeTextFile(`${dest}/robots.txt`, `Sitemap: ${url}sitemap.xml\n`);
  await Deno.writeTextFile(`${dest}/index.html`, html);
  await copyDir(fonts, `${dest}/fonts`);
}

await Deno.remove(out, { recursive: true }).catch(() => {});
await io();
if (!next) await org();
console.log(installerPath ? `site/dist: local preview (${SITE})` : next ? `deploy/next-cf/dist: preview (${SITE})` : `site/dist: home (${DOMAIN}) and org${draft ? ", as drafts" : ""}`);
