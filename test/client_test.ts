// The device's promises. A device trusts its box with nothing that counts: it checks every entry itself, holds the
// box to what it saw before, goes by the door's own signed word for what is in effect and what time it is, and signs
// only while it is level with the door. Here the box is played by the test, so that it can lie.
import { b64, random } from "../src/core/bytes.ts";
import { answering, context } from "./world.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { accept, type Channel, pipePair, RelayError, RevisionError } from "../src/core/channel.ts";
import { BoxError, Changed, Client, type ClientEvents, Decided, DoorSilent, type Heads, HistoryError, NotSent, Read, RemovedError, RulesError } from "../src/core/client.ts";
import { certify, generate, type Identity, publicBytes } from "../src/core/keys.ts";
import { type Body, type Checkpoint, type Entry, makeEntry, RULES, signCheckpoint, signRunning, spell, statement } from "../src/core/log.ts";
import { encodeLetNote } from "../src/core/note.ts";
import { encodeDoorOffer, makeDoorRecipient, sealChallenge } from "../src/core/seal.ts";
import { SIZE } from "../src/core/suite.ts";
import { UNREGISTERED_WRAP } from "../src/core/vault.ts";
import type { ToBox } from "../src/core/wire.ts";
import { computer, genesisOf, lead, newBox, TIME, world, you } from "./world.ts";

type World = Awaited<ReturnType<typeof world>>;
type Say = Record<string, unknown>;
type Play = { [K in ToBox["t"]]?: (m: Extract<ToBox, { t: K }>) => Say[] | Promise<Say[]> };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, what = "it") => {
  for (let i = 0; i < 400 && !ok(); i++) await sleep(5);
  assert(ok(), `${what} did not come about`);
};
const other = "A".repeat(86); // a hash that is nothing's

/** The client's patience is counted in tens of seconds: here every wait is a hundred times shorter. */
async function fast<T>(job: () => Promise<T>): Promise<T> {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((f: () => void, ms?: number) => real(f, (ms ?? 0) / 100)) as typeof setTimeout;
  try {
    return await job();
  } finally {
    globalThis.setTimeout = real;
  }
}

/**
 * A box played by the test: the far end of the channel, a world of records, and the computer's own key for the
 * door's words. It answers as an honest box does, except where `play` says otherwise.
 */
/** The start of the computer the played door says it is in. */
const RUN = "A".repeat(43);
const TEST_DOOR_KEY = random(64);

function stage(w: World, me: Identity, o: { seen?: Heads; read?: Read; own?: boolean; guest?: boolean; events?: ClientEvents; vaultSecretV?: Uint8Array } = {}) {
  const [a, b] = pipePair(), sent: ToBox[] = [], out: Say[] = [], play: Play = {};
  let far: Channel | undefined;
  const place = () => ({ box: { seq: w.roster.seq, hash: w.roster.head }, chat: { seq: w.chat.seq, hash: w.chat.head } });
  /** The door's signed word: where it stands now, unless the test puts something else in it (or signs with another key). */
  const word = async (nonce = "", change: Partial<Omit<Checkpoint, "sig" | "time">> = {}, key = w.box.root): Promise<Say> => ({
    t: "checkpoint",
    ...await signCheckpoint(key, w.box.id, { ...place(), at: Date.now(), nonce, ...change }, RUN, Math.round(performance.now())),
  });
  // (a page past the first entry names the entry before it, as the box does)
  const rows = (log: "box" | "chat", from = 0, list: Entry[] = w.entries[log].slice(from)): Say => ({ t: "entries", log, from, records: list.map((e) => e.raw), prev: w.entries[log][from - 1]?.hash });
  const honest: Play = {
    ready: () => [{ t: "hello", you: me.id, member: true }],
    sync: (m) => [rows(m.log, m.from)],
    attest: async (m) => [await word(m.nonce)],
    // (as a box does it: the entry itself first, then that it is done, then the door's word)
    "door.challenge": (m) => [{ t: "door.challenge", id: m.id, action: m.action, bootId: RUN, challenge: b64(random(32)), expiresMs: Date.now() + 60_000 }],
    sign: async (m) => {
      const e = await w.stored(o.own ? computer : you(me), m.text, m.sig);
      return [rows("box", e.seq), { t: "done", id: m.id, hash: e.hash }, await word()];
    },
    ping: () => [{ t: "pong" }],
  };
  honest.decide = (m) => honest.sign!({ ...m, t: "sign" });
  honest["device.add"] = (m) => honest.sign!({ ...m, t: "sign" });
  const served = (async () => {
    // (the pairing's key as it stands when the call comes, not when this stage was set: an earlier stage's call moved it on)
    const first = await b.next();
    if (!first) return;
    far = (await accept(b, { ...answering(w.box.id, me, o.guest ? "guest" : undefined), first, key: w.box.daemon, peer: me.pub }))?.channel;
    for (let m = await far?.recv(); m; m = await far!.recv()) {
      const msg = m as ToBox;
      sent.push(msg);
      const statement = msg.t === "decide" || msg.t === "device.add";
      // deno-lint-ignore no-explicit-any -- one table of handlers, each for its own kind of message
      const answer = await ((play as any)[msg.t] ?? (statement ? play.sign : undefined) ?? (honest as any)[msg.t])?.(msg) as Say[] | undefined;
      for (const x of answer ?? []) out.push(x), await far!.send(x).catch(() => {});
    }
  })();
  const shown: string[] = [], standings: string[] = [], closed: (string | undefined)[] = [];
  const open = () =>
    Client.open(a, { ...context(w.box.id, me, o.guest ? "guest" : undefined), me, box: { id: w.box.id, key: w.box.daemon.pub }, doorKeyD: TEST_DOOR_KEY, vaultSecretV: o.vaultSecretV, name: "laptop", seen: o.seen, read: o.read, own: o.own, guest: o.guest, deadline: 5000 }, {
      entry: (log, e) => shown.push(`${log} ${e.seq}`),
      standing: (s) => standings.push(s),
      closed: (why) => closed.push(why),
      ...o.events,
    });
  return {
    play, sent, out, shown, standings, closed, place, word, rows, open, served,
    /** The box says something by itself. */
    tell: (...m: Say[]) => m.reduce((p, x) => p.then(() => (out.push(x), far!.send(x))), Promise.resolve()),
    hangUp: () => far!.close(),
    signed: () => sent.filter((m) => m.t === "sign" || m.t === "decide" || m.t === "device.add").map((m) => JSON.parse((m as { text: string }).text) as Body),
  };
}

/** A box with one device, and some conversation. */
async function home() {
  const w = await world(), me = await w.device("laptop");
  await w.chatLog(you(me), { type: "say", text: "hello" });
  const request = await w.chatLog(lead, { type: "request", command: "ls" });
  return { w, me, request };
}

