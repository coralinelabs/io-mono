// The connection to your workspace: through the relay, as this device, for as long as the page is open. It dials,
// opens the client (which checks everything the box shows it against what this device saw before), and when the
// connection ends it says what that means: this device was removed (on the evidence of the device list, which checked
// out), the history parted, the records follow other rules, another tab took its place, or it was only lost. Only a lost
// connection is dialed again by itself, with a pause that grows. Joining with a pairing link is the same connection:
// the newcomer dials with credentials derived from its enrollment note. The extension dials in its background.
//
// The pairing's key moves on at every connection (SPEC §3): what the exchange makes of it is kept, in place of the one
// the dial began under, before this device says anything on the new connection. One exchange runs at a time for a
// pairing, across this browser's tabs, so each begins under the key the one before it left.
import { t } from "./i18n.ts";
import { BoxError, Client, type ClientEvents, type Heads, HistoryError, Read, RemovedError, RulesError } from "../../src/core/client.ts";
import { type ChainMark, openSocket, type Pipe, RelayError, resumes, ResumeRefused, socketPipe } from "../../src/core/channel.ts";
import { type BoxPublic, checkBox, fpOf, type Identity, idOf } from "../../src/core/keys.ts";
import { type Entry, type LogName, RULES } from "../../src/core/log.ts";
import { isBoxPublic } from "../../src/core/wire.ts";
import { hex, random, unb64 } from "../../src/core/bytes.ts";
import { derivePairKeys } from "../../src/core/note.ts";
import { SIZE } from "../../src/core/suite.ts";
import * as store from "./store.ts";

/** The authenticated address of a workspace. */
export interface Address {
  relay: string;
  box: BoxPublic;
  boxId: string;
}

export interface Saved extends Address {
  channel: Uint8Array;
  door: Uint8Array;
  vault: Uint8Array;
  /** How far the pairing's key (`channel`) has moved on from its note's. */
  chain?: ChainMark;
}

/** A lowercase note target derived from the workspace's pinned root ID. */
export const letTarget = (boxId: string): string => hex(unb64(boxId, SIZE.id));

export async function provision(me: Identity, at: Address, token: Uint8Array, requestId: Uint8Array): Promise<Saved> {
  const { channel, door } = await derivePairKeys(token, unb64(await fpOf(at.box.root), SIZE.hash), me.party.fp, requestId);
  let vault: Uint8Array | undefined;
  try {
    // Each browser holds an independent random 32-byte vault wrapping secret V, never derivable from setup material.
    vault = random(SIZE.secret);
    const [C, D, V] = await Promise.all([
      store.protect("channel", me.id, channel, at.boxId),
      store.protect("door", me.id, door, at.boxId),
      store.protect("vault", me.id, vault, at.boxId),
    ]);
    return { ...at, channel: C, door: D, vault: V };
  } finally {
    channel.fill(0);
    door.fill(0);
    vault?.fill(0);
  }
}

/** Another tab changed which box this browser is on, or (`gone`) what it kept is no longer there: this tab stops. */
export class Moved extends Error {
  constructor(readonly gone = false) {
    super("this browser changed in another tab");
  }
}
/** What is kept of the pairing is no longer what this dial began under: another tab's connection moved it on. Dialed again. */
export class Stepped extends Error {}
/** Two tabs of this browser were shown two histories. */
export class Parted extends Error {}
/** The browser would not keep, or give back, what this device has read. */
export class Unkept extends Error {}

export type LinkState =
  | "connecting" // the first dial of this page
  | "waiting" // the newcomer is waiting for enrollment
  | "open"
  | "away" // lost, and being dialed again
  | "garbled" // the box answers, and what it shows does not check out: dialed again, more slowly
  | "resting"; // a newer tab took this one's place: it waits until it is used

/** Why a connection will not be dialed again. */
export type LinkEnd =
  | { why: "removed" }
  | { why: "parted"; text: string }
  | { why: "update"; newer: boolean } // the records follow other rules: newer than this page reads, or older
  | { why: "refused" } // the enrollment note expired before a connection opened
  | { why: "moved"; gone: boolean }
  | { why: "storage"; text: string }; // the browser would not keep how far this device has read

/** What a connection needs of whoever owns it (session.ts). */
export interface LinkHost extends Pick<ClientEvents, "agents" | "screen" | "error" | "confirmed" | "standing" | "browse" | "browser" | "browsers" | "studio" | "reset"> {
  delta?(agent: string, text: string, generation?: number, reset?: boolean): void;
  approvedLocked?(): Promise<void>;
  /** The last entries this browser has verified, read anew before every dial. */
  seen(): Promise<Heads | undefined>;
  /** What is kept of the pairing, read anew before every dial as this device: another tab's connection moves its key on too. */
  saved(): Promise<Saved>;
  /**
   * Keeps the pairing's next key (`now`, protected) in place of the one this dial began under (`was`), for good, before
   * it returns; `full`: the exchange was a full one. Throws Stepped when what is kept is no longer `was`.
   */
  step(was: Uint8Array, now: Uint8Array, full: boolean): Promise<void>;
  /** Keeps how far the client has read, before anything of it is shown. Throws Parted or Moved. */
  keep(c: Client): Promise<void>;
  /** The first connection of a join is in: this browser belongs to the box from here. */
  joined(c: Client): Promise<void>;
  state(s: LinkState): void;
  open(c: Client): void | Promise<void>;
  entry(c: Client, log: LogName, e: Entry): void;
  ended(end: LinkEnd): void;
}

