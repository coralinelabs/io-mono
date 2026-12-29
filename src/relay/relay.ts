// The relay: a pipe that cannot read. A box keeps a control socket open (after proving it holds its key); a device
// dials the box by its id; the box opens a fresh socket for that one dial; the relay splices the two and moves
// ciphertext. It sees who talks to which box, when and how much, never what.
// What it does for a box is in exchange.ts, and who may ask for what how often in entry.ts: both are the Cloudflare
// relay's too (deploy/relay-cf/worker.ts). Here is what is Deno's own: the sockets and how many of them anyone may
// hold, the relay's name, and the names service and installer where this relay has them, with the releases it keeps
// (a folder: `releaseFolder`).
import { readCapped } from "../core/bytes.ts";
import { ask, type Asked, FOREIGN, foreign, Limiter, source } from "./entry.ts";
import { Exchange, type Note, type Sockets } from "./exchange.ts";
import { type Answer, fileEvents, LEAVE, NameService, type NameStore, NOT_GIVEN, OPEN, packageAsk, readJson, reserves } from "./names.ts";
import { carried, installerAnswer, type Kept, ownRelease, packageAnswer, type Retired, SHA256, sha256 } from "./releases.ts";
import {
  BODY,
  contain,
  keyAsk,
  keyHash,
  keyOf,
  MemoryStore,
  modelsOf,
  offerOf,
  type OriginNote,
  type OriginSockets,
  passOn,
  refusal,
  Trial,
  type TrialSettings,
  type TrialStore,
  WORDS,
} from "./trial.ts";

/** How many sockets one source may hold open at once, and all of them together unless the relay is told otherwise (tests lower them). */
export const SOCKETS = { aSource: 64, inAll: 4096 };
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

/** What a relay may serve besides carrying: the names service, and Io's installer and package for a setup under way. */
export interface Extras {
  /** Where each name's record is kept (src/relay/names.ts has the rules). */
  names?: (name: string) => NameStore;
  /** Io's installer, and its package (given for a name whose setup is under way, or to its computer; it needs `names`): the latest, at /install.sh and /io.tgz. */
  install?: string;
  pkg?: Uint8Array;
  /**
   * Every installer and package it keeps by its SHA-256 (src/relay/releases.ts), its own among them: a folder's
   * (`releaseFolder`). Given none, it keeps its own alone (`install` and `pkg`), by their hashes as well.
   */
  releases?: Kept;
  /** The hashes its deployment has retired: said to be so, and given to nobody. */
  retired?: readonly Retired[];
  /** A relay on one computer, for trying things: a name may then point at a relay on that computer. */
  local?: boolean;
  /**
   * The trial model its deployment lends (SPEC §18; it needs `names`): its block, and for a test where its rows are
   * kept and what time it is. Kept in this process's memory otherwise: started again, it knows no key.
   */
  trial?: { settings: TrialSettings; store?: TrialStore; now?: () => number; log?: (line: string) => void };
}

