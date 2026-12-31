const assert = require("node:assert/strict");
const catalogs = {
  en: require("../i18n/en.json"),
  ru: require("../i18n/ru.json"),
  zh: require("../i18n/zh.json"),
};

// Await real controls and DOM state rather than assuming a frame or file read takes a particular time.
async function palette(page, query = "", shortcut = "Control+k") {
  await page.keyboard.press(shortcut);
  await page.locator("#palette-input:focus").waitFor();
  if (query) await page.locator("#palette-input").fill(query);
}

async function choose(page, query, shortcut) {
  await palette(page, query, shortcut);
  await page.locator('#palette-results [aria-selected="true"]').waitFor();
  await page.keyboard.press("Enter");
  await page.locator("#palette").waitFor({ state: "hidden" });
}

async function keys(page, labels) {
  const input = page.locator("#input");
  const sheet = page.locator("#shortcuts");
  const close = page.locator("#shortcuts-close");
  const toggle = page.locator("#ihead");
  const press = (key) => page.keyboard.press(key);
  await input.fill("What next");
  await input.press("End");
  await press("?");
  assert.equal(await input.inputValue(), "What next?");
  assert(await sheet.isHidden());

  await toggle.focus();
  await toggle.dispatchEvent("keydown", { key: "?", code: "Slash", shiftKey: true, isComposing: true });
  assert(await sheet.isHidden());
  await press("?");
  await page.locator("#shortcuts-close:focus").waitFor();
  assert.equal(await page.locator("#shortcuts-title").innerText(), labels["Keyboard shortcuts"]);
  assert.equal(await sheet.locator(".shortcut-group").count(), 6);
  await press("Tab");
  await page.locator("#shortcuts-list:focus").waitFor();
  await press("End");
  await press("Escape");
  await page.locator("#ihead:focus").waitFor();
  assert(await sheet.isHidden());

  await input.focus();
  await choose(page, labels["Keyboard shortcuts"]);
  await page.locator("#shortcuts-close:focus").waitFor();
  assert.equal(await page.locator("#shortcuts-list").evaluate((el) => el.scrollTop), 0);
  await close.click();
  await page.locator("#input:focus").waitFor();
  assert.equal(await input.inputValue(), "What next?");
}

async function handoff(page, labels) {
  // Read both connection methods using the keyboard without initiating enrollment.
  await page.locator(".g-connect h1:focus").waitFor();
  assert.equal(await page.locator(".g-connect h1").innerText(), labels["Connect this browser"]);
  const terminal = page.locator("#g-tab-terminal"), agent = page.locator("#g-tab-agent");
  await terminal.press("ArrowRight");
  await page.locator("#g-tab-agent:focus").waitFor();
  assert.equal(await agent.getAttribute("aria-selected"), "true");
  assert(await page.locator("#g-panel-terminal").isHidden());
  const summary = page.locator("#g-panel-agent summary");
  await summary.press("Enter");
  await page.locator("#g-text").waitFor();
  await page.locator("#g-text").press("Escape");
  await page.locator("#g-panel-agent summary:focus").waitFor();
  assert(await page.locator("#g-text").isHidden());
  await agent.press("Home");
  await page.locator("#g-tab-terminal:focus").waitFor();
  assert.equal(await terminal.getAttribute("aria-selected"), "true");
  await page.locator("#g-panel-terminal summary").press("Enter");
  await page.locator("#g-cmd").waitFor();
  assert.match(await page.locator("#g-cmd").innerText(), /IO_REQUEST/);
  assert.equal(await page.evaluate(() => globalThis.__copied), undefined);
}

