// Browser use, as the box carries it (SPEC §7, §13): which of the person's devices can lend their browser to the
// person's own agent, which one lends it now (one at a time: the grant given last), the agent's calls to it, one after
// the other, and the card that asks for one. The box decides nothing here. What the agent may do in a browser, and for
// how long, is the grant its device keeps (SPEC §11), and that device judges every call by it: the box routes, waits,
// and says what became of each call. (So a box taken over can do there what the agent could, while a grant stands:
// SPEC §15.)
// What the box does keep is when browser use was last ended, and it says again what stands to a device that connects:
// a grant says when it was given, so that the one given last is the one that stands whichever device spoke last, and
// one that was ended while its device was away (a Stop, a stop of the agent, the end of its task, the daemon's own
// start) is told its end when that device says it again.
import { CONTROL } from "../core/bytes.ts";
import { type BrowserCall, browserCall, type BrowserImage, type BrowserInfo, type ToBox } from "../core/wire.ts";
import type { Port } from "./gate.ts";

/** One line, as plain text: nothing that steers a screen (the one list), no line break, no tab. */
const plain = (s: string, max: number) => s.replace(new RegExp(`${CONTROL.source}|[\\n\\t]`, "g"), " ").slice(0, max);

/**
 * How long a call waits for the person to lend a browser (as long as a question waits for its answer), and for the
 * browser to answer (`open` for a page to load, `answer` for anything else); how many calls may wait at once. (Tests
 * lower them.)
 */
export const browserTool = { want: 15 * 60_000, open: 60_000, answer: 30_000, calls: 8 };

/** What a call came to: what the browser said it did, and a picture where one was asked for. */
export interface Browsed {
  text: string;
  image?: BrowserImage;
}

interface Lender {
  device: string;
  port: Port;
  can: boolean;
  // as its device said it stood: `given` in the door's time, which is this computer's; `at`: when it was said
  grant?: { left: number; task: boolean; given: number; at: number };
}

type End = "stopped" | "done" | "elsewhere" | "agent";

const NONE = "None of the person's browsers with Io is open now, so you cannot use theirs. Use your desktop for this, or ask them to open their browser with Io's extension (Chrome or Firefox). If none of theirs has it yet, the service's page for the extension says how to add it (/extension/ on its site): you cannot add it for them.";
const LATE = "The person has not lent their browser yet (a quarter of an hour). Ask them in the conversation, or use your desktop.";
const AGAIN = "The person has not answered yet: the card that asks for their browser is on their devices, and stays there. Call again to go on waiting, or ask them in the conversation.";
const SILENT = "the browser did not answer in time: what became of this step is not known. Look before you go on";
/** What an answer that is not in the wire's form is said as (gate.ts gives it for a `browsed` it could not read). */
export const OUT_OF_FORM = "the browser's answer was not in a form the box takes (too long, perhaps): what became of this step is not known. Look before you go on";

/**
 * What the agent would do with the browser it asks for, in the box's own few words for the card (SPEC §11): the kind
 * of call and, for `open`, the host of an http or https address that reads as one. Never the agent's own wording: the
 * card is the one surface that lends a browser.
 */
function doing(c: BrowserCall): string {
  if (c.action === "open") {
    let host = "";
    try {
      const u = new URL(c.url ?? "");
      if ((u.protocol === "https:" || u.protocol === "http:") && u.host.length <= 80) host = u.host;
    } catch { /* no address */ }
    return host ? `open ${host}` : "open a page";
  }
  return c.action === "look" ? "look at a page" : c.action === "click" ? "click on a page" : c.action === "type" ? "type into a page" : c.action === "key" ? "press a key"
    : c.action === "scroll" ? "scroll a page" : c.action === "screenshot" ? "take a picture of a page" : "see your tabs";
}

/** The tool's fields as a call: an action and those of its fields that are given, each of its kind (numbers whole). */
export function callOf(a: Record<string, unknown>): BrowserCall {
  const n = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? Math.round(v) : v;
  const c: Record<string, unknown> = { action: a.action };
  for (const k of ["n", "x", "y", "dy"]) if (a[k] !== undefined && a[k] !== null) c[k] = n(a[k]);
  for (const k of ["text", "key", "url", "tab"]) if (a[k] !== undefined && a[k] !== null) c[k] = a[k];
  if (!browserCall(c)) {
    throw new Error("action is one of look, click, type, key, scroll, screenshot, open, tabs; n, x, y and dy are whole numbers; text is at most 4,096 characters; a tab is t1, t2… or new");
  }
  if ((c.action === "click") && c.n === undefined && (c.x === undefined || c.y === undefined)) throw new Error("click needs n from the last look, or x and y");
  if (c.action === "type" && (c.n === undefined || typeof c.text !== "string")) throw new Error("type needs n (a field from the last look) and text");
  if (c.action === "key" && !c.key) throw new Error("key needs a key, such as Enter, Escape, Tab or BrowserBack");
  if (c.action === "open" && !c.url) throw new Error("open needs a url");
  return c as unknown as BrowserCall;
}

