// The extension's pages are views of one session, which the background holds (SPEC §16): the device's key and its
// use, the kept record, the one connection with the box, the vault, browser use (app/ext/host.ts). A view reaches it
// through a port of the browser's, which only the extension's own pages can open. What the background verified comes
// to the view as the box's own records, which the view folds again with the same code, so that what it draws is worked
// out from the records here as it is in the served page; what the person does goes back as a call by name. A press is
// checked where it happened, in the view, and spent there; the background takes the page's word for it.
// This file is both sides' word on what crosses: the messages, the calls, and how a failure keeps its kind.
import { Changed, Decided, DoorSilent, NoAnswer, NotSent, removalOf, Said, type Standing, Unfit } from "../../src/core/client.ts";
import type { Public } from "../../src/core/keys.ts";
import { Chat, type Entry, type LogName, origin, parseEntry, Roster } from "../../src/core/log.ts";
import type { KeptSecret, ModelSaid, VaultState } from "../../src/core/seal.ts";
import { type AgentGraph, type ModelStudioState, type ProviderInput, StudioError, type StudioErrorCode } from "../../src/core/studio.ts";
import { type AgentInfo, type ModelAnswer, type PairLink, parsePairLink, type ScreenFrame, type ScreenInput } from "../../src/core/wire.ts";
import { type Belongs, whatLinkDoes } from "./model.ts";
import type { DesktopGrant } from "./desktop.ts";
import { type Press, spend } from "./press.ts";
import { deviceName, Local, type ModelPress, type SessionEvents, type SessionLike, type Shown, type Stage } from "./session.ts";

/** The port's name: a view opens one, and the background takes no other. */
export const PORT = "io-view";

/** Where the device stands with the door, as a view needs it. `ahead`: the door's time less this computer's clock. */
export interface Door {
  confirmed: { box: number; chat: number };
  standing: Standing;
  unlockingDevices?: readonly string[];
  freshContext?: boolean;
  ahead: number;
}

/** The session as it stands, whole: sent when a view connects and whenever any of it changes. */
export interface State {
  stage: Stage; // (a key in it is its public half only: what a view needs of it)
  belongs?: Belongs; // which box this browser is on, as much as judging a pasted link takes
  how?: { name: string; check?: "open" | "closed" | "checked" } | { link: number };
  promised?: boolean;
  confirmed: number;
  opened?: { raw: string; until: number };
  silent: number; // since when the door has not confirmed where this device stands (0: it has)
  name: string;
  connected: boolean; // a connection is open, and its logs are in
  hasStudio?: boolean;
}

/** A failure as it crosses: its kind, so that the view says it in its own words (`explain`), and what that needs. */
export interface Failure {
  kind: "Local" | "Unfit" | "StudioError" | "DoorSilent" | "Decided" | "Changed" | "NoAnswer" | "NotSent" | "Said" | "Error";
  message: string;
  code?: StudioErrorCode;
  behind?: boolean;
  stored?: boolean;
  long?: { size: number; limit: number };
}

export type ToView =
  | { t: "state"; state: State }
  // a connection is open: who this device is there; then its records, the device list first, in pages (a port carries
  // no more than 64 MiB in one message, and a log may hold more); then the word that they are all there
  | { t: "open"; me: { id: string; pub: Public }; boxId: string; agents: AgentInfo[]; door: Door }
  | { t: "records"; log: LogName; raws: string[] }
  | { t: "opened" }
  | { t: "entry"; log: LogName; raw: string }
  | { t: "delta"; agent: string; text: string; generation?: number; reset?: boolean }
  | { t: "agents"; list: AgentInfo[] }
  | { t: "screen"; frame: ScreenFrame }
  | { t: "door"; door: Door }
  | { t: "said"; text: string }
  | { t: "refused"; text: string } // the box's own no to something that carried no number (a step on the desktop)
  | { t: "studio"; n: number }
  | { t: "lend"; lending: Lending }
  | { t: "re"; id: number; ok: true; value?: unknown }
  | { t: "re"; id: number; ok: false; error: Failure };

/**
 * Browser use, as the views show it (app/ext/browse.ts keeps it): whether this browser can lend itself, what the agent
 * asks for, the grant that stands here, the tab the agent is in, its last steps; and who lends a browser elsewhere.
 */
