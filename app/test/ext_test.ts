// The extension's parts that need no browser (SPEC §16): which web address is the app's and what is taken from it,
// the one thing the extension's page takes from its own address, the manifest (what browser use takes, per browser), the
// package whose bytes depend on its files alone, the icons, and Io's own codes, which the reader never gives the agent.
// What needs a browser is in test/ext.
import { assert, assertEquals } from "../../test/assert.ts";
import { NoAnswer, NotSent } from "../../src/core/client.ts";
import { failure, Glance, rebuilt } from "../src/remote.ts";
import { NAME } from "../../src/core/setup.ts";
import { appAddress, appLanguage, pairingIn, type Site } from "../ext/address.ts";
import { IO_CODE } from "../ext/codes.ts";
import { type Build, manifest, manifestLocales, POLICY } from "../ext/manifest.ts";
import { crc32, unzip, zip } from "../ext/zip.ts";
import { browserCommand } from "../src/connect.ts";
import { addressOf, DOMAIN, EXTENSION, nameIn, RELAY } from "../src/target.ts";

Deno.test("the extension distinguishes unsent input from a request that might still arrive", () => {
  assert(rebuilt(failure(new NotSent())) instanceof NotSent);
  assert(rebuilt(failure(new NoAnswer())) instanceof NoAnswer);
});

const here = decodeURIComponent(new URL(".", import.meta.url).pathname), LAB: Site = { home: "io.example", name: NAME.source };
/** What these tests read of a manifest. */
interface Manifest {
  manifest_version: number;
  name: string;
  version: string;
  action: { default_popup?: string; default_title: string };
  background: { service_worker: string; scripts: string[] };
  content_scripts: { matches: string[]; js: string[]; run_at: string }[];
  content_security_policy: { extension_pages: string };
  cross_origin_opener_policy: { value: string };
  incognito: string;
  [other: string]: unknown;
}
/** That something is refused: it throws. */
function refused(fn: () => unknown, what: string): void {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  assert(threw, `not refused: ${what}`);
}
const hex = async (b: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource)), (c) => c.toString(16).padStart(2, "0")).join("");

Deno.test("extension: the app's web address is /app or /app/ at the homepage or at a name's address, and nothing longer; one thing is taken from it, a name spelled as one", () => {
  const read = (address: string, site = LAB) => appAddress(address, site);
  // the app's address: no name, or the name to claim
  for (const yes of ["https://io.example/app", "https://io.example/app/", "https://ada.io.example/app/", "https://io.example/app/#pair=anything", "https://io.example:443/app"]) assertEquals(read(yes), "", yes);
  assertEquals([read("https://io.example/app/?name=ada"), read("https://io.example/app?name=ada-2&x=1#f"), read("https://bob.io.example/app/?name=ada")], ["ada", "ada-2", "ada"]);
  // a name that is not spelled as one is not taken, and the address is the app's all the same
  for (const none of ["Ada", "a", "ab", "-ada", "ada-", "ada.b", "ada b", "<b>", "a".repeat(33), "ada%00", "ада"]) assertEquals(read(`https://io.example/app/?name=${encodeURIComponent(none)}`), "", none);
  assertEquals(read("https://io.example/app/?name=ada&name=bob"), "ada", "the first, as the browser reads an address");
  // what the manifest's pattern also matches, and what only looks like the address: not the app's
  for (
    const no of [
      "https://io.example/application", "https://io.example/app/x", "https://io.example/app.svg", "https://io.example/app//", "https://io.example/APP", "https://io.example/",
      "https://io.example/x/../apps", "http://io.example/app", "https://io.example:8443/app", "https://io.example.example.org/app", "https://example.org/app", "https://lab.example/app",
      "https://a.b.io.example/app", "https://Ada_.io.example/app", "https://xio.example/app", "chrome-extension://abcdefghijklmnopabcdefghijklmnop/app", "about:blank", "not an address", "",
    ]
  ) assertEquals(read(no), undefined, no);
  // (a path the browser itself makes into /app/ is /app/: the address is read as the browser reports it)
  assertEquals(read("https://io.example/x/../app/"), "");
  // a build for tests: one origin on this computer stands for the address, and the lab's own is then not it
  const test: Site = { home: "io.example", name: NAME.source, origin: "http://127.0.0.1:9441" };
  assertEquals([read("http://127.0.0.1:9441/app/?name=ada", test), read("http://127.0.0.1:9441/app", test)], ["ada", ""]);
  for (const no of ["http://127.0.0.1:9442/app", "http://localhost:9441/app", "https://io.example/app", "http://127.0.0.1:9441/application"]) assertEquals(read(no, test), undefined, no);
});

