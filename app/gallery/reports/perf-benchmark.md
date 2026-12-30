# Shore UI performance benchmark

2026-12-30T04:56:19.880Z · Chromium 133.0.6943.0 · Node v22.24.0 · deno 2.9.8 (stable, release, x86_64-unknown-linux-gnu) · Navy, 1440 × 900 CSS pixels. Chromium ran with GPU acceleration disabled. The Shore backdrop alone measured 60.0 FPS during a 1.2-second calibration.

## Before and after

The baseline ran at 2026-12-30T04:53:54.245Z in Chromium 133.0.6943.0 with 9.5 FPS at idle. Changes are relative to that single run. Lower latency and higher FPS are preferable.

| Metric | Before | After | Change |
| --- | ---: | ---: | ---: |
| 5,000 messages · mount (ms) | 1546.5 | 258.0 | -83.3% |
| 5,000 messages · FPS | 7.9 | 44.2 | 457.6% |
| 10,000 CSV rows · mount (ms) | 697.7 | 397.2 | -43.1% |
| CSV sort (ms) | 638.8 | 360.7 | -43.5% |
| Mean filter key (ms) | 205.2 | 52.8 | -74.3% |
| 2,500 diff lines · mount (ms) | 644.0 | 183.8 | -71.5% |
| 2,500 diff lines · FPS | 7.2 | 40.8 | 464.6% |
| 120 tokens/s · mount (ms) | 238.8 | 33.2 | -86.1% |
| 120 tokens/s · FPS | 8.5 | 59.2 | 597.6% |
| 51 Studio nodes · mount (ms) | 204.3 | 56.2 | -72.5% |
| 51 Studio nodes · FPS | 8.4 | 42.7 | 405.8% |

The current implementation avoids filtering a moving full-screen layer behind the opaque Shore canvas. Glass surfaces retain their own backdrop blur. The browser defers layout of older offscreen chat turns while preserving decision cards. CSV filtering retains matching rows in place as a search narrows.

## Initial render

Mount includes fixture generation and two animation frames. Sync covers the synchronous portion only. Nodes count the live document tree, including text. Heap is the JavaScript memory in use reported by CDP before interactions, without forced garbage collection.

| Workload | Sync (ms) | Mount (ms) | DOM nodes | Heap (MiB) | Tasks >50 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 5,000 messages | 193.9 | 258.0 | 49054 | 4.2 | 1 |
| 10,000 CSV rows | 69.9 | 397.2 | 50055 | 4.3 | 1 |
| 2,500 diff lines | 14.8 | 183.8 | 22645 | 2.4 | 2 |
| 120 tokens/s | 3.8 | 33.2 | 65 | 1.9 | 0 |
| 51 Studio nodes | 15.1 | 56.2 | 761 | 2.4 | 0 |

## Interactions

| Workload | Duration (ms) | FPS | p95 frame (ms) | Missed frames | Tasks >50 ms | Blocking (ms) | Layouts | Layout (ms) | CLS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5,000 messages | 2466.6 | 44.2 | 33.4 | 39 | 0 | 0.0 | 104 | 374.6 | 0 |
| 10,000 CSV rows | 916.6 | 25.1 | 99.9 | 32 | 3 | 344.0 | 11 | 395.5 | 0 |
| 2,500 diff lines | 2449.8 | 40.8 | 33.4 | 47 | 0 | 0.0 | 0 | 0.0 | 0 |
| 120 tokens/s | 9999.5 | 59.2 | 16.8 | 8 | 0 | 0.0 | 1179 | 210.9 | 0 |
| 51 Studio nodes | 1849.9 | 42.7 | 33.4 | 32 | 0 | 0.0 | 48 | 15.3 | 0 |

- ChatView rendered 2,500 user and assistant pairs. The scroll traversed 444601 px.
- The CSV viewer sorted 10,000 readings numerically in **360.7 ms**. Typing `pier 0` took **52.8 ms** per key on average, with a maximum of 110.3 ms. The parser read four files of 2,500 rows within the app's per-file limits. One table handled all sorting and filtering.
- The diff traversed 67047 px across ten files, each with 125 removed and 125 added lines. The workload renders every change at once, beyond the app's normal 200-change page.
- The stream delivered 1200 markdown pieces, 75 code fences and 40 thinking updates over 10.0 s. The final formatted output must match the complete source. Each synthetic token directly invokes ChatView, exceeding the normal app delivery rate of at most one delta refresh per animation frame.
- A 48-step pointer drag panned the canvas 300 × 160 px in 1271.0 ms including Playwright dispatch. Six zoom operations took up to 49.5 ms. Three complete 17-node Studio maps share a board to respect production graph limits.

## Web bundle budgets

| Asset | Bytes | Limit | Gzip bytes | Gzip limit | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| app.js | 1007093 | 1075200 | 282064 | 312320 | Pass |
| app.css | 197614 | 209920 | 45536 | 51200 | Pass |

Exact byte lengths of the minified Deno browser IIFE from app/src/main.ts and the unchanged bytes of app/app.css. Counts exclude the deployment-specific installer and domain prelude, fonts, images and gallery code. Each file is gzipped independently at level 9. The runner exits unsuccessfully if either budget is exceeded.

## Method and reproduction

Run `node bench/run.mjs` in app/gallery with the Playwright browser installed. Pass `--baseline` to deliberately replace the reference measurement before a change. Each workload gets a fresh page. Full samples, counters and reference data are in [the JSON report](perf-benchmark.json).

Smooth scroll follows a cosine curve over 2.4 seconds. FPS uses animation frame callbacks, and missed frames are estimated by rounding each interval to 60 Hz slots (16.67 ms budget). Input latency spans the event through the second animation frame. PerformanceObserver measures tasks over 50 ms, their excess duration, and the largest cumulative layout shift session excluding recent input. CDP reports layout work. These are headless diagnostics and depend on browser, CPU, graphics and background load.
