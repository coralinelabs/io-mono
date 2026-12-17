// Revision 5's primitives (src/core/suite.ts, SPEC §2): the vectors file on both paths, the four constructions
// against the primitives called directly, the runtime's lattice algorithms against the library's, every edge rule,
// and the round trips.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { sha3_512 } from "@noble/hashes/sha3.js";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { b64, concat, unb64, utf8 } from "../src/core/bytes.ts";
import * as S from "../src/core/suite.ts";
import { checkVectors, innerBroken, type Vectors } from "./suite_vectors.ts";

const LIBRARY = { sha3: false, hmacSha3: false, chacha: false, mlkem: false, mldsa: false };
const NATIVE = { sha3: true, hmacSha3: true, chacha: true, mlkem: true, mldsa: true };
const PATHS = [["native", NATIVE], ["library", LIBRARY]] as const;
const vectors = JSON.parse(await Deno.readTextFile(new URL("./vectors/suite.json", import.meta.url))) as Vectors;
// (the runtime's lattice algorithms and formats are not in TypeScript's types yet)
// deno-lint-ignore no-explicit-any
const W = crypto.subtle as any;
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const N = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
const big = (b: Uint8Array) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
const flip = (b: Uint8Array, at: number, bit = 1) => {
  const c = new Uint8Array(b);
  c[at < 0 ? c.length + at : at] ^= bit;
  return c;
};

async function onPath<T>(paths: Partial<typeof NATIVE>, f: () => Promise<T>): Promise<T> {
  S.usePaths(paths);
  try {
    return await f();
  } finally {
    S.usePaths({});
  }
}

Deno.test("suite: Deno has every part natively", async () => {
  assertEquals(await S.natives(), { ...NATIVE, classic: true });
});

for (const [name, paths] of PATHS) {
  Deno.test(`suite: the vectors file holds on the ${name} path`, async () => {
    assertEquals(await onPath(paths, () => checkVectors(vectors)), []);
  });

  Deno.test(`suite: the four constructions against the primitives themselves, ${name}`, async () => {
    await onPath(paths, async () => {
      for (const len of [0, 1, 63, 64, 65, 72, 1000]) {
        const x = rand(len);
        assertEquals(b64(await S.hash2(x)), b64(concat(sha512(x).subarray(0, 32), sha3_512(x).subarray(0, 32))), `hash2 ${len}`);
        const key = rand(64);
        assertEquals(
          b64(await S.mac2(key, x)),
          b64(concat(hmac(sha512, key.subarray(0, 32), x).subarray(0, 32), hmac(sha3_512, key.subarray(32), x).subarray(0, 32))),
          `mac2 ${len}`,
        );
        for (const n of [1, 32, 64, 65, 128, 200]) {
          const label = "io/5 mix", info = utf8.encode(label);
          const a = hkdf(sha512, x, key, info, n), b = hkdf(sha3_512, x, key, info, n);
          assertEquals(b64(await S.kdf2(key, x, label, n)), b64(a.map((v, i) => v ^ b[i])), `kdf2 ${len} ${n}`);
        }
        const ad = rand(len % 17), count = BigInt(len) * 1000003n;
        const iv = concat(new Uint8Array(4), unb64(b64(S.nonce(count))).subarray(4));
        const inner = chacha20poly1305(key.subarray(0, 32), iv, ad).encrypt(x);
        const box = gcm(key.subarray(32), iv, ad).encrypt(inner);
        assertEquals(b64(await S.aead2Seal(key, count, ad, x)), b64(box), `aead2 ${len}`);
        assertEquals(b64(await S.aead2Open(key, count, ad, box)), b64(x));
      }
      // an empty key of kdf2 is HKDF's salt left out (HashLen zeros), which is what an empty HMAC key is
      const x = rand(20);
      const a = hkdf(sha512, x, undefined, utf8.encode("l"), 40), b = hkdf(sha3_512, x, undefined, utf8.encode("l"), 40);
      assertEquals(b64(await S.kdf2(new Uint8Array(0), x, "l", 40)), b64(a.map((v, i) => v ^ b[i])));
    });
  });

  Deno.test(`suite: a party made, signing, agreeing and encapsulating, ${name}`, async () => {
    await onPath(paths, async () => {
      const wrapping = await S.makeWrapping();
      const me = await S.makeParty({ wrapping }), you = await S.makeParty({ wrapping });
      assertEquals([me.sign.public.bytes.length, me.agree.public.bytes.length, me.fp.length, me.id.length], [3201, 2177, 64, 32]);
      assertEquals("native" in me.sign.mldsa, name === "native");
      assertEquals("wrapped" in me.agree.mlkem, name === "library");
      for (const k of [me.sign.rsa, me.sign.p384, me.agree.rsa, me.agree.p384]) assert(!k.extractable);
      const sig = await S.sign(me, "channel", you.fp);
      assertEquals(sig.length, 5235);
      const mh = await S.hash2(me.agree.public.bytes);
      assert(await S.verify(me.sign.public.bytes, mh, "channel", you.fp, sig));
      assert(!await S.verify(you.sign.public.bytes, await S.hash2(you.agree.public.bytes), "channel", you.fp, sig));
      assert(S.same(await S.dh(me.agree.p384, you.agree.public.p384), await S.dh(you.agree.p384, me.agree.public.p384)));
      const e = await S.freshP384();
      assertEquals(e.public.length, 97);
      assert(S.same(await S.dh(e.private, me.agree.public.p384), await S.dh(me.agree.p384, e.public)));
      const r = await S.encapRsa(me.agree.public.rsa);
      assertEquals([r.ct.length, r.s.length], [512, 32]);
      assert(S.same(await S.decapRsa(me.agree.rsa, r.ct), r.s));
      const l = await S.encapMlKem(me.agree.public.mlkem);
      assertEquals([l.ct.length, l.s.length], [1568, 32]);
      assert(S.same(await S.decapMlKem(me.agree.mlkem, l.ct), l.s));
      const f = await S.freshMlKem();
      assertEquals("seed" in f.private, name === "library");
      const fl = await S.encapMlKem(f.public);
      assert(S.same(await S.decapMlKem(f.private, fl.ct), fl.s));
      // implicit rejection: a changed ciphertext gives another secret, not an error
      assert(!S.same(await S.decapMlKem(f.private, flip(fl.ct, 9)), fl.s));
      // the whole party is what a browser keeps: structured-cloneable as it is
      const copy = structuredClone(me);
      assert(await S.verify(copy.sign.public.bytes, mh, "x", new Uint8Array(0), await S.sign(copy, "x", new Uint8Array(0))));
    });
  });
}

