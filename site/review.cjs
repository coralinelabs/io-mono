// Optional local QA. From the repository root, build site/dist first. Requires
// Node 22, playwright-core 1.50.1 on NODE_PATH and a matching Chromium binary.
// CHROMIUM=/path/to/chromium node site/review.cjs OUTPUT [home ru-home teams ...]
// With no page names, capture all built HTML, including the lab and daily scenes.
// Set REFERENCE to a previous output directory to compare the two sets of PNGs.
const fs = require("node:fs");
const path = require("node:path");
const { gzipSync } = require("node:zlib");
const { chromium } = require("playwright-core");
const { PNG } = require("playwright-core/lib/utilsBundle");

const root = path.resolve("site/dist");
const limits = { gzipCode: 96 * 1024, initialTransfer: 4 * 1024 * 1024, transfer: 4 * 1024 * 1024, elements: 1200 };
const viewports = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 1024, height: 768 },
  mobile: { width: 390, height: 844 },
};
const [out, ...requested] = process.argv.slice(2);
if (!out) throw Error("Provide an output directory");
fs.mkdirSync(out, { recursive: true });

// The alternate scenes are served at the homepage URL, not their storage paths.
const routes = new Map();
for (const file of fs.readdirSync(root, { recursive: true }).sort()) {
  if (!file.endsWith(".html")) continue;
  const [site, ...parts] = file.split(path.sep);
  const scene = site === "scenes";
  const host = site === "org" ? "lab.test" : "io.test";
  const url = "https://" + host + "/" + parts.join("/").replace(scene ? /[^/]+$/ : /index\.html$/, "");
  const id = parts.join("-").replace(/-?index\.html$|\.html$/, "");
  const home = !scene && /^([a-z]{2}-)?index\.html$/.test(parts.join("-"));
  const name = site === "org" ? "org" : home ? parts.with(-1, "home").join("-") : id;
  if (routes.has(name)) throw Error("Duplicate route " + name);
  routes.set(name, { file, url, name });
}
const pages = requested.length
  ? requested.map((name) => {
    if (!routes.has(name)) throw Error("No built page named " + name);
    return routes.get(name);
  })
  : [...routes.values()];

// Cold page estimate using one request per URL, gzip for text and original
// bytes for precompressed media/fonts. No HTTP overhead or opt-in downloads.
const sizes = new Map();
function weight(resources) {
  let raw = 0, gzipCode = 0, transfer = 0;
  for (const file of resources) {
    if (!sizes.has(file)) {
      const bytes = fs.readFileSync(file);
      const compressed = /\.(html|js|css|svg|json)$/.test(file) ? gzipSync(bytes).length : bytes.length;
      sizes.set(file, { bytes: bytes.length, compressed });
    }
    const size = sizes.get(file);
    raw += size.bytes;
    transfer += size.compressed;
    if (/\.(html|css|js)$/.test(file)) gzipCode += size.compressed;
  }
  return { raw, gzipCode, transfer, resources: resources.size };
}

function audit() {
  const errors = [], ids = new Set();
  const all = document.querySelectorAll("*");
  for (const selector of ["h1", "main"]) {
    if (document.querySelectorAll(selector).length !== 1) errors.push("Expected one " + selector);
  }
  if (!document.title || !document.documentElement.lang) errors.push("Missing title or language");
  if (document.documentElement.scrollWidth > innerWidth) errors.push("Horizontal page overflow");
  for (const el of all) {
    if (el.id && ids.has(el.id)) errors.push("Duplicate id " + el.id);
    if (el.id) ids.add(el.id);
    for (const attr of ["aria-controls", "aria-labelledby", "aria-describedby", "for"]) {
      for (const id of el.getAttribute(attr)?.split(/\s+/) ?? []) {
        if (!document.getElementById(id)) errors.push("Missing " + attr + " target " + id);
      }
    }
    if (el.matches("img:not([alt])")) errors.push("No alt attribute on " + el.src);
    if (!(el instanceof HTMLElement) || !el.checkVisibility() || el.closest(".coast,.sr,.skip,.fan,.study")) continue;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const name = el.tagName + "." + el.className;
    if (rect.left < -1 || rect.right > innerWidth + 1) errors.push("Outside viewport " + name);
    if (
      el.clientWidth && el.scrollWidth > el.clientWidth + 2 && !el.matches("textarea,input,thead,.claim-name") &&
      ["clip", "hidden"].includes(getComputedStyle(el).overflowX)
    ) errors.push("Clipped " + name);
  }
  return { elements: all.length, height: document.documentElement.scrollHeight, errors };
}

