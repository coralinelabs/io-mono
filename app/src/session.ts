// The one owner of "which box is this browser on". It holds what this browser keeps of itself, as one record: its key,
// its box, the last entries it has verified, and any setup or pairing under way. The record is changed whole, in one
// transaction, and only by a tab that still stands on the key it loaded: a second tab can neither wipe nor replace
// what the first one stands on, it is told that the browser changed. A change is written before anything is asked of
// a server. Nothing moves this browser without a press: a pairing link only ever becomes a question.
// Everything that signs goes through here, and takes a press (press.ts). There is no page in this file: it says
// which stage this browser is at, and the page draws that.
import { locale, t } from "./i18n.ts";
import { sensitive } from "./sensitive.ts";
import { deviceLabel, stepped } from "../../src/core/channel.ts";
import { Changed, type Client, type ClientEvents, Decided, DoorSilent, type Heads, NoAnswer, NotSent, Said, Unfit } from "../../src/core/client.ts";
import { b64, equal, random, UNSEEN } from "../../src/core/bytes.ts";
import { checkPublic, fingerprint, generate, type Identity, idOf, publicBytes, safetyCode, sign } from "../../src/core/keys.ts";
import { BROWSER_REQUEST_MS, sealBrowserRequest } from "../../src/core/connect.ts";
import { typedNumbers } from "../../src/core/setup.ts";
import { decodeLetNote, encodeLetNote } from "../../src/core/note.ts";
import type { Entry, LogName } from "../../src/core/log.ts";
import type { KeptSecret, ModelSaid, VaultState } from "../../src/core/seal.ts";
import { type AgentGraph, type ModelStudioState, type ProviderInput, StudioError } from "../../src/core/studio.ts";
import { type AgentInfo, type BrowserInfo, type ModelAnswer, pairLink, type PairLink, parsePairLink, type ScreenFrame } from "../../src/core/wire.ts";
import { boxKeys, letTarget, Link, type LinkEnd, type LinkState, Moved, Parted, provision, type Saved, Stepped, Unkept } from "./link.ts";
import { mergeHeads, whatLinkDoes } from "./model.ts";
import { type Press, spend } from "./press.ts";
import { type Answer, bindName, giveUp, isPending, newClaim, numbersOf, type Pending, sendClaim, type SetupView, setupView, waitForBox, workspaceAddress } from "./setup.ts";
import * as store from "./store.ts";

/** What this browser keeps of itself. A key is CryptoKeys the page can use and cannot read. */
export interface Kept {
  v: 5; // the form of this record: another number is another Io's to read
  me?: Identity; // this browser's key
  box?: Saved; // the box it is on
  // how it came to be on it: its own claim of a name (`check`: where the card for the installer's six numbers is,
  // after a setup by a note), or a pairing link (and when)
  how?: { name: string; check?: "open" | "closed" | "checked" } | { link: number };
  heads?: Heads; // the last entries of each log it has verified
  confirmed?: number; // how far the door has confirmed reading the device list
  parted?: string; // the history parted: this browser stopped for good, and why
  setup?: Pending; // a name claimed, waiting for its computer (with `box`: the workspace of the answer it went on with, not yet the name's)
  joining?: {
    approvedLocked?: boolean;
    me: Identity; link: PairLink; box: Saved;
    note: { requestId: Uint8Array; expires: number; label: string; token: Uint8Array };
    // The same sealed request and check code survive background suspension or a reload.
    owner?: { name: string; request: string; code: string };
  };
  pairing?: { code: string; until: number }; // an invitation address for the new device
}

/** The key a tab stands on: what every change to the record is checked against. */
const stands = (r?: Kept) => r?.joining?.me.id ?? r?.me?.id;

/** Where this browser is. The page shows a gate for every stage but `member`. */
export type Stage =
  | { at: "loading" }
  | { at: "none" } // nothing kept: pick a name, or open a pairing link
  | { at: "cannot"; why: string } // what it kept cannot be read or written: nothing is done on a guess
  // (`several`: more than one computer answered the note; `answers` are theirs, by their six numbers, for the person to choose)
  | { at: "claiming"; pending: SetupView; state: "waiting" | "expired" | "taken" | "several"; answers?: { digest: string; numbers: string }[] }
  | { at: "asked"; does: "join" | "again" | "reach" | "move"; link: PairLink; name?: string } // a named handoff or a recovery link
  | { at: "connecting"; name: string; label: string; request: string; code: string; expires: number; nonce: string }
  | { at: "approvedLocked"; name?: string }
  | { at: "joining"; fp: string; safety: string; note: string; waiting: boolean } // `waiting`: the box has the code; a device has yet to let this one in
  | { at: "failed"; why: string; expired?: "checking" | "ended" } // a join that did not work
  | { at: "member"; link: LinkState }
  // (`cleared`: not by the box's word; what this browser kept is gone from it. `own`: by this browser's own sign-out)
  | { at: "removed"; cleared?: boolean; own?: boolean }
  | { at: "parted"; why: string }
  | { at: "update"; newer: boolean } // the box's records follow other rules than this page reads
  | { at: "moved" }; // another tab changed which box this browser is on

/**
 * What a page takes of an open connection: the verified logs and their folds, and what can be asked through it. A
 * Client is one; in the extension's pages it is a mirror of the background's (remote.ts).
 */
export type Shown = Pick<Client, "boxId" | "roster" | "chat" | "entries" | "agents" | "standing" | "removal" | "say" | "stop" | "answer" | "files" | "watchScreen" | "screenInput"> & {
  unlockingDevices?: readonly string[];
  freshContext?: boolean;
  readonly me: { id: string };
};

