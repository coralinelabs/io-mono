# Io · Shore, Navy and Glass

## Wave 5 · coralinelabs.org

The alignment lab opens in Deep Navy, even on a device set to light mode. Select Daylight in the glass navigation bar to change the palette. The lab shares Io’s type, colors and glass surfaces. The orbital drawing, Shore illustration, fonts, script and examples all load locally. The messages from Cora illustrate the principles without contacting an agent.

| Milestone | Local commit | What to try |
| --- | --- | --- |
| W5-1 | `3e8f980` | Hover over a star to preview a principle. Click, tap or focus a star to keep its example in the status panel. Use the arrow keys, Home and End to move among the five stars. |
| W5-2 | `81e771c` | Follow a photo through Io’s Shore preview, check the status of each project and expand the four examples under How we work. The research section links to implementation details and tests. |
| W5-3 | `7837f47` | Inspect the [1200 × 630 preview](org/lab.png) used for Open Graph, Twitter and the lab’s ResearchOrganization data. The build tests check the canonical URL, image, controls, local assets, content security policy and separation of the Io and lab hosts. |
| W5-4 | This commit | Try the mobile menu and the longest Cora example at 320 pixels. Print the page to see all four examples, including closed disclosures. |

### Visual review

The [first pass](.review/W5-4/pass-1/audit.json) exposed a collision between the Honesty label and a wrapped status on narrow screens. The panel now starts below the outer ticks and grows downwards. The mobile introduction also wraps more evenly. The [second pass](.review/W5-4/pass-2/audit.json) revealed low contrast where a bright arc crossed Goal Fidelity. A soft layer behind each label keeps the text legible. The open mobile menu has a solid backing so the introductory text stays hidden under it.

The [final Playwright review](.review/W5-4/final/audit.json) covered 1440 × 900, 1280 × 800, 1024 × 768 and 390 × 844 in both themes. All 34 Chromium screenshots were reviewed, including full pages, hover previews, persistent selections and the open mobile menu. Keyboard navigation, touch, reduced motion and control names passed. A [separate sweep](.review/W5-4/breakpoints/result.json) covered 42 widths in both themes and with scripting disabled, with no overflow or label collisions.

The lowest [sampled contrast](.review/W5-4/final/contrast.json) was 5.21 to 1 across 1,692 text runs with the examples closed and expanded. All [320 star-label samples](.review/W5-4/stars/contrast.json) passed at 16 widths. [A4](.review/W5-4/final/desktop-navy-A4.pdf) and [Letter](.review/W5-4/final/desktop-navy-Letter.pdf) each fit on two pages. Poppler verified the printed examples and footer.

### Repeating the checks

Each milestone passed `deno task check`, `deno task i18n:check`, `deno test --cached-only --allow-all test/site_test.ts`, a local build and browser review. The final run passed 22 site tests and six additional translation tests. The local crawl checked 2,892 references across 50 HTML files. Outbound websites were not fetched.

After building `site/dist` with the local fonts, set `CHROMIUM` to the browser executable and put `playwright-core` on `NODE_PATH`. Run `PRINT=1 node site/review-org.cjs site/.review/lab` from the repository root to capture the lab screenshots and PDFs. To refresh the social image, run `node site/render-cards.cjs --lab` and rebuild so the image URL reflects the new file. The review artifacts under `site/.review/` stay local.

## Wave 4

Deep Navy remains the default, with Daylight following the system preference. The live examples use local artwork, sample data and translucent glass panels. They make no requests to an agent, model provider or CDN.

