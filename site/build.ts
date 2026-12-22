// Builds the two websites of the deployment this repository carries into site/dist: Io's homepage (served at the
// service's domain) in dist/home with alternate views in dist/scenes, and its operator's own site in dist/org. These pages and their frames are that
// operator's own words, and name it; what is an address in them (the domain a name's address ends in, wherever a
// page writes one) is the deployment's, read from its file (deploy/deployment.ts) and put in where a page says
// {{domain}}. Plain pages: each one is a fragment in io/pages or org/pages, wrapped here in its site's frame. Every
// link inside a site is relative, so the same build serves at a draft path and at the root.
//   deno run --allow-read --allow-write site/build.ts --extension FOLDER [--next] [--draft] [--legal-drafts] [--app URL] [--io URL]
//       [--org URL] [--deployment FILE]
//   --extension  where the extension's two packages are (io-chrome.zip, io-firefox.zip: app/build.ts --extension, and
//            with --firefox, built for the same deployment; deploy/site-cf/build.sh makes them): until the extension
//            is in the browsers' stores, they are served beside the page that says how to add them by hand
//   --next   isolate the preview's site, downloads, installer and /open/ launcher. Workspace addresses stay on the same relay.
//   --draft  the pages ask not to be indexed, and the legal pages say they are drafts
//   --legal-drafts  only the second of those: the pages are public, the legal ones still say they are drafts
//   --app    Io's own address, which the extension answers (default /app/): its page there is for a browser without it
//   --io     Io's homepage, as the lab's site links to it (default ../home/)
//   --org    the lab's site, as Io's homepage links to it (default ../org/)
//   --deployment  another deployment's file than the one this repository carries
import { homepageFile, mapCredit, type Place, places } from "./places.ts";
import { NEXT_VERSION, VERSION } from "../app/ext/manifest.ts";
import { deployment } from "../deploy/deployment.ts";
import { installLine } from "../src/core/setup.ts";

const here = new URL(".", import.meta.url).pathname;
const next = Deno.args.includes("--next");
const out = next ? new URL("../deploy/next-cf/dist", import.meta.url).pathname : `${here}dist`;
const flag = (name: string, otherwise: string) => {
  const at = Deno.args.indexOf(`--${name}`);
  return at >= 0 && Deno.args[at + 1] ? Deno.args[at + 1] : otherwise;
};
const draft = next || Deno.args.includes("--draft"), legalDrafts = draft || Deno.args.includes("--legal-drafts");
const APP = flag("app", next ? "/open/" : "/app/");
/** The service's domain: what a name's address ends in, where a page writes one. */
const operator = await deployment(flag("deployment", "") || undefined);
const DOMAIN = operator.domain, SITE = next ? `next.${DOMAIN}` : DOMAIN;
const CLIENT = next ? "Io Next" : "Io";

/**
 * The installer these pages vouch for, as the app does (app/build.ts): the SHA-256 of install.sh as it is now, which
 * the page for recovering a name writes into the line it gives ({{installer}}). The installer is built first
 * (deploy/relay-cf/build-package.sh).
 */
const INSTALLER = await Deno.readFile(`${here}../deploy/${next ? "next-cf/.host" : "relay-cf"}/install.sh`).then(
  async (f) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", f))].map((b) => b.toString(16).padStart(2, "0")).join(""),
  () => {
    throw new Error("the installer is not built, and the page for recovering a name names it: sh deploy/relay-cf/build-package.sh" + (next ? " --next" : ""));
  },
);

/**
 * The extension's two packages, which the page for adding it by hand offers and names the checksums of (served at
 * /extension/ beside it). Built for the same deployment as these pages, before them.
 */
const EXTENSION = flag("extension", "");
if (!EXTENSION) throw new Error("--extension: the folder of the extension's packages (io-chrome.zip, io-firefox.zip), which the page for adding it names: deploy/site-cf/build.sh builds them");
const PACKAGES = { chrome: "io-chrome.zip", firefox: "io-firefox.zip" };
const sha256 = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))].map((b) => b.toString(16).padStart(2, "0")).join("");
const SUMS = { chromeSha: await sha256(await Deno.readFile(`${EXTENSION}/${PACKAGES.chrome}`)), firefoxSha: await sha256(await Deno.readFile(`${EXTENSION}/${PACKAGES.firefox}`)) };

