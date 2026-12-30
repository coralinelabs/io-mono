// CHROMIUM_PATH=/path/to/chromium node a11y/run.mjs
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { matrix } from "../matrix.mjs";
import { withGallery } from "../browser.mjs";
import { journey, motion, semantics, walk } from "./keyboard.mjs";
import { ratio, samplePage } from "./pixels.mjs";

assert.equal(ratio([255, 255, 255], [0, 0, 0]), 21);
assert.equal(ratio([128, 128, 128], [128, 128, 128]), 1);
assert(ratio([255, 255, 255], [119, 119, 119]) < 4.5);
assert(ratio([255, 255, 255], [118, 118, 118]) > 4.5);

const findings = [];
const sections = ["toolbar", ...Object.keys(matrix), "vrt", "lab"];
const baseline = new URL("baseline.json", import.meta.url);
const reports = new URL("../reports/", import.meta.url);
const results = [];
let version;

await withGallery(async (browser, url) => {
  version = browser.version();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(4000);
  // A 50% white sheet over black produces mid-grey. A second half-opacity
  // layer of ink must fail, even though opaque black on white would pass.
  await page.setContent(`<body style="background:black"><div style="background:#ffffff80;color:black">
    <p>Opaque</p><p style="opacity:.5">Faint</p></div></body>`);
  const [opaque, faint] = await samplePage(page);
  assert(Math.abs(opaque.minimum - ratio([0, 0, 0], [128, 128, 128])) < .05);
  assert(faint.minimum < 3 && opaque.minimum > 4.5);
  for (const theme of ["navy", "daylight"]) {
    for (const section of sections) {
      const [path, target] = {
        toolbar: ["/?section=surfaces", ".controls"],
        vrt: ["/stage?tab=vrt&demo=1", ".vrt-view"],
        lab: ["/stage?tab=lab", ".lab-card"],
      }[section] ?? ["/stage?section=" + section, `[data-section="${section}"]`];
      await page.goto(url + path + "&theme=" + theme);
      await page.waitForSelector(target);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all([...document.images].map((image) => image.decode()));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      assert.equal(await page.getAttribute("html", "data-bg"), theme === "navy" ? "dark" : "light");
      const errors = [];
      const controls = await semantics(page, errors);
      await motion(page, errors);
      const samples = await samplePage(page);
      const stops = await walk(page, errors);
      try {
        await journey(page, section, samples, errors);
      } catch (error) {
        errors.push(error.message);
      }
      for (const kind of ["text", "control"]) {
        if (!samples.some((s) => s.kind === kind)) errors.push("Missing " + kind + " samples");
      }
      const minimum = (kind) => {
        const values = samples.filter((s) => s.kind === kind).map((s) => s.minimum);
        return values.length ? Math.min(...values).toFixed(2) : "—";
      };
      const low = new Map();
      for (const { minimum, threshold, name } of samples) {
        if (minimum < threshold && (!low.has(name) || minimum < low.get(name).minimum)) {
          low.set(name, { minimum, threshold });
        }
      }
      for (const [name, { minimum, threshold }] of low) {
        errors.push(`${name} · ${minimum.toFixed(2)}:1 below ${threshold}:1`);
      }
      const row = [
        theme,
        section,
        samples.length,
        minimum("text"),
        minimum("large"),
        minimum("control"),
        controls,
        stops,
        errors.length ? "Fail" : "Pass",
      ];
      console.log(row.join("  "));
      results.push(row);
      for (const error of errors) {
        const finding = `${theme} / ${section} / ${error}`;
        findings.push(finding);
        console.error("  " + finding);
      }
    }
  }
});

if (process.argv.includes("--baseline")) {
  writeFileSync(baseline, JSON.stringify({ results, findings }, null, 2) + "\n");
} else if (!process.argv.includes("--check")) {
  const before = JSON.parse(readFileSync(baseline, "utf8"));
  const list = (issues) => issues.length ? issues.map((s) => "- " + s).join("\n") : "No findings.";
  const table = (rows) =>
    [
      "| Theme | Area | Samples | Normal | Large | UI | Named controls checked | Tab stops | Result |",
      "|---|---|---:|---:|---:|---:|---:|---:|---|",
      ...rows.map((row) => "| " + row.join(" | ") + " |"),
    ].join("\n");
  mkdirSync(reports, { recursive: true });
  writeFileSync(
    new URL("a11y.md", reports),
    `# Shore accessibility audit

Run \`node a11y/run.mjs\` in \`app/gallery\` with Playwright Chromium. The command exits nonzero on findings. Use \`--check\` for a read-only run.

## Current results

${table(results)}

${list(findings)}

## Before corrections

The [saved baseline](../a11y/baseline.json) measured the selected file size and the text in settled decisions against Daylight glass. Both fell below 4.5:1. The file metadata now uses the stronger secondary text token. Settled decisions now inherit the theme's glass card color instead of a dark overlay.

${table(before.results)}

${list(before.findings)}

## Verification scope

- Chromium ${version} at 1440 × 900, English, with reduced motion requested. Both themes cover the toolbar, token dialog, glass popover, eight sections, VRT sample and default lab presets.
- The ratio columns show the minimum per category. The check uses unrounded values. WCAG AA requires 4.5:1 for normal text, 3:1 for large text (24 CSS px or 18.67 px at weight 700+) and 3:1 for control icons and resize grips.
- The browser hides text and icon paint while keeping the same layout and translucent layers. Screenshots at successive scroll positions capture the effective background. Up to three visible points per text line or graphic are compared against its computed ink, composited with alpha and ancestor opacity. Repeated lines in overlapping views count again. Disabled and hidden content is excluded.
- Every rendered Tab stop is traversed forwards and backwards. Screenshot pairs compare focused and blurred edges, requiring a 3:1 change on at least 12 pixels and the browser's visible focus state. Chromium's accessibility tree supplies roles and accessible names. Icon buttons are also checked for explicit ARIA names.
- Keyboard journeys cover the dialog, isolation, composer, traces, CSV, carousel, file drawer, decisions, Island and Studio. Additional paths traverse gallery tabs, long labels, helper retry, command dismissal, the focus walkthrough, swipe curtain, heatmap, sliders and CSS disclosure.
- Native range and checkbox values are excluded from text sampling. These controls have separate checks for names, keyboard actions and visible focus. Motion checks cover CSS animations, transitions, smooth scrolling and the automatic typing indicator.
- These are regression checks. They do not certify WCAG conformance, every possible scroll position or the contents of artwork and images.
`,
  );
}
if (findings.length) process.exitCode = 1;
