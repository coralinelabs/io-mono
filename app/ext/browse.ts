// Browser use, as this device keeps it (SPEC §11, §16): the grant the person gives here, by a press in one of Io's own
// pages, for an hour or for the agent's task within an hour; and everything the agent may and may not do in this
// browser while it stands, judged here for every call whatever the box says. The box carries the agent's calls to
// this device and nothing more: it cannot start a grant, lengthen one, or reach past it.
//   A grant has a subject and a date: the workspace it was given on, the agent it was given to, and when (in the door's
//   time, by which the box tells which of two was given last). It is given only while this browser is connected to
//   that workspace, said to that workspace alone, and every call is held to it: the connection it came by, the agent
//   it is for. It ends when this browser leaves that workspace, by any way, and nothing of it is kept then.
//   What the agent may use: tabs of its own (opened by it, or opened from one of its own), and a tab of the person's it
//   names from `tabs`; in a normal window; with a document at an http or https address that is not on Io's own
//   service's domain (where the served app keeps a device's key) and not an extension store (web.ts). Asked of the
//   browser before every step, before each input, and whenever such a tab's page changes: a tab that leaves these is
//   let go at once. The same rule is the page script's, of its own document, and the driver's, of the tabs it holds:
//   three places, not one look at an address (the debugger would attach to Io's own pages as to any page).
//   What the agent is never given, by any way to a page: the value of a password, card or one-time-code field and
//   Io's own codes, as text (the reader) or in a picture (covered); the person's clipboard (`key` is held to a list,
//   keys.ts); a private window, a local file, the browser's own data.
//   No layer, no step: where a page keeps Io's layer down or takes it away, the agent's work in that tab ends, and the
//   agent and the person are told.
//   Stop, from wherever it comes (the bar on the page, the menu, the panel, the keyboard, Chromium's own bar, another
//   device, a stop of the agent), ends the grant here first and waits for no page: the grant is kept no longer, no
//   call is done from then on, the views and the box are told, and then every tab is let go at the same time.
//   What a page says reaches the agent as data (SPEC §13, src/core/data.ts): after Io's own sentence, which names
//   things by their numbers and handles and never in a page's words, as JSON between two lines that hold a mark drawn
//   for that answer. What is answered is cut to what the box takes.
// How a step is done in one browser is its driver's (cdp.ts: Chromium's debugger, trusted input; scripted.ts: Firefox's
// content scripts, the page's own events).
import { pageData } from "../../src/core/data.ts";
import type { BrowserCall, BrowserImage } from "../../src/core/wire.ts";
import { api, type Tab } from "./browser.ts";
import { chord } from "./keys.ts";
import { allowed, DOWN, why } from "./web.ts";

/** How a step is done in one browser. */
export interface Driver {
  /** Input through the browser's own way, trusted (Chromium); otherwise the page script makes the page's events. */
  readonly trusted: boolean;
  /** The page script in that tab, its overlay up with the agent's name. */
  attach(tab: number, name: string): Promise<void>;
  /** The page script out of that tab, and the tab let go: nothing of Io's is left in it. A page is given two seconds to answer, and no more. */
  release(tab: number): Promise<void>;
  /**
   * Every tab let go but `keep` (the tabs a grant that stands holds), at the same time, by the browser's own word of
   * what this extension is in and not by what the driver remembers. With nothing given no grant stands: nothing of
   * browser use stays registered with the browser either.
   */
  over(keep?: number[]): Promise<void>;
  /** One of the page script's own functions, in that tab, with JSON arguments; its answer. */
  call<T = unknown>(tab: number, fn: string, ...args: unknown[]): Promise<T>;
  click(tab: number, x: number, y: number): Promise<void>;
  type(tab: number, text: string): Promise<void>;
  key(tab: number, key: string): Promise<void>;
  wheel(tab: number, x: number, y: number, dy: number): Promise<void>;
  /**
   * A picture of the view, in the view's own measure (a point of the picture is a point of the view, whatever the
   * screen's pixels are) and no larger than the box takes; `scale`: how much smaller than the view it had to be made.
   */
  shot(tab: number): Promise<{ image: BrowserImage; scale: number }>;
  /** A dialog of the page's own (alert, confirm, leave), waiting in that tab: its words; `leaving`: the browser's question about leaving the page. */
  dialog(tab: number): { asks: string; leaving: boolean } | undefined;
  answer(tab: number, accept: boolean): Promise<void>;
  /** Where a step back in that tab's history leads: an address, none (undefined), or that the browser does not say (null). */
  behind(tab: number): Promise<string | null | undefined>;
  /**
   * The address and title of every tab, as the browser tells this extension (Chromium: the debugger's list of what it
   * could attach to, the tabs API telling no address without the "tabs" permission; Firefox: the tabs, by the sites
   * the person granted).
   */
  tabs(): Promise<Map<number, { url: string; title: string }>>;
  /** A restore never waits for or requests new consent. */
  granted(waitForPress?: boolean): Promise<boolean>;
  onRevoked?(stop: () => void): void;
}

/** What happened in a tab of the agent's, as its driver tells it. */
export type Happened =
  | { t: "said"; what: "stop" | "take" | "fought" }
  | { t: "gone"; why: string } // the tab closed, or the browser's own Cancel (why: canceled_by_user)
  | { t: "page"; url: string } // its page changed
  | { t: "file" } // it asked for a file from the person's computer
  | { t: "download"; name: string }
  | { t: "dialog"; text: string };

