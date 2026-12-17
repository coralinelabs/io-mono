// HQC-5: a key exchange whose security rests on decoding random quasi-cyclic codes, which has nothing to do with the
// lattices under ML-KEM. Io's channel mixes one in beside ML-KEM (SPEC §3), so that what is recorded today stays
// closed for as long as either of the two holds. This is the HQC team's specification 5.1 of 2026-11-09
// (https://pqc-hqc.org/doc/hqc_specifications_v5.1.pdf), parameter set HQC-5, and nothing else of HQC: when HQC
// becomes a standard with other bytes, that is another revision of the channel.
//
// Where this came from: @webpqc/hqc 0.0.1 (https://jsr.io/@webpqc/hqc, by Ajitomi Daisuke, published 2026-11-28; MIT,
// its licence is the file LICENSE beside this one), which follows the specification and the HQC team's reference
// implementation 5.1.0. All of it was read on 2026-12-01, and what is here was brought in as source, so that Io is
// built from bytes that were read. It is Io's own from here on. What was changed: one parameter set where there were
// three; SHA-3 and SHAKE from @noble/hashes (which Io has with ML-KEM) where the package carried its own copy;
// functions where there was an object that kept its buffers between calls (what is kept between calls is the
// product's working memory in gf2x.ts, emptied after each use); a public key whose unused bits are set, and anything
// of a wrong length, refused in one sentence each; what comes from outside read once, into bytes of this code's own;
// Io's names. test/hqc_test.ts holds it to the HQC team's own known-answer files.
//
// JavaScript promises no constant time. Like the reference implementation, this does the same steps whatever the
// secret values are: no table is read at a place they choose, no branch is taken on them, a product ignores that one
// operand has few bits set. What the runtime makes of that is the runtime's: where the reference has only masks and
// shifts, this also leans on the runtime's 32-bit multiplication (Math.imul) taking the same time whatever it is
// given. Io accepts it because each HQC key is made for one handshake and used once: there is no second use to
// measure (SPEC §3, DESIGN.md).
import { sha3_256, sha3_512, shake256 } from "@noble/hashes/sha3.js";
import { random } from "../bytes.ts";
import { CODE_WORDS, decode, encode, K } from "./code.ts";
import { forget, mul, N, N_BYTES, N_WORDS, unwords, words } from "./gf2x.ts";

/** omega, the weight of the secret vectors x and y; omega_r and omega_e, the weights of r1, r2 and of e. */
const OMEGA = 132, OMEGA_R = 150, OMEGA_E = 150;
const SEED = 32, SALT = 16, CODE_BYTES = CODE_WORDS * 4;
/** The sizes of specification 5.1's table 9: an encapsulation key, a decapsulation key (the seed it is made from), a ciphertext, a shared secret. */
export const PUBLIC_KEY = SEED + N_BYTES, SECRET_KEY = SEED, CIPHERTEXT = N_BYTES + CODE_BYTES + SALT, SHARED_SECRET = 32;
/** mask_n: the bits of a vector's last byte that are the vector's. */
const MASK_N = (1 << (N & 7)) - 1;
/** rejection_threshold_n, the largest multiple of n below 2^24; and ⌊2^32 / n⌋, to take a number modulo n without a division. */
const THRESHOLD = 16772367, MU = 74517;

/** What the samplers draw from: XOF.GetBytes, which fills `out` with the next bytes. */
export interface Drawn {
  xofInto(out: Uint8Array): Uint8Array;
}
/** XOF.Init and XOF.Absorb: SHAKE256 of a seed, and of one more byte where the specification names one. */
export function xof(seed: Uint8Array, domain?: number): ReturnType<typeof shake256.create> {
  const x = shake256.create().update(seed);
  return domain === undefined ? x : x.update(Uint8Array.of(domain));
}
// G and I are SHA3-512, H and J SHA3-256, each with its own last byte (table 3).
const G = Uint8Array.of(0), H = Uint8Array.of(1), I = Uint8Array.of(2), J = Uint8Array.of(3);

