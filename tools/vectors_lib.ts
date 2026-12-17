// What the vector generators share (tools/vectors.ts and its parts): a source of fixed randomness (SHAKE256 of a name), and
// what no WebCrypto takes from outside made from it: P-384 keys from their scalar, RSA keys from their primes, RSA-OAEP
// with its seed, RSA-PSS with its salt, ECDSA with its k (and ML-DSA-87 with its rnd, which the library takes); a party's
// keys as suite.ts holds them; and a signature as suite.ts makes it, with its randomness from the source.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { sha384, sha512 } from "@noble/hashes/sha2.js";
import { shake256 } from "@noble/hashes/sha3.js";
import { b64, concat, utf8 } from "../src/core/bytes.ts";
import { fp, hash2, id, parseAgreeSet, parseSignSet, type Party, signedBytes, SIZE } from "../src/core/suite.ts";

export const bytes = (size: number, first: number) => Uint8Array.from({ length: size }, (_, i) => first + i);

export const drawn = (name: string, n: number): Uint8Array => shake256(utf8.encode(`io/6 vectors ${name}`), { dkLen: n });

export const big = (b: Uint8Array): bigint => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
export const be = (v: bigint, n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => Number((v >> BigInt(8 * (n - 1 - i))) & 0xffn));
export const mod = (a: bigint, m: bigint): bigint => ((a % m) + m) % m;
export const xor = (a: Uint8Array, b: Uint8Array): Uint8Array => a.map((x, i) => x ^ b[i]);

export function pow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  for (b %= m; e > 0n; e >>= 1n, b = b * b % m) if (e & 1n) r = r * b % m;
  return r;
}

export function inv(a: bigint, m: bigint): bigint {
  let [r0, r1, s0, s1] = [mod(a, m), m, 1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1, s0, s1] = [r1, r0 - q * r1, s1, s0 - q * s1];
  }
  return mod(s0, m);
}

// P-384 (FIPS 186-5): the field's prime, the group's order, the base point; affine points, null the point at infinity.
export const P = (1n << 384n) - (1n << 128n) - (1n << 96n) + (1n << 32n) - 1n;
export const N = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
export type Point = [bigint, bigint] | null;
const G: Point = [
  0xaa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab7n,
  0x3617de4a96262c6f5d9e98bf9292dc29f8f41dbd289a147ce9da3113b5f0b8c00a60b1ce1d7e819d7a431d7c90ea0e5fn,
];

export function add(a: Point, b: Point): Point {
  if (!a || !b) return a ?? b;
  if (a[0] === b[0] && mod(a[1] + b[1], P) === 0n) return null;
  const l = a[0] === b[0] ? mod(3n * a[0] * a[0] - 3n, P) * inv(2n * a[1], P) : mod(b[1] - a[1], P) * inv(b[0] - a[0], P);
  const x = mod(l * l - a[0] - b[0], P);
  return [x, mod(l * (a[0] - x) - a[1], P)];
}

export function times(k: bigint, p: Point): Point {
  let r: Point = null;
  for (; k > 0n; k >>= 1n, p = add(p, p)) if (k & 1n) r = add(r, p);
  return r;
}

/** A P-384 private scalar (1 to n - 1) from the source. */
export function scalar(name: string): bigint {
  for (let i = 0;; i++) {
    const d = big(drawn(i ? `${name} ${i}` : name, 48));
    if (d > 0n && d < N) return d;
  }
}

export const pointOf = (d: bigint): Uint8Array => {
  const [x, y] = times(d, G)!;
  return concat(Uint8Array.of(4), be(x, 48), be(y, 48));
};

export function ecKey(d: bigint, name: "ECDH" | "ECDSA"): Promise<CryptoKey> {
  const p = pointOf(d);
  const jwk = { kty: "EC", crv: "P-384", x: b64(p.subarray(1, 49)), y: b64(p.subarray(49)), d: b64(be(d, 48)), ext: true };
  return crypto.subtle.importKey("jwk", jwk, { name, namedCurve: "P-384" }, true, [name === "ECDH" ? "deriveBits" : "sign"]);
}