/** The grant, as it is kept (in the browser's memory: it ends with the browser). */
interface Grant {
  box: string; // the workspace it was given on
  agent: string; // the agent it was given to
  given: number; // when, in the door's time as this device counted it
  until: number; // by this device's own clock
  task: boolean;
  // the tabs the agent knows, by their handles (`tabs` names every one it may use); `used`: one it opened or acted
  // in; `own`: one it opened
  tabs: { h: string; id: number; used?: boolean; own?: boolean }[];
  taken: number[]; // tabs the person took over
  now?: number; // the tab the agent works in
  next: number;
  group?: number; // the tab group named for the agent, where the browser has groups
}
/**
 * The handles a grant gave, kept for the next one on the same workspace (in the browser's memory as well); and, where
 * the grant ended because its time was over, the tab the agent was in: lent again, it goes on where it was.
 */
interface Names {
  box?: string;
  tabs: { h: string; id: number }[];
  next: number;
  now?: number;
}

/** What the views show of browser use here (the host adds the browsers lent on other devices). */
export type Lending = Omit<import("../src/remote.ts").Lending, "elsewhere">;

const HOUR = 60 * 60_000;
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** What an answer may hold of text (the wire takes 32,000 characters), and how many tabs are said at once. */
const TEXT_MOST = 31_000, TABS_MOST = 60;
const NOT_LENT = "The person's browser is not lent to you now: its grant ended. Your next call asks them again.";
const FILE = "It asks for a file from the person's computer: Io does not choose files for you. Ask the person to do this step.";
const ASKING = "The page asks a question, and waits for its answer: key Enter accepts, Escape refuses.";
const LEAVING = "The page asks whether to leave it (what was entered there may not be saved), and waits for the answer: key Enter leaves, Escape stays.";
const WINDOW = "That tab is in a window that is not a normal browser window (a popup, an app's window, a private one): it is not yours to use.";
const HIDES = "This page keeps Io's layer down (the frame and the bar that show the person that you are in their tab). Nothing is read or done in a tab where that cannot be shown: Io let the tab go, and told the person. Work in another tab.";

/** This device's connection with a workspace, as browser use needs it. */
export interface Lender {
  /** The workspace it is with. */
  box: string;
  /** The door's time, as this device counts it. */
  now(): number;
  lend(can: boolean, grant?: { left: number; task: boolean; given: number }): void;
  browsed(id: number, a: { text?: string; image?: BrowserImage; error?: string }): void;
}

export class Browse {
  #grant?: Grant;
  #generation = 0;
  #want?: { agent: string; doing: string };
  #steps: string[] = [];
  #name = "Cora";
  #stopped = 0; // how many times browser use was stopped: a step under way that sees it changed ends there
  #timer?: ReturnType<typeof setTimeout>;
  #events = new Map<number, Happened[]>(); // what happened in each of the agent's tabs during the step under way
  #turn: Promise<unknown> = Promise.resolve();
  #ready: Promise<void>;
  #titles = new Map<number, { title: string; url: string }>();
  #ended?: { why: string; at: number };
  #note?: { text: string; at: number }; // something the person is to know of the agent's work here
  #hid = new Map<number, number>(); // the tabs whose page kept Io's layer down, and when that was last found
  #working = false;
  // the workspace this browser is on (null: not known yet, while what it keeps is being read)
  #at: string | undefined | null = null;
  // the handles the last grant gave: a tab the agent names again under the next grant is the one it knew (the agent
  // remembers t1 from one task to the next). Which of them it uses is the new grant's to say: none, to begin with.
  #names: Names = { tabs: [], next: 1 };

