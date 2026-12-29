// The secrets the door keeps for the person's own agent (SPEC §6.8): a token, a password, the code of a login. The
// person typed each on one of their devices, which sealed it for a key the door made for that one request and holds
// in its memory only; the door opens it, keeps it outside the sandbox, and gives it to nothing but what its card
// said it was for: the gateway, for one that is bound to a host (it is added to requests for that host there, and
// never enters a sandbox); or a command the agent runs in the sandbox with it in its environment. What the door
// keeps it says itself, signed: never a value.
//
// Where the values rest is behind `SecretStore`: two calls, the whole of it each time. The door's store is the vault
// (src/exec/vault.ts, SPEC §6.9): encrypted under a key no disk holds, and locked after each start until one of the
// person's devices opens it; while it is locked the keeper holds nothing it could give. `FileSecrets` is the file the
// door kept them in before there was a vault (the vault is made from it once, and it goes).
import { b64, concat, utf8 } from "../core/bytes.ts";
import { HASH, ID, type Identity, type Public, SIG } from "../core/keys.ts";
import { type Chat, NONCE, type Roster, SECRET_NAME } from "../core/log.ts";
import { isSealed, keptRecord, type KeptSecret, listText, type ModelSaid, SEAL, type SealKey, signList, unfit, type VaultState } from "../core/seal.ts";
import { ENV_OWN } from "../inside/env.ts";
import { type Grant, isGrant, type UnlockRequest } from "../core/vault.ts";
import type { Authority } from "./authority.ts";
import { clock } from "./door.ts";
import type { Started } from "../door/sandbox.ts";

/**
 * The bounds: how many secrets the door keeps; how many a command is given; how much of what such a command prints is
 * kept, and how much more is read to look for a value in; how long it runs unless it says so, and at most (seconds);
 * how many of them run at once; and how many requests a secret was taken for it remembers beside those of the values
 * it keeps.
 */
export const SECRETS = { most: SEAL.kept, names: 16, output: 64 << 10, look: 24 << 10, timeout: 120, longest: 840, atOnce: 4, taken: 1024 };

/** A secret as the door holds it: what its list says of it, and the value. */
export interface Held extends KeptSecret {
  value: string;
}

/** Everything the door keeps: the secrets, and the requests a secret was taken for (a sealed secret is good once). */
export interface Holding {
  kept: Held[];
  taken: string[];
}

/** Where the secrets rest. `save` returns when what it was given is what a power cut would leave. */
export interface SecretStore {
  load(): Promise<Holding>;
  save(all: Holding): Promise<void>;
}

/** The secrets are locked: the door was started again, and none of the person's devices has opened them since (§6.9). */
export class Locked extends Error {
  constructor() {
    super("The secrets are locked: your computer started again, and none of your devices has been back since. One of them opens them when it connects.");
  }
}

/** A store that is locked after each start until one of the person's devices opens it: the vault (src/exec/vault.ts). */
export interface Lockable extends SecretStore {
  readonly locked: boolean;
  readonly openable?: boolean;
  readonly id: string;
  readonly journalEpoch?: string;
  readonly chatEncrypted?: boolean;
  state(): VaultState;
  request(device: string, fp: Uint8Array, doorKeyD: Uint8Array): Promise<UnlockRequest | "open">;
  unlock(device: string, signer: Public, g: Grant, doorKeyD: Uint8Array): Promise<boolean>;
  review(devices: Map<string, Public>): Promise<void>;
  forget(sig: string): Promise<void>;
  model(): string | undefined;
  journalKey?(): Uint8Array | undefined;
  ensureJournalKey?(): Promise<Uint8Array>;
  journalFileKey?(fileSalt: Uint8Array, version?: 6 | 7): Promise<Uint8Array | undefined>;
  markChatEncrypted?(): Promise<void>;
  forgetHistory?(sig: string): Promise<void>;
  lock?(): Promise<void>;
}
const lockable = (s: SecretStore): s is Lockable => typeof (s as Lockable).request === "function";
/** The devices that are in, by their ids, as the device list names their keys. */
const devicesOf = (r: Roster) => new Map([...r.devices].map(([id, d]) => [id, d.key]));

/**
 * Makes a folder's own record of its files durable. A file system that keeps no such record has done what it can;
 * any other failure is one, and is said (src/main.ts `durable` tells the two apart the same way).
 */
export async function lasting(dir: string): Promise<void> {
  const d = await Deno.open(dir, { read: true });
  try {
    await d.sync();
  } catch (e) {
    if (!(e instanceof Deno.errors.NotSupported || ["EINVAL", "ENOTSUP", "EROFS"].includes((e as { code?: string }).code ?? ""))) throw e;
  } finally {
    d.close();
  }
}

