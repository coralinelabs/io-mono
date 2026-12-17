import { assertEquals } from "../../test/assert.ts";
import { placeAt, places as scenes } from "../../site/places.ts";
import { dailyIndex, places, untilTomorrow, wallpapers } from "../src/places.ts";

Deno.test("Daily uses the homepage scene through midnight UTC, across clock and year changes", () => {
  assertEquals(places.length, scenes.length);
  for (const start of [Date.UTC(2026, 2, 6), Date.UTC(2026, 9, 29), Date.UTC(2026, 11, 30)]) {
    const seen = new Set<number>();
    for (let i = 0; i < places.length; i++) {
      const day = new Date(start + i * 86_400_000);
      const index = dailyIndex(day), { slug } = placeAt(day.getTime());
      seen.add(index);
      assertEquals(places[index].id, slug === "crossing" ? "golden-gate" : slug);
      assertEquals(untilTomorrow(day), 86_400_000);
      const last = new Date(day.getTime() + untilTomorrow(day) - 1);
      assertEquals(dailyIndex(last), index);
      assertEquals(untilTomorrow(last), 1);
    }
    assertEquals(seen.size, places.length);
  }
});

Deno.test("every place uses only local day and night stills, in landscape and portrait", async () => {
  const css = await Deno.readTextFile(new URL("../app.css", import.meta.url));
  const images = Array.from(css.matchAll(/url\("(places\/[^"]+\.webp)"\)/g), (match) => match[1]);
  assertEquals(new Set(wallpapers).size, places.length * 4);
  assertEquals(images.sort(), [...wallpapers].sort());
  const tag = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  for (const path of wallpapers) {
    const data = await Deno.readFile(new URL(`../../site/io/img/${path.slice("places/".length)}`, import.meta.url));
    assertEquals(tag(data.subarray(8, 12)), "WEBP");
    if (tag(data.subarray(12, 16)) === "VP8X") assertEquals(data[20] & 2, 0); // animation flag
  }
});
