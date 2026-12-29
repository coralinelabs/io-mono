// Who runs a deployment of Io (SPEC §17): the one file that names an operator and what follows from it, the Workers'
// configuration made from it, and the rule the rest of the repository keeps: no other file names an operator, and
// what a harness's recipe calls things is named by no other part of Io.
import { deployment, OWN, parse, retire, wrangler } from "../deploy/deployment.ts";
import { NAME, RESERVED } from "../src/core/setup.ts";
import { assert, assertEquals } from "./assert.ts";

const repo = decodeURIComponent(new URL("..", import.meta.url).pathname), text = new TextDecoder();
const read = (file: string) => Deno.readTextFile(`${repo}${file}`);
/** An operator that does not exist. */
const MADE = `${repo}test/deployment.json`;
/** Every file the repository holds, as git lists them. */
async function tracked(): Promise<string[]> {
  const r = await new Deno.Command("git", { args: ["ls-files", "-z"], cwd: repo, stdout: "piped", stderr: "piped" }).output();
  assert(r.success, `git lists the repository's files: ${text.decode(r.stderr)}`);
  return text.decode(r.stdout).split("\0").filter(Boolean);
}
/** What of a text file's content is words (a file that is no text has none). */
async function words(file: string): Promise<string> {
  const bytes = await Deno.readFile(`${repo}${file}`).catch(() => new Uint8Array());
  return bytes.includes(0) ? "" : text.decode(bytes);
}
function refused(fn: () => unknown, says: string): void {
  let said = "";
  try {
    fn();
  } catch (e) {
    said = (e as Error).message;
  }
  assert(said.includes(says), `refused, naming "${says}": ${said || "it was taken"}`);
}

