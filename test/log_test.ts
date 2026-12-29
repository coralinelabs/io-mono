// The log's promises. The box log holds everything a key signs, and each statement counts only if its signer is in at
// that very point; it cannot be replayed, moved to another box, or read in two ways. The chat holds what was said and
// what the door did, and only the door's own signature makes a start, a result or a refusal. The rules use no clock.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { utf8 } from "../src/core/bytes.ts";
import { certify, checkPublic, fingerprint, fingerprintOf, generate as freshIdentity, idOf, sign, typedFingerprint, verify } from "../src/core/keys.ts";
import {
  addressees,
  type Author,
  type Body,
  Chat,
  cleanName,
  covers,
  GRANT_MINUTES,
  makeEntry,
  MAX_KEY_STATEMENT,
  parseEntry,
  parseStatement,
  Roster,
  RulesError,
  signCheckpoint,
  signRunning,
  signDoor,
  spell,
  standing,
  statement,
  STEPS,
  verifyCheckpoint,
  verifyRunning,
} from "../src/core/log.ts";
import { rootTrusted } from "../src/exec/door.ts";
import { computer, genesisOf, lead, newBox as freshBox, TIME, world as freshWorld, you } from "./world.ts";
import type { ModelKey } from "../src/core/log.ts";

// Each case gets new folds and distinct parties. Reuse their keys between cases.
const boxFixtures: ReturnType<typeof freshBox>[] = [];
const deviceFixtures: ReturnType<typeof freshIdentity>[] = [];
let boxIndex = 0, deviceIndex = 0;
const newBox = () => {
  const index = boxIndex++;
  return boxFixtures[index] ??= freshBox();
};
const generate = () => {
  const index = deviceIndex++;
  return deviceFixtures[index] ??= freshIdentity();
};
const world = () => freshWorld(newBox(), generate);
const test = (name: string, run: () => void | Promise<void>) => Deno.test(name, () => {
  boxIndex = 0;
  deviceIndex = 0;
  return run();
});

test("log: a box's records start from the computer's own key, which vouches for the whole of the daemon's", async () => {
  const b = await newBox();
  const start = async (body: unknown, id = b.id) => {
    const r = await Roster.create(id);
    await r.apply(await makeEntry(r.head, 0, { kind: "box" }, JSON.stringify(body)));
    return r;
  };
  const r = await start(genesisOf(b.pub));
  assertEquals(r.root?.id, b.id);
  assertEquals(r.box?.sign, b.daemon.pub.sign);
  // a list that starts from another key is another box's; a daemon key the computer's key did not vouch for is nobody's
  const other = await newBox();
  await assertRejects(() => start(genesisOf(other.pub)), "another box");
  await assertRejects(() => start({ ...genesisOf(b.pub), box: other.daemon.pub }), "bad genesis");
  await assertRejects(async () => start({ ...genesisOf(b.pub), cert: await certify(other.root, b.daemon.pub) }), "bad genesis");
  // the computer's own key never answers the network itself
  await assertRejects(() => certify(b.root, b.root.pub), "keys must differ");
  await assertRejects(() => start({ ...genesisOf(b.pub), box: b.root.pub }), "bad genesis");
  // nor does it vouch for half a key: the same signing key with another key to dial is not the daemon it vouched for
  const half = { ...b.daemon.pub, agree: other.daemon.pub.agree };
  await assertRejects(() => start({ ...genesisOf(b.pub), box: half }), "bad genesis");
  await assertRejects(() => start({ ...genesisOf(b.pub), extra: 1 }), "fields are not the ones of its kind");
});

test("log: key-bearing statements allow 12 KiB and genesis allows 24 KiB", async () => {
  const w = await world(), device = await generate();
  const body = { type: "device.add", key: device.pub, name: "", after: w.roster.after } as const;
  const name = "x".repeat(MAX_KEY_STATEMENT - spell(body).length);
  assert(parseStatement(spell({ ...body, name })));
  assert(!parseStatement(spell({ ...body, name: name + "x" })));
  const genesis = genesisOf(w.box.pub);
  assert(genesis.type === "genesis");
  const roster = await Roster.create(w.box.id);
  const prefix = spell({ ...genesis, cert: "" }).length;
  const oversized = spell({ ...genesis, cert: "A".repeat(2 * MAX_KEY_STATEMENT - prefix + 1) });
  const entry = await makeEntry(roster.head, 0, { kind: "box" }, oversized);
  assertEquals(entry.hash.length, 86);
  await assertRejects(() => roster.apply(entry), "statement too long");
});

test("log: records under other rules are told from broken ones by their revision, read before anything else", async () => {
  const b = await newBox(), w = await world();
  const first = async (body: unknown) => {
    const r = await Roster.create(b.id);
    await r.apply(await makeEntry(r.head, 0, { kind: "box" }, JSON.stringify(body)));
  };
  assert(await assertRejects(() => first({ ...genesisOf(b.pub), v: 1 }), "rules 1") instanceof RulesError);
  assert(await assertRejects(() => first({ ...genesisOf(b.pub), v: 3 }), "rules 3") instanceof RulesError);
  // (which side is behind is said: records from an earlier Io are not something to "update")
  assert((await assertRejects(() => first({ ...genesisOf(b.pub), v: 3 }), "made anew")).message.includes("earlier Io"));
  // whatever else a later revision puts into its first entry, a reader of these rules says "update", not "broken"
  assert(await assertRejects(() => first({ type: "genesis", v: 7, made: "elsewhere", root: 7 }), "rules 7") instanceof RulesError);
  assert((await assertRejects(() => first({ type: "genesis", v: 7, made: "elsewhere", root: 7 }), "update it")) instanceof RulesError);
  // only the computer itself moves its records to other rules, and only onward
  const laptop = await w.device("laptop");
  await assertRejects(() => w.state(laptop, { type: "rules", v: 6 }), "only the computer itself");
  await assertRejects(() => w.state(w.box.root, { type: "rules", v: 3 }), "bad rules");
  await assertRejects(() => w.state(w.box.root, { type: "rules", v: 4 }), "bad rules");
  assertEquals(w.roster.rules, 5);
  await assertRejects(() => w.state(w.box.root, { type: "rules", v: 5 }), "bad rules");
  // rules 6 is supported by this Io (gates unix:// endpoints and history.reset)
  await w.state(w.box.root, { type: "rules", v: 6 });
  assertEquals(w.roster.rules, 6);
  // to rules it does not: it stops there, whatever else the entry holds
  const on = await statement(w.box.root, w.box.id, { type: "rules", v: 7 });
  const put = async (t: string, sig: string) => await w.roster.apply(await makeEntry(w.roster.head, w.roster.seq + 1, computer, t, sig));
  assert(await assertRejects(() => put(on.text, on.sig), "rules 7") instanceof RulesError);
  // with whatever else the new rules put in that entry: it is theirs to read
  const more = JSON.stringify({ ...JSON.parse(on.text), chat: 12, anything: ["the new rules", "say"] });
  const sig = await sign(w.box.root, "statement", utf8.encode(`${w.box.id}\nbox\n${more}`));
  assert(await assertRejects(() => put(more, sig), "rules 7") instanceof RulesError);
});

