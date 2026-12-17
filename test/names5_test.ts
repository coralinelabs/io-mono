import { assert, assertEquals } from "./assert.ts";
import {
  type BoundHead,
  certifyBox5,
  type EventKV,
  makeClaim,
  MemoryEventKV,
  NAME_POST_MAX,
  NameService5,
  newRecovery5,
  OFFERS_MAX,
  publicOf,
  RECOVERY_DELAY_MS,
  recoveryKeypair5,
  RELEASED_HOLD_MS,
  signBind,
  signRebind,
  signRecover,
  signRecoveryRotateByComputer,
  signReleaseByComputer,
  signUnclaim,
  verifyNameHistory,
} from "../src/core/names5.ts";
import { toB64u } from "../src/core/note.ts";
import { makeParty, makeWrapping, random, SIZE } from "../src/core/suite.ts";

const ORIGIN = "https://names.example.test";
const enc = new TextEncoder();

Deno.test("names5: claim, unclaim anti-replay, bind by the claiming device, rebind, SLH-DSA recover, delayed rotation, release, and split KV sizes", async () => {
  const wrapping = await makeWrapping();
  const [device, other, root1, daemon1, daemon1b, root2, daemon2] = await Promise.all([
    makeParty({ wrapping }),
    makeParty({ wrapping }),
    makeParty({ wrapping }),
    makeParty({ wrapping }),
    makeParty({ wrapping }),
    makeParty({ wrapping }),
    makeParty({ wrapping }),
  ]);

  const kv = new MemoryEventKV();
  const svc = new NameService5(ORIGIN, kv, { reserved: new Set(["admin", "relay"]) });
  const t0 = 1_800_000_000_000;

  // A reserved name is not claimed anew (409, SPEC §9).
  const badRes = await svc.claim("admin", await makeClaim(ORIGIN, "admin", device.fp, random(SIZE.secret), t0 + 3600_000), t0);
  assertEquals([badRes.ok, badRes.ok ? 0 : badRes.status], [false, 409]);

  // Claim + unclaim (by the claiming device's key, and no other) blocks replay of the cancelled claim.
  const c0 = await makeClaim(ORIGIN, "mara", device.fp, random(SIZE.secret), t0 + 3600_000);
  assert((await svc.claim("mara", c0, t0)).ok);
  assertEquals((await svc.unclaim("mara", await signUnclaim(other, ORIGIN, "mara", c0.claimDigest, c0.until), t0 + 500)).ok, false);
  assertEquals((await svc.unclaim("mara", { ...await signUnclaim(other, ORIGIN, "mara", c0.claimDigest, c0.until), device: publicOf(device) }, t0 + 500)).ok, false);
  assert((await svc.unclaim("mara", await signUnclaim(device, ORIGIN, "mara", c0.claimDigest, c0.until), t0 + 1000)).ok);
  const replay = await svc.claim("mara", c0, t0 + 2000);
  assertEquals(replay.ok, false);

  // Fresh claim, bound by the claiming device's signature (another key's, under the device's fingerprint, is refused).
  const c1 = await makeClaim(ORIGIN, "mara", device.fp, random(SIZE.secret), t0 + 7200_000);
  assert((await svc.claim("mara", c1, t0 + 3000)).ok);

  // Recovery code (256-bit Crockford -> SLH-DSA-SHAKE-256s, 64B pub).
  const rec1 = await newRecovery5(ORIGIN, "mara");
  const box1 = await certifyBox5(root1, publicOf(daemon1));
  const bindAt = { origin: ORIGIN, name: "mara", n: 1, claimDigest: c1.claimDigest, box: box1, relay: "https://relay.example.test", recovery: rec1.pub };
  const forged = await signBind(other, bindAt);
  assertEquals((await svc.bind("mara", { ...forged, deviceFp: toB64u(device.fp) }, t0 + 4000)).ok, false);
  assertEquals((await svc.bind("mara", { ...forged, deviceFp: toB64u(device.fp), device: publicOf(device) }, t0 + 4000)).ok, false);
  const bindEv = await signBind(device, bindAt);
  const bindBytes = enc.encode(JSON.stringify(bindEv)).length;
  assert(bindBytes < NAME_POST_MAX, `bind payload ${bindBytes} exceeds 64 KiB`);
  const bound = await svc.bind("mara", bindEv, t0 + 5000);
  assert(bound.ok && bound.head.state === "bound");

  // Rebind changes daemon key + relay, cannot change root key.
  const box1b = await certifyBox5(root1, publicOf(daemon1b));
  const rebindEv = await signRebind(root1, {
    origin: ORIGIN,
    name: "mara",
    n: 2,
    after: bound.head.sinceDigest,
    box: box1b,
    relay: "https://relay2.example.test",
  });
  const rebound = await svc.rebind("mara", rebindEv, t0 + 6000);
  assert(rebound.ok && rebound.head.state === "bound");
  const box2 = await certifyBox5(root2, publicOf(daemon2));
  const badRebind = await signRebind(root2, { origin: ORIGIN, name: "mara", n: 3, after: bound.head.sinceDigest, box: box2, relay: "https://evil.example.test" });
  assertEquals((await svc.rebind("mara", badRebind, t0 + 7000)).ok, false);

  // Computer-initiated recovery rotation waits 7 days.
  const rec2 = await newRecovery5(ORIGIN, "mara");
  const pendEv = await signRecoveryRotateByComputer(root1, { origin: ORIGIN, name: "mara", n: 3, after: rebound.head.tipDigest, key: rec2.pub });
  const pend = await svc.rotateRecovery("mara", pendEv, t0 + 8000);
  assert(pend.ok && pend.head.state === "bound" && pend.head.holds === rec1.pub && pend.head.pending?.key === rec2.pub);

  // Before 7 days elapse, original SLH-DSA recovery key still holds and preempts computer's pending rotation!
  const kp1 = await recoveryKeypair5(rec1.code, ORIGIN, "mara");
  try {
    const recEv = await signRecover(kp1.secretKey, {
      origin: ORIGIN,
      name: "mara",
      n: 3,
      after: rebound.head.tipDigest,
      box: box2,
      relay: "https://relay3.example.test",
    });
    const recBytes = enc.encode(JSON.stringify(recEv)).length;
    assert(recBytes <= NAME_POST_MAX, `recover payload ${recBytes} exceeds 64 KiB`);
    const recovered = await svc.recover("mara", recEv, t0 + 9000);
    assert(recovered.ok && recovered.head.state === "bound" && recovered.head.boxFp === toB64u(root2.fp) && recovered.head.pending === undefined);

    // Full independent history verification succeeds with the pinned device key + first recovery key.
    const verified = await verifyNameHistory(ORIGIN, "mara", recovered.head as BoundHead, (d) => kv.getEvent("mara", d), {
      devicePub: publicOf(device),
      firstRecovery: rec1.pub,
    });
    assert(verified && verified.relay === "https://relay3.example.test" && verified.holds === rec1.pub);

    // Another pinned device key, wrong pinned recovery key or spoofed head.n rejected.
    assertEquals(await verifyNameHistory(ORIGIN, "mara", recovered.head as BoundHead, (d) => kv.getEvent("mara", d), { devicePub: publicOf(other) }), undefined);
    assertEquals(
      await verifyNameHistory(ORIGIN, "mara", recovered.head as BoundHead, (d) => kv.getEvent("mara", d), { firstRecovery: rec2.pub }),
      undefined,
    );
    assertEquals(
      await verifyNameHistory(ORIGIN, "mara", { ...(recovered.head as BoundHead), n: 999 }, (d) => kv.getEvent("mara", d)),
      undefined,
    );

    // Computer rotation matures after RECOVERY_DELAY_MS.
    const pend2 = await signRecoveryRotateByComputer(root2, { origin: ORIGIN, name: "mara", n: 4, after: recovered.head.tipDigest, key: rec2.pub });
    assert((await svc.rotateRecovery("mara", pend2, t0 + 10_000)).ok);
    const matured = await svc.resolve("mara", t0 + 10_000 + RECOVERY_DELAY_MS);
    assert(matured && matured.head.state === "bound" && matured.head.holds === rec2.pub);

    const verified2 = await verifyNameHistory(ORIGIN, "mara", matured.head as BoundHead, (d) => kv.getEvent("mara", d));
    assert(verified2 && verified2.holds === rec2.pub);

    // Computer release enters 30-day hold keeping `kept` so recovery key can still rescue.
    const relEv = await signReleaseByComputer(root2, { origin: ORIGIN, name: "mara", n: 5, after: matured.head.tipDigest });
    const rel = await svc.release("mara", relEv, t0 + 20_000 + RECOVERY_DELAY_MS);
    assert(rel.ok && rel.head.state === "released" && rel.head.kept?.holds === rec2.pub);
    assertEquals(await svc.resolve("mara", t0 + 20_000 + RECOVERY_DELAY_MS + RELEASED_HOLD_MS), undefined);
  } finally {
    kp1.secretKey.fill(0);
  }

  // Verify split KV record sizes stay well below 128 KiB KV cap (head tiny, each event <= 64 KiB).
  const st = kv.stats("mara");
  assert(st.headBytes < 8192, `head unexpectedly large: ${st.headBytes}`);
  assert(st.maxEventBytes <= NAME_POST_MAX, `event unexpectedly large: ${st.maxEventBytes}`);
  assert(st.eventCount === 5, `expected 5 events, got ${st.eventCount}`);
});

