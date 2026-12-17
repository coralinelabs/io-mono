// The browser holds a per-box V. The Door receives DEK and V only in an authenticated unlock envelope.
import { b64, concat, unb64, utf8 } from "./bytes.ts";
import { HASH, ID, type Identity, type Public, publicBytes } from "./keys.ts";
import { decodeDoorEnvelope, decodeDoorOffer, type DoorEnvelopeWire, type DoorOfferWire, encodeDoorEnvelope } from "./seal.ts";
import { encodeTuple, SIZE } from "./suite.ts";
import { type DeviceWrap, type DoorRecipientPrivate, exactFields, openAtDoor, requireBytes, sealForDoor, unwrapDek, verifyDoorOffer } from "./vault5.ts";

export {
  addOrReplaceWrap,
  decodeVaultRecord,
  encodeVaultRecord,
  newVaultSecret,
  openVaultData as openData,
  removeWrap,
  rotateVault,
  sealVaultData as sealData,
  unwrapDek as openWrap,
  validateVaultRecord,
  wrapDek as wrapFor,
} from "./vault5.ts";
export type { DeviceWrap as Wrap, SealedBlob, VaultRecord } from "./vault5.ts";

/** A Door offer to register V for a device that has no wrap yet. */
export const UNREGISTERED_WRAP = b64(new Uint8Array(SIZE.hash));

export interface UnlockRequest {
  epoch: string;
  wrap: DeviceWrap;
  offer: DoorOfferWire;
}

export interface Grant {
  envelope: DoorEnvelopeWire;
}

export function isWrap(value: unknown): value is DeviceWrap {
  try {
    const { deviceFp, salt, ct } = exactFields(value, ["deviceFp", "salt", "ct"]);
    return typeof deviceFp === "string" && HASH.test(deviceFp) && typeof salt === "string" && ID.test(salt) &&
      typeof ct === "string" && HASH.test(ct);
  } catch {
    return false;
  }
}

export function isUnlockRequest(value: unknown): value is UnlockRequest {
  try {
    const { epoch, wrap, offer } = exactFields(value, ["epoch", "wrap", "offer"]);
    if (typeof epoch !== "string" || !ID.test(epoch) || !isWrap(wrap)) return false;
    decodeDoorOffer(offer, "unlock");
    return true;
  } catch {
    return false;
  }
}

export function isGrant(value: unknown): value is Grant {
  try {
    const { envelope } = exactFields(value, ["envelope"]);
    decodeDoorEnvelope(envelope, "unlock");
    return true;
  } catch {
    return false;
  }
}

export async function grantFor(
  me: Identity,
  root: Public,
  doorKeyD: Uint8Array,
  offer: DoorOfferWire,
  dek: Uint8Array,
  vaultSecretV: Uint8Array,
  nowMs?: number,
): Promise<Grant> {
  const plaintext = concat(requireBytes(dek, SIZE.secret, "vault DEK"), requireBytes(vaultSecretV, SIZE.secret, "device V"));
  try {
    const envelope = await sealForDoor(decodeDoorOffer(offer, "unlock"), {
      device: me.party,
      rootPub: publicBytes(root),
      doorKeyD,
      purpose: "unlock",
      plaintext,
      nowMs,
    });
    return { envelope: encodeDoorEnvelope(envelope) };
  } finally {
    plaintext.fill(0);
  }
}

export async function answerVault(
  me: Identity,
  root: Public,
  doorKeyD: Uint8Array,
  vaultSecretV: Uint8Array,
  asked: unknown,
  nowMs?: number,
): Promise<Grant | undefined> {
  if (!isUnlockRequest(asked) || asked.wrap.deviceFp !== me.fp) return undefined;
  const offer = await verifyDoorOffer(decodeDoorOffer(asked.offer, "unlock"), {
    rootPub: publicBytes(root), doorKeyD, deviceFp: me.party.fp, purpose: "unlock", nowMs,
  });
  const dek = asked.wrap.ct === UNREGISTERED_WRAP
    ? new Uint8Array(SIZE.secret)
    : await unwrapDek(offer.rootFp, unb64(asked.epoch, SIZE.id), me.party.fp, vaultSecretV, asked.wrap);
  try {
    return await grantFor(me, root, doorKeyD, asked.offer, dek, vaultSecretV, nowMs);
  } finally {
    dek.fill(0);
  }
}

export async function openGrant(
  recipient: DoorRecipientPrivate,
  signer: Public,
  grant: Grant,
  doorKeyD: Uint8Array,
): Promise<{ dek: Uint8Array; vaultSecretV: Uint8Array }> {
  const plain = await openAtDoor(recipient, decodeDoorEnvelope(grant.envelope, "unlock"), { devicePub: publicBytes(signer), doorKeyD });
  try {
    if (plain.length !== SIZE.secret * 2) throw new Error("vault: malformed unlock grant payload");
    return { dek: plain.slice(0, SIZE.secret), vaultSecretV: plain.slice(SIZE.secret) };
  } finally {
    plain.fill(0);
  }
}

export const forgetText = (boxId: string, epoch: string) => encodeTuple("vault-forget", utf8.encode(boxId), utf8.encode(epoch));
