import assert from "node:assert/strict";
import { ready } from "../audit/responsive.mjs";
import { stateIds } from "../matrix.mjs";

export const profiles = [
  { width: 1440, height: 900, states: stateIds },
  { width: 390, height: 844, states: stateIds },
  { width: 320, height: 640, states: ["phone-320", "layered-review", "keyboard"] },
];

export const cases = profiles.flatMap(({ width, height, states }) =>
  ["navy", "daylight"].flatMap((theme) =>
    states.map((state) => {
      const lang = state === "long-ru" ? "ru" : state === "long-zh" ? "zh" : "en";
      return { id: [state, theme, width, lang].join("-"), state, theme, lang, width, height };
    })
  )
);

export async function camera(browser) {
  const page = await browser.newPage({
    locale: "en-US",
    timezoneId: "UTC",
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
    colorScheme: "dark",
  });
  // Keep Date and Date.now fixed while allowing animation frames for ResizeObserver.
  await page.clock.setFixedTime(new Date("2026-01-15T12:00:00Z"));
  page.setDefaultTimeout(10000);
  return page;
}

export async function capture(page, url, { state, theme, lang, width, height }, css = "") {
  await page.setViewportSize({ width, height });
  await page.goto(url + "/stage?" + new URLSearchParams({ state, theme, lang }));
  await page.locator('[data-state-id="' + state + '"]').waitFor();
  assert.equal(await page.locator(".specimen").count(), 1);
  assert.equal(await page.getAttribute("html", "data-bg"), theme === "navy" ? "dark" : "light");
  assert.ok((await page.getAttribute("html", "lang")).startsWith(lang));
  await page.addStyleTag({
    content: `*, *::before, *::after {
      caret-color: transparent !important; animation: none !important;
      transition: none !important; scroll-behavior: auto !important;
    } ${css}`,
  });
  await ready(page);
  return page.screenshot({ type: "png", caret: "hide", animations: "disabled", fullPage: true });
}
