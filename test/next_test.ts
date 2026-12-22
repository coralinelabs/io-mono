import { assert, assertEquals } from "./assert.ts";
import { NEXT_VERSION, VERSION } from "../app/ext/manifest.ts";
import worker from "../deploy/next-cf/worker.ts";
import { nextConfig } from "../deploy/next-cf/config.ts";
import { RULES } from "../src/core/log.ts";

function preview() {
  const calls: { binding: string; request: Request }[] = [];
  function binding(binding: string) {
    return {
      fetch(request: Request) {
        calls.push({ binding, request });
        return Promise.resolve(new Response("ok"));
      },
    };
  }
  const env = { DOMAIN: "io.example", ASSETS: binding("assets"), PUBLIC_SITE: binding("web"), NAMES: binding("names") };
  const read = (path: string, init?: RequestInit) => worker.fetch(new Request(new URL(path, "https://next.io.example"), init), env);
  return { read, calls };
}

Deno.test("Next ships host approval for additional browsers and keeps first-browser recovery separate", async () => {
  assertEquals([VERSION, NEXT_VERSION, RULES], ["0.3.7", "0.4.0.11", 5]);
  const page = (name: string) => Deno.readTextFile(new URL(`../site/io/pages/${name}.html`, import.meta.url));
  const extension = await page("extension"), recover = await page("recover");
  assert(extension.includes("{{buildVersion}}") && extension.includes("Model Studio"));
  assert(extension.includes("Connect this browser") && extension.includes("io connect"));
  assert(recover.includes("io pair"));
  for (const text of [extension, recover, await page("app")]) assert(!text.includes("Create a pairing link"));
});

Deno.test("Next serves its own assets on one hostname without indexing, with a separate opener", async () => {
  const { read, calls } = preview();
  for (const url of ["https://io.example/", "https://name.io.example/", "https://nested.next.io.example/"]) {
    assertEquals((await read(url)).status, 404);
  }
  assertEquals(calls.length, 0);
  assertEquals((await read("/open?name=sam")).headers.get("Location"), "/open/?name=sam");
  for (const path of ["/open/", "/download/", "/extension/io-chrome.zip"]) {
    const r = await read(path);
    assertEquals(r.status, 200);
    assert(r.headers.get("X-Robots-Tag")?.includes("noindex"));
    assert(r.headers.get("Content-Security-Policy")?.includes("frame-ancestors 'none'"));
  }
  assertEquals(calls.map(({ request }) => new URL(request.url).pathname),
    ["/home/app/index.html", "/home/download/index.html", "/home/extension/io-chrome.zip"]);
});

Deno.test("Next serves the localized fallback at the extension's /open/ address without redirecting", async () => {
  const { read, calls } = preview();
  for (const path of ["/open/?lang=ru&name=ada", "/ru/open/?lang=en", "/open/?lang=zh&name=ada", "/zh/open/?lang=en", "/open/?lang=unknown", "/download/?lang=ru"]) {
    const r = await read(path);
    assertEquals([r.status, r.headers.get("Location")], [200, null], path);
    assert(r.headers.get("X-Robots-Tag")?.includes("noindex"));
  }
  assertEquals(calls.map(({ request }) => new URL(request.url).pathname),
    ["/home/ru/app/index.html", "/home/ru/app/index.html", "/home/zh/app/index.html", "/home/zh/app/index.html", "/home/app/index.html", "/home/download/index.html"]);
});

Deno.test("Next allows only a public name lookup and a same-origin homepage question", async () => {
  const { read, calls } = preview();
  const method = "POST", headers = { Origin: "https://next.io.example", "Content-Type": "application/json", Cookie: "omit", Authorization: "omit" };
  assertEquals((await read("/relay/names/next")).status, 200);
  for (const path of ["/relay/names/agent", "/relay/names/agent/take", "/ask/origin", "/ask?test=1"]) {
    assert((await read(path, { method, headers })).status >= 400);
  }
  assertEquals((await read("/ask", { method, headers: { ...headers, Origin: "https://example.org" } })).status, 403);
  assertEquals(calls.length, 0);
  await read("/relay/names/agent", { headers });
  await read("/ask", { method, headers, body: "{}" });
  assertEquals(calls.map(({ binding, request: r }) => [binding, r.url, r.method, r.headers.get("cookie"), r.headers.get("authorization")]), [
    ["names", "https://io.example/relay/names/agent", "GET", null, null],
    ["web", "https://io.example/ask", "POST", null, null],
  ]);
  assertEquals(calls[1].request.headers.get("origin"), "https://io.example");
  assertEquals(calls.map((c) => c.request.redirect), ["manual", "manual"]);
});