async function navigation(page, labels, number) {
  const press = (key) => page.keyboard.press(key);
  const input = page.locator("#input");
  const theme = await page.locator("html").getAttribute("data-bg");
  await input.fill("Keep this draft.");
  await input.dispatchEvent("keydown", { code: "KeyK", key: "k", ctrlKey: true, isComposing: true });
  assert.equal(await page.locator("#palette").isVisible(), false);

  await palette(page);
  const query = page.locator("#palette-input");
  await query.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert(await query.isVisible());
  const options = page.locator("#palette-results [role=option]");
  await press("ArrowUp");
  assert.equal(await query.getAttribute("aria-activedescendant"), await options.last().getAttribute("id"));
  await press("ArrowDown");
  assert.equal(await query.getAttribute("aria-activedescendant"), await options.first().getAttribute("id"));
  await query.fill("no such artifact 777");
  assert.equal(await options.count(), 0);
  assert(await page.locator("#palette-empty").isVisible());
  assert.equal(await page.locator("#palette-empty").innerText(), labels["No results"]);
  await press("Enter");
  assert(await query.isVisible());
  await press("Escape");
  await page.locator("#input:focus").waitFor();

  await choose(page, "sky blue", "Meta+k");
  assert.match(await page.locator(".turn:focus").innerText(), /sky blue/i);
  await choose(page, "Brief.md");
  assert.equal(await page.locator("#face-file .doc h1").innerText(), "Tidal pools");
  await choose(page, labels.Activity);
  await page.locator("[data-workbench=activity]:focus").waitFor();
  const group = page.locator('.timeline[data-agent="claude"]');
  assert.equal(await group.locator(".step-duration").innerText(), labels["{n} s"].replace("{n}", number(6)));
  assert.equal(await group.locator('li[data-state="running"]').count(), 1);
  await group.locator("summary").press("Enter");
  await group.locator("ol").waitFor({ state: "hidden" });
  await press("ArrowRight");
  await group.locator("ol").waitFor();
  await press("Home");
  await page.locator('.timeline[data-agent="lead"] summary:focus').waitFor();
  await press("ArrowDown");
  await page.locator('.timeline[data-agent="codex"] summary:focus').waitFor();
  await group.locator(".work-file").press("Enter");
  await page.locator("#face-file.on .doc h1").waitFor();

  await choose(page, labels.Activity);
  await press("ArrowRight");
  await page.locator("#face-open.on").waitFor();
  await press("Home");
  await page.locator("#face-file.on .doc h1").waitFor();
  await press("ArrowLeft");
  await page.locator("#face-open.on").waitFor();
  await press("Escape");
  await page.locator("#ihead:focus").waitFor();

  await choose(page, labels.Chat);
  await page.locator("#input:focus").waitFor();
  assert.equal(await input.inputValue(), "Keep this draft.");
  await press("Control+Shift+k");
  await page.locator("#query:focus").fill("sea glass");
  await page.locator(".turn .found").waitFor();
  await press("Escape");
  await page.locator("#finder").waitFor({ state: "hidden" });
  for (const mode of [theme === "dark" ? "light" : "dark", theme]) {
    await choose(page, labels[mode === "dark" ? "Dark Navy" : "Light"]);
    assert.equal(await page.locator("html").getAttribute("data-bg"), mode);
    assert.equal(await page.evaluate(() => localStorage.getItem("io-app.bg")), mode);
  }
}

async function resize(page, labels) {
  const grip = page.locator("#bench-grip");
  const toggle = page.locator("#ihead");
  const width = page.viewportSize().width;
  const measured = () => page.locator("#island").evaluate((island) => island.offsetWidth);
  const expectWidth = async (expected) => {
    await page.waitForFunction((size) => document.querySelector("#island").offsetWidth === size, expected);
    assert.equal(await grip.getAttribute("aria-valuenow"), String(expected));
  };
  const reload = async () => {
    await page.reload();
    await page.waitForFunction(() => globalThis.__fixtureReady);
    await toggle.click();
    await grip.waitFor();
  };

  await toggle.click();
  await page.locator("#face-open.on").waitFor();
  if (width < 840) {
    assert(await grip.isHidden());
    assert(await page.locator("#scrim").isVisible());
    return;
  }
  await grip.waitFor();
  assert.equal(await grip.getAttribute("role"), "separator");
  assert.equal(await grip.getAttribute("aria-label"), labels["Resize sidebar"]);
  assert.equal(await grip.getAttribute("aria-orientation"), "vertical");
  assert.equal(await grip.getAttribute("aria-valuemin"), "368");
  assert.equal(await grip.getAttribute("aria-valuemax"), String(width - 420));
  const initial = await measured();
  await grip.press("Home");
  await expectWidth(368);
  await grip.press("ArrowRight");
  await expectWidth(368);
  await grip.press("ArrowLeft");
  await expectWidth(400);
  await grip.press("ArrowRight");
  await expectWidth(368);
  await grip.press("End");
  await expectWidth(width - 420);
  await grip.press("ArrowLeft");
  await expectWidth(width - 420);

  const box = await grip.boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 100, y, { steps: 5 });
  await page.mouse.up();
  await page.locator("#app.resizing").waitFor({ state: "hidden" });
  const dragged = width - 420 - 100;
  assert.equal(await page.evaluate(() => localStorage.getItem("io-app.benchWidth")), String(dragged));
  await expectWidth(dragged);
  await toggle.click();
  await grip.waitFor({ state: "hidden" });
  await toggle.click();
  await expectWidth(dragged);
  await reload();
  await expectWidth(dragged);
  await grip.dblclick();
  await expectWidth(initial);
  assert.equal(await page.evaluate(() => localStorage.getItem("io-app.benchWidth")), null);
  await reload();
  await expectWidth(initial);
}

