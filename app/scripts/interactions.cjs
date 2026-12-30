const assert = require("node:assert/strict");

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

async function navigation(page) {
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
  await press("Enter");
  assert(await query.isVisible());
  await press("Escape");
  await page.locator("#input:focus").waitFor();

  await choose(page, "sky blue", "Meta+k");
  assert.match(await page.locator(".turn:focus").innerText(), /sky blue/i);
  await choose(page, "Brief.md");
  assert.equal(await page.locator("#face-file .doc h1").innerText(), "Tidal pools");
  await choose(page, "activity");
  await page.locator("[data-workbench=activity]:focus").waitFor();
  const group = page.locator('.timeline[data-agent="claude"]');
  assert.equal(await group.locator(".step-duration").innerText(), "6 s");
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

  await choose(page, "activity");
  await press("ArrowRight");
  await page.locator("#face-open.on").waitFor();
  await press("Home");
  await page.locator("#face-file.on .doc h1").waitFor();
  await press("ArrowLeft");
  await page.locator("#face-open.on").waitFor();
  await press("Escape");
  await page.locator("#ihead:focus").waitFor();

  await choose(page, "chat");
  await page.locator("#input:focus").waitFor();
  assert.equal(await input.inputValue(), "Keep this draft.");
  await press("Control+Shift+k");
  await page.locator("#query:focus").fill("sea glass");
  await page.locator(".turn .found").waitFor();
  await press("Escape");
  await page.locator("#finder").waitFor({ state: "hidden" });
  for (const mode of [theme === "dark" ? "light" : "dark", theme]) {
    await choose(page, mode === "dark" ? "Dark Navy" : "Light");
    assert.equal(await page.locator("html").getAttribute("data-bg"), mode);
    assert.equal(await page.evaluate(() => localStorage.getItem("io-app.bg")), mode);
  }
}

async function library(page) {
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

async function artifacts(page) {
  const click = (selector) => page.locator(selector).click();
  await click("#ihead");
  await click('[data-enter="Field guide"]');
  await click('#face-open [data-file$="/palettes.csv"]');
  const filter = page.locator(".csv-filter input");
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
  assert.deepEqual(await stats(), ["7", "0", "2", "5.71", "12"]);
  await filter.fill("BLUE");
  await filter.press("ArrowRight");
  assert.deepEqual(await values(), ["4", "12"]);
  assert.deepEqual(await stats(), ["2", "0", "4", "8", "12"]);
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
async function graph(page) {
  const press = (key) => page.keyboard.press(key);
  await choose(page, "studio", "Meta+k");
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

async function decide(page) {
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
    "Review question",
  );
  await page.keyboard.press("Enter");
  await page.locator(".ask:not(.settled):focus").waitFor();
  assert.equal(await choices.count(), 2);
  assert.deepEqual(await page.evaluate(() => globalThis.__decisions), []);
  assert.deepEqual(await page.evaluate(() => globalThis.__decisionCalls), []);
}

function interact(page, scene) {
  switch (scene) {
    case "search":
      return library(page);
    case "navigation":
      return navigation(page);
    case "artifacts":
      return artifacts(page);
    case "graph":
      return graph(page);
    case "decide":
      return decide(page);
    default:
      throw new Error("Unknown interaction scene " + scene);
  }
}

module.exports = { interact };