/** What is stored, taken only in the form the door writes it: anything else is not read as "nothing is kept". */
export function holding(v: unknown): Holding {
  const x = v as { v?: unknown; kept?: unknown; taken?: unknown };
  if (x?.v !== 1 || !Array.isArray(x.kept) || !Array.isArray(x.taken)) throw new Error("another Io wrote it");
  const kept = x.kept as Held[], taken = x.taken as string[];
  if (kept.length > SEAL.kept || taken.length > SEAL.kept + SECRETS.taken || !taken.every((r) => typeof r === "string" && HASH.test(r))) throw new Error("it is not what the door writes");
  for (const k of kept) {
    const { value, ...said } = k ?? {} as Held;
    if (typeof value !== "string" || unfit(value, !!said.host) || !keptRecord(said, true)) throw new Error("a secret in it is not one the door keeps");
  }
  if (new Set(kept.map((k) => k.name)).size !== kept.length) throw new Error("it names a secret twice");
  return { kept, taken };
}

/**
 * One file of the person's alone, replaced whole each time: a new one is written beside it under a name of its own
 * (`secrets.json.new.` and eight characters), made durable, and put in its place. Writing and clearing up take the
 * store's own lock (`secrets.json.lock`), so that what one start leaves behind is not taken for another's.
 */
export class FileSecrets implements SecretStore {
  #path: string;
  #dir: string;
  #name: string;

  constructor(path: string) {
    this.#path = path;
    this.#dir = path.slice(0, path.lastIndexOf("/")) || ".";
    this.#name = path.slice(path.lastIndexOf("/") + 1);
  }

  async #locked<T>(job: () => Promise<T>): Promise<T> {
    const lock = await Deno.open(`${this.#path}.lock`, { read: true, write: true, create: true, mode: 0o600 });
    try {
      await lock.lock(true);
      return await job();
    } finally {
      lock.close();
    }
  }

  load(): Promise<Holding> {
    return this.#locked(async () => {
      // A save that was cut off (the door killed, the power gone) before its new file took the old one's place left
      // that file, with every value of the time in it: it is nobody's, and goes now, before anything is kept anew.
      const staged = new RegExp(`^${this.#name.replace(/[.]/g, "\\.")}\\.new\\.[0-9a-f]{8}$`);
      let cleared = false;
      try {
        for await (const e of Deno.readDir(this.#dir)) if (e.isFile && staged.test(e.name)) (await Deno.remove(`${this.#dir}/${e.name}`), cleared = true);
        if (cleared) await lasting(this.#dir);
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) throw new Error(`the secrets this computer keeps cannot be read (${(e as Error).message})`);
      }
      let text: string;
      try {
        text = await Deno.readTextFile(this.#path);
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) return { kept: [], taken: [] };
        throw new Error(`the secrets this computer keeps cannot be read (${(e as Error).message})`);
      }
      try {
        return holding(JSON.parse(text));
      } catch (e) {
        // (never read as "nothing is kept": a file that is there and cannot be read is not written over)
        throw new Error(`the secrets this computer keeps cannot be read (${(e as Error).message})`);
      }
    });
  }

  save(all: Holding): Promise<void> {
    return this.#locked(async () => {
      const fresh = `${this.#path}.new.${crypto.randomUUID().slice(0, 8)}`;
      try {
        const f = await Deno.open(fresh, { write: true, createNew: true, mode: 0o600 });
        try {
          const bytes = utf8.encode(JSON.stringify({ v: 1, ...all }));
          for (let at = 0; at < bytes.length;) at += await f.write(bytes.subarray(at));
          await f.sync();
        } finally {
          f.close();
        }
        await Deno.rename(fresh, this.#path);
        await lasting(this.#dir);
      } catch (e) {
        await Deno.remove(fresh).catch(() => {});
        throw new Error(`this computer could not keep its secrets (${(e as Error).message})`);
      }
    });
  }
}

/** A secret that is bound to a host, as the gateway is told it. */
export interface Bound {
  name: string;
  host: string;
  prefix: string; // "/": the whole host
  auth: "bearer" | "basic" | "header";
  user?: string;
  header?: string;
  cap: string; // the word in its address (§12)
  value: string;
}

/** What the door's keeper needs of the door: to read on, and the two logs as the door has verified them. */
export type Reading = () => Promise<{ roster: Roster; chat: Chat }>;