async function attach(page, labels) {
  const input = page.locator("#file");
  const chips = page.locator("#chips .chip");
  const draft = page.locator("#input");
  const preview = page.locator("#attachment-preview");
  const text = "Берег · 海岸 · <b>sea glass</b> & tide";
  const sample = (name, body) => ({ name, mimeType: "text/plain", buffer: Buffer.from(body) });
  assert(await input.evaluate((field) => field.multiple));
  await draft.fill("Keep this draft.");
  await input.setInputFiles([sample("shore.txt", text), sample("notes.csv", "Name,Value\nSea,2")]);
  await chips.nth(1).waitFor();
  assert.equal(await chips.count(), 2);
  assert.match(await chips.first().innerText(), /shore\.txt/);
  assert.match(await chips.last().innerText(), /notes\.csv/);
  assert.equal(await chips.first().locator(".chip-icon").getAttribute("data-kind"), "file");
  assert.equal(await chips.last().locator(".chip-icon").getAttribute("data-kind"), "table");
  assert.equal(await chips.first().locator(".chip-sz").textContent(), Buffer.byteLength(text) + " B");
  assert.equal(
    await chips.first().locator(".chip-open").getAttribute("aria-label"),
    labels["Preview {file}"].replace("{file}", "shore.txt"),
  );
  await chips.first().locator(".chip-open").press("Enter");
  await preview.waitFor();
  assert.equal(await preview.locator("pre").textContent(), text);
  assert.equal(await preview.locator("pre *").count(), 0);
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  await chips.first().locator(".chip-open:focus").waitFor();
  await chips.first().locator(".chip-x").click();
  assert.equal(await chips.count(), 1);
  assert.match(await chips.first().innerText(), /notes\.csv/);

  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(["Drop content"], "dropped.txt", { type: "text/plain" }));
    return data;
  });
  try {
    const drag = (type) => page.locator("#composer").dispatchEvent(type, { dataTransfer: transfer });
    const zone = page.locator("#composer.dropping");
    await drag("dragenter");
    await drag("dragover");
    await zone.waitFor();
    await drag("dragleave");
    await zone.waitFor({ state: "hidden" });
    assert.equal(await chips.count(), 1);
    await drag("dragenter");
    await drag("dragover");
    await zone.waitFor();
    await drag("drop");
    await zone.waitFor({ state: "hidden" });
    await chips.nth(1).waitFor();
    assert.match(await chips.last().innerText(), /dropped\.txt/);
  } finally {
    await transfer.dispose();
  }
  await chips.last().locator(".chip-x").click();
  await chips.first().locator(".chip-x").click();
  assert.equal(await chips.count(), 0);
  assert.equal(await draft.inputValue(), "Keep this draft.");
  assert.equal(await page.locator("#file").inputValue(), "");
}

