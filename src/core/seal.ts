// One-use Door offers and envelopes in their canonical JSON representation.
import { b64, CONTROL, equal, hash2, unb64, unutf8, utf8 } from "./bytes.ts";
import { HASH, ID, type Identity, type Public, publicBytes, SIG, sign, verify } from "./keys.ts";
import { FRAMING, HOST, MODEL_AS, PREFIX, SECRET_NAME } from "./log.ts";
import { encodeTuple, SIZE } from "./suite.ts";
import {
  type DoorEnvelope,
  type DoorEnvelopeOffer,
  type DoorRecipientPrivate,
  type EnvelopePurpose,
  exactFields,
  openAtDoor,
  PADDED_SECRET_BYTES,
  padSecret,
  sealForDoor,
  unpadSecret,
  verifyDoorOffer,
} from "./vault5.ts";

export { makeDoorRecipient, openAtDoor, padSecret, sealForDoor, unpadSecret, verifyDoorOffer } from "./vault5.ts";
export type { DoorEnvelope, DoorEnvelopeOffer, DoorRecipientPrivate, EnvelopePurpose } from "./vault5.ts";

type JsonBytes<T> = { [K in keyof T]: T[K] extends Uint8Array ? string : T[K] };
export type DoorOfferWire = JsonBytes<DoorEnvelopeOffer>;
export type DoorEnvelopeWire = JsonBytes<DoorEnvelope>;

export const SEAL = { plain: PADDED_SECRET_BYTES, most: PADDED_SECRET_BYTES - 2, bound: 4096, kept: 64 };
export type SealPurpose = Exclude<EnvelopePurpose, "unlock">;
export interface SealKey {
  request: string;
  offer: DoorOfferWire;
}
export interface Sealed<P extends SealPurpose = SealPurpose> {
  request: string;
  purpose: P;
  envelope: DoorEnvelopeWire;
}
export interface SealContext<P extends SealPurpose = SealPurpose> {
  root: Public;
  doorKeyD: Uint8Array;
  purpose: P;
  nowMs?: number; // the door's time of day as the device counts it (§11): an offer must end after it (this device's own clock if not given)
}

const offerSizes = {
  rootFp: SIZE.hash, deviceFp: SIZE.hash, challenge: SIZE.id, bootId: SIZE.id,
  eP384Pub: SIZE.point, eMlKemPub: SIZE.mlkemPublic, eHqcPub: SIZE.hqcPublic, sig: SIZE.signature, mac: SIZE.hash,
};
const envelopeSizes = {
  eP384InitPub: SIZE.point, ctMlKem: SIZE.mlkemCiphertext, ctHqc: SIZE.hqcCiphertext, sig: SIZE.signature, mac: SIZE.hash,
};

function bytesField(value: unknown, size: number): Uint8Array {
  if (typeof value !== "string" || value.length !== Math.ceil(size * 4 / 3)) throw new Error("door: invalid byte field");
  return unb64(value, size);
}

function encodeFields<T>(value: T): JsonBytes<T> {
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, v instanceof Uint8Array ? b64(v) : v])) as JsonBytes<T>;
}

function decodeFields<K extends string>(value: Record<string, unknown>, sizes: Record<K, number>): Record<K, Uint8Array> {
  return Object.fromEntries(Object.entries<number>(sizes).map(([key, size]) => [key, bytesField(value[key], size)])) as Record<K, Uint8Array>;
}

export function encodeDoorOffer(offer: DoorEnvelopeOffer): DoorOfferWire {
  return encodeFields(offer);
}

export function decodeDoorOffer(value: unknown, purpose: EnvelopePurpose): DoorEnvelopeOffer {
  const fields = exactFields(value, [...Object.keys(offerSizes), "purpose", "expiresMs"]);
  const { expiresMs } = fields;
  if (fields.purpose !== purpose || typeof expiresMs !== "number" || !Number.isSafeInteger(expiresMs) || expiresMs < 0) {
    throw new Error("door: invalid offer context");
  }
  return { ...decodeFields(fields, offerSizes), purpose, expiresMs };
}

