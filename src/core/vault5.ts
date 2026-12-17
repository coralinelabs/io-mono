// The sealed vault and the one-use envelope that carries secrets to the Door.
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { N as HQC_BITS } from "./hqc/gf2x.ts";
import { fromB64u, toB64u } from "./note.ts";
import {
  aead2Open,
  aead2Seal,
  decapMlKem,
  dh,
  type Encapsulated,
  encapMlKem,
  encodeTuple,
  fp,
  freshP384,
  type FreshP384,
  hash2,
  hqc5,
  isMlKemKey,
  isP384Point,
  kdf2,
  mac2,
  type Party,
  random,
  same,
  sign,
  SIZE,
  u64be,
  verify,
} from "./suite.ts";

const AEAD_KEY_LEN = 64;
const utf8 = new TextEncoder();

/** Read exact own data fields without invoking accessors. */
export function exactFields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid object");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error("invalid object prototype");
  if (Reflect.ownKeys(value).length !== keys.length) throw new Error("unexpected object fields");
  const fields: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) throw new Error(`invalid field: ${key}`);
    fields[key] = field.value;
  }
  return fields;
}

export function requireBytes(value: unknown, length: number, name: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== length) throw new Error(`invalid ${name}`);
  return value;
}

type PartyPublic = { sign: Uint8Array; agree: Uint8Array };

export async function doorIdentity(pub: PartyPublic) {
  const signSet = new Uint8Array(requireBytes(pub.sign, SIZE.signSet, "sign set"));
  const agreeHash = await hash2(requireBytes(pub.agree, SIZE.agreeSet, "agree set"));
  return { signSet, agreeHash, fingerprint: await fp(signSet, agreeHash) };
}

export interface SealedBlob {
  salt: string;
  ct: string;
}

export interface DeviceWrap extends SealedBlob {
  deviceFp: string;
}

export interface VaultRecord {
  v: 5;
  box: string;
  epoch: string;
  data: SealedBlob;
  wraps: DeviceWrap[];
}

export function newVaultSecret(): Uint8Array {
  return random(SIZE.secret);
}

function vaultContext(boxFp: Uint8Array, epoch: Uint8Array): Uint8Array[] {
  return [requireBytes(boxFp, SIZE.hash, "box fingerprint"), requireBytes(epoch, SIZE.secret, "vault epoch")];
}

function b64Field(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`invalid ${name}`);
  return value;
}

function readBlob(fields: Record<string, unknown>, plainLength?: number) {
  const salt = b64Field(fields.salt, "salt");
  const ct = b64Field(fields.ct, "ciphertext");
  const saltBytes = fromB64u(salt, SIZE.secret);
  const ciphertext = fromB64u(ct, plainLength === undefined ? undefined : plainLength + SIZE.tags);
  if (ciphertext.length < SIZE.tags) throw new Error("invalid vault ciphertext");
  return { blob: { salt, ct }, saltBytes, ciphertext };
}

async function sealBlob(
  secret: Uint8Array,
  label: string,
  ad: Uint8Array,
  salt: Uint8Array,
  plain: Uint8Array,
): Promise<SealedBlob> {
  if (!(plain instanceof Uint8Array)) throw new Error("invalid vault plaintext");
  const p = new Uint8Array(plain);
  let key: Uint8Array | undefined;
  try {
    key = await kdf2(secret, ad, label, AEAD_KEY_LEN);
    return { salt: toB64u(salt), ct: toB64u(await aead2Seal(key, 0n, ad, p)) };
  } finally {
    key?.fill(0);
    p.fill(0);
  }
}

async function openBlob(secret: Uint8Array, label: string, ad: Uint8Array, ct: Uint8Array): Promise<Uint8Array> {
  const key = await kdf2(secret, ad, label, AEAD_KEY_LEN);
  try {
    return await aead2Open(key, 0n, ad, ct);
  } finally {
    key.fill(0);
  }
}

