// The Worker that serves Io's pages (deploy/site-cf/worker.ts): which file an address is, where the addresses that
// hold no page lead, and the policy every answer carries. It serves no app: at Io's own address is a page of the
// site's for a browser without the extension. Whose pages they are, the Worker is told (its deployment's): here, an
// operator that does not exist.
import site, { fileOf, NAME } from "../deploy/site-cf/worker.ts";
import { auditSite } from "../site/audit.ts";
import { estimate } from "../site/io/economics.ts";
import { cardPages, cardSvg } from "../site/cards.ts";
import { LOCALES, TARGET_LOCALES } from "../site/i18n/locales.ts";
import { escapeAttrValue, type LocaleCatalog, processHtml } from "../site/i18n/pipeline.ts";
import guide from "../site/io/answers.json" with { type: "json" };
import { NAME as SPELLED } from "../src/core/setup.ts";
import { assert, assertEquals } from "./assert.ts";

const HOME = "io.example", ORG = "lab.example", HOSTS = { home: HOME, org: ORG };
/** What a deployment tells its Worker: its domain, its operator's own site, and the addresses that moved. */
const TOLD = { HOME, ORG, MOVED: JSON.stringify({ "/setup": "/app/", "/legacy/": "/", "/ru": "/", "/out": "https://elsewhere.example/", "//elsewhere.example": "/", "__proto__": "/" }) };

/** The files' store, as the platform gives it: a file by its exact path, or 404. It notes what it was asked. */
function store(files: Record<string, string>) {
  const asked: string[] = [];
  return {
    asked,
    env: {
      ...TOLD,
      ASSETS: {
        fetch(request: Request): Promise<Response> {
          const path = new URL(request.url).pathname;
          asked.push(`${request.method} ${path}`);
          const body = files[path];
          if (body === undefined) return Promise.resolve(new Response("no such file", { status: 404 }));
          const type = path.endsWith(".html") ? "text/html; charset=utf-8" : path.endsWith(".js") ? "text/javascript" : path.endsWith(".woff2") ? "font/woff2" : "text/plain";
          return Promise.resolve(new Response(request.method === "HEAD" ? null : body, { headers: { "Content-Type": type, ETag: '"1"' } }));
        },
      },
    },
  };
}
const FILES = {
  "/home/index.html": "home",
  "/home/cyber/index.html": "cyber",
  "/home/site.js": "js",
  "/home/fonts/a.woff2": "font",
  "/home/robots.txt": "robots",
  "/org/index.html": "org",
  "/home/app/index.html": "add",
};
const get = (s: ReturnType<typeof store>, url: string, method = "GET") => site.fetch(new Request(url, { method }), s.env);

Deno.test("site: both named setup routes keep the address and offer a same-tab open after installation", async () => {
  const app = await Deno.readTextFile(new URL("../site/io/pages/app.html", import.meta.url));
  const install = await Deno.readTextFile(new URL("../site/io/partials/install.html", import.meta.url));
  for (const [route, action] of [["claim", "Create workspace"], ["existing", "Connect this browser"]]) {
    const intro = app.split(`data-for="${route}"`)[1]?.split("</p>")[0] ?? "";
    const help = app.split(`data-path="${route}"`)[1]?.split("</p>")[0] ?? "";
    assert(intro.includes('data-name="{{domain}}"') && !/enter|reload|toolbar/i.test(intro));
    assert(help.includes(action));
  }
  const next = install.split("data-continue hidden>")[1]?.split("</div>")[0] ?? "";
  assert(next.includes("this tab") && next.includes("Open {{client}}</button>"));
  assert(!/toolbar|href=|target=/.test(next));
});

Deno.test("site: setup help sends additional browsers to the computer and reserves the terminal link for recovery", async () => {
  const read = (file: string) => Deno.readTextFile(new URL(`../site/io/${file}.html`, import.meta.url));
  const [extension, app, security, recovery, install] = await Promise.all(
    ["pages/extension", "pages/app", "pages/cyber", "pages/recover", "partials/install"].map(read),
  );
  const start = extension.split('id="start"')[1]?.split("<h2")[0] ?? "";
  const connect = extension.split('id="link"')[1]?.split("<h2")[0] ?? "";
  const answer = (id: string) => guide.find((item) => item.id === id)?.answer ?? "";
  for (const source of [start, app, answer("get-started")]) {
    assert(/Enter [^\n]*name[^\n]*Create workspace/i.test(source), "Choose a name before creating the workspace");
  }
  for (const source of [connect, app.split("Already have Io?")[1] ?? "", answer("pair-browser")]) {
    assert(/Enter [^\n]*address[^\n]*Connect this browser/i.test(source), "Enter the address before connecting");
  }
  for (const label of ["With an AI agent", "Copy prompt", "Terminal", "Copy command", "io connect", "Check code", "Run once", "End now"]) {
    assert(connect.includes(label), `The browser guide is missing ${label}`);
  }
  assert(!/io pair|enrollment note|pairing link/i.test(connect));
  assert(connect.indexOf("Terminal") < connect.indexOf("With an AI agent"));
  for (const text of ["PR_SET_DUMPABLE=0", "initial user namespace", "network daemon and gateway", "long-lived master keys"]) {
    assert(security.includes(text), text);
  }
  assert(extension.includes("up to an hour") && extension.includes("data-command") && extension.includes("setup-link"));
  assert(app.includes("extension/#link") && app.includes("recover/#how"));
  assert(security.includes("io connect") && security.includes("io pair"));
  for (const label of ["Recover a workspace", "Review link", "Copy enrollment note", "~/.io/bin/io pair"]) {
    assert(recovery.includes(label), `The recovery guide is missing ${label}`);
  }
  for (const [id, href, action] of [
    ["pair-browser", "/extension/#link", "io connect"],
    ["connect-cora", "/extension/#link", "Run once"],
    ["recovery-pair", "/recover/#how", "io pair"],
  ]) {
    const topic = guide.find((item) => item.id === id);
    assert(topic?.href === href && topic.answer.includes(action), id);
  }
  for (const source of [extension, app, security, recovery, install, ...guide.map((item) => item.answer)]) {
    assert(!/create a pairing link|pair this browser|keep another browser paired/i.test(source));
  }
});

