// Revision 6 handshake and padded JSON transport over an ordered byte pipe.
import { b64, equal, gather, unb64, UNSEEN, unutf8, utf8 } from "./bytes.ts";
import { deepRole, InitiatorHandshake, ReplayCache, ResponderHandshake, type Role, type TransportCipher, verifyM1Gate } from "./handshake.ts";
import { ID, type Identity, type Public, publicBytes } from "./keys.ts";
import { id, SIZE } from "./suite.ts";
import { dial, type Socket } from "./ws.ts";

export { ReplayCache };
export type { Role };

/** An ordered, message-preserving byte pipe. `next` resolves null once the pipe is closed. */
export interface Pipe {
  send(data: Uint8Array): void;
  next(): Promise<Uint8Array | null>;
  close(code?: number, reason?: string): void;
  buffered?(): number; // bytes sent but not yet taken by the other side
  ended?(): { code: number; reason: string } | undefined; // how the other side closed it, where the pipe can tell
}

/**
 * The channel's revision: the first byte of the caller's first message, and part of what both ends mix in before
 * anything else. A box speaks one revision, its own: one that does not speak the caller's says so (it closes with
 * 4426 and the revision it does speak) instead of failing in a way that looks like a wrong key.
 */
export const REVISION = 6;
/** The close code for "not that revision"; its reason is `io channel ` and the revision spoken. */
export const WRONG_REVISION = 4426;
/** The close code for "too large": before a box has answered, it is its relay's word on the caller's first message (SPEC §8). */
const TOO_LARGE = 4413;
/** The close code for "not a resumed exchange now": the box wants a full one from this pairing (its first, or one is due). */
export const RESUME_REFUSED = 4427;
/** How long a caller waits for the box's half of the handshake, and a box for the caller's. */
const HANDSHAKE_MS = 15_000;
/** How long the box waits for a caller's first message. */
const FIRST_MS = 5_000;

/** The other side speaks another revision of the channel: one of the two needs a newer Io. */
export class RevisionError extends Error {
  constructor() {
    super(`channel: the box, or something on the way to it, says it speaks another version of Io's channel: one side needs a newer Io (this side: ${REVISION})`);
  }
}
/** The box would not resume: the caller's next call makes a full exchange. */
export class ResumeRefused extends Error {
  constructor() {
    super("channel: the box wants a full exchange from this pairing");
  }
}
/** The relay refused the first handshake frame because of its size. */
export class RelayError extends Error {
  constructor() {
    super("channel: the relay this box is reached through, or something on the way to it, says the call's first message is too large for it: that relay needs a newer Io");
  }
}
// A frame's plaintext is [flags][length u16][data][zeros], padded up to one of a few sizes so that lengths say little.
// flags: 0 = more of this message follows, 1 = its last frame, 2 = not a message at all but an acknowledgement: how
// many bytes of message frames (as they are before encryption, padding included) this side has taken so far, in all
// (8 bytes). Each side acknowledges as it reads, so the other knows how far behind its peer really is, across any
// number of relays in between, and in what it costs to hold: a small message counts for the frame it travels in.
// Ciphertext frames are at most 65,535 bytes including the two authentication tags.
const SIZES = [256, 1024, 4096, 16384, 65535 - SIZE.tags];
const FRAME = 16384 - 3;
/** The largest message (its JSON, in bytes) a side sends: one over it is refused where it is sent, and the channel stays. */
export const MAX_MESSAGE = 8 << 20;
const MAX_HELD = 16 << 20; // what a side holds of one message while it arrives, padding included: always enough for the above
/** A peer this far behind (bytes sent and not yet taken by it) is not reading: it is cut off rather than held in memory. */
export const MAX_BEHIND = 16 << 20;
/** A side says how much it has taken at the end of a message, once this much is unsaid. */
const ACK_EVERY = 16 << 10;
/** Both sides move each direction's key forward (transport rekey) after this many frames; tests lower it. */
export const tuning = { rekeyEvery: 10_000 };