export async function sealVaultData(
  boxFp: Uint8Array,
  epoch: Uint8Array,
  dek: Uint8Array,
  plain: Uint8Array,
): Promise<SealedBlob> {
  const salt = newVaultSecret();
  const ad = encodeTuple("vault-data", ...vaultContext(boxFp, epoch), salt);
  return await sealBlob(requireBytes(dek, SIZE.secret, "vault DEK"), "io/5 vault data", ad, salt, plain);
}

export async function openVaultData(
  boxFp: Uint8Array,
  epoch: Uint8Array,
  dek: Uint8Array,
  blob: SealedBlob,
): Promise<Uint8Array> {
  const { saltBytes, ciphertext } = readBlob(exactFields(blob, ["salt", "ct"]));
  const ad = encodeTuple("vault-data", ...vaultContext(boxFp, epoch), saltBytes);
  return await openBlob(requireBytes(dek, SIZE.secret, "vault DEK"), "io/5 vault data", ad, ciphertext);
}

export async function wrapDek(
  boxFp: Uint8Array,
  epoch: Uint8Array,
  deviceFp: Uint8Array,
  deviceV: Uint8Array,
  dek: Uint8Array,
): Promise<DeviceWrap> {
  const salt = newVaultSecret();
  const fp = toB64u(requireBytes(deviceFp, SIZE.hash, "device fingerprint"));
  const ad = encodeTuple("vault-wrap", ...vaultContext(boxFp, epoch), deviceFp, salt);
  return {
    deviceFp: fp,
    ...await sealBlob(
      requireBytes(deviceV, SIZE.secret, "device V"),
      "io/5 vault wrap",
      ad,
      salt,
      requireBytes(dek, SIZE.secret, "vault DEK"),
    ),
  };
}

export async function unwrapDek(
  boxFp: Uint8Array,
  epoch: Uint8Array,
  deviceFp: Uint8Array,
  deviceV: Uint8Array,
  wrap: DeviceWrap,
): Promise<Uint8Array> {
  const fields = exactFields(wrap, ["deviceFp", "salt", "ct"]);
  requireBytes(deviceFp, SIZE.hash, "device fingerprint");
  if (!same(fromB64u(b64Field(fields.deviceFp, "device fingerprint"), SIZE.hash), deviceFp)) {
    throw new Error("vault: wrap is for another device");
  }
  const { saltBytes, ciphertext } = readBlob(fields, SIZE.secret);
  const ad = encodeTuple("vault-wrap", ...vaultContext(boxFp, epoch), deviceFp, saltBytes);
  return await openBlob(requireBytes(deviceV, SIZE.secret, "device V"), "io/5 vault wrap", ad, ciphertext);
}

export function validateVaultRecord(v: unknown, expectedBoxFp?: Uint8Array): VaultRecord {
  const fields = exactFields(v, ["v", "box", "epoch", "data", "wraps"]);
  if (fields.v !== 5) throw new Error("vault: invalid version");
  const box = b64Field(fields.box, "box fingerprint");
  const boxFp = fromB64u(box, SIZE.hash);
  if (expectedBoxFp !== undefined && !same(boxFp, requireBytes(expectedBoxFp, SIZE.hash, "box fingerprint"))) {
    throw new Error("vault: wrong box");
  }
  const epoch = b64Field(fields.epoch, "epoch");
  fromB64u(epoch, SIZE.secret);
  const { blob: data } = readBlob(exactFields(fields.data, ["salt", "ct"]));
  const list: unknown = fields.wraps;
  if (
    !Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype ||
    Reflect.ownKeys(list).length !== list.length + 1
  ) {
    throw new Error("vault: invalid wraps");
  }
  let previous = "";
  const wraps: DeviceWrap[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = Object.getOwnPropertyDescriptor(list, i);
    if (!item?.enumerable || !Object.hasOwn(item, "value")) throw new Error("vault: invalid wrap entry");
    const wrap = exactFields(item.value, ["deviceFp", "salt", "ct"]);
    const deviceFp = b64Field(wrap.deviceFp, "device fingerprint");
    fromB64u(deviceFp, SIZE.hash);
    if (deviceFp <= previous) throw new Error("vault: wraps must be sorted and unique");
    wraps.push({ deviceFp, ...readBlob(wrap, SIZE.secret).blob });
    previous = deviceFp;
  }
  return { v: 5, box, epoch, data, wraps };
}