export interface Lending {
  can: boolean;
  want?: { agent: string; doing: string };
  grant?: { until: number; task: boolean };
  tab?: { title: string; url: string; taken: boolean };
  steps: string[];
  name: string;
  ended?: string; // why the grant before ended, a moment ago (its hour was over, say)
  note?: string; // something the person is to know of the agent's work here (a page kept hiding Io's layer)
  working?: boolean; // a step of the agent's is under way here
  elsewhere: { device: string; name: string; left: number; task: boolean }[]; // browsers lent on other devices
}

/** What a view may ask, by name: the session's own calls, those of its open connection, and browser use's. */
export const CALLS = [
  "wake", "offer", "stay", "go", "again", "back", "claim", "savedRecovery", "choose", "checkNumbers", "closeCheck", "forget", "decide", "revoke", "giveSecret", "secrets",
  "forgetSecret", "model", "lookModel", "studio", "saveProvider", "removeProvider", "saveGraph", "activateGraph", "deleteGraph", "remove", "pair", "submitLetNote", "say", "stop", "answer", "files", "watchScreen", "screenInput",
  "lend", "notNow", "stopBrowser", "take", "handBack", "showTab", "showApp", "agentName",
] as const;
export type Call = typeof CALLS[number];
/** The calls that take a press: their first argument is `{press: true}` as it crosses. */
export const PRESSED: ReadonlySet<Call> = new Set(["go", "choose", "forget", "decide", "revoke", "giveSecret", "forgetSecret", "model", "saveProvider", "removeProvider", "saveGraph", "activateGraph", "deleteGraph", "remove", "pair", "submitLetNote", "lend"]);
/** The calls a glance (the menu, the panel) may make: browser use's, and the way to the app. */
export const GLANCE: ReadonlySet<Call> = new Set(["wake", "lend", "notNow", "stopBrowser", "take", "handBack", "showTab", "showApp"]);
export type ToHost = { t: "call"; id: number; call: Call; args: unknown[] };

/** A failure as it crosses (the background's side). */
export function failure(e: unknown): Failure {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof Local) return { kind: "Local", message };
  if (e instanceof Unfit) return { kind: "Unfit", message };
  if (e instanceof StudioError) return { kind: "StudioError", code: e.code, message };
  if (e instanceof DoorSilent) return { kind: "DoorSilent", message, behind: e.behind, stored: e.stored };
  if (e instanceof Decided) return { kind: "Decided", message };
  if (e instanceof Changed) return { kind: "Changed", message };
  if (e instanceof NotSent) return { kind: "NotSent", message };
  if (e instanceof NoAnswer) return { kind: "NoAnswer", message };
  if (e instanceof Said) return { kind: "Said", message, long: e.long };
  return { kind: "Error", message };
}

/** The same failure again, of its own kind (the view's side). */
export function rebuilt(f: Failure): Error {
  switch (f.kind) {
    case "Local":
      return new Local(f.message);
    case "Unfit":
      return new Unfit(f.message);
    case "StudioError":
      return new StudioError(f.code ?? "invalid", f.message);
    case "DoorSilent":
      return new DoorSilent(f.message, !!f.behind, !!f.stored);
    case "Decided":
      return new Decided(f.message);
    case "Changed":
      return new Changed();
    case "NotSent":
      return new NotSent(f.message);
    case "NoAnswer":
      return new NoAnswer(f.message);
    case "Said":
      return new Said(f.message, f.long);
    default:
      return new Error(f.message);
  }
}

interface Port {
  name: string;
  postMessage(m: unknown): void;
  onMessage: { addListener(f: (m: unknown) => void): void };
  onDisconnect: { addListener(f: () => void): void };
  disconnect(): void;
}
type Runtime = { connect(o: { name: string }): Port };
const runtime = (): Runtime => {
  const g = globalThis as { browser?: { runtime: Runtime }; chrome?: { runtime: Runtime } };
  return (g.browser ?? g.chrome)!.runtime;
};

// A port opened during an extension reload can be silent, with no disconnect event. The background
// sends its state immediately, even while loading. Retry only that initial connection, never a call.
function listen(port: Port, heard: (m: ToView) => void, gone: () => void): void {
  let active = true;
  const timeout = setTimeout(() => {
    closed();
    port.disconnect();
  }, 2500);
  function closed() {
    if (!active) return;
    active = false;
    clearTimeout(timeout);
    gone();
  }
  port.onDisconnect.addListener(closed);
  port.onMessage.addListener((m) => {
    if (!active) return;
    clearTimeout(timeout);
    heard(m as ToView);
  });
}

/**
 * The open connection as a view holds it: the box's records the background verified, folded here again with the same
 * code (the device list and the conversation), and what is asked through it, carried to the background.
 */
