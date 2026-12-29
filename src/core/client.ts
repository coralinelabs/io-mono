// A device's side of Io, platform-neutral: the terminal client and the web app both use it.
// The device checks what the box shows it: every entry continues the chain it already saw, every statement carries
// the signature of a key that was in at that point, every start, result and refusal the door's. A box that rewrites
// history, forges a member or writes a result the door never signed is caught here, not trusted.
// And the device goes by the door's own word, not the daemon's, for what counts. The door says, signed and in answer
// to a question only this device could have asked, how far it has read and what time it is: the device holds the
// same entries there or it stops; it signs only while it is level with the door, in the door's time; and what it
// signed to take something away (a device, a window) is done when the door has read it, not when the daemon says so.
import { answerVault, type UnlockRequest } from "./vault.ts";
import type { VaultState } from "./seal.ts";
import { b64, hex, random, unb64, utf8 } from "./bytes.ts";
import { type BoxAddress, type Channel, connect, type ConnectOptions, type Pipe, type REVISION } from "./channel.ts";
import { type GrantAction, signGrant } from "./door_auth.ts";
import { checkPublic, fpOf, HASH, type Identity, idOf, type Public, sameKey, sign, verify } from "./keys.ts";
import { decodeLetNote } from "./note.ts";
import { enrollmentLabel, type OwnerConsole, ownerIntent } from "./owner_enrollment.ts";
import { SIZE } from "./suite.ts";
import {
  type Body,
  type Running,
  Chat,
  type Checkpoint,
  checkSaid,
  type Entry,
  FIRST_RULES,
  GRANT_MINUTES,
  type LogName,
  MAX_ROW,
  type ModelKey,
  origin,
  parseEntry,
  Roster,
  RulesError,
  statement,
  verifyCheckpoint,
} from "./log.ts";
import { type KeptSecret, type ModelSaid, readList, seal, type SealContext, type Sealed, type SealPurpose, sealHash, type SealKey, signLook, unfit } from "./seal.ts";
import { type AgentGraph, type ModelStudioState, type ProviderInput, StudioError, type StudioErrorCode, studioGrantBytes } from "./studio.ts";
import { type AgentInfo, type BrowserCall, type BrowserGrant, type BrowserImage, type BrowserInfo, type DoorChallenge, encodeSignedGrant, fromBox, grantArgs, letRequest, type ModelAnswer, SAY_MAX, type ScreenFrame, type ScreenInput, type SignedGrantWire, stopText, type ToBox } from "./wire.ts";

export type Heads = Partial<Record<LogName, { seq: number; hash: string; reset?: number }>>;

/**
 * What a device has read of its box's two logs and checked, with their folds. A connection goes on from it: it asks
 * the box only for what is new, and adds that here, in place (one client at a time). Whoever shows a client's logs
 * gives the next connection a copy, so that what is shown does not move under it.
 */
export class Read {
  private constructor(readonly boxId: string, readonly roster: Roster, readonly chat: Chat, readonly entries: Record<LogName, Entry[]>) {}

  /** Nothing read yet: a connection reads both logs from their first entries. */
  static async none(boxId: string): Promise<Read> {
    return new Read(boxId, await Roster.create(boxId), await Chat.create(boxId), { box: [], chat: [] });
  }

  copy(): Read {
    return new Read(this.boxId, this.roster.copy(), this.chat.copy(), { box: this.entries.box.slice(), chat: this.entries.chat.slice() });
  }

  /** Each log's entries are what its fold was made of: as many, and the last of them its head. */
  get whole(): boolean {
    return (["box", "chat"] as const).every((log) => {
      const fold = log === "box" ? this.roster : this.chat, have = this.entries[log];
      return have.length === fold.seq + 1 && (!have.length || have[have.length - 1].hash === fold.head);
    });
  }
}

/** The box showed this device a history that parts from what the device saw before, or from what the door acts on. */
export class HistoryError extends Error {}
/** This device was removed: the box's device list, which checks out, says so with a member's signature. */
export class RemovedError extends Error {}
/**
 * The door did not say what this device needed to hear in time. `stored`: the statement was signed and is stored,
 * and the door has not confirmed that it read it (it may not be in effect yet); otherwise nothing was signed.
 * `behind`: the door did answer, and has read more than this device was shown.
 */
export class DoorSilent extends Error {
  constructor(message: string, readonly behind = false, readonly stored = false) {
    super(message);
  }
}
/**
 * The box answered a request of this device's with a no: the words are the box's own, never Io's. `long`: it was a
 * message whose text is too long, with how many characters it has and how many one may have (for whoever shows it
 * to say so in words of its own).
 */
export class Said extends Error {
  constructor(message: string, readonly long?: { size: number; limit: number }) {
    super(message);
  }
}
/** Nothing came back: the connection ended, or the box did not answer in time. What was sent may still arrive. */
export class NoAnswer extends Error {}
/** Nothing of it went out (the connection, or this device's standing with the door, was gone before it was sent): to be done again. */
export class NotSent extends Error {}
/** The box answered, and what it sent does not check out (an entry the rules refuse, a gap, a list without this device): not a lost connection. */
export class BoxError extends Error {}
/** There is nothing to decide: the request is decided, started or over, or this device knows no such request. */
export class Decided extends Error {}
/** What was typed is not a secret this device seals (nothing, too long, more than one line for a service): Io's own sentence says which. */
export class Unfit extends Error {}
export { RulesError };

/** Where this device stands with its computer's door. */
export type Standing =
  | "level" // the door answered this device's own question a moment ago, and holds what this device holds
  | "behind" // the door has read more than this device was shown
  | "unconfirmed"; // the door has not answered (yet)

export interface ClientOptions extends ConnectOptions {
  guest?: boolean;
  own?: boolean;
  seen?: Heads;
  /** The logs as this device holds them from an earlier connection, whole: this one goes on from them (not a guest's). */
  read?: Read;
  deadline?: number;
  keep?: number;
  doorKeyD?: Uint8Array;
  vaultSecretV?: Uint8Array;
  letTarget?: string;
}

export interface ClientEvents {
  entry?(log: LogName, e: Entry): void;
  delta?(agent: string, text: string): void;
  agents?(list: AgentInfo[]): void;
  error?(message: string): void;
  screen?(frame: ScreenFrame): void;
  /** The door has read (and acts on) what this device holds, up to these entries. */
  confirmed?(c: { box: number; chat: number }): void;
  standing?(s: Standing): void;
  /** `why`: the box's own last word, if it said one (replaced, removed, uninvited, behind, refused). */
  closed?(why?: string): void;
  /**
   * This device gave the door its vault secret (§6.9): `opened`, the vault was locked, and this device opened it (the
   * computer, or its door, had started again); otherwise it was open, and the door holds this device's secret now.
   */
  vault?(opened: boolean): void;
  /** Browser use (§7, §11): a call of the agent's for this device's browser, which this device judges by its own grant. */
  browse?(call: { id: number; agent: string } & BrowserCall): void;
  /** The agent asks for a browser (`want`; null: no longer), or this device's grant is to end (`end`, and why). */
  browser?(m: { want?: { agent: string; doing: string } | null; end?: "stopped" | "done" | "elsewhere" | "agent" }): void;
  /** Who lends a browser to the agent now. */
  browsers?(list: BrowserInfo[]): void;
  /** Another device updated Agent Graph Studio state to version `n`. */
  studio?(n: number): void;
  /** The computer's root key reset conversation history to epoch `count` (`io unlock --forget-history`). */
  reset?(count: number): void;
}

/** How long a request to the box may go unanswered before it counts as failed. */
const ANSWER_MS = 30_000;
/** How long the door may take to answer a question, and to read what this device signed. */
const DOOR_MS = 10_000, EFFECT_MS = 20_000;
/** How old the door's last answer to this device may be when it signs, counted from when the question was sent. */
const LEVEL_MS = 60_000;
/** How often a connected device asks the door by itself, so that where it stands is never an old answer. */
const BEAT_MS = 30_000;
/** What the person was shown changed while this device waited for the door: nothing was signed. */
export class Changed extends Error {
  constructor() {
    super("it changed while you were deciding: look again");
  }
}

/**
 * What removing device `id` takes along, as device `mine` would sign it by default (the rule of `Client.removal`, in
 * the one place it lives, for whoever holds the same verified list: an extension's page holds a mirror of it).
 */
export function removalOf(r: Roster, mine: string, id: string): { keep: string[]; leaving: Set<string> } {
  const keep = id === mine ? [...r.devices.values()].filter((d) => d.by === id).map((d) => d.id) : r.under(id).has(mine) ? [mine] : [];
  return { keep: keep.sort(), leaving: r.under(id, new Set(keep)) };
}

export class Client {
  readonly me: Identity;
  readonly box: BoxAddress;
  readonly boxId: string;
  readonly roster: Roster;
  readonly chat: Chat;
  readonly entries: Record<LogName, Entry[]>;
  readonly guest: boolean;
  agents: AgentInfo[] = [];
  browsers: BrowserInfo[] = []; // who lends a browser to the agent now, as the box last said
  /** How far the door has read of what this device holds (the entries' numbers; -1: nothing yet). */
  confirmed = { box: -1, chat: -1 };
  standing: Standing = "unconfirmed";
  /** Why this client stopped by itself, if it did: the history parted, the rules are newer, this device was removed. */
  failure?: Error;
  #ch: Channel;
  #rootFp: string;
  #doorKeyD?: Uint8Array;
  #vaultSecretV?: Uint8Array;
  #letTarget?: string;
  #ev: ClientEvents;
  #opening?: { resolve: () => void; reject: (e: Error) => void };
  #own: boolean; // the computer's own key: it reads the device list and nothing else
  #phase: "hello" | "box" | "chat" | "live" = "hello";
  #boxCaps = false;
  #hasStudio = false;
  #freshContext = false;
  #supportsStopBoot = false;
  #supportsFilesPage = false;
  #stopped = false;
  #bye?: string;
  #keep = Infinity;
  #seen: Heads = {};
  // what this device held of a log when it asked for the rest, until the box has said that its log goes on from there
  #base: Partial<Record<LogName, number>> = {};
  #ended: Promise<void> = Promise.resolve();
  #origin: Record<LogName, string> = { box: "", chat: "" };
  #held: Record<LogName, Entry[]> = { box: [], chat: [] }; // entries not yet shown: the saved entry has not come by
  #ahead?: Checkpoint; // the door's furthest word about entries this device does not hold yet
  // the door's clock when it last answered this device, this device's own count of time since, and the door's
  // running time as that answer gave it (what a yes names)
  #door?: { at: number; mono: number; time: Running };
  #fresh = -Infinity; // when this device sent the last question the door answered (by this device's count of time)
  #freshWall = 0; // ...and by its time of day: a device that slept counts on one of the two and not the other
  #nonces = new Map<string, { resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; sent: number; wall: number }>();
  #effects: { seq: number; resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }[] = [];
  #mine = new Map<string, (e: Entry) => void>(); // statements this device signed and waits to see stored, by signature
  #beat?: ReturnType<typeof setInterval>;
  #calls = new Map<number, { resolve: (hash?: string) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  #callId = 0;
  #pongs: (() => void)[] = [];
  #heard: () => void = () => {};

