import { assert, assertEquals, assertRejects } from "./assert.ts";
import {
  encodeTuple,
  hash2,
  kdf2,
  makeParty,
  makeWrapping,
  natives,
  random,
  same,
  sign,
  slhKeygen,
  slhSign,
  slhVerify,
  unwrap,
  verify,
  wrap,
} from "../src/core/suite.ts";

const flip = (b: Uint8Array, i: number): Uint8Array => {
  const c = b.slice();
  c[i] ^= 0x01;
  return c;
};

Deno.test("suite hardening: verify() snapshots msg and agreeHash at entry (no TOCTOU)", async () => {
  const party = await makeParty({ wrapping: await makeWrapping() });
  const agreeHash = await hash2(party.agree.public.bytes);
  const msgA = encodeTuple("toctou", random(32), random(16));
  const msgB = encodeTuple("toctou", random(32), random(16));

  // sigB is over msgB; buf starts as msgA and is mutated synchronously to msgB before awaiting verify().
  const sigB = await sign(party, "channel", msgB);
  const buf = msgA.slice();
  const p = verify(party.sign.public.bytes, agreeHash, "channel", buf, sigB);
  buf.set(msgB);
  assertEquals(await p, false, "verify must not observe post-call mutation of msg");

  // Inverse: sigA over msgA; bufA mutated to msgB after entry; must still return true.
  const sigA = await sign(party, "channel", msgA);
  const bufA = msgA.slice();
  const ahCopy = agreeHash.slice();
  const q = verify(party.sign.public.bytes, ahCopy, "channel", bufA, sigA);
  bufA.set(msgB);
  ahCopy.fill(0);
  assertEquals(await q, true, "verify must verify the exact msg and agreeHash captured at entry");
});

Deno.test("suite hardening: wrap/unwrap bind context AAD and reject swaps and tampering", async () => {
  const key = await makeWrapping();
  const plain = encodeTuple("aad", random(48));
  const aad1 = encodeTuple("aad1", random(16));
  const aad2 = encodeTuple("aad2", random(16));

  const ct = await wrap(key, plain, aad1);
  assert(!same(ct, plain), "ciphertext must not equal plaintext");
  assert(same(await unwrap(key, ct, aad1), plain), "matching AAD opens");

  await assertRejects(() => unwrap(key, ct, aad2), "does not open");
  await assertRejects(() => unwrap(key, ct, new Uint8Array(0)), "does not open");

  const ct2 = await wrap(key, plain, aad2);
  await assertRejects(() => unwrap(key, ct2, aad1), "does not open");

  // Flip 1 bit in nonce (0), ciphertext (middle), and GCM tag (last byte).
  for (const i of [0, (ct.length / 2) | 0, ct.length - 1]) {
    await assertRejects(() => unwrap(key, flip(ct, i), aad1), "does not open");
  }
});

Deno.test("suite hardening: mac2/hash2/kdf2 run zero asymmetric generateKey operations on cold import", async () => {
  type GenKey = SubtleCrypto["generateKey"];
  const subtle = crypto.subtle as unknown as { generateKey: GenKey };
  const orig = subtle.generateKey;
  let calls = 0;
  try {
    subtle.generateKey = ((...args: unknown[]): unknown => {
      calls += 1;
      return Reflect.apply(orig, crypto.subtle, args);
    }) as unknown as GenKey;

    const fresh = (await import(`../src/core/suite.ts?fresh=${crypto.randomUUID()}`)) as typeof import("../src/core/suite.ts");
    const tag = await fresh.mac2(random(64), random(64));
    const h = await fresh.hash2(random(64));
    const k = await fresh.kdf2(random(32), random(32), "fresh-kdf", 64);
    assertEquals(tag.length, 64);
    assertEquals(h.length, 64);
    assertEquals(k.length, 64);
    assertEquals(calls, 0, "cold mac2/hash2/kdf2 must trigger zero crypto.subtle.generateKey calls");
  } finally {
    subtle.generateKey = orig;
  }
});

Deno.test("suite hardening: natives().classic covers RSA-PSS/OAEP and kdf2 multi-block is deterministic and non-mutating", async () => {
  const n = await natives();
  assert(n.classic, "Deno must report classic WebCrypto support (incl. RSA-4096 PSS/OAEP)");

  const key = random(32), input = random(48);
  const keyCopy = key.slice(), inputCopy = input.slice();
  const out1 = await kdf2(key, input, "multi-block", 200);
  const out2 = await kdf2(key, input, "multi-block", 200);
  assertEquals(out1.length, 200);
  assert(same(out1, out2));
  assert(same(key, keyCopy), "kdf2 must not mutate caller key");
  assert(same(input, inputCopy), "kdf2 must not mutate caller input");
  assert(!same(out1, await kdf2(key, input, "other-label", 200)));
});

Deno.test("suite hardening: SLH-DSA-SHAKE-256s sign/verify roundtrip and tamper rejection", async () => {
  const seed = await kdf2(random(32), random(32), "slh-shake-256s-seed", 96);
  const { publicKey, secretKey } = slhKeygen(seed);
  try {
    assertEquals(publicKey.length, 64);
    assertEquals(secretKey.length, 128);
    const msg = encodeTuple("slh-dsa", random(32), random(16));
    const sig = await slhSign(secretKey, "name-recover", msg);
    assertEquals(sig.length, 29792);

    assert(await slhVerify(publicKey, "name-recover", msg, sig));
    assertEquals(await slhVerify(publicKey, "wrong-domain", msg, sig), false);
    assertEquals(await slhVerify(publicKey, "name-recover", flip(msg, 0), sig), false);
    assertEquals(await slhVerify(publicKey, "name-recover", msg, flip(sig, 1024)), false);
    assertEquals(await slhVerify(publicKey, "name-recover", msg, sig.subarray(0, sig.length - 1)), false);
  } finally {
    secretKey.fill(0);
  }
});
