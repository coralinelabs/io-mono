import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { withGallery } from "../browser.mjs";
import { here } from "../server.mjs";
import { stateIds } from "../matrix.mjs";
import { camera, capture, cases } from "./capture.mjs";
import { comparePng } from "./diff.mjs";

const mode = process.argv[2];
if (!["baseline", "compare"].includes(mode)) throw Error("Use npm run vrt:baseline or npm run vrt:compare");
const comparing = mode === "compare";
const cache = here + ".cache/vrt/";
const baseline = cache + "baseline/";
const target = cache + mode;
const manifest = baseline + "manifest.json";
assert.equal(new Set(cases.map(({ id }) => id)).size, cases.length, "Duplicate snapshot IDs");
if (comparing) {
  if (!existsSync(manifest)) throw Error("Missing baseline. Run npm run vrt:baseline first.");
  const saved = JSON.parse(readFileSync(manifest));
  assert.deepEqual(saved.cases, cases, "The capture matrix changed. Review it before replacing the baseline.");
  for (const { id } of cases) {
    if (!existsSync(baseline + id + ".png")) throw Error("Missing baseline PNG for " + id);
  }
}

mkdirSync(cache, { recursive: true });
const pending = mkdtempSync(cache + "run-");
const results = [];
try {
  await withGallery(async (browser, url) => {
    const page = await camera(browser);
    await page.goto(url + "/stage");
    const rendered = await page.locator("[data-state-id]").evaluateAll((list) => list.map((e) => e.dataset.stateId));
    assert.deepEqual(rendered, stateIds, "Update matrix.mjs to match the rendered states");
    for (const item of cases) {
      const current = await capture(page, url, item);
      const path = pending + "/" + item.id;
      if (!comparing) {
        writeFileSync(path + ".png", current);
        console.log("Captured", item.id);
        continue;
      }
      // Pin the exact reference used for this report even if a new baseline is recorded.
      linkSync(baseline + item.id + ".png", path + "-baseline.png");
      const { png, stats } = comparePng(readFileSync(path + "-baseline.png"), current);
      writeFileSync(path + "-current.png", current);
      writeFileSync(path + "-diff.png", png);
      results.push({ ...item, stats });
      console.log(
        item.id,
        stats.percent.toFixed(2) + "%",
        stats.changed,
        "changed pixels,",
        stats.regions.length,
        "regions",
      );
    }
    await page.close();
    const chromium = browser.version();
    const data = comparing ? { demo: false, chromium, results } : { chromium, cases };
    writeFileSync(pending + "/manifest.json", JSON.stringify(data, null, 2) + "\n");
  });
  // Publish a complete run only. An interrupted capture leaves the last good run available.
  const old = pending + "-previous";
  if (existsSync(target)) renameSync(target, old);
  try {
    renameSync(pending, target);
  } catch (error) {
    if (existsSync(old)) renameSync(old, target);
    throw error;
  }
  rmSync(old, { recursive: true, force: true });
} finally {
  rmSync(pending, { recursive: true, force: true });
}
console.log(cases.length + " snapshots in " + target);
if (comparing) {
  const failures = results.filter(({ stats }) => stats.changed);
  const total = results.reduce((n, row) => n + row.stats.total, 0);
  const changed = failures.reduce((n, row) => n + row.stats.changed, 0);
  console.log(
    failures.length,
    "differences,",
    changed,
    "of",
    total,
    "pixels changed (" + (100 * changed / total).toFixed(2) + "%)",
  );
  if (failures.length) process.exitCode = 1;
}