// CDP's full-page capture can change the aspect ratio and swap the hero
// artwork, causing a second download or a canceled request. The
// homepage has no sticky elements, so stitch real viewport captures instead.
async function scenePage(page, height) {
  const { width, height: rows } = page.viewportSize();
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += rows) {
    const top = await page.evaluate((y) => {
      scrollTo({ top: y, behavior: "instant" });
      return scrollY;
    }, y);
    const tile = PNG.sync.read(await page.screenshot({ animations: "disabled" }));
    // The last viewport can overlap the preceding one at the end of the page.
    tile.data.copy(png.data, 4 * width * y, 4 * width * (y - top));
  }
  await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
  return PNG.sync.write(png, { deflateLevel: 3, filterType: 0 });
}

// Chromium may truncate tall images past the GPU's texture size. Capture
// vertical tiles in one coordinate space, without scrolling sticky elements.
async function fullPage(page, session, height) {
  const width = page.viewportSize().width;
  if (await page.locator(".opening").count()) return scenePage(page, height);
  const capture = async (y, rows) => {
    const clip = { x: 0, y, width, height: rows, scale: 1 };
    const { data } = await session.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip });
    return Buffer.from(data, "base64");
  };
  if (height < 16000) return capture(0, height);
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 6400) {
    const rows = Math.min(6400, height - y);
    const part = PNG.sync.read(await capture(y, rows));
    if (part.width !== width || part.height !== rows) throw Error("Incomplete tile");
    part.data.copy(png.data, 4 * width * y);
  }
  return PNG.sync.write(png, { deflateLevel: 3, filterType: 0 });
}

const reference = process.env.REFERENCE;
const differences = [], reports = [];
function save(file, data, width, height) {
  if (data.readUInt32BE(16) !== width || data.readUInt32BE(20) !== height) throw Error("Unexpected PNG size " + file);
  fs.writeFileSync(path.join(out, file), data);
  if (reference && !data.equals(fs.readFileSync(path.join(reference, file)))) differences.push(file);
}

