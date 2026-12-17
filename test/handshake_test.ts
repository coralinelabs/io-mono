// Revision 6 of the key exchange (SPEC §3): the full exchange and the resumed one, checked flight by flight, and both
// worked out a second time here from the suite's primitives alone, the way another implementation would.
import {
  DEFAULT_CLOCK_WINDOW_MS,
  deepRole,
  FLIGHT_M1,
  FLIGHT_M2,
  FLIGHT_M3,
  FLIGHT_M4,
  FLIGHT_R1,
  FLIGHT_R2,
  FLIGHT_R3,
  FLIGHT_R4,
  framesOf,
  type HandshakeResult,
  InitiatorHandshake,
  LAST_BYTES,
  M1_BYTES,
  m2Bytes,
  m3Bytes,
  MAX_HANDSHAKE_FRAME,
  peekM1Header,
  type PeerPublic,
  PROTOCOL_REVISION,
  R1_BYTES,
  R2_BYTES,
  R3_BYTES,
  ReplayCache,
  ResponderHandshake,
  type Role,
  TransportCipher,
  verifyM1Gate,
} from "../src/core/handshake.ts";
import { concat, utf8 } from "../src/core/bytes.ts";
import { frodo1344 } from "../src/core/frodo/frodo1344.ts";
import {
  aead2Open,
  aead2Seal,
  decapMlKem,
  decapRsa,
  dh,
  encapMlKem,
  encapRsa,
  encodeTuple,
  freshMlKem,
  freshP384,
  hash2,
  hqc5,
  kdf2,
  mac2,
  makeParty,
  makeWrapping,
  type Party,
  random,
  same,
  sign,
  u64be,
  verify,
} from "../src/core/suite.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";

const NOW = 1_800_000_000_000;
const ROLES: Role[] = ["device", "pair", "guest", "visit", "console"];
const PART = MAX_HANDSHAKE_FRAME - 2;
const gateOpts: Parameters<typeof verifyM1Gate>[1] = {
  channelKey: new Uint8Array(64).fill(19),
  rootFp: new Uint8Array(64).fill(23),
  slot: new Uint8Array(32).fill(42),
  role: "device",
  nowMs: NOW,
};
const plain = utf8.encode("from the initiator");
const reply = utf8.encode("from the responder");
const ad = utf8.encode("record");
const empty = new Uint8Array(0);

function flip(bytes: Uint8Array, at = bytes.length - 1): Uint8Array {
  const copy = bytes.slice();
  copy[at] ^= 1;
  return copy;
}

function wire(type: number, ...parts: Uint8Array[]): Uint8Array {
  return concat(Uint8Array.of(6, type), ...parts);
}

/** A flight as its frames, and back, by this test's own arithmetic. */
function parts(type: number, body: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let at = 0; at < body.length; at += PART) frames.push(wire(type + frames.length, body.subarray(at, at + PART)));
  return frames;
}
const whole = (frames: Uint8Array[]): Uint8Array => concat(...frames.map((f) => f.subarray(2)));

function bareM1(time = NOW): Uint8Array {
  const m1 = new Uint8Array(M1_BYTES);
  m1.set(wire(1, gateOpts.slot, u64be(time), new Uint8Array(32).fill(53)));
  return m1;
}

type Gate = Pick<typeof gateOpts, "channelKey" | "rootFp" | "slot" | "role">;
/** The gate's tag, from the suite's own kdf2 and mac2: over a first flight ("m1-gate") or a reply's transcript ("m2-gate"). */
async function gateTag(opts: Gate, purpose: "m1-gate" | "m2-gate", bytes: Uint8Array): Promise<Uint8Array> {
  const key = await kdf2(
    opts.channelKey,
    encodeTuple("gate-key", opts.rootFp, opts.slot, utf8.encode(opts.role)),
    "io/6 gate",
    64,
  );
  try {
    return await mac2(key, encodeTuple(purpose, opts.rootFp, bytes));
  } finally {
    key.fill(0);
  }
}

/** A first flight (M1 or R1) with its tag made anew over everything before it. */
async function tagM1(m1: Uint8Array, opts: Gate = gateOpts): Promise<Uint8Array> {
  const body = m1.subarray(0, m1.length - 64);
  return concat(body, await gateTag(opts, "m1-gate", body));
}

function publicOf(me: Party): PeerPublic {
  return { sign: me.sign.public.bytes, agree: me.agree.public.bytes };
}

let parties: Promise<[Party, Party]> | undefined;
async function makeParties(): Promise<[Party, Party]> {
  const wrapping = await makeWrapping();
  return await Promise.all([makeParty({ wrapping }), makeParty({ wrapping })]);
}

async function peers(role: Role = "device") {
  const [i, r] = await (parties ??= makeParties());
  const context = { ...gateOpts, rootFp: r.fp, role };
  return { i: { ...context, me: i, peer: publicOf(r) }, r: { ...context, me: r, peer: publicOf(i) } };
}

/** An exchange as far as the reply: a full one, or (`resume`) a resumed one. */
async function startPair(resume = false, role: Role = "device") {
  const { i, r } = await peers(role);
  const init = await InitiatorHandshake.start({ ...i, resume });
  const resp = await ResponderHandshake.accept(init.first, { ...r, resume });
  return { init, resp, i, r };
}

function close(...results: HandshakeResult[]): void {
  for (const result of results) {
    result.tx.zero();
    result.rx.zero();
    result.next.fill(0);
  }
}

Deno.test("M1 gate rejects cold with zero WebCrypto key operations and no replay reservation", async () => {
  const methods = ["generateKey", "decrypt", "deriveBits", "sign"] as const;
  const subtle = crypto.subtle;
  const calls = { generateKey: 0, decrypt: 0, deriveBits: 0, sign: 0 };
  const previous = methods.map((method) => Object.getOwnPropertyDescriptor(subtle, method));
  try {
    for (const method of methods) {
      const original = subtle[method];
      Object.defineProperty(subtle, method, {
        configurable: true,
        value: (...args: unknown[]) => {
          calls[method]++;
          return Reflect.apply(original, subtle, args);
        },
      });
    }

    // A complete frame with a bad tag reaches the MAC check. Its public key fields are also invalid.
    const m1 = bareM1();
    assertEquals(await verifyM1Gate(m1, gateOpts), { ok: false, reason: "mac" });
    const replay = new ReplayCache({ maxEntries: 1 });
    const opts = {
      ...gateOpts,
      replay,
      get me(): Party {
        throw new Error("read local keys before verifying the gate");
      },
      get peer(): PeerPublic {
        throw new Error("read peer keys before verifying the gate");
      },
    };
    await assertRejects(() => ResponderHandshake.accept(m1, opts), "M1 gate mac");
    assertEquals(replay.size, 0);
    assertEquals(calls, { generateKey: 0, decrypt: 0, deriveBits: 0, sign: 0 });
  } finally {
    for (const [index, method] of methods.entries()) {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(subtle, method, descriptor);
      else Reflect.deleteProperty(subtle, method);
    }
  }
});