/** The size a frame with this much data travels in: the smallest that holds it (this side sends at most FRAME of data in one). */
const frameSize = (data: number): number => SIZES.find((n) => n >= data + 3)!;

/**
 * A device's name as it is kept and shown, made from whatever was given: one line, nothing in it that cannot be
 * seen, at most 80 characters (never half of one), not blank. What comes out is a name the log's rules take (§5.2),
 * so a name nobody can read never keeps a device from being let in. Told fewer than 80 (`most`), it leaves room for
 * what is put after it.
 */
export function deviceLabel(name: unknown, most = 80): string {
  let out = "";
  for (const ch of String(name ?? "").replace(/[\n\t]+/g, " ").replace(UNSEEN_ALL, "")) {
    if (out.length + ch.length > most) break;
    out += ch;
  }
  return (out.isWellFormed() ? out.trim() : "") || "device";
}
const UNSEEN_ALL = new RegExp(UNSEEN.source, "gu");

export class Channel {
  readonly peer: Public;
  readonly peerId: string;
  readonly hash: Uint8Array; // the handshake hash: unique to this session, same on both sides
  readonly revision = REVISION;
  #pipe: Pipe;
  #tx: TransportCipher;
  #rx: TransportCipher;
  #sending: Promise<void> = Promise.resolve();
  #closed = false;
  #sent = 0;
  #received = 0;
  // (all five count message frames as they are before encryption, padding included)
  #queued = 0; // accepted by send() and not yet handed to the pipe
  #out = 0; // handed to the pipe
  #acked = 0; // ...of which the peer says it has taken this many
  #taken = 0; // taken from the peer
  #told = 0; // ...of which the peer has been told
  #end!: () => void;
  /** Settles when the channel has ended, whoever ended it. */
  readonly ended: Promise<void> = new Promise((r) => this.#end = r);

  constructor(pipe: Pipe, peer: Public, peerId: string, hash: Uint8Array, tx: TransportCipher, rx: TransportCipher) {
    this.#pipe = pipe;
    this.peer = peer;
    this.peerId = peerId;
    this.hash = hash;
    this.#tx = tx;
    this.#rx = rx;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Bytes on their way to the peer: queued here, or sent and not yet acknowledged by it. Measured end to end: a relay
   * that takes everything at once does not make a slow device look caught up.
   */
  get behind(): number {
    return this.#queued + this.#out - this.#acked;
  }

  async #frame(flags: number, data: Uint8Array): Promise<void> {
    const frame = new Uint8Array(frameSize(data.length));
    frame[0] = flags;
    new DataView(frame.buffer).setUint16(1, data.length);
    frame.set(data, 3);
    this.#pipe.send(await this.#tx.seal(frame));
    if (++this.#sent % tuning.rekeyEvery === 0) await this.#tx.rekey();
  }

  /** Sends one message. Calls are serialized so nonces and pipe order always agree. Fails once the channel is closed. */
  send(message: unknown): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("channel: closed"));
    const bytes = utf8.encode(JSON.stringify(message));
    // one thing too large is that thing's failure, not the connection's
    if (bytes.length > MAX_MESSAGE) return Promise.reject(new Error("channel: too large to send in one message"));
    // what it will be on the way: whole frames, and the last one in the smallest size that holds it
    const whole = Math.floor(Math.max(bytes.length - 1, 0) / FRAME), cost = whole * (FRAME + 3) + frameSize(bytes.length - whole * FRAME);
    if (this.behind + cost > MAX_BEHIND) {
      this.#abort(4408, "not reading");
      return Promise.reject(new Error("channel: the other side is not reading"));
    }
    this.#queued += cost;
    const job = this.#sending.then(async () => {
      if (this.#closed) throw new Error("channel: closed");
      try {
        for (let at = 0; at === 0 || at < bytes.length; at += FRAME) {
          const data = bytes.subarray(at, at + FRAME), size = frameSize(data.length);
          // counted as sent before it goes out (the peer's word that it took a frame never comes before the frame
          // is in the count), and frame by frame: what is on its way is never in neither count
          this.#queued -= size;
          this.#out += size;
          await this.#frame(at + FRAME >= bytes.length ? 1 : 0, data);
        }
      } catch (e) {
        // part of a message went out, or a key moved on: nothing more can be said on this channel
        this.#abort(4400, "send failed");
        throw e;
      }
    });
    this.#sending = job.catch(() => {});
    return job;
  }

  /** Tells the peer how much has been taken from it (see the frame format above). */
  #acknowledge(): void {
    const taken = this.#taken;
    this.#told = taken;
    this.#sending = this.#sending.then(async () => {
      if (this.#closed) return;
      const data = new Uint8Array(8);
      new DataView(data.buffer).setBigUint64(0, BigInt(taken));
      await this.#frame(2, data);
    }).catch(() => this.#abort(4400, "acknowledgement failed"));
  }

  /** The next message, or null once the channel is closed. Any tampering closes the channel. */
  async recv(): Promise<unknown | null> {
    const parts: Uint8Array[] = [];
    let size = 0, payload = 0;
    while (!this.#closed) {
      const ct = await this.#pipe.next();
      if (ct === null) break;
      let frame: Uint8Array;
      try {
        if (!SIZES.includes(ct.length - SIZE.tags)) throw new Error("channel: invalid frame size");
        frame = await this.#rx.open(ct);
        if (++this.#received % tuning.rekeyEvery === 0) await this.#rx.rekey();
      } catch {
        this.#abort(4400, "bad frame");
        break;
      }
      const view = new DataView(frame.buffer, frame.byteOffset), length = frame.length >= 3 ? view.getUint16(1) : -1;
      // a frame is one of the sizes, the smallest that holds its data, and zeros after it: one spelling here too
      if (length < 0 || frame.length !== SIZES.find((n) => n >= length + 3) || !frame.subarray(3 + length).every((b) => b === 0)) {
        this.#abort(4400, "bad frame");
        break;
      }
      if (frame[0] > 2) continue; // a kind of frame a later Io may send: counted (the keys move with it), otherwise nothing
      if (frame[0] === 2) { // the peer says how much it has taken: never less than before, never more than was sent
        const acked = length === 8 ? Number(view.getBigUint64(3)) : -1;
        if (acked < this.#acked || acked > this.#out) {
          this.#abort(4400, "bad frame");
          break;
        }
        this.#acked = acked;
        continue;
      }
      parts.push(frame.slice(3, 3 + length)); // a copy: a view would keep the whole padded frame alive
      size += frame.length; // count what is held, padding included
      this.#taken += frame.length;
      payload += length;
      if (size > MAX_HELD || payload > MAX_MESSAGE) {
        this.#abort(4413, "message too large");
        break;
      }
      if (frame[0] === 1) {
        if (this.#taken - this.#told >= ACK_EVERY) this.#acknowledge();
        let message: unknown;
        try {
          message = JSON.parse(unutf8.decode(gather(parts)));
        } catch {
          message = null;
        }
        // a message is an object: null would pass for "closed" to whoever reads, and nothing else is ever sent
        if (typeof message !== "object" || message === null || Array.isArray(message)) {
          this.#abort(4400, "not a message");
          break;
        }
        return message;
      }
    }
    this.#dispose();
    return null;
  }

  /** Closes after the messages already queued have been sent (a removed device still learns that it was removed). */
  close(code = 1000, reason = ""): void {
    this.#sending = this.#sending.then(() => {
      if (this.#closed) return;
      this.#abort(code, reason);
    });
  }

  #abort(code: number, reason: string): void {
    if (this.#closed) return;
    this.#dispose();
    this.#pipe.close(code, reason);
  }
  #dispose(): void {
    this.#closed = true;
    this.#tx.zero();
    this.#rx.zero();
    this.#end();
  }
}

