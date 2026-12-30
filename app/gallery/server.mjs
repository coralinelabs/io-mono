// Only expose the assembled preview. No workspace files, API, service worker or live credentials.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { vrtAsset } from "./vrt/assets.mjs";

export const here = fileURLToPath(new URL(".", import.meta.url));
export function bundle(entry) {
  return execFileSync("deno", [
    "bundle",
    "--config",
    "../deno.json",
    "--frozen",
    "--node-modules-dir=none",
    "--platform",
    "browser",
    "--format",
    "iife",
    "--minify",
    entry,
  ], { cwd: here, maxBuffer: 16 << 20 });
}

export async function serve(port = 0) {
  const read = (file) => readFileSync(here + file, "utf8");
  const files = new Map();
  const app = read("../app.css").replace(
    /@font-face\{[^}]*url\("([^"]+)"\)[^}]*\}/g,
    (rule, path) => {
      if (!existsSync(here + "../" + path)) return "";
      files.set("/" + path, ["font/woff2", readFileSync(here + "../" + path)]);
      return rule;
    },
  );
  // Reuse the actual Shore token definitions for the two side-by-side swatches.
  const tokens = [
    ...app.matchAll(
      /^:root:is\(\[data-theme="sky"\],\[data-theme="places"\]\)(\[data-bg="light"\])?\s*\{([^}]+)\}/gm,
    ),
  ];
  if (tokens.length !== 2) {
    throw Error("Check Shore theme selectors in app.css");
  }
  const palette = `.sample { ${
    tokens[0][2]
  } --acc:rgb(var(--accent)); --edge:inset 0 0 0 1px var(--ring),inset 0 1px 0 var(--glass-hi) }
    .sample.light { ${tokens[1][2]} }`;
  files.set("/app.css", ["text/css", app]);
  files.set("/gallery.css", [
    "text/css",
    [
      palette,
      ...[
        "gallery",
        "conversation",
        "workbench",
        "studio",
        "typography",
        "resilience",
        "layers",
        "vrt/inspector",
        "lab/lab",
      ]
        .map((s) => read(s + ".css")),
    ].join("\n"),
  ]);
  files.set("/gallery.js", ["text/javascript", bundle("gallery.ts")]);
  for (const path of ["/", "/stage"]) {
    files.set(path, ["text/html", read("index.html")]);
  }
  files.set("/bench", ["text/html", read("index.html").replace("/gallery.js", "/bench.js")]);
  files.set("/bench.js", ["text/javascript", bundle("bench/fixtures.ts")]);
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    const file = files.get(path) ?? vrtAsset(path);
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    );
    res.setHeader("Cache-Control", "no-store");
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": file[0] + "; charset=utf-8" }).end(
      file[1],
    );
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  return {
    url: "http://127.0.0.1:" + server.address().port,
    close: () => server.close(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { url } = await serve(Number(process.env.PORT ?? 4173));
  console.log("Io Shore gallery at " + url);
}