async function library(page, labels) {
  const input = page.locator("#library-input");
  const rows = page.locator("#library-list .library-row");
  const pin = rows.locator(".library-pin");
  const filter = async (kind) => {
    const chip = page.locator(`#library-filters [data-filter="${kind}"]`);
    await chip.click();
    assert.equal(await chip.getAttribute("aria-pressed"), "true");
  };
  const open = async (shortcut) => {
    await page.keyboard.press(shortcut);
    await page.locator("#library-input:focus").waitFor();
  };

  // Hand off a palette query without translating or retyping it.
  await palette(page, "Brief.md");
  await page.locator("#palette-library").click();
  await page.locator("#library-input:focus").waitFor();
  assert.equal(await input.inputValue(), "Brief.md");
  assert.equal(await page.locator("#library-title").innerText(), labels["Session library"]);
  await filter("files");
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.locator("bdi mark").innerText(), "Brief.md");
  await pin.click();
  assert.equal(await pin.getAttribute("aria-pressed"), "true");
  await rows.locator(".library-open").click();
  await page.locator("#face-file .doc h1").waitFor();

  // An opened file can also be found by a phrase absent from its path or the chat.
  await open("Control+Shift+f");
  await input.fill("BARNACLES");
  assert.equal(await rows.locator(".library-body mark").innerText(), "Barnacles");
  assert.equal(await pin.getAttribute("aria-pressed"), "true");
  await filter("decisions");
  assert.equal(await rows.count(), 0);
  await input.fill("palettes.csv");
  await filter("tables");
  assert.equal(await rows.locator("bdi").innerText(), "palettes.csv");
  await filter("all");
  await input.fill("sky blue");
  await pin.press("Enter");
  assert.equal(await pin.getAttribute("aria-pressed"), "true");
  await input.press("ArrowDown");
  // The latest matching message should not take over a focused keyboard result.
  await page.evaluate(() => globalThis.__incoming());
  await rows.nth(1).waitFor();
  assert.match(await rows.first().innerText(), /sky blue enough/i);
  assert.equal(await rows.nth(1).locator(".library-open:focus").count(), 1);
  await page.locator(".library-open:focus").press("Enter");
  assert.match(await page.locator(".turn:focus").innerText(), /sky blue/i);

  const stored = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("io-app.pins.")));
  assert.equal(stored.length, 1);
  assert.match(stored[0][0], /^io-app\.pins\.v1\.[\w-]{43}$/);
  const ids = JSON.parse(stored[0][1]);
  assert.equal(ids.length, 2);
  for (const id of ids) assert.match(id, /^[\w-]{43}$/);
  assert.doesNotMatch(JSON.stringify(stored), /Brief\.md|Barnacles|sky blue|synthetic|fixture|\/work\//i);

  await page.reload();
  await page.waitForFunction(() => globalThis.__fixtureReady);
  await open("Meta+Shift+f");
  await page.locator("#library-pinned").click();
  assert.equal(await rows.count(), 2);
  await filter("files");
  assert.equal(await rows.locator("bdi").innerText(), "Brief.md");
  await pin.click();
  assert.equal(await rows.count(), 0);
  await filter("all");
  await pin.click();
  assert.equal(await rows.count(), 0);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), stored[0][0]), null);
  await page.keyboard.press("Escape");
  await page.locator("#library").waitFor({ state: "hidden" });
}

