// Revision 5 canonical note and recovery code codecs:
// - strict unpadded base64url (canonical trailing pad bits enforced)
// - one-time pairing key derivation: 32B token T -> independent 64B channel key C and door key D
// - 256-bit Crockford Base32 name recovery code (52 data chars + 4 hash2 checksum chars)
// - pure-data newcomer enrollment note (`io-let5.<b64url(canonical-json)>`)
import { encodeTuple, hash2, kdf2, random, same, SIZE, u64be } from "./suite.ts";

export { encodeTuple, u64be };

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder("utf-8", { fatal: true });

const B64U = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64U_LUT: Int16Array = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64U.length; i++) t[B64U.charCodeAt(i)] = i;
  return t;
})();

/** Canonical unpadded base64url encoder (safe for large buffers without argument-stack overflow). */
export function toB64u(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new Error("note: bytes must be Uint8Array");
  const len = bytes.length;
  const outLen = Math.ceil((len * 4) / 3);
  const out = new Uint8Array(outLen);
  let o = 0, i = 0;
  while (i + 3 <= len) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
    out[o++] = B64U.charCodeAt((b0 >>> 2) & 0x3f);
    out[o++] = B64U.charCodeAt(((b0 << 4) | (b1 >>> 4)) & 0x3f);
    out[o++] = B64U.charCodeAt(((b1 << 2) | (b2 >>> 6)) & 0x3f);
    out[o++] = B64U.charCodeAt(b2 & 0x3f);
    i += 3;
  }
  const rem = len - i;
  if (rem === 1) {
    const b0 = bytes[i];
    out[o++] = B64U.charCodeAt((b0 >>> 2) & 0x3f);
    out[o++] = B64U.charCodeAt((b0 << 4) & 0x3f);
  } else if (rem === 2) {
    const b0 = bytes[i], b1 = bytes[i + 1];
    out[o++] = B64U.charCodeAt((b0 >>> 2) & 0x3f);
    out[o++] = B64U.charCodeAt(((b0 << 4) | (b1 >>> 4)) & 0x3f);
    out[o++] = B64U.charCodeAt((b1 << 2) & 0x3f);
  }
  let s = "";
  const CHUNK = 8192;
  for (let p = 0; p < outLen; p += CHUNK) {
    s += String.fromCharCode(...out.subarray(p, Math.min(p + CHUNK, outLen)));
  }
  return s;
}

/** Strict canonical unpadded base64url decoder: rejects padding, whitespace, wrong alphabet, and non-zero pad bits. */
export function fromB64u(s: string, expectedLen?: number): Uint8Array {
  if (typeof s !== "string") throw new Error("note: base64url input must be a string");
  const n = s.length;
  if (n % 4 === 1) throw new Error("note: invalid base64url length");
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128 || B64U_LUT[c] === -1) throw new Error("note: invalid base64url character");
  }
  const out = new Uint8Array(Math.floor((n * 3) / 4));
  let o = 0, i = 0;
  while (i + 4 <= n) {
    const v0 = B64U_LUT[s.charCodeAt(i)], v1 = B64U_LUT[s.charCodeAt(i + 1)];
    const v2 = B64U_LUT[s.charCodeAt(i + 2)], v3 = B64U_LUT[s.charCodeAt(i + 3)];
    out[o++] = (v0 << 2) | (v1 >>> 4);
    out[o++] = ((v1 << 4) | (v2 >>> 2)) & 0xff;
    out[o++] = ((v2 << 6) | v3) & 0xff;
    i += 4;
  }
  const rem = n - i;
  if (rem === 2) {
    const v0 = B64U_LUT[s.charCodeAt(i)], v1 = B64U_LUT[s.charCodeAt(i + 1)];
    if ((v1 & 0x0f) !== 0) throw new Error("note: non-canonical base64url padding bits");
    out[o++] = (v0 << 2) | (v1 >>> 4);
  } else if (rem === 3) {
    const v0 = B64U_LUT[s.charCodeAt(i)], v1 = B64U_LUT[s.charCodeAt(i + 1)], v2 = B64U_LUT[s.charCodeAt(i + 2)];
    if ((v2 & 0x03) !== 0) throw new Error("note: non-canonical base64url padding bits");
    out[o++] = (v0 << 2) | (v1 >>> 4);
    out[o++] = ((v1 << 4) | (v2 >>> 2)) & 0xff;
  }
  if (toB64u(out) !== s) throw new Error("note: non-canonical base64url encoding");
  if (expectedLen !== undefined && out.length !== expectedLen) {
    throw new Error(`note: expected ${expectedLen} bytes, got ${out.length}`);
  }
  return out;
}

