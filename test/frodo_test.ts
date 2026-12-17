// FrodoKEM-1344 (src/core/frodo/frodo1344.ts) held to the FrodoKEM team's own known-answer files, both flavours (salted
// FrodoKEM and eFrodoKEM), both ways of making A (AES128 and SHAKE128), and to what Io needs of it beyond them: a
// ciphertext with one bit changed opens without an error to another secret, a wrong length is refused, and a key
// pair's own decapsulation (with A kept) agrees with the one from the secret key's bytes.
//
// The known answers are those of https://github.com/microsoft/PQCrypto-LWEKE at commit
// c7554115289771c547010c7b27e54b0fd4d6575d (fetched 2026-12-14):
//   FrodoKEM/KAT/PQCkemKAT_43088.rsp         sha256 1c866df7985ef3e3ca1402d046778d49c643ec584b8bf25b30baf7a34bcdde34
//   FrodoKEM/KAT/PQCkemKAT_43088_shake.rsp   sha256 05cdb3dad681f448da3b86eaa8404e6555593199b4311b6738fcfabf79f288dd
//   eFrodoKEM/KAT/PQCkemKAT_43088.rsp        sha256 9756f7c8cc88d7048ff6e81fa66425bb1392e35c1d30016c190dba17de15221a
//   eFrodoKEM/KAT/PQCkemKAT_43088_shake.rsp  sha256 591adc09a718afbc0ac36e1f57a191e557fe4eec7899e078104b9706b75e2f96
// Each is 17 MB, so test/vectors/frodo-1344/ keeps, per file, every vector's seed, the SHA-256 of its pk, sk and ct,
// and its ss in full; frodokem-aes.json also keeps its vector 0 whole. The bytes are made again here from each seed,
// with NIST's AES-256 CTR_DRBG (randombytes_init / randombytes of the KAT harness), in the order the reference draws
// them: one call for s || seedSE || z, one for μ (|| salt).
import { ecb } from "@noble/ciphers/aes.js";
import { sha256 as sha256Of } from "@noble/hashes/sha2.js";
import { assert, assertEquals } from "./assert.ts";
import { hex, unhex } from "../src/core/bytes.ts";
import { CIPHERTEXT, efrodo1344, EPHEMERAL_CIPHERTEXT, frodo1344, frodoKem1344, PUBLIC_KEY, SECRET_KEY, SHARED_SECRET } from "../src/core/frodo/frodo1344.ts";

type Vector = { count: number; seed: string; pk: string; sk: string; ct: string; ss: string };
type File = { source: string; commit: string; sha256: string; header: string; vectors: Vector[]; full?: Vector };
const load = async (name: string): Promise<File> =>
  JSON.parse(await Deno.readTextFile(new URL(`./vectors/frodo-1344/${name}`, import.meta.url)));
const h = (b: Uint8Array) => hex(sha256Of(b));