  /**
   * `site`: the service's domain (§17), whose pages are never the agent's, and in a build for tests the origin that
   * stands for the app's address. `box`: this device's connection with its workspace, while there is one; `open`:
   * whether that connection is open now, with its logs in (a browser is lent only then). `told`: the views are to be
   * told again what they show.
   */
  constructor(readonly driver: Driver, private o: { site: { home: string; origin?: string }; box: () => Lender | undefined; open: () => boolean; told: () => void }) {
    this.#ready = this.#load();
    driver.onRevoked?.(() => void this.stop("permission"));
    api.tabs.onRemoved.addListener((id) => void this.#forget(id));
    api.tabs.onCreated.addListener((t) => void this.#opened(t));
  }

  /** Settled once what the browser kept of a grant is read, and the driver has taken up the tabs it holds. */
  get ready(): Promise<void> {
    return this.#ready;
  }

  /** What the views show. */
  get lending(): Lending {
    const g = this.#live(), now = g?.tabs.find((t) => t.id === g.now);
    return {
      can: this.o.open() && !!this.o.box(),
      want: this.#want,
      grant: g && { until: g.until, task: g.task },
      tab: now && this.#titles.get(now.id) ? { ...this.#titles.get(now.id)!, taken: g!.taken.includes(now.id) } : undefined,
      steps: this.#steps.slice(-8),
      name: this.#name,
      // (why the grant before ended, for a moment after: the card that asks again says so)
      ended: this.#ended && Date.now() - this.#ended.at < 10 * 60_000 ? this.#ended.why : undefined,
      note: this.#note && Date.now() - this.#note.at < 10 * 60_000 ? this.#note.text : undefined,
      working: this.#working,
    };
  }

  set name(n: string) {
    this.#name = n.replace(/\s+/g, " ").trim().slice(0, 24) || "Cora";
    void api.storage?.session.set({ name: this.#name }).catch(() => {});
  }

  // ---- the grant ----
  async #load(): Promise<void> {
    const read = async (k: string) => (await api.storage?.session.get(k).catch(() => ({} as Record<string, unknown>)))?.[k];
    const kept = await read("grant") as Grant | undefined, names = await read("names") as Names | undefined, name = await read("name");
    if (typeof name === "string" && name) this.#name = name;
    if (names && Array.isArray(names.tabs)) this.#names = names;
    if (kept && typeof kept.box === "string" && Array.isArray(kept.tabs) &&
      Number.isFinite(kept.until) && kept.until <= Date.now() + HOUR &&
      await this.driver.granted(false).catch(() => false)) {
      this.#grant = kept;
      // (one whose time went by while the background was stopped is ended now, as its timer would have ended it)
      if (kept.until <= Date.now()) await this.#end(kept, "time");
      else this.#arm();
    } else if (kept) await this.#keep();
    // The background was started again: what the driver remembered is gone, and what the browser keeps is not. It goes
    // by the browser's word: every tab the extension is still in is let go, but the ones a grant that stands holds, and
    // those are taken up anew, so that Stop and Take over on a tab's bar are heard at once.
    const g = this.#grant, mine = g ? g.tabs.filter((t) => t.used && !g.taken.includes(t.id)).map((t) => t.id) : [];
    await this.driver.over(g && mine).catch(() => {});
    for (const id of mine) await this.driver.attach(id, this.#name).catch(() => {});
  }
  async #keep(): Promise<void> {
    if (this.#grant) await api.storage?.session.set({ grant: this.#grant }).catch(() => {});
    else await api.storage?.session.remove("grant").catch(() => {});
  }
  #live(): Grant | undefined {
    const g = this.#grant;
    if (!g) return undefined;
    // (its time is over, whether or not the timer has said so yet: a computer that slept keeps no timer's time)
    if (g.until <= Date.now()) return void this.stop("time", g);
    // (this browser is on another workspace now, or on none: what was lent on that one is lent no more)
    if (this.#at !== null && g.box !== this.#at) return void this.stop("left", g);
    return g;
  }
  #arm(): void {
    clearTimeout(this.#timer);
    const g = this.#grant;
    if (g) this.#timer = setTimeout(() => void this.stop("time", g), Math.max(0, g.until - Date.now()));
  }

  /**
   * Where this browser is now: the workspace it belongs to, or none (it was removed there, signed out, forgot it, moved
   * to another, or its history parted). A grant given on another workspace ends, and the handles it gave are forgotten.
   */
  at(box: string | undefined): void {
    if (box !== this.#at) {
      this.#generation++;
      if (this.#want) this.want(null);
    }
    this.#at = box;
    void this.#ready.then(async () => {
      const g = this.#grant;
      if (g && g.box !== this.#at) await this.stop("left", g);
      if (this.#names.box !== undefined && this.#names.box !== this.#at) {
        this.#names = { tabs: [], next: 1 };
        await api.storage?.session.remove("names").catch(() => {});
      }
    });
  }

  /** Says to the box where this device stands, now (after a connection opens, and on every change): to the grant's own workspace alone. */
  announce(): void {
    const g = this.#live(), by = this.o.box();
    by?.lend(true, g && g.box === by.box ? { left: Math.max(0, Math.min(3600, Math.round((g.until - Date.now()) / 1000))), task: g.task, given: g.given } : undefined);
  }

  /**
   * The person's press on Lend: for an hour, or for the agent's task (within the hour). Given on the workspace this
   * browser is connected to now, to the agent that asks (the workspace's own), and dated in the door's time.
   */
  async lend(task: boolean): Promise<void> {
    const by = this.o.open() ? this.o.box() : undefined;
    if (!by) throw new Error("Not connected to your workspace right now: this browser can be lent while it is.");
    // Capture before the first await. A replacement, even an identical-looking request, requires a new press.
    const generation = ++this.#generation, box = by.box, request = this.#want, previous = this.#grant;
    const active = previous?.box === box && previous.until > Date.now() ? previous : undefined;
    const agent = request?.agent ?? active?.agent ?? "lead";
    const current = () => {
      if (generation !== this.#generation || request !== this.#want || this.#at !== box ||
        !this.o.open() || this.o.box()?.box !== box) throw new Error("Browser access changed. Review the current request and try again.");
    };
    await this.#ready;
    current();
    // If the old grant was already over at the time of the press, retire it before granting anew.
    if (previous && !active && previous === this.#grant) {
      await this.#end(previous, previous.box === box ? "time" : "left");
      current();
    }
    if (!(await this.driver.granted(true).catch(() => false))) throw new Error("Firefox did not give Io the sites and data permissions needed to use this browser.");
    current();
    if (this.#grant !== active) throw new Error("Browser access changed. Review the current request and try again.");
    // lent again while one stands: it goes on, with a new hour and a new date; otherwise a new grant, which knows the
    // handles the last one gave on this workspace and holds no tab yet (but the one the agent was in when its hour ran out)
    const was = this.#live(), names = this.#names.box === by.box ? this.#names : { tabs: [], next: 1 } as Names;
    current();
    this.#grant = {
      box,
      agent,
      given: by.now(),
      until: Date.now() + HOUR,
      task,
      tabs: was?.tabs ?? names.tabs.map((t) => ({ ...t })),
      taken: was?.taken ?? [],
      now: was ? was.now : names.now,
      next: was?.next ?? names.next,
      group: was?.group,
    };
    this.#want = undefined;
    this.#arm();
    await this.#keep();
    this.announce();
    void api.action.setBadgeText({ text: "" }).catch(() => {});
    void api.notifications?.clear("io-want").catch(() => {});
    this.o.told();
  }

  /** Not now, on the card. */
  notNow(): void {
    this.want(null);
  }

  /**
   * Ends the grant: here first, and waiting for no page. `why`: who ended it (the person somewhere, the box's word for
   * a task that ended or a grant given elsewhere, its time, or `left`: this browser is no longer on the grant's
   * workspace). `only`: that grant, and no other given since. With none standing, nothing is done.
   */
  async stop(why: string, only?: Grant): Promise<void> {
    // Stop cancels a pending permission dialog too, even when no grant is currently active.
    if (!only || this.#grant === only) this.#generation++;
    await this.#ready;
    const g = this.#grant;
    if (!g || (only && g !== only)) return;
    await this.#end(g, why);
  }
  /**
   * The grant that stands is over. It is kept no longer, no call is done from here on and the step under way sees
   * that it was stopped; the box and the person's views are told; and only then are the tabs let go, all at the same
   * time and by the browser's own word (the driver gives a page two seconds to answer, and no more).
   */
  async #end(g: Grant, why: string): Promise<void> {
    this.#stopped++;
    this.#ended = { why, at: Date.now() };
    this.#grant = undefined;
    clearTimeout(this.#timer);
    // (the handles stay the tabs' names for the next grant on this workspace; none of them where it was left)
    this.#names = why === "left" ? { tabs: [], next: 1 } : {
      box: g.box,
      tabs: g.tabs.map((t) => ({ h: t.h, id: t.id })),
      next: g.next,
      ...(why === "time" && g.now !== undefined && !g.taken.includes(g.now) ? { now: g.now } : {}),
    };
    this.#events.clear();
    this.#steps.push(why === "time" ? "Done: the hour is over" : why === "done" ? `${this.#name} is done with this browser` : why === "left" ? "Ended: this browser left that workspace" : "Stopped");
    await this.#keep();
    if (why === "left") await api.storage?.session.remove("names").catch(() => {});
    else await api.storage?.session.set({ names: this.#names }).catch(() => {});
    this.announce();
    void api.action.setBadgeText({ text: "" }).catch(() => {});
    this.o.told();
    // (from here on pages are asked, and none is waited for)
    await this.driver.over().catch(() => {});
    // (the tabs she opened leave her group, and are the person's like any other; a tab of the person's keeps its own)
    if (g.group !== undefined && api.tabs.ungroup) {
      const hers = (await api.tabs.query({}).catch(() => [] as Tab[])).filter((t) => t.groupId === g.group && t.id !== undefined).map((t) => t.id!);
      if (hers.length) await api.tabs.ungroup(hers).catch(() => {});
    }
  }

  /** A page kept Io's layer down, or took it away: the agent's work in that tab ends, and the person is told. */
  async #hidden(tab: number): Promise<void> {
    this.#hid.set(tab, Date.now());
    await this.driver.release(tab).catch(() => {});
    const text = `A page kept hiding Io's layer: ${this.#name}'s work in that tab ended.`;
    if (this.#note?.text !== text || Date.now() - this.#note.at > 5000) this.#steps.push(text);
    this.#note = { text, at: Date.now() };
    this.o.told();
  }

  /** The person takes the agent's tab over (or hands it back): it is theirs, and nothing of Io's stays in it. */
  async take(tab: number, back = false): Promise<void> {
    const g = this.#live();
    if (!g || !g.tabs.some((t) => t.id === tab)) return;
    if (back) g.taken = g.taken.filter((x) => x !== tab);
    else if (!g.taken.includes(tab)) (g.taken.push(tab), await this.driver.release(tab).catch(() => {}));
    await this.#keep();
    this.o.told();
  }
  /** The agent's tab, brought to the front (the person's press on Show). */
  async show(): Promise<void> {
    const id = this.#live()?.now;
    if (id === undefined) return;
    const t = await api.tabs.get(id).catch(() => undefined);
    if (!t?.id) return;
    await api.tabs.update(t.id, { active: true });
    if (t.windowId !== undefined) await api.windows?.update(t.windowId, { focused: true }).catch(() => {});
  }
  get tab(): number | undefined {
    return this.#live()?.now;
  }
  /** Whether that tab is one the agent opened or acted in, while the grant stands. */
  holds(tab: number): boolean {
    return !!this.#live()?.tabs.some((t) => t.id === tab && t.used);
  }
  /** Whether the agent works in that tab now: one she holds, and not one the person took over. */
  works(tab: number): boolean {
    return this.holds(tab) && !this.#live()!.taken.includes(tab);
  }

  // ---- what the box says ----
  /**
   * The agent asks for a browser (null: no longer, or the connection the card came by is gone: what asked may be
   * over, and nothing is lent on a card nobody is known to wait on).
   */
  want(w: { agent: string; doing: string } | null): void {
    this.#generation++;
    const was = this.#want;
    this.#want = w ?? undefined;
    if (w && !this.#live()) {
      void api.action.setBadgeBackgroundColor({ color: "#7c5cff" }).catch(() => {});
      void api.action.setBadgeText({ text: "?" }).catch(() => {});
      void api.notifications?.create("io-want", { type: "basic", iconUrl: api.runtime.getURL("icons/128.png"), title: "Io", message: `${this.#name} would like to use this browser` }).catch(() => {});
    } else {
      void api.action.setBadgeText({ text: "" }).catch(() => {});
      void api.notifications?.clear("io-want").catch(() => {});
    }
    if (was || w) this.o.told();
  }

  /**
   * A driver's word about a tab: kept for the step under way, and acted on where it must be. Judged by the grant, not
   * by what the driver remembers: a background that was started again hears Stop on a tab's bar all the same.
   */
  happened(tab: number, h: Happened): void {
    void this.#ready.then(() => {
      const g = this.#live();
      if (!g || !g.tabs.some((t) => t.id === tab && t.used)) return;
      if (h.t === "said") {
        if (h.what === "stop") return void this.stop("the person");
        if (h.what === "take") return void this.take(tab);
        if (h.what === "fought") return void this.#hidden(tab);
      }
      if (h.t === "gone" && h.why === "canceled_by_user") return void this.stop("the person"); // the browser's own Cancel
      if (h.t === "page" && !this.allowed(h.url)) void this.driver.release(tab).catch(() => {});
      this.#events.get(tab)?.push(h);
    });
  }

  // ---- what may be used ----
  /** An address the agent may be in: http or https, not Io's own service, not an extension store. */
  allowed(url: string): boolean {
    return allowed(url, this.o.site);
  }

  /**
   * Why a tab is not the agent's to use now, from the browser's own word: its window (a normal one, not a private
   * one), and its document's address. Nothing, where it is.
   */
  async #refused(tab: number): Promise<string | undefined> {
    const t = await api.tabs.get(tab).catch(() => undefined);
    if (!t) return "That tab is closed.";
    if (t.incognito) return WINDOW;
    if (api.windows?.get && t.windowId !== undefined) {
      const w = await api.windows.get(t.windowId).catch(() => undefined);
      if (!w || w.type !== "normal" || w.incognito) return WINDOW;
    }
    const url = await this.#urlOf(tab);
    return this.allowed(url) ? undefined : why(url);
  }

  /** A tab's address now, as the browser says (and its title, for the views). */
  async #urlOf(tab: number): Promise<string> {
    const t = (await this.driver.tabs().catch(() => undefined))?.get(tab);
    if (t) this.#titles.set(tab, t);
    return t?.url ?? "";
  }

  /** The tab a call is for: the one it names, a new one, or the agent's own now. */
  #tabFor(c: BrowserCall, g: Grant): number | "new" {
    if (c.tab === "new") return "new";
    if (c.tab) {
      const t = g.tabs.find((x) => x.h === c.tab);
      if (!t) throw new Error(`There is no tab ${c.tab} of yours: tabs says which there are.`);
      return t.id;
    }
    if (g.now === undefined) {
      if (c.action === "open") return "new";
      throw new Error("You have no tab in this browser yet: open a page, or take one from tabs.");
    }
    return g.now;
  }

  /** A tab of the person's or of the agent's, named by a handle (`use`: the agent opened it or acts in it). */
  #handle(g: Grant, id: number, use = false): string {
    let t = g.tabs.find((x) => x.id === id);
    if (!t) g.tabs.push(t = { h: `t${g.next++}`, id });
    if (use) t.used = true;
    return t.h;
  }