export function encodeDoorEnvelope(envelope: DoorEnvelope): DoorEnvelopeWire {
  return encodeFields(envelope);
}

export function decodeDoorEnvelope(value: unknown, purpose: EnvelopePurpose): DoorEnvelope {
  const fields = exactFields(value, [...Object.keys(envelopeSizes), "ct"]);
  const length = purpose === "unlock" ? 2 * SIZE.secret : SEAL.plain;
  return { ...decodeFields(fields, envelopeSizes), ct: bytesField(fields.ct, length + SIZE.tags) };
}

export function isSealed<P extends SealPurpose>(value: unknown, purpose: P): value is Sealed<P> {
  try {
    const { request, purpose: got, envelope } = exactFields(value, ["request", "purpose", "envelope"]);
    if (got !== purpose || typeof request !== "string" || !HASH.test(request)) return false;
    decodeDoorEnvelope(envelope, purpose);
    return true;
  } catch {
    return false;
  }
}

/** Binds a signed Door offer to the request named by the surrounding frame. */
export async function sealChallenge(request: string, purpose: SealPurpose): Promise<Uint8Array> {
  return (await hash2(encodeTuple("seal-request", utf8.encode(purpose), unb64(request, SIZE.hash)))).slice(0, SIZE.id);
}

export async function checkSealKey(me: Identity, request: string, key: unknown, context: SealContext): Promise<boolean> {
  try {
    const offer = await boundOffer(request, key, context.purpose);
    await verifyDoorOffer(offer, { ...context, rootPub: publicBytes(context.root), deviceFp: me.party.fp });
    return true;
  } catch {
    return false;
  }
}

async function boundOffer(request: string, key: unknown, purpose: SealPurpose): Promise<DoorEnvelopeOffer> {
  const { request: bound, offer } = exactFields(key, ["request", "offer"]);
  if (bound !== request) throw new Error("door: wrong seal request");
  const decoded = decodeDoorOffer(offer, purpose);
  if (!equal(decoded.challenge, await sealChallenge(request, purpose))) throw new Error("door: offer is for another request");
  return decoded;
}

export async function seal<P extends SealPurpose>(
  me: Identity,
  to: SealKey,
  value: string,
  context: SealContext<P>,
): Promise<Sealed<P>> {
  const why = unfit(value, context.purpose === "model-key");
  if (why) throw new Error(why);
  const offer = await boundOffer(to.request, to, context.purpose);
  const bytes = utf8.encode(value);
  const plaintext = padSecret(bytes);
  bytes.fill(0);
  try {
    const envelope = await sealForDoor(offer, {
      ...context, device: me.party, rootPub: publicBytes(context.root), plaintext,
    });
    return { request: to.request, purpose: context.purpose, envelope: encodeDoorEnvelope(envelope) };
  } finally {
    plaintext.fill(0);
  }
}

export async function unseal(
  recipient: DoorRecipientPrivate,
  device: Public,
  sealed: Sealed,
  doorKeyD: Uint8Array,
  expected: { request: string; purpose: SealPurpose },
): Promise<string> {
  if (sealed.request !== expected.request || !isSealed(sealed, expected.purpose)) throw new Error("door: wrong sealed request");
  const padded = await openAtDoor(recipient, decodeDoorEnvelope(sealed.envelope, expected.purpose), {
    devicePub: publicBytes(device), doorKeyD,
  });
  let bytes: Uint8Array | undefined;
  try {
    bytes = unpadSecret(padded);
    const value = unutf8.decode(bytes);
    const why = unfit(value, expected.purpose === "model-key");
    if (why) throw new Error(why);
    return value;
  } finally {
    padded.fill(0);
    bytes?.fill(0);
  }
}

export async function sealHash(sealed: Sealed): Promise<string> {
  const { eP384InitPub, ctMlKem, ctHqc, ct, sig, mac } = decodeDoorEnvelope(sealed.envelope, sealed.purpose);
  return b64(await hash2(encodeTuple("sealed", utf8.encode(sealed.purpose), unb64(sealed.request, SIZE.hash), eP384InitPub, ctMlKem, ctHqc, ct, sig, mac)));
}

