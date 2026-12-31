import { unutf8, utf8 } from "../../src/core/bytes.ts";
import * as store from "./store.ts";

const LIMIT = 256;
const LEGACY_PREFIX = "io-app.pins.v1.";

function decode(bytes: Uint8Array): Set<string> {
  if (!bytes.length || bytes.length > LIMIT * 512) return new Set();
  try {
    const list: unknown = JSON.parse(unutf8.decode(bytes));
    if (
      Array.isArray(list) && list.length <= LIMIT &&
      list.every((id) => typeof id === "string" && id.length > 0 && id.length <= 512)
    ) {
      return new Set(list);
    }
  } catch { /* A damaged record can be replaced with the next pin. */ }
  return new Set();
}

/** Delete any legacy unencrypted localStorage pin hash records left by earlier previews. */
export function scrubLegacyLocalPins(): void {
  try {
    if (typeof localStorage === "undefined") return;
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(LEGACY_PREFIX)) doomed.push(k);
    }
    for (const k of doomed) localStorage.removeItem(k);
  } catch { /* private window */ }
}

/** Remove encrypted pins for a workspace (or a single history epoch when given). */
export async function forgetPins(boxId: string, epoch?: string): Promise<void> {
  scrubLegacyLocalPins();
  if (epoch !== undefined) {
    await store.update<Uint8Array>(`pins:${boxId}:${epoch}`, () => null).catch(() => {});
  } else {
    await store.forget(`pins:${boxId}:`).catch(() => {});
  }
}

/** Keep pins encrypted in IndexedDB under the browser's non-extractable wrapping key,
 * scoped to device, workspace, and history epoch. In-memory pins still work when storage is blocked. */
export function libraryPins(boxId: string, deviceId: string, epoch?: string, onLoad?: () => void) {
  scrubLegacyLocalPins();
  const storageKey = `pins:${boxId}:${epoch ?? ""}`;
  const pins = new Set<string>();
  const dirty = new Set<string>();
  let writing: Promise<void> = Promise.resolve();
  let loaded = false;

  const ready = (async () => {
    try {
      const blob = await store.get<Uint8Array>(storageKey);
      if (blob instanceof Uint8Array && blob.length > 0) {
        const plain = await store.reveal("pins", deviceId, blob, boxId);
        const restored = decode(plain);
        let changed = false;
        for (const key of restored) {
          if (dirty.has(key) || pins.has(key)) continue;
          if (pins.size >= LIMIT) break;
          pins.add(key);
          changed = true;
        }
        if (changed) onLoad?.();
      }
    } catch { /* Damaged ciphertext, wrong device/box AAD, or blocked IndexedDB falls back cleanly. */ }
    loaded = true;
  })();

  function persist(): void {
    writing = writing.then(async () => {
      if (!loaded) await ready;
      if (!pins.size) {
        await store.update<Uint8Array>(storageKey, () => null);
        return;
      }
      const sealed = await store.protect("pins", deviceId, utf8.encode(JSON.stringify([...pins])), boxId);
      await store.update<Uint8Array>(storageKey, () => sealed);
    }).catch(() => { /* Keep in-memory state usable when browser storage is unavailable. */ });
  }

  return {
    ready,
    flush: async (): Promise<void> => {
      await ready;
      await writing;
    },
    has(key: string): boolean {
      return pins.size > 0 && pins.has(key);
    },
    toggle(key: string): boolean {
      dirty.add(key);
      const added = !pins.delete(key);
      if (added) {
        if (pins.size >= LIMIT) pins.delete(pins.values().next().value!);
        pins.add(key);
      }
      persist();
      return added;
    },
  };
}