/** x mod n for x below 2^24. The quotient is taken from x's upper 14 bits, and is right or one too small. */
export function modN(x: number): number {
  const q = Math.imul(x >>> 10, MU) >>> 22, r = x - Math.imul(q, N);
  return r - (N & -(((r - N) >>> 31) ^ 1));
}

/** SampleVect: a vector of n bits as they come. */
export function sampleVect(x: Drawn): Uint32Array {
  const bytes = x.xofInto(new Uint8Array(N_BYTES));
  bytes[N_BYTES - 1] &= MASK_N;
  return words(bytes, 0, N_BYTES);
}

/** ComputeVectorFromSupport: the vector with a bit at each place. Every word is made from every place, so that no memory is touched where a place says. */
function vector(support: Uint32Array): Uint32Array {
  const weight = support.length, word = new Uint32Array(weight), bit = new Uint32Array(weight), v = new Uint32Array(N_WORDS);
  for (let j = 0; j < weight; j++) (word[j] = support[j] >>> 5, bit[j] = 1 << (support[j] & 31));
  for (let i = 0; i < N_WORDS; i++) {
    let w = 0;
    for (let j = 0; j < weight; j++) w |= bit[j] & (((i ^ word[j]) - 1) >> 31);
    v[i] = w;
  }
  word.fill(0);
  bit.fill(0);
  support.fill(0);
  return v;
}

/**
 * SampleFixedWeightVect$: a vector of that many bits, every such vector as likely as any other. Three bytes at a time
 * are a place; one at or above the threshold, or drawn already, is passed over (this is the one loop here whose
 * length is not fixed, and it runs only on a seed of this side's own: for a key pair).
 */
export function fixedWeight$(x: Drawn, weight: number): Uint32Array {
  const support = new Uint32Array(weight), three = new Uint8Array(3);
  for (let i = 0; i < weight;) {
    x.xofInto(three);
    const candidate = three[0] | (three[1] << 8) | (three[2] << 16), place = modN(candidate);
    let accept = (candidate - THRESHOLD) >>> 31, found = 0;
    for (let j = 0; j < i; j++) found |= ((support[j] ^ place) - 1) >>> 31;
    accept &= found ^ 1;
    support[i] = place;
    i += accept;
  }
  three.fill(0);
  return vector(support);
}

/**
 * SampleFixedWeightVect: a vector of that many bits from a fixed number of bytes, four for each (not quite every
 * vector as likely as any other: the specification's section 6.2.3 says by how little). Place i is drawn among those
 * from i up, and where a later one is the same, it is i itself.
 */
export function fixedWeight(x: Drawn, weight: number): Uint32Array {
  const support = new Uint32Array(weight), drawn = x.xofInto(new Uint8Array(4 * weight));
  for (let i = 0; i < weight; i++) {
    // i + ⌊r · (n − i) / 2^32⌋ for the 32 bits r, its halves multiplied one after the other so that all stays below 2^32
    const low = drawn[4 * i] | (drawn[4 * i + 1] << 8), high = drawn[4 * i + 2] | (drawn[4 * i + 3] << 8), range = N - i;
    support[i] = i + ((Math.imul(high, range) + (Math.imul(low, range) >>> 16)) >>> 16);
  }
  for (let i = weight - 2; i >= 0; i--) {
    let found = 0;
    for (let j = i + 1; j < weight; j++) found |= ((support[j] ^ support[i]) - 1) >>> 31;
    const again = -found; // all ones where it is
    support[i] = (again & i) ^ (~again & support[i]);
  }
  drawn.fill(0);
  return vector(support);
}

/** h, the vector every public key's seed stands for (nothing secret; no hash is left holding anything all the same). */
function fromSeed(seedEk: Uint8Array): Uint32Array {
  const x = xof(seedEk), h = sampleVect(x);
  x.destroy();
  return h;
}

