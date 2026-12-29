// Revision 6 of the channel's key exchange (SPEC §3).
//
// A pairing between a device and a computer holds one 64-byte key. Through revision 5 that key never changed: it came
// from the pairing note, which travels by whatever way the person sends it, and every later exchange leaned on it.
// From revision 6 the key moves on at every connection: each exchange gives both ends the pairing's next key (`next`),
// made from the key it ran under and from that exchange's fresh secrets, and the one before is dropped. Whoever saw
// the note, or copied a key once, must also break the fresh secrets of every exchange since, one after another.
//
// Two exchanges, told apart by the type of the first flight:
//   full     M1, M2 (in parts), M3 (in parts), M4. Every family at once: three P-384 agreements, RSA-4096 and
//            ML-KEM-1024 to each end's long-lived key, a fresh ML-KEM-1024, HQC-5 and, for a device (`deepRole`),
//            FrodoKEM-1344 with a key the computer makes for this one exchange; both ends sign. It is the first
//            exchange of a pairing, and after that whenever the caller chooses (the app: once a week).
//   resumed  R1 to R4. Under the pairing's key, two families: the full exchange's three P-384 agreements (fresh
//            with long-lived, long-lived with fresh, fresh with fresh) and three ML-KEM-1024 exchanges (a fresh one
//            and one to each end's long-lived key), so each end shows that it holds its own long-lived keys, not only
//            the pairing's, and no secret rests on one family. About 6.8 kB where a device's full exchange is about
//            83 kB; no signatures. Only a device's pairing resumes.
// In both, the computer keeps `next` (onCommit) once the caller has proved itself and before the last flight; the
// caller keeps it only on that last flight, which says whether the computer did (`kept`: one that could not keep it
// still answers, and neither end moves on). So the computer always knows any key the caller may have kept.
//
// Before either end uses a key of its own on what it was sent, it checks a tag made with the pairing's key (the gate
// on the first flight, and the same on the reply): bytes from someone outside the pairing never reach a private key.
import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { sha3_512 } from "@noble/hashes/sha3.js";
import { concat, utf8 } from "./bytes.ts";
import { CIPHERTEXT as FRODO_CIPHERTEXT, frodo1344, PUBLIC_KEY as FRODO_PUBLIC } from "./frodo/frodo1344.ts";
import { toB64u } from "./note.ts";
import {
  aead2Open,
  aead2Seal,
  decapMlKem,
  decapRsa,
  dh,
  encapMlKem,
  type Encapsulated,
  encapRsa,
  encodeTuple,
  fp,
  freshMlKem,
  type FreshMlKem,
  freshP384,
  type FreshP384,
  hash2,
  hqc5,
  kdf2,
  type Lattice,
  parseAgreeSet,
  type Party,
  random,
  same,
  sign,
  SIZE,
  u64be,
  verify,
} from "./suite.ts";

export const PROTOCOL_REVISION = 6;
/** A full exchange: its first flight, its reply and its answer (each in parts: the type counts up), its last flight. */
export const FLIGHT_M1 = 1;
export const FLIGHT_M2 = 0x20;
export const FLIGHT_M3 = 0x30;
export const FLIGHT_M4 = 5;
/** A resumed exchange's four flights. */
export const FLIGHT_R1 = 0x41;
export const FLIGHT_R2 = 0x42;
export const FLIGHT_R3 = 0x43;
export const FLIGHT_R4 = 0x44;
export const MAX_HANDSHAKE_FRAME = 12_000;
export const DEFAULT_CLOCK_WINDOW_MS = 120_000;

const HEADER_BYTES = 2;
const TIME_BYTES = 8;
const PART_BYTES = MAX_HANDSHAKE_FRAME - HEADER_BYTES;
const FIRST_PREFIX_BYTES = HEADER_BYTES + SIZE.id + TIME_BYTES + SIZE.id;
const M1_FIELDS = [SIZE.point, SIZE.rsa, SIZE.mlkemCiphertext, SIZE.mlkemPublic, SIZE.hqcPublic];
const R1_FIELDS = [SIZE.point, SIZE.mlkemPublic, SIZE.mlkemCiphertext];
const M2_FIELDS = [SIZE.id, SIZE.point, SIZE.rsa, SIZE.mlkemCiphertext, SIZE.mlkemCiphertext, SIZE.hqcCiphertext];
const R2_FIELDS = [SIZE.id, SIZE.point, SIZE.mlkemCiphertext, SIZE.mlkemCiphertext];
const BOXED_SIGNATURE_BYTES = SIZE.signature + SIZE.tags;
const KEY_BYTES = 64;
const EMPTY = new Uint8Array(0);
const sum = (sizes: readonly number[]): number => sizes.reduce((total, size) => total + size, 0);

export type Role = "device" | "pair" | "guest" | "visit" | "console";

/** Whether a role's pairing moves on: a device's. Its full exchange carries FrodoKEM, and it may resume. */
export const deepRole = (role: Role): boolean => role === "device";
const m2Fields = (deep: boolean): readonly number[] => deep ? [...M2_FIELDS, FRODO_PUBLIC] : M2_FIELDS;

export const M1_BYTES = FIRST_PREFIX_BYTES + sum(M1_FIELDS) + SIZE.hash;
export const R1_BYTES = FIRST_PREFIX_BYTES + sum(R1_FIELDS) + SIZE.hash;
export const R2_BYTES = HEADER_BYTES + sum(R2_FIELDS) + SIZE.hash + SIZE.tags;
/** A resumed exchange's answer (R3): a tag and nothing else. */
export const R3_BYTES = HEADER_BYTES + SIZE.tags;
/** The last flight of either exchange (M4, R4): whether the computer kept the pairing's next key, under a tag. */
export const LAST_BYTES = HEADER_BYTES + 1 + SIZE.tags;
/** A full exchange's reply and answer, before they are cut into frames. */
export const m2Bytes = (deep: boolean): number => sum(m2Fields(deep)) + SIZE.hash + BOXED_SIGNATURE_BYTES;
export const m3Bytes = (deep: boolean): number => (deep ? FRODO_CIPHERTEXT : 0) + BOXED_SIGNATURE_BYTES;
/** How many frames that many bytes travel in. */
export const framesOf = (bytes: number): number => Math.ceil(bytes / PART_BYTES);