| Milestone | Local commit | What to try |
| --- | --- | --- |
| W4-1 | `b0b6378` | Open `/showcase/` and follow the Heron Island field guide. Ask Cora about the route or cover, expand the floating Island, inspect a Studio helper and switch files in Workbench. Change the preview palette and device without losing those choices. The arrow keys, Home and End move between surfaces. |
| W4-2 | `3ad0f0c` | On `/compare/`, close a tab, switch devices or plan an on-site model. The diagrams and tables trace a tide survey through a browser, relay, Linux host and workspace. The Blackwell appliance is a proposed deployment. All three scenarios are readable with scripts disabled. |
| W4-3 | `0cbe084` | Share a page or print a guide from `/docs/`. Every HTML output has a title, description, canonical URL and Open Graph and Twitter metadata. Pages without custom artwork use the localized homepage image. Printing hides navigation and copy controls. |
| W4-4 | `ac4845d` | On narrow screens the header moves secondary links to the footer and the gallery stacks its controls. The introduction wraps more evenly in all three languages. Switching Floating Island to Phone now narrows the preview even on a 320-pixel screen. |

### Search and verification

The Io sitemap lists 36 public URLs, 12 in each language. The lab has its own sitemap with one URL. Each locale’s three homepage scenes share one canonical URL. The archive, setup opener and error pages stay out of the sitemap. Local previews keep the draft indexing restriction while showing the production route inventory.

Each milestone passed `deno task check`, `deno task i18n:check`, the site tests, a local build and Chromium review. The final run covered 1,088 segments per language, 22 site tests and six additional translation tests. The branch diff against `origin/main` stays within `site/` and `test/site_test.ts`.

The automated site test builds an isolated copy with stand-ins for release packages and untracked media. It checks links, fragments, assets, landmarks, translated metadata and sitemap membership, then injects broken references and markup to check that the audit fails. A separate preview with restored media and the sibling checkout’s fonts, installer and extension packages passed the crawl across 50 HTML files and 2,880 references.

### Browser and print review

The [first Chromium pass](.review/w4-verify/first/verification.json) and [final pass](.review/w4-verify/second/verification.json) each covered all 50 HTML outputs in Navy and Daylight at 1440 × 900, 1024 × 768 and 390 × 844. Both passes included English, Russian and Simplified Chinese, all daily scenes, the lab and the archive. Each produced 600 screenshots across 300 layouts. The final pass also exercised 1,014 interaction states, including additional checks at 320 and 375 pixels. No overflow, clipping, missing control names, browser errors or resource budget failures surfaced.

A [separate review](.review/w4-verify/preview/results.json) exercised the gallery and comparison at 20 widths from 320 to 1,440 pixels. Across 1,464 layouts and 5,744 sampled text runs, the lowest contrast was 4.86 to 1. The compiled scripts also passed 411 simulated DOM checks for selection, keyboard navigation and retained choices.

Chromium produced [48 PDFs](.review/W4-doc-print/) across A4 and Letter in all three languages. Each selected guide fit on one page. With JavaScript disabled, the six complete handbooks each had seven pages, one per guide. Poppler verified the text and margins on all 84 pages. Screenshots, PDFs and logs stay local. Nothing was deployed.

## Wave 3

Deep Navy remains the default. Daylight follows a light system preference. Both use translucent surfaces, local fonts and the same high-contrast controls. English, Russian and Simplified Chinese share the templates and client scripts. Every resource needed to use these features ships with the site.

| Milestone | Local commit | What to try |
| --- | --- | --- |
| W3-1 | `8a1942e` | On `/teams/#economics`, vary the team size, daily workflows and context depth. Drag the chart or step through months with the keyboard. Expand the assumptions below it. This file now includes the original root summary and the Wave 2 notes. |
| W3-2 | `c2d1838` | At `/docs/`, search 19 sections across seven guides. Try `/compact`, follow the result, copy the command and move to the next guide. The search index comes from the translated page. All seven guides remain readable without scripting. |
| W3-3 | `59c58a2` | On `/#day-with-cora`, follow a concert poster from a Shore conversation through two helpers on the Island to a phone decision. Approve 18:00 to reveal the finished artwork. Click the timeline or use the left and right arrow keys, Home and End. |
| W3-4 | `d50b056` | Review all three viewport sizes in both themes. Calculator focus indicators have more space. Keyboard combinations stay together, with the Mac key spelled `Cmd` so every local font can display it. |

### Reading the estimates

