// The one way the daemon talks to a program in the sandbox: a harness, the files service, the terminal, the screen.
// What is in there is not trusted, and may be slow, silent or hostile whenever it likes. So every call has a
// deadline, only so many are under way at once, nothing larger than a stated size is taken, and one abort ends all
// that an attachment has open. A socket is read one message at a time, and a message's size is looked at before a
// byte of it is taken: whoever sends faster than the box deals with it waits in its own buffers, not in the daemon's
// memory. Nothing here follows a redirect or looks anything up: an attachment speaks to the one address it was given.
// That address is a Unix socket the wall made for the program (a sandbox's network is its own: nothing of it is
// reached any other way), and the address the program has on its own loopback, which is said to it as its host.
import { request } from "node:http";
import { concat, gather, random, readCapped, unutf8, utf8 } from "../core/bytes.ts";

/** Calls under way at once to one program, and sockets open to it. One more is refused at once, in words. */
const CALLS = 16, SOCKETS = 64;
const CALL_TIMEOUT_MS = 30_000;
/**
 * What may wait to be written to a socket whose other side is not reading: each write as it goes out (its frame's
 * head with it), and `WAITS` more for what holds it in line. No write is free: an empty message is not, nor the
 * answer to a ping.
 */
const UNSENT = 1 << 20, WAITS = 512;
/**
 * Pieces one incoming message may come in: each is held by itself until the last. (Whoever sends a message whole
 * sends one; whoever cuts it up for the wire cuts it into thousands of bytes, not into single ones.)
 */
const FRAGMENTS = 4096;

/** A message larger than its reader takes: the socket it came on is ended. */
export class TooLarge extends Error {}

/**
 * Where a text is cut: at `at`, or one place before it when `at` lies between the two halves of one character. Half
 * a character has no bytes of its own: a text that ends on one is no text to the log's rules, and is refused whole.
 */
export function whole(text: string, at: number): number {
  return text.codePointAt(at - 1)! > 0xffff ? at - 1 : at;
}

/** What a sandbox program says is of any size: it is cut to what is taken, visibly, never dropped. */
export function clip(text: unknown, max: number): string {
  const t = String(text ?? "");
  return (t.length > max ? `${t.slice(0, whole(t, max - 40))}… [cut: too long]` : t).toWellFormed();
}

/** A sandbox program as a sentence names it (by the name the door knows it by). */
export function titled(name: string): string {
  return { files: "the files service", shared: "the shared folder's service", term: "the terminal service", screen: "the workspace's desktop", harness: "the agent", "visit-harness": "the visits agent" }[name] ?? name;
}

export class Attachment {
  readonly name: string;
  readonly url: string;
  #origin: string;
  /** The Unix socket that leads to the program (the wall's), if it is reached through one. */
  #path?: string;
  /** What the program printed after `token=`: it is asked for on every call, in the way that program wants it. */
  readonly token: string;
  #end = new AbortController();
  #calls = 0;
  #sockets = 0;

  /**
   * `url`: where the program is, as the door passed it on: `unix:<socket>?at=<address>:<port>&token=…`, the socket
   * the wall made for it and the address it listens on in its own network. (`http://<address>:<port>/?token=…`, what
   * a program prints when it begins to listen, is dialed as it stands: a test's program, on the test's own loopback.)
   */
  constructor(name: string, url: string) {
    const u = new URL(url);
    if (u.protocol === "unix:") {
      // (a service that listens in the workspace on a socket of its own, not at an address, has no `at`)
      const at = u.searchParams.get("at") ?? "localhost";
      if (!u.pathname.startsWith("/") || !/^([0-9.]{7,15}:[0-9]{1,5}|localhost)$/.test(at)) throw new Error("a sandbox program is reached through the socket the wall made for it");
      this.#path = decodeURIComponent(u.pathname);
      this.#origin = `http://${at}`;
    } else if (u.protocol === "http:") this.#origin = u.origin;
    else throw new Error("a sandbox program is reached over http, on the sandbox's own address");
    this.name = titled(name);
    this.url = url;
    this.token = u.searchParams.get("token") ?? "";
  }

