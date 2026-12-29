// Builds the app. One source, two builds (app/src/target.ts says where they differ), each for one service: whose,
// the deployment's file says (deploy/deployment.ts; --deployment <file>: another than the one this repository
// carries). The source names nobody: the build puts in the service's domain, which a name's address ends in.
//
//   deno run --allow-read --allow-write --allow-run --allow-env app/build.ts [--minify] [--out <folder>] [--installer <local install.sh>]
// The page the lab serves, into app/dist: one bundled script (the app and the device core), the page, its styles and
// fonts. (--out: another folder than app/dist, for a build that is only looked at: the tests' browser lab uses it)
//
//   deno run --allow-read --allow-write --allow-run --allow-env app/build.ts --extension [--minify] [--out <folder>]
// The extension (SPEC §16), into app/dist-ext, and its package beside it (app/dist-ext.zip): the same script, page,
// styles and fonts as the extension's own page (app.html), its manifest, the background, the opener, the page script
// of browser use, the menu and the side panel, and the icons (app/ext). For Firefox (--firefox), into
// app/dist-ext-firefox: the same files, with Firefox's manifest (app/ext/manifest.ts says what differs). The package's
// bytes depend on the source alone: built again, anywhere, it has the same SHA-256, which the build prints.
//   --next               Io Next, into dist-ext-next or dist-ext-next-firefox. Same service, separate web opener.
// For tests,
// a build that says in its name that it is one:
//   --relay <address>    the relay whose names service the app asks, in place of the deployment's
//   --address <origin>   an origin on this computer (http://127.0.0.1:<port>) that stands for the app's web address:
//                        the opener runs there, and the background takes a tab from there and from nowhere else
import { NAME } from "../src/core/setup.ts";
import type { Site } from "./ext/address.ts";
import { manifest, manifestLocales } from "./ext/manifest.ts";
import { zip } from "./ext/zip.ts";
import { clientName } from "./src/client_name.ts";
import { mapCredit, places as scenes } from "../site/places.ts";
import { wallpapers } from "./src/places.ts";

// (as folders are spelled on disk, not as an address spells them: a folder may have a space in its name)
const here = decodeURIComponent(new URL(".", import.meta.url).pathname), repo = decodeURIComponent(new URL("..", import.meta.url).pathname);
const flag = (name: string): string | undefined => {
  const at = Deno.args.indexOf(`--${name}`);
  if (at >= 0 && (Deno.args[at + 1] === undefined || Deno.args[at + 1].startsWith("--"))) throw new Error(`--${name} takes a value`);
  return at < 0 ? undefined : Deno.args[at + 1];
};
const extension = Deno.args.includes("--extension"), firefox = Deno.args.includes("--firefox"), next = Deno.args.includes("--next");
const client = clientName(next);
const given = flag("out")?.replace(/\/+$/, "");
if (given !== undefined && (!given || /(^|\/)\.{1,2}$/.test(given))) throw new Error("--out must name a build folder");
const folder = extension ? `dist-ext${next ? "-next" : ""}${firefox ? "-firefox" : ""}` : "dist";
const target = given === undefined ? `${here}${folder}` : given.startsWith("/") ? given : `${Deno.cwd()}/${given}`;
const relay = flag("relay")?.replace(/\/$/, ""), address = flag("address");
if (next && (!extension || relay !== undefined || address !== undefined)) throw new Error("--next requires --extension without --relay or --address");
// whose service this build is for
const named = flag("deployment");
const deploymentPath = named ?? new URL("../deploy/deployment.json", import.meta.url);
const config = JSON.parse(await Deno.readTextFile(deploymentPath));
const domain = config?.domain, gecko = config?.extension?.gecko;
if (typeof domain !== "string" || !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) {
  throw new Error("The deployment's domain must be a lowercase hostname.");
}
if (extension && firefox && (typeof gecko !== "string" || !/^[a-z0-9._-]+@[a-z0-9.-]+$/.test(gecko))) {
  throw new Error("The deployment must supply a Firefox extension ID.");
}
const service = { domain, gecko, relay: `https://${domain}/relay` };
if (!extension && (relay !== undefined || address !== undefined)) throw new Error("--relay and --address are the extension's (--extension): the served page reaches the relay at its own origin");
if (relay !== undefined && !/^(https:\/\/[a-z0-9.-]+(:\d{1,5})?|http:\/\/127\.0\.0\.1:\d{1,5})(\/[\w./-]*)?$/.test(relay)) throw new Error("--relay: an https address, or one on this computer (http://127.0.0.1:<port>)");
if (address !== undefined && !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(address)) throw new Error("--address: an origin on this computer (http://127.0.0.1:<port>)");

