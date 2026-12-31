// Offline lab QA. Build site/dist, put playwright-core on NODE_PATH and run
// CHROMIUM=/path/to/chromium PRINT=1 node site/review-org.cjs site/.review/lab
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");

const out = process.argv[2];
if (!out) throw Error("Provide an output directory");
fs.mkdirSync(out, { recursive: true });
const root = path.resolve("site/dist/org");
const origin = "https://lab.test";
const policy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const sizes = { desktop: [1440, 900], laptop: [1280, 800], tablet: [1024, 768], mobile: [390, 844] };

// Look at the text itself. The artwork can intentionally extend beyond its container.
function layout() {
  const errors = [];
  if (document.documentElement.scrollWidth > innerWidth) errors.push("Page overflow");
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const labels = [];
  const pill = document.querySelector(".signal").getBoundingClientRect();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!node.textContent.trim() || !parent.checkVisibility() || parent.closest(".skip,.sr,svg,script,style")) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (!rect.width || !rect.height) continue;
      if (rect.left < -1 || rect.right > innerWidth + 1) errors.push("Offscreen: " + node.textContent.trim());
      const label = parent.closest(".star");
      if (!label) continue;
      if (rect.bottom >= pill.top) errors.push("Status overlaps " + label.innerText);
      for (const [other, box] of labels) {
        if (
          other !== label && rect.left < box.right && rect.right > box.left && rect.top < box.bottom &&
          rect.bottom > box.top
        ) {
          errors.push("Overlapping labels: " + other.innerText + " / " + label.innerText);
        }
      }
      labels.push([label, rect]);
    }
  }
  return errors;
}

