// The gateway: the one way out of a sandbox's own network. A sandbox has a network with nothing in it but itself
// (src/door/sandbox.ts `Net`); the kernel turns every TCP connection it makes, and every DNS question, to a small
// helper inside (tools/io-net.c), which hands each one to this program over a Unix socket, saying where it was meant
// to go. Here it is decided: the public internet, yes; the computer's own services, the local network, and every
// address that is nobody's on the internet, no. Names are looked up by the computer's own resolver. And the model the
// agent talks to is reached here, at an address of the sandbox's own, with the key added on this side: no key for it
// is ever inside a sandbox. What the sandboxes ask the model is counted here, and only so much of it is passed on
// within an hour.
// The daemon is behind it too, in a network of its own: that one reaches the box's relay, and the relays of the
// boxes its agent visits, and nothing else at all (`only`). Which places those are is the door's to say (it reads
// them where the daemon cannot write: its own pin, and the device list), never the daemon's.
// What comes over the socket is the sandbox's word, and none of it is believed: an address is taken only in its one
// spelling, a question only up to its size, and what is refused is never dialed.
// It is one file with nothing of Io's beside it: the door runs it in a container of its own, which is shown this
// file, the runtime, and the folder its sockets are in.
//   deno run --allow-net --allow-read=… --allow-write=… --allow-env=IO_MODEL_URL,IO_MODEL_KEY,IO_MODEL_HOURLY \
//     --allow-sys=networkInterfaces gateway.ts --dir <folder of the sockets> --private <a folder of its own> \
//     [--models-dir <private folder of named model sockets>] <network> [<network>…]
// A network is a sandbox's by its name alone (`sandbox`: the public internet, names, the model), or one that reaches
// named places only (`daemon=relay.example.org:443`: that name's addresses on that port, and that name's lookups).
// The places of such a network are said again whenever they change, on this program's input:
// `places daemon relay.example.org:443 other.example.net:443`.

/**
 * A sandbox's network, as every sandbox has it: its own address, the gateway's (the model is there, on port 80; and
 * on port `secrets`, in the person's own agent's sandbox only, the hosts its bound secrets are for), and where names
 * are asked.
 */
export const INSIDE = { self: "10.0.2.100", gateway: "10.0.2.2", names: "10.0.2.3", bits: 24, secrets: 81 } as const;
/** The network of the person's own agent's sandbox, by its name: a bound secret is used from there and from no other. */
const OWN_AGENT = "sandbox";

const HELLO = 64; // the line that says what is wanted
const QUESTION = 4096; // a DNS question
const ANSWER = 1232; // a DNS answer over UDP: a larger one is cut, and its asker asks again over TCP
/**
 * Connections and questions under way for one network (one more is closed at once), how long each step may take, how
 * many questions for the model are under way at once, and how many are passed on to it within an hour (`hourly`; 0:
 * any number; the gateway's environment sets another, `IO_MODEL_HOURLY`), those two from all sandboxes together (a
 * test lowers them). `secrets`: requests with a bound secret under way at once.
 */
import { lookup as systemLookup } from "node:dns/promises";
import { dirname, join, resolve } from "node:path/posix";

export const LIMITS = {
  atOnce: 512, hello: 5_000, connect: 30_000, names: 5_000, model: 64, hourly: 6000, secrets: 16, head: 60_000, heads: 64 << 10, locked: 30_000,
  // a connection to the person's model that has carried a whole answer is kept this long for the next question, so
  // many of them at the most; a question is sent on a kept one only if all of it is at hand, up to this size, to be
  // sent again on a new one where the kept one turns out to have been ended
  keep: 20_000, kept: 8, again: 4 << 20,
  // Scoped generation requests are inspected before forwarding, even when the client streams chunks.
  scopedBody: 16 << 20,
};
const MINUTE = 60_000, HOUR = 60 * MINUTE;

/**
 * The hour's measure for the model as the gateway's environment says it (`IO_MODEL_HOURLY`): a whole number in its
 * one spelling (digits, at most fifteen, no sign and no leading zero), 0 for none; said nowhere, the measure there
 * is. Anything else is no measure, and nothing starts with it.
 */
export function hourly(said: string | undefined): number {
  if (!said) return LIMITS.hourly;
  if (!/^(0|[1-9][0-9]{0,14})$/.test(said)) {
    // (shown as it is, up to a length; what was cut is marked as cut)
    const found = JSON.stringify(said.length > 40 ? `${said.slice(0, 40)}…` : said);
    throw new Error(`IO_MODEL_HOURLY is ${found}: it says how many questions the model is asked within an hour at most, as a whole number in digits (0: no ceiling)`);
  }
  return +said;
}

/** An IPv4 address in its one spelling (four decimal numbers, no leading zeros), as a number; anything else is none. */
export function address(text: string): number | undefined {
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(text);
  if (!m || m.slice(1).some((p) => +p > 255)) return undefined;
  return ((+m[1] << 24) | (+m[2] << 16) | (+m[3] << 8) | +m[4]) >>> 0;
}

// Addresses that are nobody's on the public internet: this computer and its network, as any computer names them
// (loopback, private, link-local, shared), and the ranges set aside for documents, tests, groups and later use.
const NOT_PUBLIC: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  // (one address that is public by its number and a computer's own all the same: where a virtual machine on Azure
  // asks its host about itself)
  ["168.63.129.16", 32],
];
const RANGES = NOT_PUBLIC.map(([base, bits]) => [address(base)!, (0xffffffff << (32 - bits)) >>> 0] as const);

/**
 * An IPv6 address as its eight groups; nothing for what is none (one with a zone, `fe80::1%eth0`, is not taken: it
 * names an interface of this computer, which no statement carries).
 */
export function address6(text: string): number[] | undefined {
  if (!/^[0-9a-f:.]{2,45}$/.test(text) || !text.includes(":")) return undefined;
  let t = text;
  // (an IPv4 tail, as in ::ffff:192.0.2.1, is the last two groups)
  const tail = /^(.*:)([0-9]+(?:\.[0-9]+){3})$/.exec(t);
  if (tail) {
    const n = address(tail[2]);
    if (n === undefined) return undefined;
    t = `${tail[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = t.split("::");
  if (halves.length > 2) return undefined;
  const groups = (h: string) => h === "" ? [] : h.split(":"), first = groups(halves[0]), last = halves.length === 2 ? groups(halves[1]) : [];
  if ([...first, ...last].some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
  const gap = 8 - first.length - last.length;
  if (halves.length === 2 ? gap < 1 : gap !== 0) return undefined;
  return [...first, ...Array(halves.length === 2 ? gap : 0).fill("0"), ...last].map((g) => parseInt(g, 16));
}

/**
 * Whether an IPv6 address is one of the public internet's: global unicast (2000::/3) without what is set aside in
 * it (2001::/23: Teredo, benchmarks and the IETF's other own; 2001:db8::/32 and 3fff::/20: documentation; 2002::/16:
 * 6to4, which holds an IPv4 address). Everything else is not: this computer, a link, a site, an IPv4 address written
 * as an IPv6 one, a translator's range.
 */
export function isPublic6(a: number[]): boolean {
  const [x, y] = a;
  if ((x & 0xe000) !== 0x2000) return false;
  return !(x === 0x2001 && y < 0x0200) && !(x === 0x2001 && y === 0x0db8) && x !== 0x2002 && !(x === 0x3fff && y < 0x1000);
}

const MODEL_KEY = /^[\x21-\x7e]{1,4096}$/;
/** A model's pin as the door says it (SPEC §18; src/core/log.ts has the same): `public`, `unix`, or one address. */
const MODEL_AS = /^(?:public|unix|(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}|[0-9a-f:]{2,39})$/;
/**
 * Whether a model's pin is one the gateway keeps to: `public`, `unix`, or one address in its one spelling. The
 * pattern lets more through than that (`dead`, `10`, `2130706433`, `999.1.1.1`), and none of it is an address: given
 * to the computer to call, it would be looked up as a name, or read as a number of this computer's own (`2130706433`
 * is 127.0.0.1), and the pin would be a name again.
 */
const pinOf = (as: string): boolean => MODEL_AS.test(as) && (as === "public" || as === "unix" || address(as) !== undefined || address6(as) !== undefined);

/** Named sockets only. A historical absolute URL may be read from a log, but cannot select a socket here. */
export function parseNamedUnixModelUrl(url: string): { name: string; path: string } | null {
  const m = /^unix:\/\/([a-z0-9][a-z0-9._-]{0,63})(?::(\/[A-Za-z0-9._~!$&'()*+,;=@/-]*))?$/.exec(url);
  if (!m || m[1].includes("..")) return null;
  const path = m[2] ?? "";
  if (path.includes("//") || path.split("/").some((part) => part === "." || part === "..")) return null;
  return { name: m[1], path: path.replace(/\/$/, "") };
}

interface ModelTarget {
  base: URL;
  unix?: { name: string; path: string };
}

function parseModelTarget(url: string): ModelTarget | undefined {
  if (url.startsWith("unix://")) {
    const unix = Deno.build.os !== "windows" && parseNamedUnixModelUrl(url);
    return unix ? { base: new URL(`http://localhost${unix.path || "/"}`), unix } : undefined;
  }
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return undefined;
  return { base: new URL(url) };
}

/** Zero-root cross-platform process hardening for standalone gateway.ts (no relative imports). */
function hardenGateway(): void {
  try {
    if (Deno.permissions.querySync({ name: "ffi" }).state !== "granted") return;
  } catch {
    return;
  }
  try {
    const os = Deno.build.os;
    if (os === "linux") {
      for (const lib of ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"]) {
        try {
          const libc = Deno.dlopen(lib, { prctl: { parameters: ["i32", "u64", "u64", "u64", "u64"], result: "i32" } });
          try {
            if (libc.symbols.prctl(4, 0n, 0n, 0n, 0n) === 0) return;
          } finally {
            libc.close();
          }
        } catch { /* try next libc */ }
      }
      console.error("gateway: prctl(PR_SET_DUMPABLE, 0) did not succeed");
    } else if (os === "darwin") {
      try {
        const libc = Deno.dlopen("libSystem.B.dylib", { ptrace: { parameters: ["i32", "i32", "usize", "i32"], result: "i32" } });
        try {
          if (libc.symbols.ptrace(31, 0, 0n, 0) !== 0) {
            console.error("gateway: ptrace(PT_DENY_ATTACH) did not succeed");
          }
        } finally {
          libc.close();
        }
      } catch { /* degrade cleanly */ }
    } else if (os === "windows") {
      try {
        const k32 = Deno.dlopen("kernel32.dll", { SetErrorMode: { parameters: ["u32"], result: "u32" } });
        try {
          k32.symbols.SetErrorMode(0x0001 | 0x0002);
        } finally {
          k32.close();
        }
      } catch { /* degrade cleanly */ }
    }
  } finally {
    try {
      Deno.permissions.revokeSync({ name: "ffi" });
    } catch { /* ignore */ }
  }
}
/** Auth-required clues in non-401/403 probe bodies (e.g. 400 missing api key, FastAPI 422 header required, 200 JSON error). */
const AUTH_BODY =
  /\b(api[_ -]?key|unauthori[sz]ed|auth(?:entication|orization)?\s*(?:required|failed|missing|invalid|header|error)|bearer\s+token|(?:missing|invalid|provide|required)\s+(?:an?\s+|valid\s+)?(?:api\s*|bearer\s*)?(?:key|token|credentials?)|forbidden|x-api-key|not\s+authenticated|access\s+denied)\b|"header"\s*,\s*"(?:authorization|x-api-key|api-key)"/i;

/** Whether an address is one of the public internet's. */
export function isPublic(ip: number): boolean {
  return !RANGES.some(([base, mask]) => ((ip & mask) >>> 0) === base);
}

/** Whether that is a number of this computer's or of its own network's (a name is none, whatever it looks like: `10.example.com`). */
export function isPrivateAddress(host: string): boolean {
  const v4 = address(host), v6 = v4 === undefined ? address6(host) : undefined;
  return v4 !== undefined ? !isPublic(v4) : v6 !== undefined && !isPublic6(v6);
}

export interface GatewayOptions {
  /** The computer's own addresses: never a destination, whatever kind of address they are. */
  own?: Set<string>;
  /**
   * The addresses a model's name has now, in place of the computer's own name service (getaddrinfo: its hosts file,
   * mDNS, DNS, as the computer is set up): for the tests.
   */
  lookup?: (name: string) => Promise<string[]>;
  /** Where names are looked up: a resolver that speaks DNS over TCP (the computer's own). */
  names?: { hostname: string; port: number };
  /**
   * The model for the sandboxes: its address as the person gave it, and its key if it has one. `later`: its key is
   * the door's to give (`modelKey`), and a question waits for it a little before it is told the vault is locked.
   */
  model?: { base: string; key?: string; later?: boolean; trial?: boolean; as?: string };
  /**
   * The model is its deployment's trial (SPEC §18): its key is asked for by a request the door signs (`trial <body>`
   * on the input), which this gateway sends and whose key it keeps, in its memory only. What it says of it, on its
   * output: `trial again` (it wants a request signed: at its start, an hour before its key's day is over, and when
   * the trial does not know its key), `trial ok <JSON>` (the trial's offer and when the key is no longer good: never
   * the key), `trial no <status>`.
   */
  said?: (line: string) => void;
  /** A folder of the gateway's own (for the socket its model answers on): no sandbox and no other process is shown it. */
  private?: string;
  /** Private, mode 0700 directory containing only named model sockets. */
  modelsDir?: string;
  /** For a test: where a connection for a public address really goes. */
  dial?: (ip: string, port: number) => { hostname: string; port: number } | undefined;
  /**
   * For a test: what time it is, in milliseconds. Otherwise how long the gateway has run: the hour the model's
   * questions are counted in is told by a clock nobody sets.
   */
  now?: () => number;
  /** For a test: how often it looks whether an hour of the model's use is over, in milliseconds (every minute otherwise). */
  look?: number;
  /** For a test: the authority a stand-in for a secret's host is certified by (PEM), beside the ones everybody knows. */
  ca?: string[];
  /** The words the harnesses were given in the model's key's place (otherwise the door says them on the input). */
  words?: string[];
  log?: (line: string) => void;
}

/**
 * A secret that is bound to a host, as the door says it: where it may go, how it is sent there, the word its address
 * holds (which only the agent's own programs are told), and its value.
 */
export interface BoundSecret {
  name: string;
  host: string;
  prefix: string; // "/": the whole host
  auth: "bearer" | "basic" | "header";
  user?: string;
  header?: string;
  cap: string;
  value: string;
}