Deno.test("site: the homepage's pages are at the root, Io's own address among them, the lab's page at its own address, each from its own folder; no app is served", async () => {
  const s = store(FILES);
  assertEquals([fileOf(HOSTS, HOME, "/"), fileOf(HOSTS, HOME, "/cyber/"), fileOf(HOSTS, HOME, "/app/"), fileOf(HOSTS, HOME, "/app/app.js"), fileOf(HOSTS, ORG, "/")], ["/home/index.html", "/home/cyber/index.html", "/home/app/index.html", "/home/app/app.js", "/org/index.html"]);
  for (const [url, body] of [[`https://${HOME}/`, "home"], [`https://${HOME}/cyber/`, "cyber"], [`https://${HOME}/site.js`, "js"], [`https://${HOME}/app/`, "add"], [`https://${HOME}/app/?name=ada`, "add"], [`https://${ORG}/`, "org"], [`https://${HOME}/robots.txt`, "robots"]]) {
    const r = await get(s, url);
    assertEquals([r.status, await r.text()], [200, body], url);
  }
  // (what the app was made of when one was served is nowhere: a page that still asks for it finds nothing there)
  for (const gone of ["/app/app.js", "/app/app.css", "/app/icons/32.png", "/app/fonts/inter.woff2"]) assertEquals((await get(s, `https://${HOME}${gone}`)).status, 404, gone);
  // a folder asked for without its slash leads to it, only where it has a page; a file that is not there is not there
  const folder = await get(s, `https://${HOME}/cyber?x=1`);
  assertEquals([folder.status, folder.headers.get("Location")], [308, "/cyber/?x=1"]);
  assertEquals([(await get(s, `https://${HOME}/nothing`)).status, (await get(s, `https://${HOME}/nothing/`)).status, (await get(s, `https://${HOME}/a.png`)).status], [404, 404, 404]);
  // one site's files are not the other's, and the app's are nobody's but the homepage's address
  assertEquals([(await get(s, `https://${ORG}/cyber/`)).status, (await get(s, `https://${ORG}/app/`)).status, (await get(s, `https://${HOME}/org/index.html`)).status, (await get(s, `https://${HOME}/home/index.html`)).status], [404, 404, 404, 404]);
  const app = await get(s, `https://${HOME}/app?x=1#pair=abc`);
  assertEquals([app.status, app.headers.get("Location")], [308, "/app/?x=1"]);
});

Deno.test("site: only the extension's /app/ address uses lang to choose its fallback page", async () => {
  const s = store({ ...FILES, "/home/ru/app/index.html": "add-ru", "/home/zh/app/index.html": "add-zh", "/org/app/index.html": "org-app" });
  for (const [url, body] of [
    [`https://${HOME}/app/?lang=ru&name=ada`, "add-ru"],
    [`https://${HOME}/ru/app/?lang=en`, "add-ru"],
    [`https://${HOME}/app/?lang=zh&name=ada`, "add-zh"],
    [`https://${HOME}/zh/app/?lang=en`, "add-zh"],
    [`https://${HOME}/app/?lang=en`, "add"],
    [`https://${HOME}/app/?lang=unknown`, "add"],
    [`https://${HOME}/app/?lang=ru%2Fapp`, "add"],
    [`https://${HOME}/cyber/?lang=ru`, "cyber"],
    [`https://${ORG}/app/?lang=ru`, "org-app"],
  ]) {
    const r = await get(s, url);
    assertEquals([r.status, r.headers.get("Location"), await r.text()], [200, null, body], url);
  }
});

Deno.test("site: a name's address holds no page yet and leads to Io's own address with the name; the site before this one's addresses lead where they went", async () => {
  const s = store(FILES);
  const at = `https://${HOME}/app/?name=ada`;
  for (const [url, where] of [[`https://ada.${HOME}/`, at], [`https://ada.${HOME}/anything?x=1`, at], [`https://ada.${HOME}/app`, at], [`https://ada.${HOME}/app/x#y`, at], [`https://www.${HOME}/cyber/`, `https://${HOME}/`], [`https://ADA.${HOME}/`, at], [`https://ada-2.${HOME}/`, `https://${HOME}/app/?name=ada-2`]]) {
    const r = await get(s, url);
    assertEquals([r.status, r.headers.get("Location")], [302, where], url);
  }
  // (what is not spelled as a name leads there with none: the address carries nothing it was not given as a name)
  for (const host of [`ab.${HOME}`, `a.b.${HOME}`, `ada-.${HOME}`, `1ada.${HOME}`, `${"a".repeat(33)}.${HOME}`]) {
    const r = await get(s, `https://${host}/`);
    assertEquals([r.status, r.headers.get("Location")], [302, `https://${HOME}/app/`], host);
  }
  assertEquals(NAME.source, SPELLED.source, "a name's address is read by the one spelling of a name, src/core/setup.ts's");
  const www = await get(s, `https://www.${ORG}/x`);
  assertEquals([www.status, www.headers.get("Location")], [308, `https://${ORG}/x`]);
  for (const [path, where] of [["/setup", "/app/"], ["/legacy/", "/"], ["/ru", "/"]]) {
    const r = await get(s, `https://${HOME}${path}`);
    assertEquals([r.status, r.headers.get("Location")], [302, where], path);
  }
  const clear = await get(s, `http://${HOME}/cyber/?x=1`), clearName = await get(s, `http://ada.${HOME}/`);
  assertEquals([clear.status, clear.headers.get("Location"), clearName.headers.get("Location")], [301, `https://${HOME}/cyber/?x=1`, `https://ada.${HOME}/`], "asked in the clear, an address answers only with itself over TLS");
  assertEquals(s.asked, [], "none of these asks the files' store for anything");
  // What moved is the deployment's to say, and only from a path of this site to a path of this site: an entry that
  // would lead to another origin leads nowhere, and neither does a word that is no path. And a Worker that was told
  // no domain serves nothing.
  assertEquals([(await get(s, `https://${HOME}/out`)).status, (await get(s, `https://${HOME}//elsewhere.example`)).status, (await get(s, `https://${HOME}/__proto__`)).status], [404, 404, 404]);
  assertEquals((await site.fetch(new Request(`https://${HOME}/`), { ASSETS: s.env.ASSETS, HOME: "" })).status, 500);
  // nothing is taken but a reading
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    const r = await get(s, `https://${HOME}/`, method);
    assertEquals([r.status, r.headers.get("Allow")], [405, "GET, HEAD"], method);
  }
});

