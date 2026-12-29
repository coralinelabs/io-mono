// The relay on Cloudflare: what src/relay/relay.ts is under Deno, with one Durable Object for each box. What a relay
// does for a box (src/relay/exchange.ts) and who may ask for what how often (src/relay/entry.ts) are the same code as
// there. Here is only what is Cloudflare's own: where sockets, names and counts are kept. Sockets hibernate, so an
// idle box costs nothing. Socket attachments point to large values in the object's SQLite storage. The relay's name, which a box signs, is its route's host (wrangler.toml).
// Where its deployment lends a model (SPEC §18), one more object holds that trial: its keys, its counts, its origins.
// And one object keeps every installer and package the service has served, by its SHA-256 (src/relay/releases.ts):
// each deploy's own are put there the first time it runs, and nothing is taken away.
import { DurableObject } from "cloudflare:workers";
import { readCapped } from "../../src/core/bytes.ts";
import type { BoxPublic } from "../../src/core/keys.ts";
import { canonicalEventJson, type EventKV, type NameEvent, type NameHead, type NameOffer } from "../../src/core/names5.ts";
import { ask, type Asked, type ClaimCount, counted, FOREIGN, foreign, Limiter, source } from "../../src/relay/entry.ts";
import { Exchange, type Note } from "../../src/relay/exchange.ts";
import { keptOf, LEAVE, NameService, NOT_GIVEN, OPEN, type PackageAsk, packageAsk, readJson, RECORDS, reserves } from "../../src/relay/names.ts";
import {
  type Api,
  BODY,
  contain,
  keyAsk,
  keyHash,
  keyOf,
  modelsOf,
  offerOf,
  type OriginNote,
  passOn,
  refusal,
  Trial,
  trialOf,
  type TrialSettings,
  WORDS,
} from "../../src/relay/trial.ts";
import { installerAnswer, packageAnswer, releaseRoute, type Retired, retiredList, sqlReleases } from "../../src/relay/releases.ts";
// Io's installer and its package (built by build-package.sh): the package goes for a name whose setup is under way, or to its computer
import install from "./install.sh";
import pkg from "./io.tgz";
// the hashes its deployment retired: the list of the deployment's file (deploy/relay-cf/deploy.sh writes it here, as it
// writes the Worker's configuration; a Worker's variable holds 5 KB, which would hold about twenty)
import retired from "./retired.json";

const PREFIX = "/relay";

interface Env {
  BOXES: DurableObjectNamespace;
  NAMES: DurableObjectNamespace;
  SOURCES: DurableObjectNamespace;
  /** The names this service keeps for itself, with commas between them: its deployment's (deploy/deployment.ts writes it into the Worker's configuration). */
  RESERVED?: string;
  /** The model its deployment lends (SPEC §18): its block as JSON, or empty for none (written as RESERVED is). */
  TRIAL?: string;
  TRIALS: DurableObjectNamespace;
  RELEASES: DurableObjectNamespace;
}

// Each of Cloudflare's isolates counts for itself: a source that reaches several at once has each one's allowance, so these limits bound a source here only roughly.
const limits = new Limiter();
/** Who is asking: the address Cloudflare saw, as one source (src/relay/entry.ts). */
const who = (req: Request) => source(req.headers.get("cf-connecting-ip") ?? "");
const say = (text: string, status: number) => new Response(text, { status });
const asked = (url: URL, method: string) => url.pathname.startsWith(PREFIX + "/") ? ask(url.pathname.slice(PREFIX.length), method, url.searchParams) : undefined;
/** The names this service keeps for itself (SPEC §17), from the Worker's variable (`keptOf`): read once, and again if it is another. */
let own: { said: string | undefined; names: ReadonlySet<string> | { no: string } } | undefined;
const kept = (env: Env): ReadonlySet<string> | { no: string } => {
  if (!own || own.said !== env.RESERVED) own = { said: env.RESERVED, names: keptOf(env.RESERVED) };
  return own.names;
};
/** Said for a name where the service has no list of the names it keeps: as an answer about a name is, readable from any page. */
const unready = (no: string) => Response.json({ error: no }, { status: 503, headers: OPEN });
/** The trial its deployment lends (SPEC §18), from the Worker's variable: read once, and again if it is another. */
let lent: { said: string | undefined; trial: TrialSettings | null | { no: string } } | undefined;
const trial = (env: Env): TrialSettings | null | { no: string } => {
  if (!lent || lent.said !== env.TRIAL) lent = { said: env.TRIAL, trial: trialOf(env.TRIAL) };
  return lent.trial;
};
const NO_STORE = { "cache-control": "no-store" };
/** The list of retired hashes this Worker was built with, read once: one it cannot read is said, where a hash is asked for. */
let gone: readonly Retired[] | { no: string } | undefined;
const retiredNow = (): readonly Retired[] | { no: string } => {
  if (gone) return gone;
  try {
    return gone = retiredList(retired);
  } catch (e) {
    return gone = { no: `this service cannot say which of Io's releases it gives (${(e as Error).message})` };
  }
};
/** The one object that keeps every release (`Releases`); woken once by each isolate, which is when a deploy's own is kept. */
const releases = (env: Env) => env.RELEASES.get(env.RELEASES.idFromName("releases"));
let woken = false;

