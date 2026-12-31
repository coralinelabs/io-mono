/**
 * Io's public pages, as one Worker: the service's domain (the homepage and its pages at the root, among them the page
 * at Io's own address, /app/, for a browser without Io's extension), the names' own addresses (<name>.<domain>: a
 * name's own page is not built, so its address leads to Io's own address with the name, where its owner's extension
 * opens their Io), and the operator's own site, if it has one. It serves no app: Io in a browser is its extension,
 * whose opener answers /app/ before anything served there runs (SPEC §16). Whose domain and whose site, the Worker is
 * told in two variables (HOME, ORG), which its deployment's file gives it (deploy/deployment.ts): this code names
 * nobody. The homepage question route uses its own model connection (welcome.ts). The relay and names service are
 * another Worker (deploy/relay-cf), on the more specific route <domain>/relay/*.
 *
 * What it adds to each file is the page's policy as a header: a page is never put in a frame, opens no window that
 * can reach back into it, runs only this site's own script and styles, and is not guessed to be of another type.
 */
import { DEFAULT_LOCALE, localeFromPath, localePath } from "../../site/i18n/locales.ts";
import { homepageFile, placeAt, places } from "../../site/places.ts";
import { welcome, type WelcomeEnv } from "./welcome.ts";
export { Homepage } from "./welcome.ts";

interface Env extends WelcomeEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** The service's domain: the homepage's host, and what a name's address ends in. */
  HOME: string;
  /** The host of the operator's own site, if it has one. */
  ORG?: string;
  /** Addresses of a site this one replaced that people may still hold, and where each leads now: JSON, `{"/old": "/new"}`. */
  MOVED?: string;
}

/** Whose pages these are: the service's domain, and the host of its operator's own site. */
export interface Hosts {
  home: string;
  org?: string;
}