Deno.test("site: every answer carries its policy: never framed, only the site's own script and styles, no type guessed; Io's own address has the pages' policy too", async () => {
  const s = store(FILES);
  const home = await get(s, `https://${HOME}/`);
  assert(!home.headers.get("Content-Security-Policy")!.includes("media-src"));
  const page = await get(s, `https://${HOME}/cyber/`), app = await get(s, `https://${HOME}/app/`), js = await get(s, `https://${HOME}/site.js`), font = await get(s, `https://${HOME}/fonts/a.woff2`), none = await get(s, `https://${HOME}/nothing`), org = await get(s, `https://${ORG}/`);
  for (const r of [page, app, js, font, none, org]) {
    const csp = r.headers.get("Content-Security-Policy")!;
    assert(!csp.includes("media-src"), "Only the Io homepage uses video");
    assert(csp.includes("frame-ancestors 'none'") && csp.includes("script-src 'self'") && csp.includes("base-uri 'none'") && !csp.includes("unsafe"), csp);
    assertEquals([r.headers.get("X-Content-Type-Options"), r.headers.get("X-Frame-Options"), r.headers.get("Cross-Origin-Opener-Policy"), r.headers.get("Referrer-Policy")], ["nosniff", "DENY", "same-origin", "no-referrer"]);
    assert(r.headers.get("Strict-Transport-Security")!.startsWith("max-age="));
  }
  // the pages, the one at Io's own address among them: nothing from anywhere else at all (it asks the names service
  // at its own origin, as the homepage's claim bar does)
  for (const r of [page, app, org]) assert(r.headers.get("Content-Security-Policy")!.startsWith("default-src 'none'") && r.headers.get("Content-Security-Policy")!.includes("connect-src 'self'"));
  assertEquals([page.headers.get("Cache-Control"), font.headers.get("Cache-Control"), app.headers.get("Cache-Control")], ["no-cache", "public, max-age=604800", "no-cache"]);
  // what the store said of the file itself is kept (its type, its mark for asking again)
  assertEquals([page.headers.get("Content-Type"), page.headers.get("ETag")], ["text/html; charset=utf-8", '"1"']);
});

