// The secrets the door keeps (SPEC §6.8): what a device that is in sealed for a secret that was asked for is kept,
// once, for a key the door made for that one request and holds in memory only; what is kept is said by the door
// itself, without a value; and a value goes to nothing but a command in the sandbox that was given it by name (or to
// the gateway, for one that is bound to a host).
import { Authority } from "../src/exec/authority.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { generate, type Identity } from "../src/core/keys.ts";
import { type Body, spell } from "../src/core/log.ts";
import { checkSealKey, readList, seal, type SealKey } from "../src/core/seal.ts";
import { doorClient, serveDoor } from "../src/door/socket.ts";
import { clock } from "../src/exec/door.ts";
import { DoorAway } from "../src/exec/link.ts";
import { commandOf, FileSecrets, Keeper, maskedOutput, masks, runWith, SECRETS } from "../src/exec/secrets.ts";
import { doorKey, doorWorld } from "./doorworld.ts";
import { lead } from "./world.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };

async function world(...others: Identity[]) {
  const w = await doorWorld(undefined, others), path = `${w.dir}/door/secrets.json`;
  const open = () => Keeper.open({ key: w.box.root, boxId: w.box.id, store: new FileSecrets(path), reading: () => w.door.reading(), authority: w.door.authority });
  const keeper = await open();
  /** An agent of the box asks for a secret; gives back the hash a seal is for. */
  const want = async (name: string, more: Record<string, unknown> = {}) => (await w.put("chat", lead, spell({ type: "secret", name, purpose: "to do the thing", ...more } as Body))).hash;
  /** What a device does: it is given the door's key for that request, and seals for it. */
  /** The key a device is given for a request that waits for its secret. */
  const key = async (request: string, k = keeper, by = w.laptop) => await k.sealKey(by.id, request) as SealKey;
  const context = (by = w.laptop) => ({ root: w.box.root.pub, doorKeyD: doorKey(by), purpose: "secret" as const });
  const sealed = async (request: string, value: string, by: Identity = w.laptop, k = keeper) => await seal(by, await key(request, k, by), value, context(by));
  const names = async (k = keeper) => {
    const l = await k.list("n-1");
    return (await readList(w.box.root.pub, w.box.id, "n-1", l.ok))!.secrets;
  };
  return { ...w, path, open, keeper, want, key, sealed, names, context };
}

/** A command "in the sandbox", for a test: on this computer, with exactly the environment it is given. Every command line it was started with is kept, to look at. */
const lines: string[][] = [];
const local = (argv: string[], env: Record<string, string>) => {
  lines.push(argv);
  return new Deno.Command(argv[0], { args: argv.slice(1), env: { PATH: "/usr/bin:/bin", ...env }, clearEnv: true, stdin: "null", stdout: "piped", stderr: "piped" }).spawn();
};

