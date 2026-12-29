// This file is run directly by the copy of Deno on the read-only programs disk.
// Keep it independent of the working directory, npm and the user's existing Node installation.
import { createHash } from "node:crypto";

const node = "v24.24.0";
// SHA-256 of the upstream Node archive, then the entire installed tree for this target.
// The latter also covers the package files and npm's platform-specific optional dependencies.
export const targets = {
  "linux-x64": [
    "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17",
    "bbf988025a1062da752bca5a12041ebf5613cd53f3e7d08f86bfed51fd01ee09",
  ],
  "linux-arm64": [
    "1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31",
    "26c90683712ec5cb88b1b63cc79a7038f5ab0ee5d4460a787d604c6b33e4bc34",
  ],
  "darwin-arm64": [
    "b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960",
    "19b5b68d5f575a22b8ef4c10696cba01304a5e0df774738579dc018f2b1023c6",
  ],
  "darwin-x64": [
    "9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862",
    "15af53c6de3179e0c459d2f85dbe6c3369240f9fadc93b3dd379bb176a86350f",
  ],
};

// The CLI's default install contains other apps and GUI plugins. Exclude only declarations on
// these three bundles. Preserve the original resolution (including nested and platform-specific
// packages) for every other dependency, with the registry digests from the reviewed upstream lock.
const cli = "@deepseek-ai/dsh";
const web = cli + "-web-app";
const roots = [cli, cli + "-base", web];
const unused = new Set([
  "headless",
  "timeline",
  "session-auto-resume",
  "read-aloud-bundle",
  "office-frame-forwarding-bundle",
  // The web bundle now declares desktop computer use in a separate patch, including
  // optional native providers. Io supplies its own desktop tool over MCP.
  "cua-mcp",
  "cua",
  "cua-macos",
  "cua-windows",
  "cua-animations",
  "computer-use",
  "app-cast",
  "frame-forwarding",
  "shared-texture",
  "deepseek-chat-import",
  "action-cards",
  "creation-recommendations",
  "plugin-recommendations",
  "upstream-skills",
  "host-open-in-app",
  "host-directory-picker-auto",
  "host-directory-picker-native",
  "host-directory-picker-browse",
  "cordis-client-runner",
  "host-product-telemetry-otel",
  // Io supplies the model through its own gateway. Keep the Messages transport, MCP and both
  // session protocols. The API-key provider needs deepseek-auth even without account login.
  "cli-account",
  "mcp-account",
  "deepseek-account",
  "llm-deepseek-account",
  "llm-pi-ai",
  "plugin-package-inventory-deepseek",
  "session-log-deepseek",
  "otel",
  "session-telemetry-otel",
]);

type Entry = {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  integrity?: string;
  resolved?: string;
  version?: string;
};
type Lock = { lockfileVersion: number; packages: Record<string, Entry> };

export function reducedLock(source: string): Lock {
  const lock: Lock = JSON.parse(source);
  const packages = lock.packages;
  if (lock.lockfileVersion !== 3 || !packages[""]?.dependencies?.[cli]) {
    throw new Error("Unexpected dsh lock format");
  }
  const removed = new Set<string>();
  for (const name of roots) {
    const bundle = packages["node_modules/" + name];
    if (!bundle?.dependencies) throw new Error("Missing dsh bundle " + name);
    for (const deps of [bundle.dependencies, bundle.optionalDependencies]) {
      if (!deps) continue;
      for (const key of Object.keys(deps)) {
        if (!key.startsWith(cli + "-")) continue;
        const part = key.slice(cli.length + 1);
        // These two client plugins also serve the gateway and upload routes on the host.
        if (part === "client-connection" || part === "client-file-upload") continue;
        if (/^(client-|experimental-|sdk-)/.test(part) || unused.has(part)) {
          removed.add(key);
          delete deps[key];
        }
      }
    }
  }
  const reachable = new Set([""]);
  // Walk each edge at the nearest node_modules level that supplies it. Optional packages stay
  // in the lock for npm to select on the actual machine.
  for (const path of reachable) {
    const entry = packages[path];
    for (
      const name of Object.keys({
        ...entry.dependencies,
        ...entry.optionalDependencies,
        ...entry.peerDependencies,
      })
    ) {
      // An omitted optional peer (deepseek-account for deepseek-auth) is present in
      // the full lock. Never let that edge pull it back into the installation.
      const optionalPeer = entry.peerDependenciesMeta?.[name]?.optional &&
        !entry.dependencies?.[name] && !entry.optionalDependencies?.[name];
      if (optionalPeer && removed.has(name)) continue;
      let parent = path;
      for (;;) {
        const child = (parent ? parent + "/" : "") + "node_modules/" + name;
        if (Object.hasOwn(packages, child)) {
          reachable.add(child);
          break;
        }
        if (!parent) {
          if (optionalPeer) break;
          throw new Error("Missing locked dependency " + name + " for " + path);
        }
        parent = parent.slice(
          0,
          Math.max(0, parent.lastIndexOf("/node_modules/")),
        );
      }
    }
  }
  for (const [path, pkg] of Object.entries(packages)) {
    if (!reachable.has(path)) delete packages[path];
    else if (path) {
      if (removed.has(path.split("node_modules/").at(-1)!)) {
        throw new Error("Required elsewhere: " + path);
      }
      if (
        !pkg.resolved?.startsWith("https://registry.npmjs.org/") ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity ?? "")
      ) {
        throw new Error("Unpinned package " + path);
      }
    }
  }
  return lock;
}

