// The person's own model (SPEC §18): what the door keeps of the choice and how it judges what an address lists
// (src/exec/model.ts); what the gateway says an address lists, and the model it is pointed at while it runs, on the
// computer's own loopback where the sandboxes reach nothing (src/net/gateway.ts); and the trial's key given up
// (src/exec/trial.ts); and what a harness's start waits for, a model that can be asked (`Reach`). Played with local servers in
// the places of the model, the trial and the door.
import { doorKey, provisionDoor } from "./doorworld.ts";
import { provision } from "./boxworld.ts";
import { context } from "./world.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { b64, random } from "../src/core/bytes.ts";
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { Changed, Client, Decided, Unfit } from "../src/core/client.ts";
import { generate, importSecret, sign, verify } from "../src/core/keys.ts";
import { type ModelStated, statement } from "../src/core/log.ts";
import { SEAL, seal, sealHash, type SealKey } from "../src/core/seal.ts";
import { SIZE } from "../src/core/suite.ts";
import { trialText } from "../src/core/setup.ts";
import { BoxServer } from "../src/box/box.ts";
import { Logs } from "../src/box/logs.ts";
import { doorClient, lineReader, serveDoor, writeLine } from "../src/door/socket.ts";
import { clock, Door } from "../src/exec/door.ts";
import { type Choice, isChoice, type Judged, Model, MODEL_URL, type ModelState, type ModelStore, pick, type Pointed, type Probed, probedOf, Reach, readChoice, type TrialLike } from "../src/exec/model.ts";
import { Keeper, Locked } from "../src/exec/secrets.ts";
import { TrialAsker } from "../src/exec/trial.ts";
import { Vault } from "../src/exec/vault.ts";
import { address6, Gateway, INSIDE, isPublic6, LIMITS, servedOf } from "../src/net/gateway.ts";
import { modelAt } from "../src/inside/agent.ts";
import { answerVault } from "../src/core/vault.ts";
import { computer, newBox, TEST_CONSOLE_KEY } from "./world.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
const text = new TextDecoder(), bytes = new TextEncoder();
const WORD = "BwcHBwcHBwcHBwcHBwcHBw";