/** A call that waits for the card's answer. */
interface Waiter {
  lent(): void;
  no(why: string): void;
}

export class Browse {
  #lenders = new Map<Port, Lender>();
  #holder?: Lender; // the device whose grant was given last
  // (a call's number begins at a random place with each start: an answer to a call of the daemon before is no other's)
  #id = crypto.getRandomValues(new Uint32Array(1))[0] >>> 1;
  #answers = new Map<number, { port: Port; done: (m: { text?: string; image?: BrowserImage; error?: string }) => void }>();
  #turn: Promise<unknown> = Promise.resolve();
  #queued = 0;
  // the card that stands on the person's devices: what it says, until when, and the calls that wait on it now
  #asked?: { want: { agent: string; doing: string }; until: number; timer: ReturnType<typeof setTimeout>; waiting: Set<Waiter> };
  #working = false;
  // Nothing given before these stands. `all`: the daemon's start, the person's Stop, a stop of the agent (`why`: the
  // word a device is told); `task`: the end of the agent's task, for a grant given for the task.
  #floor: { all: number; why: End; task: number } = { all: Date.now(), why: "agent", task: Date.now() };
  // a no (Not now, the person's own words, a stop) answers the calls that waited behind the one it was given to
  #epoch = 0;
  #said = "";
  // after the person clicks Stop on browser use, refuse further prompts in the same agent turn instead of nagging
  #paused = false;

  /**
   * `tell`: who lends a browser now, for every device; `name`: a device's name, as the device list has it; `most`: how
   * long the agent's harness gives one call, less what Io answers before it (none: as long as the call takes).
   */
  constructor(private o: { tell(list: BrowserInfo[]): void; name(device: string): string; most?: () => number | undefined }) {}