// In the pinned base and web bundles the top-level insertions have an id followed by a name.
// Edit just these blocks. Preserve all other bytes, including nested settings and multiline text.
export function filterProfile(text: string, omitted: Set<string>): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("    - id: ")) {
      const plugin = /^ {6}name: '(@deepseek-ai\/[\w-]+)(?:\/[^']+)?'$/.exec(
        lines[i + 1],
      );
      if (!plugin) throw new Error("Unexpected dsh profile row " + lines[i]);
      if (omitted.has(plugin[1])) {
        while (lines[i + 1]?.startsWith("      ")) i++;
        continue;
      }
    }
    kept.push(lines[i]);
  }
  const result = kept.join("\n");
  for (const name of omitted) {
    if (
      result.includes("name: '" + name + "'") ||
      result.includes("name: '" + name + "/")
    ) {
      throw new Error("Unrecognized dsh profile reference to " + name);
    }
  }
  return result;
}

// npm verifies the original package archives. Align only their local dependency declarations
// and profile configuration with the projected lock. The final tree hash covers these edits.
export function configure(root: string, lock: Lock) {
  for (const name of roots) {
    const key = "node_modules/" + name;
    const dir = root + "/" + key;
    const file = dir + "/package.json";
    const pkg = JSON.parse(Deno.readTextFileSync(file));
    const { dependencies, optionalDependencies } = lock.packages[key];
    const omitted = new Set(
      Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }).filter(
        (child) => !dependencies?.[child] && !optionalDependencies?.[child],
      ),
    );
    if (
      pkg.name !== name || pkg.version !== lock.packages[key].version ||
      !omitted.size
    ) {
      throw new Error("Unexpected dsh bundle " + name);
    }
    pkg.dependencies = dependencies;
    pkg.optionalDependencies = optionalDependencies;
    if (name === web) {
      const patches = pkg.dsh.bundle.patch;
      const index = patches.indexOf("./cua.patch.yml");
      if (index < 0) throw new Error("Unexpected dsh web patches");
      patches.splice(index, 1);
    }
    Deno.writeTextFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
    if (name === cli) continue;
    const profile = dir + "/cordis.patch.yml";
    Deno.writeTextFileSync(
      profile,
      filterProfile(Deno.readTextFileSync(profile), omitted),
    );
  }
}

// Include extra files, empty directories, the owner execute bit and link destinations.
// Never follow symlinks or open special files. Lengths delimit arbitrary file contents.
export function treeHash(root: string): string {
  const hash = createHash("sha256");
  const buf = new Uint8Array(256 * 1024);
  function visit(name: string) {
    const path = name ? root + "/" + name : root;
    const stat = Deno.lstatSync(path);
    if (stat.isDirectory) {
      hash.update(JSON.stringify([name, "dir"]));
      const names = Array.from(Deno.readDirSync(path), (e) => e.name).sort();
      for (const child of names) visit(name ? name + "/" + child : child);
    } else if (name && stat.isSymlink) {
      hash.update(JSON.stringify([name, "link", Deno.readLinkSync(path)]));
    } else if (name && stat.isFile) {
      hash.update(
        JSON.stringify([name, "file", (stat.mode ?? 0) & 0o100, stat.size]),
      );
      using f = Deno.openSync(path);
      let size = 0;
      for (;;) {
        const n = f.readSync(buf);
        if (n == null) break;
        hash.update(buf.subarray(0, n));
        size += n;
      }
      if (size !== stat.size) {
        throw new Error("Harness file changed during verification");
      }
    } else throw new Error("Unexpected entry in harness installation");
  }
  visit("");
  return hash.digest("hex");
}

export function verify(root: string, expected: string) {
  if (treeHash(root) !== expected) {
    throw new Error(
      `Harness integrity check failed in ${root}. Refusing to run. Move the damaged installation aside and retry.`,
    );
  }
}

