import { consoleContext } from "./console.ts";
import { b64, equal, unb64 } from "../core/bytes.ts";
import { peekM1Header, ReplayCache, verifyM1Gate } from "../core/handshake.ts";
import { encodeTuple, kdf2, SIZE } from "../core/suite.ts";
import type { GrantAction } from "../core/door_auth.ts";
import { readState } from "../exec/state.ts";
// The gate routes authenticated M1 flights and controls what each connected role can ask.
import type { UnlockRequest } from "../core/vault.ts";
import { accept, type AcceptOptions, type Channel, MAX_BEHIND, type Pipe } from "../core/channel.ts";
import { fpOf, HASH, idOf, type Identity, type Public, sameKey, verify } from "../core/keys.ts";
import { type Author, type Checkpoint, type Entry, hashOf, type LogName, type Roster } from "../core/log.ts";
import type { SealKey } from "../core/seal.ts";
import type { ModelStudioState, StudioErrorCode } from "../core/studio.ts";
import { type AgentInfo, type BrowserInfo, type FromBox, modelAnswer, SAY_MAX, stopText, type DoorChallenge, toBox, type ToBox } from "../core/wire.ts";
import { OUT_OF_FORM } from "./browse.ts";
import type { Logs } from "./logs.ts";
import type { Admission, Pairing } from "./pairing.ts";
import { pause, within } from "./wait.ts";

/** What a first flight may be accepted under, and (`promote`) what that says of the pairing's key before anything else is done. */
type Offer = AcceptOptions & { promote?: () => Promise<void> };

/** How long a caller that finished the handshake has to prove it holds its key: its first message, which is on its way already. */
const READY_MS = 3_000;
/** Handshakes from outside that are held at once. One more puts the oldest out: silent dials cannot keep a device from being answered. */
const SHAKING = 64;
/** A sync is sent in pages of at most about this many bytes. */
const PAGE = 1 << 20;
/**
 * A connection this far behind (bytes sent that its device has not taken) gets nothing more that it can do without:
 * streamed text and pictures are skipped, stored entries wait for it to ask, and anything large waits its turn.
 */
const LAG = 1 << 20;
/** ...and one this far behind is not reading: it is told so and let go, before the channel would cut it off without a word. */
const CUT = MAX_BEHIND - (4 << 20);
/** Connections one key may hold at once (a device has a few tabs; another box needs one): the oldest makes room. */
const SESSIONS = { device: 8, console: 8, removed: 2, guest: 2 };
/** File requests of one connection that may be under way at once, and questions for the door it may have open. */
const FILES = 16, ATTESTS = 4;
/** The requests that are answered `done` or `error` under the number their device gave them (`secrets`: with the door's list, or `error`). */
const ASKS = ["say", "stop", "ask", "sign", "decide", "device.add", "let", "letkey", "door.challenge", "answer", "sealkey", "secret", "secrets", "vaultkey", "unlock", "model", "studio", "modelkey", "rules"];
/** How long a removed device has to read its removal. */
const REMOVED_MS = 60_000;

/** What a caller is to this box, by the records as they stand. */
export type Role = "console" | "device" | "guest" | "removed";

/** Admission is rechecked after the handshake and whenever the roster changes. */
export function admit(roster: Roster, key: Public, id: string, o: { console: boolean }): Role | null {
  const own = sameKey(roster.root?.key, key);
  if (o.console || own) return o.console && own ? "console" : null;
  if (sameKey(roster.devices.get(id)?.key, key)) return "device";
  if (roster.guestOf(key)) return "guest";
  return roster.gone.has(id) ? "removed" : null;
}

/** A member's connection as whoever answers it from the sandbox sees it: a place to send to, and when it is gone. */
export interface Port {
  send(m: FromBox): void;
  /** Something the device can do without (the next one replaces it): not sent while it is behind. */
  spare(m: FromBox): void;
  /** Something large: `send` is called when what was sent before has been taken, one such thing at a time. */
  slow(send: () => unknown): Promise<void>;
  /** Aborted when the connection has ended. */
  readonly gone: AbortSignal;
}

/**
 * What the gate hands on once it has decided that the sender may ask it. Each resolves with what was done (the entry
 * it became) or throws the reason, which the gate says to the device under the request's own number.
 */
