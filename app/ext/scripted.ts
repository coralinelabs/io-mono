// How a step of browser use is done in Firefox (browse.ts's driver), which gives an extension no debugger and no way
// to input as a person does: the page script (page.ts) runs as a content script in the agent's tabs, put in by
// `scripting` and, while a grant stands, first on every new document (a script registered for every site but Io's own,
// which asks the background whether its tab is the agent's and does nothing more where it is not: boot.ts). The page's
// own events are made by the page script (untrusted: what a site takes only from a person is handed to them). Its
// three words (Stop, Take over, a page that fights the overlay) come as messages from that tab's own document. A
// picture is the tab's own (`tabs.captureTab`); addresses and titles are the tabs API's, for the sites granted. A
// dialog of the page's (an alert, a question) stops the page and its content scripts until it is answered, which on
// Firefox only the person can do: a step that finds the page not answering says so.
//   A tab is held only at a judged address (web.ts): one whose address changes to a refused one is out of the held
//   tabs in the turn the browser says so. The page script judges its own document as well, and is not there in Io's.
//   When a grant ends (`over`) the script is unregistered, whatever this driver remembers of its tabs: while no grant
//   stands, no page script is registered for any site and none is in any tab. The sites themselves, once the person
//   gave them at the first press that lent, stay given (the press that lends is the permission, and Firefox is not
//   made to ask again at every lend; Chromium holds the same from its install): what the extension holds while
//   nothing is lent is that permission, and it uses none of it.
import type { BrowserImage } from "../../src/core/wire.ts";
import { api } from "./browser.ts";
import type { Driver, Happened } from "./browse.ts";
import { MOST, TOO_LARGE, TRIES } from "./picture.ts";
import { allowed, type Away, why } from "./web.ts";

const ALL = ["<all_urls>"];
const ID = "io-page";
const wait = (ms: number) => new Promise<"late">((r) => setTimeout(() => r("late"), ms));
const DUMB = "The page does not answer: it may be waiting on a question of its own (an alert or a confirmation), which in Firefox only the person can answer. Ask them to.";
const WAITS = "The page is waiting on a question of its own (an alert or a confirmation), which in Firefox only the person can answer: ask them to, and look again once they have.";
const GONE = "That tab is not the agent's now.";

/** Runs in the tab's content-script world: one of the page script's functions, with JSON arguments. */
function run(fn: string, args: unknown[]): { ok?: unknown; err?: string; missing?: true } {
  const io = (globalThis as unknown as { __io?: Record<string, (...a: unknown[]) => unknown> }).__io;
  if (!io) return { missing: true };
  try {
    return { ok: io[fn](...args) };
  } catch (e) {
    return { err: String((e as Error)?.message ?? e) };
  }
}

export class Scripted implements Driver {
  readonly trusted = false;
  #held = new Map<number, string>(); // the agent's tabs the page script is in, with the name it shows
  // tabs where a call of the agent's has not come back: its page waits on a question of its own, which stops the call
  // that made it (Firefox goes on running other content scripts meanwhile: nothing more of the agent's runs there)
  #stuck = new Map<number, Promise<unknown>>();