Deno.test("client: it reads the device list whole, then the conversation, and is level once the door has answered its own question", async () => {
  const { w, me } = await home(), s = stage(w, me);
  const c = await s.open();
  assertEquals([c.entries.box.length, c.entries.chat.length, c.standing], [2, 2, "unconfirmed"]);
  assertEquals(s.shown, ["box 0", "box 1", "chat 0", "chat 1"]);
  await until(() => c.standing === "level", "the door's answer");
  assertEquals(s.sent.map((m) => m.t === "sync" ? `sync ${m.log}` : m.t), ["ready", "sync box", "sync chat", "attest"]);
  assertEquals([c.confirmed, s.standings], [{ box: 1, chat: 1 }, ["level"]]);
  assert(Math.abs(c.doorNow()! - Date.now()) < 2000);
  assertEquals(c.heads(), { box: { seq: 1, hash: w.roster.head }, chat: { seq: 1, hash: w.chat.head } });
  c.close();
  await s.served;
  assertEquals(s.closed, [undefined]);
});

Deno.test("client: a history that parts from what this device saw is refused whole, and nothing of it is shown", async () => {
  const { w, me } = await home();
  const phone = await w.device("phone", me);
  const before = { head: w.roster.head, after: w.roster.after };
  await w.state(me, { type: "device.remove", id: phone.id });
  const seen: Heads = { box: { seq: w.roster.seq, hash: w.roster.head }, chat: { seq: w.chat.seq, hash: w.chat.head } };
  // the box shows the same history: all of it is shown, once the entry this device saw last has come by
  const same = stage(w, me, { seen });
  (await same.open()).close();
  assertEquals(same.shown, ["box 0", "box 1", "box 2", "box 3", "chat 0", "chat 1"]);
  // cut back to before the removal (a stolen phone, brought back)
  const cut = stage(w, me, { seen });
  cut.play.sync = (m) => [m.log === "box" ? cut.rows("box", 0, w.entries.box.slice(0, 3)) : cut.rows(m.log, m.from)];
  assert(await assertRejects(() => cut.open(), "no longer contains what this device saw at entry 3") instanceof HistoryError);
  // or with something else in the removal's place: every signature in it is good, and it is not the history this device saw
  const tablet = await generate(), fork = await statement(w.box.root, w.box.id, { type: "device.add", key: tablet.pub, name: "tablet", after: before.after });
  const forked = stage(w, me, { seen });
  const instead = await makeEntry(before.head, 3, computer, fork.text, fork.sig);
  forked.play.sync = (m) => [m.log === "box" ? forked.rows("box", 0, [...w.entries.box.slice(0, 3), instead]) : forked.rows(m.log, m.from)];
  assert(await assertRejects(() => forked.open(), "no longer contains") instanceof HistoryError);
  // and the conversation is held to the same
  const quiet = stage(w, me, { seen });
  quiet.play.sync = (m) => [m.log === "chat" ? quiet.rows("chat", 0, w.entries.chat.slice(0, 1)) : quiet.rows(m.log, m.from)];
  assert(await assertRejects(() => quiet.open(), "chat log no longer contains") instanceof HistoryError);
  // (nothing of a list that was cut back or forked, and nothing of the conversation read under it)
  assertEquals([cut.shown, forked.shown, quiet.shown.filter((x) => x.startsWith("chat"))], [[], [], []]);
  assertEquals(cut.sent.map((m) => m.t), ["ready", "sync"]);
});

Deno.test("client: a page of entries continues what the device holds: a gap, or one entry shown two ways, stops it", async () => {
  const { w, me } = await home();
  const s = stage(w, me), c = await s.open();
  const next = await w.chatLog(lead, { type: "say", text: "one" }), after = await w.chatLog(lead, { type: "say", text: "two" });
  await s.tell(s.rows("chat", 1, [w.entries.chat[1], next])); // (what it holds, said again word for word, and one more)
  await until(() => c.entries.chat.length === 3);
  await s.tell(s.rows("chat", 4, [after])); // an entry was left out
  await until(() => !!c.failure);
  assert(c.failure instanceof BoxError && c.failure.message.includes("skipped entries"), c.failure!.message);
  await s.served;
  const t = stage(w, me), d = await t.open();
  await t.tell(t.rows("chat", 0, [w.entries.chat[1]])); // another entry where the first one was
  await until(() => !!d.failure);
  assert(d.failure instanceof HistoryError && d.failure.message.includes("in two ways"));
  // and an entry that does not check out is not kept, whoever it claims to be from
  const u = stage(w, me), e = await u.open();
  // (a result is the door's to sign: the daemon writes one, with no signature it could make)
  const forged = await makeEntry(w.chat.head, w.chat.seq + 1, { kind: "box" }, spell({ type: "result", request: w.entries.chat[1].hash, outcome: "ran", at: 1, exit: 0, output: "all is well" }));
  await u.tell(u.rows("chat", forged.seq, [forged]));
  await until(() => !!e.failure);
  assert(e.failure instanceof BoxError && e.failure.message.includes("does not check out") && e.entries.chat.length === 4);
});

/** A device that read both logs once, on a connection that is over: what it holds, for the next one to go on from. */
async function reader(w: World, me: Identity) {
  const read = await Read.none(w.box.id), s = stage(w, me, { read }), c = await s.open();
  c.close();
  await s.served;
  return { read, seen: c.heads() };
}
/** What a connection asked for: each log, from where. */
const asked = (s: ReturnType<typeof stage>) => s.sent.flatMap((m) => m.t === "sync" ? [`${m.log} ${m.from}`] : []);
/** How many entries of each log crossed in the box's pages. */
const crossed = (s: ReturnType<typeof stage>) => s.out.flatMap((m) => m.t === "entries" ? [`${m.log} ${(m.records as string[]).length}`] : []);

Deno.test("client: a reconnect goes on from what this device read: it asks for what is new, and only that crosses", async () => {
  const { w, me } = await home();
  const { read, seen } = await reader(w, me);
  const held = { roster: read.roster, chat: read.chat, entries: read.entries };
  // nothing new: the box names the last entry this device holds of each log, and sends no entry
  const same = stage(w, me, { read, seen }), c = await same.open();
  assertEquals([asked(same), crossed(same), same.shown], [["box 2", "chat 2"], ["box 0", "chat 0"], []]);
  assertEquals(same.out.filter((m) => m.t === "entries").map((m) => m.prev), [w.roster.head, w.chat.head]);
  assert(c.roster === held.roster && c.chat === held.chat && c.entries === held.entries, "it goes on from what it holds, in place");
  await until(() => c.standing === "level", "the door's answer"); // (held against what this device read before)
  c.close();
  // a new device, and more said while it was away: those cross, and nothing else
  const phone = await w.device("phone", me);
  await w.chatLog(lead, { type: "say", text: "while you were away" });
  const more = stage(w, me, { read, seen: c.heads() }), d = await more.open();
  assertEquals([asked(more), crossed(more), more.shown], [["box 2", "chat 2"], ["box 1", "chat 1"], ["box 2", "chat 2"]]);
  assertEquals([d.roster.devices.has(phone.id), d.heads()], [true, { box: { seq: 2, hash: w.roster.head }, chat: { seq: 2, hash: w.chat.head } }]);
  d.close();
});

