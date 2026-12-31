// Static checks for the generated pages. Resolve URLs as the public Worker
// does, without fetching external sites or loading media into memory.
import { localePath } from "./i18n/locales.ts";

interface Hosts {
  home: string;
  org: string;
}

const idAttributes = new Set([
  "aria-controls",
  "aria-describedby",
  "aria-labelledby",
  "aria-details",
  "aria-errormessage",
  "aria-flowto",
  "aria-owns",
  "aria-activedescendant",
  "for",
  "popovertarget",
  "headers",
  "list",
  "form",
]);

function publicUrl(file: string, hosts: Hosts): URL {
  const [site, ...parts] = file.split("/");
  // All daily views share their locale's homepage URL.
  if (site === "scenes" || parts.at(-1) === "index.html") parts[parts.length - 1] = "";
  return new URL("/" + parts.join("/"), "https://" + (site === "org" ? hosts.org : hosts.home));
}

// The static templates emit quoted attributes. Keep punctuation inside quotes
// intact, including ">" in descriptions and the quotes inside SVG data URLs.
function attributes(text: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (
    const [, name, double, single, unquoted] of text.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)
  ) {
    attrs[name.toLowerCase()] = (double ?? single ?? unquoted).replaceAll("&amp;", "&").replaceAll("&#39;", "'");
  }
  return attrs;
}

