// Io's releases by their SHA-256 (src/relay/releases.ts, SPEC §8), at both relays, with the same cases: the Deno relay
// (src/relay/relay.ts) with a folder of releases, and the Cloudflare Worker (deploy/relay-cf/worker.ts) as it is,
// loaded with stand-ins for what is Cloudflare's own: its objects' storage (the releases' object's SQL is SQLite) and
// the module "cloudflare:workers" (test/fixtures/cloudflare.ts), and its own files (the installer, the package and
// the list of retired hashes it is built with) as a test makes them. A deploy is a relay started anew, or the Worker
// loaded anew, with another release, over what was kept before; and once under workerd, where this computer has it.
// (The lines a person runs, against a relay of this tree, are test/lines_test.ts.)
import { assert, assertEquals } from "./assert.ts";
import { DatabaseSync } from "node:sqlite";
import { generate } from "../src/core/keys.ts";
import { b64 } from "../src/core/bytes.ts";
import { CLAIM_HOURS, claimOf, knockOf, newRecovery, signBind } from "../src/core/setup.ts";
import { random } from "../src/core/suite.ts";
import { newBox } from "./world.ts";
import { type NameRec, NOT_GIVEN } from "../src/relay/names.ts";
import { Relay, releaseFolder } from "../src/relay/relay.ts";
import { notGiven, PIECE, type Retired, sha256 } from "../src/relay/releases.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
const repo = new URL("..", import.meta.url);
const text = new TextDecoder();