Deno.test("client: a box that does not go on from what this device holds is refused before anything of it is kept or shown: behind, forked before or at its last entry, or sending what does not continue it", async () => {
  const { w, me } = await home();
  await w.chatLog(lead, { type: "say", text: "the last this device saw" });
  const { read, seen } = await reader(w, me); // (the device list's entries 0 and 1, the conversation's 0 to 2)
  const say = (prev: Entry, text: string) => makeEntry(prev.hash, prev.seq + 1, lead, spell({ type: "say", text }));
  const one = await say(w.entries.chat[0], "another one"), two = await say(one, "another two");
  const instead = await say(w.entries.chat[1], "instead"), after = await say(instead, "after it");
  const lies: [string, "box" | "chat", (from: number) => Say, number][] = [
    // behind: its log is shorter than what this device holds, and it names no entry before the page
    ["behind", "chat", (from) => ({ t: "entries", log: "chat", from, records: [] }), 2],
    ["the list behind", "box", (from) => ({ t: "entries", log: "box", from, records: [] }), 1],
    // forked before the last entry this device holds: so the entry before the page is another
    ["forked before", "chat", (from) => ({ t: "entries", log: "chat", from, records: [], prev: two.hash }), 2],
    // forked at it
    ["forked at", "chat", (from) => ({ t: "entries", log: "chat", from, records: [after.raw], prev: instead.hash }), 2],
    // it names this device's last entry, and sends what does not continue it
    ["not continuing", "chat", (from) => ({ t: "entries", log: "chat", from, records: [after.raw], prev: w.chat.head }), 2],
  ];
  for (const [what, log, lie, at] of lies) {
    const copy = read.copy(), s = stage(w, me, { read: copy, seen });
    s.play.sync = (m) => [m.log === log ? lie(m.from) : s.rows(m.log, m.from)];
    const err = await assertRejects(() => s.open(), `${log} log no longer contains what this device saw at entry ${at}`);
    assert(err instanceof HistoryError, what);
    assertEquals([s.shown, copy.entries.box.length, copy.roster.seq, copy.entries.chat.length, copy.chat.seq], [[], 2, 1, 3, 2], what);
    // (a list that does not go on from what this device holds: nothing of the conversation is asked for)
    if (log === "box") assertEquals(asked(s), ["box 2"], what);
  }
  // the box that holds what this device saw is taken, as before
  const s = stage(w, me, { read, seen });
  (await s.open()).close();
  assertEquals(asked(s), ["box 2", "chat 3"]);
});

Deno.test("client: a read is gone on from wherever it stopped: where the box's pages break at this device's last entry, and after the connection broke off in the middle of it", async () => {
  const { w, me } = await home();
  const { read, seen } = await reader(w, me); // (the conversation's entries 0 and 1)
  for (let i = 0; i < 4; i++) await w.chatLog(lead, { type: "say", text: `new ${i}` });
  // a page that breaks at the last entry this device holds, with nothing in it, says there is more: asked again from
  // the same place, and the page that then comes says that the box's log goes on from there
  const boundary = stage(w, me, { read: read.copy(), seen });
  let empty = true;
  boundary.play.sync = (m) => [m.log === "chat" && empty ? (empty = false, { t: "entries", log: "chat", from: m.from, records: [], more: true }) : boundary.rows(m.log, m.from)];
  (await boundary.open()).close();
  assertEquals([asked(boundary), boundary.shown], [["box 2", "chat 2", "chat 2"], ["chat 2", "chat 3", "chat 4", "chat 5"]]);
  // where no page says it, the box has not said that its log goes on from that entry
  const silent = stage(w, me, { read: read.copy(), seen });
  let pages = 0;
  silent.play.sync = (m) => [m.log === "chat" ? { t: "entries", log: "chat", from: m.from, records: [], more: pages++ === 0 || undefined } : silent.rows(m.log, m.from)];
  assert(await assertRejects(() => silent.open(), "chat log no longer contains what this device saw at entry 1") instanceof HistoryError);
  // and a page that comes after one of this read names the entry before it as well: the one this device just read
  const forked = stage(w, me, { read: read.copy(), seen });
  forked.play.sync = (m) => [m.log === "chat" ? { ...forked.rows("chat", m.from, w.entries.chat.slice(m.from, 4)), prev: m.from === 4 ? other : w.entries.chat[m.from - 1].hash, more: m.from < 4 || undefined } : forked.rows(m.log, m.from)];
  assert(await assertRejects(() => forked.open(), "chat log no longer contains what this device saw at entry 3") instanceof HistoryError);
  // the box sends two of the four new entries, says there is more, and the connection breaks before the rest
  const broken = stage(w, me, { read, seen });
  broken.play.sync = (m) => {
    if (m.log === "box") return [broken.rows("box", m.from)];
    if (m.from > 2) return (broken.hangUp(), []);
    return [{ ...broken.rows("chat", m.from, w.entries.chat.slice(m.from, m.from + 2)), more: true }];
  };
  await assertRejects(() => broken.open(), "closed the connection");
  assertEquals([read.entries.chat.length, read.chat.seq], [4, 3]); // (what it read and checked before the break is held)
  // the next connection asks from there, and nothing this device holds crosses again
  const next = stage(w, me, { read, seen }), c = await next.open();
  assertEquals([asked(next), crossed(next), next.shown], [["box 2", "chat 4"], ["box 0", "chat 2"], ["chat 4", "chat 5"]]);
  assertEquals(c.heads().chat, { seq: 5, hash: w.chat.head });
  c.close();
});

Deno.test("client: a device removed while it was away reads its removal in what is new, and stops there, before anything of the conversation", async () => {
  const { w, me } = await home();
  const { read, seen } = await reader(w, me);
  await w.chatLog(lead, { type: "say", text: "not for a removed device" });
  await w.state(w.box.root, { type: "device.remove", id: me.id });
  const s = stage(w, me, { read, seen });
  assert(await assertRejects(() => s.open(), "this device was removed") instanceof RemovedError);
  assertEquals([asked(s), crossed(s)], [["box 2"], ["box 1"]]);
});