Deno.test({
  name: "secrets: the door keeps what a device that is in sealed for a secret that was asked for, once, and says what it keeps: never a value",
  ...opts,
  fn: async () => {
    const w = await world();
    const git = await w.want("GITHUB_TOKEN", { host: "github.com", prefix: "/acme/", auth: "basic", user: "x-access-token" }), code = await w.want("LOGIN_CODE");
    assertEquals(await w.names(), []);
    // the key a secret is sealed for is the door's, for that request, vouched for by the computer's own key; asked
    // for again while it is held, it is the same one
    const k = await w.key(git);
    assert(await checkSealKey(w.laptop, git, k, w.context()) && !await checkSealKey(w.laptop, code, k, w.context()));
    assertEquals(await w.key(git), k);
    assert((await w.key(code)).offer.challenge !== k.offer.challenge);
    assertEquals(await w.keeper.keep(w.laptop.id, await w.sealed(git, "tok_abc123")), w.laptop.id);
    const codeSeal = await w.sealed(code, "424242");
    assertEquals(await w.keeper.keep(w.laptop.id, codeSeal), w.laptop.id);
    const kept = await w.names();
    assertEquals(kept.map((k) => [k.name, k.request, k.device, k.host, k.prefix, k.auth, k.user]), [
      ["GITHUB_TOKEN", git, w.laptop.id, "github.com", "/acme/", "basic", "x-access-token"],
      ["LOGIN_CODE", code, w.laptop.id, undefined, undefined, undefined, undefined],
    ]);
    assert(!JSON.stringify(await w.keeper.list("")).includes("tok_abc123") && !JSON.stringify(await w.keeper.list("")).includes("424242"));
    // one file of the person's alone, in the door's folder; and still there for the next door
    assertEquals((await Deno.stat(w.path)).mode! & 0o777, 0o600);
    assertEquals((await w.names(await w.open())).map((k) => k.name), ["GITHUB_TOKEN", "LOGIN_CODE"]);
    // asked again for a request it has taken: the same answer, and nothing changes (whatever comes with it)
    assertEquals(await w.keeper.keep(w.laptop.id, codeSeal), w.laptop.id);
    assertEquals(w.keeper.env(["LOGIN_CODE"]), { LOGIN_CODE: "424242" });
    // (and no key is made for it again: asked for one, the door says that it keeps a secret for it, sealed by that device)
    assertEquals(await w.keeper.sealKey(w.laptop.id, code), { kept: w.laptop.id });
    // a secret asked for again under the same name takes the old one's place
    const again = await w.want("LOGIN_CODE");
    await w.keeper.keep(w.laptop.id, await w.sealed(again, "777777"));
    assertEquals([w.keeper.env(["LOGIN_CODE"]), (await w.names()).map((k) => k.request)], [{ LOGIN_CODE: "777777" }, [git, again]]);
    // what is bound is the gateway's to add, and is put into no environment; what is not bound the gateway never hears of
    // (with the word of its address, which the door's list says and the gateway requires: 16 bytes at random)
    const [bound] = w.keeper.bound();
    assertEquals(bound, { name: "GITHUB_TOKEN", host: "github.com", prefix: "/acme/", auth: "basic", user: "x-access-token", header: undefined, cap: bound.cap, value: "tok_abc123" });
    assert(/^[A-Za-z0-9_-]{21}[AQgw]$/.test(bound.cap) && (await w.names()).find((k) => k.name === "GITHUB_TOKEN")?.cap === bound.cap);
    await assertRejects(() => Promise.resolve().then(() => w.keeper.env(["GITHUB_TOKEN"])), "bound to github.com");
    await assertRejects(() => Promise.resolve().then(() => w.keeper.env(["NPM_TOKEN"])), "no secret is kept under the name NPM_TOKEN");
    for (const bad of [[], "LOGIN_CODE", ["LOGIN_CODE", "LOGIN_CODE"], [7], Array.from({ length: 17 }, (_, i) => `S${i}`)]) {
      await assertRejects(() => Promise.resolve().then(() => w.keeper.env(bad)));
    }
    w.door.close();
    w.close();
  },
});

Deno.test({
  name: "secrets: nothing is kept on a seal by a device that is not in, for nothing that was asked, for a key the door does not hold (any more), or that holds what its kind does not take",
  ...opts,
  fn: async () => {
    const [stranger, phone] = await Promise.all([generate(), generate()]);
    const w = await world(phone);
    const code = await w.want("LOGIN_CODE"), api = await w.want("API_KEY", { host: "api.example.org", auth: "bearer" }), path = await w.want("PATH");
    const q = (await w.put("chat", lead, spell({ type: "question", questions: [{ text: "?", options: [{ label: "a" }, { label: "b" }] }] }))).hash;
    const no = async (device: unknown, x: unknown, why: string) => (await assertRejects(() => w.keeper.keep(device, x), why), assertEquals(await w.names(), []));
    const good = await w.sealed(code, "424242");
    await no("laptop", good, "not a sealed secret");
    await no(w.laptop.id, { ...good, more: 1 }, "not a sealed secret");
    await no(w.laptop.id, { request: good.request }, "not a sealed secret");
    // a key that is not one of the person's devices: its own seal, or a device's under its name
    await assertRejects(() => w.key(code, w.keeper, stranger), "not in the Door");
    await no(stranger.id, good, "not one of this computer's");
    // a device's seal handed over as another device's
    await w.state(w.laptop, { type: "device.add", key: phone.pub, name: "phone", after: w.roster.after });
    await no(phone.id, good, "Door offer expired");
    // for nothing that was asked: no key is made for a question, or for an entry this chat does not hold; and a seal
    // for a key of one's own making is a seal for no key of the door's
    await assertRejects(() => w.keeper.sealKey(w.laptop.id, q), "no such request for a secret");
    await assertRejects(() => w.keeper.sealKey(w.laptop.id, w.roster.head), "no such request for a secret");
    await assertRejects(() => w.keeper.sealKey(w.laptop.id, "short"), "not a request");
    await no(w.laptop.id, { ...good, request: q }, "no such request for a secret");
    await no(w.laptop.id, { ...good, request: api }, "Door offer expired");
    // a door that was started again holds no key that an earlier one gave: the secret is typed again
    const before = await w.sealed(api, "k-1"), next = await Keeper.open({ key: w.box.root, boxId: w.box.id, store: new FileSecrets(w.path), reading: () => w.door.reading(), authority: await Authority.open(`${w.dir}/door/intents.json`, w.box.root, w.door.bootId, []) });
    await assertRejects(() => next.keep(w.laptop.id, before), "Door offer expired");
    // what goes into a header is one line; what goes into an environment has a name the environment does not use itself
    await no(w.laptop.id, await w.sealed(api, "two\nlines"), "one line");
    await no(w.laptop.id, await w.sealed(path, "/evil/bin"), "cannot be called PATH");
    // a device that was removed has no say any more, whatever it sealed before
    const old = await w.sealed(api, "k-2", phone);
    await w.state(w.laptop, { type: "device.remove", id: phone.id });
    await no(phone.id, old, "not one of this computer's");
    w.door.close();
    w.close();
  },
});