/**
 * The trial model at the entry: its offer and its list; a key, once the name's own object has said that its computer
 * signed for it; an origin's socket and the model's requests, to the one object that holds the trial (`TrialModel`),
 * a request's body read and edited here first (the JSON work is the edge's, not that one object's).
 */
async function lend(req: Request, env: Env, a: Extract<Asked, { what: "trial" }>, url: URL): Promise<Response> {
  const t = trial(env);
  if (t && "no" in t) return Response.json({ error: t.no }, { status: 503, headers: OPEN });
  if (!t) return Response.json({ error: "this service lends no model" }, { status: 404, headers: OPEN });
  const hub = env.TRIALS.get(env.TRIALS.idFromName("trial"));
  switch (a.op) {
    case "offer":
      return Response.json(offerOf(t), { headers: OPEN });
    case "models":
      return Response.json(modelsOf(t, url.host), { headers: NO_STORE });
    case "none":
      return refusal(a.api, "none", "There is nothing of the trial model's at this address.");
    case "origin":
      return hub.fetch(req);
    case "key": {
      const said = keyAsk(await readJson(req), Date.now());
      if (typeof said === "string") return Response.json({ error: said }, { status: 400, headers: NO_STORE });
      // (whether the name's computer signed it is the name's own object's to say: its record is kept there)
      const signed = await env.NAMES.get(env.NAMES.idFromName(said.name)).fetch(new Request(`${url.origin}${PREFIX}/names/${said.name}/trial`, {
        method: "POST",
        body: JSON.stringify({ ...said, host: url.host }),
      }));
      const root = signed.ok ? (await signed.json() as { root?: string }).root : undefined;
      if (!root) return Response.json({ error: "not signed by the computer of the box this name points at" }, { status: 403, headers: NO_STORE });
      return hub.fetch(new Request(`${url.origin}${PREFIX}/model/issue`, { method: "POST", body: JSON.stringify({ ...said, root, source: who(req) }) }));
    }
    case "api": {
      const key = keyOf(req.headers);
      if (!key) return refusal(a.api, "key", WORDS.key);
      const cl = Number(req.headers.get("content-length"));
      if (Number.isFinite(cl) && cl > BODY) {
        return refusal(a.api, "big", `The request is larger than the trial takes (${BODY >> 20} MiB).`);
      }
      const hash = await keyHash(key);
      // Verify the trial key exists before buffering up to 4 MiB in the edge isolate.
      const check = await hub.fetch(new Request(`${url.origin}${PREFIX}/model/check`, { method: "POST", headers: { "x-io-key": hash } }));
      if (!check.ok) return refusal(a.api, "key", WORDS.key);
      let bytes: Uint8Array;
      try {
        bytes = await readCapped(req.body, BODY, { timeoutMs: 30_000, signal: req.signal });
      } catch (e) {
        const msg = String((e as Error)?.message ?? "");
        if (msg.includes("timed out")) return refusal(a.api, "bad", "The request body took too long to arrive.");
        return refusal(a.api, "big", `The request is larger than the trial takes (${BODY >> 20} MiB).`);
      }
      const c = contain(a.api, bytes, t);
      if ("why" in c) return refusal(a.api, c.status === 413 ? "big" : "bad", c.why);
      const told = { "x-io-key": hash, "x-io-api": a.api, "x-io-stream": c.stream ? "1" : "", "x-io-bound": String(c.bound), "x-io-bytes": String(bytes.length), "x-io-source": who(req) };
      return hub.fetch(new Request(`${url.origin}${PREFIX}/model/ask`, { method: "POST", headers: { ...passOn(req.headers), ...told }, body: c.body as BodyInit, signal: req.signal }));
    }
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url), a = asked(url, req.method);
    // (the first time this code runs here, the object of releases is woken: it keeps this deploy's own, from this
    // Worker's own files, whatever was asked; deploy/agree.sh asks for that installer right after a deploy)
    if (!woken) {
      woken = true;
      ctx.waitUntil(releases(env).fetch(`${url.origin}${PREFIX}/releases/keep`, { method: "POST" }).then((r) => void r.body?.cancel(), () => void (woken = false)));
    }
    if (!a) return say("not found", 404);
    const keeps = kept(env);
    if ("no" in keeps && (a.what === "name" || a.what === "package" || a.what === "said" || a.what === "leave" || (a.what === "byHash" && a.kind === "package"))) return unready(keeps.no as string);
    // (a change to a name, or a browser's question before one, from another site's page: refused before it is counted)
    if ((a.what === "leave" || (a.what === "name" && req.method === "POST")) && foreign(req.headers.get("origin"), req.headers.get("host"))) {
      return new Response(FOREIGN, { status: 403, headers: OPEN });
    }
    // counted against whoever asks, here at the entry and before anything is woken for them: never against a name or a box
    // (said so that a page of any origin can read it, where it is the names service that was asked)
    if (a.count && !limits.allow(a.count, who(req))) return a.what === "name" || a.what === "leave" ? new Response("slow down", { status: 429, headers: OPEN }) : say("slow down", 429);
    if (a.what === "trial") return await lend(req, env, a, url);
    if (a.what === "install") return new Response(install, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache" } });
    if (a.what === "said") return Response.json(a.answer.body, { status: a.answer.status, headers: OPEN });
    if (a.what === "leave") return new Response(null, { status: 204, headers: LEAVE });
    if (a.what === "name") return env.NAMES.get(env.NAMES.idFromName(a.name)).fetch(req);
    if (a.what === "package" || (a.what === "byHash" && a.kind === "package")) {
      // only for a name whose setup is under way, or that stands (to its computer, which signed this request minutes
      // ago, or to be recovered): the name's own object says which (`NameService.package`)
      const q = await packageAsk(req, a.name);
      if (!q) return say(NOT_GIVEN, 403);
      const ok = await env.NAMES.get(env.NAMES.idFromName(q.name)).fetch(new Request(`${url.origin}${PREFIX}/names/${q.name}/package`, {
        method: "POST",
        body: JSON.stringify(q),
      }));
      if (!ok.ok) return say(NOT_GIVEN, 403);
      if (a.what === "package") return new Response(pkg, { headers: { "content-type": "application/gzip", "cache-control": "no-store" } });
    }
    // (an installer, or a package once it is let through as above: what the object of releases says of its hash)
    if (a.what === "byHash") return releases(env).fetch(new Request(`${url.origin}${PREFIX}${a.kind === "installer" ? `/install/${a.sha}.sh` : `/io/${a.sha}.tgz`}`));
    if ("id" in a) return env.BOXES.get(env.BOXES.idFromName(a.id)).fetch(req);
    return say("not found", 404);
  },
};