  /** A device's word on lending its browser, or its answer to a call, on the session it came by. */
  heard(device: string, port: Port, m: Extract<ToBox, { t: "browser" | "browsed" }>): void {
    if (m.t === "browsed") {
      const w = this.#answers.get(m.id);
      // (an answer counts from the session the call went to, and from no other)
      if (w?.port === port) (this.#answers.delete(m.id), w.done(m));
      return;
    }
    if ("stop" in m) {
      // the person: browser use ends wherever it stands, also where its device is away now, and what the agent had
      // asked of the browser is answered; do not pop the lending card back until the next turn or a new grant
      this.#paused = true;
      this.#ended("stopped");
      this.#refuse("The person stopped browser use for now. Continue without their browser, or ask them in the conversation.");
      for (const [id, w] of [...this.#answers]) {
        this.#answers.delete(id);
        w.done({ error: "The person stopped browser use for now." });
      }
      return this.#tell();
    }
    if ("no" in m) return void (this.#asked && this.#refuse("The person said not now: their browser is not lent to you."));
    let l = this.#lenders.get(port);
    if (!l) {
      l = { device, port, can: m.can };
      this.#lenders.set(port, l);
      port.gone.addEventListener("abort", () => this.#left(port));
    }
    const now = Date.now();
    l.can = m.can;
    // (a grant is no younger than now, whatever its device says of the time)
    const g = m.grant ? { left: m.grant.left, task: m.grant.task, given: Math.min(m.grant.given, now), at: now } : undefined;
    const over = g && this.#over(g), newer = this.#holder && this.#holder !== l ? this.#holder.grant : undefined;
    if (g && over) {
      // it was ended while its device was away (or its hour is over): the device is told now
      port.send({ t: "browser", end: over });
      l.grant = undefined;
    } else if (g && newer && newer.given > g.given) {
      // an older grant, said while one given since stands: the one given last is the one, whoever spoke last
      port.send({ t: "browser", end: "elsewhere" });
      l.grant = undefined;
    } else l.grant = g;
    if (l.grant) {
      this.#paused = false;
      if (this.#holder && this.#holder !== l && this.#holder.grant) {
        this.#holder.port.send({ t: "browser", end: "elsewhere" });
        this.#holder.grant = undefined;
      }
      this.#holder = l;
      this.#lent();
    } else {
      if (this.#holder === l) this.#holder = undefined;
      // (a device that can lend and comes, or turns able, while a call waits is shown the card)
      if (l.can && this.#asked) port.send({ t: "browser", want: this.#asked.want });
    }
    this.#tell();
  }

  /** Why a grant no longer stands, if it does not: it was given before browser use was last ended, or over an hour ago. */
  #over(g: { task: boolean; given: number }): End | undefined {
    if (g.given < this.#floor.all) return this.#floor.why;
    if (g.task && g.given < this.#floor.task) return "done";
    return g.given + 3_600_000 + 60_000 < Date.now() ? "stopped" : undefined;
  }

  /** The session of a device that lent or could lend its browser is gone. */
  #left(port: Port): void {
    const l = this.#lenders.get(port);
    this.#lenders.delete(port);
    if (l && this.#holder === l) this.#holder = undefined;
    for (const [id, w] of [...this.#answers]) if (w.port === port) (this.#answers.delete(id), w.done({ error: "the browser that was lent to you went away: its device is not connected now" }));
    // (the last device that could lend is gone: a call that waits for one is answered as with none open)
    if (this.#asked && ![...this.#lenders.values()].some((x) => x.can)) this.#unask(NONE);
    this.#tell();
  }

  #tell(): void {
    const now = Date.now(), list: BrowserInfo[] = [];
    for (const l of this.#lenders.values()) {
      if (!l.grant) continue;
      const left = Math.max(0, Math.round(l.grant.left - (now - l.grant.at) / 1000));
      list.push({ device: l.device, name: this.o.name(l.device).slice(0, 80), left, task: l.grant.task, working: this.#holder === l && this.#working });
    }
    this.o.tell(list.slice(0, 16));
  }

  /**
   * Browser use is ended (`task`: only what was lent for the task), and that is remembered: every device that lends is
   * told now, and one that is away is told when it says its grant again.
   */
  #ended(why: End, task = false): void {
    const now = Date.now();
    if (task) this.#floor.task = now;
    else (this.#floor.all = now, this.#floor.why = why);
    for (const l of this.#lenders.values()) {
      if (!l.grant || (task && !l.grant.task)) continue;
      l.port.send({ t: "browser", end: why });
      l.grant = undefined;
      if (this.#holder === l) this.#holder = undefined;
    }
  }

  /** A no: it answers the call that waits for a browser and those queued behind it, which do not ask again. */
  #refuse(why: string): void {
    this.#epoch++;
    this.#said = why;
    this.#unask(why);
  }

  /** The card is taken back; the calls that wait on it are answered `why` (none: nobody is told anything). */
  #unask(why?: string): void {
    const a = this.#asked;
    if (!a) return;
    this.#asked = undefined;
    clearTimeout(a.timer);
    for (const l of this.#lenders.values()) if (l.can) l.port.send({ t: "browser", want: null });
    if (why !== undefined) for (const w of [...a.waiting]) w.no(why);
  }

  /** A browser is lent: the card goes, and the calls that waited for it go on. */
  #lent(): void {
    const a = this.#asked;
    if (!a) return;
    this.#asked = undefined;
    clearTimeout(a.timer);
    for (const l of this.#lenders.values()) if (l.can) l.port.send({ t: "browser", want: null });
    for (const w of [...a.waiting]) w.lent();
  }

  /**
   * One call of the agent's (`agent`: its name, for the card and for the device's own check), as the tool has it:
   * answered with what the browser that is lent did, or why not. One at a time: a call waits for the one before it.
   */
  call(agent: string, a: Record<string, unknown>, gone?: AbortSignal): Promise<Browsed> {
    let c: BrowserCall;
    try {
      c = callOf(a);
    } catch (e) {
      // (said to the agent as any tool's answer is, not as a tools socket that hung up)
      return Promise.reject(e);
    }
    if (this.#queued >= browserTool.calls) return Promise.reject(new Error("too many calls of the browser at once: wait for one of them"));
    this.#queued++;
    const epoch = this.#epoch;
    const run = this.#turn.then(() => this.#run(agent, c, epoch, gone)).finally(() => this.#queued--);
    this.#turn = run.catch(() => {});
    return run;
  }

  async #run(agent: string, c: BrowserCall, epoch: number, gone?: AbortSignal): Promise<Browsed> {
    if (gone?.aborted) throw new Error("given up");
    // (a no that came while this call waited behind another is its answer too)
    if (epoch !== this.#epoch) throw new Error(this.#said);
    if (!this.#holder) await this.#want(agent, c, gone);
    // (lent, and stopped again before this call went on: the Stop is its answer, also where another grant stands by now)
    if (epoch !== this.#epoch) throw new Error(this.#said);
    const h = this.#holder;
    if (!h) throw new Error(NONE);
    const id = this.#id = this.#id >= 0x7fffffff ? 1 : this.#id + 1, most = this.o.most?.();
    this.#working = true;
    this.#tell();
    try {
      const m = await new Promise<{ text?: string; image?: BrowserImage; error?: string }>((done) => {
        // (no longer than the agent's harness gives a call: it is told where the step stands before that)
        const timer = setTimeout(() => (this.#answers.delete(id), done({ error: SILENT })), Math.min(c.action === "open" ? browserTool.open : browserTool.answer, most ?? Infinity));
        this.#answers.set(id, { port: h.port, done: (m) => (clearTimeout(timer), done(m)) });
        h.port.send({ t: "browse", id, agent: plain(agent, 130), ...c });
      });
      if (m.error !== undefined) throw new Error(m.error);
      return { text: m.text ?? "", ...(m.image ? { image: m.image } : {}) };
    } finally {
      this.#working = false;
      this.#tell();
    }
  }

  /**
   * No browser is lent: the devices that can lend theirs show the card that asks for one, with what the agent would do,
   * and the call waits for the person: a grant, a no, their own words in the conversation, or a quarter of an hour.
   * Where the agent's harness gives a call less than that, the call is answered before with where it stands, and the
   * card stays for the next call to join: it is taken back when its quarter of an hour is over, when the agent's task
   * ends or is stopped, or when a call hangs up and none is left that waits.
   */
  #want(agent: string, c: BrowserCall, gone?: AbortSignal): Promise<void> {
    if (this.#paused) return Promise.reject(new Error("The person stopped browser use for now. Continue without their browser, or ask them in the conversation."));
    const can = [...this.#lenders.values()].filter((l) => l.can);
    if (!can.length) return Promise.reject(new Error(NONE));
    let a = this.#asked;
    if (!a) {
      const mine = a = this.#asked = {
        want: { agent: plain(agent, 130), doing: doing(c) },
        until: Date.now() + browserTool.want,
        timer: setTimeout(() => this.#asked === mine && this.#unask(LATE), browserTool.want),
        waiting: new Set<Waiter>(),
      };
      for (const l of can) l.port.send({ t: "browser", want: a.want });
    }
    const card = a, most = this.o.most?.();
    return new Promise<void>((lent, no) => {
      const off = () => {
        clearTimeout(soon);
        gone?.removeEventListener("abort", left);
        return card.waiting.delete(w);
      };
      const w: Waiter = { lent: () => off() && lent(), no: (why) => off() && no(new Error(why)) };
      // (the caller hung up: with nobody left that waits, the card is taken back)
      const left = () => {
        if (!off()) return;
        no(new Error("given up"));
        if (this.#asked === card && !card.waiting.size) this.#unask();
      };
      // (the harness would give the call up first: answered before, and the card stays)
      const soon = most !== undefined && most < card.until - Date.now() ? setTimeout(() => off() && no(new Error(AGAIN)), most) : undefined;
      card.waiting.add(w);
      gone?.addEventListener("abort", left);
    });
  }

  /** The person wrote to the agent: a call that waits for a browser is answered now, and their message comes next. */
  wrote(): void {
    this.#paused = false;
    if (this.#asked) this.#refuse("The person wrote to you instead of lending their browser: their message is given to you next, and comes first.");
  }

  /**
   * The person stopped the agent: the browser that is lent is told that its grant ends, before anything else is waited
   * for; what waits is answered, and no call of the stopped agent that was queued is carried after it.
   */
  stopped(): void {
    this.#paused = false;
    this.#ended("agent");
    this.#refuse("you were stopped by the person");
    for (const [id, w] of [...this.#answers]) (this.#answers.delete(id), w.done({ error: "you were stopped by the person" }));
    this.#tell();
  }

  /** The agent's task ended (it is idle): a grant given for the task ends with it, and a card nobody waits on goes. */
  idle(): void {
    this.#paused = false;
    this.#ended("done", true);
    if (this.#asked && !this.#asked.waiting.size) this.#unask();
    this.#tell();
  }
}