Deno.test({
  name: "secrets: letting go is the door's to do and to say; a sealed secret is good once, also after what it brought is gone; the door keeps only so many",
  ...opts,
  fn: async () => {
    const w = await world();
    const code = await w.want("LOGIN_CODE"), first = await w.sealed(code, "424242");
    await w.keeper.keep(w.laptop.id, first);
    let told = 0;
    w.keeper.watch(() => told++);
    const none = await w.keeper.list("n-2", "NPM_TOKEN");
    assertEquals([none.forgot, (await readList(w.box.root.pub, w.box.id, "n-2", none.ok))?.secrets.length], [undefined, 1]);
    const gone = await w.keeper.list("n-3", "LOGIN_CODE");
    assertEquals([gone.forgot, (await readList(w.box.root.pub, w.box.id, "n-3", gone.ok))?.secrets], [true, []]);
    assert(!(await Deno.readTextFile(w.path)).includes("424242"), "what was let go of is in the file no more");
    await assertRejects(() => w.keeper.list("has spaces"), "not a question");
    await assertRejects(() => w.keeper.list("", "login code"), "not a secret's name");
    // the same sealed bytes again (a daemon that kept them back): taken once, and no key is made for that request again
    await assertRejects(() => w.keeper.keep(w.laptop.id, first), "saved for that request before");
    await assertRejects(() => w.keeper.sealKey(w.laptop.id, code), "saved for that request before");
    assertEquals(await w.names(await w.open()), []);
    await assertRejects(async () => (await w.open()).keep(w.laptop.id, first), "saved for that request before"); // (the next door knows it too)
    assertEquals(told, 0, "what is not bound is nothing the gateway is told of");
    // what is bound, coming and going, is said to whoever tells the gateway
    const api = await w.want("API_KEY", { host: "api.example.org", auth: "header", header: "X-Api-Key" });
    await w.keeper.keep(w.laptop.id, await w.sealed(api, "k-1"));
    await w.keeper.list("", "API_KEY");
    assertEquals([told, w.keeper.bound()], [2, []]);
    // so many, and no more
    const most = SECRETS.most;
    SECRETS.most = 2;
    try {
      for (const name of ["A", "B"]) await w.keeper.keep(w.laptop.id, await w.sealed(await w.want(name), "v"));
      await assertRejects(async () => w.keeper.keep(w.laptop.id, await w.sealed(await w.want("C"), "v")), "keeps 2 secrets already");
      await w.keeper.keep(w.laptop.id, await w.sealed(await w.want("B"), "another")); // (in place of one that is kept: no more than before)
      assertEquals((await w.names()).map((k) => k.name), ["A", "B"]);
    } finally {
      SECRETS.most = most;
    }
    // a store that cannot be read is not taken for an empty one, and one that cannot be written keeps nothing
    await Deno.writeTextFile(w.path, "{ not json");
    await assertRejects(() => w.open(), "cannot be read");
    await Deno.writeTextFile(w.path, JSON.stringify({ v: 2, kept: [], taken: [] }));
    await assertRejects(() => w.open(), "cannot be read");
    w.door.close();
    w.close();
  },
});