Deno.test("first-flight routing prefix, gate encoding, and clock boundaries", async () => {
  const m1 = await tagM1(bareM1());
  const prefix = m1.slice(0, 74);
  const header = peekM1Header(prefix);
  assert(header);
  assertEquals([header.revision, header.type], [6, 1]);
  assert(same(header.slot, gateOpts.slot));
  assert(header.timeMs === BigInt(NOW));
  assert(same(header.nonce, new Uint8Array(32).fill(53)));
  assertEquals(peekM1Header(prefix.subarray(0, 73)), undefined);
  prefix.fill(0);
  assert(same(header.slot, gateOpts.slot));

  const snapshot = m1.slice();
  const verifying = verifyM1Gate(snapshot, gateOpts);
  snapshot.fill(0);
  const verified = await verifying;
  assert(verified.ok && !verified.resume && verified.timeMs === BigInt(NOW) && same(verified.nonce, header.nonce));
  assertEquals(await verifyM1Gate(m1.subarray(1), gateOpts), { ok: false, reason: "length" });
  assertEquals(await verifyM1Gate(flip(m1, 0), gateOpts), { ok: false, reason: "header" });
  assertEquals(await verifyM1Gate(flip(m1, 1), gateOpts), { ok: false, reason: "header" });
  assertEquals(await verifyM1Gate(flip(m1, 2), gateOpts), { ok: false, reason: "slot" });

  // A resumed exchange's first flight is told by its type and has its own length: neither passes for the other.
  const r1 = new Uint8Array(R1_BYTES);
  r1.set(wire(FLIGHT_R1, gateOpts.slot, u64be(NOW), new Uint8Array(32).fill(54)));
  const tagged = await tagM1(r1);
  const resumed = await verifyM1Gate(tagged, gateOpts);
  assert(resumed.ok && resumed.resume);
  assertEquals(await verifyM1Gate(flip(tagged, R1_BYTES - 1), gateOpts), { ok: false, reason: "mac" });
  const asFull = tagged.slice();
  asFull[1] = FLIGHT_M1;
  assertEquals(await verifyM1Gate(await tagM1(asFull), gateOpts), { ok: false, reason: "length" });
  const asResumed = m1.slice();
  asResumed[1] = FLIGHT_R1;
  assertEquals(await verifyM1Gate(await tagM1(asResumed), gateOpts), { ok: false, reason: "length" });

  assertEquals(DEFAULT_CLOCK_WINDOW_MS, 120_000);
  for (const direction of [-1, 1]) {
    const staleOrFuture = await tagM1(bareM1(NOW + direction * 101));
    assertEquals(await verifyM1Gate(staleOrFuture, { ...gateOpts, clockWindowMs: 100 }), {
      ok: false,
      reason: "clock",
    });
    assert((await verifyM1Gate(staleOrFuture, { ...gateOpts, clockWindowMs: 101 })).ok);
    assert((await verifyM1Gate(m1, { ...gateOpts, nowMs: NOW + direction * DEFAULT_CLOCK_WINDOW_MS })).ok);
    assertEquals(
      await verifyM1Gate(m1, { ...gateOpts, nowMs: NOW + direction * (DEFAULT_CLOCK_WINDOW_MS + 1) }),
      { ok: false, reason: "clock" },
    );
  }
});

Deno.test("ReplayCache scopes by slot and expires entries before checking capacity", () => {
  const replay = new ReplayCache({ maxEntries: 2, ttlMs: 50 });
  const slot = random(32), nonce = random(32);
  assert(replay.reserve(slot, nonce, NOW));
  assert(!replay.reserve(slot, nonce, NOW + 1));
  assert(replay.reserve(flip(slot), nonce, NOW + 1));
  assert(!replay.reserve(slot, flip(nonce), NOW + 49));
  assertEquals(replay.size, 2);
  assert(replay.reserve(slot, nonce, NOW + 50));
  assertEquals(replay.size, 2);
  replay.clear();
  assertEquals(replay.size, 0);
  assert(replay.reserve(slot, nonce, NOW + 50));
});

Deno.test("an authenticated first flight reserves once, a full cache refuses another, and expiry allows reuse", async () => {
  const { i, r } = await peers();
  const a = await InitiatorHandshake.start(i);
  const b = await InitiatorHandshake.start(i);
  const replay = new ReplayCache({ maxEntries: 1, ttlMs: 25 });
  const first = ResponderHandshake.accept(a.first, { ...r, replay });
  await assertRejects(() => ResponderHandshake.accept(a.first, { ...r, replay }), "replay");
  await assertRejects(() => ResponderHandshake.accept(b.first, { ...r, replay }), "replay");
  assertEquals(replay.size, 1);
  (await first).state.abort();
  const expired = await ResponderHandshake.accept(a.first, { ...r, replay, nowMs: NOW + 25 });
  assertEquals(replay.size, 1);
  expired.state.abort();
  a.state.abort();
  b.state.abort();
});

Deno.test("revision 6 sizes: what each exchange puts on the wire", () => {
  assertEquals(PROTOCOL_REVISION, 6);
  assertEquals(MAX_HANDSHAKE_FRAME, 12_000);
  assert(M1_BYTES <= 16_384 && R1_BYTES <= 16_384); // (a relay takes one message of at most this before the box answers)
  // a full exchange without FrodoKEM is revision 5's, and a tag on the reply
  assertEquals([M1_BYTES, m2Bytes(false), m3Bytes(false), LAST_BYTES], [11_120, 23_529, 5_267, 35]);
  assertEquals([framesOf(m2Bytes(false)), framesOf(m3Bytes(false))], [2, 1]);
  // a device's carries a FrodoKEM-1344 key one way and a ciphertext back
  assertEquals([m2Bytes(true), m3Bytes(true)], [45_049, 26_963]);
  assertEquals([framesOf(m2Bytes(true)), framesOf(m3Bytes(true))], [4, 3]);
  assertEquals(M1_BYTES + m2Bytes(true) + 4 * 2 + m3Bytes(true) + 3 * 2 + LAST_BYTES, 83_181);
  // a resumed one
  assertEquals([R1_BYTES, R2_BYTES, R3_BYTES, LAST_BYTES], [3_371, 3_363, 34, 35]);
  assertEquals(R1_BYTES + R2_BYTES + R3_BYTES + LAST_BYTES, 6_803);
});

