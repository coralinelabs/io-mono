// After a deploy (deploy/smoke.sh): Io as a browser that has nothing of it gets it, against a box that runs on this
// computer, through the service's relay. The page at Io's own address serves no app and offers the extension; the
// extension's package is fetched from the service's page for it and held to the SHA-256 that page names; a full Chrome
// with a fresh profile adds it as Load unpacked does, opens its page by its toolbar button, is given a link to the box
// (its id at its relay) and pasted it, and is let in at the computer as the box's first device by the enrollment note
// its page then shows (SPEC §10: read off the page here, by the test, and given to `io pair` in its environment),
// says hello, has a host script approved by a press, and shows the devices. Pictures of each step go in the out folder
// (none while the note is on the page: it holds the pairing's first key). Ends with SMOKE OK, or SMOKE FAILED and 1.
//   EXT_CHROME=… [EXT_CHROME_LIB=…] EXT_OUT=<out folder> deno run -A deploy/smoke.ts <homepage> <box folder>
import { type Entry, unzip } from "../app/ext/zip.ts";
import { b64, random } from "../src/core/bytes.ts";
import { SIZE } from "../src/core/suite.ts";
import { pairLink } from "../src/core/wire.ts";

/** The note presented by a new device after its invitation is opened. */
async function enrollmentNote(p: {
  waitFor(expression: string, ms: number, what: string): Promise<unknown>;
  eval(expression: string): Promise<unknown>;
}): Promise<string> {
  const value = 'document.getElementById("g-enrollment")?.value';
  await p.waitFor(`${value}?.startsWith("io-let5.")`, 15000, "the enrollment note");
  return String(await p.eval(value));
}