/** A box's keys as a relay gives them, taken only if they check out against the box's id by themselves. */
export async function boxKeys(relay: string, boxId: string): Promise<BoxPublic> {
  const res = await fetch(`${relay}/key/${boxId}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
  if (!res?.ok) throw new Error(res?.status === 404 ? t("That workspace isn't online right now. Try again in a minute.") : t("The server in that link can't be reached right now."));
  const box = await res.json().catch(() => undefined);
  if (!isBoxPublic(box) || !await checkBox(box) || await idOf(box.root) !== boxId) throw new Error(t("The server in that link answered for another workspace."));
  return box;
}

/**
 * How long a browser that waits to be let in gives its box to begin answering a call (ms). A box answers a device it
 * knows inside a second or two and leaves any other call unanswered; a newcomer that waited out the time a relay
 * holds such a call would be in a quarter of a minute after it was let in, not a few seconds. Every fourth call is
 * given the whole time all the same: a box on a link so slow that its answer takes longer is not waited for in vain.
 */
const NEWCOMER_PATIENCE_MS = 6_000;

const turns = new Map<string, Promise<void>>();
/**
 * A pairing's turn: one exchange at a time, across every tab of this browser (they keep one key between them). Resolves
 * with what gives the turn up. Where the browser has no locks, this page's own exchanges still take turns.
 */
function turn(name: string): Promise<() => void> {
  const locks = (globalThis.navigator as { locks?: { request(name: string, held: () => Promise<void>): Promise<unknown> } } | undefined)?.locks;
  if (locks) return new Promise((got, failed) => void locks.request(name, () => new Promise<void>((done) => got(done))).catch(failed));
  const before = turns.get(name) ?? Promise.resolve();
  let done!: () => void;
  const mine = new Promise<void>((r) => done = r);
  turns.set(name, before.then(() => mine));
  return before.then(() => done);
}

export class Link {
  client?: Client; // the open one
  #stopped = false;
  #pipe?: Pipe;
  #back?: () => void; // ends the pause before the next dial
  #used?: () => void; // ends the rest of a tab another one replaced

  constructor(readonly me: Identity, readonly saved: Saved, readonly name: string, readonly host: LinkHost, private joining = false, private expires = Infinity) {}

  async run(): Promise<void> {
    const h = this.host, rootFp = unb64(await fpOf(this.saved.box.root), SIZE.hash);
    // What this device has read of the logs and checked: each connection goes on from it and asks only for what is
    // new (SPEC §11), also one that broke off as it read. A connection that opened is shown, and stays shown after
    // it ends, until the next one opens: that one goes on from a copy.
    let read = await Read.none(this.saved.boxId), full = false, again = 0;
    for (let pause = 1000, failed = 0, lost = 0; !this.#stopped;) {
      // A newcomer calls as the device it will be: its box answers that call from the moment it is let in, and leaves
      // it unanswered until then (which a relay holds for a quarter of a minute: the newcomer asks again sooner).
      const role = "device" as const;
      if (!failed) h.state(this.joining ? "waiting" : "connecting");
      let c: Client | undefined, bye: string | undefined, failure: unknown, ended!: () => void;
      // What the box says once the logs are in is for whoever owns this connection: kept, in order, until it has taken
      // the client (what it is told before that, it reads from the client itself).
      let early: (() => void)[] | undefined = [];
      const tell = <A extends unknown[]>(f?: (...a: A) => void) => (...a: A) => void (c && (early ? early.push(() => f?.(...a)) : f?.(...a)));
      const closed = new Promise<void>((r) => ended = r);
      // (a device's exchange takes the pairing's turn: from before its key is read until the next one is kept)
      let release: (() => void) | undefined;
      try {
        const { boxId, relay, box } = this.saved;
        release = await turn(`io pairing ${this.me.id} ${boxId}`);
        const seen = await h.seen();
        const saved = await h.saved();
        const reach = async () => {
          const pipe = this.#pipe = socketPipe(await openSocket(`${relay.replace(/^http/, "ws")}/c/${boxId}`), { keepalive: true });
          if (this.#stopped) pipe.close();
          return pipe;
        };
        const reveal = (purpose: "channel" | "door" | "vault") =>
          store.reveal(purpose, this.me.id, saved[purpose], boxId).catch((e) => { throw new Unkept((e as Error).message); });
        const channelKey = await reveal("channel");
        let doorKeyD: Uint8Array | undefined, vaultSecretV: Uint8Array | undefined;
        try {
          doorKeyD = await reveal("door");
          vaultSecretV = await reveal("vault");
          const resume = !full && resumes(saved.chain);
          c = await Client.dial(reach, {
            me: this.me, box: { id: boxId, key: box.key }, name: this.name, seen, read, rootFp,
            slot: this.me.party.id, role, channelKey, doorKeyD, vaultSecretV, letTarget: letTarget(boxId),
            deadline: 30_000, patience: this.joining && Number.isFinite(this.expires) && failed % 4 !== 3 ? NEWCOMER_PATIENCE_MS : undefined,
            chain: {
              resume,
              step: async (next) => {
                const kept = await store.protect("channel", this.me.id, next, boxId).catch((e) => { throw new Unkept((e as Error).message); });
                await h.step(saved.channel, kept, !resume);
                full = false;
                release?.();
              },
            },
          }, {
            // This authenticated event precedes history unlock, so it cannot wait for dial to resolve.
            approvedLocked: async () => {
              if (!this.joining || this.#stopped) return;
              this.expires = Infinity;
              await h.approvedLocked?.();
            },
            entry: tell((log: LogName, e: Entry) => h.entry(c!, log, e)),
            delta: tell(h.delta), agents: tell(h.agents), screen: tell(h.screen), error: tell(h.error), confirmed: tell(h.confirmed), standing: tell(h.standing),
            browse: tell(h.browse), browser: tell(h.browser), browsers: tell(h.browsers), studio: tell(h.studio), reset: tell(h.reset),
            closed: (why) => (bye = why, ended()),
          } satisfies ClientEvents & { approvedLocked(): Promise<void> } as ClientEvents);
        } finally {
          channelKey.fill(0);
          doorKeyD?.fill(0);
          vaultSecretV?.fill(0);
          release?.();
        }
        this.#pipe = undefined;
        if (this.#stopped) return c.close();
        if (this.joining) (await h.joined(c), this.joining = false);
        else await h.keep(c);
        this.client = c;
        failed = 0, pause = 1000, lost = 0;
        h.state("open");
        await h.open(c);
        for (const f of early.splice(0)) f();
        early = undefined;
        await closed;
        failure = c.failure;
      } catch (e) {
        failure = c?.failure ?? e;
      } finally {
        release?.();
      }
      c?.close();
      this.client = undefined;
      this.#pipe?.close();
      this.#pipe = undefined;
      if (this.#stopped) return;
      if (c) (await closed, read = read.copy());
      // The box wants a full exchange (its first of this pairing, or one is due), or another tab's connection moved
      // the pairing's key on while this one was made: neither is a lost connection. Dialed again at once.
      if (failure instanceof ResumeRefused && !full) {
        full = true;
        continue;
      }
      if (failure instanceof Stepped && again++ < 3) continue;
      again = 0;
      const end = this.#means(failure, c);
      if (end) return h.ended(end);
      if (bye === "replaced") {
        // a newer tab holds this key's place: taking it back by itself would only put that one out in turn
        h.state("resting");
        await new Promise<void>((r) => this.#used = r);
        continue;
      }
      failed++;
      if (this.joining && Date.now() >= this.expires) return h.ended({ why: "refused" });
      const garbled = failure instanceof BoxError, relay = failure instanceof RelayError;
      if (!this.joining) h.state(garbled ? "garbled" : "away");
      await new Promise<void>((r) => (this.#back = r, setTimeout(r, this.joining ? 3000 : garbled || relay ? 30_000 : pause)));
      // (a connection lost a moment ago is likely back soon, after a relay was started again or a network changed:
      // dialed every few seconds for the first two minutes, and more rarely after)
      lost ||= Date.now();
      pause = Math.min(pause * 2, Date.now() - lost < 120_000 ? 8000 : 30_000);
    }
  }

  /** What the end of a connection means, when it means more than a lost connection. */
  #means(failure: unknown, c: Client | undefined): LinkEnd | undefined {
    if (failure instanceof Moved) return { why: "moved", gone: failure.gone };
    if (failure instanceof Parted) return { why: "parted", text: failure.message };
    // removed, on evidence: the client's own word as it opened, or the list an open client verified (the box closes
    // the connection once the removal has been read)
    if (failure instanceof RemovedError || (c && c.roster.known.get(this.me.id) === "device" && !c.roster.devices.has(this.me.id))) return { why: "removed" };
    if (failure instanceof HistoryError) return { why: "parted", text: failure.message };
    if (failure instanceof RulesError) return { why: "update", newer: Number(failure.rules) > RULES };
    if (failure instanceof Unkept) return { why: "storage", text: failure.message };
    return undefined;
  }

  /**
   * A reason to dial now and not later. The page is back on line or in view (`used` false): a pause is cut short, and
   * an open connection is asked whether the box is still there. The person uses this tab (`used`): a tab that another
   * one replaced dials again.
   */
  wake(used: boolean): void {
    if (used) return this.#used?.();
    this.#back?.();
    const c = this.client;
    if (c) void c.alive(3000).then((ok) => !ok && this.client === c && c.close());
  }

  stop(): void {
    this.#stopped = true;
    this.#back?.();
    this.#used?.();
    this.#pipe?.close();
    this.client?.close();
  }
}