// Check the interactive layouts too. Use the same local requests, CSP and
// error listeners as the initial load, without contacting any live service.
async function exercise(page, route, group, errors) {
  const feature = route.name.replace(/^(ru|zh)-/, "");
  if (!["home", "teams", "docs", "showcase", "compare"].includes(feature)) return 0;
  await page.emulateMedia({ reducedMotion: "reduce" });
  let states = 0;
  async function check(selector) {
    await page.locator(selector).waitFor({ state: "visible", timeout: 5000 });
    for (const issue of (await page.evaluate(audit)).errors) errors.push(selector + ": " + issue);
    states++;
  }
  if (feature === "teams") {
    for (const [key, month] of [["Home", "—"], ["End", "2"]]) {
      for (const id of ["seats", "workflows", "depth", "month"]) await page.locator("#" + id).press(key);
      if (await page.locator("[data-break]").textContent() !== month) errors.push("Unexpected break-even month");
      await check("#economics .estimate");
    }
    await page.locator("#economics summary").click();
    await check("#economics table");
  } else if (feature === "docs") {
    const drawer = page.locator(".docs-toggle");
    if (await drawer.isVisible()) await drawer.click();
    const search = page.locator("#docs-search");
    await search.fill("/COMPACT");
    await check('.docs-nav a[href="#commands"]');
    await search.press("Enter");
    await check("#commands h3:focus");
    for (const id of ["quickstart", "shore", "cora", "studio", "shortcuts", "appliances", "troubleshooting"]) {
      if (await drawer.isVisible()) await drawer.click();
      await page.locator(`.docs-nav a[href="#${id}"]`).click();
      await check("#" + id + " h2:focus");
      // Print once per language. A dark screen should still yield a light guide.
      if (group === "desktop-dark") {
        await page.emulateMedia({ media: "print" });
        if (await page.locator(".docs-reader article:visible").count() !== 1 || !await page.locator("#" + id).isVisible()) {
          errors.push("Wrong guide in print: " + id);
        }
        const chrome = ".top:visible,.foot:visible,.docs-nav:visible,.docs-pager:visible,.docs-copy:visible";
        if (await page.locator(chrome).count()) errors.push("Controls in print: " + id);
        for (const format of ["A4", "Letter"]) {
          const file = route.name + "-" + id + "-" + format + ".pdf";
          const pdf = await page.pdf({ format, printBackground: true, path: path.join(out, file) });
          if (pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length !== 1) errors.push("Check pagination of " + file);
        }
        await page.emulateMedia({ media: "screen" });
      }
    }
  } else if (feature === "compare" || feature === "showcase") {
    const selected = async (id) => {
      const tab = `[role=tab][aria-controls="${id}"][aria-selected=true][tabindex="0"]:focus`;
      if (!await page.locator(tab).count() || await page.locator("[role=tab][aria-selected=true]").count() !== 1) {
        errors.push("Wrong selection or focus for " + id);
      }
      if (await page.locator("[role=tabpanel]:visible").count() !== 1) errors.push("Panel count for " + id);
    };
    if (feature === "compare") {
      await page.locator("#choose-close").focus();
      for (const [key, id] of [
        ["", "close"], ["ArrowLeft", "local"], ["Home", "close"], ["ArrowRight", "pair"], ["End", "local"], ["click", "pair"],
      ]) {
        if (key === "click") await page.locator("#choose-pair").click();
        else if (key) await page.keyboard.press(key);
        await selected("trace-" + id);
        await check("#trace-" + id + " .trace-notes a");
      }
    } else {
      const previews = {
        shore: ["route-answer", "cover-answer"], island: [],
        studio: ["kit-role", "iris-role"], workbench: ["cover-print", "route-print"],
      };
      const modes = [["navy", "desktop"], ["daylight", "desktop"], ["daylight", "phone"], ["navy", "phone"]];
      let previous = "shore";
      for (const [id, choices] of Object.entries(previews)) {
        const tab = page.locator("#view-" + previous);
        if (id === "shore") await tab.focus();
        else await tab.press("ArrowRight");
        await selected(id);
        previous = id;
        let active = 0, desktopWidth;
        for (const [theme, device] of modes) {
          await page.locator(`[data-theme="${theme}"]`).click();
          await page.locator(`[data-device="${device}"]`).click();
          const width = await page.locator(".surface-stage").evaluate((stage, [theme, device]) => {
            const pressed = document.querySelectorAll(".surface-tools [aria-pressed=true]");
            const matches = stage.dataset.scheme === theme && stage.dataset.viewport === device &&
              getComputedStyle(stage).colorScheme === (theme === "navy" ? "dark" : "light") &&
              pressed.length === 2 && pressed[0].dataset.theme === theme && pressed[1].dataset.device === device;
            return matches ? stage.querySelector(".surface-frame").offsetWidth : 0;
          }, [theme, device]);
          if (device === "desktop") desktopWidth = width;
          if (!width || device === "phone" && width >= desktopWidth) errors.push(`Preview mismatch: ${id} ${theme} ${device}`);
          // Check the retained choice, then switch to its alternative.
          for (const change of [false, true]) {
            if (change) {
              active = 1 - active;
              const control = choices.length ? `[aria-controls="${choices[active]}"]` : "#island summary";
              await page.locator(control).press("Enter");
            }
            if (choices.length) {
              const pressed = page.locator(`#${id} [aria-pressed=true]`);
              if (await pressed.count() !== 1 || await pressed.getAttribute("aria-controls") !== choices[active]) {
                errors.push("Wrong choice in " + id);
              }
              if (await page.locator("#" + choices[1 - active]).isVisible()) errors.push("Multiple choices in " + id);
              await check("#" + choices[active]);
            } else await check(active ? "#island details:not([open]) summary" : "#island details[open] .surface-job:first-of-type");
          }
        }
        // At narrow widths the Island's desktop cap gives way to the available
        // space. The phone frame should still be smaller than the desktop one.
        if (id === "island" && group.startsWith("mobile-")) {
          const viewport = page.viewportSize();
          const frame = page.locator(".surface-frame");
          for (const width of [320, 375]) {
            await page.setViewportSize({ ...viewport, width });
            await page.locator('[data-device="desktop"]').click();
            await check("#island details[open] .surface-job:first-of-type");
            const desktop = await frame.evaluate((el) => el.offsetWidth);
            await page.locator('[data-device="phone"]').click();
            await check("#island details[open] .surface-job:first-of-type");
            const phone = await frame.evaluate((el) => el.offsetWidth);
            if (phone >= desktop) errors.push("Island phone width at " + width);
          }
          await page.setViewportSize(viewport);
        }
      }
    }
  } else {
    const story = page.locator("#day-with-cora");
    await story.locator("#day-desktop").focus();
    for (const id of ["day-morning", "day-helpers", "day-approval", "day-delivery"]) {
      if (id === "day-delivery") await story.locator("[data-day-approve]").click();
      else if (id !== "day-morning") await page.keyboard.press("ArrowRight");
      await check("#" + id + ":not([inert])");
      if (await story.locator('[role="tab"]:focus').getAttribute("aria-controls") !== id) errors.push("Lost focus");
      if (await story.evaluate((el) => el.getAnimations({ subtree: true }).length)) errors.push("Motion in " + id);
    }
    await page.keyboard.press("ArrowLeft");
    await check("#day-approval:not([inert])");
  }
  await page.emulateMedia({ reducedMotion: null });
  return states;
}