/** What a page uses of the session: this class, or in the extension's pages its view of the background's (remote.ts). */
export interface SessionLike {
  readonly stage: Stage;
  readonly rec?: { how?: Kept["how"]; box?: { relay: string; boxId: string } };
  readonly promised?: boolean;
  readonly confirmed: number;
  readonly opened?: { raw: string; until: number };
  readonly name: string;
  readonly client?: Shown;
  readonly hasStudio?: boolean;
  doorNow(): number;
  quiet(): number;
  wake(used: boolean): void;
  load(): Promise<void>;
  offer(text: string, name?: string): void;
  stay(): void;
  go(p: Press, name?: string): Promise<void>;
  again(): void;
  back(): Promise<void>;
  claim(name: string): Promise<void>;
  savedRecovery(): Promise<void>;
  choose(p: Press, digest: string): Promise<void>;
  checkNumbers(text: string): Promise<boolean>;
  closeCheck(): Promise<void>;
  forget(p: Press): Promise<void>;
  decide(p: Press, request: string, run: boolean, minutes?: number): Promise<void>;
  revoke(p: Press, request: string): Promise<void>;
  giveSecret(p: Press, request: string, value: string): Promise<void>;
  secrets(): Promise<{ at: number; vault: VaultState; model?: ModelSaid; secrets: KeptSecret[] }>;
  forgetSecret(p: Press, name: string): Promise<{ at: number; vault: VaultState; secrets: KeptSecret[] }>;
  model(p: Press, q: ModelPress, shown?: number, fresh?: boolean): Promise<ModelAnswer>;
  lookModel(q: { url?: string; providerId?: string; name?: string }): Promise<ModelAnswer>;
  studio(): Promise<ModelStudioState>;
  saveProvider(p: Press, input: ProviderInput, shown: number, fresh?: boolean): Promise<ModelStudioState>;
  removeProvider(p: Press, providerId: string, shown: number): Promise<ModelStudioState>;
  saveGraph(p: Press, graph: AgentGraph, opts: { activate?: boolean; shown: number; fresh?: boolean }): Promise<ModelStudioState>;
  activateGraph(p: Press, graphId: string, shown: number, fresh?: boolean): Promise<ModelStudioState>;
  deleteGraph(p: Press, graphId: string, shown: number): Promise<ModelStudioState>;
  remove(p: Press, id: string): Promise<void>;
  pair(p: Press): Promise<void>;
  submitLetNote(p: Press, text: string): Promise<void>;
}

export interface SessionEvents {
  stage(s: Stage): void;
  open(c: Shown): void | Promise<void>; // a connection is in: both logs read and checked
  entry(c: Shown, log: LogName, e: Entry): void; // a new entry (one of the device list: after it was kept)
  delta(agent: string, text: string, generation?: number, reset?: boolean): void;
  agents(list: AgentInfo[]): void;
  screen(f: ScreenFrame): void;
  refused(text: string): void; // the box's own no to something that carried no number (a step on the desktop)
  door(): void; // the door's word moved: where this device stands with it, how far it has confirmed
  changed(): void; // who waits to be let in, the open link
  said(text: string): void; // a line for the person that belongs to no place on the page
  /** Browser use changed (a view of the extension's is told: remote.ts). */
  lend?(): void;
  /** What the box says of browser use (the extension's background acts on it: app/ext/browse.ts). */
  browse?(call: Parameters<NonNullable<ClientEvents["browse"]>>[0]): void;
  browser?(m: Parameters<NonNullable<ClientEvents["browser"]>>[0]): void;
  browsers?(list: BrowserInfo[]): void;
  /** Another device updated Agent Graph Studio state to version `n`. */
  studio?(n: number): void;
}

/** A sentence of the page's own, for the person. */
export class Local extends Error {}

const UNSEEN_ALL = new RegExp(UNSEEN.source, "gu");

/**
 * Why something did not go through, in the page's words. The client's own sentences are known; anything else is what
 * the computer said, shown as that: cut, on one line, and never as Io's own. `signed`: a statement went out with it.
 */
/** What the person's press names of the box's model (SPEC §18): the agent's card, the trial again, or a model from the settings. */
export type ModelPress = { ask: string } | { trial: true } | { url: string; name?: string; as: string; key?: string; secret?: string; kept?: boolean };

export function explain(e: unknown, signed = false, until?: string): string {
  const m = e instanceof Error ? e.message : String(e);
  // (someone else's words, for showing: on one line, nothing unseen, and not much of it)
  const words = m.replace(UNSEEN_ALL, " ").replace(/\s+/g, " ").trim().slice(0, 160);
  if (e instanceof Local || e instanceof Unfit || e instanceof StudioError) return m; // (Io's own sentences)
  if (e instanceof DoorSilent) {
    return e.stored ? t("Io saved your request. The computer running Io hasn’t confirmed it yet, so it may not be in effect.")
      : e.behind ? t("This tab is missing recent changes. Nothing was signed. Wait for it to sync and try again.")
      : t("The computer running Io didn’t respond. Nothing was signed. Try again in a moment.");
  }
  if (e instanceof Decided) return t("This request has already been answered.");
  if (e instanceof Changed) return t("The request changed. Nothing was signed. Review it again.");
  if (e instanceof NotSent) return t("Not sent. Enter it again.");
  if (e instanceof NoAnswer) {
    if (!signed) return t("No response from the computer running Io.");
    return until
      ? t("No response from the computer running Io. Your signed request may still go through until {until}.", { until })
      : t("No response from the computer running Io. Your signed request may still go through.");
  }
  // (a message that is too long for one: the two numbers are the computer's, the sentence is the page's own)
  if (e instanceof Said && e.long) {
    const n = (v: number) => v.toLocaleString(locale);
    // (the two numbers count as JavaScript does, where an emoji is two or more: the sentence says how much is too much)
    return t("That message is too long: shorten it by about {count} characters (an emoji counts as two or more), or attach it as a file.", { count: n(e.long.size - e.long.limit) });
  }
  // the box's own no is the box's: said as its words, never as Io's
  if (e instanceof Said) return t("Your workspace said: {words}", { words });
  return t("That didn't work: {words}", { words });
}

/** A name for this browser that a person recognises on another screen: "Chrome on Mac". */
export function deviceName(): string {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
    : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "this device";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari" : "a browser";
  return `${browser} on ${os}`;
}

export class Session implements SessionLike {
  rec?: Kept; // what is kept, as this tab last read or wrote it
  stage: Stage = { at: "loading" };
  promised?: boolean; // whether the browser promised to keep its storage
  #under: Stage = { at: "loading" }; // where this browser is, while a question about a link is up
  #link?: Link;
  #claim?: { stopped: boolean };
  #answers?: Answer[]; // the answers the person is to choose between (each holds a first key: zeroed when they go)
  #after = 0; // an answer whose workspace was not reached is not gone on with again before this
  #joining?: { stopped: boolean };
  #work: Promise<unknown> = Promise.resolve(); // the device list's entries, one after the other
  #saving?: ReturnType<typeof setTimeout>;
  #ahead = 0; // the door's clock against this browser's, as last heard
  #silent = 0; // since when the door has not confirmed where this device stands (0: it has)
  #own = false; // this browser signed itself out: its removal, when the list shows it, is said as that
  #tabs = typeof BroadcastChannel === "function" ? new BroadcastChannel("io-app-v5") : undefined;