/** The trial's origins' sockets, each with what the hub knows of it. */
class HeldOrigins implements OriginSockets<WebSocket> {
  #notes = new Map<WebSocket, OriginNote>();
  add(s: WebSocket, note: OriginNote): void {
    this.#notes.set(s, note);
  }
  list(): WebSocket[] {
    return [...this.#notes.keys()];
  }
  note(s: WebSocket): OriginNote | undefined {
    return this.#notes.get(s);
  }
  keep(s: WebSocket, note: OriginNote): void {
    if (this.#notes.has(s)) this.#notes.set(s, note);
  }
  drop(s: WebSocket): void {
    this.#notes.delete(s);
  }
}

/** This relay's sockets as the exchange wants them: each under one tag, with a note (Cloudflare keeps the worker's the same way). */
class Held implements Sockets<WebSocket> {
  #tags = new Map<string, Set<WebSocket>>();
  #notes = new Map<WebSocket, { tag: string; note: Note }>();

  add(s: WebSocket, tag: string, note: Note): void {
    this.#tags.set(tag, (this.#tags.get(tag) ?? new Set()).add(s));
    this.#notes.set(s, { tag, note });
  }
  list(tag: string): WebSocket[] {
    return [...this.#tags.get(tag) ?? []];
  }
  note(s: WebSocket): Note | undefined {
    return this.#notes.get(s)?.note;
  }
  keep(s: WebSocket, note: Note): void {
    const held = this.#notes.get(s);
    if (held) held.note = note;
  }
  behind(s: WebSocket): number {
    return s.bufferedAmount;
  }
  drop(s: WebSocket): void {
    const tag = this.#notes.get(s)?.tag ?? "", tagged = this.#tags.get(tag);
    this.#notes.delete(s);
    if (tagged?.delete(s) && !tagged.size) this.#tags.delete(tag);
  }
}

const say = (text: string, status: number) => new Response(text, { status });

export class Relay {
  /**
   * `hosts`: the relay's own names, as they stand in the address boxes and devices use (`relay.example.org`, with
   * its port where the address has one). A request for any other name is refused, and a box signs the name it
   * reached the relay by: no relay can pass a box's word on to another. Given none, the relay is one on this
   * computer and answers to the loopback's names only.
   * `trustProxy`: behind a proxy every caller has the proxy's address. Then exactly one header says who is calling:
   * Cloudflare's (`cf`), or the last address of `x-forwarded-for` (`xff`: the one the nearest proxy wrote).
   * The relay cannot tell its proxy from anyone else who reaches it, and believes that header from all of them: a
   * caller who gets to the listener past the proxy writes it, is another source with every request if it likes, and
   * no limit per source holds for it. So whoever runs a relay this way sees to two things the relay cannot: its
   * listener is reachable from the proxy and from nowhere else (the loopback, a private address, or a firewall that
   * lets in the proxy's addresses only), and the proxy writes the header itself on every request, whatever the
   * caller sent.
   * `sockets`: how many sockets the relay holds at once, in all.
   * `reserved`: names its names service keeps for itself (whoever runs it: SPEC §17), beside those nobody claims
   * anywhere.
   */
  constructor(readonly opts: { hosts?: string[]; trustProxy?: "cf" | "xff"; sockets?: number; reserved?: string[] } & Extras = {}) {}

  #kept?: ReadonlySet<string>;

  #held = new Held();
  #x = new Exchange(this.#held);
  #limits = new Limiter();
  #open = new Set<WebSocket>();
  #mine = new Map<string, number>(); // open sockets, by source
  #turns = new Map<string, Promise<unknown>>(); // one request at a time for a name: its rules read, compare, then write
  #origins = new HeldOrigins();
  #hub?: Trial<WebSocket>;
  #byHash?: Promise<Kept | undefined>;

  /** The releases this relay keeps by their hashes: the ones it was given, or its own alone; none without an installer. */
  #releases(): Promise<Kept | undefined> {
    const o = this.opts;
    return this.#byHash ??= o.releases ? Promise.resolve(o.releases) : o.install !== undefined && o.pkg ? ownRelease(o.install, o.pkg) : Promise.resolve(undefined);
  }

  /** The trial's hub, made when it is first needed (where the relay lends a model). */
  #trial(t: NonNullable<Extras["trial"]>): Trial<WebSocket> {
    return this.#hub ??= new Trial({ settings: t.settings, store: t.store ?? new MemoryStore(), sockets: this.#origins, now: t.now, log: t.log ?? ((l) => console.error(l)) });
  }

  #inTurn<T>(name: string, f: () => Promise<T>): Promise<T> {
    const run = (this.#turns.get(name) ?? Promise.resolve()).then(f);
    const done: Promise<unknown> = run.catch(() => {}).finally(() => this.#turns.get(name) === done && this.#turns.delete(name));
    this.#turns.set(name, done);
    return run;
  }

  /** The caller's address: the connection's own, or behind a proxy what the one trusted header says (never one the caller can write, while callers come through that proxy only: see `trustProxy`). */
  #caller(req: Request, info: Deno.ServeHandlerInfo): string {
    const trust = this.opts.trustProxy;
    const said = trust === "cf" ? req.headers.get("cf-connecting-ip") : trust === "xff" ? req.headers.get("x-forwarded-for")?.split(",").at(-1) : undefined;
    return said ?? (info.remoteAddr as Deno.NetAddr).hostname ?? "";
  }

  handle = (req: Request, info: Deno.ServeHandlerInfo): Response | Promise<Response> => {
    const url = new URL(req.url), o = this.opts, x = this.#x;
    // the name it was asked by, as the caller wrote it: one of the relay's own, or the request is not for this relay
    const host = (req.headers.get("host") ?? url.host).toLowerCase();
    if (!(o.hosts ? o.hosts.includes(host) : LOOPBACK.test(host))) return say("this relay goes by another name", 421);
    const src = source(this.#caller(req, info)), a = ask(url.pathname, req.method, url.searchParams), kept = this.#kept ??= new Set(o.reserved ?? []);
    if (!a) return say("not found", 404);
    // (a change to a name, or a browser's question before one, from another site's page: refused before it is counted)
    if ((a.what === "leave" || (a.what === "name" && req.method === "POST")) && foreign(req.headers.get("origin"), host)) {
      return new Response(FOREIGN, { status: 403, headers: OPEN });
    }
    // counted against whoever asks, before anything is done for them (never against a name or a box)
    const no = a.count && this.#limits.refuses(a.count, src);
    // (said so that a page of any origin can read it, where it is the names service that was asked)
    if (no) return a.what === "name" || a.what === "leave" ? new Response(no, { status: 429, headers: OPEN }) : say(no, 429);
    const json = (n: Answer) => Response.json(n.body, { status: n.status, headers: OPEN });
    // (in this one process each claim and each giving-back is counted in the name's own turn: none is said twice)
    const origin = `${LOOPBACK.test(host) ? url.protocol : "https:"}//${host}`;
    const service = (name: string) =>
      new NameService(
        name,
        fileEvents(o.names!),
        (claimId) => Promise.resolve(this.#limits.allow("claim", src, undefined, claimId)),
        o.local,
        (claimId) => Promise.resolve(this.#limits.back(src, undefined, claimId)),
        reserves(kept, name),
        origin,
      );
    const packageAllowed = async (name: string) => {
      const q = await packageAsk(req, name);
      return !!q && await this.#inTurn(q.name, () => service(q.name).package(q.at, q.sig, q.recover, q.setup));
    };
    switch (a.what) {
      case "install":
        if (o.install === undefined) break;
        return new Response(o.install, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache" } });
      case "package": {
        // only for a name whose setup is under way, or that stands (to its computer, which signed this request
        // minutes ago, or to be recovered): `NameService.package`
        const pkg = o.pkg;
        if (!pkg || !o.names) break;
        return packageAllowed(a.name).then((ok) =>
          ok ? new Response(pkg as BodyInit, { headers: { "content-type": "application/gzip", "cache-control": "no-store" } }) : say(NOT_GIVEN, 403)
        );
      }
      case "byHash": {
        // (said in words where it is not given: the service's own address, whose pages say what to do, is this
        // relay's, as a service has its relay at /relay on its domain, SPEC §17)
        const home = `${LOOPBACK.test(host) ? "http" : "https"}://${host}/`, retired = o.retired ?? [];
        if (a.kind === "installer") return this.#releases().then((kept) => kept ? installerAnswer(kept, retired, a.sha, home) : say("not found", 404));
        if (!o.names) break;
        // (to whom the latest is given, and only then is anything said of the hash: exactly /io.tgz's gate)
        return this.#releases().then(async (kept) =>
          !kept ? say("not found", 404) : await packageAllowed(a.name) ? packageAnswer(kept, retired, a.sha, home) : say(NOT_GIVEN, 403)
        );
      }
      case "said":
        if (!o.names) break;
        return json(a.answer);
      case "leave":
        if (!o.names) break;
        return new Response(null, { status: 204, headers: LEAVE });
      case "name": {
        if (!o.names) break;
        // What a change says is read first, whole and within its time, and only then does it take the name's turn: a
        // body that comes slowly, or stops coming, keeps no other request for that name waiting.
        const said = req.method === "POST" ? readJson(req) : Promise.resolve(null);
        return said.then(() => this.#inTurn(a.name, () => service(a.name).serve(req.method, a.op, url.searchParams, () => said, a.headOnly))).then(json);
      }
      case "trial":
        // (whether a key's request is signed by the name's computer is the name's own service's to say, in its turn)
        return this.#serveTrial(req, a, src, host, (q) => this.#inTurn(q.name, () => service(q.name).trial(q.op, host, q.at, q.sig)));
      case "key":
        return x.key(a.id);
      case "box":
        return this.#socket(req, src, (s) => x.listen(s, a.id, host));
      case "c":
        return x.box(a.id) ? this.#socket(req, src, (s) => x.dial(s, a.id)) : say("no such box online", 404);
      case "a":
        return this.#socket(req, src, (s) => x.accept(s, a.id, host, a.session));
    }
    return say("not found", 404);
  };

  /**
   * The trial model (SPEC §18), where this relay lends one: its offer and its list, a key for a name whose computer
   * signed for it, an origin's socket, and the model's three APIs (the body read and edited here, the rest the hub's).
   */
  async #serveTrial(
    req: Request,
    a: Extract<Asked, { what: "trial" }>,
    src: string,
    host: string,
    signed: (q: { name: string; op: "key" | "drop"; at: number; sig: string }) => Promise<string | undefined>,
  ): Promise<Response> {
    const t = this.opts.trial;
    if (!t || !this.opts.names) return Response.json({ error: "this service lends no model" }, { status: 404, headers: OPEN });
    const hub = this.#trial(t), s = t.settings;
    switch (a.op) {
      case "offer":
        return Response.json(offerOf(s), { headers: OPEN });
      case "models":
        return Response.json(modelsOf(s, host), { headers: { "cache-control": "no-store" } });
      case "none":
        return refusal(a.api, "none", "There is nothing of the trial model's at this address.");
      case "origin":
        return this.#socket(req, src, (w) => hub.open(w, host), {
          message: (w, data) => void hub.message(w, data),
          closed: (w) => {
            this.#origins.drop(w);
            hub.closed(w); // May immediately dispatch waiting requests to the remaining origins.
          },
        });
      case "key": {
        const said = keyAsk(await readJson(req), (t.now ?? Date.now)());
        if (typeof said === "string") return Response.json({ error: said }, { status: 400, headers: { "cache-control": "no-store" } });
        const root = await signed(said);
        if (!root) return Response.json({ error: "not signed by the computer of the box this name points at" }, { status: 403, headers: { "cache-control": "no-store" } });
        const r = await hub.issue({ ...said, root, source: src });
        return Response.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
      }
      case "api": {
        const key = keyOf(req.headers);
        if (!key) return refusal(a.api, "key", WORDS.key);
        const hash = await keyHash(key);
        // Authenticate trial key BEFORE buffering up to 4 MiB of untrusted request body.
        if (!hub.hasKey(hash)) return refusal(a.api, "key", WORDS.key);
        const cl = Number(req.headers.get("content-length"));
        if (Number.isFinite(cl) && cl > BODY) {
          return refusal(a.api, "big", WORDS.big);
        }
        let bytes: Uint8Array;
        try {
          bytes = await readCapped(req.body, BODY, { timeoutMs: 30_000, signal: req.signal });
        } catch (e) {
          const msg = String((e as Error)?.message ?? "");
          if (msg.includes("timed out")) return refusal(a.api, "bad", "The request body took too long to arrive.");
          return refusal(a.api, "big", WORDS.big);
        }
        const c = contain(a.api, bytes, s);
        if ("why" in c) return refusal(a.api, c.status === 413 ? "big" : "bad", c.why);
        return await hub.ask({ hash, api: a.api, stream: c.stream, bound: c.bound, bytes: bytes.length, body: c.body, headers: passOn(req.headers), source: src, signal: req.signal });
      }
    }
  }

  /**
   * Makes a request a socket of this relay's, if its source and the relay have room for one more: a box's or a dial's
   * (the exchange's), or with `on` another's (a trial's origin).
   * The counts bound sockets, not what Deno holds for one: it keeps a message until it is whole however long that
   * gets, and what it queued for a peer that stopped reading, and it closes a connection only when the peer does.
   */
  #socket(req: Request, src: string, opened: (s: WebSocket) => unknown, on?: { message: (s: WebSocket, data: string | ArrayBuffer) => void; closed: (s: WebSocket) => void }): Response {
    const mine = this.#mine.get(src) ?? 0;
    if (mine >= SOCKETS.aSource) return say("too many connections from one place", 429);
    if (this.#open.size >= (this.opts.sockets ?? SOCKETS.inAll)) return say("the relay is full", 503);
    let s: WebSocket, response: Response;
    try {
      ({ socket: s, response } = Deno.upgradeWebSocket(req));
    } catch {
      return say("websocket only", 426);
    }
    s.binaryType = "arraybuffer";
    this.#open.add(s);
    this.#mine.set(src, mine + 1);
    s.onopen = () => opened(s);
    s.onmessage = (ev) => on ? on.message(s, ev.data) : void this.#x.message(s, ev.data);
    s.onclose = (ev) => {
      if (on) on.closed(s);
      else this.#x.closed(s, ev.code, ev.reason);
      this.#held.drop(s);
      this.#open.delete(s);
      const left = (this.#mine.get(src) ?? 1) - 1;
      if (left) this.#mine.set(src, left);
      else this.#mine.delete(src);
    };
    return response;
  }

  close(): void {
    this.#x.stop();
    for (const s of this.#open) {
      try {
        s.close();
      } catch { /* gone */ }
    }
  }
}

/**
 * The releases a relay keeps in a folder (`io relay --releases`): `install/<sha256>.sh` and `io/<sha256>.tgz`, each
 * written once, whole (made beside its place and renamed into it), under the hash of what it holds; the relay takes
 * nothing away from there. Its own installer and package are added first (the package before the installer: an
 * installer that is there has its package beside it). The installers there are read then, each held to its name:
 * one that is not what its name says, or is no text, is passed over, and said. Whatever is given later is held to
 * its name again first; the relay's own is given from its memory.
 */
export async function releaseFolder(dir: string, own: { install: string; pkg: Uint8Array }): Promise<{ kept: Kept; said: string[]; installer: string; pkg: string }> {
  const enc = new TextEncoder(), text = new TextDecoder("utf-8", { fatal: true }), said: string[] = [];
  const ownText = enc.encode(own.install), [i, p] = [await sha256(ownText), await sha256(own.pkg)];
  if (carried(own.install) !== p) {
    throw new Error(`the installer does not carry the package beside it (it names ${carried(own.install) ?? "none"}; the package is ${p}): build them together (deploy/relay-cf/build-package.sh)`);
  }
  for (const d of [`${dir}/install`, `${dir}/io`]) await Deno.mkdir(d, { recursive: true, mode: 0o700 });
  const read = (path: string) => Deno.readFile(path).catch((e) => e instanceof Deno.errors.NotFound ? undefined : Promise.reject(e));
  // (one of its own that is there already is left as it is, unless it is not what its name says: then it is made anew)
  const add = async (path: string, bytes: Uint8Array, sha: string) => {
    const there = await read(path);
    if (there && await sha256(there) === sha) return;
    if (there) said.push(`${path.slice(dir.length + 1)} was not what its name says: made anew`);
    const beside = `${path}.${crypto.randomUUID()}.tmp`;
    await Deno.writeFile(beside, bytes, { mode: 0o600, createNew: true });
    await Deno.rename(beside, path);
  };
  await add(`${dir}/io/${p}.tgz`, own.pkg, p);
  await add(`${dir}/install/${i}.sh`, ownText, i);
  // the installers it keeps, and the package each carries
  const carries = new Map<string, string | undefined>();
  for await (const e of Deno.readDir(`${dir}/install`)) {
    const sha = e.name.match(/^([0-9a-f]{64})\.sh$/)?.[1];
    if (!sha || !e.isFile) {
      if (!e.name.endsWith(".tmp")) said.push(`install/${e.name} is no installer's file (<sha256>.sh): passed over`);
      continue;
    }
    const bytes = await Deno.readFile(`${dir}/install/${e.name}`);
    let t: string | undefined;
    try {
      t = text.decode(bytes);
    } catch { /* no text */ }
    if (t === undefined || await sha256(bytes) !== sha) said.push(`install/${e.name} is not what its name says: passed over`);
    else carries.set(sha, carried(t));
  }
  const held = async (path: string, sha: string) => {
    const bytes = await read(path);
    return bytes && await sha256(bytes) === sha ? bytes : undefined;
  };
  const kept: Kept = {
    async installer(sha) {
      if (sha === i) return own.install;
      if (!SHA256.test(sha) || !carries.has(sha)) return undefined;
      const bytes = await held(`${dir}/install/${sha}.sh`, sha);
      return bytes && text.decode(bytes);
    },
    package(sha) {
      if (sha === p) return Promise.resolve(own.pkg);
      return SHA256.test(sha) ? held(`${dir}/io/${sha}.tgz`, sha) : Promise.resolve(undefined);
    },
    carriers: (pkg) => Promise.resolve([...carries].filter(([, c]) => c === pkg).map(([sha]) => sha).sort()),
  };
  return { kept, said, installer: i, pkg: p };
}