async function review(browser, device, colorScheme, queue) {
  const viewport = viewports[device];
  const mobile = device !== "desktop";
  const group = device + "-" + colorScheme;
  const page = await browser.newPage({
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    colorScheme,
    serviceWorkers: "block",
  });
  const session = await page.context().newCDPSession(page);
  const errors = [], resources = new Set();
  let route;
  page.on("requestfailed", (request) => errors.push(request.url() + " " + request.failure()?.errorText));
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push(response.status() + " " + response.url());
  });
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text().slice(0, 200));
  });
  // No server or external network. Serve only built files with the site's
  // script/style limits, and require explicit interaction to load any video.
  await page.route("**/*", async (request) => {
    const url = new URL(request.request().url());
    const site = url.hostname === "io.test" ? "home" : "org";
    const subpath = url.href === route.url ? route.file : site + url.pathname;
    const file = path.resolve(root, subpath);
    if (
      !["io.test", "lab.test"].includes(url.host) || !file.startsWith(root + path.sep) ||
      !fs.existsSync(file) || !fs.statSync(file).isFile() || /\.(mp4|webm)$/.test(file)
    ) {
      errors.push("Unexpected request " + url.href);
      return request.abort();
    }
    resources.add(file);
    const scripts = route.name === "old" ? "" : "script-src 'self'; connect-src 'self'; ";
    const policy = "default-src 'none'; " + scripts +
      "style-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    await request.fulfill({ path: file, headers: { "Content-Security-Policy": policy } });
  });

  while (queue.length) {
    route = queue.shift();
    errors.length = 0;
    resources.clear();
    // Previous interactions should not leave a hover highlight in the next capture.
    await page.mouse.move(0, 0);
    await page.goto(route.url);
    // Unlike Io, the lab starts in Navy regardless of the OS preference.
    if (route.name === "org" && colorScheme === "light") {
      await page.locator("#theme").evaluate((button) => button.click());
    }
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].filter((img) => img.loading !== "lazy").map((img) => img.decode()));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const initialTransfer = weight(resources).transfer;
    if (route.name !== "old") {
      await page.keyboard.press("Tab");
      if (!(await page.locator(".skip:focus-visible").count())) errors.push("First Tab missed skip link");
      await page.evaluate(() => document.activeElement.blur());
    }
    await page.evaluate(async () => {
      for (const image of document.querySelectorAll("img[loading=lazy]")) {
        image.scrollIntoView({ behavior: "instant" });
        await image.decode();
      }
    });
    if (await page.locator(".brief").count()) {
      await page.evaluate(() => document.querySelector(".handoff").scrollIntoView({ behavior: "instant" }));
      await page.locator(".brief").waitFor({ timeout: 8000 });
    }
    await page.evaluate(async () => {
      scrollTo({ top: 0, behavior: "instant" });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const layout = await page.evaluate(audit);
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const controls = nodes.filter((node) =>
      !node.ignored &&
      ["button", "link", "tab", "textbox", "searchbox", "slider", "combobox", "checkbox", "radio", "DisclosureTriangle"].includes(
        node.role.value,
      )
    );
    for (const node of controls) if (!node.name?.value.trim()) errors.push("Unnamed " + node.role.value);

    const base = route.name + "-" + group;
    save(base + ".png", await page.screenshot({ animations: "disabled" }), viewport.width, viewport.height);
    save(base + "-full.png", await fullPage(page, session, layout.height), viewport.width, layout.height);

    if (route.name !== "old") {
      await page.locator(".skip").press("Enter");
      if (!(await page.locator("main:focus").count())) errors.push("Skip link missed main");
    }
    const states = await exercise(page, route, group, errors);
    const entry = {
      route: route.name, group, ...layout, controls: controls.length, states, initialTransfer, ...weight(resources),
    };
    for (const [key, limit] of Object.entries(limits)) if (entry[key] > limit) errors.push(key + " over " + limit);
    entry.errors.push(...errors);
    if (entry.errors.length) console.error(entry);
    reports.push(entry);
    await page.goto("about:blank");
  }
  await page.close();
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ["--disable-gpu"] });
  try {
    const workers = [];
    for (const device of Object.keys(viewports)) {
      for (const mode of ["dark", "light"]) {
        const queue = [...pages];
        for (let i = 0; i < Math.min(2, pages.length); i++) workers.push(review(browser, device, mode, queue));
      }
    }
    await Promise.all(workers);
  } finally {
    await browser.close();
    reports.sort((a, b) => (a.route + a.group).localeCompare(b.route + b.group));
    fs.writeFileSync(path.join(out, "audit.json"), JSON.stringify(reports, null, 2) + "\n");
  }
  const stats = {
    pages: pages.length,
    layouts: reports.length,
    interactiveStates: reports.reduce((total, item) => total + item.states, 0),
    screenshots: reports.length * 2,
    failures: reports.filter((item) => item.errors.length).length,
    limits,
    viewports,
    maxima: Object.fromEntries(["raw", "gzipCode", "initialTransfer", "transfer", "elements", "height"].map((key) => {
      const record = reports.reduce((a, b) => a[key] > b[key] ? a : b);
      return [key, [record[key], record.route, record.group]];
    })),
    reference,
    differences: differences.sort(),
  };
  fs.writeFileSync(path.join(out, "verification.json"), JSON.stringify(stats, null, 2) + "\n");
  console.log({ ...stats, differences: reference ? differences.length : undefined });
  if (stats.failures || reports.length !== Object.keys(viewports).length * 2 * pages.length) process.exitCode = 1;
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