for (const role of ROLES) {
  Deno.test(`a full exchange and transport both ways for ${role}`, async () => {
    const { i, r } = await peers(role);
    const deep = deepRole(role);
    assertEquals(deep, role === "device");
    const init = await InitiatorHandshake.start(i);
    const recvM1 = init.first.slice();
    const accepting = ResponderHandshake.accept(recvM1, r);
    recvM1.fill(0);
    const resp = await accepting;

    assertEquals(init.first.length, M1_BYTES);
    assert(same(await tagM1(init.first, i), init.first));
    assertEquals([init.state.replyFrames, resp.reply.length], [framesOf(m2Bytes(deep)), framesOf(m2Bytes(deep))]);
    assertEquals(resp.reply.map((f) => [f[0], f[1]]), resp.reply.map((_, n) => [6, FLIGHT_M2 + n]));
    assert(resp.reply.every((f, n) => f.length === (n < resp.reply.length - 1 ? MAX_HANDSHAKE_FRAME : m2Bytes(deep) - n * PART + 2)));
    assertEquals(whole(resp.reply).length, m2Bytes(deep));

    const sent = resp.reply.map((f) => f.slice());
    const receiving = init.state.receive(sent);
    for (const f of sent) f.fill(0);
    init.first.fill(0);
    const m3 = await receiving;
    assertEquals([resp.state.answerFrames, m3.length], [framesOf(m3Bytes(deep)), framesOf(m3Bytes(deep))]);
    assertEquals(m3.map((f) => [f[0], f[1]]), m3.map((_, n) => [6, FLIGHT_M3 + n]));
    assertEquals(whole(m3).length, m3Bytes(deep));

    let committed: Uint8Array | undefined, commits = 0;
    const answered = m3.map((f) => f.slice());
    const finishing = resp.state.finish(answered, {
      onCommit: (next) => {
        commits++;
        committed = next.slice();
        return deep; // (kept, where the pairing is a device's)
      },
    });
    for (const f of answered) f.fill(0);
    const { last, result: responder } = await finishing;
    assertEquals(commits, 1);
    assertEquals([last[0], last[1], last.length], [6, FLIGHT_M4, LAST_BYTES]);

    const confirming = init.state.finish(last);
    last.fill(0);
    const initiator = await confirming;
    try {
      assert(same(initiator.hash, responder.hash));
      assert(same(initiator.peerFp, r.me.fp));
      assert(same(responder.peerFp, i.me.fp));
      // the pairing's next key: the same at both ends and at the commit, not the key the exchange ran under
      assertEquals([initiator.next.length, initiator.kept, responder.kept], [64, deep, deep]);
      assert(same(initiator.next, responder.next) && same(initiator.next, committed!) && !same(initiator.next, i.channelKey));
      const c = await initiator.tx.seal(plain, ad);
      assertEquals(c.length, plain.length + 32);
      assert(same(await responder.rx.open(c, ad), plain));
      assert(same(await initiator.rx.open(await responder.tx.seal(reply), undefined), reply));
      await Promise.all([initiator.tx.rekey(), responder.rx.rekey(), responder.tx.rekey(), initiator.rx.rekey()]);
      assert(same(await responder.rx.open(await initiator.tx.seal(reply)), reply));
      assert(same(await initiator.rx.open(await responder.tx.seal(plain, ad), ad), plain));
      const wrongAd = await initiator.tx.seal(plain, ad);
      await assertRejects(() => responder.rx.open(wrongAd, flip(ad)), "does not open");
      await assertRejects(() => responder.rx.open(wrongAd, ad), "closed");
    } finally {
      close(initiator, responder);
    }
  });
}

Deno.test("a resumed exchange: four short flights, the next key, and transport both ways", async () => {
  const { init, resp, i, r } = await startPair(true);
  assertEquals([init.first.length, init.first[0], init.first[1]], [R1_BYTES, 6, FLIGHT_R1]);
  assert(same(await tagM1(init.first, i), init.first));
  assertEquals([init.state.replyFrames, resp.reply.length, resp.state.answerFrames], [1, 1, 1]);
  assertEquals([resp.reply[0].length, resp.reply[0][0], resp.reply[0][1]], [R2_BYTES, 6, FLIGHT_R2]);
  const r3 = await init.state.receive(resp.reply);
  assertEquals([r3.length, r3[0].length, r3[0][1]], [1, R3_BYTES, FLIGHT_R3]);
  let committed: Uint8Array | undefined;
  const { last, result: responder } = await resp.state.finish(r3, { onCommit: (next) => (committed = next.slice(), true) });
  assertEquals([last.length, last[1]], [LAST_BYTES, FLIGHT_R4]);
  const initiator = await init.state.finish(last);
  try {
    assert(same(initiator.hash, responder.hash) && same(initiator.peerFp, r.me.fp) && same(responder.peerFp, i.me.fp));
    assert(initiator.kept && responder.kept);
    assert(same(initiator.next, responder.next) && same(initiator.next, committed!) && !same(initiator.next, i.channelKey));
    assert(same(await responder.rx.open(await initiator.tx.seal(plain, ad), ad), plain));
    assert(same(await initiator.rx.open(await responder.tx.seal(reply)), reply));
  } finally {
    close(initiator, responder);
  }
});

Deno.test("only a device's pairing resumes, and only where the answering end allows it", async () => {
  for (const role of ROLES.filter((x) => x !== "device")) {
    const { i, r } = await peers(role);
    await assertRejects(() => InitiatorHandshake.start({ ...i, resume: true }), "does not resume");
    // (a first flight of the resumed kind, made by hand for a role that has none)
    const r1 = new Uint8Array(R1_BYTES);
    r1.set(wire(FLIGHT_R1, i.slot, u64be(NOW), random(32)));
    const tagged = await tagM1(r1, i);
    await assertRejects(() => ResponderHandshake.accept(tagged, { ...r, resume: true }), "resume refused");
  }
  const { i, r } = await peers();
  const init = await InitiatorHandshake.start({ ...i, resume: true });
  const replay = new ReplayCache();
  await assertRejects(() => ResponderHandshake.accept(init.first, { ...r, replay }), "resume refused");
  await assertRejects(() => ResponderHandshake.accept(init.first, { ...r, replay, resume: false }), "resume refused");
  assertEquals(replay.size, 0); // (a refused first flight reserves nothing: the caller's full exchange is not in its way)
  init.state.abort();
});

Deno.test("the next key moves on with every exchange, each made under the one before", async () => {
  const { i, r } = await peers();
  let key = i.channelKey;
  const seen: Uint8Array[] = [key];
  for (const resume of [false, true, true, false, true]) {
    const init = await InitiatorHandshake.start({ ...i, channelKey: key, resume });
    // (the answering end still at the key before: nothing of this flight is for it)
    if (seen.length > 1) await assertRejects(() => ResponderHandshake.accept(init.first, { ...r, channelKey: seen[seen.length - 2], resume: true }), "gate mac");
    const resp = await ResponderHandshake.accept(init.first, { ...r, channelKey: key, resume: true });
    const { last, result: responder } = await resp.state.finish(await init.state.receive(resp.reply), { onCommit: () => true });
    const initiator = await init.state.finish(last);
    assert(initiator.kept && same(initiator.next, responder.next));
    assert(seen.every((before) => !same(before, initiator.next)));
    key = initiator.next.slice();
    seen.push(key);
    close(initiator, responder);
  }
});