/**
 * One object per name. Events are written by digest before a transaction advances the head; a claim's answers in its
 * few places (`offer/<slot>`), each written only once the head lists it.
 * Claim charges and refunds use the claim digest so retries at the source counter are idempotent.
 */
export class NameRecord extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS name_values (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  }

  #events(): EventKV {
    const storage = this.ctx.storage, sql = storage.sql, head = `${RECORDS}/head`;
    const get = (k: string) => sql.exec<{ v: string }>("SELECT v FROM name_values WHERE k = ?", k).toArray()[0]?.v;
    const put = (k: string, v: string) =>
      void sql.exec("INSERT INTO name_values (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
    const key = (digest: string) => `${RECORDS}/event/${digest}`, place = (slot: number) => `${RECORDS}/offer/${slot}`;
    return {
      getHead: () => {
        const raw = get(head);
        return Promise.resolve(raw === undefined ? undefined : JSON.parse(raw) as NameHead);
      },
      casHead: (_name, expected, next) => Promise.resolve(storage.transactionSync(() => {
        if (get(head) !== JSON.stringify(expected)) return false;
        if (next === undefined) sql.exec("DELETE FROM name_values WHERE k = ?", head);
        else put(head, JSON.stringify(next));
        return true;
      })),
      getEvent: (_name, digest) => {
        const raw = get(key(digest));
        return Promise.resolve(raw === undefined ? undefined : JSON.parse(raw) as NameEvent);
      },
      putEvent: (_name, digest, event) => {
        const k = key(digest), raw = canonicalEventJson(event), saved = get(k);
        if (saved === undefined) put(k, raw);
        else if (saved !== raw) throw new Error("immutable event digest conflict");
        return Promise.resolve();
      },
      getOffer: (_name, slot) => {
        const raw = get(place(slot));
        return Promise.resolve(raw === undefined ? undefined : JSON.parse(raw) as NameOffer);
      },
      putOffer: (_name, slot, offer) => Promise.resolve(put(place(slot), JSON.stringify(offer))),
    };
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url), [, , , name, op] = url.pathname.split("/"), keeps = kept(this.env);
    if ("no" in keeps) return unready(keeps.no as string);
    const count = (what: "charge" | "back", id: string) =>
      this.env.SOURCES.get(this.env.SOURCES.idFromName(who(req))).fetch(`https://limit/${what}?id=${encodeURIComponent(id)}`, { method: "POST" });
    const names = new NameService(
      name,
      this.#events(),
      async (id) => (await count("charge", id)).ok,
      false,
      async (id) => void await count("back", id).catch(() => undefined),
      reserves(keeps, name),
      url.origin + PREFIX,
    );
    if (req.method === "POST" && op === "package") {
      const q = (await req.json()) as PackageAsk;
      const ok = await names.package(q.at, q.sig, q.recover, q.setup);
      return say(ok ? "ok" : NOT_GIVEN, ok ? 200 : 403);
    }
    if (req.method === "POST" && op === "trial") {
      const q = (await req.json()) as { op: string; host: string; at: number; sig: string };
      const root = await names.trial(q.op, q.host, q.at, q.sig);
      return root ? Response.json({ root }, { headers: NO_STORE }) : say("bad trial signature", 403);
    }
    const route = asked(url, req.method);
    if (route?.what !== "name") return say("not found", 404);
    const a = await names.serve(req.method, route.op, url.searchParams, () => readJson(req), route.headOnly);
    return Response.json(a.body, { status: a.status, headers: OPEN });
  }
}

