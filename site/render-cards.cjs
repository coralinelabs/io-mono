// Offline authoring. Node 22.24+, playwright-core, Chromium and restored site fonts.
// CHROMIUM=/path/to/chromium node site/render-cards.cjs [fonts-folder]
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");
const { cardPages, cardSvg } = require("./cards.ts");

async function render() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
    await page.route("**/*", (route) => route.abort());
    const font = (folder, name) => fs.readFileSync(path.join(folder, name + ".woff2")).toString("base64");
    const faces = [["Inter", "inter"], ["Source Serif 4", "serif"]].map(([family, name]) =>
      [false, true].map((cyr) => {
        const file = cyr ? font("site/io/fonts", name + "-cyrillic") : font(process.argv[2] || "app/fonts", name);
        return `@font-face{font-family:"${family}";font-weight:100 900;src:url(data:font/woff2;base64,${file});${
          cyr ? "unicode-range:U+0400-04FF" : ""
        }}`;
      }).join("")
    ).join("");
    for (const locale of ["en", "ru", "zh"]) {
      for (const name of cardPages) {
        const svg = cardSvg(name, locale);
        await page.setContent(`<style>body{margin:0}${faces}</style>${svg}`);
        await page.evaluate(async () => {
          await document.fonts.ready;
          for (const text of document.querySelectorAll("svg text")) {
            if (text.getBoundingClientRect().right > 602) throw Error("Card text too wide: " + text.textContent);
          }
        });
        const file = `site/io/cards/${name}-${locale}.png`;
        await page.screenshot({ path: file });
        console.log(file);
      }
    }
  } finally {
    await browser.close();
  }
}
render().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