/** NIST's CTR_DRBG with AES-256, no derivation function, as the KAT harness's rng.c. */
class Drbg {
  #key = new Uint8Array(32);
  #v = new Uint8Array(16);
  constructor(seed: Uint8Array) {
    this.#update(seed);
  }
  #block(): Uint8Array {
    for (let j = 15; j >= 0 && (this.#v[j] = (this.#v[j] + 1) & 255) === 0; j--);
    return ecb(this.#key, { disablePadding: true }).encrypt(this.#v);
  }
  #update(data?: Uint8Array): void {
    const t = new Uint8Array(48);
    for (let i = 0; i < 3; i++) t.set(this.#block(), 16 * i);
    if (data) for (let i = 0; i < 48; i++) t[i] ^= data[i];
    (this.#key = t.slice(0, 32), this.#v = t.slice(32));
  }
  bytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    for (let at = 0; at < n; at += 16) out.set(this.#block().subarray(0, Math.min(16, n - at)), at);
    this.#update();
    return out;
  }
}

const cases = [
  { file: "frodokem-aes.json", header: "# FrodoKEM-1344-AES", kem: frodo1344, salted: true },
  { file: "frodokem-shake.json", header: "# FrodoKEM-1344-SHAKE", kem: frodoKem1344(true, "shake"), salted: true },
  { file: "efrodokem-aes.json", header: "# FrodoKEM-1344-AES", kem: efrodo1344, salted: false },
  { file: "efrodokem-shake.json", header: "# FrodoKEM-1344-SHAKE", kem: frodoKem1344(false, "shake"), salted: false },
];

Deno.test("frodo: the sizes are the specification's", () => {
  assertEquals([PUBLIC_KEY, SECRET_KEY, CIPHERTEXT, EPHEMERAL_CIPHERTEXT, SHARED_SECRET], [21520, 43088, 21696, 21632, 32]);
  assertEquals(frodo1344.lengths, { publicKey: 21520, secretKey: 43088, cipherText: 21696, sharedSecret: 32 });
  assertEquals(efrodo1344.lengths, { publicKey: 21520, secretKey: 43088, cipherText: 21632, sharedSecret: 32 });
});

for (const { file, header, kem, salted } of cases) {
  Deno.test(`frodo: the FrodoKEM team's 100 known answers, ${file}`, async () => {
    const f = await load(file);
    assertEquals([f.header, f.commit, f.vectors.length], [header, "c7554115289771c547010c7b27e54b0fd4d6575d", 100]);
    // (the file's own seeds: the generator, begun from 0 to 47)
    const seeds = new Drbg(Uint8Array.from({ length: 48 }, (_, i) => i));
    for (const v of f.vectors) {
      assertEquals(hex(seeds.bytes(48)), v.seed, `count ${v.count}: the seed`);
      const drawn = new Drbg(unhex(v.seed));
      const pair = kem.keygen(drawn.bytes(salted ? 112 : 80));
      assertEquals([h(pair.publicKey), h(pair.secretKey)], [v.pk, v.sk], `count ${v.count}: the key pair`);
      const { cipherText, sharedSecret } = kem.encapsulate(pair.publicKey, drawn.bytes(salted ? 96 : 32));
      assertEquals([h(cipherText), hex(sharedSecret)], [v.ct, v.ss], `count ${v.count}: the encapsulation`);
      assertEquals(hex(kem.decapsulate(cipherText, pair.secretKey)), v.ss, `count ${v.count}: the decapsulation`);
      if (v.count < 3) assertEquals(hex(pair.decapsulate(cipherText)), v.ss, `count ${v.count}: the key pair's own`);
      pair.zero();
      if (f.full && v.count === 0) {
        // vector 0 whole: the bytes themselves, and decapsulation from the file's own ct and sk
        assertEquals([hex(pair.publicKey), hex(cipherText)], [f.full.pk, f.full.ct]);
        assertEquals(hex(kem.decapsulate(unhex(f.full.ct), unhex(f.full.sk))), f.full.ss);
        assertEquals(h(unhex(f.full.sk)), v.sk);
      }
    }
  });
}

Deno.test("frodo: a changed ciphertext opens to another secret, never an error", () => {
  for (const kem of [frodo1344, efrodo1344]) {
    const pair = kem.keygen(), { cipherText, sharedSecret } = kem.encapsulate(pair.publicKey);
    assertEquals(hex(pair.decapsulate(cipherText)), hex(sharedSecret));
    assertEquals(hex(kem.decapsulate(cipherText, pair.secretKey)), hex(sharedSecret));
    const seen = new Set([hex(sharedSecret)]);
    // one bit in c1, in c2, and (salted) in the salt
    for (const at of [0, 21503, 21504, 21631, ...(kem === frodo1344 ? [21632, 21695] : [])]) {
      const changed = cipherText.slice();
      changed[at] ^= 1 << (at & 7);
      const other = hex(kem.decapsulate(changed, pair.secretKey));
      assert(!seen.has(other), `byte ${at}: another secret`);
      assertEquals(hex(pair.decapsulate(changed)), other, `byte ${at}: the key pair's own agrees`);
      seen.add(other);
    }
    pair.zero();
    let threw = false;
    try {
      pair.decapsulate(cipherText);
    } catch {
      threw = true;
    }
    assert(threw, "a zeroed key decapsulates nothing");
  }
});

Deno.test("frodo: wrong lengths are refused", () => {
  const pair = efrodo1344.keygen(), { cipherText } = efrodo1344.encapsulate(pair.publicKey);
  const refused = (f: () => unknown, says: string) => {
    let message = "";
    try {
      f();
    } catch (e) {
      message = (e as Error).message;
    }
    assertEquals(message, says);
  };
  refused(() => efrodo1344.keygen(new Uint8Array(112)), "frodo: not a key generation's seed");
  refused(() => frodo1344.keygen(new Uint8Array(80)), "frodo: not a key generation's seed");
  refused(() => efrodo1344.encapsulate(pair.publicKey.subarray(1)), "frodo: not a public key");
  refused(() => efrodo1344.encapsulate(pair.publicKey, new Uint8Array(96)), "frodo: not what an encapsulation draws");
  refused(() => frodo1344.decapsulate(cipherText, pair.secretKey), "frodo: not a ciphertext");
  refused(() => efrodo1344.decapsulate(cipherText, pair.secretKey.subarray(1)), "frodo: not a secret key");
  refused(() => pair.decapsulate(new Uint8Array(CIPHERTEXT)), "frodo: not a ciphertext");
  pair.zero();
});
