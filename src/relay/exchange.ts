// The exchange: what a relay does for its boxes, the same code wherever it runs (relay.ts under Deno; one object for
// each box in deploy/relay-cf/worker.ts). A box keeps a control socket open after proving its key. A caller dials;
// once the caller's first message is in, the box is told, and opens a socket of its own for that one dial; the two
// are spliced, and from then on the exchange moves messages it cannot read and tells each end how the other closed.
// The runtime keeps the notes and their larger values across hibernation.
import { b64, hash2, random, utf8 } from "../core/bytes.ts";
import { type BoxPublic, checkBox, idOf, SIG, verify } from "../core/keys.ts";
import { acceptText, passable, relayText } from "./proof.ts";

/** How long a box has to prove its key, a caller to say its first message, and a box to take a dial it was told of (tests lower them). */
export const WAITS = { proof: 10_000, first: 10_000, accept: 15_000 };
const MAX_EARLY = 16 << 10;
const MAX_NOISE = 65_535;
const MAX_PROOF = 36_000;
const MAX_ACCEPT = 8_192;
// Bytes waiting for one end of a dial before the dial is ended. More than either end ever lets itself fall behind
// (channel.ts, MAX_BEHIND): the ends measure that themselves and act first; this is for an end that does not.
const MAX_WAITING = 20 << 20;

export type Data = string | ArrayBuffer;
const size = (d: Data) => typeof d === "string" ? d.length * 3 : d.byteLength;

/**
 * What is noted on a socket: a control socket (`pub` once its box has proven its key), a caller's, or a box's for one
 * dial; or that the exchange has ended it (`over`). A socket that was closed stays where the runtime keeps it, and
 * may still be heard from, until its close is through, which is the other end's to decide: from the moment it is
 * ended its note says that it is nobody's registration and nobody's dial, whatever is still being checked for it.
 */
export type Note =
  | { kind: "box"; id: string; host: string; challenge: string; pub?: BoxPublic; pubDigest?: string }
  | { kind: "dial"; id: string; session: string; early?: ArrayBuffer; taken?: boolean }
  | { kind: "accepting"; id: string; host: string; session: string; token: string; until: number; checking?: boolean }
  | { kind: "acc"; session: string }
  | { kind: "over" };

/** A socket, as far as the exchange uses one. */
export interface Sock {
  send(data: Data): void;
  close(code?: number, reason?: string): void;
}

/** Where a runtime keeps the sockets that are open: each under one tag, with a note. */
export interface Sockets<S> {
  add(s: S, tag: string, note: Note): void;
  list(tag: string): S[];
  note(s: S): Note | undefined;
  keep(s: S, note: Note): void;
  /** Bytes sent to a socket that it has not taken yet, where the runtime can tell. */
  behind?(s: S): number;
}

// (a socket that is gone already is no reason to stop)
function send(s: Sock, data: Data): void {
  try {
    s.send(data);
  } catch { /* gone */ }
}
function close(s: Sock, code: number, reason = ""): void {
  try {
    s.close(code, reason);
  } catch { /* gone */ }
}

/**
 * A box's proof, checked whole before any of it is used: a small message of exactly two fields, the box's public
 * record sound and of this id (the computer's own key hashes to it and vouches for the daemon's), and this relay's
 * name and challenge signed by the daemon's key.
 */
async function proof(id: string, host: string, challenge: string, data: Data): Promise<BoxPublic | undefined> {
  try {
    if (typeof data !== "string" || data.length > MAX_PROOF) return undefined;
    const m = JSON.parse(data);
    if (!m || typeof m !== "object" || Array.isArray(m) || Object.keys(m).join() !== "box,sig") return undefined;
    if (typeof m.sig !== "string" || !SIG.test(m.sig) || !await checkBox(m.box) || await idOf(m.box.root) !== id) return undefined;
    return await verify(m.box.key, "relay", relayText(host, challenge), m.sig) ? m.box : undefined;
  } catch {
    return undefined;
  }
}

export class Exchange<S extends Sock> {
  #proving = new WeakSet<S>();
  #late = new Map<string, ReturnType<typeof setTimeout>>(); // the deadlines that run, by challenge or dial

  constructor(readonly io: Sockets<S>) {}