/** A word in its one spelling: 16 bytes at random, as b64 (22 characters). */
const WORD = /^[A-Za-z0-9_-]{21}[AQgw]$/;

/** Whether two words are the same, in a time that does not depend on where they differ. */
function same(a: string, b: string): boolean {
  let d = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) d |= (a.charCodeAt(i) | 0) ^ b.charCodeAt(i); // (past its end, `a` reads as 0)
  return d === 0;
}

/** The headers a connection is framed by (SPEC §5.3 has the list): each connection's own, and never passed on. */
const FRAMING = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "keep-alive", "expect", "proxy-authorization", "proxy-connection"]);

// deno-lint-ignore no-control-regex -- a value goes into a header as it is: one line, nothing that ends it
const HEADER_VALUE = /^[^\u0000-\u001f\u007f]{1,4096}$/;

/** What the door said of its bound secrets, taken only in the form each has: anything else is no secret. */
export function boundSecrets(said: unknown): BoundSecret[] {
  const out: BoundSecret[] = [];
  const text = (v: unknown, re: RegExp) => typeof v === "string" && re.test(v);
  for (const x of Array.isArray(said) ? said.slice(0, 64) as Record<string, unknown>[] : []) {
    if (!x || typeof x !== "object" || !text(x.name, /^[A-Z][A-Z0-9_]{0,63}$/) || !text(x.host, /^[a-z0-9.-]{1,253}$/) || !text(x.prefix, /^\/([A-Za-z0-9._~-]+\/)*$/)) continue;
    const sent = x.auth === "bearer" || (x.auth === "basic" && text(x.user, /^[A-Za-z0-9._@+-]{1,100}$/)) ||
      (x.auth === "header" && text(x.header, /^[A-Za-z][A-Za-z0-9-]{0,63}$/) && !FRAMING.has((x.header as string).toLowerCase()));
    if (!sent || !text(x.cap, WORD) || !text(x.value, HEADER_VALUE)) continue;
    out.push({ name: x.name as string, host: x.host as string, prefix: x.prefix as string, auth: x.auth as BoundSecret["auth"], user: x.user as string | undefined, header: x.header as string | undefined, cap: x.cap as string, value: x.value as string });
  }
  return out;
}

const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const shut = (c: { close(): void } | undefined) => {
  try {
    c?.close();
  } catch { /* closed already */ }
};
const joined = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) (out.set(p, at), at += p.length);
  return out;
};

/** A model an address serves, as its list names it, with the tokens it takes where the list says so. */
export interface Served {
  id: string;
  window?: number;
}

/**
 * The models a list names (OpenAI's `data`, each by its `id`; the window from the fields servers say it in: vLLM's and
 * SGLang's `max_model_len`, OpenRouter's `context_length` capped by `top_provider.context_length`, Groq's
 * `context_window`, LM Studio's `loaded_context_length` / `max_context_length`, LiteLLM's `max_input_tokens`, and
 * `meta.n_ctx`, matching `src/inside/agent.ts`).
 */