/**
 * Derive independent 64-byte channel key `C` (held by daemon + browser) and door key `D` (held by door + browser only)
 * from a one-time 32-byte enrollment token `T`, scoped to root fingerprint, device fingerprint, and enrollment ID.
 */
export async function derivePairKeys(
  token: Uint8Array,
  rootFp: Uint8Array,
  deviceFp: Uint8Array,
  enrollmentId: Uint8Array,
): Promise<{ channel: Uint8Array; door: Uint8Array }> {
  if (!(token instanceof Uint8Array) || token.length !== 32) throw new Error("note: token must be 32 bytes");
  if (!(rootFp instanceof Uint8Array) || rootFp.length !== SIZE.hash) throw new Error("note: rootFp must be 64 bytes");
  if (!(deviceFp instanceof Uint8Array) || deviceFp.length !== SIZE.hash) throw new Error("note: deviceFp must be 64 bytes");
  if (!(enrollmentId instanceof Uint8Array) || enrollmentId.length < 16 || enrollmentId.length > 64) {
    throw new Error("note: enrollmentId must be 16..64 bytes");
  }
  const tok = token.slice();
  try {
    const ctx = encodeTuple("pair-context", rootFp, deviceFp, enrollmentId);
    const [channel, door] = await Promise.all([
      kdf2(tok, ctx, "io/5 pair channel", 64),
      kdf2(tok, ctx, "io/5 pair door", 64),
    ]);
    return { channel, door };
  } finally {
    tok.fill(0);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Crockford Base32 256-bit name-only recovery code (52 data chars + 4 hash2 checksum chars = 14 groups of 4)

const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CROCK_LUT: Int16Array = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < CROCK.length; i++) t[CROCK.charCodeAt(i)] = i;
  t["I".charCodeAt(0)] = 1;
  t["L".charCodeAt(0)] = 1;
  t["O".charCodeAt(0)] = 0;
  return t;
})();

function bitsToCrock(bits: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bits.length; i += 5) {
    const v = (bits[i] << 4) | (bits[i + 1] << 3) | (bits[i + 2] << 2) | (bits[i + 3] << 1) | bits[i + 4];
    s += CROCK[v];
  }
  return s;
}

function checksumChars(h: Uint8Array): Uint8Array {
  const v = (h[0] << 12) | (h[1] << 4) | (h[2] >>> 4);
  return Uint8Array.of((v >>> 15) & 31, (v >>> 10) & 31, (v >>> 5) & 31, v & 31);
}

/** Generate a fresh 32-byte name recovery seed. */
export function generateRecoverySeed(): Uint8Array {
  return random(32);
}

/** Encode a 32-byte recovery seed as 14 hyphenated 4-char Crockford Base32 groups (52 data + 4 checksum). */
export async function encodeRecoveryCode(seed: Uint8Array): Promise<string> {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("note: recovery seed must be 32 bytes");
  const sd = seed.slice();
  const bits = new Uint8Array(260);
  try {
    for (let i = 0; i < 32; i++) {
      for (let j = 0; j < 8; j++) bits[i * 8 + j] = (sd[i] >>> (7 - j)) & 1;
    }
    const h = await hash2(encodeTuple("recovery-check", sd));
    const chk = checksumChars(h);
    const full = bitsToCrock(bits) + CROCK[chk[0]] + CROCK[chk[1]] + CROCK[chk[2]] + CROCK[chk[3]];
    const groups: string[] = [];
    for (let i = 0; i < full.length; i += 4) groups.push(full.slice(i, i + 4));
    return groups.join("-");
  } finally {
    sd.fill(0);
    bits.fill(0);
  }
}

