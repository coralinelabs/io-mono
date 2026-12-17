// Revision 5's primitives (SPEC §2, block B08 of REV5-SPEC.md): the two key sets and their encodings; hash2, kdf2,
// mac2, aead2 and nonce; fp, id and code; what a key and a signature are; the three-part signature over M'; P-384 DH;
// Encap and Decap; the wrapping of a browser's script-held bytes; and a probe of what the runtime has of its own.
//
// One file for Deno, the app's browser bundle and a Cloudflare Worker: WebCrypto wherever the runtime has the
// algorithm, @noble/* where it does not, decided once (the probe below, started on first use). RSA-4096 and
// P-384 are always the runtime's own. What B08 refuses is refused here before any runtime is asked.
//
// Every size is in bytes. Every function that takes bytes reads them once and keeps no reference to the caller's.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha3_512 } from "@noble/hashes/sha3.js";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { slh_dsa_shake_256s } from "@noble/post-quantum/slh-dsa.js";
import { hqc5 } from "./hqc/hqc5.ts";

// ---------------------------------------------------------------------------------------------------------------
// Sizes

export const SIZE = Object.freeze({
  /** hash2's output, a fingerprint, a tag of mac2 */
  hash: 64,
  /** an id */
  id: 32,
  /** an RSA-4096 modulus, an RSA signature, an RSA-OAEP ciphertext */
  rsa: 512,
  /** a P-384 point, 0x04 || x || y */
  point: 97,
  /** a P-384 agreement, the x coordinate */
  dh: 48,
  /** an ML-DSA-87 public key */
  mldsaPublic: 2592,
  /** an ML-DSA-87 signature */
  mldsaSignature: 4627,
  /** an ML-KEM-1024 public key */
  mlkemPublic: 1568,
  /** an ML-KEM-1024 ciphertext */
  mlkemCiphertext: 1568,
  /** a sign set: RSA modulus || P-384 point || ML-DSA-87 key */
  signSet: 3201,
  /** an agree set: RSA modulus || P-384 point || ML-KEM-1024 key */
  agreeSet: 2177,
  /** a signature: RSA-PSS (512) || ECDSA r || s (96) || ML-DSA-87 (4,627) */
  signature: 5235,
  /** what Encap gives and Decap returns, for every algorithm */
  secret: 32,
  /** what aead2 adds to its plaintext: two tags of 16 */
  tags: 32,
  /** an HQC-5 public key and ciphertext */
  hqcPublic: 7237,
  hqcCiphertext: 14421,
  /** SLH-DSA-SHAKE-256s (name-only recovery): seed, public key, secret key, signature */
  slhSeed: 96,
  slhPublic: 64,
  slhSecret: 128,
  slhSignature: 29792,
});

// ---------------------------------------------------------------------------------------------------------------
// Small helpers (the module stands alone: bytes.ts is not needed by whoever takes only this)

const s = crypto.subtle;
// The lattice and ChaCha parts of WebCrypto that TypeScript's own types do not have yet.
type Alg = { name: string; [k: string]: unknown };
interface Modern {
  generateKey(alg: Alg, extractable: boolean, usages: string[]): Promise<CryptoKeyPair | CryptoKey>;
  importKey(format: string, data: BufferSource, alg: Alg, extractable: boolean, usages: string[]): Promise<CryptoKey>;
  exportKey(format: string, key: CryptoKey): Promise<ArrayBuffer>;
  encapsulateBits(alg: Alg, key: CryptoKey): Promise<{ ciphertext: ArrayBuffer; sharedKey: ArrayBuffer }>;
  decapsulateBits(alg: Alg, key: CryptoKey, ct: BufferSource): Promise<ArrayBuffer>;
}
const m = s as unknown as Modern;
const bs = (u: Uint8Array): BufferSource => u as BufferSource;
const u8 = (b: ArrayBuffer): Uint8Array => new Uint8Array(b);
const ascii = (t: string): Uint8Array => Uint8Array.from(t, (c) => c.charCodeAt(0));
export const random = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));

/** Encode an unsigned 64-bit integer big-endian (8 bytes). */
export function u64be(n: number | bigint): Uint8Array {
  let v: bigint;
  if (typeof n === "number") {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("suite: not a uint64");
    v = BigInt(n);
  } else if (typeof n === "bigint") {
    if (n < 0n || n > 0xffff_ffff_ffff_ffffn) throw new Error("suite: not a uint64");
    v = n;
  } else {
    throw new Error("suite: not a uint64");
  }
  const out = new Uint8Array(8);
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/**
 * Canonical length-prefixed tuple for Revision 5 signed/MACed/KDF inputs:
 * ASCII("io/5 " + domain + "\0") || u32be(len(f0)) || f0 || ...
 */
export function encodeTuple(domain: string, ...fields: Uint8Array[]): Uint8Array {
  if (typeof domain !== "string" || !/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(domain)) {
    throw new Error("suite: tuple domain must be non-empty printable ASCII");
  }
  const head = ascii(`io/5 ${domain}\0`);
  let total = head.length;
  for (const f of fields) {
    if (!(f instanceof Uint8Array) || f.length > 0xffff_ffff) throw new Error("suite: tuple field must be Uint8Array");
    total += 4 + f.length;
  }
  const out = new Uint8Array(total);
  out.set(head, 0);
  let at = head.length;
  for (const f of fields) {
    const len = f.length;
    out[at] = (len >>> 24) & 0xff;
    out[at + 1] = (len >>> 16) & 0xff;
    out[at + 2] = (len >>> 8) & 0xff;
    out[at + 3] = len & 0xff;
    at += 4;
    out.set(f, at);
    at += len;
  }
  return out;
}

function join(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) (out.set(p, at), at += p.length);
  return out;
}

function bytes(what: string, x: unknown, length?: number): Uint8Array {
  if (!(x instanceof Uint8Array) || (length !== undefined && x.length !== length)) {
    throw new Error(`suite: not ${what}${length === undefined ? "" : ` (${length} bytes)`}`);
  }
  return new Uint8Array(x);
}

