import assert from "node:assert/strict";
import { focusPixels, samplePage } from "./pixels.mjs";

// Check what Chromium exposes to assistive technology, including native roles
// and names supplied by associated labels, rather than just nonempty attributes.
export async function semantics(page, failures) {
  const client = await page.context().newCDPSession(page);
  const { nodes } = await client.send("Accessibility.getFullAXTree");
  await client.detach();
  const roles = [
    "button",
    "textbox",
    "searchbox",
    "combobox",
    "tab",
    "switch",
    "slider",
    "checkbox",
    "radio",
    "dialog",
  ];
  const controls = nodes.filter((node) => {
    if (node.ignored) return false;
    if (node.role?.value === "separator") {
      // Decorative dividers are unnamed. Focusable column sizers need a name.
      return node.properties?.some(({ name, value }) => name === "focusable" && value.value);
    }
    return roles.includes(node.role?.value);
  });
  for (const node of controls) {
    if (!node.name?.value?.trim()) failures.push("Missing accessible name on " + node.role.value);
  }
  const icons = await page.evaluate(() => {
    const root = document.querySelector(":modal") ?? document.body;
    return [...root.querySelectorAll("button, [role=button]")].filter((el) =>
      !/[\p{L}\p{N}]/u.test(el.textContent) && el.getClientRects().length &&
      !el.getAttribute("aria-label")?.trim() &&
      !el.getAttribute("aria-labelledby")?.split(/\s+/).some((id) => document.getElementById(id)?.textContent.trim())
    ).map((el) => el.outerHTML.slice(0, 70));
  });
  for (const icon of icons) failures.push("Missing icon label on " + icon);
  return controls.length;
}

export async function motion(page, failures) {
  const motion = await page.evaluate(() => {
    const issues = [];
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) issues.push("Missing reduced motion emulation");
    if (document.querySelector(".gallery-thread .typing")) issues.push("Streaming typing animation running");
    const moving = document.getAnimations().filter((a) => a.playState === "running");
    if (moving.length) issues.push(moving.length + " running animations");
    for (const el of document.querySelectorAll("*")) {
      if (!el.getClientRects().length) continue;
      for (const pseudo of [null, "::before", "::after"]) {
        const style = getComputedStyle(el, pseudo);
        if (pseudo && style.content === "none") continue;
        const timed = (value) => value.split(",").some((s) => parseFloat(s) > 0);
        if (
          style.scrollBehavior === "smooth" || (style.animationName !== "none" && timed(style.animationDuration)) ||
          (style.transitionProperty !== "none" && timed(style.transitionDuration))
        ) {
          issues.push("Motion enabled on " + el.localName + "." + [...el.classList].join(".") + (pseudo ?? ""));
        }
      }
    }
    return issues;
  });
  failures.push(...new Set(motion));
}

// Record every rendered stop before navigation. Natural focusable scroll
// containers can be added by Chromium, so include them in the reverse walk.
export async function walk(page, failures) {
  const expected = new Map(
    await page.evaluate(() => {
      const fields = "button, a[href], input, textarea, select, summary, [tabindex], [contenteditable=true]";
      return [...document.body.querySelectorAll("*")].flatMap((el, i) =>
        el.matches(fields) && el.tabIndex >= 0 && !el.matches(":disabled") &&
          !el.closest("[inert]") && el.getClientRects().length && getComputedStyle(el).visibility === "visible"
          ? [[i, el.outerHTML.slice(0, 78)]]
          : []
      );
    }),
  );
  assert(expected.size > 0, "No focusable controls");
  const active = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      return {
        id: [...document.body.querySelectorAll("*")].indexOf(el),
        visible: el.matches(":focus-visible"),
        name: el.localName + "." + [...el.classList].join(".") + " " +
          (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 44),
      };
    });
  const order = [];
  while (expected.size) {
    await page.keyboard.press("Tab");
    const item = await active();
    if (item.id < 0 || order.includes(item.id)) break;
    expected.delete(item.id);
    order.push(item.id);
    if (!item.visible || await focusPixels(page) < 12) {
      failures.push("Focus indicator not visible on " + item.name);
    }
  }
  for (const name of expected.values()) failures.push("Tab did not reach " + name);
  for (const previous of order.slice(0, -1).reverse()) {
    await page.keyboard.press("Shift+Tab");
    if ((await active()).id !== previous) {
      failures.push("Shift+Tab did not retrace focus order");
      break;
    }
  }
  return order.length;
}

