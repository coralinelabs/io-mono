// Independent Door-owned encrypted journal keyring (`door/journal.json`).
// Decoupled from `vault.json` so resetting the secrets vault (`vault.forget`) never destroys
// encrypted chat history. Supports multiple epochs (preserving older unreadable epochs safely
// on disk until a surviving device reconnects or the owner explicitly confirms `--forget-history`),
// per-device wrapping under each device's vault secret V, zero-on-lock RAM hygiene, and per-file
// key derivation inside Door so master K_j never leaves Door.
import { deriveJournalFileKey } from "../box/journal.ts";
import { b64, unb64, utf8 } from "../core/bytes.ts";
import { HASH, ID, type Identity, verify } from "../core/keys.ts";
import { aead2Open, aead2Seal, encodeTuple, kdf2, random, same, SIZE } from "../core/suite.ts";
import { type DeviceWrap, exactFields, requireBytes } from "../core/vault5.ts";
import { clock } from "./root_door.ts";
import { clearReplaced, inTurn, readState, replaceFile } from "./state.ts";

const KEYRING_VERSION = 1;
const AEAD_KEY_LEN = 64;

export interface JournalEpochRecord {
  id: string;
  createdAt: number;
  wraps: DeviceWrap[];
}

export interface JournalKeyringRecord {
  v: 1;
  box: string;
  active: string;
  epochs: JournalEpochRecord[];
  /** Permanently blocks re-importing pre-keyring legacy `vault.json` `held.journalKey` after migration or forget-history. */
  legacyRetired?: true;
  /** Latched once `chat.log` has been observed encrypted on disk (or after `--forget-history`) so plaintext downgrades are refused without breaking interrupted first-time v5->v7 upgrades. */
  chatEncrypted?: true;
}

export const forgetHistoryText = (boxId: string, activeEpoch: string): Uint8Array =>
  encodeTuple("journal-forget-history", utf8.encode(boxId), utf8.encode(activeEpoch));

function sortWraps(wraps: DeviceWrap[]): DeviceWrap[] {
  return [...wraps].sort((a, b) => (a.deviceFp < b.deviceFp ? -1 : a.deviceFp > b.deviceFp ? 1 : 0));
}

function validateWrap(value: unknown): DeviceWrap {
  const fields = exactFields(value, ["deviceFp", "salt", "ct"]);
  const deviceFp = typeof fields.deviceFp === "string" && HASH.test(fields.deviceFp) ? fields.deviceFp : undefined;
  const salt = typeof fields.salt === "string" && ID.test(fields.salt) ? fields.salt : undefined;
  const ct = typeof fields.ct === "string" ? fields.ct : undefined;
  if (!deviceFp || !salt || !ct) throw new Error("journal keyring: invalid device wrap");
  const ctBytes = unb64(ct, SIZE.secret + SIZE.tags);
  if (ctBytes.length !== SIZE.secret + SIZE.tags) throw new Error("journal keyring: invalid wrap ciphertext");
  return { deviceFp, salt, ct };
}