export class Mirror implements Shown {
  readonly entries: Record<LogName, Entry[]> = { box: [], chat: [] };
  agents: AgentInfo[] = [];
  unlockingDevices?: readonly string[];
  freshContext?: boolean;
  standing: Standing = "unconfirmed";
  confirmed = { box: -1, chat: -1 };
  private constructor(readonly me: { id: string; pub: Public }, readonly boxId: string, readonly roster: Roster, readonly chat: Chat, private ask: (call: Call, args: unknown[]) => Promise<unknown>) {}

  static async create(m: Extract<ToView, { t: "open" }>, ask: (call: Call, args: unknown[]) => Promise<unknown>): Promise<Mirror> {
    const c = new Mirror(m.me, m.boxId, await Roster.create(m.boxId), await Chat.create(m.boxId), ask);
    c.agents = m.agents;
    c.door(m.door);
    return c;
  }
  /**
   * One record more, in its log's order: folded as the background folded it. One this mirror holds already (it came
   * with the records the connection opened with, and once more as it was told) is passed over.
   */
  async add(log: LogName, raw: string): Promise<Entry | undefined> {
    const e = await parseEntry(raw);
    if (e.seq < this.entries[log].length) return undefined;
    if (log === "box") {
      await this.roster.apply(e);
      if (e.body.type === "history.reset") {
        this.chat.reset(await origin(this.boxId, "chat", e.hash));
        this.entries.chat.length = 0;
        this.confirmed = { ...this.confirmed, chat: -1 };
      }
    } else {
      await this.chat.apply(e, this.roster);
    }
    this.entries[log].push(e);
    return e;
  }
  door(d: Door): void {
    this.confirmed = d.confirmed;
    this.standing = d.standing;
    this.unlockingDevices = d.unlockingDevices;
    this.freshContext = d.freshContext;
  }
  removal(id: string): { keep: string[]; leaving: Set<string> } {
    return removalOf(this.roster, this.me.id, id);
  }
  say(text: string, to?: string[], as?: string, ref?: string): Promise<string | undefined> {
    return this.ask("say", [text, to, as, ref]) as Promise<string | undefined>;
  }
  stop(target = "lead"): Promise<string | undefined> {
    return this.ask("stop", [target]) as Promise<string | undefined>;
  }
  answer(question: string, picked: number[][]): Promise<string | undefined> {
    return this.ask("answer", [question, picked]) as Promise<string | undefined>;
  }
  files(op: "list" | "read" | "write" | "chunk" | "zip" | "put", path: string, text?: string, rev?: string, as?: string, offset?: number, len?: number): Promise<unknown> {
    return this.ask("files", [op, path, text, rev, as, offset, len]);
  }
  watchScreen(on = true): Promise<void> {
    return this.ask("watchScreen", [on]) as Promise<void>;
  }
  screenInput(input: ScreenInput): ReturnType<Shown["screenInput"]> {
    return this.ask("screenInput", [input]) as ReturnType<Shown["screenInput"]>;
  }
}

/** The session as a view of the extension has it: the background's, through a port. */
export class RemoteSession implements SessionLike {
  stage: Stage = { at: "loading" };
  rec?: { how?: State["how"]; box?: { relay: string; boxId: string } };
  promised?: boolean;
  confirmed = -1;
  opened?: { raw: string; until: number };
  name = deviceName();
  hasStudio?: boolean;
  lending?: Lending; // browser use, as the background last said it (app/ext/browse.ts)
  #port?: Port;
  #calls = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
  #id = 0;
  #mirror?: Mirror; // the open connection's, once its records are folded here
  #coming?: Mirror; // the one whose records are still coming, page by page
  #said?: Stage; // where the background says this browser is
  #unread = false; // the records the background gave did not fold here
  #connected = false;
  #belongs?: Belongs;
  #ahead = 0;
  #silent = 0;
  #work: Promise<unknown> = Promise.resolve(); // the records, folded one after the other
  #loaded?: () => void;

  constructor(readonly ev: SessionEvents) {}

  get client(): Shown | undefined {
    return this.#connected ? this.#mirror : undefined;
  }
  doorNow(): number {
    return Date.now() + this.#ahead;
  }
  quiet(): number {
    return this.client && this.#silent ? Date.now() - this.#silent : 0;
  }

