// Through a real relay on real sockets, and with no daemon: a stand-in box made of the channel's own accept() behind
// the box's relay link, boxes that play their part by hand where a test decides what is sent, and callers made of
// connect() or of bare sockets. What is promised here is the relay's (src/relay) and the relay link's
// (src/box/relaylink.ts): the Cloudflare relay runs the same exchange and the same entry.
import { NAME_POST_MAX, OFFER_MAX, OFFERS_MAX, signRebind } from "../src/core/names5.ts";
import { peekM1Header } from "../src/core/handshake.ts";
import { b64, unb64 } from "../src/core/bytes.ts";
import { answering, context, newBox as boxKeys } from "./world.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { accept, type BoxAddress, connect, openSocket, type Pipe, socketPipe } from "../src/core/channel.ts";
import { type BoxPublic, checkBox, generate, type Identity, idOf, sign } from "../src/core/keys.ts";
import { CLAIM_HOURS, claimOf, type Handoff, knockOf, newRecovery, openOffer, sealOffer, signBind } from "../src/core/setup.ts";
import { random, SIZE } from "../src/core/suite.ts";
import { linkRelay } from "../src/box/relaylink.ts";
import { ask, Limiter, LIMITS, source } from "../src/relay/entry.ts";
import { type Data, Exchange, type Note, type Sockets, WAITS } from "../src/relay/exchange.ts";
import { BODY, readJson, RECORDS, type NameRec, NOT_GIVEN } from "../src/relay/names.ts";
import { acceptText, relayText } from "../src/relay/proof.ts";
import { Relay, SOCKETS } from "../src/relay/relay.ts";
import { keyHash, MemoryStore, originText } from "../src/relay/trial.ts";

const firstFrame = Uint8Array.of(5, 1).buffer;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function until<T>(check: () => T | undefined | null | false, ms = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const v = check();
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error("timed out"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

/**
 * With IO_RELAY set to a relay's address, the tests that need nothing of this process's own relay are run against
 * that one instead (the Cloudflare relay under workerd, say: it has the waits it ships with, so they take their time).
 */
const ELSEWHERE = Deno.env.get("IO_RELAY");
/**
 * Sockets, and the channel's own deadlines, outlive a test by a moment: these tests check what they promise, not that.
 * And one that waits for something that never comes fails, instead of waiting.
 */
const io = (name: string, fn: () => Promise<void>, ignore = false) =>
  Deno.test({
    name,
    ignore,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: () => {
      let late: ReturnType<typeof setTimeout> | undefined;
      const never = new Promise<void>((_, no) => late = setTimeout(() => no(new Error("it did not finish")), ELSEWHERE ? 90_000 : 30_000));
      return Promise.race([fn(), never]).finally(() => clearTimeout(late));
    },
  });
/** A test of what only the relay in this process has: its sockets, its name, a wait made short. */
const own = (name: string, fn: () => Promise<void>) => io(name, fn, !!ELSEWHERE);

/** A box's keys: the computer's own, and the daemon's with the computer's key vouching for it. */
async function newBox() {
  const { root, daemon, pub } = await boxKeys();
  return { root, daemon, pub, id: root.id, addr: { id: root.id, key: daemon.pub } as BoxAddress };
}
type Keys = Awaited<ReturnType<typeof newBox>>;

/** A relay on a local port (or the one named in IO_RELAY). `asked`: how many requests this process's relay has been handed. */
function start(opts: ConstructorParameters<typeof Relay>[0] = {}) {
  if (ELSEWHERE) {
    const at = new URL(ELSEWHERE);
    return { port: +at.port, host: at.host, url: ELSEWHERE, ws: (path: string) => ELSEWHERE.replace(/^http/, "ws") + path, stop: () => Promise.resolve(), asked: () => 0 };
  }
  const relay = new Relay(opts);
  let asked = 0;
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req, info) => (asked++, relay.handle(req, info)));
  const port = server.addr.port, host = `127.0.0.1:${port}`;
  const stop = async () => {
    relay.close();
    await server.shutdown();
  };
  return { port, host, url: `http://${host}`, ws: (path: string) => `ws://${host}${path}`, stop, asked: () => asked };
}
type Started = ReturnType<typeof start>;

/** Whether a relay knows a box by that id (its answer to a request for the box's public record). */
const known = async (r: Started, id: string) => {
  const res = await fetch(`${r.url}/key/${id}`);
  await res.body?.cancel();
  return res.status === 200 ? true : res.status === 404 ? false : res.status;
};

/** A caller as far as a relay knows one, for requests that are handed to it without a connection. */
const from = (hostname: string) => ({ remoteAddr: { transport: "tcp", hostname, port: 1 } }) as Deno.ServeHandlerInfo;

/** A stand-in box: accept() behind the box's relay link. It lets in the keys it is told to, and says back what it hears. */
async function standIn(r: Started, k: Keys) {
  const members = new Map<string, Identity>(), pipes: Pipe[] = [];
  let up = false;
  const link = linkRelay(r.url, k.daemon, k.pub, k.id, async (pipe, m1) => {
    pipes.push(pipe);
    await pipe.next(); // The splice forwards M1 too; wait for the relay to finish accepting before closing.
    const header = peekM1Header(m1);
    const me = header && members.get(b64(header.slot));
    if (!me) return pipe.close(4401, "refused");
    const got = await accept(pipe, { ...answering(k.id, me), first: m1, key: k.daemon, peer: me.pub });
    for (let m = await got?.channel.recv(); got && m; m = await got.channel.recv()) await got.channel.send({ heard: m });
  }, (m) => m.startsWith("reachable") && (up = true));
  await until(() => up);
  const stop = () => {
    link.stop();
    for (const p of pipes) p.close();
  };
  return { members, stop };
}

/** A box that plays its part by hand: it proves its key, hears of dials, and takes one when the test says so. */
async function byHand(r: Started, k: Keys) {
  const incoming: string[] = [], control = new WebSocket(r.ws(`/box/${k.id}`));
  let ready = false, closed: number | undefined;
  control.onclose = (e) => closed = e.code;
  control.onmessage = async (ev) => {
    const m = JSON.parse(ev.data);
    if (m.challenge) control.send(JSON.stringify({ box: k.pub, sig: await sign(k.daemon, "relay", relayText(r.host, m.challenge)) }));
    if (m.ready) ready = true;
    if (m.incoming) {
      assert(typeof m.m1 === "string" && unb64(m.m1).length > 0);
      incoming.push(m.incoming);
    }
  };
  await until(() => ready);
  /** Its yes to a dial (as the test spells it): the box's end of the dial, or null when the relay did not take the yes. */
  const take = async (session: string, o: { as?: string; signer?: Identity; host?: string } = {}) => {
    const sig = await sign(o.signer ?? k.daemon, "relay accept", acceptText(o.host ?? r.host, o.as ?? k.id, session));
    try {
      const socket = await openSocket(r.ws(`/a/${o.as ?? k.id}/${session}`));
      const pipe = socketPipe(socket);
      socket.send(JSON.stringify({ sig }));
      const first = await pipe.next();
      if (first === null) return null;
      let buffered: Uint8Array | undefined = first;
      return { ...pipe, next: () => {
        if (!buffered) return pipe.next();
        const got = buffered;
        buffered = undefined;
        return Promise.resolve(got);
      } };
    } catch {
      return null;
    }
  };
  return { control, incoming, take, closed: () => closed };
}

/** A bare caller's socket, and how it was closed once it is. */
async function bare(r: Started, id: string, headers: Record<string, string> = {}) {
  // (Deno's own: a socket may be given headers, which is how a test comes from behind a proxy)
  const s = new WebSocket(r.ws(`/c/${id}`), { headers });
  s.binaryType = "arraybuffer";
  const got: (string | ArrayBuffer)[] = [];
  let ended: { code: number; reason: string } | undefined;
  s.onmessage = (ev) => got.push(ev.data);
  const closed = new Promise<{ code: number; reason: string }>((res) => s.onclose = (e) => res(ended = { code: e.code, reason: e.reason }));
  await new Promise((res, rej) => (s.onopen = res, s.onerror = () => rej(new Error("refused"))));
  return { s, got, closed, ended: () => ended };
}