function big(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

function b64(b: Uint8Array): string {
  let t = "";
  for (const x of b) t += String.fromCharCode(x);
  return btoa(t).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function unb64(t: string): Uint8Array {
  if (typeof t !== "string" || !/^[A-Za-z0-9_-]*$/.test(t)) throw new Error("suite: not base64url");
  const out = Uint8Array.from(atob(t.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - t.length % 4) % 4)), (c) => c.charCodeAt(0));
  if (b64(out) !== t) throw new Error("suite: not base64url in its one spelling");
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The probe: what this runtime has of its own

/** Which parts this runtime does natively (true) and which the library does (false). */
export interface Natives {
  /** `digest("SHA3-512")` */
  sha3: boolean;
  /** HMAC over SHA3-512 (`importKey(..., {name: "HMAC", hash: "SHA3-512"})`) */
  hmacSha3: boolean;
  /** ChaCha20-Poly1305 encrypt and decrypt, with additional data */
  chacha: boolean;
  /** ML-KEM-1024: generateKey, raw-public import and export, raw-seed import, encapsulateBits, decapsulateBits */
  mlkem: boolean;
  /** ML-DSA-87 with an empty context: generateKey, raw-public import and export, raw-seed import, sign, verify */
  mldsa: boolean;
  /** RSA-PSS and RSA-OAEP 4096, ECDSA and ECDH P-384, AES-256-GCM, HMAC and digest of SHA-512: never by library */
  classic: boolean;
}

async function yes(f: () => Promise<boolean>): Promise<boolean> {
  try {
    return await f();
  } catch {
    return false;
  }
}

// Hash/HMAC probe runs independently from asymmetric probes so unauthenticated M1 gate checks (mac2/hash2/kdf2)
// never execute private-key or lattice keygen operations.
type HashNatives = Pick<Natives, "sha3" | "hmacSha3">;
async function hashProbe(): Promise<HashNatives> {
  const k = Uint8Array.from({ length: 64 }, (_, i) => i), msg = ascii("io/5 probe");
  const [sha3, hmacSha3] = await Promise.all([
    yes(async () => same(u8(await s.digest("SHA3-512", bs(msg))), sha3_512(msg))),
    yes(async () => {
      const key = await s.importKey("raw", bs(k), { name: "HMAC", hash: "SHA3-512" }, false, ["sign"]);
      return same(u8(await s.sign("HMAC", key, bs(msg))), hmac(sha3_512, k, msg));
    }),
  ]);
  return { sha3, hmacSha3 };
}

// Each part is taken as the runtime's only where it gives the very bytes the library gives (or, for the randomized
// lattice operations, works both ways with it): a runtime that has an algorithm under another reading of it is no use.
async function probe(): Promise<Natives> {
  const k = Uint8Array.from({ length: 64 }, (_, i) => i), msg = ascii("io/5 probe");
  const [{ sha3, hmacSha3 }, chacha, mlkem, mldsa, classic] = await Promise.all([
    hashOnce(),
    yes(async () => {
      const key = await m.importKey("raw-secret", bs(k.subarray(0, 32)), { name: "ChaCha20-Poly1305" }, false, ["encrypt", "decrypt"]);
      const alg = { name: "ChaCha20-Poly1305", iv: k.subarray(0, 12), additionalData: k.subarray(1, 9) };
      const c = u8(await s.encrypt(alg as unknown as AesGcmParams, key, bs(msg)));
      return same(c, chacha20poly1305(k.subarray(0, 32), k.subarray(0, 12), k.subarray(1, 9)).encrypt(msg)) &&
        same(u8(await s.decrypt(alg as unknown as AesGcmParams, key, bs(c))), msg);
    }),
    yes(async () => {
      const seed = random(64), kp = ml_kem1024.keygen(seed);
      try {
        const priv = await m.importKey("raw-seed", bs(seed), { name: "ML-KEM-1024" }, false, ["decapsulateBits"]);
        const pair = await m.generateKey({ name: "ML-KEM-1024" }, false, ["encapsulateBits", "decapsulateBits"]) as CryptoKeyPair;
        const pub = await m.importKey("raw-public", bs(kp.publicKey), { name: "ML-KEM-1024" }, true, ["encapsulateBits"]);
        const e = await m.encapsulateBits({ name: "ML-KEM-1024" }, pub);
        const lib = ml_kem1024.encapsulate(u8(await m.exportKey("raw-public", pair.publicKey)));
        return same(u8(await m.decapsulateBits({ name: "ML-KEM-1024" }, priv, e.ciphertext)), u8(e.sharedKey)) &&
          same(u8(await m.decapsulateBits({ name: "ML-KEM-1024" }, pair.privateKey, bs(lib.cipherText))), lib.sharedSecret);
      } finally {
        seed.fill(0);
        kp.secretKey.fill(0);
      }
    }),
    yes(async () => {
      const seed = random(32), kp = ml_dsa87.keygen(seed);
      try {
        const priv = await m.importKey("raw-seed", bs(seed), { name: "ML-DSA-87" }, false, ["sign"]);
        const pub = await m.importKey("raw-public", bs(kp.publicKey), { name: "ML-DSA-87" }, true, ["verify"]);
        const pair = await m.generateKey({ name: "ML-DSA-87" }, false, ["sign", "verify"]) as CryptoKeyPair;
        const sig = u8(await s.sign({ name: "ML-DSA-87" }, priv, bs(msg)));
        return sig.length === SIZE.mldsaSignature && ml_dsa87.verify(sig, msg, kp.publicKey) &&
          await s.verify({ name: "ML-DSA-87" }, pub, bs(ml_dsa87.sign(msg, kp.secretKey)), bs(msg)) &&
          u8(await m.exportKey("raw-public", pair.publicKey)).length === SIZE.mldsaPublic;
      } finally {
        seed.fill(0);
        kp.secretKey.fill(0);
      }
    }),
    yes(async () => {
      const [rp, ro] = await Promise.all([
        s.generateKey({ name: "RSA-PSS", hash: "SHA-512", modulusLength: 4096, publicExponent: Uint8Array.of(1, 0, 1) }, false, ["sign", "verify"]) as Promise<CryptoKeyPair>,
        s.generateKey({ name: "RSA-OAEP", hash: "SHA-384", modulusLength: 4096, publicExponent: Uint8Array.of(1, 0, 1) }, false, ["encrypt", "decrypt"]) as Promise<CryptoKeyPair>,
        s.generateKey({ name: "ECDH", namedCurve: "P-384" }, false, ["deriveBits"]),
        s.generateKey({ name: "ECDSA", namedCurve: "P-384" }, false, ["sign"]),
        s.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]),
      ]);
      const psig = u8(await s.sign({ name: "RSA-PSS", saltLength: 64 }, rp.privateKey, bs(msg)));
      const pok = psig.length === SIZE.rsa && await s.verify({ name: "RSA-PSS", saltLength: 64 }, rp.publicKey, bs(psig), bs(msg));
      const oct = u8(await s.encrypt({ name: "RSA-OAEP" }, ro.publicKey, bs(msg)));
      const ook = oct.length === SIZE.rsa && same(u8(await s.decrypt({ name: "RSA-OAEP" }, ro.privateKey, bs(oct))), msg);
      const key = await s.importKey("raw", bs(k), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
      return pok && ook && u8(await s.sign("HMAC", key, bs(msg))).length === 64 && u8(await s.digest("SHA-512", bs(msg))).length === 64;
    }),
  ]);
  return { sha3, hmacSha3, chacha, mlkem, mldsa, classic };
}

// (started on first use, not when the module loads: a Cloudflare Worker allows no random bytes and no crypto at the
// global scope, and a probe made there would find nothing)
let hashProbed: Promise<HashNatives> | undefined, probed: Promise<Natives> | undefined, forced: Partial<Omit<Natives, "classic">> | undefined;
const hashOnce = (): Promise<HashNatives> => hashProbed ??= hashProbe();
const hashPaths = async (): Promise<HashNatives> => {
  const p = await hashOnce();
  return forced ? { sha3: forced.sha3 ?? p.sha3, hmacSha3: forced.hmacSha3 ?? p.hmacSha3 } : p;
};
const once = (): Promise<Natives> => probed ??= probe();
const paths = async (): Promise<Natives> => {
  const p = await once();
  return forced ? { ...p, ...forced } : p;
};

/**
 * What this runtime has, probed once (the first use of this module starts it) by trying each
 * algorithm on a key made for the probe. Every later call gives the same answer. `classic` false means this runtime
 * cannot hold Io's keys at all: nothing here falls back for RSA or P-384.
 */
export async function natives(): Promise<Natives> {
  return await paths();
}

/**
 * For tests and the vectors page only: decide the paths instead of the probe (each part named false goes by the
 * library, each named true by the runtime). Keys made under one choice keep working under the other only where they
 * are of the same kind (a `Lattice` says which it is).
 */