const lookBytes = (boxId: string, url: string, name: string | undefined, boot: string, up: number) => utf8.encode(`${boxId}\n${url}\n${name ?? ""}\n${boot}\n${up}`);

/** A device's question what an address lists (SPEC §18): signed with the door's running time as the device was given it. */
export async function signLook(me: Identity, boxId: string, url: string, name: string | undefined, time: { boot: string; up: number }): Promise<string> {
  return await sign(me, "model look", lookBytes(boxId, url, name, time.boot, time.up));
}

export async function checkLook(device: Public, boxId: string, url: string, name: string | undefined, time: { boot: string; up: number }, sig: unknown): Promise<boolean> {
  return typeof sig === "string" && SIG.test(sig) && await verify(device, "model look", lookBytes(boxId, url, name, time.boot, time.up), sig);
}

/** Why a value cannot be sealed, in Io's words; nothing if it can. `bound`: it is for a host, and travels in a header. */
export function unfit(value: string, bound = false): string | undefined {
  if (typeof value !== "string" || !value.isWellFormed()) return "A secret is text.";
  const size = utf8.encode(value).length;
  if (!size) return "There is nothing to keep.";
  if (value.includes("\0")) return "A secret is text.";
  if (size > SEAL.most) return `A secret is at most ${SEAL.most} bytes.`;
  // (one line, nothing that steers a screen: it goes into a header as it is)
  if (bound && (size > SEAL.bound || CONTROL.test(value) || /[\n\t]/.test(value))) return `A secret that is sent to a service is one line of at most ${SEAL.bound} bytes.`;
  return undefined;
}

export type VaultState = { open: number; by?: string } | { locked: number };

function isState(v: unknown): v is VaultState {
  const x = v as Record<string, unknown>, keys = x && typeof x === "object" && !Array.isArray(x) ? Object.keys(x).join() : "";
  const when = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
  return keys === "locked" ? when(x.locked) : keys === "open" ? when(x.open)
    : keys === "open,by" && when(x.open) && typeof x.by === "string" && ID.test(x.by);
}

/** The door's list of what it keeps, as its text says it: never a value. */
export interface KeptSecret {
  name: string;
  request: string; // the `secret` entry it was sealed for
  device: string; // the device that sealed it
  at: number; // the door's time of day when it took it
  host?: string;
  prefix?: string;
  auth?: "bearer" | "basic" | "header";
  user?: string;
  header?: string;
  cap?: string; // a bound one's: the word in its address that only the agent's own programs are told (§12)
}

const listBytes = (boxId: string, text: string) => utf8.encode(`${boxId}\n${text}`);
const KEPT = ["name", "request", "device", "at", "host", "prefix", "auth", "user", "header", "cap"];
const CAP = /^[A-Za-z0-9_-]{21}[AQgw]$/;

/**
 * Whether this is what the door's list says of one secret, by §6.8's rules: a name; the request it was sealed for and
 * the device that sealed it; when; and, for one that is bound, all of what it is bound to and only what its way of
 * being sent takes (§5.3), with the word of its address. `capless`: a store written before addresses held a word.
 */
export function keptRecord(k: unknown, capless = false): k is KeptSecret {
  const x = k as Record<string, unknown>;
  if (!x || typeof x !== "object" || Array.isArray(x) || !Object.keys(x).every((f) => KEPT.includes(f))) return false;
  const str = (v: unknown, re: RegExp) => typeof v === "string" && re.test(v);
  if (!str(x.name, SECRET_NAME) || !str(x.request, HASH) || !str(x.device, ID) || !(Number.isSafeInteger(x.at) && (x.at as number) >= 0)) return false;
  if (x.host === undefined) return [x.prefix, x.auth, x.user, x.header, x.cap].every((v) => v === undefined);
  if (!str(x.host, HOST) || (x.cap === undefined ? !capless : !str(x.cap, CAP))) return false;
  if (x.prefix !== undefined && !(str(x.prefix, PREFIX) && (x.prefix as string).length <= 200 && !(x.prefix as string).split("/").some((p) => /^\.+$/.test(p)))) return false;
  if ((x.auth === "basic") !== (x.user !== undefined) || (x.user !== undefined && !str(x.user, /^[A-Za-z0-9._@+-]{1,100}$/))) return false;
  if ((x.auth === "header") !== (x.header !== undefined) || (x.header !== undefined && !(str(x.header, /^[A-Za-z][A-Za-z0-9-]{0,63}$/) && !FRAMING.has((x.header as string).toLowerCase())))) return false;
  return x.auth === "bearer" || x.auth === "basic" || x.auth === "header";
}

