// FrodoKEM-1344: a key exchange whose security rests on learning with errors over plain, unstructured matrices, with
// none of the ring or module structure under ML-KEM: a break of that structure leaves this standing. This is FrodoKEM
// as ISO/IEC 18033-2:2006/Amd 2:2026 standardizes it, parameter set FrodoKEM-1344 (n = 1344, n̄ = m̄ = 8, q = 2^16,
// B = 4, σ = 1.4), in both of its flavours: the salted FrodoKEM (the standard's main one, a 64-byte salt in every
// ciphertext; `frodo1344`) and the ephemeral eFrodoKEM (without the salt: NIST round 3's FrodoKEM-1344, `efrodo1344`).
// The two share every step but the salt and the length of seedSE, and are told apart by one flag.
//
// Where this came from: written here from the FrodoKEM team's specification (https://frodokem.org) and their
// reference implementation, https://github.com/microsoft/PQCrypto-LWEKE at commit
// c7554115289771c547010c7b27e54b0fd4d6575d (FrodoKEM/src/kem.c, frodo1344.c, noise.c, frodo_macrify_reference.c,
// and the Python transcription FrodoKEM/python3/frodokem.py, all read as text on 2026-12-14). The error table is
// frodo1344.c's CDF_TABLE. test/frodo_test.ts holds it to that commit's own known-answer files, both flavours, both
// ways of making A:
//   FrodoKEM/KAT/PQCkemKAT_43088.rsp         (AES)    sha256 1c866df7985ef3e3ca1402d046778d49c643ec584b8bf25b30baf7a34bcdde34
//   FrodoKEM/KAT/PQCkemKAT_43088_shake.rsp   (SHAKE)  sha256 05cdb3dad681f448da3b86eaa8404e6555593199b4311b6738fcfabf79f288dd
//   eFrodoKEM/KAT/PQCkemKAT_43088.rsp        (AES)    sha256 9756f7c8cc88d7048ff6e81fa66425bb1392e35c1d30016c190dba17de15221a
//   eFrodoKEM/KAT/PQCkemKAT_43088_shake.rsp  (SHAKE)  sha256 591adc09a718afbc0ac36e1f57a191e557fe4eec7899e078104b9706b75e2f96
//
// The matrix A is made with AES-128 (the specification's Frodo.Gen with AES128): in JavaScript, with @noble's AES, it
// takes about a fifth of the time SHAKE128 takes for the same 3.6 MB. SHAKE128 is here too, for the tests and for
// whoever needs it (`frodoKem1344`). AES's table lookups are indexed by A's bytes, which are public.
//
// JavaScript promises no constant time. This does the same steps whatever the secret values are: the error sampler
// compares with every entry of the table by arithmetic, the products multiply by secret numbers without branching
// on them, the re-encryption is compared over all of its bytes, and the real key and the rejection key are chosen
// by a mask. What the runtime makes of that is the runtime's. Io accepts it because each key is made for one
// decapsulation and used once: there is no second use to measure.
import { shake128, shake256 } from "@noble/hashes/sha3.js";
import { ecb } from "@noble/ciphers/aes.js";
import { random } from "../bytes.ts";

const N = 1344, NBAR = 8, NN = N * NBAR, SEED_A = 16, MU = 32, PKH = 32, S_BYTES = 32;
/** The packed matrices: B (and B') of n × n̄ entries, and C of n̄ × n̄, 16 bits each. */
const B_BYTES = NN * 2, C_BYTES = NBAR * NBAR * 2;
/** The salted flavour's salt and seedSE (2 × 32 bytes each); eFrodoKEM has no salt and a 32-byte seedSE. */
const SALT = 64;
export const PUBLIC_KEY = SEED_A + B_BYTES; // 21,520
export const SECRET_KEY = S_BYTES + PUBLIC_KEY + 2 * NN + PKH; // 43,088
export const CIPHERTEXT = B_BYTES + C_BYTES + SALT; // 21,696, salted
export const EPHEMERAL_CIPHERTEXT = B_BYTES + C_BYTES; // 21,632, eFrodoKEM
export const SHARED_SECRET = 32;
/** T_χ for σ = 1.4 (frodo1344.c's CDF_TABLE, but its last entry, 32767, which no 15-bit value exceeds). */
const CDF = [9142, 23462, 30338, 32361, 32725, 32765];
/** Rows of A made at a time where A is not kept: 64 × 1344 entries, 172 kB. */
const ROWS = 64;