Deno.test("a computer that could not keep the next key says so, and the exchange stands", async () => {
  for (const resume of [false, true]) {
    for (const answer of [false, undefined] as const) {
      const { init, resp } = await startPair(resume);
      const { last, result: responder } = await resp.state.finish(await init.state.receive(resp.reply), { onCommit: () => answer });
      const initiator = await init.state.finish(last);
      assertEquals([initiator.kept, responder.kept], [false, false]);
      assert(same(await responder.rx.open(await initiator.tx.seal(plain)), plain));
      close(initiator, responder);
    }
    // (no commit at all: the same)
    const { init, resp } = await startPair(resume);
    const { last, result: responder } = await resp.state.finish(await init.state.receive(resp.reply));
    const initiator = await init.state.finish(last);
    assertEquals([initiator.kept, responder.kept], [false, false]);
    close(initiator, responder);
  }
});

Deno.test("independent calculation of a device's full exchange: the ordered secrets, the transcripts, FrodoKEM, the next key and the session keys", async () => {
  const { i, r } = await peers("device");
  const p = await freshP384();
  const kem = await freshMlKem();
  const hqc = hqc5.keygen();
  const rsaRs = await encapRsa(r.me.agree.public.rsa);
  const kemRs = await encapMlKem(r.me.agree.public.mlkem);
  const m1 = await tagM1(
    wire(1, i.slot, u64be(NOW), random(32), p.public, rsaRs.ct, kemRs.ct, kem.public, hqc.publicKey, new Uint8Array(64)),
    i,
  );
  const { state, reply: frames } = await ResponderHandshake.accept(m1, r);
  assertEquals(frames.length, 4);
  const m2 = whole(frames);
  // identity nonce 32, P-384 point 97, RSA 512, ML-KEM 1568 twice, HQC 14421, FrodoKEM public key 21520
  const pub = m2.subarray(0, 39_718), gate = m2.subarray(39_718, 39_782), box = m2.subarray(39_782);
  const eR = pub.subarray(32, 129), frodoPublic = pub.subarray(18_198);
  assertEquals([frodoPublic.length, box.length], [21_520, 5_267]);
  const ctx = encodeTuple("hs-ctx", u64be(6), utf8.encode("device"), i.rootFp, r.me.fp, i.me.fp, i.slot);
  const th2pub = await hash2(encodeTuple("th2pub", ctx, m1, pub));
  assert(same(gate, await gateTag(i, "m2-gate", th2pub)));
  const shared = await Promise.all([
    dh(p.private, r.me.agree.public.p384),
    dh(i.me.agree.p384, eR),
    rsaRs.s,
    kemRs.s,
    decapRsa(i.me.agree.rsa, pub.subarray(129, 641)),
    decapMlKem(i.me.agree.mlkem, pub.subarray(641, 2209)),
    dh(p.private, eR),
    decapMlKem(kem.private, pub.subarray(2209, 3777)),
    hqc5.decapsulate(pub.subarray(3777, 18_198), hqc.secretKey),
  ]);
  const input = encodeTuple("hs-root", th2pub, ...shared);
  const root = await kdf2(i.channelKey, input, "io/6 handshake", 64);
  const frodo = frodo1344.encapsulate(frodoPublic);
  try {
    const kM2 = await kdf2(root, th2pub, "io/6 hs m2", 64);
    const sigR = await aead2Open(kM2, 0n, th2pub, box);
    assert(await verify(i.peer.sign, await hash2(i.peer.agree), "handshake-r", th2pub, sigR));

    const th2 = await hash2(encodeTuple("th2", th2pub, box));
    const th2f = await hash2(encodeTuple("th2f", th2, frodo.cipherText));
    const root2 = await kdf2(root, encodeTuple("hs-root2", th2f, frodo.sharedSecret), "io/6 handshake 2", 64);
    const kM3 = await kdf2(root2, th2f, "io/6 hs m3", 64);
    const m3 = concat(frodo.cipherText, await aead2Seal(kM3, 0n, th2f, await sign(i.me, "handshake-i", th2f)));
    assertEquals(m3.length, 26_963);
    let committed: Uint8Array | undefined;
    const { last, result } = await state.finish(parts(FLIGHT_M3, m3), { onCommit: (next) => (committed = next.slice(), true) });
    try {
      const th3 = await hash2(encodeTuple("th3", th2f, m3));
      const kM4 = await kdf2(root2, th3, "io/6 hs m4", 64);
      assertEquals([...await aead2Open(kM4, 0n, th3, last.subarray(2))], [1]);
      const next = await kdf2(root2, th3, "io/6 chain", 64);
      assert(same(result.next, next) && same(committed!, next));

      const session = await hash2(encodeTuple("session", th3, last));
      assert(same(result.hash, session));
      const i2r = await kdf2(root2, session, "io/6 tx i2r", 64);
      const r2i = await kdf2(root2, session, "io/6 tx r2i", 64);
      assert(same(await result.rx.open(await aead2Seal(i2r, 0n, ad, plain), ad), plain));
      assert(same(await aead2Open(r2i, 0n, ad, await result.tx.seal(reply, ad)), reply));
      // FrodoKEM's secret is in everything after the reply: the root without it opens nothing of it
      await assertRejects(async () => await aead2Open(await kdf2(root, th3, "io/6 hs m4", 64), 0n, th3, last.subarray(2)));
      for (const key of [kM2, kM3, kM4, i2r, r2i, root2, next]) key.fill(0);
    } finally {
      close(result);
    }
  } finally {
    state.abort();
    for (const secret of [hqc.secretKey, input, root, frodo.sharedSecret, ...shared]) secret.fill(0);
    if ("seed" in kem.private) kem.private.seed.fill(0);
  }
});