/** ECDSA P-384 with SHA-384 and the k given, s at most half the order (as suite.ts signs): r || s. */
export function ecdsa(d: bigint, msg: Uint8Array, k: bigint): Uint8Array {
  const r = mod(times(k, G)![0], N), s = mod(inv(k, N) * (big(sha384(msg)) + r * d), N);
  if (r === 0n || s === 0n) throw new Error("vectors: another k");
  return concat(be(r, 48), be(s > N >> 1n ? N - s : s, 48));
}

// RSA-4096 with e = 65537: two primes of 2,048 bits (the top two bits set) from the source, by trial division and
// Miller-Rabin to twenty bases.
export const E = 65537n;
const SMALL: bigint[] = [];
for (let n = 3n; n < 2000n; n += 2n) if (SMALL.every((p) => n % p !== 0n)) SMALL.push(n);

export function prime(n: bigint): boolean {
  if (SMALL.some((p) => n % p === 0n)) return false;
  let d = n - 1n, r = 0;
  for (; !(d & 1n); r++) d >>= 1n;
  return SMALL.slice(0, 20).every((a) => {
    let x = pow(a, d, n);
    if (x === 1n || x === n - 1n) return true;
    for (let i = 1; i < r; i++) if ((x = x * x % n) === n - 1n) return true;
    return false;
  });
}

export interface Rsa {
  n: bigint;
  d: bigint;
  p: bigint;
  q: bigint;
}

export function rsaKey(name: string): Rsa {
  const source = shake256.create().update(utf8.encode(`io/6 vectors ${name}`));
  const next = (): bigint => {
    for (;;) {
      const b = source.xof(256);
      b[0] |= 0xc0;
      b[255] |= 1;
      const p = big(b);
      if (p % E !== 1n && prime(p)) return p;
    }
  };
  const p = next(), q = next();
  return { n: p * q, d: inv(E, (p - 1n) * (q - 1n)), p, q };
}

export function rsaImport(k: Rsa, alg: { name: string; hash: string }, use: KeyUsage): Promise<CryptoKey> {
  const uint = (v: bigint) => b64(be(v, Math.ceil(v.toString(16).length / 2)));
  const jwk = {
    kty: "RSA",
    n: uint(k.n),
    e: "AQAB",
    d: uint(k.d),
    p: uint(k.p),
    q: uint(k.q),
    dp: uint(k.d % (k.p - 1n)),
    dq: uint(k.d % (k.q - 1n)),
    qi: uint(inv(k.q, k.p)),
    ext: true,
  };
  return crypto.subtle.importKey("jwk", jwk, alg, true, [use]);
}

export function mgf1(hash: (x: Uint8Array) => Uint8Array, seed: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let c = 0, at = 0; at < n; c++) {
    const block = hash(concat(seed, be(BigInt(c), 4)));
    out.set(block.subarray(0, n - at), at);
    at += block.length;
  }
  return out;
}

/** RSAES-OAEP with SHA-384, MGF1-SHA-384 and no label (RFC 8017), with the seed given: 512 bytes. */
export function oaep(n: bigint, secret: Uint8Array, seed: Uint8Array): Uint8Array {
  const db = new Uint8Array(463);
  db.set(sha384(new Uint8Array(0)));
  db[430] = 1;
  db.set(secret, 431);
  const masked = xor(db, mgf1(sha384, seed, 463));
  return be(pow(big(concat(Uint8Array.of(0), xor(seed, mgf1(sha384, masked, 48)), masked)), E, n), 512);
}

