import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { withGallery } from "../browser.mjs";
import { here } from "../server.mjs";
import { ready, themes } from "./responsive.mjs";

const target = here + "screenshots/";
const groups = {
  gallery: "Gallery toolbar",
  surfaces: "Surfaces and type",
  conversation: "Conversation",
  workbench: "Workbench",
  decisions: "Decisions and helpers",
  studio: "Studio and setup",
  typography: "Text stress",
  resilience: "Recovery and mobile",
  layers: "Layers and focus",
  "vrt-side": "VRT · Side by side",
  "vrt-swipe": "VRT · Swipe curtain",
  "vrt-heatmap": "VRT · Diff heatmap",
  lab: "Design Token and Glass Lab",
};
const devices = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };

async function openView(page, url, key, theme, viewport) {
  await page.setViewportSize(viewport);
  const params = new URLSearchParams({ theme, lang: "en" });
  if (key === "gallery") {
    await page.goto(url + "/?" + params);
    const frame = page.frames().find((f) => f.url().includes("/stage?"));
    await frame.locator(".gallery-prefs").waitFor();
    await ready(frame);
    await ready(page);
    return;
  }

  if (key.startsWith("vrt-")) {
    // Use the same intentional shift even when a clean local comparison exists.
    await page.goto(url + "/stage?tab=vrt&demo=1&" + params);
    await page.locator("#vrt-demo").waitFor();
    const mode = key.slice(4);
    await page.locator("[data-vrt-mode=" + mode + "]").evaluate((button) => button.click());
    await page.locator(".vrt-view[data-mode=" + mode + "]").waitFor();
    // Leave the sample title visible beside the handle on a narrow phone.
    if (mode === "swipe" && viewport.width <= 390) await page.fill("#vrt-curtain", "40");
  } else if (key === "lab") {
    await page.goto(url + "/stage?tab=lab&" + params);
    await page.locator(".lab").waitFor();
    assert.equal(await page.inputValue("#lab-preset"), theme === "navy" ? "Deep Navy Flagship" : "Daylight Crisp");
  } else {
    await page.goto(url + "/stage?section=" + key + "&" + params);
    await page.locator("[data-section=" + key + "]").waitFor();
  }

  // Measure after fonts and images settle, then let Shore redraw. Studio's
  // viewport-relative spacing can change after the first resize.
  await ready(page);
  for (let pass = 0; pass < 2; pass++) {
    const height = await page.locator("main").evaluate((el) => Math.ceil(el.getBoundingClientRect().height));
    if (height === page.viewportSize().height) break;
    await page.setViewportSize({ width: viewport.width, height });
    await ready(page);
  }
  assert.ok(await page.evaluate(() => document.scrollingElement.scrollHeight <= innerHeight), "Clipped view " + key);
  if (key === "layers" || key === "lab") {
    // Show the real keyboard ring without simulating focus in CSS.
    const target = key === "layers" ? ".walk select" : "#lab-action";
    await page.focus(target);
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    assert.ok(await page.locator(target + ":focus-visible").isVisible());
  }
}

const matrix = [];
await withGallery(async (browser, url) => {
  for (const theme of themes) {
    for (const [device, viewport] of Object.entries(devices)) {
      const folder = theme + "/" + device;
      mkdirSync(target + folder, { recursive: true });
      const page = await browser.newPage({
        viewport,
        deviceScaleFactor: device === "phone" ? 2 : 1,
        hasTouch: device === "phone",
        reducedMotion: "reduce",
        locale: "en-US",
        timezoneId: "UTC",
        colorScheme: theme === "navy" ? "dark" : "light",
      });
      await page.clock.setFixedTime(new Date("2026-01-15T12:00:00Z"));
      matrix.push(folder);
      for (const key of Object.keys(groups)) {
        await openView(page, url, key, theme, viewport);
        const file = folder + "/" + key + ".jpg";
        await page.screenshot({
          path: target + file,
          type: "jpeg",
          quality: 94,
          animations: "disabled",
          caret: "hide",
        });
        console.log(file);
      }
      await page.close();
    }
  }
});
const index = [
  "# Shore screenshots",
  "",
  "Open any preview at full resolution. The gallery views include the toolbar at 1440 × 900 and 390 × 844. Sections and tools retain those widths and use their natural heights. Phone captures use two image pixels per CSS pixel. All captures use English, a fixed clock and reduced motion.",
  "",
  "The inspector shows the same intentional 2px shift in all three modes. The lab opens with Deep Navy Flagship in Navy and Daylight Crisp in Daylight. The walkthrough and lab captures show keyboard focus on the format selector and report button.",
  "",
  "| View | Navy desktop | Navy phone | Daylight desktop | Daylight phone |",
  "|---|---|---|---|---|",
  ...Object.entries(groups).map(([key, title]) => {
    const links = matrix.map((folder) => {
      const file = folder + "/" + key + ".jpg";
      return `[![${title} · ${folder}](${file})](${file})`;
    });
    return "| " + title + " | " + links.join(" | ") + " |";
  }),
  "",
].join("\n");
writeFileSync(target + "README.md", index);
