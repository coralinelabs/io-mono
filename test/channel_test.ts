import { accept, type ChainKeeper, connect, deviceLabel, Held, pipePair, RESUME_REFUSED, ResumeRefused, resumes, REVISION, stepped, WRONG_REVISION } from "../src/core/channel.ts";
import { InitiatorHandshake } from "../src/core/handshake.ts";
import { same } from "../src/core/suite.ts";
import { generate, type Identity, publicBytes } from "../src/core/keys.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { memoryBox } from "./boxworld.ts";
import { answering, context, held, newBox } from "./world.ts";

let fixture: ReturnType<typeof makeFixture> | undefined;
async function makeFixture() {
  const [box, me] = await Promise.all([newBox(), generate()]);
  return {
    box,
    me,
    // (asked for anew for every connection: a device's pairing moves on with each)
    client: () => ({ ...context(box.id, me), me, box: { id: box.id, key: box.daemon.pub }, name: "  test device  " }),
    server: () => ({ ...answering(box.id, me), key: box.daemon, peer: me.pub }),
  };
}

/** A box's side of one pairing, as its record would keep it: the key, and the next keys not yet seen kept. */
function keeper(key: Uint8Array, resume = true) {
  const k = {
    key,
    next: [] as Uint8Array[],
    log: [] as string[],
    fail: false, // its record cannot be written
    options: (): { channelKey: Uint8Array; chain: ChainKeeper } => ({
      channelKey: k.key,
      chain: {
        resume,
        candidate: (next, full) => {
          k.log.push(`candidate ${full ? "full" : "resumed"}`);
          if (k.fail) return Promise.reject(new Error("no space left on device"));
          k.next.push(next.slice());
          return Promise.resolve();
        },
        stepped: (next) => {
          k.log.push("stepped");
          assert(k.next.some((c) => same(c, next)));
          k.key = next.slice();
          k.next = [];
          return Promise.resolve();
        },
      },
    }),
  };
  return k;
}

/** A device of the fixture's box that no other test has connected as, and (`after`) so many connections on. */
async function freshDevice(after = 0) {
  const { box } = await (fixture ??= makeFixture());
  const me = await generate(), pairing = held(box.id, me), k = keeper(pairing.key);
  const call = (dial = pairing.dial(), keep = k) => {
    const [a, b] = pipePair();
    return Promise.all([
      connect(a, { ...context(box.id, me), ...dial, me, box: { id: box.id, key: box.daemon.pub }, name: "laptop" }),
      accept(b, { ...answering(box.id, me), ...keep.options(), key: box.daemon, peer: me.pub }),
    ]);
  };
  for (let n = 0; n < after; n++) (await call())[0].close();
  k.log.length = 0;
  return { box, me, pairing, k, call };
}

Deno.test("channel: a provisioned peer reaches the box and exchanges messages in both directions", async () => {
  const { client: c, server: s } = await (fixture ??= makeFixture());
  const client = c(), server = s();
  const [a, b] = pipePair();
  let committed = false;
  const [near, far] = await Promise.all([
    connect(a, client),
    accept(b, { ...server, onCommit: () => { committed = true; } }),
  ]);
  assert(far);
  try {
    assert(committed);
    assertEquals(far.name, deviceLabel(client.name));
    assertEquals(far.channel.peerId, client.me.id);
    assertEquals(near.peerId, server.key.id);
    assertEquals(near.hash, far.channel.hash);
    await near.send({ t: "ready" });
    assertEquals(await far.channel.recv(), { t: "ready" });
    await far.channel.send({ t: "pong" });
    assertEquals(await near.recv(), { t: "pong" });
  } finally {
    near.close();
  }
  assertEquals(await far.channel.recv(), null);
});

Deno.test("channel: a wrong channel key is refused before enrollment commits", async () => {
  const { client, server } = await (fixture ??= makeFixture());
  const [a, b] = pipePair();
  let committed = false;
  const pending = accept(b, { ...server(), onCommit: () => { committed = true; } });
  await assertRejects(() => connect(a, { ...client(), channelKey: new Uint8Array(64) }));
  assertEquals(await pending, null);
  assert(!committed);
});