Deno.test("names5: a rebind drops a replacement of the recovery key that the computer asked for, which then never comes into force; asked again after it, it holds a week later as the change after the rebind", async () => {
  const wrapping = await makeWrapping();
  const [device, root, daemon, daemonB] = await Promise.all([makeParty({ wrapping }), makeParty({ wrapping }), makeParty({ wrapping }), makeParty({ wrapping })]);
  const kv = new MemoryEventKV(), svc = new NameService5(ORIGIN, kv), t0 = 1_800_000_000_000, load = (d: string) => kv.getEvent("mara", d);
  const claim = await makeClaim(ORIGIN, "mara", device.fp, random(SIZE.secret), t0 + 3600_000);
  assert((await svc.claim("mara", claim, t0)).ok);
  const [rec1, rec2] = await Promise.all([newRecovery5(ORIGIN, "mara"), newRecovery5(ORIGIN, "mara")]);
  const bound = await svc.bind("mara", await signBind(device, { origin: ORIGIN, name: "mara", n: 1, claimDigest: claim.claimDigest, box: await certifyBox5(root, publicOf(daemon)), relay: "https://relay.example.test", recovery: rec1.pub }), t0 + 1000);
  assert(bound.ok && bound.head.state === "bound");
  const asked = await svc.rotateRecovery("mara", await signRecoveryRotateByComputer(root, { origin: ORIGIN, name: "mara", n: 2, after: bound.head.tipDigest, key: rec2.pub }), t0 + 2000);
  assert(asked.ok && asked.head.state === "bound" && asked.head.pending?.n === 2);
  const rebound = await svc.rebind("mara", await signRebind(root, { origin: ORIGIN, name: "mara", n: 2, after: bound.head.sinceDigest, box: await certifyBox5(root, publicOf(daemonB)), relay: "https://relay2.example.test" }), t0 + 3000);
  assert(rebound.ok && rebound.head.state === "bound");
  assertEquals(rebound.head.pending, undefined, "the rebind dropped what the computer asked for");
  // a week on, the key that held still holds, and the record has no second change with the rebind's count
  const later = await svc.resolve("mara", t0 + 2000 + RECOVERY_DELAY_MS + 1);
  assert(later && later.head.state === "bound");
  assertEquals([later.head.holds, later.head.chainDigests.length, later.head.n, later.head.pending], [rec1.pub, 0, 2, undefined]);
  assert(await verifyNameHistory(ORIGIN, "mara", later.head, load));
  // asked again after the rebind: it is the change after it, and holds a week later
  const again = await svc.rotateRecovery("mara", await signRecoveryRotateByComputer(root, { origin: ORIGIN, name: "mara", n: 3, after: later.head.tipDigest, key: rec2.pub }), t0 + 2000 + RECOVERY_DELAY_MS + 2);
  assert(again.ok);
  const held = await svc.resolve("mara", t0 + 2000 + 2 * RECOVERY_DELAY_MS + 2);
  assert(held && held.head.state === "bound");
  assertEquals([held.head.holds, held.head.chainDigests.length, held.head.n, (await load(held.head.tipDigest))?.n], [rec2.pub, 1, 3, 3]);
  assert(await verifyNameHistory(ORIGIN, "mara", held.head, load));
});