/** For the pages of the two sites: this site's own files and nothing else, no inline script or style. */
const PAGES = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** How a name is spelled (src/core/setup.ts's NAME, which test/site_test.ts holds this to): a name's address carries it. */
export const NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** What the Worker was told of addresses that moved (its variable MOVED), read once, and again if it is told another. */
let told: { said: string; moved: Map<string, string> } | undefined;
function movedOf(env: Env): Map<string, string> {
  const said = env.MOVED ?? "";
  if (told?.said !== said) {
    let read: unknown = {};
    try {
      read = said ? JSON.parse(said) : {};
    } catch { /* what is no JSON says nothing moved */ }
    // (only a path of this site, to a path of this site: nothing here leads to another origin)
    const ok = (v: unknown): v is string => typeof v === "string" && /^\/[A-Za-z0-9._~\/-]*$/.test(v) && !v.startsWith("//");
    told = { said, moved: new Map(Object.entries(read && typeof read === "object" ? read : {}).filter(([k, v]) => ok(k) && ok(v)) as [string, string][]) };
  }
  return told.moved;
}

const plain = (text: string, status: number, more: Record<string, string> = {}) =>
  new Response(text + "\n", { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache", ...more } });
const to = (where: string, status = 302) => new Response(null, { status, headers: { Location: where, "Cache-Control": "no-cache" } });

/** The file a path names, in the folder of its site: a folder is its index.html. */
export function fileOf(hosts: Hosts, host: string, path: string): string {
  return `${host === hosts.org ? "/org" : "/home"}${path}${path.endsWith("/") ? "index.html" : ""}`;
}

// Some players probe the first few bytes before playing. Static assets can
// return 200 to a range request. Handle a single range on the scroll sequences
// in that case, streaming the usual full-file requests straight through.
async function filmRange(request: Request, file: Response): Promise<Response> {
  file.headers.set("Accept-Ranges", "bytes");
  const spec = /^bytes=([0-9]*)-([0-9]*)$/i.exec(request.headers.get("Range") ?? "");
  if (request.method !== "GET" || !spec || (!spec[1] && !spec[2])) return file;
  const validator = request.headers.get("If-Range");
  if (validator !== null && (!validator.startsWith('"') || validator !== file.headers.get("ETag"))) return file;
  const whole = spec[1] === "0" && !spec[2];
  const length = Number(file.headers.get("Content-Length"));
  const data = whole && length > 0 ? undefined : new Uint8Array(await file.arrayBuffer());
  const size = data?.length ?? length;
  const start = spec[1] ? Number(spec[1]) : Math.max(0, size - Number(spec[2]));
  const end = spec[1] && spec[2] ? Math.min(size - 1, Number(spec[2])) : size - 1;
  const fields = file.headers;
  if (start > end) {
    fields.set("Content-Range", "bytes */" + size);
    fields.set("Content-Length", "0");
    return new Response(null, { status: 416, headers: fields });
  }
  fields.set("Content-Range", "bytes " + start + "-" + end + "/" + size);
  fields.set("Content-Length", String(end - start + 1));
  return new Response(data ? data.subarray(start, end + 1) : file.body, { status: 206, headers: fields });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url), host = url.hostname.toLowerCase(), path = url.pathname;
    // (a Worker that was not told whose pages it serves serves none: deploy/site-cf/deploy.sh tells it)
    if (!env.HOME) return plain("This Worker was not told its domain.", 500);
    const HOME = env.HOME.toLowerCase(), ORG = env.ORG?.toLowerCase(), hosts: Hosts = { home: HOME, org: ORG };
    // (nothing is answered in the clear: a page that came that way could be anyone's)
    if (url.protocol === "http:") return to(`https://${url.host}${path}${url.search}`, 301);
    // a name's own address: its public page is not built, and its owner's Io is at the one address, with the name
    // (`www` is nobody's name; what is not spelled as a name is taken to that address as it is, with none)
    if (host !== HOME && host !== ORG) {
      if (ORG && host === `www.${ORG}`) return to(`https://${ORG}${path}`, 308);
      if (host === `www.${HOME}`) return to(`https://${HOME}/`);
      const label = host.endsWith(`.${HOME}`) ? host.slice(0, -HOME.length - 1) : "";
      return to(`https://${HOME}/app/${NAME.test(label) ? `?name=${label}` : ""}`);
    }
    if (host === HOME && (path === "/ask" || path === "/ask/origin")) return welcome(request, env);
    if (request.method !== "GET" && request.method !== "HEAD") return plain("Method not allowed", 405, { Allow: "GET, HEAD" });
    // Keep links from the scene previews working at the one public address.
    if (host === HOME && /^\/(?:[12357](?:\/|\.html)?|index\.html)$/.test(path)) return to(`/${url.search}`, 308);
    if (host === HOME && path === "/app") return to(`/app/${url.search}`, 308);
    const moved = host === HOME ? movedOf(env).get(path) : undefined;
    if (moved !== undefined) return to(moved);
    // The tab's icon, which a browser asks for at this one path when a page names none: the site's own mark,
    // preferring the binary .ico and falling back to favicon.svg.
    if ((host === HOME || host === ORG) && path === "/favicon.ico") {
      const prefix = host === ORG ? "/org" : "/home";
      const ico = await env.ASSETS.fetch(new Request(new URL(`${prefix}/favicon.ico`, url.origin), { method: request.method }));
      if (ico.ok) return new Response(ico.body, { headers: { ...headers("/img/favicon.ico"), "Content-Type": "image/x-icon" } });
      await ico.body?.cancel();
      const icon = await env.ASSETS.fetch(new Request(new URL(`${prefix}/favicon.svg`, url.origin), { method: request.method }));
      if (icon.ok) return new Response(icon.body, { headers: { ...headers("/img/favicon.svg"), "Content-Type": "image/svg+xml" } });
    }
    // (a path is taken as it is spelled: nothing here decodes it, and the files' own store answers only for a file it has)
    // Choose once per navigation at the edge. Each view has its own asset key
    // and ETag. A shared build timestamp cannot validate yesterday's HTML.
    const { locale, rest } = host === HOME ? localeFromPath(path) : { locale: { code: DEFAULT_LOCALE, prefix: "" }, rest: path };
    const isLocaleHome = host === HOME && rest === "/" && (locale.code === DEFAULT_LOCALE || path === `${locale.prefix}/`);
    let scene = isLocaleHome ? placeAt(Date.now()) : undefined;
    // The extension matches the unprefixed opener. Localize only its fallback asset so the URL stays intact.
    const assetPath = host === HOME && path === "/app/" ? localePath(url.searchParams.get("lang") ?? "", path) : path;
    const asset = new Request(new URL(scene ? homepageFile(scene, locale.code) : fileOf(hosts, host, assetPath), url.origin), request);
    if (scene) asset.headers.delete("If-Modified-Since");
    let answer = await env.ASSETS.fetch(asset);
    if (scene && scene !== places[0] && (answer.status === 404 || answer.status >= 500)) {
      scene = places[0];
      await answer.body?.cancel();
      answer = await env.ASSETS.fetch(new Request(new URL(homepageFile(scene, locale.code), url.origin), asset));
    }
    if (answer.status === 404 && !path.endsWith("/") && !path.slice(path.lastIndexOf("/")).includes(".")) {
      // "/cyber" for "/cyber/", "/ru" for "/ru/": only where that folder has a page
      const folder = await env.ASSETS.fetch(new Request(new URL(fileOf(hosts, host, `${path}/`), url.origin), { method: "HEAD" }));
      if (folder.ok) return to(`${path}/${url.search}`, 308);
    }
    if (answer.status === 404) {
      // Said as a page of the site's own, where the build made one (the homepage's): with the pages' policy, whatever
      // the address was, and still as what it is, a 404.
      let lost = host === HOME && locale.code !== DEFAULT_LOCALE
        ? await env.ASSETS.fetch(new Request(new URL(`/home/${locale.code}/404.html`, url.origin), { method: request.method }))
        : undefined;
      if (!lost?.ok && host === HOME) {
        await lost?.body?.cancel();
        lost = await env.ASSETS.fetch(new Request(new URL("/home/404.html", url.origin), { method: request.method }));
      }
      if (lost?.ok) return new Response(lost.body, { status: 404, headers: { ...headers("/404.html"), "Content-Type": "text/html; charset=utf-8" } });
      return plain("Nothing is at this address.", 404, headers(path));
    }
    if (answer.status >= 400) return plain("That did not work.", answer.status);
    answer = new Response(answer.body, answer);
    for (const [k, v] of Object.entries(headers(path))) answer.headers.set(k, v);
    // Only Golden Gate needs video playback.
    if (scene?.slug === "crossing") {
      answer.headers.set("Content-Security-Policy", PAGES + "; media-src 'self'");
    }
    if (host === HOME && answer.status === 200 && /^\/img\/golden-gate-(day|night)(?:-phone)?\.(?:mp4|webm)$/.test(path)) {
      return filmRange(request, answer);
    }
    return answer;
  },
};

/** What every answer says about itself, by where it is. */
export function headers(path: string): Record<string, string> {
  const kept = /\/(fonts|img)\//.test(path);
  return {
    "Content-Security-Policy": path.startsWith("/old/")
      ? "default-src 'none'; img-src 'self' data:; style-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
      : PAGES,
    ...(path.startsWith("/old/") || path.startsWith("/img/old-") ? { "X-Robots-Tag": "noindex, nofollow, noarchive" } : {}),
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    // (only features every current browser knows by name: one it does not know is a warning in its console on every page)
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "Strict-Transport-Security": "max-age=31536000",
    // fonts and pictures change rarely; everything else is asked again each time, so a reload shows a release
    "Cache-Control": kept ? "public, max-age=604800" : "no-cache",
  };
}