async function tabTo(page, selector) {
  const limit = await page.locator("body *").count();
  for (let i = 0; i < limit; i++) {
    if (await page.evaluate((s) => document.activeElement === document.querySelector(s), selector)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error("Could not reach " + selector + " with Tab");
}

// No pointer actions or programmatic focus. Each journey begins at the first
// tab stop after the reverse walk and checks an observable state transition.
export async function journey(page, section, samples, failures) {
  const press = (key) => page.keyboard.press(key);
  const enter = async (selector) => {
    await tabTo(page, selector);
    await press("Enter");
  };
  const focused = (selector) => page.evaluate((s) => document.activeElement.matches(s), selector);
  const visible = (selector) => page.locator(selector).isVisible();
  if (section === "toolbar") {
    await tabTo(page, "[data-tab=gallery]");
    for (const [key, tab] of [["ArrowRight", "vrt"], ["End", "lab"], ["Home", "gallery"]]) {
      await press(key);
      assert(await focused(`[data-tab="${tab}"][aria-selected=true]`), "Failed to navigate gallery tabs");
    }
    await enter("#inspect");
    assert(await visible("#tokens:modal") && await focused("#tokens button"), "Dialog did not take focus");
    await semantics(page, failures);
    await motion(page, failures);
    samples.push(...await samplePage(page));
    assert(await focusPixels(page) >= 12, "No visible close-button focus");
    await press("Escape");
    assert(!await visible("#tokens") && await focused("#inspect"), "Escape failed to restore focus");
    await tabTo(page, "[data-filter=layers]");
    await press("Tab");
    assert(
      await page.evaluate(() => document.querySelector("iframe").contentDocument.activeElement.matches(".isolate")),
      "Tab failed to enter the preview frame",
    );
    await press("Shift+Tab");
    assert(await focused("[data-filter=layers]"), "Shift+Tab failed to leave the preview frame");
    return;
  }

  if (section === "lab") {
    const alpha = await page.inputValue("#lab-alpha");
    await tabTo(page, "#lab-alpha");
    await press("ArrowLeft");
    assert.equal(Number(await page.inputValue("#lab-alpha")), Number(alpha) - 1);
    await press("ArrowRight");
    await enter(".lab-css summary");
    await press("Tab");
    assert(await focused(".lab-css textarea"), "Tab failed to enter the CSS patch");
    assert(await focusPixels(page) >= 12, "No visible focus on the CSS patch");
    await enter("#lab-action");
    assert.equal(await page.getAttribute("#lab-action", "aria-pressed"), "true");
    return;
  }
  if (section === "vrt") {
    await enter("[data-vrt-mode=swipe]");
    await tabTo(page, "#vrt-curtain");
    assert(await focusPixels(page) >= 12, "No visible focus on the swipe curtain");
    await press("ArrowRight");
    assert.equal(await page.inputValue("#vrt-curtain"), "51");
    await press("Shift+Tab");
    await press("Enter");
    assert(await visible(".vrt-diff img"), "Heatmap did not open");
    return;
  }
  const initial = await page.locator("article").count();
  await press("Enter");
  assert.equal(await page.locator("article").count(), 1, "Enter did not isolate a state");
  await press("Enter");
  assert.equal(await page.locator("article").count(), initial, "Enter did not restore states");
  switch (section) {
    case "surfaces": {
      await enter(".focus-row button");
      assert(await visible("#layer-demo:popover-open"), "Popover did not open");
      await press("Tab");
      assert(await focused("#layer-demo button"), "Popover did not receive focus");
      samples.push(...await samplePage(page));
      await press("Escape");
      assert(!await visible("#layer-demo") && await focused(".focus-row > button"), "Popover Escape failed");
      break;
    }
    case "conversation": {
      await enter("#starters button");
      assert(await focused(".welcome textarea"), "Starter did not focus the composer");
      await press("Enter");
      assert(await visible(".welcome .outbox .me"), "Composer failed to send");
      await enter(".work-more");
      assert(await page.locator(".steps .earlier").first().isVisible(), "Failed to expand trace");
      break;
    }
    case "workbench": {
      await tabTo(page, ".csv-filter input");
      await page.keyboard.type("beacon");
      const rows = page.locator(".wb-table tbody tr");
      assert.equal(await rows.count(), 1, "Filter did not apply");
      await press("Escape");
      assert.equal(await rows.count(), 6, "Escape did not clear filter");
      await enter(".wb-table th button");
      assert(await visible(".wb-table [aria-sort=ascending]"), "Enter did not sort");
      await tabTo(page, ".wb-grip");
      const width = () => page.locator(".wb-table th").first().evaluate((el) => el.offsetWidth);
      const before = await width();
      await press("ArrowRight");
      assert(await width() > before, "ArrowRight did not resize column");
      await tabTo(page, ".artifact-nav button");
      const image = page.locator(".wb-images img");
      const alt = await image.getAttribute("alt");
      await press("ArrowRight");
      assert.notEqual(await image.getAttribute("alt"), alt, "ArrowRight did not advance carousel");
      await press("ArrowLeft");
      assert.equal(await image.getAttribute("alt"), alt, "ArrowLeft did not reverse carousel");
      await enter(".wb-files .row");
      assert(await focused(".wb-drawer button"), "Drawer did not receive focus");
      await press("Escape");
      assert(!await visible(".wb-drawer") && await focused(".wb-files .row"), "Drawer Escape failed");
      break;
    }
    case "decisions": {
      await tabTo(page, ".q-o");
      await press("ArrowDown");
      assert(
        await focused(".q-o") && await page.locator(".q-o").nth(1).evaluate((el) => el === document.activeElement),
        "ArrowDown did not change choice",
      );
      await press("Enter");
      assert(await focused(".replay"), "Answer did not move focus to reset");
      await enter(".island button");
      assert(await visible("#detail-0"), "Island did not open");
      await press("Escape");
      assert(!await visible("#detail-0"), "Island Escape failed");
      break;
    }
    case "studio": {
      await enter('[data-seat="seat-1"]');
      assert(await focused('[data-seat="seat-1"][aria-pressed=true]'), "Graph node lost selection or focus");
      await enter(".g-claim input");
      await enter("[data-next]");
      await tabTo(page, "[data-way=agent]");
      await press("ArrowRight");
      assert(
        await focused("[data-way=terminal][aria-selected=true]") && await visible("[data-for=terminal]"),
        "Setup tab selection failed",
      );
      await press("ArrowLeft");
      assert(await focused("[data-way=agent][aria-selected=true]"), "Setup reverse tab failed");
      await motion(page, failures);
      await semantics(page, failures);
      break;
    }
    case "typography":
      await enter(".long-label summary");
      assert(await visible(".long-label details[open] p"), "Long label failed to expand");
      break;
    case "resilience":
      await enter("[data-state-id=helper-retry] .cbtn");
      assert.match(await page.locator("[data-state-id=helper-retry] [role=status]").innerText(), /31 readings/);
      break;
    case "layers":
      await tabTo(page, "#review-commands button");
      await press("Escape");
      assert(await focused(".layer-scene .irow") && !await visible("#review-commands"), "Commands failed to close");
      await tabTo(page, ".walk input[type=checkbox]");
      await press("Space");
      await press("Tab");
      await press("Enter");
      assert.match(await page.locator(".walk output").innerText(), /No chart/);
      break;
    default:
      throw new Error("Missing keyboard journey for " + section);
  }
}