Deno.test("independent calculation of another role's full exchange: revision 5's schedule, a tag on the reply, and no FrodoKEM", async () => {
  const { i, r } = await peers("pair");
  const p = await freshP384();
  const kem = await freshMlKem();
  const hqc = hqc5.keygen();
  const rsaRs = await encapRsa(r.me.agree.public.rsa);
  const kemRs = await encapMlKem(r.me.agree.public.mlkem);
  const m1 = await tagM1(
    wire(1, i.slot, u64be(NOW), random(32), p.public, rsaRs.ct, kemRs.ct, kem.public, hqc.publicKey, new Uint8Array(64)),
    i,
  );
  const { state, reply: frames } = await ResponderHandshake.accept(m1, r);
  const m2 = whole(frames);
  const pub = m2.subarray(0, 18_198), gate = m2.subarray(18_198, 18_262), box = m2.subarray(18_262);
  const eR = pub.subarray(32, 129);
  const ctx = encodeTuple("hs-ctx", u64be(6), utf8.encode("pair"), i.rootFp, r.me.fp, i.me.fp, i.slot);
  const th2pub = await hash2(encodeTuple("th2pub", ctx, m1, pub));
  assert(same(gate, await gateTag(i, "m2-gate", th2pub)));
  const shared = await Promise.all([
    dh(p.private, r.me.agree.public.p384),
    dh(i.me.agree.p384, eR),
    rsaRs.s,
    kemRs.s,
    decapRsa(i.me.agree.rsa, pub.subarray(129, 641)),
    decapMlKem(i.me.agree.mlkem, pub.subarray(641, 2209)),
    dh(p.private, eR),
    decapMlKem(kem.private, pub.subarray(2209, 3777)),
    hqc5.decapsulate(pub.subarray(3777), hqc.secretKey),
  ]);
  const root = await kdf2(i.channelKey, encodeTuple("hs-root", th2pub, ...shared), "io/6 handshake", 64);
  try {
    const sigR = await aead2Open(await kdf2(root, th2pub, "io/6 hs m2", 64), 0n, th2pub, box);
    assert(await verify(i.peer.sign, await hash2(i.peer.agree), "handshake-r", th2pub, sigR));
    const th2 = await hash2(encodeTuple("th2", th2pub, box));
    const th2f = await hash2(encodeTuple("th2f", th2, empty));
    const root2 = await kdf2(root, encodeTuple("hs-root2", th2f, empty), "io/6 handshake 2", 64);
    const m3 = await aead2Seal(await kdf2(root2, th2f, "io/6 hs m3", 64), 0n, th2f, await sign(i.me, "handshake-i", th2f));
    const { last, result } = await state.finish(parts(FLIGHT_M3, m3));
    try {
      const th3 = await hash2(encodeTuple("th3", th2f, m3));
      assertEquals([...await aead2Open(await kdf2(root2, th3, "io/6 hs m4", 64), 0n, th3, last.subarray(2))], [0]);
      const session = await hash2(encodeTuple("session", th3, last));
      assert(same(result.hash, session));
      assert(same(await result.rx.open(await aead2Seal(await kdf2(root2, session, "io/6 tx i2r", 64), 0n, ad, plain), ad), plain));
    } finally {
      close(result);
    }
  } finally {
    state.abort();
    for (const secret of [hqc.secretKey, root, ...shared]) secret.fill(0);
    if ("seed" in kem.private) kem.private.seed.fill(0);
  }
});

Deno.test("independent calculation of a resumed exchange: three P-384 agreements and three ML-KEM secrets under the pairing's key, the next key and the session keys", async () => {
  const { i, r } = await peers("device");
  const p = await freshP384();
  const kem = await freshMlKem();
  const kemRs = await encapMlKem(r.me.agree.public.mlkem);
  const r1 = await tagM1(wire(FLIGHT_R1, i.slot, u64be(NOW), random(32), p.public, kem.public, kemRs.ct, new Uint8Array(64)), i);
  assertEquals(r1.length, R1_BYTES);
  const { state, reply: [r2] } = await ResponderHandshake.accept(r1, { ...r, resume: true });
  // the answering end's nonce 32, its fresh P-384 point 97, a ciphertext to the fresh key 1568, one to this device's long-lived key 1568
  const pub = r2.subarray(2, 3_267), gate = r2.subarray(3_267, 3_331), tagR = r2.subarray(3_331);
  assertEquals(tagR.length, 32);
  const ctx = encodeTuple("rs-ctx", u64be(6), utf8.encode("device"), i.rootFp, r.me.fp, i.me.fp, i.slot);
  const thR = await hash2(encodeTuple("rs-th", ctx, r1, pub));
  assert(same(gate, await gateTag(i, "m2-gate", thR)));
  const eR = pub.subarray(32, 129);
  // the full exchange's order, without RSA and HQC: dhEs, dhSe, mlkemRs, mlkemIs, dhEe, mlkemE
  const shared = await Promise.all([
    dh(p.private, r.me.agree.public.p384),
    dh(i.me.agree.p384, eR),
    kemRs.s,
    decapMlKem(i.me.agree.mlkem, pub.subarray(1_697)),
    dh(p.private, eR),
    decapMlKem(kem.private, pub.subarray(129, 1_697)),
  ]);
  const root = await kdf2(i.channelKey, encodeTuple("rs-root", thR, ...shared), "io/6 resume", 64);
  try {
    assertEquals((await aead2Open(await kdf2(root, thR, "io/6 rs r2", 64), 0n, thR, tagR)).length, 0);
    const th2 = await hash2(encodeTuple("rs-th2", thR, tagR));
    const r3 = wire(FLIGHT_R3, await aead2Seal(await kdf2(root, th2, "io/6 rs r3", 64), 0n, th2, empty));
    let committed: Uint8Array | undefined;
    const { last, result } = await state.finish([r3], { onCommit: (next) => (committed = next.slice(), true) });
    try {
      const th3 = await hash2(encodeTuple("rs-th3", th2, r3));
      assertEquals([...await aead2Open(await kdf2(root, th3, "io/6 rs r4", 64), 0n, th3, last.subarray(2))], [1]);
      const next = await kdf2(root, th3, "io/6 chain", 64);
      assert(same(result.next, next) && same(committed!, next));
      const session = await hash2(encodeTuple("session", th3, last));
      assert(same(result.hash, session));
      const i2r = await kdf2(root, session, "io/6 tx i2r", 64), r2i = await kdf2(root, session, "io/6 tx r2i", 64);
      assert(same(await result.rx.open(await aead2Seal(i2r, 0n, ad, plain), ad), plain));
      assert(same(await aead2Open(r2i, 0n, ad, await result.tx.seal(reply, ad)), reply));
    } finally {
      close(result);
    }
  } finally {
    state.abort();
    for (const secret of [root, ...shared]) secret.fill(0);
    if ("seed" in kem.private) kem.private.seed.fill(0);
  }
});

Deno.test("a resumed exchange needs each end's long-lived key, not only the pairing's", async () => {
  const { i, r } = await peers();
  const [other] = await makeParties();
  // The same public keys (so everything checks out up to the gate) over another ML-KEM private key: what someone holds
  // who copied the pairing's key off one end's disk, and not that end's own key.
  const without = (me: Party): Party => ({ ...me, agree: { ...me.agree, mlkem: other.agree.mlkem } });

  // as the device: its tag on R3 is made under a root it cannot work out
  const thief = await InitiatorHandshake.start({ ...i, me: without(i.me), resume: true });
  const answered = await ResponderHandshake.accept(thief.first, { ...r, resume: true });
  let commits = 0;
  // (the reply's own tag does not open for it either: this is as far as it gets by itself)
  await assertRejects(() => thief.state.receive(answered.reply), "handshake:");
  await assertRejects(() => answered.state.finish([wire(FLIGHT_R3, new Uint8Array(32))], { onCommit: () => void commits++ }), "handshake:");
  assertEquals(commits, 0);

  // as the computer: its tag on R2 does not open for the device
  const init = await InitiatorHandshake.start({ ...i, resume: true });
  const forged = await ResponderHandshake.accept(init.first, { ...r, me: without(r.me), resume: true });
  await assertRejects(() => init.state.receive(forged.reply), "could not verify the reply");
  forged.state.abort();
});