function sortWraps(wraps: DeviceWrap[]): DeviceWrap[] {
  return wraps.sort((a, b) => (a.deviceFp < b.deviceFp ? -1 : a.deviceFp > b.deviceFp ? 1 : 0));
}

export async function rotateVault(
  boxFp: Uint8Array,
  plain: Uint8Array,
  survivors: ReadonlyMap<string, Uint8Array>,
): Promise<{ record: VaultRecord; dek: Uint8Array; epoch: Uint8Array }> {
  if (!survivors.size) throw new Error("vault: rotation requires a surviving device");
  const box = toB64u(requireBytes(boxFp, SIZE.hash, "box fingerprint"));
  const devices = Array.from(survivors, ([fp, v]) => ({
    fp: fromB64u(fp, SIZE.hash),
    v: requireBytes(v, SIZE.secret, "device V"),
  }));
  const epoch = newVaultSecret();
  const dek = newVaultSecret();
  try {
    const [data, wraps] = await Promise.all([
      sealVaultData(boxFp, epoch, dek, plain),
      Promise.all(devices.map(({ fp, v }) => wrapDek(boxFp, epoch, fp, v, dek))),
    ]);
    return { record: { v: 5, box, epoch: toB64u(epoch), data, wraps: sortWraps(wraps) }, dek, epoch };
  } catch (e) {
    dek.fill(0);
    throw e;
  }
}

export async function addOrReplaceWrap(
  record: VaultRecord,
  boxFp: Uint8Array,
  dek: Uint8Array,
  deviceFp: Uint8Array,
  deviceV: Uint8Array,
): Promise<VaultRecord> {
  const checked = validateVaultRecord(record, boxFp);
  const wrap = await wrapDek(boxFp, fromB64u(checked.epoch, SIZE.secret), deviceFp, deviceV, dek);
  const wraps = checked.wraps.filter((entry) => entry.deviceFp !== wrap.deviceFp);
  return { ...checked, wraps: sortWraps([...wraps, wrap]) };
}

export function removeWrap(record: VaultRecord, deviceFp: Uint8Array): VaultRecord {
  const checked = validateVaultRecord(record);
  const fp = toB64u(requireBytes(deviceFp, SIZE.hash, "device fingerprint"));
  return { ...checked, wraps: checked.wraps.filter((wrap) => wrap.deviceFp !== fp) };
}

export function encodeVaultRecord(record: VaultRecord): string {
  return JSON.stringify(validateVaultRecord(record));
}

export function decodeVaultRecord(json: string, expectedBoxFp?: Uint8Array): VaultRecord {
  if (typeof json !== "string") throw new Error("vault: invalid JSON input");
  return validateVaultRecord(JSON.parse(json), expectedBoxFp);
}

export type EnvelopePurpose = "unlock" | "secret" | "model-key" | "let-note";
export const PADDED_SECRET_BYTES = 16_384;

export function padSecret(value: Uint8Array): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length > PADDED_SECRET_BYTES - 2) {
    throw new Error("door: invalid secret length");
  }
  const padded = new Uint8Array(PADDED_SECRET_BYTES);
  new DataView(padded.buffer).setUint16(0, value.length);
  padded.set(value, 2);
  return padded;
}

export function unpadSecret(padded: Uint8Array): Uint8Array {
  requireBytes(padded, PADDED_SECRET_BYTES, "padded secret");
  const end = 2 + new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint16(0);
  if (end > padded.length) throw new Error("door: invalid padded secret length");
  let extra = 0;
  for (let i = end; i < padded.length; i++) extra |= padded[i];
  if (extra !== 0) throw new Error("door: invalid secret padding");
  return padded.slice(2, end);
}

interface DoorContext {
  rootFp: Uint8Array;
  deviceFp: Uint8Array;
  purpose: EnvelopePurpose;
  challenge: Uint8Array;
  bootId: Uint8Array;
}