const read = (path: string) => Deno.readTextFile(`${here}${path}`);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

// The recovery page uses the same installer and command as the extension.
const RELAY_HERE = `https://${DOMAIN}/relay`, A_NAME = "@NAME@";
const DOWNLOAD = next ? `https://${SITE}/host` : RELAY_HERE;
const LINES = {
  updateLine: esc(installLine(DOWNLOAD, INSTALLER)),
  recoverLine: esc(installLine(DOWNLOAD, INSTALLER, `IO_RECOVER=${A_NAME} IO_RELAY=${RELAY_HERE}`)).replace(A_NAME, "<b data-name>you</b>"),
};

/** A short mark of a file's content, so a changed stylesheet or script is fetched again. */
async function stamp(path: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", await Deno.readFile(`${here}${path}`));
  return [...new Uint8Array(hash).slice(0, 5)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface Page {
  name: string; // "index", "cyber"
  title: string;
  description: string;
  body: string;
  flags: Set<string>;
}

/** A page file: a comment of `key: value` lines, then the page's own markup. */
async function page(dir: string, file: string): Promise<Page> {
  const text = await read(`${dir}/pages/${file}`), head = text.match(/^<!--\n([\s\S]*?)\n-->\n/);
  if (!head) throw new Error(`${dir}/pages/${file} has no heading comment`);
  // (a heading may write an address too)
  const meta = new Map(head[1].replaceAll("{{domain}}", DOMAIN).split("\n").map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()]));
  return {
    name: file.replace(/\.html$/, ""),
    title: (meta.get("title") ?? "").replaceAll("{{client}}", CLIENT),
    description: meta.get("description") ?? "",
    flags: new Set((meta.get("flags") ?? "").split(/\s+/).filter(Boolean)),
    body: text.slice(head[0].length),
  };
}

