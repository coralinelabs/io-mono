// Revision 5 split-event names service and SLH-DSA-SHAKE-256s name-only recovery:
// - Full Public5 ({sign, agree}) and BoxPublic5 ({root, key, cert}) stored inline in immutable `event/<digest>` records.
// - Small `head` pointer (< 8 KiB) updated atomically via compare-and-swap after complete verification.
// - Every `after` link and claim ID is a 64-byte `hash2` digest (never a 5 KB or 30 KB signature).
// - A claim gives no key: the fingerprint of the claiming device's key, and the hash of what only a reader of its
//   setup note can make (the knock). A computer answers a claim with a letter sealed to the device's key, which the
//   service keeps and cannot read; the name is bound by the device's own signature, and by nothing else.
// - Name-only recovery uses 256-bit Crockford Base32 -> kdf2 -> SLH-DSA-SHAKE-256s (64 B pub, 29,792 B sig).
//   No recovery-to-vault derivation exists: a reclaimed box enrolls devices from scratch.
// - Every single POST payload stays <= 64 KiB (bind ~28.5 KB, recover ~61.3 KB), fitting Cloudflare 128 KiB KV.
import { decodeRecoveryCode, encodeRecoveryCode, encodeTuple, fromB64u, generateRecoverySeed, recoverySlhSeed, toB64u, u64be } from "./note.ts";
import { fp, hash2, parseAgreeSet, parseSignSet, type Party, same, sign, SIZE, slhKeygen, slhSign, slhVerify, verify } from "./suite.ts";

const utf8 = new TextEncoder();

export const NAME_POST_MAX = 65_536; // 64 KiB POST body ceiling
export const RELAY_URL_MAX = 1_024; // 1 KiB relay URL ceiling
export const NAME_LINKS_MAX = 16;
export const RECOVERY_DELAY_MS = 7 * 24 * 3600_000;
export const RELEASED_HOLD_MS = 30 * 24 * 3600_000;
export const CLAIM_TTL_MS = 6 * 3600_000;
export const GONE_CLAIMS_MAX = 16;
/** How many computers' answers a claim keeps: its own computer's, and room to see that another answered too. */
export const OFFERS_MAX = 4;
/** A sealed answer's bytes at most (a workspace's keys, its relay and the first key: 24 kB). */
export const OFFER_MAX = 30_000;
export const NAME_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
// (rec6: a claim names no key, a computer answers with a sealed letter, and a name's first entry is signed by the
// claiming device. Records of the kind before, kept under rec5, are not read.)
export const RECORDS = "rec6";

export interface Public5 {
  sign: string; // canonical b64u of 3,201 B sign set
  agree: string; // canonical b64u of 2,177 B agree set
}

export interface BoxPublic5 {
  root: Public5;
  key: Public5;
  cert: string; // root triple-sig (5,235 B b64u) over encodeTuple("box-cert", rootFp, keyFp) in domain "channel"
}

export function publicOf(party: Party): Public5 {
  return { sign: toB64u(party.sign.public.bytes), agree: toB64u(party.agree.public.bytes) };
}

export function isPlainObject(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  const got = Object.keys(v as Record<string, unknown>);
  if (got.length !== keys.length) return false;
  for (let i = 0; i < keys.length; i++) if (got[i] !== keys[i]) return false;
  return true;
}

export function parsePublic5(v: unknown): { pub: Public5; signBytes: Uint8Array; agreeBytes: Uint8Array } | undefined {
  if (!isPlainObject(v, ["sign", "agree"])) return undefined;
  if (typeof v.sign !== "string" || typeof v.agree !== "string") return undefined;
  try {
    const signBytes = fromB64u(v.sign, SIZE.signSet);
    const agreeBytes = fromB64u(v.agree, SIZE.agreeSet);
    parseSignSet(signBytes);
    parseAgreeSet(agreeBytes);
    return { pub: { sign: v.sign, agree: v.agree }, signBytes, agreeBytes };
  } catch {
    return undefined;
  }
}

export async function fpOfPublic5(pub: Public5): Promise<Uint8Array> {
  const p = parsePublic5(pub);
  if (!p) throw new Error("names5: invalid public key");
  return await fp(p.signBytes, await hash2(p.agreeBytes));
}

export async function certifyBox5(root: Party, daemonPub: Public5): Promise<BoxPublic5> {
  const keyFp = await fpOfPublic5(daemonPub);
  if (same(root.fp, keyFp)) throw new Error("names5: root and daemon keys must differ");
  const cert = toB64u(await sign(root, "channel", encodeTuple("box-cert", root.fp, keyFp)));
  return { root: publicOf(root), key: daemonPub, cert };
}

export async function verifyBox5(v: unknown): Promise<{ box: BoxPublic5; rootFp: Uint8Array; keyFp: Uint8Array } | undefined> {
  if (!isPlainObject(v, ["root", "key", "cert"]) || typeof v.cert !== "string") return undefined;
  const r = parsePublic5(v.root), k = parsePublic5(v.key);
  if (!r || !k) return undefined;
  try {
    const sig = fromB64u(v.cert, SIZE.signature);
    const rootAh = await hash2(r.agreeBytes), keyAh = await hash2(k.agreeBytes);
    const rootFp = await fp(r.signBytes, rootAh), keyFp = await fp(k.signBytes, keyAh);
    if (same(rootFp, keyFp)) return undefined;
    const ok = await verify(r.signBytes, rootAh, "channel", encodeTuple("box-cert", rootFp, keyFp), sig);
    if (!ok) return undefined;
    return { box: { root: r.pub, key: k.pub, cert: v.cert }, rootFp, keyFp };
  } catch {
    return undefined;
  }
}

async function verifyPubSig(pub: Public5, domain: string, msg: Uint8Array, sigB64: string): Promise<boolean> {
  const p = parsePublic5(pub);
  if (!p) return false;
  try {
    const sig = fromB64u(sigB64, SIZE.signature);
    return await verify(p.signBytes, await hash2(p.agreeBytes), domain, msg, sig);
  } catch {
    return false;
  }
}