export interface ChannelContext {
  channelKey: Uint8Array;
  rootFp: Uint8Array;
  slot: Uint8Array;
  role: Role;
}

export interface BoxAddress {
  id: string;
  key: Public;
}

/**
 * A device's pairing, on the device (SPEC §3): its key moves on at every connection. `channelKey` is the key as it is
 * kept now. `step` is given the next one once the box's last flight has checked out, and must have kept it, in place
 * of the one this call ran under, before it returns: only then does this end say hello, which tells the box to drop
 * the old key too. What it throws ends the call with nothing said (another tab of the same browser moved the pairing
 * on meanwhile: dial again with what is kept). `resume`: ask for the short exchange.
 */
export interface Chain {
  resume: boolean;
  step(next: Uint8Array): Promise<void>;
}

/** How far a pairing's key has moved on from its note's, as each end keeps it beside the key: `n` exchanges, the last full one at `full` (ms; 0: none yet). */
export interface ChainMark {
  n: number;
  full: number;
}
/** A device makes a full exchange once this long has passed since its last; every other connection resumes (SPEC §3). */
export const FULL_EVERY_MS = 7 * 24 * 3600_000;
/** A box lets a pairing resume for this long after its last full exchange: twice that, so it is the device that decides, and a slow clock on either end refuses nobody. */
export const RESUME_FOR_MS = 2 * FULL_EVERY_MS;
/** Whether a device's next exchange, for a pairing kept like this, is a resumed one. */
export const resumes = (mark: ChainMark | undefined, now = Date.now()): boolean =>
  !!mark && mark.n > 0 && mark.full > 0 && now >= mark.full && now - mark.full < FULL_EVERY_MS;