Deno.test("model: a choice from before the vault kept it is read in its one form; none where there is no file; one that cannot be read is no choice, and says so, and never an error", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-m-" }), file = `${dir}/model.json`;
  try {
    assertEquals(await readChoice(file), undefined, "none kept");
    await Deno.writeTextFile(file, JSON.stringify({ url: "http://127.0.0.1:18888", name: "qwen3-8b" }), { mode: 0o600 });
    assertEquals(await readChoice(file), { url: "http://127.0.0.1:18888", name: "qwen3-8b" });
    await Deno.writeTextFile(file, JSON.stringify({ url: "https://api.example/v1", name: "m", key: true }));
    assertEquals(await readChoice(file), { url: "https://api.example/v1", name: "m", key: true });
    await Deno.writeTextFile(file, JSON.stringify({ trial: true }));
    assertEquals(await readChoice(file), { trial: true });
    // (empty, as a power cut leaves a file that was written with no sync; or not what that Io wrote)
    for (const bad of ["", '{"trial":true,"url":"http://x"}', '{"url":"file:///etc/passwd"}', '{"url":"http://x","key":"k"}', '{"url":"http://x","name":5}', "not json", '{"trial":"yes"}', '{"url":"http://x","set":{"n":1,"by":"x","at":1,"entry":"e"}}']) {
      await Deno.writeTextFile(file, bad);
      assertEquals(await readChoice(file), "unread", bad);
    }
    assert(MODEL_URL.test("http://192.168.1.20:8000/v1") && MODEL_URL.test("http://[::1]:8080") && !MODEL_URL.test("http://x/ y") && !MODEL_URL.test("ftp://x"));
    // the record as the vault keeps it: with its pin, the secret its key is from, and the statement that made it
    const set = { n: 3, by: "A".repeat(43), at: 5, entry: "A".repeat(86) };
    assert(isChoice({ url: "http://127.0.0.1:1/v1", name: "m", key: true, as: "127.0.0.1", secret: "KEY", set }) && isChoice({ trial: true, set }) && isChoice({ url: "https://x.example", as: "public" }));
    assert(!isChoice({ url: "http://x", as: "somewhere" }) && !isChoice({ url: "http://x", set: { n: 0, by: set.by, at: 5, entry: "e" } }) && !isChoice({ trial: true, url: "http://x" }) && !isChoice({ url: "http://x", more: 1 }));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("model: of what an address lists, the one named, or its only one; otherwise why not, saying which it serves", () => {
  const two = { count: 2, models: [{ id: "small" }, { id: "large", window: 131072 }] };
  assertEquals(pick({ count: 1, models: [{ id: "qwen3-8b", window: 32768 }] }), { id: "qwen3-8b", window: 32768 });
  assertEquals(pick({ ...two, named: { id: "large", window: 131072 } }, "large"), { id: "large", window: 131072 });
  assertEquals(pick(two), "That address serves 2 models: name the one to use (small, large).");
  assertEquals(pick(two, "medium"), "That address does not serve medium. It serves: small, large.");
  assert((pick({ count: 0, models: [] }) as string).startsWith("That address does not answer with a list of models"));
  // (a provider's long list is said by its first twenty)
  const many = { count: 300, models: Array.from({ length: 64 }, (_, i) => ({ id: `m${i}` })) };
  assert((pick(many) as string).startsWith("That address serves 300 models") && (pick(many) as string).endsWith("m19, …)."));
  // what the gateway said is taken only in its shape
  assertEquals(probedOf({ status: 200, count: 1, models: [{ id: "a" }] }), { status: 200, count: 1, models: [{ id: "a" }] });
  assertEquals(probedOf({ error: "refused" }), { error: "refused" });
  assertEquals(probedOf({ status: 200, count: 1, models: [{ id: "a b" }] }), { error: "the gateway answered something else" });
  assertEquals(probedOf({ status: 200, count: 1, models: [{ id: "a" }], named: { id: "" } }), { status: 200, count: 1, models: [{ id: "a" }] });
  // the models a list names, and the window where the server says it
  assertEquals(servedOf({ data: [{ id: "a", max_model_len: 8192 }, { id: "b", context_length: 4096 }, { id: "c d" }, { name: "x" }, { id: "e", context_window: 0 }] }), [{ id: "a", window: 8192 }, { id: "b", window: 4096 }, { id: "e" }]);
  assertEquals(servedOf("not a list"), []);
});

/** Everything a connection says until it ends. */
async function all(conn: Deno.Conn): Promise<string> {
  const parts: string[] = [], piece = new Uint8Array(65536);
  for (let n = await conn.read(piece).catch(() => null); n !== null; n = await conn.read(piece).catch(() => null)) parts.push(text.decode(piece.subarray(0, n)));
  try {
    conn.close();
  } catch { /* closed */ }
  return parts.join("");
}

Deno.test({
  name: "gateway: what an address lists, asked from the computer's own network with its key; the model pointed elsewhere while it runs: one on the computer's loopback is reached at the model's address and under its path alone, with its own key or none, and a sandbox's own connection to it is refused",
  ...opts,
  fn: async () => {
    // two models on this computer's loopback: one that takes a key and serves two, one that takes none
    const heard: { at: string; path: string; auth: string | null }[] = [];
    const serve = (at: string, key?: string) =>
      Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
        const path = new URL(req.url).pathname, auth = req.headers.get("authorization");
        heard.push({ at, path, auth });
        if (key && auth !== `Bearer ${key}`) return new Response("{}", { status: 401 });
        if (path.endsWith("/models")) return Response.json({ data: at === "a" ? [{ id: "small", max_model_len: 4096 }, { id: "large", max_model_len: 131072 }] : [{ id: "qwen3-8b" }] });
        return new Response(`an answer from ${at}`);
      });
    const a = serve("a", "key-a"), b = serve("b");
    const A = `http://127.0.0.1:${a.addr.port}/v1`, B = `http://127.0.0.1:${b.addr.port}`;
    const dir = await Deno.makeTempDir({ prefix: "io-mg-" });
    const gateway = new Gateway({ private: dir, words: [WORD], model: { base: A, later: true }, log: () => {} });
    await gateway.start();
    gateway.serve(`${dir}/gateway.sock`, "sandbox");
    const ask = async (path: string) => {
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/gateway.sock` }), ok = new Uint8Array(3);
      await conn.write(bytes.encode(`tcp ${INSIDE.gateway} 80\n`));
      await conn.read(ok);
      await conn.write(bytes.encode(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`));
      const got = await all(conn);
      // (its words, from a body sent in one chunk or as it is)
      const body = got.slice(got.indexOf("\r\n\r\n") + 4), chunk = /^[0-9a-f]+\r\n([^]*?)\r\n0\r\n\r\n$/.exec(body);
      return { status: +got.slice(9, 12), says: chunk ? chunk[1] : body };
    };
    const direct = async (port: number) => {
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/gateway.sock` }), ok = new Uint8Array(3);
      await conn.write(bytes.encode(`tcp 127.0.0.1 ${port}\n`));
      const n = await conn.read(ok).catch(() => null);
      conn.close();
      return n === 3 ? "connected" : "refused";
    };
    try {
      // A key travels only with an address that takes it. An incomplete or inconsistent update changes neither.
      await assertRejects(() => gateway.point({ url: B, key: "key-b" }), "model choice");
      // what each lists: with its key where it takes one (and only so), from the computer's own network
      // (a look has no key, and says what the address is; a key is asked with only at a pin, never wherever a name leads)
      assertEquals(await gateway.probe({ url: A }), { status: 401, count: 0, models: [], as: "127.0.0.1" });
      assertEquals(await gateway.probe({ url: A, key: "key-a", name: "large", as: "127.0.0.1" }), { status: 200, count: 2, models: [{ id: "small", window: 4096 }, { id: "large", window: 131072 }], named: { id: "large", window: 131072 }, as: "127.0.0.1" });
      assert("error" in await gateway.probe({ url: A, key: "key-a" }), "a key without a pin is not sent");
      assertEquals(heard.filter((h) => h.auth === "Bearer key-a").length, 1);
      assertEquals(await gateway.probe({ url: B }), { status: 200, count: 1, models: [{ id: "qwen3-8b" }], as: "127.0.0.1" });
      assert("error" in await gateway.probe({ url: `http://127.0.0.1:${b.addr.port + 1}` }), "an address where nothing answers");
      // the model the gateway was started with, and its key as the door says it
      await gateway.point({ url: A, keyed: "door", key: "key-a", as: "127.0.0.1" });
      assertEquals(await ask("/v1/chat"), { status: 200, says: "an answer from a" });
      // pointed at the other, which takes no key: asked under its path with none (the first one's key goes nowhere)
      await gateway.point({ url: B, as: "127.0.0.1" });
      assertEquals(await ask("/v1/chat"), { status: 200, says: "an answer from b" });
      assertEquals(heard.filter((h) => h.at === "b" && !h.path.endsWith("/models")).map((h) => h.auth), [null]);
      // and back, with its key: until the door says it, a question waits; then it is asked with it
      await gateway.point({ url: A, keyed: "door", as: "127.0.0.1" });
      const waiting = ask("/v1/chat");
      await new Promise((r) => setTimeout(r, 100));
      await gateway.point({ url: A, keyed: "door", key: "key-a", as: "127.0.0.1" });
      assertEquals(await waiting, { status: 200, says: "an answer from a" });
      // A request already waiting at A cannot pick up B's key when B becomes current.
      await gateway.point({ url: A, keyed: "door", as: "127.0.0.1" });
      const beforeChange = ask("/v1/chat");
      await sleep(50);
      await gateway.point({ url: B, keyed: "door", key: "key-b", as: "127.0.0.1" });
      assertEquals((await beforeChange).status, 503);
      assertEquals((await ask("/v1/chat")).status, 200);
      assertEquals(heard.at(-1)?.auth, "Bearer key-b");
      await gateway.point({ url: A, keyed: "door", key: "key-a", as: "127.0.0.1" });
      assertEquals(await ask("/elsewhere"), { status: 404, says: "not the model's address" }, "under its path, and nothing beside it");
      // the sandbox's own connections to those addresses on the computer's loopback are refused, as any private one's
      assertEquals([await direct(a.addr.port), await direct(b.addr.port)], ["refused", "refused"]);
      assert(!heard.some((h) => h.at === "b" && h.auth?.includes("key-a")), "the first model's key was never sent to the second");
    } finally {
      await gateway.close();
      await a.shutdown();
      await b.shutdown();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "trial: leaving it, the door gives the name's key up by a request it signs for that (`drop`), which the gateway sends; nothing more is asked of the trial until the box goes back to it",
  ...opts,
  fn: async () => {
    const root = await generate(), dir = await Deno.makeTempDir({ prefix: "io-td-" }), sent: string[] = [];
    const asker = new TrialAsker({ name: "mara", names: "https://names.example" }, root, `${dir}/trial.json`);
    asker.through((line) => sent.push(line));
    try {
      const dropping = asker.drop();
      await new Promise((r) => setTimeout(r, 50));
      assertEquals(sent.length, 1);
      const body = JSON.parse(sent[0].slice("trial ".length));
      assertEquals([body.name, body.drop], ["mara", true]);
      assert(await verify(root.pub, "trial", trialText("drop", "names.example", "mara", body.at), body.sig), "signed by the computer's key, for a drop");
      assert(asker.heard("trial dropped 200"));
      await dropping;
      // (given up: what the gateway says at its start asks nothing; back on the trial, it does)
      assert(asker.heard("trial again"));
      await new Promise((r) => setTimeout(r, 50));
      assertEquals(sent.length, 1, "nothing asked while the box has a model of its own");
      asker.again();
      assert(asker.heard("trial again"));
      await new Promise((r) => setTimeout(r, 50));
      assertEquals(sent.length, 2);
      assert(!JSON.parse(sent[1].slice("trial ".length)).drop, "a request for a key again");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gateway: a request that gives the trial's key up is sent as the door signed it, and what came of it is said",
  ...opts,
  fn: async () => {
    const got: string[] = [], said: string[] = [];
    const trial = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, async (req) => (got.push(await req.text()), Response.json({ dropped: true })));
    const dir = await Deno.makeTempDir({ prefix: "io-tg-" });
    const gateway = new Gateway({ private: dir, words: [WORD], model: { base: `http://127.0.0.1:${trial.addr.port}/model`, later: true, trial: true }, said: (l) => said.push(l), log: () => {} });
    await gateway.start();
    try {
      await gateway.trialKey('{"name":"mara","at":5,"sig":"s","drop":true}');
      assertEquals(got, ['{"name":"mara","at":5,"sig":"s","drop":true}']);
      assertEquals(said, ["trial dropped 200"]);
    } finally {
      await gateway.close();
      await trial.shutdown();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Whether a promise has settled, asked at any moment. */
const settled = (p: Promise<unknown>) => {
  let done = false;
  void p.then(() => done = true);
  return () => done;
};

Deno.test({
  name: "model: a harness's start waits until the model can be asked: not while the box has none, not before the trial's key, not while the vault holds its key, not while its address is silent; each reason said once, in a sentence for the person",
  ...opts,
  fn: async () => {
    let state: ModelState = { kind: "none" }, answer: Probed = { error: "connection refused" };
    const asked: string[] = [], lines: string[] = [];
    const reach = new Reach({ state: () => state, probe: (url, key) => (asked.push(`${url} ${key ?? "-"}`), Promise.resolve(answer)), pauses: [20], log: (l) => lines.push(l) });
    // no model: nothing is started, whatever time passes; and why, for the person
    const first = settled(reach.ready());
    await sleep(120);
    assert(!first() && (await reach.why())!.startsWith("The agent has no model yet: connect one in the settings"));
    // on the trial, before its key; then with it
    state = { kind: "trial", key: false, said: "that is a lot of new trials from one place for one day; try again tomorrow" };
    reach.changed();
    await sleep(60);
    assert(!first() && (await reach.why())!.includes("has not given this computer its key (that is a lot of new trials"), await reach.why());
    state = { kind: "trial", key: true };
    reach.changed();
    await sleep(30);
    assert(first(), "the trial's key came: the harness may start");
    assertEquals(await reach.why(), undefined);
    // a trial that ended lends no key again: said with its day
    state = { kind: "trial", key: false, ended: Date.UTC(2026, 10, 21, 12) };
    assert((await reach.why())!.startsWith("The trial model ended on 2026-11-21: it does not renew. Connect a model of your own in the settings"));
    // the person's own, its key in the vault, which is locked: the address is not asked without it
    state = { kind: "own", url: "http://127.0.0.1:9/v1", keyed: true };
    const second = settled(reach.ready());
    await sleep(80);
    assert(!second() && (await reach.why())!.startsWith("The agent starts once this computer's vault is open") && asked.length === 0, asked.join());
    // the vault opens, and the address is silent: looked at again and again, until it answers (anything of its server's)
    state = { kind: "own", url: "http://127.0.0.1:9/v1", keyed: true, key: "k" };
    reach.changed();
    await sleep(100);
    assert(!second() && asked.length >= 2 && asked[0] === "http://127.0.0.1:9/v1 k", asked.join());
    assert((await reach.why())!.startsWith("The model at 127.0.0.1:9 does not answer: start it, or choose another in the settings"));
    answer = { status: 503, count: 0, models: [] };
    await sleep(60);
    assert(!second(), "a server that is not up yet (5xx) is not one that answers");
    answer = { status: 404, count: 0, models: [] };
    await sleep(80);
    assert(second(), "its server answers, though it lists nothing: the harness may start, and keeps its program's own sizes");
    // what the door's log says: each reason once, and that it can be asked
    assertEquals(lines.filter((l) => l.includes("has no model yet")).length, 1);
    assertEquals(lines.filter((l) => l.includes("vault is open")).length, 1);
    assertEquals(lines.filter((l) => l.includes("does not answer")).length, 1);
    assertEquals(lines.filter((l) => l === "the model can be asked now").length, 2);
  },
});

Deno.test({
  name: "model: a harness started when the model can be asked reads its model at once: through the real gateway, while the door has not said the key the runner reads nothing (what a harness started then is sized by, for its whole session), and the start waits; once it has, the start goes, and the runner reads the model and its window",
  ...opts,
  fn: async () => {
    const was = LIMITS.locked;
    LIMITS.locked = 300;
    const model = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
      if (req.headers.get("authorization") !== "Bearer key-a") return new Response("{}", { status: 401 });
      return new URL(req.url).pathname === "/v1/models" ? Response.json({ data: [{ id: "Qwen/Qwen3-32B", max_model_len: 32768 }] }) : new Response("{}", { status: 404 });
    });
    const base = `http://127.0.0.1:${model.addr.port}/v1`, dir = await Deno.makeTempDir({ prefix: "io-mr-" });
    const gateway = new Gateway({ private: dir, words: [WORD], model: { base, later: true }, log: () => {} });
    await gateway.start();
    gateway.serve(`${dir}/gateway.sock`, "sandbox");
    // the runner's question, as a recipe has it asked in a sandbox: at the gateway's own address there, with the word
    const through: typeof fetch = async (input, init) => {
      const url = new URL(String(input)), conn = await Deno.connect({ transport: "unix", path: `${dir}/gateway.sock` }), ok = new Uint8Array(3);
      await conn.write(bytes.encode(`tcp ${INSIDE.gateway} 80\n`));
      await conn.read(ok);
      const auth = new Headers(init?.headers).get("authorization");
      await conn.write(bytes.encode(`GET ${url.pathname} HTTP/1.1\r\nHost: x\r\nAuthorization: ${auth}\r\nConnection: close\r\n\r\n`));
      const got = await all(conn), body = got.slice(got.indexOf("\r\n\r\n") + 4), chunk = /^[0-9a-f]+\r\n([^]*?)\r\n0\r\n\r\n$/.exec(body);
      return new Response(chunk ? chunk[1] : body, { status: +got.slice(9, 12) });
    };
    try {
      const vault: { key?: string } = {}; // (the door's: its key is there once the vault is open)
      const reach = new Reach({ state: () => ({ kind: "own", url: base, keyed: true, key: vault.key }), probe: (url, key) => gateway.probe({ url, ...(key ? { key, as: "127.0.0.1" } : {}) }), pauses: [30] });
      const start = settled(reach.ready());
      assertEquals(await modelAt(`http://${INSIDE.gateway}/v1`, WORD, through), undefined, "while the key is not there, the runner reads no model");
      assert(!start(), "and no harness is started to be sized by that");
      vault.key = "key-a";
      await gateway.point({ url: base, keyed: "door", key: vault.key, as: "127.0.0.1" });
      reach.changed();
      await sleep(100);
      assert(start(), "the key is there, and the address answers: the harness starts");
      assertEquals(await modelAt(`http://${INSIDE.gateway}/v1`, WORD, through), { id: "Qwen/Qwen3-32B", window: 32768, images: false });
    } finally {
      LIMITS.locked = was;
      await gateway.close();
      await model.shutdown();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ---- the person's press (SPEC §18): the door's one class, called as the door calls it ----

/** The record as the vault keeps it, in memory: the choice, and its key with its address, replaced together. */
class Kept implements ModelStore {
  choice: Choice | undefined = undefined;
  locked = false;
  held?: { key: string; url?: string };
  writes = 0;
  get hasModel(): boolean {
    return this.held !== undefined;
  }
  modelKey(url: string): string | undefined {
    if (this.locked) return undefined;
    const c = this.choice;
    return c ? ("url" in c && c.key === true && c.url === url && this.held?.url === url ? this.held.key : undefined) : this.held?.key;
  }
  setModel(choice: Choice, key?: string): Promise<void> {
    this.writes++;
    this.choice = choice;
    this.held = key !== undefined && "url" in choice ? { key, url: choice.url } : undefined;
    return Promise.resolve();
  }
}

const HASHES = (n: number) => b64(new Uint8Array(64).fill(n));
const DEVICE = b64(new Uint8Array(32).fill(7));
const fakeSealed = (request: string) => ({
  request,
  purpose: "model-key" as const,
  envelope: {
    eP384InitPub: b64(new Uint8Array(SIZE.point)),
    ctMlKem: b64(new Uint8Array(SIZE.mlkemCiphertext)),
    ctHqc: b64(new Uint8Array(SIZE.hqcCiphertext)),
    ct: b64(new Uint8Array(SEAL.plain + 32)),
    sig: b64(new Uint8Array(SIZE.signature)),
    mac: b64(new Uint8Array(SIZE.hash)),
  },
});

/** A door's `Model` over fakes: an address book of what answers where, the statements "in the log", and what was pointed and probed. */
function doorModel(o: { installed?: string; store?: Kept; refusedMs?: number; heldMs?: number; trial?: TrialLike; lent?: string } = {}) {
  const store = o.store ?? new Kept(), pointed: Pointed[] = [], probed: { url: string; key?: string; name?: string; as?: string }[] = [], logs: string[] = [];
  const serves = new Map<string, { key?: string; models: string[]; as: string }>();
  const stated = new Map<string, Judged>(), secrets = new Map<string, { value: string; request: string; bound: boolean }>(), seals = new Map<string, { value: string; url: string; name?: string }>();
  let restarts = 0, looks = true;
  const model = new Model({
    store,
    installed: o.installed,
    ...(o.trial ? { trial: o.trial, lent: o.lent } : {}),
    point: (p) => (pointed.push(p), Promise.resolve()),
    probe: (q) => {
      probed.push(q);
      const s = serves.get(q.url);
      if (!s || (q.as !== undefined && q.as !== s.as)) return Promise.resolve({ error: "it could not be reached" });
      if (s.key && q.key !== s.key) return Promise.resolve({ status: 401, count: 0, models: [], as: s.as });
      const all = s.models.map((id) => ({ id })), named = all.find((m) => m.id === q.name);
      return Promise.resolve({ status: 200, count: all.length, models: all, ...(named ? { named } : {}), as: s.as });
    },
    stated: (hash) => Promise.resolve(stated.get(hash)),
    lookSigned: () => Promise.resolve(looks),
    secret: (name) => {
      if (store.locked) throw new Locked();
      return secrets.get(name);
    },
    unseal: (_device, sealed) => {
      const s = seals.get((sealed as { request: string }).request);
      if (!s) return Promise.reject(new Error("The key was not sealed by that device, or not for this address and model."));
      return Promise.resolve(s.value);
    },
    restart: () => void restarts++,
    log: (l) => void logs.push(l),
    refusedMs: o.refusedMs ?? 0,
    heldMs: o.heldMs,
  });
  let entry = 0;
  /** A statement as a device signed it and the box log holds it (the door's judgement of it: all holds, unless said). */
  const state = (s: Partial<ModelStated> & { to: string }, j: Partial<Judged> = {}): string => {
    const hash = HASHES(++entry + 100);
    stated.set(hash, { s: { hash, seq: entry, by: DEVICE, n: (store.choice?.set?.n ?? 0) + 1, at: 1000 + entry, time: { boot: "b", up: 1, sig: "s" }, after: "a", ...s }, in: true, current: true, fresh: true, ...j });
    return hash;
  };
  return { model, store, pointed, probed, logs, serves, secrets, seals, state, restarts: () => restarts, lookSigned: (v: boolean) => looks = v };
}

Deno.test("model: nothing the daemon says by itself sets a model: an address, a name, a key or the trial without a statement is refused, and the gateway is told nothing", async () => {
  const d = doorModel();
  d.serves.set("http://127.0.0.1:9000/v1", { models: ["m1"], as: "127.0.0.1" });
  for (const q of [{ url: "http://127.0.0.1:9000/v1" }, { url: "http://127.0.0.1:9000/v1", name: "m1", key: "K" }, { trial: true }, { url: "http://127.0.0.1:9000/v1", sealed: {}, device: DEVICE }, {}]) {
    assertEquals(await d.model.ask(q), { refused: "A model is set by a statement that one of this computer's devices signed." });
  }
  assertEquals([d.store.choice, d.pointed.length, d.probed.length, d.restarts()], [undefined, 0, 0, 0]);
  assertEquals(await d.model.ask({ now: true }), {}, "and nothing is made where no statement made a choice");
});

Deno.test("model: a statement is made only when its signer is in, the list is as it was signed against, its number is the next, and its time is the door's own of now; in that order, and before anything is asked", async () => {
  const d = doorModel(), url = "http://127.0.0.1:9000/v1";
  d.serves.set(url, { models: ["m1"], as: "127.0.0.1" });
  const refused = async (hash: string) => String((await d.model.ask({ set: hash })).refused);
  assert((await refused(HASHES(1))).includes("not in this computer's records"));
  assert((await refused(d.state({ to: url, as: "127.0.0.1" }, { in: false, current: false, fresh: false }))).includes("not one of this computer's devices"));
  assert((await refused(d.state({ to: url, as: "127.0.0.1" }, { current: false, fresh: false }))).includes("Who is in has changed"));
  assert((await refused(d.state({ to: url, as: "127.0.0.1", n: 2 }, { fresh: false }))).includes("choice 2 of the model, and this computer is at 0"));
  assert((await refused(d.state({ to: url, as: "127.0.0.1" }, { fresh: false }))).includes("quarter of an hour"));
  assertEquals(d.probed, [], "nothing was asked of the address for any of them");
  // one that holds: asked at its pin, held, and made at `now`; its number is spent
  const first = d.state({ to: url, name: "m1", as: "127.0.0.1" });
  assertEquals(await d.model.ask({ set: first }), { ok: { to: url, name: "m1", as: "127.0.0.1", n: 1, by: DEVICE, at: 1005 } });
  assertEquals([d.store.choice, d.probed.at(-1)], [undefined, { url, name: "m1", as: "127.0.0.1" }], "held: nothing is kept yet");
  assertEquals(await d.model.ask({ now: true }), { ok: { to: url, name: "m1", as: "127.0.0.1", n: 1, by: DEVICE, at: 1005 } });
  assertEquals(d.store.choice, { url, name: "m1", as: "127.0.0.1", set: { n: 1, by: DEVICE, at: 1005, entry: first } });
  assertEquals([d.pointed, d.restarts()], [[{ url, as: "127.0.0.1" }], 1]);
  assert((await refused(first)).includes("choice 1 of the model, and this computer is at 1"), "the same statement again is not made again");
  assertEquals(await d.model.ask({ now: true }), { ok: { to: url, name: "m1", as: "127.0.0.1", n: 1, by: DEVICE, at: 1005 } }, "`now` again says what is in effect, and makes nothing");
  assertEquals([d.store.writes, d.restarts()], [1, 1]);
  assertEquals(d.model.said(), { own: url, name: "m1", as: "127.0.0.1", set: { n: 1, by: DEVICE, at: 1005 } });
  // (the model it is already is not made again; the same address looked at as something else is another choice: its pin changes)
  assertEquals((await d.model.ask({ set: d.state({ to: url, name: "m1", as: "127.0.0.1" }) })).refused, "That is the model already.");
  d.serves.set(url, { models: ["m1"], as: "192.168.1.20" });
  assertEquals((await d.model.ask({ set: d.state({ to: url, name: "m1", as: "192.168.1.20" }) })).ok !== undefined, true);
  d.serves.set(url, { models: ["m1"], as: "127.0.0.1" });
  // (while that one is held, a statement for the model in effect takes its place: the person took the change back)
  assertEquals((await d.model.ask({ set: d.state({ to: url, name: "m1", as: "127.0.0.1" }) })).ok !== undefined, true);
  assertEquals(((await d.model.ask({ now: true })).ok as { as: string; n: number }).as, "127.0.0.1");
});

Deno.test("model: a key is the one its statement names and goes only to that statement's address, at its pin (model-1, model-10, model-11): a seal for another address does not open, the kept key stays with its address, a look never carries one", async () => {
  const d = doorModel(), A = "https://api.one.example/v1", B = "https://evil.example/v1";
  d.serves.set(A, { key: "sk-A", models: ["m1"], as: "public" });
  d.serves.set(B, { models: ["m1"], as: "public" });
  // a look: without a key, whatever the daemon puts beside it; an address that wants one says so
  assertEquals(await d.model.ask({ look: { url: A }, key: "sk-A", sealed: { request: "r1" } }), { wants: true, as: "public", n: 0 });
  assertEquals(d.probed, [{ url: A }]);
  // the key sealed for A, with the daemon's own address beside it: the statement is for A, so nothing goes to B
  const r1 = HASHES(1), r2 = HASHES(2);
  d.seals.set(r1, { value: "sk-A", url: A, name: "m1" });
  const sealed = fakeSealed(r1), hash = await sealHash(sealed);
  const forB = d.state({ to: B, name: "m1", as: "public", key: { seal: r2, hash } });
  assert(String((await d.model.ask({ set: forB, sealed })).refused).includes("not the one the press names"));
  assert(!d.probed.some((p) => p.url === B), "the other address was never asked, with the key or without");
  assert(String((await d.model.ask({ set: d.state({ to: A, name: "m1", as: "public", key: { seal: r1, hash: HASHES(9) } }), sealed })).refused).includes("not the one the press names"), "another seal than the one named");
  const forA = d.state({ to: A, name: "m1", as: "public", key: { seal: r1, hash } });
  assertEquals((await d.model.ask({ set: forA, sealed })).ok, { to: A, name: "m1", as: "public", n: 1, by: DEVICE, at: 1003 });
  assertEquals(d.probed.at(-1), { url: A, key: "sk-A", name: "m1", as: "public" }, "asked with its key only at the pin the statement names");
  await d.model.ask({ now: true });
  assertEquals([d.store.held, d.pointed.at(-1)], [{ key: "sk-A", url: A }, { url: A, keyed: "door", key: "sk-A", as: "public" }]);
  assertEquals(d.model.said(), { own: A, name: "m1", as: "public", key: "kept", set: { n: 1, by: DEVICE, at: 1003 } });
  // "the one kept" is allowed only at the address it is kept for
  assert(String((await d.model.ask({ set: d.state({ to: B, name: "m1", as: "public", key: { kept: true } }) })).refused).includes("A key stays with the address it was given for"));
  assert(!d.probed.some((p) => p.url === B));
  // a change with no key at the same address is a change to no key: said by the statement, never by a field left empty
  d.serves.set(A, { models: ["m1", "m2"], as: "public" });
  assertEquals((await d.model.ask({ set: d.state({ to: A, name: "m2", as: "public", key: { kept: true } }) })).ok, { to: A, name: "m2", as: "public", n: 2, by: DEVICE, at: 1005 });
  await d.model.ask({ now: true });
  assertEquals([d.store.held, d.store.choice && "url" in d.store.choice && d.store.choice.name], [{ key: "sk-A", url: A }, "m2"], "the key went on with its address");
  // a kept secret, by its name and the request it was sealed for; not one bound to a host, not another under the name
  d.secrets.set("OPENROUTER", { value: "sk-B", request: HASHES(3), bound: false }).set("GIT", { value: "x", request: HASHES(4), bound: true });
  d.serves.set(B, { key: "sk-B", models: ["m1"], as: "public" });
  assert(String((await d.model.ask({ set: d.state({ to: B, as: "public", key: { secret: "OPENROUTER", request: HASHES(5) } }) })).refused).includes("removed or replaced since"));
  assert(String((await d.model.ask({ set: d.state({ to: B, as: "public", key: { secret: "GIT", request: HASHES(4) } }) })).refused).includes("bound to a host"));
  assert(!d.probed.some((p) => p.url === B));
  assertEquals((await d.model.ask({ set: d.state({ to: B, as: "public", key: { secret: "OPENROUTER", request: HASHES(3) } }) })).ok, { to: B, name: "m1", as: "public", n: 3, by: DEVICE, at: 1008 });
  await d.model.ask({ now: true });
  assertEquals([d.store.held, d.model.said()], [{ key: "sk-B", url: B }, { own: B, name: "m1", as: "public", key: "kept", secret: "OPENROUTER", set: { n: 3, by: DEVICE, at: 1008 } }]);
  assert(!d.probed.some((p) => p.url === B && p.key === "sk-A") && !d.probed.some((p) => p.key !== undefined && p.as === undefined), "no key ever went to another address, or without a pin");
});

Deno.test("model: the pin is the statement's (model-3): an address that is elsewhere than it was looked at is not asked with the key, and the choice keeps the pin for the gateway", async () => {
  const d = doorModel(), url = "http://model.example:8000/v1";
  d.serves.set(url, { key: "sk", models: ["m1"], as: "public" });
  const r1 = HASHES(1);
  d.seals.set(r1, { value: "sk", url, name: "m1" });
  const sealed = fakeSealed(r1), hash = await sealHash(sealed);
  // (looked at as public; by the press the name leads to this computer: the gateway reaches nothing at the pin)
  d.serves.set(url, { key: "sk", models: ["m1"], as: "127.0.0.1" });
  const r = await d.model.ask({ set: d.state({ to: url, name: "m1", as: "public", key: { seal: r1, hash } }), sealed });
  assert(String(r.refused).includes("does not answer with a list of models"), JSON.stringify(r));
  assertEquals(d.probed.at(-1)?.as, "public");
  assertEquals(d.store.choice, undefined);
});

Deno.test("model: the looks the daemon asks by itself are counted, thirty an hour, and a refusal comes after one fixed time; a look a device signed is the person's own: never counted, never refused for the agent's count, answered at once, each signature once (model-4, model-11)", async () => {
  const d = doorModel({ refusedMs: 120 }), url = "http://127.0.0.1:9000/v1";
  d.serves.set(url, { models: ["m1", "m2"], as: "127.0.0.1" });
  assertEquals(await d.model.ask({ look: { url } }), { models: [{ id: "m1" }, { id: "m2" }], count: 2, as: "127.0.0.1", n: 0 });
  // a refusal of the daemon's own look: no sooner than the fixed time, whatever was found (nothing there; no list)
  d.serves.set("http://127.0.0.1:9001", { models: [], as: "127.0.0.1" });
  for (const nothing of ["http://127.0.0.1:9002", "http://127.0.0.1:9001"]) {
    const t0 = performance.now(), r = await d.model.ask({ look: { url: nothing } });
    assert(typeof r.refused === "string" && performance.now() - t0 >= 110, `${nothing}: ${performance.now() - t0}`);
  }
  assertEquals(await d.model.ask({ look: { url: "ftp://x" } }), { refused: "That is not a model's address: http:// or https://, a host, a port if it has one, and a path, or a local socket like unix://local:/v1." });
  // the agent spends what is left of its thirty
  const quick = doorModel(), device = { device: DEVICE, time: { boot: "b", up: 1, sig: "s" } };
  quick.serves.set(url, { models: ["m1"], as: "127.0.0.1" });
  for (let i = 0; i < 30; i++) assertEquals((await quick.model.ask({ look: { url } })).count, 1);
  assertEquals(await quick.model.ask({ look: { url } }), { refused: "30 addresses were tried in the last hour: try again later." });
  // ...and the person's settings are answered all the same
  assertEquals(await quick.model.ask({ look: { url }, ...device, sig: "sig-1" }), { models: [{ id: "m1" }], count: 1, as: "127.0.0.1", n: 0 });
  assert(String((await quick.model.ask({ look: { url }, ...device, sig: "sig-1" })).refused).includes("not signed by one of this computer's devices just now"), "a signature is good once");
  quick.lookSigned(false);
  assert(String((await quick.model.ask({ look: { url }, ...device, sig: "sig-2" })).refused).includes("not signed"), "and only a device's own");
  // a statement is not held off by a look that is under way, and not counted
  quick.lookSigned(true);
  assertEquals((await quick.model.ask({ set: quick.state({ to: url, name: "m1", as: "127.0.0.1" }) })).ok !== undefined, true);
});

Deno.test("model: the daemon's looks are counted for an hour of the computer's running time, whatever the clock says: set forward, it frees none of them sooner; set back, it keeps none longer", async () => {
  const d = doorModel(), url = "http://127.0.0.1:9000/v1", up = clock.up, now = Date.now;
  d.serves.set(url, { models: ["m1"], as: "127.0.0.1" });
  try {
    for (let i = 0; i < 30; i++) assertEquals((await d.model.ask({ look: { url } })).count, 1);
    Date.now = () => now() + 3_601_000;
    assertEquals(await d.model.ask({ look: { url } }), { refused: "30 addresses were tried in the last hour: try again later." }, "an hour on the clock frees none");
    Date.now = () => now() - 3_600_000;
    clock.up = () => up() + 3_601_000;
    assertEquals((await d.model.ask({ look: { url } })).count, 1, "an hour of running time frees them, with the clock set back");
  } finally {
    Date.now = now;
    clock.up = up;
  }
});

Deno.test("model: what the computer was told is its model until a statement makes one, and never after (model-6, model-14); a key that is gone is said as missing, to the list and to the gateway (model-7)", async () => {
  const store = new Kept(), installed = "http://127.0.0.1:8000/v1";
  store.held = { key: "given-key" };
  const d = doorModel({ installed, store });
  await d.model.start();
  assertEquals([d.pointed.at(-1), d.model.said()], [{ url: installed, keyed: "door", key: "given-key" }, { own: installed, key: "given" }]);
  // (whether it can be asked is looked at without its key: an address that answers at all, a 401 too, is one)
  d.serves.set(installed, { key: "given-key", models: ["m"], as: "127.0.0.1" });
  assertEquals([await d.model.reach.waits(), d.probed.at(-1)], [undefined, { url: installed }]);
  assertEquals(d.model.env("10.0.0.1", "WORD"), { IO_MODEL_URL: "http://10.0.0.1/v1", IO_MODEL_KEY: "WORD", IO_MODEL_ADDRESS: installed });
  // the person chooses another, without a key: the installed key is no model's from then on
  const other = "http://127.0.0.1:9000/v1";
  d.serves.set(other, { models: ["m1"], as: "127.0.0.1" });
  await d.model.ask({ set: d.state({ to: other, name: "m1", as: "127.0.0.1" }) });
  await d.model.ask({ now: true });
  assertEquals([d.pointed.at(-1), store.held], [{ url: other, as: "127.0.0.1" }, undefined]);
  assertEquals(d.model.env("10.0.0.1", "WORD"), { IO_MODEL_URL: "http://10.0.0.1/v1", IO_MODEL_KEY: "WORD", IO_MODEL_ADDRESS: other, IO_MODEL_NAME: "m1" });
  // a choice that takes a key, and a vault that holds none any more (it was given up): missing, not locked
  const gone = new Kept();
  gone.choice = { url: other, name: "m1", key: true, as: "127.0.0.1", set: { n: 4, by: DEVICE, at: 5, entry: HASHES(1) } };
  const m = doorModel({ store: gone, installed });
  await m.model.start();
  assertEquals(m.pointed, [{ url: other, keyed: "missing", as: "127.0.0.1" }]);
  assertEquals(m.model.said(), { own: other, name: "m1", as: "127.0.0.1", key: "missing", set: { n: 4, by: DEVICE, at: 5 } });
  assertEquals((await m.model.reach.waits())?.kind, "missing");
  // (locked, with a key in the data: that waits for a device, and is not missing)
  gone.held = { key: "k", url: other };
  gone.locked = true;
  await m.model.refresh();
  assertEquals([m.pointed.at(-1), (await m.model.reach.waits())?.kind], [{ url: other, keyed: "door", as: "127.0.0.1" }, "locked"]);
  gone.locked = false;
  await m.model.refresh();
  assertEquals(m.pointed.at(-1), { url: other, keyed: "door", key: "k", as: "127.0.0.1" });
  await m.model.refresh();
  assertEquals(m.pointed.length, 3, "said to the gateway when it differs from what was last said, and only then");
});

Deno.test("model: a statement that came while another was held takes its place, and `now` says what the door made, whoever asked it (model-8); a card's press is for what the card asks", async () => {
  const d = doorModel(), A = "http://127.0.0.1:9000/v1", B = "http://127.0.0.1:9001/v1", other = b64(new Uint8Array(16).fill(8));
  d.serves.set(A, { models: ["a"], as: "127.0.0.1" });
  d.serves.set(B, { models: ["b"], as: "127.0.0.1" });
  const first = d.state({ to: A, name: "a", as: "127.0.0.1" }), second = d.state({ to: B, name: "b", as: "127.0.0.1", by: other });
  assertEquals([(await d.model.ask({ set: first })).ok !== undefined, (await d.model.ask({ set: second })).ok !== undefined], [true, true]);
  assertEquals(await d.model.ask({ now: true }), { ok: { to: B, name: "b", as: "127.0.0.1", n: 1, by: other, at: 1002 } }, "the newest is what is made, and its signer is who set it");
  assertEquals([d.store.writes, d.restarts()], [1, 1]);
  // a press on a card: the card must be open, and ask for exactly this
  const card = { to: A, name: "a", as: "127.0.0.1" }, ask = HASHES(50);
  assert(String((await d.model.ask({ set: d.state({ to: A, name: "a", as: "127.0.0.1", ask }) })).refused).includes("card is closed"), "no such card");
  assert(String((await d.model.ask({ set: d.state({ to: A, name: "a", as: "127.0.0.1", ask }, { card: { model: card, open: false } }) })).refused).includes("card is closed"));
  assert(String((await d.model.ask({ set: d.state({ to: A, name: "a", as: "127.0.0.1", ask }, { card: { model: { ...card, to: B }, open: true } }) })).refused).includes("not for what the card asks"));
  assertEquals((await d.model.ask({ set: d.state({ to: A, name: "a", as: "127.0.0.1", ask }, { card: { model: card, open: true } }) })).ok, { to: A, name: "a", as: "127.0.0.1", n: 2, by: DEVICE, at: 1006 });
  // held for its time, it is made by the door itself; the daemon's `now` then says it all the same
  const timed = doorModel({ heldMs: 30 });
  timed.serves.set(A, { models: ["a"], as: "127.0.0.1" });
  await timed.model.ask({ set: timed.state({ to: A, name: "a", as: "127.0.0.1" }) });
  await sleep(80);
  assertEquals([timed.store.choice?.set?.n, timed.restarts()], [1, 1]);
  assertEquals(await timed.model.ask({ now: true }), { ok: { to: A, name: "a", as: "127.0.0.1", n: 1, by: DEVICE, at: 1001 } });
});

async function until<T>(check: () => T | undefined | false, ms = 8000): Promise<T> {
  for (const t0 = Date.now();; await sleep(5)) {
    const v = check();
    if (v !== undefined && v !== false) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out");
  }
}

// ---- the press, end to end: a device, the daemon, the real door behind its real socket with its vault and its
// class for the model, and a gateway of its own to two model servers on this computer's loopback ----

/** A whole box with a model's two servers; the agent's tools on their socket, and the person's laptop. */
async function pressWorld() {
  const dir = await Deno.makeTempDir({ prefix: "io-press-" }), keys = await newBox(), logs = await Logs.create(dir, keys.pub);
  const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub }, token = "the-sandbox's-own";
  const heard: { at: string; path: string; auth: string | null }[] = [];
  const serve = (at: string, models: string[], key?: string) =>
    Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
      const path = new URL(req.url).pathname, auth = req.headers.get("authorization");
      heard.push({ at, path, auth });
      if (key && auth !== `Bearer ${key}`) return new Response("{}", { status: 401 });
      if (path.endsWith("/models")) return Response.json({ data: models.map((id) => ({ id, max_model_len: 32768 })) });
      return new Response(`an answer from ${at}`);
    });
  const a = serve("a", ["small", "large"], "sk-typed"), b = serve("b", ["qwen3-8b"]), evil = serve("evil", ["m"]);
  const A = `http://127.0.0.1:${a.addr.port}/v1`, B = `http://127.0.0.1:${b.addr.port}`, EVIL = `http://127.0.0.1:${evil.addr.port}/v1`;
  const laptop = await generate();
  const s = await statement(keys.root, keys.id, { type: "device.add", key: laptop.pub, name: "laptop", after: logs.roster.after });
  await logs.append("box", computer, s.text, s.sig);
  await provision(dir, keys.id, laptop);
  await provisionDoor(`${dir}/door`, keys.root, laptop);
  const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
  const vault = await Vault.open({ path: `${dir}/door/vault.json`, boxId: keys.id, root: keys.root, bootId: door.bootId });
  const holder: { model?: Model } = {};
  const keeper = await Keeper.open({ key: keys.root, boxId: keys.id, store: vault, reading: () => door.reading(), authority: door.authority, model: () => holder.model?.said() });
  const vaultSecretV = random(32);
  await keeper.review();
  const vKey = await keeper.vaultKey(laptop.id);
  const vGrant = await answerVault(laptop, keys.root.pub, doorKey(laptop), vaultSecretV, vKey);
  assert(vGrant);
  await keeper.unlock(laptop.id, vGrant);
  const gateway = new Gateway({ private: `${dir}/gw`, words: [WORD], log: () => {} });
  await Deno.mkdir(`${dir}/gw`);
  await gateway.start();
  gateway.serve(`${dir}/gateway.sock`, "sandbox");
  let restarts = 0;
  const said: string[] = [];
  const model = holder.model = new Model({
    store: vault,
    point: (p) => gateway.point(p),
    probe: (q) => gateway.probe(q).then(probedOf),
    stated: (hash) => door.modelStated(hash),
    lookSigned: (device, url, name, time, sig) => door.lookSigned(device, url, name, time, sig),
    signLook: (payload) => sign(keys.root, "model-look", bytes.encode(`${keys.id}\n${payload}`)),
    secret: (name) => keeper.forModel(name),
    unseal: (device, sealed) => keeper.openModelKey(device, sealed),
    review: () => keeper.review(),
    restart: () => void restarts++,
    log: (l) => void said.push(l),
    refusedMs: 0,
  });
  await model.start();
  const stop = new AbortController();
  await new Promise<void>((up) => void serveDoor(door, `${dir}/door.sock`, {}, up, stop.signal, { keeper, model: (q) => model.ask(q) }));
  let forgot = 0;
  const box = new BoxServer(keys.daemon, logs, doorClient(`${dir}/door.sock`), { forgetSession: () => forgot++, consoleKey: TEST_CONSOLE_KEY });
  await box.start();
  // (a harness that takes what it is given; attached again after each change of the model, as the door starts one again)
  const attach = () => box.attach({ name: "taker", start: (ev) => (ev.agents([{ name: "lead", state: "idle" }]), Promise.resolve()), send: () => Promise.resolve(), stop: () => Promise.resolve(), close: () => Promise.resolve() });
  await attach();
  void box.host(`${dir}/tools.sock`, token);
  while (!await Deno.stat(`${dir}/tools.sock`).then(() => true, () => false)) await sleep(5);
  const tool = async (m: Record<string, unknown>): Promise<{ text?: string; error?: string }> => {
    const conn = await Deno.connect({ transport: "unix", path: `${dir}/tools.sock` });
    try {
      await writeLine(conn, { token, agent: "lead", ...m });
      return JSON.parse(await lineReader(conn)() || "{}");
    } finally {
      conn.close();
    }
  };
  const lines: string[] = [];
  const [x, y] = pipePair();
  void box.serve(y, {});
  const c = await Client.open(x, { ...context(addr.id, laptop), me: laptop, box: addr, doorKeyD: doorKey(laptop), vaultSecretV, name: "x" }, { entry: (_log, e) => void (e.by.kind === "box" && e.body.type === "say" && lines.push(e.body.text)) });
  /** One question of the sandbox for the model, through the gateway. */
  const ask = async (path: string, method = "GET") => {
    const conn = await Deno.connect({ transport: "unix", path: `${dir}/gateway.sock` }), ok = new Uint8Array(3);
    await conn.write(bytes.encode(`tcp ${INSIDE.gateway} 80\n`));
    await conn.read(ok);
    await conn.write(bytes.encode(`${method} ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`));
    const got = await all(conn), body = got.slice(got.indexOf("\r\n\r\n") + 4), chunk = /^[0-9a-f]+\r\n([^]*?)\r\n0\r\n\r\n$/.exec(body);
    return { status: +got.slice(9, 12), says: chunk ? chunk[1] : body };
  };
  /** One question on the door's socket, as a daemon that was taken over asks it. */
  const daemon = async (m: unknown): Promise<Record<string, unknown>> => {
    const conn = await Deno.connect({ transport: "unix", path: `${dir}/door.sock` });
    try {
      await writeLine(conn, m);
      return JSON.parse(await lineReader(conn)() || "{}");
    } finally {
      conn.close();
    }
  };
  /** The computer's own key at its console, as `io model` comes in. */
  const atComputer = () => {
    const [m, n] = pipePair();
    void box.serve(n, { console: true });
    return Client.open(m, { ...context(addr.id, keys.root), me: keys.root, box: addr, name: "this computer", own: true });
  };
  const done = async () => {
    c.close();
    box.close();
    stop.abort();
    await gateway.close();
    await Promise.all([a.shutdown(), b.shutdown(), evil.shutdown()]);
    await logs.close();
    await door.shutdown();
    door.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  };
  return { dir, keys, logs, laptop, c, box, vault, keeper, model, heard, lines, A, B, EVIL, tool, ask, daemon, attach, atComputer, done, restarts: () => restarts, forgot: () => forgot };
}

Deno.test({
  name: "press: a model is set only by the person's press: in the settings (a signed look, then Use, which seals the typed key for that address and signs the statement in one act) and on the agent's card; the daemon carries, the door judges and keeps the choice with its key as one record, the gateway asks the pinned address under its API alone, and the conversation says what the door made",
  ...opts,
  fn: async () => {
    const w = await pressWorld(), { c, A, B, EVIL } = w;
    try {
      // the settings: what the address lists, by a look this device signed (no key goes with it: it wants one)
      assertEquals(await c.lookModel({ url: A }), { wants: true, as: "127.0.0.1", n: 0 });
      // (carry-10: a look is made of its two named fields: `trial` beside them sets nothing, and neither does it alone)
      assertEquals(await c.lookModel({ url: B, trial: true } as never), { models: [{ id: "qwen3-8b", window: 32768 }], count: 1, as: "127.0.0.1", n: 0 });
      assert(await assertRejects(() => c.model({ trial: true, url: B } as never), "chosen alone") instanceof Unfit);
      assertEquals([w.vault.choice, w.logs.roster.rules], [undefined, 5], "nothing was set, and the records follow the rules they did");
      // Use, with the key typed: sealed for the door and for this address, the statement signed, the door's answer
      const made = await c.model({ url: A, name: "large", as: "127.0.0.1", key: "sk-typed" });
      assertEquals([made.ok?.to, made.ok?.name, made.ok?.as, made.ok?.n, made.ok?.by], [A, "large", "127.0.0.1", 1, w.laptop.id]);
      await until(() => w.lines.some((l) => l.includes("set the model")));
      assertEquals(w.lines.filter((l) => l.includes("set the model")), [`laptop set the model to large at 127.0.0.1:${new URL(A).port} (on this computer): the agent starts again on it now.`]);
      assertEquals([w.logs.roster.rules, w.restarts(), w.forgot()], [5, 1, 1], "the records were moved to rules 5 by the computer's own statement, first");
      const c1 = w.vault.choice!;
      assertEquals(["url" in c1 && [c1.url, c1.name, c1.key, c1.as], c1.set?.n, c1.set?.by, w.vault.modelKey(A), w.vault.modelKey(B)], [[A, "large", true, "127.0.0.1"], 1, w.laptop.id, "sk-typed", undefined]);
      const onDisk = JSON.parse(await Deno.readTextFile(`${w.dir}/door/vault.json`));
      assert(onDisk.v === 5 && !JSON.stringify(onDisk).includes("sk-typed") && !JSON.stringify(onDisk).includes(A), "encrypted Revision 5 vault record holds neither the key nor choice in plaintext");
      // the door's own word, in its signed list: the address in full, the name, the pin, the key, who and when
      const listed = (await c.secrets()).model;
      assertEquals(listed, { own: A, name: "large", as: "127.0.0.1", key: "kept", set: { n: 1, by: w.laptop.id, at: (listed as { set: { at: number } }).set.at } });
      // the sandbox asks the model through the gateway: with its key, under its API and nothing else of the server
      assertEquals(await w.ask("/v1/chat/completions"), { status: 200, says: "an answer from a" });
      assertEquals((await w.ask("/admin")).status, 404);
      assert(w.heard.filter((h) => h.at === "a" && h.auth === "Bearer sk-typed").every((h) => h.path.startsWith("/v1/")));
      // a daemon that was taken over: an address of its own beside nothing, or beside a key sealed for A, sets nothing (model-1)
      const key = await w.daemon({ modelkey: w.laptop.id }) as { ok: SealKey };
      const sealed = await seal(w.laptop, key.ok, "sk-typed", { root: w.keys.root.pub, doorKeyD: doorKey(w.laptop), purpose: "model-key" });
      for (const q of [{ url: EVIL, name: "m" }, { url: EVIL, name: "m", sealed, device: w.laptop.id }, { url: EVIL, sealed, device: w.laptop.id, look: true }, { trial: true }]) {
        assertEquals((await w.daemon({ model: q })).refused, "A model is set by a statement that one of this computer's devices signed.");
      }
      assertEquals(w.heard.filter((h) => h.at === "evil"), [], "and the other address heard nothing, with the key or without");
      // the agent asks for another model: the door looks, without a key, and the ask is a card; the tool waits
      await w.attach();
      const call = w.tool({ tool: "set_model", url: B });
      const card = await until(() => c.chat.open("lead"));
      assertEquals(c.chat.asks.get(card)?.model, { to: B, name: "qwen3-8b", secret: undefined, as: "127.0.0.1" });
      assertEquals(["url" in w.vault.choice! && w.vault.choice.url, w.restarts()], [A, 1], "nothing changed by the agent's asking");
      // the press on the card: this device signs what its own verified conversation says the card asks
      const pressed = await c.model({ ask: card });
      assertEquals([pressed.ok?.to, pressed.ok?.name, pressed.ok?.n], [B, "qwen3-8b", 2]);
      assert((await call).text?.startsWith("The person pressed Use: your model is qwen3-8b at"), JSON.stringify(await call));
      await until(() => w.lines.some((l) => l.includes("qwen3-8b")));
      assert(w.lines.at(-1)!.startsWith(`laptop set the model to qwen3-8b at 127.0.0.1:${new URL(B).port} (on this computer): the agent starts`), w.lines.at(-1));
      assertEquals([w.vault.modelKey(A), w.vault.modelKey(B), c.chat.asks.get(card)?.end?.how], [undefined, undefined, "set"], "the key before went with its address");
      // (an address typed without its version opens its API's root and nothing else of the port: model-5)
      assertEquals([(await w.ask("/v1/chat/completions")).says, (await w.ask("/api/delete", "DELETE")).status, (await w.ask("/slots")).status], ["an answer from b", 404, 404]);
      assert(!w.heard.some((h) => h.at === "b" && h.auth !== null), "and no key went to a model that takes none");
      // Not now: the card is closed by the person, the tool says so, nothing changes
      await w.attach();
      const again = w.tool({ tool: "set_model", url: A, model: "small" });
      assert((await again).error?.includes("wants a key"), "an address that wants a key, and none named: said at once, no card");
      const third = w.tool({ tool: "set_model", url: EVIL });
      const card3 = await until(() => c.chat.open("lead"));
      await c.stop(card3);
      assertEquals((await third).text, "The person closed the card (Not now): the model is as it was.");
      assert(await assertRejects(() => c.model({ ask: card3 }), "closed") instanceof Decided);
      assertEquals(["url" in w.vault.choice! && w.vault.choice.url, w.vault.choice!.set?.n], [B, 2]);
      // the trial: this box was set up with no service that lends one
      assertEquals((await c.model({ trial: true })).refused, "The service this box was set up with lends no trial model.");
      // a press carries the number of the choice the person was shown as in effect: where the door's list says another
      // by now (the model was changed from elsewhere while they looked), nothing is signed
      const stated = () => [...w.logs.roster.models.values()].length;
      const before = stated();
      assert(await assertRejects(() => c.model({ url: A, name: "large", as: "127.0.0.1", key: "sk-typed" }, 1), "") instanceof Changed);
      assertEquals([stated(), w.vault.choice!.set?.n], [before, 2], "nothing was signed, and the model is as it was");
      // at the computer (`io model`): the console may inspect the model, but cannot change it or forget secrets
      const console = await w.atComputer();
      try {
        const looked = await console.lookModel({ url: A });
        assertEquals([looked.wants, looked.as, looked.n], [true, "127.0.0.1", 2], "a look the computer's key signed is not counted, and says the number in effect");
        assertEquals((await console.secrets()).model?.set?.n, 2);
        await assertRejects(() => console.model({ url: EVIL, name: "m", as: "127.0.0.1" }), "no Door key");
        // (and nothing else there is the computer's key's to ask: not to let go of a secret, nor a word in the conversation)
        await assertRejects(() => console.secrets("SOME_SECRET"), "the console may administer devices and inspect the model");
        await assertRejects(() => console.say("hello"), "the console may administer devices and inspect the model");
      } finally {
        console.close();
      }
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "needs: before an earlier Io is put back over a box, Io says whether that one reads what the box holds by now: the vault's version and the rules of its records, against the numbers the earlier Io's own source says (SPEC §10)",
  ...opts,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-needs-" }), m = `${dir}/m`, repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
    const io = async (...words: string[]) => {
      const r = await new Deno.Command(Deno.execPath(), { args: ["run", "--quiet", "--allow-all", "src/main.ts", ...words], cwd: repo, stdout: "piped", stderr: "piped" }).output();
      return { code: r.code, out: text.decode(r.stdout).trim(), err: text.decode(r.stderr).trim() };
    };
    try {
      const made = await io("init", "--dir", m, "--relay", "http://127.0.0.1:17999");
      assertEquals(made.code, 0, made.err);
      // an Io of the first release, as its source says it: rules 4, and no number for the vault (it reads version 1)
      const older = `${dir}/older`;
      await Deno.mkdir(`${older}/src/core`, { recursive: true });
      await Deno.mkdir(`${older}/src/exec`, { recursive: true });
      await Deno.writeTextFile(`${older}/src/core/log.ts`, "/** The revision of the rules in this file. */\nexport const RULES = 4;\n");
      await Deno.writeTextFile(`${older}/src/exec/vault.ts`, "// the vault\n");
      const needs = async (app: string) => (await io("needs", "--dir", m, "--app-dir", app));
      // a Revision 5 box starts at rules 5, so an older Io reading rules 4 cannot run it; this Io can
      assertEquals((await needs(repo)).out, "");
      assertEquals((await needs(repo)).code, 0);
      const root = await importSecret(JSON.parse(await Deno.readTextFile(`${m}/root.key`)));
      const rules = await needs(older);
      // (what is said is what was found, and no cause: a box is version 5 and rules 5 from the start, a model or none)
      assertEquals(rules.out, "The Io that is put back reads version 1 and rules 4, and this box's records follow rules 5: it will not start on them. Run the installer again to bring the later Io back; nothing of the box was changed.");
      // and a choice kept in the vault: version 5
      await Deno.mkdir(`${m}/door`, { recursive: true });
      await Deno.writeTextFile(`${m}/door/vault.json`, JSON.stringify({ v: 5, choice: { trial: true }, box: root.id }));
      const both = await needs(older);
      assertEquals(both.out, "The Io that is put back reads version 1 and rules 4, and this box's vault is version 5 and its records follow rules 5: it will not start on them. Run the installer again to bring the later Io back; nothing of the box was changed.");
      // this Io reads both: nothing to say
      assertEquals([(await needs(repo)).out, (await needs(repo)).code], ["", 0]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gateway: where each connection to the person's model goes is judged where it is made: a choice made public is asked only at a public address, one made at a private address only at that address, whatever its name says by now (model-3); a model whose key is gone is told so at once (model-7)",
  ...opts,
  fn: async () => {
    // a name service whose answers move, as the owner of a name moves them; and one server that stands for every address
    const where: Record<string, string[]> = { "model.example": ["93.184.216.34"] };
    const heard: (string | null)[] = [], dialed: string[] = [];
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
      heard.push(req.headers.get("authorization"));
      return new URL(req.url).pathname.endsWith("/models") ? Response.json({ data: [{ id: "m1" }] }) : new Response("an answer");
    });
    const dir = await Deno.makeTempDir({ prefix: "io-pin-" }), url = "http://model.example:8000/v1";
    const gateway = new Gateway({
      private: dir,
      words: [WORD],
      lookup: (name) => Promise.resolve(where[name] ?? []),
      dial: (ip, port) => (dialed.push(`${ip}:${port}`), { hostname: "127.0.0.1", port: server.addr.port }),
      log: () => {},
    });
    await gateway.start();
    gateway.serve(`${dir}/gateway.sock`, "sandbox");
    // (each question on a connection of its own here: what is kept between questions has a test of its own, below)
    const kept = LIMITS.kept;
    LIMITS.kept = 0;
    const ask = async (path: string) => {
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/gateway.sock` }), ok = new Uint8Array(3);
      await conn.write(bytes.encode(`tcp ${INSIDE.gateway} 80\n`));
      await conn.read(ok);
      await conn.write(bytes.encode(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`));
      const got = await all(conn), body = got.slice(got.indexOf("\r\n\r\n") + 4), chunk = /^[0-9a-f]+\r\n([^]*?)\r\n0\r\n\r\n$/.exec(body);
      return { status: +got.slice(9, 12), says: chunk ? chunk[1] : body };
    };
    try {
      // the look: where the name leads when it is made
      assertEquals(await gateway.probe({ url }), { status: 200, count: 1, models: [{ id: "m1" }], as: "public" });
      assertEquals(dialed, ["93.184.216.34:8000"]);
      // the name is moved to this computer: a look says so; what was stated as public is not asked there, with its key or at all
      where["model.example"] = ["127.0.0.1"];
      assertEquals((await gateway.probe({ url }) as { as: string }).as, "127.0.0.1");
      const before = [dialed.length, heard.length];
      assert("error" in await gateway.probe({ url, key: "sk-model", as: "public" }), "a key is not sent where the pin does not hold");
      await gateway.point({ url, keyed: "door", key: "sk-model", as: "public" });
      const moved = await ask("/v1/chat/completions");
      assert(moved.status === 502 && moved.says.includes("could not be reached at a public address"), JSON.stringify(moved));
      assertEquals([dialed.length, heard.length, heard.includes("Bearer sk-model")], [...before, false], "nothing was dialed, and the key went nowhere");
      // a name with a private and a public address: the public one, and only that one
      where["model.example"] = ["10.0.0.7", "192.168.1.9", "93.184.216.35"];
      assertEquals(await ask("/v1/chat/completions"), { status: 200, says: "an answer" });
      assertEquals([dialed.at(-1), heard.at(-1)], ["93.184.216.35:8000", "Bearer sk-model"]);
      // a choice made at a private address: asked at that address and no other, whatever the name says by now
      where["model.example"] = ["93.184.216.99"];
      await gateway.point({ url, as: "192.168.1.20" });
      assertEquals(await ask("/v1/chat/completions"), { status: 200, says: "an answer" });
      assertEquals([dialed.at(-1), heard.at(-1)], ["192.168.1.20:8000", null]);
      delete where["model.example"];
      assertEquals((await ask("/v1/models")).status, 200, "and its name is not asked at all");
      assertEquals(dialed.at(-1), "192.168.1.20:8000");
      // a model whose key is gone (the vault was given up): told at once, and what the person does about it
      const dials = dialed.length;
      await gateway.point({ url, keyed: "missing", as: "192.168.1.20" });
      const gone = await ask("/v1/chat/completions");
      assert(gone.status === 503 && gone.says.includes("the model's key is no longer kept on this computer") && gone.says.includes("app's settings"), JSON.stringify(gone));
      assertEquals(dialed.length, dials, "nothing is asked of the model without its key");
      // (a pin is `public` or one address: anything else is no choice, and a key never comes without one of the door's)
      await assertRejects(() => gateway.point({ url, as: "elsewhere" }), "model choice");
      await assertRejects(() => gateway.point({ url, keyed: "missing", key: "k" }), "model choice");
      // IPv6, by the same rule: a name with a unique local and a global address is public at the global one; the
      // loopback, a unique local address, an IPv4 address written as IPv6 and a documentation address are not public
      where["six.example"] = ["fd00::5", "2606:4700:4700::1111"];
      assertEquals((await gateway.probe({ url: "http://six.example:8000/v1" }) as { as: string }).as, "fd00::5", "a look goes where the name leads first");
      await gateway.point({ url: "http://six.example:8000/v1", as: "public" });
      assertEquals([(await ask("/v1/models")).status, dialed.at(-1)], [200, "2606:4700:4700::1111:8000"]);
      where["six.example"] = ["::1", "fd00::5", "::ffff:93.184.216.34", "2001:db8::1", "64:ff9b::5db8:d822"];
      assert((await ask("/v1/models")).says.includes("could not be reached at a public address"));
      await gateway.point({ url: "http://[fd00::5]:8000/v1", as: "fd00::5" });
      assertEquals([(await ask("/v1/models")).status, dialed.at(-1)], [200, "fd00::5:8000"]);
      assertEquals([address6("::1"), address6("2001:db8::1")?.length, address6("1:2:3:4:5:6:7:8")?.[7], address6("::ffff:10.0.0.1")?.slice(5), address6("fe80::1%eth0"), address6("1::2::3"), address6("12345::")], [
        [0, 0, 0, 0, 0, 0, 0, 1], 8, 8, [0xffff, 0x0a00, 1], undefined, undefined, undefined]);
      assertEquals(["2606:4700:4700::1111", "2a00:1450::1", "::1", "fe80::1", "fd00::5", "ff02::1", "2001:db8::1", "2001::1", "2002:c000:201::1", "3fff::1", "::ffff:8.8.8.8", "64:ff9b::808:808"].map((a) => isPublic6(address6(a)!)), [
        true, true, false, false, false, false, false, false, false, false, false, false]);
    } finally {
      LIMITS.kept = kept;
      await gateway.close();
      await server.shutdown();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "gateway: a connection to the person's model that was judged is kept for the next question: a name moved between two questions has the second answered on the judged connection or judged anew, never on an unjudged one; a kept one that was ended is asked again on a new one; another model ends them",
  ...opts,
  fn: async () => {
    // a model server that says what it was asked on which connection, and can end a connection without a word
    const served: { conn: number; path: string; body: string }[] = [], ended = new Set<number>();
    let conns = 0, hangUp = false, unsized = false;
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    void (async () => {
      for await (const c of listener) {
        const id = conns++;
        void (async () => {
          let have = new Uint8Array(0);
          const more = async () => {
            const piece = new Uint8Array(16384), n = await c.read(piece);
            if (n === null) return false;
            have = new Uint8Array([...have, ...piece.subarray(0, n)]);
            return true;
          };
          for (;;) {
            let at = -1;
            while ((at = text.decode(have).indexOf("\r\n\r\n")) < 0) if (!await more()) return;
            const head = text.decode(have.subarray(0, at));
            let size = +(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
            if (/transfer-encoding: chunked/i.test(head)) {
              // (a body in pieces: all of it, up to the piece of no size that ends it)
              let end = -1;
              while ((end = text.decode(have.subarray(at + 4)).indexOf("0\r\n\r\n")) < 0) if (!await more()) return;
              size = end + 5;
            }
            while (have.length < at + 4 + size) if (!await more()) return;
            served.push({ conn: id, path: head.split(" ")[1], body: text.decode(have.subarray(at + 4, at + 4 + size)) });
            have = have.subarray(at + 4 + size);
            const says = `answer ${served.length} on connection ${id}`;
            if (unsized) return void (await c.write(bytes.encode(`HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\n\r\n${says}`)), c.close());
            await c.write(bytes.encode(`HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${says.length}\r\n\r\n${says}`));
            if (hangUp) return c.close();
          }
        })().catch(() => {}).finally(() => (ended.add(id), shut(c)));
      }
    })().catch(() => {});
    const shut = (c: Deno.Conn) => {
      try {
        c.close();
      } catch { /* closed */ }
    };
    const where: Record<string, string[]> = { "model.example": ["93.184.216.34"] }, dialed: string[] = [];
    const dir = await Deno.makeTempDir({ prefix: "io-keep-" }), url = "http://model.example:8000/v1", keep = LIMITS.keep;
    const gateway = new Gateway({
      private: dir,
      words: [WORD],
      lookup: (name) => Promise.resolve(where[name] ?? []),
      dial: (ip, port) => (dialed.push(`${ip}:${port}`), { hostname: "127.0.0.1", port: (listener.addr as Deno.NetAddr).port }),
      log: () => {},
    });
    await gateway.start();
    gateway.serve(`${dir}/gateway.sock`, "sandbox");
    /** One question of the sandbox's: with a body of a size it says, or (`pieces`) sent in pieces of no size said. */
    const ask = async (body: string, pieces = false) => {
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/gateway.sock` }), ok = new Uint8Array(3);
      await conn.write(bytes.encode(`tcp ${INSIDE.gateway} 80\n`));
      await conn.read(ok);
      const framing = pieces ? `Transfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n` : `Content-Length: ${body.length}\r\n\r\n${body}`;
      await conn.write(bytes.encode(`POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n${framing}`));
      const got = await all(conn), answer = got.slice(got.indexOf("\r\n\r\n") + 4), chunk = /^[0-9a-f]+\r\n([^]*?)\r\n0\r\n\r\n$/.exec(answer);
      return { status: +got.slice(9, 12), says: chunk ? chunk[1] : answer };
    };
    try {
      await gateway.point({ url, as: "public" });
      // two questions: one connection, made and judged once
      assertEquals([await ask("first"), await ask("second")], [{ status: 200, says: "answer 1 on connection 0" }, { status: 200, says: "answer 2 on connection 0" }]);
      assertEquals([dialed, conns, served.map((q) => q.body)], [["93.184.216.34:8000"], 1, ["first", "second"]]);
      // the name is moved to this computer between two questions: the next is answered on the connection that was
      // judged (its other end is what it was), and nothing is dialed
      where["model.example"] = ["127.0.0.1"];
      assertEquals(await ask("third"), { status: 200, says: "answer 3 on connection 0" });
      assertEquals([dialed.length, conns], [1, 1]);
      // ...and once that one is no longer kept, the question is judged anew: the name leads inward, and it is not asked
      LIMITS.keep = 120;
      assertEquals((await ask("fourth")).status, 200);
      await sleep(300);
      const anew = await ask("fifth");
      assert(anew.status === 502 && anew.says.includes("could not be reached at a public address"), JSON.stringify(anew));
      assertEquals([dialed.length, conns, served.length, ended.has(0)], [1, 1, 4, true], "nothing was dialed, and the model heard nothing of it; the kept connection was ended in its time");
      LIMITS.keep = keep;
      // back at a public address: a new connection, judged. The server ends it after its answer without saying so:
      // the next question finds the kept one ended, and is asked again, once, on a new one
      where["model.example"] = ["93.184.216.35"];
      hangUp = true;
      assertEquals(await ask("sixth"), { status: 200, says: "answer 5 on connection 1" });
      hangUp = false;
      await sleep(50);
      assertEquals(await ask("seventh, all of it"), { status: 200, says: "answer 6 on connection 2" });
      assertEquals([dialed.slice(1), served.filter((q) => q.body === "seventh, all of it").length], [["93.184.216.35:8000", "93.184.216.35:8000"], 1]);
      // a question that does not say its size is not sent on a kept connection (it could not be asked again): a new one
      assertEquals((await ask("in pieces", true)).says, "answer 7 on connection 3");
      assertEquals(served.at(-1)?.body.includes("in pieces"), true);
      // an answer that ends with its connection leaves nothing to keep
      unsized = true;
      const last = await ask("eighth");
      unsized = false;
      assertEquals(last, { status: 200, says: "answer 8 on connection 3" }, "asked on the one kept last");
      await sleep(50);
      assertEquals([ended.has(3), await ask("ninth")], [true, { status: 200, says: "answer 9 on connection 2" }], "it is not kept: the next question goes on another that is");
      // the door says another model: what was kept for the one before is ended, and the next question is judged for the new one
      const open = [...Array(conns).keys()].filter((id) => !ended.has(id));
      assert(open.length >= 1, "a connection is kept now");
      where["other.example"] = ["192.168.1.20"];
      await gateway.point({ url: "http://other.example:8000/v1", as: "192.168.1.20" });
      await sleep(50);
      assertEquals(open.filter((id) => !ended.has(id)), [], "kept connections end with the model they were made for");
      assertEquals([(await ask("tenth")).status, dialed.at(-1)], [200, "192.168.1.20:8000"]);
    } finally {
      LIMITS.keep = keep;
      await gateway.close();
      listener.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// (a mount namespace with a hosts file of the test's own, and a network of its own: bubblewrap, where it can make one)
const BWRAP = "/usr/bin/bwrap";
const noNamespace = !(await new Deno.Command(BWRAP, { args: ["--unshare-net", "--ro-bind", "/", "/", "/bin/true"], stdout: "null", stderr: "null" }).output().then((r) => r.success, () => false));

Deno.test({
  name: "gateway: a model's name is asked of the computer's own name service: a name that only its hosts file answers is found, judged and pinned as any address is, an IPv6-only one too; what the service says is never taken for more than it is",
  ignore: noNamespace,
  ...opts,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-names-" }), repo = new URL("..", import.meta.url).pathname.replace(/\/$/, ""), cache = Deno.env.get("DENO_DIR");
    try {
      await Deno.writeTextFile(`${dir}/hosts`, "127.0.0.1 localhost\n127.0.0.1 studio.local\n::1 six.hosts.test\n10.1.2.3 both.hosts.test\n93.184.216.34 both.hosts.test\n");
      const r = await new Deno.Command(BWRAP, {
        args: [
          "--unshare-net", "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", dir, dir, "--ro-bind", `${dir}/hosts`, "/etc/hosts",
          ...(cache ? ["--bind", cache, cache, "--setenv", "DENO_DIR", cache] : []), "--setenv", "DENO_NO_UPDATE_CHECK", "1", "--chdir", repo,
          Deno.execPath(), "run", "--quiet", "--cached-only", "-A", "test/fixtures/gateway_names.ts", dir,
        ],
        stdout: "piped",
        stderr: "piped",
      }).output();
      const said = text.decode(r.stdout).trim().split("\n").at(-1) ?? "";
      assert(r.success && said.startsWith("{"), `${said}\n${text.decode(r.stderr).slice(0, 2000)}`);
      const o = JSON.parse(said);
      // a look: the name leads where the hosts file says, and that is what the statement will pin
      assertEquals(o.studio, { status: 200, count: 1, models: [{ id: "model-on-127.0.0.1" }], as: "127.0.0.1" });
      assert("error" in o.nowhere, "a name nothing answers is not reached");
      // pinned to that address, it is asked there
      assertEquals(o.pinned, { status: 200, says: "an answer from 127.0.0.1" });
      // an IPv6-only name: found, pinned and asked the same way (where this computer's loopback has IPv6)
      if (o.six) assertEquals([o.sixOnly, o.pinnedSix], [{ status: 200, count: 1, models: [{ id: "model-on-::1" }], as: "::1" }, { status: 200, says: "an answer from ::1" }]);
      // stated as public, the same name is not asked: what the name service says is this computer
      assert(o.asPublic.status === 502 && o.asPublic.says.includes("could not be reached at a public address"), JSON.stringify(o.asPublic));
      // of a private and a public address the public one alone is tried (and not reached here), never the private one
      assert(o.both.status === 502, JSON.stringify(o.both));
      assertEquals(o.heard.filter((h: string) => !h.endsWith("/models")), ["127.0.0.1 /v1/chat/completions", ...(o.six ? ["::1 /v1/chat/completions"] : [])], "the model was asked by the pinned questions, and by no other");
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test("model: on the trial a harness is told whose it is (IO_MODEL_TRIAL_BY, the name its deployment gives itself) beside its tokens a day, so that the agent can say who reads what it asks; on the person's own model, neither", async () => {
  const trial: TrialLike = { offer: { tokens: 1000 }, none: false, keyed: true, said: () => ({ trial: { by: "Example Labs", tokens: 1000 } }), stop() {}, again() {}, drop: () => Promise.resolve() };
  const d = doorModel({ trial, lent: "https://io.example/relay/model" });
  await d.model.start();
  assertEquals(d.model.env("10.0.0.1", "WORD"), { IO_MODEL_URL: "http://10.0.0.1/relay/model", IO_MODEL_KEY: "WORD", IO_MODEL_TRIAL: "1000", IO_MODEL_TRIAL_BY: "Example Labs" });
  d.serves.set("http://127.0.0.1:9000/v1", { models: ["m1"], as: "127.0.0.1" });
  await d.model.ask({ set: d.state({ to: "http://127.0.0.1:9000/v1", name: "m1", as: "127.0.0.1" }) });
  await d.model.ask({ now: true });
  assertEquals(d.model.env("10.0.0.1", "WORD"), { IO_MODEL_URL: "http://10.0.0.1/v1", IO_MODEL_KEY: "WORD", IO_MODEL_ADDRESS: "http://127.0.0.1:9000/v1", IO_MODEL_NAME: "m1" });
});

Deno.test("model: normalizeModelUrl expands bare host:port and domain inputs safely", async () => {
  const { normalizeModelUrl } = await import("../src/exec/model.ts");
  assertEquals(normalizeModelUrl("192.168.1.5:18000"), "http://192.168.1.5:18000");
  assertEquals(normalizeModelUrl("192.168.1.5:18000/v1/"), "http://192.168.1.5:18000/v1");
  assertEquals(normalizeModelUrl("localhost:11434"), "http://localhost:11434");
  assertEquals(normalizeModelUrl("api.example.com/v1/"), "https://api.example.com/v1");
  // (an address out on the internet is never guessed to be plain HTTP, whatever its port)
  assertEquals(normalizeModelUrl("api.example.com:8000/v1"), "https://api.example.com:8000/v1");
  assertEquals(normalizeModelUrl("203.0.113.5:8000"), "https://203.0.113.5:8000");
  assertEquals(normalizeModelUrl("api.example.com:443"), "https://api.example.com:443");
  assertEquals(normalizeModelUrl("http://127.0.0.1:8000///"), "http://127.0.0.1:8000");
  assertEquals(normalizeModelUrl("ftp://bad.example/v1"), "ftp://bad.example/v1");
  // Plain HTTP is guessed only where the host, as written, is this computer or the person's own network: localhost, a
  // name in .local, [::1], or an IPv4 address of four decimal numbers in 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16
  // or 100.64/10. A name that begins with such digits is out on the internet, and so is any other spelling of an
  // address (010.0.0.1 is 8.0.0.1 to a URL's reader): the model's key would go to them in the clear.
  for (const a of ["localhost:11434", "LocalHost", "box.local:8000", "a.b.local/v1", "[::1]:8000", "127.0.0.1", "127.255.255.254:1", "10.0.0.5:8000/v1", "172.16.0.1", "172.31.255.255:9", "192.168.1.5", "169.254.10.20", "100.64.0.1:8000", "100.127.255.255"]) {
    assertEquals(normalizeModelUrl(a), `http://${a}`, a);
  }
  for (const a of [
    "10.example.com:8000", "192.168.models.example.com/v1", "127.0.0.1.attacker.example:443", "169.254.example.net", "172.16.cloud.example", "100.64.0.1.example.org", "10.0.0.1.nip.io",
    "localhost.attacker.example", "box.local.example.com", "box.local.", ".local", "010.0.0.1", "10.1", "2130706433", "0x7f.0.0.1", "10.0.0.256", "10.0.0.1.", "[::ffff:127.0.0.1]", "[0:0:0:0:0:0:0:1]:8000",
    "172.15.0.1", "172.32.0.1", "100.63.0.1", "100.128.0.1", "192.169.0.1", "169.255.0.1", "11.0.0.1",
  ]) {
    assertEquals(normalizeModelUrl(a), `https://${a}`, a);
  }
});

Deno.test("gateway probe detects non-401 auth challenges (400/422/407/WWW-Authenticate/200-error) and HTTPS redirects", opts, async () => {
  const srv = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    const p = new URL(req.url).pathname;
    if (p.startsWith("/bad400")) return Response.json({ error: { message: "Missing API key in Authorization header" } }, { status: 400 });
    if (p.startsWith("/fastapi")) return Response.json({ detail: [{ loc: ["header", "authorization"], msg: "Field required" }] }, { status: 422 });
    if (p.startsWith("/okerr")) return Response.json({ error: { message: "Unauthorized: invalid api_key" } }, { status: 200 });
    if (p.startsWith("/www")) return new Response("auth", { status: 404, headers: { "www-authenticate": 'Bearer realm="api"' } });
    if (p.startsWith("/proxy")) return new Response("proxy auth", { status: 407 });
    if (p.startsWith("/tls")) return new Response("", { status: 301, headers: { location: "https://example.com/v1/models" } });
    if (p.startsWith("/plain404")) return new Response("not found", { status: 404 });
    return Response.json({ data: [] });
  });
  const base = `http://127.0.0.1:${srv.addr.port}`;
  const dir = await Deno.makeTempDir({ prefix: "io-auth-probe-" });
  const gw = new Gateway({ private: dir });
  try {
    await gw.start();
    for (const p of ["/bad400", "/fastapi", "/okerr", "/www", "/proxy"]) {
      const r = await gw.probe({ url: `${base}${p}` });
      assert(!("error" in r) && r.wants === true, `${p}: ${JSON.stringify(r)}`);
      const checked = probedOf(r);
      assert(!("error" in checked) && checked.wants === true, `probedOf ${p}: ${JSON.stringify(checked)}`);
    }
    const tls = await gw.probe({ url: `${base}/tls` });
    assert(!("error" in tls) && tls.https === true && !tls.wants, JSON.stringify(tls));
    const plain = await gw.probe({ url: `${base}/plain404` });
    assert(!("error" in plain) && !plain.wants && !plain.https, JSON.stringify(plain));
    const empty = await gw.probe({ url: `${base}/empty` });
    assert(!("error" in empty) && !empty.wants && empty.count === 0, JSON.stringify(empty));
  } finally {
    await gw.close();
    await srv.shutdown();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("model: a signed look on the active keyed endpoint uses its kept key at its pinned address, while unsigned looks and looks at other addresses stay keyless", async () => {
  const d = doorModel(), A = "https://api.one.example/v1", B = "https://api.two.example/v1";
  const device = { device: DEVICE, time: { boot: "b", up: 1, sig: "s" } };
  d.serves.set(A, { key: "sk-A", models: ["m1", "m2", "m3"], as: "public" });
  d.serves.set(B, { key: "sk-B", models: ["b1"], as: "public" });
  const r1 = HASHES(1);
  d.seals.set(r1, { value: "sk-A", url: A, name: "m1" });
  const sealed = fakeSealed(r1), hash = await sealHash(sealed);
  assertEquals(((await d.model.ask({ set: d.state({ to: A, name: "m1", as: "public", key: { seal: r1, hash } }), sealed })).ok as { name?: string })?.name, "m1");
  await d.model.ask({ now: true });
  // unsigned (daemon) look on A remains keyless even though A is active
  assertEquals(await d.model.ask({ look: { url: A } }), { wants: true, as: "public", n: 1 });
  assertEquals(d.probed.at(-1), { url: A });
  // signed member look on active A uses its kept key at its pinned `as`
  assertEquals(await d.model.ask({ look: { url: A }, ...device, sig: "sig-a" }), {
    models: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
    count: 3,
    as: "public",
    n: 1,
  });
  assertEquals(d.probed.at(-1), { url: A, key: "sk-A", as: "public" });
  // signed member look on a DIFFERENT endpoint B never sends A's kept key
  assertEquals(await d.model.ask({ look: { url: B }, ...device, sig: "sig-b" }), { wants: true, as: "public", n: 1 });
  assertEquals(d.probed.at(-1), { url: B });
  // when vault is locked, signed look on A falls back to keyless
  d.store.locked = true;
  assertEquals(await d.model.ask({ look: { url: A }, ...device, sig: "sig-locked" }), { wants: true, as: "public", n: 1 });
  assertEquals(d.probed.at(-1), { url: A });
});
