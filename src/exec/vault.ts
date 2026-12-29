// The Door's symmetric vault. V and the DEK only live in memory while the vault is unlocked.
import { b64, hash2, random, unb64, unutf8, utf8 } from "../core/bytes.ts";
import { takeEnvSecret } from "../core/harden.ts";
import { fpOf, HASH, ID, type Identity, type Public, verify } from "../core/keys.ts";
import { type DoorRecipientPrivate, encodeDoorOffer, makeDoorRecipient, type VaultState } from "../core/seal.ts";
import { forgetText, type Grant, openGrant, UNREGISTERED_WRAP, type UnlockRequest } from "../core/vault.ts";
import { encodeTuple, kdf2, mac2, same, SIZE } from "../core/suite.ts";
import {
  addOrReplaceWrap,
  openVaultData,
  rotateVault,
  sealVaultData,
  validateVaultRecord,
  type VaultRecord,
} from "../core/vault5.ts";
import { type Choice, isChoice, readChoice } from "./model.ts";
import { isStoredStudio, type KeptProviderKey, slugifyProviderId, type StoredProvider, type StoredStudio, TRIAL_PROVIDER_ID } from "../core/studio.ts";
import { clock } from "./root_door.ts";
import { JournalKeyring } from "./journal_keyring.ts";
import { FileSecrets, type Holding, holding, lasting, Locked, type SecretStore } from "./secrets.ts";
import { clearReplaced, inTurn, readState, replaceFile } from "./state.ts";

type Metadata = { choice?: Choice; model?: true; rotate?: true; studio?: StoredStudio; providerKeyIds?: string[] };
type Kept = VaultRecord & Metadata;
type MetadataRow = { record: string; fields: Metadata; mac?: string };
const recordId = async (record: VaultRecord): Promise<string> => b64(await hash2(utf8.encode(JSON.stringify(record))));
type Held = Holding & { model?: { key: string; url?: string }; providerKeys?: Record<string, KeptProviderKey>; journalKey?: string; metaSigned?: true };
type Offer = {
  request: UnlockRequest;
  recipient: DoorRecipientPrivate;
  expires: number; // the time of day it ends at, which the device's answer is held to (§6.8)
  upUntil: number; // the computer's running time it ends at: the door goes by that (§6.2)
  timer: ReturnType<typeof setTimeout>;
};
type Options = {
  path: string;
  boxId: string;
  root: Identity;
  bootId: Uint8Array;
  legacy?: string;
  given?: string;
  installed?: string;
  cleared?: () => unknown;
};

export const VAULT = 5;
export const MODEL_KEY = /^[\x21-\x7e]{1,4096}$/;
const takesKey = (c: Choice) => "url" in c && c.key === true;

/**
 * The model chosen, as the vault's files say it beside the data (`vault.json.meta`'s row for the record that is
 * there, §6.9), read without the vault: none where nothing is chosen, or where the two do not go together.
 */
export async function savedChoice(path: string): Promise<Choice | undefined> {
  const saved = await readState<VaultRecord>(path), rows = await readState<MetadataRow[]>(`${path}.meta`);
  if (!saved || !Array.isArray(rows)) return undefined;
  const id = await recordId(saved), choice = rows.find((row) => row?.record === id)?.fields?.choice;
  return isChoice(choice) ? choice : undefined;
}

export class Vault implements SecretStore {
  #path: string;
  #dir: string;
  #boxId: string;
  #root: Identity;
  #bootId: Uint8Array;
  #kept!: Kept;
  #key?: Uint8Array;
  #held?: Held;
  #offers = new Map<string, Offer>();
  #devices = new Map<string, Uint8Array>();
  #since = Math.max(0, clock.now());
  #opened?: { at: number; by?: string };
  #legacy?: string;
  #installed?: string;
  notes: string[] = [];
  #given?: string;
  #cleared?: () => unknown;
  #told = false;
  #turn = Promise.resolve();
  #metadata?: MetadataRow;
  #keyring!: JournalKeyring;

  private constructor(o: Options) {
    this.#path = o.path;
    this.#dir = o.path.slice(0, o.path.lastIndexOf("/")) || ".";
    this.#boxId = o.boxId;
    this.#root = o.root;
    this.#bootId = o.bootId;
    this.#legacy = o.legacy;
    this.#installed = o.installed;
    this.#cleared = o.cleared;
  }

