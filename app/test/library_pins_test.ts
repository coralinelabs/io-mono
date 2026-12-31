import { assert, assertEquals } from "../../test/assert.ts";
import { b64, utf8 } from "../../src/core/bytes.ts";
import { forgetPins, libraryPins, scrubLegacyLocalPins } from "../src/library_pins.ts";
import * as store from "../src/store.ts";

const mkId = (byte: number) => b64(new Uint8Array(32).fill(byte));
const BOX_A = mkId(1), BOX_B = mkId(2), DEV_A = mkId(3), DEV_B = mkId(4);

function withLocalStorage(run: (data: Map<string, string>) => Promise<void> | void) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return data.size; },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
      removeItem: (k: string) => data.delete(k),
    },
  });
  return Promise.resolve(run(data)).finally(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
}

Deno.test("library pins persist encrypted in IndexedDB, never write localStorage, and scrub legacy keys", async () => {
  store.useMemory();
  await withLocalStorage(async (ls) => {
    ls.set("io-app.pins.v1.stale1", '["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]');
    ls.set("io-app.theme", "navy");
    const key = "file:/work/私密/notes.md";
    const a = libraryPins(BOX_A, DEV_A);
    await a.ready;
    assert(!ls.has("io-app.pins.v1.stale1"), "legacy localStorage pin key should be scrubbed");
    assertEquals(ls.get("io-app.theme"), "navy", "unrelated preferences must remain");
    assert(!a.has(key));
    assert(a.toggle(key));
    assert(a.toggle("turn:7"));
    await a.flush();
    assertEquals([...ls.keys()].filter((k) => k.includes("pins")), [], "no pins written to localStorage");

    // Raw stored IndexedDB record must be encrypted ciphertext without plaintext leaks
    const raw = await store.get<Uint8Array>(`pins:${BOX_A}:`);
    assert(raw instanceof Uint8Array && raw.length > 0, "expected encrypted Uint8Array in store");
    const rawText = new TextDecoder("latin1").decode(raw);
    for (const secret of ["notes.md", "turn:7", "私密"]) assert(!rawText.includes(secret));

    // Reloading with matching box/device/epoch restores pins
    let refreshed = 0;
    const reloaded = libraryPins(BOX_A, DEV_A, undefined, () => refreshed++);
    await reloaded.ready;
    assertEquals(refreshed, 1);
    assert(reloaded.has(key) && reloaded.has("turn:7"));

    // Different workspace, device, or epoch cannot decrypt or see those pins
    const otherBox = libraryPins(BOX_B, DEV_A);
    await otherBox.ready;
    assert(!otherBox.has(key));
    const otherDev = libraryPins(BOX_A, DEV_B);
    await otherDev.ready;
    assert(!otherDev.has(key));
    const nextEpoch = libraryPins(BOX_A, DEV_A, "new-history");
    await nextEpoch.ready;
    assert(!nextEpoch.has(key));

    // Clearing via forgetPins deletes stored ciphertext
    await forgetPins(BOX_A);
    assertEquals(await store.get(`pins:${BOX_A}:`), undefined);
    const afterForget = libraryPins(BOX_A, DEV_A);
    await afterForget.ready;
    assert(!afterForget.has(key));
  });
});

Deno.test("library pins discard damaged ciphertext, enforce the 256-pin cap, and work in memory when storage fails", async () => {
  store.useMemory();
  await store.update(`pins:${BOX_A}:ep1`, () => utf8.encode("not-valid-ciphertext"));
  const pins = libraryPins(BOX_A, DEV_A, "ep1");
  await pins.ready;
  assert(!pins.has("initial"));
  assert(pins.toggle("initial"));
  for (let i = 0; i < 256; i++) assert(pins.toggle("turn:" + i));
  await pins.flush();
  const check = libraryPins(BOX_A, DEV_A, "ep1");
  await check.ready;
  assert(!check.has("initial"));
  assert(check.has("turn:0") && check.has("turn:255"));

  await forgetPins(BOX_A, "ep1");
  assertEquals(await store.get(`pins:${BOX_A}:ep1`), undefined);

  // Even when IDB record AAD fails or localStorage throws, in-memory pins still work
  await withLocalStorage(async () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() { throw new Error("blocked"); },
    });
    scrubLegacyLocalPins();
    const mem = libraryPins("not-a-32b-id", "not-a-32b-dev");
    await mem.ready;
    assert(mem.toggle("a") && mem.toggle("b"));
    await mem.flush();
    assert(!mem.toggle("a") && !mem.has("a") && mem.has("b"));
  });
});