/** One script from one entry and all it imports. */
async function bundle(entry: string, to: string): Promise<void> {
  const args = [
    "bundle", "--config", `${here}deno.json`, `--lock=${here}deno.lock`, "--frozen",
    "--platform", "browser", "--format", "iife", "-o", to, entry,
  ];
  if (Deno.args.includes("--minify")) args.splice(1, 0, "--minify");
  // (from the repository's own folder: the bundler names each file it took as that folder sees it)
  const r = await new Deno.Command(Deno.execPath(), { args, cwd: repo, stdout: "inherit", stderr: "inherit" }).output();
  if (!r.success) throw new Error(`Could not bundle ${entry} (exit ${r.code})`);
}
/** What a build knows that the source does not: put before the script, as variables it reads. */
async function before(file: string, vars: Record<string, unknown>): Promise<void> {
  await Deno.writeTextFile(file, Object.entries(vars).map(([k, v]) => `var ${k}=${JSON.stringify(v)};\n`).join("") + await Deno.readTextFile(file));
}
/**
 * The bundler says in a comment where each file it took came from, and for a library that is a path into the cache
 * of whoever built it. In the package it is the library's own name: the script is the same wherever it is built.
 */
async function placeless(file: string): Promise<void> {
  const text = await Deno.readTextFile(file);
  await Deno.writeTextFile(file, text.replace(/^(\s*\/\/ )\S*\/npm\/registry\.npmjs\.org\/(\S+)$/gm, "$1npm/$2"));
}

// The installer this build vouches for: the hash of install.sh as it is now goes into the app, and the command the
// app hands out checks the installer against it before running it (app/src/setup.ts).
const installer = await Deno.readFile(flag("installer") ?? `${here}../deploy/${next ? "next-cf/.host" : "relay-cf"}/install.sh`);
const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", installer)), (b) => b.toString(16).padStart(2, "0")).join("");