test("log: a statement names the box's model only under rules 5, signed by a device or the computer's key, in its one form; whether it is made is the door's to judge (SPEC §18)", async () => {
  const w = await world(), laptop = await w.device("laptop"), HASH = "A".repeat(86);
  const model = (more: Record<string, unknown> = {}) => ({ type: "model", n: 1, to: "http://127.0.0.1:8000/v1", name: "qwen3-8b", as: "127.0.0.1", at: 5, time: TIME, after: w.roster.after, ...more }) as Body;
  const first = await w.state(laptop, model());
  assertEquals(w.roster.models.get(first.hash), { hash: first.hash, seq: first.seq, by: laptop.id, n: 1, to: "http://127.0.0.1:8000/v1", name: "qwen3-8b", key: undefined, as: "127.0.0.1", ask: undefined, at: 5, time: TIME, after: w.roster.after });
  // each of its keys, in its one form; the trial alone; a card's hash; the computer's own key, at the computer
  for (const key of [{ secret: "OPENROUTER", request: HASH }, { seal: HASH, hash: HASH }, { kept: true }] as ModelKey[]) assertEquals(w.roster.models.get((await w.state(laptop, model({ key }))).hash)?.key, key);
  assertEquals(w.roster.models.get((await w.state(laptop, { type: "model", n: 7, to: "trial", ask: HASH, at: 5, time: TIME, after: w.roster.after })).hash)?.to, "trial");
  assertEquals(w.roster.models.get((await w.state(w.box.root, model({ n: 2 }))).hash)?.by, w.box.id);
  // (the same number twice is the log's to hold: which one is made, and that one is made once, is the door's to say)
  await w.state(laptop, model());
  const no = async (more: Record<string, unknown>, why: string) => void await assertRejects(() => w.state(laptop, model(more)), why);
  await no({ n: 0 }, "carries its number");
  await no({ to: "ftp://x" }, "not a model's address");
  await no({ to: "http://127.0.0.1:8000/v1/" }, "not a model's address");
  await no({ to: "http://user:pw@host/v1" }, "not a model's address");
  await no({ as: undefined }, "what its address was looked at as");
  await no({ as: "somewhere" }, "what its address was looked at as");
  await no({ name: " padded " }, "bad name");
  for (const key of [{}, { secret: "lower", request: HASH }, { secret: "KEY" }, { seal: HASH }, { kept: false }, { kept: true, secret: "KEY" }, "kept"]) await no({ key }, "bad key of a model");
  await no({ ask: "short" }, "bad card");
  await no({ time: { boot: "x" } }, "running time");
  await no({ after: "A".repeat(86) }, "older device list");
  await assertRejects(() => w.state(laptop, { type: "model", n: 1, to: "trial", name: "x", at: 5, time: TIME, after: w.roster.after } as Body), "named alone");
  // (as it is stored: a field more than its kind has, or its fields in another order, is no statement)
  const odd = JSON.stringify({ type: "model", n: 1, to: "trial", more: 1, at: 5, time: TIME, after: w.roster.after });
  await assertRejects(async () => void await w.stored(you(laptop), odd, await sign(laptop, "statement", utf8.encode(`${w.box.id}\nbox\n${odd}`))), "fields are not the ones of its kind");
  // a key that is not in states nothing; a removed device's statement made before it left stays what it was
  const stranger = await generate();
  await assertRejects(() => w.state(stranger, model()), "");
  assertEquals(w.roster.models.size, 7);
});

test("log: the person's own agent asks for the box's model in the conversation, a card that the box's word closes once, or the person's stop or words (SPEC §18)", async () => {
  const w = await world(), laptop = await w.device("laptop");
  const ask = await w.chatLog(lead, { type: "model.ask", to: "http://192.168.1.20:11434", name: "qwen3:8b", secret: "MODEL_KEY", as: "192.168.1.20" });
  assertEquals([w.chat.open("lead"), w.chat.asks.get(ask.hash)?.model], [ask.hash, { to: "http://192.168.1.20:11434", name: "qwen3:8b", secret: "MODEL_KEY", as: "192.168.1.20" }]);
  // only the person's own agent asks it, and only in its one form
  await assertRejects(() => w.chatLog({ kind: "agent", name: "lead/helper" }, { type: "model.ask", to: "trial" }), "only the person's own agent");
  await assertRejects(() => w.chatLog(you(laptop), { type: "model.ask", to: "trial" }), "only the person's own agent");
  await assertRejects(() => w.chatLog(lead, { type: "model.ask", to: "http://x/v1" }), "what its address was looked at as");
  await assertRejects(() => w.chatLog(lead, { type: "model.ask", to: "trial", secret: "KEY" }), "named alone");
  // that the door made it is the box's to say, of a card that is open, once
  await assertRejects(() => w.chatLog(you(laptop), { type: "model.set", ask: ask.hash, device: laptop.id }), "the box's to say");
  const set = await w.chatLog({ kind: "box" }, { type: "model.set", ask: ask.hash, device: laptop.id });
  assertEquals([w.chat.asks.get(ask.hash)?.end, w.chat.open("lead")], [{ how: "set", seq: set.seq, device: laptop.id }, undefined]);
  await assertRejects(() => w.chatLog({ kind: "box" }, { type: "model.set", ask: ask.hash, device: laptop.id }), "set without a model that is asked for");
  // Not now: a stop of the card; and the person's own words close one as they close a question
  const second = await w.chatLog(lead, { type: "model.ask", to: "trial" });
  await w.chatLog(you(laptop), { type: "stop", target: second.hash });
  assertEquals(w.chat.asks.get(second.hash)?.end?.how, "stopped");
  await assertRejects(() => w.chatLog({ kind: "box" }, { type: "model.set", ask: second.hash, device: laptop.id }), "set without a model that is asked for");
  const third = await w.chatLog(lead, { type: "model.ask", to: "trial" });
  await w.chatLog(you(laptop), { type: "say", text: "not that one" });
  assertEquals(w.chat.asks.get(third.hash)?.end?.how, "said");
});

test("log: the computer's key lets in the first device, which can let in the next", async () => {
  const w = await world();
  const laptop = await w.device("laptop"), phone = await w.device("phone", laptop);
  assertEquals([...w.roster.devices.values()].map((d) => [d.name, d.by]), [["laptop", w.box.id], ["phone", laptop.id]]);
  assert(w.roster.member(phone.id) && w.roster.member(w.box.id));
});

test("log: a stranger cannot add itself, nor forge a member's signature; each kind of key signs as what it is", async () => {
  const w = await world();
  const stranger = await generate(), laptop = await w.device("laptop");
  const body: Body = { type: "device.add", key: stranger.pub, name: "x", after: w.roster.after };
  await assertRejects(() => w.state(stranger, body), "not signed by one of this box's keys");
  await assertRejects(() => w.boxLog(computer, body, stranger), "bad signature");
  await assertRejects(() => w.boxLog(computer, body), "must be signed");
  // a device is never written as the computer, nor the computer as a device
  await assertRejects(() => w.boxLog(computer, body, laptop), "bad signature");
  await assertRejects(() => w.boxLog(you(w.box.root), body, w.box.root), "not signed by one of this box's keys");
  assertEquals(w.roster.devices.size, 1);
});

test("log: an old statement cannot be replayed after the device list moved", async () => {
  const w = await world();
  const laptop = await w.device("laptop"), phone = await generate();
  const add = await statement(laptop, w.box.id, { type: "device.add", key: phone.pub, name: "phone", after: w.roster.after });
  await w.roster.apply(await makeEntry(w.roster.head, w.roster.seq + 1, you(laptop), add.text, add.sig));
  await w.state(laptop, { type: "device.remove", id: phone.id });
  // the thief replays the signed "add phone"
  const replay = async () => await w.roster.apply(await makeEntry(w.roster.head, w.roster.seq + 1, you(laptop), add.text, add.sig));
  await assertRejects(replay, "older device list");
  assert(!w.roster.devices.has(phone.id));
});

test("log: a statement for one box is worthless on another", async () => {
  const w = await world(), other = await newBox();
  const laptop = await generate();
  const body: Body = { type: "device.add", key: laptop.pub, name: "laptop", after: w.roster.after };
  await assertRejects(() => w.boxLog(computer, body, w.box.root, other.id), "bad signature");
});

test("log: a decision is made once, by a device that is in at that very point", async () => {
  const w = await world();
  const laptop = await w.device("laptop"), phone = await w.device("phone", laptop);
  const r1 = await w.chatLog(lead, { type: "request", command: "nvidia-smi" });
  const r2 = await w.chatLog(lead, { type: "request", command: "df -h" });
  const at = Date.now();
  await w.state(phone, { type: "decide", request: r1.hash, run: true, at, time: TIME });
  assertEquals(w.roster.decisions.get(r1.hash)?.by, phone.id);
  await assertRejects(() => w.state(laptop, { type: "decide", request: r1.hash, run: false, at, time: TIME }), "already decided");
  // a statement the phone signed while it was in is worth nothing once it is out, wherever it is put
  const late = await statement(phone, w.box.id, { type: "decide", request: r2.hash, run: true, at, time: TIME });
  await w.state(laptop, { type: "device.remove", id: phone.id });
  const put = async () => await w.roster.apply(await makeEntry(w.roster.head, w.roster.seq + 1, you(phone), late.text, late.sig));
  await assertRejects(put, "not signed by one of this box's keys");
  assert(!w.roster.decisions.has(r2.hash));
  // and what it decided while it was in no longer stands
  assert(!standing(w.roster, w.roster.decisions.get(r1.hash)));
  // nobody else decides
  await assertRejects(() => w.boxLog(lead, { type: "decide", request: r2.hash, run: true, at, time: TIME }), "must be signed");
  await assertRejects(async () => w.state(await generate(), { type: "decide", request: r2.hash, run: true, at, time: TIME }), "not signed by one of this box's keys");
});

