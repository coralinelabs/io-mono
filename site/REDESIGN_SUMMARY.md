# Io · Shore, Navy and Glass · Wave 2

This continues the [first five milestones](../REDESIGN_SUMMARY.md) on `feat/io-shore-site`. The site defaults to deep Navy and follows a light system preference. The October archive remains script-free.

| Milestone | Local commit | What to try |
| --- | --- | --- |
| W2-1 | `b81715f` | On the homepage, choose Field guide, Refactor or Team data. Play or step through Activity, revise a decision, approve it and inspect the result. Files opens individual prints, a patch, tests, a CSV table and a weekly update. Studio lets you change the poster, try the formatter or compare weeks. |
| W2-2 | `7d1e38a` | On `/teams/`, follow a field survey through a paired device, the local runtime and its workspace. Harbor Lab illustrates a possible private Blackwell deployment with a dedicated domain, provisioning and cowork access. |
| W2-3 | `1c7c40d` | On `/download/`, switch platforms, verify either browser ZIP, walk through installation or jump to troubleshooting and release notes. The desktop tabs explain the actual Linux/KVM host requirement. The extension provides the personalized setup command. |
| W2-4 | This commit | Nine localized 1200 × 630 SVG and PNG pairs cover the homepage, teams and downloads. Each daily scene shares its locale’s home card. The build publishes the cards with cache keys and absolute Open Graph and Twitter image URLs. |

## Checks

Each gate included `deno task check`, `deno task i18n:check`, `deno test --cached-only --allow-all test/site_test.ts`, a local build and Chromium review. The final run covered 844 segments in English, Russian and Simplified Chinese, 15 site tests and 6 additional i18n tests. A link audit resolved 1,714 local references. The local preview used restored media and the sibling checkout’s fonts, installer and browser packages. The three distribution files matched `release.sha256`. Nothing was deployed.

The workbench runs locally without requests to agent services. The browser checks exercised timed playback, paused steps, both decision paths, file and Studio controls, restart and project changes. The team diagram and setup guides remain readable without JavaScript. Clipboard, name availability and public chat tests used simulated replies, including a clipboard denial.

## Visual and accessibility review

Both [pass 1](.review/W2-4/pass-1/) and [pass 2](.review/W2-4/pass-2/) covered 41 HTML outputs, including the daily views, localized pages, lab and archive. Each pass paired a viewport image with a full-page capture at 1440 × 900 and 390 × 844 in dark and light. Pages taller than 16,000 pixels were captured in tiles. All 656 PNGs had the expected dimensions and visible content through the bottom. Of 328 pairs, 279 were identical. The other 49 were homepage variants with moving scenes or minor antialiasing changes. No layout overflow, clipping, missing accessible names or browser errors surfaced in either pass.

Keyboard and accessibility-tree checks covered 161 snapshots and 5,336 control instances, including repeated interactions. Checks included focus after decisions, arrow keys, Home and End, skip links, forced colors and reduced motion. We strengthened selected-tab borders and the Studio price contrast. The live pages passed 3,150 sampled text contrast checks. The historic claim-bar illustration remains deliberately dim. These are local Chromium checks, without a standalone screen reader or physical phone.

## Performance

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
deno check site/io/showcase.ts
deno test --cached-only --allow-all test/site_test.ts test/i18n_test.ts
node site/review.cjs site/.review/first
REFERENCE=site/.review/first node site/review.cjs site/.review/second
```

To refresh social artwork after a heading or design change, sync translations, run `node site/render-cards.cjs path/to/fonts` with the restored Latin font directory, then rebuild the site. The SVG master lives in [io/cards/home-en.svg](io/cards/home-en.svg). Production builds use the checked-in PNGs and require no browser.
