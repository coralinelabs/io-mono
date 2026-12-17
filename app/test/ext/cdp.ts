// deno-lint-ignore-file no-explicit-any -- the DevTools protocol's messages are taken as they come
// A full Chrome with unpacked extensions in it, without a screen, driven over the DevTools protocol: its port (a
// WebSocket on 127.0.0.1) and, beside it, its pipe, which alone carries the calls about extensions (a press on a
// toolbar button, loading one, removing one). The Chrome headless shell loads
// no extension: this is Chrome for Testing's `chrome`, started with --headless=new.
//   EXT_CHROME       the browser's binary                      EXT_CHROME_LIB  libraries it lacks on this machine
//   EXT_OUT          where profiles, logs and pictures go      EXT_PORT        the first of the ports the tests use
//   EXT_CHROME_TMP   the browser's temp folder (default EXT_OUT/tmp): a short path, a socket's name goes in it
// The browser is told to reach nothing but this machine (no name resolves, its proxy is a closed port, which loopback
// goes around), and keeps what it writes beside its profile (a crash folder, caches, downloads) under EXT_OUT/home.

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const env = (name: string): string => Deno.env.get(name) ?? (() => {
  throw new Error(`${name} is not set: run this through deploy/smoke.ts with EXT_CHROME and EXT_OUT set`);
})();
export const OUT = env("EXT_OUT").replace(/\/$/, "");
/** The tests' ports on 127.0.0.1: the browser's DevTools at the first, then what each test serves. */
export const PORT = Number(Deno.env.get("EXT_PORT") ?? 9440);

type Waiter = { ok: (v: any) => void; no: (e: Error) => void; method: string };