export function validateJournalKeyring(v: unknown, expectedBoxFp?: Uint8Array): JournalKeyringRecord {
  const hasRetired = typeof v === "object" && v !== null && Object.hasOwn(v, "legacyRetired");
  const hasEncrypted = typeof v === "object" && v !== null && Object.hasOwn(v, "chatEncrypted");
  const allowed = ["v", "box", "active", "epochs", ...(hasRetired ? ["legacyRetired"] : []), ...(hasEncrypted ? ["chatEncrypted"] : [])];
  const fields = exactFields(v, allowed);
  if (fields.v !== KEYRING_VERSION) throw new Error("journal keyring: invalid version");
  if (hasRetired && fields.legacyRetired !== true) {
    throw new Error("journal keyring: invalid legacyRetired flag");
  }
  if (hasEncrypted && fields.chatEncrypted !== true) {
    throw new Error("journal keyring: invalid chatEncrypted flag");
  }
  if (typeof fields.box !== "string" || !HASH.test(fields.box)) throw new Error("journal keyring: invalid box fingerprint");
  const boxFp = unb64(fields.box, SIZE.hash);
  if (expectedBoxFp !== undefined && !same(boxFp, requireBytes(expectedBoxFp, SIZE.hash, "box fingerprint"))) {
    throw new Error("journal keyring: wrong box");
  }
  if (typeof fields.active !== "string" || (fields.active !== "" && !ID.test(fields.active))) {
    throw new Error("journal keyring: invalid active epoch");
  }
  if (!Array.isArray(fields.epochs) || fields.epochs.length > 64) {
    throw new Error("journal keyring: invalid epochs");
  }
  const seenEpoch = new Set<string>();
  const epochs: JournalEpochRecord[] = [];
  for (const rawEpoch of fields.epochs) {
    const ef = exactFields(rawEpoch, ["id", "createdAt", "wraps"]);
    if (typeof ef.id !== "string" || !ID.test(ef.id) || seenEpoch.has(ef.id)) {
      throw new Error("journal keyring: invalid epoch id");
    }
    if (typeof ef.createdAt !== "number" || !Number.isSafeInteger(ef.createdAt) || ef.createdAt < 0) {
      throw new Error("journal keyring: invalid epoch timestamp");
    }
    if (!Array.isArray(ef.wraps)) throw new Error("journal keyring: invalid epoch wraps");
    seenEpoch.add(ef.id);
    let prev = "";
    const wraps: DeviceWrap[] = [];
    for (const rawWrap of ef.wraps) {
      const wrap = validateWrap(rawWrap);
      if (wrap.deviceFp <= prev) throw new Error("journal keyring: wraps must be sorted and unique");
      wraps.push(wrap);
      prev = wrap.deviceFp;
    }
    epochs.push({ id: ef.id, createdAt: ef.createdAt, wraps });
  }
  if (epochs.length > 0 && !seenEpoch.has(fields.active)) {
    throw new Error("journal keyring: active epoch missing");
  }
  if (epochs.length === 0 && fields.active !== "") {
    throw new Error("journal keyring: unexpected active epoch on empty keyring");
  }
  return {
    v: KEYRING_VERSION,
    box: fields.box,
    active: fields.active,
    epochs,
    ...(fields.legacyRetired === true ? { legacyRetired: true as const } : {}),
    ...(fields.chatEncrypted === true ? { chatEncrypted: true as const } : {}),
  };
}

async function wrapJournalKey(
  boxFp: Uint8Array,
  epochId: Uint8Array,
  deviceFp: Uint8Array,
  deviceV: Uint8Array,
  key: Uint8Array,
): Promise<DeviceWrap> {
  const salt = random(SIZE.secret);
  const ad = encodeTuple("journal-wrap", boxFp, epochId, deviceFp, salt);
  const wrapKey = await kdf2(requireBytes(deviceV, SIZE.secret, "device V"), ad, "io/7 journal wrap", AEAD_KEY_LEN);
  try {
    const ct = await aead2Seal(wrapKey, 0n, ad, requireBytes(key, SIZE.secret, "journal key"));
    return { deviceFp: b64(deviceFp), salt: b64(salt), ct: b64(ct) };
  } finally {
    wrapKey.fill(0);
  }
}

async function unwrapJournalKey(
  boxFp: Uint8Array,
  epochId: Uint8Array,
  deviceFp: Uint8Array,
  deviceV: Uint8Array,
  wrap: DeviceWrap,
): Promise<Uint8Array> {
  if (!same(unb64(wrap.deviceFp, SIZE.hash), deviceFp)) {
    throw new Error("journal keyring: wrap is for another device");
  }
  const salt = unb64(wrap.salt, SIZE.secret);
  const ct = unb64(wrap.ct, SIZE.secret + SIZE.tags);
  const ad = encodeTuple("journal-wrap", boxFp, epochId, deviceFp, salt);
  const wrapKey = await kdf2(requireBytes(deviceV, SIZE.secret, "device V"), ad, "io/7 journal wrap", AEAD_KEY_LEN);
  try {
    return await aead2Open(wrapKey, 0n, ad, ct);
  } finally {
    wrapKey.fill(0);
  }
}