The calculator uses fictional prices, power draws and workload thresholds. It provides an example to test against real workloads and quotes. A monthly estimate allocates the equipment cost over 36 months. The cumulative chart records the purchase once at month zero and adds only power. The first whole month when cloud spending catches up is the break-even month. A dash means no crossing within 36 months.

At the default 20 people, 12 workflows a day and 64k input tokens per workflow, the example suggests a multi-Blackwell appliance. It shows about $1,140 a month for the API, $782 locally and break-even in month 24. An independent calculation checked all 122,880 slider combinations.

### Verification

Each milestone passed `deno task check`, `deno task i18n:check`, the site tests, a static preview build and Chromium review. The final run covered 978 segments per locale, 19 site tests, six additional i18n tests and 1,995 local URL references. The preview used restored media and the sibling checkout’s fonts, installer and extension packages. Nothing was deployed. The branch diff against `origin/main` stays within `site/` and `test/site_test.ts`.

The [final browser review](.review/W3-4/final/verification.json) covered 44 HTML outputs at 1440 × 900, 1024 × 768 and 390 × 844 in both Navy and Daylight. The 264 layouts, 528 screenshots and 306 additional interaction states included the localized pages, three daily scenes, lab and archive. There were no horizontal overflows, console errors, failed requests or missing control names. Separate checks covered copy success and denial with a simulated clipboard, browser history, mobile drawers, JavaScript-free reading and reduced motion.

[Accessibility and contrast checks](.review/W3-4/contrast.json) sampled the four storyboard moments, calculator extremes, assumptions, search results and every guide. Across 270 accessibility snapshots, 8,616 control instances had names. The lowest sampled contrast among 6,228 visible text runs was 5.39 to 1. These are local browser checks without a physical phone or standalone screen reader.

The storyboard uses a steady glass frame, animated details and a moving sun. During keyboard or pointer interaction it layers translucent tints to avoid repeatedly blurring the moving sky. With reduced motion, all four moments change immediately. [Three local runs](.review/W3-3/fps.json) of eight transitions each averaged 60.0 animation-frame callbacks per second, with 95th-percentile intervals of 16.7–16.8 ms. These short headless measurements vary with device and load.

| Measure | Highest observed | Review limit |
| --- | ---: | ---: |
| HTML, CSS and JavaScript, gzipped | 63,798 bytes | 96 KiB |
| Initial transfer | 3,305,017 bytes | 4 MiB |
| Transfer including scrolling and interaction | 3,305,017 bytes | 4 MiB |
| DOM elements | 741 | 1,200 |

Transfer estimates count each local file once, using gzip for text and original bytes for fonts and media. They exclude protocol overhead, explicit downloads and opt-in video. Chromium can request desktop backgrounds while capturing a full mobile page. To keep the viewport fixed, the [review](.review/W3-4/final/audit.json) stitches ordinary viewport screenshots of the homepage scenes and counts all requested files. A [second check without screenshots](.review/W3-4/no-shots/verification.json) covered all 18 mobile homepage combinations and peaked at 2,077,915 bytes on Russian Landwasser in Daylight.

## Wave 1

Five local commits on `feat/io-shore-site` from `2c58ec1`. Each milestone passed `deno task check`, `deno task i18n:check`, `deno test --cached-only --allow-all test/site_test.ts`, a static build and desktop and mobile screenshot review in both color schemes.

| Milestone | Commit | What changed | Local screenshots |
| --- | --- | --- | --- |
| M1 | `6f83075` | Shared type, spacing, Navy and light palettes, glass surfaces and responsive frames for Io and the lab. | `.screenshots/M1/` · 12 |
| M2 | `d3db826` | Interactive field walk with a morning report, Preview, Activity, Files, Decisions and Studio. The prints come from the supplied Shore prototype. | `.screenshots/M2/` · 40 pages and 42 demo states |
| M3 | `e5c7cb1` | Setup, downloads, architecture, documentation, recovery, 404 and the lab. Preserved the script-free October archive. | `.screenshots/M3/` · 52 |
| M4 | `e1cfc56` | Keyboard navigation, touch targets, motion controls, opt-in video and stronger locale checks. | `.screenshots/M4/` · 32 pages and 6 motion checks |
| M5 | `ddb3909` | Smoothed the mobile scene edge, aligned the footer and download cards, refined Russian and Chinese text, and kept focus visible when changing views. | `.screenshots/M5/` · two passes of 304, plus 42 demo and 6 motion captures |