/** One way into the browser: calls answered by their number, and what it says by itself. */
export class Conn {
  #id = 0;
  #waiting = new Map<number, Waiter>();
  #heard: ((m: any) => void)[] = [];
  closed = false;
  constructor(private out: (s: string) => void) {}
  take(text: string): void {
    const m = JSON.parse(text);
    if (m.id === undefined) return void [...this.#heard].forEach((h) => h(m));
    const w = this.#waiting.get(m.id);
    this.#waiting.delete(m.id);
    if (m.error) w?.no(new Error(`${w.method}: ${m.error.message}${m.error.data ? ` (${m.error.data})` : ""}`));
    else w?.ok(m.result);
  }
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    if (this.closed) return Promise.reject(new Error(`${method}: the browser is gone`));
    const id = ++this.#id;
    const answer = new Promise<any>((ok, no) => this.#waiting.set(id, { ok, no, method }));
    this.out(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return answer;
  }
  on(h: (m: any) => void): () => void {
    this.#heard.push(h);
    return () => void (this.#heard = this.#heard.filter((x) => x !== h));
  }
  end(): void {
    this.closed = true;
    for (const w of this.#waiting.values()) w.no(new Error(`${w.method}: the browser is gone`));
    this.#waiting.clear();
  }
}

// every browser this process started and has not ended: none outlives it. `ending`: what else a check started that
// must end with the process (a relay, a box), done at once and without waiting when the process is told to stop.
const running = new Set<Browser>();
export const ending: (() => void)[] = [];
const endAll = () => {
  running.forEach((b) => b.kill());
  for (const end of ending.splice(0)) {
    try {
      end();
    } catch { /* it was gone */ }
  }
};
globalThis.addEventListener("unload", endAll);
globalThis.addEventListener("error", endAll);
globalThis.addEventListener("unhandledrejection", endAll);
for (const sig of ["SIGINT", "SIGTERM"] as const) Deno.addSignalListener(sig, () => (endAll(), Deno.exit(130)));

export interface Launch {
  exts: string[]; // unpacked extensions, by folder
  profile?: string; // a profile to go on with (default: a new one)
  flags?: string[]; // more of the browser's own switches (a screen of two pixels to one, say)
}

export class Browser {
  proc!: Deno.ChildProcess;
  pid = 0;
  ended = false;
  cdp!: Conn; // over the port
  pipe!: Conn; // over the pipe: Extensions.*
  profile = "";
  said = ""; // what the browser wrote to its error output
  gone: Promise<void> = Promise.resolve();
  static #n = 0;

  static async launch(o: Launch): Promise<Browser> {
    const b = new Browser(), chrome = env("EXT_CHROME"), tmp = (Deno.env.get("EXT_CHROME_TMP") ?? `${OUT}/tmp`).replace(/\/$/, ""), home = `${OUT}/home`;
    // (a socket's name is at most 107 bytes, and the browser puts one some 46 bytes below its temp folder)
    if (tmp.length > 60) throw new Error(`the browser's temp folder is too long a path for the socket it puts there (${tmp}): set EXT_CHROME_TMP to a short one`);
    b.profile = o.profile ?? `${OUT}/profiles/${Date.now().toString(36)}-${++Browser.#n}`;
    for (const d of [tmp, home, b.profile]) await Deno.mkdir(d, { recursive: true });
    const args = [
      "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--mute-audio", "--window-size=1280,800",
      `--user-data-dir=${b.profile}`, `--remote-debugging-port=${PORT}`, "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
      ...(o.exts.length ? [`--load-extension=${o.exts.join(",")}`] : []),
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--proxy-server=http://127.0.0.1:9",
      "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-default-apps", "--no-pings",
      "--disable-domain-reliability", "--disable-breakpad", "--disable-features=MediaRouter,OptimizationHints,Translate",
      ...(o.flags ?? []),
      "about:blank",
    ];
    // The browser's DevTools pipe is its descriptors 3 and 4, and a process is started here with three: so the pipe
    // is two named ones in the scratch folder, which a shell opens as 3 and 4 before it becomes the browser.
    const pipes = `${b.profile}.pipe`;
    await Deno.remove(pipes, { recursive: true }).catch(() => {});
    await Deno.mkdir(pipes, { recursive: true });
    if (!(await new Deno.Command("mkfifo", { args: ["-m", "600", `${pipes}/to`, `${pipes}/from`], stderr: "inherit" }).output()).success) throw new Error("cannot make the browser's pipe (mkfifo)");
    b.proc = new Deno.Command("/bin/sh", {
      args: ["-c", 'to=$1 from=$2; shift 2; exec "$0" "$@" 3<>"$to" 4<>"$from"', chrome, `${pipes}/to`, `${pipes}/from`, ...args],
      env: { LD_LIBRARY_PATH: Deno.env.get("EXT_CHROME_LIB") ?? "", HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: `${home}/.config`, XDG_CACHE_HOME: `${home}/.cache`, XDG_DATA_HOME: `${home}/.local/share` },
      stdin: "null", stdout: "null", stderr: "piped",
    }).spawn();
    b.pid = b.proc.pid;
    running.add(b);
    b.gone = b.proc.status.then(() => void (b.ended = true, running.delete(b)));
    const dec = new TextDecoder(), enc = new TextEncoder();
    void (async () => {
      for await (const d of b.proc.stderr) b.said += dec.decode(d, { stream: true });
    })().catch(() => {});
    // (this end writes into one and reads from the other. The one it reads is opened for reading alone, which waits
    // until the browser's side has it open: a browser that never came that far is not waited for)
    const to = await Deno.open(`${pipes}/to`, { read: true, write: true });
    const reading = Deno.open(`${pipes}/from`, { read: true });
    void b.gone.then(() => Deno.open(`${pipes}/from`, { read: true, write: true })).then((f) => f.close(), () => {});
    const from = await reading;
    if (b.ended) throw new Error(`the browser ended at once: ${b.said.slice(0, 1500)}`);
    // the pipe: each message is JSON ended by a zero byte, written whole and one after the other
    let last: Promise<void> = Promise.resolve();
    const put = async (bytes: Uint8Array) => {
      for (let at = 0; at < bytes.length;) at += await to.write(bytes.subarray(at));
    };
    b.pipe = new Conn((text) => void (last = last.then(() => put(enc.encode(text + "\0"))).catch(() => {})));
    void (async () => {
      let kept = new Uint8Array(0);
      for await (const d of from.readable) {
        const all = new Uint8Array(kept.length + d.length);
        all.set(kept), all.set(d, kept.length);
        kept = all;
        for (let i = kept.indexOf(0); i >= 0; i = kept.indexOf(0)) {
          const text = dec.decode(kept.subarray(0, i));
          kept = kept.slice(i + 1);
          b.pipe.take(text);
        }
      }
    })().catch(() => {}).finally(() => {
      b.pipe.end();
      for (const f of [to, from]) {
        try {
          f.close();
        } catch { /* closed with its stream */ }
      }
    });
    // the port
    let url = "";
    for (let i = 0; i < 300 && !url; i++) {
      await sleep(50);
      url = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json()).then((v) => v.webSocketDebuggerUrl, () => "");
      if (b.ended) throw new Error(`the browser ended at once: ${b.said.slice(0, 1500)}`);
    }
    if (!url) throw (b.kill(), new Error(`the browser did not open its DevTools port: ${b.said.slice(0, 1500)}`));
    await Deno.remove(pipes, { recursive: true }).catch(() => {}); // (both ends hold the pipe now: its names can go)
    const ws = new WebSocket(url);
    await new Promise((ok, no) => (ws.onopen = ok, ws.onerror = () => no(new Error("cannot reach the browser"))));
    b.cdp = new Conn((s) => ws.send(s));
    ws.onmessage = (ev) => b.cdp.take(String(ev.data));
    ws.onclose = () => b.cdp.end();
    await b.cdp.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {}); // (a served download is written nowhere)
    return b;
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    return this.cdp.send(method, params, sessionId);
  }
  /** Everything the browser has open: tabs' pages, extensions' workers and pages. */
  async targets(): Promise<any[]> {
    return (await this.send("Target.getTargets")).targetInfos;
  }
  /** The first that matches, waited for. */
  async target(pred: (t: any) => boolean, ms = 10000, what = "a target"): Promise<any> {
    for (const until = Date.now() + ms;; await sleep(50)) {
      const t = (await this.targets()).find(pred);
      if (t) return t;
      if (Date.now() > until) throw new Error(`waited ${ms} ms for ${what}`);
    }
  }
  async attach(targetId: string): Promise<Page> {
    const p = new Page(this, (await this.send("Target.attachToTarget", { targetId, flatten: true })).sessionId, targetId);
    for (const d of ["Page", "Runtime", "Log"]) await p.send(`${d}.enable`).catch(() => {});
    return p;
  }
  /** A new tab, in front. */
  async tab(url = "about:blank"): Promise<Page> {
    const p = await this.attach((await this.send("Target.createTarget", { url: "about:blank" })).targetId);
    if (url !== "about:blank") await p.goto(url);
    return p;
  }
  /** The page a tab shows now, by a mark in its address, attached. */
  async page(mark: string, ms = 10000): Promise<Page> {
    return await this.attach((await this.target((t) => t.type === "page" && t.url.includes(mark), ms, `a page at ${mark}`)).targetId);
  }
  /**
   * An extension's background worker, attached (which also keeps the browser from stopping it). One that is being
   * replaced, because its extension is loading again, is waited out: the one attached is there to stay and answers.
   */
  async worker(ext: string, ms = 10000): Promise<Page> {
    const mine = (t: any) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${ext}/`);
    for (const until = Date.now() + ms;;) {
      const t = await this.target(mine, Math.max(500, until - Date.now()), `the background of ${ext}`);
      await sleep(400);
      if ((await this.targets()).some((x) => x.targetId === t.targetId)) {
        const p = new Page(this, (await this.send("Target.attachToTarget", { targetId: t.targetId, flatten: true })).sessionId, t.targetId);
        if (await Promise.race([p.send("Runtime.evaluate", { expression: "1" }).then(() => true, () => false), sleep(2500).then(() => false)])) return (await p.send("Runtime.enable"), p);
      }
      if (Date.now() > until) throw new Error(`waited ${ms} ms for the background of ${ext} to answer`);
    }
  }
  /** A person's press on an extension's toolbar button, with `page`'s tab in front. */
  async button(ext: string, page: Page): Promise<void> {
    // The call wants the tab itself, which the protocol lists apart from the page it shows. Which tab holds a page:
    // each tab is asked for what it holds, until one names this page.
    const tabs = ((await this.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos as any[]);
    for (const tab of tabs) {
      const { sessionId } = await this.send("Target.attachToTarget", { targetId: tab.targetId, flatten: true });
      const holds: string[] = [], off = this.cdp.on((m) => m.sessionId === sessionId && m.method === "Target.attachedToTarget" && holds.push(m.params.targetInfo.targetId));
      await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
      off();
      await this.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      if (holds.includes(page.targetId)) return void await this.pipe.send("Extensions.triggerAction", { id: ext, targetId: tab.targetId });
    }
    throw new Error("cannot tell which tab shows that page");
  }
  /** The extensions' page of the browser itself (chrome://extensions): how it sees an extension, and its switch for Developer mode. */
  async extensions(): Promise<Page> {
    return await this.tab("chrome://extensions");
  }
  kill(): void {
    if (this.ended) return;
    try {
      Deno.kill(this.pid, "SIGKILL");
    } catch { /* gone */ }
  }
  /** Ends the browser: asked first (so that it writes its profile out), then by its process. */
  async close(): Promise<void> {
    await Promise.race([this.send("Browser.close").catch(() => {}), sleep(2000)]);
    if (await Promise.race([this.gone.then(() => true), sleep(8000).then(() => false)])) return void await sleep(300);
    this.kill();
    await this.gone;
  }
}

/** One page (or worker) of the browser, as a person and a debugger meet it. */
export class Page {
  /** What the page itself complained of: errors, warnings, refused loads. A test that expects none says so. */
  problems: string[] = [];
  /** Every address the page asked for, once the test has turned that on (Network.enable). */
  asked: string[] = [];
  #off: () => void;
  constructor(readonly b: Browser, readonly session: string, readonly targetId: string) {
    this.#off = b.cdp.on((m) => {
      if (m.sessionId !== session) return;
      if (m.method === "Runtime.exceptionThrown") this.problems.push(`exception: ${m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text}`);
      if (m.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(m.params.type)) this.problems.push(`console.${m.params.type}: ${m.params.args.map((a: any) => a.value ?? a.description).join(" ")}`);
      if (m.method === "Log.entryAdded" && ["error", "warning"].includes(m.params.entry.level)) this.problems.push(`${m.params.entry.source}/${m.params.entry.level}: ${m.params.entry.text}`);
      if (m.method === "Network.requestWillBeSent") this.asked.push(m.params.request.url);
    });
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    return this.b.send(method, params, this.session);
  }
  /** Evaluates in the page; a promise is waited for; what it throws is thrown here. */
  async eval(expression: string): Promise<any> {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}\n  in: ${expression.slice(0, 300)}`);
    return r.result.value;
  }
  /** The body of an async function, tried: what it returns, or the words of what it threw (a refusal is an answer too). */
  async attempt(body: string, ms = 8000): Promise<{ ok?: any; err?: string }> {
    const expression = `(async () => { try { const v = await Promise.race([(async () => { ${body} })(), new Promise((_, no) => setTimeout(() => no(new Error("no answer in ${ms} ms")), ${ms}))]);
      return { ok: v === undefined ? "(nothing)" : v }; } catch (e) { return { err: String(e && e.message !== undefined ? e.message : e) }; } })()`;
    try {
      const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      return r.exceptionDetails ? { err: `(evaluate) ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}` } : r.result.value;
    } catch (e) {
      return { err: `(protocol) ${(e as Error).message}` };
    }
  }
  /** Goes to an address as a person who types it does. Returns once the page has loaded, or the move was refused, or 10 s went by. */
  async goto(url: string): Promise<any> {
    const loaded = new Promise<void>((r) => {
      const off = this.b.cdp.on((m) => m.sessionId === this.session && m.method === "Page.loadEventFired" && (off(), r()));
      setTimeout(() => (off(), r()), 10000);
    });
    const nav = await this.send("Page.navigate", { url });
    if (!nav.errorText) await loaded;
    return nav;
  }
  async waitFor(expression: string, ms = 10000, what = expression): Promise<true> {
    for (const until = Date.now() + ms;; await sleep(50)) {
      // (between two documents an evaluation fails: asked again)
      if (await this.eval(`(() => { try { return !!(${expression}); } catch { return false; } })()`).catch(() => false)) return true;
      if (Date.now() > until) throw new Error(`waited ${ms} ms for ${what}`);
    }
  }
  /** Where the tab is: the address the browser names for it, and the document that is really there. */
  async where(): Promise<{ address: string; href: string; title: string; text: string }> {
    const address = (await this.b.targets()).find((t) => t.targetId === this.targetId)?.url ?? "(gone)";
    for (let i = 0;; i++) {
      try {
        return { address, ...await this.eval(`({ href: location.href, title: document.title, text: (document.body ? document.body.innerText : "").replace(/\\s+/g, " ").trim().slice(0, 300) })`) };
      } catch (e) {
        if (i >= 30) throw e;
        await sleep(100);
      }
    }
  }
  text(sel: string): Promise<string> {
    return this.eval(`(document.querySelector(${JSON.stringify(sel)})?.innerText ?? "").replace(/\\s+/g, " ").trim()`);
  }
  /** A picture of the page. A page that has drawn nothing has none to give: said after 3 s, not waited for. */
  async shot(file: string): Promise<boolean> {
    const png = await Promise.race([this.send("Page.captureScreenshot", { format: "png" }).then((r) => r.data as string, () => ""), sleep(3000).then(() => "")]);
    if (png) await Deno.writeFile(file, Uint8Array.from(atob(png), (c) => c.charCodeAt(0)));
    return !!png;
  }
  /** The middle of an element on the screen (`bring`: brought into view first, as a person scrolls to it). */
  async at(sel: string, bring = true): Promise<{ x: number; y: number }> {
    const at = await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; if (${bring}) el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    if (!at) throw new Error(`nothing matches ${sel}`);
    return at;
  }
  move(x: number, y: number): Promise<any> {
    return this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }
  /** A person's click with a mouse: there, down, as long as a finger takes, up. */
  async click(x: number, y: number): Promise<void> {
    await this.move(x, y);
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await sleep(60);
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }
  async clickOn(sel: string): Promise<void> {
    const { x, y } = await this.at(sel);
    await this.click(x, y);
  }
  /**
   * A press on a control that signs or moves this browser (app/src/press.ts): the control counts a press only once it
   * has been at rest where it is for half a second, so the pointer comes to it, waits, and then presses.
   */
  async pressOn(sel: string): Promise<void> {
    await this.waitFor(`document.querySelector(${JSON.stringify(sel)})`, 20000, `the control ${sel}`);
    let at = await this.at(sel);
    for (let i = 0; i < 12; i++) {
      await this.move(at.x, at.y);
      await sleep(800);
      // (what a person does too: a control that moved meanwhile is waited for again where it is now)
      const now = await this.at(sel, false);
      if (Math.abs(now.x - at.x) < 0.5 && Math.abs(now.y - at.y) < 0.5) return await this.click(now.x, now.y);
      at = now;
    }
    throw new Error(`the control ${sel} never came to rest`);
  }
  /** Types into a field as a person does: a click on it, then the text. */
  async type(sel: string, text: string): Promise<void> {
    await this.clickOn(sel);
    await this.send("Input.insertText", { text });
  }
  async key(key: "Enter" | "Escape" | "Tab"): Promise<void> {
    const code = { Enter: 13, Escape: 27, Tab: 9 }[key], text = key === "Enter" ? { text: "\r" } : {};
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: code, ...text });
    await sleep(40);
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: code });
  }
  async close(): Promise<void> {
    this.#off();
    await this.b.send("Target.closeTarget", { targetId: this.targetId }).catch(() => {});
  }
}

/** The id the browser gives an unpacked extension whose manifest names no key: from its folder's path. */
export async function idOf(folder: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(folder))).slice(0, 16);
  return [...h].map((x) => String.fromCharCode(97 + (x >> 4)) + String.fromCharCode(97 + (x & 15))).join("");
}