export interface Asks {
  say(device: string, m: Extract<ToBox, { t: "say" }>): Promise<string>;
  stop(device: string, m: Extract<ToBox, { t: "stop" }>): Promise<string>;
  ask(device: string, m: Extract<ToBox, { t: "ask" }>): Promise<string>;
  sign(by: Author, m: Extract<ToBox, { t: "sign" | "decide" | "device.add" }>): Promise<Entry>;
  challenge(device: string, action: GrantAction): Promise<DoorChallenge>;
  letkey(device: string, request: string): Promise<SealKey>;
  let(device: string, m: Extract<ToBox, { t: "let" }>): Promise<Admission>;
  guest(by: Extract<Author, { kind: "guest" }>, m: Extract<ToBox, { t: "say" }>): Promise<string>;
  attest(nonce: string): Promise<Checkpoint>;
  /** What each of the box's own agents is in the middle of saying, as far as it came: for a device that has just read its logs. */
  talking(): { agent: string; text: string }[];
  /** What one agent is in the middle of saying, as far as it is kept (nothing: none of it is). */
  writing(agent: string): string | undefined;
  /** What the person picks of what the box's agent asked. */
  answer(device: string, m: Extract<ToBox, { t: "answer" }>): Promise<string>;
  /** The key the door made for the secret of that request, as the door signed it. */
  sealkey(device: string, request: string): Promise<SealKey>;
  /** A secret that `device` sealed for the door: resolves with the entry that says it is kept (nothing: it said so already). */
  secret(device: string, m: Extract<ToBox, { t: "secret" }>): Promise<string | undefined>;
  /** The door's own list of the secrets it keeps, as it signed it. */
  secrets(m: Extract<ToBox, { t: "secrets" }>): Promise<{ text: string; sig: string }>;
  /** The box's model, as `device` sets it, or looks at what an address lists (§18): the door's answer. */
  model(device: string, m: Extract<ToBox, { t: "model" }>): Promise<Record<string, unknown>>;
  /** Multi-provider & 3-tier Agent Graph Studio operations. */
  studio?(device: string, m: Extract<ToBox, { t: "studio" }>): Promise<{ state?: ModelStudioState; error?: string; code?: StudioErrorCode }>;
  /** The box's records are moved to the rules this Io reads, by the computer's own statement (§5.2). */
  rules(): Promise<void>;
  /** The key the door made for one seal of the model's key, as it signed it (domain `model key`). */
  modelkey(device: string): Promise<SealKey>;
  /** This device's copy of the vault's key, as the door signed it, or "open" (§6.9). */
  vaultkey(device: string): Promise<UnlockRequest | "open">;
  /** The vault's key that `device` sealed for the door. */
  unlock(device: string, m: Extract<ToBox, { t: "unlock" }>): Promise<void>;
  files(m: Extract<ToBox, { t: "files" }>): Promise<unknown>;
  shared(m: Extract<ToBox, { t: "files" }>): Promise<unknown>;
  /** A guest is about to write that file in the shared folder: noted in the conversation under its name, or not written. */
  wrote(by: Extract<Author, { kind: "guest" }>, path: string): Promise<void>;
  term(port: Port, m: Extract<ToBox, { t: "term" }>): void;
  screen(port: Port, m: Extract<ToBox, { t: "screen" }>): void;
  /** A device's word on lending its browser, or its answer to a call of the agent's there (browse.ts). */
  browser(device: string, port: Port, m: Extract<ToBox, { t: "browser" | "browsed" }>): void;
}

const words = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 2000);

/** A message was too long to be one: said with both numbers, so that a device can say it in its own words. */
class TooLong extends Error {
  constructor(readonly size: number, readonly limit: number) {
    super(`that message is too long: it has ${size.toLocaleString("en-US")} characters, and a message holds at most ${limit.toLocaleString("en-US")}`);
  }
}

/** Why something a session sent was not read as a message: one thing is said plainly, a `say` whose text is too long. */
function unread(raw: unknown): Error {
  const text = (raw as { t?: unknown; text?: unknown } | null)?.t === "say" ? (raw as { text?: unknown }).text : undefined;
  return typeof text === "string" && text.length > SAY_MAX ? new TooLong(text.length, SAY_MAX) : new Error("the box did not understand that");
}

class Session implements Port {
  readonly ch: Channel;
  readonly id: string;
  role: Role;
  guest?: { box: string; agents: string[]; since: number };
  live: Partial<Record<LogName, boolean>> = {}; // the logs whose new entries it is sent as they come (it has read up to them)
  pendingChatSync?: number; // chat sync offset held while an encrypted chat.log awaits vault unlock
  late?: ReturnType<typeof setTimeout>; // a removed device's time to read its removal
  stale = false; // it missed an agents list while it was behind
  told = false; // it has read to the end once, and was told what is no entry: who the agents are, and who waits to be let in
  caps = false; // peer acknowledged v2 capabilities (`{ t: "caps", v: 2 }`); false keeps replies v0.3.7-compatible
  files = 0; // file requests under way
  attests = 0; // questions for the door under way
  writ = new Map<string, number>(); // of what each agent is writing, how much of the kept text it has been sent
  #shown: Record<LogName, number> = { box: 0, chat: 0 }; // how far it has been sent each log
  #waits: { log: LogName; seq: number; fn: () => void }[] = [];
  #turn: Promise<unknown> = Promise.resolve();
  #gone = new AbortController();
  #left = false;

  constructor(ch: Channel, role: Session["role"]) {
    this.ch = ch;
    this.id = ch.peerId;
    this.role = role;
  }

  get gone(): AbortSignal {
    return this.#gone.signal;
  }

  /** The connection is over: whatever was held for it is let go. */
  end(): void {
    this.#gone.abort();
  }