async function artifacts(page, labels, number) {
  const click = (selector) => page.locator(selector).click();
  await click("#ihead");
  await click('[data-enter="Field guide"]');
  await click('#face-open [data-file$="/palettes.csv"]');
  const filter = page.locator(".csv-filter input");
  assert.equal(await filter.getAttribute("aria-label"), labels["Filter rows"]);
  const sort = page.locator(".csv thead th:nth-child(2) button");
  const values = () => page.locator(".csv tbody tr td:last-child").allTextContents();
  await sort.click();
  assert.deepEqual(await values(), ["2", "3", "4", "5", "6", "8", "12"]);
  await sort.click();
  assert.deepEqual(await values(), ["12", "8", "6", "5", "4", "3", "2"]);
  await sort.click();
  assert.deepEqual(await values(), ["12", "4", "8", "6", "2", "5", "3"]);
  await sort.click();
  await click("[data-csv=stats]");
  const stats = () => page.locator("#csv-summary dd").allTextContents();
  assert.deepEqual(await stats(), [7, 0, 2, 40 / 7, 12].map(number));
  await filter.fill("BLUE");
  await filter.press("ArrowRight");
  assert.deepEqual(await values(), ["4", "12"]);
  assert.deepEqual(await stats(), [2, 0, 4, 8, 12].map(number));
  const csv = '"Palette","Count"\r\n"Blue, green","4"\r\n"Sky blue","12"\r\n';
  await click("[data-csv=copy]");
  assert.equal(await page.evaluate(() => globalThis.__copied), csv);
  const [download] = await Promise.all([page.waitForEvent("download"), click("[data-csv=export]")]);
  assert.equal(download.suggestedFilename(), "palettes-view.csv");
  const data = [];
  for await (const piece of await download.createReadStream()) data.push(piece);
  assert.equal(Buffer.concat(data).toString("utf8"), "\ufeff" + csv);
  await filter.fill("no such hue");
  assert.equal(await page.locator(".csv-actions button:disabled").count(), 2);
  await filter.press("Escape");
  assert.equal((await values()).length, 7);
  await click(".preview-modes [data-mode=source]");
  assert.match(await page.locator(".file-source").textContent(), /^Palette,Count\nSky blue,12/);
  await click(".preview-modes [data-mode=preview]");
  await filter.waitFor();
  await page.keyboard.press("ArrowRight");
  await page.locator("#face-file .copy-source").waitFor();
  await page.keyboard.press("ArrowLeft");
  await filter.waitFor();
  const slides = page.locator("[data-slide=select]");
  await slides.selectOption({ index: 0 });
  await page.locator("#face-file .doc h1").waitFor();
  await slides.selectOption({ index: await slides.locator("option").count() - 1 });
  await page.locator("#face-file .code .kw").first().waitFor();
  assert.equal(await page.locator("#face-file .cl i").first().textContent(), "1");
  await click("#face-file .copy-source");
  await click(".preview-modes [data-mode=source]");
  const source = await page.locator(".file-source").textContent();
  assert.match(source, /export function impose/);
  assert.equal(await page.evaluate(() => globalThis.__copied), source);
  await click(".preview-modes [data-mode=preview]");
  await page.evaluate(() => globalThis.__diff());
  await page.locator(".inline-diff .cl.del").first().waitFor();
  const changes = () => page.locator(".inline-diff .cl.add bdi").allTextContents();
  const additions = await changes();
  assert(additions.some((s) => s.includes("const padded")));
  await click("[data-diff=split]");
  await page.locator(".diff-split[role=table]").waitFor();
  assert.deepEqual(await changes(), additions);
  assert.equal(await page.locator(".diff-head [role=columnheader]").count(), 2);
  await page.locator("[data-diff=split]:focus").waitFor();
  await click("[data-diff=unified]");
  assert.equal(await page.locator(".diff-split").count(), 0);
  assert.deepEqual(await changes(), additions);
}
// The app runs its real print handler. The fixture substitutes for the system
// dialog and checks the content while print styles and lifecycle events apply.
async function checkPrint(page, fragment) {
  const button = page.locator("#face-file .print-file");
  assert(await button.isVisible());
  await page.emulateMedia({ media: "print" });
  try {
    await button.evaluate((button) => {
      globalThis.__printed = null;
      globalThis.print = () => {
        dispatchEvent(new Event("beforeprint"));
        const rendered = [...document.body.children].filter((el) =>
          el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getClientRects().length
        );
        globalThis.__printed = {
          visible: rendered.map((el) => el.id || el.localName),
          text: document.getElementById("artifact-print")?.textContent,
        };
        dispatchEvent(new Event("afterprint"));
      };
      // The toolbar itself must be hidden by print CSS.
      button.click();
    });
    await page.waitForFunction(() => globalThis.__printed !== null);
    const { visible, text } = await page.evaluate(() => globalThis.__printed);
    assert.deepEqual(visible, ["artifact-print"]);
    assert(text.includes(fragment), "Missing artifact text in print output: " + fragment);
    assert.doesNotMatch(text, /Can you try that on the first spread/);
  } finally {
    await page.emulateMedia({ media: "screen" });
  }
  assert(await page.locator("#artifact-print").isHidden());
  assert(await button.isVisible());
}