function run(cmd: string, args: string[], cwd: string, home: string) {
  const result = new Deno.Command(cmd, {
    args,
    cwd,
    clearEnv: true,
    env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    stdin: "null",
    stdout: "piped",
    stderr: "inherit",
  }).outputSync();
  if (!result.success) {
    throw new Error(
      `Harness installation failed (${cmd}, exit ${result.code})`,
    );
  }
}

// This digest binds both npm inputs before any download. The per-platform digests verify
// the installed bytes after configuration, then again on every launch.
export const selection = "c4df496133364dc7ef13dc6c1a2640e0f192d4482fc6f578db3411bd8bdc4264";

export function plan(manifest: string, source: string) {
  const lock = reducedLock(source);
  const json = JSON.stringify(lock, null, 2) + "\n";
  const digest = createHash("sha256").update(manifest).update("\0").update(json)
    .digest("hex");
  return { manifest, lock, json, digest };
}

export type Platform = keyof typeof targets;

export function native(): Platform {
  const arch = Deno.build.arch === "x86_64" ? "x64" : Deno.build.arch === "aarch64" ? "arm64" : "";
  const platform = `${Deno.build.os}-${arch}`;
  if (!Object.hasOwn(targets, platform)) {
    throw new Error(`Unsupported Node target ${platform}`);
  }
  return platform as Platform;
}

// Shared with the release measurement tool. Only the native verified Node executes npm,
// including when a maintainer measures a different OS or architecture.
export function unpackNode(tmp: string, platform: Platform) {
  const archiveHash = targets[platform][0];
  const root = tmp + "/runtime", archive = tmp + "/node.tar.xz";
  Deno.mkdirSync(root, { mode: 0o700 });
  Deno.mkdirSync(root + "/node");
  const url = `https://nodejs.org/dist/${node}/node-${node}-${platform}.tar.xz`;
  run(
    "/usr/bin/curl",
    [
      "-q",
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "-fsSL",
      "-o",
      archive,
      url,
    ],
    tmp,
    tmp,
  );
  if (
    createHash("sha256").update(Deno.readFileSync(archive)).digest("hex") !==
      archiveHash
  ) {
    throw new Error("Node archive integrity check failed");
  }
  run(
    "/usr/bin/tar",
    [
      "-xJf",
      archive,
      "--strip-components=1",
      "--no-same-owner",
      "-C",
      root + "/node",
    ],
    tmp,
    tmp,
  );

  return root;
}

export function populate(
  tmp: string,
  root: string,
  nativeRoot: string,
  platform: Platform,
  input: ReturnType<typeof plan>,
) {
  Deno.writeTextFileSync(root + "/package.json", input.manifest);
  Deno.writeTextFileSync(root + "/package-lock.json", input.json);
  const [os, cpu] = platform.split("-");
  run(
    nativeRoot + "/node/bin/node",
    [
      nativeRoot + "/node/lib/node_modules/npm/bin/npm-cli.js",
      "ci",
      "--prefix",
      root,
      "--ignore-scripts",
      "--allow-git=none",
      "--allow-directory=none",
      "--allow-file=none",
      "--allow-remote=none",
      "--no-fund",
      "--no-audit",
      "--no-update-notifier",
      "--registry=https://registry.npmjs.org/",
      "--libc=glibc",
      "--os=" + os,
      "--cpu=" + cpu,
    ],
    root,
    tmp,
  );

  configure(root, input.lock);
}

export function install(home: string, source: string): string {
  const platform = native();
  const expected = targets[platform][1];
  const dest = `${home}/.io-harness-${expected}`;
  let exists = true;
  try {
    Deno.lstatSync(dest);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    exists = false;
  }
  if (exists) {
    verify(dest, expected);
    return dest;
  }

  // Only new, private directories are writable during installation. Never import npm
  // settings, preloads, PATH entries, secrets or executable files from the previous home.

  const input = plan(
    Deno.readTextFileSync(source + "/harness-package.json"),
    Deno.readTextFileSync(source + "/harness-package-lock.json"),
  );
  if (input.digest !== selection) {
    throw new Error("Harness package selection failed integrity check");
  }
  const tmp = Deno.makeTempDirSync({ dir: home, prefix: ".io-install-" });
  try {
    const root = unpackNode(tmp, platform);
    populate(tmp, root, root, platform, input);
    verify(root, expected);
    try {
      Deno.renameSync(root, dest);
    } catch {
      // A concurrent first start can publish the same runtime while we download it.
      verify(dest, expected);
    }
    return dest;
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
}

if (import.meta.main) console.log(install(Deno.args[0], Deno.args[1]));