/**
 * How many new names one source has claimed today: one object per source (an address, or an IPv6 network). Kept in
 * storage, so the count holds when the object is put to sleep between requests. A claim is charged (`/charge`), and a
 * claim given up gives the newest charge that stands back (`/back`), as often as a day allows, each by the identity of
 * its claim: said again, by the runtime or by a request sent again, it changes nothing (src/relay/entry.ts: `counted`).
 * Read, counted and written with nothing but this object's own storage awaited between: one step.
 */
export class SourceLimit extends DurableObject<Env> {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url), id = url.searchParams.get("id") ?? "";
    if ((url.pathname !== "/charge" && url.pathname !== "/back") || !id) return say("not found", 404);
    const { count, ok } = counted(await this.ctx.storage.get<ClaimCount>("count"), url.pathname === "/back" ? "back" : "charge", id);
    if (ok) {
      // (the count as it was kept before operations had identities is read no more, and goes in the same write)
      void this.ctx.storage.delete(["claims", "given"]);
      await this.ctx.storage.put("count", count);
    }
    return say(ok ? "ok" : "no", ok ? 200 : 429);
  }
}

/**
 * What a socket's attachment holds of a dial's first message: Cloudflare gives an attachment 16,384 bytes, the
 * note's own words included (a first message of 16,296 bytes was the largest it took, under workerd), and a first
 * message may be 16 KiB. A larger first message goes in the object's SQLite storage.
 */
const NOTE_HOLDS = 16_000;
/** A dial's note whose first message is in the object's storage, under the dial's name. */
type Beside = { kind: "dial"; id: string; session: string; beside: true };
type BoxPointer = { kind: "box"; id: string; host: string; challenge: string; verified?: true; pubDigest?: string };
type Attachment = Exclude<Note, { kind: "box" }> | BoxPointer | Beside;
const beside = (n: Attachment | undefined): n is Beside => n?.kind === "dial" && "beside" in n;