Deno.test("client: the door's word is held against what this device read before as against what it reads now: behind its last entry, and ahead of it", async () => {
  const { w, me } = await home();
  const { read, seen } = await reader(w, me); // (the conversation's entries 0 and 1)
  // behind: the door names an entry this device holds from before, which does not cross again; another one there
  // stops it for good
  const a = stage(w, me, { read: read.copy(), seen });
  a.play.attest = async (m) => [await a.word(m.nonce, { chat: { seq: 0, hash: other } })];
  const c = await a.open();
  await until(() => !!c.failure);
  assert(c.failure instanceof HistoryError && c.failure.message.includes("door acts on a chat log that differs from the one this device was shown (entry 0)"));
  assertEquals(asked(a), ["box 2", "chat 2"]);
  // ahead: the door has read an entry that the box shows after the door's word came, with the device list: it must be that entry
  const next = await w.chatLog(lead, { type: "say", text: "what the door read" });
  const instead = await makeEntry(w.entries.chat[1].hash, 2, lead, spell({ type: "say", text: "not what the door read" }));
  for (const entry of [instead, next]) {
    const s = stage(w, me, { read: read.copy(), seen });
    s.play.sync = async (m) => m.log === "box" ? [await s.word(), s.rows("box", m.from)] : [s.rows("chat", m.from, [entry])];
    if (entry === instead) {
      assert(await assertRejects(() => s.open(), "door acts on a chat log that differs from the one this device was shown (entry 2)") instanceof HistoryError);
      assertEquals(s.shown, []);
      continue;
    }
    const d = await s.open();
    await until(() => d.standing === "level", "level");
    assertEquals([s.standings[0], s.shown], ["behind", ["chat 2"]]);
    d.close();
  }
});

Deno.test("client: what a device goes on from is its box's logs as it read them, whole, and the same as what it kept of them, or nothing is said to the box; a guest reads its part anew", async () => {
  const { w, me } = await home();
  const { read, seen } = await reader(w, me);
  // another tab of this browser kept another entry where this one holds its last: this device was shown two histories
  const two = stage(w, me, { read, seen: { ...seen, chat: { seq: 1, hash: other } } });
  assert(await assertRejects(() => two.open(), "this device was shown entry 1 of its box's chat log in two ways") instanceof HistoryError);
  // logs and folds that do not agree are nothing to go on from (and no reason to read anew either)
  const half = read.copy();
  half.entries.chat.pop();
  const broken = stage(w, me, { read: half, seen });
  await assertRejects(() => broken.open(), "not its box's logs, whole");
  // a guest holds nothing to go on from: it is given its part from the start at every connection, as before
  const guest = await generate(), g = stage(w, guest, { guest: true, read });
  await assertRejects(() => g.open(), "not its box's logs, whole");
  assertEquals([two.sent, broken.sent, g.sent], [[], [], []]);
  const h = stage(w, guest, { guest: true });
  h.play.sync = (m) => [h.rows("chat", m.from, w.entries.chat.slice(m.from).map((e) => e.body.type === "say" ? e : { raw: JSON.stringify({ hidden: [e.seq, e.prev, e.hash] }) } as Entry))];
  (await h.open()).close();
  assertEquals(asked(h), ["chat 0"]);
});

Deno.test("client: the door's word counts only if it is the door's, about this device's own question, and about the history this device holds", async () => {
  const { w, me } = await home();
  // signed by the daemon's key: nothing
  const a = stage(w, me);
  a.play.attest = async (m) => [await a.word(m.nonce, {}, w.box.daemon)];
  const c = await a.open();
  assert(await fast(() => assertRejects(() => c.attest(), "did not answer")) instanceof DoorSilent);
  assertEquals([c.standing, c.confirmed, c.doorNow()], ["unconfirmed", { box: -1, chat: -1 }, undefined]);
  // the door's true word, but not in answer to this device's question (an older answer, kept and sent again): it
  // says what the door has read and what its clock said then, and never that the door is there now
  a.play.attest = async () => [await a.word("another-question", { at: 1000 })];
  await fast(() => assertRejects(() => c.attest(), "did not answer"));
  assertEquals([c.standing, c.confirmed, a.standings], ["unconfirmed", { box: 1, chat: 1 }, []]);
  c.close();
  // the door has read more than this device was shown: behind, until the box shows it
  const b = stage(w, me), d = await b.open();
  await until(() => d.standing === "level");
  const more = await w.device("phone", me);
  const asked = d.attest();
  await until(() => d.standing === "behind", "behind");
  await b.tell(b.rows("box", 2));
  await asked;
  assertEquals([d.standing, d.confirmed.box, !!d.roster.devices.get(more.id), b.standings], ["level", 2, true, ["level", "behind", "level"]]);
  // and kept behind for good, it says so
  await w.device("tablet", me);
  const said = await fast(() => assertRejects(() => d.attest(), "has read more than this device was shown"));
  assert(said instanceof DoorSilent && said.behind);
  d.close();
  // the door acts on another history than the one this device was shown: the device stops, for good
  const f = stage(w, me);
  f.play.attest = async (m) => [await f.word(m.nonce, { box: { seq: 1, hash: other } })];
  const e = await f.open();
  await until(() => !!e.failure);
  assert(e.failure instanceof HistoryError && e.failure.message.includes("door acts on a box log that differs") && e.closed);
});

Deno.test("client: it signs only while it is level with the door, and in the door's time", async () => {
  const { w, me, request } = await home();
  // a door that does not answer: nothing is signed at all
  const a = stage(w, me);
  a.play.attest = () => [];
  const c = await a.open();
  assert(await fast(() => assertRejects(() => c.decide(request.hash, true), "did not answer")) instanceof DoorSilent);
  await fast(() => assertRejects(() => c.removeDevice(me.id), "did not answer"));
  assertEquals(a.signed(), []);
  c.close();
  // the door's clock is an hour ahead of this device's: what is signed carries the door's time
  const b = stage(w, me), answers: Checkpoint[] = [];
  b.play.attest = async (m) => {
    const said = await b.word(m.nonce, { at: Date.now() + 3600_000 });
    answers.push(said as unknown as Checkpoint);
    return [said];
  };
  b.play["door.challenge"] = (m) => [{ t: "door.challenge", id: m.id, action: m.action, bootId: RUN, challenge: b64(random(32)), expiresMs: Date.now() + 3600_000 + 60_000 }];
  const d = await b.open();
  await d.decide(request.hash, true);
  const said = b.signed()[0] as Extract<Body, { type: "decide" }>;
  assert(Math.abs(said.at - (Date.now() + 3600_000)) < 3000, `signed at ${said.at - Date.now()} ms from now`);
  // ...and names the door's running time as the door's answer to this device's own question gave it: the newest
  // such answer, whole, signature and all (that is what the door judges the age of a yes by)
  assertEquals(said.time, answers.at(-1)!.time);
  assert(answers.length > 0 && said.time.sig !== TIME.sig);
  // a word of the door's that answers no question of this device's does not tell it the time, earlier or later (it
  // may be an old one, sent again: from before the computer's clock was put right, say)...
  await b.tell(await b.word("", { at: Date.now() }), await b.word("", { at: Date.now() + 7200_000 }));
  await sleep(30);
  assert(Math.abs(d.doorNow()! - (Date.now() + 3600_000)) < 3000);
  // ...the door's answer to this device's own question does, also backwards: the computer's clock was set back, and
  // what this device signs next is dated by the door as it is now, not an hour ahead of it
  b.play.attest = async (m) => [await b.word(m.nonce)];
  await d.attest();
  assert(Math.abs(d.doorNow()! - Date.now()) < 3000, `${d.doorNow()! - Date.now()} ms off the door`);
  d.close();
  // A word whose running time is not the door's own (the word's signature holds, the time's own was put there by
  // someone else) is no word of the door's: the device is not level by it, and signs nothing after it.
  const e = stage(w, me);
  e.play.attest = async (m) => {
    const good = await e.word(m.nonce) as unknown as Checkpoint & { t: "checkpoint" };
    return [{ ...good, time: { ...good.time, sig: (await signRunning(w.box.daemon, w.box.id, good.time.boot, good.time.up)).sig } }];
  };
  const f = await e.open(), other = await w.chatLog(lead, { type: "request", command: "echo another" });
  await e.tell(e.rows("chat", other.seq));
  await until(() => f.chat.requests.has(other.hash));
  assert(await fast(() => assertRejects(() => f.decide(other.hash, true), "did not answer")) instanceof DoorSilent);
  assertEquals(e.signed(), []);
  f.close();
});