/** Fills a page's `{{name}}` places: links, and pieces kept in the site's partials folder. */
async function fill(dir: string, text: string, vars: Record<string, string>): Promise<string> {
  let outText = text;
  for (const m of text.matchAll(/\{\{> ([\w-]+)\}\}/g)) outText = outText.replace(m[0], await read(`${dir}/partials/${m[1]}.html`));
  // Select the channel's install instructions before substituting values. Blocks never nest.
  outText = outText.replace(/\{\{#(next|stable)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, channel, copy) => (channel === "next") === next ? copy : "");
  return outText.replace(/\{\{(\w+)\}\}/g, (all, k) => vars[k] ?? all);
}

async function copyDir(from: string, to: string): Promise<void> {
  await Deno.mkdir(to, { recursive: true });
  for await (const f of Deno.readDir(from)) {
    if (f.isDirectory) await copyDir(`${from}/${f.name}`, `${to}/${f.name}`);
    else await Deno.copyFile(`${from}/${f.name}`, `${to}/${f.name}`);
  }
}

const MARK =
  '<svg class="org-mark" viewBox="2.6 2.6 18.8 18.8" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><path d="M18.8 7.6A7.6 7.6 0 1 0 18.8 16.4"/><path d="M15.6 9.3A4.1 4.1 0 1 0 15.6 14.7"/><path d="M13 11.3a1 1 0 1 0 0 1.4"/></svg>';
const ICON = (fill: string) =>
  `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23${fill}'/%3E%3Cg fill='none' stroke='%23fff' stroke-width='2.6' stroke-linecap='round' transform='translate(1.6 1.6) scale(1.2)'%3E%3Cpath d='M18.8 7.6A7.6 7.6 0 1 0 18.8 16.4'/%3E%3Cpath d='M15.6 9.3A4.1 4.1 0 1 0 15.6 14.7'/%3E%3C/g%3E%3C/svg%3E`;

// One stable link preview for all daily views. Link fetchers read the initial HTML.
function preview(p: Page, image: string): string {
  const alt = "Io. An agent of your own. Mont-Saint-Michel reflected in the bay at dusk.";
  const url = `https://${SITE}/`;
  return `
<meta property="og:type" content="website">
<meta property="og:site_name" content="coralinelabs">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(p.title)}">
<meta property="og:description" content="${esc(p.description)}">
<meta property="og:image" content="${url}${image}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(alt)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${url}${image}">
<meta name="twitter:image:alt" content="${esc(alt)}">`;
}

function head(p: Page, root: string, css: string, cssStamp: string, theme: string, icon: string, extra = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(p.title)}</title>
<meta name="description" content="${esc(p.description)}">
${draft || p.flags.has("noindex") ? '<meta name="robots" content="noindex">\n' : ""}<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="${theme}">
<link rel="icon" href="${icon}">
<link rel="preload" href="${root}fonts/inter.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="${root}fonts/serif.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${root}${css}?v=${cssStamp}">${extra}
</head>`;
}

// ---- Io's homepage, and what stands behind it ----
async function io(): Promise<void> {
  const dir = "io", dest = `${out}/home`, org = flag("org", next && operator.org ? `https://${operator.org}/` : "../org/");
  const css = await stamp("io/site.css"), js = await stamp("io/site.js");
  // The site uses smaller posters than the extension. Stamp all cached art
  // with its own content hash, including inside the generated stylesheet.
  let coastStyle = await read("io/home.css");
  let film = await read("io/film.js");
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
  const hash = async (text: string) => (await sha256(new TextEncoder().encode(text))).slice(0, 10);
  const homeStyle = `<link rel="stylesheet" href="./home.css?v=${await hash(coastStyle)}">`;
  const homeScript = `<script src="./home.js?v=${await stamp("io/home.js")}" defer></script>
<script src="./film.js?v=${await hash(film)}" defer></script>`;
  // Prebuild each day from one template. The Worker picks the document before
  // first paint, so the browser only loads the active scene's artwork.
  const players = (await read("io/partials/players.html")).trimEnd();
  const crossing = (await read("io/partials/crossing.html")).trimEnd();
  let views = await read("io/places.css");
  await Deno.mkdir(dest, { recursive: true });
  await Deno.mkdir(`${out}/scenes`, { recursive: true });
  await Deno.mkdir(`${dest}/places`, { recursive: true });
  const sceneScripts = new Map<string, string>();
  const clock = `./ambience.js?v=${await stamp("io/ambience.js")}`;
  for (const place of places) {
    if (place.slug === "crossing") continue;
    const { slug, map } = place;
    await Deno.copyFile(`${here}io/places/${map}`, `${dest}/places/${map}`);
    // Keep each scene independent. Stamp its module dependencies as well as the stills.
    let scene = (await read(`io/${slug}.js`)).replace("./ambience.js", clock);
    for (const file of new Set(scene.match(/img\/[a-z0-9-]+\.webp/g))) {
      coastAssets.push(file);
      scene = scene.replaceAll(file, `${file}?v=${await stamp("io/" + file)}`);
    }
    await Deno.writeTextFile(`${dest}/${slug}.js`, scene);
    sceneScripts.set(slug, `<script type="module" src="./${slug}.js?v=${await hash(scene)}"></script>`);
    const selector = `.opening[data-view="${slug}"]`;
    for (const phone of [false, true]) {
      const pair: string[] = [];
      for (const hour of ["day", "night"]) {
        const file = `img/${slug}-${hour}${phone ? "-phone" : ""}.webp`;
        coastAssets.push(file);
        pair.push(`--${hour}:url("${file}?v=${await stamp("io/" + file)}")`);
      }
      const limit = slug === "great-wall" ? "1/1" : "2/3";
      const rule = `${selector}{${pair.join(";")}}`;
      views += (phone ? `@media(max-aspect-ratio:${limit}){${rule}}` : rule) + "\n";
    }
  }
  const image = `img/io-${await stamp("io/io-share.png")}.png`;
  const placeStyle = `<link rel="stylesheet" href="./places.css?v=${await hash(views)}">`;
  // (app.html is the page at Io's own address, /app/, for a browser without the extension: there is no app to serve)
  // The sample project reads the very same landscape stills as the scenery.
  async function poster(slug: string, light: string) {
    const file = `img/${slug}-${light}.webp`;
    return `${file}?v=${await stamp("io/" + file)}`;
  }
  const files = ["open-source.html", "download.html", "cyber.html", "privacy.html", "terms.html", "recover.html", "extension.html", "app.html", "404.html"];
  const pages: { file: string; place?: Place }[] = files.map((file) => ({ file }));
  for (const place of places) pages.push({ file: "index.html", place });
  for (const { file, place } of pages) {
    const p = await page(dir, file), home = p.name === "index", lost = p.name === "404", root = lost ? "/" : home ? "./" : "../";
    // the lab's site, from a page one folder down, when it is given as a path beside this one
    const orgHref = /^(https?:)?\/\//.test(org) || org.startsWith("/") ? org : `${root}${org}`;
    const vars = { root, downloadRoot: p.name === "extension" ? "" : root + "extension/", mark: MARK, version: VERSION,
      client: CLIENT, buildVersion: next ? NEXT_VERSION : VERSION, zipPrefix: next ? "io-next" : "io",
      app: APP, org: orgHref, domain: DOMAIN, installer: INSTALLER, ...LINES, ...SUMS, draft: legalDrafts ? '<p class="draft">Draft, not yet in force.</p>' : "" };
    const landscape = place && place.slug !== "crossing" ? place : undefined;
    const view: Record<string, string> = place ? {
      view: place.slug, viewName: landscape?.name ?? "The Crossing",
      studyTitle: esc(place.name).replace("Mont-Saint-Michel", "Mont-<br>Saint-Michel"),
      paletteDay: await poster(landscape?.slug ?? "golden-gate", "day"),
      paletteNight: await poster(landscape?.slug ?? "golden-gate", "night"),
      players: landscape ? "" : players, creditType: landscape ? "scene" : "film",
      viewCredits: landscape
        ? [...landscape.credits, mapCredit(landscape.map)].map((line) => `  <p>${line}</p>`).join("\n")
        : crossing,
    } : {};
    const html = `${head(p, root, "site.css", css, home ? "#0d1931" : "#27406a", ICON("3c5a94"), home ? homeStyle + (landscape ? placeStyle : "") + preview(p, image) : "")}
<body class="${home ? "home" : "inner"}">
${home ? "" : '<div class="backdrop" aria-hidden="true"><div class="sky"></div><div class="clouds"></div><div class="night"></div><div class="dawn"></div><div class="grain"></div></div>'}
<div class="page">
<a class="skip" href="#main">Skip to content</a>
<header class="top wrap">
  <a class="brand" href="${root}" aria-label="${CLIENT}, home">${MARK}<span>${CLIENT}</span></a>
  <nav class="top-nav" aria-label="Main">
    <a href="${root}open-source/"${p.name === "open-source" ? ' aria-current="page"' : ""}>Open Source</a>
    <a href="${root}cyber/"${p.name === "cyber" ? ' aria-current="page"' : ""}>Cyber</a>
  </nav>
</header>
<main id="main">
${await fill(dir, p.body, { ...vars, ...view })}
</main>
<footer class="foot wrap">
  <span>© 2026 <a href="${orgHref}">coralinelabs</a></span>
  <nav aria-label="${home ? "Footer" : "Policies"}">
    <a href="${root}privacy/">Privacy</a>
    <a href="${root}terms/">Terms</a>
    <a href="${root}recover/">Recover a name</a>
    ${home ? "" : `<a href="${root}download/">Download ${CLIENT}</a>`}${home ? `\n    <button type="button" popovertarget="film-credits">${landscape ? "Scene" : "Film"} credits</button>` : ""}
  </nav>
</footer>
</div>
<script src="${root}site.js?v=${js}" defer></script>
${home ? homeScript : ""}${landscape ? sceneScripts.get(landscape.slug) : ""}
</body>
</html>
`;
    const to = home || lost ? dest : `${dest}/${p.name}`;
    await Deno.mkdir(to, { recursive: true });
    await Deno.writeTextFile(place ? out + homepageFile(place) : lost ? `${to}/404.html` : `${to}/index.html`, html);
  }
  await Deno.writeTextFile(`${dest}/places.css`, views);
  await Deno.writeTextFile(`${dest}/home.css`, coastStyle);
  await Deno.writeTextFile(`${dest}/film.js`, film);
  for (const f of ["site.css", "site.js", "home.js", "ambience.js"]) await Deno.copyFile(`${here}io/${f}`, `${dest}/${f}`);
  // The October archive has no site template, client code, forms or installers.
  await Deno.mkdir(`${dest}/old`, { recursive: true });
  for (const file of ["index.html", "old.css"]) await Deno.copyFile(`${here}io/old/${file}`, `${dest}/old/${file}`);
  // the extension's packages, beside the page that says how to add them
  for (const pkg of Object.values(PACKAGES)) await Deno.copyFile(`${EXTENSION}/${pkg}`, `${dest}/extension/${pkg}`);
  // the mark as a file, for the one address a browser asks an icon at by itself (the Worker answers it with this)
  await Deno.writeTextFile(`${dest}/favicon.svg`, decodeURIComponent(ICON("3c5a94").slice("data:image/svg+xml,".length)));
  const robots = (await read("io/agents.txt")).replaceAll("{{domain}}", DOMAIN);
  await Deno.writeTextFile(`${dest}/agents.txt`, robots);
  await Deno.writeTextFile(`${dest}/robots.txt`, robots);
  await copyDir(`${here}../app/fonts`, `${dest}/fonts`);
  await Deno.mkdir(`${dest}/img`, { recursive: true });
  await Deno.copyFile(`${here}io/io-share.png`, `${dest}/${image}`);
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
  const dir = "org", dest = `${out}/org`, ioHref = flag("io", "../home/");
  const css = await stamp("org/org.css");
  const p = await page(dir, "index.html");
  const html = `${head(p, "./", "org.css", css, "#1b1918", ICON("2b2826"))}
<body>
<div class="backdrop" aria-hidden="true"><div class="canvas"></div><div class="grain"></div></div>
<div class="page">
<a class="skip" href="#main">Skip to content</a>
<header class="top wrap">
  <a class="brand" href="./" aria-label="coralinelabs, home">${MARK}<span>coralinelabs</span></a>
  <nav class="top-nav" aria-label="Main"><a class="pill" href="${ioHref}">Io</a></nav>
</header>
<main id="main">
${await fill(dir, p.body, { io: ioHref, app: APP, mark: MARK, domain: DOMAIN })}
</main>
<footer class="foot wrap">
  <span>© 2026 coralinelabs</span>
  <nav aria-label="Elsewhere">
    <a href="${ioHref}">Io</a>
    <a href="https://github.com/coralinelabs" rel="noopener">GitHub</a>
    <a href="https://huggingface.co/coralinelabs" rel="noopener">Hugging Face</a>
  </nav>
</footer>
</div>
</body>
</html>
`;
  await Deno.mkdir(dest, { recursive: true });
  await Deno.writeTextFile(`${dest}/index.html`, html);
  await Deno.copyFile(`${here}org/org.css`, `${dest}/org.css`);
  await copyDir(`${here}../app/fonts`, `${dest}/fonts`);
}

await Deno.remove(out, { recursive: true }).catch(() => {});
await io();
if (!next) await org();
console.log(next ? `deploy/next-cf/dist: preview (${SITE})` : `site/dist: home (${DOMAIN}) and org${draft ? ", as drafts" : ""}`);
