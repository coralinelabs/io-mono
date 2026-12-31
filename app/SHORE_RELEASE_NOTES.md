# Io Shore

Shore opens in Deep Navy with translucent panels, luminous edges and a lakeside
scene. Existing Daylight and System preferences carry over. The first visit,
pairing, reconnecting and empty states share the same visual language.

## Working in Shore

- Return to a summary of recorded activity with **While you were away**. The
  Island keeps previews, helper timelines and files beside the conversation.
  Drag the divider or use its arrow keys. Double-click or press Enter to reset.
- Open the command palette with **Ctrl/⌘ K**, the session library with
  **Ctrl/⌘ Shift F**, or the shortcut sheet with **?** outside text fields.
  Search includes messages, helpers, code, decisions, known file paths and
  up to 24 recent text previews held in memory. Pins store local references
  scoped to the workspace and device.
- Jump between report sections, inspect JSON paths and values, compare revisions,
  filter and export CSV rows, or print a file separately from the conversation.
  Ambiguous or oversized JSON stays in the code viewer. Downloads keep the
  original file. Copy in Changes produces a line-by-line summary.
- Review attachments before sending, including local playback for supported audio
  up to 8 MiB. Inspect helper seats, pan and zoom in Model Studio.
- Keyboard focus returns after dismissing a review. New replies and pending
  decisions use brief, polite status messages. Reduced motion is respected.
  The interface supports English, Russian and Simplified Chinese.

## Build sizes

Measured in bytes using Deno 2.9.8 and `app/build.ts --minify`. Gzip uses
level 9 on each web file separately. The web directory includes 8,567,647
bytes of bundled Places assets. This total measures files on disk.

| Web file | Built bytes | Gzip bytes |
| --- | ---: | ---: |
| app.js | 1,090,692 | 308,801 |
| app.css | 233,701 | 52,760 |
| index.html | 7,865 | 2,530 |

The full web build is 10,430,830 bytes. The Chromium extension ZIP is
11,743,794 bytes and the Firefox ZIP is 11,744,535 bytes. Both archives
passed integrity checks. The builds used the deployment installer and locally
staged media checked against the repository manifest.

## Verification

- `deno task check` and `deno task i18n:check` passed.
- All 223 tests in `app/test/` and the build test in `test/app_build_test.ts` passed.
- All 936 [offline Chromium cases](scripts/README.md) passed across 40 screens and 12 flows
  in three locales, two themes and three viewports (1440 × 900, 1024 × 768,
  390 × 844). The harness checks layout, sampled contrast, 44 × 44 CSS pixel
  phone targets, navigation, focus and live-region updates.

Browser checks use synthetic workspaces and local assets. They exercise the
print stylesheet with a simulated print dialog and verify announcement text
in the DOM. Physical printers and assistive technology require separate checks.
