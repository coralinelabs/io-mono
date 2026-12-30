import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { edgeCases } from "./edges.mjs";
import { inspectLab } from "../lab/lab_test.mjs";
import { inspectVrt } from "../vrt/inspector_test.mjs";
import { bundle } from "../server.mjs";

const viewport = { width: 1440, height: 900 };
const specimen = (page, id) => page.locator('[data-state-id="' + id + '"] .specimen-body');

// Inventory the visible controls at rest. A replacement at the same position (e.g. a
// redrawn card) still counts. State-transition assertions below cover dynamic controls.
function inventory() {
  const selector = "button,summary,textarea,input,select,a[href],[role=separator],[role=button],[role=switch]";
  const key = (el) => {
    const path = [];
    for (let n = el; n && !n.dataset.stateId; n = n.parentElement) {
      path.unshift(n.localName + ":" + [...n.parentElement.children].indexOf(n));
    }
    return el.closest("[data-state-id]").dataset.stateId + "/" + path.join("/");
  };
  const pending = new Set(
    [...document.querySelectorAll(".specimen-body :is(" + selector + ")")]
      .filter((el) => el.getClientRects().length && getComputedStyle(el).visibility === "visible").map(key),
  );
  const hit = (event) => {
    const control = event.target.closest(selector);
    if (control?.closest("[data-state-id]")) pending.delete(key(control));
  };
  for (const type of ["click", "input", "keydown", "change"]) document.addEventListener(type, hit, true);
  globalThis.unvisited = () => [...pending];
  return pending.size;
}

async function toolbar(page, url) {
  await page.goto(url);
  const frame = page.frameLocator("iframe");
  await frame.locator(".gallery-prefs").waitFor();
  const all = frame.locator("[data-state-id]");
  const total = await all.count();
  assert.ok(total >= 40);
  for (const button of await page.locator("[data-filter]").all()) {
    const section = await button.getAttribute("data-filter");
    if (!section) continue;
    await button.click();
    assert.equal(await frame.locator("section[data-section]").count(), 1);
    assert.equal(await frame.locator("section[data-section]").getAttribute("data-section"), section);
    for (const id of await all.evaluateAll((list) => list.map((el) => el.dataset.stateId))) {
      const isolate = frame.locator('[data-state-id="' + id + '"] .isolate');
      const count = await all.count();
      await isolate.click();
      assert.equal(await all.count(), 1, id);
      assert.equal(await all.getAttribute("data-state-id"), id);
      await isolate.click();
      assert.equal(await all.count(), count, id);
    }
  }
  await page.click('[data-filter=""]');
  assert.equal(await all.count(), total);
  await page.fill("#search", "markdown");
  assert.equal(await all.getAttribute("data-state-id"), "markdown");
  await page.fill("#search", "");
  await page.click("#inspect");
  assert.ok(await page.locator("#tokens").isVisible());
  await page.click("#tokens button");
  assert.ok(await page.locator("#tokens").isHidden());
  for (const [choice, bg] of [["daylight", "light"], ["navy", "dark"]]) {
    await page.selectOption("#theme", choice);
    assert.equal(await frame.locator("html").getAttribute("data-bg"), bg);
  }
  for (const width of ["320", "390", "834", "1280", "1440", ""]) {
    await page.selectOption("#viewport", width);
    assert.equal(await frame.locator("html").evaluate(() => innerWidth), Number(width) || viewport.width);
  }
  for (const lang of ["ru", "zh", "en"]) {
    await Promise.all([page.waitForURL("**/*lang=" + lang + "*"), page.selectOption("#language", lang)]);
    await frame.locator(".gallery-prefs").waitFor();
    assert.ok((await frame.locator("html").getAttribute("lang")).startsWith(lang));
  }
  return total;
}

async function picker(page, box) {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), box.locator(".c-icon").click()]);
  await chooser.setFiles({ name: "coast.csv", mimeType: "text/csv", buffer: Buffer.from("x,y\n1,2") });
  assert.equal(await box.locator(".chip-n").last().innerText(), "coast.csv");
}