/** Where each point sits: R1's after the routing prefix, R2's after the answering end's nonce. Then R2's gate and tag. */
const R1_POINT = 74, R2_POINT = 34, R2_GATE = 3_267, R2_TAG = 3_331;

type Ends = Awaited<ReturnType<typeof peers>>;

/** R2 with its gate made anew, by a test that holds the pairing's key, over the transcript the caller works out. */
async function regateR2({ i, r }: Ends, r1: Uint8Array, r2: Uint8Array): Promise<Uint8Array> {
  const ctx = encodeTuple("rs-ctx", u64be(6), utf8.encode("device"), i.rootFp, r.me.fp, i.me.fp, i.slot);
  const thR = await hash2(encodeTuple("rs-th", ctx, r1, r2.subarray(2, R2_GATE)));
  return concat(r2.subarray(0, R2_GATE), await gateTag(i, "m2-gate", thR), r2.subarray(R2_TAG));
}

Deno.test("a resumed exchange fails on any one byte of either point, and on another well-formed point in R1", async () => {
  const ends = await peers(), { i, r } = ends;
  for (let at = 0; at < 97; at++) {
    // R1's point: the gate turns it away; with the gate made anew over it, the computer's agreement does
    {
      const init = await InitiatorHandshake.start({ ...i, resume: true });
      const replay = new ReplayCache(), bent = flip(init.first, R1_POINT + at);
      await assertRejects(() => ResponderHandshake.accept(bent, { ...r, replay, resume: true }), "M1 gate mac");
      assertEquals(replay.size, 0);
      const retagged = await tagM1(bent, i);
      const err = await assertRejects(() => ResponderHandshake.accept(retagged, { ...r, resume: true }), "handshake: could not accept");
      assertEquals((err.cause as Error).message, "dh: not a key");
      init.state.abort();
    }
    // R2's point: the reply's gate turns it away; with the gate made anew over it, the caller's agreement does
    {
      const { init, resp } = await startPair(true);
      const bent = flip(resp.reply[0], R2_POINT + at);
      await assertRejects(() => init.state.receive([bent]), "R2 gate mac");
      const again = await startPair(true);
      const regated = await regateR2(ends, again.init.first, flip(again.resp.reply[0], R2_POINT + at));
      const err = await assertRejects(() => again.init.state.receive([regated]), "handshake: could not verify the reply");
      assertEquals((err.cause as Error).message, "dh: not a key");
      await assertRejects(() => again.init.state.receive(again.resp.reply), "unexpected reply"); // (nothing of it was kept)
      resp.state.abort();
      again.resp.state.abort();
    }
  }

  // Another point, well formed, in R1's place, and the gate made anew: the computer answers, and its R2 (its gate also
  // made anew) does not open at the caller, whose root is over its own point's agreements.
  const init = await InitiatorHandshake.start({ ...i, resume: true });
  const other = await freshP384();
  const swapped = init.first.slice();
  swapped.set(other.public, R1_POINT);
  const resp = await ResponderHandshake.accept(await tagM1(swapped, i), { ...r, resume: true });
  const regated = await regateR2(ends, init.first, resp.reply[0]);
  await assertRejects(() => init.state.receive([regated]), "handshake: could not verify the reply");
  resp.state.abort();
});

Deno.test("a resumed exchange needs each end's long-lived P-384 key as well as its ML-KEM key", async () => {
  const { i, r } = await peers();
  const [other] = await makeParties();
  // The right pairing's key and the right long-lived ML-KEM key, but another P-384 agreement key than the one the
  // other end has on record: the curve alone stands between it and a completed exchange.
  const offCurve = (me: Party): Party => ({ ...me, agree: { ...me.agree, p384: other.agree.p384 } });

  // as the device: the computer's R2 does not open for it, and no R3 it can send opens at the computer
  const thief = await InitiatorHandshake.start({ ...i, me: offCurve(i.me), resume: true });
  const answered = await ResponderHandshake.accept(thief.first, { ...r, resume: true });
  let commits = 0;
  await assertRejects(() => thief.state.receive(answered.reply), "could not verify the reply");
  await assertRejects(() => answered.state.finish([wire(FLIGHT_R3, new Uint8Array(32))], { onCommit: () => void commits++ }), "handshake:");
  assertEquals(commits, 0);
  // the best R3 it can make, worked out by hand: everything right but its agreement with the computer's fresh point
  const p = await freshP384(), kem = await freshMlKem(), kemRs = await encapMlKem(r.me.agree.public.mlkem);
  const r1 = await tagM1(wire(FLIGHT_R1, i.slot, u64be(NOW), random(32), p.public, kem.public, kemRs.ct, new Uint8Array(64)), i);
  const { state, reply: [r2] } = await ResponderHandshake.accept(r1, { ...r, resume: true });
  const ctx = encodeTuple("rs-ctx", u64be(6), utf8.encode("device"), i.rootFp, r.me.fp, i.me.fp, i.slot);
  const pub = r2.subarray(2, 3_267), tagR = r2.subarray(3_331), eR = pub.subarray(32, 129);
  const thR = await hash2(encodeTuple("rs-th", ctx, r1, pub));
  const shared = await Promise.all([
    dh(p.private, r.me.agree.public.p384),
    dh(other.agree.p384, eR),
    kemRs.s,
    decapMlKem(i.me.agree.mlkem, pub.subarray(1_697)),
    dh(p.private, eR),
    decapMlKem(kem.private, pub.subarray(129, 1_697)),
  ]);
  const root = await kdf2(i.channelKey, encodeTuple("rs-root", thR, ...shared), "io/6 resume", 64);
  await assertRejects(async () => await aead2Open(await kdf2(root, thR, "io/6 rs r2", 64), 0n, thR, tagR));
  const th2 = await hash2(encodeTuple("rs-th2", thR, tagR));
  const r3 = wire(FLIGHT_R3, await aead2Seal(await kdf2(root, th2, "io/6 rs r3", 64), 0n, th2, empty));
  await assertRejects(() => state.finish([r3], { onCommit: () => void commits++ }), "handshake:");
  assertEquals(commits, 0);
  for (const secret of [root, ...shared]) secret.fill(0);
  if ("seed" in kem.private) kem.private.seed.fill(0);

  // as the computer: its R2 does not open at the caller
  const init = await InitiatorHandshake.start({ ...i, resume: true });
  const forged = await ResponderHandshake.accept(init.first, { ...r, me: offCurve(r.me), resume: true });
  await assertRejects(() => init.state.receive(forged.reply), "could not verify the reply");
  forged.state.abort();
});