// Build in a sibling directory. Reading, bundling and packaging all inputs must succeed before we touch
// the previous build, including when only an extension-specific asset is missing.
const parent = target.slice(0, target.lastIndexOf("/")) || "/";
await Deno.mkdir(parent, { recursive: true });
const work = await Deno.makeTempDir({ dir: parent, prefix: ".io-build-" });
await using stage = {
  keep: false,
  async [Symbol.asyncDispose]() {
    if (!this.keep) await Deno.remove(work, { recursive: true });
  },
};
const out = `${work}/app`;
await Deno.mkdir(`${out}/fonts`, { recursive: true });
await bundle(`${here}src/main.ts`, `${out}/app.js`);
await Deno.mkdir(`${out}/places`);
for (const sky of ["dusk.webp", "morning.webp"]) await Deno.copyFile(`${here}${sky}`, `${out}/${sky}`);
// Package only the still cameras and their credits. No remote images or site scripts.
const site = `${here}../site/io`;
for (const sky of wallpapers) await Deno.copyFile(`${site}/img/${sky.slice("places/".length)}`, `${out}/${sky}`);
const credits = [];
for (const scene of scenes) {
  credits.push(`<h2>${scene.name}</h2>`);
  if ("map" in scene) {
    await Deno.copyFile(`${site}/places/${scene.map}`, `${out}/places/${scene.map}`);
    // Omit the first paragraph, which describes the motion on the homepage.
    for (const line of scene.credits.slice(1)) credits.push(`<p>${line}</p>`);
    credits.push(`<p>${mapCredit(scene.map).replace("./places/", "./")}</p>`);
  } else {
    const bridge = await Deno.readTextFile(`${site}/partials/crossing.html`);
    credits.push(bridge.slice(bridge.indexOf("</p>") + 4));
  }
}
await Deno.writeTextFile(`${out}/places/credits.html`, `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Scene credits | ${client}</title>
<link rel="stylesheet" href="../app.css">
<body class="scene-notes"><main><h1>Scene credits</h1>${credits.join("\n")}</main></body></html>`);
await Deno.copyFile(`${here}app.css`, `${out}/app.css`);
for (const face of ["inter", "serif", "mono"]) {
  await Deno.copyFile(`${here}fonts/${face}.woff2`, `${out}/fonts/${face}.woff2`);
  const file = face + "-cyrillic.woff2";
  await Deno.copyFile(`${here}../site/io/fonts/${file}`, `${out}/fonts/${file}`);
}
for (const file of ["LICENSE-inter.txt", "LICENSE-jetbrains-mono.txt", "LICENSE-source-serif-4.txt"]) {
  await Deno.copyFile(`${here}fonts/${file}`, `${out}/fonts/${file}`);
}
const size = async () => Math.round((await Deno.stat(`${out}/app.js`)).size / 1024);

