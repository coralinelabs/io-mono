import assert from "node:assert/strict";
import { inspect, ready } from "../audit/responsive.mjs";

const presets = ["Deep Navy Flagship", "Midnight High-Contrast", "Ocean Glass", "Daylight Crisp"];
const adjustments = [
  ["luminance", "--canvas-brightness", 200],
  ["alpha", "--glass-card", 0],
  ["blur", "--blur", 8],
  ["saturation", "--blur", 90],
  ["hairline", "--glass-hi", 68],
  ["hue", "--accent", 30],
];

async function meters(stage) {
  await ready(stage);
  const rows = await stage.locator("[data-meter]:visible").evaluateAll((meters) =>
    Object.fromEntries(meters.map((meter) => {
      const badges = {};
      for (const badge of meter.querySelectorAll("[data-rating]")) {
        if (badge.checkVisibility()) badges[badge.dataset.rating] = badge.dataset.pass;
      }
      const displayed = parseFloat(meter.querySelector("strong").textContent);
      return [meter.dataset.meter, { ratio: Number(meter.dataset.ratio), displayed, badges }];
    }))
  );
  const ratios = {};
  for (const key of ["primary", "muted", "button", "focus"]) {
    const { ratio, displayed, badges } = rows[key];
    assert.ok(ratio >= 1 && ratio <= 21, key + " contrast " + ratio);
    assert.ok(displayed <= ratio && ratio - displayed < .01, "Conservative contrast display");
    for (const [rating, threshold] of [["AA", 4.5], ["AAA", 7]]) {
      assert.equal(badges[rating], String(ratio >= (key === "focus" ? 3 : threshold)), key);
    }
    ratios[key] = ratio;
  }
  return ratios;
}

async function tune(page, stage) {
  const preset = stage.locator("#lab-preset");
  const scene = stage.locator(".lab-scene");
  const token = (key) => scene.evaluate((el, name) => el.style.getPropertyValue(name).trim(), key);
  const values = () => stage.locator(".lab input[type=range]").evaluateAll((fields) => fields.map((el) => el.value));
  assert.equal(await preset.inputValue(), presets[0]);
  assert.equal(await token("--base"), "#081932");
  await stage.fill("#lab-alpha", "9");
  await meters(stage);
  await stage.click("#lab-reset");
  const settings = new Set();
  for (const name of presets) {
    await preset.selectOption(name);
    settings.add((await values()).join(","));
    await meters(stage);
  }
  assert.equal(settings.size, 4);
  await preset.selectOption("Ocean Glass");
  const saved = await values(), original = await meters(stage);
  assert.equal(saved.length, adjustments.length);
  for (const [name, key, value] of adjustments) {
    const input = stage.locator(`input[type=range][name=${name}]`);
    const before = await token(key);
    if (name === "luminance") await input.press("End");
    else await input.fill(String(value));
    assert.equal(Number(await input.inputValue()), value);
    assert.notEqual(await token(key), before, name);
    assert.equal(await stage.innerText(`output[for=lab-${name}]`), await input.getAttribute("aria-valuetext"));
  }
  const bright = await meters(stage);
  assert.ok(original.muted >= 4.5 && bright.muted < 4.5, "Bright, untinted glass must flag low text contrast");
  assert.ok(original.focus >= 3 && bright.focus < 3, "The focus ring should also fail on bright glass");
  assert.match(await stage.locator(".lab-pill").evaluate((el) => getComputedStyle(el).backdropFilter), /blur\(8px\)/);
  const action = stage.locator("#lab-action");
  const pressed = await action.getAttribute("aria-pressed");
  await action.click();
  assert.equal(await action.getAttribute("aria-pressed"), String(pressed !== "true"));
  await action.click();
  assert.equal(await action.getAttribute("aria-pressed"), pressed);
  await stage.click("#lab-copy");
  await stage.getByText("CSS copied", { exact: true }).waitFor();
  const css = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(css, /^:root/);
  await stage.click(".lab-css summary");
  const exported = stage.locator(".lab-css textarea[readonly]");
  await exported.click();
  assert.equal(await exported.inputValue(), css);
  await stage.click(".lab-css summary");
  assert.ok(await exported.isHidden());
  // Verify the exported rules actually override the app defaults in Chromium.
  const style = await stage.addStyleTag({ content: css });
  const keys = [...new Set(adjustments.map(([, key]) => key))];
  const applied = await stage.evaluate((keys) => {
    const root = getComputedStyle(document.documentElement);
    return keys.map((key) => root.getPropertyValue(key).trim());
  }, keys);
  await style.evaluate((node) => node.remove());
  assert.deepEqual(applied, await Promise.all(keys.map(token)));
  await stage.click("#lab-reset");
  assert.equal(await preset.inputValue(), "Ocean Glass");
  assert.deepEqual(await values(), saved);
  assert.deepEqual(await meters(stage), original);
}

export async function inspectLab(page, url) {
  const viewport = page.viewportSize();
  const frame = page.frameLocator("iframe");
  await page.goto(url + "/?lang=en");
  await page.click("[data-tab=lab]");
  for (const lang of ["en", "ru", "zh"]) {
    if (lang !== "en") {
      await Promise.all([page.waitForURL("**/*lang=" + lang + "*"), page.selectOption("#language", lang)]);
    }
    await frame.locator(".lab-card").waitFor();
    const stage = page.frames().find((f) => f.url().includes("/stage?"));
    assert.equal(new URL(page.url()).searchParams.get("tab"), "lab");
    assert.equal(await page.getAttribute("[data-tab=lab]", "aria-selected"), "true");
    assert.ok((await stage.getAttribute("html", "lang")).startsWith(lang));
    for (const [width, height] of [[1440, 900], [390, 844], [320, 640]]) {
      await page.setViewportSize({ width, height });
      await page.selectOption("#theme", width === 390 ? "daylight" : "navy");
      assert.equal(await stage.inputValue("#lab-preset"), width === 390 ? "Daylight Crisp" : "Deep Navy Flagship");
      if (lang === "en" && width === 1440) await tune(page, stage);
      await meters(stage);
      assert.equal(await stage.evaluate(() => innerWidth), width);
      const overflow = await stage.evaluate(() =>
        [...document.querySelectorAll(".lab, .lab-card, .lab-pill, [data-meter]")].filter((el) =>
          el.scrollWidth > el.clientWidth + 1
        ).map((el) => el.className)
      );
      assert.deepEqual(
        [...await page.evaluate(inspect), ...await stage.evaluate(inspect), ...overflow],
        [],
        lang + " " + width,
      );
    }
  }
  await page.click("[data-tab=gallery]");
  await frame.locator(".gallery-prefs").waitFor();
  assert.ok(await frame.locator(".lab").isHidden());
  await page.setViewportSize(viewport);
}
