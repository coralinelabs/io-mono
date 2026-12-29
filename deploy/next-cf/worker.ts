// A separate Worker on one hostname only. Never serve the extension application
// as a public website. /open/ on Next avoids the installed release's /app/ opener.
import site, { NAME } from "../site-cf/worker.ts";
import { localeFromPath } from "../../site/i18n/locales.ts";

interface Binding {
  fetch(request: Request): Promise<Response>;
}
interface Env {
  DOMAIN: string;
  ASSETS: Binding;
  PUBLIC_SITE: Binding;
  NAMES: Binding;
  HOST_INSTALLER?: string;
  HOST_PACKAGE?: string;
}

function preview(response: Response): Response {
  const out = new Response(response.body, response);
  out.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  out.headers.set("X-Io-Channel", "next");
  return out;
}

const error = (status: number) => preview(new Response(null, { status, headers: { "Cache-Control": "no-store" } }));

// Only the bytes made by the installed update command. In particular, a signed
// update cannot acquire the relay's separate setup or recovery permissions.
async function updateBody(request: Request): Promise<string | undefined> {
  const limit = 7168;
  if (!request.body || Number(request.headers.get("content-length")) > limit ||
    request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return;
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    for await (const chunk of request.body) {
      if (length + chunk.length > limit) return;
      bytes.set(chunk, length);
      length += chunk.length;
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    const { at, sig } = JSON.parse(text);
    // The relay verifies the computer's signature and timestamp. Only the
    // fixed-size signature shape and exact body are checked here.
    if (Number.isSafeInteger(at) && at > 0 && typeof sig === "string" && /^[A-Za-z0-9_-]{6980}$/.test(sig) &&
      text === JSON.stringify({ at, sig })) return text;
  } catch {
    return;
  }
}

const releaseHeaders = (type: string) => ({
  "Content-Type": type,
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
});

// A Next package is for the same people as the public package. Ask the running
// service about that exact download and discard its body. No preview assets are
// requested until the service has accepted the caller.
async function host(request: Request, url: URL, env: Env, headers: Headers): Promise<Response> {
  const match = /^\/host\/(?:install\/([a-f0-9]{64})\.sh|io\/([a-f0-9]{64})\.tgz)$/.exec(url.pathname);
  if (!match || !env.HOST_INSTALLER || !env.HOST_PACKAGE) return error(404);
  const installer = !!match[1], sha = match[1] ?? match[2];
  if (request.method !== "GET" && (installer || request.method !== "POST")) return error(405);
  if (sha !== (installer ? env.HOST_INSTALLER : env.HOST_PACKAGE)) {
    return preview(new Response(
      `This Io Next release is no longer available. Get the current command at ${url.origin}/extension/.\n`,
      { status: 410, headers: releaseHeaders("text/plain; charset=utf-8") },
    ));
  }
  try {
    if (installer) {
      if (url.search) return error(404);
    } else {
      const name = url.searchParams.get("name") ?? "";
      if (!NAME.test(name) || name === "next") return error(403);
      const query = `?name=${name}`;
      let body: string | undefined;
      if (request.method === "POST") {
        if (url.search !== query) return error(403);
        body = await updateBody(request);
        if (!body) return error(403);
        headers.set("Content-Type", "application/json");
      } else if (url.search !== query + "&setup=1" && url.search !== query + "&recover=1") return error(403);
      const allowed = await env.NAMES.fetch(new Request(`https://${env.DOMAIN}/relay/io.tgz${url.search}`, {
        method: request.method, body, headers, redirect: "manual",
      }));
      void allowed.body?.cancel();
      if (allowed.status === 429 || allowed.status === 403) return error(allowed.status);
      if (allowed.status !== 200 || !allowed.body || allowed.redirected || allowed.headers.get("content-type") !== "application/gzip") return error(503);
    }
    // Always fetch a full object using a path reconstructed from a pinned hash.
    // Forward no cookies, conditionals, ranges or service headers to storage.
    const path = `/releases/${sha}.${installer ? "sh" : "tgz"}`;
    const file = await env.ASSETS.fetch(new Request(url.origin + path, { redirect: "manual" }));
    if (file.status !== 200 || file.redirected || !file.body || file.headers.has("content-range")) {
      void file.body?.cancel();
      return error(503);
    }
    return preview(new Response(file.body, {
      headers: releaseHeaders(installer ? "text/plain; charset=utf-8" : "application/gzip"),
    }));
  } catch {
    return error(503);
  }
}

// With our Workers compatibility date, constructing a Request with
// redirect "error" throws before reaching a binding. Check redirects here.
function fromService(response: Response): Response {
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel();
    return error(503);
  }
  return preview(response);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url), home = `next.${env.DOMAIN}`;
    if (url.origin !== `https://${home}`) return error(404);
    const path = url.pathname, service = `https://${env.DOMAIN}`;
    // The static site only uses plain ASCII paths. Keep storage-only objects out
    // of that router, including any path that could change on another decode.
    if (!/^\/[a-zA-Z0-9._~/-]*$/.test(path) || path.includes("//") || /\/releases(?:\/|$)/i.test(path)) return error(404);
    // Only name lookup, the package check and a homepage question can leave
    // Next. No general relay, origin socket, cookies or credentials pass through.
    const headers = new Headers();
    const ip = request.headers.get("cf-connecting-ip");
    if (ip) headers.set("cf-connecting-ip", ip);
    if (path === "/host" || path.startsWith("/host/")) return await host(request, url, env, headers);
    if (path.startsWith("/relay/")) {
      const name = path.slice("/relay/names/".length);
      if (request.method !== "GET" || !path.startsWith("/relay/names/") || !NAME.test(name) || url.search) return error(404);
      if (name === "next") return preview(Response.json({ state: "reserved" }, { headers: { "Cache-Control": "no-store" } }));
      try {
        const response = await env.NAMES.fetch(new Request(service + path, { headers, redirect: "manual" }));
        return fromService(response);
      } catch {
        return error(503);
      }
    }
    if (path === "/ask/origin") return error(404);
    if (path === "/ask") {
      if (request.method !== "POST") return error(405);
      if (request.headers.get("origin") !== url.origin || url.search ||
        request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return error(403);
      // The same public handler validates the body and enforces the normal quota.
      headers.set("Origin", service);
      headers.set("Content-Type", "application/json");
      try {
        const response = await env.PUBLIC_SITE.fetch(new Request(service + path, {
          method: "POST", headers, body: request.body, redirect: "manual",
        }));
        return fromService(response);
      } catch {
        return error(503);
      }
    }
    const { locale, rest } = localeFromPath(path);
    if (rest === "/open" || rest === "/app" || rest === "/app/" || rest === "/setup") {
      return preview(new Response(null, { status: 302, headers: { Location: `${locale.prefix}/open/` + url.search, "Cache-Control": "no-store" } }));
    }
    if (rest === "/open/") url.pathname = `${locale.prefix}/app/`;
    return preview(await site.fetch(new Request(url, request), { HOME: home, ASSETS: env.ASSETS }));
  },
};