Deno.test("Io Next: only the preview host's /open address opens the preview, leaving /app to Io", () => {
  const site = { ...LAB, next: true };
  for (const url of ["https://next.io.example/open", "https://next.io.example/open/"]) {
    assertEquals(appAddress(url, LAB), undefined);
    assertEquals(appAddress(url, site), "");
    assertEquals(appAddress(url + "?name=ada#pair=example", site), "ada");
    assertEquals(appAddress(url + "?name=bad.name", site), "");
  }
  for (const no of [
    "https://next.io.example/app/", "https://io.example/app/", "https://io.example/open/", "https://ada.io.example/open/",
    "http://next.io.example/open", "https://next.io.example:8443/open", "https://test@next.io.example/open",
    "https://next.io.example/opened", "https://next.io.example/open/x", "https://next.io.example/open//",
  ]) assertEquals(appAddress(no, site), undefined, no);
});

Deno.test("Io Next: separate identity and launch address, no competing shortcut, same release policy and permissions", () => {
  const build = { home: "io.example", gecko: "io@io.example", test: false, next: true };
  for (const firefox of [true, false]) {
    const stable = manifest({ ...build, firefox, next: false });
    const preview = manifest({ ...build, firefox }) as unknown as Manifest;
    assertEquals([preview.name, preview.action.default_title, preview.version], ["Io Next", "Io Next", "0.4.0.13"]);
    assertEquals(preview.content_scripts, [{ matches: ["https://next.io.example/open*"], js: ["opener.js"], run_at: "document_start" }]);
    assertEquals(preview.commands, { "stop-cora": { description: "__MSG_stopBrowser__" } });
    assertEquals(stable.commands, { "stop-cora": { suggested_key: { default: "Alt+Shift+X" }, description: "__MSG_stopBrowser__" } });
    assertEquals(preview.content_security_policy, { extension_pages: POLICY });
    for (const key of ["permissions", "host_permissions", "optional_host_permissions", "cross_origin_opener_policy"]) assertEquals(preview[key], stable[key]);
    if (firefox) {
      assertEquals((preview.sidebar_action as { default_title: string }).default_title, "Io Next");
      assertEquals((preview.browser_specific_settings as { gecko: { id: string } }).gecko.id, "next-io@io.example");
    }
  }
  refused(() => manifest({ ...build, test: true }), "local relay in a preview");
  refused(() => manifest({ ...build, address: "http://127.0.0.1:9441" }), "local opener in a preview");
});

Deno.test("extension: one supported language can accompany the name only at the validated opener", () => {
  for (const lang of ["en", "ru", "zh"]) {
    const url = "https://io.example/app/?name=ada&lang=" + lang + "#pair=example";
    assertEquals([appLanguage(url, LAB), appAddress(url, LAB), pairingIn(url)], [lang, "ada", "example"]);
    assertEquals(appLanguage("https://next.io.example/open?lang=" + lang, { ...LAB, next: true }), lang);
  }
  for (const url of ["https://elsewhere.example/app?lang=ru", "https://io.example/app/x?lang=ru", "https://name@io.example/app?lang=ru",
    "https://io.example/app?lang=ru&lang=zh", "https://io.example/app?lang=zh-Hans", "https://io.example/app?lang=ru%2f", "https://io.example/app#lang=ru"]) {
    assertEquals(appLanguage(url, LAB), undefined, url);
  }
});