async function inspector(page) {
  const face = page.locator("#face-file");
  const copied = () => page.evaluate(() => globalThis.__copied);
  const slide = async (name) => {
    const select = face.locator("[data-slide=select]");
    const index = await select.locator("option").evaluateAll(
      (options, file) => options.findIndex((item) => item.title.endsWith("/" + file)),
      name,
    );
    assert(index >= 0, "Missing carousel option " + name);
    await select.selectOption({ index });
    await face.locator(".nm", { hasText: name }).waitFor();
    await face.locator(".preview-modes").waitFor();
  };
  const exports = async (name, fragment, diff = false) => {
    await face.locator(".copy-source").click();
    const text = await copied();
    assert(text.includes(fragment), "Copy did not include " + fragment);
    if (diff) {
      assert.match(text, /^\+.*const padded/m);
      assert.match(text, /^-.*pages - /m);
    }
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      face.locator("[data-dl]").click(),
    ]);
    assert.equal(download.suggestedFilename(), name);
    const chunks = [];
    for await (const piece of await download.createReadStream()) chunks.push(piece);
    const source = Buffer.concat(chunks).toString("utf8");
    if (diff) assert.match(source, /^\/\/ Sheet layout[\s\S]*const padded/);
    else assert.equal(source, text);
    await checkPrint(page, fragment);
    await face.locator('[data-mode="source"]').click();
    assert.equal(await face.locator(".file-source").textContent(), source);
    await face.locator(".copy-source").click();
    assert.equal(await copied(), source);
    await face.locator('[data-mode="preview"]').click();
  };

  await page.locator("#ihead").click();
  await page.locator('[data-enter="Field guide"]').click();
  await page.locator('#face-open [data-file$="/Zones.json"]').click();
  const rows = face.locator(".json-row:visible");
  const root = rows.first().locator(".json-label");
  await root.waitFor();
  assert.match(await face.locator(".json-count").innerText(), /15/);
  await face.locator('[data-json="collapse"]').click();
  assert.equal(await rows.count(), 1);
  await root.press("ArrowRight");
  assert.equal(await rows.count(), 5);
  await root.press("ArrowLeft");
  assert.equal(await rows.count(), 1);
  await face.locator('[data-json="expand"]').click();
  assert.equal(await rows.count(), 15);
  await root.press("End");
  assert(await rows.last().locator(".json-label:focus").count());
  await page.keyboard.press("Home");
  assert(await rows.first().locator(".json-label:focus").count());
  const species = rows.filter({ has: page.locator(".json-label", { hasText: "species" }) }).first();
  await species.locator('[data-json="path"]').click();
  assert.equal(await copied(), "$.zones[0].species");
  await species.locator('[data-json="value"]').click();
  assert.equal(await copied(), JSON.stringify(["Barnacles", "Limpets"], null, 2));
  await exports("Zones.json", "Barnacles");
  await face.locator(".json-tree").waitFor();

  await slide("Survey.md");
  const outline = face.locator(".markdown-outline select");
  const headings = face.locator(".doc :is(h1,h2,h3,h4,h5,h6)");
  assert.equal(await outline.locator("option:not([disabled])").count(), 8);
  for (const index of [7, 0, 3]) {
    await outline.selectOption(String(index));
    const target = headings.nth(index);
    assert(await target.evaluate((el) => document.activeElement === el));
    assert(
      await target.evaluate((el) => {
        const body = el.closest(".vbody"), heading = el.getBoundingClientRect();
        const top = body.querySelector(".markdown-outline").getBoundingClientRect().bottom;
        return heading.top >= top - 1 && heading.bottom <= body.getBoundingClientRect().bottom + 1;
      }),
      "Heading did not scroll into view",
    );
  }
  await exports("Survey.md", "The returning tide");
  await outline.waitFor();
  await slide("palettes.csv");
  await exports("palettes.csv", "Sea glass");
  await slide("print.ts");
  await exports("print.ts", "function impose");
  await page.evaluate(() => globalThis.__diff());
  await face.locator(".inline-diff .cl.del").first().waitFor();
  await exports("print.ts", "const padded", true);
}

