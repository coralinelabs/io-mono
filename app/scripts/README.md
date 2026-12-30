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
144 PNGs and an offline `index.html` gallery under `app/.screenshots`.
Set `IO_SHOTS` to choose a separate directory for each review pass. A focused
run overwrites only the selected images and skips gallery generation.

```sh
IO_WIDTH=390 IO_MODE=dark node app/scripts/showcase.cjs diff split inspect palette
node app/scripts/showcase.cjs navigation artifacts graph decide
```

The scene list is in `showcase.cjs`. Each of 24 screens and four interaction
flows gets a new offline context at 1440 × 900, 1024 × 768 and 390 × 844
in Navy and Daylight. The host color preference is always light to verify
that a fresh session still starts in Navy. The checks use English, fixed UTC
time, reduced motion and local assets. Use the same browser and system fonts
to compare captures between runs.

Setup runs the built web script. Signed-in scenes bundle the app entry with a
synthetic workspace at the session boundary. Files, conversation entries,
providers and team status come from fixtures. The browser reads the web
build's HTML, CSS, fonts and artwork. All requests are intercepted locally.
The suite never joins a service, sends a decision or touches the OS clipboard.

The runner exits nonzero on a failed assertion, page error or unexpected request.
Layout checks cover the document, active surfaces, visible controls and key regions,
allowing deliberate scrolling and layered dialogs. Contrast checks sample visible
text against a second rendering with the ink removed, including the underlying
glass and scene. Minimum ratios are 4.5 for normal text and 3 for large text.
Review the gallery for visual issues outside these samples. The interaction flows
cover keyboard navigation, search, draft preservation, decision focus, helper
timelines, CSV export bytes, code copy, diff layouts, carousel navigation and
Studio inspection, zoom and panning.