  send(m: FromBox): void {
    if (this.#left || this.ch.closed) return;
    if (this.ch.behind > CUT) return this.bye("behind");
    // (a message that cannot be sent is its own failure: a closed channel takes nothing, one too large is said by whoever sent it)
    this.ch.send(m).catch(() => {});
  }

  spare(m: FromBox): void {
    if (this.ch.behind < LAG) this.send(m);
  }

  slow(send: () => unknown): Promise<void> {
    const job = this.#turn.then(async () => {
      while (this.ch.behind > LAG && !this.ch.closed && !this.gone.aborted) await pause(20, this.gone);
      await send();
    });
    this.#turn = job.catch(() => {});
    return job;
  }

  /**
   * The box's last word on this connection, and why; then it closes (once what was already on its way has gone out).
   * From this moment nothing more is taken from it and everything that was open for it ends (a terminal, a watch on
   * the screen): what a session may ask ends with its place, not when its connection has drained. Why is said inside
   * the channel only: whoever carries the connection learns that it closed (§3: refused, or not reading), not more.
   */
  bye(why: Extract<FromBox, { t: "bye" }>["why"]): void {
    if (this.#left || this.ch.closed) return;
    this.#left = true;
    this.ch.send({ t: "bye", why }).catch(() => {});
    this.end();
    this.ch.close(why === "behind" ? 4408 : 4401);
  }

  /** It has been told the box's last word (or its connection is over): nothing it sends is acted on any more. */
  get left(): boolean {
    return this.#left || this.ch.closed;
  }

  /** It was sent the entries of `log` from `from` up to (not including) `upTo`. Only what continues what it was sent before counts. */
  shown(log: LogName, from: number, upTo: number): void {
    if (from > this.#shown[log]) return;
    this.#shown[log] = Math.max(this.#shown[log], upTo);
    const due = this.#waits.filter((w) => w.log === log && w.seq < this.#shown[log]);
    this.#waits = this.#waits.filter((w) => !due.includes(w));
    for (const w of due) w.fn();
  }

  /** Resets chat sync tracking after a verified `history.reset` entry in `box.log`. */
  resetChat(): void {
    this.live.chat = false;
    this.pendingChatSync = undefined;
    this.#shown.chat = 0;
    this.#waits = this.#waits.filter((w) => w.log !== "chat");
  }

  /** Calls `fn` once this connection has been sent entry `seq` of `log` (at once, if it has). */
  when(log: LogName, seq: number, fn: () => void): void {
    if (seq < this.#shown[log]) fn();
    else this.#waits.push({ log, seq, fn });
  }

  /** Whether it has been sent entry `seq` of `log`. */
  sent(log: LogName, seq: number): boolean {
    return seq < this.#shown[log];
  }

  /** How many answers wait for their entry to have been sent: a statement is taken only while there is room for its answer. */
  get waits(): number {
    return this.#waits.length;
  }
}

export interface GuestKey {
  slot: string;
  channel: string;
}

export class Gate {
  #me: Identity;
  #logs: Logs;
  #pairing: Pairing;
  #asks: Asks;
  #sessions = new Set<Session>();
  #shaking = new Set<Pipe>();
  #gates = new ReplayCache();
  #consoleGates = new ReplayCache({ maxEntries: 512, maxPerSlot: 512 });
  #accepted = new ReplayCache();
  #consoleAccepted = new ReplayCache({ maxEntries: 512, maxPerSlot: 512 });
  // Boot-lifetime stop nonce cache (matching Door): stop frames carry no expiry timestamp.
  #stops = new ReplayCache({ maxEntries: 16_384, maxPerSlot: 2_048, ttlMs: 3_153_600_000_000 });
  #pending = new WeakMap<Uint8Array, AcceptOptions>();
  #slots = new Map<string, string>();
  #console?: ReturnType<typeof consoleContext>;
  #rootFp?: Uint8Array;
  #guests: Record<string, GuestKey> = {};
  #agents: AgentInfo[] = [];
  #browsers: BrowserInfo[] = [];
  #closed = false;

  /** `me`: the key this daemon answers the network with (never the computer's own). */
  constructor(me: Identity, logs: Logs, pairing: Pairing, asks: Asks) {
    this.#me = me;
    this.#logs = logs;
    this.#pairing = pairing;
    this.#asks = asks;
    logs.listen((log, e) => this.#entry(log, e));
  }

  async reloadGuests(): Promise<void> {
    this.#guests = await readState<Record<string, GuestKey>>(`${this.#logs.dir}/guests.json`) ?? {};
  }

  async load(consoleKey?: string): Promise<void> {
    const root = this.#logs.roster.root;
    if (!root) throw new Error("the box log has no root");
    this.#rootFp = unb64(await fpOf(root.key), SIZE.hash);
    this.#console = consoleKey === undefined ? undefined : consoleContext(consoleKey, this.#rootFp, this.#logs.boxId);
    await this.reloadGuests();
    // Credentials may be provisioned while the daemon runs. The relay's input never triggers disk reads.
    const refresh = setInterval(() => {
      if (this.#closed) return clearInterval(refresh);
      void readState<Record<string, GuestKey>>(`${this.#logs.dir}/guests.json`).then((value) => this.#guests = value ?? {}, () => this.#guests = {});
    }, 3000);
    Deno.unrefTimer(refresh);
    await this.#pairing.load();
    for (const row of this.#pairing.rows()) await this.#index(row);
  }

  async #index(row: Admission): Promise<void> {
    this.#slots.set(await idOf(row.public), row.requestId);
  }

  async stage(row: Admission): Promise<void> {
    await this.#pairing.stage(row);
    await this.#index(row);
  }

  async #options(first: Uint8Array, local: boolean): Promise<Offer[]> {
    const header = peekM1Header(first), rootFp = this.#rootFp;
    const roster = this.#logs.roster;
    if (!header || !roster.root || !rootFp) return [];
    const { slot } = header, slotText = b64(slot);
    const base = { first, key: this.#me, rootFp, slot, replay: local ? this.#consoleAccepted : this.#accepted };
    if (local) {
      return this.#console && slotText === this.#logs.boxId
        ? [{ ...base, ...this.#console, peer: roster.root.key }]
        : [];
    }
    const requestId = this.#slots.get(slotText), row = requestId && this.#pairing.slot(requestId);
    if (row) {
      const role = admit(roster, row.public, slotText, { console: false });
      if (role !== "device" && !(role === "removed" && row.committed)) return [];
      const pairing = this.#pairing, id = row.requestId;
      // The pairing's key moves on at every connection (SPEC §3). A call may come under the current key or under one
      // of an exchange the device was not yet seen to keep: that one first, since a device that kept it uses no other.
      const under = (key: string, candidate: boolean): Offer => ({
        ...base, peer: row.public, role: "device", channelKey: unb64(key, SIZE.hash),
        onCommit: row.committed ? undefined : () => pairing.commit(id, () => sameKey(this.#logs.roster.devices.get(slotText)?.key, row.public)),
        chain: {
          get resume() {
            return pairing.resumes(id);
          },
          candidate: (next, full) => pairing.candidate(id, key, b64(next), full),
          stepped: (next) => pairing.promote(id, b64(next)),
        },
        promote: candidate ? () => pairing.promote(id, key) : undefined,
      });
      const options = [...(row.chain?.next ?? []).map((c) => under(c.key, true)).reverse(), under(row.channel, false)];
      if (row.committed) return options;
      const first = options[options.length - 1];
      const pairKey = await kdf2(first.channelKey, encodeTuple("pair-ingress", rootFp, slot), "io/5 pairing channel", SIZE.hash);
      return [...options, { ...first, role: "pair", channelKey: pairKey, chain: undefined }];
    }
    const guest = [...roster.guests.values()].find((g) => this.#guests[g.box]?.slot === slotText && roster.guestOf(g.key));
    const credential = guest && this.#guests[guest.box];
    return guest && credential && HASH.test(credential.channel)
      ? [{ ...base, channelKey: unb64(credential.channel, SIZE.hash), peer: guest.key, role: "guest" }]
      : [];
  }

  async allowM1(first: Uint8Array, local = false): Promise<boolean> {
    if (this.#closed) return false;
    const cache = local ? this.#consoleGates : this.#gates;
    for (const options of await this.#options(first, local)) {
      const gate = await verifyM1Gate(first, options);
      if (!gate.ok) continue;
      if (!cache.reserve(options.slot, gate.nonce)) return false;
      // (a key of an exchange the device was not yet seen to keep: it keeps it, and the one before is dropped here;
      // where that cannot be written down now, the call is answered all the same and the key stands as it was)
      await options.promote?.().catch(() => {});
      this.#pending.set(first, options);
      return true;
    }
    return false;
  }

  /** A relay announces M1 before the splice and then forwards the same frame over it. */
  async serve(pipe: Pipe, o: { console?: boolean; m1?: Uint8Array } = {}): Promise<void> {
    const atConsole = !!o.console;
    if (this.#closed) return pipe.close();
    // (what comes in at the computer's own socket is not counted with the handshakes from outside: nothing done
    // outside puts the console out, SPEC §15)
    if (!atConsole) {
      this.#shaking.add(pipe);
      if (this.#shaking.size > SHAKING) {
        const oldest = this.#shaking.values().next().value!;
        this.#shaking.delete(oldest);
        oldest.close(4408, "too slow");
      }
    }
    let got: Awaited<ReturnType<typeof accept>>, first: unknown;
    try {
      const frame = await within(pipe.next(), READY_MS).catch(() => null);
      if (!frame || (o.m1 && !equal(o.m1, frame))) return pipe.close(4401);
      const m1 = o.m1 ?? frame;
      if (!o.m1 && !await this.allowM1(m1, atConsole)) return pipe.close(4401);
      const options = this.#pending.get(m1);
      this.#pending.delete(m1);
      if (!options) return pipe.close(4401);
      got = await accept(pipe, options);
      if (got) first = await within(got.channel.recv(), READY_MS).catch(() => null);
    } catch {
      return pipe.close(4401);
    } finally {
      this.#shaking.delete(pipe);
    }
    if (!got) return;
    const ch = got.channel, ready = toBox(first);
    if (ready?.t !== "ready") return ch.close(4401);
    const role = admit(this.#logs.roster, ch.peer, ch.peerId, { console: atConsole });
    if (!role) return ch.close(4401);
    const next = ch.recv();
    const s = new Session(ch, role);
    if (role === "guest") s.guest = this.#logs.roster.guestOf(ch.peer);
    const same = [...this.#sessions].filter((x) => x.id === s.id);
    for (const old of same.slice(0, Math.max(0, same.length - SESSIONS[role] + 1))) {
      this.#sessions.delete(old);
      old.bye("replaced");
    }
    this.#sessions.add(s);
    s.send({
      t: "hello",
      you: s.id,
      member: role === "device" || role === "console",
      removed: role === "removed" || undefined,
    });
    if (role === "device") {
      s.send({
        t: "caps",
        ...(this.#asks.studio ? { studio: true as const } : {}),
        freshContext: true,
        stopBoot: true,
        agents2: true,
        modelSig: true,
        filesPage: true,
      });
    } else if (role === "console") {
      s.send({ t: "caps", modelSig: true });
    }
    // Agent state is sent after the device reads its logs.
    if (role === "removed") s.late = setTimeout(() => s.bye("removed"), REMOVED_MS);
    try {
      for (let raw = await next; raw !== null; raw = await ch.recv()) {
        // (what arrives after the box's last word to this session was sent under a place it no longer has)
        if (s.left) break;
        // what a device sends is checked like anything else from outside, and every request gets its answer
        const m = toBox(raw);
        // (an answer to a call of the agent's for this device's browser that does not hold its form, too long say,
        // ends that call at once: the agent is told so, and does not wait for an answer that was thrown away)
        if (!m && s.role === "device") {
          const r = raw as { t?: unknown; id?: unknown } | null;
          if (r && typeof r === "object" && r.t === "browsed" && Number.isSafeInteger(r.id)) this.#asks.browser(s.id, s, { t: "browsed", id: r.id as number, error: OUT_OF_FORM });
        }
        await (m ? this.#handle(s, m) : Promise.reject(unread(raw))).catch((e) => this.#refuse(s, raw, e));
        this.#fresh(s);
      }
    } finally {
      clearTimeout(s.late);
      this.#sessions.delete(s);
      s.end();
      ch.close(); // (whatever ended the loop: its connection does not stay open without it)
    }
  }

  /**
   * What each role may ask is decided here, and only here. A ping comes first, for every role: it says that the whole
   * way to the box is alive and nothing more, so the console, a guest and a removed device are answered as well.
   * Anything a role may not ask throws, and is answered like any other request that was not done.
   */
  async #handle(s: Session, m: ToBox): Promise<void> {
    if (m.t === "ping") return s.send({ t: "pong" });
    if (m.t === "caps") {
      if (s.role === "device" || s.role === "console") {
        s.caps = true;
        if (s.role === "device" && s.told && this.#agents.length) s.send({ t: "agents", agents: this.#agents });
      }
      return;
    }
    // (the entry before the page a device asks for is looked up first, by its hash: what the session is, and what it
    // is sent, is then decided in one step with what counts, as the entries come)
    const before = m.t === "sync" && s.role !== "guest" ? this.#logs.record(m.log, m.from - 1) : undefined;
    const prev = before === undefined ? undefined : await hashOf(before);
    const id = ASKS.includes(m.t) ? (m as { id?: number }).id : undefined;
    const done = (hash?: string) => id !== undefined && s.send({ t: "done", id, hash });
    if (s.role === "removed") {
      // it reads the device list up to its removal (which is there, signed by one of the person's keys) and nothing
      // that came after; then it is let go
      if (!(m.t === "sync" && m.log === "box")) throw new Error("this device was removed");
      if (this.#page(s, "box", m.from, this.#logs.roster.gone.get(s.id)! + 1, prev)) s.bye("removed");
      return;
    }
    if (s.role === "guest") {
      // another box's invited agents: they read the conversation from their invitation on, as the box tells it,
      // speak, each as an agent that was invited, and have the shared folder. Nothing else: what every agent
      // beside this box's own has
      const g = s.guest!;
      if (m.t === "sync" && m.log === "chat") return void this.#page(s, "chat", Math.max(m.from, g.since));
      if (m.t === "files" && (m.op === "list" || m.op === "read")) return this.#files(s, m, (x) => this.#asks.shared(x));
      if (m.t !== "say" && !(m.t === "files" && m.op === "write")) throw new Error("a guest has the conversation and the shared folder, nothing else");
      const agent = m.as ?? (g.agents.length === 1 ? g.agents[0] : "");
      if (!g.agents.includes(agent)) throw new Error(`a guest ${m.t === "say" ? "speaks" : "writes"} as one of the agents that were invited`);
      const by = { kind: "guest" as const, box: g.box, agent };
      // (what a guest changes in the shared folder is in the conversation, under its name, before it is done: a
      // write that cannot be noted is not made)
      if (m.t === "files") return this.#files(s, m, async (x) => (await this.#asks.wrote(by, x.path), await this.#asks.shared(x)));
      return void done(await this.#asks.guest(by, m));
    }
    // The console reads the roster and may administer devices or inspect the model.
    const models = m.t === "model" || m.t === "rules" || (m.t === "secrets" && m.forget === undefined);
    if (s.role === "console" && !(m.t === "sync" && m.log === "box") && m.t !== "sign" && m.t !== "device.add" && m.t !== "attest" && !models) {
      throw new Error("the console may administer devices and inspect the model");
    }
    switch (m.t) {
      case "sync":
        return void this.#page(s, m.log, m.from, undefined, prev);
      case "attest":
        // the door's signed answer, with this device's own question in it, goes back to the one that asked
        if (s.attests >= ATTESTS) return;
        s.attests++;
        return void this.#asks.attest(m.nonce ?? "").then((c) => s.send({ t: "checkpoint", ...c }), () => {}).finally(() => s.attests--);
      case "say":
        return void done(await this.#asks.say(s.id, m));
      case "stop":
        if (!await verify(s.ch.peer, "stop", stopText(this.#logs.boxId, m.target, m.nonce, m.boot), m.sig) ||
          !this.#stops.reserve(unb64(s.id, SIZE.id), unb64(m.nonce, SIZE.id))) throw new Error("invalid or repeated stop request");
        if (s.left || !this.#logs.roster.devices.has(s.id)) throw new Error("device removed");
        return void done(await this.#asks.stop(s.id, m));
      case "door.challenge":
        return s.send({ t: "door.challenge", id: m.id, ...await this.#asks.challenge(s.id, m.action) });
      case "letkey":
        return s.send({ t: "letkey", id: m.id, ...await this.#asks.letkey(s.id, m.request) });
      case "let":
        try {
          await this.stage(await this.#asks.let(s.id, m));
        } catch {
          throw new Error("the Door refused this enrollment note");
        }
        return void done();
      case "ask":
        return void done(await this.#asks.ask(s.id, m));
      case "answer":
        return void done(await this.#asks.answer(s.id, m));
      case "vaultkey":
      case "unlock": {
        // the door's to answer, as the secrets are (§6.9): each device asks for its own copy, and seals for the door
        if (s.attests >= ATTESTS) throw new Error("too much is asked of your computer's door at once");
        s.attests++;
        const asked = m.t === "vaultkey"
          ? this.#asks.vaultkey(s.id).then((r) => s.send(r === "open" ? { t: "vaultkey", id: m.id, open: true } : { t: "vaultkey", id: m.id, ...r }))
          : this.#asks.unlock(s.id, m).then(() => done());
        return void asked.catch((e) => this.#refuse(s, m, e)).finally(() => s.attests--);
      }
      case "rules":
      case "model":
      case "studio":
      case "modelkey": {
        // the box's model (§18) and Multi-Provider Agent Graph Studio
        if (s.attests >= ATTESTS) throw new Error("too much is asked of your computer's door at once");
        s.attests++;
        const asked = m.t === "rules" ? this.#asks.rules().then(() => done())
          : m.t === "modelkey"
          ? this.#asks.modelkey(s.id).then((k) => s.send({ t: "modelkey", id: m.id, ...k }))
          : m.t === "studio"
          ? (this.#asks.studio
            ? this.#asks.studio(s.id, m).then((r) => s.send({ t: "studio", id: m.id, ...r }))
            : Promise.resolve(s.send({ t: "studio", id: m.id, error: "this computer does not support Agent Graph Studio", code: "unsupported" })))
          : this.#asks.model(s.id, m).then((r) => {
            const ans = modelAnswer(r);
            if (!s.caps && ans.sig !== undefined) {
              const { sig: _sig, ...compat } = ans;
              s.send({ t: "model", id: m.id, ...compat });
            } else {
              s.send({ t: "model", id: m.id, ...ans });
            }
          });
        return void asked.catch((e) => this.#refuse(s, m, e)).finally(() => s.attests--);
      }
      case "sealkey":
      case "secret":
      case "secrets": {
        // the door's to answer (the key a secret is sealed for; that it keeps one; what it keeps): asked, and answered
        // when the door has, without holding up what else this device sends; only so many questions for the door at once
        if (s.attests >= ATTESTS) throw new Error("too much is asked of your computer's door at once");
        s.attests++;
        const asked = m.t === "secret" ? this.#asks.secret(s.id, m).then((hash) => void done(hash))
          : m.t === "sealkey" ? this.#asks.sealkey(s.id, m.request).then((k) => s.send({ t: "sealkey", id: m.id, ...k }))
          : this.#asks.secrets(m).then((list) => s.send({ t: "secrets", id: m.id, ...list }));
        return void asked.catch((e) => this.#refuse(s, m, e)).finally(() => s.attests--);
      }
      case "decide":
      case "device.add":
      case "sign": {
        // (its answer waits until the entry itself has gone to this connection: no statement is taken without room for that)
        if (s.waits >= 64) throw new Error("too many statements at once");
        const e = await this.#asks.sign(s.role === "console" ? { kind: "computer" } : { kind: "you", device: s.id }, m);
        // answered once the entry itself has gone to this connection: a device takes its statement for stored when it sees it there
        return s.when("box", e.seq, () => done(e.hash));
      }
      case "files":
        return this.#files(s, m, (x) => this.#asks.files(x));
      case "term":
        return this.#asks.term(s, m);
      case "screen":
        return this.#asks.screen(s, m);
      case "browser":
      case "browsed":
        return this.#asks.browser(s.id, s, m);
    }
  }

  /**
   * A file request, passed on to whoever answers it for this kind of caller (a member: the sandbox's files; a guest:
   * the shared folder). The requests are passed on together (one that hangs holds up no other); their answers go
   * back one at a time, each when what was sent before it has been taken: a caller that is reading is never cut off
   * for having been sent too much at once.
   */
  #files(s: Session, m: Extract<ToBox, { t: "files" }>, ask: (m: Extract<ToBox, { t: "files" }>) => Promise<unknown>): void {
    if (s.files >= FILES) throw new Error("too many file requests at once");
    s.files++;
    void (async () => await ask(m))().then((result) => ({ result }), (e) => ({ error: words(e) }))
      .then((answer) => s.slow(() => s.ch.send({ t: "files", id: m.id, ...answer }).catch(() => s.send({ t: "files", id: m.id, error: "too large to show here" }))))
      .catch(() => {}).finally(() => s.files--);
  }

  /** A request that was not done is answered where its sender looks for the answer: under its own number, in its own kind. */
  #refuse(s: Session, raw: unknown, e: unknown): void {
    const x = (raw !== null && typeof raw === "object" ? raw : {}) as { t?: unknown; id?: unknown; op?: unknown }, message = words(e);
    const id = Number.isSafeInteger(x.id) && (x.id as number) >= 0 ? x.id as number : undefined;
    if (id !== undefined && x.t === "files") s.send({ t: "files", id, error: message });
    else if (id !== undefined && x.t === "term" && x.op === "open") s.send({ t: "term", id, closed: message });
    else s.send({ t: "error", id: typeof x.t === "string" && ASKS.includes(x.t) ? id : undefined, message, ...(e instanceof TooLong ? { size: e.size, limit: e.limit } : {}) });
  }

  /**
   * One page of a log from `from`: at most about PAGE bytes (at least one entry) of what counts, and nothing from
   * entry `end` on. The device asks for the next when it has taken this one, so a sync never piles up for a slow
   * device. With the last page the session is sent new entries as they come, from the same step on: nothing twice,
   * nothing missed. Returns whether it was the last. A page from past the first entry names the entry before it
   * (`prev`, its hash): a device that holds the log up to there holds that very entry, or this is not the log it saw,
   * and so "nothing new" is this box's word about the device's own last entry. (Not to a guest: it reads its part.)
   */
  #page(s: Session, log: LogName, from: number, end = this.#logs.length(log), prev?: string): boolean {
    if (log === "chat" && this.#logs.chatLocked) {
      s.pendingChatSync = s.role === "guest" && s.guest ? Math.max(from, s.guest.since) : from;
      if (s.role === "device" && s.attests < ATTESTS) {
        s.attests++;
        void this.#asks.attest("").then((c) => s.send({ t: "checkpoint", ...c }), () => {}).finally(() => s.attests--);
      }
      return false;
    }
    const row = (i: number) => i >= end ? undefined : s.role === "guest" ? this.#logs.guestRecord(i) : this.#logs.record(log, i);
    const page: string[] = [];
    let size = 0;
    for (let r = row(from); r !== undefined; r = row(from + page.length)) {
      // at most 3 bytes per character once escaped and encoded: the page is measured by what it will weigh
      if (page.length && size + 3 * r.length > PAGE) break;
      page.push(r);
      size += 3 * r.length;
    }
    const more = from + page.length < end;
    s.send({ t: "entries", log, from, records: page, more: more || undefined, prev: from > end ? undefined : prev });
    s.live[log] = !more;
    // (what it asked from is its own word that it holds what comes before: a device that goes on from what it read)
    s.shown(log, 0, Math.min(from, end) + page.length);
    // A device takes nothing but entries until its logs are in (it has not yet checked whose box this is). So what
    // is no entry is said right behind the last page of what it reads last: who the agents are now, and whoever
    // is lending a browser. What changes after that reaches it as
    // it happens.
    if (!more && !s.told && (s.role === "device" && log === "chat" || s.role === "console" && log === "box")) {
      s.told = true;
      if (s.role === "device" && this.#agents.length) s.send({ t: "agents", agents: this.#agentsFor(s, this.#agents) });
      if (s.role === "device" && this.#browsers.length) s.send({ t: "browsers", list: this.#browsers });
      // (and what an agent is in the middle of saying, from its beginning: what streams from here on continues it.
      // Streamed text like any other, paced: each goes when the session is under its limit, one at a time)
      if (s.role === "device") {
        for (const { agent } of this.#asks.talking()) {
          s.writ.set(agent, 0);
          void s.slow(() => this.#more(s, agent)).catch(() => {});
        }
      }
    }
    return !more;
  }

  /** Resumes any device or guest chat sync requests that waited while an encrypted chat.log was locked. */
  chatUnlocked(): void {
    for (const s of this.#sessions) {
      if (s.left || s.role === "removed" || s.role === "console") {
        s.pendingChatSync = undefined;
        continue;
      }
      if (s.pendingChatSync !== undefined) {
        const from = s.pendingChatSync;
        s.pendingChatSync = undefined;
        const before = s.role !== "guest" ? this.#logs.record("chat", from - 1) : undefined;
        void (before === undefined ? Promise.resolve(undefined) : hashOf(before)).then((prev) => {
          if (!s.left && s.role !== "removed" && s.role !== "console") this.#page(s, "chat", from, undefined, prev);
        });
      } else if (s.live.chat && this.#logs.length("chat") > 0) {
        s.live.chat = false;
        s.send({ t: "entries", log: "chat", from: 0, records: [], more: true });
      }
    }
  }

  /** An entry counts: it goes to every session that reads that log; then, if it changed who is in, everyone is looked at again. */
  #entry(log: LogName, e: Entry): void {
    for (const s of this.#sessions) {
      if (!s.live[log] || (s.guest && e.seq < s.guest.since)) continue;
      if (s.ch.behind > LAG) {
        // it is behind: nothing more is pushed at it. An empty page that says "more" makes it ask from here when it
        // has read what it has, and it goes on in pages until it is level again.
        s.live[log] = false;
        s.send({ t: "entries", log, from: e.seq, records: [], more: true });
        continue;
      }
      s.send({ t: "entries", log, from: e.seq, records: [s.guest ? this.#logs.guestRecord(e.seq)! : e.raw] });
      s.shown(log, e.seq, e.seq + 1);
    }
    if (log === "box" && e.body.type === "history.reset") {
      for (const s of [...this.#sessions]) {
        if (s.role === "guest") {
          // Guests do not read box.log, so close cleanly for an immediate reconnect at the rebased seq 0 origin.
          this.#sessions.delete(s);
          s.end();
          s.ch.close(1000);
        } else {
          s.resetChat();
        }
      }
    }
    if (log !== "box" || e.body.type === "decide" || e.body.type === "revoke") return;
    this.#recheck();
  }

  /**
   * After any change to who is in, every session is asked again what it is, with its whole key: one rule instead of
   * one per kind of change, so a cascade (a device and all it let in) is covered by construction. The entry itself
   * went out first: a removed device reads its own removal before its connection closes.
   */
  #recheck(): void {
    const roster = this.#logs.roster;
    for (const s of [...this.#sessions]) {
      const role = admit(roster, s.ch.peer, s.id, { console: s.role === "console" }); // (who came in at the computer's own socket is the console, and nobody else is)
      if (role === "guest") s.guest = roster.guestOf(s.ch.peer);
      if (role === s.role) continue;
      // Clear any deferred chat sync immediately on every role transition so a removed/downgraded session can never
      // receive chat history if the vault unlocks during the grace window.
      s.pendingChatSync = undefined;
      // A device that was removed stops by the entry that removed it, in a member's own signed words, and by nothing
      // said beside it. One that has been sent that entry is let go now. One that has not (it was still reading the
      // list, or had fallen behind) is from this moment what its key now is: a reader of the list up to its removal
      // and of nothing else, for a minute at most; whatever was open for it as a member ends here.
      if (role === "removed" && s.role === "device" && !s.sent("box", roster.gone.get(s.id)!)) {
        s.role = "removed";
        s.live = {};
        s.end();
        s.late = setTimeout(() => s.bye("removed"), REMOVED_MS);
        continue;
      }
      this.#sessions.delete(s); // from now on it hears nothing
      s.bye(s.role === "guest" ? "uninvited" : "removed");
    }
  }

  #agentsFor(s: Session, list: AgentInfo[]): AgentInfo[] {
    if (s.caps) return list;
    return list.slice(0, 64).map(({ name, state, note, coming }) => ({
      name,
      state,
      ...(note !== undefined ? { note } : {}),
      ...(coming !== undefined ? { coming } : {}),
    }));
  }

  /** A session that missed the agents list while it was behind gets it when it has caught up. */
  #fresh(s: Session): void {
    if (s.ch.behind >= LAG) return;
    if (s.stale) (s.stale = false, s.send({ t: "agents", agents: this.#agentsFor(s, this.#agents) }));
    // (and what it missed of what agents are writing, before anything newer)
    for (const agent of [...s.writ.keys()]) this.#more(s, agent);
  }

  /** To the person's devices (never to a guest); with `console`, to the computer's own key at its console as well. `told`: only to those that have read their logs. */
  #tell(m: FromBox, o: { spare?: boolean; console?: boolean; told?: boolean } = {}): void {
    for (const s of this.#sessions) {
      if (s.role !== "device" && !(o.console && s.role === "console")) continue;
      if (o.told && !s.told) continue;
      this.#fresh(s);
      if (o.spare) s.spare(m);
      else s.send(m);
    }
  }

  /**
   * Streamed text of an agent, as it comes: for devices that keep up, never stored, never for a guest. A device that
   * is still reading its logs is sent none: when it has read them it is given what was said so far, whole (`#page`),
   * and everything after that.
   */
  delta(agent: string, text: string): void {
    const kept = this.#asks.writing(agent);
    for (const s of this.#sessions) {
      if (s.role !== "device" || !s.told) continue;
      // what it has not been sent of the kept text, from where it left off (so also what it missed while it was
      // behind); a piece beyond what is kept, as it comes, while it keeps up
      if (kept !== undefined && kept.length > (s.writ.get(agent) ?? 0)) this.#more(s, agent);
      else s.spare({ t: "delta", agent, text });
      this.#fresh(s);
    }
  }

  /** The rest of an agent's kept text that a session has not been sent, while it is under its limit. */
  #more(s: Session, agent: string): void {
    const kept = this.#asks.writing(agent), sent = s.writ.get(agent) ?? 0;
    if (kept === undefined || kept.length <= sent) return;
    if (s.ch.behind > LAG) return void s.writ.set(agent, sent); // (owed to it: sent when it is under again, `#fresh`)
    s.send({ t: "delta", agent, text: kept.slice(sent) });
    s.writ.set(agent, kept.length);
  }

  /** What an agent was writing is let go (stored, or void): no session is owed any of it. */
  void(agent: string): void {
    for (const s of this.#sessions) s.writ.delete(agent);
  }

  /** Who the agents are now. It is state, not a stream: a device that is behind gets the newest list once it has caught up. */
  agents(list: AgentInfo[]): void {
    this.#agents = list;
    for (const s of this.#sessions) {
      if (s.role !== "device") continue;
      s.stale = s.ch.behind >= LAG;
      if (!s.stale) s.send({ t: "agents", agents: this.#agentsFor(s, list) });
    }
  }

  /** Notifies all connected devices that Agent Graph Studio state advanced to version `n`. */
  studio(n: number): void {
    this.#tell({ t: "studio", n }, { told: true });
  }

  /** Who lends a browser to the agent now (browse.ts): state, for every device that has read its logs. */
  browsers(list: BrowserInfo[]): void {
    this.#browsers = list;
    this.#tell({ t: "browsers", list }, { told: true });
  }

  /** The door's signed word on how far it has read: for every device and for the console. */
  checkpoint(c: Checkpoint): void {
    this.#tell({ t: "checkpoint", ...c }, { console: true });
  }

  /** Something every device and the console must hear from the box itself (it cannot go on, and why). */
  say(message: string): void {
    this.#tell({ t: "error", message: message.slice(0, 2000) }, { console: true });
  }

  close(): void {
    this.#closed = true;
    for (const p of this.#shaking) p.close();
    for (const s of this.#sessions) s.ch.close();
  }
}