/** A WebSocket client on a plain connection: it names any host, and reads nothing once it is connected. */
async function raw(port: number, path: string, host: string) {
  const conn = await Deno.connect({ hostname: "127.0.0.1", port }), enc = new TextEncoder();
  await conn.write(enc.encode(
    `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  ));
  const buf = new Uint8Array(4096), status = new TextDecoder().decode(buf.subarray(0, await conn.read(buf) ?? 0)).split("\r\n")[0];
  if (!status.includes(" 101 ")) {
    conn.close();
    throw new Error(status);
  }
  /** One short binary message (masked, as a client's must be). */
  const say = (text: string) => conn.write(new Uint8Array([0x82, 0x80 | text.length, 0, 0, 0, 0, ...enc.encode(text)]));
  return { say, close: () => conn.close() };
}

/**
 * A socket of a test's own, and an exchange that keeps such sockets: things reach it at the very moment the test
 * says (through real sockets one comes after the other), and a socket that was closed stays where it is kept, as
 * one does whose close is not through yet.
 */
class Loose {
  got: Data[] = [];
  closed?: number;
  send(d: Data) {
    this.got.push(d);
  }
  close(code?: number) {
    this.closed ??= code;
  }
}
function loose(): Exchange<Loose> {
  const kept = new Map<Loose, { tag: string; note: Note }>();
  const sockets: Sockets<Loose> = {
    add: (s, tag, note) => void kept.set(s, { tag, note }),
    list: (tag) => [...kept].filter(([, k]) => k.tag === tag).map(([s]) => s),
    note: (s) => kept.get(s)?.note,
    keep: (s, note) => void (kept.get(s)!.note = note),
  };
  return new Exchange(sockets);
}

own("relay: an origin that disconnects without saying bye cannot take a queued request", async () => {
  const key = await keyHash("active"), store = new MemoryStore(), identity = await generate();
  store.put(`k:${key}`, "ivy");
  store.put("n:ivy", { key, made: Date.now() });
  const settings = { model: "test", context: 4096, answer: 256, minute: 10, tokens: 10000, all: 10000, atOnce: 1, origins: [identity.fp] };
  const relay = new Relay({
    names: () => ({ get: () => Promise.resolve(undefined), put: () => Promise.resolve() }),
    trial: { settings, store, log() {} },
  });
  const host = "127.0.0.1", info = from(host), origin = new Loose(), socket = origin as unknown as WebSocket;
  const upgrade = Deno.upgradeWebSocket;
  try {
    Deno.upgradeWebSocket = () => ({ socket, response: new Response() });
    await relay.handle(new Request(`http://${host}/model/origin`), info);
  } finally {
    Deno.upgradeWebSocket = upgrade;
  }
  const controller = new AbortController();
  try {
    socket.onopen!(new Event("open"));
    const { challenge } = JSON.parse(String(origin.got[0]));
    const sig = await sign(identity, "trial origin", originText(host, challenge));
    socket.onmessage!(new MessageEvent("message", { data: JSON.stringify({ v: 5, origin: identity.pub, sig, most: 1 }) }));
    await until(() => origin.got.includes('{"t":"ok"}'));
    const ask = () => relay.handle(new Request(`http://${host}/model/v1/messages`, {
      method: "POST", headers: { "x-api-key": "active" }, body: "{}", signal: controller.signal,
    }), info);
    const first = ask();
    await until(() => store.get<{ asked: number }>("n:ivy")?.asked === 1);
    const next = ask();
    await until(() => store.get<{ asked: number }>("n:ivy")?.asked === 2);
    const before = origin.got.length;
    socket.onclose!(new CloseEvent("close"));
    assertEquals((await first).status, 502);
    assertEquals(origin.got.length, before, "the second request must still be waiting");
    controller.abort();
    assertEquals((await next).status, 529);
  } finally {
    controller.abort();
    relay.close();
  }
});

/**
 * Runs `f` with the clock taken out of it: the deadlines it sets are the test's to ring, at a moment no clock can be
 * told to keep (the very one at which something else is being checked).
 */
function rung(f: () => void): (() => void)[] {
  const set = globalThis.setTimeout, rings: (() => void)[] = [];
  globalThis.setTimeout = ((ring: () => void) => (rings.push(ring), 0)) as unknown as typeof setTimeout;
  try {
    f();
  } finally {
    globalThis.setTimeout = set;
  }
  return rings;
}

io("relay: a device reaches its box by id, the relay carries only ciphertext, and how the box closes a dial is said to the caller", async () => {
  const r = start(), k = await newBox(), absent = await newBox(), crossed: string[] = [];
  // a box that is not there has no record, and cannot be dialed
  assertEquals([await known(r, k.id), await openSocket(r.ws(`/c/${absent.id}`)).then(() => "dialed", () => "refused")], [false, "refused"]);
  const box = await standIn(r, k), laptop = await generate();
  box.members.set(laptop.id, laptop);
  // what the relay gives out for an id checks out against that id by itself: the computer's own key hashes to it,
  // and vouches for the key the daemon answers with
  const pub = await (await fetch(`${r.url}/key/${k.id}`)).json() as BoxPublic;
  assert(await checkBox(pub) && await idOf(pub.root) === k.id);
  assertEquals(pub.key, k.daemon.pub);
  const seen = (d: Uint8Array | null) => (d && crossed.push(new TextDecoder().decode(d)), d);
  const pipe = socketPipe(await openSocket(r.ws(`/c/${k.id}`)));
  const tapped: Pipe = { ...pipe, send: (d) => pipe.send(seen(d)!), next: async () => seen(await pipe.next()) };
  const c = await connect(tapped, { ...context(k.id, laptop), me: laptop, box: { id: k.id, key: pub.key }, name: "laptop" });
  await c.send({ say: "a secret sentence" });
  assertEquals(await c.recv(), { heard: { say: "a secret sentence" } });
  assert(crossed.length >= 4 && !crossed.some((s) => s.includes("secret")), "plaintext crossed the relay");
  // a stranger is turned away by the box, and the box's own word for it reaches the caller through the relay
  const far = socketPipe(await openSocket(r.ws(`/c/${k.id}`)));
  const stranger = await generate();
  await assertRejects(() => connect(far, { ...context(k.id, stranger), me: stranger, box: k.addr, name: "stranger" }), "ended during handshake");
  assertEquals(await until(() => far.ended?.()), { code: 4401, reason: "refused" });
  c.close();
  box.stop();
  await r.stop();
});

io("relay: only the daemon's key registers a box, with the computer's key vouching for it, and only under the relay's own name", async () => {
  const r = start(), k = await newBox(), box = await standIn(r, k), stranger = await newBox(), laptop = await generate();
  box.members.set(laptop.id, laptop);
  const register = (said: (challenge: string) => Promise<unknown>) => {
    const s = new WebSocket(r.ws(`/box/${k.id}`));
    const closed = new Promise<number>((res) => s.onclose = (e) => res(e.code));
    s.onmessage = async (ev) => {
      const proof = await said(JSON.parse(ev.data).challenge);
      s.send(typeof proof === "string" ? proof : JSON.stringify(proof));
    };
    return closed;
  };
  const sig = (who: Identity, challenge: string, host = r.host) => sign(who, "relay", relayText(host, challenge));
  // another box's keys under this box's id
  assertEquals(await register(async (c) => ({ box: stranger.pub, sig: await sig(stranger.daemon, c) })), 4401);
  // this box's public record, without the daemon's key; and with the computer's own key, which answers no network
  assertEquals(await register(async (c) => ({ box: k.pub, sig: await sig(stranger.daemon, c) })), 4401);
  assertEquals(await register(async (c) => ({ box: k.pub, sig: await sig(k.root, c) })), 4401);
  // this computer's key with a daemon key it never vouched for
  assertEquals(await register(async (c) => ({ box: { ...k.pub, key: stranger.pub.key }, sig: await sig(stranger.daemon, c) })), 4401);
  // the box's own proof, as it signs it at another relay: passed on to this one, it is good for nothing
  assertEquals(await register(async (c) => ({ box: k.pub, sig: await sig(k.daemon, c, "relay.evil.example") })), 4401);
  // a proof is its two fields and nothing more, of the size of one (here: the real one, and blanks after it), and an object at all
  assertEquals(await register(async (c) => ({ box: k.pub, sig: await sig(k.daemon, c), more: 1 })), 4401);
  assertEquals(await register(async (c) => JSON.stringify({ box: k.pub, sig: await sig(k.daemon, c) }).padEnd(36_001, " ")), 4401);
  assertEquals(await register(() => Promise.resolve("[]")), 4401);
  // ...and through all of it the real box is the box
  const c = await connect(socketPipe(await openSocket(r.ws(`/c/${k.id}`))), { ...context(k.addr.id, laptop), me: laptop, box: k.addr, name: "laptop" });
  await c.send({ still: "here" });
  assertEquals(await c.recv(), { heard: { still: "here" } });
  c.close();
  box.stop();
  await r.stop();
});