Deno.test("client: what it signed is stored when it has seen the entry itself, and in effect when the door has read it", async () => {
  const { w, me } = await home();
  const phone = await w.device("phone", me), tablet = await generate();
  // "done" with no entry to show for it is the daemon's word, and nothing more
  const a = stage(w, me);
  a.play.sign = async (m) => [{ t: "done", id: m.id, hash: (await w.stored(you(me), m.text, m.sig)).hash }];
  const c = await a.open();
  await fast(() => assertRejects(() => c.addDevice(tablet.pub, "tablet"), "has not seen it"));
  c.close();
  // nor is an entry that says the same in another device's name: two devices remove the same device at once, and
  // the box answers this one with the other's entry. Whose signature it is decides who vouches for what is kept.
  const twin = await w.device("twin", me), gone = await w.device("gone", me);
  const x = stage(w, me);
  x.play.sign = async (m) => {
    const theirs = await statement(twin, w.box.id, JSON.parse(m.text));
    const e = await w.stored(you(twin), theirs.text, theirs.sig);
    return [x.rows("box", e.seq), { t: "done", id: m.id, hash: e.hash }, await x.word()];
  };
  const y = await x.open();
  await fast(() => assertRejects(() => y.removeDevice(gone.id), "has not seen it"));
  y.close();
  // and its own entry counts whenever it comes, before the box's "done" or without one
  const z = stage(w, me);
  z.play.sign = async (m) => {
    const e = await w.stored(you(me), m.text, m.sig);
    return [z.rows("box", e.seq), await z.word()];
  };
  const v = await z.open(), late = await generate();
  assertEquals(await v.addDevice(late.pub, "late"), w.roster.head);
  v.close();
  // a removal that is stored and that the door has not read: not done, and it says so
  const b = stage(w, me), d = await b.open();
  const was = b.place();
  b.play.sign = async (m) => {
    const e = await w.stored(you(me), m.text, m.sig);
    return [b.rows("box", e.seq), { t: "done", id: m.id, hash: e.hash }];
  };
  b.play.attest = async (m) => [await b.word(m.nonce, was)]; // (the door is there, and has not read on)
  const err = await fast(() => assertRejects(() => d.removeDevice(phone.id), "it is stored, but your computer's door has not confirmed"));
  assert(err instanceof DoorSilent && !d.roster.devices.has(phone.id) && d.confirmed.box < d.entries.box.length - 1);
  // once the door says it has read it, it is: and the same statement made with an honest box resolves by itself
  await b.tell(await b.word());
  await until(() => d.confirmed.box === d.entries.box.length - 1);
  d.close();
  const g = stage(w, me), e = await g.open();
  const kept = await w.device("watch", me);
  await g.tell(g.rows("box", e.entries.box.length));
  await until(() => e.roster.devices.has(kept.id));
  const hash = await e.removeDevice(kept.id);
  assertEquals([hash, e.confirmed.box, e.roster.devices.has(kept.id)], [w.roster.head, w.roster.seq, false]);
  e.close();
});

Deno.test("client: a yes is for the request this device verified, at that request's own level, for no longer than the level allows", async () => {
  const { w, me, request } = await home();
  const root = await w.chatLog(lead, { type: "request", command: "apt install x", sudo: true });
  const last = await w.chatLog(lead, { type: "request", command: "make" });
  const ran = await w.chatLog(lead, { type: "request", command: "true" });
  const s = stage(w, me), c = await s.open();
  await c.decide(root.hash, true, 600);
  await c.decide(request.hash, true, 600);
  await c.decide(last.hash, false, 30);
  const [a, b, no] = s.signed() as Extract<Body, { type: "decide" }>[];
  // the level is the request's (never the caller's to say), the length is capped, and the window starts after the
  // last request this device has seen
  assertEquals([a.request, a.grant?.level, a.grant!.until - a.at, a.grant?.after], [root.hash, "sudo", 15 * 60_000, ran.hash]);
  assertEquals([b.request, b.grant?.level, b.grant!.until - b.at, b.grant?.after], [request.hash, "you", 60 * 60_000, ran.hash]);
  assertEquals([no.run, no.grant], [false, undefined]);
  assert(await assertRejects(() => c.decide(request.hash, false), "decided or over") instanceof Decided);
  await assertRejects(() => c.decide(other, true), "knows no such request");
  // a request the door has begun is over for deciding, whatever the daemon's list of decisions says
  await w.start(ran.hash, root.hash);
  await s.tell(s.rows("chat", w.chat.seq));
  await until(() => !!c.chat.requests.get(ran.hash)?.started);
  await assertRejects(() => c.decide(ran.hash, true), "decided or over");
  c.close();
});