  /** Opens the port, and resolves once the background has said where this browser is. */
  load(): Promise<void> {
    const loaded = new Promise<void>((r) => this.#loaded = r);
    this.#dial();
    return loaded;
  }

  #dial(): void {
    const port = this.#port = runtime().connect({ name: PORT });
    // the background went away (the browser stopped it, or the extension was loaded anew): dialed again, which
    // wakes it; it starts from its kept record and says again where this browser is
    listen(port, (m) => this.#heard(m), () => {
      if (this.#port !== port) return;
      this.#port = undefined;
      for (const w of this.#calls.values()) w.no(new Local("Io's background stopped for a moment. Try again."));
      this.#calls.clear();
      setTimeout(() => this.#dial(), 250);
    });
  }

  #heard(m: ToView): void {
    switch (m.t) {
      case "state":
        return this.#state(m.state);
      case "open": {
        // (a connection's records are coming: until they are folded here, this view is connecting)
        this.#mirror = undefined;
        this.#unread = false;
        this.#show();
        this.#work = this.#work.then(async () => {
          this.#coming = await Mirror.create(m, (call, args) => this.#call(call, args));
          this.#ahead = m.door.ahead;
        }).catch((e) => this.#garbled(e));
        return;
      }
      case "records":
        this.#work = this.#work.then(async () => {
          const c = this.#coming;
          if (c) for (const raw of m.raws) await c.add(m.log, raw);
        }).catch((e) => this.#garbled(e));
        return;
      case "opened":
        // (they are all there: drawn from here on, as the served page draws a connection whose logs are in)
        this.#work = this.#work.then(async () => {
          const c = this.#mirror = this.#coming;
          this.#coming = undefined;
          this.#show();
          if (c && this.#connected) await this.ev.open(c);
        }).catch((e) => this.#garbled(e));
        return;
      case "entry":
        this.#work = this.#work.then(async () => {
          const c = this.#mirror;
          if (!c) return;
          const e = await c.add(m.log, m.raw);
          if (e && c === this.#mirror && this.#connected) {
            if (m.log === "box" && e.body.type === "history.reset") await this.ev.open(c);
            else this.ev.entry(c, m.log, e);
          }
        }).catch((e) => console.error("io: a record did not fold", e));
        return;
      case "delta":
        return this.ev.delta(m.agent, m.text, m.generation, m.reset);
      case "agents":
        if (this.#mirror) this.#mirror.agents = m.list;
        return this.ev.agents(m.list);
      case "screen":
        return this.ev.screen(m.frame);
      case "door":
        this.#ahead = m.door.ahead;
        this.#mirror?.door(m.door);
        return this.ev.door();
      case "said":
        return this.ev.said(m.text);
      case "refused":
        return this.ev.refused(m.text);
      case "studio":
        return this.ev.studio?.(m.n);
      case "lend":
        this.lending = m.lending;
        return this.ev.lend?.();
      case "re": {
        const w = this.#calls.get(m.id);
        this.#calls.delete(m.id);
        return void (m.ok ? w?.ok(m.value) : w?.no(rebuilt(m.error)));
      }
    }
  }

  #state(s: State): void {
    const was = this.stage;
    this.#belongs = s.belongs;
    this.rec = s.how || s.belongs?.box ? { how: s.how, box: s.belongs?.box && { relay: s.belongs.box.relay, boxId: s.belongs.box.boxId } } : undefined;
    this.promised = s.promised;
    this.confirmed = s.confirmed;
    this.opened = s.opened;
    this.#silent = s.silent;
    this.name = s.name;
    this.hasStudio = s.hasStudio;
    // (an open connection is shown once its records are folded here: the background sends them right after this)
    this.#connected = s.connected;
    this.#said = s.stage;
    this.#show(was);
    this.#loaded?.();
    this.#loaded = undefined;
  }

  /**
   * The stage as this view shows it: the background's, but an open connection only once its records are folded here.
   * Until then the view is connecting, as the served page is until its logs are in; and where they did not fold, it
   * says that the records cannot be read, not that the workspace cannot be reached.
   */
  #show(was = this.stage): void {
    const s = this.#said;
    if (!s) return;
    const now: Stage = s.at === "member" && s.link === "open" && !this.#mirror ? { at: "member", link: this.#unread ? "garbled" : "connecting" } : s;
    // (a stage that is the same as the one shown stays the same object: a question drawn for it is still the one asked)
    if (JSON.stringify(was) !== JSON.stringify(now)) this.ev.stage(this.stage = now);
    else this.ev.changed();
  }
  #garbled(e: unknown): void {
    console.error("io: the background's records did not fold", e);
    this.#coming = undefined;
    this.#unread = true;
    this.#show();
  }

  #call(call: Call, args: unknown[]): Promise<unknown> {
    const port = this.#port;
    if (!port) return Promise.reject(new Local("Io's background stopped for a moment. Try again."));
    const id = ++this.#id;
    return new Promise((ok, no) => {
      this.#calls.set(id, { ok, no });
      port.postMessage({ t: "call", id, call, args } satisfies ToHost);
    });
  }
  /** A call that signs or moves this browser: the press is checked and spent here, where it was made. */
  #pressed(call: Call, p: Press, ...args: unknown[]): Promise<unknown> {
    spend(p);
    return this.#call(call, [{ press: true }, ...args]);
  }

  wake(used: boolean): void {
    void this.#call("wake", [used]).catch(() => {});
  }
  /** The background answers only this view's call when the box acknowledges the take. */
  takeControl(): Promise<DesktopGrant> {
    return this.#call("screenInput", [{ type: "take" }]) as Promise<DesktopGrant>;
  }
  /**
   * A pairing link: the question comes up here at once (the settings step aside for it as they do in the served page),
   * and in the background, whose stage it is and where the press that answers it is taken.
   */
  offer(text: string, name?: string): void {
    let link: PairLink;
    try {
      link = parsePairLink(text.includes("#pair=") ? decodeURIComponent(text.split("#pair=")[1]) : text.trim());
    } catch {
      return this.ev.said("That isn't a pairing link.");
    }
    if (["loading", "cannot", "moved", "asked", "connecting", "approvedLocked"].includes(this.stage.at)) return;
    const belongs = this.#belongs;
    const does = whatLinkDoes(this.stage.at === "failed" && belongs ? { ...belongs, joining: undefined } : belongs, link);
    if (does === "in") return this.ev.said("This browser is already connected to that workspace.");
    // A second tab or a reload must also show the named handoff, never a recovery prompt.
    this.ev.stage(this.stage = { at: "asked", does, link, name });
    void this.#call("offer", [text, name]).catch(() => {});
  }
  stay(): void {
    void this.#call("stay", []).catch(() => {});
  }
  async go(p: Press, name?: string): Promise<void> {
    // (with the link this page shows its question for: the background moves only if that is the one it holds)
    const q = this.stage;
    await this.#pressed("go", p, q.at === "asked" ? { box: q.link.box, code: q.link.code, name } : undefined);
  }
  again(): void {
    void this.#call("again", []).catch(() => {});
  }
  async back(): Promise<void> {
    await this.#call("back", []);
  }
  async claim(name: string): Promise<void> {
    await this.#call("claim", [name]);
  }
  async savedRecovery(): Promise<void> {
    await this.#call("savedRecovery", []);
  }
  async choose(p: Press, digest: string): Promise<void> {
    await this.#pressed("choose", p, digest);
  }
  async checkNumbers(text: string): Promise<boolean> {
    return await this.#call("checkNumbers", [text]) as boolean;
  }
  async closeCheck(): Promise<void> {
    await this.#call("closeCheck", []);
  }
  async forget(p: Press): Promise<void> {
    await this.#pressed("forget", p);
  }
  async decide(p: Press, request: string, run: boolean, minutes?: number): Promise<void> {
    // (a window is signed against who is in: with the device list as this page had it, which must be the background's)
    await this.#pressed("decide", p, request, run, minutes, minutes === undefined ? undefined : this.#mirror?.roster.after);
  }
  async revoke(p: Press, request: string): Promise<void> {
    await this.#pressed("revoke", p, request);
  }
  async giveSecret(p: Press, request: string, value: string): Promise<void> {
    await this.#pressed("giveSecret", p, request, value);
  }
  secrets(): Promise<{ at: number; vault: VaultState; model?: ModelSaid; secrets: KeptSecret[] }> {
    return this.#call("secrets", []) as Promise<{ at: number; vault: VaultState; model?: ModelSaid; secrets: KeptSecret[] }>;
  }
  forgetSecret(p: Press, name: string): Promise<{ at: number; vault: VaultState; secrets: KeptSecret[] }> {
    return this.#pressed("forgetSecret", p, name) as Promise<{ at: number; vault: VaultState; secrets: KeptSecret[] }>;
  }
  // (the box's model, SPEC §18: asked of the background's session, which seals a key typed here for the door)
  // (with what the page showed as in effect, by its number: the background signs only if that is still so)
  model(p: Press, q: ModelPress, shown?: number, fresh?: boolean): Promise<ModelAnswer> {
    return this.#pressed("model", p, q, shown, ...(fresh ? [true] : [])) as Promise<ModelAnswer>;
  }
  lookModel(q: { url?: string; providerId?: string; name?: string }): Promise<ModelAnswer> {
    return this.#call("lookModel", [q]) as Promise<ModelAnswer>;
  }
  studio(): Promise<ModelStudioState> {
    return this.#call("studio", []) as Promise<ModelStudioState>;
  }
  saveProvider(p: Press, input: ProviderInput, shown: number, fresh?: boolean): Promise<ModelStudioState> {
    return this.#pressed("saveProvider", p, input, shown, ...(fresh ? [true] : [])) as Promise<ModelStudioState>;
  }
  removeProvider(p: Press, providerId: string, shown: number): Promise<ModelStudioState> {
    return this.#pressed("removeProvider", p, providerId, shown) as Promise<ModelStudioState>;
  }
  saveGraph(p: Press, graph: AgentGraph, opts: { activate?: boolean; shown: number; fresh?: boolean }): Promise<ModelStudioState> {
    return this.#pressed("saveGraph", p, graph, opts) as Promise<ModelStudioState>;
  }
  activateGraph(p: Press, graphId: string, shown: number, fresh?: boolean): Promise<ModelStudioState> {
    return this.#pressed("activateGraph", p, graphId, shown, ...(fresh ? [true] : [])) as Promise<ModelStudioState>;
  }
  deleteGraph(p: Press, graphId: string, shown: number): Promise<ModelStudioState> {
    return this.#pressed("deleteGraph", p, graphId, shown) as Promise<ModelStudioState>;
  }
  async remove(p: Press, id: string): Promise<void> {
    // (with the device list as this page had it: what goes with a removal was worked out from that list)
    await this.#pressed("remove", p, id, this.#mirror?.roster.after ?? "");
  }
  async pair(p: Press): Promise<void> {
    await this.#pressed("pair", p);
  }

  async submitLetNote(p: Press, text: string): Promise<void> {
    await this.#pressed("submitLetNote", p, text);
  }

  // ---- browser use (app/ext/browse.ts): this browser lent to the agent, by a press here ----
  /** Lends this browser to the agent: for an hour, or for its task (within the hour). */
  async lend(p: Press, task: boolean): Promise<void> {
    await this.#pressed("lend", p, task);
  }
  /** The calls of browser use that need no press (stopping is never held up; the rest move nothing). */
  browser(call: "notNow" | "stopBrowser" | "take" | "handBack" | "showTab" | "showApp" | "agentName", ...args: unknown[]): Promise<unknown> {
    return this.#call(call, args);
  }
}

