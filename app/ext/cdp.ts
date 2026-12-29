// How a step of browser use is done in Chromium (browse.ts's driver): through the browser's debugger, in the agent's
// tabs only, with a short list of its methods and nothing else (never Network, Storage, Target, Browser, Fetch or a
// file chooser's files). The page script runs in a world of its own that the debugger makes in that tab, first on every
// new document (Page.addScriptToEvaluateOnNewDocument), and says what it says through a binding of that world alone.
// The agent's input is trusted, as a person's is: a click, keys, text, the wheel, each given a pass in the page script
// right before it, so that the person's own input stays held. A tab behind the person's is told it is in front
// (Emulation.setFocusEmulationEnabled), so that it renders and takes input; a file chooser the page opens is caught,
// and the step says that the person is to choose; a dialog of the page's waits for the agent's Enter or Escape.
//   The world has a name drawn at random for this browser's session, and a world counts only if it is an isolated one
//   of that name, in the tab's main frame, at an origin that passes: another extension's content script lives in a
//   world named after that extension, whatever that name is.
//   A tab is held only at a judged address (web.ts): one whose document changes to a refused one is out of the held
//   tabs in the turn the browser says so, and is let go without a call into its page. The debugger attaches to the
//   extension's own pages as to any page: this, the page script's own judgment and browse.ts's look keep it out.
//   Nothing asked of a page waits for ever: every call to the debugger has a deadline, after which the tab is let go
//   and the call answered so; a question of the page's that opens while a call waits ends that call.
//   What this driver remembers is gone whenever the background is started again, and what the browser keeps is not:
//   a tab is let go by its number whether or not it is remembered, and `over` goes by the browser's own list.
// A tab's address and title come from the debugger's list of what it could attach to: without the "tabs" permission
// the tabs API names none but the extension's own pages'.
import type { BrowserImage } from "../../src/core/wire.ts";
import { api } from "./browser.ts";
import type { Driver, Happened } from "./browse.ts";
import { chord } from "./keys.ts";
import { fitted } from "./picture.ts";
import { allowed, type Away, why } from "./web.ts";

/** An API namespace can exist while the browser lacks one or more required capabilities. */
export function hasDebugger(): boolean {
  const d = api?.debugger;
  return !!d && [d.attach, d.detach, d.sendCommand, d.getTargets, d.onEvent?.addListener, d.onDetach?.addListener]
    .every((method) => typeof method === "function");
}

/** Put before this script by the build: the page script, as its own file has it (app/ext/page.ts). */
declare const __IO_PAGE__: string;
const PAGE = typeof __IO_PAGE__ === "string" ? __IO_PAGE__ : "";

/** The debugger's methods this driver uses: all of them. */
const METHODS = new Set([
  "Page.enable", "Page.getFrameTree", "Page.getNavigationHistory", "Page.captureScreenshot", "Page.handleJavaScriptDialog", "Page.addScriptToEvaluateOnNewDocument",
  "Page.setInterceptFileChooserDialog", "Page.getLayoutMetrics", "Runtime.enable", "Runtime.evaluate", "Runtime.addBinding", "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent", "Input.insertText", "Emulation.setFocusEmulationEnabled",
]);

interface Held {
  name: string; // the agent's name, as the layer shows it
  frame?: string; // the tab's main frame
  url?: string; // its document's address, as the browser last said it
  world?: number; // the page script's world in it, as the debugger numbers it
  dialog?: { asks: string; leaving: boolean }; // a dialog of the page's that waits
  heard: Set<() => void>; // what waits on this tab is told when a dialog opens in it, or when it is let go
  left?: true; // let go
  asked?: true; // a call that says the tab is the agent's still is under way
  ready: Promise<void>;
}

/** How long anything asked of a page may take (a picture: longer), and how often a held tab is told it is the agent's still. */
const DEADLINE = 8000, PICTURE = 12_000, BEAT = 5000;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const GONE = "That tab is not the agent's now.";
const SILENT = "The page in that tab does not answer (its script is busy, or it waits on something): Io let the tab go. Give its handle as tab to try it again later.";
/** Thrown where a dialog of the page's is up: browse.ts asks `dialog` and says the question. */
const ASKS = "The page asks a question, and nothing reaches it until that is answered.";