own("relay: a request for another name than the relay's own is refused, and a relay given no name is this computer's alone", async () => {
  const r = start(), k = await newBox();
  // a box signs the name of the relay it is at: sent on to this relay under that name, the request is not even heard
  await assertRejects(() => raw(r.port, `/box/${k.id}`, "relay.evil.example"), " 421 ");
  (await raw(r.port, `/box/${k.id}`, `localhost:${r.port}`)).close();
  await r.stop();
  const named = new Relay({ hosts: ["relay.example.org", "relay.example.org:8443"] });
  const asked = (host: string) => Promise.resolve(named.handle(new Request(`http://${host}/key/${k.id}`), from("203.0.113.9"))).then((x) => x.status);
  assertEquals(await asked("relay.example.org"), 404, "by its own name it is heard: no such box");
  assertEquals(await asked("RELAY.example.org:8443"), 404);
  assertEquals(await asked("relay.example.org:9999"), 421);
  assertEquals(await asked("relay.evil.example"), 421);
  assertEquals(await asked("127.0.0.1:7780"), 421, "and a relay that has a name is not the loopback's");
});

io("relay: a dial is taken once, by the box it was for and only on that box's own yes; a wrong yes costs the dial nothing", async () => {
  const r = start(), ka = await newBox(), a = await byHand(r, ka), kb = await newBox(), b = await byHand(r, kb);
  const caller = socketPipe(await openSocket(r.ws(`/c/${ka.id}`)));
  caller.send(new Uint8Array([3, 1, 2]));
  const session = await until(() => a.incoming[0]);
  // the other box cannot take it: not under its own id, not under the first one's
  assertEquals(await b.take(session), null);
  assertEquals(await b.take(session, { as: ka.id, signer: kb.daemon }), null);
  // nor is a yes good that the box signed at another relay, or one by the computer's own key
  assertEquals(await a.take(session, { host: "relay.evil.example" }), null);
  assertEquals(await a.take(session, { signer: ka.root }), null);
  // none of that cost the dial anything: its box takes it, and has the caller's first message first
  const end = await a.take(session);
  assert(end, "the dial still waited for its box");
  caller.send(new Uint8Array([4]));
  caller.send(new Uint8Array([5]));
  assertEquals([[...(await end.next())!], [...(await end.next())!], [...(await end.next())!]], [[3, 1, 2], [4], [5]]);
  end.send(new Uint8Array([9]));
  assertEquals([...(await caller.next())!], [9]);
  assertEquals(await a.take(session), null, "once");
  assertEquals(b.incoming, [], "and the other box never heard of it");
  caller.close();
  a.control.close(), b.control.close();
  await r.stop();
});

io("relay: a dial that says nothing costs its box nothing and is closed; the box hears of a dial when its first message is in", async () => {
  const waits = { ...WAITS };
  Object.assign(WAITS, { first: 400, accept: 600 });
  const r = start(), k = await newBox(), box = await byHand(r, k);
  try {
    // sixteen sockets that dial and say nothing (a heartbeat is nothing)
    const silent = await Promise.all(Array.from({ length: 16 }, () => bare(r, k.id)));
    silent[0].s.send("ping");
    // meanwhile one that speaks is told of at once
    const caller = await bare(r, k.id);
    caller.s.send(new Uint8Array(2066));
    const session = await until(() => box.incoming[0]);
    // before its box answers a caller says one thing: more ends the dial, and nothing is left half said
    caller.s.send(new Uint8Array(1));
    assertEquals((await caller.closed).code, 4413);
    assertEquals(await box.take(session), null);
    assertEquals((await Promise.all(silent.map((d) => d.closed))).map((e) => e.code), Array(16).fill(4408));
    assertEquals([box.incoming.length, silent[0].got], [1, ["pong"]], "the box heard of one dial; the relay answered the heartbeat itself");
    // and that one thing is the size of a first message: 16 KiB at most (the fourth revision's is 9,702 bytes, SPEC §3)
    const large = await bare(r, k.id);
    large.s.send(new Uint8Array((16 << 10) + 1));
    assertEquals((await large.closed).code, 4413);
    assertEquals(box.incoming.length, 1, "the box hears nothing of a first message that is too large");
    // one byte more than a relay of an earlier release took (8 KiB), a first message of the fourth revision's very
    // size, and the largest: the box is told of each, and is handed it whole
    for (const [n, size] of [(8 << 10) + 1, 9702, 16 << 10].entries()) {
      const told = await bare(r, k.id), first = crypto.getRandomValues(new Uint8Array(size));
      told.s.send(first);
      const taken = await box.take(await until(() => box.incoming[1 + n]));
      assertEquals(Array.from(await taken!.next() ?? []), Array.from(first), `a first message of ${size} bytes`);
      told.s.close();
    }
    // a dial its box does not take is closed too
    const untaken = await bare(r, k.id);
    untaken.s.send(new Uint8Array(16 << 10));
    assertEquals((await untaken.closed).code, 4504);
    assertEquals(box.incoming.length, 5);
  } finally {
    Object.assign(WAITS, waits);
    box.control.close();
    await r.stop();
  }
});

io("relay: a box has its time to prove its key, whatever else it says meanwhile", async () => {
  const waits = { ...WAITS };
  WAITS.proof = 400;
  const r = start(), k = await newBox(), got: string[] = [];
  try {
    const s = new WebSocket(r.ws(`/box/${k.id}`)), t0 = Date.now();
    s.onmessage = (ev) => (got.push(ev.data), got.length < 4 && s.send("ping"));
    const code = await new Promise<number>((res) => s.onclose = (e) => res(e.code));
    assertEquals([code, got.slice(1)], [4408, ["pong", "pong", "pong"]]);
    assert(Date.now() - t0 >= 350, "not before its time");
    assertEquals(await known(r, k.id), false);
  } finally {
    Object.assign(WAITS, waits);
    await r.stop();
  }
});

io("relay: a box that says its proof twice stays the box; when it dials again the newer proof takes the older socket's place", async () => {
  const r = start(), k = await newBox();
  const first = new WebSocket(r.ws(`/box/${k.id}`));
  let readies = 0, closed: number | undefined;
  first.onclose = (e) => closed = e.code;
  first.onmessage = async (ev) => {
    const m = JSON.parse(ev.data), proof = m.challenge && JSON.stringify({ box: k.pub, sig: await sign(k.daemon, "relay", relayText(r.host, m.challenge)) });
    if (proof) (first.send(proof), first.send(proof), first.send(proof));
    if (m.ready) readies++;
  };
  await until(() => readies);
  await sleep(200);
  assertEquals([closed, readies, await known(r, k.id)], [undefined, 1, true]);
  // the box restarted: its new socket is the box, the old one is told, and dials are told to the new one
  const again = await byHand(r, k);
  assertEquals(await until(() => closed), 4409);
  const caller = await bare(r, k.id);
  caller.s.send(new Uint8Array([7]));
  await until(() => again.incoming[0]);
  assertEquals(again.closed(), undefined);
  caller.s.close(), again.control.close();
  await r.stop();
});

Deno.test("relay: said to the exchange at the very same moment, a proof is checked once and a dial is taken once", async () => {
  // (sockets of the test's own, so that things reach the exchange together)
  const x = loose(), k = await newBox(), host = "relay.example.org", control = new Loose();
  try {
    x.listen(control, k.id, host);
    const proof = JSON.stringify({ box: k.pub, sig: await sign(k.daemon, "relay", relayText(host, JSON.parse(control.got[0] as string).challenge)) });
    await Promise.all([x.message(control, proof), x.message(control, proof), x.message(control, proof)]);
    assertEquals([control.closed, control.got.slice(1)], [undefined, ['{"ready":true}']], "the box is not put out by its own second word");
    const caller = new Loose(), first = new Loose(), second = new Loose();
    x.dial(caller, k.id);
    await x.message(caller, firstFrame);
    const { incoming, m1 } = JSON.parse(control.got[2] as string);
    assertEquals(m1, b64(new Uint8Array(firstFrame)));
    const yes = JSON.stringify({ sig: await sign(k.daemon, "relay accept", acceptText(host, k.id, incoming)) });
    x.accept(first, k.id, host, incoming);
    x.accept(second, k.id, host, incoming);
    await Promise.all([x.message(first, yes), x.message(second, yes)]);
    assertEquals(first.got.length + second.got.length, 1);
    assertEquals(first.closed ?? second.closed, 4404);

  } finally {
    x.stop();
  }
});

