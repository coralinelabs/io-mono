import { readFileSync } from "node:fs";
import { comparePng } from "./diff.mjs";

export const example = { id: "sample", state: "deep-navy", theme: "navy", lang: "en", width: 720, height: 480 };
const output = new URL("../.cache/vrt/compare/", import.meta.url);
let demo;

function sample() {
  if (!demo) {
    const baseline = readFileSync(new URL("demo/sample-baseline.png", import.meta.url));
    const current = readFileSync(new URL("demo/sample-current.png", import.meta.url));
    const { png, stats } = comparePng(baseline, current);
    const manifest = JSON.stringify({ demo: true, results: [{ ...example, stats }] });
    demo = { manifest, baseline, current, diff: png };
  }
  return demo;
}

// Only serve the report and the three image kinds. Read the latest run on
// request so the inspector can refresh without restarting the gallery.
export function vrtAsset(path) {
  if (!path.startsWith("/vrt/")) return;
  try {
    if (path === "/vrt/demo.json") return ["application/json", sample().manifest];
    if (path === "/vrt/results.json") return ["application/json", readFileSync(new URL("manifest.json", output))];
    const match = /^\/vrt\/([\w-]+)\/(baseline|current|diff)\.png$/.exec(path);
    if (!match) return;
    const [, id, kind] = match;
    return ["image/png", id === example.id ? sample()[kind] : readFileSync(new URL(id + "-" + kind + ".png", output))];
  } catch (error) {
    if (error.code === "ENOENT" && path === "/vrt/results.json") return ["application/json", sample().manifest];
    if (error.code !== "ENOENT") throw error;
  }
}
