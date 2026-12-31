import { t } from "./i18n.ts";
import { unb64, utf8 } from "../../src/core/bytes.ts";
import { encodeTuple, makeWrapping, SIZE, u64be, unwrap, wrap } from "../../src/core/suite.ts";

const VERSION = 5;
const STORE = "v5";

// What this browser keeps, in IndexedDB: one record for the device (session.ts owns it) and, for each file it showed,
// marks of its lines. Two operations: read, and a change that reads first, inside one transaction. A browser that
// cannot keep these says so: nothing is quietly kept in memory instead. (Tests ask for a memory store by name.)
let memory: Map<string, unknown> | undefined;
let opened: Promise<IDBDatabase> | undefined;

/** For tests without a browser's storage: everything in memory, for the life of the page. Never used otherwise. */
export function useMemory(): void {
  memory = new Map();
}

function db(): Promise<IDBDatabase> {
  return opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error(t("this browser has no storage Io can keep a key in")));
    const req = indexedDB.open("io-app", VERSION);
    let gaveUp = false;
    req.onupgradeneeded = () => {
      for (const prior of [...req.result.objectStoreNames]) req.result.deleteObjectStore(prior);
      req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => {
      if (gaveUp) return req.result.close();
      // storage taken away under the page (site data cleared), or wanted by a later Io in another tab: let go of it,
      // so the next use opens it anew and says what it finds
      req.result.onclose = () => opened = undefined;
      req.result.onversionchange = () => (req.result.close(), opened = undefined);
      resolve(req.result);
    };
    req.onerror = () => reject(new Error(t("this browser could not open Io’s storage ({reason}). A private window can cause this.", { reason: req.error?.message ?? t("blocked") })));
    req.onblocked = () => (gaveUp = true, reject(new Error(t("an older Io is open in another tab: close it, then reload"))));
  }).catch((e) => {
    opened = undefined; // asked again next time: a tab that was blocked a moment ago may not be now
    throw e;
  });
}

export async function get<T>(key: string): Promise<T | undefined> {
  if (memory) return memory.get(key) as T | undefined;
  const d = await db();
  return await new Promise<T | undefined>((resolve, reject) => {
    const tx = d.transaction(STORE, "readonly"), req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error(t("the browser could not read what it kept")));
  });
}

/**
 * A change that reads first: `next` is given what is kept and returns what to keep (null: nothing; undefined: as it
 * is), inside one transaction, so that two tabs never write over each other. What `next` throws undoes the change and
 * is thrown here. Resolves with what is kept once the browser says it is stored.
 */
export async function update<T>(key: string, next: (was: T | undefined) => T | null | undefined): Promise<T | undefined> {
  if (memory) {
    const was = memory.get(key) as T | undefined, v = next(was);
    if (v === null) memory.delete(key);
    else if (v !== undefined) memory.set(key, v);
    return v === null ? undefined : v ?? was;
  }
  const d = await db();
  return await new Promise<T | undefined>((resolve, reject) => {
    const tx = d.transaction(STORE, "readwrite"), s = tx.objectStore(STORE), req = s.get(key);
    let kept: T | undefined, thrown: unknown;
    req.onsuccess = () => {
      try {
        const was = req.result as T | undefined, v = next(was);
        if (v === null) s.delete(key);
        else if (v !== undefined) s.put(v, key);
        kept = v === null ? undefined : v ?? was;
      } catch (e) {
        thrown = e;
        tx.abort();
      }
    };
    tx.oncomplete = () => resolve(kept);
    tx.onerror = tx.onabort = () => reject(thrown ?? tx.error ?? new Error(t("the browser did not keep that")));
  });
}

/** Everything kept under keys that begin with `prefix`: gone. */
export async function forget(prefix: string): Promise<void> {
  if (memory) return void [...memory.keys()].filter((k) => k.startsWith(prefix)).forEach((k) => memory!.delete(k));
  const d = await db();
  await new Promise<void>((resolve, reject) => {
    const tx = d.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(IDBKeyRange.bound(prefix, `${prefix}￿`));
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error(t("the browser did not forget that")));
  });
}

/** Asks the browser not to throw this site's storage away when it tidies up. False: it would not promise. */
export async function persist(): Promise<boolean> {
  try {
    return await navigator.storage?.persist?.() ?? false;
  } catch {
    return false;
  }
}

/** Small preferences that only shape this screen (the backdrop): localStorage, and fine if it is missing. */
export const pref = {
  get(k: string): string | null {
    try {
      return localStorage.getItem(`io-app.${k}`);
    } catch {
      return null;
    }
  },
  set(k: string, v: string): void {
    try {
      localStorage.setItem(`io-app.${k}`, v);
    } catch { /* private window */ }
  },
  del(k: string): void {
    try {
      localStorage.removeItem(`io-app.${k}`);
    } catch { /* private window */ }
  },
};

/** Concurrent callers converge on the first key committed in this browser's store. */
export async function wrapping(): Promise<CryptoKey> {
  const key = await get<CryptoKey>("wrapping");
  if (key) return key;
  const created = await makeWrapping();
  return (await update<CryptoKey>("wrapping", (was) => was ? undefined : created))!;
}

type Purpose = "channel" | "door" | "vault" | "let-token" | "handoff" | "recovery-code" | "pins";

function recordAad(purpose: Purpose, deviceId: string, boxId?: string): Uint8Array {
  const device = unb64(deviceId, SIZE.id);
  const owner = boxId ? encodeTuple("device-box", device, unb64(boxId, SIZE.id)) : device;
  return encodeTuple("idb-record", u64be(VERSION), utf8.encode(purpose), owner);
}

export async function protect(purpose: Purpose, owner: string, bytes: Uint8Array, boxId?: string): Promise<Uint8Array> {
  return await wrap(await wrapping(), bytes, recordAad(purpose, owner, boxId));
}

export async function reveal(purpose: Purpose, owner: string, bytes: Uint8Array, boxId?: string): Promise<Uint8Array> {
  return await unwrap(await wrapping(), bytes, recordAad(purpose, owner, boxId));
}