test("log: the computer's own key adds and removes devices, and nothing else", async () => {
  const w = await world();
  const laptop = await w.device("laptop"), friend = await newBox();
  const req = await w.chatLog(lead, { type: "request", command: "ls" });
  const own = w.box.root, at = Date.now();
  await assertRejects(() => w.state(own, { type: "decide", request: req.hash, run: true, at, time: TIME }), "only adds and removes");
  await assertRejects(() => w.state(own, { type: "guest.add", box: friend.id, key: friend.daemon.pub, agent: "scout", from: 0, after: w.roster.after }), "only adds and removes");
  await assertRejects(() => w.state(own, { type: "visit.add", box: friend.id, key: friend.daemon.pub, agent: "lead", relay: "https://r.example", after: w.roster.after }), "only adds and removes");
  await w.state(laptop, { type: "decide", request: req.hash, run: true, at, time: TIME, grant: { level: "you", until: at + 60_000, after: req.hash, list: w.roster.after } });
  await assertRejects(() => w.state(own, { type: "revoke", request: req.hash }), "only adds and removes");
  await w.state(own, { type: "device.remove", id: laptop.id });
  assertEquals(w.roster.devices.size, 0);
});

test("log: a window comes with a yes, lasts at most its length from when it was signed, and is ended once", async () => {
  const w = await world();
  const laptop = await w.device("laptop");
  const ask = () => w.chatLog(lead, { type: "request", command: "ls" });
  const at = 1_800_000_000_000, hour = GRANT_MINUTES.you * 60_000, some = (await ask()).hash;
  const decide = async (grant: Record<string, unknown>, run = true) =>
    w.state(laptop, { type: "decide", request: (await ask()).hash, run, at, time: TIME, grant: { list: w.roster.after, ...grant } } as Body);
  await assertRejects(() => decide({ level: "you", until: at + hour + 1, after: some }), "bad window"); // longer than an hour
  await assertRejects(() => decide({ level: "sudo", until: at + hour, after: some }), "bad window"); // sudo: a quarter of one
  await assertRejects(() => decide({ level: "you", until: at, after: some }), "bad window"); // over before it began
  await assertRejects(() => decide({ level: "root", until: at + 1000, after: some }), "bad window");
  await assertRejects(() => decide({ level: "you", until: at + 1000, after: some }, false), "bad window"); // a no opens nothing
  await assertRejects(() => decide({ level: "you", until: at + 1000, after: 7 }), "bad window"); // from a request, by its hash
  await assertRejects(() => decide({ level: "you", until: at + 1000, after: some, list: "the list" }), "bad window"); // against a list, by its entry
  await assertRejects(() => decide({ level: "you", until: at + 1000, after: some, list: undefined }), ""); // ...which it must name
  const opener = await ask();
  await w.state(laptop, { type: "decide", request: opener.hash, run: true, at, time: TIME, grant: { level: "you", until: at + hour, after: opener.hash, list: w.roster.after } });
  assertEquals(w.roster.decisions.get(opener.hash)?.grant, { level: "you", until: at + hour, after: opener.hash });
  // ended by a signed statement, once; and only a window that is open can be ended
  await assertRejects(() => w.state(laptop, { type: "revoke", request: some }), "no such window");
  await w.state(laptop, { type: "revoke", request: opener.hash });
  assert(w.roster.decisions.get(opener.hash)?.grant?.revoked !== undefined);
  await assertRejects(() => w.state(laptop, { type: "revoke", request: opener.hash }), "no such window");
});

test("log: what a window covers: what is asked after the request it names, at its own level or below, in the chat its device saw, while it stands", async () => {
  const w = await world();
  const laptop = await w.device("laptop"), at = Date.now();
  const ask = (sudo?: true) => w.chatLog(lead, { type: "request", command: "ls", sudo });
  const req = (h: string) => w.chat.requests.get(h)!;
  const before = await ask(), opener = await ask(), between = await ask(), seen = await ask();
  // the device had seen the requests up to `seen` when it said yes to `opener` with a window
  await w.state(laptop, { type: "decide", request: opener.hash, run: true, at, time: TIME, grant: { level: "you", until: at + 60_000, after: seen.hash, list: w.roster.after } });
  const d = w.roster.decisions.get(opener.hash)!, later = await ask(), root = await ask(true);
  const c = (r: string) => covers(w.roster, d, w.chat, req(r));
  assertEquals([c(before.hash), c(opener.hash), c(between.hash), c(seen.hash), c(later.hash), c(root.hash)], [false, false, false, false, true, false]);
  // in another chat than the one its device saw, it means nothing: the request it names is not there
  const elsewhere = await world();
  const theirs = await elsewhere.chatLog(lead, { type: "request", command: "ls" });
  assert(!covers(w.roster, d, elsewhere.chat, elsewhere.chat.requests.get(theirs.hash)!));
  // a window for root lets scripts as you through as well; a window as you is not opened by a request for root
  const sudo = await ask(true);
  await w.state(laptop, { type: "decide", request: sudo.hash, run: true, at, time: TIME, grant: { level: "sudo", until: at + 60_000, after: sudo.hash, list: w.roster.after } });
  const plain = await ask(), asRoot = await ask(true), s = w.roster.decisions.get(sudo.hash)!;
  assertEquals([covers(w.roster, s, w.chat, req(plain.hash)), covers(w.roster, s, w.chat, req(asRoot.hash))], [true, true]);
  const wrong = await ask(true);
  await w.state(laptop, { type: "decide", request: wrong.hash, run: true, at, time: TIME, grant: { level: "you", until: at + 60_000, after: wrong.hash, list: w.roster.after } });
  assert(!covers(w.roster, w.roster.decisions.get(wrong.hash), w.chat, req((await ask()).hash)));
  // a window that names a request from before its own covers nothing
  const odd = await ask();
  await w.state(laptop, { type: "decide", request: odd.hash, run: true, at, time: TIME, grant: { level: "you", until: at + 60_000, after: before.hash, list: w.roster.after } });
  assert(!covers(w.roster, w.roster.decisions.get(odd.hash), w.chat, req((await ask()).hash)));
  // ended, it covers nothing; and neither does the window of a device that is out
  await w.state(laptop, { type: "revoke", request: opener.hash });
  assert(!c(later.hash));
  await w.state(w.box.root, { type: "device.remove", id: laptop.id });
  assert(!covers(w.roster, s, w.chat, req(plain.hash)));
});

test("log: what the person decides between a script's start under a window and its result changes nothing of that run: its result is stored, once, and nothing begins again", async () => {
  const w = await world();
  const laptop = await w.device("laptop"), at = Date.now();
  const ask = () => w.chatLog(lead, { type: "request", command: "ls" });
  const req = (h: string) => w.chat.requests.get(h)!;
  const opener = await ask();
  await w.state(laptop, { type: "decide", request: opener.hash, run: true, at, time: TIME, grant: { level: "you", until: at + 60_000, after: opener.hash, list: w.roster.after } });
  const d = w.roster.decisions.get(opener.hash)!, a = await ask(), b = await ask();
  assert(covers(w.roster, d, w.chat, req(a.hash)) && covers(w.roster, d, w.chat, req(b.hash)));
  // both begin under the window (the door names the yes it came with)
  await w.start(a.hash, opener.hash);
  await w.start(b.hash, opener.hash);
  // meanwhile the person ends the window, and says no to one of the two by itself
  await w.state(laptop, { type: "revoke", request: opener.hash });
  await w.state(laptop, { type: "decide", request: b.hash, run: false, at, time: TIME });
  assert(!covers(w.roster, d, w.chat, req(a.hash)), "the window covers nothing more");
  // what had begun ends as it ends: each result is stored under the window it began under, once
  await w.result({ request: a.hash, outcome: "ran", exit: 0, grant: opener.hash });
  await w.result({ request: b.hash, outcome: "stopped", grant: opener.hash });
  assertEquals([req(a.hash).result?.outcome, req(b.hash).result?.outcome, req(a.hash).started?.grant, req(b.hash).result?.grant], ["ran", "stopped", opener.hash, opener.hash]);
  await assertRejects(() => w.result({ request: a.hash, outcome: "ran" }), "a second one");
  // and neither begins again, nor is refused by the door afterwards: a request has one start and one end
  await assertRejects(() => w.start(a.hash), "a second one");
  await assertRejects(() => w.start(b.hash, opener.hash), "a second one");
  await assertRejects(() => w.declined(b.hash, "It was refused."), "after it ran");
});