/**
 * A glance of browser use (the menu under the toolbar button, the side panel): told where this browser is and what
 * browser use stands at, and nothing of the conversation; it may lend this browser, stop, take a tab over or hand it
 * back, and bring the app or the agent's tab to the front.
 */
export const GLANCE_PORT = "io-glance";
export class Glance {
  stage: Stage = { at: "loading" };
  lending?: Lending;
  #port?: Port;
  #calls = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
  #id = 0;

  constructor(private changed: () => void) {}

  open(): void {
    const port = this.#port = runtime().connect({ name: GLANCE_PORT });
    listen(port, (m) => {
      if (m.t === "state") this.stage = m.state.stage;
      else if (m.t === "lend") this.lending = m.lending;
      else if (m.t === "re") {
        const w = this.#calls.get(m.id);
        this.#calls.delete(m.id);
        return void (m.ok ? w?.ok(m.value) : w?.no(rebuilt(m.error)));
      } else return;
      this.changed();
    }, () => {
      if (this.#port !== port) return;
      this.#port = undefined;
      for (const w of this.#calls.values()) w.no(new Local("Io's background stopped for a moment. Try again."));
      this.#calls.clear();
      setTimeout(() => this.open(), 250);
    });
  }

  call(call: Call, ...args: unknown[]): Promise<unknown> {
    const port = this.#port;
    if (!port) return Promise.reject(new Local("Io's background stopped for a moment. Try again."));
    const id = ++this.#id;
    return new Promise((ok, no) => {
      this.#calls.set(id, { ok, no });
      port.postMessage({ t: "call", id, call, args } satisfies ToHost);
    });
  }
  /** Lends this browser, by a press made here. */
  lend(p: Press, task: boolean): Promise<unknown> {
    spend(p);
    return this.call("lend", { press: true }, task);
  }
}