  constructor(readonly ev: SessionEvents, readonly name = deviceName()) {
    if (this.#tabs) this.#tabs.onmessage = () => void this.#look();
  }

  get client(): Client | undefined {
    return this.#link?.client;
  }
  get hasStudio(): boolean | undefined {
    return this.client?.hasStudio;
  }
  /** Where this browser is, whatever question about a link stands over it (the stage that is shown is the question then). */
  get under(): Stage {
    return this.#under;
  }
  /** The door's time as far as this browser knows it: the door's last word and the time since; its own clock until then. */
  doorNow(): number {
    return this.client?.doorNow() ?? Date.now() + this.#ahead;
  }
  /** How far the door has confirmed reading the device list (what it confirmed once, it does not take back). */
  get confirmed(): number {
    return Math.max(this.rec?.confirmed ?? -1, this.client?.confirmed.box ?? -1);
  }
  /** For how long the door has not confirmed where this device stands (0: it has). */
  quiet(): number {
    return this.client && this.#silent ? Date.now() - this.#silent : 0;
  }
  /** The link this browser opened for a new device, while it can be used. */
  get opened(): { raw: string; until: number } | undefined {
    const p = this.rec?.pairing, b = this.rec?.box;
    return p && b && p.until > Date.now() ? { raw: pairLink({ relay: b.relay, box: b.boxId, code: p.code }), until: p.until } : undefined;
  }

  // ---- the record ----
  /** One change to what is kept, in one transaction, by a tab that still stands on what is kept. */
  async #change(next: (was: Kept | undefined) => Kept | null | undefined): Promise<void> {
    const on = stands(this.rec);
    this.rec = await store.update<Kept>("device", (was) => {
      if (stands(was) !== on) throw new Moved(!was);
      return next(was);
    });
    if (stands(this.rec) !== on) this.#tabs?.postMessage(0);
  }