Deno.test("site: an address that holds no page is said as a page of the site's own, and is still a 404; the tab's icon is answered where a browser asks for one by itself", async () => {
  const s = store({ ...FILES, "/home/404.html": "lost", "/home/favicon.svg": "<svg/>" });
  for (const url of [`https://${HOME}/nothing`, `https://${HOME}/nothing/`, `https://${HOME}/app/nothing.js`, `https://${HOME}/cyber/x/y`]) {
    const r = await get(s, url);
    assertEquals([r.status, r.headers.get("Content-Type"), await r.text()], [404, "text/html; charset=utf-8", "lost"], url);
    // (with the pages' policy, whatever the address was)
    assert(r.headers.get("Content-Security-Policy")!.startsWith("default-src 'none'") && r.headers.get("X-Frame-Options") === "DENY", url);
  }
  // the operator's own site has no such page here, and a build without one says it plainly, as before
  for (const r of [await get(s, `https://${ORG}/nothing`), await get(store(FILES), `https://${HOME}/nothing`)]) {
    assertEquals([r.status, (await r.text()).trim()], [404, "Nothing is at this address."]);
  }
  const icon = await get(s, `https://${HOME}/favicon.ico`);
  assertEquals([icon.status, icon.headers.get("Content-Type"), icon.headers.get("X-Content-Type-Options"), await icon.text()], [200, "image/svg+xml", "nosniff", "<svg/>"]);
  assertEquals([(await get(s, `https://${ORG}/favicon.ico`)).status, (await get(store(FILES), `https://${HOME}/favicon.ico`)).status], [404, 404]);
  const sIco = store({ ...FILES, "/home/favicon.ico": "ICO-IO", "/org/favicon.ico": "ICO-ORG" });
  const ioIco = await get(sIco, `https://${HOME}/favicon.ico`);
  const orgIco = await get(sIco, `https://${ORG}/favicon.ico`);
  assertEquals([ioIco.status, ioIco.headers.get("Content-Type"), await ioIco.text()], [200, "image/x-icon", "ICO-IO"]);
  assertEquals([orgIco.status, orgIco.headers.get("Content-Type"), await orgIco.text()], [200, "image/x-icon", "ICO-ORG"]);
  // every feature the policy names is one browsers know by name: one they do not know is a warning in the console of every page
  assertEquals(icon.headers.get("Permissions-Policy"), "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
});

Deno.test("site: the player can probe and seek in a film even when the file store sends all bytes", async () => {
  const file = "/img/golden-gate-day.mp4";
  const phone = "/img/golden-gate-night-phone.mp4";
  const fallback = "/img/golden-gate-day-phone.webm";
  const s = store({ ...FILES, ["/home" + file]: "0123456789", ["/home" + phone]: "abcde", ["/home" + fallback]: "vwxyz" });
  const read = (range: string, path = file, method = "GET", extra = {}) =>
    site.fetch(new Request("https://" + HOME + path, { method, headers: { Range: range, ...extra } }), s.env);
  for (const [range, result, body] of [
    ["0-1", "0-1", "01"], ["0-", "0-9", "0123456789"], ["2-4", "2-4", "234"], ["7-", "7-9", "789"],
    ["-2", "8-9", "89"], ["-19", "0-9", "0123456789"], ["9-20", "9-9", "9"],
  ]) {
    const r = await read("bytes=" + range);
    assertEquals([r.status, r.headers.get("Accept-Ranges"), r.headers.get("Content-Range"), await r.text()],
      [206, "bytes", "bytes " + result + "/10", body]);
  }
  for (const range of ["10-", "-0", "4-2"]) {
    const r = await read("bytes=" + range);
    assertEquals([r.status, r.headers.get("Content-Range"), await r.text()], [416, "bytes */10", ""]);
  }
  assertEquals((await read("bytes=0-1", file, "GET", { "If-Range": '"old"' })).status, 200);
  assertEquals((await read("bytes=0-1", file, "HEAD")).status, 200);
  assertEquals(await (await read("bytes=0-1", "/")).text(), "home");
  assertEquals(await (await read("bytes=1-3", phone)).text(), "bcd");
  assertEquals(await (await read("bytes=1-3", fallback)).text(), "wxy");
  assertEquals(await (await read("bytes=1-3,5-7")).text(), "0123456789");
});

Deno.test("site: the homepage changes globally at UTC midnight and reuses the same three scenes (including localized editions)", async () => {
  const s = store({
    ...FILES,
    "/scenes/crossing.html": "bridge",
    "/scenes/landwasser.html": "rail",
    "/home/ru/index.html": "home-ru",
    "/scenes/ru/crossing.html": "bridge-ru",
    "/scenes/ru/landwasser.html": "rail-ru",
    "/home/zh/index.html": "home-zh",
    "/scenes/zh/crossing.html": "bridge-zh",
    "/scenes/zh/landwasser.html": "rail-zh",
  });
  const clock = Date.now;
  try {
    const first = Date.UTC(2026, 11, 17), day = 86_400_000;
    const order = ["home", "bridge", "rail"];
    for (let i = -1; i < 6; i++) {
      const expected = order[((i % order.length) + order.length) % order.length];
      for (const offset of [0, day - 1]) {
        Date.now = () => first + i * day + offset;
        const r = await get(s, `https://${HOME}/?campaign=hello`);
        assertEquals([r.status, await r.text(), r.headers.get("Cache-Control")], [200, expected, "no-cache"]);
        assertEquals(r.headers.get("Content-Security-Policy")!.includes("media-src 'self'"), expected === "bridge");
        assertEquals(r.headers.get("X-Robots-Tag"), null);
        for (const loc of ["ru", "zh"]) {
          const lr = await get(s, `https://${HOME}/${loc}/`);
          assertEquals([lr.status, await lr.text()], [200, `${expected}-${loc}`]);
          assertEquals(lr.headers.get("Content-Security-Policy")!.includes("media-src 'self'"), expected === "bridge");
        }
        const head = await get(s, `https://${HOME}/`, "HEAD");
        assertEquals([head.status, await head.text()], [200, ""]);
        assertEquals(s.asked.at(-1), "HEAD " + (expected === "home" ? "/home/index.html" : expected === "bridge" ? "/scenes/crossing.html" : "/scenes/landwasser.html"));
      }
    }
    // A missing film falls back to Mont-Saint-Michel with the still scene policy.
    Date.now = () => first + 1 * day;
    const fallback = store(FILES);
    const r = await get(fallback, `https://${HOME}/`);
    assertEquals(fallback.asked, ["GET /scenes/crossing.html", "GET /home/index.html"]);
    assertEquals([r.status, await r.text()], [200, "home"]);
    assert(!r.headers.get("Content-Security-Policy")!.includes("media-src"));
    assertEquals(await (await get(s, `https://${ORG}/`)).text(), "org");
  } finally {
    Date.now = clock;
  }
});

Deno.test("site: old previews redirect to the homepage and alternate HTML files have no public route", async () => {
  const s = store({ ...FILES, "/scenes/crossing.html": "bridge" });
  for (const n of [1, 2, 3, 5, 7]) {
    for (const suffix of ["", "/", ".html"]) {
      const r = await get(s, `https://${HOME}/${n}${suffix}?x=1`);
      assertEquals([r.status, r.headers.get("Location")], [308, "/?x=1"]);
    }
    assertEquals((await get(s, `https://${ORG}/${n}`)).status, 404);
  }
  assertEquals((await get(s, `https://${HOME}/index.html`)).headers.get("Location"), "/");
  for (const path of ["/0", "/4", "/4/", "/6", "/6/", "/8", "/12", "/1/x", "/scenes/crossing.html"]) {
    assertEquals((await get(s, `https://${HOME}${path}`)).status, 404);
  }
});

Deno.test("site: the October archive is read-only, script-free and separate from the live app", async () => {
  const s = store({ ...FILES, "/home/old/index.html": "historic", "/home/img/old-hero-dark.webp": "art" });
  const at = `https://${HOME}/old`;
  const bare = await get(s, `${at}?compare`);
  assertEquals([bare.status, bare.headers.get("Location")], [308, "/old/?compare"]);
  for (const path of ["/", "/index.html"]) {
    const page = await get(s, at + path);
    assertEquals(await page.text(), "historic");
    assertEquals(page.headers.get("X-Robots-Tag"), "noindex, nofollow, noarchive");
    const policy = page.headers.get("Content-Security-Policy")!;
    assert(policy.includes("default-src 'none'") && policy.includes("form-action 'none'") && !policy.includes("script-src"));
  }
  assertEquals((await get(s, at + "/", "HEAD")).status, 200);
  assertEquals((await get(s, at + "/", "POST")).status, 405);
  assertEquals((await get(s, `https://${ORG}/old/`)).status, 404);
  assertEquals((await get(s, at + "/setup")).status, 404);
  assertEquals((await get(s, `https://${HOME}/img/old-hero-dark.webp`)).headers.get("X-Robots-Tag"), "noindex, nofollow, noarchive");
  assertEquals((await get(s, `https://${HOME}/`)).headers.get("X-Robots-Tag"), null);
});

Deno.test("site: all translations keep the interactive workbench and its local artwork intact", async () => {
  const source = "partials/showcase.html";
  const raw = await Deno.readTextFile(new URL(`../site/io/${source}`, import.meta.url));
  const attributes = (html: string, name: string) =>
    [...html.matchAll(new RegExp(` ${name}="([^"]+)"`, "g"))].map((match) => match[1]).sort();
  const files = attributes(raw, "data-print");
  assertEquals(files, ["guide", "map", "poster"]);
  assertEquals(attributes(raw, "data-caption-for"), files);
  assertEquals(attributes(raw, "data-file"), files);
  const views = ["activity", "files", "preview", "studio"];
  assertEquals(attributes(raw, "data-panel"), views);
  assertEquals(attributes(raw, "data-view-panel"), views);
  assertEquals(attributes(raw, "aria-controls"), views.map((v) => `demo-${v}`));
  assertEquals(attributes(raw, "aria-labelledby"), views.map((v) => `tab-${v}`));
  assertEquals(attributes(raw, "data-scenario"), ["code", "data", "walk"]);
  assertEquals(attributes(raw, "data-choice"), ["approve", "revise"]);
  assertEquals(attributes(raw, "data-asset"), ["csv", "diff", "memo", "tests"]);
  for (const asset of attributes(raw, "data-open")) assert(attributes(raw, "data-asset").includes(asset));
  for (const project of attributes(raw, "data-scenario")) {
    const log = raw.split(`<ol data-project="${project}"`)[1].split("</ol>")[0];
    assertEquals(log.match(/<li>/g)?.length, 3, project);
    for (const card of ["decision", "outcome"]) {
      const panel = raw.split(`class="${card} artifact"`)[1].split(`data-project="${project}"`)[1].split("</div>")[0];
      assertEquals(attributes(panel, "data-version"), ["original", "revised"]);
    }
  }
  for (const { code } of TARGET_LOCALES) {
    const catalog: LocaleCatalog = JSON.parse(await Deno.readTextFile(new URL(`../site/i18n/${code}.json`, import.meta.url)));
    const { html } = await processHtml(source, raw, ({ key, hash }) => {
      const entry = catalog.entries[key];
      assert(entry?.text && !entry.stale && entry.hash === hash, `${code} ${key}`);
      return entry.text;
    });
    for (const attr of ["data-scenario", "data-project", "data-version", "data-asset", "data-view-panel", "data-choice", "data-file", "data-print", "src", "data-tone-choice"]) {
      assertEquals(attributes(html, attr), attributes(raw, attr), `${code} ${attr}`);
    }
    assert(!/<(script|form|iframe)\b|\s(?:onclick|style)=/i.test(html), "The showcase is a local example");
  }
});

Deno.test("site: the teams explorer connects each device, runtime and workspace control to a local description", async () => {
  const source = "pages/teams.html";
  const raw = await Deno.readTextFile(new URL(`../site/io/${source}`, import.meta.url));
  const pages = [raw];
  for (const { code } of TARGET_LOCALES) {
    const catalog: LocaleCatalog = JSON.parse(await Deno.readTextFile(new URL(`../site/i18n/${code}.json`, import.meta.url)));
    const { html } = await processHtml(source, raw, ({ key, hash }) => {
      const entry = catalog.entries[key];
      assert(entry?.text && !entry.stale && entry.hash === hash, `${code} ${key}`);
      return entry.text;
    });
    pages.push(html);
  }
  for (const html of pages) {
    const controls = [...html.matchAll(/<button [^>]*aria-controls="([^"]+)"/g)].map((m) => m[1]);
    assertEquals(controls, ["devices", "runtime", "workspace"]);
    for (const id of controls) {
      const detail = html.split(`<div id="${id}">`)[1].split("</div>")[0];
      assert(detail.includes("<h3>") && detail.includes('href="{{root}}') && !detail.includes(" hidden"));
    }
    assert(html.includes("Blackwell") && html.includes("aya.io.harbor.example"));
    assert(html.includes('aria-live="polite"') && !/<(script|form|iframe)\b/i.test(html));
  }
});

Deno.test("site: setup tabs use the shipped extension names and keep commands intact across translations", async () => {
  const source = "pages/download.html";
  const raw = await Deno.readTextFile(new URL(`../site/io/${source}`, import.meta.url));
  const commands = (html: string) =>
    [...html.matchAll(/<pre>(.*?)<\/pre>\s*<button [^>]*data-command/g)].map((m) => m[1].replaceAll(/<\/?span>/g, ""));
  const expected = ["shasum -a 256", "sha256sum", "Get-FileHash"].flatMap((cmd) =>
    ["chrome", "firefox"].map((browser) =>
      `${cmd} {{zipPrefix}}-${browser}.zip` + (cmd === "Get-FileHash" ? " -Algorithm SHA256" : "")
    )
  );
  expected.push("chrome://extensions", "about:debugging#/runtime/this-firefox", "uname -rm &amp;&amp; ls -l /dev/kvm");
  assertEquals(commands(raw), expected);
  for (const { code } of TARGET_LOCALES) {
    const catalog: LocaleCatalog = JSON.parse(await Deno.readTextFile(new URL(`../site/i18n/${code}.json`, import.meta.url)));
    const { html } = await processHtml(source, raw, ({ key }) => catalog.entries[key].text);
    assertEquals(commands(html), expected);
    for (const os of ["linux", "macos", "windows", "browser"]) {
      assert(html.includes(`aria-controls="${os}"`) && html.includes(`id="${os}" class="platform-guide"`));
    }
    for (const id of ["releases", "troubleshooting"]) assert(html.includes(`id="${id}"`));
    for (const browser of ["chrome", "firefox"]) assert(html.includes(`href="{{zipRoot}}io-${browser}.zip"`));
  }
});

Deno.test("site: each social card has a localized standalone SVG and a 1200 by 630 PNG", async () => {
  const vectors = new Set<string>(), rasters = new Set<string>();
  for (const { code } of LOCALES) {
    for (const page of cardPages) {
      const svg = cardSvg(page, code);
      assert(svg.includes('viewBox="0 0 1200 630"') && svg.includes(`lang="${code}"`));
      assert(!/<script|<image|\{\{|(?:href|src)="(?!#)/i.test(svg));
      const lines = [...svg.matchAll(/<text x="108" [^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);
      assertEquals(lines.length, 2);
      const copy = lines.join("");
      assert(code === "ru" ? /[а-я]/i.test(copy) : code === "zh" ? /\p{Script=Han}/u.test(copy) : /[a-z]/i.test(copy));
      vectors.add(copy);
      const png = await Deno.readFile(new URL(`../site/io/cards/${page}-${code}.png`, import.meta.url));
      const header = new DataView(png.buffer, png.byteOffset, png.byteLength);
      assertEquals([header.getUint32(0), header.getUint32(16), header.getUint32(20)], [0x89504e47, 1200, 630]);
      assert(png.length < 512 * 1024, "Social previews should stay below 512 KiB");
      rasters.add(String(new Uint8Array(await crypto.subtle.digest("SHA-256", png))));
    }
  }
  assertEquals([vectors.size, rasters.size], [9, 9]);
});

Deno.test("site: private hardware sizing uses daily input volume and charges the purchase only once", () => {
  const low = estimate(5, 1, 8);
  assertEquals([low.tier, low.price, low.breakEven], [0, 6000, null]);
  assert(low.cloud < low.power);
  assertEquals(estimate(25, 5, 40).tier, 0);
  assertEquals(estimate(26, 5, 40).tier, 1);
  assertEquals(estimate(50, 10, 80).tier, 1);
  assertEquals(estimate(51, 10, 80).tier, 2);
  assertEquals(estimate(5, 5, 32).breakEven, null); // Positive savings, outside the 36-month horizon.
  const team = estimate(20, 12, 64);
  assertEquals([team.price, team.power, team.cloud, team.breakEven], [24000, 115.2, 1140.48, 24]);
  assertEquals(team.spend(0), { api: 0, own: team.price });
  assert(Math.abs(team.local * 36 - team.spend(36).own) < 1e-8);
  assert(team.spend(23).api < team.spend(23).own && team.spend(24).api >= team.spend(24).own);
  const high = estimate(100, 40, 256);
  assertEquals([high.tier, high.price, high.breakEven], [2, 72000, 2]);
});

/** Apply the same segment keys as the build, including front matter and attributes. */
async function localizedFragment(source: string, code: string) {
  const raw = await Deno.readTextFile(new URL(`../site/io/${source}`, import.meta.url));
  if (code === "en") return raw;
  const catalog: LocaleCatalog = JSON.parse(await Deno.readTextFile(new URL(`../site/i18n/${code}.json`, import.meta.url)));
  return (await processHtml(source, raw, ({ key, hash }) => {
    const entry = catalog.entries[key];
    assert(entry?.text && !entry.stale && entry.hash === hash, `${code} ${key}`);
    return entry.text;
  })).html;
}

Deno.test("site: the assumptions table and slider limits agree with the model in every locale", async () => {
  const scenarios = [estimate(5, 1, 8), estimate(20, 12, 64), estimate(100, 40, 256)];
  for (const { code } of LOCALES) {
    const html = await localizedFragment("partials/economics.html", code);
    const sliders = [...html.matchAll(/<input id="(\w+)" type="range" min="(\d+)" max="(\d+)"/g)];
    assertEquals(sliders.map((m) => m.slice(1)), [
      ["seats", "5", "100"], ["workflows", "1", "40"], ["depth", "8", "256"], ["month", "0", "36"],
    ]);
    for (const [, id] of sliders) assert(html.includes(`<label for="${id}">`), id);
    const table = html.split("<details>")[1].split("</details>")[0];
    const rows = [...table.matchAll(/<tr><th scope="row">.+?<\/th><td>.+?<\/td><td>\$([\d,]+)<\/td><td>([\d,]+) W<\/td>/g)];
    assertEquals(rows.length, scenarios.length);
    for (const model of scenarios) {
      const [, price, watts] = rows[model.tier];
      assertEquals(Number(price.replaceAll(",", "")), model.price);
      assertEquals(Number(watts.replaceAll(",", "")) / 1000 * 720 * 0.16, model.power);
    }
  }
});

Deno.test("site: the local handbook serves seven linked guides with translated metadata and intact commands", async () => {
  const ids = ["quickstart", "shore", "cora", "studio", "shortcuts", "appliances", "troubleshooting"];
  const titles = new Set(), descriptions = new Set();
  for (const { code, prefix } of LOCALES) {
    const html = await localizedFragment("docs/index.html", code);
    const route = `${prefix}/docs/`;
    const server = store({ [`/home${route}index.html`]: html });
    const response = await get(server, `https://${HOME}${route}#shortcuts`);
    assertEquals([response.status, await response.text()], [200, html]);
    titles.add(html.match(/^title: (.+)$/m)![1]);
    descriptions.add(html.match(/^description: (.+)$/m)![1]);
    const nav = html.split("<nav ")[1].split("</nav>")[0];
    assertEquals([...nav.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]), ids);
    assertEquals([...html.matchAll(/<article id="([^"]+)">/g)].map((m) => m[1]), ids);
    for (const [, target] of html.matchAll(/href="#([^"]+)"/g)) assert(html.includes(`id="${target}"`), target);
    for (const id of ids) {
      const article = html.split(`<article id="${id}">`)[1].split("</article>")[0];
      assert(/<h2>.+<\/h2>/.test(article) && /<section id="[^"]+">\s*<h3>/.test(article), id);
    }
    assertEquals([...html.matchAll(/<pre><code>(.+?)<\/code><\/pre>/g)].map((m) => m[1]), [
      "uname -rm &amp;&amp; ls -l /dev/kvm", "/help", "/compact", "about:debugging#/runtime/this-firefox",
    ]);
    assert(html.includes('href="{{root}}teams/#economics"') && html.includes('for="docs-search"'));
    assert(!/<(script|form|iframe)\b|(?:src|href)="https?:/i.test(html));
  }
  assertEquals([titles.size, descriptions.size], [3, 3]);
});

Deno.test("site: the four storyboard moments preserve focus targets and the approved time in each locale", async () => {
  const surfaces = ["day-desktop", "day-island", "day-phone", "day-workbench"];
  const moments = ["day-morning", "day-helpers", "day-approval", "day-delivery"];
  for (const { code } of LOCALES) {
    const home = await localizedFragment("pages/index.html", code);
    assert(home.includes("{{> story}}") && home.includes("{{> showcase}}"));
    const html = await localizedFragment("partials/story.html", code);
    const tabs = [...html.matchAll(/role="tab" id="([^"]+)" aria-controls="([^"]+)"/g)];
    const panels = [...html.matchAll(/role="tabpanel" id="([^"]+)" aria-labelledby="([^"]+)"/g)];
    assertEquals(tabs.map((m) => m.slice(1)), surfaces.map((id, i) => [id, moments[i]]));
    assertEquals(panels.map((m) => m.slice(1)), moments.map((id, i) => [id, surfaces[i]]));
    assertEquals(html.match(/aria-selected="true"/g)?.length, 1);
    assertEquals(html.match(/<time>\d\d:\d\d<\/time>/g)?.length, 4);
    const [before, delivery] = html.split('id="day-delivery"');
    assert(/data-day-approve disabled>[^<]*18:00/.test(before));
    assert(delivery.includes("concert.svg") && delivery.includes("18:00"));
    assert(!/<(script|form|iframe)\b|(?:src|href)="https?:/i.test(html));
  }
});

Deno.test("site: the surface gallery pairs four local previews with accessible controls in each locale", async () => {
  const views = ["shore", "island", "studio", "workbench"];
  for (const { code } of LOCALES) {
    const html = await localizedFragment("showcase/index.html", code);
    const tabs = [...html.matchAll(/role="tab" id="view-(\w+)" aria-controls="(\w+)"/g)];
    assertEquals(tabs.map((m) => m.slice(1)), views.map((id) => [id, id]));
    assertEquals([...html.matchAll(/id="(\w+)" role="tabpanel" aria-labelledby="view-(\w+)"/g)].map((m) => m.slice(1)), views.map((id) => [id, id]));
    for (const [, id] of html.matchAll(/aria-controls="([^"]+)"/g)) assert(html.includes(`id="${id}"`), id);
    for (const [key, choices] of [["theme", ["navy", "daylight"]], ["device", ["desktop", "phone"]]] as const) {
      for (const [i, choice] of choices.entries()) assert(html.includes(`data-${key}="${choice}" aria-pressed="${i === 0}"`));
    }
    assert(html.includes('data-scheme="navy"') && html.includes('data-viewport="desktop"'));
    assert(!/<(script|form|iframe)\b|(?:src|href)="https?:/i.test(html));
  }
});

Deno.test("site: workflow scenarios and comparison tables stay readable without scripts in every locale", async () => {
  const cases = ["close", "pair", "local"];
  for (const { code } of LOCALES) {
    const html = await localizedFragment("compare/index.html", code);
    const tabs = [...html.matchAll(/role="tab" id="choose-(\w+)" aria-controls="trace-(\w+)"/g)];
    const panels = [...html.matchAll(/role="tabpanel" id="trace-(\w+)" aria-labelledby="choose-(\w+)">/g)];
    for (const controls of [tabs, panels]) assertEquals(controls.map((m) => m.slice(1)), cases.map((id) => [id, id]));
    assertEquals(html.match(/<table /g)?.length, 2);
    assertEquals(html.match(/<th scope="col">/g)?.length, 6);
    assertEquals(html.match(/<th scope="row">/g)?.length, 7);
    for (const term of ["Blackwell", "KVM", "/work", "/shared", "docs/#pair", "teams/#economics", "showcase/"]) {
      assert(html.includes(term), code + " " + term);
    }
    assert((await localizedFragment("pages/teams.html", code)).includes('href="{{root}}compare/"'));
  }
});

// Build a fresh site without relying on a previous deploy or touching site/dist.
// Only the file names of the untracked media and release packages matter here.
async function buildForAudit(dir: string) {
  const root = decodeURIComponent(new URL("..", import.meta.url).pathname);
  const link = (path: string) => Deno.symlink(root + path, dir + "/" + path);
  await Deno.mkdir(dir + "/site/io", { recursive: true });
  await Deno.mkdir(dir + "/deploy/relay-cf", { recursive: true });
  for (const path of ["app", "src", "deploy/deployment.ts", "site/i18n", "site/org", "site/shore.css", "site/places.ts", "site/cards.ts"]) {
    await link(path);
  }
  await Deno.copyFile(root + "site/build.ts", dir + "/site/build.ts");
  for await (const entry of Deno.readDir(root + "site/io")) {
    if (!["img", "fonts", "places"].includes(entry.name)) await link("site/io/" + entry.name);
  }
  const media = JSON.parse(await Deno.readTextFile(root + "media.json"));
  for (const path of Object.keys(media)) {
    if (!/^(site\/io\/(fonts|places|img)|app\/fonts)\//.test(path)) continue;
    const file = dir + "/" + path.replace(/^app\//, "");
    await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(file, "");
  }
  for (const path of ["deploy/relay-cf/install.sh", "io-chrome.zip", "io-firefox.zip"]) await Deno.writeTextFile(dir + "/" + path, "fixture");
  const dist = dir + "/site/dist";
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "run", "--cached-only", "--allow-read", "--allow-write=" + dist, dir + "/site/build.ts",
      "--deployment", root + "test/deployment.json", "--extension", dir, "--fonts", dir + "/fonts",
      "--io", `https://${HOME}/`, "--org", `https://${ORG}/`,
    ],
  }).output();
  assert(result.success, new TextDecoder().decode(result.stderr));
  return dist;
}

// The shared crawl checks all internal destinations and assets. Check the lab's
// controls and the relationships between its metadata and the published files.
async function checkLab(dist: string) {
  const url = `https://${ORG}/`, io = `https://${HOME}/`;
  const html = await Deno.readTextFile(dist + "/org/index.html");
  const header = html.match(/<header\b[\s\S]*?<\/header>/)?.[0] ?? "";
  const footer = html.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? "";
  assert(header.includes("<nav") && footer.includes("<nav"));
  for (const href of ["#work", "#principles", "#research", io]) assert(header.includes(`href="${href}"`), href);
  for (const path of ["privacy/", "open-source/"]) assert(html.includes(`href="${io}${path}"`), path);
  assert(footer.includes(`href="${io}"`));
  assertEquals(html.match(/<meta name="theme-color"/g)?.length, 1);
  assert(header.includes('aria-controls="sections"') && header.includes('aria-expanded="false"'));
  assertEquals(html.match(/<details>/g)?.length, 4);
  const theme = header.match(/<button\b[^>]*\bid="theme"[^>]*>/)?.[0];
  assert(theme?.includes('aria-label="Daylight"') && theme.includes('aria-pressed="false"'), "Daylight must start off");
  const stars = html.match(/<button\b[^>]*class="[^"]*\bstar\b[^"]*"[^>]*>[\s\S]*?<\/button>/g) ?? [];
  assertEquals(stars.length, 5);
  for (const name of ["Attention", "Consent", "Need-to-know", "Honesty", "Goal fidelity"]) {
    assert(stars.some((star) => star.toLowerCase().includes(name.toLowerCase())), name);
  }
  assertEquals(stars.filter((star) => star.includes('aria-pressed="true"')).length, 1);
  assertEquals(stars.filter((star) => star.includes('aria-pressed="false"')).length, 4);
  assert(/<[^>]+id="signal"/.test(html) && /role="status"|aria-live="polite"/.test(html));

  // Only the stamped local script is executable. JSON-LD is inert data.
  assert(!/<style\b|\s(?:style|on\w+)\s*=|\{\{/i.test(html));
  assertEquals(html.match(/<script\b/g)?.length, 2);
  const data = html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/);
  assert(data, "Missing lab metadata");
  const info = JSON.parse(data[1]);
  assertEquals([info["@context"], info["@type"], info.name, info.url], ["https://schema.org", "ResearchOrganization", "coralinelabs", url]);
  assert(html.includes(`<meta name="description" content="${escapeAttrValue(info.description)}">`));
  for (const profile of ["https://github.com/coralinelabs", "https://huggingface.co/coralinelabs"]) {
    assert(info.sameAs.includes(profile) && footer.includes(`href="${profile}"`), profile);
  }

  const script = await Deno.readFile(dist + "/org/org.js");
  const png = await Deno.readFile(dist + "/org" + new URL(info.image).pathname);
  const stamp = async (bytes: Uint8Array<ArrayBuffer>) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].slice(0, 5).map((b) => b.toString(16).padStart(2, "0")).join("");
  const src = `./org.js?v=${await stamp(script)}`;
  assert(html.includes(`src="${src}"`));
  assertEquals(info.image, `${url}img/lab-${await stamp(png)}.png`);
  assert(html.includes(`<meta property="og:image" content="${info.image}">`));
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  assertEquals([view.getUint32(0), view.getUint32(16), view.getUint32(20)], [0x89504e47, 1200, 630]);

  const s = store({ "/org/index.html": html, "/org/org.js": "lab" });
  const csp = (await get(s, url)).headers.get("Content-Security-Policy")!;
  assert(!/https?:|unsafe-|\*/.test(csp) && csp.includes("script-src 'self'") && csp.includes("style-src 'self'"), csp);
  assertEquals(await (await get(s, new URL(src, url).href)).text(), "lab");
  assertEquals((await get(s, new URL(src, io).href)).status, 404);
}

Deno.test("site: all built documents have local assets, working links, landmarks and consistent social metadata", async () => {
  const scratch = decodeURIComponent(new URL("../site/.review", import.meta.url).pathname);
  await Deno.mkdir(scratch, { recursive: true });
  const dir = await Deno.makeTempDir({ dir: scratch, prefix: "audit-" });
  try {
    const dist = await buildForAudit(dir);
    const { documents, errors } = await auditSite(dist, HOSTS);
    assertEquals(errors, []);
    await checkLab(dist);
    const indexed = new Set<string>();
    const read = (file: string) => Deno.readTextFile(dist + "/" + file);
    for (const file of documents) {
      const head = (await read(file)).split("</head>")[0];
      assert(!/\{\{|undefined/.test(head), file);
      const [, siteName, language, part] = file.match(/^(\w+)\/(?:(ru|zh)\/)?(.*)$/)!;
      const code = language || "en", prefix = language ? "/" + code : "";
      const host = siteName === "org" ? ORG : HOME;
      const route = siteName === "scenes" ? "" : part.replace(/index\.html$/, "");
      const url = `https://${host}` + (route === "app/" ? `/app/?lang=${code}` : `${prefix}/${route}`);
      const noindex = ["app/", "404.html", "old/"].includes(route);
      assertEquals(head.includes('name="robots" content="noindex'), noindex, file);
      if (!noindex) indexed.add(url);
      assert(head.includes(`<html lang="${code === "zh" ? "zh-Hans" : code}">`), file);
      assert(head.includes(`<link rel="canonical" href="${url}">`), file);
      const titles = [...head.matchAll(/<title>([^<]+)<\/title>/g)];
      assertEquals(titles.length, 1, file);
      const tags = [...head.matchAll(/<meta (?:name|property)="(description|og:[^"]+|twitter:[^"]+)" content="([^"]+)">/g)];
      const meta = new Map(tags.map((m) => [m[1], m[2]]));
      assertEquals(meta.size, tags.length, file);
      const title = titles[0][1], description = meta.get("description");
      assert(description && title.trim(), file);
      for (const value of [title, description]) {
        if (code === "ru") assert(/\p{Script=Cyrillic}/u.test(value), file);
        if (code === "zh") assert(/\p{Script=Han}/u.test(value), file);
      }
      assertEquals(meta.get("og:url"), url, file);
      assertEquals(meta.get("og:locale"), { en: "en_US", ru: "ru_RU", zh: "zh_CN" }[code], file);
      assertEquals(meta.get("twitter:card"), "summary_large_image", file);
      const image = meta.get("og:image");
      assert(image?.startsWith(`https://${host}/img/`) && image.endsWith(".png") && meta.get("og:image:alt"), file);
      for (const network of ["twitter", "og"]) {
        assertEquals(meta.get(network + ":title"), title, file);
        assertEquals(meta.get(network + ":description"), description, file);
        assertEquals(meta.get(network + ":image"), image, file);
        assertEquals(meta.get(network + ":image:alt"), meta.get("og:image:alt"), file);
      }
    }
    for (const { prefix } of LOCALES) {
      for (const page of ["", "docs/", "showcase/", "compare/"]) assert(indexed.has(`https://${HOME}${prefix}/${page}`));
      const compare = await read("home" + prefix + "/compare/index.html");
      assertEquals(compare.match(/<td data-label="[^"]+">/g)?.length, 14);
    }
    for (const [folder, host] of Object.entries(HOSTS)) {
      const xml = await read(folder + "/sitemap.xml");
      const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
      assertEquals(urls, [...indexed].filter((url) => new URL(url).host === host).sort());
      assert((await read(folder + "/robots.txt")).includes(`Sitemap: https://${host}/sitemap.xml`));
    }

    // Prove the crawler rejects broken references, including cross-page anchors,
    // CSS requests, and any inline style/script/event-handler CSP violations.
    await Deno.writeTextFile(dist + "/home/probe.html", `<html lang="en"><h1>One</h1><h1>Two</h1>
      <a href="/zh/docs/#absent">Missing</a><img srcset="/lost.png 1x, //cdn.example/art.jpg 2x">
      <button aria-controls="absent" style="color:red" onclick="alert(1)">Open</button>
      <script>alert(1)</script><style>body {background:url(https://cdn.example/paper)}</style></html>`);
    const issues = (await auditSite(dist, HOSTS)).errors.join("\n");
    for (const expected of ["<main>", "<h1>", "aria-controls", "/zh/docs/#absent", "lost.png", "cdn.example/art.jpg", "cdn.example/paper", "inline <style> violates CSP", "inline style attribute violates CSP", "inline event handler onclick violates CSP", "inline <script> violates CSP"]) {
      assert(issues.includes(expected), expected);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
