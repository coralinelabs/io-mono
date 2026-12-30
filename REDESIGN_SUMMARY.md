# Io · Shore, Navy and Glass

Five local commits on `feat/io-shore-site` from `2c58ec1`. Each milestone passed `deno task check`, `deno task i18n:check`, `deno test --cached-only --allow-all test/site_test.ts`, a static build and desktop and mobile screenshot review in both color schemes.

| Milestone | Commit | What changed | Local screenshots |
| --- | --- | --- | --- |
| M1 | `6f83075` | Shared type, spacing, Navy and light palettes, glass surfaces and responsive frames for Io and the lab. | `.screenshots/M1/` · 12 |
| M2 | `d3db826` | Interactive field walk with a morning report, Preview, Activity, Files, Decisions and Studio. The prints come from the supplied Shore prototype. | `.screenshots/M2/` · 40 pages and 42 demo states |
| M3 | `e5c7cb1` | Setup, downloads, architecture, documentation, recovery, 404 and the lab. Preserved the script-free October archive. | `.screenshots/M3/` · 52 |
| M4 | `e1cfc56` | Keyboard navigation, touch targets, motion controls, opt-in video and stronger locale checks. | `.screenshots/M4/` · 32 pages and 6 motion checks |
| M5 | This commit | Smoothed the mobile scene edge, aligned the footer and download cards, refined Russian and Chinese text, and kept focus visible when changing views. | `.screenshots/M5/` · two passes of 304, plus 42 demo and 6 motion captures |

## Final review

[Pass 1](.screenshots/M5/pass-1/) and [pass 2](.screenshots/M5/pass-2/) each cover all 38 HTML outputs, including daily scenes, all three languages, the lab and the archive. Each has viewport and full-page PNGs at 1440 × 900 and 390 × 844 in dark and light. Long pages use tiled captures through the footer. Each folder includes `audit.json` and `verification.json`.

Both passes were clean. Of 304 image pairs, 265 matched byte for byte. The other 39 showed scene motion or minor differences in antialiasing. All pages had one main landmark and one primary heading, with no detected overflow, clipping or browser errors.

Start with [desktop](.screenshots/M5/pass-2/home-desktop-dark.png), [mobile](.screenshots/M5/pass-2/home-mobile-light-full.png), [the demo](.screenshots/M5/demo/) or [the lab](.screenshots/M5/pass-2/org-desktop-light-full.png). Screenshots and logs stay local.

- 311 files checked, 716 segments across three locales, 12 site tests and six additional i18n tests passed.
- Verified 1,526 local URL references and 692 layout and interaction states at 320, 360, 768 and 1024 pixels. Checked keyboard flow, reduced motion, motion controls and no-script fallbacks.
- The English Mont-Saint-Michel page's HTML, CSS and JavaScript total 49,004 bytes gzipped, excluding fonts and media.

Chromium ran against a local preview. The build used fonts, installer and browser packages from the sibling `io-mono` checkout. The installer and both ZIPs matched `release.sha256`. Name availability and chat used mocked replies. Nothing was deployed.
