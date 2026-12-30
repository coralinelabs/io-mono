// Offline UI checks. See README.md for prerequisites. No app test hooks ship to production.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { chromium } = require("playwright-core");
const { checkContrast } = require("./contrast.cjs");
const { checkFrame } = require("./frame_checks.cjs");

const origin = "https://fixture.invalid";
const build = path.resolve(process.env.IO_BUILD || path.join(__dirname, "../dist"));
const output = path.resolve(process.env.IO_SHOTS || path.join(__dirname, "../.screenshots"));
const sizes = { 1440: 900, 1024: 768, 390: 844 };
const app = path.join(__dirname, "..");
const appJS = fs.readFileSync(path.join(build, "app.js"), "utf8");
const prefix = appJS.match(/^var __INSTALLER_SHA256__=[^\n]+\nvar __IO_SITE__=[^\n]+\n/)?.[0];
assert(prefix, "Point IO_BUILD at a served app bundle");
const fixture = prefix + execFileSync("deno", [
  "bundle",
  "--no-remote",
  "--config",
  "deno.json",
  "--frozen",
  "--platform",
  "browser",
  "--format",
  "iife",
  "--minify",
  "scripts/entry.js",
], { cwd: app, maxBuffer: 5_000_000, encoding: "utf8" });

const gallery = [
  "setup",
  "connect",
  "pairing",
  "welcome",
  "away",
  "chat",
  "team",
  "shortcuts",
  "palette",
  "lookup",
  "library",
  "matches",
  "tray",
  "reading",
  "drop",
  "voice",
  "streaming",
  "resized",
  "approval",
  "question",
  "destination",
  "longchoice",
  "longfiles",
  "studio",
  "inspect",
  "island",
  "files",
  "brief",
  "report",
  "json",
  "image",
  "csv",
  "code",
  "diff",
  "split",
  "activity",
  "locked",
  "offline",
  "reconnecting",
  "empty",
];
const flows = [
  "navigation",
  "artifacts",
  "graph",
  "decide",
  "search",
  "resize",
  "attach",
  "keys",
  "handoff",
  "inspector",
  "focus",
  "announce",
];
const files = {
  brief: "Brief.md",
  report: "Survey.md",
  json: "Zones.json",
  image: "Star.svg",
  csv: "palettes.csv",
  code: "print.ts",
  diff: "print.ts",
  split: "print.ts",
};