async function conversations(page) {
  const welcome = specimen(page, "welcome");
  const input = welcome.locator("textarea");
  const drafts = new Set();
  for (const starter of await welcome.locator("#starters button").all()) {
    await starter.click();
    assert.ok(await input.evaluate((el) => el === document.activeElement));
    drafts.add(await input.inputValue());
    await input.fill("");
  }
  assert.equal(drafts.size, 3);
  assert.ok(await welcome.locator(".send").isDisabled());
  await picker(page, welcome);
  await welcome.locator(".chip-x").click();
  assert.ok(await welcome.locator(".send").isDisabled());
  await input.fill("Survey <high> water");
  await input.press("Shift+Enter");
  assert.ok((await input.inputValue()).endsWith("\n"));
  await welcome.locator(".send").click();
  assert.equal(await welcome.locator(".me").innerText(), "Survey <high> water");
  await welcome.locator(".cbtn").click();
  assert.ok(await welcome.locator(".hello").isVisible());

  const trace = specimen(page, "streaming");
  await trace.locator(".work-more").click();
  assert.equal(await trace.locator(".step:visible").count(), 4);
  await trace.locator(".work-more").click();
  assert.equal(await trace.locator(".step:visible").count(), 2);
  const play = trace.locator(".cbtn");
  const full = await trace.locator(".say").innerText();
  await play.click();
  await trace.locator(".say p").first().waitFor();
  await play.click();
  const partial = await trace.locator(".say").innerText();
  assert.ok(partial.length > 0 && partial.length < full.length);
  assert.equal(await play.innerText(), "Continue");
  await play.click();
  assert.equal(await play.innerText(), "Pause");

  const code = specimen(page, "markdown");
  await code.locator(".copy").click();
  await code.locator(".copy.done").waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await code.locator("pre").textContent());

  const queue = specimen(page, "queue");
  await queue.locator(".chip-x").last().click();
  await queue.locator(".chip-x").first().click();
  await picker(page, queue);
  await queue.locator("textarea").fill("Send readings");
  await queue.locator(".send").click();
  assert.equal(await queue.locator(".sending").count(), 3);
  assert.match(await queue.locator(".sending").last().innerText(), /Send readings.*coast\.csv/s);
  await queue.locator(".cbtn").click();
  assert.equal(await queue.locator(".sending").count(), 0);
  assert.deepEqual(await queue.locator(".on-way").allInnerTexts(), Array(3).fill("Delivered"));

  const retry = specimen(page, "retry"), reconnect = specimen(page, "reconnect");
  await retry.locator("summary").click();
  assert.match(await retry.locator(".quote").innerText(), /504/);
  for (const [box, pending] of [[retry, "Working"], [reconnect, "Reconnecting…"]]) {
    await box.locator("button").click();
    assert.equal(await box.locator("[role=status]").innerText(), pending);
  }
  for (const [box, success] of [[retry, "Report saved."], [reconnect, "Connected."]]) {
    await box.getByText(success, { exact: true }).waitFor();
    await box.locator("button").click();
    assert.notEqual(await box.locator("[role=status]").innerText(), success);
  }
}

async function csv(box) {
  const input = box.locator(".csv-filter input");
  const rows = box.locator("tbody tr");
  await input.fill("PiEr");
  assert.equal(await rows.count(), 2);
  await input.fill("No such station");
  assert.equal(await rows.count(), 0);
  await input.press("Escape");
  assert.equal(await rows.count(), 6);
  for (const [index, th] of (await box.locator("th").all()).entries()) {
    const cells = box.locator("tbody td:nth-child(" + (index + 1) + ")");
    const original = await cells.allInnerTexts();
    const sorted = [...original].sort((a, b) => index < 2 ? a.localeCompare(b) : Number(a) - Number(b));
    for (const expected of [sorted, [...sorted].reverse(), original]) {
      await th.locator("button").click();
      assert.deepEqual(await cells.allInnerTexts(), expected);
    }
    const grip = th.locator(".wb-grip");
    if (await grip.count()) {
      const width = await th.evaluate((el) => el.offsetWidth);
      await grip.press("ArrowRight");
      assert.ok(await th.evaluate((el) => el.offsetWidth) > width);
      await grip.press("ArrowLeft");
    }
  }
}