/** A release as build-package.sh makes one: a package, and an installer that names its hash. */
interface Release {
  install: string;
  pkg: Uint8Array;
  installer: string;
  package: string;
}
function bytes(n: number, seed: number): Uint8Array {
  // (not all one byte: a piece out of its place would not pass)
  const b = new Uint8Array(n);
  for (let i = 0, x = seed; i < n; i++) b[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
  return b;
}
async function release(tag: string, size: number, pkg = bytes(size, tag.length * 7919 + size)): Promise<Release> {
  const p = await sha256(pkg), install = `#!/bin/sh\n# the installer of ${tag}\nIO_SHA256=${p} # of Io's package\necho "the installer of ${tag} ran"\n`;
  return { install, pkg, installer: await sha256(install), package: p };
}
const retire = (sha: string, why: string): Retired => ({ sha256: sha, why, at: "2026-12-02T12:00:00Z" });
const sorted = (list: Retired[]) => [...list].sort((a, b) => a.sha256 < b.sha256 ? -1 : 1);

/** A relay as a test asks it: where a service has it (its pages' address is `home`), deployed anew with a release. */
interface Relayed {
  name: string;
  home: string;
  origin: string;
  /** `agree`: asked for its installer by its hash at once, as deploy/agree.sh asks after a deploy (unless told not to). */
  deploy(r: Release, retired?: Retired[], agree?: boolean): Promise<void>;
  ask(path: string, init?: RequestInit): Promise<Response>;
  /** What the Worker's object of releases holds in SQL, once it has run (the Deno relay has a folder). */
  sql?: () => DatabaseSync | undefined;
  done(): Promise<void>;
}

/** The Deno relay, with a names service in memory and a folder of releases, started anew at each deploy. */
async function deno(): Promise<Relayed> {
  const dir = await Deno.makeTempDir({ prefix: "io-releases-" }), recs = new Map<string, NameRec>();
  const info = { remoteAddr: { transport: "tcp", hostname: "127.0.0.1", port: 1 } } as Deno.ServeHandlerInfo;
  let relay: Relay | undefined;
  return {
    name: "the Deno relay",
    home: "http://127.0.0.1:1/",
    origin: "http://127.0.0.1:1",
    async deploy(r, retired = []) {
      relay?.close();
      const folder = await releaseFolder(`${dir}/releases`, { install: r.install, pkg: r.pkg });
      relay = new Relay({ names: (n) => ({ get: () => Promise.resolve(recs.get(n)), put: (rec) => Promise.resolve(void recs.set(n, rec)) }), install: r.install, pkg: r.pkg, releases: folder.kept, retired, local: true });
    },
    ask: (path, init) => Promise.resolve(relay!.handle(new Request(`http://127.0.0.1:1${path}`, init), info)),
    async done() {
      relay?.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

/**
 * The Worker as it is deployed, loaded anew at each deploy from a copy of deploy/relay-cf/worker.ts in which only its
 * imports of what is Cloudflare's or the build's are another file's (each found once, or the test says so). Its
 * objects are made by their classes, once a deploy (a deploy starts them anew), over storage that outlives it: a key
 * and value store for each, and SQLite for the object that keeps releases.
 */
async function worker(): Promise<Relayed> {
  const dir = await Deno.makeTempDir({ prefix: "io-worker-" }), kept = new Map<string, { kv: Map<string, unknown>; db?: DatabaseSync }>();
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} };
  let n = 0, mod: Record<string, unknown> & { default: { fetch(req: Request, env: unknown, ctx: unknown): Promise<Response> } };
  let objects = new Map<string, Promise<{ fetch(req: Request): Promise<Response> }>>();
  const storage = (key: string, sql: boolean) => {
    const s: { kv: Map<string, unknown>; db?: DatabaseSync } = kept.get(key) ?? { kv: new Map() };
    if (sql && !s.db) s.db = new DatabaseSync(":memory:");
    kept.set(key, s);
    const db = s.db;
    return {
      get: (k: string) => Promise.resolve(structuredClone(s.kv.get(k))),
      put: (k: string, v: unknown) => Promise.resolve(void s.kv.set(k, structuredClone(v))),
      delete: (k: string | string[]) => Promise.resolve([k].flat().map((x) => s.kv.delete(x)).some(Boolean)),
      // (as Cloudflare's SQL is used: one statement a call; a blob is bound and read as an ArrayBuffer)
      sql: db && {
        exec(query: string, ...bindings: unknown[]) {
          const st = db.prepare(query), args = bindings.map((b) => b instanceof ArrayBuffer ? new Uint8Array(b) : b) as (string | number | null | Uint8Array)[];
          const rows = /^\s*SELECT/i.test(query) ? st.all(...args) : (st.run(...args), []);
          return { toArray: () => rows.map((r: unknown) => Object.fromEntries(Object.entries(r as Record<string, unknown>).map(([k, v]) => [k, v instanceof Uint8Array ? v.slice().buffer : v]))) };
        },
      },
      transactionSync<T>(f: () => T): T {
        db!.exec("BEGIN");
        try {
          const r = f();
          db!.exec("COMMIT");
          return r;
        } catch (e) {
          db!.exec("ROLLBACK");
          throw e;
        }
      },
    };
  };
  const env: Record<string, unknown> = { RESERVED: "", TRIAL: "" };
  const namespace = (cls: string) => ({
    idFromName: (name: string) => name,
    get: (id: string) => ({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const key = `${cls}:${id}`;
        if (!objects.has(key)) {
          objects.set(key, (async () => {
            let blocked: Promise<unknown> = Promise.resolve();
            const state = { storage: storage(key, cls === "Releases" || cls === "NameRecord"), blockConcurrencyWhile: (f: () => Promise<unknown>) => (blocked = f()) };
            const o = new (mod[cls] as new (s: unknown, e: unknown) => { fetch(req: Request): Promise<Response> })(state, env);
            await blocked;
            return o;
          })());
        }
        return (await objects.get(key)!).fetch(new Request(input, init));
      },
    }),
  });
  for (const [binding, cls] of [["NAMES", "NameRecord"], ["SOURCES", "SourceLimit"], ["RELEASES", "Releases"], ["BOXES", "BoxRelay"], ["TRIALS", "TrialModel"]]) env[binding] = namespace(cls);
  const own = (path: string) => new URL(path, repo).href;
  const ask = async (path: string, init?: RequestInit) => {
    const r = await mod.default.fetch(new Request(`https://io.example/relay${path}`, init), env, ctx);
    await Promise.all(pending.splice(0));
    return r;
  };
  return {
    name: "the Cloudflare Worker",
    home: "https://io.example/",
    origin: "https://io.example/relay",
    async deploy(r, retired = [], agree = true) {
      await Promise.allSettled(pending.splice(0));
      const at = `${dir}/deploy-${++n}`;
      await Deno.mkdir(at);
      await Deno.writeTextFile(`${at}/install.sh`, r.install);
      await Deno.writeFile(`${at}/io.tgz`, r.pkg);
      await Deno.writeTextFile(`${at}/retired.json`, JSON.stringify(retired));
      const file = (f: string) => new URL(`file://${at}/${f}`).href;
      await Deno.writeTextFile(
        `${at}/bundle.ts`,
        'export const install = Deno.readTextFileSync(new URL("./install.sh", import.meta.url));\n' +
          'export const pkg = Deno.readFileSync(new URL("./io.tgz", import.meta.url)).slice().buffer;\n' +
          'export const retired = JSON.parse(Deno.readTextFileSync(new URL("./retired.json", import.meta.url)));\n',
      );
      let src = await Deno.readTextFile(new URL("deploy/relay-cf/worker.ts", repo));
      const swap = (from: string, to: string) => {
        assertEquals(src.split(from).length, 2, `worker.ts says this once: ${from}`);
        src = src.replace(from, to);
      };
      swap('import { DurableObject } from "cloudflare:workers";', `import { DurableObject } from "${own("test/fixtures/cloudflare.ts")}";`);
      swap('import install from "./install.sh";', `import { install } from "${file("bundle.ts")}";`);
      swap('import pkg from "./io.tgz";', `import { pkg } from "${file("bundle.ts")}";`);
      swap('import retired from "./retired.json";', `import { retired } from "${file("bundle.ts")}";`);
      src = src.replaceAll('from "../../src/', `from "${own("src/")}`);
      await Deno.writeTextFile(`${at}/worker.ts`, src);
      mod = await import(file("worker.ts"));
      objects = new Map();
      if (agree) assertEquals((await ask(`/install/${r.installer}.sh`)).status, 200, "the deploy's own installer, by its hash, as deploy/agree.sh asks for it");
    },
    ask,
    sql: () => kept.get("Releases:releases")?.db,
    async done() {
      await Promise.allSettled(pending.splice(0));
      for (const s of kept.values()) s.db?.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

const both = [["the Deno relay", deno], ["the Cloudflare Worker", worker]] as const;

const json = (v: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(v) });

/** A name claimed at the relay's names service, its setup under way: the package is given to a request that says so. */
async function claimed(r: Relayed, name = "mara") {
  const device = await generate(), note = { name, relay: r.origin, device: device.pub, deviceName: "Laptop", until: Date.now() + CLAIM_HOURS * 3600_000 };
  const claim = await claimOf(note);
  const res = await r.ask(`/names/${name}/claim`, json(claim));
  assertEquals(res.status, 200, await res.text());
  /** The request an installer that sets the name up makes for the package (nothing in it is signed). */
  return { device, note, claim, setup: json({ name, setup: true }) };
}
const got = async (res: Response) => ({ status: res.status, bytes: new Uint8Array(await res.arrayBuffer()), type: res.headers.get("content-type") });
const said = async (res: Response) => [res.status, await res.text()];

for (const [under, make] of both) {
  Deno.test(`releases (${under}): every installer and package a deploy carried comes back by its hash, byte for byte, after the deploys that followed it; the latest stays at /install.sh and /io.tgz`, opts, async () => {
    const r = await make();
    try {
      const one = await release("one", Math.round(2.5 * PIECE)), two = await release("two", PIECE + 7);
      await r.deploy(one);
      const mara = await claimed(r);
      for (const [path, want] of [["/install.sh", one.install], [`/install/${one.installer}.sh`, one.install]] as const) {
        const g = await got(await r.ask(path));
        assertEquals([g.status, text.decode(g.bytes), g.type], [200, want, "text/plain; charset=utf-8"], path);
      }
      for (const path of ["/io.tgz", `/io/${one.package}.tgz`]) {
        const g = await got(await r.ask(path, mara.setup));
        assertEquals([g.status, g.type, await sha256(g.bytes)], [200, "application/gzip", one.package], path);
      }
      // the next deploy: the latest is its own, and what the one before carried is there still, by its hash
      await r.deploy(two);
      assertEquals(text.decode((await got(await r.ask("/install.sh"))).bytes), two.install, "the latest installer is the new deploy's");
      assertEquals(await sha256((await got(await r.ask("/io.tgz", mara.setup))).bytes), two.package, "and so is the latest package");
      for (const x of [one, two]) {
        const i = await got(await r.ask(`/install/${x.installer}.sh`)), p = await got(await r.ask(`/io/${x.package}.tgz`, mara.setup));
        assertEquals([i.status, text.decode(i.bytes), p.status, p.bytes.length, await sha256(p.bytes)], [200, x.install, 200, x.pkg.length, x.package], x.install.split("\n")[1]);
      }
      // (the Worker's object keeps each package in pieces of at most 1 MiB, in its order)
      if (r.sql) {
        const pieces = r.sql()!.prepare("SELECT sha, n, length(bytes) AS size FROM piece ORDER BY sha, n").all() as { sha: string; n: number; size: number }[];
        const of = (sha: string) => pieces.filter((x) => x.sha === sha).map((x) => [x.n, x.size]);
        assertEquals(of(one.package), [[0, PIECE], [1, PIECE], [2, one.pkg.length - 2 * PIECE]]);
        assertEquals(of(two.package), [[0, PIECE], [1, 7]]);
      }
    } finally {
      await r.done();
    }
  });

  Deno.test(`releases (${under}): a retired hash is said to be so, with its reason and what to do (410); one the service does not have, the same advice (404); nothing else of the request is said back`, opts, async () => {
    const r = await make();
    try {
      const one = await release("one", 3000), two = await release("two", 2000), unknown = await sha256("an installer this service never had");
      // (an installer of a release after it that carries its package: a fix to the installer alone)
      const twoAgain = { ...two, install: two.install.replace("the installer of two", "the installer of two, again") };
      twoAgain.installer = await sha256(twoAgain.install);
      await r.deploy(one);
      await r.deploy(two);
      await r.deploy(twoAgain, [retire(one.installer, "it set up a workspace whose disk others on the computer could read")]);
      const mara = await claimed(r);
      const was = await r.ask(`/install/${one.installer}.sh`), body = await was.text();
      assertEquals([was.status, body], [410, notGiven("installer", "it set up a workspace whose disk others on the computer could read", r.home)]);
      assert(body.includes(`${r.home}extension/`) && body.includes("make a new setup note") && body.includes(`${r.home}recover/`), body);
      assert(!body.includes(one.installer) && !body.includes("mara"), "nothing of the request is said back");
      assertEquals(was.headers.get("cache-control"), "no-store");
      // its package, carried by no installer the service still gives, is retired with it; the latest, carried by
      // two installers of which one is given, stays given
      assertEquals(await said(await r.ask(`/io/${one.package}.tgz`, mara.setup)), [410, notGiven("package", "it set up a workspace whose disk others on the computer could read", r.home)]);
      assertEquals((await r.ask(`/install/${two.installer}.sh`)).status, 200);
      await r.deploy(twoAgain, [retire(two.installer, "an installer with a fault")]);
      assertEquals((await r.ask(`/install/${two.installer}.sh`)).status, 410);
      assertEquals([(await r.ask(`/install/${twoAgain.installer}.sh`)).status, (await got(await r.ask(`/io/${two.package}.tgz`, mara.setup))).status], [200, 200], "a package an installer still given carries stays given");
      // a package retired retires the installers that carry it (a line would stop at it), with its reason
      await r.deploy(twoAgain, sorted([retire(one.package, "a package that could not start on Linux 6.18"), retire(unknown, "a hash it never had")]));
      assertEquals(await said(await r.ask(`/install/${one.installer}.sh`)), [410, notGiven("installer", "a package that could not start on Linux 6.18", r.home)]);
      assertEquals(await said(await r.ask(`/io/${one.package}.tgz`, mara.setup)), [410, notGiven("package", "a package that could not start on Linux 6.18", r.home)]);
      // what the service never had, or no longer has: the same advice; retired, it is said to be (whether or not it is kept)
      const none = await sha256("nothing of anyone's");
      assertEquals(await said(await r.ask(`/install/${none}.sh`)), [404, notGiven("installer", undefined, r.home)]);
      assertEquals(await said(await r.ask(`/io/${none}.tgz`, mara.setup)), [404, notGiven("package", undefined, r.home)]);
      assertEquals((await r.ask(`/install/${unknown}.sh`)).status, 410);
      // and the latest routes are as they were
      assertEquals([text.decode((await got(await r.ask("/install.sh"))).bytes), await sha256((await got(await r.ask("/io.tgz", mara.setup))).bytes)], [twoAgain.install, two.package]);
    } finally {
      await r.done();
    }
  });

  Deno.test(`releases (${under}): a package by its hash goes to whom /io.tgz goes, and is refused as it is there: no setup under way, a name that is free, a signature not its computer's; and only then is anything said of the hash`, opts, async () => {
    const r = await make();
    try {
      const one = await release("one", 4000);
      await r.deploy(one, [retire(await sha256("a retired package"), "retired")]);
      const mara = await claimed(r);
      const both = async (init?: RequestInit, query = "") => [(await r.ask(`/io.tgz${query}`, init)).status, (await r.ask(`/io/${one.package}.tgz${query}`, init)).status];
      assertEquals(await both(mara.setup), [200, 200]);
      assertEquals(await both(undefined, "?name=mara&setup=1"), [200, 200]);
      assertEquals(await both(), [403, 403]);
      assertEquals(await both(undefined, "?name=mara"), [403, 403]);
      assertEquals(await both(json({ name: "zoe", setup: true })), [403, 403], "a name that is free has no setup under way");
      assertEquals(await both(json({ name: "mara", at: Date.now(), sig: "A".repeat(6980) })), [403, 403], "a name that is claimed has no computer yet to sign");
      const no = await r.ask(`/io/${one.package}.tgz?name=mara`);
      assertEquals(await no.text(), NOT_GIVEN);
      // (refused before the hash is looked at: a retired one, or one the service does not have, says nothing more)
      for (const sha of [await sha256("a retired package"), await sha256("nothing")]) assertEquals((await r.ask(`/io/${sha}.tgz?name=mara`)).status, 403);
    } finally {
      await r.done();
    }
  });

  Deno.test(`names (${under}): a claim's answers are kept in the name's own places, listed in its head and served by digest, two sent at once both whole; once the device binds the name none is served or taken`, opts, async () => {
    const r = await make();
    try {
      await r.deploy(await release("one", 100));
      const mara = await claimed(r), knock = b64(await knockOf(mara.note));
      const answer = (sealed: string, by = knock) => r.ask("/names/mara/offer", json({ claimDigest: mara.claim.claimDigest, knock: by, sealed }));
      assertEquals((await answer(b64(random(500)), b64(random(32)))).status, 403);
      const letters = [b64(random(3000)), b64(random(3001))];
      const left = await Promise.all(letters.map((x) => answer(x).then((res) => res.json())));
      const digests = left.map((x) => x.digest as string);
      assertEquals([...(await (await r.ask("/names/mara")).json()).offers].sort(), [...digests].sort());
      for (let i = 0; i < 2; i++) assertEquals(await (await r.ask(`/names/mara/offer/${digests[i]}`)).json(), { sealed: letters[i] });
      assertEquals((await r.ask(`/names/mara/offer/${mara.claim.claimDigest}`)).status, 404);
      const box = await newBox(), recovery = await newRecovery(r.origin, "mara");
      const bind = await signBind(mara.device.party, { origin: r.origin, name: "mara", n: 1, claimDigest: mara.claim.claimDigest, box: box.pub, relay: r.origin, recovery: recovery.pub });
      assertEquals((await r.ask("/names/mara/bind", json(bind))).status, 200);
      assertEquals([(await r.ask(`/names/mara/offer/${digests[0]}`)).status, (await answer(b64(random(500)))).status], [404, 404]);
      // (the setup that made the name may still ask for the package, to repair: relay_test says until when)
      assertEquals([(await r.ask("/io.tgz", mara.setup)).status, (await r.ask("/io.tgz?name=mara&recover=1")).status], [200, 200]);
    } finally {
      await r.done();
    }
  });

  Deno.test(`releases (${under}): a hash spelled otherwise is no address`, opts, async () => {
    const r = await make();
    try {
      const one = await release("one", 100);
      await r.deploy(one);
      const h = one.installer;
      for (const path of [`/install/${h.slice(1)}.sh`, `/install/${h}0.sh`, `/install/${h.toUpperCase()}.sh`, `/install/${h}.tgz`, `/io/${one.package}.sh?name=mara`, `/install/${h}`, `/install/${h}.sh/more`, `/install/${h}.sh.sig`, `/io/${one.package}.tgz?name=Mara`, "/install/", "/io/"]) {
        assertEquals(await said(await r.ask(path)), [404, "not found"], path);
      }
    } finally {
      await r.done();
    }
  });
}

Deno.test("releases (the Cloudflare Worker): its object keeps the release the Worker was built with the first time it runs, whatever was asked, and nothing a request says; a list of retired hashes it cannot read is said where a hash is asked for", opts, async () => {
  const r = await worker();
  try {
    const one = await release("one", 5000);
    await r.deploy(one, [], false);
    assertEquals(r.sql!(), undefined, "nothing is kept before the Worker first runs");
    // (a request for anything at all: the first this code runs here wakes the object, which keeps its own)
    assertEquals((await r.ask("/names/zoe")).status, 200);
    const rows = () => r.sql!()!.prepare("SELECT sha, carries FROM installer ORDER BY sha").all();
    assertEquals(rows(), [{ sha: one.installer, carries: one.package }]);
    // the object's own address is no address of the relay's, and what is sent to it is kept nowhere
    assertEquals((await r.ask("/releases/keep", { method: "POST", body: "#!/bin/sh\nIO_SHA256=" + "0".repeat(64) })).status, 404);
    assertEquals((r.sql!()!.prepare("SELECT count(*) AS n FROM package").get() as { n: number }).n, 1);
    // a Worker built with a list it cannot read answers what is asked by hash with why, and the rest as before
    await r.deploy(one, [{ sha256: "x", why: "", at: "" } as Retired], false);
    const no = await r.ask(`/install/${one.installer}.sh`);
    assert(no.status === 503 && (await no.text()).includes("cannot say which of Io's releases it gives"), `${no.status}`);
    assertEquals([(await r.ask("/install.sh")).status, (await r.ask("/names/zoe")).status], [200, 200]);
  } finally {
    await r.done();
  }
});

Deno.test("releases (the Deno relay): its folder holds each file under its hash, written once, its own added at its start; a file that is not what its name says is passed over, and said", opts, async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-folder-" });
  try {
    const one = await release("one", 3000), two = await release("two", 2000), at = `${dir}/releases`;
    const first = await releaseFolder(at, one);
    assertEquals([first.installer, first.pkg, first.said], [one.installer, one.package, []]);
    for (const f of [`install/${one.installer}.sh`, `io/${one.package}.tgz`]) assertEquals((await Deno.stat(`${at}/${f}`)).mode! & 0o777, 0o600, f);
    // a file put there by hand under a name that is not its hash, and one that is no installer's name at all
    await Deno.writeTextFile(`${at}/install/${await sha256("something else")}.sh`, "IO_SHA256=" + one.package + "\n");
    await Deno.writeTextFile(`${at}/install/notes.txt`, "a note\n");
    const second = await releaseFolder(at, two);
    assertEquals(second.said.sort(), [`install/${await sha256("something else")}.sh is not what its name says: passed over`, "install/notes.txt is no installer's file (<sha256>.sh): passed over"]);
    assertEquals([await second.kept.installer(one.installer), await second.kept.installer(two.installer), await second.kept.installer(await sha256("something else"))], [one.install, two.install, undefined]);
    assertEquals(await second.kept.carriers(one.package), [one.installer]);
    // a package changed on the disk after the start is not given under the hash it no longer has
    await Deno.writeFile(`${at}/io/${one.package}.tgz`, new Uint8Array([1, 2, 3]));
    assertEquals(await second.kept.package(one.package), undefined);
    // (its own is given from its memory; one of its own that is not what its name says is made anew at its start)
    await Deno.writeFile(`${at}/io/${two.package}.tgz`, new Uint8Array([4]));
    assertEquals((await second.kept.package(two.package))?.length, two.pkg.length);
    const third = await releaseFolder(at, two);
    assertEquals([third.said.sort(), await sha256(await Deno.readFile(`${at}/io/${two.package}.tgz`))], [[`io/${two.package}.tgz was not what its name says: made anew`, ...second.said].sort(), two.package]);
    // and an installer that does not carry the package beside it is no release
    let refused = "";
    await releaseFolder(at, { install: one.install, pkg: two.pkg }).catch((e) => refused = e.message);
    assert(refused.includes("does not carry the package beside it"), refused);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A port of this run's own (48400 to 48499), on this computer's loopback. */
function serveHere(handler: (req: Request) => Response | Promise<Response>): { url: string; server: Deno.HttpServer } {
  for (let port = 48400; port < 48500; port++) {
    try {
      const server = Deno.serve({ hostname: "127.0.0.1", port, onListen() {} }, handler);
      return { url: `http://127.0.0.1:${port}`, server };
    } catch (e) {
      if (!(e instanceof Deno.errors.AddrInUse)) throw e;
    }
  }
  throw new Error("no port free from 48400 to 48499");
}

/**
 * The Worker under workerd, where this computer has wrangler (IO_WRANGLER names it, and IO_NODE the node it runs on
 * where that is not on the PATH): built by wrangler as a deploy builds it, from a folder of this test's own (the
 * Worker's file with its imports of Io's source made absolute, its wrangler.toml, and a release), and started three
 * times over the same storage, as three deploys: one release; the next, with the first one retired; and the next
 * again, with that entry taken out. Each started on a port of this run's own, and ended by its process's number.
 */
const WRANGLER = Deno.env.get("IO_WRANGLER");
Deno.test({
  name: "releases (the Cloudflare Worker under workerd): by its hash across deploys, byte for byte, the package in pieces in the object's own SQLite; retired, unknown and spelled otherwise as the stand-ins say; and a retirement undone by taking the entry out and deploying",
  ignore: !WRANGLER,
  ...opts,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-workerd-" }), log = `${dir}/wrangler.log`;
    const src = (await Deno.readTextFile(new URL("deploy/relay-cf/worker.ts", repo))).replaceAll('from "../../src/', `from "${new URL("src/", repo).pathname}`);
    await Deno.writeTextFile(`${dir}/worker.ts`, src);
    // (the packages Io's source names are in Deno's cache, where wrangler's bundler does not look: it is told where each
    // is, by the list the deploy itself gives it, deploy/relay-cf/deploy.sh's, so that the two cannot part)
    const info = JSON.parse(new TextDecoder().decode((await new Deno.Command(Deno.execPath(), { args: ["info", "--json"], stdout: "piped", stderr: "null" }).output()).stdout)) as { npmCache: string };
    const listed = (await Deno.readTextFile(new URL("deploy/relay-cf/deploy.sh", repo))).match(/\n\[alias\]\n((?:"[^"\n]+" = "\$npm_dir\/[^"\n]+"\n)+)EOF\n/)?.[1];
    assert(listed, "deploy.sh no longer lists the packages for wrangler as this test reads them");
    const alias = listed.replaceAll("$npm_dir", `${info.npmCache}/registry.npmjs.org`);
    await Deno.writeTextFile(`${dir}/wrangler.toml`, `name = "io-relay-test"\n${await Deno.readTextFile(new URL("deploy/relay-cf/wrangler.toml", repo))}\n[vars]\nRESERVED = ""\nTRIAL = ""\n\n[alias]\n${alias}`);
    await Deno.mkdir(`${dir}/home`);
    let child: Deno.ChildProcess | undefined, url = "";
    const stop = async () => {
      if (!child) return;
      try {
        Deno.kill(-child.pid, "SIGTERM");
      } catch { /* gone */ }
      await child.status;
      child = undefined;
    };
    const deploy = async (r: Release, retired: Retired[]) => {
      await stop();
      await Deno.writeTextFile(`${dir}/install.sh`, r.install);
      await Deno.writeFile(`${dir}/io.tgz`, r.pkg);
      await Deno.writeTextFile(`${dir}/retired.json`, JSON.stringify(retired));
      const here = serveHere(() => new Response()), port = Number(new URL(here.url).port);
      await here.server.shutdown();
      url = `http://127.0.0.1:${port}/relay`;
      const out = await Deno.open(log, { append: true, create: true });
      // (in a session of its own, so that it and the runtime it starts are ended together, by its number)
      child = new Deno.Command("setsid", {
        args: [Deno.env.get("IO_NODE") ?? "node", WRANGLER!, "dev", "--config", `${dir}/wrangler.toml`, "--local", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", `${dir}/state`, "--show-interactive-dev-session=false", "--log-level", "warn"],
        cwd: dir,
        env: { HOME: `${dir}/home`, XDG_CONFIG_HOME: `${dir}/home/.config`, WRANGLER_SEND_METRICS: "false", PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
        clearEnv: true,
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      // (what it says of a build that failed is on its second output: both are kept, for the error below)
      const err = await Deno.open(log, { append: true, create: true });
      void child.stdout.pipeTo(out.writable).catch(() => {});
      void child.stderr.pipeTo(err.writable).catch(() => {});
      // (a Worker that did not build takes a request and never answers it: each try is given up after a few seconds)
      for (let i = 0; i < 60; i++) {
        const said = await fetch(`${url}/install.sh`, { signal: AbortSignal.timeout(3000) }).then((res) => res.text(), () => "");
        if (said === r.install) return;
        await new Promise((ok) => setTimeout(ok, 500));
      }
      await stop();
      throw new Error(`workerd did not serve the release: ${await Deno.readTextFile(log).catch(() => "")}`);
    };
    const ask = (path: string, init?: RequestInit) => fetch(`${url}${path}`, init);
    try {
      const one = await release("one", Math.round(2.5 * PIECE)), two = await release("two", 3000);
      await deploy(one, []);
      const home = `https://${new URL(url).host}/`;
      // (the names service's origin is the address the Worker is asked at: here plain http)
      const r: Relayed = { name: "workerd", home, origin: url, deploy: async () => {}, ask, done: async () => {} };
      // (the first request woke the object of releases, which kept the release it was built with)
      assertEquals(text.decode((await got(await ask(`/install/${one.installer}.sh`))).bytes), one.install);
      const mara = await claimed(r);
      // a computer's answer to the claim: kept in the name's own object, and served by its digest as it came
      const letter = b64(random(3000));
      const left = await (await ask("/names/mara/offer", json({ claimDigest: mara.claim.claimDigest, knock: b64(await knockOf(mara.note)), sealed: letter }))).json();
      assertEquals(await (await ask(`/names/mara/offer/${left.digest}`)).json(), { sealed: letter });
      assertEquals((await ask("/names/mara/offer", json({ claimDigest: mara.claim.claimDigest, knock: b64(random(32)), sealed: letter }))).status, 403);
      let p = await got(await ask(`/io/${one.package}.tgz`, mara.setup));
      assertEquals([p.status, p.bytes.length, await sha256(p.bytes)], [200, one.pkg.length, one.package]);
      assertEquals([(await ask(`/io/${one.package}.tgz?name=mara`)).status, (await ask(`/io/${one.package}.tgz?name=zoe&setup=1`)).status], [403, 403]);
      // the next deploy, with the first installer retired: the latest is the new one, the first says why
      await deploy(two, [retire(one.installer, "a test of a retired installer")]);
      assertEquals(await said(await ask(`/install/${one.installer}.sh`)), [410, notGiven("installer", "a test of a retired installer", home)]);
      // (the answer is in the object's storage: the next deploy serves it still)
      assertEquals(await (await ask(`/names/mara/offer/${left.digest}`)).json(), { sealed: letter });
      assertEquals(await said(await ask(`/io/${one.package}.tgz`, mara.setup)), [410, notGiven("package", "a test of a retired installer", home)]);
      p = await got(await ask(`/io/${two.package}.tgz`, mara.setup));
      assertEquals([p.status, await sha256(p.bytes), text.decode((await got(await ask(`/install/${two.installer}.sh`))).bytes)], [200, two.package, two.install]);
      assertEquals(await said(await ask(`/install/${await sha256("never")}.sh`)), [404, notGiven("installer", undefined, home)]);
      assertEquals(await said(await ask(`/install/${one.installer.toUpperCase()}.sh`)), [404, "not found"]);
      // undone: the entry taken out, and deployed again; what the first deploy carried was kept all along
      await deploy(two, []);
      assertEquals(text.decode((await got(await ask(`/install/${one.installer}.sh`))).bytes), one.install);
      p = await got(await ask(`/io/${one.package}.tgz`, mara.setup));
      assertEquals([p.status, await sha256(p.bytes)], [200, one.package]);
      // and in the object's own SQLite, as workerd keeps it on the disk: each package in pieces of at most 1 MiB
      await stop();
      const files: string[] = [];
      const walk = async (d: string) => {
        for await (const e of Deno.readDir(d)) e.isDirectory ? await walk(`${d}/${e.name}`) : e.name.endsWith(".sqlite") && files.push(`${d}/${e.name}`);
      };
      await walk(`${dir}/state`);
      const pieces = files.flatMap((f) => {
        const db = new DatabaseSync(f, { readOnly: true });
        try {
          const has = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'piece'").all().length;
          return has ? db.prepare("SELECT sha, n, length(bytes) AS size FROM piece ORDER BY sha, n").all() as { sha: string; n: number; size: number }[] : [];
        } finally {
          db.close();
        }
      });
      assertEquals(pieces.filter((x) => x.sha === one.package).map((x) => x.size), [PIECE, PIECE, one.pkg.length - 2 * PIECE]);
      assertEquals(pieces.filter((x) => x.sha === two.package).map((x) => x.size), [two.pkg.length]);
    } finally {
      await stop();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