export function usePaths(given: Partial<Omit<Natives, "classic">>): void {
  forced = Object.keys(given).length ? { ...given } : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Two of everything

async function sha512(x: Uint8Array): Promise<Uint8Array> {
  return u8(await s.digest("SHA-512", bs(x)));
}

async function sha3(x: Uint8Array): Promise<Uint8Array> {
  return (await hashPaths()).sha3 ? u8(await s.digest("SHA3-512", bs(x))) : sha3_512(x);
}

// HMAC with a key of zero length is HMAC with a key of zeros (RFC 2104 pads the key to the block): WebCrypto refuses
// an empty key, so it is given 64 zero bytes, which pad the same in both hashes' blocks.
const keyed = (key: Uint8Array): Uint8Array => key.length === 0 ? new Uint8Array(64) : key;

async function hmac512(key: Uint8Array, x: Uint8Array): Promise<Uint8Array> {
  const k = await s.importKey("raw", bs(keyed(key)), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  return u8(await s.sign("HMAC", k, bs(x)));
}

async function hmac3(key: Uint8Array, x: Uint8Array): Promise<Uint8Array> {
  if (!(await hashPaths()).hmacSha3) return hmac(sha3_512, keyed(key), x);
  const k = await s.importKey("raw", bs(keyed(key)), { name: "HMAC", hash: "SHA3-512" }, false, ["sign"]);
  return u8(await s.sign("HMAC", k, bs(x)));
}

/** RFC 5869 over one HMAC of 64-byte output: extract, then expand to n bytes. */
async function hkdf(mac: (k: Uint8Array, x: Uint8Array) => Promise<Uint8Array>, salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, n: number): Promise<Uint8Array> {
  const prk = await mac(salt, ikm), out = new Uint8Array(n);
  let t: Uint8Array = new Uint8Array(0);
  try {
    for (let i = 1, at = 0; at < n; i++, at += 64) {
      const prev = t;
      const step = join(prev, info, Uint8Array.of(i));
      try {
        t = await mac(prk, step);
      } finally {
        step.fill(0);
        prev.fill(0);
      }
      out.set(t.subarray(0, Math.min(64, n - at)), at);
    }
    return out;
  } catch (e) {
    out.fill(0);
    throw e;
  } finally {
    prk.fill(0);
    t.fill(0);
  }
}

/** hash2(x) = SHA-512(x)[0..32] || SHA3-512(x)[0..32]: 64 bytes. */
export async function hash2(x: Uint8Array): Promise<Uint8Array> {
  const v = bytes("bytes", x);
  const [a, b] = await Promise.all([sha512(v), sha3(v)]);
  return join(a.subarray(0, 32), b.subarray(0, 32));
}

/**
 * kdf2(key, input, label, n) = HKDF-SHA-512(salt: key, ikm: input, info: label, n) xor HKDF-SHA3-512(the same): n
 * bytes. HKDF is RFC 5869's (HMAC over SHA3-512 has that hash's block of 72 bytes). `label` is ASCII, with no end mark;
 * an `input` written "" is empty bytes. `key` may be of any length. `n` is from 1 to 16,320 (255 blocks of 64);
 * anything else throws.
 */
export async function kdf2(key: Uint8Array, input: Uint8Array, label: string, n: number): Promise<Uint8Array> {
  const k = bytes("a key", key), x = bytes("an input", input);
  try {
    if (typeof label !== "string" || !/^[\x20-\x7e]*$/.test(label)) throw new Error("suite: a label is ASCII");
    if (!Number.isSafeInteger(n) || n < 1 || n > 255 * 64) throw new Error("suite: kdf2 makes 1 to 16,320 bytes");
    const info = ascii(label);
    // (both halves by RFC 5869's two steps over HMAC: the runtime's HKDF has no SHA-3, and one way for both is one way)
    const [a, b] = await Promise.all([hkdf(hmac512, k, x, info, n), hkdf(hmac3, k, x, info, n)]);
    try {
      for (let i = 0; i < n; i++) a[i] ^= b[i];
      return a;
    } finally {
      b.fill(0);
    }
  } finally {
    k.fill(0);
    x.fill(0);
  }
}

/** mac2(key, m) = HMAC-SHA-512(key[0..32], m)[0..32] || HMAC-SHA3-512(key[32..64], m)[0..32]: 64 bytes. `key` is 64 bytes. */
export async function mac2(key: Uint8Array, msg: Uint8Array): Promise<Uint8Array> {
  const k = bytes("a key of mac2", key, 64), x = bytes("bytes", msg);
  try {
    const [a, b] = await Promise.all([hmac512(k.subarray(0, 32), x), hmac3(k.subarray(32), x)]);
    return join(a.subarray(0, 32), b.subarray(0, 32));
  } finally {
    k.fill(0);
  }
}

/**
 * Whether two byte strings are the same, in time that depends on their lengths only (lengths are public). For tags,
 * hashes, fingerprints: never `===` on their b64.
 */
export function same(a: Uint8Array, b: Uint8Array): boolean {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

/** nonce(n) = 0x00000000 || n as a big-endian u64: 12 bytes. `n` is a whole number from 0 to 2^64 - 1. */
export function nonce(n: number | bigint): Uint8Array {
  const v = typeof n === "bigint" ? n : Number.isSafeInteger(n) ? BigInt(n) : -1n;
  if (v < 0n || v >= 1n << 64n) throw new Error("suite: a nonce's count is from 0 to 2^64 - 1");
  const out = new Uint8Array(12);
  new DataView(out.buffer).setBigUint64(4, v);
  return out;
}

async function chachaKey(key: Uint8Array): Promise<CryptoKey> {
  return await m.importKey("raw-secret", bs(key), { name: "ChaCha20-Poly1305" }, false, ["encrypt", "decrypt"]);
}

async function aesKey(key: Uint8Array): Promise<CryptoKey> {
  return await s.importKey("raw", bs(key), "AES-GCM", false, ["encrypt", "decrypt"]);
}

/**
 * aead2(key, n, ad, pt) = AES-256-GCM(key[32..64], nonce(n), ad, ChaCha20-Poly1305(key[0..32], nonce(n), ad, pt)):
 * pt.length + 32 bytes. `key` is 64 bytes. The caller sees to it that no key meets an `n` twice.
 */
export async function aead2Seal(key: Uint8Array, n: number | bigint, ad: Uint8Array, pt: Uint8Array): Promise<Uint8Array> {
  const k = bytes("a key of aead2", key, 64), iv = nonce(n), a = bytes("additional data", ad), p = bytes("a plaintext", pt);
  try {
    let inner: Uint8Array;
    if ((await paths()).chacha) {
      inner = u8(await s.encrypt({ name: "ChaCha20-Poly1305", iv, additionalData: a } as unknown as AesGcmParams, await chachaKey(k.subarray(0, 32)), bs(p)));
    } else inner = chacha20poly1305(k.subarray(0, 32), iv, a).encrypt(p);
    const out = u8(await s.encrypt({ name: "AES-GCM", iv: bs(iv), additionalData: bs(a) }, await aesKey(k.subarray(32)), bs(inner)));
    inner.fill(0);
    return out;
  } finally {
    k.fill(0);
    p.fill(0);
  }
}

/**
 * aead2's inverse: the plaintext (c.length - 32 bytes), or a throw ("aead2: does not open") when either tag fails, or
 * `c` is shorter than 32 bytes. Fails closed: nothing of the plaintext is given out before both tags have held (the
 * outer is checked by AES-GCM before any inner byte exists; the inner by ChaCha20-Poly1305 before any plaintext does).
 */
export async function aead2Open(key: Uint8Array, n: number | bigint, ad: Uint8Array, c: Uint8Array): Promise<Uint8Array> {
  const k = bytes("a key of aead2", key, 64), iv = nonce(n), a = bytes("additional data", ad), x = bytes("a box", c);
  let inner: Uint8Array | undefined;
  try {
    if (x.length < SIZE.tags) throw new Error();
    inner = u8(await s.decrypt({ name: "AES-GCM", iv: bs(iv), additionalData: bs(a) }, await aesKey(k.subarray(32)), bs(x)));
    if ((await paths()).chacha) {
      return u8(await s.decrypt({ name: "ChaCha20-Poly1305", iv, additionalData: a } as unknown as AesGcmParams, await chachaKey(k.subarray(0, 32)), bs(inner)));
    }
    return chacha20poly1305(k.subarray(0, 32), iv, a).decrypt(inner);
  } catch {
    throw new Error("aead2: does not open");
  } finally {
    k.fill(0);
    inner?.fill(0);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What a key is: the public sets, parsed with B08's edge rules

/** A sign set, parsed: its bytes whole (3,201) and its three keys. */
export interface SignPublic {
  bytes: Uint8Array;
  /** RSA-4096 modulus, big-endian, 512 bytes, highest and lowest bit set (the exponent is 65537, written nowhere) */
  rsa: Uint8Array;
  /** P-384 point, 0x04 || x || y, 97 bytes, on the curve */
  p384: Uint8Array;
  /** ML-DSA-87 public key, 2,592 bytes */
  mldsa: Uint8Array;
}

/** An agree set, parsed: its bytes whole (2,177) and its three keys. */
export interface AgreePublic {
  bytes: Uint8Array;
  /** RSA-4096 modulus (RSA-OAEP with SHA-384), as in a sign set */
  rsa: Uint8Array;
  /** P-384 point (ECDH), as in a sign set */
  p384: Uint8Array;
  /** ML-KEM-1024 public key, 1,568 bytes passing FIPS 203's modulus check */
  mlkem: Uint8Array;
}

// P-384 (FIPS 186-5 / SEC 2): the field's prime, the curve's b (a = -3), the group's order.
const P = (1n << 384n) - (1n << 128n) - (1n << 96n) + (1n << 32n) - 1n;
const B = 0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn;
const N = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;

/** Whether `m` is an RSA modulus as B08 has it: 512 bytes, its highest and its lowest bit set. */
export function isRsaModulus(mod: Uint8Array): boolean {
  return mod instanceof Uint8Array && mod.length === SIZE.rsa && (mod[0] & 0x80) !== 0 && (mod[SIZE.rsa - 1] & 1) === 1;
}

/** Whether `p` is a P-384 point as B08 has it: 97 bytes, 0x04, x and y each below the field's prime, y² = x³ - 3x + b. */
export function isP384Point(p: Uint8Array): boolean {
  if (!(p instanceof Uint8Array) || p.length !== SIZE.point || p[0] !== 4) return false;
  const x = big(p.subarray(1, 49)), y = big(p.subarray(49));
  return x < P && y < P && (y * y) % P === (((x * x % P) * x - 3n * x + B) % P + P) % P;
}

/** Whether `k` is an ML-KEM-1024 key: 1,568 bytes, each of its 1,024 numbers of 12 bits below q = 3,329 (FIPS 203 §7.2). */
export function isMlKemKey(k: Uint8Array): boolean {
  if (!(k instanceof Uint8Array) || k.length !== SIZE.mlkemPublic) return false;
  // (a public key: whatever its numbers are, nothing here is secret; no branch inside the loop all the same)
  let bad = 0;
  for (let i = 0; i < 1536; i += 3) {
    const low = k[i] | ((k[i + 1] & 0x0f) << 8), high = (k[i + 1] >> 4) | (k[i + 2] << 4);
    bad |= ((3328 - low) | (3328 - high)) >>> 31;
  }
  return bad === 0;
}

/** Whether `k` is an ML-DSA-87 key: 2,592 bytes. */
export function isMlDsaKey(k: Uint8Array): boolean {
  return k instanceof Uint8Array && k.length === SIZE.mldsaPublic;
}

/** A sign set's 3,201 bytes, parsed; throws ("not a sign set") unless each key is what a key is. */
export function parseSignSet(set: Uint8Array): SignPublic {
  if (!(set instanceof Uint8Array) || set.length !== SIZE.signSet) throw new Error("suite: not a sign set");
  const b = new Uint8Array(set), rsa = b.slice(0, 512), p384 = b.slice(512, 609), mldsa = b.slice(609);
  if (!isRsaModulus(rsa) || !isP384Point(p384) || !isMlDsaKey(mldsa)) throw new Error("suite: not a sign set");
  return { bytes: b, rsa, p384, mldsa };
}

/** An agree set's 2,177 bytes, parsed; throws ("not an agree set") unless each key is what a key is. */
export function parseAgreeSet(set: Uint8Array): AgreePublic {
  if (!(set instanceof Uint8Array) || set.length !== SIZE.agreeSet) throw new Error("suite: not an agree set");
  const b = new Uint8Array(set), rsa = b.slice(0, 512), p384 = b.slice(512, 609), mlkem = b.slice(609);
  if (!isRsaModulus(rsa) || !isP384Point(p384) || !isMlKemKey(mlkem)) throw new Error("suite: not an agree set");
  return { bytes: b, rsa, p384, mlkem };
}

// The runtime's keys from the public bytes (each already held to B08's rule by whoever calls these).
const PSS = { name: "RSA-PSS", hash: "SHA-512" }, OAEP = { name: "RSA-OAEP", hash: "SHA-384" };
const ECDSA = { name: "ECDSA", namedCurve: "P-384" }, ECDH = { name: "ECDH", namedCurve: "P-384" };
const E65537 = Uint8Array.of(1, 0, 1);

function rsaPublic(mod: Uint8Array, alg: typeof PSS | typeof OAEP): Promise<CryptoKey> {
  const usage = alg === PSS ? "verify" : "encrypt";
  return s.importKey("jwk", { kty: "RSA", n: b64(mod), e: "AQAB", ext: true }, alg, true, [usage]);
}

function pointPublic(p: Uint8Array, alg: typeof ECDSA | typeof ECDH): Promise<CryptoKey> {
  return s.importKey("raw", bs(p), alg, true, alg === ECDSA ? ["verify"] : []);
}

async function modulusOf(key: CryptoKey): Promise<Uint8Array> {
  const jwk = await s.exportKey("jwk", key);
  if (jwk.e !== "AQAB") throw new Error("suite: an RSA key's exponent is 65537");
  const n = unb64(jwk.n ?? "");
  if (!isRsaModulus(n)) throw new Error("suite: not an RSA-4096 modulus");
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// Private halves

/**
 * A lattice private key (ML-DSA-87 or ML-KEM-1024), in one of three forms:
 * - `native`: the runtime's own CryptoKey, not extractable;
 * - `wrapped`: the library's, its FIPS seed (ML-DSA-87: ξ, 32 bytes; ML-KEM-1024: d || z, 64 bytes) encrypted by
 *   `wrap` under `under` (a long-lived key in a browser that lacks the algorithm);
 * - `seed`: the library's, the seed in the script's memory (a fresh key, which lives for one exchange).
 */
// SPEC?: what the library keeps of a lattice key (wrapped in a browser) is its FIPS seed, not the expanded secret key.
export type Lattice = { native: CryptoKey } | { wrapped: Uint8Array; under: CryptoKey; pub: Uint8Array } | { seed: Uint8Array };

/** A party's sign set: the public bytes and the three private halves (RSA-PSS, ECDSA P-384, ML-DSA-87). */
export interface SignSet {
  public: SignPublic;
  rsa: CryptoKey;
  p384: CryptoKey;
  mldsa: Lattice;
}

/** A party's agree set: the public bytes and the three private halves (RSA-OAEP, ECDH P-384, ML-KEM-1024). */
export interface AgreeSet {
  public: AgreePublic;
  rsa: CryptoKey;
  p384: CryptoKey;
  mlkem: Lattice;
}

/**
 * A party: its two sets, its fingerprint (64) and its id (32). Every CryptoKey in it is non-extractable, and the whole
 * is structured-cloneable: a browser keeps it in IndexedDB as it is.
 */
export interface Party {
  sign: SignSet;
  agree: AgreeSet;
  fp: Uint8Array;
  id: Uint8Array;
}

/**
 * A party's private halves as the computer writes them once (mode 0600 is the writer's), each PKCS#8 in b64, and its
 * two public sets in b64. Lattice keys are PKCS#8 of their seed form.
 */
// SPEC?: B08 names the file (`root.key`, the daemon's in its folder) but not its form: this object, as JSON, is taken.
export interface StoredParty {
  v: 5;
  sign: { public: string; rsa: string; p384: string; mldsa: string };
  agree: { public: string; rsa: string; p384: string; mlkem: string };
}

// PKCS#8 of a lattice key in its seed form alone (RFC 9881 / RFC 9935): a fixed head, then the seed.
// SPEC?: B08 says "written once as PKCS#8"; the seed-only form is taken (the one Deno writes), and no other is read.
const P8_MLDSA = Uint8Array.of(0x30, 0x34, 2, 1, 0, 0x30, 0x0b, 6, 9, 0x60, 0x86, 0x48, 1, 0x65, 3, 4, 3, 0x13, 4, 0x22, 0x80, 0x20);
const P8_MLKEM = Uint8Array.of(0x30, 0x54, 2, 1, 0, 0x30, 0x0b, 6, 9, 0x60, 0x86, 0x48, 1, 0x65, 3, 4, 4, 3, 4, 0x42, 0x80, 0x40);

function seedOfP8(p8: Uint8Array, head: Uint8Array, length: number): Uint8Array {
  if (p8.length !== head.length + length || !same(p8.subarray(0, head.length), head)) throw new Error("suite: not a lattice key in its seed form");
  return p8.slice(head.length);
}

const latticeAad = (alg: "ML-DSA-87" | "ML-KEM-1024", pub: Uint8Array): Uint8Array =>
  encodeTuple("lattice-seed", ascii(alg), pub);

async function seedOf(l: Lattice, alg: "ML-DSA-87" | "ML-KEM-1024"): Promise<Uint8Array> {
  if ("seed" in l) return new Uint8Array(l.seed);
  if ("wrapped" in l) return await unwrap(l.under, l.wrapped, latticeAad(alg, l.pub));
  throw new Error("suite: a native lattice key has no seed here");
}

async function lattice(
  seed: Uint8Array,
  alg: "ML-DSA-87" | "ML-KEM-1024",
  pub: Uint8Array,
  native: boolean,
  wrapping?: CryptoKey,
): Promise<Lattice> {
  try {
    if (native) {
      const usage = alg === "ML-DSA-87" ? ["sign"] : ["decapsulateBits"];
      const key = await m.importKey("raw-seed", bs(seed), { name: alg }, false, usage);
      return { native: key };
    }
    if (!wrapping) throw new Error(`suite: this runtime has no ${alg} of its own, and no wrapping key was given`);
    const p = new Uint8Array(pub);
    const wrapped = await wrap(wrapping, seed, latticeAad(alg, p));
    return { wrapped, under: wrapping, pub: p };
  } finally {
    seed.fill(0);
  }
}

async function made(sign: SignSet, agree: AgreeSet): Promise<Party> {
  const f = await fp(sign.public.bytes, await hash2(agree.public.bytes));
  return { sign, agree, fp: f, id: id(f) };
}

/**
 * A new party, every private half non-extractable (a browser's). Lattice keys are the runtime's own where it has
 * them; otherwise the library's, wrapped under `wrapping` (made by `makeWrapping`; required then, else it throws).
 * RSA-4096 keys take from a tenth of a second to a few seconds each.
 */
export async function makeParty(opts: { wrapping?: CryptoKey } = {}): Promise<Party> {
  const has = await paths();
  const rsa = (alg: typeof PSS | typeof OAEP, use: KeyUsage[]) =>
    s.generateKey({ ...alg, modulusLength: 4096, publicExponent: E65537 }, false, use) as Promise<CryptoKeyPair>;
  const [rs, ra, ps, pa] = await Promise.all([
    rsa(PSS, ["sign", "verify"]),
    rsa(OAEP, ["encrypt", "decrypt"]),
    s.generateKey(ECDSA, false, ["sign", "verify"]) as Promise<CryptoKeyPair>,
    s.generateKey(ECDH, false, ["deriveBits"]) as Promise<CryptoKeyPair>,
  ]);
  let mldsa: Lattice, mldsaPub: Uint8Array, mlkem: Lattice, mlkemPub: Uint8Array;
  if (has.mldsa) {
    const k = await m.generateKey({ name: "ML-DSA-87" }, false, ["sign", "verify"]) as CryptoKeyPair;
    mldsa = { native: k.privateKey };
    mldsaPub = u8(await m.exportKey("raw-public", k.publicKey));
  } else {
    const seed = random(32);
    try {
      const kp = ml_dsa87.keygen(seed);
      mldsaPub = kp.publicKey;
      kp.secretKey.fill(0);
      mldsa = await lattice(seed, "ML-DSA-87", mldsaPub, false, opts.wrapping);
    } finally {
      seed.fill(0);
    }
  }
  if (has.mlkem) {
    const k = await m.generateKey({ name: "ML-KEM-1024" }, false, ["encapsulateBits", "decapsulateBits"]) as CryptoKeyPair;
    mlkem = { native: k.privateKey };
    mlkemPub = u8(await m.exportKey("raw-public", k.publicKey));
  } else {
    const seed = random(64);
    try {
      const kp = ml_kem1024.keygen(seed);
      mlkemPub = kp.publicKey;
      kp.secretKey.fill(0);
      mlkem = await lattice(seed, "ML-KEM-1024", mlkemPub, false, opts.wrapping);
    } finally {
      seed.fill(0);
    }
  }
  const raw = async (k: CryptoKey) => u8(await s.exportKey("raw", k));
  const sign: SignSet = {
    public: parseSignSet(join(await modulusOf(rs.publicKey), await raw(ps.publicKey), mldsaPub)),
    rsa: rs.privateKey,
    p384: ps.privateKey,
    mldsa,
  };
  const agree: AgreeSet = {
    public: parseAgreeSet(join(await modulusOf(ra.publicKey), await raw(pa.publicKey), mlkemPub)),
    rsa: ra.privateKey,
    p384: pa.privateKey,
    mlkem,
  };
  return await made(sign, agree);
}

/**
 * A new party for the computer: made extractable once, written out as `stored` (to be put in a file of mode 0600 by
 * the caller), and the `party` given back already loaded from it, non-extractable, as `loadParty` would.
 */
export async function makeStoredParty(opts: { wrapping?: CryptoKey } = {}): Promise<{ party: Party; stored: StoredParty }> {
  const rsa = (alg: typeof PSS | typeof OAEP, use: KeyUsage[]) =>
    s.generateKey({ ...alg, modulusLength: 4096, publicExponent: E65537 }, true, use) as Promise<CryptoKeyPair>;
  const [rs, ra, ps, pa] = await Promise.all([
    rsa(PSS, ["sign", "verify"]),
    rsa(OAEP, ["encrypt", "decrypt"]),
    s.generateKey(ECDSA, true, ["sign", "verify"]) as Promise<CryptoKeyPair>,
    s.generateKey(ECDH, true, ["deriveBits"]) as Promise<CryptoKeyPair>,
  ]);
  // (the lattice keys from seeds drawn here: their PKCS#8 is the seed behind a fixed head, the same on every runtime)
  const dsaSeed = random(32), kemSeed = random(64);
  const raw = async (k: CryptoKey) => u8(await s.exportKey("raw", k));
  const p8 = async (k: CryptoKey) => {
    const buf = u8(await s.exportKey("pkcs8", k));
    try {
      return b64(buf);
    } finally {
      buf.fill(0);
    }
  };
  let stored: StoredParty;
  try {
    const dsaKp = ml_dsa87.keygen(dsaSeed);
    dsaKp.secretKey.fill(0);
    const kemKp = ml_kem1024.keygen(kemSeed);
    kemKp.secretKey.fill(0);
    const dsaP8 = join(P8_MLDSA, dsaSeed), kemP8 = join(P8_MLKEM, kemSeed);
    try {
      stored = {
        v: 5,
        sign: {
          public: b64(join(await modulusOf(rs.publicKey), await raw(ps.publicKey), dsaKp.publicKey)),
          rsa: await p8(rs.privateKey),
          p384: await p8(ps.privateKey),
          mldsa: b64(dsaP8),
        },
        agree: {
          public: b64(join(await modulusOf(ra.publicKey), await raw(pa.publicKey), kemKp.publicKey)),
          rsa: await p8(ra.privateKey),
          p384: await p8(pa.privateKey),
          mlkem: b64(kemP8),
        },
      };
    } finally {
      dsaP8.fill(0);
      kemP8.fill(0);
    }
  } finally {
    dsaSeed.fill(0);
    kemSeed.fill(0);
  }
  return { party: await loadParty(stored, opts), stored };
}

/**
 * A stored party loaded: each private half imported non-extractable, and checked to be the one its public set names
 * (each signing key signs and the public key verifies; each agreeing key agrees, decrypts or decapsulates as its
 * public key has it), so a file put together from two parties fails here. Throws on any mismatch or edge rule.
 * Where the runtime lacks a lattice algorithm, its seed is taken from the PKCS#8 and wrapped under `wrapping`.
 */
export async function loadParty(stored: StoredParty, opts: { wrapping?: CryptoKey } = {}): Promise<Party> {
  const x = stored;
  if (!x || typeof x !== "object" || x.v !== 5 || !x.sign || !x.agree) throw new Error("suite: not a stored party");
  const has = await paths();
  const imp = async (p8: string, alg: object, use: KeyUsage[]) => {
    const rawP8 = unb64(p8);
    try {
      return await s.importKey("pkcs8", bs(rawP8), alg as RsaHashedImportParams, false, use);
    } finally {
      rawP8.fill(0);
    }
  };
  const signPub = parseSignSet(unb64(x.sign.public)), agreePub = parseAgreeSet(unb64(x.agree.public));
  const dsaP8 = unb64(x.sign.mldsa), kemP8 = unb64(x.agree.mlkem);
  let sign: SignSet, agree: AgreeSet;
  try {
    sign = {
      public: signPub,
      rsa: await imp(x.sign.rsa, PSS, ["sign"]),
      p384: await imp(x.sign.p384, ECDSA, ["sign"]),
      mldsa: await lattice(seedOfP8(dsaP8, P8_MLDSA, 32), "ML-DSA-87", signPub.mldsa, has.mldsa, opts.wrapping),
    };
    agree = {
      public: agreePub,
      rsa: await imp(x.agree.rsa, OAEP, ["decrypt"]),
      p384: await imp(x.agree.p384, ECDH, ["deriveBits"]),
      mlkem: await lattice(seedOfP8(kemP8, P8_MLKEM, 64), "ML-KEM-1024", agreePub.mlkem, has.mlkem, opts.wrapping),
    };
  } finally {
    dsaP8.fill(0);
    kemP8.fill(0);
  }
  const party = await made(sign, agree);
  // the private halves are the ones the public sets name: each one used, and checked against its public key
  const probe = random(32);
  if (!await verify(signPub.bytes, await hash2(agreePub.bytes), "probe", probe, await sign_(party, "probe", probe))) {
    throw new Error("suite: a stored sign set does not sign as the keys it names");
  }
  const e = await freshP384(), r = await encapRsa(agreePub.rsa), l = await encapMlKem(agreePub.mlkem);
  const ok = same(await dh(agree.p384, e.public), await dh(e.private, agreePub.p384)) &&
    same(await decapRsa(agree.rsa, r.ct), r.s) && same(await decapMlKem(agree.mlkem, l.ct), l.s);
  if (!ok) throw new Error("suite: a stored agree set does not answer as the keys it names");
  return party;
}

// ---------------------------------------------------------------------------------------------------------------
// Fingerprint, id, code

/** fp = hash2("io/5 fp" || 0x00 || hash2(sign set) || hash2(agree set)): 64 bytes. Takes the sign set (3,201) and hash2 of the agree set (64). */
export async function fp(signSet: Uint8Array, agreeHash: Uint8Array): Promise<Uint8Array> {
  const set = bytes("a sign set", signSet, SIZE.signSet), ah = bytes("an agree set's hash", agreeHash, SIZE.hash);
  return await hash2(join(ascii("io/5 fp"), Uint8Array.of(0), await hash2(set), ah));
}

/** id = fp[0..16] || fp[32..48]: 32 bytes. */
export function id(fingerprint: Uint8Array): Uint8Array {
  const f = bytes("a fingerprint", fingerprint, SIZE.hash);
  return join(f.subarray(0, 16), f.subarray(32, 48));
}

/**
 * code = c = hash2("io/5 code" || fp); for i from 0 to 7 the five bytes c[5i..5i+5] as a big-endian number mod
 * 100,000, five digits with leading zeros; the eight groups joined by one space: 47 characters.
 */
export async function code(fingerprint: Uint8Array): Promise<string> {
  // SPEC?: the fingerprint enters as its 64 bytes (B08 writes `||`), not as its b64 text.
  const c = await hash2(join(ascii("io/5 code"), bytes("a fingerprint", fingerprint, SIZE.hash)));
  const groups: string[] = [];
  for (let i = 0; i < 8; i++) {
    let v = 0;
    for (let j = 0; j < 5; j++) v = v * 256 + c[5 * i + j];
    groups.push(String(v % 100000).padStart(5, "0"));
  }
  return groups.join(" ");
}

/**
 * A code a person typed: its forty digits, spaces, tabs, line ends (CR, LF) and dashes ignored, and no other
 * spelling. Gives it in `code`'s form (eight groups, one space between), or "" when it is not a code.
 */
export function readCode(text: unknown): string {
  // SPEC?: "dashes" is the ASCII hyphen-minus alone; a typed en dash or a full-width digit is no code.
  const t = (typeof text === "string" ? text : "").replace(/[ \t\r\n-]/g, "");
  return /^[0-9]{40}$/.test(t) ? t.match(/.{5}/g)!.join(" ") : "";
}

// ---------------------------------------------------------------------------------------------------------------
// Signatures

/** M' = "io/5 sig" || 0x00 || domain || 0x00 || fp(signer) || hash2(M). `domain` is ASCII with no 0x00. */
export async function signedBytes(domain: string, signer: Uint8Array, msg: Uint8Array): Promise<Uint8Array> {
  // SPEC?: a domain is printable ASCII (0x20-0x7e), at least one character; the table's names all are.
  if (typeof domain !== "string" || !/^[\x20-\x7e]+$/.test(domain)) throw new Error("suite: a domain is printable ASCII");
  // SPEC?: fp(signer) enters M' as its 64 bytes, not as its b64 text.
  const f = bytes("a fingerprint", signer, SIZE.hash);
  return join(ascii("io/5 sig"), Uint8Array.of(0), ascii(domain), Uint8Array.of(0), f, await hash2(bytes("bytes", msg)));
}

const HALF_N = N >> 1n;

async function sign_(me: Party, domain: string, msg: Uint8Array): Promise<Uint8Array> {
  const mm = await signedBytes(domain, me.fp, msg);
  const [rsa, ec, dsa] = await Promise.all([
    s.sign({ name: "RSA-PSS", saltLength: 64 }, me.sign.rsa, bs(mm)).then(u8),
    s.sign({ name: "ECDSA", hash: "SHA-384" }, me.sign.p384, bs(mm)).then(u8),
    mldsaSign(me.sign.mldsa, mm),
  ]);
  // low s: a signer whose s comes out above half the order writes the order less s (s is public: the branch is too)
  const sv = big(ec.subarray(48));
  if (sv > HALF_N) {
    const low = N - sv;
    for (let i = 0; i < 48; i++) ec[95 - i] = Number((low >> BigInt(8 * i)) & 0xffn);
  }
  if (rsa.length !== 512 || ec.length !== 96 || dsa.length !== SIZE.mldsaSignature) throw new Error("suite: a signature part of the wrong size");
  return join(rsa, ec, dsa);
}

async function mldsaSign(key: Lattice, mm: Uint8Array): Promise<Uint8Array> {
  if ("native" in key) return u8(await s.sign({ name: "ML-DSA-87" }, key.native, bs(mm)));
  const seed = await seedOf(key, "ML-DSA-87"), { secretKey } = ml_dsa87.keygen(seed);
  try {
    return ml_dsa87.sign(mm, secretKey);
  } finally {
    seed.fill(0);
    secretKey.fill(0);
  }
}

/**
 * The three-part signature of `me` over M' (domain, fp(me), hash2(m)): RSA-PSS-SHA-512 with a 64-byte salt (512) ||
 * ECDSA-P-384-SHA-384 r || s with s at most half the order (96) || ML-DSA-87 with an empty context (4,627): 5,235 bytes.
 */
export function sign(me: Party, domain: string, msg: Uint8Array): Promise<Uint8Array> {
  return sign_(me, domain, msg);
}

/**
 * Whether `sig` is a signature over M' by the party whose sign set is `signSet` and whose agree set hashes to
 * `agreeHash`: the set parses, the signature is 5,235 bytes, the RSA part is below the modulus, r is from 1 to n-1 and
 * s from 1 to ⌊n/2⌋, and all three parts verify under the three keys of that set, over the M' that names the
 * fingerprint the two make. Never throws: anything else is false.
 */
export async function verify(signSet: Uint8Array, agreeHash: Uint8Array, domain: string, msg: Uint8Array, sig: Uint8Array): Promise<boolean> {
  try {
    // Snapshot every caller buffer synchronously before any await (prevents TOCTOU mutation mid-verify).
    const set = parseSignSet(signSet), ah = bytes("an agree set's hash", agreeHash, SIZE.hash);
    const mBytes = bytes("message", msg), g = bytes("a signature", sig, SIZE.signature);
    const rsa = g.subarray(0, 512), ec = g.subarray(512, 608), dsa = g.subarray(608);
    const r = big(ec.subarray(0, 48)), sv = big(ec.subarray(48));
    if (big(rsa) >= big(set.rsa) || r < 1n || r >= N || sv < 1n || sv > HALF_N) return false;
    const mm = await signedBytes(domain, await fp(set.bytes, ah), mBytes);
    const has = await paths();
    const [a, b, c] = await Promise.all([
      rsaPublic(set.rsa, PSS).then((k) => s.verify({ name: "RSA-PSS", saltLength: 64 }, k, bs(rsa), bs(mm))),
      pointPublic(set.p384, ECDSA).then((k) => s.verify({ name: "ECDSA", hash: "SHA-384" }, k, bs(ec), bs(mm))),
      has.mldsa
        ? m.importKey("raw-public", bs(set.mldsa), { name: "ML-DSA-87" }, true, ["verify"]).then((k) => s.verify({ name: "ML-DSA-87" }, k, bs(dsa), bs(mm)))
        : Promise.resolve(ml_dsa87.verify(dsa, mm, set.mldsa)),
    ]);
    return a === true && b === true && c === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// P-384 agreement

/** A fresh P-384 key for one exchange: its point (97) and its non-extractable ECDH private half. */
export interface FreshP384 {
  public: Uint8Array;
  private: CryptoKey;
}

export async function freshP384(): Promise<FreshP384> {
  const k = await s.generateKey(ECDH, false, ["deriveBits"]) as CryptoKeyPair;
  return { public: u8(await s.exportKey("raw", k.publicKey)), private: k.privateKey };
}

/**
 * DH(a, B): ECDH of the private `mine` (a long-lived agree set's `p384`, or a fresh key's) with the point `theirs`:
 * the shared point's x, 48 bytes. A point that is not one (B08's rule) is refused before the runtime is asked, and an
 * agreement of 48 zero bytes is refused after: both throw "dh: not a key".
 */
export async function dh(mine: CryptoKey, theirs: Uint8Array): Promise<Uint8Array> {
  const p = theirs instanceof Uint8Array ? new Uint8Array(theirs) : undefined;
  if (!p || !isP384Point(p)) throw new Error("dh: not a key");
  const out = u8(await s.deriveBits({ name: "ECDH", public: await pointPublic(p, ECDH) }, mine, 384));
  let any = 0;
  for (let i = 0; i < out.length; i++) any |= out[i];
  if (out.length !== SIZE.dh || any === 0) throw new Error("dh: not a key");
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Encap and Decap

/** What an encapsulation gives: the ciphertext to send and the 32-byte secret. */
export interface Encapsulated {
  ct: Uint8Array;
  s: Uint8Array;
}

/** Encap to an RSA key: 32 random bytes s, and ct = RSAES-OAEP(SHA-384, MGF1-SHA-384, no label) of s: 512 bytes. Refuses a modulus B08 refuses. */
export async function encapRsa(modulus: Uint8Array): Promise<Encapsulated> {
  const mod = bytes("an RSA modulus", modulus, SIZE.rsa);
  if (!isRsaModulus(mod)) throw new Error("suite: not an RSA modulus");
  const secret = random(32);
  const ct = u8(await s.encrypt({ name: "RSA-OAEP" }, await rsaPublic(mod, OAEP), bs(secret)));
  return { ct, s: secret };
}

/** Decap of an RSA ciphertext (512 bytes) with an agree set's `rsa`: the 32-byte s. Throws unless it decrypts to exactly 32 bytes. */
export async function decapRsa(mine: CryptoKey, ct: Uint8Array): Promise<Uint8Array> {
  const c = bytes("an RSA ciphertext", ct, SIZE.rsa);
  let out: Uint8Array;
  try {
    out = u8(await s.decrypt({ name: "RSA-OAEP" }, mine, bs(c)));
  } catch {
    throw new Error("suite: an RSA ciphertext that does not open");
  }
  // SPEC?: a ciphertext that opens to anything but 32 bytes is refused as one that does not open.
  if (out.length !== SIZE.secret) {
    out.fill(0);
    throw new Error("suite: an RSA ciphertext that does not open");
  }
  return out;
}

/** A fresh ML-KEM-1024 key for one exchange: its public key (1,568) and its private half. */
export interface FreshMlKem {
  public: Uint8Array;
  private: Lattice;
}

export async function freshMlKem(): Promise<FreshMlKem> {
  if ((await paths()).mlkem) {
    const k = await m.generateKey({ name: "ML-KEM-1024" }, false, ["encapsulateBits", "decapsulateBits"]) as CryptoKeyPair;
    return { public: u8(await m.exportKey("raw-public", k.publicKey)), private: { native: k.privateKey } };
  }
  // SPEC?: a fresh lattice key on the library path is the script's bytes for its one exchange, not wrapped.
  const seed = random(64);
  try {
    const kp = ml_kem1024.keygen(seed);
    kp.secretKey.fill(0);
    return { public: kp.publicKey, private: { seed } };
  } catch (e) {
    seed.fill(0);
    throw e;
  }
}

/** Encap to an ML-KEM-1024 key (FIPS 203): ct 1,568 bytes, s 32. Refuses a key failing the modulus check, before the runtime is asked. */
export async function encapMlKem(key: Uint8Array): Promise<Encapsulated> {
  const k = bytes("an ML-KEM-1024 key", key, SIZE.mlkemPublic);
  if (!isMlKemKey(k)) throw new Error("suite: not an ML-KEM-1024 key");
  if ((await paths()).mlkem) {
    const pub = await m.importKey("raw-public", bs(k), { name: "ML-KEM-1024" }, true, ["encapsulateBits"]);
    const e = await m.encapsulateBits({ name: "ML-KEM-1024" }, pub);
    return { ct: u8(e.ciphertext), s: u8(e.sharedKey) };
  }
  const e = ml_kem1024.encapsulate(k);
  return { ct: e.cipherText, s: e.sharedSecret };
}

/** Decap of an ML-KEM-1024 ciphertext (1,568) with a long-lived agree set's `mlkem` or a fresh key's: s, 32 bytes (implicit rejection: a wrong ct gives another s, never an error). */
export async function decapMlKem(mine: Lattice, ct: Uint8Array): Promise<Uint8Array> {
  const c = bytes("an ML-KEM-1024 ciphertext", ct, SIZE.mlkemCiphertext);
  if ("native" in mine) return u8(await m.decapsulateBits({ name: "ML-KEM-1024" }, mine.native, bs(c)));
  const seed = await seedOf(mine, "ML-KEM-1024"), { secretKey } = ml_kem1024.keygen(seed);
  try {
    return ml_kem1024.decapsulate(c, secretKey);
  } finally {
    seed.fill(0);
    secretKey.fill(0);
  }
}

/** HQC-5, as it is (src/core/hqc/): keygen, encapsulate (key 7,237; ct 14,421; s 32), decapsulate. Always the script's. */
export { hqc5 };

// ---------------------------------------------------------------------------------------------------------------
// A browser's wrapping

/** The one wrapping key of a browser: AES-256-GCM, non-extractable, made for that and used for nothing else. */
export async function makeWrapping(): Promise<CryptoKey> {
  return await s.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]) as CryptoKey;
}

/** One record: 12 random bytes of nonce || AES-256-GCM(under, nonce, aad, plain): plain + 28. */
export async function wrap(under: CryptoKey, plain: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const p = bytes("bytes", plain), ad = bytes("additional data", aad), iv = random(12);
  try {
    return join(iv, u8(await s.encrypt({ name: "AES-GCM", iv: bs(iv), additionalData: bs(ad) }, under, bs(p))));
  } finally {
    p.fill(0);
  }
}

/** A record's bytes again; throws when its tag or context AAD fails. */
export async function unwrap(under: CryptoKey, record: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const r = bytes("a wrapped record", record), ad = bytes("additional data", aad);
  try {
    if (r.length < 28) throw new Error();
    return u8(await s.decrypt({ name: "AES-GCM", iv: bs(r.subarray(0, 12)), additionalData: bs(ad) }, under, bs(r.subarray(12))));
  } catch {
    throw new Error("suite: a wrapped record that does not open");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// SLH-DSA-SHAKE-256s (name-only recovery: 64 B public key, 128 B secret key, 29,792 B signature)

/** Derive an SLH-DSA-SHAKE-256s keypair deterministically from a 96-byte seed. Caller owns zeroing `secretKey`. */
export function slhKeygen(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const sd = bytes("an SLH-DSA seed", seed, SIZE.slhSeed);
  try {
    return slh_dsa_shake_256s.keygen(sd);
  } finally {
    sd.fill(0);
  }
}

async function slhDigest(domain: string, pub: Uint8Array, msg: Uint8Array): Promise<Uint8Array> {
  if (typeof domain !== "string" || !/^[\x20-\x7e]+$/.test(domain)) throw new Error("suite: a domain is printable ASCII");
  return await hash2(encodeTuple("slh-sig", ascii(domain), pub, await hash2(msg)));
}

/** Sign `msg` under domain `domain` with SLH-DSA-SHAKE-256s (29,792 bytes). Slow (~10-12s in JS); run off hot path. */
export async function slhSign(secretKey: Uint8Array, domain: string, msg: Uint8Array): Promise<Uint8Array> {
  const sk = bytes("an SLH-DSA secret key", secretKey, SIZE.slhSecret), mBytes = bytes("message", msg);
  try {
    const pub = slh_dsa_shake_256s.getPublicKey(sk);
    const mm = await slhDigest(domain, pub, mBytes);
    return slh_dsa_shake_256s.sign(mm, sk);
  } finally {
    sk.fill(0);
  }
}

/** Verify an SLH-DSA-SHAKE-256s signature over `msg` under `domain`. Snapshots inputs at entry; never throws. */
export async function slhVerify(publicKey: Uint8Array, domain: string, msg: Uint8Array, sig: Uint8Array): Promise<boolean> {
  try {
    const pub = bytes("an SLH-DSA public key", publicKey, SIZE.slhPublic);
    const mBytes = bytes("message", msg);
    const g = bytes("an SLH-DSA signature", sig, SIZE.slhSignature);
    const mm = await slhDigest(domain, pub, mBytes);
    return slh_dsa_shake_256s.verify(g, mm, pub) === true;
  } catch {
    return false;
  }
}