export interface DoorEnvelopeOffer extends DoorContext {
  expiresMs: number;
  eP384Pub: Uint8Array;
  eMlKemPub: Uint8Array;
  eHqcPub: Uint8Array;
  sig: Uint8Array;
  mac: Uint8Array;
}

export interface DoorEnvelope {
  eP384InitPub: Uint8Array;
  ctMlKem: Uint8Array;
  ctHqc: Uint8Array;
  ct: Uint8Array;
  sig: Uint8Array;
  mac: Uint8Array;
}

export interface DoorRecipientPrivate {
  zero(): void;
}

type OfferBody = Omit<DoorEnvelopeOffer, "sig" | "mac">;
type EnvelopeKeys = Pick<DoorEnvelope, "eP384InitPub" | "ctMlKem" | "ctHqc">;
const offerFields = [
  "rootFp",
  "deviceFp",
  "purpose",
  "challenge",
  "bootId",
  "expiresMs",
  "eP384Pub",
  "eMlKemPub",
  "eHqcPub",
  "sig",
  "mac",
] satisfies (keyof DoorEnvelopeOffer)[];
const envelopeFields = ["eP384InitPub", "ctMlKem", "ctHqc", "ct", "sig", "mac"] as const;

interface RecipientState {
  context: DoorContext;
  expiresMs: number;
  offerHash: Uint8Array;
  p384: CryptoKey;
  mlKemSeed: Uint8Array;
  hqcSecret: Uint8Array;
}

const recipients = new WeakMap<DoorRecipientPrivate, RecipientState>();

function purpose(value: unknown): EnvelopePurpose {
  if (value === "unlock" || value === "secret" || value === "model-key" || value === "let-note") return value;
  throw new Error("door: invalid envelope purpose");
}

function clockMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("door: invalid time");
  }
  return value;
}

function checkExpiry(expiresMs: number, nowMs?: number): void {
  if (expiresMs <= clockMs(nowMs ?? Date.now())) throw new Error("door: envelope offer expired");
}

function readContext(fields: Record<string, unknown>): DoorContext {
  return {
    rootFp: new Uint8Array(requireBytes(fields.rootFp, SIZE.hash, "root fingerprint")),
    deviceFp: new Uint8Array(requireBytes(fields.deviceFp, SIZE.hash, "device fingerprint")),
    purpose: purpose(fields.purpose),
    challenge: new Uint8Array(requireBytes(fields.challenge, SIZE.id, "challenge")),
    bootId: new Uint8Array(requireBytes(fields.bootId, SIZE.id, "boot ID")),
  };
}

function readOffer(value: unknown): DoorEnvelopeOffer {
  const fields = exactFields(value, offerFields);
  const offer = {
    ...readContext(fields),
    expiresMs: clockMs(fields.expiresMs),
    eP384Pub: new Uint8Array(requireBytes(fields.eP384Pub, SIZE.point, "offer P-384 key")),
    eMlKemPub: new Uint8Array(requireBytes(fields.eMlKemPub, SIZE.mlkemPublic, "offer ML-KEM key")),
    eHqcPub: new Uint8Array(requireBytes(fields.eHqcPub, SIZE.hqcPublic, "offer HQC key")),
    sig: new Uint8Array(requireBytes(fields.sig, SIZE.signature, "offer signature")),
    mac: new Uint8Array(requireBytes(fields.mac, SIZE.hash, "offer MAC")),
  };
  const hqcUnusedBits = offer.eHqcPub[SIZE.hqcPublic - 1] >>> (HQC_BITS % 8);
  if (!isP384Point(offer.eP384Pub) || !isMlKemKey(offer.eMlKemPub) || hqcUnusedBits !== 0) {
    throw new Error("door: invalid offer key");
  }
  return offer;
}