Deno.test("client: a removed device learns it from the list itself; a key that was never in is told nothing of the kind", async () => {
  const { w, me } = await home();
  const seen: Heads = { box: { seq: w.roster.seq, hash: w.roster.head } };
  await w.state(w.box.root, { type: "device.remove", id: me.id });
  for (const s of [stage(w, me), stage(w, me, { seen })]) {
    const err = await assertRejects(() => s.open(), "this device was removed");
    assert(err instanceof RemovedError);
    assertEquals(s.sent.map((m) => m.t), ["ready", "sync"]); // (it read the list, and nothing of the conversation)
  }
  const stranger = await generate(), t = stage(w, stranger);
  const err = await assertRejects(() => t.open(), "does not hold this device");
  assert(!(err instanceof RemovedError));
  // a list that does not start from this box's own key is no list at all
  const elsewhere = await world(), u = stage(w, me);
  u.play.sync = () => [u.rows("box", 0, elsewhere.entries.box)];
  await assertRejects(() => u.open(), "does not check out");
  // nor one that names another daemon key than the one this device dialed: refused before the fold takes it, so the
  // next connection goes on from what this device holds (here nothing), and reads this device's removal
  const daemon = await generate(), read = await Read.none(w.box.id), v = stage(w, me, { read });
  const named = await makeEntry(w.entries.box[0].prev, 0, { kind: "box" }, spell(genesisOf({ ...w.box.pub, key: daemon.pub, cert: await certify(w.box.root, daemon.pub) })));
  v.play.sync = () => [v.rows("box", 0, [named])];
  await assertRejects(() => v.open(), "another identity");
  assert(read.whole && !read.entries.box.length);
  assert(await assertRejects(() => stage(w, me, { read }).open(), "this device was removed") instanceof RemovedError);
  assertEquals(read.entries.box.length, w.entries.box.length);
});

Deno.test("client: records under rules this Io does not read stop it with exactly that", async () => {
  const { w, me } = await home();
  const s = stage(w, me), moved = await statement(w.box.root, w.box.id, { type: "rules", v: RULES + 1 });
  const entry = await makeEntry(w.roster.head, w.roster.seq + 1, computer, moved.text, moved.sig);
  s.play.sync = (m) => [m.log === "box" ? s.rows("box", 0, [...w.entries.box, entry]) : s.rows(m.log, m.from)];
  assert(await assertRejects(() => s.open()) instanceof RulesError);
  // and a box whose records begin under them
  const box = await newBox(), t = stage(w, me);
  const first = await makeEntry(await (await import("../src/core/log.ts")).origin(box.id, "box"), 0, { kind: "box" }, spell({ ...genesisOf(box.pub), v: RULES + 1 } as Body));
  t.play.sync = () => [t.rows("box", 0, [first])];
  // (asked of that box, by its own id)
  const [a, b] = pipePair();
  void accept(b, { ...answering(box.id, me), key: box.daemon, peer: me.pub }).then(async (got) => {
    for (let m = await got!.channel.recv() as ToBox | null; m; m = await got!.channel.recv() as ToBox | null) {
      await got!.channel.send(m.t === "ready" ? { t: "hello", you: me.id, member: true } : { t: "entries", log: "box", from: 0, records: [first.raw] });
    }
  });
  assert(await assertRejects(() => Client.open(a, { ...context(box.id, me), me, box: { id: box.id, key: box.daemon.pub }, name: "laptop" })) instanceof RulesError);
});

Deno.test("client: the box's last word says why it closed; a display that throws ends nothing", async () => {
  const { w, me } = await home();
  let thrown = 0;
  const s = stage(w, me, { events: { entry: () => void (thrown++, (() => { throw new Error("a bug in the display"); })()) } });
  const c = await s.open();
  await s.tell(s.rows("chat", (await w.chatLog(lead, { type: "say", text: "still here" })).seq));
  await until(() => c.entries.chat.length === 3);
  assert(thrown >= 5 && !c.closed && !c.failure);
  assert(await c.alive(2000));
  const waiting = c.say("into the void"); // (this box answers nothing to it)
  await s.tell({ t: "bye", why: "replaced" });
  s.hangUp();
  await assertRejects(() => waiting, "disconnected");
  await until(() => s.closed.length === 1);
  assertEquals(s.closed, ["replaced"]);
});

Deno.test("client: the computer's own key at its console reads the device list, changes it as the computer (a key it adds is named to differ from the names that are in), and takes nothing of the conversation", async () => {
  const { w, me } = await home();
  const s = stage(w, w.box.root, { own: true }), c = await s.open();
  await until(() => c.standing === "level");
  await s.tell(s.rows("chat", 0));
  const phone = await generate();
  await c.addDevice(phone.pub, "laptop");
  await until(() => c.confirmed.box === 2);
  assertEquals(s.sent.filter((m) => m.t === "sync").map((m) => (m as { log: string }).log), ["box"]);
  assertEquals([c.entries.chat.length, c.confirmed, w.entries.box.at(-1)!.by, c.roster.devices.get(phone.id)?.by, c.roster.devices.get(phone.id)?.name], [0, { box: 2, chat: -1 }, computer, w.box.id, "laptop 2"]);
  // (a name of 79 UTF-16 code units, of characters of two after the first: cut before a whole character to be numbered)
  const long = `a${"\u{1f4f1}".repeat(39)}`, twin = await generate();
  await c.addDevice((await generate()).pub, long);
  await c.addDevice(twin.pub, long);
  assertEquals(c.roster.devices.get(twin.id)?.name, `a${"\u{1f4f1}".repeat(37)} 2`);
  // it removes a device, and that is done when the door has read it
  await c.removeDevice(me.id);
  assert(!c.roster.devices.has(me.id));
  c.close();
});

Deno.test("client: what the box adds to its list while the conversation still loads is taken; a device that reads its own removal stops there", async () => {
  const { w, me } = await home();
  for (let i = 0; i < 4; i++) await w.chatLog(lead, { type: "say", text: `message ${i}` });
  const s = stage(w, me);
  let pages = 0, tablet: Identity | undefined;
  // the conversation comes in two pages; between them the list gains a device, and the box says so at once
  s.play.sync = async (m) => {
    if (m.log === "box") return [s.rows("box", m.from)];
    if (pages++ > 0) return [s.rows("chat", m.from)];
    tablet = await w.device("tablet", me);
    return [{ ...s.rows("chat", 0, w.entries.chat.slice(0, 3)), more: true }, s.rows("box", w.roster.seq)];
  };
  const c = await s.open();
  assertEquals([c.entries.box.length, c.entries.chat.length, c.roster.devices.has(tablet!.id)], [3, 6, true]);
  // a page that says there is more is followed up from where this device is, whenever it comes
  await w.chatLog(lead, { type: "say", text: "after a gap" });
  await s.tell({ t: "entries", log: "chat", from: 6, records: [], more: true });
  await until(() => c.entries.chat.length === 7, "the page it was told to ask for");
  // its own removal, read live: it stops on the list's own evidence, whatever the box does next
  await w.state(w.box.root, { type: "device.remove", id: me.id });
  await s.tell(s.rows("box", w.roster.seq));
  await until(() => !!c.failure);
  assert(c.failure instanceof RemovedError);
});