Deno.test("deployment: a service is one domain, and its addresses follow from it by Io's own rules; a file that is not whole is refused, by the name of what is wrong", async () => {
  const d = await deployment(MADE);
  assertEquals([d.domain, d.home, d.app, d.relay, d.org], ["io.example", "https://io.example/", "https://io.example/app/", "https://io.example/relay", "lab.example"]);
  assertEquals([d.reserved, d.harness, d.gecko, d.moved], [["example-lab"], "echo", "io@io.example", { "/old": "/app/", "/old/": "/" }]);
  assertEquals(d.cloudflare, {
    zones: ["io.example", "lab.example"],
    relay: { worker: "example-relay", routes: ["io.example/relay/*"] },
    site: { worker: "example-web", routes: ["io.example/*", "*.io.example/*", "lab.example/*"] },
  });
  // the least a deployment says: its domain, its installer's harness, its extension's id
  const least = { domain: "io.example", harness: "echo", extension: { gecko: "io@io.example" } };
  assertEquals(parse(JSON.stringify(least)), { domain: "io.example", home: "https://io.example/", app: "https://io.example/app/", relay: "https://io.example/relay", org: undefined, reserved: [], harness: "echo", gecko: "io@io.example", moved: {}, retired: [], cloudflare: undefined });
  const no = (change: Record<string, unknown>, says: string) => refused(() => parse(JSON.stringify({ ...least, ...change })), says);
  refused(() => parse("{"), "not JSON");
  refused(() => parse("[]"), "not an object");
  for (const domain of [undefined, "", "Io.Example", "https://io.example", "io.example/", "localhost", "io..example", "io.example:8443", " io.example"]) no({ domain }, "domain");
  no({ org: "https://lab.example/" }, "org");
  for (const harness of [undefined, "", "../x", "harness/dsh.sh", "Dsh", "a b"]) no({ harness }, "harness");
  for (const extension of [undefined, {}, { gecko: "io" }, { gecko: "IO@io.example" }]) no({ extension }, "extension.gecko");
  for (const reserved of ["lab", ["Lab"], ["ab"], ["-lab"], [1]]) no({ reserved }, "reserved");
  // (what moved leads to a path of the same site, never to another origin)
  for (const moved of [[], { "old": "/" }, { "/old": "https://elsewhere.example/" }, { "/old": "//elsewhere.example/" }, { "//old": "/" }, { "/old": 1 }]) no({ moved }, "moved");
  const cf = { zones: ["io.example"], relay: { worker: "r", routes: ["io.example/relay/*"] }, site: { worker: "w", routes: ["io.example/*"] } };
  assert(parse(JSON.stringify({ ...least, cloudflare: cf })).cloudflare);
  no({ cloudflare: { ...cf, zones: "io.example" } }, "cloudflare.zones");
  no({ cloudflare: { ...cf, relay: { worker: "a worker", routes: [] } } }, "cloudflare.relay.worker");
  no({ cloudflare: { ...cf, site: { worker: "w", routes: ["elsewhere.example/*"] } } }, "cloudflare.site.routes");
  no({ cloudflare: { ...cf, site: { worker: "w" } } }, "cloudflare.site.routes");
  // the trial's block, read by the one rule the relay reads it by (src/relay/trial.ts), and said by the name of what is wrong
  assertEquals(d.trial, { model: "example-model-1", context: 32768, answer: 8192, tokens: 100000, minute: 10, atOnce: 2, all: 1000000, days: 14, origins: ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"] });
  for (const trial of [[], { ...d.trial, answer: 65536 }, { ...d.trial, atonce: 2 }]) no({ trial }, "trial:");
});

Deno.test("deployment: the hashes it retired are read whole or not at all, each entry by its place; retire adds one where it belongs by its hash, and leaves every other byte of the file as it was", () => {
  const least = { domain: "io.example", harness: "echo", extension: { gecko: "io@io.example" } };
  const a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64), at = "2026-12-02T15:04:05Z";
  assertEquals(parse(JSON.stringify({ ...least, retired: [{ sha256: a, why: "a fault", at }, { sha256: b, why: "another", at }] })).retired.map((r) => r.sha256), [a, b]);
  const no = (retired: unknown, says: string) => refused(() => parse(JSON.stringify({ ...least, retired })), says);
  no({}, "retired is not a list");
  no(["x"], "retired[0] is not an entry");
  no([{ sha256: a, why: "w", at, by: "me" }], "retired[0] has other fields");
  no([{ sha256: a, why: "w" }], "retired[0] has other fields");
  for (const sha256 of [a.toUpperCase(), a.slice(1), `${a}0`, "", 1]) no([{ sha256, why: "w", at }], "retired[0].sha256 is not a SHA-256");
  for (const why of ["", " a", "a ", "one\ntwo", "tab\there", "é", "x".repeat(201), 1]) no([{ sha256: a, why, at }], "retired[0].why is not a few plain words");
  for (const when of ["2026-12-02", "2026-12-02T15:04:05.000Z", "2026-02-30T00:00:00Z", "2026-12-02T15:04:05+01:00", "yesterday"]) no([{ sha256: a, why: "w", at: when }], "retired[0].at is not a time");
  no([{ sha256: b, why: "w", at }, { sha256: a, why: "w", at }], "retired is not sorted by hash");
  no([{ sha256: a, why: "w", at }, { sha256: a, why: "again", at }], `retired: ${a} is listed twice`);
  assert(!/retired/.test(JSON.stringify(wrangler(parse(JSON.stringify({ ...least, cloudflare: { zones: ["io.example"], relay: { worker: "r", routes: ["io.example/relay/*"] }, site: { worker: "w", routes: ["io.example/*"] } }, retired: [{ sha256: a, why: "w", at }] })), "relay", 'main = "worker.ts"\n'))), "no Worker's variable holds the list (one holds 5 KB): it is the relay's own file, retired.json");
  // retire: into a list that is there, in its place by hash; into a file that has none, as its last member
  const file = `{\n  "about": "x",\n  "domain": "io.example",\n  "harness": "echo",\n  "extension": { "gecko": "io@io.example" },\n  "retired": [],\n  "moved": { "/a": "/" }\n}\n`;
  const one = retire(file, { sha256: b, why: "a fault", at });
  assertEquals(one, file.replace('"retired": []', `"retired": [\n    { "sha256": "${b}", "why": "a fault", "at": "${at}" }\n  ]`));
  const two = retire(one, { sha256: a, why: 'said "plainly"', at });
  assertEquals(parse(two).retired.map((r) => [r.sha256, r.why]), [[a, 'said "plainly"'], [b, "a fault"]]);
  assertEquals(two.replace(/"retired": \[[\s\S]*?\n {2}\]/, '"retired": []'), file, "every other byte as it was");
  const none = file.replace(',\n  "retired": []', "");
  assertEquals(retire(none, { sha256: c, why: "w", at }), none.replace('\n}\n', `,\n  "retired": [\n    { "sha256": "${c}", "why": "w", "at": "${at}" }\n  ]\n}\n`));
  // what is not one, or is there already, is refused, and named
  refused(() => retire(two, { sha256: a, why: "again", at }), `${a} is retired already, since ${at}: said "plainly"`);
  refused(() => retire(file, { sha256: "abc", why: "w", at }), "the hash is not a SHA-256");
  refused(() => retire(file, { sha256: a, why: "", at }), "the reason is not a few plain words");
  refused(() => retire("{", { sha256: a, why: "w", at }), "not JSON");
  // (a key spelled "retired" inside another member is not the list, nor is a string that says it)
  const inside = file.replace('"about": "x"', '"about": "a \\"retired\\": [] here", "cloudflare": { "zones": ["io.example"], "relay": { "worker": "r", "routes": ["io.example/relay/*"], "retired": [1] }, "site": { "worker": "w", "routes": ["io.example/*"] } }');
  assertEquals(parse(retire(inside, { sha256: a, why: "w", at })).retired.length, 1);
});

Deno.test("deployment: the one this repository carries is whole: its installer's harness is a recipe that says its protocol, its own names are none of everybody's, and its Workers answer where a service's addresses are", async () => {
  const d = await deployment();
  assertEquals(OWN, `${repo}deploy/deployment.json`);
  const recipe = await read(`harness/${d.harness}.sh`);
  assert(/^# io-protocol: (acp|dsh|echo)$/m.test(recipe), `harness/${d.harness}.sh states the protocol its harness speaks`);
  for (const name of d.reserved) assert(NAME.test(name) && !RESERVED.has(name), `${name} is this operator's own, and no word of the list every service keeps`);
  const c = d.cloudflare!;
  assert(c.relay.routes.includes(`${d.domain}/relay/*`), "the relay answers at /relay on the domain");
  for (const route of [`${d.domain}/*`, `*.${d.domain}/*`, ...(d.org ? [`${d.org}/*`] : [])]) assert(c.site.routes.includes(route), `the pages' Worker answers at ${route}`);
  // every recipe Io comes with says its protocol, in the one form the runbook and setup read
  for await (const f of Deno.readDir(`${repo}harness`)) {
    if (f.name.endsWith(".sh")) assert(/^# io-protocol: (acp|dsh|echo)$/m.test(await read(`harness/${f.name}`)), `harness/${f.name} states its protocol`);
  }
});

Deno.test("deployment: a Worker's configuration is its deployment's name, routes and variables around the file that is the same for every operator, which names none of them", async () => {
  const d = await deployment(MADE), own = { relay: await read("deploy/relay-cf/wrangler.toml"), site: await read("deploy/site-cf/wrangler.toml") };
  const relay = wrangler(d, "relay", own.relay), site = wrangler(d, "site", own.site);
  for (const [made, rest, name] of [[relay, own.relay, "example-relay"], [site, own.site, "example-web"]]) {
    // what is in no table comes before the first table, or it would be read as that table's
    const before = made.slice(0, made.search(/^\[/m));
    const flags = name === "example-relay" ? ["compatibility_flags"] : []; // (the relay's: a request's signal, for the trial)
    assertEquals([...before.matchAll(/^([a-z_]+) =/gm)].map((k) => k[1]), ["name", "routes", "main", "compatibility_date", ...flags, "workers_dev"], "the keys that are in no table, all before the first table");
    assert(made.includes(`name = "${name}"\n`) && made.includes(rest.trimEnd()), "the Worker's name, and the operator's own file, whole");
    // (no line after them begins a table: a value may hold a bracket, as the trial's list of origins does)
    assert(made.includes("\n[vars]\n") && !/^\[/m.test(made.slice(made.indexOf("\n[vars]\n") + 8)), "the variables are the last table");
  }
  assert(relay.includes('routes = [\n  { pattern = "io.example/relay/*", zone_name = "io.example" },\n]\n'));
  assert(site.includes('  { pattern = "io.example/*", zone_name = "io.example" },\n  { pattern = "*.io.example/*", zone_name = "io.example" },\n  { pattern = "lab.example/*", zone_name = "lab.example" },\n'));
  // the names service is told the names it keeps for its operator; the relay, the model it lends (its block, whole)
  const lent = '{"model":"example-model-1","context":32768,"answer":8192,"tokens":100000,"minute":10,"atOnce":2,"all":1000000,"days":14,"origins":["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]}';
  assert(relay.endsWith(`[vars]\nRESERVED = "example-lab"\nTRIAL = ${JSON.stringify(lent)}\n`), relay.slice(relay.indexOf("[vars]")));
  assert(wrangler({ ...d, trial: undefined }, "relay", own.relay).endsWith('\nTRIAL = ""\n'), "a deployment that lends none says so");
  assert(site.endsWith('[vars]\nHOME = "io.example"\nORG = "lab.example"\nMOVED = "{\\"/old\\":\\"/app/\\",\\"/old/\\":\\"/\\"}"\n'), "the pages' Worker is told its domain, its operator's site, and what moved");
  // the files that are the same for every operator name no Worker, no route and no variable: those are a deployment's
  for (const rest of [own.relay, own.site]) assert(!/^\s*(name|routes)\s*=/m.test(rest.slice(0, rest.search(/^\[/m))) && !rest.includes("[vars]"));
  for (const bad of ['name = "mine"\nmain = "worker.ts"\n', 'main = "worker.ts"\nroutes = []\n', 'main = "worker.ts"\n[vars]\nHOME = "x"\n']) refused(() => wrangler(d, "site", bad), "the deployment's");
  refused(() => wrangler({ ...d, cloudflare: undefined }, "relay", own.relay), "no Cloudflare Workers");
  // read by a TOML reader that is not Io's (Python's, where there is one): it is what was meant
  const py = await new Deno.Command("python3", { args: ["-I", "-c", "import json, sys, tomllib\nprint(json.dumps(tomllib.loads(sys.stdin.read())))"], stdin: "piped", stdout: "piped", stderr: "piped" }).spawn();
  const to = py.stdin.getWriter();
  await to.write(new TextEncoder().encode(site));
  await to.close();
  const out = await py.output();
  if (out.success) {
    const t = JSON.parse(text.decode(out.stdout));
    assertEquals([t.name, t.main, t.workers_dev, t.routes.length, t.routes[1], t.vars.HOME, t.vars.ORG, JSON.parse(t.vars.MOVED), t.assets.binding], ["example-web", "worker.ts", false, 3, { pattern: "*.io.example/*", zone_name: "io.example" }, "io.example", "lab.example", { "/old": "/app/", "/old/": "/" }, "ASSETS"]);
  }
});

Deno.test("deployment: no file names the operator but its deployment's own: the file that says who it is, its own pages, and the documents that record what it did", async () => {
  const d = await deployment();
  // every word that is this operator's: its domain, its own site's, and the names it keeps for itself
  const own = [d.domain, ...(d.org ? [d.org] : []), ...d.reserved].map((w) => w.toLowerCase());
  // where it may be named: the deployment's file; the operator's own website; the documents, notices and the media restore utility
  const its = (file: string) => file === "deploy/deployment.json" || file.startsWith("site/") || file.endsWith(".md") || file === "restore-media.py" || file === "NOTICE" || file === "LICENSE";
  const names: string[] = [];
  for (const file of (await tracked()).filter((f) => !its(f))) {
    const said = (await words(file)).toLowerCase();
    for (const word of own) if (said.includes(word)) names.push(`${file}: ${word}`);
  }
  assertEquals(names, [], "Io's code, its tests and its tools name nobody who runs it");
});

Deno.test("deployment: what a harness's recipe calls things is the recipe's to know: the variables it gives its harness are named in no other part of Io", async () => {
  // every variable a recipe sets for its harness, but those that are Io's own or any program's
  const given = new Set<string>(), general = /^(IO_[A-Z_]+|PATH|HOME|SANDBOX_IP|INSTALL_ONLY|NPM_CONFIG_PREFIX)$/;
  for await (const f of Deno.readDir(`${repo}harness`)) {
    if (!f.name.endsWith(".sh")) continue;
    for (const line of (await read(`harness/${f.name}`)).split("\n").filter((l) => l.startsWith("export "))) {
      for (const m of line.matchAll(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+)=/g)) if (!general.test(m[1])) given.add(m[1]);
    }
  }
  assert(given.size > 0, "the recipes Io comes with give their harness variables of its own");
  // The installer used to store two settings under their original names. Only the migration
  // in the runbook and the tests of that migration may use them outside a recipe.
  // tools/cyber-audit.ts is an explicit standalone dsh CI runner outside Io's core runtime.
  const its = (file: string) => file.startsWith("harness/") || file === "tools/cyber-audit.ts" || file.endsWith(".md");
  const carried = (file: string, name: string) => ["demo/box.sh", "test/runbook_test.ts", "test/deployment_test.ts"].includes(file) && ["DEEPSEEK_BASE_URL", "DEEPSEEK_API_KEY"].includes(name);
  const names: string[] = [];
  for (const file of (await tracked()).filter((f) => !its(f))) {
    const said = await words(file);
    for (const name of given) if (said.includes(name) && !carried(file, name)) names.push(`${file}: ${name}`);
  }
  assertEquals(names, [], "the door, the runbook, the installer and the app name no harness's variables");
});