/**
 * Whether the keyring kept at `path` says that the conversation is encrypted (`chatEncrypted`), read without its
 * keys: for the door, which holds chat.log to it from its first reading on, before the vault is opened. No keyring
 * says nothing of it; one that cannot be read, or is no keyring, is an error (and not "it is not encrypted").
 */
export async function chatEncryptedSaid(path: string): Promise<boolean> {
  const saved = await readState<JournalKeyringRecord>(path);
  return saved !== undefined && validateJournalKeyring(saved).chatEncrypted === true;
}

export class JournalKeyring {
  #path: string;
  #boxId: string;
  #root: Identity;
  #record: JournalKeyringRecord;
  #keys = new Map<string, Uint8Array>(); // epochId -> 32-byte K_j (zeroed on lock)
  #devices = new Map<string, Uint8Array>(); // deviceFp b64 -> 32-byte V (zeroed on lock/removal)
  #dirty = false;
  #turn = Promise.resolve();

  private constructor(path: string, boxId: string, root: Identity, record: JournalKeyringRecord) {
    this.#path = path;
    this.#boxId = boxId;
    this.#root = root;
    this.#record = record;
  }

  static async open(path: string, boxId: string, root: Identity): Promise<JournalKeyring> {
    const saved = await inTurn(path, async () => {
      await clearReplaced(path);
      return await readState<JournalKeyringRecord>(path);
    });
    const record: JournalKeyringRecord = saved
      ? validateJournalKeyring(saved, root.party.fp)
      : { v: KEYRING_VERSION, box: root.fp, active: "", epochs: [] };
    return new JournalKeyring(path, boxId, root, record);
  }