export function servedOf(list: unknown): Served[] {
  const data = (list as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const whole = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0 && (n as number) <= 100_000_000 ? n as number : undefined;
  const least = (...v: (number | undefined)[]) => {
    const said = v.filter((n): n is number => n !== undefined);
    return said.length ? Math.min(...said) : undefined;
  };
  return data.flatMap((m: Record<string, unknown>) => {
    if (!m || typeof m.id !== "string" || !/^[\x21-\x7e]{1,200}$/.test(m.id)) return [];
    const top = m.top_provider && typeof m.top_provider === "object" ? m.top_provider as Record<string, unknown> : undefined;
    const meta = m.meta && typeof m.meta === "object" ? m.meta as Record<string, unknown> : undefined;
    const window = whole(m.max_model_len) ??
      least(whole(m.context_length), whole(top?.context_length)) ??
      whole(m.context_window) ??
      whole(m.loaded_context_length) ?? whole(m.max_context_length) ??
      whole(m.max_input_tokens) ??
      whole(meta?.n_ctx);
    return [{ id: m.id, ...(window ? { window } : {}) }];
  });
}

/** One plain question for a name's IPv4 addresses, as the computer's resolver is asked it; nothing for what is no name. */
export function nameQuestion(name: string): Uint8Array | undefined {
  const labels = name.split(".");
  if (name.length > 253 || labels.some((l) => !l || l.length > 63 || !/^[a-z0-9_-]+$/.test(l))) return undefined;
  const q = [...crypto.getRandomValues(new Uint8Array(2)), 0x01, 0, 0, 1, 0, 0, 0, 0, 0, 0];
  for (const l of labels) q.push(l.length, ...latin1(l));
  return Uint8Array.from([...q, 0, 0, 1, 0, 1]);
}

/** What a connection gives, read as it is needed: up to a mark, or so many bytes. */
class Taken {
  #conn: Deno.Conn;
  #have = new Uint8Array(0);

  constructor(conn: Deno.Conn) {
    this.#conn = conn;
  }

  async #more(): Promise<boolean> {
    const piece = new Uint8Array(32768), n = await this.#conn.read(piece);
    if (n === null) return false;
    this.#got += n;
    this.#have = joined([this.#have, piece.subarray(0, n)]);
    return true;
  }

  /** Everything up to and including `mark`, which ends within the first `max` bytes or this throws (looked for no further). */
  async upTo(mark: Uint8Array, max: number): Promise<Uint8Array> {
    for (let from = 0;;) {
      for (let i = from; i + mark.length <= Math.min(this.#have.length, max); i++) {
        if (mark.every((b, j) => this.#have[i + j] === b)) {
          const out = this.#have.subarray(0, i + mark.length);
          this.#have = this.#have.subarray(i + mark.length);
          return out;
        }
      }
      from = Math.max(0, this.#have.length - mark.length + 1);
      if (this.#have.length >= max || !await this.#more()) throw new Error("not an answer");
    }
  }

  /** Exactly the next `n` bytes, or this throws. */
  async exactly(n: number): Promise<Uint8Array> {
    while (this.#have.length < n) if (!await this.#more()) throw new Error("not an answer");
    const out = this.#have.subarray(0, n);
    this.#have = this.#have.subarray(n);
    return out;
  }

  /** Whether nothing that came is left unread; and whether nothing came at all. */
  get empty(): boolean {
    return this.#have.length === 0;
  }
  #got = 0;
  get none(): boolean {
    return this.#got === 0;
  }

  /** The next bytes, `most` of them at most; nothing when the other side has said its last. */
  async some(most: number): Promise<Uint8Array | null> {
    if (!this.#have.length && !await this.#more()) return null;
    const out = this.#have.subarray(0, most);
    this.#have = this.#have.subarray(out.length);
    return out;
  }
}

const CRLF = latin1("\r\n"), END = latin1("\r\n\r\n");

/**
 * One request to a host with a secret added, over a connection made for it: HTTP/1.1, and the connection ends with
 * the answer. Everything of the request passes as it came but the headers a connection is framed by, and whatever it
 * carried under the secret's own header; the answer passes back the same way, piece by piece.
 */
/** The bound secret a request was for is no longer the one the door says (it was removed or changed): it is not sent. */
class Changed extends Error {}

/** The fields a message's `Connection` names: that hop's own, so passed on in neither direction. */
const hop = (connection: string | null) => new Set((connection ?? "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean));

/**
 * One request to a host with a secret added, over a connection made for it: HTTP/1.1, and the connection ends with
 * the answer. Everything of the request passes as it came but the headers a connection is framed by, those its
 * `Connection` names, and whatever it carried under the secret's own header; the answer passes back the same way,
 * piece by piece. The answer is read strictly or not at all: its framing is one length or `chunked` and nothing else,
 * each separator is the exact bytes it must be, a limit holds before what it limits is taken, and the heads of the
 * answer (those that say "go on", the answer's own, and what follows its last piece) have one budget together and a
 * deadline. `still`: whether the secret is still the one the door says, looked at in the moment it is written.
 */
/** Where an exchange goes: the host it names, which of the request's own headers are left out, and the lines put in their place (the credential). */
interface Upstream {
  host: string;
  drop: ReadonlySet<string>;
  add: Uint8Array[];
  /** How long its first lines may take (nothing: as long as whoever asked waits). */
  head?: number;
  /**
   * The connection is not ended with the answer: it is handed here once the whole request went out and the whole
   * answer came in, framed so that its end is known, and the other side did not say it ends it. (Without this the
   * request says `connection: close`, and the connection ends with the answer.)
   */
  keep?: (up: Deno.Conn) => void;
}

/** A kept connection had been ended by the other side before it answered a byte: what was asked on it can be asked again on a new one. */
class Ended extends Error {}

/** A bound secret's host, and the secret as its one credential. */
function secretUpstream(s: BoundSecret): Upstream {
  const mine = s.auth === "header" ? s.header! : "authorization";
  const basic = () => btoa(Array.from(bytes.encode(`${s.user}:${s.value}`), (b) => String.fromCharCode(b)).join(""));
  return {
    host: s.host,
    drop: new Set(["authorization", "cookie", mine.toLowerCase()]),
    add: [latin1(`${mine}: ${s.auth === "bearer" ? "Bearer " : s.auth === "basic" ? `Basic ${basic()}` : ""}`), s.auth === "basic" ? new Uint8Array(0) : bytes.encode(s.value), CRLF],
    head: LIMITS.head,
  };
}

async function exchange(up: Deno.Conn, req: Request, target: string, s: Upstream, gone: AbortSignal, still: () => boolean): Promise<Response> {
  if (gone.aborted) throw new Error("nobody waits for it");
  const left = () => shut(up);
  gone.addEventListener("abort", left, { once: true });
  const method = req.method.toUpperCase();
  const theirs = hop(req.headers.get("connection"));
  const head: Uint8Array[] = [latin1(`${method} ${target} HTTP/1.1\r\nhost: ${s.host}\r\n${s.keep ? "" : "connection: close\r\n"}`)];
  // (the credential put here is the request's one: what it carried as one itself goes nowhere)
  for (const [name, value] of req.headers) {
    if (!FRAMING.has(name) && !theirs.has(name) && !s.drop.has(name)) head.push(latin1(`${name}: ${value}\r\n`));
  }
  head.push(...s.add);
  // the body goes as it came: of the one size it said (no byte more or less), or in pieces that each say their own
  const size = req.headers.get("content-length"), sized = !!req.body && size !== null;
  if (size !== null && !/^[0-9]{1,15}$/.test(size)) throw new Error("malformed content-length");
  if (req.body) head.push(latin1(sized ? `content-length: ${size}\r\n` : "transfer-encoding: chunked\r\n"));
  else if (/^(POST|PUT|PATCH)$/.test(method)) head.push(latin1("content-length: 0\r\n"));
  if (!still()) throw new Changed();
  const from = new Taken(up), headers = new Headers();
  let all = !req.body, lasting = !!s.keep;
  try {
    await writeAll(up, joined([...head, CRLF]));
  } catch (e) {
    throw s.keep ? new Ended() : e;
  }
  // (in its own time: a host may answer before it has all of it, and what then cannot be sent ends the connection)
  void (async () => {
    if (!req.body) return;
    let sent = 0;
    for await (const piece of req.body) {
      if (sized && (sent += piece.length) > +size!) throw new Error("more than it said");
      if (piece.length) await writeAll(up, sized ? piece : joined([latin1(`${piece.length.toString(16)}\r\n`), piece, CRLF]));
    }
    if (sized && sent !== +size!) throw new Error("less than it said");
    if (!sized) await writeAll(up, latin1("0\r\n\r\n"));
    all = true;
  })().catch(() => shut(up));
  // The answer has ended as its own framing says: the connection ends with it, or (`keep`) is handed on for the
  // next request, if the whole request went out, nothing came after the answer, and nobody said it ends here.
  const over = () => {
    gone.removeEventListener("abort", left);
    if (s.keep && lasting && all && from.empty && !gone.aborted) s.keep(up);
    else shut(up);
  };
  let status = 0, budget = LIMITS.heads, chunked = false, length: number | undefined, lengths = 0, codings = 0;
  const lines = async (mark: Uint8Array) => {
    const got = await from.upTo(mark, budget);
    budget -= got.length;
    return Array.from(got, (b) => String.fromCharCode(b)).join("");
  };
  const late = s.head === undefined ? undefined : setTimeout(() => shut(up), s.head);
  try {
    // its first lines: how it went, and what it says of what follows (an answer that only says "go on" is passed over)
    for (;;) {
      const all = (await lines(END).catch((e) => {
        // (a kept connection that says nothing at all was ended by the other side while it was kept)
        throw s.keep && from.none ? new Ended() : e;
      })).split("\r\n"), first = /^HTTP\/1\.([01]) ([1-5][0-9]{2})(?: [^\r\n]*)?$/.exec(all[0]);
      if (!first) throw new Error("not an answer");
      if (first[1] === "0") lasting = false;
      status = +first[2];
      if (status === 101) throw new Error("not an answer");
      if (status < 200) continue;
      const fields = all.slice(1, -2), named = hop(null);
      for (const line of fields) {
        const m = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/.exec(line);
        if (!m) throw new Error("not an answer"); // (a line folded onto the one before, a name with a space in it)
        const name = m[1].toLowerCase();
        if (name === "content-length") (lengths++, length = /^[0-9]{1,15}$/.test(m[2]) ? +m[2] : NaN);
        else if (name === "transfer-encoding") (codings++, chunked = /^chunked$/i.test(m[2]));
        else if (name === "connection") for (const t of hop(m[2])) named.add(t);
      }
      // (it says this connection ends with its answer)
      if (named.has("close")) lasting = false;
      // one length, or `chunked` alone: anything else is a framing this does not read the one way
      if (lengths > 1 || codings > 1 || (lengths && codings) || (codings && !chunked) || (lengths && Number.isNaN(length))) throw new Error("not an answer");
      for (const line of fields) {
        const at = line.indexOf(":"), name = line.slice(0, at).toLowerCase(), value = line.slice(at + 1).trim();
        if (FRAMING.has(name) || named.has(name) || name === "set-cookie") continue; // (and the host sets no cookie inside)
        try {
          headers.append(name, value);
        } catch { /* a header no answer can carry on: left out */ }
      }
      break;
    }
  } finally {
    clearTimeout(late);
  }
  if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
    // The server might send a body anyway, even after a delay. Never reuse this connection.
    lasting = false;
    over();
    return new Response(null, { status, headers });
  }
  // (an answer that says neither its size nor that it comes in pieces ends with the connection)
  if (!chunked && length === undefined) lasting = false;
  let rest = chunked ? 0 : length ?? Infinity, last = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(on) {
      try {
        if (chunked && rest === 0 && !last) {
          // the next piece says its own size (and may say more after a `;`, which is nobody's business here)
          const m = /^([0-9A-Fa-f]{1,12})(?:;[^\r\n]*)?\r\n$/.exec(Array.from(await from.upTo(CRLF, 1024), (b) => String.fromCharCode(b)).join(""));
          if (!m) throw new Error("not an answer");
          rest = parseInt(m[1], 16);
          if (rest === 0) {
            last = true;
            // (what may follow the last piece is read to its empty line, within what is left of the heads' budget, and not passed on)
            while ((await lines(CRLF)).length > 2) { /* a trailer */ }
          }
        }
        if (rest === 0) return (over(), on.close());
        const piece = await from.some(Math.min(rest, 65536));
        if (piece === null) {
          // (the end of the connection is the end of an answer that said no size; of any other it is a loss)
          if (rest !== Infinity) throw new Error("it ended early");
          return (shut(up), on.close());
        }
        rest -= piece.length;
        on.enqueue(piece.slice());
        if (chunked && rest === 0 && !equal2(await from.exactly(2), CRLF)) throw new Error("not an answer");
        // (an answer of a size it said, all of it here: its end is known without another read)
        if (!chunked && rest === 0) return (over(), on.close());
      } catch (e) {
        shut(up);
        on.error(e);
      }
    },
    cancel: () => shut(up),
  });
  return new Response(body, { status, headers });
}

const equal2 = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

type Way = { hostname: string; port: number } | { transport: "unix"; path: string };

/** A place a network reaches, if it reaches named places only: a name or an address, a port, and whether it is door-pinned. */
export type Only = { hostname: string; port: number; pinned?: boolean };

/** A place as it is written (`relay.example.org:443`, `127.0.0.1:17780`); nothing for what is not one. */
export function place(text: string): Only | undefined {
  const m = /^([A-Za-z0-9.-]{1,253}):([0-9]{1,5})$/.exec(text);
  return m && +m[2] >= 1 && +m[2] <= 65535 ? { hostname: m[1], port: +m[2] } : undefined;
}

const text = new TextDecoder(), bytes = new TextEncoder();
const times = (n: number) => n === 1 ? "once" : `${n} times`;
const minutes = (ms: number) => ms <= MINUTE ? "a minute" : `${Math.ceil(ms / MINUTE)} minutes`;

/** One more question passed on now, in the minute it was. */
function count(asked: { minute: number; times: number }[], now: number): void {
  const minute = Math.floor(now / MINUTE), last = asked.at(-1);
  if (last?.minute === minute) last.times++;
  else asked.push({ minute, times: 1 });
}

/** Reads until `want(buffer)` says how much it needs is there (or that it never will be: undefined). At most `max` bytes, within `ms`. */
async function take(conn: Deno.Conn, held: Uint8Array, max: number, enough: (b: Uint8Array) => boolean): Promise<Uint8Array | undefined> {
  let have = held;
  const piece = new Uint8Array(4096);
  while (!enough(have)) {
    if (have.length >= max) return undefined;
    const n = await conn.read(piece).catch(() => null);
    if (n === null) return undefined;
    const more = new Uint8Array(have.length + n);
    more.set(have);
    more.set(piece.subarray(0, n), have.length);
    have = more;
  }
  return have;
}

async function writeAll(conn: Deno.Conn, data: Uint8Array): Promise<void> {
  for (let at = 0; at < data.length;) at += await conn.write(data.subarray(at));
}

/** Two connections as one, each direction no faster than its reader; an end on one side is an end on the other. */
async function splice(a: Deno.Conn, b: Deno.Conn): Promise<void> {
  const one = async (from: Deno.Conn, to: Deno.Conn) => {
    try {
      await from.readable.pipeTo(to.writable, { preventClose: true, preventAbort: true, preventCancel: true });
    } catch { /* one of them went away */ }
    try {
      await (to as Deno.TcpConn).closeWrite();
    } catch { /* it is closed already */ }
  };
  await Promise.all([one(a, b), one(b, a)]);
}

/**
 * A DNS message read as one plain question, or nothing: a query (not an answer, not an update or a notice), with one
 * question and no records of its own, for a name spelled in letters, digits, hyphens and underscores (as names are
 * on the wire: a name in another script arrives encoded into these), in the class everything is in. `name`: in lower
 * case, by those letters alone. `type`: what is asked about it (1: its IPv4 addresses). `plain`: the same question
 * and nothing else of what was sent: what the computer's resolver is asked.
 */
export function question(q: Uint8Array): { name: string; type: number; plain: Uint8Array } | undefined {
  const count = (i: number) => (q[i] << 8) | q[i + 1];
  if (q.length < 17 || (q[2] & 0xf8) !== 0 || count(4) !== 1 || count(6) !== 0 || count(8) !== 0) return undefined;
  const labels: string[] = [];
  let at = 12;
  for (;;) {
    const size = q[at];
    if (size === undefined || size > 63) return undefined; // (past the end, or not a plain label)
    if (size === 0) break;
    if (at + 1 + size > q.length) return undefined;
    let label = "";
    for (const c of q.subarray(at + 1, at + 1 + size)) {
      // (letter by letter, in the one alphabet names are sent in: no other letter becomes one of these on the way)
      const plain = (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x7a) || c === 0x2d || c === 0x5f, upper = c >= 0x41 && c <= 0x5a;
      if (!plain && !upper) return undefined;
      label += String.fromCharCode(upper ? c + 32 : c);
    }
    labels.push(label);
    at += 1 + size;
  }
  if (at + 5 > q.length || !labels.length || at - 12 > 254 || count(at + 3) !== 1) return undefined;
  const plain = new Uint8Array(12 + (at + 5 - 12));
  plain.set(q.subarray(0, 2)); // whose question it is
  plain[2] = q[2] & 0x01; // (a query; answered by asking on, if whoever asked said so)
  plain[5] = 1; // one question
  plain.set(q.subarray(12, at + 5), 12);
  return { name: labels.join("."), type: count(at + 1), plain };
}

/** The name a DNS question asks about, in lower case (`www.example.org`); none if it is not one plain question. */
export const asked = (q: Uint8Array): string | undefined => question(q)?.name;

/** The answer that there is nothing to say to a question (no error, no records): made here, with nobody asked. */
function nothing(plain: Uint8Array): Uint8Array {
  const out = plain.slice();
  out[2] |= 0x80; // an answer…
  out[3] = 0x80; // …from one that asks on, with no error
  return out;
}

/** The IPv4 addresses a DNS answer gives (its A records), read with every length checked; none from one that does not hold together. */
export function addresses(answer: Uint8Array): string[] {
  const count = (i: number) => (answer[i] << 8) | answer[i + 1], out: string[] = [];
  if (answer.length < 12) return out;
  // a name, as it stands in a message: labels up to an empty one, or up to a pointer (two bytes)
  const skip = (at: number): number => {
    for (;;) {
      const size = answer[at];
      if (size === undefined) return -1;
      if (size >= 0xc0) return at + 2;
      if (size === 0) return at + 1;
      at += 1 + size;
    }
  };
  let at = 12;
  for (let i = 0; i < count(4); i++) {
    at = skip(at);
    if (at < 0) return [];
    at += 4;
  }
  for (let i = 0; i < count(6); i++) {
    at = skip(at);
    if (at < 0 || at + 10 > answer.length) return [];
    const type = count(at), size = count(at + 8);
    at += 10;
    if (at + size > answer.length) return [];
    if (type === 1 && size === 4) out.push(answer.subarray(at, at + 4).join("."));
    at += size;
  }
  return out;
}

/** A DNS answer cut to its head and its question, marked as cut: whoever asked asks again over TCP. */
export function cut(question: Uint8Array, answer: Uint8Array): Uint8Array {
  let end = 12;
  while (end < question.length && question[end] !== 0) end += question[end] + 1;
  end = Math.min(question.length, end + 5); // (the name's end, its type and its class)
  const out = new Uint8Array(end);
  out.set(question.subarray(0, end));
  out.set(answer.subarray(2, 4), 2); // the answer's own flags…
  out[2] |= 0x02; // …and that this is not all of it
  out.set([0, 1, 0, 0, 0, 0, 0, 0], 4); // one question; no answers, here
  return out;
}

/** Only forward the JSON we checked. Re-encoding also gives the upstream one unambiguous model field. */
async function scopedRequest(req: Request, model: string): Promise<Request | Response> {
  const denied = () => new Response("this run requires its assigned model", { status: 403 });
  const large = () => new Response("model request too large to validate", { status: 413 });
  if (!req.body || (req.headers.get("content-encoding") ?? "identity").toLowerCase() !== "identity") return denied();
  if (Number(req.headers.get("content-length")) > LIMITS.scopedBody) return large();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of req.body) {
      if ((size += chunk.byteLength) > LIMITS.scopedBody) return large();
      chunks.push(chunk);
    }
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(joined(chunks)));
    if (value?.model !== model) return denied();
    const body = bytes.encode(JSON.stringify(value)), headers = new Headers(req.headers);
    headers.delete("transfer-encoding");
    headers.set("content-length", String(body.length));
    headers.set("content-type", "application/json");
    return new Request(req.url, { method: "POST", headers, body });
  } catch {
    return denied();
  }
}

export interface ModelProfile {
  /** Provider id. Its profiles share the same concurrency and hourly counters across runs. */
  id: string;
  runId?: string;
  allowedModel?: string;
  token: string;
  url: string;
  keyed?: "door" | "trial" | "missing";
  key?: string;
  as?: string;
  local?: boolean;
  maxConcurrent?: number;
  hourly?: number;
}

interface ProfileState extends ModelTarget {
  id: string;
  allowedModel?: string;
  /** The pin as configured, before the first request resolves an unpinned address. */
  pin?: string;
  token: string;
  later: boolean;
  trial: boolean;
  missing?: true;
  as?: string;
  key?: string;
  local: boolean;
  maxConcurrent: number;
  /** Questions passed on within an hour at most (0: any number). */
  hourly: number;
  /** Its questions under way and those of the hour: one count of each for a provider, whatever is changed about it meanwhile. */
  asking: { now: number };
  asked: { minute: number; times: number }[];
}

export class Gateway {
  #o: GatewayOptions;
  #own: Set<string>;
  #model?: { path: string; server: Deno.HttpServer };
  /**
   * The model the sandboxes are answered by now: its address, whether its key is the door's to give (`later`), and
   * whether it is its deployment's trial. As the gateway was started, or as the door said it since (`point`, §18).
   */
  /**
   * The model from now on: its address; `later`: it takes a key the door or the trial gives; `missing`: it takes one
   * and none is kept any more; `as`: its pin (SPEC §18): `public`, or the one address it is asked at; none: the
   * computer was told this address, and what is first found for it is its pin until this gateway ends.
   */
  #target?: ModelTarget & { later: boolean; trial: boolean; missing?: boolean; as?: string };
  /** Where a request with a bound secret is answered: a socket of the gateway's own, like the model's. */
  #secret?: { path: string; server: Deno.HttpServer };
  /** The secrets that are bound to a host, by name, as the door said them last. In this memory, and nowhere else of the gateway's. */
  #bound = new Map<string, BoundSecret>();
  #using = 0; // requests with a secret under way
  #listeners = new Set<Deno.Listener>();
  #stop = new AbortController();
  #said = new Map<string, { since: number; lines: number; more: number }>(); // what was said of each network's refusals this minute
  #asking = 0; // questions for the model under way
  #now: () => number;
  /** The questions passed on to the model, by the minute each was passed on in: the minute now and the sixty before it. */
  #asked: { minute: number; times: number }[] = [];
  /** The hour of the model's use that is being counted for the log: begun by the first use since the one before was said. */
  #hour?: { until: number; asked: number; bytes: number; refused: number };
  #fullSaid = -Infinity; // when it was last said that the hour's measure is full
  #watch?: ReturnType<typeof setInterval>; // (the timer that looks whether an hour of use is over)
  /** The connections a network of named places has open, each with where it leads: ended when that is no place of its any more. */
  #held = new Map<string, Set<{ ip: string; port: number; end: () => void }>>();
  /** The places of a network that reaches named places only. */
  #places = new Map<string, Only[]>();
  /** For such a network and one of its names: the addresses that name was answered with, to that network. */
  #known = new Map<string, Set<string>>();

  /** The words the door gave the harnesses in the model's key's place, one for each network: one of them, or no question for the model. */
  #words: string[] = [];
  /** Multi-provider credential-less model profiles keyed by profile id (routed by per-profile capability token). */
  #profiles = new Map<string, ProfileState>();
  /** The key of the person's own model: as the gateway was started with it, or as the door said it since (§6.9). Never the trial's. */
  #key?: string;
  /** The key the trial lent (§18), from `trialKey` and nowhere else: sent to the trial alone, and no other key is. */
  #trialKey?: string;
  /** Where a key of the trial was last asked for: where one is given up once nothing here is on the trial any more. */
  #lender?: URL;
  #came: { own?: PromiseWithResolvers<void>; trial?: PromiseWithResolvers<void> } = {}; // (what waits for either key to come)

  constructor(o: GatewayOptions = {}) {
    this.#key = o.model?.trial ? undefined : o.model?.key;
    this.#o = o;
    if (o.model) {
      const parsed = parseModelTarget(o.model.base);
      if (!parsed || (parsed.unix && o.model.trial)) throw new Error("invalid model choice");
      this.#target = {
        ...parsed,
        later: !!o.model.later,
        trial: !!o.model.trial,
        ...(o.model.as ? { as: o.model.as } : {}),
      };
    }
    this.#own = o.own ?? new Set();
    this.#now = o.now ?? (() => performance.now());
    this.words(o.words ?? []);
  }

  /** The words a harness asks the model with, as the door says them (made anew at each start of the door). */
  words(list: string[]): void {
    this.#words = list.filter((w) => WORD.test(w) && !this.#matchProfile([w])).slice(0, 8);
  }

  /**
   * Starts what answers at the gateway's own address in a sandbox, each on a socket of the gateway's own: the model,
   * if there is one; and the hosts of the secrets that are bound (which the door says, and may say later).
   */
  async start(): Promise<void> {
    const m = this.#o.model, own = this.#o.private;
    if (!own) {
      if (m) throw new Error("the gateway needs a folder of its own for the model's socket");
      return;
    }
    // (whatever goes wrong with a request is an answer to it, and no word of the gateway's: a sandbox does not get
    // to write the door's log by asking badly)
    const serve = async (name: string, handle: (req: Request, answered: Promise<void>) => Promise<Response>) => {
      const path = `${own}/${name}.sock`;
      await Deno.remove(path).catch(() => {});
      return { path, server: Deno.serve({ path, signal: this.#stop.signal, onListen: () => {}, onError: () => new Response("", { status: 500 }) }, (req, info) => handle(req, info.completed)) };
    };
    this.#secret = await serve("secret", (req, answered) => this.#carry(req, answered));
    this.#serving = serve;
    if (!m) return;
    if (!this.#target!.unix && this.#target!.base.protocol !== "http:" && this.#target!.base.protocol !== "https:") throw new Error("the model's address is an http or https one");
    await this.#serveModel();
  }
  #serving?: (name: string, handle: (req: Request, answered: Promise<void>) => Promise<Response>) => Promise<{ path: string; server: Deno.HttpServer }>;
  #loopModel?: Deno.HttpServer;

  /**
   * For explicit `--dangerously-bare-metal` workspaces with no isolated sandbox network namespace: listens on
   * loopback `127.0.0.1:0` with the exact same capability-word authenticated `#ask()` handler and key separation.
   */
  serveModelLoopback(): number {
    if (this.#loopModel) return (this.#loopModel.addr as Deno.NetAddr).port;
    this.#loopModel = Deno.serve(
      { hostname: "127.0.0.1", port: 0, signal: this.#stop.signal, onListen: () => {}, onError: () => new Response("", { status: 500 }) },
      (req, info) => this.#ask(req, info.completed),
    );
    if (!this.#watch) Deno.unrefTimer(this.#watch = setInterval(() => this.#tell(), this.#o.look ?? MINUTE));
    return (this.#loopModel.addr as Deno.NetAddr).port;
  }

  /** The model's socket, once there is a model: the same one whatever model it is (`point` changes what answers it). */
  async #serveModel(): Promise<void> {
    if (this.#model || !this.#serving) return;
    this.#model = await this.#serving("model", (req, answered) => this.#ask(req, answered));
    // (an hour of use is said when it is over, also when nothing more is asked after it; the timer keeps no process running)
    if (!this.#watch) Deno.unrefTimer(this.#watch = setInterval(() => this.#tell(), this.#o.look ?? MINUTE));
  }

  /**
   * One choice from the door, whole: its address, its pin and its key together (a key comes here in no other way).
   * Replaying the same choice can unlock it or restore it after a restart.
   */
  async point(p: { url: string; keyed?: "door" | "trial" | "missing"; key?: string; as?: string }): Promise<void> {
    const { url, keyed, key, as } = p ?? {};
    const parsed = typeof url === "string" ? parseModelTarget(url) : undefined;
    if (!parsed ||
        (keyed !== undefined && keyed !== "door" && keyed !== "trial" && keyed !== "missing") ||
        (key !== undefined && (keyed !== "door" || typeof key !== "string" || !MODEL_KEY.test(key))) ||
        (as !== undefined && (typeof as !== "string" || !pinOf(as) || keyed === "trial")) ||
        (parsed.unix && keyed === "trial")) {
      throw new Error("invalid model choice");
    }
    const { base, unix } = parsed, later = keyed !== undefined, trial = keyed === "trial", missing = keyed === "missing";
    await this.#serveModel();
    const t = this.#target;
    const sameTarget = t?.base.href === base.href && t?.unix?.name === unix?.name;
    // (the same choice said again; an address the computer was told keeps the pin that was found for it)
    if (sameTarget && t.later === later && t.trial === trial && !!t.missing === missing && (as === undefined || t.as === as)) {
      // An unlock wakes the requests waiting for this very address. A repeated trial keeps the key it was lent.
      if (!trial && this.#key !== key) this.#setKey(key);
      return;
    }
    this.#letGo();
    // (the same address the computer was told, said again: what was found for it stays its pin)
    const found = as === undefined && sameTarget && !t!.trial && !trial ? t!.as : as;
    const lent = this.#lent()?.href;
    this.#target = { base, ...(unix ? { unix } : {}), later, trial, ...(missing ? { missing } : {}), ...(found ? { as: found } : {}) };
    this.#setKey(key);
    this.#onTrial(lent);
  }

  /**
   * Multi-provider model profiles from the door (SPEC: Agent Graph Studio): each profile has its own 128-bit
   * capability token, upstream URL, pin, optional in-memory API key, and per-provider concurrency/hourly caps.
   * Preserves unchanged profiles so keep-alive connections stay warm across edits to unrelated providers.
   */
  async setProfiles(list: ModelProfile[]): Promise<void> {
    // A complete snapshot contains providers and active runs. Remove obsolete capabilities atomically.
    if (!Array.isArray(list) || list.length > 128) throw new Error("invalid model profiles");
    const next = new Map<string, ProfileState>(), tokens = new Set(this.#words);
    const byProvider = new Map(Array.from(this.#profiles.values(), (p) => [p.id, p]));
    for (const p of list) {
      const parsed = p && typeof p.url === "string" ? parseModelTarget(p.url) : undefined;
      if (
        !p || typeof p.id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(p.id) ||
        typeof p.token !== "string" || !WORD.test(p.token) || tokens.has(p.token) ||
        (p.runId !== undefined && (typeof p.runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(p.runId) || p.allowedModel === undefined)) ||
        (p.allowedModel !== undefined && (typeof p.allowedModel !== "string" || !/^[\x21-\x7e]{1,200}$/.test(p.allowedModel))) ||
        !parsed ||
        (p.keyed !== undefined && p.keyed !== "door" && p.keyed !== "trial" && p.keyed !== "missing") ||
        (p.key !== undefined && (p.keyed !== "door" || typeof p.key !== "string" || !MODEL_KEY.test(p.key))) ||
        (p.as !== undefined && (typeof p.as !== "string" || !pinOf(p.as) || p.keyed === "trial")) ||
        (parsed.unix && p.keyed === "trial")
      ) {
        throw new Error("invalid model profile entry");
      }
      const { base, unix } = parsed;
      const later = p.keyed !== undefined, trial = p.keyed === "trial", missing = p.keyed === "missing";
      const local = p.local === true || !!unix || p.as === "unix" || (p.as !== undefined && isPrivateAddress(p.as));
      const maxConcurrent = Number.isSafeInteger(p.maxConcurrent) && (p.maxConcurrent as number) >= 1 && (p.maxConcurrent as number) <= 256
        ? (p.maxConcurrent as number)
        : (local ? 128 : LIMITS.model);
      // (a gateway told to count none, IO_MODEL_HOURLY=0, counts none for a local model either)
      const hourly = Number.isSafeInteger(p.hourly) && (p.hourly as number) >= 1 && (p.hourly as number) <= 600_000
        ? (p.hourly as number)
        : (local && LIMITS.hourly ? 60_000 : LIMITS.hourly);
      const slot = p.runId === undefined ? p.id : `run:${p.runId}`;
      if (next.has(slot)) throw new Error("duplicate model profile");
      tokens.add(p.token);
      const prev = this.#profiles.get(slot), provider = byProvider.get(p.id);
      if (
        prev && prev.id === p.id && prev.token === p.token && prev.allowedModel === p.allowedModel &&
        prev.base.href === base.href && prev.unix?.name === unix?.name && prev.local === local &&
        prev.later === later && prev.trial === trial && !!prev.missing === missing &&
        prev.pin === p.as && prev.key === p.key && prev.maxConcurrent === maxConcurrent && prev.hourly === hourly
      ) {
        next.set(slot, prev);
      } else {
        next.set(slot, {
          id: p.id,
          allowedModel: p.allowedModel,
          pin: p.as,
          token: p.token,
          base,
          ...(unix ? { unix } : {}),
          later,
          trial,
          ...(missing ? { missing: true as const } : {}),
          ...(p.as ? { as: p.as } : {}),
          ...(p.key !== undefined ? { key: p.key } : {}),
          local,
          maxConcurrent,
          hourly,
          asking: provider?.asking ?? { now: 0 },
          asked: provider?.asked ?? [],
        });
        byProvider.set(p.id, next.get(slot)!);
      }
    }
    for (const [id, prev] of this.#profiles) if (next.get(id) !== prev) this.#letGoFor(prev);
    const lent = this.#lent()?.href;
    this.#profiles = next;
    this.#onTrial(lent);
    if (next.size > 0) await this.#serveModel();
  }

  /** The trial's address, while anything here is on the trial: the model, or a provider's profile. */
  #lent(): URL | undefined {
    if (this.#target?.trial) return this.#target.base;
    for (const p of this.#profiles.values()) if (p.trial) return p.base;
    return undefined;
  }

  /**
   * After the model or the profiles changed, with the trial's address as it was before: nothing of a trial that is
   * asked no more is kept (its key, its refusal, the next asking), and one that is asked from now on is asked for a key.
   */
  #onTrial(was?: string): void {
    const at = this.#lent()?.href, moved = at !== was;
    if (moved) {
      clearTimeout(this.#renew);
      this.#refused = undefined;
      this.#trialKey = undefined;
    }
    if (this.#trialKey === undefined) this.trialAgain(moved);
  }

  /**
   * The secrets that are bound to a host, as the door says them from now on: all of them, each time. One that is as
   * it was stays the same binding; one that changed is another, and a request for the one before is not sent (`#carry`).
   */
  secrets(list: BoundSecret[]): void {
    const next = new Map<string, BoundSecret>();
    for (const s of list) {
      const was = this.#bound.get(s.name);
      next.set(s.name, was && JSON.stringify(was) === JSON.stringify(s) ? was : s);
    }
    this.#bound = next;
  }

  /**
   * A request with a bound secret, from the sandbox of the person's own agent: `/<NAME>-<word>/<path>` is the same
   * request for `https://<host>/<path>`, with the secret added on this side. Only with the word the door made for
   * that secret, which only the agent's own programs are told (one without it is answered as a name that is not
   * kept); only beneath the secret's prefix; only to an address of the public internet. The request's target is
   * judged as it was sent, before anything makes another of it, and sent on as it was judged.
   */
  async #carry(req: Request, answered: Promise<void>): Promise<Response> {
    const no = (status: number, text: string) => new Response(text, { status });
    // (methods for looking at the way itself: one would have the host say back what was sent, the secret with it)
    const method = req.method.toUpperCase();
    if (method === "TRACE" || method === "CONNECT") return no(405, "a secret is not sent with TRACE or CONNECT");
    const size = req.headers.get("content-length");
    if (size !== null && !/^[0-9]{1,15}$/.test(size)) return no(400, "a request says its length once, or not at all");
    // the target as it came: what follows the scheme and the authority (the runtime gives it as it was sent)
    const raw = req.url.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/, ""), q = raw.indexOf("?");
    const path = q < 0 ? raw : raw.slice(0, q), query = q < 0 ? "" : raw.slice(q);
    const m = /^\/([A-Z][A-Z0-9_]{0,63})-([A-Za-z0-9_-]{22})(\/.*)?$/.exec(path), secret = m ? this.#bound.get(m[1]) : undefined;
    // (the word is compared in a time that does not tell how much of it was right; a name not kept is compared too)
    if (!m || !same(m[2], secret?.cap ?? "AAAAAAAAAAAAAAAAAAAAAA") || !secret) return no(404, "no secret of that name is kept for a host");
    const rest = m[3] ?? "/", parts = rest.split("/");
    // no segment of dots only, anywhere; and beneath a prefix, the plain spelling only (as the model's path): what
    // someone on the way could decode into another path is not asked
    const plain = !/[%\\;]/.test(rest) && !rest.includes("//");
    if (parts.some((p) => /^\.+$/.test(p)) || (secret.prefix !== "/" && (!plain || !rest.startsWith(secret.prefix)))) {
      return no(403, `${secret.name} is for ${secret.host}${secret.prefix} and nothing beside it`);
    }
    if (this.#using >= LIMITS.secrets) return no(503, "many requests with a secret are under way: ask again");
    this.#using++;
    // (whoever asked and went away is not answered at the host's expense: the request ends with them, wherever it is:
    // the name's lookup, the connection, the handshake, the answer)
    const gone = new AbortController();
    void answered.catch(() => gone.abort()).finally(() => (this.#using--, gone.abort()));
    const up = await this.#reach(secret.host, gone.signal);
    if (!up) return no(502, `${secret.host} could not be reached`);
    try {
      return await exchange(up, req, rest + query, secretUpstream(secret), gone.signal, () => this.#bound.get(secret.name) === secret);
    } catch (e) {
      shut(up);
      // (removed or changed while this request was on its way: what it was for is not kept any more)
      if (e instanceof Changed) return no(404, "no secret of that name is kept for a host");
      return no(502, `${secret.host} did not answer as a web server does`);
    }
  }

  /**
   * A connection to a secret's host: its name is asked of the computer's resolver here, and the connection is made
   * to the first of its addresses that is the public internet's by its number (judged where the connection is made,
   * as for everything a sandbox reaches); then TLS under the host's name. `gone` ends it wherever it is.
   */
  async #reach(host: string, gone: AbortSignal): Promise<Deno.TlsConn | undefined> {
    const q = nameQuestion(host), answer = q && await this.#lookUp(q, gone);
    if (!q || !answer || answer.length < 12 || answer[0] !== q[0] || answer[1] !== q[1] || !(answer[2] & 0x80)) return undefined;
    const ip = addresses(answer).find((a) => {
      const n = address(a);
      return n !== undefined && isPublic(n) && !this.#own.has(a);
    });
    const way = ip === undefined ? undefined : this.#o.dial ? this.#o.dial(ip, 443) : { hostname: ip, port: 443 };
    const tcp = way && !gone.aborted ? await this.#dial(way, LIMITS.connect, gone) : undefined;
    if (!tcp) return undefined;
    let tls: Deno.TlsConn | undefined;
    const end = () => shut(tls ?? tcp), late = setTimeout(end, LIMITS.connect);
    gone.addEventListener("abort", end, { once: true });
    try {
      tls = await Deno.startTls(tcp as Deno.TcpConn, { hostname: host, caCerts: this.#o.ca, alpnProtocols: ["http/1.1"] });
      await tls.handshake();
      if (gone.aborted) throw new Error("nobody waits for it");
      return tls;
    } catch {
      end();
      return undefined;
    } finally {
      clearTimeout(late);
      gone.removeEventListener("abort", end);
    }
  }

  /**
   * A connection to the person's model (SPEC §12): made here, to an address judged here. `as`: the pin. `public`:
   * the name is asked of the computer's own name service now, and the connection goes to the first of its addresses
   * that is the public internet's and none of the computer's own. An address: the connection goes to that address and
   * no other, whatever the name says. None (a look, or an address the computer was told): wherever the name leads
   * now. An `https` address is asked under TLS for its name. Gives the connection and what the address was found to
   * be; nothing: it could not be reached there.
   */
  async #toModel(
    base: URL,
    as: string | undefined,
    gone: AbortSignal,
    unix?: ModelTarget["unix"],
  ): Promise<{ up: Deno.Conn; as: string } | undefined> {
    if (unix) {
      if ((as !== undefined && as !== "unix") || gone.aborted) return undefined;
      const bare = this.#loopModel || Deno.build.os === "darwin";
      const dir = this.#o.modelsDir ?? (bare && this.#o.private ? join(dirname(this.#o.private), "models") : "/run/io-models");
      if (!dir || Deno.build.os === "windows") return undefined;
      let path: string;
      try {
        // Remove trailing slashes and dots before lstat so they cannot dereference a directory symlink.
        const root = resolve(dir);
        path = join(root, `${unix.name}.sock`);
        if (root === "/" || bytes.encode(path).length > (Deno.build.os === "darwin" ? 103 : 107)) return undefined;
        const folder = await Deno.lstat(root);
        if (folder.isSymlink || !folder.isDirectory || folder.mode === null || (folder.mode & 0o7777) !== 0o700) return undefined;
        const entry = await Deno.lstat(path);
        if (entry.isSymlink || !entry.isSocket) return undefined;
      } catch {
        return undefined;
      }
      const up = await this.#dial({ transport: "unix", path }, LIMITS.connect, gone);
      return up ? { up, as: "unix" } : undefined;
    }
    if (as === "unix") return undefined;
    const host = base.hostname.replace(/^\[|\]$/g, "").toLowerCase(), secure = base.protocol === "https:", port = base.port ? +base.port : secure ? 443 : 80;
    const kind = (ip: string) => {
      const n = address(ip), six = n === undefined ? address6(ip) : undefined;
      return (n !== undefined ? isPublic(n) : !!six && isPublic6(six)) && !this.#own.has(ip) ? "public" : ip;
    };
    let ip: string | undefined;
    if (as !== undefined && as !== "public") {
      // (a pin is an address, and is called as one: what is none is never handed on, where it would be a name)
      if (address(as) === undefined && address6(as) === undefined) return undefined;
      ip = as;
    } else {
      // every address the name has now: itself, if it is one; else what the computer's own name service says
      const all = address(host) !== undefined || address6(host) ? [host] : await this.#named(host, gone);
      ip = as === "public" ? all.find((a) => kind(a) === "public") : all[0];
    }
    if (ip === undefined || gone.aborted) return undefined;
    const way = this.#o.dial ? this.#o.dial(ip, port) : { hostname: ip, port };
    const tcp = way && await this.#dial(way, LIMITS.connect, gone);
    if (!tcp) return undefined;
    const found = kind(ip);
    if (!secure) return { up: tcp, as: found };
    let tls: Deno.TlsConn | undefined;
    const end = () => shut(tls ?? tcp), late = setTimeout(end, LIMITS.connect);
    gone.addEventListener("abort", end, { once: true });
    try {
      tls = await Deno.startTls(tcp as Deno.TcpConn, { hostname: host, caCerts: this.#o.ca, alpnProtocols: ["http/1.1"] });
      await tls.handshake();
      if (gone.aborted) throw new Error("nobody waits for it");
      return { up: tls, as: found };
    } catch {
      end();
      return undefined;
    } finally {
      clearTimeout(late);
      gone.removeEventListener("abort", end);
    }
  }

  /**
   * The addresses a model's name has now, as the computer's own name service says them (its hosts file, mDNS, DNS:
   * whatever the person's computer is set up with, which every program on it goes by): IPv4 and IPv6, each in its
   * one spelling. What comes back is judged and pinned like any address (above): the pin, not the service, is what a
   * connection is held to. None: it has none, or was not answered in time.
   */
  async #named(name: string, gone: AbortSignal): Promise<string[]> {
    if (!/^[a-z0-9_.-]{1,253}$/.test(name) || gone.aborted) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const asked = this.#o.lookup ? this.#o.lookup(name) : systemLookup(name, { all: true }).then((all) => all.map((a) => a.address.toLowerCase()));
    const late = new Promise<string[]>((none) => timer = setTimeout(() => none([]), LIMITS.names));
    try {
      return (await Promise.race([asked.catch(() => []), late])).filter((a) => address(a) !== undefined || !!address6(a));
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Connections to the person's model that were judged when they were made and have carried a whole answer: kept a
   * short while for the next question to the same model. A kept one's other end cannot change, so it stays what it
   * was judged to be; one is used only for the choice it was made under (`for`), and all of them end when the door
   * says another model.
   */
  #isLiveTarget(t: object): boolean {
    if (this.#stop.signal.aborted) return false;
    if (this.#target === t) return true;
    for (const p of this.#profiles.values()) if (p === t) return true;
    return false;
  }

  #kept: { up: Deno.Conn; for: object; timer: ReturnType<typeof setTimeout> }[] = [];
  #keep(up: Deno.Conn, t: object): void {
    const cap = this.#profiles.size ? LIMITS.kept * Math.min(8, this.#profiles.size + 1) : LIMITS.kept;
    if (!this.#isLiveTarget(t) || this.#kept.length >= cap) return shut(up);
    const k = { up, for: t, timer: setTimeout(() => (this.#kept.splice(this.#kept.indexOf(k), 1), shut(up)), LIMITS.keep) };
    Deno.unrefTimer(k.timer);
    this.#kept.push(k);
  }
  #take(t: object): Deno.Conn | undefined {
    const i = this.#kept.findLastIndex((k) => k.for === t);
    if (i < 0) return undefined;
    const [k] = this.#kept.splice(i, 1);
    clearTimeout(k.timer);
    return k.up;
  }
  #letGo(): void {
    for (const k of this.#kept.splice(0)) (clearTimeout(k.timer), shut(k.up));
  }
  #letGoFor(t: object): void {
    for (let i = this.#kept.length - 1; i >= 0; i--) {
      if (this.#kept[i].for === t) {
        const [k] = this.#kept.splice(i, 1);
        clearTimeout(k.timer);
        shut(k.up);
      }
    }
  }

  #setKey(key?: string): void {
    this.#key = key;
    this.#came.own?.resolve();
    this.#came.own = undefined;
  }

  #renew?: ReturnType<typeof setTimeout>;
  #again = -Infinity;
  /** Why the trial would not lend its key, the last time it was asked (nothing: it lent one, or has not answered). */
  #refused?: { status: number; error: string; ended: boolean };

  /**
   * A question for the trial's model while the trial will not lend its key, and says why that lasts (SPEC §18): told
   * at once, in the shape of the API it asked. An ended trial, or none lent, as a quota (429, `insufficient_quota`),
   * which a harness does not ask again for; the rest as what passes (the door asks the trial again by itself).
   */
  #trialRefusal(path: string): Response | undefined {
    const no = this.#refused;
    if (!no || this.#trialKey !== undefined) return undefined;
    const own = "Connect a model of your own to go on: in the app's settings, in the line that shows the model.";
    const [status, kind, message, retry] = no.ended ? [429, "quota", `The trial model this box was lent has ended (${no.error}): it does not renew. ${own}`, 0]
      : no.status === 404 ? [429, "quota", `The service this box was set up with lends no trial model. ${own}`, 0]
      : no.status === 400 ? [503, "down", `The trial would not lend its key (${no.error}): this computer's clock may be more than ten minutes off. Io asks again by itself.`, 60]
      : no.status === 429 ? [429, "rate", `The trial lends no new name's key from this place today (${no.error}). Io asks again by itself.`, 3600]
      : no.status === 403 ? [503, "down", `The trial would not lend its key (${no.error}). Io asks again by itself.`, 60]
      : [0, "", "", 0];
    if (!status) return undefined;
    // (Anthropic's shape where Anthropic's API was asked; OpenAI's for the other two)
    const anthropic = /\/messages$/.test(path), types: Record<string, [string, string, string]> = {
      quota: ["rate_limit_error", "insufficient_quota", "insufficient_quota"],
      rate: ["rate_limit_error", "requests", "rate_limit_exceeded"],
      down: ["overloaded_error", "server_error", "unavailable"],
    };
    const [a, o, code] = types[kind as string];
    const body = anthropic ? { type: "error", error: { type: a, message, ...(kind === "quota" ? { code } : {}) } } : { error: { message, type: o, code } };
    return Response.json(body, { status: anthropic && status === 503 ? 529 : status as number, headers: retry ? { "retry-after": String(retry) } : {} });
  }
  /** Asks the door for a request signed for the trial's key (at most once in ten seconds, unless `now`). */
  trialAgain(now = false): void {
    if (!this.#lent() || (!now && performance.now() - this.#again < 10_000)) return;
    this.#again = performance.now();
    this.#o.said?.("trial again");
  }

  /**
   * Public pin for trial endpoints outside loopback so a hostile or rebinding DNS entry for the trial host
   * cannot steer the gateway to loopback, RFC1918, link-local, or host interface addresses.
   */
  #trialPin(url: URL): string | undefined {
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "::1" || host === "localhost" ? undefined : "public";
  }

  /**
   * A request for the trial's key, signed by the door (SPEC §18): sent to the trial over `#toModel` + `exchange`
   * (checked/pinned dial, no redirects, bounded 64 KiB body), whose key is then what the trial is asked with
   * (`#trialKey`), in this memory and nowhere else; an hour before its day is over the door is asked for the next.
   * One that gives the key up is sent also when nothing here is on the trial any more.
   */
  async trialKey(body: string): Promise<void> {
    const drop = /"drop":true/.test(body), at = this.#lent() ?? (drop ? this.#lender : undefined), had = this.#trialKey;
    if (!at) return drop ? this.#o.said?.("trial dropped 0") : undefined; // (none was lent here)
    this.#lender = at;
    const url = new URL(`${at.href.replace(/\/$/, "")}/key`);
    const gone = AbortSignal.timeout(30_000);
    let up: Deno.Conn | undefined;
    let r: Response;
    let said: Record<string, unknown> | undefined;
    try {
      const way = await this.#toModel(url, this.#trialPin(url), gone);
      if (!way) throw new Error(`could not reach ${url.host}`);
      up = way.up;
      const bodyBytes = bytes.encode(body);
      const req = new Request(url.href, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(bodyBytes.length) },
        body: bodyBytes,
      });
      r = await exchange(up, req, url.pathname + url.search, {
        host: url.host,
        drop: new Set(["accept-encoding", "cookie"]),
        add: [latin1("accept-encoding: identity\r\n")],
        head: 30_000,
      }, gone, () => true);
      // Cap the trial /key response body to 64 KiB so a misbehaving endpoint cannot exhaust gateway memory.
      const reader = r.body?.getReader(), parts: Uint8Array[] = [];
      let size = 0;
      for (let p = await reader?.read(); p && !p.done; p = await reader!.read()) {
        if ((size += p.value.length) > 65_536) {
          void reader?.cancel().catch(() => {});
          parts.length = 0;
          break;
        }
        parts.push(p.value);
      }
      if (parts.length) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(joined(parts)));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) said = parsed as Record<string, unknown>;
        } catch { /* not JSON */ }
      }
    } catch (e) {
      // (it did not go through: that key lapses with its day at the trial. Here it is given up all the same, as
      // the door signed for: this gateway asks the trial no more with it)
      if (drop) {
        if (this.#trialKey === had) this.#trialKey = undefined;
        return this.#o.said?.("trial dropped 0");
      }
      if (this.#lent()?.href !== at.href) return;
      return this.#o.said?.(`trial no 0 ${JSON.stringify({ error: (e as Error).message.slice(0, 200) })}`);
    } finally {
      if (up) shut(up);
    }
    // (a key given up, as the door signed for it: the trial knows it no more, and this gateway asks it no more)
    if (drop) {
      if (this.#trialKey === had) this.#trialKey = undefined;
      return this.#o.said?.(`trial dropped ${r.status}`);
    }
    // A reply belongs to the trial that was asked, including when the service refused it.
    if (this.#lent()?.href !== at.href) return;
    const key = said?.key, until = said?.until;
    if (r.status !== 200 || typeof key !== "string" || !MODEL_KEY.test(key) || !Number.isSafeInteger(until)) {
      // (with the last time the trial took for the name, where it says it: the door signs one later than that; and
      // that the name's trial ended, where it says so: then the door asks no more)
      const ended = said?.ended === true;
      const why = { error: String(said?.error ?? "").slice(0, 200), ...(Number.isSafeInteger(said?.at) ? { at: said!.at } : {}), ...(ended ? { ended } : {}) };
      // (kept, while there is no key: a question for the model is told why at once, in its API's own shape)
      this.#refused = { status: r.status, error: why.error, ended };
      return this.#o.said?.(`trial no ${r.status} ${JSON.stringify(why)}`);
    }
    this.#refused = undefined;
    this.#trialKey = key;
    this.#came.trial?.resolve();
    this.#came.trial = undefined;
    clearTimeout(this.#renew);
    const left = (until as number) - Date.now() - 3600_000;
    this.#renew = setTimeout(() => this.trialAgain(true), Math.max(60_000, Math.min(left, 2 ** 31 - 1)));
    Deno.unrefTimer(this.#renew);
    const { key: _, ...offer } = said!;
    this.#o.said?.(`trial ok ${JSON.stringify(offer)}`);
  }

  /**
   * The key a question is asked with: the trial's for the trial, and the model's own for that, never the one for the
   * other. None if the model has none; null if it has not come in time (the vault is locked, the trial has lent none).
   */
  async #keyNow(of: "own" | "trial"): Promise<string | undefined | null> {
    const key = () => of === "trial" ? this.#trialKey : this.#key;
    if (key() !== undefined || (of === "own" && !this.#target?.later)) return key();
    const came = this.#came[of] ??= Promise.withResolvers<void>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([came.promise, new Promise((r) => timer = setTimeout(r, LIMITS.locked))]);
    clearTimeout(timer);
    return key() ?? null;
  }

  #profileFull(p: ProfileState, now: number): number {
    if (!p.hourly) return 0;
    const cutoff = Math.floor(now / MINUTE) - 60;
    while (p.asked.length && p.asked[0].minute <= cutoff) p.asked.shift();
    const total = p.asked.reduce((n, b) => n + b.times, 0);
    if (total < p.hourly) return 0;
    const oldest = p.asked[0]?.minute ?? Math.floor(now / MINUTE);
    return Math.max(MINUTE, (oldest + 61) * MINUTE - now);
  }

  #matchProfile(keys: string[]): ProfileState | undefined {
    if (!keys.length || !this.#profiles.size) return undefined;
    for (const p of this.#profiles.values()) {
      if (keys.every((k) => same(k, p.token))) return p;
    }
    return undefined;
  }

  async #askProfile(p: ProfileState, req: Request, answered: Promise<void>): Promise<Response> {
    const method = req.method.toUpperCase();
    if (method === "TRACE" || method === "CONNECT") return new Response("a model is not asked with TRACE or CONNECT", { status: 405 });
    const reqSize = req.headers.get("content-length");
    if (reqSize !== null && !/^[0-9]{1,15}$/.test(reqSize)) return new Response("a request says its length once, or not at all", { status: 400 });
    const base = p.base;
    let from: URL;
    try {
      from = new URL(req.url);
    } catch {
      return new Response("not an address", { status: 400 });
    }
    const typed = base.pathname.replace(/\/$/, ""), under = p.trial || /\/v[0-9]/.test(typed) ? typed : `${typed}/v1`, path = from.pathname;
    const plain = !/[%\\;]/.test(path) && !path.split("/").some((part) => /^\.+$/.test(part)) && !path.includes("//");
    const atRoot = typed === "" || /^\/v[0-9]+$/.test(typed);
    const served = !p.trial && atRoot && method === "GET" && from.search === "" && (path === "/props" || path === "/api/ps");
    if (!served && (!plain || (path !== under && !path.startsWith(under + "/")))) return new Response("not the model's address", { status: 404 });
    if (p.allowedModel !== undefined) {
      const generation = method === "POST" && /\/(?:chat\/completions|completions|responses|messages)\/?$/i.test(path);
      const discovery = method === "GET" && (served || path === `${under}/models` || path === `${under}/models/`);
      if (!generation && !discovery) {
        return new Response("this run token may only call generation endpoints for its assigned model", { status: 403 });
      }
      if (generation) {
        if (p.asking.now >= p.maxConcurrent) return new Response(`provider ${p.id} is busy: ask again`, { status: 503 });
        p.asking.now++;
        try {
          const checked = await scopedRequest(req, p.allowedModel);
          if (checked instanceof Response) return checked;
          req = checked;
        } finally {
          p.asking.now--;
        }
      }
    }
    // The provider's own measure for an hour, and the box's, which every provider outside this network shares with
    // the box's model.
    const measured = (at: number): Response | undefined => {
      const wait = this.#profileFull(p, at);
      if (wait) {
        return new Response(`provider ${p.id} reached its hourly limit (${p.hourly}): ask again in ${minutes(wait)}`, { status: 429, headers: { "retry-after": `${Math.ceil(wait / 1000)}` } });
      }
      return p.local ? undefined : this.#over(at);
    };
    const over = measured(this.#now());
    if (over) return over;
    if (p.asking.now >= p.maxConcurrent) return new Response(`provider ${p.id} is busy: ask again`, { status: 503 });
    if (p.missing) return new Response(`the key for provider ${p.id} is no longer kept on this computer: update it in Model settings`, { status: 503 });
    let key: string | undefined;
    if (p.trial) {
      const refused = this.#trialRefusal(path);
      if (refused) return refused;
      const got = await this.#keyNow("trial");
      if (got === null) return (this.trialAgain(), new Response("the trial model's key has not come yet: ask again in a minute", { status: 503, headers: { "retry-after": "60" } }));
      key = got;
    } else if (p.later && p.key === undefined) {
      return new Response("locked: the provider's key is in this computer's vault, which is locked", { status: 503 });
    } else {
      key = p.key;
    }
    if (!this.#isLiveTarget(p)) return new Response("the provider configuration changed just now: ask again", { status: 503, headers: { "retry-after": "1" } });
    // (measured again as it sets out: questions that waited for the trial's key together do not pass an hour's
    // measure together when it comes)
    const now = this.#now(), late = measured(now);
    if (late) return late;
    if (p.asking.now >= p.maxConcurrent) return new Response(`provider ${p.id} is busy: ask again`, { status: 503 });
    const ways = ["authorization", "x-api-key", "api-key"].filter((h) => req.headers.has(h));
    const gone = new AbortController();
    const { asking } = p; // (the count itself: a provider changed meanwhile goes on with the same one)
    asking.now++;
    void answered.catch(() => gone.abort()).finally(() => asking.now--);
    count(p.asked, now);
    if (!p.local) count(this.#asked, now);
    this.#use().asked++;
    if (!p.trial) return await this.#askOwn(p, req, path + from.search, key, ways, gone.signal);
    return await this.#askTrial(p, req, path + from.search, key, ways, gone.signal, false);
  }

  async #ask(req: Request, answered: Promise<void>): Promise<Response> {
    // Check multi-provider profile capability tokens first (credential-less Tier 0/1/2 routing).
    const keys = ["authorization", "x-api-key", "api-key"].flatMap((h) => {
      const v = req.headers.get(h);
      return v === null ? [] : [h === "authorization" ? /^Bearer (\S+)$/i.exec(v)?.[1] ?? "" : v];
    });
    const prof = this.#matchProfile(keys);
    if (prof) return await this.#askProfile(prof, req, answered);

    const t = this.#target;
    if (!t) return new Response("no model is set for this box", { status: 404 });
    const method = req.method.toUpperCase();
    if (method === "TRACE" || method === "CONNECT") return new Response("a model is not asked with TRACE or CONNECT", { status: 405 });
    const reqSize = req.headers.get("content-length");
    if (reqSize !== null && !/^[0-9]{1,15}$/.test(reqSize)) return new Response("a request says its length once, or not at all", { status: 400 });
    const base = t.base;
    let from: URL;
    try {
      from = new URL(req.url);
    } catch {
      return new Response("not an address", { status: 400 }); // (a request whose own words make no address)
    }
    // Under the person's path, in its plain spelling: a path that would leave it once someone on the way decodes
    // it (an encoded dot or slash, a backslash, a segment of dots, a parameter after a segment) is not asked.
    // Of the person's own model, its API and nothing else of its server: the versioned root the look asked (the
    // address itself where it already names a version segment such as /v1 or /v1beta/openai, else `/v1` under it).
    // The trial's is its own service's to keep.
    const typed = base.pathname.replace(/\/$/, ""), under = t.trial || /\/v[0-9]/.test(typed) ? typed : `${typed}/v1`, path = from.pathname;
    const plain = !/[%\\;]/.test(path) && !path.split("/").some((part) => /^\.+$/.test(part)) && !path.includes("//");
    // ...and two questions of how the model is served, read-only and with no query, at the root of its server beside
    // that path: llama.cpp's own words and Ollama's, which Io's runner sizes the agents' programs by (SPEC §12, §13).
    // Never for the trial, and only when the model lives at the server's own root (not a tenant subpath on a shared proxy).
    const atRoot = typed === "" || /^\/v[0-9]+$/.test(typed);
    const served = !t.trial && atRoot && method === "GET" && from.search === "" && (path === "/props" || path === "/api/ps");
    if (!served && (!plain || (path !== under && !path.startsWith(under + "/")))) return new Response("not the model's address", { status: 404 });
    // Only with the word the door gave a harness in the key's place (one for each network, made at each start of the
    // door), in each of the key's headers the request sends: what else shares a sandbox's network (its browser, the
    // service of the shared folder) is not given that word, and does not ask the model. Refused at once, and not counted.
    if (!keys.length || !keys.every((k) => this.#words.some((w) => same(k, w)))) {
      return new Response("the model is asked with the word this box gave its harness in the key's place (IO_MODEL_KEY)", { status: 401 });
    }
    const now = this.#now(), over = this.#over(now);
    if (over) return over;
    // (so many questions at once, from all sandboxes together: one connection can carry many, and each is a
    // connection of the gateway's own to the model)
    if (this.#asking >= LIMITS.model) return new Response("the model is asked a lot at once: ask again", { status: 503 });
    // (the trial would not lend its key, for a reason that lasts: told at once, and why)
    const refused = t.trial ? this.#trialRefusal(path) : undefined;
    if (refused) return refused;
    // (it takes a key, and none is kept any more: said at once, and what the person does about it)
    if (t.missing) return new Response("the model's key is no longer kept on this computer: give it again in the app's settings, in the line that shows the model", { status: 503 });
    // (its key is the door's to give: while the vault is locked, a question waits a little, then is told so)
    const key = await this.#keyNow(t.trial ? "trial" : "own");
    // (the box's model was changed while this waited for its key: asked again, it goes to the model as it is now)
    if (this.#target !== t) return new Response("the box's model was changed just now: ask again", { status: 503, headers: { "retry-after": "1" } });
    if (key === null) {
      if (t.trial) return (this.trialAgain(), new Response("the trial model's key has not come yet (the service that lends it is not answering): ask again in a minute", { status: 503, headers: { "retry-after": "60" } }));
      return new Response("locked: the model's key is in this computer's vault, which is locked (the computer started again, and none of the person's devices has been back since)", { status: 503 });
    }
    // Re-check the hour's measure and concurrency after awaiting key arrival, so queued requests cannot burst past
    // LIMITS.hourly or LIMITS.model on unlock: each that waited is measured as it sets out, against those before it.
    const set = this.#now(), late = this.#over(set);
    if (late) return late;
    if (this.#asking >= LIMITS.model) return new Response("the model is asked a lot at once: ask again", { status: 503 });
    // The key goes the way the harness sent the word it was given in the key's place (models take their key in one
    // of three headers); if it sent none, the usual way.
    const ways = ["authorization", "x-api-key", "api-key"].filter((h) => req.headers.has(h));
    // (whoever asked and went away is not answered at the model's expense: the question ends with them)
    const gone = new AbortController();
    this.#asking++;
    void answered.catch(() => gone.abort()).finally(() => this.#asking--);
    // (a question counts from the moment the gateway sets out with it, before it is sent and whatever becomes of
    // it: a model that is not reached, or an asker who has gone, was a question all the same)
    count(this.#asked, set);
    this.#use().asked++;
    if (!t.trial) return await this.#askOwn(t, req, path + from.search, key, ways, gone.signal);
    return await this.#askTrial(t, req, path + from.search, key, ways, gone.signal, true);
  }

  /**
   * A question for the trial model over `#toModel` + `exchange` (pinned/public dial outside loopback, zero redirects,
   * never trusting plain `fetch()` DNS resolution). Handles key renewal when the trial rejects an expired key.
   */
  async #askTrial(
    t: ModelTarget,
    req: Request,
    target: string,
    key: string | undefined,
    ways: string[],
    gone: AbortSignal,
    guidance: boolean,
  ): Promise<Response> {
    const base = t.base;
    const add = !key ? [] : (ways.length ? ways : ["authorization"]).flatMap((h) => [latin1(`${h}: ${h === "authorization" ? "Bearer " : ""}`), bytes.encode(key), CRLF]);
    add.push(latin1("accept-encoding: identity\r\n"));
    const to: Upstream = {
      host: base.host,
      drop: new Set(["authorization", "x-api-key", "api-key", "cookie", "accept-encoding"]),
      add,
    };
    const way = await this.#toModel(base, this.#trialPin(base), gone);
    if (!way) {
      return new Response(
        `the model at ${base.host} could not be reached${guidance ? ": start it again, or choose another model in the app's settings" : ""}`,
        { status: 502 },
      );
    }
    try {
      const r = await exchange(way.up, req, target, to, gone, () => this.#isLiveTarget(t));
      // (the trial does not know this key: it was replaced, or is a day old. The next is asked for at once, and the
      // harness, told to ask again, is answered with it)
      if (r.status === 401 && r.headers.get("io-trial") === "unknown") {
        void r.body?.cancel().catch(() => {});
        if (this.#trialKey === key) this.#trialKey = undefined;
        this.trialAgain(true);
        return new Response("the trial model's key is being renewed: ask again in a moment", { status: 503, headers: { "retry-after": "2" } });
      }
      const out = new Headers(r.headers);
      for (const h of ["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"]) out.delete(h);
      const counted = new TransformStream<Uint8Array, Uint8Array>({ transform: (piece, on) => (this.#use().bytes += piece.length, on.enqueue(piece)) });
      return new Response(r.body?.pipeThrough(counted), { status: r.status, headers: out });
    } catch (e) {
      shut(way.up);
      if (e instanceof Changed) return new Response("the box's model was changed just now: ask again", { status: 503, headers: { "retry-after": "1" } });
      return new Response(
        `the model at ${base.host} could not be reached (${(e as Error).message.slice(0, 80)})${guidance ? ": start it again, or choose another model in the app's settings" : ""}`,
        { status: 502 },
      );
    }
  }

  /**
   * A question for the person's own model, with its key in the ways the harness sent its word: on a connection made
   * and judged here (`#toModel`), or on one that was, and is kept from a question before. A kept one may have been
   * ended by the model's server meanwhile: so a question goes out on one only when all of it is at hand (it says its
   * size, and that is not much), and is asked again on a new connection where the kept one answers nothing at all.
   */
  async #askOwn(t: ModelTarget & { as?: string }, req: Request, target: string, key: string | undefined, ways: string[], gone: AbortSignal): Promise<Response> {
    const base = t.base, address = t.unix ? `unix://${t.unix.name}` : base.host;
    const add = !key ? [] : (ways.length ? ways : ["authorization"]).flatMap((h) => [latin1(`${h}: ${h === "authorization" ? "Bearer " : ""}`), bytes.encode(key), CRLF]);
    add.push(latin1("accept-encoding: identity\r\n"));
    const to: Upstream = { host: t.unix ? "localhost" : base.host, drop: new Set(["authorization", "x-api-key", "api-key", "cookie", "accept-encoding"]), add, keep: (up) => this.#keep(up, t) };
    const answered = (r: Response) => {
      const out = new Headers(r.headers);
      for (const h of ["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"]) out.delete(h);
      // (what the model answers is counted as it passes, piece by piece, for what is said of its use)
      const counted = new TransformStream<Uint8Array, Uint8Array>({ transform: (piece, on) => (this.#use().bytes += piece.length, on.enqueue(piece)) });
      return new Response(r.body?.pipeThrough(counted), { status: r.status, headers: out });
    };
    const failed = (e: unknown) =>
      e instanceof Changed
        ? new Response("the box's model was changed just now: ask again", { status: 503, headers: { "retry-after": "1" } })
        : new Response(`the model at ${address} could not be reached (${(e as Error).message.slice(0, 80)}): start it again, or choose another model in the app's settings`, { status: 502 });
    let again = req;
    // a connection kept from a question before, if this one can be asked again should it have been ended meanwhile
    const size = req.headers.get("content-length"), whole = !req.body || (size !== null && /^[0-9]{1,9}$/.test(size) && +size <= LIMITS.again);
    for (let kept = whole ? this.#take(t) : undefined; kept; kept = this.#take(t)) {
      // (all of the question, read once: it goes out on the kept connection, and again on a new one if need be)
      const body = again.body ? new Uint8Array(await again.arrayBuffer()) : undefined;
      const asked = () => new Request(req.url, { method: req.method.toUpperCase(), headers: req.headers, body });
      again = asked();
      try {
        return answered(await exchange(kept, asked(), target, to, gone, () => this.#isLiveTarget(t)));
      } catch (e) {
        shut(kept);
        if (!(e instanceof Ended) || gone.aborted) return failed(e);
      }
    }
    const way = await this.#toModel(base, t.as, gone, t.unix);
    if (!way) {
      const moved = t.as === "public" ? ` at a public address (it was one when it was set; a name that now leads to this computer or its network is not asked)` : t.as ? ` at ${t.as}` : "";
      return new Response(`the model at ${address} could not be reached${moved}: start it again, or choose another model in the app's settings`, { status: 502 });
    }
    // (an address the computer was told: what was found for it now is its pin from here on)
    if (t.as === undefined && this.#isLiveTarget(t)) t.as = way.as;
    try {
      return answered(await exchange(way.up, again, target, to, gone, () => this.#isLiveTarget(t)));
    } catch (e) {
      shut(way.up);
      return failed(e instanceof Ended ? new Error("it ended the connection") : e);
    }
  }

  /**
   * What an address the door is to set serves (§12, §18): its list of models (under its own version, `…/v1`, else
   * under `/v1`, as the recipes ask it), asked from the computer's own network (an address on the computer, or on its
   * local network, too) and nothing else of the address. A look has no key and goes where the name leads now; with
   * `as` it is asked at that pin only (a key is never sent anywhere else). Said in a few words: the status, how many
   * the list names, the first 64 of them, the one named `name` if it is among them, and what the address was found
   * to be (`as`).
   */
  async probe(q: { url: string; key?: string; name?: string; as?: string }): Promise<{ status: number; count: number; models: Served[]; named?: Served; as: string; wants?: true; https?: true } | { error: string }> {
    const gone = AbortSignal.timeout(8_000);
    let up: Deno.Conn | undefined;
    try {
      const { url, key, name } = q, parsed = parseModelTarget(url);
      if (key !== undefined && (typeof key !== "string" || !MODEL_KEY.test(key))) return { error: "invalid model key" };
      if (!parsed) return { error: "not an address" };
      const { base, unix } = parsed;
      if (key !== undefined && q.as === undefined) return { error: "a key is asked with only at the pin of its statement" };
      const way = await this.#toModel(base, q.as, gone, unix);
      if (!way) return { error: "it could not be reached" };
      up = way.up;
      const path = base.pathname.replace(/\/$/, ""), at = /\/v[0-9]/.test(path) ? `${path}/models` : `${path}/v1/models`;
      const add = key ? [latin1("authorization: Bearer "), bytes.encode(key), CRLF, latin1("x-api-key: "), bytes.encode(key), CRLF, latin1("anthropic-version: 2023-06-01\r\n")] : [];
      add.push(latin1("accept-encoding: identity\r\n"));
      const r = await exchange(up, new Request("http://model/", { headers: { accept: "application/json" } }), at, { host: unix ? "localhost" : base.host, drop: new Set(["accept-encoding"]), add, head: 8_000 }, gone, () => true);
      // (a provider's list may be long: 8 MiB of it at most is read, matching src/inside/agent.ts)
      const reader = r.body?.getReader(), parts: Uint8Array[] = [];
      let size = 0;
      for (let p = await reader?.read(); p && !p.done && size < 8 << 20; p = await reader!.read()) (parts.push(p.value), size += p.value.length);
      void reader?.cancel().catch(() => {});
      const raw = joined(parts);
      let list: unknown;
      try {
        list = r.status === 200 ? JSON.parse(new TextDecoder().decode(raw)) : undefined;
      } catch { /* none */ }
      const all = servedOf(list), named = name === undefined ? undefined : all.find((m) => m.id === name);
      const snippet = (r.status !== 200 || all.length === 0) ? new TextDecoder().decode(raw.subarray(0, 4096)) : "";
      const wantsAuth = r.status !== 401 && r.status !== 403 && (
        r.status === 407 ||
        r.headers.has("www-authenticate") ||
        (snippet !== "" && AUTH_BODY.test(snippet))
      );
      const wantsHttps = base.protocol === "http:" && (
        ((r.status === 301 || r.status === 302 || r.status === 307 || r.status === 308) && /^https:\/\//i.test(r.headers.get("location") ?? "")) ||
        (r.status === 400 && /sent to https port|https instead|ssl required|tls required/i.test(snippet))
      );
      return {
        status: r.status,
        count: all.length,
        models: all.slice(0, 64),
        ...(named ? { named } : {}),
        as: way.as,
        ...(wantsAuth ? { wants: true as const } : {}),
        ...(wantsHttps ? { https: true as const } : {}),
      };
    } catch (e) {
      return { error: (e as Error).message.slice(0, 200) };
    } finally {
      if (up) shut(up);
    }
  }

  /**
   * How long until a question for the model is passed on, in milliseconds: nothing while the hour has room. Questions
   * are counted by the minute, and a minute's count for the sixty minutes after it: so no hour, wherever it begins,
   * holds more than the measure (and a question can count for up to a minute longer than an hour).
   */
  #full(now: number): number {
    const minute = Math.floor(now / MINUTE), most = LIMITS.hourly;
    while (this.#asked.length && this.#asked[0].minute < minute - 60) this.#asked.shift();
    let left = this.#asked.reduce((sum, m) => sum + m.times, 0);
    if (!most || left < most) return 0;
    // (room again when so many of the oldest minutes have left the hour that it holds less than the measure)
    for (const m of this.#asked) if ((left -= m.times) < most) return (m.minute + 61) * MINUTE - now;
    return 0;
  }

  /**
   * The hour's measure, from all sandboxes together (the model's socket is one) and for the box's model and every
   * provider outside this network together: when so many questions were passed on within an hour, one more is not. It
   * costs nothing at the model, and is told when to ask again.
   */
  #over(now: number): Response | undefined {
    const wait = this.#full(now);
    if (!wait) return undefined;
    // (said of the count as it stands, which holds a question for up to a minute longer than an hour: not that
    // all of them fell within one hour)
    const full = `the model was asked ${times(LIMITS.hourly)}, which is this box's measure for an hour`;
    this.#use().refused++;
    // (in the door's log the first time in an hour; how many were refused is said with the hour's use)
    if (now - this.#fullSaid >= HOUR) {
      this.#fullSaid = now;
      this.#o.log?.(`gateway: ${full} (IO_MODEL_HOURLY): what the sandboxes ask it is refused until the hour has room again, in ${minutes(wait)}`);
    }
    return new Response(`${full}: ask again in ${minutes(wait)}`, { status: 429, headers: { "retry-after": `${Math.ceil(wait / 1000)}` } });
  }

  /** The hour of the model's use that is being counted for the log (one that is over is said first, and a new one begun). */
  #use(): { asked: number; bytes: number; refused: number } {
    this.#tell();
    return this.#hour ??= { until: this.#now() + HOUR, asked: 0, bytes: 0, refused: 0 };
  }

  /** Says an hour's use of the model when that hour is over: looked at every minute, and before anything is added to it. */
  #tell(): void {
    const h = this.#hour;
    if (!h || this.#now() < h.until) return;
    this.#hour = undefined;
    const refused = h.refused ? `; ${h.refused} more ${h.refused === 1 ? "was" : "were"} refused (the measure is ${LIMITS.hourly} an hour)` : "";
    this.#o.log?.(`gateway: the model was asked ${times(h.asked)} in the last hour, ${h.bytes} ${h.bytes === 1 ? "byte" : "bytes"} answered${refused}`);
  }

  #log(network: string, line: string): void {
    // (what a network was refused is worth a line, and not a file full of them: twenty a minute for each network,
    // the rest counted; one network's refusals do not use up another's lines)
    const now = Date.now(), s = this.#said.get(network) ?? { since: 0, lines: 0, more: 0 };
    this.#said.set(network, s);
    if (now - s.since >= 60_000) {
      if (s.more) this.#o.log?.(`gateway: ${network}: (${s.more} more in that minute)`);
      s.since = now, s.lines = 0, s.more = 0;
    }
    if (++s.lines > 20) return void s.more++;
    this.#o.log?.(`gateway: ${network}: ${line}`);
  }

  /**
   * Whether that address and port is one of a network's places now: a place's own address as it was given, or one
   * its name was answered with to this very network. A place the door pinned (the person's own relay) is reached
   * wherever it is: on this computer, on its network. Any other (a visit's relay, which the other box named) only at
   * a public address that is not this computer's own, and that holds for a place given as an address as it does for
   * one given by a name: `https://127.0.0.1:…` or `https://10.0.0.5`, however a link spelled it, is no way in to here.
   */
  #place(network: string, ip: string, port: number): boolean {
    const n = address(ip), open = n !== undefined && isPublic(n) && !this.#own.has(ip);
    return (this.#places.get(network) ?? []).some((p) =>
      p.port === port && (p.pinned === true || open) &&
      (ip === p.hostname || !!this.#known.get(`${network} ${p.hostname.toLowerCase()}`)?.has(ip))
    );
  }

  /** Where a connection for that address goes, if anywhere. */
  #way(ip: string, port: number, network: string): Way | undefined {
    const n = address(ip), only = this.#places.get(network);
    if (n === undefined || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    if (ip === INSIDE.gateway && network === OWN_AGENT) {
      if (port === 80 && this.#model) return { transport: "unix", path: this.#model.path };
      if (port === INSIDE.secrets && this.#secret) return { transport: "unix", path: this.#secret.path };
      return undefined;
    }
    if (only) {
      // Its places: an address as it was given (the person's own relay, wherever it is: on this computer too), or
      // the addresses a place's name was answered with to this very network. Nothing else, of any kind.
      if (!this.#place(network, ip, port)) return undefined;
      return this.#o.dial ? this.#o.dial(ip, port) : { hostname: ip, port };
    }
    if (ip === INSIDE.gateway) {
      if (port === 80 && this.#model) return { transport: "unix", path: this.#model.path };
      return undefined;
    }
    if (ip === INSIDE.names) return undefined; // (names are answered here, question by question: see `#stream`)
    if (!isPublic(n) || this.#own.has(ip)) return undefined;
    return this.#o.dial ? this.#o.dial(ip, port) : { hostname: ip, port };
  }

  /** The places of a network that reaches named places only, from now on (said again whenever they change). */
  places(network: string, list: Only[]): void {
    if (!this.#places.has(network)) throw new Error(`${network} is not a network of named places`);
    this.#places.set(network, list.slice(0, 64));
    // (what a name that is no longer a place was answered with is forgotten with it)
    for (const key of [...this.#known.keys()]) {
      if (key.startsWith(`${network} `) && !list.some((p) => key === `${network} ${p.hostname.toLowerCase()}`)) this.#known.delete(key);
    }
    // (and what is open to a place that is none any more is ended: a visit that is over is over)
    for (const c of [...(this.#held.get(network) ?? [])]) if (!this.#place(network, c.ip, c.port)) c.end();
  }

  /**
   * Listens for one network's helper at `path`. `network` names it in what is logged. `only`: that network reaches
   * these places and nothing else (the daemon's: its relay, and those of its visits); without it, it is a sandbox's.
   */
  serve(path: string, network: string, only?: Only[]): { close(): void } {
    if (only) this.#places.set(network, only.slice(0, 64));
    const listener = Deno.listen({ transport: "unix", path });
    this.#listeners.add(listener);
    let open = 0;
    void (async () => {
      while (this.#listeners.has(listener)) {
        let conn: Deno.Conn;
        try {
          conn = await listener.accept();
        } catch {
          // (the listener was closed: done. Anything else, such as no room for one more connection just now, is no
          // reason to stop listening for this network: a moment later, again)
          if (!this.#listeners.has(listener)) break;
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
        if (open >= LIMITS.atOnce) {
          conn.close();
          continue;
        }
        open++;
        void this.#one(conn, network).catch(() => {}).finally(() => {
          open--;
          try {
            conn.close();
          } catch { /* closed */ }
        });
      }
    })().catch(() => {});
    return { close: () => (this.#listeners.delete(listener), listener.close()) };
  }

  async #one(conn: Deno.Conn, network: string): Promise<void> {
    const late = setTimeout(() => conn.close(), LIMITS.hello);
    let head: Uint8Array | undefined;
    try {
      head = await take(conn, new Uint8Array(0), HELLO, (b) => b.includes(10));
    } finally {
      clearTimeout(late);
    }
    if (!head) return;
    const nl = head.indexOf(10), line = text.decode(head.subarray(0, nl)), rest = head.subarray(nl + 1);
    const tcp = /^tcp ([0-9.]{7,15}) ([0-9]{1,5})$/.exec(line), dns = /^dns ([0-9]{1,4})$/.exec(line);
    if (tcp) {
      // (names over TCP, at a sandbox's address for them: answered here, one plain question after another)
      if (!this.#places.has(network) && tcp[1] === INSIDE.names && +tcp[2] === 53) return await this.#stream(conn, rest, network);
      const way = this.#way(tcp[1], +tcp[2], network);
      if (!way) return this.#log(network, `refused ${tcp[1]} port ${+tcp[2]}`);
      const up = await this.#dial(way, LIMITS.connect);
      if (!up) return;
      const end = () => {
        for (const c of [up, conn]) {
          try {
            c.close();
          } catch { /* closed */ }
        }
      };
      // (a network of named places: held, so that it ends with its place; and not begun if the place went meanwhile;
      //  internal gateway sockets on sandbox are exempt from public egress allowlist checks)
      const isGatewaySock = "transport" in way && way.transport === "unix";
      const held = this.#places.has(network) && !isGatewaySock ? { ip: tcp[1], port: +tcp[2], end } : undefined;
      if (held && !this.#place(network, held.ip, held.port)) return end();
      if (held) this.#held.set(network, (this.#held.get(network) ?? new Set()).add(held));
      try {
        await writeAll(conn, bytes.encode("ok\n"));
        if (rest.length) await writeAll(up, rest);
        await splice(conn, up);
      } finally {
        if (held) this.#held.get(network)?.delete(held);
        try {
          up.close();
        } catch { /* closed */ }
      }
    } else if (dns) {
      const size = +dns[1];
      if (size < 12 || size > QUESTION || rest.length > size) return;
      const slow = setTimeout(() => conn.close(), LIMITS.hello);
      const q = await take(conn, rest, size, (b) => b.length >= size).finally(() => clearTimeout(slow));
      if (!q || q.length !== size) return;
      // One plain question, and only that goes on to the computer's resolver: whatever else was in what was sent
      // (records of its own, another kind of message) is not passed on. What is none is not answered.
      const asks = question(q);
      if (!asks) return this.#log(network, "what was sent to the names' address was no plain question, and was not passed on");
      // (a network of named places asks about those names, and no other; and for their IPv4 addresses, the one kind
      // of address it reaches: any other question about them is answered with nothing, here)
      const only = this.#places.get(network);
      if (only && !only.some((p) => p.hostname.toLowerCase() === asks.name)) return this.#log(network, "a name that is none of its places' was not looked up");
      let answer: Uint8Array | undefined;
      if (only && asks.type !== 1) answer = nothing(asks.plain);
      else {
        answer = await this.#lookUp(asks.plain);
        // (an answer is one to this question: the same number on it, and marked as an answer)
        if (!answer || answer.length < 12 || answer[0] !== asks.plain[0] || answer[1] !== asks.plain[1] || !(answer[2] & 0x80)) return;
        if (only) {
          const key = `${network} ${asks.name}`;
          // The box's own door-pinned relay (pin.json) is trusted and may live on a LAN, CGNAT/Tailscale,
          // or this computer's own host IP. Visited relays are untrusted and restricted to public, non-own IPv4.
          const isPinned = only.some((p) => p.hostname.toLowerCase() === asks.name && p.pinned === true);
          const found = isPinned ? addresses(answer) : addresses(answer).filter((ip) => {
            const n = address(ip);
            return n !== undefined && isPublic(n) && !this.#own.has(ip);
          });
          if (found.length) this.#known.set(key, new Set([...found, ...(this.#known.get(key) ?? [])].slice(0, 64)));
        }
      }
      const out = answer.length > ANSWER ? cut(asks.plain, answer) : answer;
      await writeAll(conn, new Uint8Array([out.length >> 8, out.length & 255, ...out]));
    }
  }

  /**
   * Names over TCP: each message is two bytes of length and a question. Each is read as one plain question and asked
   * of the computer's resolver as over UDP, and answered whole; what is no plain question ends the connection, as
   * does a pause, and so many questions on one connection.
   */
  async #stream(conn: Deno.Conn, first: Uint8Array, network: string): Promise<void> {
    if (!this.#o.names) return;
    await writeAll(conn, bytes.encode("ok\n"));
    let rest = first;
    for (let n = 0; n < 64; n++) {
      const slow = setTimeout(() => conn.close(), 2 * LIMITS.names);
      let q: Uint8Array;
      try {
        const head = await take(conn, rest, 2, (b) => b.length >= 2);
        if (!head) return;
        const size = (head[0] << 8) | head[1];
        if (size < 12 || size > QUESTION) return;
        const all = await take(conn, head.subarray(2), size, (b) => b.length >= size);
        if (!all) return;
        [q, rest] = [all.subarray(0, size), all.subarray(size)];
      } finally {
        clearTimeout(slow);
      }
      const asks = question(q);
      if (!asks) return this.#log(network, "what was sent to the names' address was no plain question, and was not passed on");
      const answer = await this.#lookUp(asks.plain);
      if (!answer || answer.length < 12 || answer[0] !== asks.plain[0] || answer[1] !== asks.plain[1] || !(answer[2] & 0x80)) return;
      await writeAll(conn, new Uint8Array([answer.length >> 8, answer.length & 255, ...answer]));
    }
  }

  async #dial(way: Way, ms: number, gone?: AbortSignal): Promise<Deno.Conn | undefined> {
    const late = AbortSignal.any([AbortSignal.timeout(ms), this.#stop.signal, ...(gone ? [gone] : [])]);
    try {
      if (late.aborted) return undefined;
      if (!("path" in way)) return await Deno.connect({ hostname: way.hostname, port: way.port, signal: late });
      // Unix connect has no signal option. A connection arriving after cancellation still belongs to us.
      const cancelled = Promise.withResolvers<undefined>();
      const stop = () => cancelled.resolve(undefined);
      late.addEventListener("abort", stop, { once: true });
      try {
        const dial = Deno.connect({ transport: "unix", path: way.path }).then((up) => {
          if (!late.aborted) return up;
          shut(up);
        });
        return await Promise.race([dial, cancelled.promise]);
      } finally {
        late.removeEventListener("abort", stop);
      }
    } catch {
      return undefined;
    }
  }

  /** One DNS question, asked of the computer's resolver over TCP, answered whole or not at all (`gone`: nobody waits for it). */
  async #lookUp(q: Uint8Array, gone?: AbortSignal): Promise<Uint8Array | undefined> {
    const names = this.#o.names;
    if (!names || gone?.aborted) return undefined;
    const up = await this.#dial(names, LIMITS.names, gone);
    if (!up) return undefined;
    const end = () => shut(up), late = setTimeout(end, LIMITS.names);
    gone?.addEventListener("abort", end, { once: true });
    try {
      await writeAll(up, new Uint8Array([q.length >> 8, q.length & 255, ...q]));
      const size = await take(up, new Uint8Array(0), 2, (b) => b.length >= 2);
      if (!size) return undefined;
      const want = (size[0] << 8) | size[1];
      const all = await take(up, size.subarray(2), want, (b) => b.length >= want);
      return all && all.length >= want ? all.subarray(0, want) : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(late);
      gone?.removeEventListener("abort", end);
      try {
        up.close();
      } catch { /* closed */ }
    }
  }

  async close(): Promise<void> {
    clearInterval(this.#watch);
    this.#letGo();
    for (const l of this.#listeners) l.close();
    this.#listeners.clear();
    clearTimeout(this.#renew);
    this.#stop.abort();
    await Promise.all([this.#model?.server.finished, this.#loopModel?.finished, this.#secret?.server.finished]);
  }
}

/** The first resolver the computer names for itself. */
export function resolver(conf: string): { hostname: string; port: number } | undefined {
  for (const line of conf.split("\n")) {
    const m = /^\s*nameserver\s+(\S+)/.exec(line);
    if (m) return { hostname: m[1].replace(/%.*$/, ""), port: 53 };
  }
  return undefined;
}

if (import.meta.main) {
  hardenGateway();
  const args = [...Deno.args], named = (flag: string) => {
    const i = args.indexOf(flag);
    return i < 0 ? undefined : args.splice(i, 2)[1];
  };
  // (--model-key door: the key is the door's to give, from the vault; trial: it is the trial's, asked for by a request
  // the door signs and this gateway sends, SPEC §18)
  const loopIdx = args.indexOf("--loopback-model"), loopModel = loopIdx >= 0;
  if (loopModel) args.splice(loopIdx, 1);
  const dir = named("--dir"), own = named("--private"), modelsDir = named("--models-dir"), keyed = named("--model-key"), trial = keyed === "trial", later = keyed === "door" || trial;
  const parseCliPlace = (raw: string): Only | undefined => {
    const pinned = raw.startsWith("@");
    const parsed = place(pinned ? raw.slice(1) : raw);
    return parsed ? (pinned ? { ...parsed, pinned: true } : parsed) : undefined;
  };
  // (`daemon=` with nothing after it: a network of named places that has none yet; the initial CLI relay is door-pinned)
  const networks = args.map((a) => /^([a-z]{1,16})(?:=(.*))?$/.exec(a)).map((m) =>
    m && {
      network: m[1],
      only: m[2] === undefined ? undefined : m[2] ? (() => {
        const p = parseCliPlace(m[2]);
        return [p ? { ...p, pinned: true } : undefined];
      })() : [],
    }
  );
  if (!dir || !own || !networks.length || networks.some((n) => !n || n.only?.some((p) => !p))) {
    console.error("usage: gateway.ts --dir <folder of the sockets> --private <a folder of its own> [--models-dir <private directory>] <network>[=<host>:<port>] [<network>…]");
    Deno.exit(2);
  }
  // What the door gives it: the model's address and key, and the hour's measure. A variable the door does not let it
  // read is one it was not given. (A door that was started before a variable had its name gives leave for the names
  // of its own day: a gateway that door starts again from this file comes up all the same, without what it cannot
  // read, and has it when its door is started again.)
  const given = (name: string): string | undefined => {
    try {
      return Deno.env.get(name);
    } catch {
      return undefined;
    }
  };
  const base = given("IO_MODEL_URL");
  // The hour's measure for the model: one that is no number is said, and the gateway does not start with another.
  const set = given("IO_MODEL_HOURLY");
  try {
    LIMITS.hourly = hourly(set);
  } catch (e) {
    console.error(`gateway: ${(e as Error).message}`);
    Deno.exit(2);
  }
  const mine = new Set(Deno.networkInterfaces().filter((i) => i.family === "IPv4" || i.family === "IPv6").map((i) => i.address.replace(/%.*$/, "").toLowerCase()));
  const names = resolver(await Deno.readTextFile("/etc/resolv.conf").catch(() => ""));
  if (!names) console.error("gateway: this computer names no resolver: the sandboxes will find no names");
  const gateway = new Gateway({ own: mine, names, modelsDir, model: base ? { base, later, trial } : undefined, private: own, log: (line) => console.error(line), said: (line) => console.log(line) });
  await gateway.start();
  for (const n of networks) {
    const { network, only } = n!;
    await Deno.mkdir(`${dir}/${network}`, { recursive: true, mode: 0o700 });
    await Deno.remove(`${dir}/${network}/gateway.sock`).catch(() => {});
    gateway.serve(`${dir}/${network}/gateway.sock`, network, only as Only[] | undefined);
  }
  if (loopModel) {
    const port = gateway.serveModelLoopback();
    console.log(`gateway: model 127.0.0.1:${port}`);
  }
  // (said with what the model's measure is: the door's log then shows which one this gateway keeps to)
  const measure = !LIMITS.hourly ? "any number of questions" : LIMITS.hourly === 1 ? "at most one question" : `at most ${LIMITS.hourly} questions`;
  console.log(`gateway: listening for ${args.join(", ")} (${base ? `the model: ${measure} an hour` : `no model yet, ${measure} an hour once set`})`);
  // (on the trial: the first key is asked for now, with a request the door signs)
  gateway.trialAgain(true);
  // The door's word on a network's places, whenever they change: `places <network> [<host>:<port> …]`. A line that
  // is not that, or names what is not a place, changes nothing. Its word on the secrets that are bound to a host:
  // `secrets <number> <JSON>`, the whole list each time (their values with them: this line is said nowhere else, and
  // nothing of it is ever said back), answered `secrets <number>` on this program's output once it is in effect, so
  // that the door signs no list that says otherwise before then. And the words its harnesses ask the model with:
  // `words <word> …`. A line is counted in bytes, at most 1 MiB with its end: a longer one is dropped whole.
  try {
    const most = 1 << 20, reader = Deno.stdin.readable.getReader(), strict = new TextDecoder("utf-8", { fatal: true });
    let have = new Uint8Array(0), dropping = false;
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      have = joined([have, r.value]);
      for (let nl = have.indexOf(10); nl >= 0 || have.length > most; nl = have.indexOf(10)) {
        if (nl < 0 || nl >= most) {
          // (too long: everything up to its end is dropped, and nothing of it is taken for a line)
          dropping = nl < 0;
          have = nl < 0 ? new Uint8Array(0) : have.subarray(nl + 1);
          continue;
        }
        const bytes = have.subarray(0, nl);
        have = have.subarray(nl + 1);
        if (dropping) {
          dropping = false;
          continue;
        }
        let line: string;
        try {
          line = strict.decode(bytes);
        } catch {
          continue;
        }
        // a request for the trial's key, signed by the door (§18): sent from here, and its key kept here
        const asking = /^trial (\{.{1,8000}\})$/.exec(line);
        if (asking) {
          void gateway.trialKey(asking[1]);
          continue;
        }
        // The model from now on: one whole numbered line (its address, its pin and its key together), answered by its
        // number once the socket and the new route are in effect.
        const pointing = /^point ([0-9]{1,15}) (\{.*\})$/.exec(line);
        if (pointing) {
          try {
            const p = JSON.parse(pointing[2]);
            if (Object.keys(p).some((k) => k !== "url" && k !== "keyed" && k !== "key" && k !== "as")) throw new Error();
            await gateway.point(p);
            console.log(`point ${pointing[1]}`);
          } catch {
            console.error("gateway: invalid model choice"); // the line may contain a credential
          }
          continue;
        }
        const profiling = /^profiles ([0-9]{1,15}) (\[.*\])$/.exec(line);
        if (profiling) {
          try {
            await gateway.setProfiles(JSON.parse(profiling[2]));
            console.log(`profiles ${profiling[1]}`);
          } catch {
            console.error("gateway: invalid model profiles"); // the line may contain credentials
          }
          continue;
        }
        // what an address the door is to set serves (§12): answered on the output, by the question's id
        const probing = /^probe ([0-9]{1,9}) (\{.{1,9000}\})$/.exec(line);
        if (probing) {
          let q: { url?: unknown; key?: unknown; name?: unknown; as?: unknown } = {};
          try {
            q = JSON.parse(probing[2]);
          } catch { /* below */ }
          if (typeof q.url === "string" && parseModelTarget(q.url) && (q.key === undefined || typeof q.key === "string") && (q.as === undefined || typeof q.as === "string" && pinOf(q.as))) {
            const asked = { url: q.url, ...(typeof q.key === "string" ? { key: q.key } : {}), ...(typeof q.name === "string" ? { name: q.name } : {}), ...(typeof q.as === "string" ? { as: q.as } : {}) };
            void gateway.probe(asked).then((a) => console.log(`probed ${probing[1]} ${JSON.stringify(a)}`));
          } else console.log(`probed ${probing[1]} ${JSON.stringify({ error: "not an address" })}`);
          continue;
        }
        const said = /^secrets ([0-9]{1,15}) (.*)$/.exec(line);
        if (said) {
          try {
            gateway.secrets(boundSecrets(JSON.parse(said[2])));
            console.log(`secrets ${said[1]}`);
          } catch { /* not a list: what was said before stands */ }
          continue;
        }
        const [word, network, ...list] = line.trim().split(/\s+/), places = list.map(parseCliPlace);
        if (word === "words") {
          gateway.words([network, ...list].filter(Boolean));
          continue;
        }
        if (word !== "places" || !network || places.some((p) => !p)) continue;
        try {
          gateway.places(network, places as Only[]);
        } catch { /* not such a network */ }
      }
    }
  } finally {
    // The input pipe is Door's lease on this process, including in a bare workspace.
    try {
      await gateway.close();
    } finally {
      Deno.exit(0);
    }
  }
}