/** Decode and verify a 56-character Crockford Base32 recovery code (normalizing spaces, hyphens, case, I/L->1, O->0). */
export async function decodeRecoveryCode(code: string): Promise<Uint8Array> {
  if (typeof code !== "string") throw new Error("note: recovery code must be a string");
  // (ASCII before upper case, which makes this alphabet's capitals of letters of others: ı an I, ſ an S, ß two Ss)
  if (/[^\x20-\x7e]/.test(code)) throw new Error("note: invalid recovery code character");
  const cleaned = code.replace(/[ -]/g, "").toUpperCase();
  if (cleaned.length !== 56) throw new Error("note: recovery code must be 56 characters");
  const vals = new Uint8Array(56);
  const bits = new Uint8Array(260);
  const seed = new Uint8Array(32);
  let ok = false;
  try {
    for (let i = 0; i < 56; i++) {
      const c = cleaned.charCodeAt(i);
      const v = c < 128 ? CROCK_LUT[c] : -1;
      if (v === -1) throw new Error("note: invalid recovery code character");
      vals[i] = v;
    }
    for (let i = 0; i < 52; i++) {
      const v = vals[i];
      for (let j = 0; j < 5; j++) bits[i * 5 + j] = (v >>> (4 - j)) & 1;
    }
    if ((bits[256] | bits[257] | bits[258] | bits[259]) !== 0) {
      throw new Error("note: non-canonical recovery code padding bits");
    }
    for (let i = 0; i < 32; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
      seed[i] = b;
    }
    const h = await hash2(encodeTuple("recovery-check", seed));
    // Compare normalized 5-bit values so Crockford aliases (I/L->1, O->0) work consistently in the checksum too.
    if (!same(vals.subarray(52, 56), checksumChars(h))) {
      throw new Error("note: recovery code checksum mismatch");
    }
    ok = true;
    return seed;
  } finally {
    vals.fill(0);
    bits.fill(0);
    if (!ok) seed.fill(0);
  }
}

/** Expand a 32-byte recovery seed to a 96-byte SLH-DSA-SHAKE-256s seed scoped to service origin and name. */
export async function recoverySlhSeed(seed: Uint8Array, origin: string, name: string): Promise<Uint8Array> {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("note: recovery seed must be 32 bytes");
  if (!origin || !name) throw new Error("note: origin and name required");
  return await kdf2(seed, encodeTuple("recovery-key", utf8Enc.encode(origin), utf8Enc.encode(name)), "io/5 recovery slh", SIZE.slhSeed);
}

// ---------------------------------------------------------------------------------------------------------------
// Pure-data newcomer note (`io-let5.<b64url(canonical-json)>`)

export const LET_PREFIX = "io-let5.";
const LET_MAX_CHARS = 16_384;
const TARGET_RE = /^[a-z0-9][a-z0-9.:-]*$/;
// deno-lint-ignore no-control-regex
const CTRL_RE = /[\x00-\x1f\x7f]/;

export interface LetNote {
  target: string;
  requestId: Uint8Array;
  expires: number;
  label: string;
  public: { sign: Uint8Array; agree: Uint8Array };
  token: Uint8Array;
}

function checkPlainObject(v: unknown, expectedKeys: readonly string[], what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`note: invalid ${what}`);
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) throw new Error(`note: invalid ${what}`);
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== expectedKeys.length) throw new Error(`note: unexpected keys in ${what}`);
  for (let i = 0; i < expectedKeys.length; i++) {
    if (keys[i] !== expectedKeys[i] || !Object.prototype.hasOwnProperty.call(obj, expectedKeys[i])) {
      throw new Error(`note: non-canonical keys in ${what}`);
    }
  }
  return obj;
}

function checkTarget(target: unknown): string {
  if (typeof target !== "string" || target.trim() !== target || target.length < 1 || target.length > 253 || !TARGET_RE.test(target)) {
    throw new Error("note: invalid target");
  }
  return target;
}