export class Debugger implements Driver {
  readonly trusted = true;
  #held = new Map<number, Held>();
  #world?: string; // the page script's world's name
  #named: Promise<string>;
  #beat?: ReturnType<typeof setInterval>;

  constructor(private told: (tab: number, h: Happened) => void, private site: Away) {
    this.#named = this.#name();
    const d = api.debugger!;
    d.onEvent.addListener((src, method, params) => {
      const tab = src.tabId, h = tab === undefined ? undefined : this.#held.get(tab);
      // deno-lint-ignore no-explicit-any -- the protocol's events, taken as they come
      const p = (params ?? {}) as Record<string, any>;
      if (tab === undefined) return;
      if (!h) {
        // A tab this driver does not remember (the background was started again, and the browser kept the debugger on
        // it): Stop and Take over on its bar are heard all the same. The binding is made in the page script's world
        // alone, and the grant says whether the tab is one of the agent's (browse.ts judges every word by it).
        if (method === "Runtime.bindingCalled" && p.name === "__ioSay") this.#word(tab, p.payload);
        return;
      }
      if (method === "Runtime.executionContextCreated") {
        // (the page script's world: an isolated one of this session's name, in the main frame of a document that passes)
        const c = p.context ?? {}, origin = String(c.origin ?? "");
        const passes = /^https?:\/\//.test(origin) ? allowed(origin, this.site) : !/^[a-z-]+:\/\//.test(origin) && allowed(h.url ?? "", this.site);
        if (c.name === this.#world && c.auxData?.type === "isolated" && c.auxData?.frameId === h.frame && passes) h.world = c.id;
      } else if (method === "Runtime.executionContextsCleared") h.world = undefined;
      else if (method === "Runtime.executionContextDestroyed" && p.executionContextId === h.world) h.world = undefined;
      else if (method === "Page.frameNavigated" && !p.frame?.parentId) {
        h.frame = p.frame.id;
        h.url = String(p.frame.url ?? "");
        h.dialog = undefined;
        // (a document that is not the agent's: the tab is out of the held ones now, before anything else can be asked
        // of it, and nothing is called in its page)
        if (!allowed(h.url, this.site)) this.#drop(tab, h);
        this.told(tab, { t: "page", url: h.url });
      } else if (method === "Runtime.bindingCalled" && p.name === "__ioSay" && p.executionContextId === h.world) this.#word(tab, p.payload);
      else if (method === "Page.fileChooserOpened") this.told(tab, { t: "file" });
      else if (method === "Page.downloadWillBegin") this.told(tab, { t: "download", name: String(p.suggestedFilename ?? "a file").slice(0, 200) });
      else if (method === "Page.javascriptDialogOpening") {
        h.dialog = { asks: String(p.message ?? ""), leaving: p.type === "beforeunload" };
        this.told(tab, { t: "dialog", text: h.dialog.asks });
        for (const f of [...h.heard]) f();
      } else if (method === "Page.javascriptDialogClosed") h.dialog = undefined;
    });
    // (told of every tab the debugger leaves, remembered or not: the browser's own Cancel ends browser use, by the grant)
    d.onDetach.addListener((src, reason) => {
      if (src.tabId === undefined) return;
      const h = this.#held.get(src.tabId);
      if (h) this.#forget(src.tabId, h);
      this.told(src.tabId, { t: "gone", why: reason });
    });
  }

  /** The world's name: drawn once for this browser's session, and kept in its session storage (a background started again goes on in the same world). */
  async #name(): Promise<string> {
    const kept = (await api.storage?.session.get("world").catch(() => ({} as Record<string, unknown>)))?.world;
    if (typeof kept === "string" && /^io-[0-9a-f]{24}$/.test(kept)) return this.#world = kept;
    const drawn = `io-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
    await api.storage?.session.set({ world: drawn }).catch(() => {});
    return this.#world = drawn;
  }

  /** One of the page script's three words, from its binding. */
  #word(tab: number, payload: unknown): void {
    try {
      const said = JSON.parse(String(payload));
      if (["stop", "take", "fought"].includes(said?.t)) this.told(tab, { t: "said", what: said.t });
    } catch { /* not a word of the page script's */ }
  }

  /** The tab is no longer one of the held ones: whatever waits on it is told. */
  #forget(tab: number, h: Held): void {
    if (this.#held.get(tab) === h) this.#held.delete(tab);
    h.left = true;
    for (const f of [...h.heard]) f();
  }
  /** Out of the held ones now, and let go without a call into its page. */
  #drop(tab: number, h: Held): void {
    this.#forget(tab, h);
    void api.debugger!.detach({ tabId: tab }).catch(() => {});
  }

  /**
   * One of the debugger's methods, with a deadline. `ms`: how long it may take; a page that does not answer within it
   * is let go, and the call says so (`soft`: it is only given up). `page`: the call waits on the page's own thread,
   * so a question of the page's that opens meanwhile ends it.
   */
  async #send<T>(tab: number, method: string, params: Record<string, unknown> = {}, o: { ms?: number; soft?: boolean; page?: boolean } = {}): Promise<T> {
    if (!METHODS.has(method)) throw new Error(`${method} is not one of the methods browser use takes`);
    const h = this.#held.get(tab);
    const call = api.debugger!.sendCommand({ tabId: tab }, method, params) as Promise<T>;
    call.catch(() => {});
    let wake: (v: "late" | "heard") => void = () => {}, late = false;
    const heard = () => wake("heard");
    const timer = setTimeout(() => (late = true, wake("late")), o.ms ?? DEADLINE);
    h?.heard.add(heard);
    try {
      for (;;) {
        // (waited for anew each time round: the deadline, or a word about this tab)
        const other = new Promise<"late" | "heard">((r) => wake = r);
        if (late) wake("late");
        const first = await Promise.race([call.then((v) => ({ v })), other]);
        if (typeof first !== "string") return first.v;
        if (h?.left) throw new Error(GONE);
        if (h?.dialog) {
          // (a question is up: a call that waits on the page ends here, with the question; any other goes on)
          if (o.page || first === "late") throw new Error(ASKS);
          continue;
        }
        if (first === "heard") continue;
        if (h && !o.soft) {
          // (its page script is told to end, should the page's thread ever be free again: the debugger's last word to
          // it, which is not waited for; otherwise its layer takes itself down, page.ts)
          if (h.world !== undefined) void api.debugger!.sendCommand({ tabId: tab }, "Runtime.evaluate", { expression: "globalThis.__io && globalThis.__io.end()", contextId: h.world }).catch(() => {});
          this.#drop(tab, h);
        }
        throw new Error(SILENT);
      }
    } finally {
      clearTimeout(timer);
      h?.heard.delete(heard);
    }
  }

  attach(tab: number, name: string): Promise<void> {
    const had = this.#held.get(tab);
    if (had) return had.ready.then(() => this.call(tab, "show", had.name = name)).then(() => {});
    const h: Held = { name, heard: new Set(), ready: Promise.resolve() };
    this.#held.set(tab, h);
    h.ready = (async () => {
      const world = await this.#named;
      try {
        await api.debugger!.attach({ tabId: tab }, "1.3");
      } catch (e) {
        // (a background started again finds the browser still attached to the tab it held: it lets go and takes the tab
        // anew, so that the browser names the tab's worlds again and nothing is asked of it twice)
        if (!/already attached/i.test(String((e as Error)?.message))) throw e;
        await api.debugger!.detach({ tabId: tab }).catch(() => {});
        await api.debugger!.attach({ tabId: tab }, "1.3");
      }
      await this.#send(tab, "Page.enable");
      const frame = (await this.#send<{ frameTree: { frame: { id: string; url?: string } } }>(tab, "Page.getFrameTree")).frameTree.frame;
      h.frame = frame.id;
      h.url = String(frame.url ?? "");
      if (!allowed(h.url, this.site)) throw new Error(why(h.url));
      await this.#send(tab, "Runtime.enable");
      await this.#send(tab, "Runtime.addBinding", { name: "__ioSay", executionContextName: world });
      await this.#send(tab, "Page.addScriptToEvaluateOnNewDocument", { source: `${PAGE}\n;globalThis.__io && globalThis.__io.show(${JSON.stringify(name)});`, worldName: world, runImmediately: true });
      await this.#send(tab, "Emulation.setFocusEmulationEnabled", { enabled: true });
      await this.#send(tab, "Page.setInterceptFileChooserDialog", { enabled: true });
    })();
    this.#pulse();
    return h.ready.then(() => this.call(tab, "show", name)).then(() => {}, async (e) => {
      // (a page that asks a question is held all the same: the agent's Enter or Escape answers it)
      if (this.#held.get(tab) === h && h.dialog && !h.left) throw e;
      this.#forget(tab, h);
      await api.debugger!.detach({ tabId: tab }).catch(() => {});
      throw e;
    });
  }

  /** While a tab is held, its page script is told every few seconds that the tab is the agent's still (page.ts: its layer stays only so long). */
  #pulse(): void {
    this.#beat ??= setInterval(() => {
      if (!this.#held.size) return void (clearInterval(this.#beat), this.#beat = undefined);
      for (const [tab, h] of this.#held) {
        if (h.asked || h.dialog || h.world === undefined) continue;
        h.asked = true;
        void this.#send(tab, "Runtime.evaluate", { expression: "globalThis.__io ? (globalThis.__io.keep(), 1) : 0", contextId: h.world, returnByValue: true }, { ms: 60_000, soft: true })
          .catch(() => {}).then(() => void delete h.asked);
      }
    }, BEAT);
  }

  async release(tab: number): Promise<void> {
    const h = this.#held.get(tab);
    if (h) {
      // (the page script is told to end, and is given two seconds: a page that does not answer keeps a layer that takes
      // itself down, page.ts)
      await Promise.race([this.call(tab, "end").catch(() => {}), wait(2000)]);
      this.#forget(tab, h);
    }
    // (a tab this driver does not remember is let go of all the same, in case the browser kept the debugger on it)
    await api.debugger!.detach({ tabId: tab }).catch(() => {});
  }

  /** Lets go of every tab but `keep`, by the browser's own list of what is attached and not by what this driver remembers. */
  async over(keep: number[] = []): Promise<void> {
    const tabs = new Set(this.#held.keys());
    for (const t of await api.debugger!.getTargets().catch(() => [])) if (t.attached && t.type === "page" && t.tabId !== undefined) tabs.add(t.tabId);
    await Promise.all([...tabs].filter((t) => !keep.includes(t)).map((t) => this.release(t)));
  }

  async call<T = unknown>(tab: number, fn: string, ...args: unknown[]): Promise<T> {
    const h = this.#held.get(tab);
    if (!h) throw new Error(GONE);
    await h.ready;
    // (between two documents the page script's world is a moment away: waited for, up to a few seconds)
    for (let i = 0, put = false; i < 3; i++) {
      for (let j = 0; j < 100 && h.world === undefined && !h.left && !h.dialog; j++) await wait(40);
      if (h.left) throw new Error(GONE);
      if (h.dialog) throw new Error(ASKS);
      if (h.world === undefined) break;
      const world = h.world;
      const r = await this.#send<{ result?: { value?: { ok?: T; missing?: true } }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>(tab, "Runtime.evaluate", {
        expression: `(() => { const io = globalThis.__io; return io ? { ok: io.${fn}(${args.map((a) => JSON.stringify(a ?? null)).join(",")}) } : { missing: true }; })()`,
        contextId: world,
        returnByValue: true,
      }, { page: true }).catch((e) => (/context/i.test(String((e as Error)?.message)) ? undefined : Promise.reject(e)));
      if (!r) {
        // (that document went; the next one's world may have come meanwhile, and is kept: only the one that went is forgotten)
        if (h.world === world) h.world = undefined;
        continue;
      }
      if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "the page script failed").split("\n")[0].replace(/^Error: /, ""));
      if (!r.result?.value?.missing) return r.result?.value?.ok as T;
      if (fn === "end") return true as T; // (nothing of Io's is there)
      // The page script is not in that world: it took itself away (the debugger had not called it for a while), and is
      // put in again, once; or it judged that the document is not one of the agent's, and then the tab is let go.
      if (put) {
        this.#drop(tab, h);
        throw new Error(why(h.url ?? ""));
      }
      put = true;
      await this.#send(tab, "Runtime.evaluate", { expression: `${PAGE}\n;globalThis.__io && globalThis.__io.show(${JSON.stringify(h.name)});`, contextId: world, returnByValue: true }, { page: true })
        .catch((e) => (/context/i.test(String((e as Error)?.message)) ? undefined : Promise.reject(e)));
    }
    throw new Error("The page did not settle: look again in a moment.");
  }

  /**
   * Input, with its pass given right before it. Done when the page has taken it, or as soon as a dialog of the page's
   * opens on it: the page then waits for that dialog to be answered (the agent's Enter or Escape), and so does the
   * input's own answer from the browser, which is not waited for.
   */
  async #input(tab: number, pass: Record<string, unknown>, send: () => Promise<unknown>): Promise<void> {
    await this.call(tab, "pass", pass);
    const h = this.#held.get(tab);
    if (!h) throw new Error(GONE);
    let wake!: () => void;
    const asked = new Promise<"asked">((r) => wake = () => r("asked"));
    h.heard.add(wake);
    try {
      const sent = send();
      sent.catch(() => {});
      for (;;) {
        if (await Promise.race([sent.then(() => "sent" as const), asked]) === "sent") break;
        if (h.left) throw new Error(GONE);
        if (h.dialog) return;
        await sent; // (something else was heard: the input's own answer or its deadline says how it went)
        break;
      }
    } finally {
      h.heard.delete(wake);
    }
    await this.call(tab, "unpass").catch(() => {});
  }

  click(tab: number, x: number, y: number): Promise<void> {
    return this.#input(tab, { kind: "pointer", x, y }, async () => {
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await this.#send(tab, "Input.dispatchMouseEvent", { type, x, y, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
      }
    });
  }

  type(tab: number, text: string): Promise<void> {
    return this.#input(tab, { kind: "keys", ms: 4000 }, () => this.#send(tab, "Input.insertText", { text }));
  }

  /** A key of the list (keys.ts), with its own key code: never one the browser gives to the clipboard. */
  async key(tab: number, spelled: string): Promise<void> {
    const c = chord(spelled), modifiers = (c.alt ? 1 : 0) | (c.control ? 2 : 0) | (c.meta ? 4 : 0) | (c.shift ? 8 : 0);
    const base = { key: c.key, code: c.code, windowsVirtualKeyCode: c.keyCode, modifiers };
    await this.#input(tab, { kind: "keys" }, async () => {
      await this.#send(tab, "Input.dispatchKeyEvent", { type: c.text ? "keyDown" : "rawKeyDown", ...base, ...(c.text ? { text: c.text } : {}) });
      await this.#send(tab, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
    });
  }

  wheel(tab: number, x: number, y: number, dy: number): Promise<void> {
    return this.#input(tab, { kind: "pointer", x, y }, async () => {
      await this.#send(tab, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: dy });
      await wait(200);
    });
  }

  /**
   * A picture of the view: Io's frame and bar hidden, and what the agent is never given covered (page.ts). The
   * browser gives it at the screen's own pixels: it is drawn in the view's own measure here, and made to fit what the
   * box takes (picture.ts).
   */
  async shot(tab: number): Promise<{ image: BrowserImage; scale: number }> {
    await this.call(tab, "hide", true);
    try {
      await wait(60);
      const v = await this.call<{ w: number; h: number }>(tab, "view");
      const r = await this.#send<{ data: string }>(tab, "Page.captureScreenshot", { format: "jpeg", quality: 60 }, { ms: PICTURE, page: true });
      const { jpeg, scale } = await fitted(r.data, v.w, v.h);
      return { image: { jpeg, w: v.w, h: v.h }, scale };
    } finally {
      await this.call(tab, "hide", false).catch(() => {});
    }
  }

  /** Where a step back in the tab's own history leads: the address before this one, or none. */
  async behind(tab: number): Promise<string | undefined> {
    const h = await this.#send<{ currentIndex: number; entries: { url: string }[] }>(tab, "Page.getNavigationHistory");
    return h.entries[h.currentIndex - 1]?.url;
  }

  dialog(tab: number): { asks: string; leaving: boolean } | undefined {
    return this.#held.get(tab)?.dialog;
  }
  granted(): Promise<boolean> {
    return Promise.resolve(hasDebugger());
  }
  async tabs(): Promise<Map<number, { url: string; title: string }>> {
    const m = new Map<number, { url: string; title: string }>();
    for (const t of await api.debugger!.getTargets()) if (t.type === "page" && t.tabId !== undefined && !m.has(t.tabId)) m.set(t.tabId, { url: t.url ?? "", title: t.title ?? "" });
    return m;
  }
  async answer(tab: number, accept: boolean): Promise<void> {
    await this.#send(tab, "Page.handleJavaScriptDialog", { accept });
    const h = this.#held.get(tab);
    if (h) h.dialog = undefined;
  }
}