async function workbench(page) {
  const table = specimen(page, "csv");
  await csv(table);
  const grip = table.locator(".wb-grip").first();
  await grip.scrollIntoViewIfNeeded();
  const { x, y, width, height } = await grip.boundingBox();
  const before = await table.locator("th").first().evaluate((el) => el.offsetWidth);
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + 48, y + height / 2, { steps: 3 });
  await page.mouse.up();
  assert.ok(await table.locator("th").first().evaluate((el) => el.offsetWidth) > before + 20);

  const diff = specimen(page, "diff");
  const modes = diff.locator(".preview-modes button");
  await modes.last().click();
  assert.equal(await diff.locator(".wb-split .del").count(), 2);
  assert.equal(await diff.locator(".wb-split .add").count(), 2);
  await modes.first().click();
  assert.equal(await diff.locator(".wb-split").count(), 0);
  assert.match(await diff.locator(".inline-diff").innerText(), /limit = 3\.5/);

  const gallery = specimen(page, "carousel");
  const images = new Set();
  for (let i = 0; i < 6; i++) {
    await gallery.locator("img").evaluate((img) => img.decode());
    images.add(await gallery.locator("img").getAttribute("src"));
    await gallery.locator("button").last().click();
  }
  assert.equal(images.size, 6);
  assert.equal(await gallery.locator("nav span").innerText(), "1 / 6");
  await gallery.locator("button").first().click();
  assert.equal(await gallery.locator("nav span").innerText(), "6 / 6");

  const tree = specimen(page, "files");
  await tree.locator("summary").click();
  assert.equal(await tree.locator(".row:visible").count(), 0);
  await tree.locator("summary").click();
  for (const row of await tree.locator(".row").all()) {
    const name = await row.locator(".rn").innerText();
    await row.click();
    const preview = tree.locator(".wb-preview");
    assert.equal(await preview.getAttribute("aria-label"), name);
    if (name.endsWith(".csv")) await csv(preview);
    else assert.match(await preview.innerText(), name.endsWith(".md") ? /Morning survey/ : /export function peaks/);
    if (name.endsWith(".ts")) await page.keyboard.press("Escape");
    else await tree.locator(".wb-drawer button").first().click();
    assert.ok(await tree.locator(".wb-drawer").isHidden());
    assert.ok(await row.evaluate((el) => el === document.activeElement));
  }
}

async function decisions(page) {
  const pending = specimen(page, "pending");
  const check = pending.locator("[data-press=tick]");
  await check.click();
  assert.equal(await check.getAttribute("aria-checked"), "true");
  assert.match(await pending.locator("[data-press=run]").innerText(), /1 hour/);
  await check.click();
  assert.equal(await pending.locator("[data-press=run]").innerText(), "Run once");
  await pending.locator("[data-press=run]").click();
  assert.match(await pending.locator(".settled .ask-r").innerText(), /Approved/);
  await pending.locator(".replay").click();
  await pending.locator("[data-press=no]").click();
  assert.match(await pending.locator(".settled .ask-r").innerText(), /Not run/);
  for (const id of ["approved", "declined"]) {
    const box = specimen(page, id);
    await box.locator(".replay").click();
    assert.equal(await box.locator("[data-press]").count(), 3);
    await box.locator(id === "approved" ? "[data-press=no]" : "[data-press=run]").click();
    assert.match(await box.locator(".ask-r").innerText(), id === "approved" ? /Not run/ : /Approved/);
  }
  const question = specimen(page, "question");
  for (const format of ["CSV", "PDF"]) {
    await question.getByRole("radio", { name: format }).click();
    assert.equal(await question.locator('[aria-checked="true"]').innerText(), format);
    await question.locator("summary").click();
    assert.equal(await question.locator('[role="radio"]:visible').count(), 2);
    await question.locator(".replay").click();
  }
  await question.locator("[data-press=close]").click();
  assert.match(await question.locator(".ask-r").innerText(), /Closed without an answer/);
  await question.locator(".replay").click();
  await question.locator("input").fill("  ");
  await question.locator("form button").click();
  assert.ok(await question.locator("input").isVisible());
  await question.locator("input").fill("<b>JSON</b>");
  await question.locator("form button").click();
  assert.equal(await question.locator(".me").innerText(), "<b>JSON</b>");

  const helpers = specimen(page, "helpers");
  assert.equal(await helpers.locator(".wk.nested").count(), 2);
  assert.equal(await helpers.locator(".wk small").getByText("Failed").count(), 1);
  for (const pill of await specimen(page, "island").locator(".island").all()) {
    await pill.locator("button").click();
    assert.ok(await pill.locator("small").isVisible());
    await pill.locator("button").press("Escape");
    assert.ok(await pill.locator("small").isHidden());
  }
}

