import { assert, assertEquals } from "../../test/assert.ts";
import { benchKey, bindBenchWidth, savedWidth } from "../src/bench_width.ts";

Deno.test("the splitter rejects malformed preferences and honors keyboard limits", () => {
  for (const value of [null, "", " ", "-1", "367", "392px", "1.2", "1e10", "Infinity", "9".repeat(30)]) {
    assertEquals(savedWidth(value), undefined);
  }
  assertEquals(savedWidth("400"), 400);
  assertEquals(benchKey("ArrowLeft", 1440, 496), 528);
  assertEquals(benchKey("ArrowRight", 1440, 496), 464);
  assertEquals(benchKey("ArrowRight", 1440, 384), 368);
  assertEquals(benchKey("ArrowLeft", 1024, 600), 604);
  assertEquals(benchKey("End", 840, 400), 420);
  assertEquals(benchKey("Home", 840, 400), 368);
  assertEquals(benchKey("Tab", 1440, 496), undefined);
});

Deno.test("the splitter clamps without losing the preference and resets to each view's default", () => {
  const attrs = new Map<string, string>(), data = new Map([["benchWidth", "720"]]);
  const prefs = {
    get: (key: string) => data.get(key) ?? null,
    set: (key: string, value: string) => data.set(key, value),
    del: (key: string) => data.delete(key),
  };
  let held = false, resizing = false;
  const grip = {
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    setPointerCapture: () => held = true,
    hasPointerCapture: () => held,
    releasePointerCapture: () => held = false,
  } as unknown as HTMLElement;
  const app = { classList: { add: () => resizing = true, remove: () => resizing = false } } as unknown as HTMLElement;
  const fit = bindBenchWidth(grip, app, () => fit(1440, 384, true), prefs);
  assertEquals(fit(1024, 384, true), 604);
  assertEquals(attrs.get("aria-valuemax"), "604");
  assertEquals(fit(390, 374, true), 374);
  assert(grip.hidden);
  assertEquals(fit(1440, 384, true), 720);
  assert(!grip.hidden);
  assertEquals(attrs.get("aria-valuenow"), "720");
  const down = { pointerId: 8, clientX: 700, button: 0, isPrimary: true } as PointerEvent;
  grip.onpointerdown!(down);
  assert(resizing && held);
  grip.onpointerup!({ ...down, clientX: 680 } as PointerEvent);
  assert(!resizing && !held);
  assertEquals(data.get("benchWidth"), "740");
  grip.onpointerdown!(down);
  grip.onpointercancel!(down);
  assert(!resizing && !held);
  assertEquals(data.get("benchWidth"), "740");
  grip.onkeydown!({ key: "Home", preventDefault() {} } as KeyboardEvent);
  assertEquals(data.get("benchWidth"), "368");
  grip.ondblclick!({} as MouseEvent);
  assert(!data.has("benchWidth"));
  assertEquals(fit(1440, 384, true), 384);
  assertEquals(fit(1440, 720, true), 720);
  assertEquals(fit(1440, 300, false), 300);
  assert(grip.hidden);
});