own("relay: a registration whose time is up is over at that moment, and so is a dial, not when its socket has closed: what was being checked for it changes nothing", async () => {
  const waits = { ...WAITS }, x = loose(), k = await newBox(), host = "relay.example.org";
  const proofOf = async (s: Loose) => JSON.stringify({ box: k.pub, sig: await sign(k.daemon, "relay", relayText(host, JSON.parse(s.got[0] as string).challenge)) });
  try {
    const old = new Loose(), box = new Loose(), slow = new Loose(), silent = new Loose();
    // (the box has dialed twice: its first socket was replaced, and is still where the exchange keeps it)
    for (const s of [old, box]) {
      x.listen(s, k.id, host);
      await x.message(s, await proofOf(s));
    }
    assertEquals([old.closed, x.box(k.id)?.s === box], [4409, true], "a socket that was replaced is the box's no more, from that moment");
    // the same box dials again, and its time runs out while its proof is being checked
    const [late] = rung(() => x.listen(slow, k.id, host)), proof = await proofOf(slow), checked = x.message(slow, proof);
    late();
    await checked;
    assertEquals([slow.closed, slow.got.length, box.closed, x.box(k.id)?.s === box], [4408, 1, undefined, true], "a proof that was too slow puts no box out");
    // ...or before it has said anything: its socket is still there, and what it says now is not heard
    WAITS.proof = 50;
    x.listen(silent, k.id, host);
    await sleep(120);
    await x.message(silent, await proofOf(silent));
    assertEquals([silent.closed, silent.got.length, box.closed, x.box(k.id)?.s === box], [4408, 1, undefined, true]);
    // a dial its box is told of and says yes to: the dial's time runs out while that yes is being checked
    const caller = new Loose(), taker = new Loose();
    x.dial(caller, k.id);
    const [unanswered] = rung(() => void x.message(caller, firstFrame));
    const { incoming } = JSON.parse(box.got.at(-1) as string);
    const yes = JSON.stringify({ sig: await sign(k.daemon, "relay accept", acceptText(host, k.id, incoming)) });
    x.accept(taker, k.id, host, incoming);
    const asked = x.message(taker, yes);
    unanswered();
    await asked;
    assertEquals([caller.closed, taker.got], [4504, []], "a yes that was too slow has no dial");
    // ...and a caller whose time to speak ran out is not heard after it: its box is told of no dial
    const mute = new Loose(), told = box.got.length, [tooQuiet] = rung(() => x.dial(mute, k.id));
    tooQuiet();
    await x.message(mute, firstFrame);
    assertEquals([mute.closed, box.got.length - told], [4408, 0]);
  } finally {
    Object.assign(WAITS, waits);
    x.stop();
  }
});

own("relay: a dial its box did not take in time is gone at that moment, however long its caller's socket takes to close", async () => {
  const waits = { ...WAITS };
  WAITS.accept = 300;
  const r = start(), k = await newBox(), box = await byHand(r, k);
  // a caller that says its first message and never reads again: it does not answer the relay's close, and its socket stays
  const caller = await raw(r.port, `/c/${k.id}`, r.host);
  try {
    await caller.say("first");
    const session = await until(() => box.incoming[0]);
    await sleep(WAITS.accept + 150);
    assertEquals(await box.take(session), null, "the box's yes came too late: there is no dial to take");
  } finally {
    Object.assign(WAITS, waits);
    caller.close(), box.control.close();
    await r.stop();
  }
});

io("relay: how one end closes is said to the other as it was said, the longest reason whole; what is no application's code is a plain close", async () => {
  const r = start(), k = await newBox(), box = await byHand(r, k);
  const pair = async () => {
    const caller = await bare(r, k.id), n = box.incoming.length;
    caller.s.send(new Uint8Array([1]));
    const session = await until(() => box.incoming[n]);
    const sig = await sign(k.daemon, "relay accept", acceptText(r.host, k.id, session));
    const s = new WebSocket(r.ws(`/a/${k.id}/${session}`));
    const closed = new Promise<{ code: number; reason: string }>((res) => s.onclose = (e) => res({ code: e.code, reason: e.reason }));
    await new Promise((res) => s.onopen = res);
    await new Promise<void>((resolve) => { s.onmessage = () => resolve(); s.send(JSON.stringify({ sig })); });
    return { caller, s, closed };
  };
  // 123 bytes is the most a close can carry, in letters of one byte or of more: the box's word to its device, and back
  const longest = "r".repeat(123), accented = "é".repeat(61) + "!";
  const one = await pair();
  one.s.close(4403, longest);
  assertEquals(await one.caller.closed, { code: 4403, reason: longest });
  const two = await pair();
  two.caller.s.close(4999, accented);
  assertEquals(await two.closed, { code: 4999, reason: accented });
  const three = await pair();
  three.s.close(3000, "not the application's");
  assertEquals(await three.caller.closed, { code: 1000, reason: "" });
  box.control.close();
  await r.stop();
});

io("relay: a message larger than any the channel sends ends the dial for both ends, and is not passed on", async () => {
  const r = start(), k = await newBox(), box = await byHand(r, k), caller = await bare(r, k.id);
  caller.s.send(new Uint8Array([1]));
  // (the box's end is a bare socket here: one that would take anything, were it passed on)
  const session = await until(() => box.incoming[0]);
  const sig = await sign(k.daemon, "relay accept", acceptText(r.host, k.id, session));
  const s = new WebSocket(r.ws(`/a/${k.id}/${session}`));
  const sizes: number[] = [];
  s.binaryType = "arraybuffer";
  s.onmessage = (ev) => sizes.push(ev.data.byteLength);
  const closed = new Promise<number>((res) => s.onclose = (e) => res(e.code));
  await new Promise((res) => s.onopen = res);
  s.send(JSON.stringify({ sig }));
  await until(() => sizes.length === 1);
  caller.s.send(new Uint8Array(65535));
  caller.s.send(new Uint8Array(65536));
  assertEquals([(await caller.closed).code, await closed, sizes], [4413, 4413, [1, 65535]], "the largest Noise message crosses, and nothing larger");
  box.control.close();
  await r.stop();
});

own("relay: a dial whose one end stops reading is ended, not held without bound", async () => {
  const r = start(), k = await newBox(), box = await byHand(r, k);
  const caller = await raw(r.port, `/c/${k.id}`, r.host); // it says its first message and never reads again
  await caller.say("first");
  const session = await until(() => box.incoming[0]);
  const sig = await sign(k.daemon, "relay accept", acceptText(r.host, k.id, session));
  const s = new WebSocket(r.ws(`/a/${k.id}/${session}`));
  let closed: number | undefined;
  s.onclose = (e) => closed = e.code;
  await new Promise((res) => s.onopen = res);
  await new Promise<void>((resolve) => { s.onmessage = () => resolve(); s.send(JSON.stringify({ sig })); });
  const chunk = new Uint8Array(60_000);
  let sent = 0;
  for (let i = 0; i < 2500 && closed === undefined; i++) { // up to 150 MB, were nothing to end it
    s.send(chunk);
    sent += chunk.length;
    if (i % 50 === 0) await sleep(5);
  }
  // (the end that floods is hung up on; it is the other end that the close can still be said to)
  await until(() => closed !== undefined);
  assert(sent < (40 << 20), `the box's end had sent ${sent >> 20} MiB when the dial was ended`);
  caller.close(), box.control.close();
  await r.stop();
});