test("log: an invited agent is an agent beside the box's own, with no rule of its own: a window stays the person's word whoever is in the conversation; it opens only against the list its device saw", async () => {
  const w = await world();
  const laptop = await w.device("laptop"), friend = await newBox(), at = Date.now();
  const ask = (sudo?: true) => w.chatLog(lead, { type: "request", command: "ls", sudo });
  const window = async (level: "you" | "sudo" = "you") => {
    const opener = await ask(level === "sudo" ? true : undefined);
    await w.state(laptop, { type: "decide", request: opener.hash, run: true, at, time: TIME, grant: { level, until: at + 60_000, after: opener.hash, list: w.roster.after } });
    return w.roster.decisions.get(opener.hash)!;
  };
  const covered = async (d: Parameters<typeof covers>[1]) => covers(w.roster, d, w.chat, w.chat.requests.get((await ask()).hash)!);
  const mine = await window(), root = await window("sudo");
  assertEquals([await covered(mine), await covered(root), standing(w.roster, mine)], [true, true, true]);
  // another box's agent is invited: the windows that are open stay open (only the box's own agent asks the door)
  await w.state(laptop, { type: "guest.add", box: friend.id, key: friend.daemon.pub, agent: "scout", from: 0, after: w.roster.after });
  assertEquals([mine.grant?.revoked, root.grant?.revoked], [undefined, undefined]);
  assertEquals([await covered(mine), await covered(root), standing(w.roster, mine)], [true, true, true]);
  // with the guest in, a yes that brings a window opens it like any other
  const during = await window();
  assertEquals([during.run, during.grant?.revoked, await covered(during)], [true, undefined, true]);
  // the person ends a window as ever; the guest's leaving changes nothing about the others
  await w.state(laptop, { type: "revoke", request: mine.request });
  await w.state(laptop, { type: "guest.remove", box: friend.id, agent: "scout", after: w.roster.after });
  assertEquals([await covered(mine), await covered(root), await covered(during)], [false, true, true]);
  // A yes with a window opens it only against the list its device saw: one that was on its way while anyone came
  // or went (here a guest, invited and uninvited meanwhile) names a list that has moved, and opens nothing. The
  // yes itself counts for its own request, as ever. This is about who is in, whoever that is: no rule for guests.
  const seen = w.roster.after, late = await ask();
  await w.state(laptop, { type: "guest.add", box: friend.id, key: friend.daemon.pub, agent: "scout", from: 0, after: w.roster.after });
  await w.state(laptop, { type: "guest.remove", box: friend.id, agent: "scout", after: w.roster.after });
  const stored = await w.state(laptop, { type: "decide", request: late.hash, run: true, at, time: TIME, grant: { level: "you", until: at + 60_000, after: late.hash, list: seen } });
  const held = w.roster.decisions.get(late.hash)!;
  assertEquals([held.run, held.grant?.revoked, await covered(held), standing(w.roster, held)], [true, stored.seq, false, false]);
  // and so does one signed against a list that any other change has moved since (a device let in meanwhile)
  const before = w.roster.after, other = await ask();
  await w.device("tablet");
  await w.state(laptop, { type: "decide", request: other.hash, run: true, at, time: TIME, grant: { level: "you", until: at + 60_000, after: other.hash, list: before } });
  assert(!await covered(w.roster.decisions.get(other.hash)));
});

test("log: a refusal of the door's that ends a request says so, and nothing of the door's follows it; one that does not leaves the request open", async () => {
  const w = await world();
  const a = await w.chatLog(lead, { type: "request", command: "ls" }), b = await w.chatLog(lead, { type: "request", command: "ls -a" });
  const refuse = async (request: string, over?: true) => {
    const s = await signDoor(w.box.root, w.box.id, { type: "declined", request, why: "The window it was asked under has closed.", at: Date.now(), over });
    return w.chatLog({ kind: "box" }, JSON.parse(s.text), s.sig, s.text);
  };
  // a passing refusal: said again, and then the script runs after all
  await refuse(a.hash);
  await refuse(a.hash);
  assertEquals([w.chat.requests.get(a.hash)?.declined, w.chat.requests.get(a.hash)?.over], ["The window it was asked under has closed.", undefined]);
  await w.start(a.hash);
  await w.result({ request: a.hash, outcome: "ran" });
  // a final one: the request is over, in the door's own signed words
  await refuse(b.hash, true);
  assertEquals(w.chat.requests.get(b.hash)?.over, true);
  await assertRejects(() => w.start(b.hash), "over");
  await assertRejects(() => w.result({ request: b.hash, outcome: "ran" }), "over");
  await assertRejects(() => refuse(b.hash), "over");
  // `over` is only ever true, and only the door says it
  const s = await signDoor(w.box.root, w.box.id, { type: "declined", request: a.hash, why: "x", at: 1, over: true });
  await assertRejects(() => w.chatLog({ kind: "box" }, JSON.parse(s.text), null, s.text), "the door's to sign");
  await assertRejects(() => w.chatLog({ kind: "box" }, JSON.parse(s.text.replace('"over":true', '"over":false')), null, s.text.replace('"over":true', '"over":false')), "the door's to sign");
});

test("log: what the door did is the door's to sign: a start, a result, a refusal, each under its own name, once", async () => {
  const w = await world();
  const req = await w.chatLog(lead, { type: "request", command: "ls" }), other = await w.chatLog(lead, { type: "request", command: "df" });
  const at = Date.now(), head = w.roster.head;
  const stored = (s: { text: string; sig: string }, sig: string | null = s.sig) => w.chatLog({ kind: "box" }, JSON.parse(s.text), sig, s.text);
  const start = await signDoor(w.box.root, w.box.id, { type: "start", request: req.hash, at, head });
  // the daemon cannot write one, with its own key or with none; a device cannot either; nor is one kind another's
  await assertRejects(() => stored(start, null), "the door's to sign");
  await assertRejects(async () => stored(await signDoor(w.box.daemon, w.box.id, { type: "start", request: req.hash, at, head })), "the door's to sign");
  const result = await signDoor(w.box.root, w.box.id, { type: "result", request: req.hash, outcome: "ran", at, exit: 0, output: "ok\n", ms: 5 });
  await assertRejects(() => w.chatLog({ kind: "box" }, JSON.parse(result.text), start.sig, result.text), "the door's to sign");
  await assertRejects(() => w.chatLog(lead, JSON.parse(result.text), result.sig, result.text), "the door's to sign");
  await stored(start);
  assertEquals(w.chat.requests.get(req.hash)?.started, { at, head });
  await assertRejects(() => stored(start), "a second one");
  // a refusal is the door's word that it would not: it never follows a start
  await assertRejects(() => w.declined(req.hash, "It was too late."), "after it ran");
  await stored(result);
  assertEquals(w.chat.requests.get(req.hash)?.result?.outcome, "ran");
  await assertRejects(() => stored(result), "a second one");
  await assertRejects(() => w.result({ request: head, outcome: "ran" }), "without its request");
  // a refusal for a request that did not run; the daemon cannot say it in the door's place
  await assertRejects(() => w.chatLog({ kind: "box" }, { type: "declined", request: other.hash, why: "The door was away.", at }), "the door's to sign");
  await w.declined(other.hash, "The window it was asked under has closed.");
  assertEquals(w.chat.requests.get(other.hash)?.declined, "The window it was asked under has closed.");
  // what the door says of a result is in fields of its own, and of the right kind
  const more = await w.chatLog(lead, { type: "request", command: "yes" });
  await assertRejects(() => w.result({ request: more.hash, outcome: "ran", left: false as unknown as true }), "bad result");
  await assertRejects(() => w.result({ request: more.hash, outcome: "done" as never }), "bad outcome");
  await w.result({ request: more.hash, outcome: "stopped", bytes: 1 << 30, left: true, note: "Operation not permitted" });
  assertEquals(w.chat.requests.get(more.hash)?.result?.left, true);
});

test("log: the door never signs what the chat would refuse: a duration that went backwards, words too long or unseen", async () => {
  const w = await world();
  const req = await w.chatLog(lead, { type: "request", command: "ls" }), other = await w.chatLog(lead, { type: "request", command: "df" });
  await w.result({ request: req.hash, outcome: "failed", ms: -4692, output: "x".repeat(80_000), note: "not\u001b[2Jpermitted " + "y".repeat(400) });
  const r = w.chat.requests.get(req.hash)!.result!;
  assertEquals([r.ms, r.output?.length, r.note?.length], [0, 70_000, 200]);
  await w.declined(other.hash, "no\u0007 ".repeat(400));
  assertEquals(w.chat.requests.get(other.hash)?.declined?.length, 500);
});

