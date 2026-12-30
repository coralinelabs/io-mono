import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { ratio } from "../a11y/pixels.mjs";
import { ready } from "../audit/responsive.mjs";

// Independent check against a Chromium screenshot. Clear only the glyphs,
// leaving the preview glass, accent fill and artwork in the compositor.
export async function verifyMeter(page, url) {
  await page.goto(url + "/stage?tab=lab");
  await page.addStyleTag({ content: ".lab-content * { -webkit-text-fill-color: transparent }" });
  for (const preset of ["Deep Navy Flagship", "Ocean Glass", "Daylight Crisp"]) {
    await page.selectOption("#lab-preset", preset);
    if (preset === "Ocean Glass") {
      await page.fill("#lab-alpha", "0");
      await page.fill("#lab-luminance", "200");
    }
    await ready(page);
    const image = PNG.sync.read(await page.screenshot());
    const pixel = (x, y) => {
      const i = 4 * (y * image.width + x);
      return [...image.data.subarray(i, i + 3)];
    };
    const reading = async (key) => Number(await page.getAttribute(`[data-meter=${key}]`, "data-ratio"));
    for (const [key, selector] of [["primary", ".lab-primary"], ["muted", ".lab-muted"], ["button", "#lab-action"]]) {
      const { rgb, x, y, right, bottom } = await page.locator(selector).evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const rect = range.getBoundingClientRect();
        return {
          rgb: getComputedStyle(el).color.match(/\d+/g).map(Number),
          x: Math.floor(rect.left),
          y: Math.floor(rect.top),
          right: Math.ceil(rect.right),
          bottom: Math.ceil(rect.bottom),
        };
      });
      let min = 21;
      for (let j = y; j < bottom; j++) {
        for (let i = x; i < right; i++) min = Math.min(min, ratio(rgb, pixel(i, j)));
      }
      const reported = await reading(key);
      // Fractional text positions can add a boundary pixel when rasterized.
      assert.ok(Math.abs(min - reported) < .15, `${preset} ${key}: screenshot ${min}, meter ${reported}`);
    }
    // Identify opaque ring pixels from the focused shot and compare the
    // underlying pixels in the unfocused shot at the same locations.
    const button = page.locator("#lab-action");
    await button.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    const focused = PNG.sync.read(await page.screenshot());
    const { x, y, width, height } = await button.boundingBox();
    const ink = await button.evaluate((el) => getComputedStyle(el).outlineColor.match(/\d+/g).map(Number));
    let ring = 21, count = 0;
    for (let j = Math.floor(y) - 8; j < y + height + 8; j++) {
      for (let i = Math.floor(x) - 8; i < x + width + 8; i++) {
        if (i >= x - 1 && i <= x + width + 1 && j >= y - 1 && j <= y + height + 1) continue;
        const index = 4 * (j * focused.width + i);
        if (!ink.every((v, k) => focused.data[index + k] === v)) continue;
        ring = Math.min(ring, ratio(ink, pixel(i, j)));
        count++;
      }
    }
    assert.ok(count >= 4 * (width + height), "Ring is smaller than a two-pixel perimeter");
    const reported = await reading("focus");
    assert.ok(Math.abs(ring - reported) < .15, `${preset} focus: screenshot ${ring}, meter ${reported}`);
    await button.evaluate((el) => el.blur());
  }
}