Deno.test("channel: a foreign revision is refused and the close is surfaced to a caller", async () => {
  const { client, server } = await (fixture ??= makeFixture());
  assertEquals(REVISION, 6);
  const [a, b] = pipePair();
  a.send(Uint8Array.of(REVISION + 1));
  assertEquals(await accept(b, server()), null);
  assertEquals(a.ended?.()?.code, WRONG_REVISION);
  // (revision 5, which this box spoke before: told the same, and nothing of its first flight is read)
  const [c, d] = pipePair();
  c.send(Uint8Array.of(5, 1));
  assertEquals(await accept(d, server()), null);
  assertEquals(c.ended?.(), { code: WRONG_REVISION, reason: "io channel 6" });

  const [x, y] = pipePair();
  const pending = connect(x, client());
  await y.next();
  y.close(WRONG_REVISION);
  await assertRejects(() => pending, "one side needs a newer Io");
});

// What a caller of another revision meets at a box (SPEC §3 A box speaks one revision, its own): the box's gate comes
// before the exchange's responder, so it is refused as any first flight whose gate does not check out, and no box says 4426.
Deno.test({
  name: "channel: a box's gate refuses a first flight of another revision as any it does not take: 4401 and no reason where it serves the call, no dial taken through a relay",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const w = await memoryBox();
    try {
      const d = await w.device("laptop");
      (await w.open(d)).close(); // (the box starts on its first connection)
      const flight = async (me: Identity) =>
        (await InitiatorHandshake.start({ ...context(w.keys.id, me), me: me.party, peer: publicBytes(w.addr.key), resume: false })).first;
      // where the box serves a call itself, as at the computer's own socket: 4401, and nothing in its reason, where the
      // same flight in its own revision is answered
      for (const [me, atConsole] of [[d, false], [w.keys.root, true]] as const) {
        const good = await flight(me), other = good.slice();
        other[0] = 5;
        const [a, b] = pipePair();
        const serving = w.box.serve(b, { console: atConsole });
        a.send(other);
        await serving;
        assertEquals(a.ended?.(), { code: 4401, reason: "" }, "closed as any call the box does not take");
        const [x, y] = pipePair();
        const served = w.box.serve(y, { console: atConsole });
        x.send(good);
        assert(await x.next() !== null, "the same flight in its own revision is answered");
        x.close();
        await served;
      }
      // through a relay the box's link takes a dial only when its gate says yes (relaylink.ts): no to a device's first
      // flight of revision 5, yes to the same flight in its own
      const good = await flight(d), other = good.slice();
      other[0] = 5;
      assertEquals(await w.box.allowM1(other), false, "the gate says no to revision 5");
      assert(await w.box.allowM1(good), "and yes to revision 6");
    } finally {
      await w.done();
    }
  },
});

Deno.test("channel: a device's pairing has a chain at both ends, and no other role's has", async () => {
  const { client, server, box, me } = await (fixture ??= makeFixture());
  const { chain: _c, ...bare } = client();
  const [a] = pipePair();
  await assertRejects(() => connect(a, bare), "only a device's, has a chain");
  const guest = context(box.id, me, "guest");
  const [g] = pipePair();
  await assertRejects(() => connect(g, { ...client(), ...guest, chain: client().chain }), "only a device's, has a chain");
  // the answering end refuses the same, before it reads anything more of the call
  const { chain: _k, ...unkept } = server();
  const [x, y] = pipePair();
  const pending = accept(y, unkept);
  await assertRejects(() => connect(x, client()));
  assertEquals(await pending, null);
});

Deno.test("channel: the pairing's key moves on in two steps, the box first, and the old key goes at the caller's hello", async () => {
  const { pairing, k, call } = await freshDevice();
  const first = pairing.key, marks: (typeof pairing.mark)[] = [];
  for (const kind of ["full", "resumed", "resumed"]) {
    const began = pairing.key, order: string[] = [];
    const dial = pairing.dial(), step = dial.chain.step;
    dial.chain.step = async (next) => {
      // the box has kept this very key, beside the one the call ran under, before this end is given it
      assert(k.next.some((c) => same(c, next)) && same(k.key, began));
      order.push("device keeps");
      await step(next);
    };
    assertEquals(dial.chain.resume, kind === "resumed");
    const [near, far] = await call(dial);
    assert(far);
    assertEquals(k.log.splice(0), [`candidate ${kind}`, "stepped"]);
    assertEquals(order, ["device keeps"]);
    assert(same(k.key, pairing.key) && !same(pairing.key, began) && k.next.length === 0);
    marks.push(pairing.mark);
    near.close();
  }
  assert(!same(pairing.key, first));
  assertEquals(marks.map((m) => m?.n), [1, 2, 3]);
  assert(marks[0]!.full > 0 && marks[1]!.full === marks[0]!.full && marks[2]!.full === marks[0]!.full); // (only a full exchange is marked as one)
});