Deno.test("a first flight rejects single-bit body tampering and the wrong channel context", async () => {
  const { i, r } = await peers();
  for (const resume of [false, true]) {
    const init = await InitiatorHandshake.start({ ...i, resume });
    const replay = new ReplayCache(), o = { ...r, replay, resume: true };
    await assertRejects(() => ResponderHandshake.accept(flip(init.first, 74), o), "gate mac");
    await assertRejects(() => ResponderHandshake.accept(init.first, { ...o, rootFp: flip(r.rootFp) }), "gate mac");
    await assertRejects(() => ResponderHandshake.accept(init.first, { ...o, channelKey: flip(r.channelKey) }), "gate mac");
    await assertRejects(() => ResponderHandshake.accept(init.first, { ...o, slot: flip(r.slot) }), "gate slot");
    await assertRejects(() => ResponderHandshake.accept(init.first, { ...o, role: "visit" }), "gate mac");
    await assertRejects(() => verifyM1Gate(init.first, { ...r, role: "unknown" as Role }), "invalid role");
    assertEquals(replay.size, 0);
    init.state.abort();
  }
});

Deno.test("a reply is checked against the pairing's key before any of this end's keys is used on it", async () => {
  const methods = ["decrypt", "deriveBits", "sign", "verify"] as const;
  const subtle = crypto.subtle;
  for (const resume of [false, true]) {
    const { init, resp } = await startPair(resume);
    const forged = resp.reply.map((f, n) => n === 0 ? flip(f, 40) : f.slice()); // (a bit of what the reply carries in the open)
    const calls = { decrypt: 0, deriveBits: 0, sign: 0, verify: 0 };
    const previous = methods.map((method) => Object.getOwnPropertyDescriptor(subtle, method));
    try {
      for (const method of methods) {
        const original = subtle[method];
        Object.defineProperty(subtle, method, {
          configurable: true,
          value: (...args: unknown[]) => (calls[method]++, Reflect.apply(original, subtle, args)),
        });
      }
      await assertRejects(() => init.state.receive(forged), resume ? "R2 gate mac" : "M2 gate mac");
    } finally {
      for (const [index, method] of methods.entries()) {
        const descriptor = previous[index];
        if (descriptor) Object.defineProperty(subtle, method, descriptor);
        else Reflect.deleteProperty(subtle, method);
      }
    }
    assertEquals(calls, { decrypt: 0, deriveBits: 0, sign: 0, verify: 0 });
    resp.state.abort();
  }
});

Deno.test("a single flipped bit in any part of a reply aborts the caller", async () => {
  for (const resume of [false, true]) {
    const count = (await startPair(resume)).resp.reply.length;
    for (let n = 0; n < count; n++) {
      const { init, resp } = await startPair(resume);
      // (the last part's last bit is the boxed signature's, or the tag's: past the reply's own gate)
      await assertRejects(() => init.state.receive(resp.reply.map((f, k) => k === n ? flip(f) : f)), "handshake:");
      await assertRejects(() => init.state.receive(resp.reply), "unexpected reply");
      resp.state.abort();
    }
  }
});

Deno.test("a single flipped bit in any part of the answer aborts before commit", async () => {
  for (const resume of [false, true]) {
    const count = (await startPair(resume)).resp.state.answerFrames;
    for (let n = 0; n < count; n++) {
      const { init, resp } = await startPair(resume);
      const answer = await init.state.receive(resp.reply);
      let commits = 0;
      await assertRejects(() => resp.state.finish(answer.map((f, k) => k === n ? flip(f) : f), { onCommit: () => void commits++ }), "handshake:");
      assertEquals(commits, 0);
      await assertRejects(() => resp.state.finish(answer), "unexpected answer");
      init.state.abort();
    }
  }
});

Deno.test("a flipped bit in the last flight aborts the caller", async () => {
  for (const resume of [false, true]) {
    const { init, resp } = await startPair(resume);
    const { last, result } = await resp.state.finish(await init.state.receive(resp.reply));
    await assertRejects(() => init.state.finish(flip(last)), "handshake:");
    await assertRejects(() => init.state.finish(last), "unexpected last flight");
    close(result);
  }
});

Deno.test("RSA decapsulation rejects the wrong static key cleanly, and a reply for another caller stops at its gate", async () => {
  const { i, r } = await peers();
  const wrongR = await InitiatorHandshake.start({ ...i, peer: publicOf(i.me) });
  await assertRejects(() => ResponderHandshake.accept(wrongR.first, r), "RSA ciphertext does not open");
  wrongR.state.abort();

  const init = await InitiatorHandshake.start(i);
  const resp = await ResponderHandshake.accept(init.first, { ...r, peer: publicOf(r.me) });
  await assertRejects(() => init.state.receive(resp.reply), "M2 gate mac");
  await assertRejects(() => init.state.receive(resp.reply), "unexpected reply");
  resp.state.abort();
});

Deno.test("an expected peer sign set is bound into the transcript", async () => {
  const { i, r } = await peers();
  const init = await InitiatorHandshake.start({ ...i, peer: { ...i.peer, sign: i.me.sign.public.bytes } });
  const resp = await ResponderHandshake.accept(init.first, r);
  await assertRejects(() => init.state.receive(resp.reply), "M2 gate mac");
  resp.state.abort();
});

Deno.test("authenticated flight boxes still require valid responder and initiator signatures", async () => {
  const { i, r } = await peers();
  const wrongSigner = (me: Party, other: Party): Party => ({ ...me, sign: { ...me.sign, rsa: other.sign.rsa } });
  const first = await InitiatorHandshake.start(i);
  const forgedM2 = await ResponderHandshake.accept(first.first, { ...r, me: wrongSigner(r.me, i.me) });
  await assertRejects(() => first.state.receive(forgedM2.reply), "invalid responder signature");
  forgedM2.state.abort();

  const second = await InitiatorHandshake.start({ ...i, me: wrongSigner(i.me, r.me) });
  const resp = await ResponderHandshake.accept(second.first, r);
  const forgedM3 = await second.state.receive(resp.reply);
  let commits = 0;
  await assertRejects(() => resp.state.finish(forgedM3, { onCommit: () => void commits++ }), "invalid initiator signature");
  assertEquals(commits, 0);
  second.state.abort();
});