/** Validate the entire file list before replacing any earlier smoke build. */
export async function extractExtension(out: string, entries: Entry[]): Promise<string> {
  await Deno.mkdir(out, { recursive: true, mode: 0o700 });
  const dir = `${await Deno.realPath(out)}/io-chrome`;
  const paths = new Set<string>();
  const files = entries.map(({ name, data }) => {
    // Only plain relative components, so joining cannot change the root on either platform.
    if (
      !/^[\x21-\x7e]+$/.test(name) || /[\\:]/.test(name) ||
      name.split("/").some((part) => !part || part.endsWith(".")) || paths.has(name)
    ) throw new Error(`Unsafe or duplicate extension entry: ${name}`);
    paths.add(name);
    return { path: dir + "/" + name, data };
  });
  try {
    await Deno.remove(dir, { recursive: true });
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  await Deno.mkdir(dir, { mode: 0o700 });
  const root = await Deno.realPath(dir);
  const separator = Deno.build.os === "windows" ? "\\" : "/";
  for (const { path, data } of files) {
    const parent = path.slice(0, path.lastIndexOf("/"));
    await Deno.mkdir(parent, { recursive: true });
    const real = await Deno.realPath(parent);
    if (real !== root && !real.startsWith(root + separator)) throw new Error("Extension path escaped the build folder");
    await Deno.writeFile(path, data, { createNew: true });
  }
  return dir;
}

if (import.meta.main) {
  const { Browser, OUT, sleep } = await import("../app/test/ext/cdp.ts");
  const [home, box] = Deno.args;
  const say = (line: string) => console.log(line);
  const hex = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource))].map((c) => c.toString(16).padStart(2, "0")).join("");
  const fail = (why: string): never => {
    say(`SMOKE FAILED: ${why}`);
    Deno.exit(1);
  };
  if (!home || !/^https?:\/\/[^/]+\/$/.test(home) || !box) fail("give the service's homepage (ending in /) and the box's folder");
  const host = new URL(home).hostname;
  // the link to the box: which box, at the relay it is reached through, as the door's pin has them (a link is an address
  // and no secret; its code only tells one link from another)
  const pin = JSON.parse(await Deno.readTextFile(`${box}/m/door/pin.json`)) as { box?: unknown; relay?: unknown };
  if (typeof pin.box !== "string" || typeof pin.relay !== "string") fail(`${box} holds no box made by demo/box.sh`);
  const link = pairLink({ relay: pin.relay as string, box: pin.box as string, code: b64(random(SIZE.id)) });

  // the pages: Io's own address serves no app, and offers the packages the page for the extension names
  const add = await (await fetch(`${home}app/`)).text();
  if (/app\.js|app\.css/.test(add) || !add.includes("io-chrome.zip")) fail(`${home}app/ is not the page for a browser without the extension (${add.slice(0, 200)})`);
  say(`${home}app/: the page for a browser without the extension, and no app`);
  const page = await (await fetch(`${home}extension/`)).text();
  const named = page.match(/<dt>io-chrome\.zip<\/dt>\s*<dd>([0-9a-f]{64})<\/dd>/)?.[1] ?? fail("the page for the extension names no SHA-256 for io-chrome.zip");
  const pkg = new Uint8Array(await (await fetch(`${home}extension/io-chrome.zip`)).arrayBuffer());
  if (await hex(pkg) !== named) fail(`io-chrome.zip is not the package its page names (${await hex(pkg)}, the page: ${named})`);
  say(`io-chrome.zip: ${pkg.length} bytes, the SHA-256 its page names (${named.slice(0, 12)}…)`);
  const dir = await extractExtension(OUT, unzip(pkg));

  // the browser: it reaches the service's host and this computer, and nothing else
  const b = await Browser.launch({ exts: [], flags: [`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${host}, EXCLUDE 127.0.0.1`, "--proxy-server=direct://"] });
  let ok = false;
  try {
    const id = (await b.pipe.send("Extensions.loadUnpacked", { path: dir })).id as string;
    const extension = `chrome-extension://${id}`;
    await b.target((t) => t.type === "service_worker" && t.url.startsWith(extension + "/"), 1500).then(() => sleep(300), () => {});
    await b.button(id, await b.tab());
    const menu = await b.page(extension + "/menu.html");
    await menu.waitFor(`document.getElementById("open") && !["", "…"].includes(document.getElementById("where").textContent)`, 10000, "the menu under the toolbar button");
    await menu.pressOn("#open");
    const p = await b.page(extension + "/app.html");
    await p.waitFor(`document.getElementById("gate") && (!document.getElementById("gate").hidden || document.getElementById("input").placeholder !== "Connecting…")`, 15000, "the app to say where this browser is");
    await p.shot(`${OUT}/1-first.png`);
    await p.waitFor(`document.getElementById("g-link")`, 10000, "a field for a pairing link");
    if (await p.eval(`!!document.getElementById("g-link").closest("details:not([open])")`)) {
      await p.clickOn("#gate details.g-alt summary");
      await p.waitFor(`document.querySelector("#gate details.g-alt").open`, 3000, "the second way in, open");
    }
    await p.pressOn("#g-link");
    await p.send("Input.insertText", { text: link });
    await p.key("Enter");
    await p.waitFor(`document.getElementById("g-join")`, 10000, "the question about the pasted link");
    await p.shot(`${OUT}/2-question.png`);
    await p.pressOn("#g-join");
    // at the computer: the note, as the person carries it there (in io pair's environment: never on a command line)
    const pair = await new Deno.Command("demo/box.sh", {
      args: ["pair", box], env: { IO_LET_NOTE: await enrollmentNote(p) }, stdin: "null", stdout: "piped", stderr: "piped",
    }).output();
    const told = new TextDecoder().decode(pair.stdout) + new TextDecoder().decode(pair.stderr);
    if (!pair.success) throw new Error(`the computer did not take the note: ${told.trim().slice(0, 300)}`);
    say(`at the computer: ${told.trim()}`);
    await p.waitFor(`document.getElementById("gate").hidden && document.getElementById("app").dataset.link === "open"`, 60000, "the page to join the box and connect");
    say("the extension's page was let in at the computer by its enrollment note, and joined the box through the service's relay");
    await p.type("#input", "hello from the smoke test");
    await p.key("Enter");
    await p.waitFor(`document.getElementById("chat").innerText.includes("hello from the smoke test")`, 15000, "the words in the conversation");
    await sleep(2000);
    await p.shot(`${OUT}/3-said.png`);
    await p.type("#input", "host echo it runs through the real relay");
    await p.key("Enter");
    await p.waitFor(`document.querySelector('.ask [data-press="run"]')`, 30000, "the card that asks");
    await p.pressOn('.ask [data-press="run"]');
    await p.waitFor(`document.querySelector(".ask .out")?.innerText.includes("it runs through the real relay")`, 30000, "what the script printed");
    await p.shot(`${OUT}/4-ran.png`);
    say("a host script approved by a press ran, and its card shows what it printed");
    await sleep(300);
    // (the settings, as a person opens them: the island, Account, Preferences)
    if (await p.eval(`document.getElementById("island").dataset.state`) !== "open") await p.clickOn("#ihead");
    await p.waitFor(`document.getElementById("island").dataset.state === "open" && document.querySelector('[data-go="account"]')`, 5000, "the island to open");
    await sleep(700);
    await p.clickOn('[data-go="account"]');
    await p.clickOn('[data-go="settings"]');
    await p.waitFor(`document.querySelector(".settings .dev .fp")`, 10000, "the devices in the settings");
    await p.shot(`${OUT}/5-devices.png`);
    if (p.problems.length) say(`the page reports: ${p.problems.join(" | ").slice(0, 800)}`);
    ok = !p.problems.length;
  } catch (e) {
    say(`(${(e as Error).message})`);
  } finally {
    await b.close();
  }
  say(ok ? "SMOKE OK" : `SMOKE FAILED (see ${OUT})`);
  Deno.exit(ok ? 0 : 1);
}