  #wait(whose: string, ms: number, late: () => void): void {
    this.#settle(whose);
    this.#late.set(whose, setTimeout(() => (this.#late.delete(whose), late()), ms));
  }

  #settle(whose: string): void {
    clearTimeout(this.#late.get(whose));
    this.#late.delete(whose);
  }

  /** Lets go of the deadlines that run (a relay that is closing). */
  stop(): void {
    for (const whose of [...this.#late.keys()]) this.#settle(whose);
  }

  /** Ends a socket: over at once, by its note, and closed when the close is through (a socket that is gone already is no reason to stop). */
  #over(s: S, code: number, reason = ""): void {
    try {
      const n = this.io.note(s);
      if (n?.kind === "box") this.#settle(n.challenge);
      if (n?.kind === "accepting") this.#settle(n.token);
      this.io.keep(s, { kind: "over" });
    } catch { /* gone */ }
    close(s, code, reason);
  }

  /** A box's control socket and public record, once it has proven its key. */
  box(id: string): { s: S; pub: BoxPublic } | undefined {
    for (const s of this.io.list(`box:${id}`)) {
      const n = this.io.note(s);
      if (n?.kind === "box" && n.pub) return { s, pub: n.pub };
    }
    return undefined;
  }

  /**
   * A box's public record, for whoever asks. A new device checks it against the id in its pairing link by itself
   * (the computer's own key hashes to that id, and vouches for the key the daemon answers with), so any page may
   * read it: an app can pair with a box on another relay.
   */
  key(id: string): Response {
    const open = { "access-control-allow-origin": "*", "cache-control": "no-store" }, pub = this.box(id)?.pub;
    return pub ? Response.json(pub, { headers: open }) : new Response("no such box online", { status: 404, headers: open });
  }

  /** A socket that says it is box `id`'s: it is, once it has signed this relay's name (`host`) and a fresh challenge. */
  listen(s: S, id: string, host: string): void {
    const challenge = b64(random(32));
    this.io.add(s, `box:${id}`, { kind: "box", id, host, challenge });
    send(s, JSON.stringify({ challenge }));
    // in force until the proof has been verified, whatever is said meanwhile; when it is up the registration is over, whatever is being checked for it
    this.#wait(challenge, WAITS.proof, () => this.#over(s, 4408, "too slow"));
  }

  /**
   * A caller's socket for box `id`. Its box is told only once the caller's first message is in: a dial that says
   * nothing costs the box nothing, and is closed.
   */
  dial(s: S, id: string): void {
    const session = b64(random(32));
    this.io.add(s, `dial:${session}`, { kind: "dial", id, session });
    this.#wait(session, WAITS.first, () => this.#end(session, 4408, "too slow"));
  }

  /** The dial of that name, while it waits for box `id` to take it: its first message is in, and no box has it yet. */
  #waiting(id: string, session: string): { s: S; early: ArrayBuffer } | undefined {
    const s = this.io.list(`dial:${session}`)[0], n = s && this.io.note(s);
    return n?.kind === "dial" && n.id === id && n.early !== undefined ? { s, early: n.early } : undefined;
  }

  /** An accept socket joins the dial only after its first frame proves it belongs to the box. */
  accept(s: S, id: string, host: string, session: string): void {
    const token = b64(random(32));
    this.io.add(s, `acc:${session}`, { kind: "accepting", id, host, session, token, until: Date.now() + WAITS.accept });
    if (!this.#waiting(id, session)) return this.#over(s, 4404, "no such dial");
    this.#wait(token, WAITS.accept, () => this.#over(s, 4408, "too slow"));
  }

  async #accept(s: S, n: Extract<Note, { kind: "accepting" }>, data: Data): Promise<void> {
    if (Date.now() >= n.until) return this.#over(s, 4408, "too slow");
    const sig = typeof data === "string" && data.length <= MAX_ACCEPT ? /^\{"sig":"([A-Za-z0-9_-]+)"\}$/.exec(data)?.[1] : undefined;
    const box = this.box(n.id);
    if (n.checking || !sig || !SIG.test(sig) || data !== JSON.stringify({ sig }) || !box) return this.#over(s, 4403, "bad accept signature");
    this.io.keep(s, { ...n, checking: true });
    const ok = await verify(box.pub.key, "relay accept", acceptText(n.host, n.id, n.session), sig);
    if (this.io.note(s)?.kind !== "accepting") return;
    if (Date.now() >= n.until) return this.#over(s, 4408, "too slow");
    const dial = this.#waiting(n.id, n.session);
    if (!dial) return this.#over(s, 4404, "no such dial");
    if (!ok || this.box(n.id)?.s !== box.s) return this.#over(s, 4403, "bad accept signature");
    this.#settle(n.token);
    this.#settle(n.session);
    this.io.keep(s, { kind: "acc", session: n.session });
    this.io.keep(dial.s, { kind: "dial", id: n.id, session: n.session, taken: true });
    for (const other of this.io.list(`acc:${n.session}`)) {
      if (this.io.note(other)?.kind === "accepting") this.#over(other, 4404, "no such dial");
    }
    send(s, dial.early);
  }

  /** A message from any of the sockets. Whatever fails over it ends that socket, and nothing else. */
  async message(s: S, data: Data): Promise<void> {
    try {
      await this.#message(s, data);
    } catch {
      this.closed(s, 4500, "the relay failed");
    }
  }

  // (nothing is awaited on a dial's way through: what one end says reaches the other in the order it was said)
  #message(s: S, data: Data): void | Promise<void> {
    const n = this.io.note(s);
    if (!n || n.kind === "over") return; // (what a socket says after it was ended is not heard)
    if (n.kind === "accepting") return this.#accept(s, n, data);
    if (data === "ping") return send(s, "pong");
    if (n.kind === "box") return this.#prove(s, n, data);
    if (size(data) > MAX_NOISE) return this.#end(n.session, 4413, "too large");
    if (n.kind === "dial" && !n.taken) return this.#first(s, n, data);
    const peer = n.kind === "dial"
      ? this.io.list(`acc:${n.session}`).find((o) => this.io.note(o)?.kind === "acc")
      : this.io.list(`dial:${n.session}`)[0];
    if (!peer) return this.#end(n.session, 1000);
    if ((this.io.behind?.(peer) ?? 0) > MAX_WAITING) return this.#end(n.session, 4408, "not reading");
    send(peer, data);
  }

  /** A caller's word before its box has answered: one message, and with it the box is told of the dial. */
  #first(s: S, n: Extract<Note, { kind: "dial" }>, data: Data): void {
    if (n.early !== undefined || size(data) > MAX_EARLY) return this.#end(n.session, 4413, "too much before the box answered");
    if (typeof data === "string") return this.#end(n.session, 4403, "expected a binary first message");
    if (data.byteLength === 0) return this.#end(n.session, 4403, "empty first message");
    const box = this.box(n.id);
    if (!box) return this.#end(n.session, 4404, "no such box online");
    this.io.keep(s, { ...n, early: data });
    send(box.s, JSON.stringify({ incoming: n.session, m1: b64(new Uint8Array(data)) }));
    this.#wait(n.session, WAITS.accept, () => this.#end(n.session, 4504, "the box did not answer"));
  }

  /** A control socket's one word: its box's proof. Said again, it is not heard (and the box is not put out by itself). */
  async #prove(s: S, n: Extract<Note, { kind: "box" }>, data: Data): Promise<void> {
    if (n.pub || this.#proving.has(s)) return;
    this.#proving.add(s);
    const pub = await proof(n.id, n.host, n.challenge, data);
    if (!pub) return this.#over(s, 4401, "not this box's key");
    const pubDigest = b64(await hash2(utf8.encode(JSON.stringify(pub))));
    // Asked again now that the answer is in: this very registration (its challenge names it) must still be one. If it
    // left meanwhile, or its time ran out, it is nobody's box and puts nobody out.
    const all = this.io.list(`box:${n.id}`).map((o) => [o, this.io.note(o)] as const);
    if (!all.some(([, m]) => m?.kind === "box" && m.challenge === n.challenge)) return;
    // the box restarted, or dialed again: the newer proof wins, and the older socket is the box's no more
    for (const [o, m] of all) if (m?.kind === "box" && m.pub) this.#over(o, 4409, "replaced");
    this.#settle(n.challenge);
    this.io.keep(s, { ...n, pub, pubDigest });
    send(s, JSON.stringify({ ready: true }));
  }

  /** A socket closed: what it waited for is over, and the other end of its dial is told how, in the first one's own words. */
  closed(s: S, code: number, reason: string): void {
    const n = this.io.note(s), how = passable(code, reason);
    if (n?.kind === "box" || n?.kind === "accepting") this.#over(s, ...how);
    else if (n && n.kind !== "over") this.#end(n.session, ...how);
    close(s, ...how); // (Cloudflare leaves the answer to a close to the worker; elsewhere this does nothing)
  }

  /** Ends a dial for both its ends, at once: no deadline runs for it, nobody can take it, and nothing more crosses it. */
  #end(session: string, code: number, reason = ""): void {
    this.#settle(session);
    for (const s of this.io.list(`dial:${session}`)) this.#over(s, code, reason);
    for (const s of this.io.list(`acc:${session}`)) {
      const n = this.io.note(s);
      if (n?.kind === "acc") this.#over(s, code, reason);
      if (n?.kind === "accepting") this.#over(s, code === 4504 ? 4408 : 4404, code === 4504 ? "too slow" : "no such dial");
    }
  }
}