export async function auditSite(distRoot: string, hosts: Hosts) {
  const files = new Set<string>();
  const ids = new Map<string, Set<string>>();
  const references: { file: string; value: string; navigation: boolean }[] = [];
  const errors: string[] = [];
  let pages = 0, links = 0;
  const add = (file: string, value: string, navigation = false) => {
    references.push({ file, value: value.trim(), navigation });
  };

  function css(file: string, text: string) {
    const clean = text.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, double, single, bare] of clean.matchAll(/\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
      add(file, double ?? single ?? bare);
    }
    for (const [, url] of clean.matchAll(/@import\s*["']([^"']+)["']/gi)) add(file, url);
  }

  function markup(file: string, text: string) {
    const targets = new Set<string>();
    ids.set(file, targets);
    const counts = { main: 0, h1: 0 };
    let language = "";
    const source = text.replace(/<!--[\s\S]*?-->/g, "");
    for (const [, sheet] of source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      errors.push(`${file}: inline <style> violates CSP`);
      css(file, sheet);
    }
    const idRefs: { key: string; id: string }[] = [];
    for (const [, tag, body] of source.matchAll(/<([\w:-]+)\b((?:"[^"]*"|'[^']*'|[^"'>])*)>/g)) {
      const attrs = attributes(body);
      const name = tag.toLowerCase();
      if (name === "html") language = attrs.lang;
      if (name === "main" || name === "h1") counts[name]++;
      if (name === "script") {
        if (file.startsWith("home/old/")) errors.push(`${file}: archive page must not include <script>`);
        else if (attrs.src === undefined && attrs.type?.toLowerCase() !== "application/ld+json") {
          errors.push(`${file}: inline <script> violates CSP`);
        }
      }
      if (attrs.id !== undefined) {
        if (targets.has(attrs.id)) errors.push(`${file}: duplicate id #${attrs.id}`);
        targets.add(attrs.id);
      }
      for (const [key, value] of Object.entries(attrs)) {
        if (key === "style") errors.push(`${file}: inline style attribute violates CSP`);
        if (/^on[a-z]/i.test(key)) errors.push(`${file}: inline event handler ${key} violates CSP`);
        if (idAttributes.has(key)) {
          for (const id of value.trim().split(/\s+/)) idRefs.push({ key, id });
        }
        if (key === "href" || key === "xlink:href") add(file, value, name === "a" || name === "area");
        if (key === "data-app") add(file, value, true);
        if (
          /^(?:src|poster|data-src|data-(?:day|night)(?:-phone)?)$/.test(key) || (name === "object" && key === "data")
        ) {
          add(file, value);
        }
        if (key === "srcset" || key === "imagesrcset") {
          for (const [, url] of value.matchAll(/(?:^|,)\s*(data:\S+|[^,\s]+)[^,]*/gi)) add(file, url);
        }
        if (key === "style" || /url\(/i.test(value)) css(file, value);
      }
      if (
        name === "meta" &&
        /^(?:og:image(?::(?:url|secure_url))?|twitter:image(?::src)?)$/i.test(attrs.property ?? attrs.name)
      ) {
        add(file, attrs.content ?? "");
      }
    }
    for (const { key, id } of idRefs) if (!targets.has(id)) errors.push(`${file}: ${key} refers to missing #${id}`);
    if (!file.endsWith(".html")) return;
    pages++;
    if (!language?.trim()) errors.push(`${file}: missing html lang`);
    for (const [tag, count] of Object.entries(counts)) {
      if (count !== 1) errors.push(`${file}: expected one <${tag}>, found ${count}`);
    }
  }

  async function walk(prefix: string) {
    for await (const entry of Deno.readDir(`${distRoot}/${prefix}`)) {
      const file = prefix + entry.name;
      if (entry.isDirectory) await walk(file + "/");
      if (!entry.isFile) continue;
      files.add(file);
      if (!/\.(?:html|svg|css|m?js)$/.test(file)) continue;
      const source = await Deno.readTextFile(`${distRoot}/${file}`);
      if (file.endsWith(".css")) css(file, source);
      else if (/\.m?js$/.test(file)) {
        // Module imports and the stamped media chosen on demand by the scene scripts.
        for (const [, url] of source.matchAll(/["'`]([^"'`\s]+)["'`]/g)) {
          if (
            /^(?:https?:)?\/\//i.test(url) ||
            /\.(?:m?js|css|png|svg|webp|jpe?g|avif|gif|woff2?|mp4|webm)(?:[?#]|$)/i.test(url)
          ) add(file, url);
        }
      } else markup(file, source);
    }
  }
  await walk("");

  for (const { file, value, navigation } of references) {
    if (!navigation && /^data:image\//i.test(value)) continue;
    if (navigation && /^(?:mailto|tel):/i.test(value)) continue;
    const base = publicUrl(file, hosts);
    let url: URL, path: string, fragment: string;
    try {
      if (!value) throw new Error();
      url = new URL(value, base);
      path = decodeURIComponent(url.pathname);
      fragment = decodeURIComponent(url.hash.slice(1));
    } catch {
      errors.push(`${file}: invalid URL "${value}"`);
      continue;
    }
    if (!navigation && url.origin !== base.origin) {
      errors.push(`${file}: external asset ${value}`);
      continue;
    }
    if (!/^https?:$/.test(url.protocol)) {
      errors.push(`${file}: unsupported URL ${value}`);
      continue;
    }
    if (url.host !== hosts.home && url.host !== hosts.org) continue;
    links++;
    const site = url.host === hosts.org ? "org" : "home";
    if (site === "home" && (path === "/app/" || path === "/open/")) {
      path = localePath(url.searchParams.get("lang") ?? "", "/app/");
    }
    let target = site + path;
    if (path.endsWith("/")) target += "index.html";
    else if (!files.has(target) && files.has(target + "/index.html")) target += "/index.html";
    // A same-document fragment on a rotating scene belongs to that edition.
    if (file.startsWith("scenes/") && fragment && url.origin === base.origin && url.pathname === base.pathname) {
      target = file;
    }
    if (!files.has(target)) errors.push(`${file}: missing file for ${value}`);
    else if (fragment && ids.get(target)?.has(fragment) === false) {
      errors.push(`${file}: missing fragment ${value} in ${target}`);
    }
  }
  if (!pages) errors.push("No HTML pages found");
  return { pages, links, errors, documents: [...ids.keys()].filter((file) => file.endsWith(".html")) };
}