test("log: what a key signs lives in the box log, what is said in the chat, and neither takes the other's", async () => {
  const w = await world();
  const laptop = await w.device("laptop");
  const req = await w.chatLog(lead, { type: "request", command: "ls" });
  const s = await statement(laptop, w.box.id, { type: "decide", request: req.hash, run: true, at: Date.now(), time: TIME });
  await assertRejects(() => w.chatLog(you(laptop), JSON.parse(s.text), s.sig, s.text), "only the door's own entries carry a signature");
  await assertRejects(() => w.chatLog(you(laptop), JSON.parse(s.text)), "does not belong in the chat");
  await assertRejects(() => w.boxLog(you(laptop), { type: "say", text: "hello" }, laptop), "invalid statement");
  await assertRejects(() => w.chatLog(you(laptop), { type: "say", text: "hello" }, s.sig), "only the door's own entries carry a signature");
  await assertRejects(() => w.chatLog(computer, { type: "say", text: "hello" }), "says nothing in the conversation");
  // a kind of chat entry this Io does not know keeps its place and means nothing; in the box log it is refused
  await w.chatLog(lead, { type: "sketch", lines: 3 } as unknown as Body, null, '{"type":"sketch","lines":3}');
  await assertRejects(() => w.boxLog(you(laptop), { type: "sketch" } as unknown as Body, laptop), "no such kind");
});

test("log: editing a stored entry breaks the chain", async () => {
  const w = await world();
  const a = await w.chatLog(lead, { type: "say", text: "one" });
  const b = await makeEntry(a.hash, a.seq + 1, lead, spell({ type: "say", text: "two" }));
  const c = await Chat.create(w.box.id);
  await c.apply(a, w.roster);
  const edited = await parseEntry(a.raw.replace("one", "ONE"));
  assert(edited.hash !== a.hash);
  await c.apply(b, w.roster);
  const again = await Chat.create(w.box.id);
  await again.apply(edited, w.roster);
  await assertRejects(() => again.apply(b, w.roster), "does not continue the chain");
});

test("log: an entry has one spelling: its fields in their one order, whole numbers, text that is text, plain names, one way to write bytes", async () => {
  const w = await world(), laptop = await w.device("laptop");
  const say = (text: string) => w.chatLog(lead, { type: "say", text: "x" }, null, text);
  await say('{"type":"say","text":"x"}');
  // the same meaning written another way is not the same entry, and not an entry
  await assertRejects(() => say('{"text":"x","type":"say"}'), "fields are not the ones of its kind");
  await assertRejects(() => say('{"type":"say", "text":"x"}'), "malformed entry");
  await assertRejects(() => say('{"type":"say","text":"\\u0078"}'), "malformed entry");
  await assertRejects(() => say('{"type":"say","text":"x","text":"x"}'), "malformed entry");
  await assertRejects(() => say('{"type":"say","text":"x","colour":"red"}'), "fields are not the ones of its kind");
  await assertRejects(() => say('{"type":"say"}'), "fields are not the ones of its kind");
  await assertRejects(() => say('{"type":"say","text":"a\\ud800b"}'), "malformed entry"); // half a character: it has no bytes of its own
  // in a kind this Io does not know, the same holds for what any body is made of
  const odd = (text: string) => w.chatLog(lead, { type: "say", text: "x" }, null, text);
  await odd('{"type":"note","n":3,"deep":{"a":[1,2,{"b":"c"}]}}');
  for (const bad of ['{"type":"note","n":0.5}', '{"type":"note","n":1e+300}', '{"type":"note","n":9007199254740992}', '{"type":"note","1":1}', '{"type":"note","Key":1}', '{"type":"note","a b":1}']) {
    await assertRejects(() => odd(bad), "malformed entry");
  }
  await assertRejects(() => odd(`{"type":"note","d":${"[".repeat(9)}${"]".repeat(9)}}`), "malformed entry");
  // the row itself: exact fields, an author in its one order, bytes in their one spelling
  const e = await w.chatLog(lead, { type: "say", text: "y" });
  const row = JSON.parse(e.raw) as unknown[];
  const alter = (i: number, v: unknown) => parseEntry(JSON.stringify(row.map((x, at) => at === i ? v : x)));
  await assertRejects(() => alter(0, 1.5), "malformed entry");
  await assertRejects(() => alter(6, (row[6] as string).slice(0, -1) + "B"), "malformed entry"); // a salt with stray bits
  await assertRejects(() => parseEntry(e.raw + " "), "malformed entry");
  await assertRejects(() => parseEntry(JSON.stringify([...row, 1])), "malformed entry");
  const swapped = await makeEntry(w.chat.head, w.chat.seq + 1, { name: "lead", kind: "agent" } as never, spell({ type: "say", text: "z" }));
  await assertRejects(() => w.chat.apply(swapped, w.roster), "bad author");
  // A signature has an exact size.
  const req = await w.chatLog(lead, { type: "request", command: "ls" });
  const s = await statement(laptop, w.box.id, { type: "decide", request: req.hash, run: true, at: Date.now(), time: TIME });
  const stray = s.sig + "A";
  await assertRejects(() => makeEntry(w.roster.head, w.roster.seq + 1, you(laptop), s.text, stray), "malformed entry");
  // and a statement's fields have their order too
  const b = JSON.parse(s.text), turned = JSON.stringify({ type: b.type, run: b.run, request: b.request, time: { sig: b.time.sig, up: b.time.up, boot: b.time.boot }, at: b.at });
  const t = await statement(laptop, w.box.id, JSON.parse(turned));
  assertEquals(t.text, s.text, "whoever signs writes it the one way");
  const own = await sign(laptop, "statement", utf8.encode(`${w.box.id}\nbox\n${turned}`)); // signed as it stands, by a device that is in
  const forced = async () => await w.roster.apply(await makeEntry(w.roster.head, w.roster.seq + 1, you(laptop), turned, own));
  await assertRejects(forced, "fields are not the ones of its kind");
});

test("log: a command cannot hide from the person: no control characters, a real folder, sane limits", async () => {
  const w = await world();
  const ask = (b: Record<string, unknown>) => w.chatLog(lead, { type: "request", command: "ls", ...b } as Body);
  await ask({ command: "echo one\necho\ttwo" });
  for (const command of ["rm -rf /\u001b[2K", "ls‮gnp.exe", "a\u0000b", "x\r", "\u009b31m", " \n\t", ""]) await assertRejects(() => ask({ command }));
  await assertRejects(() => ask({ command: "x".repeat(8193) }), "too long");
  await ask({ cwd: "/srv/site" });
  for (const cwd of ["relative", "/a\nb", "/a\tb", "/a‮b", ""]) await assertRejects(() => ask({ cwd }));
  // a folder is written the one way that reads as where it is: nothing in it works out to another place
  for (const cwd of ["/", "/srv/site.v2/..hidden", "/a b/c"]) await ask({ cwd });
  for (const cwd of ["/tmp/./x", "/tmp/.", "//x", "/a//b", "/a/../etc", "/a/..", "/srv/site/"]) await assertRejects(() => ask({ cwd }), "bad folder");
  for (const timeout of [0, 3601, 1.5, "60"]) await assertRejects(() => ask({ timeout }));
  await assertRejects(() => ask({ sudo: false }), "bad sudo");
  await assertRejects(() => w.chatLog({ kind: "guest", box: w.box.id, agent: "scout" }, { type: "request", command: "ls" }), "only your agents or you");
  await assertRejects(() => w.chatLog({ kind: "box" }, { type: "request", command: "ls" }), "only your agents or you");
});

