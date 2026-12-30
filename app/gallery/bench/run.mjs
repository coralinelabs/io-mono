// Run each workload in a fresh Chromium page. No clocks or event handlers survive between runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { withGallery } from "../browser.mjs";
import { bundle, here } from "../server.mjs";
import { markdown } from "./report.mjs";

const viewport = { width: 1440, height: 900 };
const reports = here + "reports/";
const path = reports + "perf-benchmark";
const baseline = process.argv.includes("--baseline");

function asset(file, bytes, rawKiB, gzipKiB) {
  const raw = bytes.length, gzip = gzipSync(bytes, { level: 9 }).length;
  const rawLimit = rawKiB * 1024, gzipLimit = gzipKiB * 1024;
  return { file, raw, gzip, rawLimit, gzipLimit, pass: raw <= rawLimit && gzip <= gzipLimit };
}

async function metrics(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  return Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
}

// Measure rAF with the identical Shore backdrop but no component mounted.
async function calibrate(browser, url) {
  const page = await browser.newPage({ viewport, locale: "en-US", colorScheme: "dark" });
  try {
    await page.goto(url + "/bench");
    await page.evaluate(() => globalThis.bench.start());
    await page.waitForTimeout(1200);
    return await page.evaluate(() => globalThis.bench.stop());
  } finally {
    await page.close();
  }
}

async function csv(page) {
  const input = page.locator(".csv-filter input");
  await page.locator(".csv th button").nth(1).click();
  const sortMs = await page.evaluate(() => globalThis.bench.latency());
  assert.equal(await page.locator("th[aria-sort]").getAttribute("aria-sort"), "ascending");
  assert.equal(await page.locator("tbody tr:first-child td:last-child").innerText(), "0");
  const keys = [];
  for (const char of "pier 0") {
    await input.press(char === " " ? "Space" : char);
    const ms = await page.evaluate(() => globalThis.bench.latency());
    const matches = await page.locator("tbody tr").count();
    keys.push({ char, ms, matches });
  }
  assert.equal(await input.inputValue(), "pier 0");
  assert.equal(keys.at(-1).matches, 250);
  const samples = keys.map(({ ms }) => ms);
  return {
    sortMs,
    keys,
    meanKeyMs: samples.reduce((sum, value) => sum + value) / samples.length,
    worstKeyMs: Math.max(...samples),
  };
}

async function studio(page) {
  const canvas = page.locator(".gallery-canvas");
  // Start the pointer on a clear part of the canvas, never on a node.
  const { x, y } = await canvas.evaluate((element) => {
    const box = element.getBoundingClientRect();
    for (let y = box.bottom - 24; y > box.top + 180; y -= 10) {
      for (let x = box.right - 24; x > box.left + 350; x -= 10) {
        if (!document.elementFromPoint(x, y).closest("button")) return { x, y };
      }
    }
    throw Error("No space to pan");
  });
  await page.mouse.move(x, y);
  const start = performance.now();
  await page.mouse.down();
  await page.mouse.move(x - 300, y - 160, { steps: 48 });
  await page.mouse.up();
  const pan = await canvas.evaluate((el) => ({ x: el.scrollLeft, y: el.scrollTop }));
  pan.dragMs = performance.now() - start;
  assert.ok(pan.x > 250 && pan.y > 100, "Studio drag did not move the viewport");
  const zoomMs = [];
  let zoom = 100;
  for (const direction of ["in", "in", "out", "out", "in", "out"]) {
    await page.locator(`[data-zoom="${direction}"]`).click();
    zoomMs.push(await page.evaluate(() => globalThis.bench.latency()));
    zoom += direction === "in" ? 25 : -25;
    assert.equal(await page.locator("[data-zoom=reset]").innerText(), zoom + "%");
  }
  return { pan, zoomMs, worstZoomMs: Math.max(...zoomMs) };
}