Deno.test("preview configuration uses a dedicated worker and an exact route", async () => {
  const d = JSON.parse(await Deno.readTextFile(new URL("../deploy/deployment.json", import.meta.url)));
  const cfg = nextConfig(JSON.stringify(d));
  assertEquals(cfg.routes.map((r) => r.pattern), [`next.${d.domain}/*`]);
  assert(cfg.name !== d.cloudflare.site.worker && cfg.name !== d.cloudflare.relay.worker);
  assert(!cfg.workers_dev && !cfg.preview_urls);
});

Deno.test("preview service reads do not follow or pass along redirects", async () => {
  const redirect = { fetch: () => Promise.resolve(Response.redirect("https://elsewhere.example", 302)) };
  const env = { DOMAIN: "io.example", ASSETS: redirect, PUBLIC_SITE: redirect, NAMES: redirect };
  const result = await worker.fetch(new Request("https://next.io.example/relay/names/demo"), env);
  assertEquals(result.status, 503);
  assertEquals(result.headers.get("Location"), null);
});

const installer = "a".repeat(64), pkg = "b".repeat(64);
const hostInstall = `/host/install/${installer}.sh`, hostPackage = `/host/io/${pkg}.tgz`;
const signed = { at: 1_800_000_000_000, sig: "S".repeat(6980) };
const update = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signed) };
const gzip = () => new Response("canonical", { headers: { "Content-Type": "application/gzip" } });

function delivery(auth: () => Response = gzip, file = () => new Response("preview", { headers: { "Set-Cookie": "omit", Location: "/private" } })) {
  const calls: { binding: string; request: Request }[] = [];
  function binding(binding: string, answer: () => Response) {
    return {
      fetch(request: Request) {
        calls.push({ binding, request });
        return Promise.resolve(answer());
      },
    };
  }
  const env = {
    DOMAIN: "io.example", HOST_INSTALLER: installer, HOST_PACKAGE: pkg,
    ASSETS: binding("assets", file), PUBLIC_SITE: binding("web", file), NAMES: binding("names", auth),
  };
  const read = (path: string, init?: RequestInit) => worker.fetch(new Request(new URL(path, "https://next.io.example"), init), env);
  return { read, calls };
}

Deno.test("Next only serves its pinned installer; private releases stay outside static routing", async () => {
  const { read, calls } = delivery();
  assertEquals((await preview().read(hostInstall)).status, 404);
  for (const path of [
    "/host", "/host/install.sh", "/host/io.tgz", hostInstall + "?name=demo", hostPackage + "/",
    `/releases/${pkg}.tgz`, `/home/../releases/${installer}.sh`, `/home/%2e%2e/releases/${pkg}.tgz`,
    `/home/%2e%2e%2freleases%2f${pkg}.tgz`, `/home/%252e%252e%252freleases/${pkg}.tgz`,
    `/home//releases/${pkg}.tgz`, `/foo/..%5creleases%5c${pkg}.tgz`, `/%72eleases/${pkg}.tgz`,
    `/HOST/io/${pkg}.tgz%00`, `/host/install/${installer}.tgz`, `/host/io/${pkg}.sh`,
  ]) assertEquals((await read(path)).status, 404, path);
  for (const path of [`/host/install/${pkg}.sh`, `/host/io/${installer}.tgz?name=demo&recover=1`]) {
    const gone = await read(path);
    assertEquals(gone.status, 410);
    assert((await gone.text()).includes("https://next.io.example/extension/"));
  }
  assertEquals((await read(hostInstall, update)).status, 405);
  assertEquals((await read(hostPackage, { method: "HEAD" })).status, 405);
  assertEquals(calls.length, 0);
  const r = await read(hostInstall, { headers: { Cookie: "omit", Authorization: "omit", Range: "bytes=0-1" } });
  assertEquals(r.status, 200);
  assertEquals(r.headers.get("content-type"), "text/plain; charset=utf-8");
  assertEquals(await r.text(), "preview");
  assertEquals(calls.map(({ binding, request: req }) => [binding, new URL(req.url).pathname, req.method, ...req.headers]),
    [["assets", `/releases/${installer}.sh`, "GET"]]);
});