/** The word in a bound secret's address: 128 bits at random, in the one spelling of 16 bytes (22 characters). */
const word = () => b64(crypto.getRandomValues(new Uint8Array(16)));

export class Keeper {
  #key: Identity;
  #boxId: string;
  #store: SecretStore;
  #reading: Reading;
  #kept = new Map<string, Held>(); // by name
  #taken = new Set<string>(); // (in the order they were taken)
  // The key made for each request for a secret that may still be answered, and for each seal of the model's key.
  #turn: Promise<unknown> = Promise.resolve();
  #watchers = new Set<(bound: Bound[]) => unknown>();
  // (what is bound now is had by the gateway: settled when it has said so, or has been stopped)
  #told: Promise<unknown> = Promise.resolve();
  #authority?: Authority;
  #model?: () => ModelSaid | undefined; // what the box's model is, for the list (§18): its deployment's trial, the person's own, or none
  #openers = new Set<() => unknown>();
  #open = false; // it holds what its store holds: from its start, or from when the vault opened (#reopen); locked until then

  private constructor(o: { key: Identity; boxId: string; store: SecretStore; reading: Reading; authority?: Authority; model?: () => ModelSaid | undefined }, held: Holding) {
    this.#key = o.key;
    this.#boxId = o.boxId;
    this.#store = o.store;
    this.#reading = o.reading;
    this.#authority = o.authority;
    this.#model = o.model;
    for (const k of held.kept) this.#kept.set(k.name, k);
    for (const r of held.taken) this.#taken.add(r);
  }

  /**
   * `key`: the computer's own key. `reading`: the door's (it reads on, and hands over what it has verified). A store
   * that is locked (the vault, after a start) is opened later, by one of the person's devices (`unlock`).
   */
  static async open(o: { key: Identity; boxId: string; store: SecretStore; reading: Reading; authority?: Authority; model?: () => ModelSaid | undefined }): Promise<Keeper> {
    const locked = lockable(o.store) && o.store.locked;
    const k = new Keeper(o, locked ? { kept: [], taken: [] } : await o.store.load());
    k.#open = !locked;
    if (!locked) await k.#capped();
    return k;
  }

  /** (a bound secret kept before its address held a word is given one now) */
  async #capped(): Promise<void> {
    if ([...this.#kept.values()].some((s) => s.host && !s.cap)) await this.#commit((kept) => kept.forEach((s, name) => s.host && !s.cap && kept.set(name, { ...s, cap: word() })));
  }

  /**
   * Whether the secrets are locked (the vault, after a start of the door, until a device opens it): also while the
   * vault is open and the keeper does not hold what it holds yet, so that nothing is kept, or given, from nothing.
   */
  get locked(): boolean {
    return lockable(this.#store) && (this.#store.locked || !this.#open);
  }

  /**
   * A key a device seals the model's key for, in the app's settings (§18): made for that one seal, under a request id
   * of its own, held a quarter of an hour of running time, and signed as every offer of the door's is (domain
   * `door-envelope-key`, §2), for its own purpose (`model-key`, §6.8).
   */
  async modelSealKey(device: string): Promise<SealKey> {
    const request = b64(crypto.getRandomValues(new Uint8Array(64)));
    return await this.#auth().offer((await this.#reading()).roster, device, request, "model-key");
  }

  async openModelKey(device: string, x: unknown): Promise<string> {
    if (!isSealed(x, "model-key")) throw new Error("That is not a sealed model key.");
    return await this.#auth().openSeal((await this.#reading()).roster, device, x, "model-key");
  }

  #auth(): Authority {
    if (!this.#authority) throw new Error("no Door authority");
    return this.#authority;
  }

  /** A kept secret that a statement names as a model's key (SPEC §18): its value, the request it was sealed for, and whether it is bound to a host. */
  forModel(name: string): { value: string; request: string; bound: boolean } | undefined {
    if (this.locked) throw new Locked();
    const k = this.#kept.get(name);
    return k ? { value: k.value, request: k.request, bound: k.host !== undefined } : undefined;
  }

  /** Names of non-host-bound kept secrets when the vault is unlocked; undefined while locked (never returns values). */
  unboundNames(): string[] | undefined {
    if (this.locked) return undefined;
    return [...this.#kept.values()].filter((k) => k.host === undefined).map((k) => k.name).sort();
  }

  /** `fn` is told when what the vault holds has changed in a way the model may depend on: a secret was let go of, the vault was given up. */
  changed(fn: () => unknown): void {
    this.#changes.add(fn);
  }
  #changes = new Set<() => unknown>();
  #tellChanged(): void {
    for (const fn of this.#changes) void Promise.resolve().then(fn).catch(() => {});
  }

  /** The model's key, while the vault is open and holds one. */
  model(): string | undefined {
    return lockable(this.#store) ? this.#store.model() : undefined;
  }

  /** `fn` is told each time the vault opens (or becomes openable with its first device wrap). Returns an unsubscribe callback. */
  opened(fn: () => unknown): () => void {
    this.#openers.add(fn);
    return () => {
      this.#openers.delete(fn);
    };
  }
  #tellOpened(): void {
    for (const fn of this.#openers) void Promise.resolve().then(fn).catch(() => {});
  }

  /**
   * Returns the 32-byte encrypted-journal key while the vault is unlocked and has at least one device wrap
   * (`openable`), or `undefined` when no device wrap is registered yet; throws `Locked` while locked.
   */
  journalKey(): Promise<Uint8Array | undefined> {
    return this.#serial(async () => {
      if (this.locked) throw new Locked();
      const v = this.#vault();
      if (!v.ensureJournalKey) return undefined;
      if (v.openable === false) return undefined;
      return await v.ensureJournalKey();
    });
  }

  /** Whether encrypted `chat.log` enforcement is latched in Door's keyring (readable even while locked). */
  get journalEncrypted(): boolean {
    try {
      return this.#vault().chatEncrypted === true;
    } catch {
      return false;
    }
  }

  /** Latches encrypted `chat.log` enforcement once `chat.log` is observed encrypted on disk. */
  markChatEncrypted(): Promise<void> {
    return this.#serial(async () => {
      const v = this.#vault();
      await v.markChatEncrypted?.();
    });
  }

