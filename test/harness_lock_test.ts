import { assert, assertEquals, assertRejects } from "./assert.ts";
import {
  filterProfile,
  install,
  plan,
  reducedLock,
  selection,
  targets,
  treeHash,
  verify,
} from "../harness/locked/setup.ts";
import { recipeFiles } from "../src/door/recipe.ts";

Deno.test("harness: every package is an integrity-pinned npm registry tarball", async () => {
  const files = recipeFiles();
  const spec = JSON.parse(await Deno.readTextFile(files["harness-package.json"]));
  const lock = JSON.parse(await Deno.readTextFile(files["harness-package-lock.json"]));
  assertEquals(lock.lockfileVersion, 3);
  assertEquals(lock.packages[""].dependencies, spec.dependencies);
  const entry = "@deepseek-ai/dsh";
  const version = lock.packages["node_modules/" + entry].version;
  assertEquals(spec.dependencies[entry], version);
  const hooks: string[] = [];
  for (const [path, pkg] of Object.entries<Record<string, string>>(lock.packages)) {
    if (!path) continue;
    const url = new URL(pkg.resolved);
    assert(
      url.origin === "https://registry.npmjs.org" && !url.username && !url.password && !url.search && !url.hash,
      path,
    );
    assert(url.pathname.endsWith(".tgz") && !pkg.link, path);
    assert(/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity), path);
    if (pkg.hasInstallScript) hooks.push(path);
  }
  // Ignored, but additions require checking that prebuilds still work with scripts disabled.
  assertEquals(hooks.sort(), [
    "node_modules/@deepseek-ai/dsh-subprocess-local",
    "node_modules/koffi",
    "node_modules/node-pty",
    "node_modules/protobufjs",
  ]);
  for (const pair of Object.values(targets)) for (const digest of pair) assert(/^[0-9a-f]{64}$/.test(digest));
});