Deno.test("extension: a pairing link in the app's web address is the text after #pair=, decoded, for the background to hold to a link's form", () => {
  const LINK = "io-claude://pair?relay=https%3A%2F%2Fio.example%2Frelay&box=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&code=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA";
  assertEquals([pairingIn(`https://io.example/app/#pair=${encodeURIComponent(LINK)}`), pairingIn(`https://io.example/app/?name=ada#pair=${encodeURIComponent(LINK)}`)], [LINK, LINK]);
  // (written there as it is, it is decoded all the same, as the page the lab serves reads it: the link's own form
  // takes either spelling of its relay; and the text is the background's to hold to that form, parsePairLink)
  assertEquals([pairingIn(`https://io.example/app/#pair=${LINK}`), pairingIn("https://io.example/app/#pair=nonsense")], [decodeURIComponent(LINK), "nonsense"]);
  for (const none of ["https://io.example/app/", "https://io.example/app/#x=1", "https://io.example/app/#pair=%E0%A4%A", "https://io.example/app/?pair=x"]) assertEquals(pairingIn(none), "", none);
});

Deno.test("extension: its page takes one thing from its own address, a name to claim, and the served page's build is the one the tests run", () => {
  assertEquals([nameIn("?name=ada"), nameIn("?x=1&name=ada-2"), nameIn("")], ["ada", "ada-2", ""]);
  for (const none of ["?name=Ada", "?name=a", "?name=ada.b", "?name=%3Cscript%3E", "?pair=ada", "?name="]) assertEquals(nameIn(none), "", none);
  // (no build put its mark before this code: it is the served page's, which asks its own origin; here there is no page
  // either, so no origin, and no service's domain: the source names nobody)
  assertEquals([EXTENSION, RELAY, DOMAIN, addressOf("ada")], [false, "/relay", "", "ada"]);
});