async function show(page, scene) {
  const click = (selector) => page.locator(selector).first().click();
  if (scene === "destination") await require("./interactions.cjs").openDestination(page);
  if (scene === "shortcuts") await page.locator("#ihead").press("?");
  if (scene === "away") await page.evaluate(() => globalThis.__away());
  if (scene === "team") await click("#idots");
  if (["tray", "reading", "voice"].includes(scene)) {
    // Valid silent 8-bit PCM for local playback. No microphone or external files.
    const wav = Buffer.alloc(44 + 8000 * 30, 128);
    wav.write("RIFF");
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(8000, 28);
    wav.writeUInt16LE(1, 32);
    wav.writeUInt16LE(8, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(wav.length - 44, 40);
    await page.locator("#file").setInputFiles([
      {
        name: "Shore notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from(
          "Low tide · 07:45\n\nBarnacles cover the upper rocks.\nIn the pools below, look for sea anemones and hermit crabs.\n\nLeave the shells where you find them.",
        ),
      },
      { name: "Survey.csv", mimeType: "text/csv", buffer: Buffer.from("Zone,Count\nUpper,14\nLower,7") },
      { name: "Field note.wav", mimeType: "audio/wav", buffer: wav },
    ]);
    await page.locator(".chip-open").nth(2).waitFor();
    if (scene === "reading") await click(".chip-open");
    if (scene === "voice") {
      await page.locator(".chip-open").nth(2).click();
      await click(".attachment-play");
      await page.waitForSelector(".attachment-play[data-state=playing]");
    }
  }
  if (scene === "drop") {
    await page.evaluate(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["Notes"], "notes.txt"));
      document.querySelector("#composer").dispatchEvent(new DragEvent("dragenter", { bubbles: true, dataTransfer }));
    });
    await page.waitForSelector("#composer.dropping");
  }
  if (scene === "streaming") await page.waitForSelector(".b.live .say p");
  if (scene === "library" || scene === "matches") {
    await click("#ihead");
    await click('[data-enter="Field guide"]');
    await click('#face-open [data-file$="Brief.md"]');
    await page.waitForSelector(".doc h1");
    await click("#ihead");
    await page.keyboard.press("Control+Shift+f");
    await page.waitForSelector("#library-input:focus");
    if (scene === "matches") {
      await page.fill("#library-input", "guide");
      await page.waitForSelector(".library-body mark");
    }
    await click(".library-pin");
    await page.waitForSelector('.library-pin[aria-pressed="true"]');
  }
  if (["palette", "question", "longchoice"].includes(scene)) await page.waitForSelector('.ask .q-o[data-armed="1"]');
  if (scene === "palette" || scene === "lookup") {
    await page.keyboard.press("Control+k");
    await page.waitForSelector("#palette-input:focus");
    if (scene === "lookup") await page.fill("#palette-input", "Brief");
  }
  if (scene === "studio" || scene === "inspect") {
    await click("#choose-model");
    await click("[data-mp-prefs]");
    await page.waitForSelector(".gs-window .gs-lead");
    if (scene === "inspect") {
      await click('[data-seat="read"]');
      await page.waitForSelector("#gs-role");
    }
  }
  if (Object.hasOwn(files, scene) || ["activity", "files", "island", "empty", "resized", "longfiles"].includes(scene)) {
    await click("#ihead");
    if (scene === "activity") {
      await click("[data-workbench=activity]");
      await page.waitForSelector(".timeline .step-duration");
    } else if (scene === "empty") {
      await click("[data-workbench=preview]");
      await page.waitForSelector("#work-supplement button");
    } else if (scene !== "island") {
      await click('[data-enter="Field guide"]');
      await page.waitForSelector('#face-open [data-file$="Brief.md"]');
    }
  }
  if (scene === "resized") {
    await click('#face-open [data-file$="Brief.md"]');
    await page.waitForSelector(".doc h1");
    const grip = page.locator("#bench-grip");
    if (await grip.isVisible()) {
      await grip.press("ArrowRight");
      await grip.press("ArrowRight");
    }
  }
  if (Object.hasOwn(files, scene)) {
    await click('#face-open [data-file$="' + files[scene] + '"]');
    await page.waitForSelector(".preview-modes");
    if (scene === "image") await page.locator(".vimg img").evaluate((image) => image.decode());
    if (scene === "json") {
      await click('[data-json="expand"]');
      await page.waitForSelector(".json-row:visible .json-label");
    }
    if (scene === "csv") {
      await click("[data-csv=stats]");
      await click(".csv thead th:nth-child(2) button");
    }
    if (scene === "diff" || scene === "split") {
      await page.evaluate(() => globalThis.__diff());
      await page.waitForSelector(".inline-diff .cl.del");
      if (scene === "split") await click("[data-diff=split]");
    }
  }
  if (scene === "approval") await page.waitForSelector('.ask [data-press="run"][data-armed="1"]');
  const ready = {
    destination: '.destination [data-context][data-armed="1"]',
    connect: '.g-connect [data-request][data-armed="1"]:visible',
    pairing: ".g-approve .g-code",
    shortcuts: "#shortcuts-close:focus",
    welcome: "#hello",
    away: "#arrival",
    chat: ".turn .b",
    team: "#agent-panel:popover-open",
    palette: "#palette-results .palette-item",
    lookup: "#palette-results .palette-detail",
    island: "#workbench",
    brief: ".doc h1",
    report: ".markdown-outline select",
    json: ".json-tree",
    csv: "#csv-summary dd",
    code: ".code .kw",
    split: ".diff-split",
    locked: ".g-approved",
    offline: "#app[data-link=away]",
    reconnecting: "#app[data-link=connecting]",
  };
  if (ready[scene]) await page.waitForSelector(ready[scene]);
  await page.mouse.move(0, 0);
}

const locales = { en: "en-US", ru: "ru-RU", zh: "zh-CN" };