/**
 * What the box's model is, as the door's list says it (SPEC §6.8, §18): the trial its deployment lends (who lends it,
 * as it calls itself, the tokens a day, and when the name's trial ends, if it does), or a model of the person's own:
 * its address in full, the name chosen there, its pin (`as`), its key (`kept` in the vault, `given` at the computer,
 * `missing`: it takes one and the vault holds none) with the secret it was copied from, and who lends a trial to go
 * back to. `set`: the statement that made it (its number, its signer, its time); absent where none has. `{set}`
 * alone: the trial was chosen, and none is lent now.
 */
export interface ModelSet {
  n: number;
  by: string;
  at: number;
}
export type ModelSaid =
  | { trial: { by: string; tokens: number; ends?: number }; set?: ModelSet }
  | { own: string; name?: string; as?: string; key?: "kept" | "given" | "missing"; secret?: string; lends?: string; set?: ModelSet }
  | { set: ModelSet };

const OWN = ["own", "name", "as", "key", "secret", "lends", "set"];
function isModel(v: unknown): v is ModelSaid {
  const x = v as Record<string, unknown>, keys = (o: unknown) => o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).join() : "";
  // deno-lint-ignore no-control-regex -- words a person reads: one line, nothing that moves the cursor
  const words = (s: unknown, most: number) => typeof s === "string" && s.length >= 1 && s.length <= most && !/[\u0000-\u001f\u007f]/.test(s);
  const set = (t: unknown) => {
    const y = t as Record<string, unknown>;
    return t === undefined || keys(t) === "n,by,at" && Number.isSafeInteger(y.n) && (y.n as number) >= 1 && typeof y.by === "string" && ID.test(y.by) && Number.isSafeInteger(y.at) && (y.at as number) >= 0;
  };
  if (keys(x) === "set") return x.set !== undefined && set(x.set);
  if ("own" in x) {
    // (its fields in their one order, each only where it has something to say)
    if (keys(x) !== OWN.filter((f) => f in x).join()) return false;
    return words(x.own, 2000) && (x.name === undefined || words(x.name, 200)) && (x.as === undefined || typeof x.as === "string" && MODEL_AS.test(x.as)) &&
      (x.key === undefined || x.key === "kept" || x.key === "given" || x.key === "missing") && (x.secret === undefined || typeof x.secret === "string" && SECRET_NAME.test(x.secret)) &&
      (x.lends === undefined || words(x.lends, 80)) && set(x.set);
  }
  if (keys(x) !== "trial" && keys(x) !== "trial,set") return false;
  const t = x.trial as Record<string, unknown>, k = keys(t);
  return (k === "by,tokens" || k === "by,tokens,ends") && words(t.by, 80) && Number.isSafeInteger(t.tokens) && (t.tokens as number) >= 1 &&
    (t.ends === undefined || Number.isSafeInteger(t.ends) && (t.ends as number) >= 0) && set(x.set);
}

/** The model's line in the list's one spelling. */
function modelLine(model: ModelSaid): Record<string, unknown> {
  const set = model.set ? { set: { n: model.set.n, by: model.set.by, at: model.set.at } } : {};
  if ("own" in model) {
    const o: Record<string, unknown> = {};
    for (const f of OWN) if (f !== "set" && (model as unknown as Record<string, unknown>)[f] !== undefined) o[f] = (model as unknown as Record<string, unknown>)[f];
    return { ...o, ...set };
  }
  if ("trial" in model) return { trial: { by: model.trial.by, tokens: model.trial.tokens, ...(model.trial.ends !== undefined ? { ends: model.trial.ends } : {}) }, ...set };
  return set;
}