/** The mark after one more exchange, a full one or a resumed one. */
export const stepped = (mark: ChainMark | undefined, full: boolean, now = Date.now()): ChainMark => ({ n: (mark?.n ?? 0) + 1, full: full ? now : mark?.full ?? 0 });

/**
 * A device's pairing held in memory, for a program that lives no longer than it (a test, a demonstration). Whatever
 * outlives its program keeps the key where it keeps its identity, and changes it there (the app: link.ts; a terminal
 * device: main.ts).
 */
export class Held {
  constructor(public key: Uint8Array, public mark?: ChainMark) {}

  /** What a call as this device is given: the key as it stands, and what moves it on. `full`: not a resumed exchange, whatever the mark says. */
  dial(full = false): { channelKey: Uint8Array; chain: Chain } {
    const resume = !full && resumes(this.mark), began = this.key;
    return {
      channelKey: began,
      chain: {
        resume,
        step: (next) => {
          if (this.key !== began) return Promise.reject(new Error("channel: the pairing moved on meanwhile"));
          this.key = next.slice();
          this.mark = stepped(this.mark, !resume);
          return Promise.resolve();
        },
      },
    };
  }

  /** A call as this device, made by `open`. A box that wants a full exchange is given one: `open` runs once more, on a new connection. */
  async call<T>(open: (pairing: { channelKey: Uint8Array; chain: Chain }) => Promise<T>): Promise<T> {
    try {
      return await open(this.dial());
    } catch (e) {
      if (!(e instanceof ResumeRefused)) throw e;
      return await open(this.dial(true));
    }
  }
}

/**
 * A device's pairing, on the box. `resume`: whether the short exchange is allowed now. `candidate` is given the next
 * key once the caller has proved itself and before the last flight goes out, and must have kept it beside the current
 * one, for good, before it returns: where it cannot (what it throws), the caller is told and neither end moves on.
 * `stepped` is told when the caller's hello shows it holds that key: the current one is dropped. A caller that never
 * says hello leaves the candidate standing: its next call may come under either.
 */
export interface ChainKeeper {
  resume: boolean;
  candidate(next: Uint8Array, full: boolean): Promise<void>;
  stepped(next: Uint8Array): Promise<void>;
}

export interface ConnectOptions extends ChannelContext {
  me: Identity;
  box: BoxAddress;
  name: string;
  /**
   * How long the box has for the first frame of its answer (ms; the time a frame has, where not said). A box takes
   * a call it knows at once, and leaves one it does not know unanswered: a caller that may not be let in yet (a
   * newcomer) need not wait out the time a relay holds such a call.
   */
  patience?: number;
  /** A device's pairing (role "device") has one, and no other role does. */
  chain?: Chain;
}