function readEnvelope(value: unknown): DoorEnvelope {
  const fields = exactFields(value, envelopeFields);
  if (!(fields.ct instanceof Uint8Array) || fields.ct.length < SIZE.tags) throw new Error("door: invalid ciphertext");
  const envelope = {
    eP384InitPub: new Uint8Array(requireBytes(fields.eP384InitPub, SIZE.point, "sender P-384 key")),
    ctMlKem: new Uint8Array(requireBytes(fields.ctMlKem, SIZE.mlkemCiphertext, "ML-KEM ciphertext")),
    ctHqc: new Uint8Array(requireBytes(fields.ctHqc, SIZE.hqcCiphertext, "HQC ciphertext")),
    ct: new Uint8Array(fields.ct),
    sig: new Uint8Array(requireBytes(fields.sig, SIZE.signature, "envelope signature")),
    mac: new Uint8Array(requireBytes(fields.mac, SIZE.hash, "envelope MAC")),
  };
  if (!isP384Point(envelope.eP384InitPub)) throw new Error("door: invalid sender key");
  return envelope;
}

function contextFields(context: DoorContext): Uint8Array[] {
  return [context.rootFp, context.deviceFp, utf8.encode(context.purpose), context.challenge, context.bootId];
}

function offerTuple(offer: OfferBody): Uint8Array {
  return encodeTuple(
    "door-env-offer",
    ...contextFields(offer),
    u64be(offer.expiresMs),
    offer.eP384Pub,
    offer.eMlKemPub,
    offer.eHqcPub,
  );
}

function envelopeAd(context: DoorContext, keys: EnvelopeKeys): Uint8Array {
  return encodeTuple("door-env-ad", ...contextFields(context), keys.eP384InitPub, keys.ctMlKem, keys.ctHqc);
}

async function envelopeMac(
  doorKeyD: Uint8Array,
  context: DoorContext,
  kind: "offer" | "msg",
  message: Uint8Array,
): Promise<Uint8Array> {
  const info = encodeTuple(`env-${kind}-mac`, context.rootFp, context.deviceFp, utf8.encode(context.purpose));
  const key = await kdf2(requireBytes(doorKeyD, SIZE.hash, "Door key D"), info, `io/5 env ${kind}`, SIZE.hash);
  try {
    return await mac2(key, message);
  } finally {
    key.fill(0);
  }
}

async function envelopeKey(
  doorKeyD: Uint8Array,
  offerHash: Uint8Array,
  dhSecret: Uint8Array,
  mlKemSecret: Uint8Array,
  hqcSecret: Uint8Array,
): Promise<Uint8Array> {
  const input = encodeTuple("door-env-key", offerHash, dhSecret, mlKemSecret, hqcSecret);
  try {
    return await kdf2(doorKeyD, input, "io/5 door env", AEAD_KEY_LEN);
  } finally {
    input.fill(0);
  }
}

/**
 * For the generator of SPEC §6.8's vectors alone (tools/vectors_door.ts): an offer or an envelope given this option
 * takes what it would draw at random (the offer's three keys, the envelope's P-384 key and its two encapsulations) and
 * its signature from the generator, whose source is a fixed seed. The option's key is a symbol no other module imports,
 * so nothing passes it by accident; without it, as everywhere else, each is the call it always was (PLAIN).
 */
export const VECTORS = Symbol("io/6 door vectors");
export interface Vectors {
  /** The offer's ML-KEM-1024 key, as its 64-byte seed (d || z). */
  mlkemSeed(): Uint8Array;
  p384(): Promise<FreshP384>;
  hqc(): { publicKey: Uint8Array; secretKey: Uint8Array };
  encapMlKem(key: Uint8Array): Promise<Encapsulated>;
  encapHqc(key: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array };
  sign(me: Party, domain: string, msg: Uint8Array): Promise<Uint8Array>;
}
const PLAIN: Vectors = {
  mlkemSeed: () => random(64),
  p384: freshP384,
  hqc: () => hqc5.keygen(),
  encapMlKem,
  encapHqc: (key) => hqc5.encapsulate(key),
  sign,
};