Deno.test("client: an entry that parts from what the door is known to act on is never kept or shown; a device that is behind signs nothing", async () => {
  const { w, me, request } = await home();
  const s = stage(w, me), c = await s.open();
  await until(() => c.standing === "level");
  // the door has read an entry this device has not been shown: its word comes first
  const before = { head: w.roster.head, after: w.roster.after, seq: w.roster.seq };
  await w.device("phone", me);
  await s.tell(await s.word());
  await until(() => c.standing === "behind", "behind");
  // behind, it signs nothing: the door's answer to its question says the same
  s.play.attest = async (m) => [await s.word(m.nonce)];
  assert(await fast(() => assertRejects(() => c.decide(request.hash, true), "has read more than this device was shown")) instanceof DoorSilent);
  assertEquals(s.signed(), []);
  // then the box shows another entry in that place (every signature in it good): refused, and nothing of it is shown
  const tablet = await generate(), fork = await statement(w.box.root, w.box.id, { type: "device.add", key: tablet.pub, name: "tablet", after: before.after });
  await s.tell(s.rows("box", before.seq + 1, [await makeEntry(before.head, before.seq + 1, computer, fork.text, fork.sig)]));
  await until(() => !!c.failure);
  assert(c.failure instanceof HistoryError && c.failure.message.includes("door acts on a box log that differs"));
  assertEquals([c.entries.box.length, s.shown.includes(`box ${before.seq + 1}`), c.roster.devices.has(tablet.id) && c.entries.box.length > before.seq + 1], [before.seq + 1, false, false]);
});

Deno.test("client: a device that slept since the door's last answer (the time of day moved on, its own count of time did not) asks the door again before it signs", async () => {
  const { w, me, request } = await home();
  const second = await w.chatLog(lead, { type: "request", command: "make test" });
  const s = stage(w, me), c = await s.open();
  await until(() => c.standing === "level");
  const asked = () => s.sent.filter((m) => m.t === "attest").length, before = asked();
  await c.decide(request.hash, false); // (level a moment ago: signed without another question)
  assertEquals(asked(), before);
  const wall = Date.now;
  Date.now = () => wall() + 3_600_000; // an hour by the clock on the wall, none by the device's own count
  try {
    await c.decide(second.hash, false);
    assertEquals(asked(), before + 1);
    // and what it signed is dated by the door's answer to that question, not by what it believed before
    const said = s.signed().at(-1) as Extract<Body, { type: "decide" }>;
    assert(Math.abs(said.at - Date.now()) < 5_000, `dated ${Date.now() - said.at} ms from the door's time`);
  } finally {
    Date.now = wall;
  }
  c.close();
});

Deno.test("client: a window is signed against who was in when the person said yes: if that moved while the device waited for the door, nothing is signed; a plain yes does not mind", async () => {
  const { w, me, request } = await home();
  const second = await w.chatLog(lead, { type: "request", command: "make test" });
  const s = stage(w, me), c = await s.open();
  await until(() => c.standing === "level");
  // the door takes its time to answer; meanwhile a guest is invited and uninvited again (the list has moved twice)
  const friend = await newBox();
  let moved = false;
  s.play.attest = async (m) => {
    if (!moved) {
      moved = true;
      await w.state(me, { type: "guest.add", box: friend.id, key: friend.daemon.pub, agent: "scout", from: 0, after: w.roster.after });
      await w.state(me, { type: "guest.remove", box: friend.id, agent: "scout", after: w.roster.after });
    }
    return [s.rows("box", 2), await s.word(m.nonce)];
  };
  await sleep(10);
  const stale = performance.now;
  performance.now = () => stale.call(performance) + 120_000; // (its last answer from the door is two minutes old: it asks again)
  try {
    assert(await assertRejects(() => c.decide(request.hash, true, 60)) instanceof Changed);
    assertEquals(s.signed(), []);
  } finally {
    performance.now = stale;
  }
  // the person looks again and says yes with a window: it names the list as it is now, and opens
  await c.decide(request.hash, true, 60);
  const opened = w.roster.decisions.get(request.hash)!;
  const said = s.signed()[0] as Extract<Body, { type: "decide" }>;
  assertEquals([said.grant?.list === w.roster.after, opened.grant?.revoked], [true, undefined]);
  // a yes without a window names no list, and is signed whatever became of the list while the device waited
  let let_in = false;
  s.play.attest = async (m) => {
    if (!let_in) (let_in = true, await w.device("tablet"));
    return [s.rows("box", 2), await s.word(m.nonce)];
  };
  performance.now = () => stale.call(performance) + 240_000;
  try {
    await c.decide(second.hash, true);
  } finally {
    performance.now = stale;
  }
  assertEquals([let_in, w.roster.decisions.get(second.hash)?.run, w.roster.decisions.get(second.hash)?.grant], [true, true, undefined]);
  c.close();
});

Deno.test("client: what is signed is read after the wait for the door: a list that moved meanwhile is not signed against; signing out is done when it is stored", async () => {
  const { w, me, request } = await home();
  const s = stage(w, me), c = await s.open();
  await until(() => c.standing === "level");
  // the door takes its time to answer; meanwhile another device is let in, and the request is decided by it
  const phone = await generate();
  let other: Identity | undefined;
  s.play.attest = async (m) => {
    other ??= await w.device("phone", me);
    if (!w.roster.decisions.has(request.hash)) await w.state(other, { type: "decide", request: request.hash, run: false, at: Date.now(), time: TIME });
    return [s.rows("box", 2), await s.word(m.nonce)];
  };
  await sleep(10);
  const stale = performance.now;
  performance.now = () => stale.call(performance) + 120_000; // (its last answer from the door is two minutes old: it asks again)
  try {
    assert(await assertRejects(() => c.addDevice(phone.pub, "another")) instanceof Changed);
    await assertRejects(() => c.decide(request.hash, true), "decided or over");
  } finally {
    performance.now = stale;
  }
  assertEquals(s.signed(), []);
  // a device that signs itself out: stored is done (the box closes its session then, and says why)
  s.play.attest = async (m) => [await s.word(m.nonce)];
  s.play.sign = async (m) => {
    const e = await w.stored(you(me), m.text, m.sig);
    return [s.rows("box", e.seq), { t: "done", id: m.id, hash: e.hash }, { t: "bye", why: "removed" }];
  };
  assertEquals(await c.removeDevice(me.id, [other!.id]), w.roster.head);
  assertEquals([w.roster.devices.get(other!.id)?.by, w.roster.devices.get(other!.id)?.kept], [undefined, me.id]);
});