  #serial<T>(job: () => Promise<T>): Promise<T> {
    const p = this.#turn.then(job);
    this.#turn = p.then(() => {}, () => {});
    return p;
  }

  get activeEpoch(): string {
    return this.#record.active;
  }

  get hasEpochs(): boolean {
    return this.#record.epochs.length > 0;
  }

  /** Whether legacy `vault.json` `held.journalKey` import is permanently retired (migrated or explicitly forgotten). */
  get legacyRetired(): boolean {
    return this.#record.epochs.length > 0 || this.#record.legacyRetired === true;
  }

  /** Whether encrypted `chat.log` enforcement is latched (observed encrypted on disk or explicitly reset). */
  get chatEncrypted(): boolean {
    return this.#record.chatEncrypted === true;
  }

  /** Latches `chatEncrypted: true` durably once `chat.log` is confirmed encrypted on disk. */
  markChatEncrypted(): Promise<void> {
    return this.#serial(async () => {
      if (this.#record.chatEncrypted === true) return;
      await this.#store({ ...this.#record, chatEncrypted: true });
    });
  }

  /** Whether at least one device wrap exists (or a live device V is held in RAM) so keys can be persisted. */
  get openable(): boolean {
    if (this.#devices.size > 0) return true;
    const active = this.#record.epochs.find((e) => e.id === this.#record.active);
    return (active?.wraps.length ?? 0) > 0;
  }

  /** Returns a copy of the active epoch's 32-byte K_j if currently unlocked in RAM; undefined otherwise. */
  activeKey(): Uint8Array | undefined {
    if (!this.#record.active) return undefined;
    const k = this.#keys.get(this.#record.active);
    return k ? k.slice() : undefined;
  }

  /**
   * Derives the 64-byte per-file key for a journal header `(fileSalt, version)` inside Door
   * so master `K_j` never needs to cross IPC into the sandboxed daemon.
   */
  async deriveFileKey(fileSalt: Uint8Array, version: 6 | 7 = 7, epochId?: string): Promise<Uint8Array | undefined> {
    const target = epochId ?? this.#record.active;
    if (!target) return undefined;
    const key = this.#keys.get(target);
    if (!key) return undefined;
    return await deriveJournalFileKey(key, fileSalt, version);
  }

  /**
   * Called by Vault when a device unlocks with its vault secret V (and optional legacy K_j migrated from vault.json).
   * Unwraps any matching epochs, imports legacy K_j on first migration if keyring is empty, and wraps any already-unlocked
   * epochs for this device so surviving devices always share access.
   */
  unlockWithDevice(deviceFp: Uint8Array, deviceV: Uint8Array, legacyKey?: Uint8Array): Promise<boolean> {
    const fp = deviceFp.slice();
    const v = deviceV.slice();
    const legacy = legacyKey?.slice();
    return this.#serial(async () => {
      try {
        const fpText = b64(fp);
        this.#devices.get(fpText)?.fill(0);
        this.#devices.set(fpText, v.slice());

        // 1. Try unwrapping every existing epoch for which this device holds a wrap.
        const unwrappedSelf = new Set<string>();
        for (const epoch of this.#record.epochs) {
          const wrap = epoch.wraps.find((w) => w.deviceFp === fpText);
          if (!wrap) continue;
          try {
            const k = await unwrapJournalKey(this.#root.party.fp, unb64(epoch.id, SIZE.id), fp, v, wrap);
            unwrappedSelf.add(epoch.id);
            if (!this.#keys.has(epoch.id)) this.#keys.set(epoch.id, k);
            else k.fill(0);
          } catch {
            // Wrong/stale V for this epoch: keep sealed on disk in case another device holds it.
          }
        }

        // 2. Seamless one-time migration from legacy vault.json `held.journalKey` when keyring is empty and not retired.
        if (this.#record.epochs.length === 0 && !this.#record.legacyRetired && legacy) {
          const epochId = b64(random(SIZE.id));
          const wraps = await this.#wrapAllDevices(epochId, legacy);
          const next: JournalKeyringRecord = {
            v: KEYRING_VERSION,
            box: this.#root.fp,
            active: epochId,
            epochs: [{ id: epochId, createdAt: Math.max(0, clock.now()), wraps }],
            legacyRetired: true,
            ...(this.#record.chatEncrypted ? { chatEncrypted: true as const } : {}),
          };
          await this.#store(next);
          this.#keys.set(epochId, legacy.slice());
          return true;
        }

        // 3. Wrap all currently unlocked epochs for any connected device missing a working wrap.
        await this.#syncWrapsBestEffort(fpText, unwrappedSelf);
        return false;
      } finally {
        fp.fill(0);
        v.fill(0);
        legacy?.fill(0);
      }
    });
  }

  /**
   * Returns the active 32-byte K_j, creating a fresh active epoch on first use if the keyring is empty.
   * Refuses if older sealed epochs exist that no connected device can unwrap (so history is never silently orphaned),
   * or if no device secret V is currently held.
   */
  ensureActiveKey(): Promise<Uint8Array> {
    return this.#serial(async () => {
      if (this.#record.active) {
        const existing = this.#keys.get(this.#record.active);
        if (existing) return existing.slice();
        throw new Error("journal keyring is locked: no connected device could unwrap the active chat history epoch");
      }
      if (!this.#devices.size) {
        throw new Error("register a device vault secret before enabling encrypted journals");
      }
      const key = random(SIZE.secret);
      const epochId = b64(random(SIZE.id));
      try {
        const wraps = await this.#wrapAllDevices(epochId, key);
        const next: JournalKeyringRecord = {
          v: KEYRING_VERSION,
          box: this.#root.fp,
          active: epochId,
          epochs: [{ id: epochId, createdAt: Math.max(0, clock.now()), wraps }],
          legacyRetired: true,
          ...(this.#record.chatEncrypted ? { chatEncrypted: true as const } : {}),
        };
        await this.#store(next);
        this.#keys.set(epochId, key.slice());
        return key.slice();
      } finally {
        key.fill(0);
      }
    });
  }

  /** Prunes wraps and cached V secrets for removed devices, and persists any pending wraps for live devices. */
  review(liveDeviceFps: ReadonlySet<string>): Promise<void> {
    return this.#serial(async () => {
      for (const [fp, secret] of this.#devices) {
        if (!liveDeviceFps.has(fp)) {
          secret.fill(0);
          this.#devices.delete(fp);
        }
      }
      let changed = false;
      const epochs: JournalEpochRecord[] = [];
      for (const epoch of this.#record.epochs) {
        let wraps = epoch.wraps.filter((w) => liveDeviceFps.has(w.deviceFp));
        if (wraps.length !== epoch.wraps.length) changed = true;
        const key = this.#keys.get(epoch.id);
        if (key && this.#devices.size) {
          for (const [fpText, v] of this.#devices) {
            if (!wraps.some((w) => w.deviceFp === fpText)) {
              wraps = sortWraps([...wraps, await wrapJournalKey(this.#root.party.fp, unb64(epoch.id, SIZE.id), unb64(fpText, SIZE.hash), v, key)]);
              changed = true;
            }
          }
        }
        epochs.push({ ...epoch, wraps });
      }
      if (changed || this.#dirty) {
        await this.#store({ ...this.#record, epochs });
      }
    });
  }

  /**
   * Explicitly forgets all prior encrypted journal epochs (requiring the computer's root signature
   * over `forgetHistoryText(boxId, activeEpoch)`). Used only for `io unlock --forget-history`.
   */
  forgetHistory(sig: string): Promise<void> {
    return this.#serial(async () => {
      const target = this.#record.active;
      if (!await verify(this.#root.pub, "journal", forgetHistoryText(this.#boxId, target), sig)) {
        throw new Error("invalid journal history reset signature");
      }
      const empty: JournalKeyringRecord = {
        v: KEYRING_VERSION,
        box: this.#root.fp,
        active: "",
        epochs: [],
        legacyRetired: true,
        chatEncrypted: true,
      };
      // Persist the reset durably before wiping in-memory keys so an ENOSPC/fsync failure
      // never leaves the old active epoch on disk with no keys in RAM.
      await this.#store(empty);
      for (const k of this.#keys.values()) k.fill(0);
      this.#keys.clear();
    });
  }

  /** Zeroes all unlocked epoch keys and device secrets from RAM. */
  lock(): Promise<void> {
    return this.#serial(async () => {
      if (this.#dirty) {
        await this.#syncWrapsBestEffort().catch(() => {});
      }
      for (const k of this.#keys.values()) k.fill(0);
      this.#keys.clear();
      for (const v of this.#devices.values()) v.fill(0);
      this.#devices.clear();
    });
  }

  async #wrapAllDevices(epochId: string, key: Uint8Array): Promise<DeviceWrap[]> {
    const idBytes = unb64(epochId, SIZE.id);
    const wraps: DeviceWrap[] = [];
    for (const [fpText, v] of this.#devices) {
      wraps.push(await wrapJournalKey(this.#root.party.fp, idBytes, unb64(fpText, SIZE.hash), v, key));
    }
    return sortWraps(wraps);
  }

  async #syncWrapsBestEffort(refreshFp?: string, unwrappedSelf?: ReadonlySet<string>): Promise<void> {
    if (!this.#record.epochs.length || !this.#devices.size) return;
    let changed = false;
    const epochs: JournalEpochRecord[] = [];
    for (const epoch of this.#record.epochs) {
      const key = this.#keys.get(epoch.id);
      if (!key) {
        epochs.push(epoch);
        continue;
      }
      const idBytes = unb64(epoch.id, SIZE.id);
      let wraps = [...epoch.wraps];
      for (const [fpText, v] of this.#devices) {
        const needsRefresh = fpText === refreshFp && !(unwrappedSelf?.has(epoch.id) ?? false);
        if (needsRefresh || !wraps.some((w) => w.deviceFp === fpText)) {
          const w = await wrapJournalKey(this.#root.party.fp, idBytes, unb64(fpText, SIZE.hash), v, key);
          wraps = sortWraps([...wraps.filter((x) => x.deviceFp !== fpText), w]);
          changed = true;
        }
      }
      epochs.push({ ...epoch, wraps });
    }
    if (changed || this.#dirty) {
      await this.#storeBestEffort({ ...this.#record, epochs });
    }
  }

  async #storeBestEffort(next: JournalKeyringRecord): Promise<void> {
    try {
      await this.#store(next);
    } catch {
      // Do not overwrite #record on write failure (e.g. ENOSPC); keep #dirty so review() and lock() retry persistence.
      this.#dirty = true;
    }
  }

  async #store(next: JournalKeyringRecord): Promise<void> {
    const checked = validateJournalKeyring(next, this.#root.party.fp);
    await inTurn(this.#path, () => replaceFile(this.#path, checked));
    this.#record = checked;
    this.#dirty = false;
  }
}