async function graph(page, labels) {
  const press = (key) => page.keyboard.press(key);
  await choose(page, labels["Model Studio"], "Meta+k");
  const layout = page.locator("[data-canvas=layout]");
  await layout.selectOption("row");
  await page.locator(".gs-stage:not(.gs-tree)").waitFor();
  await page.locator(".gs-window").focus();
  const scale = () => page.locator("[data-canvas=reset] span").textContent();
  await press("0");
  assert.equal(await scale(), "100%");
  await press("=");
  assert.equal(await scale(), "120%");
  for (let i = 0; i < 7; i++) await press("=");
  await page.locator(".gs-window[data-pan]").waitFor();
  const lens = page.locator(".gs-lens");
  const before = await lens.getAttribute("x");
  await press("ArrowRight");
  assert.notEqual(await lens.getAttribute("x"), before);
  assert.equal(
    await page.locator("[data-canvas=map] rect:not(.gs-lens)").count(),
    await page.locator(".gs-stage .gs-node").count(),
  );
  await page.locator(".gs-window").dispatchEvent("keydown", { code: "KeyF", key: "а" });
  assert(parseInt(await scale(), 10) <= 100);
  await press("=");
  await press("f");
  assert(parseInt(await scale(), 10) <= 100);
  await layout.selectOption("tree");
  await page.locator(".gs-stage.gs-tree").waitFor();
  await layout.selectOption("auto");
  assert.equal(await layout.inputValue(), "auto");
  const seat = page.locator(".gs-node[data-seat=read]");
  await seat.press("Enter");
  await page.locator("#gs-seat-name:focus").waitFor();
  assert.equal(await seat.getAttribute("aria-expanded"), "true");
  await press("Escape");
  await page.locator("#gs-inspector").waitFor({ state: "hidden" });
  await page.locator(".gs-node[data-seat=read]:focus").waitFor();
  await press("Enter");
  await page.locator("[data-inspector-close]").click();
  await page.locator(".gs-node[data-seat=read]:focus").waitFor();
  await press("Escape");
  await page.locator("#choose-model:focus").waitFor();
}

// Let the app's normal half-second keyboard rest elapse before releasing
// Space. The destination screen is only a review. Never accept a switch.
async function reviewPicker(button) {
  await button.focus();
  await button.and(button.page().locator('[data-armed="1"]')).waitFor();
  await button.press("Space", { delay: 550 });
  await button.page().locator(".destination .dest-body:focus").waitFor();
}

async function openDestination(page) {
  await page.locator("#review").press("Enter");
  await page.locator(".ask.mdl:focus").waitFor();
  await reviewPicker(page.locator('.ask.mdl [data-press="use"]'));
}

async function focus(page, labels) {
  const press = (key) => page.keyboard.press(key);
  const escapeTo = async (selector) => {
    await press("Escape");
    await page.locator(selector + ":focus").waitFor();
  };
  const input = page.locator("#input");
  await input.fill("Keep this draft.");
  await palette(page, labels.Files);
  await press("Control+Shift+f");
  await page.locator("#library-input:focus").waitFor();
  assert.equal(await page.locator("#library-input").inputValue(), labels.Files);
  await escapeTo("#input");
  assert(await page.locator("#library").isHidden());
  assert(await page.locator("#palette").isHidden());

  // On a Cyrillic layout the physical K key produces Л.
  await input.dispatchEvent("keydown", { code: "KeyK", key: "Л", ctrlKey: true, shiftKey: true });
  await page.locator("#query:focus").fill("trial");
  await palette(page);
  await escapeTo("#find-toggle");
  assert(await page.locator("#finder").isHidden());

  await page.locator("#idots").click();
  await page.locator("#add-agent").focus();
  await press("?");
  await page.locator("#shortcuts-close:focus").waitFor();
  await escapeTo("#idots");
  assert(await page.locator("#agent-panel").isHidden());

  await page.locator("#choose-model").click();
  await page.locator("#mpick input:focus").waitFor();
  await palette(page);
  await escapeTo("#choose-model");
  assert(await page.locator("#mpick").isHidden());
  await page.locator("#choose-model").click();
  const row = page.locator("#mpick .mp-i:enabled").first();
  await reviewPicker(row);
  await press("Escape");
  await page.locator(".destination").waitFor({ state: "hidden" });
  assert(await row.evaluate((el) => el === document.activeElement));
  await press("Escape");
  await page.locator("#mpick").waitFor({ state: "hidden" });

  await openDestination(page);
  assert.equal(await page.locator(".destination h2").innerText(), labels["Share recent conversation context?"]);
  await escapeTo('.ask.mdl [data-press="use"]');
  await escapeTo("#review");
  assert(await page.locator(".ask.mdl:not(.settled)").isVisible());
  assert.deepEqual(await page.evaluate(() => globalThis.__decisionCalls), []);
  assert.equal(await input.inputValue(), "Keep this draft.");
}