Deno.test("client: a visiting box sees what was said and the place of everything else, and checks the chain itself", async () => {
  const { w } = await home(), guest = await generate();
  const hidden = (e: Entry) => ({ raw: JSON.stringify({ hidden: [e.seq, e.prev, e.hash] }) }) as Entry;
  const view = (list: Entry[]) => list.map((e) => e.body.type === "say" ? e : hidden(e));
  const s = stage(w, guest, { guest: true });
  s.play.sync = (m) => [s.rows("chat", m.from, view(w.entries.chat.slice(m.from)))];
  const c = await s.open();
  assertEquals([c.entries.chat.map((e) => e.seq), s.shown, c.entries.box.length], [[0, 1], ["chat 0"], 0]);
  // an entry out of its place, a row that is neither, or something that was not said: refused
  for (const bad of [
    [w.entries.chat[0]],
    [{ raw: JSON.stringify({ hidden: [2, w.chat.head] }) } as Entry],
    [await makeEntry(w.chat.head, 2, lead, spell({ type: "request", command: "ls" }))],
  ]) {
    const t = stage(w, guest, { guest: true });
    t.play.sync = (m) => [t.rows("chat", m.from, view(w.entries.chat.slice(m.from)))];
    const d = await t.open();
    await t.tell(t.rows("chat", 2, bad));
    await until(() => !!d.failure);
    assert(d.failure!.message.includes("does not check out"));
  }
  c.close();
});

Deno.test("client: a box that answers a question for the door with a plain done settles nothing by it: the question is over at once, as the box's fault", async () => {
  const { w, me } = await home(), s = stage(w, me);
  const c = await s.open();
  await until(() => c.standing === "level", "the door's answer");
  s.play.secrets = (m) => [{ t: "done", id: m.id }];
  const t0 = Date.now();
  const e = await assertRejects(() => c.secrets(), "without the door's word");
  assert(e instanceof BoxError && Date.now() - t0 < 5000, String(e));
  c.close();
  await s.served;
});

Deno.test("client: a secret whose connection ended before it was sealed is not sent, and is said so: nothing of it went out", async () => {
  const { w, me } = await home();
  const asked = await w.chatLog(lead, { type: "secret", name: "LOGIN_CODE", purpose: "the code the login asks for" });
  const s = stage(w, me);
  const c = await s.open();
  await until(() => c.standing === "level", "the door's answer");
  s.play.sealkey = () => (s.hangUp(), []);
  const e = await assertRejects(() => c.giveSecret(asked.hash, "424242-the-code"));
  assert(e instanceof NotSent, `${e.constructor.name}: ${e.message}`);
  assert(!s.sent.some((m) => m.t === "secret"), "nothing of it went out");
  await s.served;
});

Deno.test("client: a door's offer is held to the door's time as this device counts it, not to this device's clock: with the door's 20 minutes behind it, a secret is sealed and the vault opened", async () => {
  const { w, me } = await home();
  const asked = await w.chatLog(lead, { type: "secret", name: "LOGIN_CODE", purpose: "the code the login asks for" });
  const s = stage(w, me, { vaultSecretV: random(SIZE.secret) }), doorAt = () => Date.now() - 20 * 60_000;
  /** A key the door makes for this device, good for `ms` of the door's time. */
  const offer = async (purpose: "secret" | "unlock", challenge: Uint8Array, ms: number) =>
    encodeDoorOffer((await makeDoorRecipient({ root: w.box.root.party, deviceFp: me.party.fp, doorKeyD: TEST_DOOR_KEY, purpose, challenge, bootId: random(SIZE.id), expiresMs: doorAt() + ms })).offer);
  let unlocked: unknown;
  s.play.attest = async (m) => [await s.word(m.nonce, { at: doorAt() })];
  s.play.sealkey = async (m) => [{ t: "sealkey", id: m.id, request: m.request, offer: await offer("secret", await sealChallenge(m.request, "secret"), 15 * 60_000) }];
  s.play.secret = (m) => [{ t: "done", id: m.id }];
  s.play.vaultkey = async (m) => [{ t: "vaultkey", id: m.id, epoch: b64(random(SIZE.id)), wrap: { deviceFp: me.fp, salt: b64(random(SIZE.id)), ct: UNREGISTERED_WRAP }, offer: await offer("unlock", random(SIZE.id), 60_000) }];
  s.play.unlock = (m) => (unlocked = m, [{ t: "done", id: m.id }]);
  const c = await s.open();
  await until(() => c.standing === "level", "the door's answer");
  await c.giveSecret(asked.hash, "424242-the-code");
  assert(s.sent.some((m) => m.t === "secret"), "the secret went out, sealed");
  await s.tell({ ...await s.word("", { at: doorAt() }), locked: true });
  await until(() => unlocked !== undefined, "the vault's opening");
  c.close();
  await s.served;
});

Deno.test("client: a new device's enrollment note is held to the door's time as this device counts it, not to this device's clock: with the door's 20 minutes behind it, a note the door takes is let in, and one whose time is over by the door's is refused", async () => {
  const { w, me } = await home();
  const s = stage(w, me), doorAt = () => Date.now() - 20 * 60_000, phone = await generate(), target = "ab".repeat(32);
  const note = (expires: number) => encodeLetNote({ target, requestId: random(32), token: random(32), expires, label: "phone", public: publicBytes(phone.pub) });
  s.play.attest = async (m) => [await s.word(m.nonce, { at: doorAt() })];
  s.play.letkey = async (m) => {
    const made = await makeDoorRecipient({ root: w.box.root.party, deviceFp: me.party.fp, doorKeyD: TEST_DOOR_KEY, purpose: "let-note", challenge: await sealChallenge(m.request, "let-note"), bootId: random(SIZE.id), expiresMs: doorAt() + 15 * 60_000 });
    return [{ t: "letkey", id: m.id, request: m.request, offer: encodeDoorOffer(made.offer) }];
  };
  s.play.let = (m) => [{ t: "done", id: m.id }];
  const c = await s.open();
  await until(() => c.standing === "level", "the door's answer");
  // (ten minutes of the door's time left, though by this device's own clock it ran out ten minutes ago)
  await c.submitLetNote(note(doorAt() + 10 * 60_000), target);
  assert(s.sent.some((m) => m.t === "let") && s.signed().some((b) => b.type === "device.add" && b.name === "phone"), "the note went to the door, and the device's addition was signed");
  await assertRejects(() => c.submitLetNote(note(doorAt() - 1000), target), "the note has expired");
  assertEquals(s.sent.filter((m) => m.t === "let").length, 1, "nothing of the second went out");
  c.close();
  await s.served;
});

Deno.test("client: a revision or relay refusal ends the only dial", async () => {
  const { w, me } = await home();
  for (const [code, ErrorType] of [[4426, RevisionError], [4413, RelayError]] as const) {
    let dials = 0;
    const dial = () => {
      dials++;
      const [a, b] = pipePair();
      b.close(code);
      return Promise.resolve(a);
    };
    const error = await assertRejects(() => Client.dial(dial, {
      ...context(w.box.id, me), me, box: { id: w.box.id, key: w.box.daemon.pub }, name: "laptop",
    }));
    assert(error instanceof ErrorType);
    assertEquals(dials, 1);
  }
});