test("log: a device leaves with everything it let in, a removed key never comes back, and no change to the list can outrun a removal", async () => {
  const w = await world(), friend = await newBox();
  const laptop = await w.device("laptop"), phone = await w.device("phone", laptop), tablet = await w.device("tablet", phone);
  const other = await w.device("other");
  await w.state(phone, { type: "guest.add", box: friend.id, key: friend.daemon.pub, agent: "scout", from: 0, after: w.roster.after });
  await w.state(tablet, { type: "visit.add", box: friend.id, key: friend.daemon.pub, agent: "lead", relay: "https://r.example", after: w.roster.after });
  // the laptop removes the phone it let in; signed against the list as it was two changes ago, and still good
  const gone = await statement(laptop, w.box.id, { type: "device.remove", id: phone.id });
  await w.state(other, { type: "guest.add", box: friend.id, key: friend.daemon.pub, agent: "helper", from: 0, after: w.roster.after });
  await w.roster.apply(await makeEntry(w.roster.head, w.roster.seq + 1, you(laptop), gone.text, gone.sig));
  assertEquals([...w.roster.devices.keys()].sort(), [laptop.id, other.id].sort());
  assertEquals([...w.roster.guests.keys()], [`${friend.id}/helper`]);
  assertEquals(w.roster.visits.size, 0);
  // sent again, it removes nothing; and neither key is ever let in again, as a device or as anything else
  const again = async () => await w.roster.apply(await makeEntry(w.roster.head, w.roster.seq + 1, you(laptop), gone.text, gone.sig));
  await assertRejects(again, "no such device");
  await assertRejects(() => w.state(laptop, { type: "device.add", key: phone.pub, name: "phone again", after: w.roster.after }), "cannot add that device");
  await assertRejects(() => w.state(laptop, { type: "guest.add", box: friend.id, key: tablet.pub, agent: "x", from: 0, after: w.roster.after }), "bad guest");
  await assertRejects(() => w.state(laptop, { type: "device.remove", id: "nobody" }), "no such device");
  // a removal that names, to keep, a device that has left meanwhile (or would not have left at all) is still a
  // removal: what the device being removed does to the list first cannot make it invalid
  const p2 = await w.device("p2", laptop), c1 = await w.device("c1", p2), c2 = await w.device("c2", p2);
  const sweep = await statement(laptop, w.box.id, { type: "device.remove", id: p2.id, keep: [c1.id, c2.id, other.id].sort() });
  await w.state(p2, { type: "device.remove", id: c1.id });
  const at = await w.stored(you(laptop), sweep.text, sweep.sig);
  assertEquals(
    [w.roster.devices.has(p2.id), w.roster.devices.has(c1.id), w.roster.devices.get(c2.id)?.by, w.roster.devices.get(other.id)?.by],
    [false, false, laptop.id, w.box.id],
  );
  // each removed device with the entry that removed it: a removed key may still be shown the list up to there
  assertEquals([w.roster.gone.get(p2.id), w.roster.gone.get(c1.id), w.roster.gone.has(c2.id)], [at.seq, at.seq - 1, false]);
});

test("log: who vouches for a device is only ever a key that signed for it: what a leaving device keeps is on its own, and does not count for root", async () => {
  const w = await world();
  const laptop = await w.device("laptop"), phone = await w.device("phone", laptop);
  const pinned = [laptop.pub];
  // the stolen phone lets the thief's device in, then signs itself out and keeps it
  const thief = await w.device("Kate's iPad", phone), watch = await w.device("watch", phone);
  await w.state(phone, { type: "device.remove", id: phone.id, keep: [thief.id] });
  const t = w.roster.devices.get(thief.id)!;
  assertEquals([t.by, t.kept, w.roster.devices.has(watch.id), w.roster.devices.has(phone.id)], [undefined, phone.id, false, false]);
  // nobody that is in ever signed for it: the laptop does not vouch for it, and neither does root's helper count it
  assert(!rootTrusted(w.roster, pinned).has(thief.id) && rootTrusted(w.roster, pinned).has(laptop.id));
  assert(!w.roster.under(laptop.id).has(thief.id));
  await w.state(laptop, { type: "device.remove", id: thief.id });
  assertEquals([...w.roster.devices.keys()], [laptop.id]);
  // the other way to stay: a device removes the one that let it in and keeps itself; it is then on its own as well
  const second = await w.device("second", laptop), child = await w.device("child", second), grand = await w.device("grand", child);
  await assertRejects(() => w.state(child, { type: "device.remove", id: second.id }), "keeps itself, or signs itself out");
  await assertRejects(() => w.state(child, { type: "device.remove", id: second.id, keep: [grand.id] }), "keeps itself, or signs itself out");
  // (a set is written one way: its ids in ascending order, each once)
  await assertRejects(() => w.state(child, { type: "device.remove", id: second.id, keep: [child.id, grand.id].sort().reverse() }), "bad keep list");
  await assertRejects(() => w.state(child, { type: "device.remove", id: second.id, keep: [child.id, child.id] }), "bad keep list");
  await w.state(child, { type: "device.remove", id: second.id, keep: [child.id, grand.id].sort() });
  assertEquals([w.roster.devices.get(child.id)?.by, w.roster.devices.get(child.id)?.kept, w.roster.devices.get(grand.id)?.by], [undefined, second.id, child.id]);
  assert(!rootTrusted(w.roster, pinned).has(child.id) && !rootTrusted(w.roster, pinned).has(grand.id));
  // a signer that stays on its own account takes what it keeps as its own: it signed for it
  const third = await w.device("third", laptop), kept = await w.device("kept", third), dropped = await w.device("dropped", third);
  await w.state(laptop, { type: "device.remove", id: third.id, keep: [kept.id] });
  assertEquals([w.roster.devices.get(kept.id)?.by, w.roster.devices.has(dropped.id)], [laptop.id, false]);
  assert(rootTrusted(w.roster, pinned).has(kept.id));
  // never the device that is being removed, each id once, a real id, and not an empty list
  const a = await w.device("a", laptop), b = await w.device("b", a);
  for (const keep of [[a.id], [b.id, b.id], [], ["x"]]) await assertRejects(() => w.state(laptop, { type: "device.remove", id: a.id, keep }), "bad keep list");
  // a name that would not leave is passed over: the removal is one all the same
  await w.state(laptop, { type: "device.remove", id: a.id, keep: [laptop.id] });
  assert(!w.roster.devices.has(a.id) && !w.roster.devices.has(b.id) && w.roster.devices.get(laptop.id)?.by === w.box.id);
});

test("log: guests and visits are other boxes, named by their ids: one key for one box, never one of this box's own keys", async () => {
  const w = await world(), friend = await newBox(), third = await newBox();
  const laptop = await w.device("laptop");
  const invite = (box: string, key: unknown, agent: unknown = "scout") => w.state(laptop, { type: "guest.add", box, key, agent, from: 3, after: w.roster.after } as Body);
  await invite(friend.id, friend.daemon.pub);
  assertEquals(w.roster.guestOf(friend.daemon.pub), { box: friend.id, agents: ["scout"], since: 3 });
  await assertRejects(() => invite(friend.id, friend.daemon.pub), "already invited");
  await invite(friend.id, friend.daemon.pub, "helper");
  assertEquals(w.roster.guestOf(friend.daemon.pub)?.agents, ["scout", "helper"]);
  // the same key whole, or it is not that box calling
  assertEquals(w.roster.guestOf({ ...friend.daemon.pub, agree: third.daemon.pub.agree }), undefined);
  // one key for one box: not that box under another key, not that key as another box
  await assertRejects(() => invite(friend.id, third.daemon.pub, "x"), "known here by another key");
  await assertRejects(() => invite(third.id, friend.daemon.pub, "x"), "known here by another key");
  // never this box, its own keys, one of its devices, or a box's own (computer's) key as the one that calls
  await assertRejects(() => invite(w.box.id, third.daemon.pub), "bad guest");
  await assertRejects(() => invite(third.id, w.box.daemon.pub), "bad guest");
  await assertRejects(() => invite(third.id, laptop.pub), "bad guest");
  await assertRejects(() => invite(third.id, third.root.pub), "bad guest");
  for (const agent of ["", "a b", "x".repeat(41), "scout​", "研究员", 5]) await assertRejects(() => invite(third.id, third.daemon.pub, agent), "bad guest");
  // a key another box calls with never becomes a device here
  await assertRejects(() => w.state(laptop, { type: "device.add", key: friend.daemon.pub, name: "friend", after: w.roster.after }), "cannot add that device");
  // visits the same way; fields of the right kind when one is ended
  const visit = (relay: unknown) => w.state(laptop, { type: "visit.add", box: third.id, key: third.daemon.pub, agent: "lead", relay, after: w.roster.after } as Body);
  for (const relay of ["ftp://x", "https://a b", "https://x y", "x".repeat(301), 7]) await assertRejects(() => visit(relay), "bad relay");
  await visit("https://relay.example/r");
  await assertRejects(() => visit("https://relay.example/r"), "already allowed");
  await assertRejects(() => w.state(laptop, { type: "visit.remove", box: [third.id], agent: "lead", after: w.roster.after } as unknown as Body), "no such visit");
  await assertRejects(() => w.state(laptop, { type: "guest.remove", box: friend.id, agent: 5, after: w.roster.after } as unknown as Body), "no such guest");
  await w.state(laptop, { type: "visit.remove", box: third.id, agent: "lead", after: w.roster.after });
  await w.state(laptop, { type: "guest.remove", box: friend.id, agent: "scout", after: w.roster.after });
  assertEquals([...w.roster.guests.keys()], [`${friend.id}/helper`]);
});