/** HQC-PKE.Keygen: the encryption key (seed_ek, s = x + h · y), and y, which decrypts. */
function pkeKeygen(seedPke: Uint8Array): { ek: Uint8Array; y: Uint32Array } {
  const seeds = sha3_512.create().update(seedPke).update(I).digest(); // (seed_dk, seed_ek)
  const secret = xof(seeds.subarray(0, SEED)), y = fixedWeight$(secret, OMEGA), x = fixedWeight$(secret, OMEGA);
  const s = fromSeed(seeds.subarray(SEED)); // h
  mul(s, y, s);
  for (let i = 0; i < N_WORDS; i++) s[i] ^= x[i];
  const ek = new Uint8Array(PUBLIC_KEY);
  ek.set(seeds.subarray(SEED));
  unwords(ek, SEED, s, N_BYTES);
  secret.destroy();
  seeds.fill(0);
  x.fill(0);
  return { ek, y };
}

/** HQC-PKE.Encrypt: u = r1 + h · r2 and v = C.Encode(m) + Truncate(s · r2 + e), written to the head of `out`. */
function pkeEncrypt(out: Uint8Array, ek: Uint8Array, m: Uint8Array, theta: Uint8Array): void {
  const u = fromSeed(ek.subarray(0, SEED)), t = words(ek, SEED, N_BYTES); // h, and s
  const drawn = xof(theta), r2 = fixedWeight(drawn, OMEGA_R), e = fixedWeight(drawn, OMEGA_E), r1 = fixedWeight(drawn, OMEGA_R);
  mul(u, r2, u);
  for (let i = 0; i < N_WORDS; i++) u[i] ^= r1[i];
  const v = encode(m);
  mul(t, r2, t);
  for (let i = 0; i < CODE_WORDS; i++) v[i] ^= t[i] ^ e[i];
  unwords(out, 0, u, N_BYTES);
  unwords(out, N_BYTES, v, CODE_BYTES);
  drawn.destroy();
  for (const secret of [r1, r2, e, t, v]) secret.fill(0);
}

/** HQC-PKE.Decrypt: m = C.Decode(v − Truncate(u · y)). */
function pkeDecrypt(y: Uint32Array, c: Uint8Array): Uint8Array {
  const u = words(c, 0, N_BYTES), v = words(c, N_BYTES, CODE_BYTES);
  mul(u, y, u);
  for (let i = 0; i < CODE_WORDS; i++) v[i] ^= u[i];
  const m = decode(v);
  u.fill(0);
  v.fill(0);
  return m;
}

function sized(what: string, bytes: Uint8Array, length: number): void {
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new Error(`hqc: not ${what}`);
}

