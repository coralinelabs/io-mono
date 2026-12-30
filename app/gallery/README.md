# Io Shore Gallery

This offline preview uses the app's CSS, canvas, localization catalogs and component renderers. The data is synthetic. Signing, setup and messaging controls change the local preview only. No backend, installer, deployment configuration or browser extension is needed.

From `app/gallery`, use Node 22+, npm and Deno 2 with `deno bundle` support.

```sh
npm ci
npx playwright install chromium
npm start
```

Open [the local gallery](http://127.0.0.1:4173). The loopback server bundles once at startup, so restart it after edits. Set `PORT` to change the port. The default is Deep Navy even if the OS prefers light. Restored app web fonts are used when available, with system fallbacks for source-only checkouts.

The States tab filters [41 previews](matrix.mjs) across eight sections. Each expand button isolates one state. The URL preserves the tab, theme, language, width and filters. Fixed widths from 320 to 1440px use a real iframe and scroll horizontally if wider than the window. Full Bleed follows the window. Changing language reloads both documents because Io resolves its catalog on startup. Use the arrow keys, Home and End to switch tabs.

- [Phone conversation in Chinese](http://127.0.0.1:4173/?section=conversation&width=390&lang=zh)
- [Daylight CSV in Russian](http://127.0.0.1:4173/?state=csv&theme=daylight&lang=ru)
- [Just the Studio canvas](http://127.0.0.1:4173/stage?state=studio-map)
- [Long Russian and Chinese labels, 180-character paths and URLs, mixed scripts and nested markdown](http://127.0.0.1:4173/?section=typography&width=320)
- [Reconnect, backoff, empty workspace, helper retry, attachment tray and offline phone cases](http://127.0.0.1:4173/?section=resilience&width=390)
- [Layered Island, command menu, split diff, pending decision and toast](http://127.0.0.1:4173/?state=layered-review)
- [Keyboard walkthrough](http://127.0.0.1:4173/?state=keyboard) highlights the active step as you Tab through a five-control form. Shift+Tab retraces the order.

The CSV resize handles, split diff, simulated decisions and Studio board controls are gallery adapters. Production CSV filtering and sorting, unified changes, file markup, approval and question cards, StudioMap, markdown, code copy and setup tabs run directly. The gallery never submits a script or saves a device.

## Visual regression

From `app/gallery`, run these commands with the same Chromium executable, fonts, OS and display settings. After the initial prerequisite installation all captures and comparisons run locally.

```sh
npm run vrt:self-test
npm run vrt:baseline
# Make the changes under review.
npm run vrt:compare
```

The [capture configuration](vrt/capture.mjs) covers both themes, all 41 states at 1440 × 900 and 390 × 844, and three additional 320 × 640 cases in both themes. These 170 full-page PNGs use a fixed UTC date, a 1× pixel scale, a seeded Shore canvas, reduced motion, no caret and settled fonts and images. The two long-label cases also switch the surrounding UI to Russian and Chinese.

The baseline command replaces the local reference after a successful run. Compare checks the rendered IDs and saved matrix, exits nonzero on a missing baseline or any changed pixel, and keeps the last completed report available. The ignored `.cache/vrt/` directory holds the reference PNGs, comparison images and `compare/manifest.json`. Preserve a known-good reference until you have reviewed the differences. A browser or font change can cause genuine rasterization differences.

Open the [VRT Inspector](http://127.0.0.1:4173/?tab=vrt) and use Refresh after a comparison. Changed cases appear first. Switch between side-by-side images, a curtain you can drag or adjust with arrow keys, and a heatmap. Magenta marks every changed RGBA pixel. The table shows the 20 largest eight-connected regions. The JSON contains every bounding box, changed count, percentage and mean and peak absolute differences in linearized relative luminance. For translucent pixels the engine uses the larger difference over black and white. Different sizes align at the top left, with missing pixels counted as changes.

The inspector opens a [built-in 2px shift](http://127.0.0.1:4173/?tab=vrt&demo=1) until the first comparison. The sample stays available at that link. See the [Wave 2 results](reports/wave-2.md) for the full comparison and test counts.

## Design Token & Glass Lab

Open the [Token Lab](http://127.0.0.1:4173/?tab=lab) and choose Deep Navy Flagship, Midnight High-Contrast, Ocean Glass or Daylight Crisp. Adjust brightness, tint alpha, blur, saturation, specular rim opacity and accent hue. Reset restores the selected preset. Changing the gallery theme loads its default preset. Edits stay in this preview and reset when you leave the tab.

The Island uses the live CSS backdrop filter. The report card renders the filtered Shore canvas and glass tint into the same pixel buffer the meter reads. The meter uses the minimum contrast over each text line and the 3px focus outline, and the solid label and button colors. Tab to the report button to reveal the ring. Normal text thresholds are 4.5:1 and 7:1. Focus uses 3:1 against adjacent glass and the same pixels before focus. The keyboard test also checks the outline area. Badges use unrounded values. Try maximum brightness and zero tint on Ocean Glass to see low-contrast warnings.

**Copy CSS Token Patch** copies a theme-scoped `:root` override for the end of `app.css`, including the canvas brightness rule and reduced-transparency safeguards. View CSS exposes the same patch for manual copying. The lab never edits app files.

## Checks

Use `npm test` to exercise the toolbar, locales, diff engine, token generation and representative interactions. The test also compares live meter readings with independent screenshot samples. Browser commands accept `CHROMIUM_PATH` for an existing executable. Use `npm run unit` to run the full Deno app suite.

The extension and Places tests expect the repository's optional release media. In a checkout missing those assets, set `IO_MEDIA_ROOT` to a local checkout with the restored files. The runner checks the icons and wallpapers against this repository's `media.json`, copies the two unchanged media-dependent tests and their assets into a temporary folder under `.cache/`, and runs all tests against the current sources. It removes that folder on exit.

## Performance

Run `npm run bench` to regenerate the [benchmark report](reports/perf-benchmark.md) and [raw measurements](reports/perf-benchmark.json). The checked-in reference is retained unless you explicitly capture a new reference with `npm run bench -- --baseline`. Run on a quiet machine with the same Chromium version for comparisons. Browser actions, workload counts, final streamed markup, CSV row preservation and compressed and raw size limits are checked automatically. Timing is diagnostic and varies by machine.

The benchmark uses the app's minified browser bundle without deployment-injected variables. The synthetic streaming case calls ChatView for each token to stress the renderer directly. Normal app delivery batches deltas on animation frames. Large CSV data combines four valid previews into one interactive table and the 51-node case uses three maps on one board, preserving production limits.

## Accessibility

Run `npm run a11y` for [the accessibility report](reports/a11y.md) or `npm run a11y -- --check` to check without updating it. The reference results live in `a11y/baseline.json`. The audit samples actual rendered backgrounds under text and controls, compares focused and blurred screenshots during keyboard navigation, checks Chromium's accessibility tree and exercises reduced motion. Results are limited to the sampled content, states and browser.

## Frontend audit and visual review

- `npm run audit` runs the static scan, control journeys and responsive checks. It refreshes [the zero-stub report](reports/zero-stub-audit.md) and fails on unresolved findings. The production entry check intercepts availability responses locally.
- `npm run screenshots` rebuilds the [visual matrix](screenshots/README.md). Review the four columns for clipping, contrast and alignment. Each overview includes the toolbar and each section capture extends to its natural height.
- `npm test` includes a regression test that seeds a missing translation, orphan style, broken controls and unfinished text in memory and verifies that the scanner reports them.

Run the remaining checks from the repository root. The gallery uses browser TypeScript and Node ES modules, isolated from the production build and frozen app lockfile.

```sh
deno task check
deno task i18n:check
deno check --config app/deno.json --node-modules-dir=none app/gallery/*.ts app/gallery/bench/*.ts app/gallery/vrt/*.ts app/gallery/lab/*.ts
deno lint app/src app/ext app/test app/build.ts app/gallery
```
