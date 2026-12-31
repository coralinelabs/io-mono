# Shore browser checks

Run from the repository root. Use a local Chromium and a resolvable `playwright-core`
(tested with Node 22, Playwright Core 1.50.1, Chromium 133 and Deno 2.9.8).
For an external install set `NODE_PATH` to its `node_modules` directory.
Use a checkout with the app's normal media assets, generated installer and cached
locked Deno dependencies. A local installer can also be passed to the build with
`--installer /path/to/install.sh`.

```sh
deno run --cached-only --allow-read --allow-write --allow-run --allow-env app/build.ts --minify
IO_CHROMIUM=/path/to/chromium node app/scripts/showcase.cjs
```

`IO_CHROMIUM` is optional with a matching Playwright browser cache. Set
`IO_BUILD` to use a fresh web build outside `app/dist`. The full run writes
720 PNGs and an offline `index.html` gallery under `app/.screenshots`.
Use the selectors to switch screen, size, theme and language. Left and right
arrows step between screens when a selector is not focused.
Set `IO_SHOTS` to choose a separate directory for each review pass. A focused
run overwrites only the selected images and skips gallery generation.

```sh
IO_LANG=ru IO_WIDTH=390 IO_MODE=dark node app/scripts/showcase.cjs longchoice longfiles library tray
IO_LANG=zh IO_MODE=light node app/scripts/showcase.cjs matches reading voice resized
IO_LANG=en node app/scripts/showcase.cjs setup connect pairing shortcuts destination json report
node app/scripts/showcase.cjs navigation artifacts graph decide search resize attach
node app/scripts/showcase.cjs keys handoff inspector focus announce
```

The scene list is in `showcase.cjs`. Each of 40 screens and 12 interaction
flows gets an offline context at 1440 × 900, 1024 × 768 and 390 × 844
in Navy and Daylight, in English (`en`), Russian (`ru`) and Simplified Chinese
(`zh`). All 936 cases verify the document language and theme. The host color
preference is always light to verify that a fresh session starts in Navy.
Checks use fixed UTC time, reduced motion and local assets. Use the same
browser and system fonts to compare captures between runs.

Setup runs the built web script. Signed-in scenes bundle the app entry with a
synthetic workspace at the session boundary. Files, conversation entries,
providers and team status come from fixtures. Most workspace content remains
in English across locales. The `longchoice` and `longfiles` scenes use long
localized prompts, options and filenames. The browser reads the web
build's HTML, CSS, fonts and artwork. All requests are intercepted locally.
The suite never joins a service, sends a decision or touches the OS clipboard.

The runner exits nonzero on a failed assertion, page error or unexpected request.
Layout checks cover the document, active surfaces, visible controls and key regions,
allowing deliberate scrolling and layered dialogs. Phone checks measure control
targets against 44 × 44 CSS pixels, including labels that activate a native field.
Contrast checks sample visible
text against a second rendering with the ink removed, including the underlying
glass and scene. Minimum ratios are 4.5 for normal text and 3 for large text.
Review the gallery for visual issues outside these samples. The interaction flows
cover keyboard navigation, search, draft preservation, decision focus, helper
timelines, CSV export bytes, code copy, diff layouts, carousel navigation and
Studio inspection, zoom and panning. They also exercise library filtering,
highlighting, pin persistence across reloads, keyboard and pointer resizing,
attachment previews, removal and file drops. Additional flows verify keyboard
handoffs between dialogs, pairing instructions, shortcut discovery, decision
cancellation, live region updates, JSON paths and values, Markdown section
jumps and downloads. Print tests emulate print media and inspect the artifact
while a local stub stands in for the system print dialog.
