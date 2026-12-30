# Shore zero-stub audit

**Passed** with no unresolved findings in the checks below. Run `npm run audit` in `app/gallery` to reproduce the checks. Browser checks used Chromium 133.0.6943.0.

The 320px review exposed an Island grid track wider than its card and split diff line numbers extending beyond their scroll pane. Both now stay within the available width. The toolbar keeps the three tabs together while translated controls wrap into rows.

The [screenshot matrix](../screenshots/README.md) covers all eight sections, three comparison modes, the token lab and gallery toolbar. See the [accessibility audit](a11y.md) for rendered contrast, keyboard focus and reduced motion results.

## Static review

The scan covers application and extension sources, the gallery UI and the locale catalogs. Counts for tests, tooling and documentation are informational. Generated builds, lockfiles, dependencies, reports, screenshots and caches are excluded.

| Scope | Files | TODO or FIXME | Stub | Placeholder | Not implemented |
|---|---:|---:|---:|---:|---:|
| App | 65 | 0 | 0 | 36 | 0 |
| Gallery | 29 | 0 | 0 | 5 | 0 |
| Catalogs | 3 | 0 | 0 | 0 | 0 |
| Tests | 36 | 4 | 6 | 3 | 2 |
| Tools | 19 | 6 | 5 | 7 | 1 |
| Docs | 1 | 0 | 2 | 0 | 0 |

- 377 event callback bodies inspected. 37 distinct Island actions checked against the dispatch switch.
- 8 anchor and download destinations inspected, including 7 runtime expressions. External availability was not probed.
- 1056 distinct literal translation keys checked. 3 locale catalogs compared against 1069 English keys and their substitution slots.
- 596 distinct CSS class names checked. 72 have indirect evidence in string tokens, including dynamic class names. A matching token does not prove a selector is reachable.

### Review notes

- Input hint selector · app/app.css:365, 504, 715, 1557, 1810, 1954, 2574
- Input hint lookup · app/ext/page.ts:357, 538
- Input hint · app/gallery/conversation.ts:27
- Input hint selector · app/gallery/gallery.css:36
- Input hint · app/gallery/gallery.ts:155, 187
- Input hint · app/gallery/specimens.ts:201
- Input hint · app/index.html:29, 56
- Input hint · app/src/asks.ts:107
- Input hint · app/src/find.ts:37
- Input hint lookup · app/src/find.ts:38
- Input hint · app/src/gate.ts:21, 247
- Input hint lookup · app/src/gate.ts:258
- Input hint · app/src/island.ts:954, 2316, 2322, 2325, 2433
- Input hint lookup · app/src/main.ts:47, 48
- Input hint · app/src/main.ts:660
- Input hint · app/src/numbers.ts:35
- Input hint · app/src/studio_editor.ts:287, 290
- Input hint · app/src/studio_picker.ts:129
- Input hint · app/src/studio_providers.ts:362, 364, 369, 371, 380
- Input hint · app/src/tables.ts:26
- Input hint lookup · app/src/tables.ts:27
- Default agent name · app/index.html:71
- Runtime link or download · app/src/connect.ts:111
- Runtime link or download · app/src/gate.ts:441
- Runtime link or download · app/src/gate.ts:620
- Runtime link or download · app/src/island.ts:54
- Runtime link or download · app/src/island.ts:1642
- Runtime link or download · app/src/island.ts:2002
- Runtime link or download · app/src/text.ts:47
- Runtime translation argument · app/src/lend.ts:27
- Runtime translation argument · app/src/lend.ts:71
- Runtime translation argument · app/src/lend.ts:72
- Runtime translation argument · app/src/lend.ts:76
- Runtime translation argument · app/src/main.ts:50
- Runtime translation argument · app/src/main.ts:53
- Runtime translation argument · app/src/side.ts:35

### Static failures

No unclassified findings.

## Interactive review

Playwright activated all 114 initially visible specimen controls on the English Navy desktop stage. The inventory tracks input, clicks and key presses by control position. Separate assertions verify the resulting states and controls revealed during interaction.

| Area | Verified behavior |
|---|---|
| Gallery | Isolate and restore all 41 states, filter and search, switch themes, locales and widths, open and close tokens and glass popovers |
| Conversation | Starter drafts, attachment picker and removal, send and reset, queue delivery, trace disclosure, streaming playback, clipboard contents, errors and reconnect |
| Workbench | CSV filters, all sort directions, keyboard and pointer resizing, diff layout, six decoded carousel images, folder and file previews |
| Decisions | Approval scope, accept, decline, replay, choices, custom and skipped answers, helper outcomes and Island expansion |
| Studio and setup | Nine node selections, pan, zoom and reset, address validation, demo recovery and both install methods, approval and expiry, preview modes and device details |
| Text stress | Open Russian and Chinese disclosures, copy both 180-character values intact, verify mixed scripts and nested table structure |
| Recovery and mobile | Retry, advance backoff, create the local project, reset, clear file search, save a draft and remove and restore all 16 attachments |
| Layers and focus | Switch diff modes, dismiss a toast, settle approvals, undo both removals, edit and reset the keyboard form |
| VRT inspector | Check the report against the metrics and images, refresh, compare modes, drag the curtain and adjust it with the keyboard in desktop and phone layouts |
| Token lab | Switch presets, adjust six sliders, check pass and fail thresholds, toggle the preview button, apply the copied CSS patch and restore the preset |
| Production entry | Real app HTML and bundled main.ts with intercepted availability replies. Invalid address, retry, free name, invalid recovery link and return |

The gallery uses local fixtures. No workspace was created, no script was authorized and no external service was contacted.

## Responsive review

All 41 states were inspected at 36 combinations of theme, language and width, in both unified and split diff modes. Playwright measured document, toolbar and card overflow, button labels, control bounds and zero-area controls. Scrollable regions such as tables and the graph can scroll within the available space.

| Theme | Locale | 1440 | 1280 | 834 | 390 | 320 | Full Bleed (1024) |
|---|---|---:|---:|---:|---:|---:|---:|
| navy | en | 0 | 0 | 0 | 0 | 0 | 0 |
| navy | ru | 0 | 0 | 0 | 0 | 0 | 0 |
| navy | zh | 0 | 0 | 0 | 0 | 0 | 0 |
| daylight | en | 0 | 0 | 0 | 0 | 0 | 0 |
| daylight | ru | 0 | 0 | 0 | 0 | 0 | 0 |
| daylight | zh | 0 | 0 | 0 | 0 | 0 | 0 |

Cells count distinct layout findings.