export interface AcceptOptions extends ChannelContext {
  key: Identity;
  peer: Public;
  /** M1 when the caller has already read it to route by slot. */
  first?: Uint8Array;
  replay?: ReplayCache;
  onCommit?: () => Promise<void> | void;
  /** A device's pairing (role "device") has one, and no other role does. */
  chain?: ChainKeeper;
}

const replayCache = new ReplayCache();

function timed<T>(pending: Promise<T>, ms: number, pipe: Pipe): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("channel: handshake timed out"));
      pipe.close(4408, "too slow");
    }, ms);
  });
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
}

async function flight(pipe: Pipe, ms = HANDSHAKE_MS): Promise<Uint8Array> {
  const data = await timed(pipe.next(), ms, pipe);
  if (data !== null) return data;
  const code = pipe.ended?.()?.code;
  if (code === WRONG_REVISION) throw new RevisionError();
  if (code === RESUME_REFUSED) throw new ResumeRefused();
  if (code === TOO_LARGE) throw new RelayError();
  throw new Error("channel: connection ended during handshake");
}

/** Connect using the channel key and slot provisioned for this peer. */
export async function connect(pipe: Pipe, o: ConnectOptions): Promise<Channel> {
  let state: InitiatorHandshake | undefined, channel: Channel | undefined, next: Uint8Array | undefined;
  try {
    if (!ID.test(o.box.id) || !equal(unb64(o.box.id, SIZE.id), id(o.rootFp))) throw new Error("channel: wrong box fingerprint");
    // A device's pairing moves on or it is not a device's: one without a chain would be left behind by its box.
    if (deepRole(o.role) !== !!o.chain) throw new Error("channel: a device's pairing, and only a device's, has a chain");
    const peer = publicBytes(o.box.key);
    const started = await InitiatorHandshake.start({ ...o, me: o.me.party, peer, resume: o.chain?.resume === true });
    state = started.state;
    pipe.send(started.first);
    const reply: Uint8Array[] = [];
    for (let i = 0; i < state.replyFrames; i++) reply.push(await flight(pipe, i === 0 ? Math.min(o.patience ?? HANDSHAKE_MS, HANDSHAKE_MS) : HANDSHAKE_MS));
    for (const frame of await state.receive(reply)) pipe.send(frame);
    const result = await state.finish(await flight(pipe));
    next = result.next;
    const { tx, rx, hash, peerFp } = result;
    channel = new Channel(pipe, o.box.key, b64(id(peerFp)), hash, tx, rx);
    // kept before anything is said: this end's hello is the box's leave to drop the key this call ran under
    // (a box that could not keep the next key says so in its last flight: neither end moves on, and the call stands)
    if (result.kept) await o.chain?.step(next);
    await channel.send({ t: "hello", name: deviceLabel(o.name), pairing: o.role === "pair" });
    if (!hello(await timed(channel.recv(), HANDSHAKE_MS, pipe), o.role)) throw new Error("channel: invalid responder hello");
    return channel;
  } catch (error) {
    channel?.close(4400, "bad handshake");
    if (!channel) pipe.close(4400, "bad handshake");
    throw error;
  } finally {
    next?.fill(0);
    state?.abort();
  }
}

function hello(value: unknown, role: Role): value is { t: "hello"; name: string; pairing: boolean } {
  if (value === null || typeof value !== "object") return false;
  const h = value as Record<string, unknown>;
  return Object.keys(h).length === 3 && h.t === "hello" && typeof h.name === "string" &&
    h.name === deviceLabel(h.name) && h.pairing === (role === "pair");
}