  /** A handler of whoever uses this client: what it throws is its own bug, and never ends the connection. */
  #tell<K extends keyof ClientEvents>(event: K, ...args: Parameters<NonNullable<ClientEvents[K]>>): void {
    try {
      (this.#ev[event] as ((...a: unknown[]) => void) | undefined)?.(...args);
    } catch (err) {
      console.error(`io: a display handler (${event}) failed:`, err);
    }
  }

  private constructor(ch: Channel, o: ClientOptions, read: Read, ev: ClientEvents) {
    this.guest = o.guest ?? (o.role === "guest" || o.role === "visit");
    this.#own = o.own ?? o.role === "console";
    this.#ch = ch;
    this.me = o.me;
    this.box = o.box;
    this.boxId = o.box.id;
    this.roster = read.roster;
    this.chat = read.chat;
    this.entries = read.entries;
    this.#ev = ev;
    this.#rootFp = b64(o.rootFp);
    this.#doorKeyD = o.doorKeyD?.slice();
    this.#vaultSecretV = o.vaultSecretV?.slice();
    this.#letTarget = o.letTarget;
  }

  static async dial(reach: () => Promise<Pipe>, o: ClientOptions, ev: ClientEvents = {}): Promise<Client> {
    return await Client.open(await reach(), o, ev);
  }

  /** Connects and reads the verified logs. */
  static async open(pipe: Pipe, o: ClientOptions, ev: ClientEvents = {}): Promise<Client> {
    if ((o.doorKeyD && o.doorKeyD.length !== SIZE.hash) || (o.vaultSecretV && o.vaultSecretV.length !== SIZE.secret)) {
      pipe.close(4400, "invalid credentials");
      throw new Error("invalid Door or vault credential");
    }
    // What this device holds from an earlier connection is its box's two logs, whole (a guest holds nothing: it reads
    // its part anew), and the same as what it kept of them, which another tab may have moved on: or nothing is said.
    const read = o.read ?? await Read.none(o.box.id);
    const two = (["box", "chat"] as const).find((log) => {
      const was = o.seen?.[log], have = read.entries[log];
      if (!was || was.seq < 0) return false;
      if (log === "chat" && (was.reset ?? 0) !== read.roster.historyResets) return false;
      return was.seq < have.length && have[was.seq].hash !== was.hash;
    });
    if (read.boxId !== o.box.id || !read.whole || (o.read && (o.guest ?? (o.role === "guest" || o.role === "visit"))) || two) {
      pipe.close(4400, "invalid credentials");
      throw two ? new HistoryError(`this device was shown entry ${o.seen![two]!.seq} of its box's ${two} log in two ways`) : new Error("what this device read before is not its box's logs, whole");
    }
    const { me, box, name, channelKey, rootFp, slot, role, chain, patience } = o;
    const ch = await connect(pipe, { me, box, name, channelKey, rootFp, slot, role, chain, patience });
    const c = new Client(ch, o, read, ev);
    c.#keep = c.guest ? Math.max(1, o.keep ?? Infinity) : Infinity;
    c.#seen = o.seen ? { ...o.seen } : {};
    c.#origin = { box: await origin(o.box.id, "box"), chat: await origin(o.box.id, "chat", read.roster.chatEpoch) };
    const opened = new Promise<void>((resolve, reject) => c.#opening = { resolve, reject });
    opened.catch(() => {}); // (held from the moment it is made: a box that hangs up before `ready` is sent fails this open, and nothing else)
    // counted from the last thing the box said that was something: a history that takes long to arrive is still arriving
    let timer: ReturnType<typeof setTimeout> | undefined;
    c.#heard = () => {
      clearTimeout(timer);
      if (o.deadline && c.#opening) timer = setTimeout(() => c.#opening?.reject(new NoAnswer("the box did not answer in time")), o.deadline);
    };
    c.#heard();
    c.#ended = c.#loop();
    try {
      // key confirmation: a replayed handshake cannot send this
      await c.#send({ t: "ready" });
      await opened;
    } catch (e) {
      c.close();
      await c.#ended; // (what it read is the next connection's to go on from: nothing of this one adds to it after this)
      throw c.failure ?? e;
    } finally {
      c.#opening = undefined;
      clearTimeout(timer);
    }
    c.#phase = "live";
    if (!c.guest) {
      void c.attest().catch(() => {}); // the door's word on what was just read, and its time
      c.#beat = setInterval(() => void c.attest().catch(() => {}), BEAT_MS);
    }
    return c;
  }

  /** This client stops by itself, for a reason whoever holds it must hear: nothing more is taken from the box. */
  #fail(e: Error): Error {
    if (!this.failure) {
      this.failure = e;
      this.#stopped = true;
      this.#tell("error", `${e.message}; disconnecting`);
      this.#opening?.reject(e);
      this.close();
    }
    return this.failure;
  }

  get revision(): typeof REVISION {
    return this.#ch.revision;
  }

  /** Whether the connected box advertises Agent Graph Studio support. */
  get hasStudio(): boolean {
    return this.#hasStudio;
  }

  /** Whether the connected box supports starting a fresh context on model/provider/graph switch. */
  get freshContext(): boolean {
    return this.#freshContext;
  }