Deno.test({
  name: "secrets: a command is given them by name and runs with nothing else of the door's; no value is on a command line; what it prints comes back with each value masked, and it ends with its time or its asker",
  ...opts,
  fn: async () => {
    const dir = await Deno.makeTempDir();
    const run = (values: Record<string, string>, command: string, more: { timeout?: number; path?: string; cwd?: string } = {}, gone?: Promise<unknown>) => runWith(local, values, { command, cwd: dir, ...more }, gone);
    const token = "tok_0123456789abcdef";
    lines.length = 0;
    // its exact text is masked, wherever it stands, also on the error stream; turned around, it is not
    const a = await run({ TOKEN: token }, `echo "one $TOKEN two"; echo "$TOKEN$TOKEN" >&2; printf %s "$TOKEN" | rev; echo; pwd`);
    assertEquals(a, { exit: 0, output: `one [TOKEN] two\n[TOKEN][TOKEN]\n${[...token].reverse().join("")}\n${dir}\n` });
    // encoded as base64 it is masked too, also as a part of something longer (the header a program prints), in
    // either alphabet and wherever its bytes fall among those before it
    const basic = await run({ TOKEN: token }, `printf 'Authorization: Basic %s\\n' "$(printf 'x-access-token:%s' "$TOKEN" | base64 -w0)"; for p in "" a ab abc; do printf '%s%s::tail' "$p" "$TOKEN" | base64 -w0; echo; done`);
    assert(!basic.output.includes(btoa(token).slice(0, 12)) && basic.output.split("[TOKEN]").length === 6, basic.output);
    for (const before of ["", "a", "ab", "x-access-token:"]) {
      const encoded = btoa(`${before}${token}:more`), found = masks(token).filter((m) => encoded.includes(m));
      assert(found.some((f) => f.length >= 24), `${before}: ${found}`);
    }
    assertEquals(masks("short"), ["short"], "a short value's base64 is too little to tell from anything");
    assert(masks("ÿþýüûúùø~~~???").some((m) => /[-_]/.test(m)), "the other alphabet too");
    // the longest value first: one that holds another is masked whole
    const b = await run({ SHORT: "abc", LONG: "xxabcxx" }, `echo "$LONG $SHORT"`);
    assertEquals(b.output, "[LONG] [SHORT]\n");
    // its environment is what it was given and where programs are looked for, and nothing of the door's own
    Deno.env.set("IO_TEST_DOORS_OWN", "leaks");
    const c = await run({ TOKEN: token }, "env | sort", { path: "/opt/tools/bin:/usr/bin:/bin" });
    assert(c.output.includes("PATH=/opt/tools/bin:/usr/bin:/bin") && c.output.includes("TOKEN=[TOKEN]") && !c.output.includes("IO_TEST_DOORS_OWN"), c.output);
    // and none of it was ever on a command line, which the whole computer can read
    assert(lines.length >= 4 && lines.every((argv) => !argv.join(" ").includes(token)), JSON.stringify(lines).slice(0, 300));
    // how it ended is said: its status; that its time was up; that there was more than is kept
    assertEquals(await run({ T: "v" }, "echo no; exit 3"), { exit: 3, output: "no\n" });
    const t0 = Date.now(), late = await run({ T: "v" }, "echo begun; sleep 5", { timeout: 1 });
    assertEquals(late, { timeout: true, output: "begun\n" });
    assert(Date.now() - t0 < 4000);
    const much = await run({ T: "vvvv" }, "head -c 200000 /dev/zero | tr '\\0' x; echo vvvv");
    assertEquals([much.exit, much.output.length, much.bytes], [0, SECRETS.output, 200005]);
    // a value that stands across the place where what is kept ends is masked whole before the cut, as it is and encoded
    const edge = await run({ T: "S".repeat(100) }, `head -c ${SECRETS.output - 50} /dev/zero | tr '\\0' x; printf %s "$T"; echo tail`);
    assert(edge.output.endsWith("[T]tail\n") && !edge.output.includes("SSS"), edge.output.slice(-30));
    const long = "L".repeat(12000), b64edge = await run({ T: long }, `head -c ${SECRETS.output - 50} /dev/zero | tr '\\0' x; printf %s "$T" | base64 -w0`);
    assert(!b64edge.output.includes(btoa(long).slice(0, 16)) && b64edge.output.includes("[T]"), b64edge.output.slice(-60));
    // whoever asked hangs up: it is ended
    let hang!: () => void;
    const t1 = Date.now(), left = run({ T: "v" }, "sleep 5", {}, new Promise<void>((r) => hang = r));
    setTimeout(hang, 300);
    await left;
    assert(Date.now() - t1 < 4000);
    // a folder that is not there: said by the shell, and nothing ran
    const lost = await run({ T: "v" }, "echo ran", { cwd: `${dir}/nowhere` });
    assert(lost.exit !== 0 && !lost.output.includes("ran") && lost.output.includes("nowhere"), JSON.stringify(lost));
    // what is asked for has a form, or it is refused before anything runs
    for (const bad of [{}, { command: "" }, { command: "  " }, { command: "a\0b" }, { command: "x".repeat(8193) }, { command: "ls", cwd: "relative" }, { command: "ls", timeout: 0 }, { command: "ls", timeout: 841 }, { command: "ls", timeout: 1.5 }, { command: "ls", path: "" }]) {
      await assertRejects(() => Promise.resolve().then(() => commandOf(bad)));
    }
    assertEquals(commandOf({ command: "ls", cwd: "/work/a", timeout: 840, path: "/bin", more: 1 }), { command: "ls", cwd: "/work/a", timeout: 840, path: "/bin" });
    await Deno.remove(dir, { recursive: true });
  },
});