/** The caller's slot identifies its provisioned public key. Commit runs after the caller is authenticated and before the last flight. */
export async function accept(
  pipe: Pipe,
  o: AcceptOptions,
): Promise<{ channel: Channel; name: string; pairing: boolean } | null> {
  let state: ResponderHandshake | undefined, channel: Channel | undefined, next: Uint8Array | undefined;
  try {
    const m1 = o.first?.slice() ?? await flight(pipe, FIRST_MS);
    if (m1[0] !== REVISION) {
      pipe.close(WRONG_REVISION, `io channel ${REVISION}`);
      return null;
    }
    if (deepRole(o.role) !== !!o.chain) throw new Error("channel: a device's pairing, and only a device's, has a chain");
    const nowMs = Date.now();
    const gate = await verifyM1Gate(m1, { ...o, nowMs });
    if (!gate.ok) throw new Error("channel: invalid M1 gate");
    if (gate.resume && o.chain?.resume !== true) {
      // (said only to a caller that holds the pairing's key: the gate has checked out)
      pipe.close(RESUME_REFUSED, "a full exchange");
      return null;
    }
    const replay = o.replay ?? replayCache;
    if (!replay.reserve(o.slot, gate.nonce, nowMs)) throw new Error("channel: replayed M1");
    const started = await ResponderHandshake.accept(m1, { ...o, replay: undefined, resume: o.chain?.resume === true, me: o.key.party, peer: publicBytes(o.peer), nowMs });
    state = started.state;
    for (const frame of started.reply) pipe.send(frame);
    const answer: Uint8Array[] = [];
    for (let i = 0; i < state.answerFrames; i++) answer.push(await flight(pipe));
    const chain = o.chain;
    const { last, result } = await state.finish(answer, {
      onCommit: async (candidate) => {
        await o.onCommit?.();
        return !!chain && await chain.candidate(candidate, !gate.resume).then(() => true, () => false);
      },
    });
    next = result.next;
    const { tx, rx, hash, peerFp } = result;
    channel = new Channel(pipe, o.peer, b64(id(peerFp)), hash, tx, rx);
    pipe.send(last);
    const received = await timed(channel.recv(), HANDSHAKE_MS, pipe);
    if (!hello(received, o.role)) throw new Error("channel: invalid initiator hello");
    // the caller says hello only once it has kept the next key: the one this call ran under is not needed again
    // (where that cannot be written down now, the next key stands beside it still, and the caller's next call says so again)
    if (result.kept) await chain!.stepped(next).catch(() => {});
    await channel.send({ t: "hello", name: "computer", pairing: received.pairing });
    return { channel, name: received.name, pairing: received.pairing };
  } catch {
    channel?.close(4401, "refused");
    if (!channel) pipe.close(4401, "refused");
    return null;
  } finally {
    next?.fill(0);
    state?.abort();
  }
}

/**
 * How often a socket says it is alive, and how long silence may last before it counts as gone. A connection through a
 * relay can die without anyone being told (a half-open TCP link, an edge that dropped it): without this, a box stays
 * unreachable while believing it is connected, and a device waits forever on a conversation that is not there.
 */
export const KEEPALIVE = { everyMs: 25_000, deadAfterMs: 70_000 };

/**
 * A WebSocket as a pipe of binary frames. Text "ping" is answered with "pong", and "pong" only counts as a
 * sign of life: the relay answers pings itself, so they never reach the other side. With `keepalive`, this side pings
 * and closes a link that has been silent too long, so whoever owns it can dial again.
 */