Deno.test("channel: a box that will not resume says so, and the caller's next call is a full exchange", async () => {
  const { box, me, pairing, call } = await freshDevice(1);
  assert(resumes(pairing.mark));
  const strict = keeper(pairing.key, false), before = pairing.key;
  const [a, b] = pipePair();
  const refused = accept(b, { ...answering(box.id, me), ...strict.options(), key: box.daemon, peer: me.pub });
  const err = await assertRejects(() => connect(a, { ...context(box.id, me), me, box: { id: box.id, key: box.daemon.pub }, name: "laptop" }));
  assert(err instanceof ResumeRefused);
  assertEquals([await refused, a.ended?.()?.code], [null, RESUME_REFUSED]);
  assertEquals(strict.log, []);
  assert(same(pairing.key, before)); // (nothing moved)

  // Held.call does what a device does: once more, on a new connection, a full exchange
  const kinds: boolean[] = [];
  const ch = await pairing.call(async (dial) => (kinds.push(dial.chain.resume), (await call(dial, strict))[0]));
  assertEquals(kinds, [true, false]);
  assertEquals(strict.log, ["candidate full", "stepped"]);
  assert(!same(pairing.key, before) && same(pairing.key, strict.key));
  ch.close();
});

Deno.test("channel: a box that cannot keep the next key answers all the same, and neither end moves on", async () => {
  for (const after of [0, 1]) { // (a full exchange, and a resumed one)
    const { pairing, k, call } = await freshDevice(after);
    k.fail = true;
    const before = pairing.key, mark = pairing.mark;
    const [near, far] = await call();
    assert(far);
    await near.send({ t: "ready" });
    assertEquals(await far.channel.recv(), { t: "ready" });
    assertEquals(k.log, [`candidate ${after ? "resumed" : "full"}`]); // (asked to keep it, could not: never told that the caller stepped)
    assert(pairing.key === before && pairing.mark === mark && same(k.key, before) && k.next.length === 0);
    near.close();
    // (once it can write again, the pairing moves on from where it stood)
    k.fail = false;
    (await call())[0].close();
    assert(!same(pairing.key, before) && same(pairing.key, k.key));
  }
});

Deno.test("channel: a caller that cannot keep the next key says nothing, and the box keeps both keys", async () => {
  const { box, me, pairing, k } = await freshDevice(1);
  const before = pairing.key, dial = pairing.dial();
  dial.chain.step = () => Promise.reject(new Error("the browser did not keep that"));
  const [a, b] = pipePair();
  const pending = accept(b, { ...answering(box.id, me), ...k.options(), key: box.daemon, peer: me.pub });
  await assertRejects(() => connect(a, { ...context(box.id, me), ...dial, me, box: { id: box.id, key: box.daemon.pub }, name: "laptop" }), "did not keep that");
  assertEquals(await pending, null);
  assertEquals(k.log, ["candidate resumed"]);
  assert(same(k.key, before) && k.next.length === 1 && pairing.key === before);
});

Deno.test("channel: what a device and a box keep of how far a pairing has moved", () => {
  const day = 24 * 3600_000, now = 1_800_000_000_000;
  assert(!resumes(undefined, now) && !resumes({ n: 0, full: 0 }, now) && !resumes({ n: 3, full: 0 }, now));
  assert(resumes({ n: 1, full: now - 6 * day }, now) && !resumes({ n: 1, full: now - 7 * day }, now));
  assert(!resumes({ n: 1, full: now + 1 }, now)); // (a clock set back: a full exchange)
  assertEquals(stepped(undefined, true, now), { n: 1, full: now });
  assertEquals(stepped({ n: 1, full: 5 }, false, now), { n: 2, full: 5 });
  assertEquals(stepped({ n: 2, full: 5 }, true, now), { n: 3, full: now });
  const h = new Held(new Uint8Array(64));
  assert(!h.dial().chain.resume && !h.dial(true).chain.resume);
});