  /**
   * `told`: what happened in a tab of the agent's. `mine`: whether a tab is the agent's now, and the name it shows (the
   * background asks the grant, once what the browser kept of it is read: a background started again has none of this
   * driver's own memory, and hears a tab's bar all the same). `site`: Io's own addresses, where the registered script
   * never runs and no tab is held.
   */
  constructor(private told: (tab: number, h: Happened) => void, private mine: (tab: number) => Promise<string | undefined>, private site: Away) {
    api.runtime.onMessage.addListener((m, from) => {
      const tab = from.tab?.id, t = (m as { t?: unknown } | undefined)?.t;
      if (from.id !== api.runtime.id || tab === undefined || from.frameId !== 0) return;
      if (t === "mine?") {
        return this.mine(tab).then((name) => {
          if (name !== undefined && (from.url === undefined || allowed(from.url, this.site))) this.#held.set(tab, name);
          return name === undefined ? false : { name };
        });
      }
      // (its three words count from a tab the grant holds, whatever this driver remembers of it)
      if (t === "stop" || t === "take" || t === "fought") void this.mine(tab).then((name) => name !== undefined && this.told(tab, { t: "said", what: t }));
    });
    api.tabs.onUpdated.addListener((tab, change) => {
      if (!this.#held.has(tab) || !change.url) return;
      // (an address that is not the agent's: out of the held ones now, before anything else is asked of the tab)
      if (!allowed(change.url, this.site)) this.#held.delete(tab);
      this.told(tab, { t: "page", url: change.url });
    });
    api.tabs.onRemoved.addListener((tab) => void this.#held.delete(tab));
  }

  /** Only a new press can open a native prompt. A restored session must already have both kinds of consent. */
  async granted(waitForPress = true): Promise<boolean> {
    const p = api.permissions;
    if (!p?.contains) return false;
    const required = { origins: ALL, data_collection: ["websiteContent", "browsingActivity"] };
    for (const until = Date.now() + 60_000;; await wait(250)) {
      if (await p.contains(required)) return true;
      if (!waitForPress || Date.now() >= until) return false;
    }
  }

  onRevoked(stop: () => void): void {
    const p = api.permissions as { onRemoved?: { addListener(f: () => void): void } } | undefined;
    p?.onRemoved?.addListener(() => {
      void this.granted(false).then((ok) => { if (!ok) stop(); }, stop);
    });
  }

  async #register(): Promise<void> {
    const s = api.scripting!;
    if ((await s.getRegisteredContentScripts({ ids: [ID] })).length) return;
    await s.registerContentScripts([{ id: ID, js: ["page.js", "boot.js"], matches: ALL, excludeMatches: [`*://${this.site.home}/*`, `*://*.${this.site.home}/*`], runAt: "document_start", persistAcrossSessions: false }]);
  }

  /** A script in the tab's content-script world, its answer within `ms` (none: the page is held by a dialog of its own). */
  async #exec(tab: number, o: { files?: string[]; func?: (...a: never[]) => unknown; args?: unknown[] }, ms = 8000): Promise<unknown> {
    const call = api.scripting!.executeScript({ target: { tabId: tab }, ...o });
    const out = await Promise.race([call, wait(ms)]);
    if (out === "late") {
      // (until it comes back: the person answered, or the page went)
      const done = call.then(() => {}, () => {}).then(() => void (this.#stuck.get(tab) === done && this.#stuck.delete(tab)));
      this.#stuck.set(tab, done);
      throw new Error(DUMB);
    }
    return out[0]?.result;
  }

  async attach(tab: number, name: string): Promise<void> {
    this.#held.set(tab, name);
    await this.#register();
    await this.call(tab, "show", name);
  }

  async release(tab: number): Promise<void> {
    // (the page script is told to end, and is given two seconds; a tab this driver does not remember is cleared all the
    // same, in case the page script is still in it. A page that does not answer asks the background by itself, page.ts)
    const known = this.#held.delete(tab);
    await Promise.race([this.#exec(tab, { func: run, args: ["end", []] }, known ? 8000 : 3000).catch(() => {}), wait(2000)]);
  }

  /**
   * The grant is over, or the background has only just started. `keep`: the tabs a grant that stands holds; every
   * other tab is let go. With no grant standing (nothing given) the page script is registered no longer, whatever
   * this driver remembers: nothing of Io's is put into a page until the next grant. (The sites the person gave stay
   * given.)
   */
  async over(keep?: number[]): Promise<void> {
    const tabs = [...this.#held.keys()].filter((t) => !keep?.includes(t));
    // (first the script that would run in a new document: nothing of Io's is put anywhere from here on)
    if (!keep) await api.scripting!.unregisterContentScripts({ ids: [ID] }).catch(() => {});
    await Promise.all(tabs.map((t) => this.release(t)));
  }

  async call<T = unknown>(tab: number, fn: string, ...args: unknown[]): Promise<T> {
    if (!this.#held.has(tab)) throw new Error(GONE);
    // (Io's own layer may still be put up or taken away: nothing of the agent's runs there until the question is answered)
    if (this.#stuck.has(tab) && fn !== "show" && fn !== "end" && fn !== "hide") throw new Error(WAITS);
    for (let i = 0, put = false; i < 4; i++) {
      let r: { ok?: T; err?: string; missing?: true } | undefined;
      try {
        r = await this.#exec(tab, { func: run, args: [fn, args] }) as typeof r;
      } catch (e) {
        if ((e as Error).message === DUMB) throw e;
        // (between two documents the tab has none to run in: tried again in a moment)
        await wait(300);
        continue;
      }
      if (!this.#held.has(tab)) throw new Error(GONE);
      if (r?.missing) {
        if (fn === "end") return true as T; // (nothing of Io's is there)
        // A document the registered script did not reach, one from before the grant, or one the page script left by
        // itself: the page script is put in now, once. Where it is still not there, it judged that the document is not
        // one of the agent's: the tab is let go.
        if (put) {
          const url = (await api.tabs.get(tab).catch(() => undefined))?.url ?? "";
          if (!allowed(url, this.site)) {
            this.#held.delete(tab);
            throw new Error(why(url));
          }
          await wait(300);
          continue;
        }
        put = true;
        await this.#exec(tab, { files: ["page.js"] }).catch(() => {});
        if (fn !== "show") await this.#exec(tab, { func: run, args: ["show", [this.#held.get(tab)]] }).catch(() => {});
        continue;
      }
      if (r?.err) throw new Error(r.err.replace(/^Error: /, ""));
      return r?.ok as T;
    }
    throw new Error("The page did not settle: look again in a moment.");
  }

  // (no input of the browser's own: browse.ts asks the page script for the page's own events instead)
  click(): Promise<void> {
    return Promise.reject(new Error("Firefox gives Io no input of its own"));
  }
  type(): Promise<void> {
    return this.click();
  }
  key(): Promise<void> {
    return this.click();
  }
  wheel(): Promise<void> {
    return this.click();
  }

  /**
   * A picture of the view: Io's frame and bar hidden, and what the agent is never given covered (page.ts). Asked of
   * Firefox in the view's own measure (its `scale`, which is the screen's pixels where none is given), and coarser,
   * then smaller, until it is no more than the box takes.
   */
  async shot(tab: number): Promise<{ image: BrowserImage; scale: number }> {
    await this.call(tab, "hide", true);
    try {
      await wait(60);
      const v = await this.call<{ w: number; h: number }>(tab, "view");
      for (const [quality, scale] of TRIES) {
        const url = await api.tabs.captureTab!(tab, { format: "jpeg", quality, scale });
        const jpeg = url.slice(url.indexOf(",") + 1);
        if (jpeg.length <= MOST) return { image: { jpeg, w: v.w, h: v.h }, scale };
      }
      throw new Error(TOO_LARGE);
    } finally {
      await this.call(tab, "hide", false).catch(() => {});
    }
  }

  dialog(): undefined {
    return undefined;
  }
  answer(): Promise<void> {
    return Promise.reject(new Error("In Firefox only the person answers a page's question."));
  }
  /** Firefox does not say where a step back in a tab's history leads. */
  behind(): Promise<null> {
    return Promise.resolve(null);
  }

  async tabs(): Promise<Map<number, { url: string; title: string }>> {
    const m = new Map<number, { url: string; title: string }>();
    for (const t of await api.tabs.query({})) if (t.id !== undefined && t.url) m.set(t.id, { url: t.url, title: t.title ?? "" });
    return m;
  }
}