async function studio(page) {
  const map = specimen(page, "studio-map");
  const nodes = map.locator(".gs-node");
  assert.equal(await nodes.count(), 9);
  for (let i = 1; i <= 9; i++) {
    const node = nodes.nth(i % 9);
    await node.click();
    assert.equal(await node.getAttribute("aria-pressed"), "true");
    assert.equal(await map.locator("output").innerText(), await node.getAttribute("aria-label"));
  }
  await map.locator("[data-zoom=in]").click();
  await map.locator("[data-zoom=in]").click();
  const frame = map.locator(".gallery-canvas");
  await frame.scrollIntoViewIfNeeded();
  const { x, y, left } = await frame.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    for (let y = rect.top + 12; y < rect.bottom - 16; y += 12) {
      for (let x = rect.right - 24; x > rect.left + 130; x -= 12) {
        if (!document.elementFromPoint(x, y)?.closest("button")) return { x, y, left: el.scrollLeft };
      }
    }
    throw Error("No space for Studio pan");
  });
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 100, y, { steps: 4 });
  await page.mouse.up();
  assert.ok(await frame.evaluate((el) => el.scrollLeft) > left + 60);
  await map.locator("[data-zoom=out]").click();
  assert.equal(await map.locator("[data-zoom=reset]").innerText(), "125%");
  await map.locator("[data-zoom=reset]").click();
  assert.equal(await frame.evaluate((el) => el.scrollLeft), 0);
  assert.equal(await map.locator("[data-zoom=reset]").innerText(), "100%");

  const wizard = specimen(page, "onboarding");
  await wizard.locator("input").fill("12");
  await wizard.locator("button").click();
  assert.ok(await wizard.locator("input:invalid").isVisible());
  await wizard.locator("input").fill("harbor");
  await wizard.locator("button").click();
  assert.equal(await wizard.locator(".g-address").innerText(), "harbor.example");
  await wizard.locator("summary").click();
  assert.match(await wizard.locator(".g-cmd").innerText(), /DEMO/);
  await wizard.locator("[data-next]").click();
  assert.equal(await wizard.locator(".g-steps .done").count(), 3);
  for (const method of ["terminal", "agent"]) {
    await wizard.locator("[data-way=" + method + "]").click();
    assert.equal(await wizard.locator("[role=tabpanel]:visible").getAttribute("data-for"), method);
  }
  await wizard.locator("[data-restart]").click();
  assert.equal(await wizard.locator("input").inputValue(), "harbor");

  const pairing = specimen(page, "pairing");
  for (const [action, result] of [["approve", "Unlock your workspace"], ["expire", "Connection request expired"]]) {
    await pairing.locator("[data-" + action + "]").click();
    assert.equal(await pairing.locator("h1").innerText(), result);
    await pairing.locator("[data-repeat]").click();
    assert.match(await pairing.locator(".g-code").innerText(), /7142 5038 9276/);
  }

  const prefs = specimen(page, "preferences");
  const pixel = () => prefs.locator("canvas").evaluate((c) => [...c.getContext("2d").getImageData(3, 3, 1, 1).data]);
  const navy = await pixel();
  await prefs.locator("[data-mode=light]").click();
  assert.notDeepEqual(await pixel(), navy);
  await prefs.locator("[data-mode=system]").click();
  assert.deepEqual(await pixel(), navy);
  await prefs.locator("[data-mode=dark]").click();
  assert.equal(await prefs.locator("[data-mode][aria-pressed=true]").getAttribute("data-mode"), "dark");
  await prefs.locator(".dn").click();
  assert.equal(await prefs.locator("#gallery-device .fp").innerText(), "7142 5038 9276");
  await prefs.locator(".dn").click();
  assert.ok(await prefs.locator("#gallery-device").isHidden());
}