test("log: the door's word on how far it has read is the door's alone, for this box, and an answer to the question it carries", async () => {
  const w = await world(), other = await newBox();
  const c = { box: { seq: w.roster.seq, hash: w.roster.head }, chat: { seq: -1, hash: w.chat.head }, at: Date.now(), nonce: "q1w2e3" };
  const boot = "A".repeat(43), signed = await signCheckpoint(w.box.root, w.box.id, c, boot, 5_000);
  assert(await verifyCheckpoint(w.box.root.pub, w.box.id, signed));
  assert(!await verifyCheckpoint(w.box.root.pub, other.id, signed), "not another box's");
  assert(!await verifyCheckpoint(w.box.root.pub, w.box.id, await signCheckpoint(w.box.daemon, w.box.id, c, boot, 5_000)), "not the daemon's to say");
  // The door's running time is in its word twice over: under the word's own signature (so it is the answer to this
  // question) and under one of its own (so a yes can name it, and the door know it again). Neither can be changed,
  // nor one put in the other's place.
  assertEquals([signed.time.boot, signed.time.up], [boot, 5_000]);
  assert(await verifyRunning(w.box.root.pub, w.box.id, signed.time));
  assert(!await verifyRunning(w.box.root.pub, other.id, signed.time), "not another box's door's time");
  assert(!await verifyRunning(w.box.root.pub, w.box.id, { ...signed.time, up: 4_000 }));
  assert(!await verifyRunning(w.box.root.pub, w.box.id, { ...signed.time, boot: "B".repeat(42) + "A" }));
  assert(!await verifyRunning(w.box.daemon.pub, w.box.id, await signRunning(w.box.root, w.box.id, boot, 5_000)));
  const earlier = await signRunning(w.box.root, w.box.id, boot, 1_000);
  assert(!await verifyCheckpoint(w.box.root.pub, w.box.id, { ...signed, time: earlier }), "another of the door's times is not this answer's");
  assert(!await verifyCheckpoint(w.box.root.pub, w.box.id, { ...signed, time: { ...signed.time, sig: earlier.sig } }), "nor one whose own signature is another's");
  assert(!await verifyCheckpoint(w.box.root.pub, w.box.id, { ...signed, time: { ...signed.time, more: 1 } } as never));
  const { time: _, ...without } = signed;
  assert(!await verifyCheckpoint(w.box.root.pub, w.box.id, without as never), "a word without the door's time is none");
  // (the word's signature is not a running time's, nor the other way round)
  assert(!await verifyRunning(w.box.root.pub, w.box.id, { ...signed.time, sig: signed.sig }));
  await assertRejects(() => signRunning(w.box.root, w.box.id, "short", 1), "bad running time");
  await assertRejects(() => signRunning(w.box.root, w.box.id, boot, -1), "bad running time");
  await assertRejects(() => signRunning(w.box.root, w.box.id, boot, 1.5), "bad running time");
  assert(!await verifyCheckpoint(w.box.root.pub, w.box.id, { ...signed, at: signed.at + 1 }));
  assert(!await verifyCheckpoint(w.box.root.pub, w.box.id, { ...signed, nonce: "another" }), "not the answer to another question");
  assert(!await verifyCheckpoint(w.box.root.pub, w.box.id, { ...signed, box: { ...signed.box, seq: signed.box.seq + 1 } }));
  assert(!await verifyCheckpoint(w.box.root.pub, w.box.id, { ...signed, extra: 1 } as never));
  // a statement's signature is not a checkpoint's, nor a start's
  const s = await statement(w.box.root, w.box.id, { type: "rules", v: 5 });
  assert(!await verifyCheckpoint(w.box.root.pub, w.box.id, { ...signed, sig: s.sig }));
});

test("log: a message is for the names in `to` and every @name in its text; a name ends where its characters end", () => {
  assertEquals(addressees({ text: "hello" }), []);
  assertEquals(addressees({ text: "@lead and @lead/tests: go", to: ["scout"] }), ["scout", "lead", "lead/tests"]);
  assertEquals(addressees({ text: "mail me@example.com or see a@b" }), []);
  assertEquals(addressees({ text: "@lead、お願いします" }), ["lead"]);
  assertEquals(addressees({ text: "@lead—now, @scout’s turn… @tests." }), ["lead", "scout", "tests"]);
});

test("log: a kind of entry named like something every object has is only a kind this Io does not know", async () => {
  const w = await world();
  for (const type of ["constructor", "valueof", "tostring"]) {
    await w.chatLog(lead, { type } as unknown as Body, null, JSON.stringify({ type }));
  }
  assertEquals(w.chat.seq, 2);
  // and a row is judged, to a bounded depth, before anything walks it: nesting as deep as the size allows is refused
  const deep = `[0,"${w.chat.head}",1,{"kind":"box"},"{}",null,"AAAAAAAAAAAAAAAAAAAAAA",${"[".repeat(100_000)}${"]".repeat(100_000)}]`;
  await assertRejects(() => parseEntry(deep), "malformed entry");
  const nested = JSON.stringify({ type: "sketch", a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } });
  await assertRejects(() => w.chatLog(lead, JSON.parse(nested), null, nested), "malformed entry");
});

test("log: an agent's name is an identifier, the same on every device; what a harness calls its agents keeps them apart", async () => {
  const w = await world();
  const say = (name: string) => w.chatLog({ kind: "agent", name }, { type: "say", text: "x" });
  for (const ok of ["lead", "lead/tests", "a.b_c-d", "x".repeat(40), "a/b/c"]) await say(ok);
  for (const bad of ["", "a b", "leаd", "lead∕tests", "研究员", "a/b/c/d", "x".repeat(41), "lead​", "@lead", "a//b"]) await assertRejects(() => say(bad), "bad author");
  // whatever a harness names an agent becomes one, and two names stay two
  assertEquals([cleanName("lead"), cleanName("lead/tests"), cleanName(""), cleanName(undefined)], ["lead", "lead/tests", "agent", "agent"]);
  // (what a harness nests deeper than three parts stays told apart: the third part is marked with the whole of the rest)
  assert(cleanName("lead/a/b/c") !== cleanName("lead/a/b/d") && cleanName("lead/a/b/c") !== cleanName("lead/a/b") && cleanName("lead/a/b/c").split("/").length === 3);
  const a = cleanName("研究员"), b = cleanName("分析员"), c = cleanName("my agent!");
  assert(a !== b && /^agent-[0-9a-f]{8}$/.test(a) && /^myagent-[0-9a-f]{8}$/.test(c));
  for (const odd of ["研究员", "a b/c\nd", "x".repeat(100), "🙂/🙃/🙂/🙃", "a\u0000b"]) await say(cleanName(odd));
});

test("log: a device's name is something a person can read and tell from the others: nothing unseen, never blank, never a name that is in", async () => {
  const w = await world();
  const adding = await generate();
  const add = (name: unknown, key = adding.pub) => w.state(w.box.root, { type: "device.add", key, name, after: w.roster.after } as Body);
  await add("Kate's iPhone", (await generate()).pub);
  await add("Téléphone de Zoë 📱", (await generate()).pub);
  for (const bad of ["", " ", " ", "ㅤ", "a\nb", "a\tb", "Kate's iPhone​", "﻿x", " padded ", "x".repeat(81), 7]) await assertRejects(() => add(bad));
  await assertRejects(() => add("Kate's iPhone"), "a device that is in has that name");
  // a space at either end is said by the character itself (U+0020), never by what a runtime trims; inside, it is the name's
  for (const bad of [" padded", "padded ", "\u2003padded", "padded\u00a0", "\u000bx", "x\u000c"]) await assertRejects(() => add(bad));
  await add("Kate's  other  phone");
});

