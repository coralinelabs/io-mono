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
};
const devices = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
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
        colorScheme: theme === "navy" ? "dark" : "light",
      });
      matrix.push(folder);
      for (const key of Object.keys(groups)) {
        const shell = key === "gallery";
        await page.setViewportSize(viewport);
        await page.goto(url + (shell ? "/?" : "/stage?section=" + key + "&") + "theme=" + theme + "&lang=en");
        if (shell) {
          const frame = page.frames().find((f) => f.url().includes("/stage?"));
          await frame.locator(".gallery-prefs").waitFor();
          await ready(frame);
        } else {
          await page.locator("[data-section=" + key + "]").waitFor();
          await ready(page);
          // Keep the viewport width and extend its height to fit the complete section.
          // Scrolling panes inside individual components stay at their natural size.
          const height = await page.locator("main").evaluate((el) => el.offsetHeight);
          await page.setViewportSize({ width: viewport.width, height });
        }
        await ready(page);
        const file = folder + "/" + key + ".jpg";
        await page.screenshot({ path: target + file, type: "jpeg", quality: 94 });
        console.log(file);
      }
      await page.close();
    }
  }
});
const index = [
  "# Shore screenshots",
  "",
  "Open any preview at full resolution. The gallery views include the toolbar at 1440 × 900 and 390 × 844. Section views retain those widths and extend vertically to include every specimen. Phone captures use two image pixels per CSS pixel. All captures use English and reduced motion.",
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