async function capture(browser, width, mode, scene, lang) {
  const name = [scene, width, mode, lang].join("-");
  const context = await browser.newContext({
    viewport: { width, height: sizes[width] },
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
    colorScheme: "light",
    locale: locales[lang],
    timezoneId: "UTC",
    offline: true,
    serviceWorkers: "block",
    hasTouch: width === 390,
    isMobile: width === 390,
    acceptDownloads: true,
  });
  const errors = [];
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.clock.setFixedTime(new Date("2026-07-17T16:32:00Z"));
    await page.addInitScript((light) => {
      if (light) localStorage.setItem("io-app.bg", "light");
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: (s) => {
            globalThis.__copied = s;
            return Promise.resolve();
          },
        },
      });
    }, mode === "light");
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      const local = path.resolve(build, "." + decodeURIComponent(url.pathname));
      if (url.origin !== origin || !local.startsWith(build + path.sep) || !fs.existsSync(local)) {
        errors.push("Unexpected request " + url.pathname);
        return route.abort();
      }
      if (url.pathname === "/app.js" && scene !== "setup") {
        return route.fulfill({ body: fixture, contentType: "application/javascript" });
      }
      return route.fulfill({ path: local });
    });
    const scenario = {
      handoff: "connect",
      focus: "destination",
      announce: "streaming",
      navigation: "timeline",
      decide: "question",
      palette: "question",
      empty: "nopreview",
    }[scene] || scene;
    await page.goto(origin + "/index.html?scene=" + encodeURIComponent(scenario));
    if (scene === "setup") await page.waitForSelector(".g-card");
    else await page.waitForFunction(() => globalThis.__fixtureReady);
    assert.equal(await page.getAttribute("html", "data-bg"), mode);
    assert.equal(await page.getAttribute("html", "lang"), lang === "zh" ? "zh-Hans" : lang);
    if (flows.includes(scene)) {
      await require("./interactions.cjs").interact(page, scene, lang);
    } else {
      await show(page, scene);
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() =>
        new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      );
      await page.screenshot({ path: path.join(output, name + ".png") });
      if (scene === "diff" || scene === "split") {
        assert.equal(
          await page.locator("#face-file .vbody").evaluate((body) => body.scrollTop),
          0,
          "Diff controls clipped",
        );
      }
      if (scene === "tray") {
        assert(await page.locator("#chips").evaluate((el) => el.scrollHeight <= el.clientHeight + 1), "Tray clipped");
      }
      if (scene === "inspect" && width === 390) assert(await page.locator(".gs-canvas").isHidden());
      if (scene === "shortcuts" && width >= 1024) {
        assert(
          await page.locator("#shortcuts-list").evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
          "Shortcuts clipped",
        );
      }
      if (scene === "palette") {
        assert(
          await page.locator("#palette-results").evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
          "Palette clipped",
        );
      }
      const frame = await checkFrame(page, scene);
      const samples = await checkContrast(page, scene);
      console.log(name, frame.controls, "controls,", samples, "contrast samples");
    }
    assert.deepEqual(errors, []);
    if (flows.includes(scene)) console.log(name, "interaction passed");
  } catch (error) {
    throw new Error(name + " " + error.message + (errors.length ? " " + errors.join(" ") : ""));
  } finally {
    await context.close();
  }
}

async function main() {
  const all = [...gallery, ...flows];
  const scenes = process.argv.length > 2 ? process.argv.slice(2) : all;
  for (const scene of scenes) assert(all.includes(scene), "Unknown scene " + scene);
  const widths = process.env.IO_WIDTH ? [Number(process.env.IO_WIDTH)] : Object.keys(sizes).map(Number);
  const modes = process.env.IO_MODE ? [process.env.IO_MODE] : ["dark", "light"];
  const languages = process.env.IO_LANG ? [process.env.IO_LANG] : Object.keys(locales);
  for (const lang of languages) assert(Object.hasOwn(locales, lang), "Expected en, ru or zh");
  const jobs = [];
  for (const width of widths) {
    for (const mode of modes) {
      assert(sizes[width] && ["dark", "light"].includes(mode));
      for (const lang of languages) for (const scene of scenes) jobs.push([width, mode, scene, lang]);
    }
  }
  fs.mkdirSync(output, { recursive: true });
  const browser = await chromium.launch({
    executablePath: process.env.IO_CHROMIUM || undefined,
    args: ["--disable-background-networking", "--disable-dev-shm-usage", "--host-resolver-rules=MAP * ~NOTFOUND"],
  });
  const failures = [];
  const count = jobs.length;
  async function worker() {
    while (jobs.length) {
      const job = jobs.shift();
      try {
        await capture(browser, ...job);
      } catch (error) {
        failures.push(error.message);
        console.error("FAIL", error.message);
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: 4 }, worker));
  } finally {
    await browser.close();
  }
  console.log(count - failures.length, "passed,", failures.length, "failed");
  if (failures.length) process.exitCode = 1;
  else if (process.argv.length === 2 && !process.env.IO_WIDTH && !process.env.IO_MODE && !process.env.IO_LANG) {
    const template = fs.readFileSync(path.join(__dirname, "gallery.html"), "utf8");
    const html = template.replace("<!-- scenes -->", gallery.map((scene) => `<option>${scene}</option>`).join(""));
    fs.writeFileSync(path.join(output, "index.html"), html);
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