export interface PeerPublic {
  sign: Uint8Array;
  agree: Uint8Array;
}

export interface HandshakeResult {
  tx: TransportCipher;
  rx: TransportCipher;
  hash: Uint8Array;
  peerFp: Uint8Array;
  /** The pairing's next key. Whoever takes the result owns these bytes: a device's pairing keeps them, any other wipes them. */
  next: Uint8Array;
  /** The computer kept `next` beside the pairing's key: the caller keeps it in that key's place. False: neither end moves on. */
  kept: boolean;
}

interface GateContext {
  channelKey: Uint8Array;
  rootFp: Uint8Array;
  slot: Uint8Array;
  role: Role;
}

interface GateOptions extends GateContext {
  nowMs?: number;
  clockWindowMs?: number;
}

interface HandshakeOptions extends GateContext {
  me: Party;
  peer: PeerPublic;
  nowMs?: number;
  [VECTORS]?: Vectors;
}

type GateResult =
  | { ok: true; timeMs: bigint; nonce: Uint8Array; resume: boolean }
  | { ok: false; reason: "length" | "header" | "slot" | "clock" | "mac" };

function roleBytes(role: Role): Uint8Array {
  if (!["device", "pair", "guest", "visit", "console"].includes(role)) throw new Error("handshake: invalid role");
  return utf8.encode(role);
}

function sized(bytes: Uint8Array, size: number, name: string): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length !== size) throw new Error(`handshake: invalid ${name} length`);
  return bytes;
}

function frame(type: number, body: Uint8Array): Uint8Array {
  return concat(Uint8Array.of(PROTOCOL_REVISION, type), body);
}

function readFrame(bytes: Uint8Array, type: number, size: number, name: string): Uint8Array {
  const snapshot = new Uint8Array(sized(bytes, size, name));
  if (snapshot[0] !== PROTOCOL_REVISION || snapshot[1] !== type) throw new Error(`handshake: invalid ${name} header`);
  return snapshot;
}

/** A flight too long for one frame, as its frames: each of the largest size but the last, their types counting up. */
function cut(type: number, body: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let at = 0; at < body.length; at += PART_BYTES) frames.push(frame(type + frames.length, body.subarray(at, at + PART_BYTES)));
  return frames;
}

/** The flight those frames carry: exactly as many as its size needs, each of exactly its size and type. */
function join(frames: Uint8Array[], type: number, size: number, name: string): Uint8Array {
  if (!Array.isArray(frames) || frames.length !== framesOf(size)) throw new Error(`handshake: invalid ${name} frames`);
  const body = new Uint8Array(size);
  for (let i = 0, at = 0; i < frames.length; i++, at += PART_BYTES) {
    body.set(readFrame(frames[i], type + i, Math.min(PART_BYTES, size - at) + HEADER_BYTES, name).subarray(HEADER_BYTES), at);
  }
  return body;
}

function split(bytes: Uint8Array, sizes: readonly number[]): Uint8Array[] {
  let at = 0;
  return sizes.map((size) => {
    const field = bytes.subarray(at, at + size);
    at += size;
    return field;
  });
}

/** Read only the routing prefix of a first flight (M1 or R1: the same). The returned bytes are untrusted until the gate verifies. */
export function peekM1Header(
  m1: Uint8Array,
): { revision: number; type: number; slot: Uint8Array; timeMs: bigint; nonce: Uint8Array } | undefined {
  if (!(m1 instanceof Uint8Array) || m1.length < FIRST_PREFIX_BYTES) return undefined;
  const prefix = new Uint8Array(m1.subarray(0, FIRST_PREFIX_BYTES));
  const timeAt = HEADER_BYTES + SIZE.id;
  return {
    revision: prefix[0],
    type: prefix[1],
    slot: prefix.subarray(HEADER_BYTES, timeAt),
    timeMs: new DataView(prefix.buffer).getBigUint64(timeAt),
    nonce: prefix.subarray(timeAt + TIME_BYTES),
  };
}

// The gate uses the suite's kdf2 and mac2 formulas with script HMACs, so even a cold rejection makes no
// WebCrypto sign calls. The 64-byte gate key needs exactly one HKDF expand block per hash.
function gateHalf(hash: typeof sha512 | typeof sha3_512, channelKey: Uint8Array, input: Uint8Array): Uint8Array {
  const prk = hmac(hash, channelKey, input);
  try {
    return hmac(hash, prk, utf8.encode("io/6 gate\x01"));
  } finally {
    prk.fill(0);
  }
}

/** A tag only the two ends of a pairing can make: over a first flight ("m1-gate"), or over a reply's transcript ("m2-gate"). */
function gateTag(opts: GateContext, purpose: "m1-gate" | "m2-gate", bytes: Uint8Array, v = PLAIN): Uint8Array {
  const channelKey = sized(opts.channelKey, KEY_BYTES, "channel key");
  const rootFp = sized(opts.rootFp, SIZE.hash, "root fingerprint");
  const slot = sized(opts.slot, SIZE.id, "slot");
  const input = encodeTuple("gate-key", rootFp, slot, roleBytes(opts.role));
  const gateKey = gateHalf(sha512, channelKey, input);
  try {
    const other = gateHalf(sha3_512, channelKey, input);
    for (let i = 0; i < gateKey.length; i++) gateKey[i] ^= other[i];
    other.fill(0);
    v.tell("io/6 gate", gateKey);
    const msg = encodeTuple(purpose, rootFp, bytes);
    const tag = concat(
      hmac(sha512, gateKey.subarray(0, 32), msg).subarray(0, 32),
      hmac(sha3_512, gateKey.subarray(32), msg).subarray(0, 32),
    );
    v.tell(purpose, tag);
    return tag;
  } finally {
    gateKey.fill(0);
  }
}