export async function makeDoorRecipient(opts: {
  root: Party;
  doorKeyD: Uint8Array;
  deviceFp: Uint8Array;
  purpose: EnvelopePurpose;
  challenge: Uint8Array;
  bootId: Uint8Array;
  expiresMs: number;
  [VECTORS]?: Vectors;
}): Promise<{ offer: DoorEnvelopeOffer; private: DoorRecipientPrivate }> {
  const v = opts[VECTORS] ?? PLAIN;
  const context = readContext({ ...opts, rootFp: opts.root.fp });
  const expiresMs = clockMs(opts.expiresMs);
  const root = { ...opts.root, fp: context.rootFp };
  const doorKeyD = new Uint8Array(requireBytes(opts.doorKeyD, SIZE.hash, "Door key D"));
  // Keep this ML-KEM private key in seed form so it can be erased on every runtime.
  const mlKemSeed = v.mlkemSeed();
  let hqcSecret: Uint8Array | undefined;
  try {
    const p384 = await v.p384();
    const mlKem = ml_kem1024.keygen(mlKemSeed);
    mlKem.secretKey.fill(0);
    const hqc = v.hqc();
    hqcSecret = hqc.secretKey;
    const offer: OfferBody = {
      ...context,
      expiresMs,
      eP384Pub: p384.public,
      eMlKemPub: mlKem.publicKey,
      eHqcPub: hqc.publicKey,
    };
    const body = offerTuple(offer);
    const [sig, mac, offerHash] = await Promise.all([
      v.sign(root, "door-envelope-key", body),
      envelopeMac(doorKeyD, offer, "offer", body),
      hash2(body),
    ]);
    const published = readOffer({ ...offer, sig, mac });
    const recipient: DoorRecipientPrivate = Object.freeze({
      zero() {
        recipients.delete(recipient);
        mlKemSeed.fill(0);
        hqc.secretKey.fill(0);
      },
    });
    recipients.set(recipient, { context, expiresMs, offerHash, p384: p384.private, mlKemSeed, hqcSecret });
    return { offer: published, private: recipient };
  } catch (e) {
    mlKemSeed.fill(0);
    hqcSecret?.fill(0);
    throw e;
  } finally {
    doorKeyD.fill(0);
  }
}

export async function verifyDoorOffer(offer: unknown, opts: {
  rootPub: PartyPublic;
  doorKeyD: Uint8Array;
  deviceFp: Uint8Array;
  purpose: EnvelopePurpose;
  challenge?: Uint8Array;
  nowMs?: number;
}): Promise<DoorEnvelopeOffer> {
  const checked = readOffer(offer);
  const nowMs = opts.nowMs;
  checkExpiry(checked.expiresMs, nowMs);
  if (
    !same(checked.deviceFp, opts.deviceFp) || checked.purpose !== opts.purpose ||
    (opts.challenge !== undefined && !same(checked.challenge, opts.challenge))
  ) {
    throw new Error("door: wrong envelope offer context");
  }
  const body = offerTuple(checked);
  const [identity, mac] = await Promise.all([
    doorIdentity(opts.rootPub),
    envelopeMac(opts.doorKeyD, checked, "offer", body),
  ]);
  if (!same(checked.mac, mac)) throw new Error("door: invalid offer MAC");
  if (
    !same(checked.rootFp, identity.fingerprint) ||
    !await verify(identity.signSet, identity.agreeHash, "door-envelope-key", body, checked.sig)
  ) {
    throw new Error("door: invalid root signature");
  }
  checkExpiry(checked.expiresMs, nowMs);
  return checked;
}