async function announce(page, labels) {
  const reply = page.locator("#reply-status"), decision = page.locator("#decision-status");
  await page.locator(".b.live .say p").waitFor();
  for (const region of [reply, decision]) {
    assert.equal(await region.getAttribute("role"), "status");
    assert.equal(await region.getAttribute("aria-live"), "polite");
    assert.equal(await region.getAttribute("aria-atomic"), "true");
    assert.equal(await region.textContent(), "");
  }
  assert.notEqual(await page.locator("#now").getAttribute("aria-live"), "polite");
  const input = page.locator("#input");
  await input.fill("Unfinished notes");
  await page.evaluate(() => globalThis.__finishReply());
  await page.locator(".b.live .say").waitFor({ state: "hidden" });
  await page.getByText("The first draft of the spread is ready.", { exact: true }).waitFor();
  await page.waitForFunction(
    (text) => document.querySelector("#reply-status").textContent === text,
    labels["Reply ready."],
  );
  await page.evaluate(() => globalThis.__incoming());
  assert.equal(await decision.textContent(), "");
  await page.evaluate(() => globalThis.__question());
  await page.waitForFunction(
    (text) => document.querySelector("#decision-status").textContent === text,
    labels["A decision needs your attention."],
  );
  assert(await input.evaluate((el) => document.activeElement === el));
  const desktop = page.viewportSize().width >= 840;
  if (desktop) await page.locator("#ihead").click();
  await page.locator("#review").press("Enter");
  await page.locator(".ask:not(.settled):focus").waitFor();
  const choices = page.locator(".ask .q-o");
  await choices.first().press("ArrowDown");
  assert(await choices.last().evaluate((el) => el === document.activeElement));
  await page.keyboard.press("Escape");
  await page.locator("#review:focus").waitFor();
  assert.equal(await page.locator('.ask .q-o[aria-checked="false"]').count(), 2);
  if (desktop) assert(await page.locator("#workbench").isVisible());
  assert.deepEqual(await page.evaluate(() => globalThis.__decisionCalls), []);
  assert.equal(await input.inputValue(), "Unfinished notes");
}

async function decide(page, labels) {
  const choices = page.locator('.ask .q-o[aria-checked="false"]');
  assert.equal(await choices.count(), 2);
  await page.evaluate(() => {
    globalThis.__decisions = [];
    document.addEventListener("click", (event) => {
      const action = event.target.closest(".ask [data-press]");
      if (action) globalThis.__decisions.push(action.dataset.press);
    }, true);
  });
  await palette(page);
  assert.equal(
    await page.locator('#palette-results [aria-selected="true"] .palette-label').innerText(),
    labels["Review question"],
  );
  await page.keyboard.press("Enter");
  await page.locator(".ask:not(.settled):focus").waitFor();
  assert.equal(await choices.count(), 2);
  assert.deepEqual(await page.evaluate(() => globalThis.__decisions), []);
  assert.deepEqual(await page.evaluate(() => globalThis.__decisionCalls), []);
}

function interact(page, scene, lang = "en") {
  // The same workspace content must be searchable under every UI language.
  const labels = catalogs[lang], locale = lang === "zh" ? "zh-Hans" : lang;
  assert(labels, "Unknown language " + lang);
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format;
  switch (scene) {
    case "keys":
      return keys(page, labels);
    case "handoff":
      return handoff(page, labels);
    case "resize":
      return resize(page, labels);
    case "attach":
      return attach(page, labels);
    case "search":
      return library(page, labels);
    case "navigation":
      return navigation(page, labels, number);
    case "inspector":
      return inspector(page);
    case "artifacts":
      return artifacts(page, labels, number);
    case "graph":
      return graph(page, labels);
    case "focus":
      return focus(page, labels);
    case "announce":
      return announce(page, labels);
    case "decide":
      return decide(page, labels);
    default:
      throw new Error("Unknown interaction scene " + scene);
  }
}

module.exports = { interact, openDestination };