function checkM1Gate(m1: Uint8Array, opts: GateOptions, nowMs: number): GateResult {
  const header = peekM1Header(m1);
  if (!header) return { ok: false, reason: "length" };
  const resume = header.type === FLIGHT_R1, size = resume ? R1_BYTES : M1_BYTES;
  if (m1.length !== size) return { ok: false, reason: "length" };
  if (header.revision !== PROTOCOL_REVISION || (!resume && header.type !== FLIGHT_M1)) return { ok: false, reason: "header" };
  if (!same(header.slot, opts.slot)) return { ok: false, reason: "slot" };
  const window = opts.clockWindowMs ?? DEFAULT_CLOCK_WINDOW_MS;
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(window) || window < 0) {
    return { ok: false, reason: "clock" };
  }
  const skew = BigInt(nowMs) - header.timeMs;
  if (skew > BigInt(window) || skew < -BigInt(window)) return { ok: false, reason: "clock" };
  const tagAt = size - SIZE.hash;
  const expected = gateTag(opts, "m1-gate", m1.subarray(0, tagAt));
  if (!same(expected, m1.subarray(tagAt))) return { ok: false, reason: "mac" };
  return { ok: true, timeMs: header.timeMs, nonce: header.nonce, resume };
}

/** Whether a first flight (M1, or R1: `resume`) is from this pairing's other end, by the pairing's key alone. */
// deno-lint-ignore require-await -- the gate's entire computation is synchronous
export async function verifyM1Gate(m1: Uint8Array, opts: GateOptions): Promise<GateResult> {
  if (!(m1 instanceof Uint8Array) || (m1.length !== M1_BYTES && m1.length !== R1_BYTES)) return { ok: false, reason: "length" };
  return checkM1Gate(new Uint8Array(m1), opts, opts.nowMs ?? Date.now());
}

export class ReplayCache {
  #slots = new Map<string, Map<string, number>>();
  #total = 0;
  #maxEntries: number;
  #maxPerSlot: number;
  #ttlMs: number;