/** One box's exchange: its control socket, the dials that wait for it, and the pairs it took. */
export class BoxRelay extends DurableObject<Env> {
  // The sockets are Cloudflare's to keep: found again by tag and read by attachment, whatever became of this object's memory meanwhile.
  // Cloudflare does not say how far behind a socket is: a dial whose one end sends faster than the other reads is not ended here, and what waits for the slow end is Cloudflare's to hold.
  // Nor are a source's open sockets counted here: one that is idle costs nothing while its object sleeps, and how many one box's object may hold is Cloudflare's own limit.
  #x = new Exchange<WebSocket>({
    add: (s, tag, note) => (this.ctx.acceptWebSocket(s, [tag]), s.serializeAttachment(note)),
    list: (tag) => this.ctx.getWebSockets(tag),
    note: (s) => this.#note(s),
    keep: (s, note) => this.#keep(s, note),
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS early (session TEXT PRIMARY KEY, first BLOB NOT NULL, at INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS box_pub (id TEXT PRIMARY KEY, pub TEXT NOT NULL, at INTEGER NOT NULL)");
  }

  #boxPub(id: string): { digest: string; pub: BoxPublic } | undefined {
    const row = this.ctx.storage.sql.exec<{ pub: string }>("SELECT pub FROM box_pub WHERE id = ?", id).toArray()[0];
    return row && JSON.parse(row.pub);
  }

  /** Rehydrate large fields kept beside the attachment. */
  #note(s: WebSocket): Note | undefined {
    const n = s.deserializeAttachment() as Attachment | undefined;
    if (n?.kind === "box") {
      const box = { kind: "box", id: n.id, host: n.host, challenge: n.challenge } as const;
      const saved = n.verified && n.pubDigest ? this.#boxPub(n.id) : undefined;
      return saved && saved.digest === n.pubDigest ? { ...box, pub: saved.pub, pubDigest: saved.digest } : box;
    }
    if (!beside(n)) return n;
    const row = this.ctx.storage.sql.exec<{ first: ArrayBuffer }>("SELECT first FROM early WHERE session = ?", n.session).toArray()[0];
    return { kind: "dial", id: n.id, session: n.session, early: row?.first };
  }

  #keep(s: WebSocket, note: Note): void {
    const sql = this.ctx.storage.sql, was = s.deserializeAttachment() as Attachment | undefined;
    if (note.kind === "box") {
      const { id, host, challenge, pub, pubDigest } = note;
      const box: BoxPointer = { kind: "box", id, host, challenge };
      if (pub && pubDigest) {
        sql.exec("INSERT OR REPLACE INTO box_pub (id, pub, at) VALUES (?, ?, ?)", id, JSON.stringify({ digest: pubDigest, pub }), Date.now());
        box.verified = true;
        box.pubDigest = pubDigest;
      }
      return s.serializeAttachment(box);
    }
    if (was?.kind === "box" && was.verified && was.pubDigest === this.#boxPub(was.id)?.digest) {
      sql.exec("DELETE FROM box_pub WHERE id = ?", was.id);
    }
    const first = note.kind === "dial" ? note.early : undefined;
    if (note.kind === "dial" && first && first.byteLength > NOTE_HOLDS) {
      sql.exec("DELETE FROM early WHERE at < ?", Date.now() - 60_000);
      sql.exec("INSERT OR REPLACE INTO early (session, first, at) VALUES (?, ?, ?)", note.session, first, Date.now());
      return s.serializeAttachment({ kind: "dial", id: note.id, session: note.session, beside: true } satisfies Beside);
    }
    if (beside(was)) sql.exec("DELETE FROM early WHERE session = ?", was.session);
    s.serializeAttachment(note);
  }

  fetch(req: Request): Response {
    const url = new URL(req.url), a = asked(url, req.method), x = this.#x;
    if (!a || !("id" in a)) return say("not found", 404);
    if (a.what === "key") return x.key(a.id);
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return say("websocket only", 426);
    if (a.what === "c" && !x.box(a.id)) return say("no such box online", 404);
    const [client, server] = Object.values(new WebSocketPair());
    if (a.what === "box") x.listen(server, a.id, url.host);
    else if (a.what === "c") x.dial(server, a.id);
    else x.accept(server, a.id, url.host, a.session);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    return this.#x.message(ws, data);
  }

  webSocketClose(ws: WebSocket, code = 1000, reason = ""): void {
    this.#x.closed(ws, code, reason);
  }

  webSocketError(ws: WebSocket): void {
    this.#x.closed(ws, 1011, "");
  }
}