Deno.test("relay: one source is an IPv4 address, or an IPv6 /64 however its address is written; what is no address is one source", () => {
  const net = "2001:db8:0:0::/64";
  for (
    const [address, is] of [
      ["203.0.113.7", "203.0.113.7"],
      ["::ffff:203.0.113.7", "203.0.113.7"],
      ["::FFFF:cb00:7107", "203.0.113.7"],
      ["203.0.113.7:4711", "203.0.113.7"],
      ["2001:db8::1", net],
      ["2001:db8::28", net],
      ["2001:db8::1:0:0:1", net],
      ["2001:DB8:0:0:ffff:ffff:ffff:ffff", net],
      ["2001:db8:0:0:1::", net],
      ["[2001:db8::1]:443", net],
      ["2001:db8::192.0.2.1", net],
      ["2001:db8:1:1::5", "2001:db8:1:1::/64"],
      ["2001:db8:0:1::5", "2001:db8:0:1::/64"],
      ["fe80::1%eth0", "fe80:0:0:0::/64"],
      ["::1", "0:0:0:0::/64"],
      ["", "unknown"],
      ["relay.example.org", "unknown"],
      ["203.0.113.700", "unknown"],
      ["2001:db8::1::2", "unknown"],
      ["2001:db8:0:0:0:0:0:0:1", "unknown"],
      ["12345::", "unknown"],
    ]
  ) assertEquals(source(address), is, address);
  // forty registrations within the ten seconds from one home's /64: ten are heard, wherever its zeros fold
  const refused = (address: (i: number) => string) => {
    const relay = new Relay();
    const tried = Array.from({ length: 40 }, (_, i) => relay.handle(new Request(`http://127.0.0.1:1/box/${"A".repeat(43)}`, { headers: { upgrade: "websocket" } }), from(address(i + 1))) as Response);
    return tried.filter((x) => x.status === 429).length;
  };
  assertEquals([refused((i) => `2001:db8:1:1::${i.toString(16)}`), refused((i) => `2001:db8::${i.toString(16)}`), refused((i) => `2001:db8::${i.toString(16)}:1`)], [30, 30, 30]);
  assertEquals(refused((i) => `2001:db8:0:${i.toString(16)}::1`), 0, "forty homes are forty sources");
});

Deno.test("relay: a request is read in one way, and each kind is taken from a count of its own", () => {
  const id = "A".repeat(43), dial = "B".repeat(42) + "Q";
  const read = (path: string, method = "GET") => {
    const a = ask(path.split("?")[0], method, new URLSearchParams(path.split("?")[1]));
    return a && [a.what, a.count ?? null];
  };
  assertEquals(read("/install.sh"), ["install", null]);
  // (a reserved name is read like any other: what is reserved is not claimed anew, and its own service says so)
  assertEquals([read("/io.tgz?name=mara"), read("/io.tgz?name=support"), read("/io.tgz?name=Mara!"), read("/io.tgz")], [["package", "package"], ["package", "package"], undefined, ["package", "package"]]);
  // an installer and a package by their SHA-256, the package for a name as the latest is; a hash spelled otherwise is no address
  const sha = "0123456789abcdef".repeat(4);
  assertEquals([read(`/install/${sha}.sh`), read(`/io/${sha}.tgz?name=mara&at=1&sig=x`), read(`/io/${sha}.tgz`), read(`/io/${sha}.tgz?name=Mara!`)], [["byHash", "install"], ["byHash", "package"], ["byHash", "package"], undefined]);
  for (const not of [`/install/${sha.toUpperCase()}.sh`, `/install/${sha.slice(1)}.sh`, `/install/${sha}a.sh`, `/install/${sha}.tgz`, `/io/${sha}.sh?name=mara`, `/install/${sha}`, `/install/${sha}.sh/x`, "/install/.sh"]) assertEquals(read(not), undefined, not);
  assertEquals([read("/names/mara"), read("/names/mara/claim", "POST"), read("/names/support"), read("/names/Mara!")], [["name", "read"], ["name", "post"], ["name", "read"], ["said", null]]);
  // a computer's answer to a claim is a change to a name; an answer fetched by its digest, a reading of one
  assertEquals([read("/names/mara/offer", "POST"), read(`/names/mara/offer/${"A".repeat(86)}`), read("/names/mara/offer/x/y"), read("/names/mara/offer", "OPTIONS")], [["name", "post"], ["name", "read"], undefined, ["leave", "read"]]);
  assertEquals([read(`/key/${id}`), read(`/box/${id}`), read(`/c/${id}`), read(`/d/${id}`), read(`/a/${id}/${dial}`)], [["key", "key"], ["box", "box"], ["c", "c"], ["c", "c"], ["a", "a"]]);
  // an id has one spelling; a path has its parts and no more; these are asked for, never posted
  for (const not of [`/key/${id.slice(1)}`, `/c/${"A".repeat(42)}B`, `/c/${id}/${dial}`, `/a/${id}`, `/a/${id}/dial`, `/a/${id}/${dial}/more`, "/", "/names"]) assertEquals(read(not), undefined, not);
  assertEquals([read(`/key/${id}`, "POST"), read(`/c/${id}`, "POST")], [undefined, undefined]);
  // what a browser asks before a page of another origin sends a change to a name: answered for names, and for nothing else
  assertEquals([read("/names/mara/claim", "OPTIONS"), read("/names/mara", "OPTIONS"), read(`/key/${id}`, "OPTIONS"), read("/names", "OPTIONS")], [["leave", "read"], ["leave", "read"], undefined, undefined]);
  for (const what of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) assert(LIMITS[what][0] > 0 && LIMITS[what][1] >= 10_000, what);
});

Deno.test("relay: the limiter forgets a source when what it asked has expired; a table that is full makes room by forgetting whoever asked longest ago, and turns nobody away for want of room", () => {
  const [times, within] = LIMITS.box, t0 = 1_000_000_000;
  const l = new Limiter();
  for (let i = 0; i < times; i++) assert(l.allow("box", "a", t0 + i));
  assert(!l.allow("box", "a", t0 + within - 1), "as often as it may, and no more");
  assert(l.allow("c", "a", t0 + within - 1) && l.allow("box", "b", t0 + within - 1), "each thing, and each source, has its own count");
  assert(l.allow("box", "a", t0 + within), "what has expired counts no more");
  // a table that is full: a hundred sources at their limit, one a moment after the other, and one more comes by
  const full = new Limiter(100);
  for (let s = 0; s < 100; s++) for (let i = 0; i <= times; i++) full.allow("box", `s${s}`, t0 + s * 50);
  assert(full.allow("box", "one more", t0 + 5000), "a new source is not turned away because others filled the table");
  // room was made by forgetting the one that asked longest ago (the first of them: it has its allowance anew);
  // everyone else is still counted (asked from the latest back, so that none of them is the one to forget next)
  const still = Array.from({ length: 100 }, (_, k) => full.refuses("box", `s${99 - k}`, t0 + 5001 + k));
  assertEquals([still.slice(0, 99).filter((no) => no === "slow down").length, still[99]], [99, undefined]);
  // and what has expired is forgotten first, before anyone who is still counted: here the one whose time ran out was
  // heard from last (it asked once more, in vain), the one heard from longest ago is at its limit, and the table was
  // looked through only five seconds earlier
  const later = new Limiter(3);
  later.allow("box", "y", t0);
  for (let i = 0; i <= times; i++) later.allow("box", "old", t0 + 5000);
  for (let i = 0; i <= times; i++) later.allow("box", "x", t0 + within);
  later.allow("box", "z", t0 + within + 1);
  assertEquals(later.refuses("box", "old", t0 + within + 4000), "slow down");
  assert(later.allow("box", "new", t0 + within + 5100), "room for a new one");
  assertEquals(later.refuses("box", "x", t0 + within + 5101), "slow down", "the one whose time had run out made the room, not one that is counted");
});

Deno.test("relay: a relay that counts as many sources as it has room for still answers a new one, and counts those who keep asking as before", () => {
  const relay = new Relay({ hosts: ["relay.example.org"] }), [times] = LIMITS.key, room = new Limiter().holds;
  const ask = (address: string) => (relay.handle(new Request(`http://relay.example.org/key/${"A".repeat(43)}`), from(address)) as Response).status;
  // one source asks as often as it may; then as many others as the table holds ask once each (for a box that is not
  // there), within their ten seconds, while the first keeps asking now and then; then one that is new
  for (let i = 0; i < times; i++) ask("198.51.100.7");
  for (let i = 0; i < room; i++) {
    ask(`10.1.${i >> 8}.${i & 255}`);
    if (i % 1000 === 0) ask("198.51.100.7");
  }
  assertEquals(ask("203.0.113.1"), 404, "a new source is answered (there is no such box), not turned away for want of room");
  // ...and the one that kept asking through all of it is still counted: it was never the one that asked longest ago
  assertEquals(ask("198.51.100.7"), 429);
});

