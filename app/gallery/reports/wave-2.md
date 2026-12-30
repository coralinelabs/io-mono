# Shore Gallery · Wave 2 verification

All gates passed on 30 December 2026 with Chromium 133.0.6943.0, Node 22.24.0 and Deno 2.9.8. The desktop gallery opens in Deep Navy even when the browser prefers a light theme. The [reproduction instructions](../README.md) include the local browser and release media options.

## Offline visual regression

The reference run captured the [41 states](../matrix.mjs) independently. Two subsequent comparisons matched the same reference, including the integrated run after the lab and inspector changes. The renderer kept the initial viewport fixed and captured the full page, including content below the fold.

| Initial viewport | States per theme | Navy and Daylight captures | Pixels compared per run | Changed |
|---|---:|---:|---:|---:|
| 1440 × 900 | 41 | 82 | 106,272,000 | 0 |
| 390 × 844 | 41 | 82 | 27,136,980 | 0 |
| 320 × 640 | 3 | 6 | 1,494,400 | 0 |
| **Total** | | **170** | **134,903,380** | **0.00%** |

The smallest viewport covers the interrupted transfer, layered review and keyboard walkthrough. All 41 states also run at 320px in the layout audit. VRT compares isolated states. Separate browser journeys cover the inspector and lab.

Seven [PNG engine tests](../vrt/diff_test.mjs) passed. They cover different encodings of identical pixels, a 2px translation, individual RGBA changes, luminance, region connectivity, resizing and a full-frame recolor. Independent Chromium navigations reproduced the same image exactly. Moving the Deep Navy sample card 2px changed 32,337 pixels in 427 connected regions. The [heatmap](../screenshots/navy/desktop/vrt-heatmap.jpg) shows the intentional change.

## Integrated gates

| Gate | Result |
|---|---|
| Gallery tests | Eight Node tests, four Deno token tests and the browser journey passed. Independent screenshots verified primary, muted, button and focus ratios within 0.15 of the meter across three settings, including bright untinted glass. |
| [Frontend audit](zero-stub-audit.md) | No unresolved findings. All 114 initially visible specimen controls were exercised. Both diff layouts passed 36 combinations of theme, language and width. |
| [Rendered accessibility](a11y.md) | All 22 area and theme combinations passed. The audit collected 1,936 contrast samples and traversed 382 Tab stops. Repeated samples across scroll positions and themes are included. |
| [Performance](perf-benchmark.md) | Five workloads passed their action and data checks. Both JavaScript and CSS met raw and compressed byte budgets. Timings are diagnostic. |
| App suite | All 165 tests passed. The gallery runner used verified local release media for the two tests that require it. |
| Repository checks | Deno check and lint passed. The translation check passed for 660 segments in each of three locales. Gallery TypeScript, lint and formatting checks passed. |

## Visual review

The [52-image matrix](../screenshots/README.md) includes desktop and phone captures in both themes. Review covered wrapping of Russian and Chinese labels, the nested table, the attachment tray, layered approval controls, all three VRT modes and the live token lab. At phone width the sample curtain sits at 40% to leave the title readable. The walkthrough shows focus on the format selector. The lab shows the 3px focus ring on the report button.

The reference PNGs and comparison output stay in the local ignored cache. The two intentional-shift source images and the review matrix are checked in. Pixel equality is specific to the tested environment. The rendered checks sample selected states and do not establish full WCAG conformance.