Deno.test("Next asks only the canonical package endpoint before issuing preview bytes", async () => {
  for (const [query, init] of [
    ["?name=demo&setup=1", { method: "GET" }], ["?name=demo&recover=1", { method: "GET" }], ["?name=demo", update],
  ] as const) {
    let cancelled = false;
    const { calls, read } = delivery(() => new Response(new ReadableStream({ cancel: () => { cancelled = true; } }), {
      headers: { "Content-Type": "application/gzip", "Set-Cookie": "canonical" },
    }));
    const result = await read(hostPackage + query, {
      ...init, headers: { ...("headers" in init ? init.headers : {}),
        "CF-Connecting-IP": "192.0.2.12", Cookie: "omit", Authorization: "omit", "X-Custom": "omit",
        Range: "bytes=0-9", "If-None-Match": "omit", Referer: "https://elsewhere.example/", Origin: "https://elsewhere.example",
      },
    });
    assertEquals(result.status, 200);
    assertEquals(await result.text(), "preview");
    assert(cancelled, "unused canonical body canceled");
    assertEquals(result.headers.get("cache-control"), "no-store");
    assertEquals(result.headers.get("content-type"), "application/gzip");
    assertEquals(result.headers.get("X-Io-Channel"), "next");
    assertEquals(result.headers.get("set-cookie"), null);
    assertEquals(result.headers.get("location"), null);
    assertEquals(calls.map(({ binding, request: r }) => [binding, r.url, r.method, r.redirect]), [
      ["names", "https://io.example/relay/io.tgz" + query, init.method, "manual"],
      ["assets", `https://next.io.example/releases/${pkg}.tgz`, "GET", "manual"],
    ]);
    const [gate, store] = calls.map((c) => c.request);
    assertEquals([...store.headers], []);
    assertEquals([...gate.headers], [["cf-connecting-ip", "192.0.2.12"],
      ...(init.method === "POST" ? [["content-type", "application/json"]] : [])]);
    assertEquals(await gate.text(), init.method === "POST" ? update.body : "");
  }
});

Deno.test("Next refuses malformed, mixed and ambiguous package requests before contacting any service", async () => {
  const { read, calls } = delivery();
  for (const query of ["", "?name=demo", "?setup=1", "?name=next&setup=1", "?name=demo&recover=1&setup=1",
    "?name=demo&setup=1&name=second", "?name=demo&setup=1&at=1", "?name=demo&setup=1&sig=secret",
    "?name=a%26setup%3D1&setup=1", "?name=d%65mo&setup=1", "?name=demo&recover=true"]) {
    assertEquals((await read(hostPackage + query)).status, 403, query);
  }
  for (const query of ["", "?name=next", "?name=demo&setup=1", "?name=demo&recover=1", "?name=demo&name=other"]) {
    assertEquals((await read(hostPackage + query, update)).status, 403);
  }
  const path = hostPackage + "?name=demo";
  for (const body of [
    "bad", "null", "", JSON.stringify({ ...signed, setup: true }), JSON.stringify({ ...signed, recover: true }),
    JSON.stringify({ ...signed, name: "different" }), JSON.stringify({ ...signed, sig: signed.sig.slice(1) }),
    JSON.stringify({ ...signed, at: "now" }), update.body + "x".repeat(1000), update.body.replace("{", '{"at":1,'),
  ]) assertEquals((await read(path, { ...update, body })).status, 403);
  assertEquals((await read(path, { ...update, headers: { "Content-Type": "text/plain" } })).status, 403);
  assertEquals(calls.length, 0);
});

Deno.test("Next never gives a package on denial, redirect, a partial reply or a binding failure", async () => {
  const path = hostPackage + "?name=demo";
  const failed = () => { throw new Error("private error"); };
  const redirect = () => Response.redirect("https://elsewhere.example");
  for (const [auth, status] of [
    [() => new Response("private", { status: 403 }), 403], [() => new Response("private", { status: 429 }), 429],
    [redirect, 503], [failed, 503], [() => new Response("not a package"), 503],
    [() => new Response(null, { headers: { "Content-Type": "application/gzip" } }), 503],
  ] as const) {
    const { read, calls } = delivery(auth);
    const r = await read(path, update);
    assertEquals(r.status, status);
    assertEquals(await r.text(), "");
    assertEquals(calls.map((c) => c.binding), ["names"]);
  }
  for (const file of [redirect, failed, () => new Response("partial", { status: 206 }),
    () => new Response("partial", { headers: { "Content-Range": "bytes 0-3/8" } })]) {
    const { read } = delivery(gzip, file);
    for (const r of [await read(path, update), await read(hostInstall)]) {
      assertEquals(r.status, 503);
      assertEquals(r.headers.get("location"), null);
      assertEquals(await r.text(), "");
    }
  }
});
