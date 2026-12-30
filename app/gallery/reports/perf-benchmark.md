# Shore UI performance benchmark

2026-12-30T05:36:56.872Z · Chromium 133.0.6943.0 · Node v22.24.0 · deno 2.9.8 (stable, release, x86_64-unknown-linux-gnu) · Navy, 1440 × 900 CSS pixels. Chromium ran with GPU acceleration disabled. The Shore backdrop alone measured 60.0 FPS during a 1.2-second calibration.

## Before and after

The baseline ran at 2026-12-30T04:53:54.245Z in Chromium 133.0.6943.0 with 9.5 FPS at idle. Changes are relative to that single run. Lower latency and higher FPS are preferable.

| Metric | Before | After | Change |
| --- | ---: | ---: | ---: |
| 5,000 messages · mount (ms) | 1546.5 | 231.1 | -85.1% |
| 5,000 messages · FPS | 7.9 | 56.3 | 610.8% |
| 10,000 CSV rows · mount (ms) | 697.7 | 366.6 | -47.5% |
| CSV sort (ms) | 638.8 | 441.4 | -30.9% |
| Mean filter key (ms) | 205.2 | 54.3 | -73.5% |
| 2,500 diff lines · mount (ms) | 644.0 | 150.0 | -76.7% |
| 2,500 diff lines · FPS | 7.2 | 37.7 | 421.6% |
| 120 tokens/s · mount (ms) | 238.8 | 33.3 | -86.1% |
| 120 tokens/s · FPS | 8.5 | 49.9 | 488.2% |
| 51 Studio nodes · mount (ms) | 204.3 | 64.6 | -68.4% |
| 51 Studio nodes · FPS | 8.4 | 34.7 | 311.5% |

The current implementation avoids filtering a moving full-screen layer behind the opaque Shore canvas. Glass surfaces retain their own backdrop blur. The browser defers layout of older offscreen chat turns while preserving decision cards. CSV filtering retains matching rows in place as a search narrows.

## Initial render

Mount includes fixture generation and two animation frames. Sync covers the synchronous portion only. Nodes count the live document tree, including text. Heap is the JavaScript memory in use reported by CDP before interactions, without forced garbage collection.

| Workload | Sync (ms) | Mount (ms) | DOM nodes | Heap (MiB) | Tasks >50 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 5,000 messages | 178.0 | 231.1 | 49054 | 4.2 | 1 |
| 10,000 CSV rows | 61.2 | 366.6 | 50055 | 4.2 | 1 |
| 2,500 diff lines | 15.5 | 150.0 | 22645 | 2.4 | 1 |
| 120 tokens/s | 3.5 | 33.3 | 65 | 1.9 | 0 |
| 51 Studio nodes | 18.4 | 64.6 | 761 | 2.4 | 0 |

## Interactions

| Workload | Duration (ms) | FPS | p95 frame (ms) | Missed frames | Tasks >50 ms | Blocking (ms) | Layouts | Layout (ms) | CLS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5,000 messages | 2449.9 | 56.3 | 33.3 | 9 | 0 | 0.0 | 131 | 370.3 | 0 |
| 10,000 CSV rows | 983.3 | 24.4 | 100.0 | 35 | 2 | 423.0 | 11 | 462.8 | 0 |
| 2,500 diff lines | 2466.5 | 37.7 | 33.4 | 55 | 0 | 0.0 | 0 | 0.0 | 0 |
| 120 tokens/s | 10016.2 | 49.9 | 33.4 | 101 | 0 | 0.0 | 1179 | 264.5 | 0 |
| 51 Studio nodes | 2216.5 | 34.7 | 33.4 | 56 | 0 | 0.0 | 48 | 16.2 | 0 |

- ChatView rendered 2,500 user and assistant pairs. The scroll traversed 444706 px.
- The CSV viewer sorted 10,000 readings numerically in **441.4 ms**. Typing `pier 0` took **54.3 ms** per key on average, with a maximum of 110.1 ms. The parser read four files of 2,500 rows within the app's per-file limits. One table handled all sorting and filtering.
- The diff traversed 67047 px across ten files, each with 125 removed and 125 added lines. The workload renders every change at once, beyond the app's normal 200-change page.
- The stream delivered 1200 markdown pieces, 75 code fences and 40 thinking updates over 10.0 s. The final formatted output must match the complete source. Each synthetic token directly invokes ChatView, exceeding the normal app delivery rate of at most one delta refresh per animation frame.
- A 48-step pointer drag panned the canvas 300 × 160 px in 1534.0 ms including Playwright dispatch. Six zoom operations took up to 53.0 ms. Three complete 17-node Studio maps share a board to respect production graph limits.

## Web bundle budgets

| Asset | Bytes | Limit | Gzip bytes | Gzip limit | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| app.js | 1007092 | 1075200 | 282062 | 312320 | Pass |
| app.css | 195242 | 209920 | 45093 | 51200 | Pass |

Exact byte lengths of the minified Deno browser IIFE from app/src/main.ts and the unchanged bytes of app/app.css. Counts exclude the deployment-specific installer and domain prelude, fonts, images and gallery code. Each file is gzipped independently at level 9. The runner exits unsuccessfully if either budget is exceeded.

## Method and reproduction

Run `node bench/run.mjs` in app/gallery with the Playwright browser installed. Pass `--baseline` to deliberately replace the reference measurement before a change. Each workload gets a fresh page. Full samples, counters and reference data are in [the JSON report](perf-benchmark.json).

Smooth scroll follows a cosine curve over 2.4 seconds. FPS uses animation frame callbacks, and missed frames are estimated by rounding each interval to 60 Hz slots (16.67 ms budget). Input latency spans the event through the second animation frame. PerformanceObserver measures tasks over 50 ms, their excess duration, and the largest cumulative layout shift session excluding recent input. CDP reports layout work. These are headless diagnostics and depend on browser, CPU, graphics and background load.