Deno.test("extension: the manifest limits browser permissions and pins the full policy for extension pages", () => {
  const release: Build = { home: "io.example", gecko: "io@io.example", test: false }, m = manifest(release) as unknown as Manifest;
  assertEquals([m.manifest_version, m.name, m.default_locale, m.description], [3, "Io", "en", "__MSG_description__"]);
  for (const language of ["en", "ru", "zh_CN"]) {
    const messages = manifestLocales[language];
    assert(messages.description.message && messages.stopBrowser.message);
  }
  assert(/^\d+(\.\d+){0,3}$/.test(m.version), "a version as both stores read one");
  // Chromium: the debugger (asked for at install, as Chrome has it), the side panel, notifications, tab groups, the session's storage
  assertEquals(m.permissions, ["debugger", "sidePanel", "notifications", "tabGroups", "storage"]);
  for (const absent of ["host_permissions", "optional_permissions", "optional_host_permissions", "web_accessible_resources", "externally_connectable", "options_page", "devtools_page", "sidebar_action"]) {
    assertEquals(m[absent], undefined, absent);
  }
  assertEquals(m.content_scripts, [{ matches: ["https://io.example/app*", "https://*.io.example/app*"], js: ["opener.js"], run_at: "document_start" }]);
  assertEquals([m.action.default_popup, (m.side_panel as { default_path: string }).default_path], ["menu.html", "panel.html"], "the toolbar button's menu, and the side panel");
  assertEquals([m.background.service_worker, m.background.scripts, m.incognito, m.cross_origin_opener_policy], ["background.js", undefined, "not_allowed", { value: "same-origin" }]);
  assertEquals(Object.keys(m.commands as object), ["stop-cora"]);
  assertEquals(m.content_security_policy, { extension_pages: POLICY });
  // Firefox: content scripts, every site only when the person first lends the browser, and the sidebar; no debugger
  const f = manifest({ ...release, firefox: true }) as unknown as Manifest;
  assertEquals((f.browser_specific_settings as { gecko: { strict_min_version: string } }).gecko.strict_min_version, "140.0");
  assertEquals([f.permissions, f.optional_host_permissions, f.background.scripts, f.background.service_worker], [["scripting", "storage", "notifications", "tabGroups"], ["<all_urls>"], ["background.js"], undefined]);
  assertEquals([f.host_permissions, f.side_panel, (f.sidebar_action as { default_panel: string }).default_panel, f.action.default_popup], [undefined, undefined, "panel.html", "menu.html"]);
  assertEquals((f.browser_specific_settings as { gecko: { data_collection_permissions: unknown } }).gecko.data_collection_permissions, { required: ["none"], optional: ["websiteContent", "browsingActivity"] });
  assertEquals(f.content_security_policy, { extension_pages: POLICY });
  // (the opener policy is Chromium's key: Firefox knows none, and showed a warning on Io in about:debugging for it.
  // There the site's handle on a tab is cut when the tab comes to the extension's own page: SPEC §16)
  assertEquals([m.cross_origin_opener_policy, f.cross_origin_opener_policy], [{ value: "same-origin" }, undefined]);
  // Pin the entire release policy independently of the manifest builder.
  assertEquals(POLICY,
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; font-src 'self'; " +
    "connect-src https: wss:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  for (const loose of ["unsafe-inline", "unsafe-eval", "http:", "*", "127.0.0.1", "localhost"]) assert(!POLICY.includes(loose), loose);
  // a build for tests: its opener at one origin of this computer, its pages may reach this computer, and its name says what it is
  const t = manifest({ ...release, test: true, address: "http://127.0.0.1:9441" }) as unknown as Manifest;
  assertEquals(t.content_scripts[0].matches, ["http://127.0.0.1:9441/app*"]);
  // (Firefox's patterns name no port, and one that does matches nothing there: its build for tests runs the opener at
  // every port of this computer, and the opener and the background hold the address to the one origin)
  assertEquals((manifest({ ...release, test: true, address: "http://127.0.0.1:9441", firefox: true }) as unknown as Manifest).content_scripts[0].matches, ["http://127.0.0.1/app*"]);
  assertEquals(t.content_security_policy.extension_pages, POLICY.replace("connect-src https: wss:", "connect-src https: wss: ws://127.0.0.1:* http://127.0.0.1:*"));
  assert(t.name !== "Io" && JSON.stringify(t.permissions) === JSON.stringify(m.permissions), "a build for tests asks for what a release asks for");
});

Deno.test("extension: the package's bytes depend on its files alone: any order in, one order out, one date, nothing else in it", async () => {
  const enc = new TextEncoder(), files = [
    { name: "manifest.json", data: enc.encode('{"name":"Io"}\n') },
    { name: "app.js", data: enc.encode("// the app\n") },
    { name: "fonts/inter.woff2", data: new Uint8Array([0, 1, 2, 255, 254]) },
    { name: "empty", data: new Uint8Array(0) },
  ];
  const a = zip(files), b = zip([...files].reverse()), again = zip(files.map((f) => ({ name: f.name, data: f.data.slice() })));
  assertEquals([await hex(b), await hex(again)], [await hex(a), await hex(a)]);
  // (its form is fixed: whoever builds a release again, with this code or a later one, is to have the same package)
  assertEquals([a.length, await hex(a)], [438, "eed6a9902543f38a828e45df4747f3accd55b5d8a03ac6e529586ad41afec0d2"]);
  const back = unzip(a);
  assertEquals(back.map((e) => e.name), ["app.js", "empty", "fonts/inter.woff2", "manifest.json"]);
  for (const e of back) assertEquals([...e.data], [...files.find((f) => f.name === e.name)!.data], e.name);
  assertEquals(crc32(enc.encode("123456789")), 0xcbf43926, "the check a zip keeps, by its own test value");
  // one more byte in a file is another package; so is another name
  assert(await hex(zip([...files.slice(0, 3), { name: "empty", data: new Uint8Array(1) }])) !== await hex(a));
  // what cannot be in a package: a name twice, a path that leaves it or is not plain, a folder as an entry
  for (const bad of [["a", "a"], ["../a"], ["/a"], ["a//b"], ["a/./b"], ["a\\b"], ["a b"], ["ä"], ["a/"], [""]]) refused(() => zip(bad.map((name) => ({ name, data: new Uint8Array(1) }))), bad.join());
  refused(() => unzip(new Uint8Array(10)), "ten bytes that are no package");
  const changed = a.slice();
  changed[40] ^= 1; // a byte of the first file, changed after the package was made
  refused(() => unzip(changed), "a package whose file no longer has the check kept for it");
});

Deno.test("extension: the icons are Io's mark as the homepage has it, at the four sizes, with nothing behind the mark", async () => {
  // the mark: one source for the homepage's tab and for the extension (site/build.ts holds it as an address)
  const site = await Deno.readTextFile(`${here}../../site/build.ts`), at = site.match(/const ICON = \(fill: string\) =>\s*`data:image\/svg\+xml,([^`]+)`/);
  assert(at, "the homepage's icon is where it was");
  // Check the original extension SVG by digest. The build uses PNG icons.
  const svg = decodeURIComponent(at[1].replace("${fill}", "3c5a94"));
  assertEquals(await hex(new TextEncoder().encode(svg)), "9b761c5ed63edc7166c7ce62da1826bf3713df28c5c97184b09708c452242595");
  for (const n of [16, 32, 48, 128]) {
    const png = await Deno.readFile(`${here}../ext/icons/${n}.png`), v = new DataView(png.buffer);
    assertEquals([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], "a PNG");
    assertEquals([v.getUint32(16), v.getUint32(20), png[24], png[25]], [n, n, 8, 6], `${n}.png: ${n} by ${n}, with transparency`);
  }
});

Deno.test("extension: the reader never gives the agent Io's own codes: a recovery code in every spelling Io takes, or cut short by a group or two, a new device's enrollment note, a link of Io's; what only looks like one is read as it is", async () => {
  // (throwaway codes: the published vectors')
  const vectors = async (file: string) => JSON.parse(await Deno.readTextFile(`${here}../../test/vectors/${file}`));
  const names = await vectors("r6-names.json"), setup = await vectors("r6-setup.json");
  type Spelled = { name: string; text: string; takes?: boolean };
  const read = (s: string) => s.replace(IO_CODE, "[Io's own code, not read]");
  /** What of a code a text still shows: its groups of four (or, for a note or a link, its first and last 24 characters; an address's from #pair=). */
  const shown = (text: string, code: string) => {
    const it = code.trim().slice(Math.max(0, code.indexOf("#pair=")));
    const pieces = /^[0-9A-Za-z\s-]+$/.test(code) ? code.replace(/[\s-]/g, "").toUpperCase().match(/.{4}/g)! : [it.slice(0, 24), it.slice(-24)];
    return pieces.filter((p) => text.toUpperCase().includes(p.toUpperCase()));
  };
  const code = names.recovery[0].code as string, groups = code.split("-");
  const recovery: string[] = [
    ...(names.spellings as Spelled[]).filter((s) => s.takes || s.name.endsWith("a group short")).map((s) => s.text),
    ...(names.recovery as { code: string }[]).map((r) => r.code),
    groups.join(" - "), groups.join("  "), groups.map((g, i) => i % 2 ? g : g.toLowerCase()).join("\t"), groups.slice(0, 7).join("-") + "\n" + groups.slice(7).join("-"),
    groups.slice(0, 12).join("-"), groups.slice(0, 13).join(""), groups.slice(0, 12).join(""), // cut short: the seed is there, or 16 bits of it are missing
  ];
  const notes = (setup.joining as Spelled[]).filter((j) => j.takes).map((j) => j.text);
  const connects = ["io-connect1.ABCDEFGH_1234567890-abcdefgh"];
  assertEquals(read("%23pair%3Dprivate"), "[Io's own code, not read]");
  const links = [setup.invitation[0].link, setup.invitation[1].address, ...(setup.invitation as Spelled[]).filter((i) => i.takes).map((i) => i.text)];
  assert(recovery.length === 16 && notes.length === 2 && links.length === 7 && notes.every((n) => n.startsWith("io-let5.")));
  for (const c of [...recovery, ...notes, ...connects, ...links]) {
    // on its own, in a sentence, and with short words close by on either side
    for (const text of [c, `Your recovery code: ${c}. Keep it safe.`, `Save this code ${c} once`, `(${c})`]) {
      const out = read(text);
      assert(out.includes("[Io's own code, not read]") && shown(out, c).length === 0, `read: ${JSON.stringify(text.slice(0, 40))}…`);
    }
  }
  assertEquals(read(`Your recovery code: ${code}. Keep it safe.`), "Your recovery code: [Io's own code, not read]. Keep it safe.");
  // a browser's request is hidden whole as its command wraps it (a last line of one character, of some, and a full
  // one), with its lines as they are or run into one, as the reader takes them; what stands around it is read
  for (const length of [2 * 512 + 1, 23_300, 4 * 512]) {
    const command = browserCommand("io-connect1.".padEnd(length, "Xy7_-a"));
    for (const text of [command, command.replace(/\s+/g, " ")]) {
      const out = read(`Paste this: ${text} Then wait for Io.`);
      assert(/^Paste this: ~\/\.io\/bin\/io connect <<'IO_REQUEST'\s\[Io's own code, not read\]\sIO_REQUEST Then wait for Io\.$/.test(out), out.slice(0, 200));
    }
  }
  // (and one with no wrapped lines takes nothing of what comes after it)
  assertEquals(read("io-connect1.ABC and more words"), "[Io's own code, not read] and more words");
  // what only looks like a code is read: a device's fingerprint and safety code, ids side by side, a hash, a key's
  // fingerprint as gpg writes it, rows of years and of short words, and a code's first eleven groups (36 bits short)
  for (const text of [
    "Fingerprint 3TMHV-ZBWSG-0WF5S-V7SYM, safety code 01234 56789 13579 24680 11223 34455 66778 89900",
    "123e4567-e89b-12d3-a456-426614174000 123e4567-e89b-12d3-a456-426614174001 c0ffee00-0000-4000-8000-000000000000",
    "sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "pub 4096R ABCD EF01 2345 6789 ABCD  EF01 2345 6789 ABCD EF01",
    "1999 2000 2001 2002 2003 2004 2005 2006 2007 2008 2009 2010 2011 2012 2013 2014",
    "ROSE LILY IRIS SAGE MINT BALM DILL LEEK KALE CORN BEAN PEAS TARO OKRA",
    groups.slice(0, 11).join("-"),
  ]) assertEquals(read(text), text);
});

Deno.test("after a silent port at reload the toolbar reconnects, ignores late replies and never repeats a call", async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "browser");
  const receive: ((m: unknown) => void)[] = [];
  let closed = 0, calls = 0;
  const connect = () => ({
    postMessage: () => calls++,
    onMessage: { addListener: (f: (m: unknown) => void) => receive.push(f) },
    onDisconnect: { addListener: () => {} },
    disconnect: () => closed++,
  });
  Object.defineProperty(globalThis, "browser", { value: { runtime: { connect } }, configurable: true });
  try {
    const menu = new Glance(() => {});
    menu.open();
    const sent = menu.call("showApp").then(() => true, () => false);
    await new Promise((done) => setTimeout(done, 3100));
    assertEquals([closed, calls, receive.length], [1, 1, 2]);
    receive[1]({ t: "state", state: { stage: { at: "none" } } });
    receive[0]({ t: "state", state: { stage: { at: "loading" } } });
    assert(!await sent);
    assertEquals(menu.stage.at, "none");
  } finally {
    if (saved) Object.defineProperty(globalThis, "browser", saved);
    else Reflect.deleteProperty(globalThis, "browser");
  }
});

Deno.test("browser consent: task first, explicit deadline, connected grants only and an immediate offline Stop", async () => {
  const { drawLend } = await import("../src/lend.ts");
  const box = { hidden: true, innerHTML: "", classList: { toggle() {} }, querySelectorAll: () => [] } as unknown as HTMLElement;
  const acts = { call: () => Promise.resolve(), lend: () => Promise.resolve() };
  const base = { name: "Cora", can: true, steps: [], elsewhere: [] };
  for (const want of [undefined, { agent: "lead", doing: "Review <notes>" }]) {
    drawLend(box, { ...base, want }, acts, { always: true, connected: true });
    const html = box.innerHTML;
    assert(!box.hidden && html.includes('solid lend-go" data-lend="task"'));
    assert(html.indexOf('data-lend="task"') < html.indexOf('data-lend="hour"'));
    assert(html.includes("one hour") && html.includes("screenshots") && !html.includes("<notes>"));
    assertEquals(html.includes('data-act="notNow"'), !!want);
    drawLend(box, { ...base, want }, acts, { always: true, connected: false });
    assert(box.hidden && !box.innerHTML);
  }
  drawLend(box, { ...base, can: false }, acts, { always: true });
  assert(box.hidden);
  drawLend(box, { ...base, can: false, grant: { task: true, until: Date.now() + 60000 } }, acts, { connected: false });
  assert(!box.hidden && box.innerHTML.includes('data-act="stopBrowser"') && !box.innerHTML.includes("data-lend"));
  drawLend(box, { ...base, elsewhere: [{ device: "other", name: "Phone", left: 90, task: true }] }, acts);
  assert(box.innerHTML.includes("Task access") && box.innerHTML.includes("2 min left") && box.innerHTML.includes("Phone"));
});
