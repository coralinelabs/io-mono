import { sha256 } from "@noble/hashes/sha2.js";
import { b64, utf8 } from "../../src/core/bytes.ts";
import { pref } from "./store.ts";

const LIMIT = 256;
const digest = (text: string) => b64(sha256(utf8.encode(text)));

function decode(value: string | null): Set<string> {
  if (!value || value.length > LIMIT * 48) return new Set();
  try {
    const list: unknown = JSON.parse(value);
    if (
      Array.isArray(list) && list.length <= LIMIT &&
      list.every((id) => typeof id === "string" && /^[\w-]{43}$/.test(id))
    ) {
      return new Set(list);
    }
  } catch { /* A damaged preference can be replaced with the next pin. */ }
  return new Set();
}

/** Keep only opaque references, scoped to the current workspace and device.
 * The in-memory selection still works when the browser blocks storage. */
export function libraryPins(boxId: string, deviceId: string, epoch?: string) {
  const name = "pins.v1." + digest(JSON.stringify([boxId, deviceId, epoch]));
  const id = (key: string) => digest(name + ":" + key);
  let saved = pref.get(name), pins = decode(saved);
  return {
    has(key: string): boolean {
      return pins.size > 0 && pins.has(id(key));
    },
    toggle(key: string): boolean {
      // Preserve changes from another tab when it has written since our last toggle.
      const current = pref.get(name);
      if (current !== saved) pins = decode(current);
      const hash = id(key), added = !pins.delete(hash);
      if (added) {
        if (pins.size === LIMIT) pins.delete(pins.values().next().value!);
        pins.add(hash);
      }
      if (pins.size) pref.set(name, JSON.stringify([...pins]));
      else pref.del(name);
      saved = pref.get(name);
      return added;
    },
  };
}