  /**
   * Derives a 64-byte per-file key inside Door for `(fileSalt, version)` so master `K_j` never leaves Door.
   * Throws `Locked` while locked, or returns `undefined` when no device wrap exists yet.
   */
  journalFileKey(fileSalt: Uint8Array, version: 6 | 7 = 7): Promise<Uint8Array | undefined> {
    return this.#serial(async () => {
      if (this.locked) throw new Locked();
      const v = this.#vault();
      if (!v.journalFileKey) return undefined;
      if (v.openable === false) return undefined;
      return await v.journalFileKey(fileSalt, version);
    });
  }

  /** Explicitly resets encrypted chat history epochs (`io unlock --forget-history`), separate from `forgetVault`. */
  forgetHistory(epoch: unknown, sig: unknown): Promise<void> {
    if (
      (epoch !== "" && (typeof epoch !== "string" || !ID.test(epoch))) ||
      typeof sig !== "string" || !SIG.test(sig)
    ) {
      return Promise.reject(new Error("not the computer's word to reset chat history"));
    }
    return this.#serial(async () => {
      const v = this.#vault();
      if (!v.forgetHistory) throw new Error("this door keeps no encrypted journal keyring");
      if (epoch !== (v.journalEpoch ?? "")) {
        throw new Error("That is not this computer's active journal epoch.");
      }
      await v.forgetHistory(sig);
    });
  }

  /** Zeroes in-memory secrets, bound-secret routes, and the underlying vault DEK (zero-on-lock). */
  lock(): Promise<void> {
    return this.#serial(async () => {
      const hadBound = this.bound().length > 0;
      this.#kept.clear();
      this.#taken.clear();
      this.#open = false;
      if (lockable(this.#store) && this.#store.lock) await this.#store.lock();
      if (hadBound) this.#told = Promise.all([...this.#watchers].map((fn) => Promise.resolve().then(() => fn([])).catch(() => {})));
      this.#tellChanged();
    });
  }

  vaultKey(device: unknown): Promise<UnlockRequest | "open"> {
    if (typeof device !== "string" || !ID.test(device)) return Promise.reject(new Error("not a device"));
    return this.#serial(async () => {
      const { roster } = await this.#reading();
      const { fp, door } = await this.#auth().credential(roster, device);
      try {
        await this.#vault().review(devicesOf(roster));
        return await this.#vault().request(device, fp, door);
      } finally {
        door.fill(0);
      }
    });
  }

  unlock(device: unknown, g: unknown): Promise<boolean> {
    if (typeof device !== "string" || !ID.test(device) || !isGrant(g)) return Promise.reject(new Error("invalid sealed vault key"));
    return this.#serial(async () => {
      const v = this.#vault(), { roster } = await this.#reading();
      const isOpenable = () => v.openable === true;
      const wasOpenable = isOpenable();
      const { member, door } = await this.#auth().credential(roster, device);
      try {
        return await v.unlock(device, member.key, g, door);
      } finally {
        door.fill(0);
        // (what the vault holds is what is kept from the moment it is open, however the opening ended: a keeper that
        // went on with what it held while it was locked would save that, nothing, over all of it)
        if (!v.locked && !this.#open) await this.#reopen(roster);
        else if (!v.locked && this.#open && !wasOpenable && isOpenable()) this.#tellOpened();
      }
    });
  }

  review(): Promise<void> {
    return this.#serial(async () => {
      this.#authority?.sweep();
      if (!lockable(this.#store)) return;
      await this.#store.review(devicesOf((await this.#reading()).roster));
      if (!this.locked) await this.#capped();
    });
  }

  /** Gives the vault up, on the computer's own word (`sig`, over its id): a new, empty one in its place, open. */
  forgetVault(vault: unknown, sig: unknown): Promise<void> {
    if (typeof vault !== "string" || !ID.test(vault) || typeof sig !== "string" || !SIG.test(sig)) return Promise.reject(new Error("not the computer's word to give the vault up"));
    return this.#serial(async () => {
      const v = this.#vault();
      if (vault !== v.id) throw new Error("That is not this computer's vault (it was given up, or a new key made, since).");
      await v.forget(sig);
      await this.#reopen((await this.#reading()).roster);
      this.#tellChanged();
    });
  }

  #vault(): Lockable {
    if (!lockable(this.#store)) throw new Error("this door keeps no vault");
    return this.#store;
  }

  /**
   * The vault is open: what it holds is what is kept from now on, its copies are brought up to date, and those who
   * watch are told. (Told whatever the writing came to: the vault is open all the same, and what could not be written
   * now, a new key that was owed among it, is written at the next review, every half minute.)
   */
  async #reopen(roster: Roster): Promise<void> {
    const v = this.#vault(), held = await v.load(), was = JSON.stringify(this.bound());
    this.#kept = new Map(held.kept.map((k) => [k.name, k]));
    this.#taken = new Set(held.taken);
    this.#open = true;
    try {
      await this.#capped();
      await v.review(devicesOf(roster));
    } catch { /* (the next review says why, in the door's log, until it can) */ }
    const now = this.bound();
    if (JSON.stringify(now) !== was) this.#told = Promise.all([...this.#watchers].map((fn) => Promise.resolve().then(() => fn(now)).catch(() => {})));
    this.#tellOpened();
  }

  /**
   * The key a secret for `request` is sealed for, signed with the computer's own key: made now, or the one already
   * held for it. Only for a secret that is asked for in the chat as the door reads it, and that none was taken for;
   * for one that was, and whose value the door keeps, that it keeps it (`kept`: the device that sealed it), so that
   * a device whose answer was lost hears it, and the daemon writes what the chat lacks.
   */
  sealKey(device: string, request: unknown): Promise<SealKey | { kept: string }> {
    if (typeof request !== "string" || !HASH.test(request)) return Promise.reject(new Error("not a request"));
    return this.#serial(async () => {
      if (this.locked) throw new Locked();
      const { roster, chat } = await this.#reading();
      if (!chat.asks.get(request)?.secret) throw new Error("This computer has no such request for a secret.");
      const held = [...this.#kept.values()].find((k) => k.request === request);
      if (held) return { kept: held.device };
      if (this.#taken.has(request)) throw new Error("A secret was saved for that request before. Ask for it again.");
      return await this.#auth().offer(roster, device, request, "secret");
    });
  }

  /** One thing at a time: nothing is judged against what another is about to change. */
  #serial<T>(job: () => Promise<T>): Promise<T> {
    const p = this.#turn.then(job);
    this.#turn = p.catch(() => {});
    return p;
  }

  /**
   * A change to what is kept: stored first, whole; in effect only then. What is bound, when it changed, is told to
   * whoever tells the gateway, and the next list the door signs waits until the gateway has it (`list`). Of the
   * requests a secret was taken for, those of the values kept now are remembered, and the newest so many beside
   * them (SPEC §6.8 says why that is enough).
   */
  async #commit(change: (kept: Map<string, Held>, taken: Set<string>) => void): Promise<void> {
    const kept = new Map(this.#kept), taken = new Set(this.#taken), was = JSON.stringify(this.bound());
    change(kept, taken);
    const mine = new Set([...kept.values()].map((k) => k.request)), others = [...taken].filter((r) => !mine.has(r));
    for (const r of others.slice(0, Math.max(0, others.length - SECRETS.taken))) taken.delete(r);
    await this.#store.save({ kept: [...kept.values()], taken: [...taken] });
    this.#kept = kept;
    this.#taken = taken;
    const now = this.bound();
    if (JSON.stringify(now) !== was) this.#told = Promise.all([...this.#watchers].map((fn) => Promise.resolve().then(() => fn(now)).catch(() => {})));
  }

  /**
   * Takes a secret that `device` sealed (§6.8), if everything about it holds; answers the device that sealed what is
   * kept for that request. Throws Io's own sentence for whatever does not hold, and keeps nothing then.
   */
  keep(device: unknown, x: unknown): Promise<string> {
    if (typeof device !== "string" || !ID.test(device) || !isSealed(x, "secret")) return Promise.reject(new Error("That is not a sealed secret."));
    return this.#serial(async () => {
      if (this.locked) throw new Locked();
      const { roster, chat } = await this.#reading();
      const by = roster.devices.get(device);
      if (!by || !roster.root) throw new Error("That device is not one of this computer's.");
      // (asked again for a request it has taken: the same answer, and nothing changes)
      const held = [...this.#kept.values()].find((k) => k.request === x.request);
      if (held) return held.device;
      if (this.#taken.has(x.request)) throw new Error("A secret was saved for that request before. Ask for it again.");
      const want = chat.asks.get(x.request)?.secret;
      if (!want) throw new Error("This computer has no such request for a secret.");
      const value = await this.#auth().openSeal(roster, device, x, "secret");
      const why = unfit(value, !!want.host);
      if (why) throw new Error(why);
      if (!want.host && ENV_OWN.has(want.name)) throw new Error(`A secret for a command's environment cannot be called ${want.name}: that name is the environment's own, or steers how a program starts.`);
      if (!this.#kept.has(want.name) && this.#kept.size >= SECRETS.most) throw new Error(`This computer keeps ${SECRETS.most} secrets already. Remove one first.`);
      const { name, host, prefix, auth, user, header } = want;
      await this.#commit((kept, taken) => {
        // (a bound one is used at an address that holds a word of its own: made anew with each value)
        kept.set(name, { name, request: x.request, device, at: Math.max(0, clock.now()), host, prefix, auth, user, header, cap: host ? word() : undefined, value });
        taken.add(x.request);
      });
      return device;
    });
  }

  /**
   * What the door keeps, signed, with the asker's `nonce` in it; never a value. With `forget`, after what is kept
   * under that name was let go of (`forgot`: there was one). Signed only once the gateway has what the list says is
   * bound (or was stopped): a device that is told a secret is gone is not told so while the gateway still adds it.
   */
  list(nonce: unknown, forget?: unknown): Promise<{ ok: { text: string; sig: string }; forgot?: true }> {
    if (typeof nonce !== "string" || !NONCE.test(nonce)) return Promise.reject(new Error("not a question the door answers"));
    if (forget !== undefined && (typeof forget !== "string" || !SECRET_NAME.test(forget))) return Promise.reject(new Error("not a secret's name"));
    return this.#serial(async () => {
      if (forget !== undefined && this.locked) throw new Locked();
      const forgot = typeof forget === "string" && this.#kept.has(forget);
      if (forgot) (await this.#commit((kept) => kept.delete(forget as string)), this.#tellChanged());
      await this.#told;
      const said = [...this.#kept.values()].map(({ value: _, ...k }): KeptSecret => k);
      const vault: VaultState = lockable(this.#store) ? this.#store.state() : { open: 0 };
      const ok = await signList(this.#key, this.#boxId, listText(nonce, Math.max(0, clock.now()), vault, said, this.#model?.()));
      return forgot ? { ok, forgot: true } : { ok };
    });
  }

  /** The values a command is given, under their names: each kept, and not bound (a bound one is the gateway's alone). */
  env(names: unknown): Record<string, string> {
    if (this.locked) throw new Locked();
    if (!Array.isArray(names) || !names.length || names.length > SECRETS.names || new Set(names).size !== names.length) {
      throw new Error(`a command is given one to ${SECRETS.names} secrets, by their names`);
    }
    const out: Record<string, string> = {};
    for (const n of names) {
      const k = typeof n === "string" && SECRET_NAME.test(n) ? this.#kept.get(n) : undefined;
      if (!k) throw new Error(`no secret is kept under the name ${typeof n === "string" && SECRET_NAME.test(n) ? n : "given"}`);
      if (k.host) throw new Error(`${k.name} is bound to ${k.host}: it is added to requests for that host, and is put into no environment`);
      // (refused where it is saved, and again here: a store written before may hold such a name)
      if (ENV_OWN.has(k.name)) throw new Error(`${k.name} is the environment's own name, or steers how a program starts: it is given to no command`);
      out[k.name] = k.value;
    }
    return out;
  }

  /** What is kept that is bound to a host, as the gateway is told it. */
  bound(): Bound[] {
    return [...this.#kept.values()].flatMap((k) =>
      k.host && k.auth && k.cap ? [{ name: k.name, host: k.host, prefix: k.prefix ?? "/", auth: k.auth, user: k.user, header: k.header, cap: k.cap, value: k.value }] : []
    );
  }

  /**
   * `fn` is told what is bound, whenever that has changed; what it gives back settles when the gateway has it (or
   * was stopped), and a list the door signs after the change waits for that.
   */
  watch(fn: (bound: Bound[]) => unknown): void {
    this.#watchers.add(fn);
  }
}

/** How a command that was given secrets ended, and what it printed, with their values masked. */
export interface Ran {
  exit?: number;
  output: string;
  bytes?: number; // how much it printed, when not all of it is kept
  timeout?: true; // its time was up, and it was ended
}

/** What a command with secrets is: the command, where it runs, for how long at most, and where programs are looked for. */
export interface WithSecrets {
  command: string;
  cwd?: string;
  timeout?: number;
  path?: string;
}

/** What is asked for, in the form it has, or why it is not that (Io's sentence, thrown). */
export function commandOf(m: unknown): WithSecrets {
  const x = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
  if (typeof x.command !== "string" || !x.command.trim() || x.command.length > 8192 || x.command.includes("\0")) throw new Error("a command of 1 to 8,192 characters, please");
  if (x.cwd !== undefined && (typeof x.cwd !== "string" || !x.cwd.startsWith("/") || x.cwd.length > 4096 || x.cwd.includes("\0"))) throw new Error("cwd is an absolute path in the workspace");
  if (x.timeout !== undefined && !(Number.isInteger(x.timeout) && (x.timeout as number) >= 1 && (x.timeout as number) <= SECRETS.longest)) throw new Error(`timeout is 1 to ${SECRETS.longest} seconds`);
  if (x.path !== undefined && (typeof x.path !== "string" || !x.path || x.path.length > 4096 || x.path.includes("\0"))) throw new Error("path is where programs are looked for");
  return { command: x.command, cwd: x.cwd as string | undefined, timeout: x.timeout as number | undefined, path: x.path as string | undefined };
}

/**
 * The forms in which a value stands in what a command printed, as text: its exact text; and, for one of eight bytes
 * or more, its base64 in either alphabet: by itself (the whole encoding, with what pads it and without), and as part
 * of something longer that was encoded (the `Basic` header a program prints holds a user's name before it). There the
 * value's bytes can fall three ways among the bytes before them: each gives its own characters, of which those that
 * only the value decides are a form. At most 11 forms.
 */
export function masks(value: string): string[] {
  const out = [value], v = utf8.encode(value);
  if (v.length >= 8) {
    const text = (b: Uint8Array) => btoa(Array.from(b, (c) => String.fromCharCode(c)).join(""));
    const both = (t: string) => [t, t.replaceAll("+", "-").replaceAll("/", "_")];
    const whole = text(v);
    out.push(...both(whole), ...both(whole.replace(/=+$/, "")));
    for (let before = 0; before < 3; before++) {
      const all = new Uint8Array(before + v.length);
      all.set(v, before);
      // (not the characters the bytes before it have a part in, nor the last one if what follows has a part in it)
      out.push(...both(text(all).replace(/=+$/, "").slice([0, 2, 3][before], all.length % 3 ? -1 : undefined)));
    }
  }
  return [...new Set(out)];
}

/** Every place `form` begins in `bytes`, those that overlap too: in one pass (Knuth, Morris and Pratt), whatever the bytes are. */
function places(bytes: Uint8Array, form: Uint8Array, each: (at: number) => void): void {
  const m = form.length, back = new Int32Array(m);
  for (let i = 1, k = 0; i < m; i++) {
    while (k && form[i] !== form[k]) k = back[k - 1];
    if (form[i] === form[k]) k++;
    back[i] = k;
  }
  for (let i = 0, k = 0; i < bytes.length; i++) {
    while (k && bytes[i] !== form[k]) k = back[k - 1];
    if (bytes[i] === form[k]) k++;
    if (k === m) (each(i - m + 1), k = back[k - 1]);
  }
}

/**
 * What a command printed, as it is answered (§6.8), from the bytes that were kept (`total`: how many it printed). Every
 * place where a form of a value it was given stands is found in those bytes as they were printed, all of them, before
 * anything is replaced; places that overlap are one, under the name of the one that begins first (of those that begin
 * there, the longest), and each is replaced once by that name in brackets, so nothing a replacement wrote is looked at
 * again. When not all of it was kept, as many bytes as the longest form less one are left off the end as well: a value
 * that stood across where what was kept ends is not shown in part. The work is bounded whatever was printed: one pass
 * over what was kept for each form (16 values of 11 forms at most, over 88 KiB at most), and two numbers for each byte
 * kept. Then the bytes are read as UTF-8 (a byte-order mark is a character, and is kept; what is not text is U+FFFD)
 * and cut to 65,536 characters, which cuts no value: none is left whole to cut.
 */
export function maskedOutput(kept: Uint8Array, total: number, values: Record<string, string>): { output: string; bytes?: number } {
  const names = Object.keys(values), n = kept.length, reach = new Int32Array(n), who = new Int32Array(n);
  let longest = 0;
  names.forEach((name, i) => {
    for (const text of masks(values[name])) {
      const form = utf8.encode(text);
      longest = Math.max(longest, form.length);
      places(kept, form, (at) => void (at + form.length > reach[at] && (reach[at] = at + form.length, who[at] = i)));
    }
  });
  const cut = total > n, end = cut ? Math.max(0, n - Math.max(0, longest - 1)) : n, parts: Uint8Array[] = [];
  let from = 0;
  for (let i = 0; i < end;) {
    if (!reach[i]) {
      i++;
      continue;
    }
    let stop = reach[i];
    for (let j = i + 1; j < stop; j++) if (reach[j] > stop) stop = reach[j];
    parts.push(kept.subarray(from, i), utf8.encode(`[${names[who[i]]}]`));
    i = from = stop;
  }
  if (from < end) parts.push(kept.subarray(from, end));
  let output = new TextDecoder("utf-8", { ignoreBOM: true }).decode(concat(...parts));
  const long = output.length > SECRETS.output;
  // (and never between the two halves of a character outside the first plane)
  if (long) output = output.slice(0, SECRETS.output - (/[\ud800-\udbff]/.test(output[SECRETS.output - 1]) ? 1 : 0));
  return { output, ...(cut || long ? { bytes: total } : {}) };
}

/**
 * Runs a command with secrets in its environment, through `spawn` (which starts it in the sandbox: nothing here runs
 * on the host), and says how it ended and what it printed, with every value it was given masked by its name. It is
 * ended when its time is up, and when `gone` settles (whoever asked hung up). The values go to `spawn` as the
 * command's environment and in no other way: nothing here puts one on a command line, and the sandbox puts them
 * into the environment only inside itself (src/door/sandbox.ts).
 */
export async function runWith(
  spawn: (argv: string[], env: Record<string, string>) => Started,
  values: Record<string, string>,
  o: WithSecrets,
  gone?: Promise<unknown>,
): Promise<Ran> {
  const child = spawn(["/bin/sh", "-c", 'exec 2>&1; cd -- "$1" && exec /bin/sh -c "$2"', "sh", o.cwd ?? "/work", `exec 2>&1\n${o.command}`], { ...(o.path ? { PATH: o.path } : {}), ...values });
  let late = false;
  const printed = child.stdout.getReader();
  const end = () => {
    try {
      child.kill("SIGKILL"); // (its container goes with it: everything the command started)
    } catch { /* it has ended */ }
    // (and what it printed is read no further: nothing that still holds its output keeps the answer waiting)
    void printed.cancel().catch(() => {});
  };
  const timer = setTimeout(() => (late = true, end()), (o.timeout ?? SECRETS.timeout) * 1000);
  void gone?.then(end, end);
  // (the launcher's own words are nobody's output: read to their end, and let go)
  void (async () => {
    for await (const _ of child.stderr) { /* not kept */ }
  })().catch(() => {});
  // what it prints is read to the end, so that it never waits on a full pipe; kept up to a size
  const most = SECRETS.output + SECRETS.look, parts: Uint8Array[] = [];
  let size = 0, total = 0;
  try {
    for (let r = await printed.read(); !r.done; r = await printed.read()) {
      total += r.value.length;
      if (size < most) (parts.push(r.value.subarray(0, most - size)), size += Math.min(r.value.length, most - size));
    }
  } catch { /* its output ended with it */ }
  const status = await child.status;
  clearTimeout(timer);
  const { output, bytes } = maskedOutput(concat(...parts), total, values);
  return { ...(late ? { timeout: true as const } : { exit: status.code }), output, ...(bytes === undefined ? {} : { bytes }) };
}
