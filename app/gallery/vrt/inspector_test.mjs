import assert from "node:assert/strict";
import { inspect, ready } from "../audit/responsive.mjs";

async function report(page, stage, url) {
  const picker = stage.locator("#vrt-state");
  const image = stage.locator("img[data-image=baseline]");
  const first = await picker.inputValue();
  if (await picker.locator("option").count() > 1) {
    await picker.selectOption({ index: 1 });
    assert.notEqual(await picker.inputValue(), first);
  }
  const selected = await picker.inputValue();
  const before = await image.getAttribute("src");
  assert.equal(new URL(before, url).pathname, `/vrt/${selected}/baseline.png`);
  const [response] = await Promise.all([
    page.waitForResponse(url + "/vrt/results.json"),
    stage.click("#vrt-refresh"),
  ]);
  const { results, demo } = await response.json();
  await stage.waitForSelector("#vrt-state:enabled");
  await ready(stage);
  assert.equal(await picker.inputValue(), selected);
  assert.equal(await picker.locator("option").count(), results.length);
  assert.equal(await stage.isVisible("#vrt-demo"), demo);
  assert.notEqual(await image.getAttribute("src"), before, "Refresh must reload snapshot images");
  const { state, stats } = results.find((entry) => entry.id === selected);
  for (const kind of ["baseline", "current", "diff"]) {
    const img = stage.locator(`img[data-image=${kind}]`);
    assert.equal(new URL(await img.getAttribute("src"), url).pathname, `/vrt/${selected}/${kind}.png`);
    assert.ok((await img.getAttribute("alt")).includes(state));
  }
  const stat = (name) => stage.innerText(`[data-stat=${name}]`);
  const integer = (text) => Number(text.replace(/\D/g, ""));
  assert.deepEqual((await stat("changed")).split("/").map(integer), [stats.changed, stats.total]);
  assert.equal(integer(await stat("regions")), stats.regions.length);
  for (
    const [key, value, digits] of [
      ["percent", stats.percent, 2],
      ["mean", stats.meanDelta, 5],
      ["max", stats.maxDelta, 5],
    ]
  ) {
    const text = await stat(key);
    const rounded = value > 0 && value < 10 ** -digits ? "<" + (10 ** -digits).toFixed(digits) : value.toFixed(digits);
    assert.equal(text, rounded + (key === "percent" ? "%" : ""));
  }
  assert.equal(await stage.isVisible("#vrt-regions"), stats.regions.length > 0);
  if (stats.regions.length) {
    const summary = stage.locator("#vrt-regions summary");
    await summary.click();
    const rows = stage.locator("#vrt-regions tbody tr");
    assert.equal(await rows.count(), Math.min(stats.regions.length, 20));
    const largest = stats.regions.reduce((a, b) => a.pixels >= b.pixels ? a : b);
    const cells = await rows.first().locator("td").allInnerTexts();
    assert.equal(cells[0], `${largest.x}, ${largest.y}`);
    assert.equal(cells[1], `${largest.width} × ${largest.height}`);
    assert.equal(integer(cells[2]), largest.pixels);
    await summary.click();
  }
}

async function curtain(page, stage) {
  const range = stage.locator("input[type=range]#vrt-curtain");
  const cut = async () => {
    const value = Number(await range.inputValue());
    const css = await stage.locator(".vrt-images").evaluate((el) => getComputedStyle(el).getPropertyValue("--cut"));
    assert.equal(css.trim(), value + "%");
    return value;
  };
  const clip = () =>
    stage.locator(".vrt-before, .vrt-after").evaluateAll((panes) => panes.map((el) => getComputedStyle(el).clipPath));
  assert.equal(await cut(), 50);
  const initial = await clip();
  // Playwright's bounding boxes include the iframe offset, as do native mouse events.
  await range.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const { x, y, width, height } = await range.boundingBox();
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width * .75, y + height / 2, { steps: 6 });
  await page.mouse.up();
  const dragged = await cut();
  assert.ok(dragged > 70 && dragged < 80, "Dragging the curtain to 75% yielded " + dragged);
  const moved = await clip();
  assert.notEqual(initial[0], moved[0]);
  assert.notEqual(initial[1], moved[1]);
  for (const [key, expected] of [["ArrowLeft", dragged - 1], ["Home", 0], ["End", 100]]) {
    await range.press(key);
    assert.equal(await cut(), expected, key);
  }
  await range.fill("50");
  assert.deepEqual(await clip(), initial);
}

