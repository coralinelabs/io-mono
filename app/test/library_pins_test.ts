import { assert, assertEquals } from "../../test/assert.ts";
import { libraryPins } from "../src/library_pins.ts";

function withStorage(run: (data: Map<string, string>) => void) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const data = new Map<string, string>();
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => data.set(k, v),
        removeItem: (k: string) => data.delete(k),
      },
    });
    run(data);
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
}

Deno.test("library pins persist across reloads as device and workspace scoped opaque IDs", () => {
  withStorage((data) => {
    const key = "/work/私密/notes.md";
    const open = () => libraryPins("my-workspace", "my-device");
    const a = open(), b = open();
    assert(!a.has(key));
    assert(a.toggle(key));
    assert(open().has(key));
    assert(!libraryPins("other", "my-device").has(key));
    assert(!libraryPins("my-workspace", "my-device", "new-history").has(key));
    const other = libraryPins("my-workspace", "other");
    assert(!other.has(key));
    assert(other.toggle(key));
    const encoded = JSON.stringify([...data]);
    for (const value of ["my-device", "my-workspace", key]) assert(!encoded.includes(value));
    assertEquals(new Set(data.values()).size, 2);
    assert(b.toggle("turn:7"));
    assert(open().has(key) && open().has("turn:7"));
    assert(!a.toggle(key));
    assert(!open().has(key) && open().has("turn:7"));
    assert(!a.toggle("turn:7"));
    assertEquals(data.size, 1);
  });
});

Deno.test("library pins discard damaged preferences and expire the oldest pin at the limit", () => {
  withStorage((data) => {
    const open = () => libraryPins("box", "device");
    open().toggle("initial");
    const [name] = data.keys();
    for (const bad of ["{", "{}", "[null]", '["path"]', "x".repeat(20000)]) {
      data.set(name, bad);
      const pins = open();
      assert(!pins.has("initial"));
      assert(pins.toggle("initial") && open().has("initial"));
    }
    const pins = open();
    for (let i = 0; i < 256; i++) assert(pins.toggle("turn:" + i));
    assert(!open().has("initial"));
    assert(open().has("turn:0") && open().has("turn:255"));
  });
});

Deno.test("library pins remain usable in memory when the browser refuses preferences", () => {
  withStorage(() => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("blocked");
      },
    });
    const pins = libraryPins("box", "device");
    assert(pins.toggle("a") && pins.toggle("b"));
    assert(!pins.toggle("a") && !pins.has("a") && pins.has("b"));
  });
});
