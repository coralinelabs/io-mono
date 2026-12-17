// The JSON and display forms of Revision 5 identities.
import { b64, hash2, unb64 } from "./bytes.ts";
import { type BoxPublic5, certifyBox5, fpOfPublic5, isPlainObject, parsePublic5, type Public5, publicOf, verifyBox5 } from "./names5.ts";
import { code, id, loadParty, makeParty, makeStoredParty, type Party, sign as signParty, SIZE, type StoredParty, verify as verifyParty } from "./suite.ts";

export type Public = Public5;
export type BoxPublic = BoxPublic5;
export type Secret = StoredParty;

export interface Identity {
  id: string;
  fp: string;
  pub: Public;
  party: Party;
  stored?: StoredParty;
}

export const ID = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const HASH = /^[A-Za-z0-9_-]{85}[AQgw]$/;
export const TAG = HASH;
export const TOKEN = ID;
export const SIG = /^[A-Za-z0-9_-]{6980}$/;
export const SIGN_KEY = /^[A-Za-z0-9_-]{4268}$/;
export const AGREE_KEY = /^[A-Za-z0-9_-]{2902}[AEIMQUYcgkosw048]$/;
export const SLH_PUB = HASH;
export const SLH_SIG = /^[A-Za-z0-9_-]{39722}[AEIMQUYcgkosw048]$/;

export function isSlhSig(v: unknown): v is string {
  if (typeof v !== "string" || !SLH_SIG.test(v)) return false;
  try {
    return unb64(v, SIZE.slhSignature).length === SIZE.slhSignature;
  } catch {
    return false;
  }
}

export function isPublic(v: unknown): v is Public {
  return isPlainObject(v, ["sign", "agree"]) && typeof v.sign === "string" && SIGN_KEY.test(v.sign) &&
    typeof v.agree === "string" && AGREE_KEY.test(v.agree);
}

export function checkPublic(v: unknown): boolean {
  return parsePublic5(v) !== undefined;
}

/** Decode a public identity for the binary Revision 5 primitives. */
export function publicBytes(pub: Public): { sign: Uint8Array; agree: Uint8Array } {
  const parsed = parsePublic5(pub);
  if (!parsed) throw new Error("invalid public identity");
  return { sign: parsed.signBytes, agree: parsed.agreeBytes };
}

export async function idOf(pub: Public): Promise<string> {
  return b64(id(await fpOfPublic5(pub)));
}

export async function fpOf(pub: Public): Promise<string> {
  return b64(await fpOfPublic5(pub));
}

export const boxIdOf = (box: BoxPublic): Promise<string> => idOf(box.root);
export const boxFpOf = (box: BoxPublic): Promise<string> => fpOf(box.root);

export async function certify(root: Identity, key: Public): Promise<string> {
  return (await certifyBox5(root.party, key)).cert;
}

export async function checkBox(box: unknown): Promise<boolean> {
  return await verifyBox5(box) !== undefined;
}

export function sameKey(a: Public | undefined, b: Public | undefined): boolean {
  return a !== undefined && b !== undefined && a.sign === b.sign && a.agree === b.agree;
}

export async function sign(me: Identity, domain: string, data: Uint8Array): Promise<string> {
  return b64(await signParty(me.party, domain, data));
}

export async function verify(pub: Public, domain: string, data: Uint8Array, sig: string): Promise<boolean> {
  if (typeof sig !== "string" || !SIG.test(sig)) return false;
  try {
    const key = publicBytes(pub);
    return await verifyParty(key.sign, await hash2(key.agree), domain, data, unb64(sig, SIZE.signature));
  } catch {
    return false;
  }
}

function identity(party: Party, stored?: StoredParty): Identity {
  return { id: b64(party.id), fp: b64(party.fp), pub: publicOf(party), party, ...(stored ? { stored } : {}) };
}

export async function generate(opts: { extractable?: boolean; wrapping?: CryptoKey } = {}): Promise<Identity> {
  if (opts.extractable) {
    const { party, stored } = await makeStoredParty(opts);
    return identity(party, stored);
  }
  return identity(await makeParty(opts));
}

export function exportSecret(me: Identity): Secret {
  if (!me.stored) throw new Error("identity is not extractable");
  return me.stored;
}

export async function importSecret(secret: Secret, opts: { wrapping?: CryptoKey } = {}): Promise<Identity> {
  return identity(await loadParty(secret, opts));
}

export function safetyCode(fp: string | Uint8Array): Promise<string> {
  return code(typeof fp === "string" ? unb64(fp, SIZE.hash) : fp);
}

/**
 * A fingerprint a person can compare by eye on two screens: 100 bits of the key's hash as 20 characters in four
 * groups, in an alphabet without look-alikes (Crockford's base32: no I, L, O or U; one case), so the separator is
 * never one of its letters and nothing in it can be misread for something else.
 */
export async function fingerprint(pub: Public): Promise<string> {
  return fingerprintOf(await idOf(pub));
}

/**
 * The same fingerprint from an id: its first 100 bits are the fingerprint. (A box
 * is known by its id before any of its keys is: this is the code a person can check its computer by.)
 */
export function fingerprintOf(id: string): string {
  if (!ID.test(id)) throw new Error("not an id");
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let bits = 0n;
  for (const b of unb64(id).subarray(0, 13)) bits = (bits << 8n) | BigInt(b); // 104 bits; the first 100 are used
  let out = "";
  for (let i = 0; i < 20; i++) out += alphabet[Number((bits >> BigInt(99 - 5 * i)) & 31n)];
  return out.match(/.{5}/g)!.join("-");
}

/**
 * A fingerprint as a person typed it, read off another screen: in its one form, or "" if it is not one. Case, spaces
 * and dashes do not matter, and a look-alike is read as the character it must be (the alphabet has no O, I or L).
 * A key that did not come with a link is let in on this: the person types what the new device shows, where a device
 * that is in (or the computer) asks for it. Nothing is compared by eye, so nothing rests on how carefully.
 */
export function typedFingerprint(text: unknown): string {
  // (plain ASCII only: no table of some runtime's decides what a letter's capital is)
  const s = (typeof text === "string" ? text : "").replace(/[ \t\r\n-]/g, "").replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 32))
    .replaceAll("O", "0").replace(/[IL]/g, "1");
  return /^[0-9A-HJKMNP-TV-Z]{20}$/.test(s) ? s.match(/.{5}/g)!.join("-") : "";
}
