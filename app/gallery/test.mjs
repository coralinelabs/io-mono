import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { withGallery } from "./browser.mjs";
import { verifyMeter } from "./lab/pixels_test.mjs";
import { stateIds } from "./matrix.mjs";
import { here } from "./server.mjs";

await withGallery(async (browser, url) => {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  page.on("pageerror", console.error);
  page.setDefaultTimeout(5000);
  await page.goto(url);
  const frame = page.frameLocator("iframe");
  const article = (id) => frame.locator(`[data-state-id="${id}"]`);
  const count = () => frame.locator(".specimen").count();
  await article("preferences").waitFor();
  assert.equal(await count(), stateIds.length);
  assert.ok(stateIds.length >= 40 && new Set(stateIds).size === stateIds.length);
  assert.deepEqual(
    await frame.locator(".specimen").evaluateAll((list) => list.map((el) => el.dataset.stateId)),
    stateIds,
  );
  assert.equal(await frame.locator("html").getAttribute("data-bg"), "dark");
  assert.equal(await page.locator("#theme").inputValue(), "navy");
  assert.match(await article("deep-navy").evaluate((el) => getComputedStyle(el).backdropFilter), /blur/);
  if (process.argv.includes("--inspect")) {
    mkdirSync(here + ".cache", { recursive: true });
    await page.screenshot({ path: here + ".cache/desktop.png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: here + ".cache/mobile.png" });
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await page.selectOption("#theme", "daylight");
  assert.equal(await frame.locator("html").getAttribute("data-bg"), "light");
  await page.click("#inspect");
  assert.match(await page.innerText("#tokens"), /--glass-sheet/);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("dialog").isVisible(), false);
  for (const width of [1440, 1280, 834, 390, 320, 0]) {
    await page.selectOption("#viewport", String(width || ""));
    assert.equal(await frame.locator("html").evaluate(() => innerWidth), width || 1440);
  }
  await page.fill("#search", "markdown");
  assert.equal(await count(), 1);
  assert.ok(await article("markdown").locator("table").isVisible());
  await page.fill("#search", "missing-xyz");
  assert.equal(await count(), 0);
  await page.fill("#search", "");
  await page.click('[data-filter="decisions"]');
  await article("pending").locator(".isolate").click();
  assert.equal(await count(), 1);
  await article("pending").locator("[data-press=run]").click();
  assert.ok(await article("pending").locator(".settled").isVisible());
  await article("pending").locator(".isolate").click();
  assert.equal(await count(), 6);
  await article("question").locator("input").fill("<b>JSON</b>");
  await article("question").locator("input").press("Enter");
  assert.equal(await article("question").locator(".b.me").innerText(), "<b>JSON</b>");
  await page.click('[data-filter="workbench"]');
  await article("csv").locator("input").fill("Pier");
  assert.equal(await article("csv").locator("tbody tr").count(), 2);
  await article("diff").locator(".preview-modes button").last().click();
  assert.ok(await article("diff").locator(".wb-split").isVisible());
  await page.click('[data-filter="studio"]');
  await frame.locator("[data-zoom=in]").click();
  assert.equal(await frame.locator("[data-zoom=reset]").innerText(), "125%");
  await frame.locator("[data-approve]").click();
  await frame.locator("[data-repeat]").waitFor();
  await page.click('[data-filter="conversation"]');
  await frame.locator("#starters button").first().click();
  const input = article("welcome").locator("textarea");
  assert.ok(await input.inputValue());
  await input.press("Enter");
  assert.equal(await article("welcome").locator(".outbox .me").count(), 1);
  await page.click('[data-filter=""]');
  for (const lang of ["ru", "zh", "en"]) {
    await Promise.all([page.waitForURL("**/*lang=" + lang + "*"), page.selectOption("#language", lang)]);
    await article("preferences").waitFor();
    assert.equal(await count(), stateIds.length);
    assert.ok((await frame.locator("html").getAttribute("lang")).startsWith(lang));
  }
  await page.click('[data-filter="layers"]');
  await article("keyboard").locator(".isolate").click();
  await article("keyboard").locator(".isolate").focus();
  for (let i = 1; i <= 5; i++) {
    await page.keyboard.press("Tab");
    const step = article("keyboard").locator("li:nth-child(" + i + ")");
    assert.equal(await step.getAttribute("aria-current"), "step");
    const ring = await frame.locator(".walk :focus-visible").evaluate((el) => getComputedStyle(el).outlineWidth);
    assert.equal(ring, "2px");
  }
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  assert.match(await article("keyboard").locator("output").innerText(), /Saved/);
  await verifyMeter(page, url);
  await page.close();
  console.log(
    "Passed " + stateIds.length +
      " specimens, 6 frame widths, 3 locales, themes, search, isolation, interactions and lab contrast against screenshots.",
  );
});