export function socketPipe(ws: Socket, o: { keepalive?: boolean } = {}): Pipe {
  ws.binaryType = "arraybuffer";
  const queue: Uint8Array[] = [];
  const waiting: ((v: Uint8Array | null) => void)[] = [];
  let closed = false, held = 0, heard = Date.now(), how: { code: number; reason: string } | undefined;
  const beat = o.keepalive
    ? setInterval(() => {
      if (Date.now() - heard > KEEPALIVE.deadAfterMs) {
        // a dead link does not answer a close either: whoever reads this pipe is told now, not when that answer comes
        try {
          ws.close(4408, "silent too long");
        } catch { /* closing already */ }
        return end();
      }
      if (ws.readyState === WebSocket.OPEN) ws.send("ping");
    }, KEEPALIVE.everyMs)
    : undefined;
  const end = () => {
    closed = true;
    clearInterval(beat);
    for (const w of waiting.splice(0)) w(null);
  };
  ws.onmessage = (ev) => {
    heard = Date.now();
    if (ev.data === "ping") return ws.readyState === WebSocket.OPEN && ws.send("pong");
    if (ev.data === "pong") return;
    if (!(ev.data instanceof ArrayBuffer)) return ws.close(4400, "binary only");
    if (ev.data.byteLength > 65535) return ws.close(4413, "frame too large");
    const data = new Uint8Array(ev.data);
    const w = waiting.shift();
    if (w) return w(data);
    queue.push(data);
    if ((held += data.length) > MAX_BEHIND) ws.close(4408, "sending faster than it is read");
  };
  ws.onclose = (ev) => {
    how ??= { code: ev.code, reason: String(ev.reason ?? "") };
    end();
  };
  ws.onerror = end;
  for (const ev of takeEarly(ws)) ws.onmessage(ev);
  if (ws.readyState > WebSocket.OPEN) end();
  return {
    send: (d) => ws.readyState === WebSocket.OPEN && ws.send(d as Uint8Array<ArrayBuffer>),
    buffered: () => ws.bufferedAmount,
    ended: () => how,
    next: () =>
      queue.length
        ? Promise.resolve((held -= queue[0].length, queue.shift()!))
        : closed
        ? Promise.resolve(null)
        : new Promise((r) => waiting.push(r)),
    close: (code = 1000, reason = "") => {
      try {
        ws.close(code, reason);
      } catch { /* already closed */ }
      end();
    },
  };
}

const early = new WeakMap<Socket, MessageEvent[]>();

/**
 * Opens a WebSocket (`dial`: Io's own client on Deno, the browser's in a browser). Messages that arrive before a handler
 * is attached are kept; `takeEarly` hands them over.
 */
export function openSocket(url: string, ms = 20_000): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const ws = dial(url);
    ws.binaryType = "arraybuffer";
    const kept: MessageEvent[] = [];
    early.set(ws, kept);
    const where = url.replace(/[?#].*$/, ""); // what follows may be a tag or a signature: not for an error message
    // an address that takes the connection and never answers is not waited on for ever
    const timer = setTimeout(() => {
      reject(new Error(`cannot reach ${where} (no answer)`));
      try {
        ws.close();
      } catch { /* never opened */ }
    }, ms);
    ws.onmessage = (ev) => kept.push(ev);
    ws.onopen = () => (clearTimeout(timer), resolve(ws));
    ws.onerror = () => (clearTimeout(timer), reject(new Error(`cannot reach ${where}`)));
  });
}

export function takeEarly(ws: Socket): MessageEvent[] {
  const kept = early.get(ws) ?? [];
  early.delete(ws);
  return kept;
}

/** Two connected in-memory pipes (tests, and a box talking to itself). */
export function pipePair(): [Pipe, Pipe] {
  const make = () => ({
    q: [] as Uint8Array[],
    w: [] as ((v: Uint8Array | null) => void)[],
    closed: false,
    bytes: 0,
    how: undefined as { code: number; reason: string } | undefined,
  });
  const a = make(), b = make();
  const end = (x: ReturnType<typeof make>) => {
    x.closed = true;
    for (const w of x.w.splice(0)) w(null);
  };
  const side = (me: typeof a, other: typeof a): Pipe => ({
    send: (d) => {
      if (other.closed || me.closed) return;
      const w = other.w.shift();
      if (w) w(d.slice());
      else other.q.push(d.slice()), other.bytes += d.length;
    },
    buffered: () => other.bytes,
    next: () =>
      me.q.length
        ? Promise.resolve((me.bytes -= me.q[0].length, me.q.shift()!))
        : me.closed
        ? Promise.resolve(null)
        : new Promise((r) => me.w.push(r)),
    close: (code = 1000, reason = "") => {
      if (!other.closed) other.how = { code, reason };
      end(me);
      end(other);
    },
    ended: () => me.how,
  });
  return [side(a, b), side(b, a)];
}