async function scenario(browser, url, name) {
  const page = await browser.newPage({ viewport, locale: "en-US", colorScheme: "dark" });
  const cdp = await page.context().newCDPSession(page);
  try {
    await page.goto(url + "/bench");
    await cdp.send("Performance.enable");
    const mount = await page.evaluate((key) => globalThis.bench.mount(key), name);
    const heap = await cdp.send("Runtime.getHeapUsage").catch(() => null);
    mount.heapBytes = heap?.usedSize ?? null;
    const required = {
      chat: ["#scroller .b", 5000],
      csv: [".csv tbody tr", 10000],
      diff: [".wb-diff .cl", 2500],
      studio: [".gallery-canvas .gs-node", 51],
    }[name];
    if (required) {
      mount.items = await page.locator(required[0]).count();
      assert.equal(mount.items, required[1], name + " workload changed");
    }
    const before = await metrics(cdp);
    await page.evaluate(() => globalThis.bench.start());
    let actions;
    if (name === "csv") actions = await csv(page);
    else if (name === "studio") actions = await studio(page);
    else if (name === "stream") {
      actions = await page.evaluate(() => globalThis.bench.stream());
      assert.equal(actions.tokens, 1200);
      assert.equal(actions.thinkingUpdates, 40);
    } else {
      actions = await page.evaluate(() => globalThis.bench.scroll());
      assert.ok(actions.distance > viewport.height, name + " did not scroll");
    }
    const work = await page.evaluate(() => globalThis.bench.stop());
    const after = await metrics(cdp);
    if (name === "chat") {
      // Deferred layout must not strand old messages when the user jumps through history.
      const middle = page.locator("#scroller .b.cora").nth(234);
      await middle.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.waitForFunction(
        () => {
          const el = document.querySelectorAll("#scroller .b.cora")[234];
          const { top, bottom } = el.getBoundingClientRect();
          return top > 0 && bottom < innerHeight;
        },
        undefined,
        { timeout: 3000 },
      );
      assert.match(await middle.innerText(), /Station 235/);
    }
    work.layouts = after.LayoutCount - before.LayoutCount;
    work.layoutMs = (after.LayoutDuration - before.LayoutDuration) * 1000;
    work.styleRecalculations = after.RecalcStyleCount - before.RecalcStyleCount;
    assert.ok(work.frames > 0 && Number.isFinite(work.fps) && Number.isFinite(work.layoutMs));
    if (name === "stream") assert.ok(work.durationMs >= 9950, "Stream ended early");
    console.log(name, JSON.stringify({ mount, actions, work }));
    return { mount, actions, work };
  } finally {
    await page.close();
  }
}

const current = {
  captured: new Date().toISOString(),
  node: process.version,
  deno: execFileSync("deno", ["--version"], { encoding: "utf8" }).split("\n")[0],
  viewport,
  assets: [
    asset("app.js", bundle("../src/main.ts"), 1050, 305),
    asset("app.css", readFileSync(here + "../app.css"), 205, 50),
  ],
  tests: {},
};
await withGallery(async (browser, url) => {
  current.chromium = browser.version();
  current.idle = await calibrate(browser, url);
  console.log("Idle", current.idle);
  for (const name of ["chat", "csv", "diff", "stream", "studio"]) {
    current.tests[name] = await scenario(browser, url, name);
  }
  if (!baseline) {
    const page = await browser.newPage();
    await page.goto(url + "/bench");
    const preview = await page.evaluate(() => globalThis.bench.checkCSV());
    await page.close();
    assert.deepEqual(preview, {
      initialMutations: 0,
      filtered: [0, 1, 3, 4],
      sorted: [3, 4, 0, 1],
      narrowed: [3, 4],
      mutations: 0,
      broadened: [3, 4, 0, 1],
      cleared: [2, 3, 4, 0, 1, 5],
    });
  }
});

mkdirSync(reports, { recursive: true });
const previous = existsSync(path + ".json") ? JSON.parse(readFileSync(path + ".json", "utf8")) : {};
const result = baseline ? { before: current } : { before: previous.before, current };
const json = JSON.stringify(result, (_, value) => typeof value === "number" ? +value.toFixed(4) : value, 2);
writeFileSync(path + ".json", json + "\n");
writeFileSync(path + ".md", markdown(JSON.parse(json)));
assert.ok(current.assets.every((asset) => asset.pass), "Bundle size exceeds the byte budgets in " + path + ".md");
