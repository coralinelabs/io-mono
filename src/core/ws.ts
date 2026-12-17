// The WebSocket client of Io's Deno side (the box's daemon, a terminal device, an origin): RFC 6455 over Deno's own
// TCP and TLS, with TCP_NODELAY on and every frame written whole, header and body in one buffer. Deno's built-in
// client clears TCP_NODELAY and writes a frame of more than 1,024 bytes in two writes, so the body waits for the
// header's acknowledgement (41 ms on a loopback connection); this one never holds a frame back. A browser has its own
// WebSocket, which does not do that, and keeps it: `dial` is the one place a socket is made, and hands a browser, or a
// process that has a proxy set (or may not read whether it has), the built-in one.
// It speaks the protocol and nothing beside it: no extensions, no subprotocols, a message whole or not at all.
// What the other side sends decides nothing about how much this side holds: a message's bytes within MAX_MESSAGE
// however it is cut into parts, and one answer to a ping however many pings come unread.

/** What Io uses of a WebSocket: the built-in one and this client both are one. */
export interface Socket extends EventTarget {
  binaryType: BinaryType;
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | ArrayBuffer | ArrayBufferView<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onclose: ((ev: CloseEvent) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
}

/** The variables each scheme's proxy is read from, as Deno's built-in client reads them (measured on Deno 2.9.8). */
const PROXY = {
  "ws:": ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"],
  "wss:": ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"],
} as const;

/** The variables a program is given to read so that its sockets are its own client's (see `dial`). */
export const PROXY_VARIABLES = "HTTP_PROXY,HTTPS_PROXY,ALL_PROXY,http_proxy,https_proxy,all_proxy";

/**
 * Opens a WebSocket to `url`: this client on Deno, the built-in one in a browser. On Deno, the built-in one too when a
 * proxy is set for the scheme, so that no connection goes around it; a variable this program may not read counts as
 * set (reading it anyway would stop the program, or ask at the terminal).
 */
export function dial(url: string): Socket {
  if (typeof Deno === "undefined") return new WebSocket(url);
  const scheme = new URL(url).protocol.replace(/^http/, "ws") as keyof typeof PROXY;
  const proxied = (PROXY[scheme] ?? []).some((variable) =>
    Deno.permissions.querySync({ name: "env", variable }).state !== "granted" || !!Deno.env.get(variable)
  );
  return proxied ? new WebSocket(url) : new DenoSocket(url);
}

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** The most bytes of an incoming frame, and of a message put together from frames (the channel takes 65,535). */
export const MAX_MESSAGE = 1 << 20;
/** The most bytes of the server's answer to the upgrade, and how long the dial and that answer may take. */
const MAX_HEAD = 16 << 10, OPEN_MS = 30_000;
/** How long a close waits for the other side's close before the connection is closed anyway. */
export const CLOSE_MS = 3_000;

const utf8 = new TextEncoder(), strict = new TextDecoder("utf-8", { fatal: true });

/** Bytes as they come off the connection, kept until a whole frame is there. */
class Inbox {
  buf = new Uint8Array(64 << 10);
  start = 0;
  end = 0;
  get size() {
    return this.end - this.start;
  }
  /** Room for `n` more bytes at the end. */
  room(n: number): Uint8Array {
    if (this.buf.length - this.end < n) {
      const want = this.size + n;
      const next = want <= this.buf.length ? this.buf : new Uint8Array(Math.max(want, this.buf.length * 2));
      next.set(this.buf.subarray(this.start, this.end));
      this.end -= this.start, this.start = 0, this.buf = next;
    }
    return this.buf.subarray(this.end, this.end + n);
  }
  take(n: number): Uint8Array {
    const out = this.buf.slice(this.start, this.start + n);
    this.start += n;
    if (this.start === this.end) this.start = this.end = 0;
    return out;
  }
}

/** A protocol failure: the connection is closed with this code. */
class Failure extends Error {
  constructor(readonly code: number, reason: string) {
    super(reason);
  }
}

/** A close code that may travel in a close frame (RFC 6455 §7.4). */
const sendable = (code: number) =>
  (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);

export class DenoSocket extends EventTarget implements Socket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readonly url: string;
  readonly protocol = "";
  readonly extensions = "";
  binaryType: BinaryType = "blob";
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onclose: ((ev: CloseEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  #state = 0;
  #buffered = 0;
  #conn: Deno.Conn | undefined;
  #dialing = new AbortController();
  /** Frames waiting to be written, each whole (`pong`: an answer to a ping), and whether the writer is at work. */
  #out: { frame: Uint8Array; counts: number; pong: boolean }[] = [];
  #writing: Promise<void> | undefined;
  #reading: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** The close to report: the other side's, or the one this side failed the connection with. */
  #how: { code: number; reason: string; clean: boolean } | undefined;
  #ended = false;

  constructor(url: string) {
    super();
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
    if (u.protocol !== "ws:" && u.protocol !== "wss:") {
      throw new DOMException(`${u.protocol} is not a WebSocket scheme`, "SyntaxError");
    }
    if (u.hash) throw new DOMException("a WebSocket address has no fragment", "SyntaxError");
    this.url = u.href;
    this.#timer = setTimeout(() => this.#fail(1006, "no answer", false), OPEN_MS);
    this.#reading = this.#run(u);
  }

  get readyState(): number {
    return this.#state;
  }
  /** The bytes `send` has taken and that are not written yet. */
  get bufferedAmount(): number {
    return this.#buffered;
  }

  send(data: string | ArrayBuffer | ArrayBufferView<ArrayBuffer>): void {
    if (this.#state === 0) throw new DOMException("the WebSocket is not open yet", "InvalidStateError");
    let opcode = 2, body: Uint8Array;
    if (typeof data === "string") opcode = 1, body = utf8.encode(data);
    else if (ArrayBuffer.isView(data)) body = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else if (data instanceof ArrayBuffer) body = new Uint8Array(data);
    else throw new TypeError("a WebSocket here sends a string or bytes");
    if (this.#state !== 1) return;
    this.#queue(opcode, body, body.length);
  }

  close(code?: number, reason = ""): void {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException(`${code} is not a close code an application may send`, "InvalidAccessError");
    }
    const said = utf8.encode(reason);
    if (said.length > 123) throw new DOMException("a close reason is at most 123 bytes", "SyntaxError");
    if (this.#state >= 2) return;
    if (this.#state === 0) return this.#fail(1006, "closed before it opened", false);
    this.#state = 2;
    this.#queue(8, code === undefined ? new Uint8Array(0) : closing(code, said), 0);
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#end({ code: 1006, reason: "", clean: false }), CLOSE_MS);
  }

  /** One frame, header and masked body in one buffer, in line behind those before it. */
  #queue(opcode: number, body: Uint8Array, counts: number) {
    const n = body.length, head = n < 126 ? 2 : n < 65536 ? 4 : 10;
    const frame = new Uint8Array(head + 4 + n), view = new DataView(frame.buffer);
    frame[0] = 0x80 | opcode;
    if (n < 126) frame[1] = 0x80 | n;
    else if (n < 65536) frame[1] = 0x80 | 126, view.setUint16(2, n);
    else frame[1] = 0x80 | 127, view.setBigUint64(2, BigInt(n));
    const mask = crypto.getRandomValues(frame.subarray(head, head + 4));
    for (let i = 0; i < n; i++) frame[head + 4 + i] = body[i] ^ mask[i & 3];
    this.#buffered += counts;
    // One answer to a ping waits at most, the latest (RFC 6455 §5.5.3): a server that pings and does not read leaves
    // one frame here, not one for each ping. The first in line may be half written, and stays.
    const pong = opcode === 10, waiting = pong ? this.#out.findIndex((o, i) => i > 0 && o.pong) : -1;
    if (waiting > 0) this.#out[waiting] = { frame, counts, pong };
    else this.#out.push({ frame, counts, pong });
    this.#pump();
  }

  /** Starts the writer, unless it is at work: it writes the frames in the order they were queued, one at a time. */
  #pump() {
    if (this.#writing || !this.#conn || this.#ended) return;
    this.#writing = this.#write().finally(() => {
      this.#writing = undefined;
      if (this.#out.length) this.#pump();
    });
  }

  async #write() {
    try {
      while (this.#out.length && this.#conn) {
        const { frame, counts } = this.#out[0];
        for (let at = 0; at < frame.length;) at += await this.#conn.write(frame.subarray(at));
        this.#out.shift();
        this.#buffered -= counts;
      }
    } catch {
      this.#fail(1006, "", false);
    }
  }

  /** Dial, upgrade, then read frames until the connection ends. */
  async #run(u: URL) {
    try {
      const hostname = u.hostname.replace(/^\[(.*)\]$/, "$1");
      const port = Number(u.port || (u.protocol === "wss:" ? 443 : 80));
      const tcp = await Deno.connect({ hostname, port, signal: this.#dialing.signal });
      tcp.setNoDelay(true);
      if (this.#ended) return tcp.close();
      if (u.protocol === "wss:") {
        this.#conn = tcp; // (until it is TLS: a close meanwhile closes it)
        const tls = await Deno.startTls(tcp, { hostname, alpnProtocols: ["http/1.1"] });
        this.#conn = tls;
        if (this.#ended) return tls.close();
      } else this.#conn = tcp;
      const inbox = new Inbox();
      await this.#upgrade(u, inbox);
      clearTimeout(this.#timer);
      this.#state = 1;
      this.#emit(new Event("open"), this.onopen);
      await this.#frames(inbox);
    } catch (e) {
      if (e instanceof Failure) this.#fail(e.code, e.message, true);
      else this.#fail(1006, "", false);
    }
  }

  async #upgrade(u: URL, inbox: Inbox) {
    const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    // (User-Agent as Deno's built-in client gives it: whatever stands before a relay sees the client it saw before)
    const request =
      `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUser-Agent: Deno/${Deno.version.deno}\r\n` +
      `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    const bytes = utf8.encode(request);
    for (let at = 0; at < bytes.length;) at += await this.#conn!.write(bytes.subarray(at));
    // the answer's head, to its blank line, within MAX_HEAD
    let end = -1;
    while (end < 0) {
      if (inbox.size >= MAX_HEAD) throw new Error("the answer's head is too long");
      const room = inbox.room(MAX_HEAD - inbox.size), n = await this.#conn!.read(room);
      if (n === null) throw new Error("closed during the upgrade");
      const from = Math.max(inbox.start, inbox.end - 3);
      inbox.end += n;
      for (let i = from; i + 3 < inbox.end; i++) {
        const b = inbox.buf;
        if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) {
          end = i + 4 - inbox.start;
          break;
        }
      }
    }
    const [status, ...lines] = new TextDecoder().decode(inbox.take(end)).split("\r\n").slice(0, -2);
    if (!/^HTTP\/1\.1 101(?: |$)/.test(status)) throw new Error(`the server answered ${status.slice(0, 40)}`);
    const headers = new Map<string, string>();
    for (const line of lines) {
      const at = line.indexOf(":");
      if (at <= 0) throw new Error("a malformed header");
      const name = line.slice(0, at).trim().toLowerCase(), value = line.slice(at + 1).trim();
      headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
    }
    const expected = btoa(String.fromCharCode(
      ...new Uint8Array(await crypto.subtle.digest("SHA-1", utf8.encode(key + GUID))),
    ));
    if (headers.get("upgrade")?.toLowerCase() !== "websocket") throw new Error("not a WebSocket upgrade");
    if (!(headers.get("connection") ?? "").toLowerCase().split(/\s*,\s*/).includes("upgrade")) {
      throw new Error("not an upgrade");
    }
    if (headers.get("sec-websocket-accept") !== expected) throw new Error("a wrong Sec-WebSocket-Accept");
    if (headers.has("sec-websocket-extensions") || headers.has("sec-websocket-protocol")) {
      throw new Error("an extension or subprotocol not asked for");
    }
  }

  async #frames(inbox: Inbox) {
    // A message in parts is gathered in one buffer: its parts, however many and however small, hold its bytes and no more.
    let kind = 0, gathered = new Uint8Array(0), size = 0;
    for (;;) {
      const frame = this.#frame(inbox);
      if (!frame) {
        const n = await this.#conn!.read(inbox.room(64 << 10));
        if (n === null) return this.#end(this.#how ?? { code: 1006, reason: "", clean: false });
        inbox.end += n;
        continue;
      }
      const { fin, opcode, body } = frame;
      if (opcode === 8) {
        if (body.length === 1) throw new Failure(1002, "a close frame of one byte");
        const code = body.length ? (body[0] << 8) | body[1] : 1005;
        if (body.length && !sendable(code)) throw new Failure(1002, "a close code that may not be sent");
        let reason: string;
        try {
          reason = strict.decode(body.subarray(2));
        } catch {
          throw new Failure(1007, "a close reason that is not UTF-8");
        }
        this.#how = { code, reason, clean: true };
        if (this.#state === 1) {
          this.#state = 2;
          this.#queue(8, body.length ? closing(code, new Uint8Array(0)) : body, 0);
          clearTimeout(this.#timer);
          this.#timer = setTimeout(() => this.#end(this.#how!), CLOSE_MS);
          await this.#writing;
        }
        return this.#end(this.#how);
      }
      if (opcode === 9) {
        if (this.#state === 1) this.#queue(10, body, 0);
        continue;
      }
      if (opcode === 10) continue;
      if (opcode === 0 ? kind === 0 : kind !== 0) throw new Failure(1002, "a frame out of its message");
      if (opcode !== 0) kind = opcode;
      if (size + body.length > MAX_MESSAGE) throw new Failure(1009, "message too large");
      let whole = body; // (a message in one frame, as nearly all are, is that frame's bytes)
      if (!fin || size) {
        if (gathered.length < size + body.length) {
          const more = new Uint8Array(Math.min(MAX_MESSAGE, Math.max(size + body.length, 2 * gathered.length)));
          more.set(gathered.subarray(0, size));
          gathered = more;
        }
        gathered.set(body, size);
        size += body.length;
        if (!fin) continue;
        whole = gathered.length === size ? gathered : gathered.slice(0, size);
        gathered = new Uint8Array(0);
      }
      const k = kind;
      kind = 0, size = 0;
      if (this.#ended) continue;
      let data: string | ArrayBuffer | Blob;
      if (k === 1) {
        try {
          data = strict.decode(whole);
        } catch {
          throw new Failure(1007, "text that is not UTF-8");
        }
      } else {
        const buffer = whole.buffer.byteLength === whole.length ? whole.buffer as ArrayBuffer : whole.slice().buffer;
        data = this.binaryType === "arraybuffer" ? buffer : new Blob([buffer]);
      }
      this.#emit(new MessageEvent("message", { data, origin: new URL(this.url).origin }), this.onmessage);
    }
  }

  /** The next whole frame in the inbox, if one is there. */
  #frame(inbox: Inbox): { fin: boolean; opcode: number; body: Uint8Array } | undefined {
    if (inbox.size < 2) return undefined;
    const b = inbox.buf, at = inbox.start, b0 = b[at], b1 = b[at + 1], opcode = b0 & 0x0f, fin = (b0 & 0x80) !== 0;
    if (b0 & 0x70) throw new Failure(1002, "reserved bits set");
    if (b1 & 0x80) throw new Failure(1002, "a masked frame from the server");
    if (![0, 1, 2, 8, 9, 10].includes(opcode)) throw new Failure(1002, "an unknown opcode");
    let n = b1 & 0x7f, head = 2;
    if (opcode >= 8 && (n > 125 || !fin)) throw new Failure(1002, "a control frame too long or in parts");
    if (n === 126) {
      if (inbox.size < 4) return undefined;
      n = (b[at + 2] << 8) | b[at + 3], head = 4;
    } else if (n === 127) {
      if (inbox.size < 10) return undefined;
      const long = new DataView(b.buffer, b.byteOffset + at + 2, 8).getBigUint64(0);
      n = long > BigInt(MAX_MESSAGE) ? MAX_MESSAGE + 1 : Number(long), head = 10;
    }
    if (n > MAX_MESSAGE) throw new Failure(1009, "frame too large");
    if (inbox.size < head + n) return undefined;
    inbox.take(head);
    return { fin, opcode, body: inbox.take(n) };
  }

  /** Fails the connection: a close frame with `code` where one can still be sent, then the end. */
  #fail(code: number, reason: string, say: boolean) {
    if (this.#ended) return;
    if (say && this.#state === 1 && sendable(code)) {
      this.#state = 2;
      this.#queue(8, closing(code, utf8.encode(reason).subarray(0, 123)), 0);
    }
    this.#emit(new Event("error"), this.onerror);
    const how = { code, reason, clean: false };
    if (!say || !this.#writing) return this.#end(how);
    // (the close frame is written, or the connection is closed without it after CLOSE_MS)
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#end(how), CLOSE_MS);
    void this.#writing.then(() => this.#end(how));
  }

  /** Closes the connection, waits until nothing of it is pending, then says it closed, once. */
  #end(how: { code: number; reason: string; clean: boolean }) {
    if (this.#ended) return;
    this.#ended = true;
    this.#state = 2;
    clearTimeout(this.#timer);
    this.#dialing.abort();
    try {
      this.#conn?.close();
    } catch { /* closed already */ }
    this.#out = [];
    this.#buffered = 0;
    void (async () => {
      await Promise.allSettled([this.#reading, this.#writing]);
      this.#state = 3;
      this.#emit(new CloseEvent("close", { code: how.code, reason: how.reason, wasClean: how.clean }), this.onclose);
    })();
  }

  #emit<E extends Event>(ev: E, handler: ((ev: E) => unknown) | null) {
    try {
      handler?.call(this, ev);
    } catch (e) {
      reportError(e);
    }
    this.dispatchEvent(ev);
  }
}

function closing(code: number, reason: Uint8Array): Uint8Array {
  const body = new Uint8Array(2 + reason.length);
  body[0] = code >> 8, body[1] = code & 0xff;
  body.set(reason, 2);
  return body;
}