test("log: a device's mark on what it sent is used once: sent again, it is the same message and no second entry", async () => {
  const w = await world();
  const laptop = await w.device("laptop"), phone = await w.device("phone");
  const first = await w.chatLog(you(laptop), { type: "say", text: "hello", ref: "m1" });
  assertEquals(w.chat.refs.get(`${laptop.id}/m1`), first.hash);
  await assertRejects(() => w.chatLog(you(laptop), { type: "say", text: "hello", ref: "m1" }), "used before");
  await assertRejects(() => w.chatLog(you(laptop), { type: "request", command: "ls", ref: "m1" }), "used before");
  await w.chatLog(you(phone), { type: "say", text: "hello", ref: "m1" }); // another device's marks are its own
  await assertRejects(() => w.chatLog(lead, { type: "say", text: "x", ref: "m2" }), "bad mark"); // only a device has marks
  await assertRejects(() => w.chatLog(you(laptop), { type: "say", text: "x", ref: "not a mark!" }), "bad mark");
});

test("log: a step is running from its entry until its own agent says how it ended, and only so many run at a time; an end names an entry in one of four ways, with a few plain words; a turn's failure is a line of plain words; and all three are this box's own agents' to say", async () => {
  const w = await world(), laptop = await w.device("laptop");
  const worker: Author = { kind: "agent", name: "lead/tests" }, guest: Author = { kind: "guest", box: `${"B".repeat(42)}A`, agent: "scout" };
  const s1 = await w.chatLog(lead, { type: "step", text: "Ran npm test" });
  const s2 = await w.chatLog(worker, { type: "step", text: "Wrote a.md", path: "/work/a.md" });
  assertEquals([...w.chat.steps], [[s1.hash, "lead"], [s2.hash, "lead/tests"]]);
  // an end is its own agent's to say: another agent's word about that step leaves it running
  await w.chatLog(lead, { type: "ended", of: s2.hash, how: "done" });
  assertEquals(w.chat.steps.size, 2);
  await w.chatLog(worker, { type: "ended", of: s2.hash, how: "failed", note: "exit 1" });
  await w.chatLog(lead, { type: "ended", of: s1.hash, how: "stopped" });
  assertEquals(w.chat.steps.size, 0);
  // an end that names a message (it was cut off), or nothing that is open, is an entry all the same: it stops no reader
  const half = await w.chatLog(lead, { type: "say", text: "half an ans" });
  await w.chatLog(lead, { type: "ended", of: half.hash, how: "stopped" });
  await w.chatLog(lead, { type: "ended", of: s1.hash, how: "lost" });
  await w.chatLog(lead, { type: "failed", text: "The model could not be reached, so this was not answered.", quote: "request failed (502)" });
  // what is refused, by its form (as it is stored: a reader judges the text it is given)
  const no = (by: Author, body: Record<string, unknown>, why: string) => assertRejects(() => w.chatLog(by, body as unknown as Body, null, JSON.stringify(body)), why);
  await no(lead, { type: "ended", of: "not a hash", how: "done" }, "bad end");
  await no(lead, { type: "ended", of: s1.hash, how: "exploded" }, "bad end");
  await no(lead, { type: "ended", of: s1.hash, how: "failed", note: "two\nlines" }, "one line");
  await no(lead, { type: "ended", of: s1.hash, how: "failed", note: "x".repeat(201) }, "too long");
  await no(lead, { type: "ended", of: s1.hash, how: "done", more: 1 }, "fields");
  await no(lead, { type: "failed", text: "" }, "empty");
  await no(lead, { type: "failed", text: "x".repeat(501) }, "too long");
  await no(lead, { type: "failed", text: "fine", quote: "a\u202eb" }, "one line");
  await no(lead, { type: "step", text: "x", path: "relative" }, "bad path");
  // ...and by who says it: a guest's entries are what it said and what it did, the person and the box say none of these
  for (const by of [guest, you(laptop), { kind: "box" } as Author]) {
    await no(by, { type: "step", text: "x" }, "only agents");
    await no(by, { type: "ended", of: s1.hash, how: "done" }, "only this box's own agents");
    await no(by, { type: "failed", text: "x" }, "only this box's own agents");
  }
  // so many run at a time: with one more, the oldest of them is lost
  const first = await w.chatLog(lead, { type: "step", text: "step 0" });
  for (let i = 1; i <= STEPS; i++) await w.chatLog(lead, { type: "step", text: `step ${i}` });
  assertEquals([w.chat.steps.size, w.chat.steps.has(first.hash)], [STEPS, false]);
});

test("keys: a fingerprint typed off another screen is read one way, whatever the hand that typed it", async () => {
  const key = (await generate()).pub, shown = await fingerprint(key);
  assert(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/.test(shown));
  assertEquals(typedFingerprint(` ${shown.toLowerCase().replaceAll("-", " ")} `), shown);
  assertEquals(typedFingerprint(shown.replaceAll("-", "").replaceAll("0", "o").replaceAll("1", "L")), shown); // look-alikes
  for (const not of ["", shown.slice(0, 5), shown.slice(0, -1), `${shown}0`, shown.replace(/.$/, "U"), shown.replace(/.$/, "!"), undefined]) {
    assertEquals(typedFingerprint(not), "");
  }
  // (plain ASCII only: no letter of another alphabet becomes one of these by some table's idea of its capital)
  assertEquals(typedFingerprint(shown.replace(/.$/, "\u017f")), "");
  // and another key's is another fingerprint (all of it is typed: none of it is left to a glance)
  assert(await fingerprint((await generate()).pub) !== shown);
  // an id holds its key's fingerprint: a box is known by its id before any of its keys is
  assertEquals(fingerprintOf(await idOf(key)), shown);
  for (const not of ["", "x", shown, (await idOf(key)).slice(1)]) await assertRejects(() => Promise.resolve().then(() => fingerprintOf(not)), "not an id");
});

test("keys: the agreement set has one canonical encoding and signatures bind both sets", async () => {
  const [me, other] = await Promise.all([generate(), generate()]);
  assert(!checkPublic({ ...me.pub, agree: me.pub.agree.slice(0, -1) + "B" }));
  assert(checkPublic(me.pub));
  const msg = utf8.encode("Revision 5 statement");
  const sig = await sign(me, "statement", msg);
  assert(await verify(me.pub, "statement", msg, sig));
  assert(!await verify({ ...me.pub, agree: other.pub.agree }, "statement", msg, sig));
  assert(!await verify(me.pub, "other-domain", msg, sig));
  assert(!await verify(me.pub, "statement", msg, sig.slice(1)));
});

test("log: a fold's copy goes on by itself: nothing given to the one it was copied from reaches it, and given the same entries it ends the same", async () => {
  const w = await world(), laptop = await w.device("laptop"), tablet = await generate(), again = await generate();
  await w.state(w.box.root, { type: "device.add", key: tablet.pub, name: "tablet", after: w.roster.after, requestId: "A".repeat(43) });
  const request = await w.chatLog(lead, { type: "request", command: "ls" });
  const question = await w.chatLog(lead, { type: "question", questions: [{ text: "Which?", options: [{ label: "a" }, { label: "b" }] }] } as Body);
  const roster = w.roster.copy(), chat = w.chat.copy(), kept = { roster: w.roster.copy(), chat: w.chat.copy() };
  const was = structuredClone({ roster: { ...w.roster }, chat: { ...w.chat } }), from = { box: w.entries.box.length, chat: w.entries.chat.length };
  // the original goes on: a yes and the door's start and end of the request, the tablet removed, the question answered
  await w.state(laptop, { type: "decide", request: request.hash, run: true, at: Date.now(), time: TIME });
  await w.start(request.hash);
  await w.result({ request: request.hash, outcome: "ran", exit: 0 });
  await w.state(laptop, { type: "device.remove", id: tablet.id });
  await w.chatLog(you(laptop), { type: "answer", question: question.hash, picked: [[1]] });
  // what was copied before is as it was
  assertEquals([{ ...kept.roster }, { ...kept.chat }, kept.chat.open("lead")], [was.roster, was.chat, question.hash]);
  // and a copy given the same entries ends where the original did
  for (const e of w.entries.box.slice(from.box)) await roster.apply(e);
  for (const e of w.entries.chat.slice(from.chat)) await chat.apply(e, roster);
  assertEquals([{ ...roster }, { ...chat }, chat.open("lead")], [{ ...w.roster }, { ...w.chat }, undefined]);
  // (what a fold holds privately is copied too: an enrollment's request is spent in the copy as well)
  const s = await statement(w.box.root, w.box.id, { type: "device.add", key: again.pub, name: "again", after: roster.after, requestId: "A".repeat(43) });
  await assertRejects(async () => await roster.apply(await makeEntry(roster.head, roster.seq + 1, computer, s.text, s.sig)), "invalid or used enrollment request");
});
