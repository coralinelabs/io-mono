import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { withGallery } from "../browser.mjs";
import { example as item } from "./assets.mjs";
import { camera, capture } from "./capture.mjs";
import { comparePng } from "./diff.mjs";

await withGallery(async (browser, url) => {
  const page = await camera(browser);
  const baseline = await capture(page, url, item);
  const same = await capture(page, url, item);
  const repeat = comparePng(baseline, same);
  assert.equal(repeat.stats.changed, 0, "Two independent navigations produced different pixels");
  const shifted = await capture(page, url, item, ".sample-sheet { left: -2px }");
  const { stats } = comparePng(baseline, shifted);
  assert.ok(stats.changed > 0 && stats.regions.length && stats.maxDelta > 0);
  assert.ok(stats.regions.every((r) => r.x > 0 && r.y > 0), "Unexpected change outside the card");
  console.log(
    "Identical captures 0.00%. Moving the glass card 2px changed",
    stats.changed,
    "pixels in",
    stats.regions.length,
    "regions.",
  );
  if (process.argv.includes("--write-demo")) {
    const folder = new URL("demo/", import.meta.url);
    mkdirSync(folder, { recursive: true });
    for (const [name, image] of Object.entries({ baseline, current: shifted })) {
      writeFileSync(new URL("sample-" + name + ".png", folder), image);
    }
  }
  await page.close();
});
