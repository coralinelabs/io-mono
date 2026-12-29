// The app's side of a setup by a note (SPEC §10): the note carries this browser's public key and nothing secret, the
// claim sends no key, a computer's answer is opened with this browser's key, and the name is bound by its signature.
import { assert, assertEquals, assertRejects } from "../../test/assert.ts";
import { b64, unb64 } from "../../src/core/bytes.ts";
import { generate, type Identity } from "../../src/core/keys.ts";
import { MemoryEventKV, NameService5, recoveryKeypair5 } from "../../src/core/names5.ts";
import { decodeRecoveryCode, encodeRecoveryCode } from "../../src/core/note.ts";
import { installLine, knockOf, parseHandoffLink, sealOffer, setupNumbers, signBind } from "../../src/core/setup.ts";
import { random, SIZE } from "../../src/core/suite.ts";
import { newBox } from "../../test/world.ts";
import * as store from "../src/store.ts";

const RELAY = "https://relay.example";
// Supply the same relay constant the extension build injects.
Object.defineProperty(globalThis, "__IO_EXTENSION__", { value: { relay: RELAY }, configurable: true });
const setup = await import("../src/setup.ts").finally(() => Reflect.deleteProperty(globalThis, "__IO_EXTENSION__"));
const { bindName, giveUp, handoff, INSTALLER_SHA256, newClaim, recoverCommand, recoveryNote, sendClaim, setupTimes, setupView, waitForBox } = setup;
type Pending = Awaited<ReturnType<typeof newClaim>>;

/** A names service of the test's own, reached by `fetch` as the app reaches the real one (src/relay/names.ts's routes). */
function service(behind = 0) {
  const kv = new MemoryEventKV(), names = new NameService5(RELAY, kv);
  const now = () => Date.now() - behind, asked: string[] = [], hold = new Set<string>();
  const fetch = (async (url: string, init?: RequestInit) => {
    const path = String(url).slice(RELAY.length), [, , name, op, digest] = path.split("/");
    asked.push(`${init?.method ?? "GET"} ${path}`);
    const headers = { date: new Date(now()).toUTCString() };
    if (init?.method === "POST") {
      const result = await (names as unknown as Record<string, (n: string, b: unknown, t: number) => Promise<{ ok: boolean; status?: number }>>)[op](name, JSON.parse(String(init.body)), now());
      return Response.json(result, { headers, status: result.ok ? 200 : result.status });
    }
    if (op === "event") return Response.json(await kv.getEvent(name, digest) ?? {}, { headers, status: 200 });
    if (op === "offer") {
      // (an answer listed a moment before it is served: `hold` stands for that moment)
      const offer = hold.has(digest) ? undefined : await names.readOffer(name, digest, now());
      return offer ? Response.json({ sealed: offer.sealed }, { headers }) : Response.json({ error: "no such answer" }, { headers, status: 404 });
    }
    const found = await names.resolve(name, now());
    return Response.json(found?.head ?? { state: "free" }, { headers });
  }) as typeof globalThis.fetch;
  return { kv, names, now, asked, hold, fetch };
}

/** The computer's side (src/main.ts setup, for the test): reads the note, makes the first key, seals its answer and leaves it. */
async function answer(svc: ReturnType<typeof service>, p: Pending, note: string, box: Awaited<ReturnType<typeof newBox>>, change?: (sealed: Uint8Array) => Uint8Array, claimDigest = p.claim.claimDigest) {
  const h = parseHandoffLink(note), token = random(SIZE.secret), requestId = random(SIZE.id);
  let sealed = await sealOffer(h.device, { origin: h.relay, name: h.name, claimDigest }, { box: box.pub, relay: RELAY, requestId, token });
  if (change) sealed = change(sealed);
  const left = await svc.names.offer(h.name, { claimDigest: p.claim.claimDigest, knock: b64(await knockOf(h)), sealed: b64(sealed) }, svc.now());
  assert(left.ok, "the names service keeps the answer");
  return { digest: (left as { digest: string }).digest, token, requestId };
}

const numbers = async (me: Identity, box: Awaited<ReturnType<typeof newBox>>) => await setupNumbers(me.party.fp, unb64(box.root.fp, SIZE.hash));