function checkLabel(label: unknown): string {
  // (text, §1: half of a surrogate pair, which JSON can write and no maker makes, is none)
  if (typeof label !== "string" || CTRL_RE.test(label) || !label.isWellFormed()) throw new Error("note: invalid label");
  // (in UTF-16 code units, as every maker cuts a label, deviceLabel, and as the log counts a device's name)
  if (label.length < 1 || label.length > 80) throw new Error("note: invalid label length");
  return label;
}

function checkExpires(expires: unknown): number {
  if (typeof expires !== "number" || !Number.isSafeInteger(expires) || expires <= 0) {
    throw new Error("note: invalid expires");
  }
  return expires;
}

/** Encode a newcomer `LetNote` as canonical `io-let5.<base64url>`. */
export function encodeLetNote(note: LetNote): string {
  if (typeof note !== "object" || note === null) throw new Error("note: invalid let note");
  const target = checkTarget(note.target);
  if (!(note.requestId instanceof Uint8Array) || note.requestId.length < 16 || note.requestId.length > 32) {
    throw new Error("note: invalid requestId");
  }
  const expires = checkExpires(note.expires);
  const label = checkLabel(note.label);
  if (
    typeof note.public !== "object" || note.public === null ||
    !(note.public.sign instanceof Uint8Array) || note.public.sign.length !== SIZE.signSet ||
    !(note.public.agree instanceof Uint8Array) || note.public.agree.length !== SIZE.agreeSet
  ) {
    throw new Error("note: invalid public key");
  }
  if (!(note.token instanceof Uint8Array) || note.token.length !== 32) {
    throw new Error("note: invalid token");
  }
  const json = `{"target":${JSON.stringify(target)},"requestId":${JSON.stringify(toB64u(note.requestId))},"expires":${expires},"label":${JSON.stringify(label)},"public":{"sign":${JSON.stringify(toB64u(note.public.sign))},"agree":${JSON.stringify(toB64u(note.public.agree))}},"token":${JSON.stringify(toB64u(note.token))}}`;
  const out = LET_PREFIX + toB64u(utf8Enc.encode(json));
  if (out.length > LET_MAX_CHARS) throw new Error("note: encoded note exceeds limit");
  return out;
}

/** Decode and strictly validate a canonical `io-let5.` newcomer note (checks expiry when `now` is given). */
export function decodeLetNote(text: string, now?: number): LetNote {
  if (typeof text !== "string") throw new Error("note: let note must be a string");
  const trimmed = text.trim();
  if (!trimmed.startsWith(LET_PREFIX)) throw new Error("note: wrong prefix");
  if (trimmed.length > LET_MAX_CHARS) throw new Error("note: let note too large");
  const raw = fromB64u(trimmed.slice(LET_PREFIX.length));
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Dec.decode(raw));
  } catch {
    throw new Error("note: invalid let note JSON");
  }
  const obj = checkPlainObject(parsed, ["target", "requestId", "expires", "label", "public", "token"], "let note");
  const pub = checkPlainObject(obj.public, ["sign", "agree"], "public");
  if (
    typeof obj.requestId !== "string" || typeof obj.token !== "string" ||
    typeof pub.sign !== "string" || typeof pub.agree !== "string"
  ) {
    throw new Error("note: invalid base64url field");
  }
  const requestId = fromB64u(obj.requestId);
  if (requestId.length < 16 || requestId.length > 32) throw new Error("note: invalid requestId");
  const note: LetNote = {
    target: checkTarget(obj.target),
    requestId,
    expires: checkExpires(obj.expires),
    label: checkLabel(obj.label),
    public: {
      sign: fromB64u(pub.sign, SIZE.signSet),
      agree: fromB64u(pub.agree, SIZE.agreeSet),
    },
    token: fromB64u(obj.token, 32),
  };
  if (encodeLetNote(note) !== trimmed) throw new Error("note: non-canonical let note");
  if (now !== undefined && note.expires <= now) {
    note.token.fill(0);
    throw new Error("note: expired");
  }
  return note;
}