Deno.test("harness: changed bytes, extra entries, executable bits and redirected links break the digest", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const bin = dir + "/node", link = dir + "/alias";
    await Deno.writeTextFile(bin, "abc", { mode: 0o700 });
    await Deno.symlink("node", link);
    const hash = treeHash(dir);
    const reject = () => assertRejects(() => Promise.resolve(verify(dir, hash)), "integrity");
    verify(dir, hash);
    await Deno.writeTextFile(bin, "xyz");
    await reject();
    await Deno.writeTextFile(bin, "abc");
    await Deno.mkdir(dir + "/node_modules");
    await reject();
    await Deno.remove(dir + "/node_modules");
    await Deno.chmod(bin, 0o600);
    await reject();
    await Deno.chmod(bin, 0o700);
    verify(dir, hash);
    await Deno.remove(link);
    await Deno.symlink("elsewhere", link);
    await reject();
    await Deno.remove(bin);
    await Deno.symlink("alias", bin);
    await reject();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("harness: both recipes reject a corrupted cache before running old Node, npm or dsh, including install-only", async () => {
  const home = await Deno.makeTempDir(), opt = home + "/opt";
  try {
    await Deno.mkdir(opt);
    await Deno.symlink(Deno.execPath(), opt + "/deno");
    for (const [name, src] of Object.entries(recipeFiles())) await Deno.copyFile(src, opt + "/" + name);
    // All target paths exist, so a regression must never fetch a replacement from the network.
    for (const [, hash] of Object.values(targets)) await Deno.mkdir(home + "/.io-harness-" + hash);
    for (const file of ["node/bin/node", "node/bin/npm", ".npm-global/bin/dsh"]) {
      const path = home + "/" + file;
      await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
      await Deno.writeTextFile(path, '#!/bin/sh\necho invoked > "$HOME/ran"\n', { mode: 0o700 });
    }
    for (const file of ["dsh.sh", "dsh-acp.sh"]) {
      const res = await new Deno.Command("/bin/sh", {
        cwd: home,
        args: [new URL("../harness/" + file, import.meta.url).pathname],
        clearEnv: true,
        env: { HOME: home, IO_OPT: opt, IO_BARE_METAL: "1", INSTALL_ONLY: "1", PATH: home + "/.npm-global/bin:/bin" },
      }).output();
      const message = new TextDecoder().decode(res.stderr);
      assert(!res.success && message.includes("Harness integrity check failed"), message);
      assert(!(await Deno.stat(home + "/ran").catch(() => null)));
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

const cli = "node_modules/@deepseek-ai/dsh";
const fullLock = () => Deno.readTextFileSync(recipeFiles()["harness-package-lock.json"]);

Deno.test("harness: the pre-download selection keeps both protocols, Io tools and each upstream archive exactly once", () => {
  const source = fullLock();
  const full = JSON.parse(source).packages;
  const input = plan(Deno.readTextFileSync(recipeFiles()["harness-package.json"]), source);
  assertEquals(input.digest, selection);
  const selected = input.lock.packages;
  const urls = new Set<string>();
  for (const [path, entry] of Object.entries(selected)) {
    if (!path) continue;
    assert(entry.resolved && !urls.has(entry.resolved), path);
    urls.add(entry.resolved);
    assertEquals(entry.integrity, full[path].integrity, path);
    assertEquals(entry.resolved, full[path].resolved, path);
    assertEquals(entry.version, full[path].version, path);
    assert(!/\/dsh-(client-ui-|experimental-|sdk-|headless$|llm-pi-ai$)|\/@opentelemetry\/|\/pi-ai$/.test(path), path);
  }
  assertEquals(urls.size, 418);
  for (
    const part of [
      "cli-account",
      "deepseek-account",
      "llm-deepseek-account",
      "mcp-account",
      "cua",
      "cua-macos",
      "cua-windows",
      "client-product-analytics",
      "host-product-telemetry-otel",
      "plugin-package-inventory-deepseek",
      "session-log-deepseek",
      "session-telemetry-otel",
      "upstream-skills",
    ]
  ) {
    assert(!Object.hasOwn(selected, cli + "-" + part), part);
  }
  for (
    const part of [
      "acp-app",
      "api-gateway",
      "api-session-controller",
      "web-app",
      "host-webserver",
      "host-authentication-token",
      "deepseek-auth",
      "llm-deepseek-api-key",
      "web-frontend",
      "client-connection",
      "client-file-upload",
      "attachment-local",
      "agent-preset",
      "mcp-client",
      "office-kit",
      "tool-document",
      "schedule",
      "subagent",
      "tool-subagent-control",
      "tool-fs",
      "session-persistence-jsonl",
    ]
  ) {
    assert(Object.hasOwn(selected, cli + "-" + part), part);
  }
});

Deno.test("harness: account login can only be omitted while it is an optional peer of API-key auth", async () => {
  const graph = JSON.parse(fullLock());
  const auth = graph.packages[cli + "-deepseek-auth"];
  const account = "@deepseek-ai/dsh-deepseek-account";
  assert(auth.peerDependenciesMeta[account].optional);
  assert(!reducedLock(JSON.stringify(graph)).packages["node_modules/" + account]);
  delete auth.peerDependenciesMeta[account];
  await assertRejects(() => Promise.resolve(reducedLock(JSON.stringify(graph))), "Required elsewhere");
});

Deno.test("harness: nested dependencies take precedence, absent optional peers are allowed and new required edges fail closed", async () => {
  const graph = JSON.parse(fullLock());
  const key = cli + "-acp-app", nested = key + "/node_modules/zod";
  const parent = graph.packages[key];
  parent.dependencies.zod = "4.6.6";
  graph.packages[nested] = { ...graph.packages["node_modules/zod"] };
  parent.peerDependencies = { "test-peer": "*" };
  parent.peerDependenciesMeta = { "test-peer": { optional: true } };
  const project = () => reducedLock(JSON.stringify(graph));
  assert(project().packages[nested]);
  parent.peerDependenciesMeta = {};
  await assertRejects(() => Promise.resolve(project()), "Missing locked dependency test-peer");
  parent.peerDependencies = {};
  graph.packages[nested].resolved = "https://example.invalid/zod.tgz";
  await assertRejects(() => Promise.resolve(project()), "Unpinned package");
  delete graph.packages[nested];
  parent.dependencies["@deepseek-ai/dsh-llm-pi-ai"] = "*";
  await assertRejects(() => Promise.resolve(project()), "Required elsewhere");
});

Deno.test("harness: only omitted plugin blocks disappear from the pinned profiles", async () => {
  const omitted = new Set(["@deepseek-ai/dsh-example"]);
  const keep =
    "    - id: keep\n      name: '@deepseek-ai/dsh-example-extra'\n      config: |\n        first\n        second\n";
  const skip =
    "    - id: remove\n      name: '@deepseek-ai/dsh-example/client'\n      config:\n        enabled: true\n";
  const after = "    - id: last\n      name: '@deepseek-ai/dsh-agent'\n";
  assertEquals(filterProfile(keep + skip + after, omitted), keep + after);
  await assertRejects(
    () => Promise.resolve(filterProfile(skip.replace("name:", "plugin:"), omitted)),
    "Unexpected dsh profile",
  );
  await assertRejects(() => Promise.resolve(filterProfile("  " + skip, omitted)), "Unrecognized dsh profile");
});

Deno.test("harness: a changed manifest or selected archive is rejected before installation begins", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const files = recipeFiles(), spec = "harness-package.json", lock = "harness-package-lock.json";
    const manifest = Deno.readTextFileSync(files[spec]);
    Deno.writeTextFileSync(dir + "/" + spec, manifest + " ");
    Deno.writeTextFileSync(dir + "/" + lock, fullLock());
    const reject = () => assertRejects(() => Promise.resolve(install(dir, dir)), "selection failed integrity");
    await reject();
    Deno.writeTextFileSync(dir + "/" + spec, manifest);
    const graph = JSON.parse(fullLock());
    graph.packages[cli].resolved = "https://registry.npmjs.org/different.tgz";
    Deno.writeTextFileSync(dir + "/" + lock, JSON.stringify(graph));
    await reject();
    assertEquals(Array.from(Deno.readDirSync(dir)).length, 2);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