  /** The last entry of each log this device has seen; keep it, and pass it as `seen` next time. */
  heads(): Heads {
    const h: Heads = {};
    const lastBox = this.entries.box.at(-1);
    if (lastBox) h.box = { seq: lastBox.seq, hash: lastBox.hash };
    const lastChat = this.entries.chat.at(-1);
    const reset = this.roster.historyResets;
    if (lastChat) h.chat = { seq: lastChat.seq, hash: lastChat.hash, ...(reset > 0 ? { reset } : {}) };
    else if (reset > 0) h.chat = { seq: -1, hash: this.#origin.chat, reset };
    return h;
  }

  /** Resets local verified chat state after a verified root-signed `history.reset` entry in `box.log`. */
  async #resetChatEpoch(epochHash: string | undefined): Promise<void> {
    const nextOrigin = await origin(this.boxId, "chat", epochHash);
    this.#origin.chat = nextOrigin;
    this.chat.reset(nextOrigin);
    this.entries.chat.length = 0;
    this.#held.chat = [];
    delete this.#base.chat;
    // Only clear #seen.chat when this reset advances past the epoch the device previously saw;
    // replaying an already-seen history.reset from box.log seq 0 must preserve #seen.chat so
    // unauthorized rollback within the current epoch still raises HistoryError.
    if ((this.#seen.chat?.reset ?? 0) < this.roster.historyResets) {
      delete this.#seen.chat;
    }
    this.#ahead = undefined;
    this.confirmed = { ...this.confirmed, chat: -1 };
  }

  #loop(): Promise<void> {
    return (async () => {
      try {
        for (let m = await this.#ch.recv(); m !== null && !this.#stopped; m = await this.#ch.recv()) {
          const msg = fromBox(m); // the box is not trusted with what reaches the screen: anything malformed is dropped
          if (!msg) continue;
          this.#heard();
          if (msg.t === "hello") {
            // the device list first, whole: nothing in the conversation is read before it (a guest never sees it)
            if (this.#phase !== "hello") continue;
            this.#phase = this.guest ? "chat" : "box";
            await this.#sync(this.guest ? "chat" : "box");
          } else if (msg.t === "caps") {
            this.#boxCaps = true;
            this.#hasStudio = msg.studio === true;
            this.#freshContext = msg.freshContext === true;
            this.#supportsStopBoot = msg.stopBoot === true;
            this.#supportsFilesPage = msg.filesPage === true;
            void this.#send({ t: "caps", v: 2 }).catch(() => {});
          } else if (msg.t === "entries") await this.#apply(msg.log, msg.from, msg.records, !!msg.more, msg.prev);
          // (a word this device does not know is a plain close: only these mean something to whoever holds it)
          else if (msg.t === "bye") this.#bye = ["replaced", "removed", "uninvited", "behind", "refused"].includes(msg.why) ? msg.why : undefined;
          else if (msg.t === "done" || (msg.t === "error" && msg.id !== undefined)) {
            const call = this.#calls.get(msg.id!);
            this.#calls.delete(msg.id!);
            clearTimeout(call?.timer);
            if (msg.t === "done") call?.resolve(msg.hash);
            else call?.reject(new Said(msg.message, msg.size !== undefined && msg.limit !== undefined ? { size: msg.size, limit: msg.limit } : undefined));
          } else if (msg.t === "error") this.#tell("error", msg.message);
          // (the five things the door signed, and nothing a later box may send beside them)
          else if (msg.t === "checkpoint") {
            await this.#judge({
              box: { seq: msg.box.seq, hash: msg.box.hash },
              chat: { seq: msg.chat.seq, hash: msg.chat.hash },
              at: msg.at,
              nonce: msg.nonce,
              time: { boot: msg.time.boot, up: msg.time.up, sig: msg.time.sig },
              sig: msg.sig,
            });
            // Once level (or while chat.log awaits vault unlock after restart), register this device's vault secret or unlock the Door's vault.
            if ((this.#phase === "live" || this.#phase === "chat") && (msg.locked === true || (this.#phase === "live" && msg.nonce && !this.#vaultReady))) void this.#openVault(msg.locked === true);
          }
          else if (msg.t === "vaultkey") {
            this.#answers.get(msg.id)?.("open" in msg ? { open: true } : { epoch: msg.epoch, wrap: msg.wrap, offer: msg.offer });
          }
          else if (msg.t === "pong") this.#pongs.splice(0).forEach((f) => f());
          else if (this.#phase !== "live") continue; // nothing else means anything before the logs are in
          else if (msg.t === "delta") this.#tell("delta", msg.agent, msg.text);
          else if (msg.t === "agents") this.agents = msg.agents, this.#tell("agents", msg.agents);
          else if (msg.t === "screen") this.#tell("screen", msg);
          else if (msg.t === "browse") this.#tell("browse", msg);
          else if (msg.t === "browser") this.#tell("browser", msg);
          else if (msg.t === "browsers") this.browsers = msg.list, this.#tell("browsers", msg.list);
          else if (msg.t === "term") {
            const t = this.#terms.get(msg.id);
            try {
              if (msg.data !== undefined) t?.data(msg.data);
              if (msg.closed !== undefined) (this.#terms.delete(msg.id), t?.closed(msg.closed));
            } catch (err) {
              console.error("io: a terminal's handler failed:", err);
            }
          } else if (msg.t === "files") {
            const w = this.#files.get(msg.id);
            this.#files.delete(msg.id);
            if (msg.error !== undefined) w?.reject(new Said(msg.error));
            else w?.resolve(msg.result);
          } else if (msg.t === "secrets") this.#answers.get(msg.id)?.({ text: msg.text, sig: msg.sig });
          else if (msg.t === "sealkey" || msg.t === "modelkey" || msg.t === "letkey") {
            this.#answers.get(msg.id)?.({ request: msg.request, offer: msg.offer });
          } else if (msg.t === "door.challenge") {
            this.#answers.get(msg.id)?.({ action: msg.action, challenge: msg.challenge, bootId: msg.bootId, expiresMs: msg.expiresMs });
          } else if (msg.t === "model") {
            this.#answers.get(msg.id)?.({
              ...(msg.ok !== undefined ? { ok: msg.ok } : {}),
              ...(msg.models !== undefined ? { models: msg.models } : {}),
              ...(msg.count !== undefined ? { count: msg.count } : {}),
              ...(msg.wants !== undefined ? { wants: msg.wants } : {}),
              ...(msg.as !== undefined ? { as: msg.as } : {}),
              ...(msg.n !== undefined ? { n: msg.n } : {}),
              ...(msg.sig !== undefined ? { sig: msg.sig } : {}),
              ...(msg.refused !== undefined ? { refused: msg.refused } : {}),
            });
          }
          else if (msg.t === "studio") {
            if (msg.id === undefined && typeof msg.n === "number") this.#tell("studio", msg.n);
            else if (msg.id !== undefined) this.#answers.get(msg.id)?.({ state: msg.state, error: msg.error, code: msg.code });
          }
        }
      } catch (e) {
        this.#opening?.reject(e as Error);
      } finally {
        // however it ended, everything that was waiting on it is told, once
        this.#stopped = true;
        this.#doorKeyD?.fill(0);
        this.#doorKeyD = undefined;
        this.#vaultSecretV?.fill(0);
        this.#vaultSecretV = undefined;
        this.#ch.close();
        this.#opening?.reject(this.failure ?? new NoAnswer(this.#bye ? `the box closed the connection (${this.#bye})` : "the box closed the connection"));
        for (const t of this.#terms.values()) {
          try {
            t.closed("disconnected");
          } catch (err) {
            console.error("io: a terminal's handler failed:", err);
          }
        }
        this.#terms.clear();
        const gone = new NoAnswer("disconnected");
        for (const f of this.#files.values()) f.reject(gone);
        this.#files.clear();
        for (const c of this.#calls.values()) (clearTimeout(c.timer), c.reject(gone));
        this.#calls.clear();
        for (const n of this.#nonces.values()) (clearTimeout(n.timer), n.reject(gone));
        this.#nonces.clear();
        for (const w of this.#effects.splice(0)) (clearTimeout(w.timer), w.reject(gone));
        clearInterval(this.#beat);
        this.#pongs.splice(0);
        this.#tell("closed", this.#bye);
      }
    })();
  }

  /** Whether the device list, as read so far, holds this device: by its whole key, not its id. */
  #inList(): boolean {
    const m = this.roster.member(this.me.id);
    return !!this.roster.root && !!m && sameKey(m.key, this.me.pub);
  }

  /**
   * Asks for a log from where this device holds it (a guest: from its start, which is the box's to say). The box must
   * then say that its log goes on from this device's last entry: by the entry it names before the page (`prev`), or by
   * an entry that continues it.
   */
  #sync(log: LogName): Promise<void> {
    const from = this.guest ? 0 : this.entries[log].length;
    if (from) this.#base[log] = from;
    return this.#send({ t: "sync", log, from });
  }

  async #apply(log: LogName, from: number, records: string[], more = false, prev?: string): Promise<void> {
    // The device list whole, then the conversation. Once the list is in, what the box adds to it is taken whenever
    // it comes, also while the conversation is still being read (a removal does not wait for a long history).
    const syncing = this.#phase === log;
    const due = this.#phase === "live" || syncing || (log === "box" && this.#phase === "chat");
    if (!due || (this.guest && log === "box") || (this.#own && log === "chat")) return;
    const have = this.entries[log];
    // a page continues what this device holds (or says again what it holds, word for word): never a gap
    const first = this.guest ? from : have.length;
    if (!this.guest && from > have.length) {
      if (!records.length && more) return void this.#send({ t: "sync", log, from: have.length }).catch(() => {}); // told to ask again from where it is
      return void this.#fail(new BoxError(`the box skipped entries of its ${log} log`));
    }
    // the entry the box says this page follows: where this device holds it, it is that one, or the box's log is not
    // the one this device saw
    if (!this.guest && prev !== undefined && from > 0) {
      if (have[from - 1].hash !== prev) return void this.#fail(new HistoryError(`the box's ${log} log no longer contains what this device saw at entry ${from - 1}`));
      if (from === this.#base[log]) delete this.#base[log];
    }
    for (let i = 0; i < records.length; i++) {
      if (this.#stopped) return;
      if (!this.guest && from + i < first) {
        if (have[from + i].raw !== records[i]) return void this.#fail(new HistoryError(`the box showed entry ${from + i} of its ${log} log in two ways`));
        if (from + i + 1 === this.#base[log]) delete this.#base[log];
        continue; // already seen (a reconnect overlap), and the same
      }
      let e: Entry;
      try {
        // a guest cannot check authorship (it never sees the device list), but it can refuse what no box may store
        if (typeof records[i] !== "string" || records[i].length > MAX_ROW) throw new Error("entry too large");
        const hidden = this.guest ? hiddenRow(records[i]) : undefined;
        e = hidden ?? await parseEntry(records[i]);
        // The door's word about this very place, if it came before the entry did, is tried first: an entry that
        // parts from what the door acts on is never kept, shown or remembered.
        const said = this.guest ? undefined : this.#ahead?.[log];
        if (said && e.seq === said.seq && e.hash !== said.hash) {
          return void this.#fail(new HistoryError(`the computer's door acts on a ${log} log that differs from the one this device was shown (entry ${e.seq})`));
        }
        // what is new continues the last entry this device holds, or the box's log is not the one this device saw
        const last = this.guest ? undefined : have.at(-1);
        if (last && e.prev !== last.hash) return void this.#fail(new HistoryError(`the box's ${log} log no longer contains what this device saw at entry ${last.seq}`));
        delete this.#base[log];
        if (this.guest) {
          // a guest checks the chain from its first entry on, and that an entry it may read is something said
          if (have.length && (e.prev !== have[have.length - 1].hash || e.seq !== have[have.length - 1].seq + 1)) throw new Error("the chain broke");
          if (!hidden) checkSaid(e);
        } else if (log === "box") {
          // the list starts from the key this device knows the box by (the fold checks that), and names the daemon
          // key this device dialed, the whole of it (looked at before the fold takes it: what is refused leaves the
          // fold as it was, for the next connection to go on from; a first entry under other rules is the fold's to refuse)
          const g = e.body as { type: string; v?: unknown; root?: Public; box?: Public };
          if (e.seq === 0 && g.type === "genesis" && g.v === FIRST_RULES && (!sameKey(g.box, this.box.key) || await fpOf(g.root!) !== this.#rootFp)) {
            throw new Error("its device list names another identity than the authenticated box");
          }
          await this.roster.apply(e);
          if (e.body.type === "history.reset") {
            await this.#resetChatEpoch(e.hash);
            if (this.#phase === "live") {
              this.#tell("reset", this.roster.historyResets);
              void this.#sync("chat").catch(() => {});
            }
          }
        } else await this.chat.apply(e, this.roster);
        have.push(e);
        if (have.length > this.#keep) have.splice(0, have.length - this.#keep);
        if (hidden) continue;
      } catch (err) {
        // rules this Io does not read are not a broken box: whoever holds this client says "update" (and stops)
        return void this.#fail(err instanceof RulesError ? err : new BoxError(`the box sent an entry that does not check out (${(err as Error).message})`));
      }
      // (a statement of this device's own, seen in the log it verifies: that is what "stored" means)
      if (log === "box" && e.sig) this.#mine.get(e.sig)?.(e);
      // Nothing is shown, and nothing acts on an entry (a device forgets its key when it reads its own removal),
      // until the box has shown again the entry this device saw last: a history that parts from it is refused whole.
      const was = this.#seen[log];
      if (was && was.seq >= 0 && e.seq <= was.seq) {
        if (e.seq === was.seq && e.hash !== was.hash) {
          this.#held[log] = [];
          return void this.#fail(new HistoryError(`the box's ${log} log no longer contains what this device saw at entry ${was.seq}`));
        }
        this.#held[log].push(e);
        if (e.seq < was.seq) continue;
      }
      for (const shown of this.#held[log].length ? this.#held[log].splice(0) : [e]) this.#tell("entry", log, shown);
    }
    // the door's word that waited for these entries is tried against them now
    const waited = this.#ahead;
    if (waited) (this.#ahead = undefined, await this.#judge(waited));
    if (this.#stopped) return;
    // a device that reads its own removal stops there, on the list's own evidence, whatever the box does next
    if (log === "box" && !syncing && !this.#inList()) return void this.#fail(new RemovedError("this device was removed from the box"));
    if (more) return void this.#send({ t: "sync", log, from: this.guest ? from + records.length : have.length }).catch(() => {}); // the next page
    if (!syncing) return;
    // This log is in, as far as the box shows it. What this device saw last time must be in it: a box cannot quietly
    // roll back or rewrite history (a log that never reaches that entry is caught here, before anything else is read;
    // one that reached it with another entry was caught as it came). Where this device went on from what it held, the
    // box must have said that its log goes on from there.
    const base = this.#base[log];
    if (base !== undefined) return void this.#fail(new HistoryError(`the box's ${log} log no longer contains what this device saw at entry ${base - 1}`));
    const was = this.#seen[log];
    if (was && was.seq >= 0 && !this.guest && have[was.seq]?.hash !== was.hash) {
      this.#held[log] = [];
      return void this.#fail(new HistoryError(`the box's ${log} log no longer contains what this device saw at entry ${was.seq}`));
    }
    if (log === "box") {
      // And the device list must start with this box's own first entry and hold this device: an empty or invented
      // list is not a box this device belongs to. A list that checks out and says this key was a device, and is not
      // any more, is this device's removal, in a member's own signed words. Either way the conversation is not asked for.
      if (!this.#inList()) {
        const removed = !!this.roster.root && this.roster.known.get(this.me.id) === "device" && !this.roster.devices.has(this.me.id);
        return void this.#fail(removed ? new RemovedError("this device was removed from the box") : new BoxError("the box's device list does not hold this device"));
      }
      // Never allow box.log to roll back below a chat reset epoch this device previously observed.
      if ((this.#seen.chat?.reset ?? 0) > this.roster.historyResets) {
        return void this.#fail(new HistoryError("the box's log no longer contains a previously verified history reset"));
      }
      // If a root-signed history.reset advanced past our previously seen chat epoch, reset chat state before syncing chat.
      if ((this.#seen.chat?.reset ?? 0) < this.roster.historyResets) {
        await this.#resetChatEpoch(this.roster.chatEpoch);
      }
      // the conversation only once the whole device list is in; the computer's own key stops at the list
      if (!this.#own) {
        this.#phase = "chat";
        return void this.#sync("chat").catch(() => {});
      }
    }
    this.#opening?.resolve();
  }

  /**
   * The door's word on how far it has read. It must be the door's (signed with the computer's own key), and where
   * this device holds those entries they must be the same ones: otherwise the door acts on another history than the
   * one this device was shown, and the device stops for good. Where the door is ahead, its word waits for the entries.
   * A checkpoint that agrees says three things: the door has read this device's entries up to there (so what the
   * device signed before that is in effect); what the door's clock said; and, if it carries a nonce this device
   * just made, that the door said so now.
   */
  async #judge(c: Checkpoint): Promise<void> {
    if (this.guest || this.#stopped || !this.roster.root || !await verifyCheckpoint(this.roster.root.key, this.boxId, c)) return;
    let ahead = false;
    for (const log of this.#own ? ["box"] as const : ["box", "chat"] as const) {
      if (log === "chat") {
        if (c.box.seq > this.roster.seq) {
          // Door has read newer box.log entries (which may include history.reset changing the chat origin): wait for box.log first.
          ahead = true;
          continue;
        }
        if (c.box.seq < this.roster.historyResetSeq) {
          // Checkpoint was signed before a history.reset this device has already applied: its chat mark belongs to a
          // retired epoch and must neither fail against the new epoch nor hold the device behind.
          continue;
        }
      }
      const at = c[log];
      const mine = at.seq < 0 ? this.#origin[log] : this.entries[log][at.seq]?.hash;
      if (mine === undefined) ahead = true;
      else if (mine !== at.hash) {
        return void this.#fail(new HistoryError(`the computer's door acts on a ${log} log that differs from the one this device was shown (entry ${at.seq})`));
      }
    }
    if (ahead) {
      // The door has read more than this device holds: it is behind, whoever asked, until the box shows it. The
      // door's furthest word is kept and tried against those entries as they come (the door only reads forward:
      // its furthest word holds all its earlier ones).
      const was = this.#ahead;
      if (!was || c.box.seq > was.box.seq || (c.box.seq === was.box.seq && c.chat.seq >= was.chat.seq)) this.#ahead = c;
      this.#stand("behind");
      return;
    }
    const now = performance.now(), asked = this.#nonces.get(c.nonce);
    const sameChatEpoch = !this.#own && c.box.seq >= this.roster.historyResetSeq;
    const next = { box: Math.max(this.confirmed.box, c.box.seq), chat: sameChatEpoch ? Math.max(this.confirmed.chat, c.chat.seq) : this.confirmed.chat };
    if (next.box !== this.confirmed.box || next.chat !== this.confirmed.chat) {
      this.confirmed = next;
      this.#tell("confirmed", next);
    }
    for (const w of this.#effects.filter((w) => w.seq <= next.box)) {
      this.#effects.splice(this.#effects.indexOf(w), 1);
      clearTimeout(w.timer);
      w.resolve();
    }
    if (asked) {
      this.#nonces.delete(c.nonce);
      clearTimeout(asked.timer);
      // The door's time is what it says in answer to this device's own question, and nothing else: that answer was
      // made after the question, so it is at most its travel old, and never ahead of the door. Any other word of
      // the door's may be an old one, sent again (also when the computer's clock was put right in between).
      this.#door = { at: c.at, mono: now, time: c.time };
      if (this.#ahead) return void asked.reject(new DoorSilent("your computer's door has read more than this device was shown", true));
      this.#fresh = asked.sent; // (counted from when the question left, not from when the answer came)
      this.#freshWall = asked.wall;
      this.#stand("level");
      asked.resolve();
    } else if (this.standing === "behind" && !this.#ahead) {
      // caught up with what the door had read: whether it stands there still is asked anew
      this.#stand("unconfirmed");
      void this.attest().catch(() => {});
    }
  }

  #stand(s: Standing): void {
    if (this.standing === s) return;
    this.standing = s;
    this.#tell("standing", s);
  }

  #send(m: ToBox): Promise<void> {
    // (a channel that is closed, or closes because its other side stopped reading, is no answer; a message this
    // device cannot send at all is its own trouble, and says so)
    return this.#ch.send(m).catch((e) => {
      throw this.#ch.closed ? new NoAnswer((e as Error).message) : e;
    });
  }

  /** A request the box answers: resolves with the entry it became (if any) once the box says it is done. */
  #ask(m: Record<string, unknown> & { t: string }): Promise<string | undefined> {
    const id = ++this.#callId;
    return new Promise((resolve, reject) => {
      if (this.#ch.closed) return reject(new NoAnswer("disconnected"));
      const timer = setTimeout(() => {
        this.#calls.delete(id);
        reject(new NoAnswer("the box did not answer"));
      }, ANSWER_MS);
      this.#calls.set(id, { resolve, reject, timer });
      this.#send({ ...m, id } as ToBox).catch((e) => {
        this.#calls.delete(id);
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  /**
   * Asks the door (through the box) how far it has read, with a question only this device knows. Resolves when the
   * door's signed answer to it has come and agrees with what this device holds: the device is then level with the
   * door, and knows the door's time. Fails when no such answer comes (the daemon can keep it back; it cannot make one).
   */
  attest(): Promise<void> {
    const nonce = b64(random(16));
    return new Promise<void>((resolve, reject) => {
      if (this.#ch.closed || this.guest) return reject(new NoAnswer("disconnected"));
      const timer = setTimeout(() => {
        this.#nonces.delete(nonce);
        if (this.standing !== "behind") this.#stand("unconfirmed");
        const behind = this.standing === "behind";
        reject(new DoorSilent(behind ? "your computer's door has read more than this device was shown" : "your computer's door did not answer", behind));
      }, DOOR_MS);
      this.#nonces.set(nonce, { resolve, reject, timer, sent: performance.now(), wall: Date.now() });
      this.#send({ t: "attest", nonce }).catch((e) => {
        this.#nonces.delete(nonce);
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  /** The door's time now, as far as this device knows it: what the door last said, and this device's own count since. */
  doorNow(): number | undefined {
    return this.#door && Math.round(this.#door.at + (performance.now() - this.#door.mono));
  }

  /**
   * Level with the door, as of a moment ago: a device signs only then (and in the door's time). Not while the door
   * is known to have read more than this device holds, and not on an answer older than a minute.
   */
  async #level(): Promise<{ at: number; time: Running }> {
    // (a device that was asleep, or whose clock was set, since the door's last answer: its two counts of the time
    // since then no longer agree, and it asks again before it takes itself for level or says what time it is)
    const since = performance.now() - this.#fresh, slept = Math.abs((Date.now() - this.#freshWall) - since) > 5_000;
    if (this.standing !== "level" || this.#ahead || since > LEVEL_MS || slept) await this.attest();
    // (the door's running time as it came with that answer: a yes names it, and the door counts the yes's age from it)
    return { at: this.doorNow()!, time: this.#door!.time };
  }

  /** Whether the box itself answers within `ms`: the whole way to it is alive, not only the nearest hop. */
  alive(ms = 10_000): Promise<boolean> {
    return new Promise((resolve) => {
      const heard = () => (clearTimeout(timer), resolve(true));
      const timer = setTimeout(() => {
        this.#pongs = this.#pongs.filter((f) => f !== heard); // (one that gave up is not kept waiting for a word that never comes)
        resolve(false);
      }, ms);
      this.#pongs.push(heard);
      this.#send({ t: "ping" }).catch(() => resolve(false));
    });
  }

  #terms = new Map<number, { data: (d: string) => void; closed: (why: string) => void }>();
  #termCalls = 0;

  /** A terminal in the sandbox (a shell, or one command): output arrives in `data`, the end in `closed`. */
  terminal(o: { cmd?: string; data: (d: string) => void; closed: (why: string) => void }) {
    // (none on a connection that is gone, and only so many at once: each ends by itself otherwise)
    if (this.#ch.closed || this.#terms.size >= 8) {
      queueMicrotask(() => o.closed(this.#ch.closed ? "disconnected" : "too many terminals are open"));
      return { write: () => Promise.resolve(), close: () => Promise.resolve() };
    }
    const id = ++this.#termCalls;
    this.#terms.set(id, { data: o.data, closed: o.closed });
    const quiet = (p: Promise<void>) => p.catch(() => {}); // a closed connection ends the terminal by itself
    void quiet(this.#send({ t: "term", id, op: "open", cmd: o.cmd }));
    return {
      // in pieces the box takes (a long paste is many of them, in order)
      write: async (data: string) => {
        for (let at = 0; at < data.length; at += 1 << 15) await quiet(this.#send({ t: "term", id, op: "in", data: data.slice(at, at + (1 << 15)) }));
      },
      close: () => quiet(this.#send({ t: "term", id, op: "close" })),
    };
  }

  /** Runs one command in the sandbox and returns its output (the first megabyte of it) and how it ended. */
  sandbox(cmd: string): Promise<{ output: string; end: string }> {
    let output = "";
    return new Promise((resolve) => {
      this.terminal({ cmd, data: (d) => output.length < 1 << 20 && (output += d.slice(0, (1 << 20) - output.length)), closed: (end) => resolve({ output, end }) });
    });
  }

  #files = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  #fileCalls = 0;

  /** The sandbox's files: list a folder, read/write text, stream binary chunks, upload binary chunks, or prepare a folder zip. */
  files(op: "list" | "read" | "write" | "chunk" | "zip" | "put", path: string, text?: string, rev?: string, as?: string, offset?: number, len?: number): Promise<unknown> {
    const id = ++this.#fileCalls;
    return new Promise((resolve, reject) => {
      if (this.#ch.closed) return reject(new NoAnswer("disconnected"));
      const timer = setTimeout(() => this.#files.delete(id) && reject(new NoAnswer("the box did not answer")), (op === "zip" ? 5 : 2) * ANSWER_MS);
      const done = <T>(f: (v: T) => void) => (v: T) => (clearTimeout(timer), f(v));
      this.#files.set(id, { resolve: done(resolve), reject: done(reject) });
      // (`as`: a guest says which of its invited agents writes; the box it writes in notes it under that name)
      const msg: ToBox = op === "write"
        ? { t: "files", id, op, path, text: text ?? "", rev, as }
        : op === "put"
        ? { t: "files", id, op, path, text: text ?? "", ...(rev !== undefined ? { rev } : {}), ...(offset !== undefined ? { offset } : {}) }
        : op === "chunk"
        ? { t: "files", id, op, path, ...(rev !== undefined ? { rev } : {}), ...(offset !== undefined ? { offset } : {}), ...(len !== undefined ? { len } : {}) }
        : op === "list" && this.#supportsFilesPage && (offset !== undefined || len !== undefined)
        ? { t: "files", id, op, path, ...(offset !== undefined ? { offset } : {}), ...(len !== undefined ? { len } : {}) }
        : { t: "files", id, op, path };
      this.#send(msg).catch((e) => (this.#files.delete(id), clearTimeout(timer), reject(e)));
    });
  }

  /** The workspace's desktop, live: pictures arrive in `screen` while watching. */
  watchScreen(on = true): Promise<void> {
    return this.#send({ t: "screen", op: on ? "watch" : "unwatch" }).catch(() => {});
  }

  /** Taking the workspace's desktop over: a click, a key, some text, as a person would; `release` hands it back. */
  screenInput(input: ScreenInput): Promise<void> {
    return this.#send({ t: "screen", op: "input", input }).catch(() => {});
  }

  // ---- browser use (§7, §11): this device's own word; what the agent may do here is this device's grant to say ----
  /** Whether this device can lend its browser, and the grant the person gave here, while it stands. */
  lend(can: boolean, grant?: BrowserGrant): Promise<void> {
    return this.#send({ t: "browser", can, ...(grant ? { grant } : {}) });
  }
  /** The answer to a call of the agent's for this device's browser (`browse`). */
  browsed(id: number, answer: { text?: string; image?: BrowserImage; error?: string }): Promise<void> {
    return this.#send({ t: "browsed", id, ...answer });
  }
  /** The person said not now to the card that asks for this browser. */
  notNow(): Promise<void> {
    return this.#send({ t: "browser", no: true });
  }
  /** Browser use is to end wherever it stands (from any device: the one that lends ends it itself first). */
  stopBrowser(): Promise<void> {
    return this.#send({ t: "browser", stop: true });
  }

  /**
   * Says something. Resolves once the box has it in the conversation (with that entry), and fails if it does not.
   * `ref`: a mark of this device's own; the same mark sent again (after a lost connection) is not said twice.
   */
  say(text: string, to?: string[], as?: string, ref?: string): Promise<string | undefined> {
    // (one the box would refuse as too long is said so here, in the same words, whatever its size: past a few MiB
    // the channel itself would refuse it, without a word of why)
    if (typeof text === "string" && text.length > SAY_MAX) {
      return Promise.reject(new Said(`that message is too long: it has ${text.length.toLocaleString("en-US")} characters, and a message holds at most ${SAY_MAX.toLocaleString("en-US")}`, { size: text.length, limit: SAY_MAX }));
    }
    return this.#ask({ t: "say", text, to, as, ref });
  }

  async stop(target = "lead"): Promise<string | undefined> {
    const sendStop = async (boot?: string) => {
      const nonce = b64(random(SIZE.id));
      return await this.#ask({
        t: "stop",
        target,
        nonce,
        ...(boot ? { boot } : {}),
        sig: await sign(this.me, "stop", stopText(this.boxId, target, nonce, boot)),
      });
    };
    const boot = this.#supportsStopBoot ? this.#door?.time.boot : undefined;
    try {
      return await sendStop(boot);
    } catch (e) {
      if (this.#supportsStopBoot && e instanceof Said && e.message.includes("from another Door boot")) {
        await this.attest();
        return await sendStop(this.#door?.time.boot);
      }
      throw e;
    }
  }

  /** Asks for a script on the host yourself; resolves with the request it became (decide on that). */
  ask(command: string, cwd?: string, o: { timeout?: number; sudo?: boolean; ref?: string } = {}): Promise<string | undefined> {
    return this.#ask({ t: "ask", command, cwd, ...o });
  }

  /**
   * Picks among what the box's agent asked: for each question of the card, in their order, places among its options
   * (ascending; one of them unless that question takes more). Resolves with the entry it became.
   */
  answer(question: string, picked: number[][]): Promise<string | undefined> {
    return this.#ask({ t: "answer", question, picked });
  }

  /**
   * Gives the box's agent a secret it asked for. The value is sealed here as the answer to `request`, for a key the
   * computer's door made for that one request and holds in its memory only: asked of the door for this seal, and
   * taken only with the computer's own key's signature over it (the box passes it on, and cannot put its own in its
   * place). The box hands the sealed bytes to its door and cannot read them; no record holds them; and once the door
   * has let its key go, nothing that is kept anywhere opens them. A device seals only while it is level with the
   * door; what is asked for is read from this device's verified conversation when it seals. Resolves once the box
   * has said that the door keeps it (with the entry that says so, when there is a new one).
   */
  async giveSecret(request: string, value: string): Promise<string | undefined> {
    const read = () => {
      const a = this.chat.asks.get(request);
      if (!a?.secret) throw new Decided("this device knows no such request for a secret");
      if (a.end?.how === "kept") throw new Decided("that secret was saved already");
      return a.secret;
    };
    const why = unfit(value, !!read().host);
    if (why) throw new Unfit(why);
    const ch = this.#ch;
    // (what goes wrong before the sealed secret is sent leaves nothing anywhere: it is said to be not sent, and is
    // typed again; only one that went out may still arrive)
    const unsent = (e: unknown) => e instanceof NoAnswer || e instanceof DoorSilent ? new NotSent(e.message) : e;
    // the key first, and checked: the door's, for exactly this request (the box may take a while to bring it)
    const to = await this.#fromDoor<SealKey>({ t: "sealkey", request }).catch((e) => {
      // (the door keeps one for this request already, and the chat says so: its answer to an earlier try was lost)
      throw this.chat.asks.get(request)?.end?.how === "kept" ? new Decided("that secret was saved already") : unsent(e);
    });
    // then, right before it is sealed, all that a seal stands on: level with the door, the card still open, the
    // same connection; and none of it moved while it was sealed, or this try is over and nothing is sent
    await this.#level().catch((e) => {
      throw unsent(e);
    });
    read();
    if (ch.closed) throw new NotSent("disconnected");
    if (to.request !== request) throw new BoxError("the Door offered a seal for another request");
    const sealed = await seal(this.me, to, value, this.#sealing("secret"));
    read();
    if (ch.closed || this.standing !== "level") throw new NotSent("the connection, or this device's standing with the door, changed while the secret was sealed: nothing was sent");
    return await this.#ask({ t: "secret", ...sealed });
  }

  #answers = new Map<number, (m: unknown) => void>(); // what waits for an answer of the door's that the box passes on
  #vaulting = false; // this device is opening the vault now
  #vaultReady = false;
  #vaultRefused = -Infinity; // when the door last would not give this device its copy (it asks again five minutes later)

  /** Opens this browser's wrap with V and seals DEK and V for the Door: `locked`, the checkpoint that asked for it said the vault was locked. */
  async #openVault(locked: boolean): Promise<void> {
    const doorKeyD = this.#doorKeyD, vaultSecretV = this.#vaultSecretV;
    if (!doorKeyD || !vaultSecretV || this.#vaulting || this.guest || this.#own || performance.now() - this.#vaultRefused < 5 * 60_000) return;
    this.#vaulting = true;
    try {
      await this.#level();
      if (!this.roster.root) return;
      // (the device's part is the vault module's: it checks the door's word, opens this device's copy, and seals)
      const offer = await this.#fromDoor<UnlockRequest | { open: true }>({ t: "vaultkey" });
      if ("open" in offer) {
        this.#vaultReady = true;
        return;
      }
      const grant = await answerVault(this.me, this.roster.root.key, doorKeyD, vaultSecretV, offer, this.#doorTime());
      if (!grant) throw new BoxError("the vault offer was for another device");
      await this.#ask({ t: "unlock", ...grant });
      this.#vaultReady = true;
      this.#tell("vault", locked);
    } catch {
      this.#vaultRefused = performance.now();
    } finally {
      this.#vaulting = false;
    }
  }

  /** Asks the door something through the box (`sealkey`, `secrets`, `vaultkey`, `studio`): its answer under this request's number, or the box's no. */
  #fromDoor<T>(m: Record<string, unknown> & { t: "sealkey" | "secrets" | "vaultkey" | "model" | "modelkey" | "letkey" | "door.challenge" | "studio" }): Promise<T> {
    const id = ++this.#callId;
    return new Promise<T>((resolve, reject) => {
      if (this.#ch.closed) return reject(new NoAnswer("disconnected"));
      const over = () => (this.#calls.delete(id), this.#answers.delete(id), clearTimeout(timer));
      const timer = setTimeout(() => (over(), reject(new NoAnswer("the box did not answer"))), ANSWER_MS);
      // (its no comes as any request's does, under its number; its yes is the door's own answer: a plain "done" under
      // its number is the box's word in the door's place, which settles nothing it was asked)
      this.#calls.set(id, { resolve: () => (over(), reject(new BoxError("the box answered for your computer's door without the door's word"))), reject: (e) => (over(), reject(e)), timer });
      this.#answers.set(id, (answer) => (over(), resolve(answer as T)));
      this.#send({ ...m, id } as ToBox).catch((e) => (over(), reject(e)));
    });
  }

  /**
   * What an address lists (SPEC §18): a look, asked by the door without a key. This device signs it (domain `model
   * look`), with the door's running time it was given, so that the door knows the question is the person's own and
   * does not count it against their agent's. Made from the two named fields and nothing else that was handed over.
   */
  async lookModel(q: { url?: string; providerId?: string; name?: string }): Promise<ModelAnswer> {
    const rawUrl = typeof q?.url === "string" ? q.url.trim().replace(/\/+$/, "") : "";
    const providerId = typeof q?.providerId === "string" ? q.providerId.trim() : "";
    if ((rawUrl !== "") === (providerId !== "")) {
      throw new Unfit("Specify either a server URL or a saved providerId, not both.");
    }
    const name = typeof q?.name === "string" && q.name ? q.name : undefined;
    const { time } = await this.#level();
    if (this.#ch.closed) throw new NoAnswer("disconnected");
    const target = providerId ? `provider:${providerId}` : rawUrl;
    const sig = await signLook(this.me, this.boxId, target, name, time);
    const res = await this.#fromDoor<ModelAnswer>({
      t: "model",
      look: {
        ...(providerId ? { providerId } : { url: rawUrl }),
        ...(name ? { name } : {}),
        time,
        sig,
      },
    });
    // Verify the Door's root signature over the look result bound to our request signature (blocks daemon pin/list spoofing).
    if (res.refused === undefined) {
      if (!this.roster.root) {
        throw new BoxError("cannot verify model look signature without workspace root key");
      }
      if (!this.#boxCaps && typeof res.sig !== "string") {
        throw new BoxError("this computer runs an older Io that does not sign model lookups; update Io on this computer first");
      }
      if (typeof res.sig !== "string") {
        throw new BoxError("model look answer is missing Door signature");
      }
      const { sig: answerSig, ...unsigned } = res;
      const payload = JSON.stringify({ request: sig, answer: unsigned });
      if (!await verify(this.roster.root.key, "model-look", utf8.encode(`${this.boxId}\n${payload}`), answerSig)) {
        throw new BoxError("model look answer has an invalid Door signature");
      }
      return unsigned;
    }
    return res;
  }

  #requireStudio(): void {
    if (!this.#hasStudio) {
      throw new StudioError("unsupported", "This computer runs an older Io that does not support Agent Graph Studio yet.");
    }
  }

  async #studioCall(m: Record<string, unknown>): Promise<ModelStudioState> {
    this.#requireStudio();
    const res = await this.#fromDoor<{ state?: ModelStudioState; error?: string; code?: StudioErrorCode }>({ t: "studio", ...m });
    if (res.state) {
      // Verify the Door's root signature over the Studio snapshot so an untrusted daemon cannot spoof provider URLs.
      if (!this.roster.root) {
        throw new BoxError("cannot verify Studio state signature without workspace root key");
      }
      if (typeof res.state.sig !== "string") {
        throw new BoxError("Studio state is missing Door signature");
      }
      const { sig: stateSig, ...unsigned } = res.state;
      if (!await verify(this.roster.root.key, "studio-state", utf8.encode(`${this.boxId}\n${JSON.stringify(unsigned)}`), stateSig)) {
        throw new BoxError("Studio state has an invalid Door signature");
      }
      return res.state;
    }
    const code: StudioErrorCode = res.code === "conflict" || res.code === "unsupported" || res.code === "locked" ? res.code : "invalid";
    throw new StudioError(code, res.error || "Agent Graph Studio request failed.");
  }

  /** Fetches the complete authenticated Agent Graph Studio snapshot. */
  studio(): Promise<ModelStudioState> {
    return this.#studioCall({ op: "get" });
  }

  /** Creates or updates a provider, PQ-sealing any typed API key via `modelkey` and binding a Door grant. */
  async saveProvider(input: ProviderInput, shown: number, fresh?: boolean): Promise<ModelStudioState> {
    this.#requireStudio();
    if ([input.key !== undefined && input.key !== "", input.secret !== undefined && input.secret !== "", input.clearKey === true].filter(Boolean).length > 1) {
      throw new Unfit("Choose at most one of API key, saved secret, or clearKey.");
    }
    const typed = input.key ? input.key : undefined;
    if (typed !== undefined) {
      const why = unfit(typed, true);
      if (why) throw new Unfit(why);
    }
    this.#requireDoorKey();
    let sealed: Sealed<"model-key"> | undefined;
    let sHash: string | undefined;
    let secretRequest: string | undefined;
    if (input.secret) {
      const list = await this.secrets();
      const k = list.secrets.find((x) => x.name === input.secret);
      if (!k) {
        throw new StudioError(
          "locked" in list.vault ? "locked" : "invalid",
          "locked" in list.vault
            ? "Your computer's vault is locked: unlock it before using a saved secret."
            : `No secret ${input.secret} is kept on your computer.`,
        );
      }
      secretRequest = k.request;
    } else if (typed !== undefined) {
      const door = await this.#fromDoor<SealKey>({ t: "modelkey" });
      await this.#level();
      sealed = await seal(this.me, door, typed, this.#sealing("model-key"));
      sHash = await sealHash(sealed);
    }
    const wireInput: ProviderInput = {
      ...(input.id !== undefined ? { id: input.id } : {}),
      label: input.label,
      url: input.url,
      ...(input.as !== undefined ? { as: input.as } : {}),
      ...(input.secret !== undefined ? { secret: input.secret } : {}),
      ...(input.clearKey === true ? { clearKey: true } : {}),
    };
    const after = this.roster.after;
    const { time } = await this.#level();
    const bytes = studioGrantBytes({ op: "saveProvider", shown, input: wireInput, ...(sHash ? { sealHash: sHash } : {}), ...(secretRequest ? { secretRequest } : {}) });
    const grant = await this.#grant("model", after, time.boot, utf8.encode("studio"), bytes);
    return await this.#studioCall({
      op: "saveProvider",
      input: wireInput,
      shown,
      ...(sealed ? { sealed } : {}),
      ...(secretRequest ? { secretRequest } : {}),
      grant,
      ...(fresh ? { fresh: true as const } : {}),
    });
  }

  async removeProvider(providerId: string, shown: number): Promise<ModelStudioState> {
    this.#requireStudio();
    this.#requireDoorKey();
    const after = this.roster.after;
    const { time } = await this.#level();
    const bytes = studioGrantBytes({ op: "removeProvider", shown, providerId });
    const grant = await this.#grant("model", after, time.boot, utf8.encode("studio"), bytes);
    return await this.#studioCall({ op: "removeProvider", providerId, shown, grant });
  }

  async saveGraph(graph: AgentGraph, opts: { activate?: boolean; shown: number; fresh?: boolean }): Promise<ModelStudioState> {
    this.#requireStudio();
    this.#requireDoorKey();
    const after = this.roster.after;
    const { time } = await this.#level();
    const bytes = studioGrantBytes({ op: "saveGraph", shown: opts.shown, graph, ...(opts.activate !== undefined ? { activate: opts.activate } : {}) });
    const grant = await this.#grant("model", after, time.boot, utf8.encode("studio"), bytes);
    return await this.#studioCall({
      op: "saveGraph",
      graph,
      ...(opts.activate !== undefined ? { activate: opts.activate } : {}),
      shown: opts.shown,
      grant,
      ...(opts.fresh ? { fresh: true as const } : {}),
    });
  }

  async activateGraph(graphId: string, shown: number, fresh?: boolean): Promise<ModelStudioState> {
    this.#requireStudio();
    this.#requireDoorKey();
    const after = this.roster.after;
    const { time } = await this.#level();
    const bytes = studioGrantBytes({ op: "activateGraph", shown, graphId });
    const grant = await this.#grant("model", after, time.boot, utf8.encode("studio"), bytes);
    return await this.#studioCall({ op: "activateGraph", graphId, shown, grant, ...(fresh ? { fresh: true as const } : {}) });
  }

  async deleteGraph(graphId: string, shown: number): Promise<ModelStudioState> {
    this.#requireStudio();
    this.#requireDoorKey();
    const after = this.roster.after;
    const { time } = await this.#level();
    const bytes = studioGrantBytes({ op: "deleteGraph", shown, graphId });
    const grant = await this.#grant("model", after, time.boot, utf8.encode("studio"), bytes);
    return await this.#studioCall({ op: "deleteGraph", graphId, shown, grant });
  }

  /**
   * The person's press (SPEC §18): this device signs the statement that names the box's model, and hands it to the
   * box; the door judges it and makes it. One of three, and nothing beside it: the agent's card (`ask`: what it asks
   * for is read from this device's verified conversation when it signs, never taken from whoever calls); the trial
   * again; or an address from the settings, with the name of the model there, what the address was looked at as
   * (`as`), and its key: typed (`key`: sealed here for a key the door made for that one seal, taken only under the
   * computer's own signature, and for that address and name alone), a kept secret's by its name, or the one the
   * address has (`kept`). Its number is one more than the door's own list says is in effect; `shown`: the number of
   * the choice the person was shown as in effect when they pressed: where the door's list says another by now,
   * nothing is signed (they look again). Resolves with the door's answer as the box passes it on: what it took, or
   * why not.
   */
  async model(q: { ask: string } | { trial: true } | { url: string; name?: string; as: string; key?: string; secret?: string; kept?: boolean }, shown?: number, fresh?: boolean): Promise<ModelAnswer> {
    const only = (...names: string[]) => Object.keys(q).every((k) => names.includes(k));
    let to: string, name: string | undefined, as: string | undefined, secret: string | undefined, typed: string | undefined, kept = false, ask: string | undefined;
    if ("ask" in q) {
      if (!only("ask")) throw new Unfit("A card is pressed as it is.");
      const a = this.chat.asks.get(q.ask)?.model;
      if (!a || this.chat.asks.get(q.ask)!.end) throw new Decided("that card is closed");
      ({ to, name, as, secret } = a), ask = q.ask;
    } else if ("trial" in q) {
      if (q.trial !== true || !only("trial")) throw new Unfit("The trial is chosen alone.");
      to = "trial";
    } else {
      if (!only("url", "name", "as", "key", "secret", "kept") || [q.key, q.secret, q.kept || undefined].filter((v) => v !== undefined).length > 1) throw new Unfit("A model has one key, or none.");
      to = String(q.url).trim().replace(/\/+$/, ""), name = q.name || undefined, as = q.as, secret = q.secret, typed = q.key || undefined, kept = q.kept === true;
    }
    if (typed !== undefined) {
      const why = unfit(typed, true);
      if (why) throw new Unfit(why);
    }
    this.#requireDoorKey();
    // the number in effect, and a secret's request: from the door's own signed list
    const list = await this.secrets(), n = (list.model?.set?.n ?? 0) + 1;
    if (shown !== undefined && shown !== n - 1) throw new Changed();
    let key: ModelKey | undefined, sealed: Sealed<"model-key"> | undefined;
    if (secret !== undefined) {
      const k = list.secrets.find((x) => x.name === secret);
      if (!k) throw new Unfit("locked" in list.vault ? "Your computer's vault is locked: the key is in it. It opens when one of your devices that was in before connects." : `No secret ${secret} is kept on your computer.`);
      key = { secret, request: k.request };
    } else if (typed !== undefined) {
      const door = await this.#fromDoor<SealKey>({ t: "modelkey" });
      await this.#level();
      sealed = await seal(this.me, door, typed, this.#sealing("model-key"));
      key = { seal: sealed.request, hash: await sealHash(sealed) };
    } else if (kept) key = { kept: true };
    if (to.startsWith("unix://") && this.roster.rules < 6) {
      await this.#ask({ t: "rules" });
    }
    const after = this.roster.after;
    const hash = await this.#sign((at, time) => {
      // (against who is in as it was when the person pressed: if that moved meanwhile, nothing is signed)
      if (this.roster.after !== after) throw new Changed();
      const card = ask !== undefined ? { ask } : {};
      if (to === "trial") return { type: "model", n, to, ...card, at, time, after };
      return { type: "model", n, to, ...(name !== undefined ? { name } : {}), ...(key ? { key } : {}), as: as ?? "", ...card, at, time, after };
    });
    const { time } = await this.#level();
    const grant = await this.#grant("model", after, time.boot, unb64(hash!, SIZE.hash));
    return await this.#fromDoor<ModelAnswer>({ t: "model", set: hash!, grant, ...(sealed ? { sealed } : {}), ...(fresh && this.#freshContext ? { fresh: true as const } : {}) });
  }

  /**
   * What the computer's door keeps of secrets: names, what each is for, when and from which device; never a value.
   * With `forget`, after the door has let go of the one of that name. It is the door's own word or it is nothing:
   * its signature over the list, with a question in it that only this device knows (so it was made now).
   */
  async secrets(forget?: string): Promise<{ at: number; vault: VaultState; model?: ModelSaid; secrets: KeptSecret[] }> {
    const nonce = b64(random(16));
    const got = await this.#fromDoor<{ text: string; sig: string }>({ t: "secrets", nonce, forget });
    const list = this.roster.root && await readList(this.roster.root.key, this.boxId, nonce, got);
    if (!list) throw new BoxError("what came as the door's list of secrets is not the door's own word");
    // (one it was asked to let go of, and still names: not removed, whatever the box said of it)
    if (forget !== undefined && list.secrets.some((k) => k.name === forget)) throw new Error(`your computer's door still keeps ${forget}: it was not removed`);
    return list;
  }

  #requireDoorKey(): Uint8Array {
    if (!this.#doorKeyD) throw new BoxError("this device has no Door key");
    return this.#doorKeyD;
  }

  /** The door's time as this device counts it, which a door's offer is held to (§6.8, §11): known once it was level. */
  #doorTime(): number {
    const now = this.doorNow();
    if (now === undefined) throw new DoorSilent("the door's time is not known yet");
    return now;
  }

  #sealing<P extends SealPurpose>(purpose: P): SealContext<P> {
    if (!this.roster.root) throw new BoxError("the computer's root key is unknown");
    return { root: this.roster.root.key, purpose, doorKeyD: this.#requireDoorKey(), nowMs: this.#doorTime() };
  }

  async #grant(action: GrantAction, rosterHead: string, boot: string, ...args: Uint8Array[]): Promise<SignedGrantWire> {
    const doorKeyD = this.#requireDoorKey();
    const issued = await this.#fromDoor<DoorChallenge>({ t: "door.challenge", action });
    if (issued.action !== action || issued.bootId !== boot || this.standing !== "level" || this.roster.after !== rosterHead) throw new Changed();
    const now = this.doorNow();
    if (now === undefined || issued.expiresMs <= now) throw new DoorSilent("the Door challenge has expired");
    const grant = await signGrant(this.me.party, doorKeyD, {
      action, boxFp: unb64(this.#rootFp, SIZE.hash), argsDigest: await grantArgs(action, ...args),
      rosterHead: unb64(rosterHead, SIZE.hash), challenge: unb64(issued.challenge, SIZE.id),
      bootId: unb64(issued.bootId, SIZE.id), expiresMs: issued.expiresMs,
    });
    if (this.#ch.closed || this.standing !== "level" || this.roster.after !== rosterHead || this.#door?.time.boot !== boot) throw new Changed();
    return encodeSignedGrant(grant);
  }

  /**
   * Submit a newcomer note encrypted for the Door, with a grant bound to this exact envelope. Its time is held to the
   * door's as this device counts it once level (§11), never to this device's own clock.
   */
  async submitLetNote(text: string, target = this.#letTarget): Promise<string | undefined> {
    this.#requireDoorKey();
    const note = decodeLetNote(text); // (its time is held to the door's, below, once level: never to this device's clock, §11)
    note.token.fill(0);
    const key = { sign: b64(note.public.sign), agree: b64(note.public.agree) };
    if (!target || note.target !== target || !checkPublic(key)) {
      throw new Unfit("the note does not name a valid new device for this computer");
    }
    const { at, time } = await this.#level();
    if (note.expires <= at) throw new Unfit("the note has expired");
    const after = this.roster.after;
    const requestId = b64(note.requestId), request = await letRequest(requestId);
    const offer = await this.#fromDoor<SealKey>({ t: "letkey", request });
    if (offer.request !== request) throw new BoxError("the Door offered a seal for another note");
    const sealed = await seal(this.me, offer, text.trim(), this.#sealing("let-note"));
    const grant = await this.#grant("let", after, time.boot, note.requestId, unb64(await sealHash(sealed), SIZE.hash));
    await this.#ask({ t: "let", ...sealed, requestId, grant });
    return await this.#add(key, note.label, requestId);
  }

  /** Owner at this computer, after reviewing this browser against a specific list. Only the
   * local Door receives the private note. Wait for its signed checkpoint before reporting success. */
  async enrollBrowser(text: string, after: string, door: OwnerConsole): Promise<string> {
    if (!this.#own || this.me.id !== this.boxId || !this.roster.devices.size) {
      throw new Unfit("Browser approval requires the owner console and an existing device.");
    }
    const note = decodeLetNote(text);
    note.token.fill(0);
    const key = { sign: b64(note.public.sign), agree: b64(note.public.agree) };
    if (note.target !== hex(this.me.party.id) || !checkPublic(key)) throw new Unfit("Invalid browser request for this computer.");
    const id = await idOf(key), requestId = b64(note.requestId);
    const review = (at: number) => {
      if (this.roster.after !== after) throw new Changed();
      if (this.roster.known.has(id)) throw new Unfit("This browser key was already used.");
      if (note.expires <= at) throw new Unfit("This browser request expired.");
    };
    review((await this.#level()).at);
    const approval = await sign(this.me, "owner enrollment", ownerIntent(after, text));
    review(this.#doorTime());
    await door.ownerEnrollment(text, after, approval);
    review((await this.#level()).at);
    const name = enrollmentLabel(this.roster, note.label);
    const signed = await statement(this.me, this.boxId, { type: "device.add", key, name, after, requestId });
    review(this.#doorTime());
    await this.#publish("device.add", signed, true);
    return id;
  }

  /**
   * Owner console only (`io unlock --forget-history`): upgrades box.log to rules 6 if needed and appends a root-signed
   * `history.reset` entry, waiting until Door has confirmed reading it so Door, RootDoor, and paired devices transition cleanly.
   */
  async resetHistory(): Promise<string> {
    if (!this.#own || this.me.id !== this.boxId) {
      throw new Unfit("Resetting chat history requires the computer's own key at the console.");
    }
    if (this.roster.rules < 6) {
      await this.#sign(() => ({ type: "rules", v: 6 }), true);
    }
    return (await this.#sign((at) => ({
      type: "history.reset",
      n: this.roster.historyResets + 1,
      after: this.roster.after,
      at,
    }), true))!;
  }

  /**
   * Signs a statement and hands it to the box. A device signs only while it is level with the door, and `make` is
   * called then: it reads what is to be signed from this device's verified logs as they are after the wait (and
   * throws if what the person was shown is no longer so: nothing is signed).
   * Stored is a fact of this device's own log: the entry that carries this very signature, whenever it comes (the
   * box's "done" is its word, and only says how long to wait). With `effect`, done is when the door has read the
   * entry too (its signed word names that entry or a later one): until then it is stored, and not yet in effect.
   */
  async #sign(make: (at: number, time: Running) => Body, effect = false): Promise<string | undefined> {
    const { at, time } = await this.#level();
    const after = this.roster.after;
    const body = make(at, time);
    const s = await statement(this.me, this.boxId, body);
    const action = body.type === "decide" && body.run ? "decide.allow" : body.type === "device.add" ? "device.add" : undefined;
    const bootstrap = body.type === "device.add" && this.#own && this.me.id === this.boxId && this.roster.devices.size === 0;
    const grant = action && !bootstrap ? await this.#grant(action, after, time.boot, utf8.encode(s.text)) : undefined;
    const t = body.type === "decide" || body.type === "device.add" ? body.type : "sign";
    return await this.#publish(t, s, effect, grant);
  }

  async #publish(t: "decide" | "device.add" | "sign", s: { text: string; sig: string }, effect: boolean, grant?: SignedGrantWire): Promise<string> {
    let seen!: (e: Entry) => void, grace: ReturnType<typeof setTimeout> | undefined;
    const stored = new Promise<Entry>((r) => seen = r);
    this.#mine.set(s.sig, seen);
    let e: Entry;
    try {
      // the box says no: its reason. It says done: the entry is here already, or a moment away.
      const answered = this.#ask({ t, ...s, ...(grant ? { grant } : {}) }).then(() =>
        new Promise<Entry>((_, reject) => grace = setTimeout(() => reject(new NoAnswer("the box said it stored the statement, and this device has not seen it")), 5000))
      );
      answered.catch(() => {});
      e = await Promise.race([stored, answered]);
    } finally {
      clearTimeout(grace);
      this.#mine.delete(s.sig);
    }
    if (effect && this.confirmed.box < e.seq) {
      await new Promise<void>((resolve, reject) => {
        const w = { seq: e.seq, resolve, reject, timer: setTimeout(() => {
          this.#effects.splice(this.#effects.indexOf(w), 1);
          reject(new DoorSilent("it is stored, but your computer's door has not confirmed that it read it: it may not be in effect yet", false, true));
        }, EFFECT_MS) };
        this.#effects.push(w);
        this.attest().catch(() => {}); // (the box sends the door's word after every statement; this asks in any case)
      });
    }
    return e.hash;
  }

  /**
   * Run or refuse a request; with `minutes`, a yes also opens a window for the request's own level (scripts as you:
   * up to an hour; as root, which lets scripts as you through as well: up to 15 minutes). What is decided on, and at
   * which level, is read from this device's verified conversation when it signs, never taken from whoever calls. The
   * window covers what is asked after the last request this device has seen by then. No window opens against a
   * list of who is in that has moved since the person said yes (§5.2); an invitation ends none.
   */
  decide(request: string, run: boolean, minutes?: number): Promise<string | undefined> {
    const read = () => {
      const req = this.chat.requests.get(request);
      if (!req) throw new Decided("this device knows no such request");
      if (req.result || req.started || req.over || this.roster.decisions.has(request)) throw new Decided("that request is decided or over");
      return req;
    };
    // A window is given against who is in as the person saw it when they said so: the list is taken now, before the
    // wait for the door, named in what is signed, and nothing is signed if it has moved meanwhile (they look again).
    const opens = run && !!minutes, list = this.roster.after;
    try {
      read(); // (said at once, without a wait for the door, when there is nothing to decide)
    } catch (e) {
      return Promise.reject(e);
    }
    return this.#sign((at, time) => {
      const req = read();
      if (!opens) return { type: "decide", request, run, at, time };
      if (this.roster.after !== list) throw new Changed();
      const level = req.sudo ? "sudo" : "you", length = Math.min(Math.max(1, Math.round(minutes!)), GRANT_MINUTES[level]);
      let last = req;
      for (const r of this.chat.requests.values()) if (r.seq > last.seq) last = r;
      return { type: "decide", request, run, at, time, grant: { level, until: at + length * 60_000, after: last.hash, list } };
    });
  }

  /** Ends a window early (it is named by the request whose approval opened it). Done when the door has read it. */
  revoke(request: string): Promise<string | undefined> {
    return this.#sign(() => ({ type: "revoke", request }), true);
  }

  /**
   * A statement about who is in, made against the list as it was when the person asked: if the list has moved while
   * this device waited for the door, nothing is signed (they look again).
   */
  #listed(make: (after: string) => Body): Promise<string | undefined> {
    const after = this.roster.after;
    return this.#sign(() => {
      if (this.roster.after !== after) throw new Changed();
      return make(after);
    });
  }

  /**
   * Lets a key in as a device. For a key that came by a way of its own (setup: the handoff names it); a new device
   * is let in by its enrollment note (`submitLetNote`). Its name is made to differ from the names of the devices
   * that are in (a second "Chrome on Mac" is "Chrome on Mac 2").
   */
  addDevice(key: Public, name: string): Promise<string | undefined> {
    return this.#add(key, name);
  }

  #add(key: Public, name: string, requestId?: string): Promise<string | undefined> {
    return this.#listed((after) => ({ type: "device.add", key, name: enrollmentLabel(this.roster, name), after, requestId }));
  }

  /**
   * What removing device `id` takes along, as this device would sign it by default, for whoever shows it before the
   * person decides. Signing itself out is one device leaving: what it let in stays, on its own. Removing another
   * takes along everything that one let in, as it should when a device is lost, but never this device itself: it
   * then keeps itself, and is on its own. `keep` is what to hand to `removeDevice`; `leaving`: every device that goes.
   */
  removal(id: string): { keep: string[]; leaving: Set<string> } {
    return removalOf(this.roster, this.me.id, id);
  }

  /**
   * Removes a device with everything it let in. `keep`: devices it let in that stay; this device vouches for them
   * from now on (a device removing the one that let it in names itself here to stay, and is then on its own).
   * Done when the door has read it: only then does the removed device's yes count for nothing. (A device signing
   * itself out is done when the statement is stored: the box then closes its session.)
   */
  removeDevice(id: string, keep?: string[]): Promise<string | undefined> {
    // (what is signed is what the caller named, read again after the wait; `removal` says what to name by default)
    return this.#sign(() => ({ type: "device.remove", id, keep: keep?.length ? [...new Set(keep)].sort() : undefined }), id !== this.me.id);
  }

  /** Invites another box's agent into the conversation: it reads from the next entry on, nothing said before. */
  invite(box: BoxAddress, agent: string): Promise<string | undefined> {
    // (from the next entry on, as this device has the conversation when it signs: what was said while it waited for
    // the door is not the guest's to read either)
    return this.#listed((after) => ({ type: "guest.add", box: box.id, key: box.key, agent, from: this.chat.seq + 1, after }));
  }

  /** Lets one of your agents join another box's chat (that box's owner must invite it as well). */
  visit(box: BoxAddress, agent: string, relay: string): Promise<string | undefined> {
    return this.#listed((after) => ({ type: "visit.add", box: box.id, key: box.key, agent, relay, after }));
  }

  endVisit(box: string, agent: string): Promise<string | undefined> {
    return this.#listed((after) => ({ type: "visit.remove", box, agent, after }));
  }

  removeGuest(box: string, agent: string): Promise<string | undefined> {
    return this.#listed((after) => ({ type: "guest.remove", box, agent, after }));
  }

  get closed(): boolean {
    return this.#ch.closed;
  }

  close(): void {
    this.#stopped = true;
    clearInterval(this.#beat);
    this.#ch.close();
  }
}

/** A row a guest is given in place of an entry it may not read: its place in the chain and nothing else, exactly. */
function hiddenRow(raw: string): Entry | undefined {
  let v: unknown;
  try {
    v = (JSON.parse(raw) as { hidden?: unknown }).hidden;
  } catch {
    return undefined;
  }
  if (v === undefined) return undefined;
  const h = v as [number, string, string];
  const ok = Array.isArray(v) && v.length === 3 && Number.isSafeInteger(h[0]) && h[0] >= 0 && typeof h[1] === "string" && typeof h[2] === "string" &&
    HASH.test(h[1]) && HASH.test(h[2]) && JSON.stringify({ hidden: v }) === raw; // (in its one spelling, and nothing beside it)
  if (!ok) throw new Error("not a row a guest is given");
  return { seq: h[0], prev: h[1], hash: h[2], at: 0, by: { kind: "box" }, body: { type: "activity", text: "" }, text: "", sig: null, raw: "" };
}