  constructor(opts: { maxEntries?: number; maxPerSlot?: number; ttlMs?: number } = {}) {
    this.#maxEntries = opts.maxEntries ?? 4096;
    this.#maxPerSlot = opts.maxPerSlot ?? Math.min(256, this.#maxEntries);
    this.#ttlMs = opts.ttlMs ?? 300_000;
    if (
      !Number.isSafeInteger(this.#maxEntries) || this.#maxEntries < 0 ||
      !Number.isSafeInteger(this.#maxPerSlot) || this.#maxPerSlot < 0 ||
      !Number.isSafeInteger(this.#ttlMs) || this.#ttlMs < 0
    ) {
      throw new Error("handshake: invalid replay cache limits");
    }
  }

  #prune(nowMs: number): void {
    for (const [slotKey, nonces] of this.#slots) {
      for (const [nonceKey, expiresAt] of nonces) {
        if (expiresAt <= nowMs) {
          nonces.delete(nonceKey);
          this.#total--;
        }
      }
      if (nonces.size === 0) this.#slots.delete(slotKey);
    }
  }

  reserve(slot: Uint8Array, nonce: Uint8Array, nowMs = Date.now()): boolean {
    if (!Number.isSafeInteger(nowMs)) return false;
    this.#prune(nowMs);
    if (this.#total >= this.#maxEntries) return false;
    const slotKey = toB64u(slot);
    const nonceKey = toB64u(nonce);
    let nonces = this.#slots.get(slotKey);
    if (nonces) {
      if (nonces.has(nonceKey)) return false;
      if (nonces.size >= this.#maxPerSlot) return false;
    } else {
      if (this.#maxPerSlot <= 0) return false;
      nonces = new Map();
      this.#slots.set(slotKey, nonces);
    }
    nonces.set(nonceKey, nowMs + this.#ttlMs);
    this.#total++;
    return true;
  }

  get size(): number {
    return this.#total;
  }

  clear(): void {
    this.#slots.clear();
    this.#total = 0;
  }
}

const MAX_SEQUENCE = (1n << 64n) - 1n;

/** An ordered aead2 stream in one direction. Concurrent calls run in invocation order. */
export class TransportCipher {
  #key: Uint8Array | undefined;
  #seq = 0n;
  #tail = Promise.resolve();

  constructor(key: Uint8Array) {
    this.#key = new Uint8Array(sized(key, KEY_BYTES, "transport key"));
  }

  seal(plaintext: Uint8Array, ad: Uint8Array = EMPTY): Promise<Uint8Array> {
    return this.#crypt(aead2Seal, plaintext, ad);
  }

  open(ciphertext: Uint8Array, ad: Uint8Array = EMPTY): Promise<Uint8Array> {
    return this.#crypt(aead2Open, ciphertext, ad);
  }

  rekey(): Promise<void> {
    return this.#run(async (key) => {
      const next = await kdf2(key, u64be(this.#seq), "io/6 rekey", KEY_BYTES);
      if (!this.#key) {
        next.fill(0);
        throw new Error("transport: closed");
      }
      key.fill(0);
      this.#key = next;
      this.#seq = 0n;
    });
  }

  zero(): void {
    this.#key?.fill(0);
    this.#key = undefined;
  }

  async #crypt(op: typeof aead2Seal, input: Uint8Array, ad: Uint8Array): Promise<Uint8Array> {
    let bytes: Uint8Array | undefined;
    try {
      if (!this.#key) throw new Error("transport: closed");
      if (!(input instanceof Uint8Array) || !(ad instanceof Uint8Array)) throw new Error("transport: invalid bytes");
      const data = bytes = new Uint8Array(input);
      const aad = new Uint8Array(ad);
      return await this.#run(async (key) => {
        if (this.#seq >= MAX_SEQUENCE) throw new Error("transport: sequence exhausted");
        // The suite takes the counter and constructs nonce(counter) internally.
        const out = await op(key, this.#seq++, aad, data);
        if (!this.#key) {
          out.fill(0);
          throw new Error("transport: closed");
        }
        return out;
      });
    } catch (error) {
      this.zero();
      throw error;
    } finally {
      bytes?.fill(0);
    }
  }

  #run<T>(op: (key: Uint8Array) => Promise<T>): Promise<T> {
    const pending = this.#tail.then(async () => {
      if (!this.#key) throw new Error("transport: closed");
      try {
        return await op(this.#key);
      } catch (error) {
        this.zero();
        throw error;
      }
    });
    this.#tail = pending.then(() => {}, () => {});
    return pending;
  }
}

/**
 * For the generator of SPEC §3's vectors alone (tools/vectors.ts): an exchange given this option takes everything it
 * would draw at random from the generator (whose source is a fixed seed), and tells it every value it works out, by
 * the name the code gives it (a tuple's domain, a key's label). The option's key is a symbol no other module imports,
 * so nothing passes it by accident; without it, as on every connection, each draw is the call it always was and
 * nothing is told (PLAIN).
 */
export const VECTORS = Symbol("io/6 vectors");
export interface Vectors {
  nonce(): Uint8Array;
  p384(): Promise<FreshP384>;
  mlkem(): Promise<FreshMlKem>;
  encapMlKem(key: Uint8Array): Promise<Encapsulated>;
  encapRsa(modulus: Uint8Array): Promise<Encapsulated>;
  hqc(): { publicKey: Uint8Array; secretKey: Uint8Array };
  encapHqc(key: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array };
  frodo(): FrodoKey;
  encapFrodo(key: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array };
  sign(me: Party, domain: string, msg: Uint8Array): Promise<Uint8Array>;
  /** Told bytes are the exchange's own, wiped when it is done with them: whoever keeps them copies them. */
  tell(name: string, bytes: Uint8Array): void;
}
const PLAIN: Vectors = {
  nonce: () => random(SIZE.id),
  p384: freshP384,
  mlkem: freshMlKem,
  encapMlKem,
  encapRsa,
  hqc: () => hqc5.keygen(),
  encapHqc: (key) => hqc5.encapsulate(key),
  frodo: () => frodo1344.keygen(),
  encapFrodo: (key) => frodo1344.encapsulate(key),
  sign,
  tell: () => {},
};

// A phase owns its byte secrets. If an operation completes after an abort, its output is wiped on arrival. `v` is
// where the exchange draws from and what it tells (PLAIN on every connection).
class Secrets {
  #buffers: Uint8Array[] = [];
  #closed = false;

  constructor(readonly v: Vectors) {}

  keep(bytes: Uint8Array): Uint8Array {
    if (this.#closed) bytes.fill(0);
    this.check();
    this.#buffers.push(bytes);
    return bytes;
  }

  async derive(key: Uint8Array, input: Uint8Array, label: string): Promise<Uint8Array> {
    this.check();
    const out = this.keep(await kdf2(key, input, label, KEY_BYTES));
    this.v.tell(label, out);
    return out;
  }

  check(): void {
    if (this.#closed) throw new Error("handshake: aborted");
  }

  close(): void {
    this.#closed = true;
    for (const bytes of this.#buffers) bytes.fill(0);
    this.#buffers = [];
  }
}

function flightError(message: string, cause: unknown): Error {
  if (cause instanceof Error && cause.message.startsWith("handshake: ")) return cause;
  return new Error(`handshake: ${message}`, { cause });
}

async function rsaSecret(key: CryptoKey, ct: Uint8Array): Promise<Uint8Array> {
  try {
    return await decapRsa(key, ct);
  } catch (cause) {
    throw new Error("handshake: RSA ciphertext does not open", { cause });
  }
}

async function bindContext(opts: HandshakeOptions, secrets: Secrets, initiator: boolean, resume: boolean) {
  const role = opts.role;
  const encodedRole = roleBytes(role);
  const rootFp = new Uint8Array(sized(opts.rootFp, SIZE.hash, "root fingerprint"));
  const slot = new Uint8Array(sized(opts.slot, SIZE.id, "slot"));
  const channelKey = secrets.keep(new Uint8Array(sized(opts.channelKey, KEY_BYTES, "channel key")));
  const me = opts.me;
  const peerSign = new Uint8Array(sized(opts.peer.sign, SIZE.signSet, "peer sign set"));
  const peerAgree = parseAgreeSet(opts.peer.agree);
  const mySign = new Uint8Array(me.sign.public.bytes);
  const [peerAgreeHash, myAgreeHash] = await Promise.all([hash2(peerAgree.bytes), hash2(me.agree.public.bytes)]);
  const [peerFp, myFp] = await Promise.all([fp(peerSign, peerAgreeHash), fp(mySign, myAgreeHash)]);
  const [responderFp, initiatorFp] = initiator ? [peerFp, myFp] : [myFp, peerFp];
  const ctx = encodeTuple(resume ? "rs-ctx" : "hs-ctx", u64be(PROTOCOL_REVISION), encodedRole, rootFp, responderFp, initiatorFp, slot);
  secrets.v.tell(resume ? "rs-ctx" : "hs-ctx", ctx);
  return { me, peerSign, peerAgree, peerAgreeHash, peerFp, ctx, gate: { channelKey, rootFp, slot, role } };
}

/** A transcript: hash2 of a tuple under its domain. */
async function transcript(v: Vectors, domain: string, ...fields: Uint8Array[]): Promise<Uint8Array> {
  const hash = await hash2(encodeTuple(domain, ...fields));
  v.tell(domain, hash);
  return hash;
}

type SharedSecrets = [
  dhEs: Uint8Array,
  dhSe: Uint8Array,
  rsaRs: Uint8Array,
  mlkemRs: Uint8Array,
  rsaIs: Uint8Array,
  mlkemIs: Uint8Array,
  dhEe: Uint8Array,
  mlkemE: Uint8Array,
  hqcE: Uint8Array,
];

/** A root key: the key it is made under, a transcript, and the secrets that only the two ends hold. */
async function rootKey(secrets: Secrets, key: Uint8Array, domain: string, label: string, th: Uint8Array, ...shared: Uint8Array[]): Promise<Uint8Array> {
  const input = encodeTuple(domain, th, ...shared);
  try {
    secrets.v.tell(domain, input);
    return await secrets.derive(key, input, label);
  } finally {
    input.fill(0);
  }
}

/** A full exchange's first root: under the pairing's key, over everything but FrodoKEM. */
const handshakeRoot = (secrets: Secrets, channelKey: Uint8Array, th2pub: Uint8Array, ...shared: SharedSecrets) =>
  rootKey(secrets, channelKey, "hs-root", "io/6 handshake", th2pub, ...shared);

/** Its second: the first root with FrodoKEM's secret in it (a device's), or with nothing more. Everything after M2 hangs on it. */
const deepRoot = (secrets: Secrets, hsRoot: Uint8Array, th2f: Uint8Array, frodoSecret: Uint8Array) =>
  rootKey(secrets, hsRoot, "hs-root2", "io/6 handshake 2", th2f, frodoSecret);

/** The secrets a resumed exchange's root is made over: the full exchange's, in its order, without RSA and HQC. */
type ResumedSecrets = [dhEs: Uint8Array, dhSe: Uint8Array, mlkemRs: Uint8Array, mlkemIs: Uint8Array, dhEe: Uint8Array, mlkemE: Uint8Array];

/** A resumed exchange's root: under the pairing's key, over its three P-384 agreements and three ML-KEM secrets. */
const resumedRoot = (secrets: Secrets, channelKey: Uint8Array, thR: Uint8Array, ...shared: ResumedSecrets) =>
  rootKey(secrets, channelKey, "rs-root", "io/6 resume", thR, ...shared);

async function sessionKeys(secrets: Secrets, root: Uint8Array, th3: Uint8Array, last: Uint8Array) {
  const hash = await transcript(secrets.v, "session", th3, last);
  const i2r = await secrets.derive(root, hash, "io/6 tx i2r");
  const r2i = await secrets.derive(root, hash, "io/6 tx r2i");
  return { hash, i2r, r2i };
}

/** The pairing's next key: from an exchange's root and its transcript up to the last flight, which only confirms. */
const nextKey = (root: Uint8Array, th3: Uint8Array): Promise<Uint8Array> => kdf2(root, th3, "io/6 chain", KEY_BYTES);

/** What both exchanges end on: a root, the transcript so far, and how the last flight is told and keyed. */
interface Closing {
  root: Uint8Array;
  th3: Uint8Array;
  peerFp: Uint8Array;
  type: number;
  label: string;
}
const FULL_CLOSE = { type: FLIGHT_M4, label: "io/6 hs m4" }, RESUMED_CLOSE = { type: FLIGHT_R4, label: "io/6 rs r4" };

interface Common {
  me: Party;
  peerFp: Uint8Array;
  ctx: Uint8Array;
  gate: GateContext;
  first: Uint8Array;
  p384: CryptoKey;
  dhEs: Uint8Array;
  mlkem: Lattice;
  mlkemRs: Uint8Array;
}
interface FullReply extends Common {
  kind: "full";
  deep: boolean;
  peerSign: Uint8Array;
  peerAgreeHash: Uint8Array;
  hqc: Uint8Array;
  rsaRs: Uint8Array;
}
interface ResumedReply extends Common {
  kind: "resumed";
}

export class InitiatorHandshake {
  #secrets: Secrets;
  #reply?: FullReply | ResumedReply;
  #closing?: Closing;
  /** How many frames the other end's reply comes in. */
  replyFrames = 0;

  private constructor(v: Vectors) {
    this.#secrets = new Secrets(v);
  }

  /** `resume`: a resumed exchange, which only a device's pairing has and only the other end can allow. */
  static async start(opts: HandshakeOptions & { resume?: boolean }): Promise<{ state: InitiatorHandshake; first: Uint8Array }> {
    const state = new InitiatorHandshake(opts[VECTORS] ?? PLAIN);
    const secrets = state.#secrets, v = secrets.v;
    try {
      const resume = opts.resume === true, deep = deepRole(opts.role);
      if (resume && !deep) throw new Error("handshake: this pairing does not resume");
      const time = u64be(opts.nowMs ?? Date.now());
      const { me, peerSign, peerAgree, peerAgreeHash, peerFp, ctx, gate } = await bindContext(opts, secrets, true, resume);
      const mlkem = await v.mlkem();
      if ("seed" in mlkem.private) secrets.keep(mlkem.private.seed);
      const kem = await v.encapMlKem(peerAgree.mlkem);
      const mlkemRs = secrets.keep(kem.s);
      const p384 = await v.p384();
      const dhEs = secrets.keep(await dh(p384.private, peerAgree.p384));
      let body: Uint8Array, rest: Omit<FullReply, keyof Common> | Omit<ResumedReply, keyof Common>;
      if (resume) {
        body = concat(p384.public, mlkem.public, kem.ct);
        rest = { kind: "resumed" };
        state.replyFrames = 1;
      } else {
        const hqc = v.hqc();
        secrets.keep(hqc.secretKey);
        const rsa = await v.encapRsa(peerAgree.rsa);
        const rsaRs = secrets.keep(rsa.s);
        body = concat(p384.public, rsa.ct, kem.ct, mlkem.public, hqc.publicKey);
        rest = { kind: "full", deep, peerSign, peerAgreeHash, hqc: hqc.secretKey, rsaRs };
        state.replyFrames = framesOf(m2Bytes(deep));
      }
      const withoutTag = frame(resume ? FLIGHT_R1 : FLIGHT_M1, concat(gate.slot, time, v.nonce(), body));
      const first = concat(withoutTag, gateTag(gate, "m1-gate", withoutTag, v));
      state.#reply = { ...rest, me, peerFp, ctx, gate, first, p384: p384.private, dhEs, mlkem: mlkem.private, mlkemRs } as FullReply | ResumedReply;
      return { state, first: first.slice() };
    } catch (cause) {
      state.abort();
      throw flightError("could not make the first flight", cause);
    }
  }

  /** Takes the other end's reply and gives this end's answer, as the frames to send. */
  async receive(frames: Uint8Array[]): Promise<Uint8Array[]> {
    const secrets = this.#secrets;
    try {
      const pending = this.#reply;
      this.#reply = undefined;
      if (!pending) throw new Error("handshake: unexpected reply");
      const { answer, closing } = pending.kind === "full" ? await this.#full(secrets, pending, frames) : await this.#resumed(secrets, pending, frames);
      secrets.check();
      this.#secrets = new Secrets(secrets.v);
      this.#closing = { ...closing, root: this.#secrets.keep(closing.root.slice()) };
      return answer;
    } catch (cause) {
      this.abort();
      throw flightError("could not verify the reply or make the answer", cause);
    } finally {
      secrets.close();
    }
  }

  async #full(secrets: Secrets, pending: FullReply, frames: Uint8Array[]): Promise<{ answer: Uint8Array[]; closing: Closing }> {
    const { deep } = pending, fields = m2Fields(deep), publicBytes = sum(fields), v = secrets.v;
    const m2 = join(frames, FLIGHT_M2, m2Bytes(deep), "M2");
    const m2pub = m2.subarray(0, publicBytes), gateR = m2.subarray(publicBytes, publicBytes + SIZE.hash), encSigR = m2.subarray(publicBytes + SIZE.hash);
    const th2pub = await transcript(v, "th2pub", pending.ctx, pending.first, m2pub);
    secrets.check(); // (the pairing's key is among them: an exchange given up meanwhile says so, not that the tag is wrong)
    if (!same(gateTag(pending.gate, "m2-gate", th2pub, v), gateR)) throw new Error("handshake: M2 gate mac");
    const [, point, rsaCt, mlkemStaticCt, mlkemEphemeralCt, hqcCt, frodoPublic] = split(m2pub, fields);

    const rsaIs = secrets.keep(await rsaSecret(pending.me.agree.rsa, rsaCt));
    const dhSe = secrets.keep(await dh(pending.me.agree.p384, point));
    const mlkemIs = secrets.keep(await decapMlKem(pending.me.agree.mlkem, mlkemStaticCt));
    const dhEe = secrets.keep(await dh(pending.p384, point));
    const mlkemE = secrets.keep(await decapMlKem(pending.mlkem, mlkemEphemeralCt));
    const hqcE = secrets.keep(hqc5.decapsulate(hqcCt, pending.hqc));
    const hsRoot = await handshakeRoot(secrets, pending.gate.channelKey, th2pub, pending.dhEs, dhSe, pending.rsaRs, pending.mlkemRs, rsaIs, mlkemIs, dhEe, mlkemE, hqcE);
    const kM2 = await secrets.derive(hsRoot, th2pub, "io/6 hs m2");
    const sigR = secrets.keep(await aead2Open(kM2, 0n, th2pub, encSigR));
    if (!await verify(pending.peerSign, pending.peerAgreeHash, "handshake-r", th2pub, sigR)) {
      throw new Error("handshake: invalid responder signature");
    }
    const th2 = await transcript(v, "th2", th2pub, encSigR);
    let frodoCt: Uint8Array = EMPTY, frodoSecret: Uint8Array = EMPTY;
    if (deep) {
      const frodo = v.encapFrodo(frodoPublic);
      frodoCt = frodo.cipherText;
      frodoSecret = secrets.keep(frodo.sharedSecret);
    }
    const th2f = await transcript(v, "th2f", th2, frodoCt);
    const root = await deepRoot(secrets, hsRoot, th2f, frodoSecret);
    const kM3 = await secrets.derive(root, th2f, "io/6 hs m3");
    const sigI = secrets.keep(await v.sign(pending.me, "handshake-i", th2f));
    const m3 = concat(frodoCt, await aead2Seal(kM3, 0n, th2f, sigI));
    const th3 = await transcript(v, "th3", th2f, m3);
    return { answer: cut(FLIGHT_M3, m3), closing: { root, th3, peerFp: pending.peerFp, ...FULL_CLOSE } };
  }

  async #resumed(secrets: Secrets, pending: ResumedReply, frames: Uint8Array[]): Promise<{ answer: Uint8Array[]; closing: Closing }> {
    if (!Array.isArray(frames) || frames.length !== 1) throw new Error("handshake: invalid R2 frames");
    const r2 = readFrame(frames[0], FLIGHT_R2, R2_BYTES, "R2"), publicEnd = HEADER_BYTES + sum(R2_FIELDS), v = secrets.v;
    const r2pub = r2.subarray(HEADER_BYTES, publicEnd), gateR = r2.subarray(publicEnd, publicEnd + SIZE.hash), tagR = r2.subarray(publicEnd + SIZE.hash);
    const thR = await transcript(v, "rs-th", pending.ctx, pending.first, r2pub);
    secrets.check();
    if (!same(gateTag(pending.gate, "m2-gate", thR, v), gateR)) throw new Error("handshake: R2 gate mac");
    const [, point, mlkemEphemeralCt, mlkemStaticCt] = split(r2pub, R2_FIELDS);
    const dhSe = secrets.keep(await dh(pending.me.agree.p384, point));
    const dhEe = secrets.keep(await dh(pending.p384, point));
    const mlkemE = secrets.keep(await decapMlKem(pending.mlkem, mlkemEphemeralCt));
    const mlkemIs = secrets.keep(await decapMlKem(pending.me.agree.mlkem, mlkemStaticCt));
    const root = await resumedRoot(secrets, pending.gate.channelKey, thR, pending.dhEs, dhSe, pending.mlkemRs, mlkemIs, dhEe, mlkemE);
    // the other end's tag opens only under a root made with the pairing's key and with what only its long-lived keys
    // give: the agreement of this end's fresh point with its long-lived P-384 key (dhEs), and its ML-KEM secret (mlkemRs)
    await aead2Open(await secrets.derive(root, thR, "io/6 rs r2"), 0n, thR, tagR);
    const th2 = await transcript(v, "rs-th2", thR, tagR);
    const r3 = frame(FLIGHT_R3, await aead2Seal(await secrets.derive(root, th2, "io/6 rs r3"), 0n, th2, EMPTY));
    const th3 = await transcript(v, "rs-th3", th2, r3);
    return { answer: [r3], closing: { root, th3, peerFp: pending.peerFp, ...RESUMED_CLOSE } };
  }

  async finish(last: Uint8Array): Promise<HandshakeResult> {
    const secrets = this.#secrets;
    let next: Uint8Array | undefined;
    try {
      const pending = this.#closing;
      this.#closing = undefined;
      if (!pending) throw new Error("handshake: unexpected last flight");
      const { root, th3, peerFp, type, label } = pending;
      const snapshot = readFrame(last, type, LAST_BYTES, "last flight");
      const said = await aead2Open(await secrets.derive(root, th3, label), 0n, th3, snapshot.subarray(HEADER_BYTES));
      if (said.length !== 1 || said[0] > 1) throw new Error("handshake: invalid last flight");
      const { hash, i2r, r2i } = await sessionKeys(secrets, root, th3, snapshot);
      next = await nextKey(root, th3);
      secrets.v.tell("io/6 chain", next);
      secrets.check();
      return { tx: new TransportCipher(i2r), rx: new TransportCipher(r2i), hash, peerFp, next, kept: said[0] === 1 };
    } catch (cause) {
      next?.fill(0);
      throw flightError("could not verify the last flight", cause);
    } finally {
      this.abort();
    }
  }

  abort(): void {
    this.#reply = this.#closing = undefined;
    this.#secrets.close();
  }
}

type FrodoKey = ReturnType<typeof frodo1344.keygen>;
type Answer =
  | { kind: "full"; deep: boolean; hsRoot: Uint8Array; th2: Uint8Array; peerSign: Uint8Array; peerAgreeHash: Uint8Array; peerFp: Uint8Array; frodo?: FrodoKey }
  | { kind: "resumed"; root: Uint8Array; th2: Uint8Array; peerFp: Uint8Array };

export class ResponderHandshake {
  #secrets: Secrets;
  #answer?: Answer;
  /** How many frames the caller's answer comes in. */
  readonly answerFrames: number;

  private constructor(pending: Answer, v: Vectors) {
    this.#secrets = new Secrets(v);
    this.#answer = pending.kind === "full"
      ? { ...pending, hsRoot: this.#secrets.keep(pending.hsRoot.slice()) }
      : { ...pending, root: this.#secrets.keep(pending.root.slice()) };
    this.answerFrames = pending.kind === "full" ? framesOf(m3Bytes(pending.deep)) : 1;
  }

  /** `resume`: whether this pairing may resume now. A resumed first flight that may not is refused before any key is used. */
  static async accept(
    first: Uint8Array,
    opts: HandshakeOptions & { replay?: ReplayCache; clockWindowMs?: number; resume?: boolean },
  ): Promise<{ state: ResponderHandshake; reply: Uint8Array[] }> {
    const secrets = new Secrets(opts[VECTORS] ?? PLAIN), v = secrets.v;
    let frodo: FrodoKey | undefined, state: ResponderHandshake | undefined;
    try {
      if (!(first instanceof Uint8Array) || (first.length !== M1_BYTES && first.length !== R1_BYTES)) throw new Error("handshake: invalid first flight length");
      const snapshot = new Uint8Array(first);
      const nowMs = opts.nowMs ?? Date.now();
      const gate = checkM1Gate(snapshot, opts, nowMs);
      if (!gate.ok) throw new Error(`handshake: M1 gate ${gate.reason}`);
      const deep = deepRole(opts.role);
      if (gate.resume && !(deep && opts.resume === true)) throw new Error("handshake: resume refused");
      if (opts.replay && !opts.replay.reserve(opts.slot, gate.nonce, nowMs)) {
        throw new Error("handshake: M1 replay refused");
      }

      const { me, peerSign, peerAgree, peerAgreeHash, peerFp, ctx, gate: bound } = await bindContext(opts, secrets, false, gate.resume);
      const { channelKey } = bound;
      const body = snapshot.subarray(FIRST_PREFIX_BYTES, snapshot.length - SIZE.hash);
      if (gate.resume) {
        const [point, mlkemPublic, mlkemCt] = split(body, R1_FIELDS);
        const dhEs = secrets.keep(await dh(me.agree.p384, point));
        const mlkemRs = secrets.keep(await decapMlKem(me.agree.mlkem, mlkemCt));
        const p384 = await v.p384();
        const dhSe = secrets.keep(await dh(p384.private, peerAgree.p384));
        const kemStatic = await v.encapMlKem(peerAgree.mlkem);
        const mlkemIs = secrets.keep(kemStatic.s);
        const dhEe = secrets.keep(await dh(p384.private, point));
        const kemEphemeral = await v.encapMlKem(mlkemPublic);
        const mlkemE = secrets.keep(kemEphemeral.s);
        const r2pub = concat(v.nonce(), p384.public, kemEphemeral.ct, kemStatic.ct);
        const thR = await transcript(v, "rs-th", ctx, snapshot, r2pub);
        const root = await resumedRoot(secrets, channelKey, thR, dhEs, dhSe, mlkemRs, mlkemIs, dhEe, mlkemE);
        const tagR = await aead2Seal(await secrets.derive(root, thR, "io/6 rs r2"), 0n, thR, EMPTY);
        const th2 = await transcript(v, "rs-th2", thR, tagR);
        const r2 = frame(FLIGHT_R2, concat(r2pub, gateTag(bound, "m2-gate", thR, v), tagR));
        state = new ResponderHandshake({ kind: "resumed", root, th2, peerFp }, v);
        return { state, reply: [r2] };
      }

      const [point, rsaCt, mlkemCt, mlkemPublic, hqcPublic] = split(body, M1_FIELDS);
      const rsaRs = secrets.keep(await rsaSecret(me.agree.rsa, rsaCt));
      const dhEs = secrets.keep(await dh(me.agree.p384, point));
      const mlkemRs = secrets.keep(await decapMlKem(me.agree.mlkem, mlkemCt));
      const p384 = await v.p384();
      const dhSe = secrets.keep(await dh(p384.private, peerAgree.p384));
      const rsa = await v.encapRsa(peerAgree.rsa);
      const rsaIs = secrets.keep(rsa.s);
      const kemStatic = await v.encapMlKem(peerAgree.mlkem);
      const mlkemIs = secrets.keep(kemStatic.s);
      const dhEe = secrets.keep(await dh(p384.private, point));
      const kemEphemeral = await v.encapMlKem(mlkemPublic);
      const mlkemE = secrets.keep(kemEphemeral.s);
      const hqc = v.encapHqc(hqcPublic);
      const hqcE = secrets.keep(hqc.sharedSecret);
      // A device's exchange: a FrodoKEM key for this exchange alone, which the caller's answer brings a secret under.
      if (deep) frodo = v.frodo();
      const m2pub = concat(v.nonce(), p384.public, rsa.ct, kemStatic.ct, kemEphemeral.ct, hqc.cipherText, frodo?.publicKey ?? EMPTY);
      const th2pub = await transcript(v, "th2pub", ctx, snapshot, m2pub);
      const hsRoot = await handshakeRoot(secrets, channelKey, th2pub, dhEs, dhSe, rsaRs, mlkemRs, rsaIs, mlkemIs, dhEe, mlkemE, hqcE);
      const kM2 = await secrets.derive(hsRoot, th2pub, "io/6 hs m2");
      const sigR = secrets.keep(await v.sign(me, "handshake-r", th2pub));
      const encSigR = await aead2Seal(kM2, 0n, th2pub, sigR);
      const th2 = await transcript(v, "th2", th2pub, encSigR);
      const m2 = concat(m2pub, gateTag(bound, "m2-gate", th2pub, v), encSigR);
      state = new ResponderHandshake({ kind: "full", deep, hsRoot, th2, peerSign, peerAgreeHash, peerFp, frodo }, v);
      return { state, reply: cut(FLIGHT_M2, m2) };
    } catch (cause) {
      if (!state) frodo?.zero();
      throw flightError("could not accept the first flight or make the reply", cause);
    } finally {
      secrets.close();
    }
  }

  /**
   * Takes the caller's answer and gives the last flight. `onCommit` runs once the caller has proved itself and before
   * the last flight is made, with the pairing's next key. True from it: that key is kept, for good, beside the
   * pairing's current one (the caller keeps the same key as soon as the last flight tells it so). Anything else: it
   * is not, the last flight says so, and neither end moves on. What it throws ends the exchange.
   */
  async finish(
    frames: Uint8Array[],
    opts: { onCommit?: (next: Uint8Array) => Promise<boolean | void> | boolean | void } = {},
  ): Promise<{ last: Uint8Array; result: HandshakeResult }> {
    const secrets = this.#secrets, v = secrets.v;
    let next: Uint8Array | undefined;
    try {
      const pending = this.#answer;
      this.#answer = undefined;
      if (!pending) throw new Error("handshake: unexpected answer");
      const onCommit = opts.onCommit;
      let root: Uint8Array, th3: Uint8Array, close: typeof FULL_CLOSE;
      if (pending.kind === "full") {
        const { deep, hsRoot, th2, peerSign, peerAgreeHash, frodo } = pending;
        let frodoSecret: Uint8Array = EMPTY;
        try {
          const m3 = join(frames, FLIGHT_M3, m3Bytes(deep), "M3");
          const frodoCt = deep ? m3.subarray(0, FRODO_CIPHERTEXT) : EMPTY;
          if (frodo) frodoSecret = secrets.keep(frodo.decapsulate(frodoCt));
          const th2f = await transcript(v, "th2f", th2, frodoCt);
          root = await deepRoot(secrets, hsRoot, th2f, frodoSecret);
          const kM3 = await secrets.derive(root, th2f, "io/6 hs m3");
          const sigI = secrets.keep(await aead2Open(kM3, 0n, th2f, m3.subarray(frodoCt.length)));
          if (!await verify(peerSign, peerAgreeHash, "handshake-i", th2f, sigI)) {
            throw new Error("handshake: invalid initiator signature");
          }
          th3 = await transcript(v, "th3", th2f, m3);
          close = FULL_CLOSE;
        } finally {
          frodo?.zero();
        }
      } else {
        if (!Array.isArray(frames) || frames.length !== 1) throw new Error("handshake: invalid R3 frames");
        const r3 = readFrame(frames[0], FLIGHT_R3, R3_BYTES, "R3");
        root = pending.root;
        // the caller's tag opens only under a root made with the pairing's key and with what only its long-lived keys
        // give: the agreement of this end's fresh point with its long-lived P-384 key (dhSe), and its ML-KEM secret (mlkemIs)
        await aead2Open(await secrets.derive(root, pending.th2, "io/6 rs r3"), 0n, pending.th2, r3.subarray(HEADER_BYTES));
        th3 = await transcript(v, "rs-th3", pending.th2, r3);
        close = RESUMED_CLOSE;
      }
      secrets.check();
      next = await nextKey(root, th3);
      v.tell("io/6 chain", next);
      let kept = false;
      if (onCommit) {
        try {
          kept = await onCommit(next) === true;
        } catch (cause) {
          throw new Error("handshake: commit failed", { cause });
        }
        secrets.check();
      }
      const last = frame(close.type, await aead2Seal(await secrets.derive(root, th3, close.label), 0n, th3, Uint8Array.of(kept ? 1 : 0)));
      const { hash, i2r, r2i } = await sessionKeys(secrets, root, th3, last);
      secrets.check();
      return { last, result: { tx: new TransportCipher(r2i), rx: new TransportCipher(i2r), hash, peerFp: pending.peerFp, next, kept } };
    } catch (cause) {
      next?.fill(0);
      throw flightError("could not verify the answer or make the last flight", cause);
    } finally {
      this.abort();
    }
  }

  abort(): void {
    if (this.#answer?.kind === "full") this.#answer.frodo?.zero();
    this.#answer = undefined;
    this.#secrets.close();
  }
}