// Boot the actual HTML and main.ts bundle in a fresh browser context. Keep all
// responses in the browser, including the synthetic name lookup and its retry.
async function production(page, url) {
  const shell = await readFile(new URL("../../index.html", import.meta.url), "utf8");
  const script = bundle("../src/main.ts");
  let lookups = 0;
  await page.route(
    url + "/index.html",
    (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: shell }),
  );
  await page.route(url + "/app.js", (route) => route.fulfill({ contentType: "text/javascript", body: script }));
  await page.route(url + "/icons/32.png", (route) => route.fulfill({ status: 204 }));
  await page.route(
    url + "/relay/names/survey-test",
    (route) => route.fulfill({ json: ++lookups === 1 ? {} : { state: "free" } }),
  );
  await page.goto(url + "/index.html");
  const input = page.locator("#g-name"), go = page.locator("#g-go");
  await input.fill("1Bad");
  assert.equal(await input.getAttribute("aria-invalid"), "true");
  assert.ok(await go.isDisabled());
  await input.fill("Survey-Test");
  assert.equal(await input.inputValue(), "survey-test");
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByRole("button", { name: "Create workspace", exact: true }).waitFor();
  assert.equal(lookups, 2);
  await page.click("#g-recover");
  await page.fill("#g-link", "invalid-example");
  await page.click("#g-paste button");
  assert.match(await page.locator("#g-said").innerText(), /pairing link/);
  await page.click("#g-return");
  assert.ok(await input.isVisible());
}

export async function interactiveAudit(browser, url) {
  const options = { viewport, reducedMotion: "reduce", colorScheme: "dark", locale: "en-US" };
  const page = await browser.newPage({ ...options, permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(5000);
  let controls, total;
  try {
    total = await toolbar(page, url);
    await page.goto(url + "/stage?lang=en");
    await page.locator(".gallery-prefs").waitFor();
    controls = await page.evaluate(inventory);
    await page.locator(".focus-row > button").click();
    assert.ok(await page.locator("#layer-demo").isVisible());
    await page.click("#layer-demo button");
    assert.ok(await page.locator("#layer-demo").isHidden());
    await conversations(page);
    await workbench(page);
    await decisions(page);
    await studio(page);
    await edgeCases(page);
    assert.deepEqual(await page.evaluate(() => globalThis.unvisited()), [], "Controls lacking interaction coverage");
    await inspectVrt(page, url);
    await inspectLab(page, url);
  } finally {
    await page.close();
  }
  const app = await browser.newPage(options);
  app.setDefaultTimeout(5000);
  try {
    await production(app, url);
  } finally {
    await app.close();
  }
  return {
    failures: [],
    markdown: [
      "## Interactive review",
      "",
      "Playwright activated all " + controls +
      " initially visible specimen controls on the English Navy desktop stage. The inventory tracks input, clicks and key presses by control position. Separate assertions verify the resulting states and controls revealed during interaction.",
      "",
      "| Area | Verified behavior |",
      "|---|---|",
      "| Gallery | Isolate and restore all " + total +
      " states, filter and search, switch themes, locales and widths, open and close tokens and glass popovers |",
      "| Conversation | Starter drafts, attachment picker and removal, send and reset, queue delivery, trace disclosure, streaming playback, clipboard contents, errors and reconnect |",
      "| Workbench | CSV filters, all sort directions, keyboard and pointer resizing, diff layout, six decoded carousel images, folder and file previews |",
      "| Decisions | Approval scope, accept, decline, replay, choices, custom and skipped answers, helper outcomes and Island expansion |",
      "| Studio and setup | Nine node selections, pan, zoom and reset, address validation, demo recovery and both install methods, approval and expiry, preview modes and device details |",
      "| Text stress | Open Russian and Chinese disclosures, copy both 180-character values intact, verify mixed scripts and nested table structure |",
      "| Recovery and mobile | Retry, advance backoff, create the local project, reset, clear file search, save a draft and remove and restore all 16 attachments |",
      "| Layers and focus | Switch diff modes, dismiss a toast, settle approvals, undo both removals, edit and reset the keyboard form |",
      "| VRT inspector | Check the report against the metrics and images, refresh, compare modes, drag the curtain and adjust it with the keyboard in desktop and phone layouts |",
      "| Token lab | Switch presets, adjust six sliders, check pass and fail thresholds, toggle the preview button, apply the copied CSS patch and restore the preset |",
      "| Production entry | Real app HTML and bundled main.ts with intercepted availability replies. Invalid address, retry, free name, invalid recovery link and return |",
      "",
      "The gallery uses local fixtures. No workspace was created, no script was authorized and no external service was contacted.",
    ].join("\n"),
  };
}