Deno.test("names5: answers sent to a claim at the same moment each take a place of their own: every one is listed, and each is served whole under its own digest", async () => {
  const device = await makeParty({ wrapping: await makeWrapping() }), knock = random(SIZE.secret), t0 = 1_800_000_000_000;
  const kv = new MemoryEventKV();
  // (every answer reads the head before any of them writes it: all but one find it changed, and try again)
  let reading = 0, open!: () => void;
  const allRead = new Promise<void>((res) => open = res);
  const slow: EventKV = {
    getHead: async (name) => {
      const head = await kv.getHead(name);
      if (head?.state === "claimed" && reading < OFFERS_MAX) {
        if (++reading === OFFERS_MAX) open();
        await allRead;
      }
      return head;
    },
    casHead: (name, expected, next) => kv.casHead(name, expected, next),
    getEvent: (name, digest) => kv.getEvent(name, digest),
    putEvent: (name, digest, event) => kv.putEvent(name, digest, event),
    getOffer: (name, slot) => kv.getOffer(name, slot),
    putOffer: (name, slot, offer) => kv.putOffer(name, slot, offer),
  };
  const svc = new NameService5(ORIGIN, slow), claim = await makeClaim(ORIGIN, "mara", device.fp, knock, t0 + 3600_000);
  assert((await svc.claim("mara", claim, t0)).ok);
  const letters = Array.from({ length: OFFERS_MAX }, (_, i) => toB64u(random(1000 + i)));
  const left = await Promise.all(letters.map((sealed) => svc.offer("mara", { claimDigest: claim.claimDigest, knock: toB64u(knock), sealed }, t0 + 1)));
  assertEquals(reading, OFFERS_MAX, "all of them read the head before any wrote it");
  assert(left.every((x) => x.ok), JSON.stringify(left.map((x) => !x.ok && x.error)));
  const head = await kv.getHead("mara"), digests = left.map((x) => x.ok ? x.digest! : "");
  assert(head?.state === "claimed");
  assertEquals([...head.offers!].sort(), [...digests].sort());
  for (let i = 0; i < letters.length; i++) assertEquals((await svc.readOffer("mara", digests[i], t0 + 2))?.sealed, letters[i], `answer ${i}`);
});

Deno.test("names5: a body larger than 64 KiB as its JSON is no request the service takes, whichever change it asks for: 400, as the relay answers one it does not read", async () => {
  const svc = new NameService5(ORIGIN, new MemoryEventKV()), big = { pad: "x".repeat(NAME_POST_MAX) };
  for (const op of ["claim", "offer", "unclaim", "bind", "rebind", "recover", "rotateRecovery", "release"] as const) {
    const r = await svc[op]("mara", big, 1_800_000_000_000);
    assertEquals([r.ok, r.ok || r.status], [false, 400], op);
  }
});