  /** Aborted when this attachment has ended: whoever holds something of it lets go then. */
  get ended(): AbortSignal {
    return this.#end.signal;
  }

  /** Ends everything this attachment has open or under way; from here on it answers nothing. */
  end(): void {
    this.#end.abort();
  }

  /**
   * One HTTP call: answered within `ms` or not at all, its answer read up to `max` bytes, and never followed to
   * another address (an answer that points elsewhere is given back as it is).
   */
  async call(
    path: string,
    o: { method?: string; headers?: Record<string, string>; body?: string; ms?: number; max?: number } = {},
  ): Promise<{ status: number; headers: Headers; body: Uint8Array }> {
    if (this.ended.aborted) throw new Error(`${this.name} went away`);
    if (this.#calls >= CALLS) throw new Error(`too much is asked of ${this.name} at once`);
    this.#calls++;
    try {
      if (this.#path !== undefined) return await this.#through(this.#path, path, o);
      const r = await fetch(this.#origin + path, {
        method: o.method,
        headers: o.headers,
        body: o.body,
        redirect: "manual",
        signal: AbortSignal.any([this.ended, AbortSignal.timeout(o.ms ?? CALL_TIMEOUT_MS)]),
      });
      return { status: r.status, headers: r.headers, body: await readCapped(r.body, o.max ?? 8 << 20) };
    } catch (e) {
      if ((e as Error).name === "TimeoutError") throw new Error(`${this.name} did not answer in time`);
      throw this.ended.aborted ? new Error(`${this.name} went away`) : e;
    } finally {
      this.#calls--;
    }
  }

  /**
   * The same call over the wall's socket: asked the way a program is asked on its own address (its path, and its
   * address as the host), which is what any server understands, and read by the runtime's own reader of answers.
   */
  #through(socket: string, path: string, o: { method?: string; headers?: Record<string, string>; body?: string; ms?: number; max?: number }): Promise<{ status: number; headers: Headers; body: Uint8Array }> {
    const to = new URL(this.#origin + path), max = o.max ?? 8 << 20;
    return new Promise((resolve, reject) => {
      const req = request({ socketPath: socket, path: to.pathname + to.search, method: o.method ?? "GET", headers: { ...o.headers, host: to.host } }, (res) => {
        const parts: Uint8Array[] = [];
        let size = 0;
        res.on("data", (piece: Uint8Array) => {
          if ((size += piece.length) > max) return void req.destroy(new Error(`more than ${max} bytes`));
          parts.push(piece);
        });
        res.on("end", () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) for (const one of [v].flat()) if (one !== undefined) headers.append(k, one);
          over();
          resolve({ status: res.statusCode ?? 0, headers, body: gather(parts) });
        });
        res.on("error", (e: Error) => (over(), reject(e)));
      });
      const late = setTimeout(() => req.destroy(Object.assign(new Error("too slow"), { name: "TimeoutError" })), o.ms ?? CALL_TIMEOUT_MS);
      const gone = () => req.destroy(new Error("ended"));
      const over = () => (clearTimeout(late), this.ended.removeEventListener("abort", gone));
      this.ended.addEventListener("abort", gone);
      req.on("error", (e: Error) => (over(), reject(e)));
      req.end(o.body);
    });
  }

  /** A WebSocket to the program, open within `ms`; it ends with the attachment. */
  async socket(path: string, o: { headers?: Record<string, string>; ms?: number } = {}): Promise<Socket> {
    if (this.ended.aborted) throw new Error(`${this.name} went away`);
    if (this.#sockets >= SOCKETS) throw new Error(`too much is open to ${this.name} at once`);
    this.#sockets++;
    try {
      const s = await Socket.open(new URL(this.#origin + path), o.headers ?? {}, o.ms ?? 15_000, this.#path).catch((e) => {
        throw new Error(`${this.name} cannot be reached (${(e as Error).message})`);
      });
      const end = () => s.close();
      this.ended.addEventListener("abort", end);
      void s.closed.then(() => (this.#sockets--, this.ended.removeEventListener("abort", end)));
      if (this.ended.aborted) s.close();
      return s;
    } catch (e) {
      this.#sockets--;
      throw e;
    }
  }
}

/**
 * A WebSocket as its client, on a plain connection, read as a stream. `next` takes one message; until it is called
 * again nothing more is read, so the other side's flow control holds it back.
 */
export class Socket {
  #conn: Deno.Conn;
  #ahead: Uint8Array; // bytes read from the connection and not yet used
  #writing: Promise<unknown> = Promise.resolve();
  #unsent = 0;
  #done!: () => void;
  #closed = false;
  /** Settles when the socket has ended, whoever ended it. */
  readonly closed: Promise<void> = new Promise((r) => this.#done = r);
  /** What the other side said as it closed (a terminal says how its program ended), if it said anything. */
  reason = "";

  private constructor(conn: Deno.Conn, ahead: Uint8Array) {
    this.#conn = conn;
    this.#ahead = ahead;
  }

  /** `path`: the Unix socket that leads to the program, in place of the address in `url` (which is still said as its host). */
  static async open(url: URL, headers: Record<string, string>, ms: number, path?: string): Promise<Socket> {
    if (Object.entries(headers).some(([k, v]) => /[\r\n:]/.test(k) || /[\r\n]/.test(v))) throw new Error("not a header");
    const late = AbortSignal.timeout(ms);
    const conn: Deno.Conn = path === undefined
      ? await Deno.connect({ hostname: url.hostname, port: +url.port || 80, signal: late })
      : await Deno.connect({ transport: "unix", path });
    const slow = () => conn.close(); // (a read that is waiting fails when its connection is closed)
    late.addEventListener("abort", slow);
    try {
      const key = btoa(String.fromCharCode(...random(16)));
      const more = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
      const ask = utf8.encode(
        `GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${more}\r\n`,
      );
      for (let at = 0; at < ask.length;) at += await conn.write(ask.subarray(at));
      // its answer's head, up to the empty line: a few hundred bytes from a program that speaks WebSocket
      let head: Uint8Array = new Uint8Array(0), end = -1;
      while (end < 0) {
        const buf = new Uint8Array(4096), n = head.length > 8192 ? null : await conn.read(buf);
        if (n === null) throw new Error("it did not answer as a WebSocket does");
        head = concat(head, buf.subarray(0, n));
        end = head.findIndex((_, i) => head[i] === 13 && head[i + 1] === 10 && head[i + 2] === 13 && head[i + 3] === 10);
      }
      if (!/^HTTP\/1\.1 101 /.test(unutf8.decode(head.subarray(0, end)))) throw new Error("it did not answer as a WebSocket does");
      return new Socket(conn, head.subarray(end + 4));
    } catch (e) {
      try {
        conn.close();
      } catch { /* the deadline closed it */ }
      throw e;
    } finally {
      late.removeEventListener("abort", slow);
    }
  }

  /** Fills `out` from what was read ahead and from the connection; false when the connection ended first. */
  async #fill(out: Uint8Array): Promise<boolean> {
    for (let at = 0; at < out.length;) {
      if (this.#ahead.length) {
        const take = this.#ahead.subarray(0, out.length - at);
        out.set(take, at);
        at += take.length;
        this.#ahead = this.#ahead.subarray(take.length);
        continue;
      }
      // little is wanted: read ahead (a stream of small messages is not one read per piece); much: straight into its place
      const into = out.length - at < 4096 ? new Uint8Array(65536) : out.subarray(at);
      const n = await this.#conn.read(into).catch(() => null);
      if (n === null) return false;
      if (into.buffer === out.buffer) at += n;
      else this.#ahead = into.subarray(0, n);
    }
    return true;
  }

  /**
   * The next message's text, or null once the socket has ended. A message of more than `max` bytes, or in more
   * pieces than one comes in, is not taken: the socket ends and `TooLarge` is thrown. Frames that are not in this
   * protocol's order end the socket too: nothing of them is taken for a message.
   */
  async next(max: number): Promise<string | null> {
    const parts: Uint8Array[] = [];
    for (let size = 0, pieces = 0;;) { // (pieces: how many of this message's have come; none: no message is begun)
      const head = new Uint8Array(2);
      if (!await this.#fill(head)) return this.#over();
      // (a server's frames are not masked, and no extension was asked for: anything else is not this protocol)
      if (head[0] & 0x70 || head[1] & 0x80) return this.#over();
      const op = head[0] & 0x0f, last = !!(head[0] & 0x80), short = head[1] & 0x7f;
      // A message begins once (text or bytes) and goes on in continuations to its last piece. What is said in
      // between (a close, a ping, its answer) is whole and at most 125 bytes. There are no other kinds.
      if (op < 8 ? op > 2 || (op === 0) !== pieces > 0 : op > 10 || !last || short > 125) return this.#over();
      const wide = new Uint8Array(short === 126 ? 2 : short === 127 ? 8 : 0);
      if (!await this.#fill(wide)) return this.#over();
      const said = wide.length === 2 ? new DataView(wide.buffer).getUint16(0) : wide.length ? new DataView(wide.buffer).getBigUint64(0) : short;
      // (looked at before a byte of it is taken: its size, and how many pieces the message has come in)
      if (op < 8 && (++pieces > FRAGMENTS || BigInt(said) + BigInt(size) > BigInt(max))) {
        this.close();
        throw new TooLarge("a message larger than Io takes");
      }
      const data = new Uint8Array(Number(said));
      if (!await this.#fill(data)) return this.#over();
      if (op === 8) { // it closes, and may say why (two bytes of code, then words)
        this.reason = new TextDecoder().decode(data.subarray(2));
        return this.#over();
      }
      if (op === 9) void this.#frame(10, data).catch(() => {}); // a ping is answered
      if (op >= 8) continue;
      if (data.length) parts.push(data);
      size += data.length;
      if (last) return new TextDecoder().decode(gather(parts));
    }
  }

  #over(): null {
    this.close();
    return null;
  }

  /** Sends one message. Fails once the socket has ended, or when the other side is not taking what it is sent. */
  send(text: string): Promise<void> {
    return this.#frame(1, utf8.encode(text));
  }

  #frame(op: number, data: Uint8Array): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("the connection has ended"));
    // a client's frame: its length in one of three widths, a mask, the data under the mask
    const n = data.length, head = n < 126 ? 2 : n < 65536 ? 4 : 10, cost = WAITS + head + 4 + n;
    if (this.#unsent + cost > UNSENT) {
      this.close();
      return Promise.reject(new Error("it is not taking what it is sent"));
    }
    const out = new Uint8Array(head + 4 + n), mask = random(4);
    out[0] = 0x80 | op;
    out[1] = 0x80 | (head === 2 ? n : head === 4 ? 126 : 127);
    if (head === 4) new DataView(out.buffer).setUint16(2, n);
    else if (head === 10) new DataView(out.buffer).setBigUint64(2, BigInt(n));
    out.set(mask, head);
    for (let i = 0; i < n; i++) out[head + 4 + i] = data[i] ^ mask[i & 3];
    this.#unsent += cost;
    const job = this.#writing.then(async () => {
      if (this.#closed) throw new Error("the connection has ended"); // (what still waited when the socket ended is let go, unwritten)
      for (let at = 0; at < out.length;) at += await this.#conn.write(out.subarray(at));
      this.#unsent -= cost;
    });
    this.#writing = job.catch(() => this.close());
    return job;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#ahead = new Uint8Array(0); // (what was read ahead is let go with it)
    try {
      this.#conn.close();
    } catch { /* closed already */ }
    this.#done();
  }
}
