// Maintainer check, outside the shipped package. Measure a reviewed candidate before changing
// any pins. Each target gets a clean npm cache. No candidate JS, package hooks or agents run.
import {
  native,
  plan,
  type Platform,
  populate,
  selection,
  targets,
  treeHash,
  unpackNode,
} from "./locked/setup.ts";

function checkDownloads(
  tmp: string,
  root: string,
  input: ReturnType<typeof plan>,
): number {
  const installed = JSON.parse(
    Deno.readTextFileSync(root + "/node_modules/.package-lock.json"),
  );
  const expected = new Set<string>();
  for (const key of Object.keys(installed.packages)) {
    const pkg = input.lock.packages[key];
    if (!pkg?.resolved || pkg.integrity !== installed.packages[key].integrity) {
      throw new Error("Unverified " + key);
    }
    if (expected.has(pkg.resolved)) {
      throw new Error("Duplicate archive, review deduplication of " + key);
    }
    expected.add(pkg.resolved);
  }
  // Compare actual HTTP transfers with the installed platform subset before npm audit makes
  // its own requests for advisory and signature metadata.
  const logs = tmp + "/.npm/_logs";
  const pending = new Set(expected);
  for (const file of Deno.readDirSync(logs)) {
    const text = Deno.readTextFileSync(logs + "/" + file.name);
    for (const [, url] of text.matchAll(/^\d+ http fetch GET 200 (\S+)/gm)) {
      if (!pending.delete(url)) {
        throw new Error("Unexpected or duplicate download " + url);
      }
    }
  }
  if (!expected.size || pending.size) {
    throw new Error("Incomplete npm download log, missing " + pending.size);
  }
  return expected.size;
}

const read = (name: string) =>
  Deno.readTextFileSync(new URL("./locked/" + name, import.meta.url));
const input = plan(read("package.json"), read("package-lock.json"));
const host = native();
const dir = Deno.makeTempDirSync({ prefix: "io-measure-" });
let changed = selection !== input.digest;
console.log("selection", input.digest);
try {
  const hostRoot = unpackNode(dir, host);
  for (
    const platform of [
      host,
      ...Object.keys(targets).filter((key) => key !== host) as Platform[],
    ]
  ) {
    const tmp = Deno.makeTempDirSync({ dir });
    try {
      const root = platform === host ? hostRoot : unpackNode(tmp, platform);
      populate(tmp, root, hostRoot, platform, input);
      const count = checkDownloads(tmp, root, input);
      const [os, cpu] = platform.split("-");
      for (const args of [[], ["signatures"]]) {
        const result = new Deno.Command(hostRoot + "/node/bin/node", {
          args: [
            hostRoot + "/node/lib/node_modules/npm/bin/npm-cli.js",
            "audit",
            ...args,
            "--os=" + os,
            "--cpu=" + cpu,
            "--libc=glibc",
            "--ignore-scripts",
            "--no-update-notifier",
            "--registry=https://registry.npmjs.org/",
          ],
          clearEnv: true,
          env: { HOME: tmp, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
          cwd: root,
          stdin: "null",
          stderr: "inherit",
          stdout: "inherit",
        }).outputSync();
        if (!result.success) {
          throw new Error("npm audit failed for " + platform);
        }
      }
      const digest = treeHash(root);
      console.log(platform, digest, count, "distinct packages downloaded");
      changed ||= targets[platform][1] !== digest;
    } finally {
      Deno.removeSync(tmp, { recursive: true });
    }
  }
} finally {
  Deno.removeSync(dir, { recursive: true });
}
if (changed) {
  throw new Error(
    "Candidate differs from release pins. Compare independent measurements before updating.",
  );
}