  /**
   * Keeps a record that holds a new key, and makes sure the browser gives that very key back working (both halves:
   * the one that signs and the one for the channel). A browser that cannot is told so, and nothing stays kept.
   */
  async #keepKey(next: (was: Kept | undefined) => Kept, key: (r: Kept) => Identity | undefined): Promise<void> {
    const before = this.rec;
    await this.#change(next);
    try {
      const k = key((await store.get<Kept>("device"))!)!;
      await sign(k, "storage-check", new Uint8Array(1));
      if (!k.party.agree.rsa || k.party.agree.rsa.extractable || k.party.agree.p384.extractable ||
        "seed" in k.party.agree.mlkem || "seed" in k.party.sign.mldsa) {
        throw new Error("the browser did not retain the protected identity");
      }
    } catch (e) {
      await this.#change(() => before ?? null).catch(() => {});
      throw new Local(t("This browser can't keep a key for Io the safe way ({reason}). Use a current Chrome, Edge, Firefox or Safari, outside a private window.", { reason: (e as Error).message }));
    }
  }

  /** Another tab changed something: is this tab still on what is kept? */
  async #look(): Promise<void> {
    const now = await store.get<Kept>("device").catch(() => this.rec);
    if (stands(now) !== stands(this.rec)) return this.#lost(new Moved(!now));
    if (now?.parted && !this.rec?.parted) (this.rec = now, this.#halt({ at: "parted", why: now.parted }));
  }

  async load(): Promise<void> {
    try {
      this.rec = await store.get<Kept>("device");
      // (a setup kept in the form before this one, whose note carried a private key, is no setup under way)
      if (this.rec?.setup && !isPending(this.rec.setup)) this.rec = { ...this.rec, setup: undefined };
    } catch (e) {
      return this.#set({ at: "cannot", why: (e as Error).message });
    }
    this.#settle();
  }

  // ---- stages ----
  #set(s: Stage): void {
    this.#under = s;
    if (this.stage.at === "asked" && s.at !== "approvedLocked") return;
    this.stage = s;
    this.ev.stage(s);
  }

  /** Stops everything, for a stage this browser stays at. */
  #halt(s: Stage): void {
    this.#stop();
    if (s.at === "removed") this.#own = false; // a later device in this browser has its own sign-out
    this.stage = this.#under = s;
    this.ev.stage(s);
  }

  #stop(): void {
    this.#link?.stop();
    this.#link = undefined;
    if (this.#claim) this.#claim.stopped = true;
    if (this.#joining) this.#joining.stopped = true;
    for (const a of this.#answers ?? []) a.offer.token.fill(0);
    this.#answers = undefined;
    clearTimeout(this.#saving);
    this.#saving = undefined;
  }

  /** Where the record says this browser is, and whatever goes with that: the connection, the wait for a name's computer. */
  #settle(): void {
    const r = this.rec;
    this.#stop();
    if (!r) return this.#set({ at: "none" });
    if (r.v !== 5) return this.#set({ at: "cannot", why: t("it was kept by another version of Io") });
    if (r.joining) return void this.#join(r.joining).catch((e) => this.#lost(e));
    if (r.parted) return this.#set({ at: "parted", why: r.parted });
    if (r.me && r.box && !r.setup) return this.#connect(r.me, r.box);
    if (r.me && r.setup) return void this.#wait(r.me, r.setup).catch((e) => this.#lost(e));
    this.#set({ at: "none" });
  }

  /** This tab can no longer stand on what is kept: said, and everything stops. */
  #lost(e: unknown): void {
    // (what it kept is gone: signed out in another tab, or the site's data was cleared. It has nothing, and says why)
    if (e instanceof Moved && e.gone) return (this.rec = undefined, this.#halt({ at: "removed", cleared: true }));
    this.#halt(e instanceof Parted ? { at: "parted", why: e.message } : e instanceof Moved ? { at: "moved" } : { at: "cannot", why: (e as Error).message });
  }

  // ---- the connection ----
  #connect(me: Identity, saved: Saved, joining?: Extract<Stage, { at: "joining" }>, expires?: number): void {
    const link: Link = this.#link = new Link(me, saved, this.name, {
      approvedLocked: async () => {
        if (this.#link !== link || this.rec?.joining?.me.id !== me.id) return;
        await this.#change((was) => was?.joining?.me.id === me.id
          ? { ...was, joining: { ...was.joining, approvedLocked: true } } : undefined);
        if (this.#link === link && this.rec?.joining?.approvedLocked) {
          this.#set({ at: "approvedLocked", name: this.rec.joining.owner?.name });
        }
      },
      seen: async () => (await this.#fresh()).joining ? undefined : this.rec?.heads,
      saved: async () => {
        const r = await this.#fresh(), at = r.joining?.box ?? r.box;
        if (at?.boxId !== saved.boxId) throw new Moved(!at);
        return at;
      },
      // The pairing's next key, in place of the one the dial began under and nothing else: a change that reads first,
      // so a key another tab's connection kept meanwhile is never written over (SPEC §3).
      step: (was, now, full) =>
        this.#change((r) => {
          const at = r?.joining?.box ?? r?.box;
          if (!r || at?.boxId !== saved.boxId || !equal(at.channel, was)) throw new Stepped();
          const box = { ...at, channel: now, chain: stepped(at.chain, full) };
          return r.joining ? { ...r, joining: { ...r.joining, box } } : { ...r, box };
        }).catch((e) => Promise.reject(e instanceof Moved || e instanceof Stepped ? e : new Unkept((e as Error).message))),
      keep: (c) => this.#keep(c),
      joined: async (c) => {
        if (!this.rec?.joining && this.rec?.setup) return await this.#named(c, me, saved, this.rec.setup, link);
        // this browser is on the link's box from here, with the key that joined; what it kept of another box goes
        const left = this.rec?.box?.boxId;
        // (the pairing as it is kept now: the connection that joined has moved its key on already)
        await this.#change((was) => was?.box?.boxId === saved.boxId && !was.joining ? undefined : { v: 5, me, box: was?.joining?.box.boxId === saved.boxId ? was.joining.box : saved, how: was?.joining?.owner ? { name: was.joining.owner.name } : { link: Date.now() }, heads: c.heads(), confirmed: c.confirmed.box });
        joining = undefined;
        if (left && left !== saved.boxId) {
          await store.forget(`lines:${left}:`).catch(() => {});
          await store.forget(`pins:${left}:`).catch(() => {});
        }
        await this.#keep(c);
      },
      state: (s) => {
        if (this.#link !== link || (this.rec?.setup && !this.rec.joining)) return;
        if (!this.rec?.joining) this.#set({ at: "member", link: s });
        else if (joining && !this.rec.joining.approvedLocked) this.#set({ ...joining, waiting: s === "waiting" });
      },
      open: async (c) => {
        this.#silent = c.standing === "level" ? 0 : Date.now(); // (its first question is on its way)
        if (this.promised === undefined) void store.persist().then((ok) => (this.promised = ok, this.ev.changed()));
        if (this.rec?.pairing && this.rec.pairing.until < Date.now()) await this.#change((was) => was && { ...was, pairing: undefined });
        await this.ev.open(c);
      },
      entry: (c, log, e) => this.#entry(c, log, e),
      delta: (a, text, generation, reset) => this.ev.delta(a, text, generation, reset),
      agents: (l) => this.ev.agents(l),
      screen: (f) => this.ev.screen(f),
      error: (text) => this.ev.refused(text),
      browse: (m) => this.ev.browse?.(m),
      browser: (m) => this.ev.browser?.(m),
      browsers: (l) => this.ev.browsers?.(l),
      studio: (n) => this.ev.studio?.(n),
      reset: () => {
        const c = this.client;
        if (c) void this.#keep(c).then(() => this.client === c && this.ev.open(c)).catch((e) => this.#lost(e));
      },
      confirmed: () => this.#door(true),
      standing: () => this.#door(false),
      ended: (end) => void (this.#link === link && this.#ended(end)),
    }, expires !== undefined, expires);
    void link.run().catch((e) => {
      if (this.#link === link) this.#lost(e);
    });
  }

  /** What is kept, read anew before a dial: another tab may have read further, or changed which box this browser is on. */
  async #fresh(): Promise<Kept> {
    const now = await store.get<Kept>("device").catch((e) => Promise.reject(new Unkept((e as Error).message)));
    if (!now || stands(now) !== stands(this.rec)) throw new Moved(!now);
    if (now.parted && !now.joining) throw new Parted(now.parted);
    return this.rec = now;
  }

  /**
   * Keeps how far this tab has read and how far the door has confirmed: forwards only, and compared by hash with what
   * is kept (another tab's reading too). Two tabs shown two histories: that is kept instead, and this browser stops.
   */
  async #keep(c: Client): Promise<void> {
    const mine = c.heads();
    await this.#change((was) => {
      if (!was) throw new Moved(true);
      if (was.parted) return undefined;
      const m = mergeHeads(was.heads, mine, (log, seq) => c.entries[log][seq]?.hash);
      if (m.parted) return { ...was, parted: m.parted };
      const confirmed = Math.max(was.confirmed ?? -1, c.confirmed.box);
      return m.moved || confirmed !== (was.confirmed ?? -1) ? { ...was, heads: m.heads, confirmed } : undefined;
    }).catch((e) => Promise.reject(e instanceof Moved ? e : new Unkept((e as Error).message)));
    if (this.rec?.parted) throw new Parted(this.rec.parted);
  }

  /** Within a second, and not put off by what comes next. */
  #keepSoon(c: Client): void {
    this.#saving ??= setTimeout(() => {
      this.#saving = undefined;
      if (this.client === c) this.#keep(c).catch((e) => this.#lost(e));
    }, 1000);
  }

  #entry(c: Client, log: LogName, e: Entry): void {
    if (log === "chat") return (this.#keepSoon(c), this.ev.entry(c, log, e));
    // the device list: how far this device has read it is kept before the entry is shown or acted on
    this.#work = this.#work.then(async () => {
      if (this.client !== c) return;
      await this.#keep(c);
      // this device is no longer in, by the list it verified: that is its removal, whoever signed it
      if (!c.roster.devices.has(c.me.id)) return await this.#ended({ why: "removed" });
      this.ev.entry(c, log, e);
    }).catch((err) => this.#lost(err));
  }

  #door(confirmed: boolean): void {
    const c = this.client, now = c?.doorNow();
    if (!c) return;
    if (now !== undefined) this.#ahead = now - Date.now();
    if (c.standing === "level") this.#silent = 0;
    else this.#silent ||= Date.now();
    if (confirmed) this.#keepSoon(c);
    this.ev.door();
  }

  async #ended(end: LinkEnd): Promise<void> {
    const boxId = this.rec?.box?.boxId, joining = !!this.rec?.joining;
    // (the workspace of a setup's answer did not let this browser in this time, or ended before the name was bound)
    if (this.rec?.setup && boxId && !joining && end.why !== "moved" && end.why !== "storage") return this.#unreached();
    if (end.why === "removed") {
      // it forgets its key and what it kept of the box: nothing here can sign as that device again
      this.#stop();
      try {
        await this.#change(() => null);
      } catch (e) {
        // Never offer to reconnect using the removed identity if storage changed or couldn't clear it.
        return this.#lost(e);
      }
      if (boxId) {
        await store.forget(`lines:${boxId}:`).catch(() => {});
        await store.forget(`pins:${boxId}:`).catch(() => {});
      }
      return this.#halt({ at: "removed", own: this.#own });
    }
    if (end.why === "refused" && this.rec?.joining?.approvedLocked) return this.#halt({ at: "approvedLocked", name: this.rec.joining.owner?.name });
    if (end.why === "refused") return this.#halt({
      at: "failed", expired: "ended", why: t("If you already approved this browser, check the connection. Otherwise, start over."),
    });
    if (end.why === "parted" && joining) return this.#halt({ at: "failed", why: t("That workspace's records do not agree with each other.") });
    if (end.why === "parted") {
      // remembered: a reload, or another tab, does not dial a box whose history parted
      await this.#change((was) => was && { ...was, parted: end.text }).catch(() => {});
      this.#tabs?.postMessage(0);
    }
    if (end.why === "moved") return this.#lost(new Moved(end.gone));
    this.#halt(end.why === "parted" ? { at: "parted", why: end.text } : end.why === "update" ? { at: "update", newer: end.newer } : { at: "cannot", why: end.text });
  }

  /** The page is back on line or in view; or (`used`) the person does something in this tab. */
  wake(used: boolean): void {
    this.#link?.wake(used);
  }

  // ---- a name of one's own ----
  /**
   * Claims `name` for this browser: a new key for the new note (a note is dead with its claim), kept with the claim
   * before the names service hears of it. A claim that waits still is only shown again. A claim of the same name that
   * ran out is made again with the same recovery key, its code (if still kept) wrapped anew for the new key.
   */
  async claim(name: string): Promise<void> {
    const was = this.rec;
    if (was && (was.joining || (was.box && !was.setup))) throw new Local(t("This browser is in a workspace already. Reload this page."));
    const old = was?.me && was.setup?.name === name ? { me: was.me, setup: was.setup } : undefined;
    if (old && !old.setup.offer && Date.now() + old.setup.ahead < old.setup.until - 2 * 60_000 && this.stage.at === "claiming" && this.stage.state === "waiting") return this.#settle();
    const me = await generate({ wrapping: await store.wrapping() });
    let prior: Pending["recovery"] | undefined;
    if (old?.setup.recovery.code) {
      const bytes = await store.reveal("recovery-code", old.me.id, old.setup.recovery.code);
      try {
        prior = { code: await store.protect("recovery-code", me.id, bytes), pub: old.setup.recovery.pub };
      } finally {
        bytes.fill(0);
      }
    } else if (old) prior = { pub: old.setup.recovery.pub };
    // (a claim that has not quite run out at the names service is given up first: the name is free for the new one)
    if (old && Date.now() + old.setup.ahead < old.setup.until) await giveUp(old.me, old.setup);
    const pending = await newClaim(me, name, this.name, prior);
    try {
      await this.#keepKey(() => ({ v: 5, me, setup: pending }), (r) => r.me);
      await sendClaim(pending);
    } catch (e) {
      if (e instanceof Moved) return this.#lost(e);
      await this.#change(() => null).catch(() => {});
      this.#settle();
      throw e;
    }
    this.#settle();
  }

  /**
   * The person has their recovery key (they downloaded it, and said so): from here on this browser keeps none of
   * it but its public half, and the setup goes on to the handoff.
   */
  async savedRecovery(): Promise<void> {
    try {
      await this.#change((was) => was?.setup && !was.box ? { ...was, setup: { ...was.setup, recovery: { ...was.setup.recovery, code: undefined } } } : undefined);
    } catch (e) {
      return this.#lost(e);
    }
    const s = this.stage, r = this.rec;
    if (s.at === "claiming" && r?.me && r.setup) {
      const pending = await setupView(r.me, r.setup);
      if (this.stage === s) this.#set({ ...s, pending });
    }
  }

  async #wait(me: Identity, pending: Pending): Promise<void> {
    const stop = this.#claim = { stopped: false };
    const view = await setupView(me, pending);
    if (stop.stopped) return;
    this.#set({ at: "claiming", pending: view, state: "waiting" });
    const got = await waitForBox(me, pending, stop, this.#after);
    if (stop.stopped || !got) {
      if (got && typeof got !== "string" && "answers" in got) for (const a of got.answers) a.offer.token.fill(0);
      return;
    }
    if (typeof got !== "string" && "bound" in got && this.rec?.box?.box.root.sign === got.bound.root.sign) {
      // The name is this browser's own already, for the workspace it kept beside the setup (its first entry arrived
      // before this browser heard so): the setup is over, as it is after every setup.
      const root = got.bound.root.sign;
      await this.#change((was) => was?.setup?.claim.claimDigest === pending.claim.claimDigest && was.box?.box.root.sign === root && !was.joining ? { v: 5, me, box: was.box, how: { name: pending.name, check: "open" } } : undefined);
      return this.#settle();
    }
    // (the name is this browser's own for a workspace it does not keep: it cannot go on there)
    if (typeof got === "string" || "bound" in got) {
      const view = await setupView(me, this.rec?.setup ?? pending);
      if (!stop.stopped) this.#set({ at: "claiming", pending: view, state: typeof got === "string" ? got : "taken" });
      return;
    }
    if (got.answers.length === 1) return await this.#go(me, pending, got.answers[0], false);
    // more than one computer answered: only one is the person's, and the six numbers its installer ended with say which
    this.#answers = got.answers;
    this.#set({ at: "claiming", pending: view, state: "several", answers: got.answers.map((a) => ({ digest: a.digest, numbers: a.numbers })) });
  }

  /** Of several answers, the one whose numbers the person's installer ended with: gone on with as one answer is, by a press. */
  async choose(p: Press, digest: string): Promise<void> {
    spend(p);
    const s = this.stage, r = this.rec, a = this.#answers?.find((x) => x.digest === digest);
    if (s.at !== "claiming" || s.state !== "several" || !a || !r?.me || !r.setup) return;
    this.#answers = this.#answers!.filter((x) => x !== a);
    this.#stop();
    await this.#go(r.me, r.setup, a, true).catch((e) => this.#lost(e));
  }

  /**
   * An answer gone on with (`chosen`: of several, by the person). Its workspace's pairing is made with the answer's
   * first key, once, and kept beside the setup before anything is dialled, so that a reload goes on from here. An
   * answer this browser went on with before keeps the pairing it has, as it stands by now (a connection may have
   * moved its key on): it is never made again from the answer. Another answer's pairing takes its place only when
   * the person said that one is theirs, or when it is the only answer there is.
   */
  async #go(me: Identity, pending: Pending, a: Answer, chosen: boolean): Promise<void> {
    const { offer } = a, on = this.rec?.box && this.rec.setup?.offer === a.digest;
    let box: Saved | undefined;
    try {
      if (!on) box = await provision(me, { relay: offer.relay, box: offer.box, boxId: await idOf(offer.box.root) }, offer.token, offer.requestId);
    } finally {
      offer.token.fill(0);
    }
    await this.#change((was) => {
      if (was?.setup?.claim.claimDigest !== pending.claim.claimDigest || was.joining) return undefined;
      const same = was.box && was.setup.offer === a.digest, setup = { ...was.setup, offer: a.digest, chosen: chosen || (same && was.setup.chosen) || undefined };
      if (same) return chosen && !was.setup.chosen ? { ...was, setup } : undefined;
      return box ? { v: 5, me: was.me, box, setup } : undefined;
    });
    const r = this.rec;
    if (r?.me && r.box && r.setup?.offer === a.digest) return await this.#reach(r.me, r.box, r.setup);
    this.#settle();
  }

  /**
   * The answer's workspace, dialled as this browser's key (the full exchange: both ends prove theirs). A workspace that
   * does not let it in within about 20 seconds ends the link (`refused`): the wait goes on (#unreached).
   */
  async #reach(me: Identity, box: Saved, pending: Pending): Promise<void> {
    const stop = this.#claim = { stopped: false };
    const view = await setupView(me, pending);
    if (stop.stopped) return;
    this.#set({ at: "claiming", pending: view, state: "waiting" });
    this.#connect(me, box, undefined, Date.now() + 20_000);
  }

  /**
   * The first connection to the answer's workspace stands: the name's first entry, signed here, for that workspace. Once
   * the names service has it, the setup is over, and the record is what it is after every setup. A name that is
   * anyone else's, or a claim that ran out, ends it here: that workspace is forgotten.
   */
  async #named(c: Client, me: Identity, saved: Saved, pending: Pending, link: Link): Promise<void> {
    const stop = this.#claim ?? { stopped: true };
    const got = await bindName(me, pending, saved, stop);
    // (the person started over meanwhile, or another tab did: nothing of this is theirs any more)
    if (stop.stopped || this.#link !== link) throw new Error("the setup did not go on");
    if (got === "bound") {
      await this.#change((was) => was?.setup?.claim.claimDigest === pending.claim.claimDigest && was.box?.boxId === saved.boxId && !was.joining
        ? { v: 5, me, box: was.box, how: { name: pending.name, check: "open" }, heads: c.heads(), confirmed: c.confirmed.box }
        : undefined);
      return await this.#keep(c);
    }
    if (got) {
      await this.#change((was) => was?.setup?.claim.claimDigest === pending.claim.claimDigest && !was.joining ? { v: 5, me, setup: { ...was.setup, offer: undefined, chosen: undefined } } : undefined);
      this.#halt({ at: "claiming", pending: await setupView(me, pending), state: got });
    }
    throw new Error("the setup did not go on");
  }

  /**
   * The answer gone on with did not let this browser in this time (its computer may be asleep, or away from the
   * network for a moment; or it is no workspace at all). Nothing kept is given up for that: its pairing stays as it
   * is, and the wait goes on, which goes on with that answer again in a moment, or, where another computer has
   * answered meanwhile, asks the person which is theirs.
   */
  #unreached(): void {
    this.#stop();
    this.#after = Date.now() + 10_000;
    this.#settle();
  }

  /** The six numbers the installer ended with, as the person typed them: whether they are this browser's and its workspace's. */
  async checkNumbers(text: string): Promise<boolean> {
    const r = this.rec, typed = typedNumbers(text);
    if (!typed || !r?.me || !r.box || !r.how || !("name" in r.how)) return false;
    const same = typed === await numbersOf(r.me, r.box.box);
    if (same) await this.#check("checked");
    return same;
  }

  /** The card for the six numbers is closed for good (they can be checked in the settings still). */
  async closeCheck(): Promise<void> {
    await this.#check("closed");
  }

  async #check(to: "closed" | "checked"): Promise<void> {
    await this.#change((was) => was?.how && "name" in was.how && was.how.check && was.how.check !== "checked" ? { ...was, how: { ...was.how, check: to } } : undefined);
    this.ev.changed();
  }

  // ---- a pairing link ----
  /** A pairing link, pasted or opened as an address. It does nothing by itself: it becomes a question, or nothing. */
  offer(text: string, name?: string): void {
    let link: PairLink;
    try {
      link = parsePairLink(text.includes("#pair=") ? decodeURIComponent(text.split("#pair=")[1]) : text.trim());
    } catch {
      return this.ev.said(t("That isn't a pairing link."));
    }
    // (while what this browser kept cannot be read, nothing is known of where it is: no link moves it then)
    // (nor from a request the computer's owner may still approve; one that expired is no reason to turn a fresh link away)
    const rec = this.rec;
    if (rec?.joining?.approvedLocked || ["loading", "cannot", "moved"].includes(this.#under.at) || (rec?.joining?.owner && rec.joining.note.expires > Date.now())) return;
    const does = whatLinkDoes(rec?.joining && rec.joining.note.expires <= Date.now() ? { ...rec, joining: undefined } : rec, link);
    if (does === "in") return this.ev.said(t("This browser is already connected to that workspace."));
    this.ev.stage(this.stage = { at: "asked", does, link, name });
  }

  /** The answer to a link is no: it is dropped, and nothing changed. */
  stay(): void {
    this.stage = this.#under;
    this.ev.stage(this.stage);
  }

  /** The answer is yes, by a press: a new key for the link's computer (or its new address), kept before anything is dialed. */
  async go(p: Press, name?: string): Promise<void> {
    spend(p);
    const q = this.stage;
    if (q.at !== "asked") return;
    if (this.rec?.joining?.approvedLocked) return this.#settle();
    if (q.name !== undefined && name !== q.name) throw new Changed();
    // A named connection is only for a fresh browser. Never replace an existing
    // identity, a recovery in progress or another request via this route.
    if (name !== undefined && (q.does !== "join" || this.#under.at !== "none" || this.rec)) throw new Changed();
    this.stage = this.#under;
    try {
      if (q.does === "reach") await this.#change((was) => was?.box && !was.joining?.approvedLocked ? { ...was, box: { ...was.box, relay: q.link.relay } } : undefined);
      else {
        const existing = this.rec?.joining;
        if (existing?.link.box === q.link.box && existing.note.expires > Date.now()) {
          await this.#change((was) => was?.joining && !was.joining.approvedLocked ? {
            ...was,
            joining: { ...was.joining, link: q.link, box: { ...was.joining.box, relay: q.link.relay } },
          } : undefined);
        } else {
          const { relay, box: boxId } = q.link;
          // The signed name record must still match the exact address the page displayed.
          const address = name === undefined ? undefined : await workspaceAddress(name);
          if (address && (address.boxId !== boxId || address.relay !== relay)) throw new Changed();
          const box = address?.box ?? await boxKeys(relay, boxId);
          const me = await generate({ wrapping: await store.wrapping() });
          const requestId = random(32), token = random(32);
          try {
            const saved = await provision(me, { relay, box, boxId }, token, requestId);
            const note = {
              requestId, token: await store.protect("let-token", me.id, token, boxId),
              label: deviceLabel(this.name), expires: Date.now() + BROWSER_REQUEST_MS,
            };
            const owner = name === undefined ? undefined : {
              name,
              ...await sealBrowserRequest(me, box.root, name, relay, encodeLetNote({
                ...note, target: letTarget(boxId), public: publicBytes(me.pub), token,
              })),
            };
            if (owner && (this.rec || this.stage.at !== "none")) throw new Changed();
            await this.#keepKey((was) => {
              if (was?.joining?.approvedLocked || (owner && was)) throw new Changed();
              return { ...(was ?? { v: 5 }), joining: { me, link: q.link, box: saved, note, owner } };
            }, (r) => r.joining?.me);
          } finally {
            token.fill(0);
          }
        }
      }
    } catch (e) {
      if (this.rec?.joining?.approvedLocked) return this.#settle();
      return e instanceof Moved ? this.#lost(e) : this.#halt({ at: "failed", why: (e as Error).message });
    }
    this.#settle();
  }

  async #join(joining: NonNullable<Kept["joining"]>): Promise<void> {
    const run = this.#joining = { stopped: false };
    const { me, box, note } = joining;
    if (joining.approvedLocked) {
      this.#set({ at: "approvedLocked", name: joining.owner?.name });
      this.#connect(me, box, undefined, Infinity);
      return;
    }
    if (note.expires <= Date.now()) {
      // The browser may already have been approved. Check with the existing key without showing the expired note.
      this.#set({ at: "failed", expired: "checking", why: t("Checking whether this browser was approved…") });
      this.#connect(me, box, undefined, note.expires);
      return;
    }
    if (joining.owner) {
      // No plaintext note crosses into the app window on this path.
      // (the check code is this key's own fingerprint, as the computer shows it: made anew from the key and never read
      // back, since an Io before this one may have kept a code of another form, six digits, beside the same request)
      const code = await fingerprint(me.pub);
      if (run.stopped || this.rec?.joining?.me.id !== me.id) return;
      this.#set({ at: "connecting", ...joining.owner, code, label: note.label, expires: note.expires, nonce: joining.link.code });
      this.#connect(me, box, undefined, note.expires);
      return;
    }
    const token = await store.reveal("let-token", me.id, note.token, box.boxId);
    let text: string;
    try {
      text = encodeLetNote({ ...note, target: letTarget(box.boxId), public: publicBytes(me.pub), token });
    } finally {
      token.fill(0);
    }
    const [fp, safety] = await Promise.all([fingerprint(me.pub), safetyCode(me.fp)]);
    if (run.stopped || this.rec?.joining?.me.id !== me.id) return;
    this.#connect(me, box, { at: "joining", fp, safety, note: text, waiting: false }, note.expires);
  }

  /** Once more, after a join that did not work. */
  again(): void {
    this.#settle();
  }

  /**
   * Gives up a pairing or a claim under way. What this browser was on before stays as it was. A claim is given up at
   * the names service too, signed with its key before that key is thrown away here: the name is free at once, for this
   * browser as for anyone, and does not count against the day's few new names. A workspace of an answer that was not
   * the name's yet goes with it.
   */
  async back(): Promise<void> {
    if (this.rec?.joining?.approvedLocked) return;
    this.stage = this.#under;
    const r = this.rec, claim = r?.joining ? undefined : r?.setup;
    if (claim && r?.me) (this.#stop(), await giveUp(r.me, claim));
    await this.#change((was) => was?.joining?.approvedLocked ? undefined : was?.joining ? (was.me ? { ...was, joining: undefined } : null) : was?.setup ? null : undefined).catch(() => {});
    this.#settle();
  }

  /**
   * Forgets the computer this browser is on, here only: for a computer that is gone. Its key is thrown away; the
   * computer still lists the device until someone removes it there.
   */
  async forget(p: Press): Promise<void> {
    spend(p);
    const boxId = this.rec?.box?.boxId;
    this.#stop();
    await this.#change(() => null).catch(() => {});
    if (boxId) await store.forget(`lines:${boxId}:`).catch(() => {});
    this.#settle();
  }

  // ---- what signs: each takes a press, and its facts from the verified logs ----
  #live(): Client {
    const c = this.client;
    if (!c) throw new Local(t("Io is offline. Try again once it reconnects."));
    return c;
  }

  /** Run it or don't; `minutes`: a yes that also opens a window. The level and the request's facts are the client's to read. */
  async decide(p: Press, request: string, run: boolean, minutes?: number): Promise<void> {
    spend(p);
    await this.#live().decide(request, run, minutes);
  }

  /** Ends a window early. Done when the door has read it. */
  async revoke(p: Press, request: string): Promise<void> {
    spend(p);
    await this.#live().revoke(request);
  }

  /**
   * Gives the agent a secret it asked for: sealed here for the computer's door, which alone opens it (the client
   * checks the door's key for it, and reads what is asked for from the verified conversation). Its press is spent on
   * this one value.
   */
  async giveSecret(p: Press, request: string, value: string): Promise<void> {
    spend(p);
    const why = sensitive(value);
    if (why) throw new Local(why);
    await this.#live().giveSecret(request, value);
  }

  /** What the computer's door keeps of secrets, by its own signed list: names and what each is for, never a value. */
  async secrets(): Promise<{ at: number; vault: VaultState; model?: ModelSaid; secrets: KeptSecret[] }> {
    return await this.#live().secrets();
  }

  /**
   * The person's press for the box's model (SPEC §18): on the agent's card, for the trial again, or in the settings
   * (an address, the model there, what it was looked at as, and its key: typed and sealed here for the door and for
   * that address alone, a kept secret's, or the one the address has). This device signs the statement; its press is
   * spent on it. `shown`: the number of the choice the page showed as in effect (the settings' line): nothing is
   * signed where it is another by now.
   */
  // Never silently fall back to replaying history with an older host.
  #destination(fresh?: boolean): Client & {
    model(q: ModelPress, shown?: number, fresh?: boolean): Promise<ModelAnswer>;
    saveProvider(input: ProviderInput, shown: number, fresh?: boolean): Promise<ModelStudioState>;
    activateGraph(id: string, shown: number, fresh?: boolean): Promise<ModelStudioState>;
  } {
    const c = this.#live();
    if (fresh && !(c as Shown).freshContext) throw new Local(t("Update Io to start without sharing recent history."));
    return c;
  }

  async model(p: Press, q: ModelPress, shown?: number, fresh?: boolean): Promise<ModelAnswer> {
    spend(p);
    const why = "url" in q && q.key && sensitive(q.key);
    if (why) throw new Local(why);
    return await this.#destination(fresh).model(q, shown, fresh);
  }

  /**
   * What an address or saved provider lists, asked of the door (§18): it changes nothing and takes no press.
   * `url` and `providerId` are mutually exclusive; whatever else was handed over is left out.
   */
  async lookModel(q: { url?: string; providerId?: string; name?: string }): Promise<ModelAnswer> {
    return await this.#live().lookModel({
      ...(typeof q?.url === "string" && q.url ? { url: q.url } : {}),
      ...(typeof q?.providerId === "string" && q.providerId ? { providerId: q.providerId } : {}),
      ...(typeof q?.name === "string" && q.name ? { name: q.name } : {}),
    });
  }

  /** Complete authenticated Agent Graph Studio snapshot (read-only; takes no press). */
  async studio(): Promise<ModelStudioState> {
    return await this.#live().studio();
  }

  async saveProvider(p: Press, input: ProviderInput, shown: number, fresh?: boolean): Promise<ModelStudioState> {
    spend(p);
    const why = input.key && sensitive(input.key);
    if (why) throw new Local(why);
    return await this.#destination(fresh).saveProvider(input, shown, fresh);
  }

  async removeProvider(p: Press, providerId: string, shown: number): Promise<ModelStudioState> {
    spend(p);
    return await this.#live().removeProvider(providerId, shown);
  }

  async saveGraph(p: Press, graph: AgentGraph, opts: { activate?: boolean; shown: number; fresh?: boolean }): Promise<ModelStudioState> {
    spend(p);
    return await this.#destination(opts.fresh).saveGraph(graph, opts);
  }

  async activateGraph(p: Press, graphId: string, shown: number, fresh?: boolean): Promise<ModelStudioState> {
    spend(p);
    return await this.#destination(fresh).activateGraph(graphId, shown, fresh);
  }

  async deleteGraph(p: Press, graphId: string, shown: number): Promise<ModelStudioState> {
    spend(p);
    return await this.#live().deleteGraph(graphId, shown);
  }

  /** Has the door let go of the secret of that name; resolves with what it keeps after. */
  async forgetSecret(p: Press, name: string): Promise<{ at: number; vault: VaultState; secrets: KeptSecret[] }> {
    spend(p);
    return await this.#live().secrets(name);
  }

  /** Removes a device (this one: signs out), keeping what the client's `removal` says stays. Done when the door has read it. */
  async remove(p: Press, id: string): Promise<void> {
    spend(p);
    const c = this.#live();
    // (this browser's own sign-out is said as that when the list shows it gone, not as a removal by someone else;
    // a sign-out that was not even stored is none)
    if (id === c.me.id) this.#own = true;
    await c.removeDevice(id, c.removal(id).keep).catch((e) => {
      if (!(e instanceof DoorSilent && e.stored)) this.#own = false;
      throw e;
    });
  }

  /** Makes an invitation address. Admission requires a separate enrollment note. */
  async pair(p: Press): Promise<void> {
    spend(p);
    this.#live();
    const code = { code: b64(random(32)), until: Date.now() + 10 * 60_000 };
    await this.#change((was) => was && { ...was, pairing: code });
    this.ev.changed();
  }
  async submitLetNote(p: Press, text: string): Promise<void> {
    spend(p);
    const client = this.#live();
    // (its time is the client's to judge, by the door's time once level: this browser's clock may run ahead)
    const note = decodeLetNote(text);
    note.token.fill(0);
    if (note.target !== letTarget(client.boxId) || !checkPublic({ sign: b64(note.public.sign), agree: b64(note.public.agree) })) {
      throw new Local(t("This enrollment note belongs to another workspace or has an invalid device key."));
    }
    await client.submitLetNote(text);
  }

}