Deno.test({
  name: "secrets: on the door's socket a request's key is given signed, a sealed secret is kept or refused with the reason, the list is the door's signed word, and a command with secrets is answered when it has ended",
  ...opts,
  fn: async () => {
    const w = await world(), sock = `${w.dir}/s.sock`, stop = new AbortController();
    await new Promise<void>((up) => void serveDoor(w.door, sock, {}, up, stop.signal, { keeper: w.keeper, spawn: local }));
    const door = doorClient(sock), code = await w.want("LOGIN_CODE");
    try {
      const k = await door.sealKey(w.laptop.id, code);
      assert(await checkSealKey(w.laptop, code, k, w.context()));
      await assertRejects(() => door.sealKey(w.laptop.id, w.roster.head), "no such request for a secret");
      await assertRejects(async () => door.keep(w.laptop.id, { ...await seal(w.laptop, k, "424242", w.context()), request: w.roster.head }), "no such request for a secret");
      assertEquals(await door.keep(w.laptop.id, await seal(w.laptop, k, "424242", w.context())), w.laptop.id);
      const list = await door.secrets("n-9");
      assertEquals([(await readList(w.box.root.pub, w.box.id, "n-9", list))?.secrets.map((k) => k.name), list.forgot], [["LOGIN_CODE"], false]);
      await assertRejects(() => door.secrets("has spaces"), "not a question");
      // a command with it, in the "sandbox": answered when it has ended, and not before
      const ran = await door.withSecrets(["LOGIN_CODE"], { command: 'sleep 0.3; echo "code $LOGIN_CODE"', cwd: w.dir });
      assertEquals(ran, { exit: 0, output: "code [LOGIN_CODE]\n" });
      await assertRejects(() => door.withSecrets(["NPM_TOKEN"], { command: "env" }), "no secret is kept under the name NPM_TOKEN");
      await assertRejects(() => door.withSecrets(["LOGIN_CODE"], { command: "" }), "a command of");
      // whoever asked gives up: the command is ended, and its place is free again
      const gone = new AbortController(), t0 = Date.now();
      const left = assertRejects(() => door.withSecrets(["LOGIN_CODE"], { command: "sleep 5", cwd: w.dir }, gone.signal));
      setTimeout(() => gone.abort(), 300);
      assert(await left instanceof DoorAway && Date.now() - t0 < 4000);
      // only so many at once: one more is refused at once, and none of the others is disturbed
      const slow = Array.from({ length: SECRETS.atOnce }, () => door.withSecrets(["LOGIN_CODE"], { command: "sleep 1; echo done", cwd: w.dir }));
      await new Promise((r) => setTimeout(r, 300));
      await assertRejects(() => door.withSecrets(["LOGIN_CODE"], { command: "echo more", cwd: w.dir }), "as many commands");
      assertEquals((await Promise.all(slow)).map((r) => r.output), Array(SECRETS.atOnce).fill("done\n"));
      assertEquals((await door.withSecrets(["LOGIN_CODE"], { command: "echo again", cwd: w.dir })).output, "again\n");
      // let go of, through the socket: the list after says so
      const after = await door.secrets("n-10", "LOGIN_CODE");
      assertEquals([after.forgot, (await readList(w.box.root.pub, w.box.id, "n-10", after))?.secrets], [true, []]);
      await assertRejects(() => door.withSecrets(["LOGIN_CODE"], { command: "env" }), "no secret is kept");
    } finally {
      stop.abort();
      w.door.close();
      w.close();
    }
    // a door that keeps no secrets (it was not given any to keep) says so; one with no sandbox runs no command
    const bare = await doorWorld(), s2 = `${bare.dir}/s.sock`, stop2 = new AbortController();
    await new Promise<void>((up) => void serveDoor(bare.door, s2, {}, up, stop2.signal));
    try {
      await assertRejects(() => doorClient(s2).secrets(""), "keeps no secrets");
      await assertRejects(() => doorClient(s2).sealKey(w.laptop.id, code), "keeps no secrets");
      await assertRejects(() => doorClient(s2).withSecrets(["A"], { command: "env" }), "keeps no secrets");
    } finally {
      stop2.abort();
      bare.door.close();
      bare.close();
    }
  },
});