/**
 * The trial model (SPEC §18): one object, by one name, that keeps the keys' hashes and every count in its own storage
 * (SQLite, every call synchronous: a row is read, changed and written with nothing awaited between), and holds the
 * origins' sockets. Those hibernate: its runtime answers an origin's `ping` without waking it, and what it knows of an
 * origin is kept on the socket itself, so it is found there again. It sleeps only when nothing is under way: what its
 * memory held then (the requests, the line) was nothing.
 */
export class TrialModel extends DurableObject<Env> {
  #hub?: Trial<WebSocket>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  }

  #trial(): Trial<WebSocket> | undefined {
    const t = trial(this.env), sql = this.ctx.storage.sql;
    if (!t || "no" in t) return undefined;
    return this.#hub ??= new Trial({
      settings: t,
      store: {
        get: <T>(k: string) => {
          const row = sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = ?", k).toArray()[0];
          return row ? JSON.parse(row.v) as T : undefined;
        },
        put: (k, v) => void sql.exec("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, JSON.stringify(v)),
        delete: (k) => void sql.exec("DELETE FROM kv WHERE k = ?", k),
      },
      sockets: {
        add: (s, note) => (this.ctx.acceptWebSocket(s, ["origin"]), s.serializeAttachment(note)),
        list: () => this.ctx.getWebSockets("origin"),
        note: (s) => s.deserializeAttachment() as OriginNote | undefined,
        keep: (s, note) => s.serializeAttachment(note),
      },
      log: (line) => console.log(line),
    });
  }

  async fetch(req: Request): Promise<Response> {
    const hub = this.#trial(), url = new URL(req.url), path = url.pathname.slice(PREFIX.length);
    if (!hub) return Response.json({ error: "this service lends no model" }, { status: 404 });
    if (path === "/model/origin") {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return say("websocket only", 426);
      const [client, server] = Object.values(new WebSocketPair());
      hub.open(server, url.host);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path === "/model/check") {
      return new Response(null, { status: hub.hasKey(req.headers.get("x-io-key") ?? "") ? 204 : 401 });
    }
    if (path === "/model/issue") {
      const r = await hub.issue(await req.json());
      return Response.json(r.body, { status: r.status, headers: NO_STORE });
    }
    if (path === "/model/ask") {
      const h = req.headers;
      return await hub.ask({
        hash: h.get("x-io-key") ?? "",
        api: h.get("x-io-api") as Api,
        stream: h.get("x-io-stream") === "1",
        bound: +(h.get("x-io-bound") ?? 0),
        bytes: +(h.get("x-io-bytes") ?? 0),
        body: req.body ?? new Uint8Array(),
        headers: passOn(h),
        source: h.get("x-io-source") ?? undefined,
        signal: req.signal,
      });
    }
    return say("not found", 404);
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    await this.#trial()?.message(ws, data);
  }

  webSocketClose(ws: WebSocket): void {
    this.#trial()?.closed(ws);
  }

  webSocketError(ws: WebSocket): void {
    this.#trial()?.closed(ws);
  }
}

/**
 * Every installer and package this service has served, by its SHA-256 (src/relay/releases.ts): one object, by one
 * name, in its SQLite (the package in pieces of at most 1 MiB). When it starts on a deploy's code it keeps that
 * deploy's own installer and package, from the Worker's own files, if they are not there yet: nothing a request says
 * is ever kept, and nothing is taken away. It answers an installer by its hash, and a package by its hash once the
 * entry let the request through; a hash that is retired, or that it does not have, in words.
 */
export class Releases extends DurableObject<Env> {
  #kept: ReturnType<typeof sqlReleases>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#kept = sqlReleases(ctx.storage.sql);
    void ctx.blockConcurrencyWhile(async () => {
      const k = await this.#kept.keep(install, new Uint8Array(pkg), (f) => ctx.storage.transactionSync(f));
      if (k.added) console.log(`releases: kept installer ${k.installer} and package ${k.pkg}`);
    });
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url), path = url.pathname.slice(PREFIX.length), at = releaseRoute(path);
    if (path === "/releases/keep") return new Response(null, { status: 204 });
    if (!at) return say("not found", 404);
    const list = retiredNow();
    if ("no" in list) return say(list.no, 503);
    // (said in words where it is not given: the service's own address is this relay's host, SPEC §17)
    const home = `https://${url.host}/`;
    return at.kind === "installer" ? await installerAnswer(this.#kept, list, at.sha, home) : await packageAnswer(this.#kept, list, at.sha, home);
  }
}
