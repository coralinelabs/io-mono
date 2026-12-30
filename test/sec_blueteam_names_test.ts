// Blue-team hardening of the names service's rules (src/core/names5.ts), held as invariants.
//
// BLUE-16 (the red team's "CRYPTO-04"): a name's history is a chain of signed events, each of which says the origin
// it was made under and is signed over it; whoever verifies a name takes events of that one origin only. A relay
// that goes by more than one name (`--name a,b`, or `localhost` and `127.0.0.1`) answers the same names under each,
// and its rules took the origin from the request's Host.
//
// A replacement of the recovery key that the computer asks for waits seven days, and is then made an event by
// whoever next reads the name. That reading wrote the event with the reader's origin and the signature made for the
// origin it was asked under: an event that verifies under neither, at the tip of the name's history for good. Anyone
// could do it with one GET under the relay's other name.
//
// Held now: a name's history takes events of its own origin only. The waiting change is made an event only under
// that origin, and only if its signature is of that event; changes asked under another origin are refused.
import { assert, assertEquals } from "./assert.ts";
import { random } from "../src/core/bytes.ts";
import { toB64u } from "../src/core/note.ts";
import { makeParty, makeWrapping, SIZE } from "../src/core/suite.ts";
import {
  type BoundHead,
  certifyBox5,
  makeClaim,
  MemoryEventKV,
  NameService5,
  publicOf,
  RECOVERY_DELAY_MS,
  signBind,
  signRecoveryRotateByComputer,
  signReleaseByComputer,
  verifyNameHistory,
} from "../src/core/names5.ts";

const A = "https://names-a.example.test", B = "https://names-b.example.test", T0 = 1_800_000_000_000;

/** One store of names answered under two origins, and a name bound under the first. */
async function bound() {
  const wrapping = await makeWrapping();
  const [device, root, daemon] = await Promise.all([makeParty({ wrapping }), makeParty({ wrapping }), makeParty({ wrapping })]);
  const kv = new MemoryEventKV(), a = new NameService5(A, kv), b = new NameService5(B, kv);
  const claim = await makeClaim(A, "mara", device.fp, random(SIZE.secret), T0 + 3600_000);
  assert((await a.claim("mara", claim, T0)).ok);
  const recovery = toB64u(random(SIZE.slhPublic));
  const bind = await a.bind("mara", await signBind(device, { origin: A, name: "mara", n: 1, claimDigest: claim.claimDigest, box: await certifyBox5(root, publicOf(daemon)), relay: "https://relay.example.test", recovery }), T0 + 1000);
  assert(bind.ok && bind.head.state === "bound");
  const verified = async (origin: string) => {
    const head = await kv.getHead("mara");
    return head?.state === "bound" && await verifyNameHistory(origin, "mara", head, (d) => kv.getEvent("mara", d)) !== undefined;
  };
  return { kv, a, b, root, recovery, head: bind.head as BoundHead, verified };
}

Deno.test("names: a replacement of the recovery key that waited is made an event only under the origin its name's history is of", async () => {
  const w = await bound(), next = toB64u(random(SIZE.slhPublic));
  const asked = await w.a.rotateRecovery("mara", await signRecoveryRotateByComputer(w.root, { origin: A, name: "mara", n: 2, after: w.head.tipDigest, key: next }), T0 + 2000);
  assert(asked.ok && asked.head.state === "bound" && asked.head.pending);
  const later = T0 + 2000 + RECOVERY_DELAY_MS + 1;

  // Read under the relay's other name once it is due: left waiting, and the name's history is as it was.
  const other = await w.b.resolve("mara", later);
  assert(other?.head.state === "bound" && other.head.pending, "the change was made an event under another origin than its own");
  assertEquals([other.head.holds, other.head.n, other.head.tipDigest], [w.recovery, 1, w.head.tipDigest]);
  assert(await w.verified(A), "the name's history no longer verifies under its own origin");

  // Read under its own: made an event, and the history verifies with it.
  const own = await w.a.resolve("mara", later);
  assert(own?.head.state === "bound" && !own.head.pending);
  assertEquals([own.head.holds, own.head.n], [next, 2]);
  assert(await w.verified(A), "the name's history does not verify with the change made");
});

Deno.test("names: a waiting change that was signed for another origin never becomes an event of the name's history", async () => {
  const w = await bound(), next = toB64u(random(SIZE.slhPublic));
  // As kept by a relay before this was held: asked under the relay's other name, signed over that origin, and kept
  // as the next change of a history that is of the first.
  const signed = await signRecoveryRotateByComputer(w.root, { origin: B, name: "mara", n: 2, after: w.head.tipDigest, key: next });
  assert(await w.kv.casHead("mara", w.head, { ...w.head, pending: { key: signed.key, n: signed.n, after: signed.after, sig: signed.sig, at: T0 + 2000 } }));
  const later = T0 + 2000 + RECOVERY_DELAY_MS + 1;
  for (const service of [w.b, w.a]) {
    const read = await service.resolve("mara", later);
    assert(read?.head.state === "bound");
    assertEquals([read.head.holds, read.head.n, read.head.tipDigest], [w.recovery, 1, w.head.tipDigest], service.origin);
    assert(await w.verified(A), `${service.origin}: the name's history no longer verifies`);
  }
  // (under its own origin it is dropped: it can never be made an event of this history)
  const kept = await w.kv.getHead("mara");
  assert(kept?.state === "bound" && !kept.pending, "a change that can never be made was kept waiting");
});

Deno.test("names: a change to a name asked under another origin than its history's is refused, whoever signed it", async () => {
  const w = await bound(), next = toB64u(random(SIZE.slhPublic));
  const rotation = await w.b.rotateRecovery("mara", await signRecoveryRotateByComputer(w.root, { origin: B, name: "mara", n: 2, after: w.head.tipDigest, key: next }), T0 + 2000);
  assertEquals(rotation, { ok: false, status: 409, error: "name is kept under another origin" });
  const release = await w.b.release("mara", await signReleaseByComputer(w.root, { origin: B, name: "mara", n: 2, after: w.head.tipDigest }), T0 + 3000);
  assertEquals(release, { ok: false, status: 409, error: "name is kept under another origin" });
  assertEquals(JSON.stringify(await w.kv.getHead("mara")), JSON.stringify(w.head), "the name was changed");
  assert(await w.verified(A));
  // The same, asked under the name's own origin, is taken.
  const own = await w.a.rotateRecovery("mara", await signRecoveryRotateByComputer(w.root, { origin: A, name: "mara", n: 2, after: w.head.tipDigest, key: next }), T0 + 4000);
  assert(own.ok && own.head.state === "bound" && own.head.pending?.key === next);
});