/**
 * The list's text in its one spelling: `{nonce, at, vault, model?, secrets}`, the secrets in the order of their names,
 * each with its fields in their order.
 */
export function listText(nonce: string, at: number, vault: VaultState, secrets: KeptSecret[], model?: ModelSaid): string {
  const each = [...secrets].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).map((k) => {
    const o: Record<string, unknown> = {};
    for (const f of KEPT) if ((k as unknown as Record<string, unknown>)[f] !== undefined) o[f] = (k as unknown as Record<string, unknown>)[f];
    return o;
  });
  const state = "open" in vault ? { open: vault.open, ...(vault.by !== undefined ? { by: vault.by } : {}) } : { locked: vault.locked };
  const m = model ? modelLine(model) : undefined;
  return JSON.stringify({ nonce, at, vault: state, ...(m ? { model: m } : {}), secrets: each });
}

/**
 * A name as the one that owns something, the way a person writes it: the lab's, io.example's, and a name that ends in
 * s as a company's often does, Example Labs' (never "Labs's"). For whose trial a model is (SPEC §18).
 */
export const possessive = (name: string): string => /s$/i.test(name) ? `${name}'` : `${name}'s`;

/** Where a model's address is, by its pin, in a person's words (SPEC §18): nothing where no pin is known. */
export function modelPlace(as: string | undefined): string {
  if (as === undefined) return "";
  if (as === "public") return "a provider on the internet";
  if (as === "unix") return "on this computer (local socket)";
  return /^127\./.test(as) || as === "::1" ? "on this computer" : `on your network, ${as}`;
}

/** A model in a person's words: its name at its host, and where that is; or the trial. */
export function modelWords(to: string, name?: string, as?: string): string {
  if (to === "trial") return "the trial model again";
  let host = to;
  try {
    host = new URL(to).host || to;
  } catch { /* as it is */ }
  const place = modelPlace(as);
  return `${name ?? "the model"} at ${host}${place ? ` (${place})` : ""}`;
}

/** The door says what it keeps: the text, and its signature over it (the computer's own key). */
export async function signList(root: Identity, boxId: string, text: string): Promise<{ text: string; sig: string }> {
  return { text, sig: await sign(root, "secrets", listBytes(boxId, text)) };
}

/**
 * The door's list, read by a device: taken only if the computer's own key signed exactly this text, `nonce` (the
 * device's own, just made) is in it, and it is spelled the one way. Nothing otherwise.
 */
export async function readList(root: Public, boxId: string, nonce: string, s: { text: string; sig: string }): Promise<{ at: number; vault: VaultState; model?: ModelSaid; secrets: KeptSecret[] } | undefined> {
  try {
    if (typeof s?.text !== "string" || typeof s.sig !== "string" || !SIG.test(s.sig) || !await verify(root, "secrets", listBytes(boxId, s.text), s.sig)) return undefined;
    const v = JSON.parse(s.text) as { nonce: unknown; at: unknown; vault: unknown; model?: unknown; secrets: KeptSecret[] };
    if (v.model !== undefined && !isModel(v.model)) return undefined;
    const model = v.model as ModelSaid | undefined;
    if (v.nonce !== nonce || !Number.isSafeInteger(v.at) || !isState(v.vault) || !Array.isArray(v.secrets) || listText(nonce, v.at as number, v.vault, v.secrets, model) !== s.text) return undefined;
    // (each of them as §6.8 has one, each name once, and no more of them than the door keeps)
    const sound = v.secrets.length <= SEAL.kept && v.secrets.every((k) => keptRecord(k)) && new Set(v.secrets.map((k) => k.name)).size === v.secrets.length;
    return sound ? { at: v.at as number, vault: v.vault as VaultState, ...(model ? { model } : {}), secrets: v.secrets } : undefined;
  } catch {
    return undefined;
  }
}