### Original review

[Pass 1](../.screenshots/M5/pass-1/) and [pass 2](../.screenshots/M5/pass-2/) each cover all 38 HTML outputs, including daily scenes, all three languages, the lab and the archive. Each has viewport and full-page PNGs at 1440 × 900 and 390 × 844 in dark and light. Long pages use tiled captures through the footer. Each folder includes `audit.json` and `verification.json`.

Both passes were clean. Of 304 image pairs, 265 matched byte for byte. The other 39 showed scene motion or minor differences in antialiasing. All pages had one main landmark and one primary heading, with no detected overflow, clipping or browser errors.

Start with [desktop](../.screenshots/M5/pass-2/home-desktop-dark.png), [mobile](../.screenshots/M5/pass-2/home-mobile-light-full.png), [the demo](../.screenshots/M5/demo/) or [the lab](../.screenshots/M5/pass-2/org-desktop-light-full.png). Screenshots and logs stay local.

- 311 files checked, 716 segments across three locales, 12 site tests and six additional i18n tests passed.
- Verified 1,526 local URL references and 692 layout and interaction states at 320, 360, 768 and 1024 pixels. Checked keyboard flow, reduced motion, motion controls and no-script fallbacks.
- The English Mont-Saint-Michel page's HTML, CSS and JavaScript total 49,004 bytes gzipped, excluding fonts and media.

Chromium ran against a local preview. The build used fonts, installer and browser packages from the sibling `io-mono` checkout. The installer and both ZIPs matched `release.sha256`. Name availability and chat used mocked replies. Nothing was deployed.

## Wave 2

This continues the first five milestones on `feat/io-shore-site`. The site defaults to deep Navy and follows a light system preference. The October archive remains script-free.

| Milestone | Local commit | What to try |
| --- | --- | --- |
| W2-1 | `b81715f` | On the homepage, choose Field guide, Refactor or Team data. Play or step through Activity, revise a decision, approve it and inspect the result. Files opens individual prints, a patch, tests, a CSV table and a weekly update. Studio lets you change the poster, try the formatter or compare weeks. |
| W2-2 | `7d1e38a` | On `/teams/`, follow a field survey through a paired device, the local runtime and its workspace. Harbor Lab illustrates a possible private Blackwell deployment with a dedicated domain, provisioning and cowork access. |
| W2-3 | `1c7c40d` | On `/download/`, switch platforms, verify either browser ZIP, walk through installation or jump to troubleshooting and release notes. The desktop tabs explain the actual Linux/KVM host requirement. The extension provides the personalized setup command. |
| W2-4 | `6cf6a01` | Nine localized 1200 × 630 SVG and PNG pairs cover the homepage, teams and downloads. Each daily scene shares its locale’s home card. The build publishes the cards with cache keys and absolute Open Graph and Twitter image URLs. |

### Checks

Each gate included `deno task check`, `deno task i18n:check`, `deno test --cached-only --allow-all test/site_test.ts`, a local build and Chromium review. The final run covered 844 segments in English, Russian and Simplified Chinese, 15 site tests and 6 additional i18n tests. A link audit resolved 1,714 local references. The local preview used restored media and the sibling checkout’s fonts, installer and browser packages. The three distribution files matched `release.sha256`. Nothing was deployed.

The workbench runs locally without requests to agent services. The browser checks exercised timed playback, paused steps, both decision paths, file and Studio controls, restart and project changes. The team diagram and setup guides remain readable without JavaScript. Clipboard, name availability and public chat tests used simulated replies, including a clipboard denial.