Deno.test("relay: behind a proxy exactly one header says who is calling, and without one none does", () => {
  const [times] = LIMITS.key, id = "A".repeat(43);
  // how many of forty requests are heard, each said to come from another address in the header named
  const heard = (trustProxy: "cf" | "xff" | undefined, header: string, value: (i: number) => string) => {
    const relay = new Relay({ hosts: ["relay.example.org"], trustProxy });
    const asked = Array.from({ length: 40 }, (_, i) => relay.handle(new Request(`http://relay.example.org/key/${id}`, { headers: { [header]: value(i) } }), from("198.51.100.1")) as Response);
    return asked.filter((x) => x.status === 404).length;
  };
  const each = (i: number) => `203.0.113.${i}`;
  assertEquals(heard(undefined, "x-forwarded-for", each), times, "a caller's own header gives it no source of its own");
  assertEquals(heard(undefined, "cf-connecting-ip", each), times);
  assertEquals(heard("cf", "cf-connecting-ip", each), 40);
  assertEquals(heard("cf", "x-forwarded-for", each), times, "behind Cloudflare the other header is the caller's to write");
  assertEquals(heard("xff", "x-forwarded-for", each), 40);
  assertEquals(heard("xff", "cf-connecting-ip", each), times);
  // of x-forwarded-for, the last address counts: the one the nearest proxy wrote, after whatever the caller sent
  assertEquals(heard("xff", "x-forwarded-for", (i) => `${each(i)}, 198.51.100.77`), times);
});

own("relay: a source holds so many sockets and the relay so many in all; those that closed count no more", async () => {
  const sockets = { ...SOCKETS };
  SOCKETS.aSource = 3;
  const r = start({ trustProxy: "xff", sockets: 5 }), k = await newBox(), box = await byHand(r, k);
  const dial = (address: string) => bare(r, k.id, { "x-forwarded-for": address }).then((d) => d.s, () => null);
  const soon = async (address: string) => {
    for (let i = 0; i < 50; i++, await sleep(20)) if (await dial(address)) return true;
    return false;
  };
  try {
    const mine = [await dial("203.0.113.1"), await dial("203.0.113.1"), await dial("203.0.113.1")];
    assert(mine.every(Boolean));
    assertEquals(await dial("203.0.113.1"), null, "a fourth from the same source");
    // (the box's control socket is one of the five)
    assert(await dial("203.0.113.2"));
    assertEquals(await dial("203.0.113.3"), null, "a sixth in all");
    mine[0]!.close();
    assert(await soon("203.0.113.3"), "room again, in all");
    mine[1]!.close();
    assert(await soon("203.0.113.1"), "and for the source");
  } finally {
    Object.assign(SOCKETS, sockets);
    box.control.close();
    await r.stop();
  }
});

Deno.test("relay: requests for Io's package are counted against whoever asks, never against the name", async () => {
  const recs = new Map<string, NameRec>();
  const relay = new Relay({ names: (name) => ({ get: () => Promise.resolve(recs.get(name)), put: (rec) => Promise.resolve(void recs.set(name, rec)) }), pkg: new Uint8Array([1, 2, 3]), local: true });
  const asked = (path: string, address: string, body?: unknown) =>
    Promise.resolve(relay.handle(new Request(`http://127.0.0.1:1${path}`, body ? { method: "POST", body: JSON.stringify(body) } : {}), from(address))).then((x) => x.status);
  const device = await generate(), until = Date.now() + CLAIM_HOURS * 3600_000;
  const origin = "http://127.0.0.1:1";
  const claim = await claimOf({ name: "mara", relay: origin, device: device.pub, deviceName: "Laptop", until });
  assertEquals(await asked("/names/mara/claim", "203.0.113.1", claim), 200);
  // someone who knows that mara is being set up asks for the package as often as they may
  const [times] = LIMITS.package, theirs = await Promise.all(Array.from({ length: times + 5 }, () => asked("/io.tgz?name=mara&setup=1", "198.51.100.66")));
  assertEquals([theirs.filter((s) => s === 200).length, theirs.filter((s) => s === 429).length], [times, 5]);
  // the installer that sets mara up is answered all the same
  assertEquals(await asked("/io.tgz", "203.0.113.2", { name: "mara", setup: true }), 200);
});