export function isValidRelayUrl(url: unknown, allowLocal = false): url is string {
  if (typeof url !== "string" || url.length < 8 || url.length > RELAY_URL_MAX || url.trim() !== url) return false;
  try {
    const u = new URL(url);
    if (u.username || u.password || u.hash) return false;
    if (u.protocol === "https:" || u.protocol === "wss:") return true;
    if (allowLocal && (u.protocol === "http:" || u.protocol === "ws:") && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// SLH-DSA-SHAKE-256s recovery key derivation (name-only, zero vault coupling)

export async function newRecovery5(origin: string, name: string): Promise<{ code: string; pub: string }> {
  const seed = generateRecoverySeed();
  let slhSeed: Uint8Array | undefined;
  try {
    slhSeed = await recoverySlhSeed(seed, origin, name);
    const kp = slhKeygen(slhSeed);
    kp.secretKey.fill(0);
    return { code: await encodeRecoveryCode(seed), pub: toB64u(kp.publicKey) };
  } finally {
    slhSeed?.fill(0);
    seed.fill(0);
  }
}

export async function recoveryKeypair5(code: string, origin: string, name: string): Promise<{ publicKey: Uint8Array; secretKey: Uint8Array; pub: string }> {
  const seed = await decodeRecoveryCode(code);
  let slhSeed: Uint8Array | undefined;
  try {
    slhSeed = await recoverySlhSeed(seed, origin, name);
    const kp = slhKeygen(slhSeed);
    return { ...kp, pub: toB64u(kp.publicKey) };
  } finally {
    slhSeed?.fill(0);
    seed.fill(0);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Immutable Events (`event/<digest>`) & Compact Head (`head`)

export type NameEvent =
  | { v: 5; kind: "bind"; origin: string; name: string; n: number; claimDigest: string; deviceFp: string; device: Public5; box: BoxPublic5; relay: string; recovery: string; sig: string }
  | { v: 5; kind: "rebind"; origin: string; name: string; n: number; after: string; box: BoxPublic5; relay: string; sig: string }
  | { v: 5; kind: "recover"; origin: string; name: string; n: number; after: string; box: BoxPublic5; relay: string; sig: string }
  | { v: 5; kind: "recovery"; origin: string; name: string; n: number; after: string; by: "code" | "computer"; key: string; sig: string }
  | { v: 5; kind: "release"; origin: string; name: string; n: number; after: string; by: "code" | "computer"; sig: string };

export interface GoneClaim {
  claimDigest: string;
  until: number;
}

export interface BoundHead {
  v: 5;
  state: "bound";
  name: string;
  n: number;
  boxFp: string;
  relay: string;
  firstRecovery: string; // SLH-DSA pub fixed by initial bind
  holds: string; // current active SLH-DSA pub
  firstDigest: string; // digest of initial `bind` event
  sinceDigest: string; // digest of event that appointed the current box (`bind` or last `recover`)
  boxEventDigest: string; // digest of event carrying current `BoxPublic5` (`bind`, `recover`, or `rebind`)
  tipDigest: string; // digest of last authority change (`bind`, `recover`, or `recovery`)
  chainDigests: string[]; // digests of authority-changing events after `bind` (max NAME_LINKS_MAX)
  pending?: { key: string; n: number; after: string; sig: string; at: number };
  at: number;
}

export type NameHead =
  | { v: 5; state: "claimed"; name: string; claimDigest: string; deviceFp: string; knock: string; until: number; at: number; was?: number; gone?: GoneClaim[]; offers?: string[] }
  | BoundHead
  | { v: 5; state: "released"; name: string; until: number; was: number; releaseDigest?: string; kept?: BoundHead; gone?: GoneClaim[] };

/** A computer's answer to a claim, as it is kept: the letter (b64) and its digest, in one of the claim's few places. */
export interface NameOffer {
  v: 5;
  kind: "offer";
  digest: string;
  sealed: string;
}

export interface EventKV {
  getHead(name: string): Promise<NameHead | undefined>;
  /** Atomic compare-and-swap on `head`: writes `next` only if current stored JSON equals `expected` (undefined = absent). */
  casHead(name: string, expected: NameHead | undefined, next: NameHead | undefined): Promise<boolean>;
  getEvent(name: string, digest: string): Promise<NameEvent | undefined>;
  putEvent(name: string, digest: string, event: NameEvent): Promise<void>;
  /** What is in a name's place `slot` (0 to OFFERS_MAX - 1) for answers: a later answer there takes its place. */
  getOffer(name: string, slot: number): Promise<NameOffer | undefined>;
  putOffer(name: string, slot: number, offer: NameOffer): Promise<void>;
}

/** Simple in-memory EventKV for tests (also enforces 128 KiB per-value ceiling matching Cloudflare KV). */
export class MemoryEventKV implements EventKV {
  static readonly VALUE_MAX = 131_072;
  readonly #heads = new Map<string, string>();
  readonly #events = new Map<string, string>();
  readonly #offers = new Map<string, string>();

  getHead(name: string): Promise<NameHead | undefined> {
    const raw = this.#heads.get(name);
    return Promise.resolve(raw === undefined ? undefined : JSON.parse(raw) as NameHead);
  }

  casHead(name: string, expected: NameHead | undefined, next: NameHead | undefined): Promise<boolean> {
    const cur = this.#heads.get(name);
    const exp = expected === undefined ? undefined : JSON.stringify(expected);
    if (cur !== exp) return Promise.resolve(false);
    if (next === undefined) {
      this.#heads.delete(name);
    } else {
      const encoded = JSON.stringify(next);
      if (utf8.encode(encoded).length > MemoryEventKV.VALUE_MAX) throw new Error("names5: head exceeds 128 KiB value cap");
      this.#heads.set(name, encoded);
    }
    return Promise.resolve(true);
  }

  getEvent(name: string, digest: string): Promise<NameEvent | undefined> {
    const raw = this.#events.get(`${name}/${digest}`);
    return Promise.resolve(raw === undefined ? undefined : JSON.parse(raw) as NameEvent);
  }

  putEvent(name: string, digest: string, event: NameEvent): Promise<void> {
    const encoded = canonicalEventJson(event);
    if (utf8.encode(encoded).length > MemoryEventKV.VALUE_MAX) throw new Error("names5: event exceeds 128 KiB value cap");
    const k = `${name}/${digest}`;
    const existing = this.#events.get(k);
    if (existing !== undefined && existing !== encoded) throw new Error("names5: immutable event digest conflict");
    this.#events.set(k, encoded);
    return Promise.resolve();
  }

  getOffer(name: string, slot: number): Promise<NameOffer | undefined> {
    const raw = this.#offers.get(`${name}/${slot}`);
    return Promise.resolve(raw === undefined ? undefined : JSON.parse(raw) as NameOffer);
  }

  putOffer(name: string, slot: number, offer: NameOffer): Promise<void> {
    const encoded = JSON.stringify(offer);
    if (utf8.encode(encoded).length > MemoryEventKV.VALUE_MAX) throw new Error("names5: offer exceeds 128 KiB value cap");
    this.#offers.set(`${name}/${slot}`, encoded);
    return Promise.resolve();
  }

  stats(name: string): { headBytes: number; eventCount: number; maxEventBytes: number } {
    const h = this.#heads.get(name);
    let eventCount = 0, maxEventBytes = 0;
    const prefix = `${name}/`;
    for (const [k, v] of this.#events) {
      if (k.startsWith(prefix)) {
        eventCount++;
        maxEventBytes = Math.max(maxEventBytes, utf8.encode(v).length);
      }
    }
    return { headBytes: h ? utf8.encode(h).length : 0, eventCount, maxEventBytes };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Canonical signing tuples & event digests

function boxTupleBytes(b: BoxPublic5): Uint8Array {
  return encodeTuple(
    "box-pub",
    fromB64u(b.root.sign, SIZE.signSet),
    fromB64u(b.root.agree, SIZE.agreeSet),
    fromB64u(b.key.sign, SIZE.signSet),
    fromB64u(b.key.agree, SIZE.agreeSet),
    fromB64u(b.cert, SIZE.signature),
  );
}

/** A claim's id: `knock` is the hash of the claim's knock (64 bytes), as the claim gives it. */
export async function claimDigestOf(origin: string, name: string, deviceFp: Uint8Array, knock: Uint8Array, until: number): Promise<string> {
  if (deviceFp.length !== SIZE.hash || knock.length !== SIZE.hash) throw new Error("names5: a claim names two hashes");
  return toB64u(await hash2(encodeTuple("name-claim", utf8.encode(origin), utf8.encode(name), deviceFp, knock, u64be(until))));
}

export function unclaimSignBytes(origin: string, name: string, claimDigest: string, until: number): Uint8Array {
  return encodeTuple("name-unclaim", utf8.encode(origin), utf8.encode(name), fromB64u(claimDigest, SIZE.hash), u64be(until));
}

export function bindSignBytes(p: { origin: string; name: string; n: number; claimDigest: string; deviceFp: string; box: BoxPublic5; relay: string; recovery: string }): Uint8Array {
  return encodeTuple(
    "name-bind",
    utf8.encode(p.origin),
    utf8.encode(p.name),
    u64be(p.n),
    fromB64u(p.claimDigest, SIZE.hash),
    fromB64u(p.deviceFp, SIZE.hash),
    boxTupleBytes(p.box),
    utf8.encode(p.relay),
    fromB64u(p.recovery, SIZE.slhPublic),
  );
}

export function rebindSignBytes(p: { origin: string; name: string; n: number; after: string; box: BoxPublic5; relay: string }): Uint8Array {
  return encodeTuple(
    "name-rebind",
    utf8.encode(p.origin),
    utf8.encode(p.name),
    u64be(p.n),
    fromB64u(p.after, SIZE.hash),
    boxTupleBytes(p.box),
    utf8.encode(p.relay),
  );
}

export function recoverSignBytes(p: { origin: string; name: string; n: number; after: string; box: BoxPublic5; relay: string }): Uint8Array {
  return encodeTuple(
    "name-recover",
    utf8.encode(p.origin),
    utf8.encode(p.name),
    u64be(p.n),
    fromB64u(p.after, SIZE.hash),
    boxTupleBytes(p.box),
    utf8.encode(p.relay),
  );
}

export function recoveryRotateSignBytes(p: { origin: string; name: string; n: number; after: string; by: "code" | "computer"; key: string }): Uint8Array {
  return encodeTuple(
    "name-recovery",
    utf8.encode(p.origin),
    utf8.encode(p.name),
    u64be(p.n),
    fromB64u(p.after, SIZE.hash),
    utf8.encode(p.by),
    fromB64u(p.key, SIZE.slhPublic),
  );
}

export function releaseSignBytes(p: { origin: string; name: string; n: number; after: string; by: "code" | "computer" }): Uint8Array {
  return encodeTuple(
    "name-release",
    utf8.encode(p.origin),
    utf8.encode(p.name),
    u64be(p.n),
    fromB64u(p.after, SIZE.hash),
    utf8.encode(p.by),
  );
}

/** Deterministic content digest of any immutable NameEvent (64-byte hash2 as canonical b64u). */
export async function eventDigest(ev: NameEvent): Promise<string> {
  return toB64u(await hash2(utf8.encode(canonicalEventJson(ev))));
}

export function canonicalEventJson(ev: NameEvent): string {
  switch (ev.kind) {
    case "bind":
      return JSON.stringify({ v: 5, kind: "bind", origin: ev.origin, name: ev.name, n: ev.n, claimDigest: ev.claimDigest, deviceFp: ev.deviceFp, device: ev.device, box: ev.box, relay: ev.relay, recovery: ev.recovery, sig: ev.sig });
    case "rebind":
      return JSON.stringify({ v: 5, kind: "rebind", origin: ev.origin, name: ev.name, n: ev.n, after: ev.after, box: ev.box, relay: ev.relay, sig: ev.sig });
    case "recover":
      return JSON.stringify({ v: 5, kind: "recover", origin: ev.origin, name: ev.name, n: ev.n, after: ev.after, box: ev.box, relay: ev.relay, sig: ev.sig });
    case "recovery":
      return JSON.stringify({ v: 5, kind: "recovery", origin: ev.origin, name: ev.name, n: ev.n, after: ev.after, by: ev.by, key: ev.key, sig: ev.sig });
    case "release":
      return JSON.stringify({ v: 5, kind: "release", origin: ev.origin, name: ev.name, n: ev.n, after: ev.after, by: ev.by, sig: ev.sig });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Signing helpers (for CLI / browser worker / tests)

/** What a claim sends. No key and no signature: a claim proves nothing, and nothing is taken on its word (`knock`: the claim's knock itself, 32 bytes; its hash is what is sent). */
export interface Claim {
  claimDigest: string;
  deviceFp: string;
  knock: string;
  until: number;
}

export async function makeClaim(origin: string, name: string, deviceFp: Uint8Array, knock: Uint8Array, until: number): Promise<Claim> {
  const hashed = await hash2(bytesOf(knock, SIZE.secret));
  return { claimDigest: await claimDigestOf(origin, name, deviceFp, hashed, until), deviceFp: toB64u(deviceFp), knock: toB64u(hashed), until };
}

function bytesOf(v: Uint8Array, length: number): Uint8Array {
  if (!(v instanceof Uint8Array) || v.length !== length) throw new Error(`names5: not ${length} bytes`);
  return v;
}

/** Gives a claim up: the claiming device's signature, with its key (the claim named only its fingerprint). */
export async function signUnclaim(device: Party, origin: string, name: string, claimDigest: string, until: number): Promise<{ claimDigest: string; until: number; device: Public5; sig: string }> {
  const sig = toB64u(await sign(device, "unclaim", unclaimSignBytes(origin, name, claimDigest, until)));
  return { claimDigest, until, device: publicOf(device), sig };
}

/** The name's first entry: the claiming device's own signature that `box` is its computer. */
export async function signBind(device: Party, p: { origin: string; name: string; n: number; claimDigest: string; box: BoxPublic5; relay: string; recovery: string }): Promise<Extract<NameEvent, { kind: "bind" }>> {
  const deviceFp = toB64u(device.fp);
  const sig = toB64u(await sign(device, "bind", bindSignBytes({ ...p, deviceFp })));
  return { v: 5, kind: "bind", origin: p.origin, name: p.name, n: p.n, claimDigest: p.claimDigest, deviceFp, device: publicOf(device), box: p.box, relay: p.relay, recovery: p.recovery, sig };
}

export async function signRebind(root: Party, p: { origin: string; name: string; n: number; after: string; box: BoxPublic5; relay: string }): Promise<Extract<NameEvent, { kind: "rebind" }>> {
  const sig = toB64u(await sign(root, "name", rebindSignBytes(p)));
  return { v: 5, kind: "rebind", ...p, sig };
}

export async function signRecover(slhSecret: Uint8Array, p: { origin: string; name: string; n: number; after: string; box: BoxPublic5; relay: string }): Promise<Extract<NameEvent, { kind: "recover" }>> {
  const sig = toB64u(await slhSign(slhSecret, "recover", recoverSignBytes(p)));
  return { v: 5, kind: "recover", ...p, sig };
}

export async function signRecoveryRotateByCode(slhSecret: Uint8Array, p: { origin: string; name: string; n: number; after: string; key: string }): Promise<Extract<NameEvent, { kind: "recovery" }>> {
  const sig = toB64u(await slhSign(slhSecret, "recover", recoveryRotateSignBytes({ ...p, by: "code" })));
  return { v: 5, kind: "recovery", origin: p.origin, name: p.name, n: p.n, after: p.after, by: "code", key: p.key, sig };
}

export async function signRecoveryRotateByComputer(root: Party, p: { origin: string; name: string; n: number; after: string; key: string }): Promise<Extract<NameEvent, { kind: "recovery" }>> {
  const sig = toB64u(await sign(root, "name", recoveryRotateSignBytes({ ...p, by: "computer" })));
  return { v: 5, kind: "recovery", origin: p.origin, name: p.name, n: p.n, after: p.after, by: "computer", key: p.key, sig };
}

export async function signReleaseByCode(slhSecret: Uint8Array, p: { origin: string; name: string; n: number; after: string }): Promise<Extract<NameEvent, { kind: "release" }>> {
  const sig = toB64u(await slhSign(slhSecret, "recover", releaseSignBytes({ ...p, by: "code" })));
  return { v: 5, kind: "release", ...p, by: "code", sig };
}

export async function signReleaseByComputer(root: Party, p: { origin: string; name: string; n: number; after: string }): Promise<Extract<NameEvent, { kind: "release" }>> {
  const sig = toB64u(await sign(root, "name", releaseSignBytes({ ...p, by: "computer" })));
  return { v: 5, kind: "release", ...p, by: "computer", sig };
}

// ---------------------------------------------------------------------------------------------------------------
// Split-event NameService5 (verifies every mutation against current state, stores immutable event, CASes head)

export type OpResult = { ok: true; head: NameHead; digest?: string } | { ok: false; status: number; error: string };

function checkPostSize(v: unknown): boolean {
  return utf8.encode(JSON.stringify(v)).length <= NAME_POST_MAX;
}

function liveGone(head: NameHead | undefined, now: number): GoneClaim[] {
  if (!head || head.state === "bound") return [];
  return (head.gone ?? []).filter((g) => g.until > now);
}

/**
 * The origin a bound name's history is of: every event of it says that origin and is signed over it
 * (`verifyNameHistory`), so the history takes events of that origin and of no other. Read from the event that names
 * the name's box, which every bound name has.
 */
async function historyOrigin(kv: EventKV, head: BoundHead): Promise<string | undefined> {
  return (await kv.getEvent(head.name, head.boxEventDigest))?.origin;
}

/** What is answered to a change asked under another origin than the name's history is of (a relay that goes by more than one name). */
const OTHER_ORIGIN: OpResult = { ok: false, status: 409, error: "name is kept under another origin" };

async function maturePending(kv: EventKV, head: BoundHead, origin: string, now: number): Promise<BoundHead> {
  if (!head.pending || now < head.pending.at + RECOVERY_DELAY_MS) return head;
  if (head.chainDigests.length >= NAME_LINKS_MAX) return { ...head, pending: undefined };
  // The change that waited becomes an event of the name's history, and only of the origin that history is of: it
  // was signed over that origin. Whoever reads the name under another of the relay's names leaves it waiting (this
  // is done on reading, by anyone: an event of the reader's origin with that signature is one nobody can verify,
  // at the tip of the history for good, and the name with it).
  const boxEv = await kv.getEvent(head.name, head.boxEventDigest);
  if (!boxEv || !("box" in boxEv) || boxEv.origin !== origin) return head;
  const ev: Extract<NameEvent, { kind: "recovery" }> = {
    v: 5,
    kind: "recovery",
    origin,
    name: head.name,
    n: head.pending.n,
    after: head.pending.after,
    by: "computer",
    key: head.pending.key,
    sig: head.pending.sig,
  };
  // (and it is the event its signature is of, by the computer the name is bound to: one that is not is never written)
  if (!await verifyPubSig(boxEv.box.root, "name", recoveryRotateSignBytes(ev), ev.sig)) return { ...head, pending: undefined };
  const d = await eventDigest(ev);
  await kv.putEvent(head.name, d, ev);
  return {
    v: 5,
    state: "bound",
    name: head.name,
    n: head.pending.n,
    boxFp: head.boxFp,
    relay: head.relay,
    firstRecovery: head.firstRecovery,
    holds: head.pending.key,
    firstDigest: head.firstDigest,
    sinceDigest: head.sinceDigest,
    boxEventDigest: head.boxEventDigest,
    tipDigest: d,
    chainDigests: [...head.chainDigests, d],
    at: head.at,
  };
}

export class NameService5 {
  constructor(
    readonly origin: string,
    readonly kv: EventKV,
    readonly opts: { allowLocalRelay?: boolean; reserved?: ReadonlySet<string> } = {},
  ) {}

  async resolve(name: string, now = Date.now()): Promise<{ head: NameHead; boxEvent?: NameEvent } | undefined> {
    if (!NAME_RE.test(name)) return undefined;
    const saved = await this.kv.getHead(name);
    if (!saved) return undefined;
    if (saved.state === "claimed" && saved.until <= now) return undefined;
    if (saved.state === "released" && saved.until <= now) return undefined;
    if (saved.state === "bound") {
      const effective = await maturePending(this.kv, saved, this.origin, now);
      if (effective !== saved && !await this.kv.casHead(name, saved, effective)) {
        const latest = await this.kv.getHead(name);
        if (!latest || (latest.state !== "bound" && latest.until <= now)) return undefined;
        return latest.state === "bound"
          ? { head: latest, boxEvent: await this.kv.getEvent(name, latest.boxEventDigest) }
          : { head: latest };
      }
      const boxEvent = await this.kv.getEvent(name, effective.boxEventDigest);
      return { head: effective, boxEvent };
    }
    return { head: saved };
  }

  /**
   * A claim: the name is held, for some hours, for the device whose key has the fingerprint `deviceFp`, and answers
   * are taken from whoever shows the knock whose hash is `knock`. No key comes with it and nothing is signed: the
   * service could not check a signature without the key, and it is given no key before the name is bound, so that
   * neither it nor anyone it tells can write to the device as a computer would.
   */
  async claim(name: string, body: unknown, now = Date.now()): Promise<OpResult> {
    if (!NAME_RE.test(name)) return { ok: false, status: 400, error: "invalid name" };
    if (this.opts.reserved?.has(name)) return { ok: false, status: 409, error: "reserved name" };
    if (!checkPostSize(body)) return { ok: false, status: 400, error: "body exceeds 64 KiB" };
    if (!isPlainObject(body, ["claimDigest", "deviceFp", "knock", "until"])) return { ok: false, status: 400, error: "malformed claim" };
    if (typeof body.until !== "number" || !Number.isSafeInteger(body.until) || body.until <= now || body.until > now + CLAIM_TTL_MS + 60_000) {
      return { ok: false, status: 400, error: "invalid claim expiry" };
    }
    if (typeof body.claimDigest !== "string" || typeof body.deviceFp !== "string" || typeof body.knock !== "string") return { ok: false, status: 400, error: "malformed claim" };
    let devFp: Uint8Array, knock: Uint8Array;
    try {
      devFp = fromB64u(body.deviceFp, SIZE.hash);
      knock = fromB64u(body.knock, SIZE.hash);
    } catch {
      return { ok: false, status: 400, error: "malformed claim" };
    }
    const digest = await claimDigestOf(this.origin, name, devFp, knock, body.until);
    if (digest !== body.claimDigest) return { ok: false, status: 400, error: "claim digest mismatch" };

    const saved = await this.kv.getHead(name);
    if (saved) {
      if (saved.state === "bound") return { ok: false, status: 409, error: "name is bound" };
      if (saved.state === "claimed" && saved.until > now) {
        if (saved.claimDigest === digest) return { ok: true, head: saved, digest };
        return { ok: false, status: 409, error: "name is claimed" };
      }
      if (saved.state === "released" && saved.until > now) return { ok: false, status: 409, error: "name is in release hold" };
    }
    const gone = liveGone(saved, now);
    if (gone.some((g) => g.claimDigest === digest)) return { ok: false, status: 409, error: "claim was cancelled" };

    const next: NameHead = {
      v: 5,
      state: "claimed",
      name,
      claimDigest: digest,
      deviceFp: body.deviceFp,
      knock: body.knock,
      until: body.until,
      at: now,
      ...(saved && saved.was !== undefined ? { was: saved.was } : {}),
      ...(gone.length ? { gone } : {}),
    };
    if (!await this.kv.casHead(name, saved, next)) return { ok: false, status: 409, error: "concurrent update" };
    return { ok: true, head: next, digest };
  }

  /**
   * A computer's answer to a claim: a letter sealed to the claiming device's key, kept as it came. The service
   * cannot read it and judges nothing in it; it takes it from whoever shows the claim's knock, which a reader of the
   * setup note can make and a stranger cannot, and keeps a few (the claim's own computer's, and another's if another
   * answers: the device sees that more than one did). An answer binds nothing: only the device's signature does.
   */
  async offer(name: string, body: unknown, now = Date.now()): Promise<OpResult> {
    if (!checkPostSize(body)) return { ok: false, status: 400, error: "body exceeds 64 KiB" };
    if (!isPlainObject(body, ["claimDigest", "knock", "sealed"]) || typeof body.claimDigest !== "string" || typeof body.knock !== "string" || typeof body.sealed !== "string") {
      return { ok: false, status: 400, error: "malformed offer" };
    }
    let shown: Uint8Array, sealed: Uint8Array;
    try {
      shown = await hash2(fromB64u(body.knock, SIZE.secret));
      sealed = fromB64u(body.sealed);
    } catch {
      return { ok: false, status: 400, error: "malformed offer" };
    }
    if (sealed.length < 1 || sealed.length > OFFER_MAX) return { ok: false, status: 400, error: "an answer of no size Io takes" };
    const digest = toB64u(await hash2(sealed));
    for (let tries = 0; tries < 4; tries++) {
      const saved = await this.kv.getHead(name);
      if (!saved || saved.state !== "claimed" || saved.until <= now || saved.claimDigest !== body.claimDigest) return { ok: false, status: 404, error: "no matching claim" };
      if (!same(shown, fromB64u(saved.knock, SIZE.hash))) return { ok: false, status: 403, error: "not this claim's knock" };
      const offers = saved.offers ?? [];
      let slot = offers.indexOf(digest), head: NameHead = saved;
      if (slot < 0) {
        if (offers.length >= OFFERS_MAX) return { ok: false, status: 409, error: "this claim has all the answers it takes" };
        head = { ...saved, offers: [...offers, digest] };
        // (the place is this answer's once the head says so, and is written only then: two answers that come at once
        // never write the same place)
        if (!await this.kv.casHead(name, saved, head)) continue;
        slot = offers.length;
      }
      await this.kv.putOffer(name, slot, { v: 5, kind: "offer", digest, sealed: body.sealed });
      return { ok: true, head, digest };
    }
    return { ok: false, status: 409, error: "concurrent update" };
  }

  /** An answer a live claim keeps, by its digest; nothing for one it does not list, or whose place holds another's. */
  async readOffer(name: string, digest: string, now = Date.now()): Promise<NameOffer | undefined> {
    const saved = await this.kv.getHead(name);
    if (!saved || saved.state !== "claimed" || saved.until <= now) return undefined;
    const slot = (saved.offers ?? []).indexOf(digest);
    const kept = slot < 0 ? undefined : await this.kv.getOffer(name, slot);
    return kept?.digest === digest ? kept : undefined;
  }

  async unclaim(name: string, body: unknown, now = Date.now()): Promise<OpResult> {
    if (!checkPostSize(body)) return { ok: false, status: 400, error: "body exceeds 64 KiB" };
    if (!isPlainObject(body, ["claimDigest", "until", "device", "sig"]) || typeof body.claimDigest !== "string" || typeof body.until !== "number" || typeof body.sig !== "string") {
      return { ok: false, status: 400, error: "malformed unclaim" };
    }
    const device = parsePublic5(body.device);
    if (!device) return { ok: false, status: 400, error: "invalid public key" };
    const saved = await this.kv.getHead(name);
    if (!saved || saved.state !== "claimed" || saved.until <= now || saved.claimDigest !== body.claimDigest || saved.until !== body.until) {
      return { ok: false, status: 404, error: "no matching claim" };
    }
    // (the claim named a fingerprint: the key that has it comes now, with its signature)
    if (toB64u(await fp(device.signBytes, await hash2(device.agreeBytes))) !== saved.deviceFp ||
      !await verifyPubSig(device.pub, "unclaim", unclaimSignBytes(this.origin, name, saved.claimDigest, saved.until), body.sig)) {
      return { ok: false, status: 403, error: "bad unclaim signature" };
    }
    const gone = liveGone(saved, now);
    if (gone.length >= GONE_CLAIMS_MAX) return { ok: false, status: 409, error: "too many cancelled claims" };
    const next: NameHead = {
      v: 5,
      state: "released",
      name,
      until: now, // immediately claimable by someone else, while `gone` blocks replaying this cancelled claim
      was: saved.was ?? 0,
      gone: [...gone, { claimDigest: saved.claimDigest, until: saved.until }],
    };
    if (!await this.kv.casHead(name, saved, next)) return { ok: false, status: 409, error: "concurrent update" };
    return { ok: true, head: next };
  }

  async bind(name: string, body: unknown, now = Date.now()): Promise<OpResult> {
    if (!checkPostSize(body)) return { ok: false, status: 400, error: "body exceeds 64 KiB" };
    if (!isPlainObject(body, ["v", "kind", "origin", "name", "n", "claimDigest", "deviceFp", "device", "box", "relay", "recovery", "sig"])) {
      return { ok: false, status: 400, error: "malformed bind" };
    }
    if (body.v !== 5 || body.kind !== "bind" || body.origin !== this.origin || body.name !== name) return { ok: false, status: 400, error: "bind mismatch" };
    if (!isValidRelayUrl(body.relay, this.opts.allowLocalRelay)) return { ok: false, status: 400, error: "invalid relay URL" };
    if (typeof body.recovery !== "string" || typeof body.sig !== "string" || typeof body.claimDigest !== "string" || typeof body.deviceFp !== "string") {
      return { ok: false, status: 400, error: "malformed bind fields" };
    }
    try {
      fromB64u(body.recovery, SIZE.slhPublic);
      fromB64u(body.claimDigest, SIZE.hash);
      fromB64u(body.deviceFp, SIZE.hash);
    } catch {
      return { ok: false, status: 400, error: "invalid recovery/digest encoding" };
    }
    const saved = await this.kv.getHead(name);
    if (!saved || saved.state !== "claimed" || saved.until <= now) return { ok: false, status: 404, error: "no active claim" };
    const expectedN = (saved.was ?? 0) + 1;
    if (body.n !== expectedN || body.claimDigest !== saved.claimDigest || body.deviceFp !== saved.deviceFp) {
      return { ok: false, status: 409, error: "claim or sequence mismatch" };
    }
    // The claim named a fingerprint. The key that has it comes with the bind, and signs it: a name is bound by the
    // claiming device's private key and by nothing else (no answer, no knock, nothing a note carries).
    const device = parsePublic5(body.device);
    if (!device || toB64u(await fp(device.signBytes, await hash2(device.agreeBytes))) !== saved.deviceFp) {
      return { ok: false, status: 403, error: "not the claiming device's key" };
    }
    const boxCheck = await verifyBox5(body.box);
    if (!boxCheck) return { ok: false, status: 400, error: "invalid box public key" };
    const ev: Extract<NameEvent, { kind: "bind" }> = {
      v: 5,
      kind: "bind",
      origin: this.origin,
      name,
      n: expectedN,
      claimDigest: saved.claimDigest,
      deviceFp: saved.deviceFp,
      device: device.pub,
      box: boxCheck.box,
      relay: body.relay,
      recovery: body.recovery,
      sig: body.sig,
    };
    if (!await verifyPubSig(device.pub, "bind", bindSignBytes(ev), ev.sig)) {
      return { ok: false, status: 403, error: "bad bind signature" };
    }
    const digest = await eventDigest(ev);
    await this.kv.putEvent(name, digest, ev);
    const next: BoundHead = {
      v: 5,
      state: "bound",
      name,
      n: expectedN,
      boxFp: toB64u(boxCheck.rootFp),
      relay: ev.relay,
      firstRecovery: ev.recovery,
      holds: ev.recovery,
      firstDigest: digest,
      sinceDigest: digest,
      boxEventDigest: digest,
      tipDigest: digest,
      chainDigests: [],
      at: now,
    };
    if (!await this.kv.casHead(name, saved, next)) return { ok: false, status: 409, error: "concurrent update" };
    return { ok: true, head: next, digest };
  }

  async rebind(name: string, body: unknown, now = Date.now()): Promise<OpResult> {
    if (!checkPostSize(body)) return { ok: false, status: 400, error: "body exceeds 64 KiB" };
    if (!isPlainObject(body, ["v", "kind", "origin", "name", "n", "after", "box", "relay", "sig"])) return { ok: false, status: 400, error: "malformed rebind" };
    if (body.v !== 5 || body.kind !== "rebind" || body.origin !== this.origin || body.name !== name) return { ok: false, status: 400, error: "rebind mismatch" };
    if (!isValidRelayUrl(body.relay, this.opts.allowLocalRelay)) return { ok: false, status: 400, error: "invalid relay URL" };
    if (typeof body.after !== "string" || typeof body.sig !== "string") return { ok: false, status: 400, error: "malformed rebind fields" };
    const saved = await this.kv.getHead(name);
    if (!saved || saved.state !== "bound") return { ok: false, status: 404, error: "name not bound" };
    if (await historyOrigin(this.kv, saved) !== this.origin) return OTHER_ORIGIN;
    const cur = await maturePending(this.kv, saved, this.origin, now);
    if (body.n !== cur.n + 1 || body.after !== cur.sinceDigest) return { ok: false, status: 409, error: "sequence or after mismatch" };
    const boxCheck = await verifyBox5(body.box);
    if (!boxCheck || toB64u(boxCheck.rootFp) !== cur.boxFp) return { ok: false, status: 403, error: "rebind cannot change root key" };
    const ev: Extract<NameEvent, { kind: "rebind" }> = {
      v: 5,
      kind: "rebind",
      origin: this.origin,
      name,
      n: cur.n + 1,
      after: cur.sinceDigest,
      box: boxCheck.box,
      relay: body.relay,
      sig: body.sig,
    };
    if (!await verifyPubSig(boxCheck.box.root, "name", rebindSignBytes(ev), ev.sig)) {
      return { ok: false, status: 403, error: "bad rebind signature" };
    }
    const digest = await eventDigest(ev);
    await this.kv.putEvent(name, digest, ev);
    // (a change drops a replacement of the recovery key that the computer asked for: it was asked as the next change,
    // and this one takes its count)
    const next: BoundHead = { ...cur, n: ev.n, relay: ev.relay, boxEventDigest: digest, pending: undefined };
    if (!await this.kv.casHead(name, saved, next)) return { ok: false, status: 409, error: "concurrent update" };
    return { ok: true, head: next, digest };
  }

  async recover(name: string, body: unknown, now = Date.now()): Promise<OpResult> {
    if (!checkPostSize(body)) return { ok: false, status: 400, error: "body exceeds 64 KiB" };
    if (!isPlainObject(body, ["v", "kind", "origin", "name", "n", "after", "box", "relay", "sig"])) return { ok: false, status: 400, error: "malformed recover" };
    if (body.v !== 5 || body.kind !== "recover" || body.origin !== this.origin || body.name !== name) return { ok: false, status: 400, error: "recover mismatch" };
    if (!isValidRelayUrl(body.relay, this.opts.allowLocalRelay)) return { ok: false, status: 400, error: "invalid relay URL" };
    if (typeof body.after !== "string" || typeof body.sig !== "string") return { ok: false, status: 400, error: "malformed recover fields" };

    const saved = await this.kv.getHead(name);
    let base: BoundHead | undefined;
    if (saved?.state === "bound") base = await maturePending(this.kv, saved, this.origin, now);
    else if (saved?.state === "released" && saved.until > now && saved.kept) base = saved.kept;
    if (!base) return { ok: false, status: 404, error: "name cannot be recovered" };
    if (await historyOrigin(this.kv, base) !== this.origin) return OTHER_ORIGIN;
    if (base.chainDigests.length >= NAME_LINKS_MAX) return { ok: false, status: 409, error: "recovery chain limit reached" };
    const nextN = (saved?.state === "released" ? saved.was : base.n) + 1;
    if (body.n !== nextN || body.after !== base.tipDigest) return { ok: false, status: 409, error: "sequence or after mismatch" };
    const boxCheck = await verifyBox5(body.box);
    if (!boxCheck) return { ok: false, status: 400, error: "invalid replacement box" };
    const ev: Extract<NameEvent, { kind: "recover" }> = {
      v: 5,
      kind: "recover",
      origin: this.origin,
      name,
      n: nextN,
      after: base.tipDigest,
      box: boxCheck.box,
      relay: body.relay,
      sig: body.sig,
    };
    const slhPub = fromB64u(base.holds, SIZE.slhPublic);
    let slhSig: Uint8Array;
    try {
      slhSig = fromB64u(ev.sig, SIZE.slhSignature);
    } catch {
      return { ok: false, status: 400, error: "invalid recovery signature length" };
    }
    if (!await slhVerify(slhPub, "recover", recoverSignBytes(ev), slhSig)) {
      return { ok: false, status: 403, error: "bad recovery signature" };
    }
    const digest = await eventDigest(ev);
    await this.kv.putEvent(name, digest, ev);
    const next: BoundHead = {
      v: 5,
      state: "bound",
      name,
      n: ev.n,
      boxFp: toB64u(boxCheck.rootFp),
      relay: ev.relay,
      firstRecovery: base.firstRecovery,
      holds: base.holds,
      firstDigest: base.firstDigest,
      sinceDigest: digest,
      boxEventDigest: digest,
      tipDigest: digest,
      chainDigests: [...base.chainDigests, digest],
      at: now,
    };
    if (!await this.kv.casHead(name, saved, next)) return { ok: false, status: 409, error: "concurrent update" };
    return { ok: true, head: next, digest };
  }

  async rotateRecovery(name: string, body: unknown, now = Date.now()): Promise<OpResult> {
    if (!checkPostSize(body)) return { ok: false, status: 400, error: "body exceeds 64 KiB" };
    if (!isPlainObject(body, ["v", "kind", "origin", "name", "n", "after", "by", "key", "sig"])) return { ok: false, status: 400, error: "malformed rotation" };
    if (body.v !== 5 || body.kind !== "recovery" || body.origin !== this.origin || body.name !== name) return { ok: false, status: 400, error: "rotation mismatch" };
    if ((body.by !== "code" && body.by !== "computer") || typeof body.after !== "string" || typeof body.key !== "string" || typeof body.sig !== "string") {
      return { ok: false, status: 400, error: "malformed rotation fields" };
    }
    try {
      fromB64u(body.key, SIZE.slhPublic);
    } catch {
      return { ok: false, status: 400, error: "invalid replacement recovery key" };
    }
    const saved = await this.kv.getHead(name);
    if (!saved || saved.state !== "bound") return { ok: false, status: 404, error: "name not bound" };
    if (await historyOrigin(this.kv, saved) !== this.origin) return OTHER_ORIGIN;
    const cur = await maturePending(this.kv, saved, this.origin, now);
    if (cur.chainDigests.length >= NAME_LINKS_MAX) return { ok: false, status: 409, error: "recovery chain limit reached" };
    if (body.n !== cur.n + 1 || body.after !== cur.tipDigest) return { ok: false, status: 409, error: "sequence or after mismatch" };
    const ev: Extract<NameEvent, { kind: "recovery" }> = {
      v: 5,
      kind: "recovery",
      origin: this.origin,
      name,
      n: cur.n + 1,
      after: cur.tipDigest,
      by: body.by,
      key: body.key,
      sig: body.sig,
    };
    if (ev.by === "code") {
      let slhSig: Uint8Array;
      try {
        slhSig = fromB64u(ev.sig, SIZE.slhSignature);
      } catch {
        return { ok: false, status: 400, error: "invalid recovery signature length" };
      }
      if (!await slhVerify(fromB64u(cur.holds, SIZE.slhPublic), "recover", recoveryRotateSignBytes(ev), slhSig)) {
        return { ok: false, status: 403, error: "bad recovery signature" };
      }
      const digest = await eventDigest(ev);
      await this.kv.putEvent(name, digest, ev);
      const next: BoundHead = { ...cur, n: ev.n, holds: ev.key, tipDigest: digest, chainDigests: [...cur.chainDigests, digest], pending: undefined };
      if (!await this.kv.casHead(name, saved, next)) return { ok: false, status: 409, error: "concurrent update" };
      return { ok: true, head: next, digest };
    }
    // Computer-requested rotation waits RECOVERY_DELAY_MS (7 days) unless preempted by recovery code.
    const boxEv = await this.kv.getEvent(name, cur.boxEventDigest);
    if (!boxEv || !("box" in boxEv)) return { ok: false, status: 500, error: "missing box event" };
    if (!await verifyPubSig(boxEv.box.root, "name", recoveryRotateSignBytes(ev), ev.sig)) {
      return { ok: false, status: 403, error: "bad computer signature" };
    }
    const next: BoundHead = { ...cur, pending: { key: ev.key, n: ev.n, after: ev.after, sig: ev.sig, at: now } };
    if (!await this.kv.casHead(name, saved, next)) return { ok: false, status: 409, error: "concurrent update" };
    return { ok: true, head: next };
  }

  async release(name: string, body: unknown, now = Date.now()): Promise<OpResult> {
    if (!checkPostSize(body)) return { ok: false, status: 400, error: "body exceeds 64 KiB" };
    if (!isPlainObject(body, ["v", "kind", "origin", "name", "n", "after", "by", "sig"])) return { ok: false, status: 400, error: "malformed release" };
    if (body.v !== 5 || body.kind !== "release" || body.origin !== this.origin || body.name !== name) return { ok: false, status: 400, error: "release mismatch" };
    if ((body.by !== "code" && body.by !== "computer") || typeof body.after !== "string" || typeof body.sig !== "string") {
      return { ok: false, status: 400, error: "malformed release fields" };
    }
    const saved = await this.kv.getHead(name);
    if (!saved || saved.state !== "bound") return { ok: false, status: 404, error: "name not bound" };
    if (await historyOrigin(this.kv, saved) !== this.origin) return OTHER_ORIGIN;
    const cur = await maturePending(this.kv, saved, this.origin, now);
    if (body.n !== cur.n + 1 || body.after !== cur.tipDigest) return { ok: false, status: 409, error: "sequence or after mismatch" };
    const ev: Extract<NameEvent, { kind: "release" }> = {
      v: 5,
      kind: "release",
      origin: this.origin,
      name,
      n: cur.n + 1,
      after: cur.tipDigest,
      by: body.by,
      sig: body.sig,
    };
    if (ev.by === "code") {
      let slhSig: Uint8Array;
      try {
        slhSig = fromB64u(ev.sig, SIZE.slhSignature);
      } catch {
        return { ok: false, status: 400, error: "invalid recovery signature length" };
      }
      if (!await slhVerify(fromB64u(cur.holds, SIZE.slhPublic), "recover", releaseSignBytes(ev), slhSig)) {
        return { ok: false, status: 403, error: "bad recovery signature" };
      }
    } else {
      const boxEv = await this.kv.getEvent(name, cur.boxEventDigest);
      if (!boxEv || !("box" in boxEv)) return { ok: false, status: 500, error: "missing box event" };
      if (!await verifyPubSig(boxEv.box.root, "name", releaseSignBytes(ev), ev.sig)) {
        return { ok: false, status: 403, error: "bad computer signature" };
      }
    }
    const digest = await eventDigest(ev);
    await this.kv.putEvent(name, digest, ev);
    const next: NameHead = {
      v: 5,
      state: "released",
      name,
      until: now + RELEASED_HOLD_MS,
      was: ev.n,
      releaseDigest: digest,
      // Computer-only release retains `kept` during hold so the recovery key can still reclaim the name.
      ...(ev.by === "computer" ? { kept: { ...cur, pending: undefined } } : {}),
    };
    if (!await this.kv.casHead(name, saved, next)) return { ok: false, status: 409, error: "concurrent update" };
    return { ok: true, head: next, digest };
  }
}

/**
 * Full client-side verification of a bound name's split event chain (never trusts the names service!).
 * Checks digest integrity, the first entry's signature by the device that claimed, every authority link (`recover` /
 * `recovery`), and optional `rebind`. Whose first entry it is, is known only to who pins the device's key
 * (`pinned.devicePub`: the device itself, and the computer that was given its setup note); without it the history is
 * held to be of one piece, and no more.
 */
export async function verifyNameHistory(
  origin: string,
  name: string,
  head: BoundHead,
  loadEvent: (digest: string) => Promise<NameEvent | undefined>,
  pinned?: { devicePub?: Public5; firstRecovery?: string },
): Promise<{ box: BoxPublic5; rootFp: Uint8Array; relay: string; holds: string } | undefined> {
  let loadError: unknown;
  const fetchEvent = async (digest: string): Promise<NameEvent | undefined> => {
    try {
      return await loadEvent(digest);
    } catch (e) {
      loadError = e;
      throw e;
    }
  };
  try {
    if (!head || head.v !== 5 || head.state !== "bound" || head.name !== name || !Array.isArray(head.chainDigests) || head.chainDigests.length > NAME_LINKS_MAX) return undefined;
    const first = await fetchEvent(head.firstDigest);
    if (!first || first.kind !== "bind" || first.origin !== origin || first.name !== name) return undefined;
    if (await eventDigest(first) !== head.firstDigest) return undefined;
    if (pinned?.devicePub && (first.device?.sign !== pinned.devicePub.sign || first.device?.agree !== pinned.devicePub.agree)) return undefined;
    if (pinned?.firstRecovery && first.recovery !== pinned.firstRecovery) return undefined;
    const firstDevice = parsePublic5(first.device);
    if (!firstDevice || toB64u(await fp(firstDevice.signBytes, await hash2(firstDevice.agreeBytes))) !== first.deviceFp) return undefined;
    const firstBox = await verifyBox5(first.box);
    if (!firstBox) return undefined;
    if (!await verifyPubSig(firstDevice.pub, "bind", bindSignBytes(first), first.sig)) return undefined;

    let holds = first.recovery;
    let curBox = firstBox.box;
    let curRootFp = firstBox.rootFp;
    let curRelay = first.relay;
    let tip = head.firstDigest;
    let since = head.firstDigest;
    let sinceN = first.n;
    let prevN = first.n;

    for (const d of head.chainDigests) {
      const ev = await fetchEvent(d);
      if (!ev || ev.kind === "bind" || ev.origin !== origin || ev.name !== name || ev.after !== tip || ev.n <= prevN) return undefined;
      if (await eventDigest(ev) !== d) return undefined;
      if (ev.kind === "recover") {
        const b = await verifyBox5(ev.box);
        if (!b) return undefined;
        if (!await slhVerify(fromB64u(holds, SIZE.slhPublic), "recover", recoverSignBytes(ev), fromB64u(ev.sig, SIZE.slhSignature))) {
          return undefined;
        }
        curBox = b.box;
        curRootFp = b.rootFp;
        curRelay = ev.relay;
        since = d;
        sinceN = ev.n;
      } else if (ev.kind === "recovery") {
        fromB64u(ev.key, SIZE.slhPublic);
        if (ev.by === "code") {
          if (!await slhVerify(fromB64u(holds, SIZE.slhPublic), "recover", recoveryRotateSignBytes(ev), fromB64u(ev.sig, SIZE.slhSignature))) {
            return undefined;
          }
        } else {
          if (!await verifyPubSig(curBox.root, "name", recoveryRotateSignBytes(ev), ev.sig)) return undefined;
        }
        holds = ev.key;
      } else {
        return undefined;
      }
      tip = d;
      prevN = ev.n;
    }

    if (head.tipDigest !== tip || head.sinceDigest !== since || head.holds !== holds || head.firstRecovery !== first.recovery) {
      return undefined;
    }
    let maxN = prevN;
    if (head.boxEventDigest !== since) {
      const rb = await fetchEvent(head.boxEventDigest);
      if (!rb || rb.kind !== "rebind" || rb.origin !== origin || rb.name !== name || rb.after !== since || rb.n <= sinceN) return undefined;
      if (await eventDigest(rb) !== head.boxEventDigest) return undefined;
      const b = await verifyBox5(rb.box);
      if (!b || !same(b.rootFp, curRootFp)) return undefined;
      if (!await verifyPubSig(b.box.root, "name", rebindSignBytes(rb), rb.sig)) return undefined;
      curBox = b.box;
      curRelay = rb.relay;
      if (rb.n > maxN) maxN = rb.n;
    }
    if (head.n !== maxN || toB64u(curRootFp) !== head.boxFp || curRelay !== head.relay) return undefined;
    return { box: curBox, rootFp: curRootFp, relay: curRelay, holds };
  } catch (e) {
    if (loadError !== undefined && e === loadError) throw e;
    return undefined;
  }
}
