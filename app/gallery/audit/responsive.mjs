import assert from "node:assert/strict";

import { stateIds } from "../matrix.mjs";

const profiles = [[1440, 900], [1280, 800], [834, 1112], [390, 844], [320, 640], [1024, 768]];
export const themes = ["navy", "daylight"];

// Check scroll ranges inside each document, not just document.scrollWidth. An
// outer overflow:hidden can mask clipped controls. A scrollable data view
// (e.g. a wide CSV or canvas) owns its overflow but still has to fit its card.
export function inspect() {
  const issues = [];
  const name = (el) => el.id || el.dataset.stateId || el.className || el.localName;
  const label = (el) => (el.closest("[data-state-id]")?.dataset.stateId ?? "toolbar") + " / " + name(el);
  for (
    const node of document.querySelectorAll(
      "html, body, .tools, nav, .controls, main, [data-section], .specimens, .specimen, .specimen-body, .specimen>header",
    )
  ) {
    if (node.scrollWidth > node.clientWidth + 1) {
      issues.push(label(node) + " overflows by " + (node.scrollWidth - node.clientWidth) + "px");
    }
  }
  for (
    const control of document.querySelectorAll("button, select, textarea, input, summary, [role=separator], a[href]")
  ) {
    if (!control.getClientRects().length || getComputedStyle(control).visibility !== "visible") continue;
    const box = control.getBoundingClientRect();
    if (!box.width || !box.height) issues.push(label(control) + " has zero area");
    if (control.matches("button,summary") && control.scrollWidth > control.clientWidth + 2) {
      issues.push(label(control) + " label overflows by " + (control.scrollWidth - control.clientWidth) + "px");
    }
    for (const horizontal of [true, false]) {
      for (let ancestor = control.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        const overflow = horizontal ? style.overflowX : style.overflowY;
        const scrollable = horizontal
          ? ancestor.scrollWidth > ancestor.clientWidth
          : ancestor.scrollHeight > ancestor.clientHeight;
        if (["auto", "scroll"].includes(overflow) && scrollable) break;
        if (["hidden", "clip"].includes(overflow) || ancestor.matches(horizontal ? "article,html" : "article")) {
          const outer = ancestor.getBoundingClientRect();
          const outside = horizontal
            ? box.left < outer.left - 1 || box.right > outer.right + 1
            : box.top < outer.top - 1 || box.bottom > outer.bottom + 1;
          if (outside) {
            issues.push(label(control) + " outside " + name(ancestor) + (horizontal ? " horizontally" : " vertically"));
            break;
          }
        }
      }
    }
  }
  return [...new Set(issues)];
}

export async function ready(context) {
  await context.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((i) => i.decode()));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

export async function responsiveAudit(browser, url) {
  const failures = [];
  const page = await browser.newPage({ reducedMotion: "reduce" });
  let checks = 0;
  const rows = [];
  for (const theme of themes) {
    for (const lang of ["en", "ru", "zh"]) {
      await page.goto(url + "/?lang=" + lang + "&theme=" + theme);
      const stage = page.frames().find((f) => f.url().includes("/stage?"));
      await stage.locator(".gallery-prefs").waitFor();
      assert.equal(await stage.locator("[data-state-id]").count(), stateIds.length);
      assert.ok((await stage.getAttribute("html", "lang")).startsWith(lang));
      assert.equal(await stage.getAttribute("html", "data-bg"), theme === "navy" ? "dark" : "light");
      for (const [width, height] of profiles) {
        await page.setViewportSize({ width, height });
        await page.selectOption("#viewport", width === 1024 ? "" : String(width));
        await ready(stage);
        assert.equal(await stage.evaluate(() => innerWidth), width);
        const errors = [...await page.evaluate(inspect), ...await stage.evaluate(inspect)];
        const before = await stage.locator("[data-state-id=diff] .wb-diff .cl").count();
        await stage.locator("[data-state-id=diff] .preview-modes button").last().click();
        await ready(stage);
        assert.ok(await stage.locator("[data-state-id=diff] .wb-split .cl").count() >= before);
        errors.push(...await stage.evaluate(inspect));
        await stage.locator("[data-state-id=diff] .preview-modes button").first().click();
        const screen = width === 1024 ? "Full Bleed (1024)" : width;
        const unique = [...new Set(errors)];
        for (const error of unique) failures.push([theme, lang, screen, error].join(" / "));
        rows.push([theme, lang, screen, unique.length]);
        checks++;
      }
    }
  }
  await page.close();
  const markdown = [
    "## Responsive review",
    "",
    `All ${stateIds.length} states were inspected at ${checks} combinations of theme, language and width, in both unified and split diff modes. Playwright measured document, toolbar and card overflow, button labels, control bounds and zero-area controls. Scrollable regions such as tables and the graph can scroll within the available space.`,
    "",
    "| Theme | Locale | 1440 | 1280 | 834 | 390 | 320 | Full Bleed (1024) |",
    "|---|---|---:|---:|---:|---:|---:|---:|",
    ...rows.filter(([, , w]) => w === 1440).map(([theme, lang]) => {
      const counts = rows.filter(([t, l]) => theme === t && lang === l).map((row) => row[3]);
      return "| " + [theme, lang, ...counts].join(" | ") + " |";
    }),
    "",
    "Cells count distinct layout findings.",
    "",
    ...failures.map((failure) => "- " + failure),
  ].join("\n");
  return { failures, markdown };
}