/** RSASSA-PSS with SHA-512, MGF1-SHA-512 and the 64-byte salt given (RFC 8017): 512 bytes. */
export function pss(k: Rsa, msg: Uint8Array, salt: Uint8Array): Uint8Array {
  const h = sha512(concat(new Uint8Array(8), sha512(msg), salt));
  const db = new Uint8Array(447);
  db[382] = 1;
  db.set(salt, 383);
  const masked = xor(db, mgf1(sha512, h, 447));
  masked[0] &= 0x7f;
  return be(pow(big(concat(masked, h, Uint8Array.of(0xbc))), k.d, k.n), 512);
}

/** A party of the vectors: its keys from the source, as suite.ts holds them and as a file gives them (`where`: its paragraph). */
export async function makeParty(name: string, where: string) {
  const rsaSign = rsaKey(`${name} sign RSA-4096`), rsaAgree = rsaKey(`${name} agree RSA-4096`);
  const ecSign = scalar(`${name} sign P-384`), ecAgree = scalar(`${name} agree P-384`);
  const dsaSeed = drawn(`${name} sign ML-DSA-87`, 32), kemSeed = drawn(`${name} agree ML-KEM-1024`, 64);
  const signSet = parseSignSet(concat(be(rsaSign.n, SIZE.rsa), pointOf(ecSign), ml_dsa87.keygen(dsaSeed).publicKey));
  const agreeSet = parseAgreeSet(concat(be(rsaAgree.n, SIZE.rsa), pointOf(ecAgree), ml_kem1024.keygen(kemSeed).publicKey));
  const rsa = await rsaImport(rsaSign, { name: "RSA-PSS", hash: "SHA-512" }, "sign");
  const oaepKey = await rsaImport(rsaAgree, { name: "RSA-OAEP", hash: "SHA-384" }, "decrypt");
  const f = await fp(signSet.bytes, await hash2(agreeSet.bytes));
  const party: Party = {
    sign: { public: signSet, rsa, p384: await ecKey(ecSign, "ECDSA"), mldsa: { seed: dsaSeed.slice() } },
    agree: { public: agreeSet, rsa: oaepKey, p384: await ecKey(ecAgree, "ECDH"), mlkem: { seed: kemSeed.slice() } },
    fp: f,
    id: id(f),
  };
  const pkcs8 = async (k: CryptoKey) => b64(new Uint8Array(await crypto.subtle.exportKey("pkcs8", k)));
  const listed = {
    "§": where,
    name,
    "sign set": b64(signSet.bytes),
    "agree set": b64(agreeSet.bytes),
    fp: b64(f),
    id: b64(party.id),
    private: {
      "sign RSA-4096 (PKCS#8)": await pkcs8(rsa),
      "sign P-384 d": b64(be(ecSign, 48)),
      "sign ML-DSA-87 seed (ξ)": b64(dsaSeed),
      "agree RSA-4096 (PKCS#8)": await pkcs8(oaepKey),
      "agree P-384 d": b64(be(ecAgree, 48)),
      "agree ML-KEM-1024 seed (d || z)": b64(kemSeed),
    },
  };
  return { name, party, rsaSign, ecSign, dsaSeed, listed };
}
export type Made = Awaited<ReturnType<typeof makeParty>>;

/**
 * A signature as suite.ts makes it over signedBytes(domain, fp, msg): RSA-PSS || ECDSA || ML-DSA-87, with its salt, k
 * and rnd drawn from the source under `name` (the bytes signed, the three drawn, and the signature).
 */
export async function signAs(me: Made, domain: string, msg: Uint8Array, name: string) {
  const signed = await signedBytes(domain, me.party.fp, msg);
  const salt = drawn(`${name} signature: RSA-PSS salt`, 64), k = scalar(`${name} signature ECDSA k`);
  const rnd = drawn(`${name} signature: ML-DSA-87 rnd`, 32);
  const sig = concat(pss(me.rsaSign, signed, salt), ecdsa(me.ecSign, signed, k), ml_dsa87.sign(signed, ml_dsa87.keygen(me.dsaSeed).secretKey, { extraEntropy: rnd }));
  return { signed, salt, k, rnd, sig };
}