### Visual and accessibility review

Both [pass 1](.review/W2-4/pass-1/) and [pass 2](.review/W2-4/pass-2/) covered 41 HTML outputs, including the daily views, localized pages, lab and archive. Each pass paired a viewport image with a full-page capture at 1440 × 900 and 390 × 844 in dark and light. Pages taller than 16,000 pixels were captured in tiles. All 656 PNGs had the expected dimensions and visible content through the bottom. Of 328 pairs, 279 were identical. The other 49 were homepage variants with moving scenes or minor antialiasing changes. No layout overflow, clipping, missing accessible names or browser errors surfaced in either pass.

Keyboard and accessibility-tree checks covered 161 snapshots and 5,336 control instances, including repeated interactions. Checks included focus after decisions, arrow keys, Home and End, skip links, forced colors and reduced motion. We strengthened selected-tab borders and the Studio price contrast. The live pages passed 3,150 sampled text contrast checks. The historic claim-bar illustration remains deliberately dim. These are local Chromium checks, without a standalone screen reader or physical phone.

### Performance

The picker now samples the same portrait render already loaded by the mobile hero. On the Russian Landwasser page in mobile light mode, the estimate after scrolling fell from 4,470,231 bytes to 2,061,041 bytes. The active desktop workbench uses layered translucent tints to avoid repeatedly blurring moving water. It keeps the full frost at rest. Across five short headless Chromium runs, animation-frame callbacks averaged 59.3–60.0 fps with 95th-percentile intervals of 16.7–16.8 ms. This measures local frame scheduling. Hardware and browser results can vary.

After the frame-rate adjustment, we repeated [the first pass](.review/W2-4/optimized-1/) and [the second](.review/W2-4/optimized-2/) on every affected homepage. These 144 extra captures cover three scenes, three locales, two viewport sizes and both color schemes. One full-page screenshot of the Chinese Landwasser scene missed an off-screen tile. An [isolated recapture](.review/W2-4/recheck/) restored both glass layers and matched the first pass within 16 levels per color channel. The remaining built pages were byte-identical. The final maxima across all pages were within the local review budgets.

| Measure | Highest observed | Review limit |
| --- | ---: | ---: |
| HTML, CSS and JavaScript, gzipped | 59,032 bytes | 96 KiB |
| Initial transfer | 3,247,739 bytes | 4 MiB total |
| Transfer after scrolling | 3,288,143 bytes | 4 MiB total |
| DOM elements | 628 | 1,200 |

Transfer estimates use one cold request per resource, gzip for text and original bytes for fonts and media. They include lazy content after scrolling and exclude protocol overhead, explicit downloads and opt-in video. Social cards stay outside the page load. Each PNG is under 512 KiB.

## Repeating the review

Run from the repository root with a local site build, Node 22.24 or newer, `playwright-core` 1.50.1 on the Node search path and `CHROMIUM` set to a local executable. The review tool serves the built files through request interception, blocks external traffic and exits unsuccessfully on budget or audit failures. Logs and screenshots stay local under `site/.review/`.

```sh
deno task check
deno task i18n:check
deno check site/io/showcase.ts site/io/explorer.ts site/io/docs/docs.ts site/io/story.ts site/io/showcase/showcase.ts site/io/compare/compare.ts site/audit.ts
deno lint site/io/economics.ts site/io/explorer.ts site/io/docs/docs.ts site/io/story.ts site/io/showcase/showcase.ts site/io/compare/compare.ts site/audit.ts site/review.cjs
deno test --cached-only --allow-all test/site_test.ts test/i18n_test.ts
node site/review.cjs site/.review/first
REFERENCE=site/.review/first node site/review.cjs site/.review/second
```

To refresh social artwork after a heading or design change, sync translations, run `node site/render-cards.cjs path/to/fonts` with the restored Latin font directory, then rebuild the site. The SVG master lives in [io/cards/home-en.svg](io/cards/home-en.svg). Production builds use the checked-in PNGs and require no browser.