async function checkMode(page, stage, mode) {
  const button = stage.locator(`[data-vrt-mode=${mode}]`);
  await button.click();
  await ready(stage);
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  assert.equal(await stage.locator("[data-vrt-mode][aria-pressed=true]").count(), 1);
  assert.equal(await stage.locator(".vrt-view").getAttribute("data-mode"), mode);
  assert.equal(await stage.locator("#vrt-curtain").isVisible(), mode === "swipe");
  for (const image of ["baseline", "current", "diff"]) {
    const visible = mode === "heatmap" ? image === "diff" : image !== "diff";
    assert.equal(await stage.locator(`img[data-image=${image}]`).isVisible(), visible, mode + " / " + image);
  }
  if (mode !== "heatmap") {
    const left = await stage.locator(".vrt-before").boundingBox();
    const right = await stage.locator(".vrt-after").boundingBox();
    if (mode === "side") assert.ok(left.y === right.y && left.x + left.width < right.x);
    else assert.deepEqual(left, right, "Swipe images must be registered to the same canvas");
  }
  const overflow = await stage.evaluate(() =>
    [...document.querySelectorAll(".vrt, .vrt-view, .vrt-images, .vrt img, .vrt [data-stat]")].filter((el) => {
      if (!el.getClientRects().length) return false;
      const box = el.getBoundingClientRect();
      return el.scrollWidth > el.clientWidth + 1 || box.left < -1 || box.right > innerWidth + 1;
    }).map((el) => el.outerHTML.slice(0, 80))
  );
  const issues = [...await page.evaluate(inspect), ...await stage.evaluate(inspect), ...overflow];
  assert.deepEqual(issues, [], page.url() + " / " + page.viewportSize().width + " / " + mode);
}

export async function inspectVrt(page, url) {
  const viewport = page.viewportSize();
  const frame = page.frameLocator("iframe");
  await page.goto(url + "/?lang=en");
  await frame.locator(".gallery-prefs").waitFor();
  assert.equal(await page.getAttribute("[data-tab=gallery]", "aria-selected"), "true");
  await page.click("[data-tab=vrt]");
  const labels = new Set();
  for (const lang of ["en", "ru", "zh"]) {
    if (lang !== "en") {
      await Promise.all([page.waitForURL("**/*lang=" + lang + "*"), page.selectOption("#language", lang)]);
    }
    await frame.locator(".vrt img[data-image=baseline]").waitFor();
    const stage = page.frames().find((f) => f.url().includes("/stage?"));
    assert.equal(new URL(page.url()).searchParams.get("tab"), "vrt");
    assert.equal(await page.getAttribute("[data-tab=vrt]", "aria-selected"), "true");
    assert.ok(await page.isHidden("#search"));
    labels.add(await page.innerText("[data-tab=vrt]"));
    assert.ok((await stage.getAttribute("html", "lang")).startsWith(lang));
    assert.equal(await stage.locator(".vrt-view").getAttribute("data-mode"), "side");
    if (lang === "en") await report(page, stage, url);
    for (const [width, height] of [[1440, 900], [390, 844], [320, 640]]) {
      await page.setViewportSize({ width, height });
      await page.selectOption("#theme", width === 390 ? "daylight" : "navy");
      for (const mode of ["side", "swipe", "heatmap"]) {
        await checkMode(page, stage, mode);
        if (lang === "en" && width === 1440 && mode === "swipe") await curtain(page, stage);
      }
      assert.equal(await stage.evaluate(() => innerWidth), width);
      assert.equal(await stage.getAttribute("html", "data-bg"), width === 390 ? "light" : "dark");
    }
  }
  assert.equal(labels.size, 3, "Localized inspector labels");
  await page.click("[data-tab=gallery]");
  await frame.locator(".gallery-prefs").waitFor();
  assert.equal(new URL(page.url()).searchParams.has("tab"), false);
  assert.ok(await page.isVisible("#search"));
  assert.ok(await frame.locator(".vrt").isHidden());
  await page.setViewportSize(viewport);
}