Deno.test("suite: the computer's party is written once and loaded, on either path", async () => {
  const { party, stored } = await S.makeStoredParty();
  assertEquals(Object.keys(stored).join(), "v,sign,agree");
  for (const k of [party.sign.rsa, party.sign.p384, party.agree.rsa, party.agree.p384]) assert(!k.extractable);
  assert("native" in party.sign.mldsa && !party.sign.mldsa.native.extractable);
  const again = await S.loadParty(structuredClone(stored));
  assert(S.same(again.fp, party.fp));
  // the same file on the library path: the same party, and its signatures hold on the native one
  const lib = await onPath(LIBRARY, async () => {
    const p = await S.loadParty(stored, { wrapping: await S.makeWrapping() });
    return { p, sig: await S.sign(p, "d", utf8.encode("m")) };
  });
  assert(S.same(lib.p.fp, party.fp));
  assert(await S.verify(party.sign.public.bytes, await S.hash2(party.agree.public.bytes), "d", utf8.encode("m"), lib.sig));
  await assertRejects(() => onPath(LIBRARY, () => S.loadParty(stored)), "no wrapping key");
  await assertRejects(() => onPath(LIBRARY, () => S.makeParty()), "no wrapping key");
  // the PKCS#8 of a lattice key is the seed behind the head Deno itself writes
  const d = await W.generateKey({ name: "ML-DSA-87" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const k = await W.generateKey({ name: "ML-KEM-1024" }, true, ["encapsulateBits", "decapsulateBits"]) as CryptoKeyPair;
  const dp8 = new Uint8Array(await W.exportKey("pkcs8", d.privateKey)), kp8 = new Uint8Array(await W.exportKey("pkcs8", k.privateKey));
  assertEquals(b64(dp8.subarray(0, 22)), b64(unb64(stored.sign.mldsa).subarray(0, 22)));
  assertEquals(b64(kp8.subarray(0, 22)), b64(unb64(stored.agree.mlkem).subarray(0, 22)));
  // a file put together from two parties is refused when it is loaded
  const other = (await S.makeStoredParty()).stored;
  for (const [set, key] of [["sign", "rsa"], ["sign", "p384"], ["sign", "mldsa"], ["agree", "rsa"], ["agree", "p384"], ["agree", "mlkem"]] as const) {
    const mixed = structuredClone(stored) as unknown as Record<string, Record<string, string>>;
    mixed[set][key] = (other as unknown as Record<string, Record<string, string>>)[set][key];
    await assertRejects(() => S.loadParty(mixed as unknown as S.StoredParty), "does not");
  }
});

Deno.test("suite: the runtime's ML-KEM-1024 and the library's work with each other", async () => {
  for (let i = 0; i < 5; i++) {
    const nat = await S.freshMlKem(), lib = await onPath(LIBRARY, () => S.freshMlKem());
    assert("native" in nat.private && "seed" in lib.private);
    const toNat = ml_kem1024.encapsulate(nat.public);
    assert(S.same(await S.decapMlKem(nat.private, toNat.cipherText), toNat.sharedSecret));
    const toLib = await S.encapMlKem(lib.public);
    assert(S.same(ml_kem1024.decapsulate(toLib.ct, ml_kem1024.keygen((lib.private as { seed: Uint8Array }).seed).secretKey), toLib.s));
    // and one seed makes the same key on both
    const seed = rand(64), key = await W.importKey("raw-seed", seed, { name: "ML-KEM-1024" }, false, ["decapsulateBits"]);
    const e = ml_kem1024.encapsulate(ml_kem1024.keygen(seed).publicKey);
    assert(S.same(await S.decapMlKem({ native: key }, e.cipherText), e.sharedSecret));
    assert(S.same(await S.decapMlKem({ seed }, e.cipherText), e.sharedSecret));
  }
});

Deno.test("suite: the runtime's ML-DSA-87 and the library's verify each other", async () => {
  const wrapping = await S.makeWrapping();
  const nat = await S.makeParty(), lib = await onPath(LIBRARY, () => S.makeParty({ wrapping }));
  const m = rand(100);
  const fromNat = await S.sign(nat, "d", m), fromLib = await onPath(LIBRARY, () => S.sign(lib, "d", m));
  const nh = await S.hash2(nat.agree.public.bytes), lh = await S.hash2(lib.agree.public.bytes);
  // each signature verified on the other path, and its ML-DSA part by the other implementation directly
  assert(await onPath(LIBRARY, () => S.verify(nat.sign.public.bytes, nh, "d", m, fromNat)));
  assert(await S.verify(lib.sign.public.bytes, lh, "d", m, fromLib));
  assert(ml_dsa87.verify(fromNat.subarray(608), await S.signedBytes("d", nat.fp, m), nat.sign.public.mldsa));
  const pub = await W.importKey("raw-public", lib.sign.public.mldsa, { name: "ML-DSA-87" }, true, ["verify"]);
  assert(await W.verify({ name: "ML-DSA-87" }, pub, fromLib.subarray(608), await S.signedBytes("d", lib.fp, m)));
});

Deno.test("suite: a signature's edges", async () => {
  const me = await S.makeParty(), other = await S.makeParty(), mh = await S.hash2(me.agree.public.bytes), m = utf8.encode("text");
  // ECDSA's s is at most half the order, every time (WebCrypto gives either half)
  for (let i = 0; i < 24; i++) {
    const sig = await S.sign(me, "d", m);
    assert(big(sig.subarray(560, 608)) <= N >> 1n);
  }
  const good = await S.sign(me, "d", m);
  assert(await S.verify(me.sign.public.bytes, mh, "d", m, good));
  // the other spelling of the same ECDSA signature verifies under WebCrypto, and is refused here
  const high = new Uint8Array(good), sHigh = N - big(good.subarray(560, 608));
  for (let i = 0; i < 48; i++) high[607 - i] = Number((sHigh >> BigInt(8 * i)) & 0xffn);
  const ec = await W.importKey("raw", me.sign.public.p384, { name: "ECDSA", namedCurve: "P-384" }, true, ["verify"]);
  assert(await W.verify({ name: "ECDSA", hash: "SHA-384" }, ec, high.subarray(512, 608), await S.signedBytes("d", me.fp, m)));
  assert(!await S.verify(me.sign.public.bytes, mh, "d", m, high));
  // one part from another key over the same M', each in turn
  const mm = await S.signedBytes("d", me.fp, m);
  const parts = [
    new Uint8Array(await W.sign({ name: "RSA-PSS", saltLength: 64 }, other.sign.rsa, mm)),
    new Uint8Array(await W.sign({ name: "ECDSA", hash: "SHA-384" }, other.sign.p384, mm)),
    new Uint8Array(await W.sign({ name: "ML-DSA-87" }, (other.sign.mldsa as { native: CryptoKey }).native, mm)),
  ];
  for (const [at, part] of [[0, parts[0]], [512, parts[1]], [608, parts[2]]] as const) {
    const mixed = new Uint8Array(good);
    mixed.set(part, at);
    assert(!await S.verify(me.sign.public.bytes, mh, "d", m, mixed), `part at ${at}`);
  }
  // nothing that is not a signature throws
  for (const junk of [new Uint8Array(0), new Uint8Array(5235), good.subarray(1)]) assert(!await S.verify(me.sign.public.bytes, mh, "d", m, junk));
  assert(!await S.verify(new Uint8Array(3201), mh, "d", m, good));
  assert(!await S.verify(me.sign.public.bytes, mh, "d\0x", m, good));
  await assertRejects(() => S.signedBytes("", me.fp, m), "domain");
  await assertRejects(() => S.signedBytes("d", me.fp.subarray(1), m), "fingerprint");
});

Deno.test("suite: the edges of keys, agreement and encapsulation", async () => {
  const me = await S.makeParty();
  const mod = me.agree.public.rsa, point = me.agree.public.p384, kem = me.agree.public.mlkem;
  assert(S.isRsaModulus(mod) && !S.isRsaModulus(flip(mod, -1)) && !S.isRsaModulus(flip(mod, 0, 0x80)) && !S.isRsaModulus(mod.subarray(1)));
  assert(S.isP384Point(point) && !S.isP384Point(flip(point, -1)) && !S.isP384Point(flip(point, 0, 6)) && !S.isP384Point(point.subarray(0, 49)));
  assert(S.isMlKemKey(kem) && !S.isMlKemKey(kem.subarray(1)));
  // each 12-bit number at q is refused, q - 1 taken: the first and the second of a triple
  const at = (v: number[]) => (k => (k.set(v), k))(new Uint8Array(kem));
  assert(S.isMlKemKey(at([0x00, 0x0d, 0xd0])) && !S.isMlKemKey(at([0x01, 0x0d, 0x00])) && !S.isMlKemKey(at([0x00, 0x10, 0xd0])));
  await assertRejects(() => S.encapRsa(flip(mod, -1)), "not an RSA modulus");
  await assertRejects(() => S.encapRsa(mod.subarray(1)), "512");
  await assertRejects(() => S.encapMlKem(at([0xff, 0xff, 0xff])), "not an ML-KEM-1024 key");
  await assertRejects(() => S.dh(me.agree.p384, flip(point, -1)), "dh: not a key");
  await assertRejects(() => S.decapRsa(me.agree.rsa, new Uint8Array(512)), "does not open");
  await assertRejects(() => S.decapRsa(me.agree.rsa, new Uint8Array(511)), "512");
  // an RSA ciphertext that opens to anything but 32 bytes
  const pub = await W.importKey("jwk", { kty: "RSA", n: b64(mod), e: "AQAB" }, { name: "RSA-OAEP", hash: "SHA-384" }, false, ["encrypt"]);
  await assertRejects(async () => S.decapRsa(me.agree.rsa, new Uint8Array(await W.encrypt({ name: "RSA-OAEP" }, pub, rand(31)))), "does not open");
  // an agreement of 48 zero bytes is refused (no point on P-384 gives one: the runtime is made to, here)
  const subtle = crypto.subtle as unknown as { deriveBits: unknown }, real = subtle.deriveBits;
  subtle.deriveBits = () => Promise.resolve(new ArrayBuffer(48));
  try {
    await assertRejects(() => S.dh(me.agree.p384, point), "dh: not a key");
  } finally {
    subtle.deriveBits = real;
  }
  assertEquals((await S.dh(me.agree.p384, point)).length, 48);
  // HQC-5, as it is
  const h = S.hqc5.keygen(), he = S.hqc5.encapsulate(h.publicKey);
  assertEquals([h.publicKey.length, he.cipherText.length], [S.SIZE.hqcPublic, S.SIZE.hqcCiphertext]);
  assert(S.same(S.hqc5.decapsulate(he.cipherText, h.secretKey), he.sharedSecret));
});

Deno.test("suite: tags, boxes, counts and lengths", async () => {
  const key = rand(64), m = rand(50), tag = await S.mac2(key, m);
  assert(S.same(tag, await S.mac2(key, m)));
  assert(!S.same(tag, flip(tag, 3)) && !S.same(tag, flip(tag, 40)), "a bit flipped in either half");
  assert(!S.same(tag, tag.subarray(1)));
  await assertRejects(() => S.mac2(key.subarray(1), m), "64");
  for (const [name, paths] of PATHS) {
    await onPath(paths, async () => {
      const pt = rand(70), ad = rand(9), box = await S.aead2Seal(key, 5, ad, pt);
      assertEquals(box.length, 102);
      await assertRejects(() => S.aead2Open(key, 5, ad, flip(box, -1)), "aead2: does not open");
      const broken = await innerBroken(key, 5n, ad, pt);
      await assertRejects(() => S.aead2Open(key, 5, ad, broken), "aead2: does not open");
      await assertRejects(() => S.aead2Open(flip(key, 0), 5, ad, box), "aead2: does not open");
      await assertRejects(() => S.aead2Open(flip(key, 40), 5, ad, box), "aead2: does not open");
      await assertRejects(() => S.aead2Open(key, 5, ad, box.subarray(0, 31)), "aead2: does not open");
      assertEquals(b64(await S.aead2Open(key, 5n, ad, box)), b64(pt), name);
    });
  }
  await assertRejects(() => S.aead2Seal(key.subarray(1), 0, new Uint8Array(0), m), "64");
  assertEquals(b64(S.nonce(0)), b64(new Uint8Array(12)));
  assertEquals(Array.from(S.nonce(0x0102n)), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2]);
  assertEquals(Array.from(S.nonce((1n << 64n) - 1n)), [0, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255]);
  for (const bad of [-1, 1.5, 2 ** 53, 1n << 64n, -1n]) {
    let threw = false;
    try {
      S.nonce(bad);
    } catch {
      threw = true;
    }
    assert(threw, `nonce ${bad}`);
  }
  await assertRejects(() => S.kdf2(key, m, "l", 0), "kdf2");
  await assertRejects(() => S.kdf2(key, m, "l", 255 * 64 + 1), "kdf2");
  assertEquals((await S.kdf2(key, m, "l", 255 * 64)).length, 16320);
  await assertRejects(() => S.kdf2(key, m, "é", 32), "ASCII");
  // a browser's wrapping: 12 random bytes of nonce a record, bound to context AAD; tag and AAD hold or nothing comes back
  const w = await S.makeWrapping(), wad = utf8.encode("io/5 test-wrap");
  assert(!w.extractable);
  const r1 = await S.wrap(w, m, wad), r2 = await S.wrap(w, m, wad);
  assert(r1.length === 50 + 28 && !S.same(r1.subarray(0, 12), r2.subarray(0, 12)));
  assert(S.same(await S.unwrap(w, r1, wad), m));
  await assertRejects(() => S.unwrap(w, r1, utf8.encode("other")), "does not open");
  await assertRejects(() => S.unwrap(w, flip(r1, 20), wad), "does not open");
  const elsewhere = await S.makeWrapping();
  await assertRejects(() => S.unwrap(elsewhere, r1, wad), "does not open");
});

Deno.test("suite: fingerprint, id and code", async () => {
  const me = await S.makeParty();
  const f = await S.fp(me.sign.public.bytes, await S.hash2(me.agree.public.bytes));
  assert(S.same(f, me.fp));
  assertEquals(b64(f), b64(await sha3Fp(me.sign.public.bytes, me.agree.public.bytes)));
  assertEquals(b64(S.id(f)), b64(concat(f.subarray(0, 16), f.subarray(32, 48))));
  const c = await S.code(f);
  assert(/^\d{5}( \d{5}){7}$/.test(c));
  assertEquals(S.readCode(c.replaceAll(" ", "-")), c);
  assertEquals(S.readCode(c.replaceAll(" ", "")), c);
  assertEquals(S.readCode(c.replaceAll(" ", "\n\t")), c);
  assertEquals(S.readCode(42), "");
  // the code from the hash directly: eight groups of five bytes, each mod 100,000
  const h = concat(sha512(concat(utf8.encode("io/5 code"), f)).subarray(0, 32), sha3_512(concat(utf8.encode("io/5 code"), f)).subarray(0, 32));
  const groups = Array.from({ length: 8 }, (_, i) => String(Number(big(h.subarray(5 * i, 5 * i + 5)) % 100000n)).padStart(5, "0"));
  assertEquals(c, groups.join(" "));
});

/** fp from the two hashes called directly. */
function sha3Fp(sign: Uint8Array, agree: Uint8Array): Uint8Array {
  const h2 = (x: Uint8Array) => concat(sha512(x).subarray(0, 32), sha3_512(x).subarray(0, 32));
  return h2(concat(utf8.encode("io/5 fp"), Uint8Array.of(0), h2(sign), h2(agree)));
}