async function review(browser, device, daylight) {
  const [width, height] = sizes[device];
  const touch = device === "mobile" || device === "tablet";
  const name = device + (daylight ? "-daylight" : "-navy");
  const file = (suffix) => path.join(out, name + suffix);
  const page = await browser.newPage({
    viewport: { width, height },
    isMobile: touch,
    hasTouch: touch,
    serviceWorkers: "block",
    // A light system preference must still start in Navy.
    colorScheme: daylight ? "dark" : "light",
  });
  page.setDefaultTimeout(5000);
  const result = { name, width, height, screenshots: 0, errors: [] };
  const { errors } = result;
  async function capture(suffix, options = {}) {
    await page.screenshot({ path: file(suffix + ".png"), animations: "disabled", ...options });
    result.screenshots++;
  }
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("requestfailed", (req) => errors.push(req.url() + " " + req.failure()?.errorText));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const local = path.resolve(root, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
    if (
      url.origin !== origin || !local.startsWith(root + path.sep) ||
      !fs.statSync(local, { throwIfNoEntry: false })?.isFile()
    ) {
      errors.push("Unexpected request " + url.href);
      return route.abort();
    }
    return route.fulfill({ path: local, headers: { "Content-Security-Policy": policy } });
  });
  try {
    await page.goto(origin);
    await page.evaluate(() => document.fonts.ready);
    const toggle = page.locator("#theme");
    const checkTheme = async (light) => {
      assert.equal(await toggle.getAttribute("aria-pressed"), String(light));
      const tint = await page.locator('meta[name="theme-color"]').getAttribute("content");
      assert.equal(
        tint,
        await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--sky").trim()),
      );
      assert.equal(
        await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
        light ? "light" : "dark",
      );
    };
    await checkTheme(false);
    await page.keyboard.press("Tab");
    assert.equal(await page.locator(".skip:focus-visible").count(), 1, "Skip link must be first");
    if (daylight) await toggle.click();
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.activeElement.blur());
    await checkTheme(daylight);
    await capture("");
    await capture("-full", { fullPage: true });
    errors.push(...await page.evaluate(layout));
    const session = await page.context().newCDPSession(page);
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const controls = nodes.filter((n) => !n.ignored && ["button", "link", "DisclosureTriangle"].includes(n.role.value));
    result.controls = controls.length;
    for (const node of controls) if (!node.name?.value.trim()) errors.push("Unnamed " + node.role.value);

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.locator(".skip").press("Enter");
    assert.equal(await page.locator("main:focus").count(), 1, "Skip link missed main");
    const chart = page.locator(".observatory");
    const stars = chart.locator("button.star");
    const signal = page.locator("#signal");
    // On small screens the signal floats below the chart's SVG.
    const captureChart = async (suffix) => {
      const clip = await chart.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const bottom = Math.max(box.bottom, el.querySelector(".signal").getBoundingClientRect().bottom);
        return {
          x: box.left + scrollX - 12,
          y: box.top + scrollY - 12,
          width: box.width + 24,
          height: bottom - box.top + 24,
        };
      });
      await capture(suffix, { fullPage: true, clip });
    };
    assert.equal(await stars.count(), 5);
    await chart.scrollIntoViewIfNeeded();
    const initial = await signal.innerText();
    const next = stars.nth(1);
    await next.hover();
    assert.equal(await signal.innerText(), await next.getAttribute("data-example"), "Hover did not preview a star");
    assert(
      await next.evaluate((el) => el.matches(".lit[aria-pressed=false]")),
      "Preview must leave the selection in place",
    );
    await captureChart("-hover");
    await page.mouse.move(0, 0);
    assert.equal(await signal.innerText(), initial, "Hover changed the selection");
    // Choose another star, then leave the chart so the hover style cannot mask the selection.
    const choice = stars.last();
    if (touch) await choice.tap();
    else await choice.click();
    await page.mouse.move(0, 0);
    assert.equal(await choice.getAttribute("aria-pressed"), "true");
    assert.equal(await signal.innerText(), await choice.getAttribute("data-example"), "Selection did not persist");
    await captureChart("-selected");
    await stars.first().press("Home");
    const messages = new Set();
    for (let i = 0; i < 5; i++) {
      if (i) await page.keyboard.press("ArrowRight");
      assert.equal(await chart.locator(".star[aria-pressed=true]").count(), 1);
      assert.equal(await chart.locator(".star.lit").count(), 1);
      assert(
        await stars.nth(i).evaluate((el) => el.matches('.lit:focus-visible[aria-pressed="true"]')),
        "Wrong focus at " + i,
      );
      const text = await signal.innerText();
      assert.equal(text, await stars.nth(i).getAttribute("data-example"));
      messages.add(text);
      errors.push(...await page.evaluate(layout));
    }
    assert.equal(messages.size, 5, "Expected five different signals");
    await page.keyboard.press("Home");
    assert(await stars.first().evaluate((el) => el.matches(":focus")));
    await page.keyboard.press("End");
    assert(await stars.last().evaluate((el) => el.matches(":focus")));
    assert.equal(await chart.evaluate((el) => el.getAnimations({ subtree: true }).length), 0, "Motion in reduced mode");

    const menu = page.locator('button[aria-controls="sections"]');
    if (await menu.isVisible()) {
      await page.evaluate(() => scrollTo(0, 0));
      await menu.press("Enter");
      assert(await page.locator("#sections a").first().evaluate((el) => el.matches(":focus")));
      await capture("-menu");
      await page.keyboard.press("Escape");
      assert.equal(await menu.getAttribute("aria-expanded"), "false");
      assert(await menu.evaluate((el) => el.matches(":focus")));
    }
    for (const id of ["work", "principles", "research"]) {
      const link = page.locator('#sections a[href="#' + id + '"]');
      if (!await link.isVisible()) {
        await menu.press("Enter");
        assert.equal(await menu.getAttribute("aria-expanded"), "true");
      }
      await link.click();
      assert.equal(new URL(page.url()).hash, "#" + id);
      assert(
        await page.locator("#" + id).evaluate((el) => el.getBoundingClientRect().top < innerHeight),
        "Missed " + id,
      );
    }
    const pillars = page.locator("#principles details");
    result.pillars = await pillars.count();
    assert.equal(result.pillars, 4);
    for (const pillar of await pillars.all()) {
      const summary = pillar.locator("summary");
      await summary.press("Enter");
      assert(await pillar.locator("p").isVisible());
      errors.push(...await page.evaluate(layout));
      await summary.press("Space");
    }
    await toggle.press("Space");
    await checkTheme(!daylight);
    await toggle.press("Enter");
    await checkTheme(daylight);
    // At narrow widths the status can wrap and some labels move below their star.
    if (device === "mobile") {
      for (const narrow of [320, 340, 370, 371, 375]) {
        await page.setViewportSize({ width: narrow, height });
        for (const star of await stars.all()) {
          await star.focus();
          for (const error of await page.evaluate(layout)) errors.push(narrow + "px " + error);
        }
      }
    }
    if (process.env.PRINT === "1" && name === "desktop-navy") {
      for (const format of ["A4", "Letter"]) {
        const pdf = await page.pdf({ path: file("-" + format + ".pdf"), format, printBackground: true });
        assert.equal(pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length, 2, "Check pagination on " + format);
      }
    }
  } catch (err) {
    errors.push(err.stack);
  } finally {
    await page.close();
  }
  if (errors.length) console.error(name, errors);
  return result;
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ["--disable-gpu"] });
  try {
    const runs = await Promise.all(
      Object.keys(sizes).flatMap((device) => [false, true].map((light) => review(browser, device, light))),
    );
    const failures = runs.filter((r) => r.errors.length).length;
    fs.writeFileSync(path.join(out, "audit.json"), JSON.stringify(runs, null, 2) + "\n");
    console.log({ layouts: runs.length, screenshots: runs.reduce((sum, r) => sum + r.screenshots, 0), failures });
    if (failures) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