// The matrices are read and written through Uint16Array views of bytes, which are little-endian only where the
// machine is. Every machine JavaScript runs on now is; on another one this would give wrong bytes, so it refuses.
if (new Uint8Array(Uint16Array.of(1).buffer)[0] !== 1) throw new Error("frodo: needs a little-endian machine");

/** Frodo.Gen: fills `out` (whole rows) with rows of A from row `first` on. */
type Gen = (seedA: Uint8Array, out: Uint16Array, first: number) => void;
const bytesOf = (a: Uint16Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

/** Frodo.Gen with AES128: each block of eight entries is AES128(seedA, i || j || 0…0), i and j 16-bit little-endian. */
const genAes: Gen = (seedA, out, first) => {
  out.fill(0);
  for (let r = 0, o = 0; o < out.length; r++) for (let j = 0; j < N; j += 8, o += 8) (out[o] = first + r, out[o + 1] = j);
  const b = bytesOf(out);
  ecb(seedA, { disablePadding: true }).encrypt(b, b);
};

/** Frodo.Gen with SHAKE128: row i is SHAKE128(i || seedA, 16 n bits), i 16-bit little-endian. */
const genShake: Gen = (seedA, out, first) => {
  const input = new Uint8Array(2 + SEED_A), b = bytesOf(out);
  input.set(seedA, 2);
  for (let r = 0; r * N < out.length; r++) {
    const i = first + r;
    (input[0] = i, input[1] = i >> 8);
    shake128.create().update(input).xofInto(b.subarray(2 * N * r, 2 * N * (r + 1)));
  }
};

/** Calls `use` with every row of A, ROWS at a time, from one buffer; or once, with A itself where it is kept. */
function eachRows(gen: Gen, seedA: Uint8Array, kept: Uint16Array | undefined, use: (rows: Uint16Array, first: number) => void): void {
  if (kept) return use(kept, 0);
  const rows = new Uint16Array(ROWS * N);
  for (let first = 0; first < N; first += ROWS) (gen(seedA, rows, first), use(rows, first));
}

/**
 * Frodo.SampleMatrix: `count` errors from 16-bit little-endian values of `r` starting at value `at`. The magnitude
 * is how many table entries the upper 15 bits exceed, the low bit its sign: both by arithmetic, no branch.
 */
function sample(r: Uint8Array, at: number, count: number): Int16Array {
  const out = new Int16Array(count);
  for (let i = 0, p = 2 * at; i < count; i++, p += 2) {
    const v = r[p] | (r[p + 1] << 8), t = v >>> 1, sign = v & 1;
    let e = 0;
    for (let z = 0; z < CDF.length; z++) e += (CDF[z] - t) >>> 31;
    out[i] = (e ^ -sign) + sign;
  }
  return out;
}

/** Frodo.Pack with D = 16: each entry as two bytes, the high one first. */
function pack(m: ArrayLike<number>, out: Uint8Array, at: number): void {
  for (let i = 0; i < m.length; i++) (out[at + 2 * i] = (m[i] >>> 8) & 255, out[at + 2 * i + 1] = m[i] & 255);
}
function unpack(b: Uint8Array, at: number, count: number): Uint16Array {
  const m = new Uint16Array(count);
  for (let i = 0; i < count; i++) m[i] = (b[at + 2 * i] << 8) | b[at + 2 * i + 1];
  return m;
}

/** Frodo.Encode with B = 4: μ's bits four at a time (the low nibble of each byte first), each as k · q / 16. */
function encode(mu: Uint8Array): Uint16Array {
  const m = new Uint16Array(NBAR * NBAR);
  for (let i = 0; i < m.length; i++) m[i] = ((mu[i >> 1] >>> (4 * (i & 1))) & 15) << 12;
  return m;
}
/** Frodo.Decode: each entry rounded to the nearest multiple of q / 16, and those back into μ's bits. */
function decode(m: ArrayLike<number>): Uint8Array {
  const mu = new Uint8Array(MU);
  for (let i = 0; i < NBAR * NBAR; i++) mu[i >> 1] |= ((((m[i] & 0xffff) + 0x800) >>> 12) & 15) << (4 * (i & 1));
  return mu;
}

/**
 * B = A S + E, for keys: row i of A times each of the n̄ rows of Sᵀ, added to E (n × n̄). Every sum stays well within
 * a double's exact integers (|s| ≤ 6, a < 2^16, n terms), and is taken modulo 2^16 by the Uint16Array.
 */
function asPlusE(rows: Uint16Array, first: number, st: Int16Array, out: Uint16Array): void {
  for (let r = 0; r * N < rows.length; r++) {
    const o = r * N, i = first + r;
    for (let k = 0; k < NBAR; k++) {
      let sum = 0;
      for (let j = 0, s = k * N; j < N; j++) sum += rows[o + j] * st[s + j];
      out[i * NBAR + k] += sum;
    }
  }
}

/** B' = S' A + E', for ciphertexts: each row j of A, times S'[k][j], added into row k of the sum (m̄ × n), from E'. */
function saPlusE(rows: Uint16Array, first: number, sp: Int16Array, acc: Int32Array): void {
  for (let r = 0; r * N < rows.length; r++) {
    const o = r * N, j = first + r;
    for (let k = 0; k < NBAR; k++) {
      const s = sp[k * N + j], a = k * N;
      for (let i = 0; i < N; i++) acc[a + i] += s * rows[o + i];
    }
  }
}

/** V = S' B + E'' (m̄ × n̄), B the public key's n × n̄ matrix. */
function sbPlusE(sp: Int16Array, b: Uint16Array, epp: Int16Array): Int32Array {
  const v = new Int32Array(NBAR * NBAR);
  for (let k = 0; k < NBAR; k++) {
    for (let i = 0; i < NBAR; i++) {
      let sum = epp[k * NBAR + i];
      for (let j = 0; j < N; j++) sum = (sum + Math.imul(sp[k * N + j], b[j * NBAR + i])) | 0;
      v[k * NBAR + i] = sum;
    }
  }
  return v;
}

function sized(what: string, bytes: Uint8Array, length: number): void {
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new Error(`frodo: not ${what}`);
}

/** The sizes of one flavour, and the operations, with A made by `generator`. */
export function frodoKem1344(salted: boolean, generator: "aes" | "shake") {
  const gen = generator === "aes" ? genAes : genShake;
  const SE = salted ? 64 : 32, salt = salted ? SALT : 0, ct = B_BYTES + C_BYTES + salt;
  /** What key generation draws (s || seedSE || z) and what an encapsulation draws (μ || salt). */
  const KEYGEN_DRAWN = S_BYTES + SE + SEED_A, ENCAPS_DRAWN = MU + salt;

  /** G2: seedSE || k from pkh || μ || salt; then S', E', E'' from 0x96 || seedSE. */
  function derive(pkh: Uint8Array, mu: Uint8Array, saltOf: Uint8Array) {
    const seedSEk = shake256.create().update(pkh).update(mu).update(saltOf).xof(SE + SHARED_SECRET);
    const input = new Uint8Array(1 + SE);
    (input[0] = 0x96, input.set(seedSEk.subarray(0, SE), 1));
    const r = shake256(input, { dkLen: (2 * NN + NBAR * NBAR) * 2 });
    const sp = sample(r, 0, NN), ep = sample(r, NN, NN), epp = sample(r, 2 * NN, NBAR * NBAR), k = seedSEk.slice(SE);
    (seedSEk.fill(0), input.fill(0), r.fill(0));
    return { sp, ep, epp, k };
  }

  /** c1 || c2 that S', E', E'' and μ make, into `out`: B' = S' A + E', C = S' B + E'' + Encode(μ). */
  function cipher(seedA: Uint8Array, b: Uint16Array, d: ReturnType<typeof derive>, mu: Uint8Array, out: Uint8Array, kept?: Uint16Array): void {
    const acc = Int32Array.from(d.ep), m = encode(mu), v = sbPlusE(d.sp, b, d.epp);
    eachRows(gen, seedA, kept, (rows, first) => saPlusE(rows, first, d.sp, acc));
    pack(acc, out, 0);
    for (let i = 0; i < v.length; i++) v[i] += m[i];
    pack(v, out, B_BYTES);
    (acc.fill(0), v.fill(0), m.fill(0));
  }

  /** Decapsulation, from a secret key's bytes (copied already), with A kept or made again. */
  function open(c: Uint8Array, sk: Uint8Array, kept?: Uint16Array): Uint8Array {
    const s = sk.subarray(0, S_BYTES), seedA = sk.subarray(S_BYTES, S_BYTES + SEED_A);
    const b = unpack(sk, S_BYTES + SEED_A, NN), pkh = sk.subarray(SECRET_KEY - PKH);
    const st = new Int16Array(sk.slice(S_BYTES + PUBLIC_KEY, S_BYTES + PUBLIC_KEY + 2 * NN).buffer);
    const bp = unpack(c, 0, NN), cc = unpack(c, B_BYTES, NBAR * NBAR), saltOf = c.subarray(B_BYTES + C_BYTES);
    // M = C − B' S, and μ' = Decode(M)
    const w = new Int32Array(NBAR * NBAR);
    for (let i = 0; i < NBAR; i++) {
      for (let j = 0; j < NBAR; j++) {
        let sum = cc[i * NBAR + j];
        for (let k = 0; k < N; k++) sum = (sum - Math.imul(bp[i * N + k], st[j * N + k])) | 0;
        w[i * NBAR + j] = sum;
      }
    }
    const mu = decode(w), d = derive(pkh, mu, saltOf), again = new Uint8Array(B_BYTES + C_BYTES);
    try {
      cipher(seedA, b, d, mu, again, kept);
      // the ciphertext μ' makes against the one that came: all of it, and a mask, not a branch
      let differ = 0;
      for (let i = 0; i < again.length; i++) differ |= c[i] ^ again[i];
      const same = (differ - 1) >> 31; // all ones where nothing differs, else zero
      const kBar = new Uint8Array(SHARED_SECRET);
      for (let i = 0; i < SHARED_SECRET; i++) kBar[i] = s[i] ^ ((s[i] ^ d.k[i]) & same);
      const sharedSecret = shake256.create().update(c).update(kBar).digest().slice(0, SHARED_SECRET);
      kBar.fill(0);
      return sharedSecret;
    } finally {
      for (const x of [st, w, mu, d.sp, d.ep, d.epp, d.k, again]) x.fill(0);
    }
  }

  return {
    lengths: Object.freeze({ publicKey: PUBLIC_KEY, secretKey: SECRET_KEY, cipherText: ct, sharedSecret: SHARED_SECRET }),

    /**
     * KeyGen: a key pair, which keeps A so that its one decapsulation need not make A again (3.6 MB, until `zero`).
     * `seed`: the bytes s || seedSE || z it is made from, for a test; left out, they are drawn anew.
     */
    keygen(seed?: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array; decapsulate(cipherText: Uint8Array): Uint8Array; zero(): void } {
      if (seed !== undefined) sized("a key generation's seed", seed, KEYGEN_DRAWN);
      const drawn = seed === undefined ? random(KEYGEN_DRAWN) : new Uint8Array(seed);
      const seedA = shake256(drawn.subarray(S_BYTES + SE), { dkLen: SEED_A });
      let a: Uint16Array | undefined = new Uint16Array(N * N);
      gen(seedA, a, 0);
      const input = new Uint8Array(1 + SE);
      (input[0] = 0x5f, input.set(drawn.subarray(S_BYTES, S_BYTES + SE), 1));
      const r = shake256(input, { dkLen: 2 * NN * 2 }), st = sample(r, 0, NN), b = new Uint16Array(sample(r, NN, NN));
      asPlusE(a, 0, st, b);
      const publicKey = new Uint8Array(PUBLIC_KEY);
      (publicKey.set(seedA), pack(b, publicKey, SEED_A));
      let secretKey: Uint8Array | undefined = new Uint8Array(SECRET_KEY);
      secretKey.set(drawn.subarray(0, S_BYTES));
      secretKey.set(publicKey, S_BYTES);
      secretKey.set(new Uint8Array(st.buffer), S_BYTES + PUBLIC_KEY);
      secretKey.set(shake256(publicKey, { dkLen: PKH }), SECRET_KEY - PKH);
      for (const x of [drawn, input, r, st, b]) x.fill(0);
      const exported = secretKey.slice();
      return {
        publicKey,
        secretKey: exported,
        decapsulate(cipherText: Uint8Array): Uint8Array {
          if (!secretKey || !a) throw new Error("frodo: this key is zeroed");
          sized("a ciphertext", cipherText, ct);
          return open(new Uint8Array(cipherText), secretKey, a);
        },
        zero(): void {
          (a?.fill(0), secretKey?.fill(0), exported.fill(0));
          a = secretKey = undefined;
        },
      };
    },

    /**
     * Encaps: a shared secret, and the ciphertext that carries it to whoever holds the public key's secret key.
     * `drawn`: μ (32 bytes), then the salt (64, salted only), for a test; left out, they are drawn anew.
     */
    encapsulate(publicKey: Uint8Array, drawn?: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array } {
      sized("a public key", publicKey, PUBLIC_KEY);
      if (drawn !== undefined) sized("what an encapsulation draws", drawn, ENCAPS_DRAWN);
      // (read once: what is hashed and encrypted to is one and the same, whatever becomes of the caller's bytes)
      const pk = new Uint8Array(publicKey), r = drawn === undefined ? random(ENCAPS_DRAWN) : new Uint8Array(drawn);
      const mu = r.subarray(0, MU), cipherText = new Uint8Array(ct);
      cipherText.set(r.subarray(MU), B_BYTES + C_BYTES);
      const d = derive(shake256(pk, { dkLen: PKH }), mu, r.subarray(MU));
      try {
        cipher(pk.subarray(0, SEED_A), unpack(pk, SEED_A, NN), d, mu, cipherText);
        return { cipherText, sharedSecret: shake256.create().update(cipherText).update(d.k).digest().slice(0, SHARED_SECRET) };
      } finally {
        for (const x of [r, d.sp, d.ep, d.epp, d.k]) x.fill(0);
      }
    },

    /**
     * Decaps: the shared secret a ciphertext carries. One that is not what its own message makes (changed on the
     * way, or made up) gives another secret, SHAKE256(c || s), which says nothing: never an error, and which of the
     * two it was is not told, here or by a branch.
     */
    decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array {
      sized("a ciphertext", cipherText, ct);
      sized("a secret key", secretKey, SECRET_KEY);
      const sk = new Uint8Array(secretKey);
      try {
        return open(new Uint8Array(cipherText), sk);
      } finally {
        sk.fill(0);
      }
    },
  };
}

/** Salted FrodoKEM-1344 with AES: the one Io uses. */
export const frodo1344 = frodoKem1344(true, "aes");
/** eFrodoKEM-1344 with AES (NIST round 3's FrodoKEM-1344-AES). */
export const efrodo1344 = frodoKem1344(false, "aes");