  static async open(o: Options): Promise<Vault> {
    const v = new Vault(o);
    v.#keyring = await JournalKeyring.open(`${v.#dir}/journal.json`, o.boxId, o.root);
    // (what a save that was cut off left beside the two files, with what the vault held then, is nobody's: it goes first)
    const [saved, rows] = await inTurn(o.path, async () => {
      await clearReplaced(o.path);
      await clearReplaced(`${o.path}.meta`);
      return [await readState<VaultRecord>(o.path), await readState<MetadataRow[]>(`${o.path}.meta`)] as const;
    });
    if (saved) {
      const record = validateVaultRecord(saved, o.root.party.fp);
      const id = await recordId(record);
      v.#metadata = rows?.find((row) => row.record === id);
      if (rows && !v.#metadata) throw new Error("vault metadata does not match its record");
      if (v.#metadata?.mac !== undefined && (typeof v.#metadata.mac !== "string" || !HASH.test(v.#metadata.mac))) {
        throw new Error("invalid vault metadata MAC");
      }
      const { choice, model, rotate, studio, providerKeyIds } = v.#metadata?.fields ?? {};
      if (
        (choice !== undefined && !isChoice(choice)) || (model !== undefined && model !== true) ||
        (rotate !== undefined && rotate !== true) ||
        (studio !== undefined && !isStoredStudio(studio)) ||
        (providerKeyIds !== undefined && (!Array.isArray(providerKeyIds) || !providerKeyIds.every((x) => typeof x === "string")))
      ) throw new Error("invalid vault metadata");
      v.#kept = { ...record, choice, model, rotate, ...(studio ? { studio } : {}), ...(providerKeyIds ? { providerKeyIds } : {}) };
    }
    const former = v.#dir + "/model.json";
    // Never ingest an unauthenticated legacy model.json into an already MAC-authenticated vault while locked:
    // rewriting metadata without the DEK would strip the MAC and break the next unlock.
    const was = v.choice || v.#metadata?.mac !== undefined ? undefined : await readChoice(former);
    const moved = was && was !== "unread" ? was : undefined;
    if (was === "unread") v.notes.push("the previous model choice could not be read");
    if (o.given !== undefined) {
      // Scrub IO_MODEL_KEY from Door's environment as soon as Vault consumes it so it does not linger in JS env lookups.
      takeEnvSecret("IO_MODEL_KEY");
    }
    if (!v.choice && !moved && o.given !== undefined) {
      if (!MODEL_KEY.test(o.given)) throw new Error("IO_MODEL_KEY is not a key");
      v.#given = o.given;
    }
    if (!saved || (!v.#openable() && !v.#kept.rotate)) {
      const held = o.legacy ? await new FileSecrets(o.legacy).load() : { kept: [], taken: [] };
      await v.#fresh(held, v.choice ?? moved);
    } else if (moved) {
      const next = { ...v.#kept, choice: moved };
      await v.#store(next);
      v.#kept = next;
    }
    if (moved) {
      await Deno.remove(former).catch(() => {});
      v.notes.push("the previous model choice was moved into the vault");
    }
    return v;
  }

  get locked(): boolean {
    return !this.#key;
  }

  /** Whether a model's key is in the vault, or was given at the computer for this start (known while it is locked as well: the gateway is told to wait for one). */
  get hasModel(): boolean {
    return this.#given !== undefined || (this.#held ? this.#held.model !== undefined : !!this.#kept.model);
  }

  /** The one record of the model chosen (SPEC §18): none until a choice is kept. */
  get choice(): Choice | undefined {
    return this.#kept?.choice;
  }

  /** Multi-provider & graph studio cleartext metadata kept beside the vault. */
  get studio(): StoredStudio | undefined {
    return this.#kept?.studio;
  }

  /** Whether a saved key exists in the vault for `providerId` (known while locked too). */
  hasProviderKey(providerId: string): boolean {
    if (this.#held) return this.#held.providerKeys?.[providerId] !== undefined;
    return this.#kept?.providerKeyIds?.includes(providerId) ?? false;
  }

  /** Returns the decrypted key for `providerId` only when unlocked and matching exact `url` and `as` pin. */
  providerKey(providerId: string, url: string, as?: string): string | undefined {
    const entry = this.#held?.providerKeys?.[providerId];
    if (!entry || entry.url !== url) return undefined;
    if ((entry.as ?? undefined) !== (as ?? undefined)) return undefined;
    return entry.key;
  }

  /**
   * Atomically updates multi-provider/graph studio state, optional encrypted provider key mutations,
   * and optional synced legacy `choice`/`model` under the single vault lock.
   */
  setStudio(
    studio: StoredStudio,
    opts: {
      expectedN?: number;
      keyUpdate?: { providerId: string; url: string; as?: string; key: string | null };
      dropProviderIds?: string[];
      choiceSync?: { choice: Choice; key?: string };
    } = {},
  ): Promise<void> {
    if (!isStoredStudio(studio)) return Promise.reject(new Error("Invalid studio state."));
    if (opts.keyUpdate?.key !== undefined && opts.keyUpdate.key !== null && !MODEL_KEY.test(opts.keyUpdate.key)) {
      return Promise.reject(new Error("That is not a model's key: one line of printable characters, at most 4,096."));
    }
    if (opts.choiceSync) {
      const { choice, key } = opts.choiceSync;
      if (!isChoice(choice) || takesKey(choice) !== (key !== undefined)) {
        return Promise.reject(new Error("The model choice and its key do not agree."));
      }
      if (key !== undefined && !MODEL_KEY.test(key)) {
        return Promise.reject(new Error("That is not a model's key: one line of printable characters, at most 4,096."));
      }
    }
    return this.#locked(async () => {
      await this.#rotateIfNeeded();
      if (opts.expectedN !== undefined) {
        const curN = this.#kept.studio?.n ?? this.#kept.choice?.set?.n ?? 0;
        if (curN !== opts.expectedN) {
          throw new Error(`Model Studio changed on another device (expected version ${curN}). Refresh and try again.`);
        }
      }
      const needsKeyWrite = (opts.keyUpdate && opts.keyUpdate.key !== null) ||
        (opts.choiceSync?.key !== undefined);
      const next: Kept = {
        ...this.#kept,
        studio,
        ...(opts.choiceSync ? { choice: opts.choiceSync.choice } : {}),
      };
      if (this.#key && this.#held) {
        if (needsKeyWrite && !this.#openable()) {
          throw new Error(
            "No device has a copy of the vault's key yet. Pair a device before saving a model with a key.",
          );
        }
        const providerKeys: Record<string, KeptProviderKey> = { ...(this.#held.providerKeys ?? {}) };
        // On the first persisted Studio write, migrate any legacy "default" provider key from held.model / #given
        // into providerKeys.default before choiceSync can overwrite held.model.
        if (
          !this.#kept.studio &&
          !("default" in providerKeys) &&
          !(opts.dropProviderIds ?? []).includes("default") &&
          opts.keyUpdate?.providerId !== "default"
        ) {
          const def = studio.providers.find((p) => p.id === "default" && p.key === true);
          if (def) {
            const legacyKey = this.modelKey(def.url);
            if (legacyKey !== undefined) {
              providerKeys["default"] = {
                key: legacyKey,
                url: def.url,
                ...(def.as !== undefined ? { as: def.as } : {}),
              };
            }
          }
        }
        for (const dropId of opts.dropProviderIds ?? []) delete providerKeys[dropId];
        if (opts.keyUpdate) {
          if (opts.keyUpdate.key === null) delete providerKeys[opts.keyUpdate.providerId];
          else {
            providerKeys[opts.keyUpdate.providerId] = {
              key: opts.keyUpdate.key,
              url: opts.keyUpdate.url,
              ...(opts.keyUpdate.as !== undefined ? { as: opts.keyUpdate.as } : {}),
            };
          }
        }
        // Keep only provider keys whose providers still exist in studio.providers
        const liveIds = new Set(studio.providers.map((p) => p.id));
        for (const id of Object.keys(providerKeys)) if (!liveIds.has(id)) delete providerKeys[id];

        const { model: prevModel, providerKeys: _pk, ...rest } = this.#held;
        const nextModel = opts.choiceSync
          ? (opts.choiceSync.key !== undefined && "url" in opts.choiceSync.choice
            ? { key: opts.choiceSync.key, url: opts.choiceSync.choice.url }
            : undefined)
          : prevModel;
        const held: Held = {
          ...rest,
          ...(nextModel !== undefined ? { model: nextModel } : {}),
          ...(Object.keys(providerKeys).length ? { providerKeys } : {}),
        };
        this.#kept = await this.#sealed(this.#key, next, held);
        this.#held = held;
      } else {
        if (needsKeyWrite || this.#metadata?.mac !== undefined) throw new Locked();
        // Keyless studio update while locked (only when metadata has no DEK MAC): keep existing providerKeyIds minus dropped/cleared ones.
        const remainingIds = (this.#kept.providerKeyIds ?? []).filter((id) =>
          studio.providers.some((p) => p.id === id) &&
          !(opts.dropProviderIds ?? []).includes(id) &&
          !(opts.keyUpdate?.key === null && opts.keyUpdate.providerId === id)
        );
        const stored: Kept = {
          ...next,
          ...(remainingIds.length ? { providerKeyIds: remainingIds } : { providerKeyIds: undefined }),
        };
        await this.#store(stored);
        this.#kept = stored;
      }
      if (opts.choiceSync) this.#given = undefined;
    });
  }

  /**
   * The key kept for the model at `url`: while the vault is open, and for the address it is kept with and no other.
   * With no choice kept, the key the computer was told (given for this start, or in the vault from a start before)
   * is the key of the address it was told.
   */
  modelKey(url: string): string | undefined {
    const c = this.choice, m = this.#held?.model;
    if (c) return "url" in c && c.key === true && c.url === url && m?.url === url ? m.key : undefined;
    if (url !== this.#installed) return undefined;
    return this.#given ?? (m && m.url === undefined ? m.key : undefined);
  }

  /** The model's key the vault itself holds, while it is open: the one of the choice in effect, or of the address the computer was told. */
  model(): string | undefined {
    const c = this.choice, m = this.#held?.model;
    if (!m) return undefined;
    return c
      ? ("url" in c && c.key === true && m.url === c.url ? m.key : undefined)
      : m.url === undefined
      ? m.key
      : undefined;
  }

  /** Replaces the choice and key together under the same lock as every secret save, rotation and unlock (§18). */
  setModel(choice: Choice, key?: string): Promise<void> {
    if (!isChoice(choice) || takesKey(choice) !== (key !== undefined)) {
      return Promise.reject(new Error("The model choice and its key do not agree."));
    }
    if (key !== undefined && !MODEL_KEY.test(key)) {
      return Promise.reject(new Error("That is not a model's key: one line of printable characters, at most 4,096."));
    }
    return this.#locked(async () => {
      await this.#rotateIfNeeded();
      // Keep persisted Model Studio's active orchestrator synced with legacy setModel changes.
      let syncedStudio = this.#kept.studio;
      let syncedProviderKey: { id: string; entry?: KeptProviderKey } | undefined;
      if (syncedStudio) {
        const providers = syncedStudio.providers.map((p) => ({ ...p }));
        let providerId: string;
        let model: string;
        if ("trial" in choice) {
          providerId = TRIAL_PROVIDER_ID;
          model = TRIAL_PROVIDER_ID;
        } else {
          const match = providers.find((p) => p.url === choice.url && p.as === choice.as);
          const modelId = choice.name || "default";
          if (match) {
            providerId = match.id;
            const models = match.models ? [...match.models] : [];
            if (!models.some((m) => m.id === modelId)) {
              if (models.length >= 64) models.shift();
              models.push({ id: modelId });
            }
            const updated: StoredProvider = {
              id: match.id,
              label: match.label,
              url: choice.url,
              ...(choice.as ? { as: choice.as } : {}),
              ...(choice.key === true ? { key: true as const } : {}),
              ...(choice.secret && choice.key === true ? { secret: choice.secret } : {}),
              ...(models.length ? { models } : {}),
            };
            providers[providers.indexOf(match)] = updated;
          } else {
            let host = "Custom server";
            try {
              host = new URL(choice.url).host.slice(0, 64) || host;
            } catch { /* fallback */ }
            providerId = slugifyProviderId(host, new Set([...providers.map((p) => p.id), TRIAL_PROVIDER_ID]));
            providers.push({
              id: providerId,
              label: host,
              url: choice.url,
              ...(choice.as ? { as: choice.as } : {}),
              ...(choice.key === true ? { key: true as const } : {}),
              ...(choice.secret && choice.key === true ? { secret: choice.secret } : {}),
              models: [{ id: modelId }],
            });
          }
          model = modelId;
          syncedProviderKey = key !== undefined
            ? { id: providerId, entry: { key, url: choice.url, ...(choice.as ? { as: choice.as } : {}) } }
            : { id: providerId };
        }
        const graphs = syncedStudio.graphs.map((g) => ({ ...g }));
        let activeGraphId = syncedStudio.activeGraphId;
        const idx = graphs.findIndex((g) => g.id === activeGraphId);
        if (idx >= 0) {
          graphs[idx] = {
            ...graphs[idx],
            orchestrator: { providerId, model },
            ...(choice.set ? { updatedAt: choice.set.at, updatedBy: choice.set.by } : {}),
          };
        } else {
          activeGraphId = graphs.some((g) => g.id === "default")
            ? slugifyProviderId("solo", new Set(graphs.map((g) => g.id)))
            : "default";
          graphs.push({
            id: activeGraphId,
            name: "Solo",
            orchestrator: { providerId, model },
            subagents: [],
            ...(choice.set ? { updatedAt: choice.set.at, updatedBy: choice.set.by } : {}),
          });
        }
        syncedStudio = {
          n: Math.max(syncedStudio.n, choice.set?.n ?? 0) + 1,
          providers,
          graphs,
          activeGraphId,
        };
        if (!isStoredStudio(syncedStudio)) {
          throw new Error("Invalid synced studio state.");
        }
      }
      const next: Kept = { ...this.#kept, choice, ...(syncedStudio ? { studio: syncedStudio } : {}) };
      if (this.#key && this.#held) {
        if (key !== undefined && !this.#openable()) {
          throw new Error(
            "No device has a copy of the vault's key yet. Pair a device before saving a model with a key.",
          );
        }
        const { model: _, providerKeys: prevPk, ...rest } = this.#held;
        const providerKeys = prevPk ? { ...prevPk } : {};
        if (syncedProviderKey) {
          if (syncedProviderKey.entry) providerKeys[syncedProviderKey.id] = syncedProviderKey.entry;
          else delete providerKeys[syncedProviderKey.id];
        }
        const held: Held = {
          ...rest,
          ...(key !== undefined && "url" in choice ? { model: { key, url: choice.url } } : {}),
          ...(Object.keys(providerKeys).length ? { providerKeys } : {}),
        };
        this.#kept = await this.#sealed(this.#key, next, held);
        this.#held = held;
      } else {
        if (key !== undefined || this.#metadata?.mac !== undefined) throw new Locked();
        // A keyless choice is visible while locked (only when metadata has no DEK MAC). Review clears the old ciphertext once it can be rewritten.
        const remainingIds = syncedProviderKey && !syncedProviderKey.entry && this.#kept.providerKeyIds
          ? this.#kept.providerKeyIds.filter((id) => id !== syncedProviderKey!.id)
          : this.#kept.providerKeyIds;
        const stored: Kept = {
          ...next,
          ...(remainingIds?.length ? { providerKeyIds: remainingIds } : { providerKeyIds: undefined }),
        };
        await this.#store(stored);
        this.#kept = stored;
      }
      this.#given = undefined;
    });
  }

  state(): VaultState {
    return this.#opened ? { open: this.#opened.at, by: this.#opened.by } : { locked: this.#since };
  }

  load(): Promise<Holding> {
    if (!this.#key || !this.#held) return Promise.reject(new Locked());
    return Promise.resolve({ kept: [...this.#held.kept], taken: [...this.#held.taken] });
  }

  save(all: Holding): Promise<void> {
    return this.#locked(async () => {
      if (!this.#key || !this.#held) throw new Locked();
      await this.#rotateIfNeeded();
      if (!this.#openable()) throw new Error("register a device vault secret before saving secrets");
      // (a model's key that was copied from a secret goes with that secret: SPEC §18)
      const c = this.choice,
        gone = !!c && "url" in c && c.secret !== undefined && !all.kept.some((k) => k.name === c.secret);
      const liveSecrets = new Set(all.kept.map((k) => k.name));
      const prevSecrets = new Set(this.#held!.kept.map((k) => k.name));
      const secretListChanged = liveSecrets.size !== prevSecrets.size || [...liveSecrets].some((n) => !prevSecrets.has(n));
      let providerKeys = this.#held!.providerKeys;
      let droppedAnyProviderKey = false;
      if (providerKeys && this.#kept.studio) {
        const filtered: Record<string, KeptProviderKey> = {};
        const secById = new Map(this.#kept.studio.providers.filter((p) => p.secret).map((p) => [p.id, p.secret!]));
        for (const [id, pk] of Object.entries(providerKeys)) {
          const sec = secById.get(id);
          if (!sec || liveSecrets.has(sec)) filtered[id] = pk;
          else droppedAnyProviderKey = true;
        }
        providerKeys = Object.keys(filtered).length ? filtered : undefined;
      }
      const nextMeta: Kept = this.#kept.studio && (droppedAnyProviderKey || secretListChanged)
        ? {
          ...this.#kept,
          studio: { ...this.#kept.studio, n: this.#kept.studio.n + 1 },
          providerKeyIds: providerKeys ? Object.keys(providerKeys).sort() : undefined,
        }
        : {
          ...this.#kept,
          providerKeyIds: providerKeys ? Object.keys(providerKeys).sort() : this.#kept.providerKeyIds,
        };
      const held: Held = {
        ...all,
        ...(this.#held!.model !== undefined && !gone ? { model: this.#held!.model } : {}),
        ...(providerKeys !== undefined ? { providerKeys } : {}),
        ...(this.#held!.journalKey !== undefined ? { journalKey: this.#held!.journalKey } : {}),
      };
      this.#kept = await this.#sealed(this.#key!, nextMeta, held);
      this.#held = held;
    });
  }

  request(device: string, fp: Uint8Array, doorKeyD: Uint8Array): Promise<UnlockRequest | "open"> {
    return this.#locked(async () => {
      const deviceFp = b64(fp);
      const wrap = this.#kept.wraps.find((w) => w.deviceFp === deviceFp);
      if (this.#key && this.#devices.has(deviceFp)) return "open";
      if (!wrap && !this.#key && (this.#kept.wraps.length || this.#kept.rotate)) {
        throw new Error("this device has no vault wrap");
      }
      this.#sweep();
      const held = this.#offers.get(device);
      if (held && held.request.epoch === this.id) return held.request;
      if (held) this.#dropOffer(device);
      if (this.#offers.size >= 64) throw new Error("too many vault offers are open");
      const expires = Date.now() + 60_000, upUntil = clock.up() + 60_000;
      const { offer, private: recipient } = await makeDoorRecipient({
        root: this.#root.party,
        deviceFp: fp,
        doorKeyD,
        purpose: "unlock",
        challenge: random(SIZE.id),
        bootId: this.#bootId,
        expiresMs: expires,
      });
      // An all-zero ciphertext marks a request to register V on a fresh or already-open vault.
      const request = {
        epoch: this.id,
        wrap: wrap ?? { deviceFp, salt: b64(random(SIZE.id)), ct: UNREGISTERED_WRAP },
        offer: encodeDoorOffer(offer),
      };
      const timer = setTimeout(() => this.#dropOffer(device), expires - Date.now());
      Deno.unrefTimer(timer);
      this.#offers.set(device, { request, recipient, expires, upUntil, timer });
      return request;
    });
  }

  /** An offer is good for a minute of the computer's running time, and not past the time of day it was given with. */
  #over(offer: Offer): boolean {
    return offer.expires <= Date.now() || !(clock.up() < offer.upUntil);
  }

  /** Lets go of the offers whose time is up: when a device asks, and at every review (an offer's timer counts the time awake only). */
  #sweep(): void {
    for (const [d, o] of this.#offers) if (this.#over(o)) this.#dropOffer(d);
  }

  #dropOffer(device: string): void {
    const offer = this.#offers.get(device);
    if (!offer) return;
    this.#offers.delete(device);
    clearTimeout(offer.timer);
    offer.recipient.zero();
  }

  unlock(device: string, signer: Public, grant: Grant, doorKeyD: Uint8Array): Promise<boolean> {
    return this.#locked(async () => {
      const offer = this.#offers.get(device);
      if (!offer || offer.request.epoch !== this.id || this.#over(offer)) {
        this.#dropOffer(device);
        throw new Error("vault offer expired");
      }
      const fp = unb64(await fpOf(signer), SIZE.hash), fingerprint = b64(fp);
      const { dek, vaultSecretV } = await openGrant(offer.recipient, signer, grant, doorKeyD)
        .finally(() => this.#dropOffer(device));
      const wasLocked = this.locked;
      try {
        let legacyJournalKey: Uint8Array | undefined;
        if (!this.#key) {
          if (this.#kept.wraps.length) {
            const plain = await openVaultData(this.#root.party.fp, unb64(this.id, SIZE.id), dek, this.#kept.data);
            let value: Record<string, unknown>;
            try {
              value = JSON.parse(unutf8.decode(plain));
            } finally {
              plain.fill(0);
            }
            // M4: verify DEK-derived MAC over vault.json.meta before accepting cleartext choice/studio metadata.
            const metaRow = this.#metadata;
            if (metaRow?.mac !== undefined) {
              const expected = await this.#metaMac(dek, this.id, metaRow.fields);
              if (!same(unb64(metaRow.mac, SIZE.hash), expected)) {
                throw new Error("vault metadata integrity check failed");
              }
            } else if (value.metaSigned === true) {
              throw new Error("vault metadata MAC missing");
            }
            this.#held = {
              ...holding(value),
              model: value.model as Held["model"],
              ...(value.providerKeys && typeof value.providerKeys === "object" ? { providerKeys: value.providerKeys as Held["providerKeys"] } : {}),
              ...(typeof value.journalKey === "string" && ID.test(value.journalKey) ? { journalKey: value.journalKey } : {}),
              ...(value.metaSigned === true ? { metaSigned: true as const } : {}),
            };
            if (this.#held.journalKey) legacyJournalKey = unb64(this.#held.journalKey, SIZE.secret);
            this.#key = dek.slice();
          } else {
            if (this.#kept.rotate) throw new Error("no surviving device can unlock the vault");
            await this.#fresh({ kept: [], taken: [] }, this.choice);
          }
          this.#opened = { at: Math.max(0, clock.now()), by: device };
        } else if (this.#held?.journalKey && ID.test(this.#held.journalKey)) {
          legacyJournalKey = unb64(this.#held.journalKey, SIZE.secret);
        }
        this.#devices.get(fingerprint)?.fill(0);
        this.#devices.set(fingerprint, vaultSecretV.slice());
        try {
          await this.#keyring.unlockWithDevice(fp, vaultSecretV, legacyJournalKey);
        } finally {
          legacyJournalKey?.fill(0);
        }
        // F2 + S1 + M4: whenever legacy journalKey is retired (migrated or forgotten while locked), scrub it from
        // vault.json, and upgrade pre-MAC legacy vaults to `metaSigned: true` on first unlock.
        const scrubLegacy = this.#held?.journalKey !== undefined && this.#keyring.legacyRetired;
        if (this.#key && this.#held && (scrubLegacy || !this.#held.metaSigned)) {
          const { journalKey: _legacy, ...rest } = this.#held;
          const upgraded: Held = { ...(scrubLegacy ? rest : this.#held), metaSigned: true };
          try {
            this.#kept = await this.#sealed(this.#key, this.#kept, upgraded);
            this.#held = upgraded;
          } catch {
            // Keep unlock succeeding on transient disk failure (e.g. ENOSPC); next review() retries sealing.
          }
        }
        // Open from here, by that device, whatever the writing comes to: its copy made anew under the V it brought, and a
        // new key if one is owed, are written now if they can be, and otherwise at the next review that can (§6.9).
        await this.#copies(fingerprint).then(() => this.#rotateIfNeeded()).catch(() => {});
        return wasLocked;
      } finally {
        dek.fill(0);
        vaultSecretV.fill(0);
      }
    });
  }

  review(devices: Map<string, Public>): Promise<void> {
    return this.#locked(async () => {
      const live = new Set(await Promise.all([...devices.values()].map(fpOf)));
      const wraps = this.#kept.wraps.filter((w) => live.has(w.deviceFp));
      for (const [fp, secret] of this.#devices) {
        if (!live.has(fp)) {
          secret.fill(0);
          this.#devices.delete(fp);
        }
      }
      for (const device of this.#offers.keys()) if (!devices.has(device)) this.#dropOffer(device);
      this.#sweep();
      await this.#keyring.review(live).catch(() => {});
      if (wraps.length !== this.#kept.wraps.length) {
        if (wraps.length === 0) {
          const msg = "the last device with a vault wrap was removed; pair a device before restarting or stored secrets will be inaccessible";
          this.notes.push(msg);
          console.error(`door: ${msg}`);
        }
        const next = { ...this.#kept, wraps, rotate: true as const };
        if (this.#key && this.#held && this.#devices.size) {
          await this.#rotateIfNeeded(next);
        } else if (this.#key && this.#held) {
          this.#kept = await this.#sealed(this.#key, next, this.#held);
        } else {
          await this.#store(next, { preserveMac: true });
          this.#kept = next;
        }
      } else if (this.#devices.size) {
        await this.#copies();
        await this.#rotateIfNeeded();
      }
      if (!this.#key || !this.#held || this.#kept.rotate) return;
      let held = this.#held;
      if (this.choice && !takesKey(this.choice) && held.model) {
        held = {
          kept: held.kept,
          taken: held.taken,
          ...(held.providerKeys ? { providerKeys: held.providerKeys } : {}),
          ...(held.journalKey ? { journalKey: held.journalKey } : {}),
          ...(held.metaSigned ? { metaSigned: true as const } : {}),
        };
      }
      if (!this.choice && this.#given && held.model?.key !== this.#given) {
        held = { ...held, model: { key: this.#given } };
      }
      if (held.journalKey !== undefined && this.#keyring.legacyRetired) {
        const { journalKey: _legacy, ...rest } = held;
        held = { ...rest, metaSigned: true };
      } else if (!held.metaSigned) {
        held = { ...held, metaSigned: true };
      }
      if (held !== this.#held) {
        this.#kept = await this.#sealed(this.#key, this.#kept, held);
        this.#held = held;
      }
      if (this.#openable() && this.#legacy) {
        await Deno.remove(this.#legacy).catch((e) => {
          if (!(e instanceof Deno.errors.NotFound)) throw e;
        });
        await lasting(this.#dir);
        this.#legacy = undefined;
      }
      if (this.#openable() && this.#given && this.#held.model?.key === this.#given && !this.#told) {
        this.#told = true;
        await Promise.resolve(this.#cleared?.()).catch(() => {});
      }
    });
  }

  /**
   * The copies the file owes the vault in memory, written: one for each device whose V the door holds and that has
   * none in the file (its writing failed before), and `anew`'s, made again under the V it brought.
   */
  async #copies(anew?: string): Promise<void> {
    const owed = [...this.#devices].filter(([fp]) => fp === anew || !this.#kept.wraps.some((w) => w.deviceFp === fp));
    if (!this.#key || !owed.length) return;
    const { choice, model, rotate, studio, providerKeyIds, ...record } = this.#kept;
    let next: VaultRecord = record;
    for (const [fp, v] of owed) next = await addOrReplaceWrap(next, this.#root.party.fp, this.#key, unb64(fp, SIZE.hash), v);
    const kept = { ...next, choice, model, rotate, ...(studio ? { studio } : {}), ...(providerKeyIds ? { providerKeyIds } : {}) };
    await this.#store(kept);
    this.#kept = kept;
  }

  async #rotateIfNeeded(kept = this.#kept): Promise<void> {
    if (!kept.rotate || !this.#key || !this.#held) return;
    const old = this.#key;
    if (!this.#devices.size) {
      throw new Error("vault rotation needs a surviving device to register its vault secret");
    }
    const plain = this.#plain({ ...this.#held, metaSigned: true });
    try {
      const { record, dek } = await rotateVault(this.#root.party.fp, plain, this.#devices);
      const next = {
        ...record,
        choice: this.choice,
        model: this.#kept.model,
        ...(this.#kept.studio ? { studio: this.#kept.studio } : {}),
        ...(this.#kept.providerKeyIds ? { providerKeyIds: this.#kept.providerKeyIds } : {}),
      };
      try {
        await this.#store(next, { dek });
      } catch (e) {
        dek.fill(0);
        throw e;
      }
      this.#kept = next;
      this.#held = { ...this.#held, metaSigned: true };
      this.#key = dek;
      old.fill(0);
      for (const device of this.#offers.keys()) this.#dropOffer(device);
    } finally {
      plain.fill(0);
    }
  }

  forget(sig: string): Promise<void> {
    return this.#locked(async () => {
      if (!await verify(this.#root.pub, "vault", forgetText(this.#boxId, this.id), sig)) {
        throw new Error("invalid vault reset signature");
      }
      const old = this.#key;
      await this.#fresh({ kept: [], taken: [] }, this.choice);
      old?.fill(0);
      for (const v of this.#devices.values()) v.fill(0);
      this.#devices.clear();
      for (const device of this.#offers.keys()) this.#dropOffer(device);
    });
  }

  /** Whether at least one paired device holds a vault wrap (secrets & journal keys can survive a restart). */
  get openable(): boolean {
    return this.#openable();
  }

  /** Active journal keyring epoch ID (empty string if encrypted journals have not been initialized). */
  get journalEpoch(): string {
    return this.#keyring.activeEpoch;
  }

  /** Whether encrypted `chat.log` enforcement has been latched in `door/journal.json`. */
  get chatEncrypted(): boolean {
    return this.#keyring.chatEncrypted;
  }

  /** Latches encrypted `chat.log` enforcement once `chat.log` is confirmed encrypted on disk. */
  markChatEncrypted(): Promise<void> {
    return this.#locked(() => this.#keyring.markChatEncrypted());
  }

  /** Returns a copy of the 32-byte encrypted-journal key while unlocked; undefined while locked or unset. */
  journalKey(): Uint8Array | undefined {
    if (!this.#key) return undefined;
    return this.#keyring.activeKey();
  }

  /**
   * Returns the 32-byte encrypted-journal key from the decoupled `door/journal.json` keyring,
   * creating an initial epoch on first use. Rejects with `Locked` while locked and requires at least
   * one registered device wrap so the key cannot be lost on restart before a device pairs.
   */
  ensureJournalKey(): Promise<Uint8Array> {
    return this.#locked(async () => {
      if (!this.#key || !this.#held) throw new Locked();
      await this.#rotateIfNeeded();
      if (!this.#openable()) throw new Error("register a device vault secret before enabling encrypted journals");
      return await this.#keyring.ensureActiveKey();
    });
  }

  /**
   * Derives the 64-byte per-file key for a journal header `(fileSalt, version)` inside Door
   * so master `K_j` never needs to cross IPC to the daemon.
   */
  journalFileKey(fileSalt: Uint8Array, version: 6 | 7 = 7): Promise<Uint8Array | undefined> {
    return this.#locked(async () => {
      if (!this.#key || !this.#held) throw new Locked();
      await this.#rotateIfNeeded();
      if (!this.#openable()) return undefined;
      if (!this.#keyring.hasEpochs) {
        const created = await this.#keyring.ensureActiveKey();
        created.fill(0);
      }
      return await this.#keyring.deriveFileKey(fileSalt, version);
    });
  }

  /** Explicitly resets encrypted chat history epochs (`io unlock --forget-history`), separate from `vault.forget()`. */
  forgetHistory(sig: string): Promise<void> {
    return this.#locked(async () => {
      await this.#keyring.forgetHistory(sig);
      if (this.#key && this.#held?.journalKey !== undefined) {
        const { journalKey: _, ...cleaned } = this.#held;
        this.#kept = await this.#sealed(this.#key, this.#kept, cleaned);
        this.#held = cleaned;
      }
    });
  }

  /**
   * Zeroes the vault DEK, device secrets, pending offers, decrypted holdings, and journal keyring keys
   * from RAM, returning the vault to the locked state (zero-on-lock hygiene).
   */
  lock(): Promise<void> {
    return this.#locked(async () => {
      this.#key?.fill(0);
      this.#key = undefined;
      for (const v of this.#devices.values()) v.fill(0);
      this.#devices.clear();
      for (const device of this.#offers.keys()) this.#dropOffer(device);
      this.#held = undefined;
      this.#opened = undefined;
      this.#since = Math.max(0, clock.now());
      await this.#keyring.lock();
    });
  }

  get id(): string {
    return this.#kept.epoch;
  }

  #openable(): boolean {
    return this.#kept.wraps.length > 0;
  }

  async #fresh(holding: Holding, choice?: Choice): Promise<void> {
    const key = random(SIZE.secret);
    const held: Held = { ...holding, ...(this.#given ? { model: { key: this.#given } } : {}) };
    // Preserve Studio provider & graph structure across vault reset; monotonic n forces clients to reload and see missing keys.
    const carriedStudio = this.#kept?.studio ? { ...this.#kept.studio, n: this.#kept.studio.n + 1 } : undefined;
    const next: Kept = {
      v: VAULT,
      box: this.#root.fp,
      epoch: b64(random(SIZE.id)),
      wraps: [],
      data: { salt: "", ct: "" },
      choice,
      ...(carriedStudio ? { studio: carriedStudio } : {}),
    };
    try {
      this.#kept = await this.#sealed(key, next, held);
    } catch (e) {
      key.fill(0);
      throw e;
    }
    this.#key = key;
    this.#held = held;
    this.#opened = { at: Math.max(0, clock.now()) };
  }

  #plain(held: Held): Uint8Array {
    return utf8.encode(JSON.stringify({ v: 1, ...held }));
  }

  async #sealed(key: Uint8Array, kept: Kept, held: Held): Promise<Kept> {
    const signedHeld: Held = { ...held, metaSigned: true };
    const plain = this.#plain(signedHeld);
    try {
      const data = await sealVaultData(this.#root.party.fp, unb64(kept.epoch, SIZE.id), key, plain);
      const keyIds = signedHeld.providerKeys ? Object.keys(signedHeld.providerKeys).sort() : [];
      const next: Kept = {
        ...kept,
        data,
        model: signedHeld.model ? true as const : undefined,
        providerKeyIds: keyIds.length ? keyIds : undefined,
      };
      await this.#store(next, { dek: key });
      return next;
    } finally {
      plain.fill(0);
    }
  }

  async #metaMac(dek: Uint8Array, epoch: string, fields: Metadata): Promise<Uint8Array> {
    const epochBytes = unb64(epoch, SIZE.id);
    const macKey = await kdf2(dek, epochBytes, "io/5 vault meta mac", SIZE.hash);
    try {
      // `rotate` is excluded because `review()` may set `rotate: true` while locked without DEK.
      const covered = {
        ...(fields.choice !== undefined ? { choice: fields.choice } : {}),
        ...(fields.model !== undefined ? { model: fields.model } : {}),
        ...(fields.studio !== undefined ? { studio: fields.studio } : {}),
        ...(fields.providerKeyIds !== undefined ? { providerKeyIds: fields.providerKeyIds } : {}),
      };
      return await mac2(macKey, encodeTuple("vault-meta", this.#root.party.fp, epochBytes, utf8.encode(JSON.stringify(covered))));
    } finally {
      macKey.fill(0);
    }
  }

  async #store(kept: Kept, opts?: { dek?: Uint8Array; preserveMac?: boolean }): Promise<void> {
    const { choice, model, rotate, studio, providerKeyIds, ...body } = kept;
    const record = validateVaultRecord(body, this.#root.party.fp);
    const fields: Metadata = {
      choice,
      model,
      rotate,
      ...(studio !== undefined ? { studio } : {}),
      ...(providerKeyIds !== undefined ? { providerKeyIds } : {}),
    };
    const macKey = opts?.dek ?? this.#key;
    const mac = macKey
      ? b64(await this.#metaMac(macKey, record.epoch, fields))
      : opts?.preserveMac
      ? this.#metadata?.mac
      : undefined;
    const next: MetadataRow = { record: await recordId(record), fields, ...(mac !== undefined ? { mac } : {}) };
    // Either version of the record can be read after an interrupted update.
    const rows = this.#metadata && this.#metadata.record !== next.record ? [this.#metadata, next] : [next];
    // (under the file's own lock, `vault.json.lock`, as every writing of it and the clearing at a start: §6.9)
    await inTurn(this.#path, async () => {
      await replaceFile(`${this.#path}.meta`, rows);
      await replaceFile(this.#path, record);
    });
    this.#metadata = next;
  }

  #locked<T>(job: () => Promise<T>): Promise<T> {
    const p = this.#turn.then(job);
    this.#turn = p.then(() => {}, () => {});
    return p;
  }
}