export async function sealForDoor(offer: DoorEnvelopeOffer, opts: {
  device: Party;
  rootPub: PartyPublic;
  doorKeyD: Uint8Array;
  purpose: EnvelopePurpose;
  plaintext: Uint8Array;
  nowMs?: number;
  [VECTORS]?: Vectors;
}): Promise<DoorEnvelope> {
  const v = opts[VECTORS] ?? PLAIN;
  if (!(opts.plaintext instanceof Uint8Array)) throw new Error("door: invalid plaintext");
  const device = { ...opts.device, fp: new Uint8Array(requireBytes(opts.device.fp, SIZE.hash, "device fingerprint")) };
  const doorKeyD = new Uint8Array(requireBytes(opts.doorKeyD, SIZE.hash, "Door key D"));
  const plain = new Uint8Array(opts.plaintext);
  let dhSecret: Uint8Array | undefined;
  let mlKemSecret: Uint8Array | undefined;
  let hqcSecret: Uint8Array | undefined;
  let key: Uint8Array | undefined;
  try {
    const checked = await verifyDoorOffer(offer, { ...opts, doorKeyD, deviceFp: device.fp });
    const p384 = await v.p384();
    dhSecret = await dh(p384.private, checked.eP384Pub);
    const mlKem = await v.encapMlKem(checked.eMlKemPub);
    mlKemSecret = mlKem.s;
    const hqc = v.encapHqc(checked.eHqcPub);
    hqcSecret = hqc.sharedSecret;
    const keys = { eP384InitPub: p384.public, ctMlKem: mlKem.ct, ctHqc: hqc.cipherText };
    const ad = envelopeAd(checked, keys);
    key = await envelopeKey(doorKeyD, await hash2(offerTuple(checked)), dhSecret, mlKemSecret, hqcSecret);
    const ct = await aead2Seal(key, 0n, ad, plain);
    const body = encodeTuple("door-env-sig", ad, await hash2(ct));
    const [sig, mac] = await Promise.all([
      v.sign(device, "door-envelope", body),
      envelopeMac(doorKeyD, checked, "msg", body),
    ]);
    return { ...keys, ct, sig, mac };
  } finally {
    dhSecret?.fill(0);
    mlKemSecret?.fill(0);
    hqcSecret?.fill(0);
    key?.fill(0);
    doorKeyD.fill(0);
    plain.fill(0);
  }
}

export async function openAtDoor(priv: DoorRecipientPrivate, envelope: unknown, opts: {
  devicePub: PartyPublic;
  doorKeyD: Uint8Array;
  nowMs?: number;
}): Promise<Uint8Array> {
  const state = recipients.get(priv);
  if (!state) throw new Error("door: envelope recipient already consumed");
  const nowMs = opts.nowMs;
  checkExpiry(state.expiresMs, nowMs);
  const checked = readEnvelope(envelope);
  const doorKeyD = new Uint8Array(requireBytes(opts.doorKeyD, SIZE.hash, "Door key D"));
  let dhSecret: Uint8Array | undefined;
  let mlKemSecret: Uint8Array | undefined;
  let hqcSecret: Uint8Array | undefined;
  let key: Uint8Array | undefined;
  let claimed = false;
  try {
    const ad = envelopeAd(state.context, checked);
    const [identity, ctHash] = await Promise.all([doorIdentity(opts.devicePub), hash2(checked.ct)]);
    const body = encodeTuple("door-env-sig", ad, ctHash);
    if (!same(checked.mac, await envelopeMac(doorKeyD, state.context, "msg", body))) {
      throw new Error("door: invalid envelope MAC");
    }
    if (
      !same(state.context.deviceFp, identity.fingerprint) ||
      !await verify(identity.signSet, identity.agreeHash, "door-envelope", body, checked.sig)
    ) {
      throw new Error("door: invalid device signature");
    }
    checkExpiry(state.expiresMs, nowMs);
    // Claim synchronously after authentication and before touching the private keys.
    if (!recipients.delete(priv)) throw new Error("door: envelope recipient already consumed");
    claimed = true;
    dhSecret = await dh(state.p384, checked.eP384InitPub);
    mlKemSecret = await decapMlKem({ seed: state.mlKemSeed }, checked.ctMlKem);
    hqcSecret = hqc5.decapsulate(checked.ctHqc, state.hqcSecret);
    key = await envelopeKey(doorKeyD, state.offerHash, dhSecret, mlKemSecret, hqcSecret);
    return await aead2Open(key, 0n, ad, checked.ct);
  } finally {
    if (claimed) priv.zero();
    dhSecret?.fill(0);
    mlKemSecret?.fill(0);
    hqcSecret?.fill(0);
    key?.fill(0);
    doorKeyD.fill(0);
  }
}