Deno.test("setup: a note with the browser's public key and nothing secret; one answer is gone on with; the name is bound by the browser's signature", { sanitizeOps: false, sanitizeResources: false }, async () => {
  store.useMemory();
  const behind = 20 * 60_000, svc = service(behind), realFetch = globalThis.fetch;
  globalThis.fetch = svc.fetch;
  try {
    const me = await generate({ wrapping: await store.wrapping() }), box = await newBox();
    const pending = await newClaim(me, "mara", "Firefox on Linux");
    assert(Math.abs(pending.ahead + behind) < 2000);
    const left = pending.until - svc.now();
    assert(left > 6 * 3600_000 - 3 * 60_000 && left <= 6 * 3600_000);
    // the claim: two hashes and a time; no key, no signature
    assertEquals(Object.keys(pending.claim), ["claimDigest", "deviceFp", "knock", "until"]);
    assertEquals(pending.claim.deviceFp, me.fp);
    await sendClaim(pending);
    const sent = JSON.stringify(await svc.kv.getHead("mara"));
    assert(!sent.includes(me.pub.sign.slice(0, 60)) && !sent.includes(me.pub.agree.slice(0, 60)), "the names service holds nothing of the browser's key");

    // the recovery key: shown until the person has it, and no part of the note
    const recovery = await setupView(me, pending), code = recovery.recovery.code;
    assert(/^([0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{4}$/.test(code));
    const seed = await decodeRecoveryCode(code);
    assertEquals(await encodeRecoveryCode(seed), code);
    seed.fill(0);
    const key = await recoveryKeypair5(code, RELAY, pending.name);
    assertEquals(key.pub, pending.recovery.pub);
    key.secretKey.fill(0);
    const command = recoverCommand(pending.name, RELAY), note = recoveryNote(recovery);
    assertEquals(command, installLine(RELAY, INSTALLER_SHA256, `IO_RECOVER=mara IO_RELAY=${RELAY}`));
    assert(note.includes(command) && note.includes(code) && note.includes("recovers the name only") && note.includes("cannot unlock the vault"));
    assertEquals(recovery.link, undefined, "no note before the recovery key is had");
    delete pending.recovery.code;

    // the note: exactly the five fields, the browser's public key, and nothing that is secret
    const h = handoff(await setupView(me, pending));
    const said = JSON.parse(new TextDecoder().decode(unb64(h.link.slice("io-claude://setup?data=".length))));
    assertEquals(Object.keys(said), ["name", "relay", "device", "deviceName", "until"]);
    assertEquals([said.name, said.relay, said.device, said.deviceName, said.until], ["mara", RELAY, me.pub, "Firefox on Linux", pending.until]);
    assert(!h.text.includes(code) && !h.text.includes(key.pub) && !/IO_MODEL_(URL|KEY)/.test(h.text));
    assert(h.text.includes("no model yet") && h.text.includes("the Io app's settings") && h.text.includes("holds no secret key") && h.text.includes("public half"));
    assert(h.text.includes("mode 600") && h.text.includes("do not put the handoff on a command line") && h.text.includes("word for word"));
    assertEquals(h.text.trimEnd(), h.text, "a full browser selection must match the copied prompt");
    assertEquals(h.line, installLine(RELAY, INSTALLER_SHA256));
    assert(h.line.includes("sha256sum -c -") && !/IO_LINK|io-claude:/.test(h.line));
    assert(h.text.includes(installLine(RELAY, INSTALLER_SHA256, "IO_LINK_FILE=~/.io-setup-link")));
    assertEquals(h.text.split("\n").filter((line) => line.includes(h.link)), [h.link]);
    // what the browser keeps of the setup: wrapped, and no private key in it but the device's own (a CryptoKey)
    const kept = JSON.stringify(pending, (_k, v) => v instanceof Uint8Array ? `bytes:${v.length}` : v);
    assert(!kept.includes(code) && !kept.includes("io-claude://"), "the note and the code are kept wrapped");

    // nothing answered yet: the wait goes on (and stops when told)
    const stop = { stopped: false };
    setTimeout(() => stop.stopped = true, 200);
    assertEquals(await waitForBox(me, pending, stop), undefined);

    // one answer: opened with the browser's key, with the numbers the installer ends with
    const real = await answer(svc, pending, h.link, box);
    const got = await waitForBox(me, pending, { stopped: false });
    assert(got && typeof got === "object" && "answers" in got && got.answers.length === 1);
    const [one] = got.answers;
    assertEquals([one.digest, one.offer.box, one.offer.relay, b64(one.offer.token), b64(one.offer.requestId)], [real.digest, box.pub, RELAY, b64(real.token), b64(real.requestId)]);
    assertEquals(one.numbers, await numbers(me, box));
    assert(one.numbers !== await numbers(me, await newBox()) && one.numbers !== await setupNumbers((await generate()).party.fp, unb64(box.root.fp, SIZE.hash)));

    // the bind: the browser's own signature, once its connection stood (session.ts); bound, it is said as bound again
    const at = { relay: RELAY, box: box.pub, boxId: box.id };
    assertEquals(await bindName(me, pending, at, { stopped: false }), "bound");
    const head = (await svc.names.resolve("mara", svc.now()))?.head;
    assert(head?.state === "bound");
    const first = await svc.kv.getEvent("mara", head.firstDigest);
    assert(first?.kind === "bind" && first.device.sign === me.pub.sign && first.recovery === pending.recovery.pub && first.box.root.sign === box.pub.root.sign);
    const binds = svc.asked.filter((a) => a.startsWith("POST") && a.endsWith("/bind")).length;
    assertEquals(await bindName(me, pending, at, { stopped: false }), "bound", "a bind after a reload, where the name is this browser's already: success");
    assertEquals(svc.asked.filter((a) => a.startsWith("POST") && a.endsWith("/bind")).length, binds, "and it is not sent twice");
    assertEquals(await bindName(me, pending, { ...at, box: (await newBox()).pub }, { stopped: false }), "taken", "bound for another workspace is not this one's");
    const own = await waitForBox(me, pending, { stopped: false });
    assert(own && typeof own === "object" && "bound" in own && own.bound.root.sign === box.pub.root.sign, "waiting, a name bound by this browser's own entry is its own");
    // anyone else's: taken (another claim's bind, verified against this browser's key)
    const other = await generate();
    assertEquals(await waitForBox(other, { ...pending }, { stopped: false }), "taken");
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("setup: a names service that takes a call and then says nothing is asked again: for an answer, for the first entry sent, and for the entries of a name that is bound", { sanitizeOps: false, sanitizeResources: false }, async () => {
  store.useMemory();
  const svc = service(), realFetch = globalThis.fetch, times = { ...setupTimes };
  Object.assign(setupTimes, { read: 200, history: 200 });
  // the first call of each kind is taken and never answered; the last one is answered, and its text never comes. Each
  // ends only as the caller gives it up, as the browser's own does
  const stalled: string[] = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const op = String(url).slice(RELAY.length).split("/")[3];
    if (!["offer", "bind", "event"].includes(op) || stalled.includes(op)) return svc.fetch(url, init);
    stalled.push(op);
    const over = (f: (e: unknown) => void) => init?.signal?.addEventListener("abort", () => f(init!.signal!.reason));
    if (op !== "event") return new Promise<Response>((_, no) => over(no));
    return Promise.resolve(new Response(new ReadableStream({ start: (c) => over((e) => c.error(e)) })));
  }) as typeof globalThis.fetch;
  /** What it comes to, or that it hangs. */
  const soon = async <T>(what: string, p: Promise<T>): Promise<T> => {
    let timer = 0;
    const hangs = new Promise<never>((_, no) => timer = setTimeout(() => no(new Error(`${what} hangs`)), 15_000));
    return await Promise.race([p, hangs]).finally(() => clearTimeout(timer));
  };
  try {
    const me = await generate({ wrapping: await store.wrapping() }), box = await newBox();
    const pending = await newClaim(me, "mona", "Firefox on Linux");
    await sendClaim(pending);
    delete pending.recovery.code;
    const real = await answer(svc, pending, (await setupView(me, pending)).link!, box);
    const got = await soon("the answer", waitForBox(me, pending, { stopped: false }));
    assert(got && typeof got === "object" && "answers" in got);
    assertEquals(got.answers.map((a) => a.digest), [real.digest]);
    assertEquals(await soon("the first entry", bindName(me, pending, { relay: RELAY, box: box.pub, boxId: box.id }, { stopped: false })), "bound");
    const own = await soon("the name's history", waitForBox(me, pending, { stopped: false }));
    assert(own && typeof own === "object" && "bound" in own && own.bound.root.sign === box.pub.root.sign);
    assertEquals(stalled, ["offer", "bind", "event"]);
  } finally {
    globalThis.fetch = realFetch;
    Object.assign(setupTimes, times);
  }
});

Deno.test("setup: an answer for another claim, a changed one and one not served yet settle nothing; two valid answers are the person's to choose, and once they have chosen only theirs is gone on with; one that was not reached is not gone on with again at once; nothing is said of the name while the names service is away; giving up takes the device's signature", { sanitizeOps: false, sanitizeResources: false }, async () => {
  store.useMemory();
  const svc = service(), realFetch = globalThis.fetch;
  globalThis.fetch = svc.fetch;
  try {
    const me = await generate({ wrapping: await store.wrapping() });
    const pending = await newClaim(me, "mira", "Chrome on Linux");
    await sendClaim(pending);
    delete pending.recovery.code;
    const link = (await setupView(me, pending)).link!;
    const [a, b, c, d] = await Promise.all([newBox(), newBox(), newBox(), newBox()]);
    await answer(svc, pending, link, a, undefined, b64(random(SIZE.hash)));
    await answer(svc, pending, link, b, (x) => (x[3000] ^= 1, x));
    const first = await answer(svc, pending, link, c);
    const good = await answer(svc, pending, link, d);
    // one listed and not served yet: not settled until it is. The person chose theirs: only that one is gone on with
    svc.hold.add(good.digest);
    setTimeout(() => svc.hold.delete(good.digest), 500);
    const t0 = Date.now();
    const got = await waitForBox(me, { ...pending, offer: good.digest, chosen: true }, { stopped: false });
    assert(got && typeof got === "object" && "answers" in got);
    assertEquals(got.answers.map((x) => x.digest), [good.digest], "only the answer the person chose: another claim's and a changed one opened to nothing");
    assert(Date.now() - t0 >= 500, "an answer listed and not served yet was waited for");
    // nothing chosen: two valid answers, both, each with its own numbers (also when one of them was gone on with before)
    for (const p of [pending, { ...pending, offer: first.digest }]) {
      const two = await waitForBox(me, p, { stopped: false });
      assert(two && typeof two === "object" && "answers" in two);
      assertEquals(two.answers.map((x) => x.digest), [first.digest, good.digest]);
      assertEquals(two.answers.map((x) => x.numbers), [await numbers(me, c), await numbers(me, d)]);
    }
    // an answer whose workspace was not reached a moment ago is not gone on with again before its time
    const t1 = Date.now();
    assert(await waitForBox(me, pending, { stopped: false }, t1 + 3500) && Date.now() - t1 >= 3500);
    // a claim with too little left is not started on
    assertEquals(await waitForBox(me, { ...pending, until: Date.now() + 60_000 }, { stopped: false }), "expired");
    // while the names service cannot be reached, nothing is said of the name by the clock alone: a claim whose time
    // is over waits, and so does the first entry that is to be sent
    const reached = globalThis.fetch;
    globalThis.fetch = () => Promise.reject(new TypeError("no network"));
    try {
      const late = { ...pending, until: Date.now() - 3600_000 };
      for (const waiting of [(s: { stopped: boolean }) => waitForBox(me, late, s), (s: { stopped: boolean }) => bindName(me, late, { relay: RELAY, box: d.pub, boxId: d.id }, s)]) {
        const stop = { stopped: false };
        setTimeout(() => stop.stopped = true, 300);
        assertEquals(await waiting(stop), undefined);
      }
    } finally {
      globalThis.fetch = reached;
    }

    // back: the claim given up with the device's own signature; the name is free at once
    await giveUp(me, pending);
    const after = (await svc.names.resolve("mira", svc.now()))?.head;
    assert(!after || after.state !== "claimed", "the names service took the device's signature and let the claim go");
    // another device's signature does not
    const p2 = await newClaim(me, "mira", "Chrome on Linux");
    await sendClaim(p2);
    await giveUp(await generate(), p2);
    assertEquals((await svc.names.resolve("mira", svc.now()))?.head.state, "claimed");
    // a bind made with another key is refused by the service (the session never makes one)
    const forged = await signBind((await generate()).party, { origin: RELAY, name: "mira", n: 1, claimDigest: p2.claim.claimDigest, box: d.pub, relay: RELAY, recovery: p2.recovery.pub });
    assertEquals((await svc.names.bind("mira", forged, svc.now())).ok, false);
    await assertRejects(() => newClaim(me, "www", "x"), "Choose a different Io address");
  } finally {
    globalThis.fetch = realFetch;
  }
});
