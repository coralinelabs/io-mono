// Offline authoring. Node 22.24+, playwright-core, Chromium and restored site fonts.
// CHROMIUM=/path/to/chromium node site/render-cards.cjs [fonts-folder]
// For the lab, build site/dist first and use --lab instead of the fonts folder.
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");
const { cardPages, cardSvg } = require("./cards.ts");

// Use the lab's own artwork and type. Leave out controls and body copy so
// the title remains readable when a social client scales down the image.
async function renderLab(page) {
  const root = path.resolve("site/dist/org");
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = path.resolve(root, "." + url.pathname);
    if (url.origin !== "https://lab.test" || !file.startsWith(root + path.sep)) return route.abort();
    return route.fulfill({ path: file });
  });
  await page.goto("https://lab.test/index.html");
  await page.addStyleTag({ content: `
    .top { background: none; box-shadow: none; backdrop-filter: none; padding: 0; top: 46px }
    .brand { font-size: 30px }
    .brand .org-mark { width: 40px; height: 40px }
    .top-nav, .explore, .lede, .lab-section, .foot { display: none }
    .lead { height: 630px; padding: 44px 0 0 }
    .intro { padding-top: 52px }
    h1 { font-size: 79px }
    .eyebrow { font-size: 16px }
    .star { font-size: 16px }
    .signal { font-size: 16px }
  ` });
  await page.evaluate(async () => {
    await document.fonts.ready;
    const title = document.querySelector("h1");
    const lines = title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight);
    if (Math.round(lines) !== 3 ||
      document.querySelector(".signal").getBoundingClientRect().bottom > 615) throw Error("Check lab card layout");
  });
  const file = "site/org/lab.png";
  await page.screenshot({ path: file, animations: "disabled" });
  console.log(file);
}

async function render() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
    if (process.argv.includes("--lab")) return await renderLab(page);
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