const appPage = (await Deno.readTextFile(`${here}index.html`)).replace("<title>Io</title>", `<title>${client}</title>`);
const messages: string[] = [];
if (!extension) {
  await before(`${out}/app.js`, { __INSTALLER_SHA256__: sha, __IO_SITE__: { domain: service.domain } });
  await Deno.writeTextFile(`${out}/index.html`, appPage);
  // (the page names its own icon for its tab: the extension has it among its icons, the served page is given it there too)
  await Deno.mkdir(`${out}/icons`);
  await Deno.copyFile(`${here}ext/icons/32.png`, `${out}/icons/32.png`);
  messages.push(`${target}: app.js ${await size()} KB, installer ${sha.slice(0, 12)}…`);
} else {
  const test = relay !== undefined || address !== undefined;
  // the app's page: the same markup (its own policy in it), as the extension's own file, and told which build it is
  const told = { ...(next ? { __IO_NEXT__: true } : {}), __INSTALLER_SHA256__: sha, __IO_SITE__: { domain: service.domain }, __IO_EXTENSION__: { relay: relay ?? service.relay } };
  await before(`${out}/app.js`, told);
  await Deno.writeTextFile(`${out}/app.html`, appPage);
  // the page script of browser use (app/ext/page.ts), one script for both browsers: Firefox runs the file, and
  // Chromium's background is given its text (the debugger puts it into the agent's tabs), so that nothing is fetched
  await bundle(`${here}ext/page.ts`, `${out}/page.js`);
  // (it is told Io's own addresses, where it is never there: the service's domain, and in a build for tests the
  // origin that stands for the app's address)
  await before(`${out}/page.js`, { __IO_AWAY__: { home: service.domain, ...(address === undefined ? {} : { origin: address }) } });
  await placeless(`${out}/page.js`);
  // (Firefox: the script that follows it on a new document, in every tab while a grant stands: is this tab the agent's?)
  if (firefox) {
    await bundle(`${here}ext/boot.ts`, `${out}/boot.js`);
    await placeless(`${out}/boot.js`);
  }
  // the menu under the toolbar button and the side panel: one script and one markup, two pages
  await bundle(`${here}src/side.ts`, `${out}/side.js`);
  await before(`${out}/side.js`, told);
  const sidePage = (await Deno.readTextFile(`${here}ext/side.html`)).replaceAll("{{client}}", client);
  for (const page of ["menu", "panel"]) await Deno.writeTextFile(`${out}/${page}.html`, sidePage);
  // the background and the opener, each one script, told the service's domain, how a name is spelled and (a build
  // for tests) the one origin that stands for the address; the background, which holds the session, what the page is
  // told, and the page script's text
  const site: Site = { home: service.domain, name: NAME.source, ...(next ? { next } : {}), ...(address === undefined ? {} : { origin: address }) };
  for (const part of ["background", "opener"]) {
    await bundle(`${here}ext/${part}.ts`, `${out}/${part}.js`);
    await before(`${out}/${part}.js`, { __IO_OPENER__: site, ...(part === "background" ? { ...told, __IO_PAGE__: await Deno.readTextFile(`${out}/page.js`) } : {}) });
  }
  for (const script of ["app", "background", "opener", "side"]) await placeless(`${out}/${script}.js`);
  await Deno.mkdir(`${out}/icons`);
  for (const n of [16, 32, 48, 128]) await Deno.copyFile(`${here}ext/icons/${n}.png`, `${out}/icons/${n}.png`);
  for (const [lang, messages] of Object.entries(manifestLocales)) {
    await Deno.mkdir(`${out}/_locales/${lang}`, {recursive:true});
    await Deno.writeTextFile(`${out}/_locales/${lang}/messages.json`, JSON.stringify(messages, null, 2) + "\n");
  }
  await Deno.writeTextFile(`${out}/manifest.json`, JSON.stringify(manifest({ home: service.domain, gecko: service.gecko, address, test, firefox, next }), null, 2) + "\n");
  // Include the complete notices even when bundling strips source comments.
  await Deno.copyFile(`${repo}LICENSE`, `${out}/LICENSE`);
  await Deno.mkdir(`${out}/licenses`);
  await Deno.copyFile(`${repo}src/core/hqc/LICENSE`, `${out}/licenses/webpqc-hqc.txt`);
  for (const name of ["noble-ciphers", "noble-curves", "noble-hashes", "noble-post-quantum", "PQCrypto-LWEKE"]) {
    await Deno.copyFile(`${repo}licenses/${name}.txt`, `${out}/licenses/${name}.txt`);
  }
  // the package: every file of the folder, and nothing of when or where it was built
  const entries: { name: string; data: Uint8Array }[] = [];
  const take = async (dir: string): Promise<void> => {
    for await (const f of Deno.readDir(`${out}/${dir}`)) {
      if (f.isDirectory) await take(`${dir}${f.name}/`);
      else entries.push({ name: `${dir}${f.name}`, data: await Deno.readFile(`${out}/${dir}${f.name}`) });
    }
  };
  await take("");
  const pkg = zip(entries);
  await Deno.writeFile(`${out}.zip`, pkg);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", pkg)), (b) => b.toString(16).padStart(2, "0")).join("");
  messages.push(`${target}: ${test ? "a build for tests, " : ""}app.js ${await size()} KB, installer ${sha.slice(0, 12)}…`);
  messages.push(`${target}.zip: ${entries.length} files, ${pkg.length} bytes, sha256 ${hash}`);
}

// Keep the old directory until the replacement and its ZIP are both in place.
const previous = `${work}/previous`;
let backedUp = false, installed = false;
try {
  await Deno.rename(target, previous);
  backedUp = true;
} catch (error) {
  if (!(error instanceof Deno.errors.NotFound)) throw error;
}
try {
  await Deno.rename(out, target);
  installed = true;
  if (extension) await Deno.rename(`${out}.zip`, `${target}.zip`);
} catch (error) {
  try {
    if (installed) await Deno.rename(target, out);
    if (backedUp) await Deno.rename(previous, target);
  } catch (rollback) {
    stage.keep = true;
    throw new AggregateError([error, rollback], `Could not restore ${target}. Build files are in ${work}`);
  }
  throw error;
}
console.log(messages.join("\n"));