Deno.test("secrets: what a command printed is masked in the bytes it printed, every place found before any is replaced, and nothing of a value is left at a cut, at a byte-order mark or after its base64", async () => {
  const dir = await Deno.makeTempDir();
  const run = (values: Record<string, string>, command: string) => runWith(local, values, { command, cwd: dir, timeout: 30 });
  try {
    // the capture ends in the middle of a value, after characters of two bytes each: no part of it is shown
    const secret = "S3cr3t-Value-0123456789";
    const cut = await run({ T: secret }, `python3 -c "import sys; sys.stdout.buffer.write('é'.encode()*30000 + b'x'*30100)"; printf %s "$T"; echo tail`);
    assert(cut.bytes === 90128 && !cut.output.includes("S3cr3t") && cut.output.endsWith("x"), JSON.stringify([cut.bytes, cut.output.slice(-30)]));
    // two values that overlap where they stand are one place, under the name of the one that begins first
    assertEquals((await run({ A: "SECRETAAAAAAAAAA", B: "AAAAAAAAAATAIL99" }, "echo SECRETAAAAAAAAAATAIL99")).output, "[A]\n");
    // a replacement is not looked at again: a value that is another's name stays the other's name
    assertEquals((await run({ LONGNAME: "0123456789", X: "LONGNAME" }, 'echo "$LONGNAME"')).output, "[LONGNAME]\n");
    // a value that begins with a byte-order mark, printed first, is masked; and a byte-order mark the command printed is kept
    assertEquals((await run({ T: "\uFEFFbom-secret-123456" }, 'printf %s "$T"')).output, "[T]");
    assertEquals((await run({ T: "unrelated-value" }, "printf '\\357\\273\\277hello'")).output, "\uFEFFhello");
    // its base64 by itself is masked whole, its last characters with it, in both alphabets and padded or not
    const token = "tok_0123456789abcdef";
    const b = await run({ TOKEN: token }, 'printf %s "$TOKEN" | base64 -w0; echo; printf %s "$TOKEN" | base64 -w0 | tr "+/" "-_" | tr -d =; echo');
    assertEquals(b.output, "[TOKEN]\n[TOKEN]\n");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("secrets: for random values in random output, cut at random places, no eight bytes of a value are ever left in what comes back", () => {
  const was = { ...SECRETS };
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = (chars: string, n: number) => Array.from({ length: n }, () => chars[Math.floor(next() * chars.length)]).join("");
  try {
    for (let round = 0; round < 300; round++) {
      SECRETS.output = 200 + Math.floor(next() * 400);
      const values: Record<string, string> = {};
      for (let i = 0, n = 1 + Math.floor(next() * 4); i < n; i++) values[`V${i}`] = pick("ABCDEFGHJKLMNPQRSTUVWXYZ0123456789-_+/Жü", 8 + Math.floor(next() * 40));
      // filler of another alphabet, the values (and their base64) at random places among it
      let out = "";
      for (let i = 0; i < 12; i++) {
        out += pick("abcdefghij é.\n", Math.floor(next() * 60));
        const v = Object.values(values)[Math.floor(next() * Object.keys(values).length)], how = next();
        out += how < 0.6 ? v : how < 0.8 ? btoa(Array.from(new TextEncoder().encode(v), (c) => String.fromCharCode(c)).join("")) : v + v;
      }
      const all = new TextEncoder().encode(out), at = Math.floor(next() * (all.length + 1));
      const { output } = maskedOutput(all.subarray(0, at), all.length, values);
      const back = new TextEncoder().encode(output);
      for (const v of Object.values(values)) {
        const bytes = new TextEncoder().encode(v);
        for (let from = 0; from + 8 <= bytes.length; from++) {
          const window = bytes.subarray(from, from + 8);
          const found = back.findIndex((_, i) => window.every((x, j) => back[i + j] === x));
          assert(found < 0, `round ${round}: eight bytes of ${v} were left, cut at ${at} of ${all.length}: ${JSON.stringify(output.slice(Math.max(0, found - 20), found + 20))}`);
        }
      }
    }
  } finally {
    Object.assign(SECRETS, was);
  }
});

Deno.test({
  name: "secrets: a request's key is let go of when its time is up, with nothing else asked; one that was taken and is kept says so when its key is asked for; names that steer how a program starts are refused",
  ...opts,
  fn: async () => {
    const w = await world(), now = Date.now;
    try {
      const code = await w.want("LOGIN_CODE"), old = await w.sealed(code, "424242");
      Date.now = () => now() + 16 * 60_000;
      // its time ran out while nobody asked anything: what was sealed for it opens under nothing, even now
      await assertRejects(() => w.keeper.keep(w.laptop.id, old), "Door offer expired");
      await w.key(code);
      Date.now = now;
      // taken and kept: asked for its key again (the device's answer was lost), the door says it keeps it, and by whom
      assertEquals(await w.keeper.keep(w.laptop.id, await w.sealed(code, "424242")), w.laptop.id);
      assertEquals(await w.keeper.sealKey(w.laptop.id, code), { kept: w.laptop.id });
      // what the loader or a shell acts on, Io's own names, and those the workspace sets for every program, are no
      // names for a command's environment (src/inside/env.ts: the one list, which io-agent run --env holds to too)
      for (const name of ["LD_PRELOAD", "LD_AUDIT", "GLIBC_TUNABLES", "BASH_ENV", "ENV", "IFS", "PS4", "SHELLOPTS", "BASHOPTS", "PROMPT_COMMAND", "CDPATH", "GLOBIGNORE", "IO_TOKEN", "IO_MODEL_KEY", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "PATH", "NO_COLOR"]) {
        await assertRejects(async () => w.keeper.keep(w.laptop.id, await w.sealed(await w.want(name), "x")), "cannot be called");
      }
      // one a store written before holds is given to no command
      const path = `${w.dir}/door/other.json`;
      await Deno.writeTextFile(path, JSON.stringify({ v: 1, kept: [{ name: "LD_PRELOAD", request: code, device: w.laptop.id, at: 1, value: "/tmp/x.so" }], taken: [code] }));
      const older = await Keeper.open({ key: w.box.root, boxId: w.box.id, store: new FileSecrets(path), reading: () => w.door.reading(), authority: w.door.authority });
      assert(String(await Promise.resolve().then(() => older.env(["LD_PRELOAD"])).catch((e) => e.message)).includes("given to no command"));
    } finally {
      Date.now = now;
      w.door.close();
      w.close();
    }
  },
});

Deno.test({
  name: "secrets: a request's key is good for 15 minutes of the computer's running time, also when the time of day is set back; one whose time is up is let go of when a key is next asked for",
  ...opts,
  fn: async () => {
    const w = await world(), now = Date.now, up = clock.up;
    try {
      const code = await w.want("LOGIN_CODE"), first = await w.key(code), early = await w.sealed(code, "424242");
      // the computer ran a quarter of an hour while its time of day was set back an hour: the key's time is up all the same
      clock.up = () => up() + 15 * 60_000;
      Date.now = () => now() - 3_600_000;
      await assertRejects(() => w.keeper.keep(w.laptop.id, early), "Door offer expired");
      const later = await w.want("API_TOKEN"), held = await w.key(later);
      clock.up = () => up() + 30 * 60_000;
      // asked for again, a key is a new one, good from now; the other request's, whose time is up too, is gone
      const second = await w.key(code);
      assert(second.offer !== first.offer, "a key whose time is up is not given again");
      assertEquals(await w.keeper.keep(w.laptop.id, await seal(w.laptop, second, "424242", w.context(w.laptop))), w.laptop.id);
      await assertRejects(async () => w.keeper.keep(w.laptop.id, await seal(w.laptop, held, "x", w.context(w.laptop))), "Door offer expired");
    } finally {
      Date.now = now;
      clock.up = up;
      w.door.close();
      w.close();
    }
  },
});

Deno.test({
  name: "secrets: a key whose 15 minutes of running time are up is let go of at the door's next half-minute review, whether anything is asked or not: its timer counts the time awake only, so after a sleep the review is what lets go of it",
  ...opts,
  fn: async () => {
    const w = await world(), up = clock.up, draw = crypto.getRandomValues, seeds: Uint8Array[] = [];
    try {
      const code = await w.want("LOGIN_CODE");
      // (the key's private parts as they are drawn: its ML-KEM key is held as its seed, of 64 bytes)
      crypto.getRandomValues = ((a: ArrayBufferView) => (a instanceof Uint8Array && a.length === 64 && seeds.push(a), draw.call(crypto, a))) as typeof draw;
      await w.key(code);
      crypto.getRandomValues = draw;
      assertEquals(seeds.length, 1);
      await w.keeper.review();
      assert(seeds[0].some((b) => b !== 0), "a key whose time is not up is held");
      // the computer was asleep past the key's quarter of an hour, and nothing was asked since: the review lets go of it
      clock.up = () => up() + 15 * 60_000;
      await w.keeper.review();
      assert(seeds[0].every((b) => b === 0), "a key whose time is up is let go of at the review");
    } finally {
      crypto.getRandomValues = draw;
      clock.up = up;
      w.door.close();
      w.close();
    }
  },
});

Deno.test({
  name: "secrets: what a save that was cut off left is cleared at the next start, a store is read only in the form the door writes, the requests remembered are bounded, and a list waits until the gateway has what is bound",
  ...opts,
  fn: async () => {
    const w = await world(), dir = `${w.dir}/door`;
    try {
      await w.keeper.keep(w.laptop.id, await w.sealed(await w.want("LOGIN_CODE"), "424242"));
      // a staging file of the store's own naming, with values in it, left by a door that was killed: gone at the next start
      await Deno.writeTextFile(`${w.path}.new.deadbeef`, JSON.stringify({ v: 1, kept: [{ name: "OLD", value: "left-by-a-crash" }], taken: [] }));
      await Deno.writeTextFile(`${w.path}.new.someone-else`, "not the store's");
      assertEquals((await w.names(await w.open())).map((k) => k.name), ["LOGIN_CODE"]);
      assertEquals([...Deno.readDirSync(dir)].map((e) => e.name).filter((n) => n.includes(".new.")), ["secrets.json.new.someone-else"]);
      // a store that does not hold what the door writes is not read: a name twice, a record that is not one, too many
      const held = JSON.parse(await Deno.readTextFile(w.path));
      for (const bad of [{ ...held, kept: [held.kept[0], held.kept[0]] }, { ...held, kept: [{ ...held.kept[0], host: "Example.ORG" }] }, { ...held, kept: [{ ...held.kept[0], value: "" }] }, { ...held, taken: ["x"] }]) {
        await Deno.writeTextFile(w.path, JSON.stringify(bad));
        await assertRejects(() => w.open(), "cannot be read");
      }
      await Deno.writeTextFile(w.path, JSON.stringify(held));
      // of the requests a secret was taken for, those of the values kept and the newest so many beside them
      const most = SECRETS.taken;
      SECRETS.taken = 2;
      try {
        for (const v of ["a", "b", "c", "d"]) await w.keeper.keep(w.laptop.id, await w.sealed(await w.want("ROTATED"), v));
        assertEquals(JSON.parse(await Deno.readTextFile(w.path)).taken.length, 2 + 2);
      } finally {
        SECRETS.taken = most;
      }
      // what is bound is told to whoever tells the gateway, and a list signed after a change waits until it has it
      let had!: () => void;
      const told: number[] = [];
      w.keeper.watch((list) => (told.push(list.length), new Promise<void>((r) => had = r)));
      await w.keeper.keep(w.laptop.id, await w.sealed(await w.want("API_KEY", { host: "api.example.org", auth: "bearer" }), "k-1"));
      let signed = false;
      const listed = w.keeper.list("n", "API_KEY").then(() => signed = true);
      await new Promise((r) => setTimeout(r, 200));
      assertEquals([told, signed], [[1, 0], false]);
      had();
      await listed;
      assert(signed);
    } finally {
      w.door.close();
      w.close();
    }
  },
});

Deno.test({
  name: "secrets: a model offer has its own purpose and is consumed once",
  ...opts,
  fn: async () => {
    const w = await world();
    try {
      const key = await w.keeper.modelSealKey(w.laptop.id);
      const sealed = await seal(w.laptop, key, "sk-synthetic", { ...w.context(), purpose: "model-key" });
      await assertRejects(() => w.keeper.keep(w.laptop.id, sealed), "not a sealed secret");
      assertEquals(await w.keeper.openModelKey(w.laptop.id, sealed), "sk-synthetic");
      await assertRejects(() => w.keeper.openModelKey(w.laptop.id, sealed), "already used");
    } finally {
      w.door.close();
      w.close();
    }
  },
});

Deno.test({
  name: "secrets: the door's record of grants is written as the vault's file is: a start, in the file's turn, removes what a save of its own that was cut off left (each device's door key among it), and nothing else",
  ...opts,
  fn: async () => {
    const root = await generate({ extractable: true }), dir = await Deno.makeTempDir(), path = `${dir}/intents.json`;
    const replacing = async () => {
      const names = [];
      for await (const e of Deno.readDir(dir)) if (e.name.includes(".new.")) names.push(e.name);
      return names.sort();
    };
    try {
      const ours = `intents.json.new.${crypto.randomUUID()}`, others = ["intents.json.new.deadbeef", `vault.json.new.${crypto.randomUUID()}`];
      for (const name of [ours, ...others]) await Deno.writeTextFile(`${dir}/${name}`, JSON.stringify({ enrollments: [{ door: "a device's door key" }] }));
      // another program is writing the file: the start waits for it, and only then clears up
      const lock = await Deno.open(`${path}.lock`, { create: true, write: true });
      await lock.lock(true);
      let started = false;
      const starting = Authority.open(path, root, crypto.getRandomValues(new Uint8Array(32)), []).then((a) => (started = true, a));
      await new Promise((r) => setTimeout(r, 500));
      assertEquals([started, await replacing()], [false, [ours, ...others].sort()], "a start waits for a save in another program");
      lock.close();
      await starting;
      assertEquals(await replacing(), others.sort());
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
