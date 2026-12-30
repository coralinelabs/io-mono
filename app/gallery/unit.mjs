// Run the unmodified app tests. A source-only worktree may lack the ignored release
// assets. In that case use a local media checkout, verifying each input before use.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { here } from "./server.mjs";

const repo = resolve(here, "../..");
const manifest = JSON.parse(readFileSync(resolve(repo, "media.json")));
const assets = Object.keys(manifest).filter((key) =>
  /^(app\/ext\/icons\/.*png|site\/io\/img\/(mont-saint-michel|landwasser|golden-gate)-.*webp)$/
    .test(key)
);

function run(folder) {
  execFileSync("deno", [
    "test",
    "--config",
    "app/deno.json",
    "--allow-read",
    "--allow-env",
    "--parallel",
    ...folder,
  ], { cwd: repo, stdio: "inherit" });
}

if (assets.every((key) => existsSync(resolve(repo, key)))) {
  run(["app/test/"]);
} else {
  const media = process.env.IO_MEDIA_ROOT;
  if (!media) {
    throw Error(
      "Restore the repository media or set IO_MEDIA_ROOT to a local checkout with restored media.",
    );
  }
  mkdirSync(here + ".cache", { recursive: true });
  const tree = mkdtempSync(here + ".cache/tests-");
  try {
    // Only tests using import.meta.url to read media need a copy. Everything else
    // resolves to this checkout, including the app and the site source being tested.
    for (const dir of ["app/test", "app/ext", "site/io"]) {
      mkdirSync(resolve(tree, dir), { recursive: true });
    }
    for (
      const path of [
        "app/src",
        "app/i18n",
        "app/app.css",
        "site/build.ts",
        "site/places.ts",
        "test",
        "src",
      ]
    ) {
      symlinkSync(resolve(repo, path), resolve(tree, path));
    }
    for (const key of assets) {
      const file = resolve(media, key);
      const bytes = readFileSync(file);
      if (
        createHash("sha256").update(bytes).digest("hex") !==
          manifest[key].sha256
      ) throw Error("Wrong media digest " + key);
      cpSync(file, resolve(tree, key));
    }
    const local = ["places_test.ts", "ext_test.ts"];
    for (const name of local) {
      cpSync(resolve(repo, "app/test", name), resolve(tree, "app/test", name));
    }
    for (
      const path of [
        "app/ext/zip.ts",
        "app/ext/manifest.ts",
        "app/ext/codes.ts",
        "app/ext/address.ts",
      ]
    ) symlinkSync(resolve(repo, path), resolve(tree, path));
    const rest = (await import("node:fs")).readdirSync(repo + "/app/test")
      .filter((name) => name.endsWith("_test.ts") && !local.includes(name));
    run([tree + "/app/test/", ...rest.map((name) => "app/test/" + name)]);
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}