Deno.test("out-of-order, missing and misnumbered flights poison both states", async () => {
  const { init, resp } = await startPair();
  await assertRejects(() => init.state.finish(wire(FLIGHT_M4, new Uint8Array(33))), "unexpected last flight");
  await assertRejects(() => init.state.receive(resp.reply), "unexpected reply");
  await assertRejects(() => resp.state.finish(resp.reply), "invalid M3 frames");
  await assertRejects(() => resp.state.finish([wire(FLIGHT_M3, new Uint8Array(PART))]), "unexpected answer");

  const swapped = await startPair();
  const [a, b, ...more] = swapped.resp.reply;
  await assertRejects(() => swapped.init.state.receive([b, a, ...more]), "invalid M2 header");
  await assertRejects(() => swapped.init.state.receive(swapped.resp.reply), "unexpected reply");
  swapped.resp.state.abort();

  const short = await startPair();
  await assertRejects(() => short.init.state.receive(short.resp.reply.slice(0, -1)), "invalid M2 frames");
  short.resp.state.abort();
  const long = await startPair();
  await assertRejects(() => long.init.state.receive([...long.resp.reply, long.resp.reply[0]]), "invalid M2 frames");
  long.resp.state.abort();

  // a full exchange's flights are nothing to a resumed one, and the other way about
  const full = await startPair(), resumed = await startPair(true);
  await assertRejects(() => resumed.init.state.receive(full.resp.reply), "invalid R2 frames");
  await assertRejects(() => full.init.state.receive(resumed.resp.reply), "invalid M2 frames");
  full.resp.state.abort();
  resumed.resp.state.abort();
});

Deno.test("duplicate calls abort in-flight work and completed states are single-use", async () => {
  for (const resume of [false, true]) {
    const a = await startPair(resume);
    const first = assertRejects(() => a.init.state.receive(a.resp.reply), "aborted");
    await assertRejects(() => a.init.state.receive(a.resp.reply), "unexpected reply");
    await first;
    a.resp.state.abort();

    const b = await startPair(resume);
    const answer = await b.init.state.receive(b.resp.reply);
    const { last, result: responder } = await b.resp.state.finish(answer);
    const initiator = await b.init.state.finish(last);
    await assertRejects(() => b.init.state.finish(last), "unexpected last flight");
    await assertRejects(() => b.resp.state.finish(answer), "unexpected answer");
    assert(same(await responder.rx.open(await initiator.tx.seal(plain)), plain));
    close(initiator, responder);
  }
});

Deno.test("responder waits for commit, and a rejected commit wipes its keys without emitting the last flight", async () => {
  // The 64-byte keys held at commit: a full exchange's two roots, its answer key and the next key; a resumed one's root, answer key and next key.
  for (const [resume, held] of [[false, 4], [true, 3]] as const) {
    const { init, resp } = await startPair(resume);
    const answer = await init.state.receive(resp.reply);
    const entered = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<boolean>();
    let emitted = false;
    const finished = resp.state.finish(answer, {
      onCommit: () => {
        entered.resolve();
        return commit.promise;
      },
    }).then((value) => {
      emitted = true;
      return value;
    });
    const failed = assertRejects(() => finished, "commit failed");
    await entered.promise;
    const wiped: Uint8Array[] = [];
    const original = Object.getOwnPropertyDescriptor(Uint8Array.prototype, "fill");
    const fill = Uint8Array.prototype.fill;
    Object.defineProperty(Uint8Array.prototype, "fill", {
      configurable: true,
      value(this: Uint8Array, value: number, start?: number, end?: number) {
        if (value === 0 && start === undefined && end === undefined && this.length === 64 && this.some((b) => b !== 0)) {
          wiped.push(this);
        }
        return fill.call(this, value, start, end);
      },
    });
    try {
      assertEquals(emitted, false);
      commit.reject(new Error("storage error"));
      assert((await failed).cause instanceof Error);
    } finally {
      if (original) Object.defineProperty(Uint8Array.prototype, "fill", original);
      else Reflect.deleteProperty(Uint8Array.prototype, "fill");
    }
    assertEquals(wiped.length, held);
    assert(wiped.every((bytes) => bytes.every((b) => b === 0)));
    assertEquals(emitted, false);
    await assertRejects(() => resp.state.finish(answer), "unexpected answer");
    init.state.abort();
  }
});

Deno.test("a dropped last flight can be abandoned and the same slot reconnects with a new nonce", async () => {
  const { i, r } = await peers();
  const replay = new ReplayCache();
  const first = await InitiatorHandshake.start(i);
  const firstResp = await ResponderHandshake.accept(first.first, { ...r, replay });
  const lost = await firstResp.state.finish(await first.state.receive(firstResp.reply));
  first.state.abort();
  await assertRejects(() => first.state.finish(lost.last), "unexpected last flight");
  close(lost.result);

  const second = await InitiatorHandshake.start(i);
  const a = peekM1Header(first.first), b = peekM1Header(second.first);
  assert(a && b && same(a.slot, b.slot) && !same(a.nonce, b.nonce));
  const secondResp = await ResponderHandshake.accept(second.first, { ...r, replay });
  const received = await secondResp.state.finish(await second.state.receive(secondResp.reply));
  const confirmed = await second.state.finish(received.last);
  assert(!same(lost.result.hash, confirmed.hash));
  assert(same(received.result.hash, confirmed.hash));
  assertEquals(replay.size, 2);
  assert(same(await received.result.rx.open(await confirmed.tx.seal(plain, ad), ad), plain));
  close(received.result, confirmed);
});

Deno.test("transport serializes counters and rekeys with the next counter, resetting to zero", async () => {
  const key = random(64);
  const tx = new TransportCipher(key);
  const rx = new TransportCipher(key);
  const input = plain.slice();
  const aad = ad.slice();
  const c0 = tx.seal(input, aad);
  const c1 = tx.seal(reply);
  const rekeyed = tx.rekey();
  const next = tx.seal(empty);
  input.fill(0);
  aad.fill(0);
  const first = await c0;
  const second = await c1;
  assert(same(first, await aead2Seal(key, 0n, ad, plain)));
  assert(same(second, await aead2Seal(key, 1n, empty, reply)));
  assert(same(await rx.open(first, ad), plain));
  assert(same(await rx.open(second), reply));
  await Promise.all([rx.rekey(), rekeyed]);
  const newKey = await kdf2(key, u64be(2), "io/6 rekey", 64);
  const third = await next;
  assert(same(third, await aead2Seal(newKey, 0n, empty, empty)));
  assertEquals((await rx.open(third)).length, 0);
  key.fill(0);
  newKey.fill(0);
  tx.zero();
  rx.zero();
  await assertRejects(() => tx.seal(plain), "closed");
  await assertRejects(() => rx.rekey(), "closed");
});

Deno.test("a dropped transport frame poisons the receiver, including queued opens", async () => {
  const { init, resp } = await startPair(true);
  const { last, result: responder } = await resp.state.finish(await init.state.receive(resp.reply));
  const initiator = await init.state.finish(last);
  const lost = await initiator.tx.seal(plain);
  const after = await initiator.tx.seal(plain);
  const next = await initiator.tx.seal(plain);
  const bad = assertRejects(() => responder.rx.open(after), "does not open");
  const queued = assertRejects(() => responder.rx.open(next), "closed");
  await Promise.all([bad, queued]);
  await assertRejects(() => responder.rx.open(lost), "closed");
  await assertRejects(() => responder.rx.rekey(), "closed");
  close(initiator, responder);
});