Deno.test("relay: a claim through the names service: answers left by the note's knock and no other, listed in the head and served by digest, a few and no more; bound by the device, after which none is served or taken; the package given for a setup only while the name is claimed", async () => {
  const recs = new Map<string, NameRec>();
  const relay = new Relay({ names: (name) => ({ get: () => Promise.resolve(recs.get(name)), put: (rec) => Promise.resolve(void recs.set(name, rec)) }), pkg: new Uint8Array([1, 2, 3]), local: true });
  const origin = "http://127.0.0.1:1";
  const call = async (path: string, body?: unknown) => {
    const res = await relay.handle(new Request(`${origin}${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), from("203.0.113.1"));
    const text = await res.text();
    let json: Record<string, unknown> | undefined;
    try {
      json = JSON.parse(text);
    } catch { /* (the package, or words) */ }
    return { status: res.status, text, json };
  };
  const [device, box, stranger] = await Promise.all([generate(), boxKeys(), boxKeys()]);
  const note: Handoff = { name: "mara", relay: origin, device: device.pub, deviceName: "Laptop", until: Date.now() + CLAIM_HOURS * 3600_000 };
  const claim = await claimOf(note), knock = b64(await knockOf(note)), about = { origin, name: "mara", claimDigest: claim.claimDigest };
  const noKeyOf = (said: string) => !said.includes(device.pub.sign.slice(0, 64)) && !said.includes(device.pub.agree.slice(0, 64));

  // a name that is free is given no package for a setup
  assertEquals((await call("/io.tgz?name=mara&setup=1")).status, 403);
  assertEquals((await call("/names/mara/claim", claim)).status, 200);
  // the claimed head anyone reads: two hashes and a time, and no key of the device's
  const read = await call("/names/mara");
  assertEquals([read.status, Object.keys(read.json!)], [200, ["v", "state", "name", "claimDigest", "deviceFp", "knock", "until", "at"]]);
  assert(noKeyOf(read.text) && noKeyOf((await call("/name/mara")).text));

  // a stranger, who never saw the note, leaves nothing: not with a knock of their own, not with the hash the claim shows
  const letter = b64(await sealOffer(device.pub, about, { box: box.pub, relay: origin, requestId: random(SIZE.id), token: random(SIZE.secret) }));
  const answer = (sealed: string, by = knock) => call("/names/mara/offer", { claimDigest: claim.claimDigest, knock: by, sealed });
  const wrong = await answer(letter, b64(random(SIZE.secret)));
  assertEquals([wrong.status, wrong.json?.error], [403, "not this claim's knock"]);
  assertEquals((await answer(letter, claim.knock)).status, 400);
  // nor an answer to another claim, nor one larger than an answer is
  assertEquals((await call("/names/mara/offer", { claimDigest: b64(random(SIZE.hash)), knock, sealed: letter })).status, 404);
  assertEquals((await answer(b64(random(OFFER_MAX + 1)))).status, 400);
  assertEquals((await call("/names/mara")).json!.offers, undefined, "nothing refused was kept");

  // the computer's answer, with the note's knock: listed in the head, and served by its digest as it came
  const left = await answer(letter);
  assertEquals(left.status, 200, left.text);
  const digest = left.json!.digest as string;
  assertEquals((await call("/names/mara")).json!.offers, [digest]);
  const fetched = await call(`/names/mara/offer/${digest}`);
  assertEquals([fetched.status, Object.keys(fetched.json!), fetched.json!.sealed], [200, ["sealed"], letter]);
  assertEquals((await openOffer(device.party, about, unb64(fetched.json!.sealed as string)))?.box, box.pub, "the device opens it");
  for (const not of [b64(random(SIZE.hash)), "x", claim.claimDigest]) assertEquals((await call(`/names/mara/offer/${not}`)).status, 404, not);

  // two answers at the same moment: both listed, each served whole under its own digest; one the size of an answer at
  // most fills the last place, and a fifth is refused
  const two = [b64(random(2000)), b64(random(2001))];
  const both = await Promise.all(two.map((x) => answer(x)));
  assertEquals(both.map((x) => x.status), [200, 200]);
  const last = await answer(b64(random(OFFER_MAX)));
  assertEquals(last.status, 200, last.text);
  const offers = (await call("/names/mara")).json!.offers as string[];
  assertEquals(offers.length, OFFERS_MAX);
  assertEquals([...offers].sort(), [digest, ...both.map((x) => x.json!.digest as string), last.json!.digest as string].sort());
  for (let i = 0; i < 2; i++) assertEquals((await call(`/names/mara/offer/${both[i].json!.digest}`)).json!.sealed, two[i]);
  const fifth = await answer(b64(random(100)));
  assertEquals([fifth.status, fifth.json?.error], [409, "this claim has all the answers it takes"]);
  assertEquals((await answer(letter)).status, 200, "an answer kept is the same answer when it is sent again");
  const after = await call("/names/mara");
  assert(noKeyOf(after.text), "the claimed head with its answers still shows no key of the device");

  // while the name is claimed, its setup is given the package, asked as the installer asks, with nothing signed
  assertEquals([(await call("/io.tgz?name=mara&setup=1")).status, (await call("/io.tgz", { name: "mara", setup: true })).status], [200, 200]);
  assertEquals([(await call("/io.tgz?name=mara")).text, (await call("/io.tgz?name=mara&recover=1")).status], [NOT_GIVEN, 403]);

  // the bind: the device's own signature
  const recovery = await newRecovery(origin, "mara");
  const bind = await signBind(device.party, { origin, name: "mara", n: 1, claimDigest: claim.claimDigest, box: box.pub, relay: origin, recovery: recovery.pub });
  assertEquals((await call("/names/mara/bind", await signBind(stranger.root.party, { ...bind, box: box.pub }))).status, 409, "another key's bind names another fingerprint");
  const bound = await call("/names/mara/bind", bind);
  assertEquals([bound.status, (bound.json!.head as { state: string }).state], [200, "bound"]);
  // bound: no answer is served or taken any more
  assertEquals((await call(`/names/mara/offer/${digest}`)).status, 404);
  assertEquals((await answer(b64(random(100)))).status, 404);
  // the package: still given for the setup that made the name, run again to repair, while nothing of the name has
  // changed since its first entry (and for a day); to be recovered, and to the computer asking with its own key, as before
  const at = Date.now(), signed = (who: Identity, when = at) => sign(who, "package", new TextEncoder().encode(`mara\n${when}`));
  assertEquals((await call("/io.tgz?name=mara&setup=1")).status, 200);
  assertEquals((await call("/io.tgz?name=mara&recover=1")).status, 200);
  assertEquals((await call("/io.tgz", { name: "mara", at, sig: await signed(box.root) })).status, 200);
  assertEquals((await call("/io.tgz", { name: "mara", at, sig: await signed(stranger.root) })).status, 403);
  assertEquals((await call("/io.tgz", { name: "mara", at: at - 11 * 60_000, sig: await signed(box.root, at - 11 * 60_000) })).status, 403);
  // once the name has changed (its computer says where it is reached now), its setup is over: no package for one
  const head = bound.json!.head as { sinceDigest: string };
  const moved = await signRebind(box.root.party, { origin, name: "mara", n: 2, after: head.sinceDigest, box: box.pub, relay: "http://127.0.0.1:2" });
  assertEquals((await call("/names/mara/rebind", moved)).status, 200);
  assertEquals([(await call("/io.tgz?name=mara&setup=1")).status, (await call("/io.tgz?name=mara&recover=1")).status], [403, 200]);
});

own("relay: a change to a name whose body stops coming keeps nobody waiting: the name is read meanwhile, and the change is given up when its time is up", async () => {
  const recs = new Map<string, NameRec>(), body = { ...BODY }, enc = new TextEncoder();
  BODY.ms = 600;
  const r = start({ names: (name) => ({ get: () => Promise.resolve(recs.get(name)), put: (rec) => Promise.resolve(void recs.set(name, rec)) }), local: true });
  /** A change sent by hand: its head, and as much of its body as the test gives. `answer`: the first line of what comes back. */
  const post = async (path: string, length: number, part: string) => {
    const conn = await Deno.connect({ hostname: "127.0.0.1", port: r.port }), buf = new Uint8Array(1024);
    await conn.write(enc.encode(`POST ${path} HTTP/1.1\r\nHost: ${r.host}\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n${part}`));
    const answer = conn.read(buf).then((n) => new TextDecoder().decode(buf.subarray(0, n ?? 0)).split("\r\n")[0], () => "");
    return { conn, answer, more: (rest: string) => conn.write(enc.encode(rest)) };
  };
  const device = await generate(), ends = Date.now() + CLAIM_HOURS * 3600_000;
  const claim = JSON.stringify(await claimOf({ name: "mara", relay: r.url, device: device.pub, deviceName: "Laptop", until: ends }));
  // a claim that says it is one byte longer than what comes: every word of it is there, and its end never
  const paused = await post("/names/mara/claim", claim.length + 1, claim);
  try {
    await until(() => r.asked() === 1);
    let read: unknown, answer = "";
    void paused.answer.then((a) => answer = a);
    void fetch(`${r.url}/names/mara`).then((x) => x.json()).then((v) => read = v, () => {});
    await until(() => read || answer);
    assertEquals([read, answer], [{ state: "free" }, ""], "the name is read while the change still waits for the rest of its body");
    // ...and the change is given up when its time is up, not when its sender sees fit: what came of it is not acted on
    assertEquals([await paused.answer, recs.get("mara")], ["HTTP/1.1 400 Bad Request", undefined]);
    // a body that comes slowly, and within its time, is heard as any other
    const slow = await post("/names/mara/claim", claim.length, claim.slice(0, 100));
    await sleep(150);
    await slow.more(claim.slice(100));
    assertEquals([await slow.answer, (recs.get("mara") as { state?: string } | undefined)?.state], ["HTTP/1.1 200 OK", "claimed"]);
    slow.conn.close();
  } finally {
    Object.assign(BODY, body);
    paused.conn.close();
    await r.stop();
  }
});

own("relay link: one bad message from a relay ends that link, which is dialed again, and nothing else", async () => {
  const k = await newBox(), dialed = new Map<string, number>(), ended = new Map<string, number>();
  // a relay that plays its part up to a point, and then says something that is not the protocol
  const proven = (s: WebSocket, then: string) => {
    s.send(JSON.stringify({ challenge: "c" }));
    s.onmessage = (ev) => String(ev.data).startsWith("{") && (s.send(JSON.stringify({ ready: true })), s.send(then));
  };
  const plays: Record<string, (s: WebSocket) => void> = {
    "no JSON": (s) => s.send("hello"),
    "no object": (s) => s.send("[]"),
    "nothing": (s) => s.send("null"),
    "bytes": (s) => s.send(new Uint8Array([1, 2, 3])),
    "a field too many": (s) => s.send(JSON.stringify({ challenge: "c", incoming: "A".repeat(43) })),
    "too long": (s) => s.send(JSON.stringify({ challenge: "c" }) + " ".repeat(25_000)),
    "a challenge of two lines": (s) => s.send(JSON.stringify({ challenge: "c\nd" })),
    "ready before any proof": (s) => s.send(JSON.stringify({ ready: true })),
    "a dial before it is ready": (s) => s.send(JSON.stringify({ incoming: "A".repeat(43) })),
    "a second challenge": (s) => proven(s, JSON.stringify({ challenge: "d" })),
    "a dial whose name is no id": (s) => proven(s, JSON.stringify({ incoming: "../../box/x" })),
    "a dial of no type": (s) => proven(s, JSON.stringify({ incoming: 7 })),
  };
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    const play = decodeURIComponent(new URL(req.url).pathname.split("/")[1]);
    const { socket, response } = Deno.upgradeWebSocket(req);
    dialed.set(play, (dialed.get(play) ?? 0) + 1);
    socket.onopen = () => plays[play](socket);
    socket.onclose = (e) => ended.set(play, e.code);
    return response;
  });
  const served: string[] = [];
  const links = Object.keys(plays).map((play) => linkRelay(`http://127.0.0.1:${server.addr.port}/${encodeURIComponent(play)}`, k.daemon, k.pub, k.id, () => (served.push(play), Promise.resolve())));
  try {
    await until(() => ended.size === links.length);
    // (each link by its name: in which order twelve links end is nobody's promise)
    assertEquals([...ended].sort(), Object.keys(plays).map((play): [string, number] => [play, 4400]).sort());
    await until(() => [...dialed.values()].every((n) => n >= 2), 4000);
    assertEquals(served, [], "and nothing it sent became a connection");
  } finally {
    for (const l of links) l.stop();
    await server.shutdown();
  }
});

own("relay link: however many dials a relay announces at once, the box takes them a few at a time, and what a connection throws is that connection's", async () => {
  const k = await newBox(), logged: string[] = [];
  let taking = 0, most = 0, asked = 0, opened = 0, go!: () => void;
  const held = new Promise<void>((res) => go = res);
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    const dial = new URL(req.url).pathname.startsWith("/a/") ? ++asked : 0;
    if (dial) {
      // (the first ones are kept waiting until all five hundred have been announced)
      most = Math.max(most, ++taking);
      await held;
      await sleep(5);
      taking--;
      // (the first few are given a socket, so that there are connections to serve; the rest are gone)
      if (dial > 3) return new Response("no such dial", { status: 403 });
    }
    const { socket, response } = Deno.upgradeWebSocket(req);
    if (dial) return (socket.onopen = () => opened++, response);
    socket.onopen = () => socket.send(JSON.stringify({ challenge: "c" }));
    socket.onmessage = (ev) => {
      if (!String(ev.data).startsWith("{")) return;
      socket.send(JSON.stringify({ ready: true }));
      for (let i = 0; i < 500; i++) socket.send(JSON.stringify({ incoming: `${String(i).padStart(42, "A")}A`, m1: b64(new Uint8Array(firstFrame)) }));
    };
    return response;
  });
  const link = linkRelay(`http://127.0.0.1:${server.addr.port}`, k.daemon, k.pub, k.id, () => Promise.reject(new Error("the daemon's own trouble")), (m) => logged.push(m));
  try {
    await until(() => taking === 16);
    await sleep(300);
    assertEquals(asked, 16, "no more than sixteen sockets are being opened, whatever was announced");
    go();
    await until(() => asked >= 16 + 256 && taking === 0, 15_000);
    await sleep(200);
    assertEquals([most, asked], [16, 16 + 256], "sixteen at a time, and no more waiting than it keeps room for");
    assertEquals([opened, logged.filter((m) => m.includes("the daemon's own trouble")).length], [3, 3]);
    assert(logged[0].startsWith("reachable"), "and the link is as it was");
  } finally {
    link.stop();
    await server.shutdown();
  }
});

own("relay link: what a control connection announced ends with it: the dials that waited are not taken, and those that were being taken hold up none of the next connection's", async () => {
  const k = await newBox(), asked: string[] = [], served: Pipe[] = [], logged: string[] = [];
  const dial = (i: number) => `${String(i).padStart(42, "A")}A`, fresh = [997, 998, 999].map(dial);
  let controls = 0, first: WebSocket | undefined, one!: () => void, rest!: () => void;
  const held = { one: new Promise<void>((res) => one = res), rest: new Promise<void>((res) => rest = res) };
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    const [, what, , session] = new URL(req.url).pathname.split("/");
    if (what === "a") {
      asked.push(session);
      // (the next connection's three are answered when all three are being taken: none of them waits for a place)
      if (fresh.includes(session)) return until(() => fresh.every((d) => asked.includes(d))).then(() => Deno.upgradeWebSocket(req).response);
      // the first connection's dials get no answer until the test lets go: sockets that hang, as when the way to a relay is gone
      await (session === dial(1) ? held.one : held.rest);
      // (in the end one of them opens after all, and the others are gone)
      return session === dial(0) ? Deno.upgradeWebSocket(req).response : new Response("no such dial", { status: 403 });
    }
    const { socket, response } = Deno.upgradeWebSocket(req), nth = ++controls;
    if (nth === 1) first = socket;
    socket.onopen = () => socket.send(JSON.stringify({ challenge: "c" }));
    socket.onmessage = (ev) => {
      if (!String(ev.data).startsWith("{")) return;
      socket.send(JSON.stringify({ ready: true }));
      // forty dials are announced on the first connection, and three on the next
      for (const d of nth === 1 ? Array.from({ length: 40 }, (_, i) => dial(i)) : fresh) socket.send(JSON.stringify({ incoming: d, m1: b64(new Uint8Array(firstFrame)) }));
    };
    return response;
  });
  const link = linkRelay(`http://127.0.0.1:${server.addr.port}`, k.daemon, k.pub, k.id, (pipe) => (served.push(pipe), Promise.resolve()), (m) => logged.push(m));
  try {
    // sixteen of the forty are being taken and twenty-four wait when the control connection is lost
    await until(() => asked.length === 16);
    first!.close();
    // one of the sixteen is answered while the link is between connections: its place goes to none of those that waited
    await until(() => logged.some((m) => m.includes("connection lost")));
    one();
    // the link dials again, and the dials it is told of then are taken at once: nothing of the old connection's is in their way
    await until(() => fresh.every((d) => asked.includes(d)) && served.length === 3, 4000);
    await sleep(300);
    assertEquals([asked.length, controls], [19, 2], "none of the twenty-four that waited was asked for");
    // a socket that was being opened when its connection ended is a caller's like any other, if it does open
    rest();
    await until(() => served.length === 4);
    assertEquals(asked.length, 19);
  } finally {
    one(), rest();
    link.stop();
    for (const p of served) p.close();
    await server.shutdown();
  }
});