export const hqc5 = {
  lengths: Object.freeze({ publicKey: PUBLIC_KEY, secretKey: SECRET_KEY, cipherText: CIPHERTEXT, sharedSecret: SHARED_SECRET }),

  /**
   * HQC-KEM.Keygen: a key pair. The secret key is the 32 bytes it is made from (seed_kem: the specification's
   * compressed form). `seed`: those bytes, for a test; left out, they are drawn anew.
   */
  keygen(seed?: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
    if (seed !== undefined) sized("a seed", seed, SEED);
    // (bytes of its own, whatever kind of array a seed came in)
    const secretKey = seed === undefined ? random(SEED) : new Uint8Array(seed), expanded = xof(secretKey, K), seedPke = new Uint8Array(SEED);
    try {
      const { ek, y } = pkeKeygen(expanded.xofInto(seedPke));
      y.fill(0);
      return { publicKey: ek, secretKey };
    } finally {
      // (what was absorbed there is the secret key, and what it gives next is sigma: nothing of it stays behind)
      expanded.destroy();
      seedPke.fill(0);
      forget();
    }
  },

  /**
   * HQC-KEM.Encaps: a shared secret, and the ciphertext that carries it to whoever holds the public key's other
   * half. The public key comes from the other side: it is refused unless it is one, by its length and by the bits of
   * its last byte that no key has set. `drawn`: the 32 bytes m and the 16 bytes salt, for a test; left out, they are
   * drawn anew.
   */
  encapsulate(publicKey: Uint8Array, drawn?: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array } {
    sized("a public key", publicKey, PUBLIC_KEY);
    // (read once: what is checked, hashed and encrypted to is one and the same, whatever becomes of the caller's bytes)
    const ek = new Uint8Array(publicKey);
    if (ek[PUBLIC_KEY - 1] & ~MASK_N) throw new Error("hqc: not a public key");
    if (drawn !== undefined) sized("what an encapsulation draws", drawn, K + SALT);
    let m: Uint8Array | undefined, kTheta: Uint8Array | undefined;
    try {
      m = drawn === undefined ? random(K) : new Uint8Array(drawn.subarray(0, K));
      const salt = drawn === undefined ? random(SALT) : new Uint8Array(drawn.subarray(K));
      // (K, theta) = G(H(ek) || m || salt)
      kTheta = sha3_512.create().update(sha3_256.create().update(ek).update(H).digest()).update(m).update(salt).update(G).digest();
      const cipherText = new Uint8Array(CIPHERTEXT);
      pkeEncrypt(cipherText, ek, m, kTheta.subarray(SHARED_SECRET));
      cipherText.set(salt, N_BYTES + CODE_BYTES);
      return { cipherText, sharedSecret: kTheta.slice(0, SHARED_SECRET) };
    } finally {
      m?.fill(0);
      kTheta?.fill(0);
      forget();
    }
  },

  /**
   * HQC-KEM.Decaps: the shared secret a ciphertext carries. A ciphertext that is not what its own message makes
   * (changed on the way, or made up) gives another secret, which says nothing: K̄ = J(H(ek) || sigma || c). It is
   * never an error, and which of the two it was is not told, here or by a branch.
   */
  decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array {
    sized("a ciphertext", cipherText, CIPHERTEXT);
    sized("a secret key", secretKey, SECRET_KEY);
    // (read once: what is decrypted, hashed and compared is one and the same, whatever becomes of the caller's bytes)
    const c = new Uint8Array(cipherText), secrets: (Uint8Array | Uint32Array)[] = [];
    const secret = <T extends Uint8Array | Uint32Array>(s: T): T => (secrets.push(s), s);
    // the key pair again from its seed, and sigma, which only this side knows
    const expanded = xof(secretKey, K);
    try {
      const seedPke = secret(expanded.xofInto(new Uint8Array(SEED))), sigma = secret(expanded.xofInto(new Uint8Array(K)));
      const { ek, y } = pkeKeygen(seedPke);
      secret(y);
      const m = secret(pkeDecrypt(y, c));
      const salt = c.subarray(N_BYTES + CODE_BYTES), hEk = sha3_256.create().update(ek).update(H).digest();
      const kTheta = secret(sha3_512.create().update(hEk).update(m).update(salt).update(G).digest());
      const kBar = secret(sha3_256.create().update(hEk).update(sigma).update(c).update(J).digest());
      // the ciphertext this message makes: the one that came, or not
      const again = secret(new Uint8Array(CIPHERTEXT));
      pkeEncrypt(again, ek, m, kTheta.subarray(SHARED_SECRET));
      again.set(salt, N_BYTES + CODE_BYTES);
      let differ = 0;
      for (let i = 0; i < CIPHERTEXT; i++) differ |= c[i] ^ again[i];
      const same = (differ - 1) >> 8, sharedSecret = new Uint8Array(SHARED_SECRET); // all ones where nothing differs, else zero
      for (let i = 0; i < SHARED_SECRET; i++) sharedSecret[i] = kBar[i] ^ ((kBar[i] ^ kTheta[i]) & same);
      return sharedSecret;
    } finally {
      expanded.destroy();
      for (const s of secrets) s.fill(0);
      forget();
    }
  },
};