  async #forget(id: number): Promise<void> {
    await this.#ready;
    const g = this.#grant;
    if (this.#names.tabs.some((t) => t.id === id)) {
      this.#names.tabs = this.#names.tabs.filter((t) => t.id !== id);
      if (this.#names.now === id) delete this.#names.now;
      await api.storage?.session.set({ names: this.#names }).catch(() => {});
    }
    if (!g) return;
    g.tabs = g.tabs.filter((t) => t.id !== id);
    g.taken = g.taken.filter((t) => t !== id);
    if (g.now === id) g.now = undefined;
    await this.#keep();
    this.o.told();
  }
  /**
   * A tab opened from one of the agent's own, that the person has not taken over, is the agent's too. One opened from
   * a tab of the person's (one she was let into among them), or from one of hers the person took over, is the
   * person's: never hers (SPEC §16).
   */
  async #opened(t: Tab): Promise<void> {
    await this.#ready;
    const g = this.#live();
    if (!g || t.id === undefined || t.openerTabId === undefined || !g.tabs.some((x) => x.id === t.openerTabId && x.own && !g.taken.includes(x.id))) return;
    // (only in a normal window: a popup a page opens from her tab is not hers)
    if (t.incognito || (api.windows?.get && t.windowId !== undefined && (await api.windows.get(t.windowId).catch(() => undefined))?.type !== "normal")) return;
    const h = this.#handle(g, t.id, true);
    g.tabs.find((x) => x.id === t.id)!.own = true;
    this.#events.get(t.openerTabId)?.push({ t: "page", url: `a new tab ${h}` });
    await this.#keep();
  }

  // ---- a call of the agent's ----
  /**
   * One call, judged by the grant here and done or refused; one at a time. Answered by its number on the connection
   * it came by and on no other: an answer never goes to a workspace, or a start of the daemon, that did not ask.
   */
  call(id: number, c: BrowserCall & { agent: string }): void {
    const by = this.o.box();
    const run = this.#turn.then(() => this.#do(c, by));
    this.#turn = run.catch(() => {});
    void run.then(
      (a) => by?.browsed(id, a),
      (e) => by?.browsed(id, { error: String((e as Error)?.message ?? e).slice(0, 2000) }),
    );
  }

  async #do(c: BrowserCall & { agent: string }, by: Lender | undefined): Promise<{ text: string; image?: BrowserImage }> {
    await this.#ready;
    const g = this.#live();
    // (held to the grant's subject: the workspace whose connection the call came by, and the agent it is for)
    if (!g || !by || g.box !== by.box) {
      this.announce();
      throw new Error(NOT_LENT);
    }
    if (c.agent !== g.agent) throw new Error("The person lent this browser to another agent of theirs, not to you.");
    // (a key is one of the list, judged before anything is done: none of them is the clipboard's)
    const pressed = c.action === "key" && c.key !== "BrowserBack" ? chord(c.key ?? "") : undefined;
    const stopped = this.#stopped, d = this.driver;
    const check = () => {
      if (this.#stopped !== stopped) throw new Error("The person stopped your use of their browser.");
    };
    if (c.action === "tabs" && !c.tab) return { text: await this.#tabs(g) };
    // (a look before she has a tab here: what she may use, rather than a refusal)
    if (c.action === "look" && !c.tab && g.now === undefined) return { text: await this.#tabs(g, "You have no tab in this browser yet: open a page, or give one of these as tab.") };
    const at = this.#tabFor(c, g);
    let tab: number;
    if (at === "new") {
      if (c.action !== "open") throw new Error("A new tab is for open.");
      if (!c.url || !this.allowed(c.url)) throw new Error(why(c.url ?? ""));
      const w = await api.windows?.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
      const t = await api.tabs.create({ url: "about:blank", active: false, ...(w?.id !== undefined && !w.incognito ? { windowId: w.id } : {}) });
      tab = t.id!;
      this.#handle(g, tab, true);
      g.tabs.find((x) => x.id === tab)!.own = true;
      if (api.tabs.group) {
        // (her tabs in a group of her own, so that the person sees which are hers in the tab strip)
        const group = await api.tabs.group({ tabIds: [tab], ...(g.group !== undefined ? { groupId: g.group } : {}) }).catch(() => api.tabs.group!({ tabIds: [tab] }).catch(() => undefined));
        if (group !== undefined) (g.group = group, void api.tabGroups?.update(group, { title: this.#name, color: "purple" }).catch(() => {}));
      }
    } else tab = at;
    if (g.taken.includes(tab)) throw new Error("The person took this tab over: it is theirs until they hand it back.");
    const no = at === "new" ? undefined : await this.#refused(tab);
    if (no) throw new Error(no);
    g.now = tab;
    const h = this.#handle(g, tab, true);
    await this.#keep();
    const events: Happened[] = [];
    this.#events.set(tab, events);
    // a dialog of the page's waits in that tab: nothing reaches the page until it is answered, by Enter or Escape
    const asks = at === "new" ? undefined : d.dialog(tab);
    if (asks !== undefined) {
      if (c.action === "key" && (c.key === "Enter" || c.key === "Escape")) {
        await d.answer(tab, c.key === "Enter");
        try {
          return { text: await this.#after(tab, h, c.key === "Enter" ? "Accepted the page's question." : "Refused the page's question.", events) };
        } finally {
          this.#events.delete(tab);
        }
      }
      this.#events.delete(tab);
      if (c.action === "look") return { text: this.#asking("", asks, [], " Nothing else can be done in this tab until then.") };
      throw new Error(`Nothing was done. ${asks.leaving ? LEAVING : ASKING}`);
    }
    const step = this.#say(c), began = Date.now();
    this.#steps.push(step[0].toUpperCase() + step.slice(1));
    this.#working = true;
    this.o.told();
    try {
      if (c.action === "open") {
        if (!c.url || !this.allowed(c.url)) throw new Error(why(c.url ?? ""));
        await api.tabs.update(tab, { url: c.url });
        await this.#loaded(tab, 20_000);
        check();
        // (where it led, after its redirects: still a page the agent may be in)
        await this.#guard(tab);
        await d.attach(tab, this.#name);
        await d.call(tab, "acting", step);
        return { text: await this.#after(tab, h, `Opened ${c.url} in ${h}.`, events, 6000) };
      }
      await d.attach(tab, this.#name);
      check();
      await this.#guard(tab);
      await d.call(tab, "acting", step);
      switch (c.action) {
        case "look":
        case "tabs":
          return { text: await this.#look(tab, h, 6000, "", [], c.text) };
        case "screenshot": {
          const { image, scale } = await d.shot(tab);
          // (a point of the picture is a point of the view; of one that had to be made smaller, the step says how to count)
          return { text: `The view of ${h}, ${image.w}x${image.h}.${scale < 1 ? ` The picture is smaller than the view, to fit: a point of the view is a point of the picture divided by ${scale}.` : ""}`, image };
        }
        case "click": {
          // (what was clicked is said by its number: its name is the page's, and is in what the page shows)
          let did: string;
          if (c.n !== undefined && d.trusted) {
            const p = await d.call<{ x: number; y: number; covered: string; file: boolean }>(tab, "point", c.n);
            did = `Clicked [${c.n}]${p.covered ? " (something else of the page lay over it)" : ""}.`;
            check();
            await this.#guard(tab);
            await d.click(tab, p.x, p.y);
          } else if (c.n !== undefined) {
            // (a file field opens no picker for a script: the person is to choose the file, as a trusted click is told)
            if ((await d.call<{ file: boolean }>(tab, "point", c.n)).file) events.push({ t: "file" });
            else (check(), await this.#guard(tab), await d.call(tab, "press", c.n));
            did = `Clicked [${c.n}].`;
          } else {
            check();
            await this.#guard(tab);
            if (d.trusted) await d.click(tab, c.x!, c.y!);
            else await d.call(tab, "pressAt", c.x, c.y);
            did = `Clicked at ${c.x},${c.y}.`;
          }
          return { text: await this.#after(tab, h, did, events) };
        }
        case "type": {
          let did = `Typed into [${c.n}].`;
          check();
          await this.#guard(tab);
          if (await d.call(tab, "focusField", c.n) !== true) throw new Error("The requested field could not receive focus. Nothing was typed.");
          await this.#guard(tab);
          check();
          if (d.trusted) {
            await d.type(tab, c.text ?? "");
          } else if ((await d.call<string>(tab, "fill", c.n, c.text ?? "")).startsWith("chose")) did = `Chose an option of [${c.n}].`;
          return { text: await this.#after(tab, h, did, events) };
        }
        case "key": {
          const k = c.key!;
          check();
          await this.#guard(tab);
          if (k === "BrowserBack") {
            // (asked first where back leads: a step in a tab's own history may bring back a page that is not the agent's)
            const to = await d.behind(tab);
            if (to === undefined) throw new Error("There is no page to go back to in this tab.");
            if (to === null && !g.tabs.some((t) => t.id === tab && t.own)) throw new Error("Firefox does not tell Io where back leads in a tab you did not open: open the address you want instead.");
            if (typeof to === "string" && !this.allowed(to)) throw new Error(`Back from here leads to a page that is not yours to use: nothing was done. ${why(to)}`);
            await api.tabs.goBack(tab);
            await this.#loaded(tab, 10_000);
            return { text: await this.#after(tab, h, "Went back.", events) };
          }
          if (d.trusted) await d.key(tab, k);
          else await d.call(tab, "key", pressed);
          return { text: await this.#after(tab, h, `Pressed ${k}.`, events) };
        }
        case "scroll": {
          check();
          if (c.n !== undefined) {
            await d.call(tab, "scroll", { n: c.n });
            return { text: await this.#after(tab, h, `Brought [${c.n}] into view.`, events) };
          }
          if (d.trusted) {
            const v = await d.call<{ w: number; h: number }>(tab, "view");
            await this.#guard(tab);
            await d.wheel(tab, Math.round(v.w / 2), Math.round(v.h / 2), c.dy ?? 600);
            return { text: await this.#after(tab, h, "Scrolled.", events) };
          }
          const moved = await d.call<string>(tab, "scroll", { dy: c.dy ?? 600 }) === "scrolled";
          return { text: await this.#after(tab, h, moved ? "Scrolled." : "It did not scroll: this is as far as it goes.", events) };
        }
      }
      throw new Error("Io has no such action.");
    } catch (e) {
      // (no layer, no step: her work in that tab ends, and both are told)
      if ((e as Error)?.message === DOWN) await this.#hidden(tab);
      if ((this.#hid.get(tab) ?? 0) >= began) throw new Error(HIDES);
      // (a question of the page's came up under the step: said, so that her Enter or Escape can come)
      const asks = this.#stopped === stopped ? d.dialog(tab) : undefined;
      if (asks) return { text: this.#asking("", asks, [], " Nothing else can be done in this tab until then.") };
      throw e;
    } finally {
      this.#events.delete(tab);
      this.#working = false;
      this.o.told();
    }
  }

  /** That a page asks, in Io's own words, and what it asks as data. */
  #asking(said: string, d: { asks: string; leaving: boolean }, named: unknown[] = [], more = ""): string {
    const io = `${said ? `${said} ` : ""}${d.leaving ? LEAVING : ASKING}${more}`, items = [...named, ...(d.asks ? [{ asks: d.asks.slice(0, 300) }] : [])];
    return items.length ? pageData(io, d.asks ? "What it asks is" : "What came of it is", items) : io;
  }

  /** Just before input: the tab is still in a normal window, and its document one the agent may be in (a page may have changed meanwhile). */
  async #guard(tab: number): Promise<void> {
    const no = await this.#refused(tab);
    if (no) {
      await this.driver.release(tab).catch(() => {});
      throw new Error(no);
    }
  }

  /** Waits for the tab's page to be loaded (up to `ms`). */
  async #loaded(tab: number, ms: number): Promise<void> {
    await settle(150);
    for (const until = Date.now() + ms; Date.now() < until; await settle(150)) {
      // (a question of the page's is up, the browser's about leaving it among them: nothing loads until it is answered)
      if (this.driver.dialog(tab)) return;
      const t = await api.tabs.get(tab).catch(() => undefined);
      if (!t || t.status === "complete") return;
    }
  }

  /**
   * What was done (`did`: Io's own words), what came of it, and the page after it (at most `max` characters of its
   * text): Io's sentences first, and what the page says after them as data.
   */
  async #after(tab: number, h: string, did: string, events: Happened[], max = 3000): Promise<string> {
    const url = await this.#urlOf(tab);
    // (a step that leads elsewhere is given the time a page takes to load; one that does not, a moment)
    await settle(350);
    if ((await this.#urlOf(tab)) !== url || events.some((e) => e.t === "page")) await this.#loaded(tab, 10_000);
    const said = [did], named: unknown[] = [];
    const g = this.#live();
    for (const e of events.splice(0)) {
      if (e.t === "page" && e.url.startsWith("a new tab")) said.push(`It opened ${e.url}.`);
      else if (e.t === "file") said.push(FILE);
      else if (e.t === "download") (said.push("A download began (its name is in the data)."), named.push({ download: e.name.slice(0, 200) }));
    }
    const now = await this.#urlOf(tab);
    if (!g || !g.tabs.some((t) => t.id === tab)) return said.join(" ");
    if (!this.allowed(now)) return `${said.join(" ")} ${why(now)} Io let that tab go.`;
    const asks = this.driver.dialog(tab);
    if (asks !== undefined) return this.#asking(said.join(" "), asks, named);
    // (the page after it is read only where Io's layer can be shown on it: a tab that left, or a page that hides the
    // layer, is not read)
    try {
      await this.driver.attach(tab, this.#name);
      return await this.#look(tab, h, max, said.join(" "), named);
    } catch (e) {
      const message = String((e as Error)?.message ?? e), came = this.driver.dialog(tab);
      if (message === DOWN) throw e;
      if (came) return this.#asking(said.join(" "), came, named);
      return `${said.join(" ")} The page after it was not read: ${message.slice(0, 300)}`;
    }
  }

  /** The page in a tab, as data: its title and address, then its lines (`text`: only the lines that hold it). */
  async #look(tab: number, h: string, max: number, said: string, named: unknown[], text?: string): Promise<string> {
    const r = await this.driver.call<{ title: string; url: string; body: string }>(tab, "read", { max, text });
    const items = [...named, { title: r.title, url: r.url }, ...(r.body ? r.body.split("\n") : [])];
    return this.#fit(said, said ? `The page in ${h} after it is` : `The page in ${h} is`, items);
  }

  /** Io's sentence and a page's data, no longer than the box takes: of too much, the beginning. */
  #fit(said: string, what: string, items: unknown[]): string {
    let out = pageData(said, what, items).trimStart();
    while (out.length > TEXT_MOST && items.length > 1) {
      items = items.slice(0, Math.max(1, Math.floor(items.length * 0.8)));
      out = pageData(`${said} (Too long to give whole: this is its beginning.)`, what, items).trimStart();
    }
    return out;
  }

  /** The normal windows' tabs the agent may use, each with its handle, as data: so many, and how many there are. */
  async #tabs(g: Grant, said = ""): Promise<string> {
    // (in the order of the tab strip, a normal window's only)
    const told = await this.driver.tabs();
    const all = (await api.tabs.query({ windowType: "normal" })).filter((t) => t.id !== undefined && !t.incognito && told.has(t.id) && this.allowed(told.get(t.id)!.url)).map((t) => ({ id: t.id!, ...told.get(t.id!)! }));
    const some = all.slice(0, TABS_MOST);
    const items = some.map((t) => ({
      tab: this.#handle(g, t.id),
      title: t.title.slice(0, 80),
      url: t.url.slice(0, 200),
      ...(t.id === g.now ? { here: true } : {}),
      ...(g.taken.includes(t.id) ? { taken: true } : {}),
    }));
    await this.#keep();
    if (!items.length) return said ? "You have no tab in this browser yet, and no tab here is one you may use: open a page." : "No tab here is one you may use: open a page.";
    const lead = `${said ? `${said} ` : ""}Give a tab's handle ("tab") as tab to look, click and the rest there; "here" is the one you are in, "taken" one the person took over.` +
      (all.length > some.length ? ` These are the first ${some.length} of ${all.length}.` : "");
    return this.#fit(lead, "The tabs you may use are", items);
  }

  /** The step, in a few words of Io's own, for the bar on the page and the person's view. */
  #say(c: BrowserCall): string {
    switch (c.action) {
      case "open": {
        let host = "a page";
        try {
          host = new URL(c.url ?? "").host.slice(0, 80) || host;
        } catch { /* no address */ }
        return `opening ${host}`;
      }
      case "look":
        return "looking at the page";
      case "click":
        return c.n !== undefined ? `clicking [${c.n}]` : "clicking";
      case "type":
        return `typing into [${c.n}]`;
      case "key":
        return "pressing a key";
      case "scroll":
        return "scrolling";
      case "screenshot":
        return "taking a picture of the page";
      default:
        return "looking at your tabs";
    }
  }
}