own("relay link: a relay that keeps dropping its connection has no more than twice sixteen sockets being opened for it", async () => {
  const k = await newBox();
  let asked = 0, controls = 0, last: WebSocket | undefined, go!: () => void;
  const held = new Promise<void>((res) => go = res);
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    if (new URL(req.url).pathname.startsWith("/a/")) {
      // (no dial is answered until the test lets go: every socket that is being opened hangs)
      asked++;
      await held;
      return new Response("no such dial", { status: 403 });
    }
    const { socket, response } = Deno.upgradeWebSocket(req), nth = controls++;
    last = socket;
    socket.onopen = () => socket.send(JSON.stringify({ challenge: "c" }));
    socket.onmessage = (ev) => {
      if (!String(ev.data).startsWith("{")) return;
      socket.send(JSON.stringify({ ready: true }));
      // twenty dials on every connection
      for (let i = 0; i < 20; i++) socket.send(JSON.stringify({ incoming: `${String(nth * 100 + i).padStart(42, "A")}A`, m1: b64(new Uint8Array(firstFrame)) }));
    };
    return response;
  });
  const link = linkRelay(`http://127.0.0.1:${server.addr.port}`, k.daemon, k.pub, k.id, () => Promise.resolve());
  try {
    // sixteen sockets hang for the first connection and sixteen for the second; the third finds no room for one more
    await until(() => asked === 16);
    last!.close();
    await until(() => asked === 32, 4000);
    last!.close();
    await until(() => controls === 3, 4000);
    await sleep(400);
    assertEquals(asked, 32, "the third connection's dials wait while thirty-two sockets are being opened");
    // ...and are taken when there is room again
    go();
    await until(() => asked === 52);
  } finally {
    go();
    link.stop();
    await server.shutdown();
  }
});

Deno.test("relay: rec6 names accept up to 64 KiB of JSON and refuse larger bodies", async () => {
  assertEquals(RECORDS, "rec6");
  const body = '{"v":5}';
  const read = (length: number) => readJson(new Request("https://io.example/names/river/bind", {
    method: "POST", body: body.padEnd(length, " "),
  }));
  assertEquals(await read(NAME_POST_MAX), { v: 5 });
  assertEquals(await read(NAME_POST_MAX + 1), null);
  // through the relay (SPEC §9): one larger as sent is not read, and one larger only in its one spelling (numbers
  // written out in full) is refused by the names rules alike: both 400, as any request the service does not take
  const recs = new Map<string, NameRec>();
  const relay = new Relay({ names: (name) => ({ get: () => Promise.resolve(recs.get(name)), put: (rec) => Promise.resolve(void recs.set(name, rec)) }), local: true });
  const grows = `{"n":[${Array(13_000).fill("1e20").join(",")}]}`;
  assert(grows.length <= NAME_POST_MAX && JSON.stringify(JSON.parse(grows)).length > NAME_POST_MAX);
  for (const sent of [body.padEnd(NAME_POST_MAX + 1, " "), grows]) {
    const res = await relay.handle(new Request("http://127.0.0.1:1/names/river/claim", { method: "POST", body: sent }), from("203.0.113.1"));
    assertEquals(res.status, 400, `${sent.length} bytes`);
    await res.body?.cancel();
  }
});
