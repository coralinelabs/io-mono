# Io Shore Gallery

This offline preview uses the app's CSS, canvas, localization catalogs and component renderers. The data is synthetic. Signing, setup and messaging controls change the local preview only. No backend, installer, deployment configuration or browser extension is needed.

From `app/gallery`, use Node 22+, npm and Deno 2 with `deno bundle` support.

```sh
npm ci
npx playwright install chromium
npm start
```

Open [the local gallery](http://127.0.0.1:4173). The loopback server bundles once at startup, so restart it after edits. Set `PORT` to change the port. The default is Deep Navy even if the OS prefers light. Restored app web fonts are used when available, with system fallbacks for source-only checkouts.

The toolbar filters the 24 previews by section or search text. Each expand button isolates one state. The URL preserves the selected theme, language, width and filters. A fixed width uses a real iframe and scrolls horizontally if wider than the window. Full Bleed follows the window. Changing language reloads both documents because Io resolves its catalog on startup.

- [Phone conversation in Chinese](http://127.0.0.1:4173/?section=conversation&width=390&lang=zh)
- [Daylight CSV in Russian](http://127.0.0.1:4173/?state=csv&theme=daylight&lang=ru)
- [Just the Studio canvas](http://127.0.0.1:4173/stage?state=studio-map)

The CSV resize handles, split diff, simulated decisions and Studio board controls are gallery adapters. Production CSV filtering and sorting, unified changes, file markup, approval and question cards, StudioMap, markdown, code copy and setup tabs run directly. The gallery never submits a script or saves a device.

## Checks

Use `npm test` to exercise the toolbar, locales and representative interactions. Browser commands accept `CHROMIUM_PATH` for an existing executable. Use `node unit.mjs` to run the full Deno app suite.

The extension and Places tests expect the repository's optional release media. In a checkout missing those assets, set `IO_MEDIA_ROOT` to a local checkout with the restored files. The runner checks the icons and wallpapers against this repository's `media.json`, copies the two unchanged media-dependent tests and their assets into a temporary folder under `.cache/`, and runs all tests against the current sources. It removes that folder on exit.
