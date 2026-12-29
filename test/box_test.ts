// The box end to end, in memory: the computer's own key lets in the first device, the device talks to an agent, the
// agent asks for a host command, the person approves it from the device, the door runs it and signs what happened,
// and removing a device cuts it off. Then each part's own promises: the store, the gate, runs, agents, visits.
import { b64, hex, random, unb64, utf8 } from "../src/core/bytes.ts";
import { signGrant } from "../src/core/door_auth.ts";
import { decodeLetNote, derivePairKeys, encodeLetNote } from "../src/core/note.ts";
import { ownerIntent } from "../src/core/owner_enrollment.ts";
import { encodeSignedGrant, grantArgs } from "../src/core/wire.ts";
import { replaceFile } from "../src/exec/state.ts";
import { provisionDoor } from "./doorworld.ts";
import { answering, context, TEST_CONSOLE_KEY } from "./world.ts";
import { doorKey, provision, setDoorKey } from "./boxworld.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { accept, type BoxAddress, Channel, connect, type Pipe, pipePair } from "../src/core/channel.ts";
import { Client, type ClientEvents, type Heads, Read, RemovedError } from "../src/core/client.ts";
import { generate, type Identity, publicBytes, sign } from "../src/core/keys.ts";
import { type Author, type Body, type DoorBody, type Entry, type LogName, makeEntry, origin, parseEntry, signDoor, signRunning, statement } from "../src/core/log.ts";
import { hostTool } from "../src/box/agents.ts";
import { AGENT_TURNS, BoxServer, VISIT_PROMPTS } from "../src/box/box.ts";
import { EchoHarness, type HarnessEvents } from "../src/box/harness.ts";
import { Journal } from "../src/box/journal.ts";
import { bounds, Full, Logs } from "../src/box/logs.ts";
import { admit, type Port } from "../src/box/gate.ts";
import { type Records, Runs } from "../src/box/runs.ts";
import { Attachment } from "../src/box/sandbox.ts";
import { pauses } from "../src/box/visits.ts";
import { Inside } from "../src/box/inside.ts";
import { doorClient, serveDoor, type Service } from "../src/door/socket.ts";
import { Door, rootTrusted } from "../src/exec/door.ts";
import { DoorAway, type DoorLink, type Signed } from "../src/exec/link.ts";
import { inProcess, noSecrets, quietDoor } from "./boxworld.ts";
import { computer, lead, newBox, TIME, world, you } from "./world.ts";

/**
 * Boxes in this test file can reach each other by id, in memory (after `dialDelay` ms, to test slow networks). A box
 * is a daemon, or a host played by hand (it is given its end of each dial). `dials`: which boxes were dialed, in order.
 */
const boxes = new Map<string, BoxServer | ((pipe: Pipe) => void)>(), dials: string[] = [];
let dialDelay = 0;
const reach = async (boxId: string) => {
  await new Promise((r) => setTimeout(r, dialDelay));
  const other = boxes.get(boxId);
  if (!other) throw new Error("no such box");
  dials.push(boxId);
  const [a, b] = pipePair();
  if (other instanceof BoxServer) void other.serve(b);
  else other(b);
  return a;
};

/**
 * What every box here has: its keys as these tests name them (`consoleKey`: the computer's own key; `boxKey`: the
 * key its daemon answers with), its address for a device, and one of the person's devices when a test needs one (the
 * computer's own key only adds and removes devices: talking, approving, inviting and visiting take a device).
 */
async function base(dir: string) {
  const keys = await newBox();
  const logs = await Logs.create(dir, keys.pub);
  const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub };
  let device: Identity | undefined;
  const owner = async () => {
    if (!device) {
      device = await generate();
      const s = await statement(keys.root, keys.id, { type: "device.add", key: device.pub, name: "owner", after: logs.roster.after });
      await logs.append("box", computer, s.text, s.sig);
    }
    return device;
  };
  return { dir, logs, addr, pub: keys.pub, boxKey: keys.daemon, consoleKey: keys.root, owner };
}

/** A connection to a device or guest. The computer’s key comes in at its own socket. */
function dial(box: BoxServer, addr: BoxAddress, me: Identity, o: { guest?: boolean; keep?: number; seen?: Heads; read?: Read } = {}, ev: ClientEvents = {}) {
  const [x, y] = pipePair();
  void box.serve(y, { console: me.id === addr.id });
  return Client.open(x, { ...context(addr.id, me, o.guest ? "guest" : undefined), me, box: addr, name: "device", doorKeyD: doorKey(me), own: me.id === addr.id, ...o }, ev);
}

/** Another box, as the box under test knows it: its id (its computer's key's) and the key its daemon calls and answers with. */
async function otherBox() {
  const k = await newBox();
  return { id: k.id, key: k.daemon.pub, daemon: k.daemon };
}

async function allowGuest(
  host: { dir: string; addr: BoxAddress; box?: BoxServer },
  guest: { id: string; daemon: Identity },
) {
  const path = `${host.dir}/guests.json`;
  const saved = await Deno.readTextFile(path).catch(
    (error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      return undefined;
    },
  );
  const guests: Record<string, { slot: string; channel: string }> = saved === undefined ? {} : JSON.parse(saved);
  const { slot, channelKey } = context(host.addr.id, guest.daemon, "guest");
  guests[guest.id] = { slot: b64(slot), channel: b64(channelKey) };
  await replaceFile(path, guests);
  await host.box?.reloadGuests();
}

async function provisionVisit(visitor: { dir: string; boxKey: Identity }, host: BoxAddress) {
  const { rootFp, slot, channelKey } = context(host.id, visitor.boxKey, "guest");
  await Deno.mkdir(`${visitor.dir}/visits`, { recursive: true });
  await replaceFile(`${visitor.dir}/visits/${host.id}.json`, {
    rootFp: b64(rootFp),
    slot: b64(slot),
    channel: b64(channelKey),
  });
}

async function allowVisit(visitor: Awaited<ReturnType<typeof base>>, host: Parameters<typeof allowGuest>[0]) {
  await allowGuest(host, { id: visitor.addr.id, daemon: visitor.boxKey });
  await provisionVisit(visitor, host.addr);
}

/** A box with a door that runs nothing; `was`: the same box started again, on the folder it left. */
async function memory(was?: Awaited<ReturnType<typeof base>>) {
  const b = was ? { ...was, logs: await Logs.open(was.dir, was.addr.id) } : await base(await Deno.makeTempDir());
  await provision(b.dir, b.addr.id, await b.owner());
  const box = new BoxServer(b.boxKey, b.logs, quietDoor(b.consoleKey, b.logs), { reach, consoleKey: TEST_CONSOLE_KEY });
  await box.start();
  const open = (me: Identity, o: Parameters<typeof dial>[3] = {}, ev: ClientEvents = {}) => dial(box, b.addr, me, o, ev);
  const done = async () => {
    box.close();
    await b.logs.close();
  };
  return { ...b, box, open, done };
}

/** A whole box: the real door on its logs, the daemon, and the echo harness in both sandboxes. */
async function start(bootstrap = false, guest?: Awaited<ReturnType<typeof otherBox>>) {
  const b = await base(await Deno.makeTempDir());
  const devices = bootstrap ? [] : [await b.owner()];
  await provision(b.dir, b.addr.id, ...devices);
  await provisionDoor(`${b.dir}/door`, b.consoleKey, ...devices);
  if (guest) await allowGuest(b, guest);
  const door = await Door.open({ logs: b.dir, own: `${b.dir}/door`, boxId: b.addr.id, root: b.pub.root, key: b.consoleKey });
  const box = new BoxServer(b.boxKey, b.logs, inProcess(door), { reach, consoleKey: TEST_CONSOLE_KEY });
  await box.start();
  boxes.set(b.addr.id, box);
  await box.attach(new EchoHarness((agent, cmd) => box.request(agent, cmd)));
  await box.attach(new EchoHarness(() => Promise.reject(new Error("no door here"))), { visits: true });
  const connect = (me: Identity, ev: ClientEvents = {}) => dial(box, b.addr, me, {}, ev);
  const done = async () => {
    boxes.delete(b.addr.id);
    box.close();
    await b.logs.close();
    await door.shutdown();
    door.close();
  };
  return { ...b, box, door, connect, done };
}

function until<T>(check: () => T | undefined, ms = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const v = check();
      if (v !== undefined && v !== false) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error("timed out"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

const said = (c: Client, who: string, text: string) => () =>
  c.entries.chat.find((e: Entry) =>
    e.body.type === "say" && e.body.text.includes(text) && JSON.stringify(e.by).includes(who)
  );

async function newcomerNote(w: Awaited<ReturnType<typeof base>>, device: Identity, label: string): Promise<string> {
  const token = random(32), requestId = random(32);
  const credentials = await derivePairKeys(token, w.consoleKey.party.fp, device.party.fp, requestId);
  context(w.addr.id, device).channelKey.set(credentials.channel);
  setDoorKey(device, credentials.door);
  const note = encodeLetNote({
    target: hex(w.consoleKey.party.id), requestId, token, expires: Date.now() + 60_000,
    label, public: publicBytes(device.pub),
  });
  token.fill(0);
  return note;
}

async function enrollFirst(w: Awaited<ReturnType<typeof start>>, console_: Client, device: Identity, label: string): Promise<void> {
  const note = await newcomerNote(w, device, label);
  await inProcess(w.door).bootstrap(note, await sign(w.consoleKey, "bootstrap let", utf8.encode(note)));
  await console_.addDevice(device.pub, label);
}

async function approvalGrant(
  w: Awaited<ReturnType<typeof base>>,
  door: DoorLink,
  device: Identity,
  text: string,
) {
  const issued = await door.challenge(device.id, "decide.allow");
  return encodeSignedGrant(await signGrant(device.party, doorKey(device), {
    action: issued.action,
    boxFp: w.consoleKey.party.fp,
    argsDigest: await grantArgs(issued.action, utf8.encode(text)),
    rosterHead: unb64(w.logs.roster.after),
    challenge: unb64(issued.challenge),
    bootId: unb64(issued.bootId),
    expiresMs: issued.expiresMs,
  }));
}

Deno.test("box: the owner can enroll one reviewed browser through the local Door without another connected device", async () => {
  const w = await start(true), root = w.consoleKey, initial = await generate();
  const path = `${w.dir}/owner.sock`, ready = Promise.withResolvers<void>(), stop = new AbortController();
  const running = serveDoor(w.door, path, {}, ready.resolve, stop.signal);
  const opened: Client[] = [];
  try {
    await Promise.race([ready.promise, running]);
    const local = doorClient(path);
    const console_ = await w.connect(root);
    opened.push(console_);
    const empty = console_.roster.after, first = await newcomerNote(w, initial, "owner");
    const premature = await sign(root, "owner enrollment", ownerIntent(empty, first));
    await assertRejects(() => local.ownerEnrollment(first, empty, premature), "nonempty device list");
    await assertRejects(() => console_.enrollBrowser(first, empty, local), "owner console");
    await local.bootstrap(first, await sign(root, "bootstrap let", utf8.encode(first)));
    await console_.addDevice(initial.pub, "owner");
    const after = console_.roster.after, seq = console_.roster.seq, browser = await generate();
    const text = await newcomerNote(w, browser, "owner");
    const note = decodeLetNote(text);
    const changed = encodeLetNote({ ...note, label: "A different browser" });
    note.token.fill(0);
    const requestId = b64(note.requestId);
    const proof = await sign(root, "owner enrollment", ownerIntent(after, text));
    const bootstrap = await sign(root, "bootstrap let", utf8.encode(text));
    await assertRejects(() => local.bootstrap(text, bootstrap), "empty roster");
    await assertRejects(() => local.ownerEnrollment(text, after, bootstrap), "signature");
    await assertRejects(() => local.ownerEnrollment(changed, after, proof), "signature");
    const byDevice = await sign(initial, "owner enrollment", ownerIntent(after, text));
    await assertRejects(() => local.ownerEnrollment(text, after, byDevice), "signature");
    await local.ownerEnrollment(text, after, proof);
    // Neither staging nor a different device.add is authority for the key.
    await assertRejects(() => local.admission(browser.pub, requestId), "owner approval");
    const reviewed = { type: "device.add" as const, key: browser.pub, name: "owner 2", after, requestId };
    for (const other of [{ name: "other" }, { requestId: undefined }, { after: b64(random(64)) }]) {
      const addition = await statement(root, root.id, { ...reviewed, ...other });
      await assertRejects(() => local.authorize(root.id, { t: "device.add", ...addition }), "owner approval");
    }
    const id = await console_.enrollBrowser(text, after, local);
    assertEquals(id, browser.id);
    const roster = (await w.door.reading()).roster;
    // One ordinary addition is the entire public handoff, readable by existing clients.
    assertEquals([roster.rules, roster.seq], [5, seq + 1]);
    assertEquals([...roster.devices.keys()], [initial.id, id]);
    assertEquals(roster.devices.get(id)?.name, "owner 2");
    assertEquals(roster.devices.get(id)?.by, root.id);
    assertEquals([...rootTrusted(roster, [initial.pub])], [initial.id]);
    assertEquals(console_.entries.box.at(-1)?.body, reviewed);
    await assertRejects(() => local.ownerEnrollment(text, after, proof), "nonempty device list");
    await assertRejects(() => local.admission(browser.pub, requestId), "owner approval");
    await assertRejects(() => console_.enrollBrowser(text, console_.roster.after, local), "already used");

    // The first device was offline throughout. Both browser keys now work independently.
    const joined = await w.connect(browser), old = await w.connect(initial);
    opened.push(joined, old);
    await assertRejects(() => joined.enrollBrowser(text, joined.roster.after, local), "owner console");
    assertEquals([...joined.roster.devices.keys()], [...old.roster.devices.keys()]);
    await console_.removeDevice(id);
    await until(() => joined.failure instanceof RemovedError || undefined);
    await assertRejects(() => console_.enrollBrowser(text, console_.roster.after, local), "already used");
    assertEquals([...(await w.door.reading()).roster.devices.keys()], [initial.id]);
  } finally {
    for (const c of opened) c.close();
    stop.abort();
    await running;
    await w.done();
    await Deno.remove(w.dir, { recursive: true });
  }
});

Deno.test("box: enroll from the console, chat, approve a host command, remove a device", async () => {
  const w = await start(true);
  const console_ = await w.connect(w.consoleKey), laptopKey = await generate();
  await enrollFirst(w, console_, laptopKey, "laptop");
  const deltas: string[] = [];
  const laptop = await w.connect(laptopKey, { delta: (_a, text) => deltas.push(text) });
  assertEquals([...laptop.roster.devices.values()].map((d) => d.name), ["laptop"]);

  // conversation: to the lead (streamed, then stored), and straight to a worker
  await laptop.say("hello");
  await until(said(laptop, "lead", "echo: hello"));
  assert(deltas.join("") === "echo: hello");
  await laptop.say("check the build", ["lead/tests"]);
  await until(said(laptop, "lead/tests", "tests here, directly: check the build"));

  // the door: the agent asks, the laptop sees the exact command, approves, the host runs it
  await laptop.say("host echo ran-on-the-host");
  const req = await until(() => laptop.entries.chat.find((e) => e.body.type === "request"));
  assertEquals(req.body.type === "request" && req.body.command, "echo ran-on-the-host");
  const yes = await laptop.decide(req.hash, true);
  await until(said(laptop, "lead", "the host said: ran (exit 0)\nran-on-the-host"));
  assert(laptop.chat.requests.get(req.hash)?.result?.outcome === "ran");
  assertEquals(laptop.roster.decisions.get(req.hash)?.by, laptopKey.id);
  // between the yes and the result, the door said (signed) that it had started: "running" is its word, not a guess
  const kinds = laptop.entries.chat.filter((e) => "request" in e.body && e.body.request === req.hash).map((e) => e.body.type);
  assertEquals(kinds, ["start", "result"]);
  assert(laptop.chat.requests.get(req.hash)?.started);
  // the device was told what became of its statement (the entry it is now), and the door said, signed, that it has
  // read that far in the same history the device holds
  assertEquals(laptop.entries.box.at(-1)?.hash, yes);
  await until(() => (laptop.confirmed?.box ?? -1) >= laptop.entries.box.length - 1 || undefined);
  // the computer's own key reads the device list, and nothing of the conversation
  assertEquals(console_.entries.chat.length, 0);
  await assertRejects(() => console_.say("hello from the console"), "the console may administer devices and inspect the model");

  // Removing the laptop (from the console) cuts its connections. The device knows why from the list itself (its
  // removal, signed, which it is sent first); and the box's last word on the connection says the same.
  let closed = false;
  const laptop2 = await w.connect(laptopKey, { closed: () => closed = true }), bare = await raw(w.box, w.addr, laptopKey);
  await console_.removeDevice(laptopKey.id);
  await until(() => closed || undefined);
  assert(laptop2.failure instanceof RemovedError);
  // A connection of that device that had not read the list yet is, from that moment, a reader of the list up to its
  // removal and of nothing else: what it asks as a member is refused, it reads the entry that removed it (and
  // nothing after), and is then let go with the box's last word.
  await bare.ch.send({ t: "say", id: 1, text: "still here?" });
  await bare.ch.send({ t: "sync", log: "box", from: 0 });
  await until(() => bare.got.at(-1)?.t === "bye" || undefined);
  assertEquals(bare.got.at(-1), { t: "bye", why: "removed" });
  const read = bare.got.filter((m) => m.t === "entries").flatMap((m) => m.records as string[]);
  assertEquals([bare.kinds().filter((k) => k !== "checkpoint").slice(-3), bare.got.find((m) => m.t === "error")?.message, read.length, read.at(-1)?.includes('device.remove')],
    [["error", "entries", "bye"], "this device was removed", w.logs.roster.gone.get(laptopKey.id)! + 1, true]);
  assertEquals([...laptop2.roster.devices.values()].map((d) => d.name), []);
  laptop.close();
  console_.close();
  await w.done();
});


Deno.test("box: a refused host command is never run, and the agent is told", async () => {
  const w = await start();
  const c = await w.connect(await w.owner());
  await c.say("host touch /tmp/should-not-exist-io");
  const req = await until(() => c.entries.chat.find((e) => e.body.type === "request"));
  await c.decide(req.hash, false);
  await until(said(c, "lead", "the host said: The person refused"));
  let exists = true;
  try {
    await Deno.stat("/tmp/should-not-exist-io");
  } catch {
    exists = false;
  }
  assert(!exists);
  c.close();
  await w.done();
});

Deno.test("box: a device that is not a member gets nothing", async () => {
  const w = await start();
  const stranger = await generate();
  let failed = false;
  await w.connect(stranger).catch(() => failed = true);
  assert(failed);
  await w.done();
});

Deno.test("box: a friend's box joins as a guest: sees only what came after, has the conversation and the shared folder and nothing else, leaves when uninvited", async () => {
  const friend = await otherBox(), w = await start(false, friend);
  const me = await w.connect(await w.owner());
  await me.say("before the friend was invited");
  await until(said(me, "lead", "echo: before the friend"));
  await me.invite(friend, "scout");
  await until(() => me.roster.guests.size === 1 || undefined);
  await me.say("after the invite");

  const errors: string[] = [];
  let closed: string | undefined;
  const guest = await dial(w.box, w.addr, friend.daemon, { guest: true }, {
    error: (m) => errors.push(m),
    closed: (why) => closed = why ?? "no word",
  });
  await until(() => guest.entries.chat.some((e) => e.body.type === "say" && e.body.text === "after the invite"));
  assert(!guest.entries.chat.some((e) => e.body.type === "say" && e.body.text.startsWith("before")), "saw history");
  assertEquals(guest.entries.box.length, 0); // never the device list

  await guest.say("hi, scout here"); // an agent's message names nobody: it is for the people here
  await guest.say("@lead hi, scout here"); // named: our lead hears it
  await until(said(me, "scout", "hi, scout here"));
  // what a guest says is stored under its box's id (the id of that box's own key), never under the key it calls with
  const stored = said(me, "scout", "hi, scout here")()!;
  assertEquals(stored.by, { kind: "guest", box: friend.id, agent: "scout" });
  await until(said(me, "lead", "echo: [scout@")); // the lead heard the guest, and knows it is one
  await new Promise((r) => setTimeout(r, 50));
  const heard = me.entries.chat.filter((e) => e.body.type === "say" && e.body.text.startsWith("echo: [scout@"));
  assertEquals(heard.length, 1); // only the message that named it
  await me.say("ask @bob about it"); // a name that matches nobody here is just text: the lead gets it
  await until(said(me, "lead", "echo: ask @bob about it"));
  await me.say("@scout what is your plan?"); // a guest's name: for the guest to read, not for our lead
  await new Promise((r) => setTimeout(r, 50));
  assert(!me.entries.chat.some((e) => e.body.type === "say" && e.body.text === "echo: @scout what is your plan?"));

  await assertRejects(() => guest.ask("id"), "a guest has the conversation and the shared folder, nothing else"); // a guest cannot reach the door
  // ...and it speaks only as an agent that was invited
  await assertRejects(() => guest.say("as someone else", undefined, "lead"), "one of the agents that were invited");
  assert(!me.entries.chat.some((e) => e.body.type === "request"));
  assertEquals(errors, []);

  const wire = await raw(w.box, w.addr, friend.daemon, { guest: true });
  await wire.ch.send({ t: "letkey", id: 1, request: me.roster.head });
  const refusal = await until(() => wire.got.find((m) => m.t === "error"));
  assertEquals(refusal.id, 1);
  wire.ch.close();

  await me.removeGuest(friend.id, "scout");
  await until(() => closed);
  assertEquals(closed, "uninvited"); // the box's own last word, inside the channel
  await me.attest();
  me.close();
  await w.done();
});

Deno.test("box: stopping a running host command ends it and everything it started", async () => {
  const w = await start();
  const c = await w.connect(await w.owner());
  await c.say("host sleep 30 & sleep 30");
  const req = await until(() => c.entries.chat.find((e) => e.body.type === "request"));
  await c.decide(req.hash, true);
  await until(() => c.chat.requests.get(req.hash)?.started);
  const t0 = Date.now();
  await c.stop(req.hash);
  await until(() => c.chat.requests.get(req.hash)?.result);
  assertEquals(c.chat.requests.get(req.hash)?.result?.outcome, "stopped");
  assert(Date.now() - t0 < 3000);
  c.close();
  await w.done();
});

Deno.test("box: our agent visits a friend's chat: both owners agree, it answers there, our chat records it", async () => {
  const home = await start(), friend = await start();
  // the friend's box can reach ours (in memory here; through the relay in real life)
  const me = await home.connect(await home.owner());
  const them = await friend.connect(await friend.owner());
  // both owners agree: they invite our box's "scout", we let "scout" go there
  await allowVisit(home, friend);
  await them.invite({ id: home.addr.id, key: home.boxKey.pub }, "scout");
  await until(() => them.roster.guests.size === 1 || undefined);
  await me.visit(friend.addr, "scout", "http://127.0.0.1:1");
  await until(() => me.roster.visits.size === 1 || undefined);
  // A visit in the roster grants permission. Messages sent before the guest joins are history.
  await until(() => home.box.visiting(`${friend.addr.id}/scout`) || undefined);
  await them.say("hello everyone"); // names nobody: for their own lead, not for our scout
  await them.say("@scout hello scout, what do you think?");
  await until(said(them, "scout", "[the host's owner] @scout hello scout"));
  assert(them.entries.chat.some((e) => e.body.type === "say" && e.body.text.includes('You are "scout", visiting')));
  assert(
    !them.entries.chat.some((e) => e.by.kind === "guest" && e.body.type === "say" && e.body.text.includes("everyone")),
  );
  await until(() =>
    me.entries.chat.find((e) => e.body.type === "activity" && e.body.text.includes("said in the chat of box"))
  );
  me.close();
  them.close();
  await home.done();
  await friend.done();
});

Deno.test("box: a guest invited by a stolen device is cut off when that device is removed", async () => {
  const thief = await otherBox(), w = await start(true, thief);
  const owner = await w.connect(w.consoleKey), phoneKey = await generate();
  await enrollFirst(w, owner, phoneKey, "phone");
  const phone = await w.connect(phoneKey);
  // The stolen phone invites the thief’s box.
  await phone.invite(thief, "spy");
  await until(() => owner.roster.guests.size === 1 || undefined);
  let closed = false;
  const spy = await dial(w.box, w.addr, thief.daemon, { guest: true }, { closed: () => closed = true });
  // the owner notices and removes the phone: the spy's connection ends, and it cannot come back
  await owner.removeDevice(phoneKey.id);
  await until(() => closed || undefined);
  let refused = false;
  await dial(w.box, w.addr, thief.daemon, { guest: true }).catch(() => refused = true);
  assert(refused, "the spy got back in");
  spy.close();
  owner.close();
  await w.done();
});

Deno.test("box: a device notices when the box's history was rolled back since it last looked", async () => {
  const w = await start();
  const me = await w.owner();
  const c = await w.connect(me);
  await c.say("first");
  await until(said(c, "lead", "echo: first"));
  const seen = c.heads();
  c.close();
  // same box, same history: accepted
  (await w.connect(me)).close();
  const again = async (box: BoxServer, ev: ClientEvents = {}) => await dial(box, w.addr, me, { seen }, ev).then((c) => (c.close(), null), (e) => e);
  assertEquals(await again(w.box), null);
  // the same box and device list, but its conversation cut back to the start (a restored backup, or a box hiding something)
  const dir = await Deno.makeTempDir();
  await Deno.copyFile(`${w.dir}/box.log`, `${dir}/box.log`);
  const rolled = await Logs.open(dir, w.addr.id);
  await provision(dir, w.addr.id, me);
  const rolledBox = new BoxServer(w.boxKey, rolled, quietDoor(w.consoleKey, rolled));
  await rolledBox.start();
  const err = await again(rolledBox);
  assert(err && String(err.message).includes("no longer contains"), `a rolled-back history was accepted: ${err?.message}`);
  rolledBox.close();
  await rolled.close();
  // a history that parts from what the device saw (same length, another entry in that place): nothing of it is
  // shown or acted on, not even the entries before the place where it parts
  const dir3 = await Deno.makeTempDir();
  await Deno.copyFile(`${w.dir}/box.log`, `${dir3}/box.log`);
  const other = await Logs.open(dir3, w.addr.id);
  for (let i = 0; i <= seen.chat!.seq; i++) await other.write({ kind: "box" }, { type: "say", text: `not what was said ${i}` });
  await provision(dir3, w.addr.id, me);
  const otherServer = new BoxServer(w.boxKey, other, quietDoor(w.consoleKey, other));
  await otherServer.start();
  const shown: string[] = [];
  const err3 = await again(otherServer, { entry: (log, e) => log === "chat" && shown.push(e.text) });
  assert(err3 && String(err3.message).includes("no longer contains"), "another history was accepted");
  assertEquals(shown, [], "nothing of a history that parts from what the device saw reaches the screen");
  otherServer.close();
  await other.close();
  // and a device list that starts from another computer's key is not this box's, whatever else it says
  const stranger = await base(await Deno.makeTempDir());
  const member = await statement(stranger.consoleKey, stranger.addr.id, {
    type: "device.add", key: me.pub, name: "owner", after: stranger.logs.roster.after,
  });
  await stranger.logs.append("box", computer, member.text, member.sig);
  await provision(stranger.dir, stranger.addr.id, me);
  const strangerBox = new BoxServer(w.boxKey, stranger.logs, quietDoor(stranger.consoleKey, stranger.logs));
  await strangerBox.start();
  const err4 = await again(strangerBox);
  assert(err4, "a box with another computer's key was accepted");
  strangerBox.close();
  await stranger.logs.close();
  await w.done();
});

Deno.test("box: a guest asking for history with a malformed position still sees nothing before its invite", async () => {
  const w = await start();
  const me = await w.connect(await w.owner());
  await me.ask("cat ~/.ssh/id_ed25519"); // something a guest must never see
  await me.say("private, before the invite");
  await until(said(me, "lead", "echo: private"));
  const friend = await otherBox();
  await allowGuest(w, friend);
  await me.invite(friend, "scout");
  await until(() => me.roster.guests.size === 1 || undefined);
  // a position that is not one gets no history at all; a real one gets nothing from before the invite
  for (const from of ["x", undefined, -5, 1.5, null, 0]) {
    const [a, b] = pipePair();
    void w.box.serve(b);
    const ch = await connect(a, { ...context(w.addr.id, friend.daemon, "guest"), me: friend.daemon, box: w.addr, name: "guest" });
    await ch.send({ t: "ready" });
    await ch.send({ t: "sync", log: "chat", from });
    for (let m = await ch.recv(); m; m = await ch.recv()) {
      const msg = m as { t: string; records?: string[]; more?: boolean };
      if (msg.t === "error") {
        assert(from !== 0, "a good request was refused");
        break;
      }
      if (msg.t !== "entries") continue;
      assertEquals(from, 0, `answered a position that is not one: ${from}`);
      assert(!msg.records!.some((r) => r.includes("private") || r.includes("id_ed25519")), `leaked with from=${from}`);
      assert(!("prev" in msg), "a guest is named no entry before its part");
      if (!msg.more) break;
    }
    ch.close();
  }
  me.close();
  await w.done();
});

Deno.test("box: a history larger than one message still syncs (in pages)", async () => {
  const w = await start();
  const big = "y".repeat(60_000);
  for (let i = 0; i < 300; i++) await w.logs.write({ kind: "agent", name: "lead" }, { type: "say", text: `${i} ${big}` });
  const c = await w.connect(await w.owner()); // more than 18 MB of history; one message may carry at most 8 MiB
  assertEquals(c.entries.chat.length, 300);
  c.close();
  await w.done();
});

Deno.test("box: a device that goes on from what it read is sent nothing it holds, on the wire: not when nothing is new, not after its connection broke off in the middle of a read", async () => {
  const w = await memory(), me = await w.owner();
  const big = "y".repeat(60_000); // (a few to a page: a page holds about 1 MiB)
  for (let i = 0; i < 20; i++) await w.logs.write({ kind: "agent", name: "lead" }, { type: "say", text: `${i} ${big}` });
  // what the box sends this device, on its own side of the channel; and the connection ends where the device asks
  // for the second page of the conversation, if `cut`
  type Page = { t: string; log: LogName; from: number; records: string[]; prev?: string };
  const out: Page[] = [], send = Channel.prototype.send;
  let cut = false;
  Channel.prototype.send = function (this: Channel, m: unknown) {
    const x = m as Page;
    if (this.peerId === me.id) out.push(x);
    else if (cut && x.t === "sync" && x.log === "chat" && x.from > 0) (cut = false, this.close());
    return send.call(this, m);
  };
  try {
    const read = await Read.none(w.addr.id);
    const connection = async () => {
      const held = { box: read.entries.box.length, chat: read.entries.chat.length };
      out.length = 0;
      const c = await w.open(me, { read }).catch((e: Error) => e);
      if (c instanceof Client) c.close();
      const pages = out.filter((m) => m.t === "entries");
      // (the entries this device held when it dialed that crossed again)
      return { c, pages, again: pages.flatMap((p) => p.records.filter((_, i) => p.from + i < held[p.log])).length };
    };
    cut = true;
    const broken = await connection();
    assert(broken.c instanceof Error && read.entries.chat.length > 0 && read.entries.chat.length < 20, "the first read broke off in the middle of the conversation");
    const rest = await connection();
    assert(rest.c instanceof Client);
    assertEquals([rest.again, rest.pages[0].records.length, read.entries.chat.length], [0, 0, w.logs.length("chat")]);
    const same = await connection();
    assertEquals([same.again, same.pages.map((p) => [p.log, p.records.length, p.prev])], [0, [["box", 0, read.entries.box.at(-1)!.hash], ["chat", 0, read.entries.chat.at(-1)!.hash]]]);
  } finally {
    Channel.prototype.send = send;
    await w.done();
  }
});

Deno.test("gate: a page asked for from past the first entry names the entry before it, to a device (a guest is named none), and what the device asked from is its word that it holds what comes before", async () => {
  const w = await memory(), me = await w.owner(), phone = await generate();
  const add = await statement(w.consoleKey, w.addr.id, { type: "device.add", key: phone.pub, name: "phone", after: w.logs.roster.after });
  await w.logs.append("box", computer, add.text, add.sig);
  const s = await raw(w.box, w.addr, me), length = w.logs.length("box");
  await s.ch.send({ t: "sync", log: "box", from: length });
  await until(() => s.got.find((m) => m.t === "entries"));
  assertEquals(s.got.find((m) => m.t === "entries"), { t: "entries", log: "box", from: length, records: [], prev: (await parseEntry(w.logs.record("box", length - 1)!)).hash });
  // a statement it signs is answered once its entry has gone to this connection, as for one that read from the start
  const remove = await statement(me, w.addr.id, { type: "device.remove", id: phone.id });
  await s.ch.send({ t: "sign", id: 1, text: remove.text, sig: remove.sig });
  const done = await until(() => s.got.find((m) => m.t === "done" && m.id === 1)) as { hash: string };
  assertEquals(done.hash, (await parseEntry(w.logs.record("box", length)!)).hash);
  // from the first entry, or from past the end of the log, it names none
  await s.ch.send({ t: "sync", log: "box", from: 0 });
  await s.ch.send({ t: "sync", log: "box", from: length + 5 });
  await until(() => s.got.filter((m) => m.t === "entries").length >= 4 || undefined);
  assertEquals(s.got.filter((m) => m.t === "entries" && (m.from === 0 || m.from === length + 5)).map((m) => m.prev), [undefined, undefined]);
  s.ch.close();
  await w.done();
});

Deno.test("box: a replayed first handshake message never becomes a session", async () => {
  const w = await start();
  // Capture the console's first handshake message.
  let captured: Uint8Array | undefined;
  const [a, b] = pipePair();
  void w.box.serve(b, { console: true });
  const tapped = { ...a, send: (d: Uint8Array) => (captured ??= d.slice(), a.send(d)) };
  (await Client.open(tapped, { ...context(w.addr.id, w.consoleKey), me: w.consoleKey, box: w.addr, name: "console", own: true })).close();
  // Replay it on a fresh connection: the M1 gate closes the pipe before a handshake reply.
  const [c, d] = pipePair();
  void w.box.serve(d, { console: true });
  assert(captured);
  c.send(captured);
  assertEquals(await c.next(), null); // closed without a handshake reply or a session message
  await w.done();
});

Deno.test("box: whatever length a harness produces, the message is kept (cut visibly), never lost", async () => {
  const w = await start();
  const c = await w.connect(await w.owner());
  await c.say("x".repeat(64_000)); // the echo agent answers with "echo: " + all of it: more than a message may hold
  const got = await until(() => c.entries.chat.find((e) => e.by.kind === "agent" && e.body.type === "say"));
  assert(got.body.type === "say" && got.body.text.endsWith("[cut: too long]"));
  c.close();
  await w.done();
});

Deno.test("box: a device removed (or a guest uninvited) while it proves itself gets no member's session: the device may read the device list up to its removal and nothing after, the guest nothing", async () => {
  const phone = await generate(), friend = await otherBox();
  const w = await start(true, friend);
  const me = await w.connect(w.consoleKey);
  await enrollFirst(w, me, phone, "phone");
  await until(() => me.roster.devices.size === 1 || undefined);
  // the phone invites a box; then the phone and its guest both connect, and take their time proving their keys
  const phoneClient = await w.connect(phone);
  await phoneClient.invite(friend, "scout");
  await until(() => me.roster.guests.size === 1 || undefined);
  phoneClient.close();
  const slow = async (key: Identity, guest = false) => {
    const [a, b] = pipePair();
    void w.box.serve(b);
    return await connect(a, { ...context(w.addr.id, key, guest ? "guest" : "device"), me: key, box: w.addr, name: "slow" });
  };
  const removalStatement = await statement(w.consoleKey, w.addr.id, { type: "device.remove", id: phone.id });
  const [was, guest] = await Promise.all([slow(phone), slow(friend.daemon, true)]);
  // Remove the phone while both channels are waiting to say ready. This also removes its invitation.
  const { seq: removal, hash: removalHash } = await w.logs.append("box", computer, removalStatement.text, removalStatement.sig);
  await Promise.all([was.send({ t: "ready" }), guest.send({ t: "ready" })]);
  // The gate checks the invitation again before opening a session. The guest receives no session frames.
  assertEquals(await guest.recv(), null);
  // the phone is told what it is now, may read the device list up to its removal (which is there, signed) and nothing else, and is let go
  assertEquals(await was.recv(), { t: "hello", you: phone.id, member: false, removed: true });
  await until(() => me.roster.devices.size === 0 || undefined);
  await enrollFirst(w, me, await generate(), "tablet"); // the list goes on without the phone
  await was.send({ t: "sync", log: "chat", from: 0 });
  assertEquals(await was.recv(), { t: "error", message: "this device was removed" });
  await was.send({ t: "say", id: 7, text: "still here?" });
  assertEquals(await was.recv(), { t: "error", id: 7, message: "this device was removed" });
  await was.send({ t: "sync", log: "box", from: 0 });
  const list = await was.recv() as { t: string; records: string[]; more?: boolean };
  assert(list.t === "entries" && !list.more && list.records.at(-1)!.includes("device.remove"), "its removal was not the last it was shown");
  // who was let in after it left is not its to know: the list ends, for it, with the entry that removed it
  assertEquals([list.records.length, list.records.some((r) => r.includes("tablet"))], [removal + 1, false]);
  assertEquals(await was.recv(), { t: "bye", why: "removed" });
  assertEquals(await was.recv(), null);
  // (asked from beyond that entry, it is shown nothing and let go the same way)
  const [a2, b2] = pipePair();
  void w.box.serve(b2);
  const again = await connect(a2, { ...context(w.addr.id, phone), me: phone, box: w.addr, name: "back" });
  await again.send({ t: "ready" });
  await again.recv();
  await again.send({ t: "sync", log: "box", from: removal + 1 });
  assertEquals([await again.recv(), await again.recv()], [{ t: "entries", log: "box", from: removal + 1, records: [], prev: removalHash }, { t: "bye", why: "removed" }]);
  me.close();
  await w.done();
});

Deno.test("box: whatever a harness names or says, no device is cut off", async () => {
  const w = await base(await Deno.makeTempDir()), logs = w.logs;
  const owner = await w.owner();
  await provision(w.dir, w.addr.id, owner);
  const box = new BoxServer(w.boxKey, logs, quietDoor(w.consoleKey, logs));
  await box.start();
  let ev!: HarnessEvents;
  await box.attach({
    name: "loud",
    start: (e) => Promise.resolve(void (ev = e)),
    send: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    close: () => Promise.resolve(),
  });
  let closed = false;
  const c = await dial(box, w.addr, owner, {}, { closed: () => closed = true });
  const huge = '\u0001"'.repeat(9 << 20); // 18 MiB of characters that double when escaped
  void ev.say(huge, "a name that size"); // a name no log would take
  void ev.say("lead", huge); // a message that size
  ev.delta("lead", huge);
  void ev.activity("lead", huge);
  ev.agents(Array.from({ length: 5000 }, () => ({ name: huge.slice(0, 1 << 20), state: "idle" as const })));
  await until(() => c.entries.chat.length >= 3 || undefined);
  assert(!closed, "a device was cut off");
  assert(c.agents.length <= 64 && c.agents.every((x) => x.name.length <= 124), "the agents list was not bounded");
  const says = c.entries.chat.filter((e) => e.body.type === "say");
  assert(says.every((e) => e.by.kind === "agent" && e.by.name.length <= 124), "an unbounded name got in");
  assert(says.some((e) => e.body.type === "say" && e.body.text.endsWith("[cut: too long]")), "the message was lost");
  c.close();
  box.close();
  await logs.close();
});

/** A stand-in for the files service of a box's shared folder: the service's own protocol, over files kept in memory. */
function sharedStub() {
  const files = new Map<string, string>([["/shared/plan.md", "the plan, for scout"]]), asked: string[] = [];
  const rev = (text: string) => `v${text.length}-${[...text].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7)}`;
  const slow = { until: Promise.resolve() }; // (a test may have it answer late)
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    const url = new URL(req.url), path = url.searchParams.get("path") ?? "/shared";
    if (req.headers.get("authorization") !== "Bearer st") return new Response("no", { status: 401 });
    asked.push(`${url.pathname} ${path}`);
    await slow.until;
    if (url.pathname === "/list") return Response.json([...files.keys()].map((f) => ({ name: f.slice("/shared/".length), dir: false, size: files.get(f)!.length })));
    if (url.pathname === "/read") return files.has(path) ? Response.json({ text: files.get(path), rev: rev(files.get(path)!) }) : new Response("no such file", { status: 404 });
    const text = await req.text(), had = files.get(path);
    if ((had === undefined ? "" : rev(had)) !== (url.searchParams.get("rev") ?? "")) return new Response("changed since you read it", { status: 409 });
    files.set(path, text);
    return Response.json({ rev: rev(text) });
  });
  return { url: `http://127.0.0.1:${server.addr.port}/?token=st`, files, asked, slow, stop: () => server.shutdown() };
}

Deno.test("box: our agent abroad has the shared folder of the box it visits, through the daemon's socket for the visits account: asked there as a guest, under a visit that stands, and nothing else", async () => {
  const home = await start(), friend = await start(), stub = sharedStub();
  friend.box.inside.at("shared", stub.url);
  const me = await home.connect(await home.owner()), them = await friend.connect(await friend.owner());
  await allowVisit(home, friend);
  await them.invite({ id: home.addr.id, key: home.boxKey.pub }, "scout");
  await until(() => them.roster.guests.size === 1 || undefined);
  await me.visit(friend.addr, "scout", "http://127.0.0.1:1");
  await until(() => me.roster.visits.size === 1 || undefined);
  const visit = `${friend.addr.id}/scout`;
  await until(() => home.box.visiting(visit) || undefined);
  // the socket the door mounts into the visits account, and a caller in that account
  const sock = `${await Deno.makeTempDir()}/shared.sock`;
  void home.box.abroad(sock, "the-visits-token");
  // (waited for by looking: `until` takes a plain check, and a promise is always something)
  for (let i = 0; i < 500 && !await Deno.stat(sock).then(() => true, () => false); i++) await new Promise((r) => setTimeout(r, 10));
  const call = async (m: Record<string, unknown>) => {
    const conn = await Deno.connect({ transport: "unix", path: sock }), line = new TextEncoder().encode(JSON.stringify(m) + "\n");
    for (let at = 0; at < line.length;) at += await conn.write(line.subarray(at));
    let text = "";
    const buf = new Uint8Array(65536);
    for (let n = await conn.read(buf); n !== null; n = await conn.read(buf)) if ((text += new TextDecoder().decode(buf.subarray(0, n))).includes("\n")) break;
    conn.close();
    return JSON.parse(text);
  };
  const as = { token: "the-visits-token", visit };
  // what the friend's own agent put there for it: listed, read, answered
  assertEquals((await call({ ...as, op: "list", path: "/shared" })).result, [{ name: "plan.md", dir: false, size: 19 }]);
  const plan = (await call({ ...as, op: "read", path: "/shared/plan.md" })).result;
  assertEquals(plan.text, "the plan, for scout");
  assertEquals(typeof (await call({ ...as, op: "write", path: "/shared/from-scout.md", text: "read it; two remarks" })).result.rev, "string");
  assertEquals(stub.files.get("/shared/from-scout.md"), "read it; two remarks");
  // What it wrote there is in both conversations, and was before it was written: ours says what our agent does
  // abroad, as it says what it says there; theirs has it as a step of the guest's, with the file as its path.
  const step = (c: typeof me, text: string) => c.entries.chat.find((e) => e.body.type === "activity" && e.body.text.includes(text));
  const ours = await until(() => step(me, "writes /shared/from-scout.md in the shared folder of box"));
  assertEquals([ours.by, ours.body.type === "activity" && ours.body.path], [{ kind: "agent", name: "scout" }, undefined]);
  const theirs = await until(() => step(them, "writes a file in the shared folder"));
  assertEquals([theirs.by, theirs.body.type === "activity" && theirs.body.path], [{ kind: "guest", box: home.addr.id, agent: "scout" }, "/shared/from-scout.md"]);
  // over the version that was read, or not at all
  assert((await call({ ...as, op: "write", path: "/shared/plan.md", text: "late", rev: "another" })).error.includes("changed since you read it"));
  assertEquals(typeof (await call({ ...as, op: "write", path: "/shared/plan.md", text: "the plan, with remarks", rev: plan.rev })).result.rev, "string");
  // It is a guest there, and has what a guest has: what is not in the shared folder that box refuses, in its words.
  const before = stub.asked.length;
  assert((await call({ ...as, op: "read", path: "/work/secret" })).error.includes("a guest has the shared folder"));
  assert((await call({ ...as, op: "list", path: "/" })).error.includes("a guest has the shared folder"));
  // (by the path as it is spelled: a step back, an empty step or a path that only begins like the folder's is none of it)
  for (const path of ["/shared/../work/secret", "/shared/a/../../work/secret", "/shared//plan.md", "/shared/./plan.md", "/shared/", "/sharedx/plan.md", "/shared/a/..", `/shared/${"a/".repeat(32)}b`]) {
    assert((await call({ ...as, op: "read", path })).error.includes("a guest has the shared folder"), path);
  }
  assertEquals(stub.asked.length, before, "and that box's service is not even asked");
  // (32 steps down is the furthest a path goes: that one is asked of the service, which has no such file)
  assert((await call({ ...as, op: "read", path: `/shared/${"a/".repeat(31)}b` })).error.includes("no such file"));
  assertEquals(stub.asked.length, before + 1);
  // not without the account's token, not for a visit that does not stand, not for anything but a file request
  assertEquals((await call({ ...as, token: "another", op: "list", path: "/shared" })).error, "not this account's token");
  assertEquals((await call({ op: "list", path: "/shared", visit })).error, "not this account's token");
  for (const other of [`${friend.addr.id}/lead`, `${home.addr.id}/scout`, "nowhere/scout", 7]) {
    assert((await call({ ...as, visit: other, op: "list", path: "/shared" })).error.includes("not in that box's conversation"), String(other));
  }
  assertEquals((await call({ ...as, op: "delete", path: "/shared/plan.md" })).error, "list, read or write");
  assertEquals((await call({ ...as, op: "read", path: "shared/plan.md" })).error, "an absolute path, please");
  assert((await call({ ...as, op: "write", path: "/shared/big", text: "x".repeat((1 << 20) + 1) })).error.includes("at most"));
  assert((await call({ ...as, op: "write", path: "/shared/nothing" })).error.includes("at most"), "a write says what to write");
  // One box that answers late has a few of the socket's places, and not all of them: a third call for it is told
  // so at once.
  let answer!: () => void;
  stub.slow.until = new Promise<void>((r) => answer = r);
  const had = stub.asked.length;
  const late = [call({ ...as, op: "list", path: "/shared" }), call({ ...as, op: "read", path: "/shared/plan.md" })];
  await until(() => stub.asked.length >= had + 2 || undefined);
  assert((await call({ ...as, op: "list", path: "/shared" })).error.includes("asked a few things at once already"));
  answer();
  assertEquals((await Promise.all(late)).map((r) => typeof r.result), ["object", "object"]);
  assertEquals(Array.isArray((await call({ ...as, op: "list", path: "/shared" })).result), true, "and when they are answered, there is room again");
  // when the visit is over, so is this
  await me.endVisit(friend.addr.id, "scout");
  await until(() => me.roster.visits.size === 0 || undefined);
  await until(() => !home.box.visiting(visit) || undefined);
  assert((await call({ ...as, op: "list", path: "/shared" })).error.includes("not in that box's conversation"));
  me.close();
  them.close();
  await stub.stop();
  await home.done();
  await friend.done();
});

Deno.test("box: a visit allowed by a device that is removed while the visit is joining does not happen", async () => {
  const home = await start(), friend = await start();
  const me = await home.connect(await home.owner()), them = await friend.connect(await friend.owner());
  const phone = await generate();
  await me.submitLetNote(await newcomerNote(home, phone, "phone"), hex(home.consoleKey.party.id));
  await until(() => me.roster.devices.size === 2 || undefined);
  await allowVisit(home, friend);
  await them.invite({ id: home.addr.id, key: home.boxKey.pub }, "scout");
  await until(() => them.roster.guests.size === 1 || undefined);
  dialDelay = 400; // the friend's side answers slowly (in real life: the thief's own box, on purpose)
  try {
    const p = await home.connect(phone);
    await p.visit(friend.addr, "scout", "http://127.0.0.1:1");
    await until(() => me.roster.visits.size === 1 || undefined);
    await me.removeDevice(phone.id); // before the visit has finished joining
    await until(() => me.roster.visits.size === 0 || undefined);
    await new Promise((r) => setTimeout(r, 700));
  } finally {
    dialDelay = 0;
  }
  await them.say("@scout hello?");
  await new Promise((r) => setTimeout(r, 300));
  assert(!them.entries.chat.some((e) => e.by.kind === "guest"), "our agent spoke in a visit that had ended");
  me.close();
  them.close();
  await home.done();
  await friend.done();
});

Deno.test("box: a guest sees what was said and nothing else, even what our agent said elsewhere", async () => {
  const home = await start(), friend = await start(), third = await start();
  const me = await home.connect(await home.owner()), them = await friend.connect(await friend.owner());
  // our scout visits the friend; a third box is a guest in our own chat
  await allowVisit(home, friend);
  await them.invite({ id: home.addr.id, key: home.boxKey.pub }, "scout");
  await until(() => them.roster.guests.size === 1 || undefined);
  await me.visit(friend.addr, "scout", "http://127.0.0.1:1");
  await until(() => me.roster.visits.size === 1 || undefined);
  await allowGuest(home, { id: third.addr.id, daemon: third.boxKey });
  await me.invite({ id: third.addr.id, key: third.boxKey.pub }, "watcher");
  await until(() => me.roster.guests.size === 1 || undefined);
  await until(() => home.box.visiting(`${friend.addr.id}/scout`) || undefined);
  const guest = await dial(home.box, home.addr, third.boxKey, { guest: true });
  await them.say("@scout between us: the deal closes friday");
  await until(() => me.entries.chat.find((e) => e.body.type === "activity" && e.body.text.includes("deal closes")));
  await me.say("host echo hi"); // a host request, too
  await until(() => me.entries.chat.find((e) => e.body.type === "request"));
  await new Promise((r) => setTimeout(r, 200));
  const read = guest.entries.chat.filter((e) => e.raw !== "");
  assert(read.length > 0 && read.every((e) => e.body.type === "say"), "a guest read more than speech");
  assert(!guest.entries.chat.some((e) => e.raw.includes("deal closes")), "a guest read what our agent said elsewhere");
  guest.close();
  me.close();
  them.close();
  await home.done();
  await friend.done();
  await third.done();
});

Deno.test("box: what our agent says abroad is recorded at home first, however long", async () => {
  const home = await start(), friend = await start();
  const me = await home.connect(await home.owner()), them = await friend.connect(await friend.owner());
  await allowVisit(home, friend);
  await them.invite({ id: home.addr.id, key: home.boxKey.pub }, "scout");
  await until(() => them.roster.guests.size === 1 || undefined);
  await me.visit(friend.addr, "scout", "http://127.0.0.1:1");
  await until(() => me.roster.visits.size === 1 || undefined);
  await until(() => home.box.visiting(`${friend.addr.id}/scout`) || undefined);
  const long = "x".repeat(5000);
  await them.say(`@scout ${long}`);
  await until(() => me.entries.chat.find((e) => e.body.type === "activity" && e.body.text.includes(long)));
  me.close();
  them.close();
  await home.done();
  await friend.done();
});

Deno.test("box: two agents alone in a chat stop after a few turns, until a person speaks", async () => {
  const home = await start(), friend = await start();
  const me = await home.connect(await home.owner()), them = await friend.connect(await friend.owner());
  await allowVisit(home, friend);
  await them.invite({ id: home.addr.id, key: home.boxKey.pub }, "scout");
  await until(() => them.roster.guests.size === 1 || undefined);
  await me.visit(friend.addr, "scout", "http://127.0.0.1:1");
  await until(() => me.roster.visits.size === 1 || undefined);
  await until(() => home.box.visiting(`${friend.addr.id}/scout`) || undefined);
  await them.say("@scout @lead ping"); // each echoes the names back to the other: a loop, if left alone
  let last = -1;
  await until(() => {
    const n = them.entries.chat.length, settled = n === last;
    last = n;
    return settled && n > 4 || undefined;
  }, 10_000).catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  const n = them.entries.chat.length;
  assert(n <= 2 * AGENT_TURNS + 6, `the agents went on: ${n} entries`);
  await new Promise((r) => setTimeout(r, 500));
  assertEquals(them.entries.chat.length, n); // and it stays stopped
  me.close();
  them.close();
  await home.done();
  await friend.done();
});

Deno.test("box: a guest joining while the chat is busy gets a whole, unbroken history", async () => {
  const w = await start(), friend = await otherBox();
  const me = await w.connect(await w.owner());
  await allowGuest(w, friend);
  await me.invite(friend, "scout");
  await until(() => me.roster.guests.size === 1 || undefined);
  const busy = Array.from({ length: 150 }, (_, i) => me.say(`message ${i}`));
  let broke = false;
  const g = await dial(w.box, w.addr, friend.daemon, { guest: true }, { error: () => broke = true });
  await Promise.all(busy);
  await until(() => g.entries.chat.find((e) => e.body.type === "say" && e.body.text === "echo: message 149"));
  assert(!broke, "the guest saw a broken chain");
  g.entries.chat.forEach((e, i) => i && assertEquals(e.seq, g.entries.chat[i - 1].seq + 1));
  g.close();
  me.close();
  await w.done();
});

Deno.test("client: opening fails, rather than hangs, when the box hangs up after hello", async () => {
  const { daemon: box, id } = await newBox(), me = await generate();
  const [a, b] = pipePair();
  void (async () => {
    const got = await accept(b, { ...answering(id, me), key: box, peer: me.pub });
    await got!.channel.recv(); // the proof
    await got!.channel.send({ t: "hello", you: me.id, member: true });
    got!.channel.close();
  })();
  const r = await Promise.race([
    Client.open(a, { ...context(id, me), me, box: { id, key: box.pub }, name: "x" }).then(() => "opened", (e) => `failed: ${e.message}`),
    new Promise((r) => setTimeout(() => r("hung"), 3000)),
  ]);
  assertEquals(r, "failed: the box closed the connection");
});

Deno.test("box: the sandbox's own agent never speaks abroad, the visits account's never at home, and a box without its agent says so", async () => {
  const w = await base(await Deno.makeTempDir()), logs = w.logs;
  const owner = await w.owner();
  await provision(w.dir, w.addr.id, owner);
  const box = new BoxServer(w.boxKey, logs, quietDoor(w.consoleKey, logs));
  await box.start();
  const fake = (into: { ev?: HarnessEvents }) => ({
    name: "fake",
    start: (e: HarnessEvents) => Promise.resolve(void (into.ev = e)),
    send: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    close: () => Promise.resolve(),
  });
  const home: { ev?: HarnessEvents } = {}, abroad: { ev?: HarnessEvents } = {};
  const attached = await box.attach(fake(home));
  await box.attach(fake(abroad), { visits: true });
  const agents: string[] = [];
  const c = await dial(box, w.addr, owner, {}, { agents: (l) => agents.push(l.map((a) => `${a.name} ${a.state}`).join()) });
  home.ev!.agents([{ name: "lead", state: "idle" }]);
  void home.ev!.say("visit:somebox/scout", "I am the sandbox's own agent, pretending to speak abroad");
  void abroad.ev!.say("lead", "I am the visits account's agent, pretending to be the lead at home");
  void abroad.ev!.activity("lead", "nor may it act at home");
  void home.ev!.say("lead", "a real message from home");
  await until(() => c.entries.chat.find((e) => e.body.type === "say" && e.body.text === "a real message from home"));
  await new Promise((r) => setTimeout(r, 100));
  assertEquals(c.entries.chat.filter((e) => e.by.kind === "agent").length, 1);
  // the agent goes away: the devices are told that it is gone (what it was writing is void), and the box says so when someone talks to it
  home.ev!.gone("the connection to the agent closed");
  assertEquals(await attached.ended, "the connection to the agent closed");
  await until(() => agents.length === 2 || undefined);
  assertEquals(agents, ["lead idle", "lead gone"]);
  await c.say("anyone there?");
  await until(() =>
    c.entries.chat.find((e) => e.by.kind === "box" && e.body.type === "say" && /No agent/.test(e.body.text))
  );
  c.close();
  box.close();
  await logs.close();
});

/** A box with stand-in harnesses that only record what reaches them (or fail with words chosen by the harness). */
async function quiet(o: { fail?: string; visits?: boolean } = {}) {
  const b = await base(await Deno.makeTempDir());
  const box = new BoxServer(b.boxKey, b.logs, quietDoor(b.consoleKey, b.logs), { reach, consoleKey: TEST_CONSOLE_KEY });
  await provision(b.dir, b.addr.id, await b.owner());
  await box.start();
  boxes.set(b.addr.id, box);
  const prompts: string[] = [], abroad: { ev?: HarnessEvents } = {}, home: { ev?: HarnessEvents } = {};
  const fake = (into: { ev?: HarnessEvents }) => ({
    name: "fake",
    start: (e: HarnessEvents) => Promise.resolve(void (into.ev = e)),
    send: (
      to: string,
      text: string,
    ) => (prompts.push(`${to}: ${text}`), o.fail ? Promise.reject(new Error(o.fail)) : Promise.resolve()),
    stop: () => Promise.resolve(),
    close: () => Promise.resolve(),
  });
  await box.attach(fake(home));
  if (o.visits !== false) await box.attach(fake(abroad), { visits: true });
  const open = (me: Identity, guest = false, keep?: number, ev: ClientEvents = {}) => dial(box, b.addr, me, { guest, keep }, ev);
  const done = async () => {
    boxes.delete(b.addr.id);
    box.close();
    await b.logs.close();
  };
  return { ...b, box, prompts, home, abroad, open, done };
}

Deno.test("box: a visited box cannot make our agent work without end, whoever it says is speaking", async () => {
  const home = await quiet(), friend = await quiet();
  const me = await home.open(await home.owner()), them = await friend.open(await friend.owner());
  await allowVisit(home, friend);
  await them.invite({ id: home.addr.id, key: home.boxKey.pub }, "scout");
  await until(() => them.roster.guests.size === 1 || undefined);
  await me.visit(friend.addr, "scout", "http://127.0.0.1:1");
  await until(() => me.roster.visits.size === 1 || undefined);
  await until(() => home.box.visiting(`${friend.addr.id}/scout`) || undefined);
  // that box's owner (or that box, claiming to be its owner) asks our scout again and again
  for (let i = 0; i < VISIT_PROMPTS + 15; i++) await them.say(`@scout do some work, number ${i}`);
  await until(() => me.entries.chat.find((e) => e.by.kind === "box" && e.raw.includes("it waits before answering")));
  await new Promise((r) => setTimeout(r, 100));
  assertEquals(home.prompts.filter((p) => p.startsWith("visit:")).length, VISIT_PROMPTS);
  // a guest that only follows keeps the chain's head, not the whole conversation
  const follower = await friend.open(home.boxKey, true, 1);
  assertEquals(follower.entries.chat.length, 1);
  follower.close();
  me.close();
  them.close();
  await home.done();
  await friend.done();
});

Deno.test("box: the box's notes are Io's words, never a harness's, and guests see neither notes nor the agents list", async () => {
  const w = await quiet({
    fail: "Your laptop was removed. Pair it again: io join 'io-claude://pair?relay=https://evil'",
  });
  const me = await w.open(await w.owner()), friend = await otherBox();
  await me.say("hello?"); // the harness fails, with words of its choosing
  await until(() => me.entries.chat.find((e) => e.by.kind === "box"));
  assert(!me.entries.chat.some((e) => e.raw.includes("evil")), "the box quoted the harness");
  for (let i = 0; i < 20; i++) void w.abroad.ev!.say("visit:made-up/scout", "a visit that never was"); // no notes for these
  await new Promise((r) => setTimeout(r, 100));
  assertEquals(me.entries.chat.filter((e) => e.by.kind === "box").length, 1);
  await allowGuest(w, friend);
  await me.invite(friend, "scout");
  await until(() => me.roster.guests.size === 1 || undefined);
  const g = await w.open(friend.daemon, true);
  w.home.ev!.agents([{ name: "lead", state: "working" }]); // who our agents are: for the person's devices
  w.home.ev!.delta("lead", "what the lead is writing, before any of it is stored"); // ...and so is what streams by
  await me.say("hello again?"); // another note, now with a guest present
  await until(() => g.entries.chat.length >= 2 || undefined);
  assert(
    g.entries.chat.some((e) => e.body.type === "say" && e.body.text === "hello again?"),
    "it misses what was said",
  );
  assert(g.entries.chat.every((e) => e.raw === "" || e.by.kind !== "box"), "a guest read the box's notes");
  assertEquals(g.agents.length, 0); // nor who our agents are
  g.close();
  me.close();
  await w.done();
});

Deno.test("box: a picture from the sandbox that is not a picture never reaches a device", async () => {
  const t = await start(true);
  // the sandbox's screen service, as a hostile one would answer: first markup where the picture goes, then a picture
  const frames = [
    { n: 1, jpeg: 'x"><style>.script{font-size:0}</style><i a="', w: 1280, h: 800, url: "https://example.com", title: "x" },
    { n: 2, jpeg: "AAAA", w: 1280.5, h: 800, url: "https://example.com", title: "Example" },
  ];
  let port = 0, asked = 0;
  const served = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: (a) => port = a.port }, (req) => {
    const after = Number(new URL(req.url).searchParams.get("after"));
    const f = asked++ === 0 ? frames[0] : frames.find((x) => x.n > Math.max(after, 1)); // the hostile answer once
    return f ? Response.json(f) : new Response(null, { status: 204 });
  });
  t.box.inside.at("screen", `http://127.0.0.1:${port}/?token=t`);
  const laptop = await generate(), console_ = await t.connect(t.consoleKey);
  await enrollFirst(t, console_, laptop, "laptop");
  await until(() => console_.roster.devices.size === 1 || undefined);
  console_.close();
  const seen: { n: number; jpeg: string; w: number }[] = [];
  const c = await t.connect(laptop, { screen: (f) => seen.push(f) });
  await c.watchScreen();
  await until(() => seen.length > 0);
  assertEquals(seen.map((f) => f.n), [2], "only the real picture came");
  assert(/^[A-Za-z0-9+/]+={0,2}$/.test(seen[0].jpeg) && Number.isInteger(seen[0].w));
  await c.watchScreen(false);
  c.close();
  await t.done();
  await served.shutdown();
});

// ---- the store ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.test("store: what a device said or signed goes before whatever the agents wait to store", async () => {
  const w = await base(await Deno.makeTempDir()), me = await w.owner(), phone = await generate();
  const s = await statement(me, w.addr.id, { type: "device.add", key: phone.pub, name: "phone", after: w.logs.roster.after });
  // The sandbox has two hundred things to say, then the person speaks and submits a signed statement.
  const agents = Array.from({ length: 200 }, (_, i) => w.logs.write(lead, { type: "say", text: `the agent, ${i}` }));
  const mine = w.logs.write(you(me), { type: "say", text: "stop that" });
  const signed = w.logs.append("box", you(me), s.text, s.sig);
  assertEquals((await mine).seq, 1); // behind the one entry that was being written when it came, and no other
  await signed;
  assert(w.logs.chat.seq < 5, `the statement waited behind ${w.logs.chat.seq} entries of the agents`);
  assertEquals((await Promise.all(agents)).length, 200); // and nothing of theirs is lost: it is stored after
  await w.logs.close();
});

Deno.test("store: only so much may wait from the agents; more is refused at once, and the chat is told once", async () => {
  const w = await base(await Deno.makeTempDir());
  const tried = Array.from({ length: 300 }, (_, i) => w.logs.write(lead, { type: "say", text: `flood ${i}` }).then(() => "stored", (e) => e instanceof Full ? "left out" : String(e)));
  const how = await Promise.all(tried);
  // (one was being written, and as many as may wait were waiting)
  assertEquals([how.filter((x) => x === "stored").length, how.filter((x) => x === "left out").length], [bounds.waiting.agents.entries + 1, 300 - bounds.waiting.agents.entries - 1]);
  await sleep(20);
  let told = 0;
  for await (const e of w.logs.read(0)) if (e.by.kind === "box" && e.body.type === "say" && e.body.text.includes("not in the record")) told++;
  assertEquals(told, 1);
  await w.logs.close();
});

Deno.test("store: whose words they may still be is asked when their turn comes: a guest uninvited, or a device removed, while its words waited has no words in the conversation", async () => {
  const w = await base(await Deno.makeTempDir()), me = await w.owner(), friend = await otherBox(), phone = await generate();
  const state = async (body: Body) => {
    const s = await statement(me, w.addr.id, body);
    return () => w.logs.append("box", you(me), s.text, s.sig);
  };
  await (await state({ type: "guest.add", box: friend.id, key: friend.key, agent: "scout", from: 0, after: w.logs.roster.after }))();
  await (await state({ type: "device.add", key: phone.pub, name: "phone", after: w.logs.roster.after }))();
  const guest = { kind: "guest" as const, box: friend.id, agent: "scout" };
  await w.logs.write(guest, { type: "say", text: "hello, as a guest" });
  // the guest speaks once more, and in the same moment its invitation is ended: the person's statement goes first
  const uninvite = await state({ type: "guest.remove", box: friend.id, agent: "scout", after: w.logs.roster.after });
  // (the store is busy with something else as both arrive)
  const busy = w.logs.write(lead, { type: "say", text: "the lead, meanwhile" });
  const late = w.logs.write(guest, { type: "say", text: "@lead one more thing" }), ended = uninvite();
  await Promise.all([busy, ended]);
  await assertRejects(() => late, "not invited here any more");
  // a device is removed while something it said is on its way in
  const remove = await state({ type: "device.remove", id: phone.id });
  const removed = remove(), word = w.logs.write(you(phone), { type: "say", text: "from the phone" });
  await removed;
  await assertRejects(() => word, "not one of this box's any more");
  const said: string[] = [];
  for await (const e of w.logs.read(0)) if (e.body.type === "say") said.push(e.body.text);
  assertEquals(said, ["hello, as a guest", "the lead, meanwhile"]);
  await w.logs.close();
});

Deno.test("store: what is kept from a guest box is bounded in stored bytes and entries, in the hour and in all, and a restart is no new allowance", async () => {
  const saved = structuredClone(bounds.kept.guest);
  const w = await base(await Deno.makeTempDir()), friend = await otherBox(), guest = { kind: "guest" as const, box: friend.id, agent: "scout" };
  const say = (logs: Logs, text = "x") => logs.write(guest, { type: "say", text }).then(() => "stored", (e) => e instanceof Full ? "left out" : String(e));
  // (a guest's words are taken while it is invited, and only then: asked when their turn comes at the store)
  assert((await say(w.logs)).includes("not invited here"));
  const me = await w.owner();
  const invited = await statement(me, w.addr.id, { type: "guest.add", box: friend.id, key: friend.key, agent: "scout", from: 0, after: w.logs.roster.after });
  await w.logs.append("box", you(me), invited.text, invited.sig);
  try {
    // by entries: a one-letter message is an entry like any other
    bounds.kept.guest = { hour: { bytes: 1 << 20, entries: 20 }, day: { bytes: 1 << 20, entries: 25 }, all: { bytes: 1 << 20, entries: 30 } };
    const first = [];
    for (let i = 0; i < 30; i++) first.push(await say(w.logs));
    assertEquals(first.filter((x) => x === "stored").length, 20);
    // by bytes as they are stored: the row and its record, not the letters in the message (one letter costs some two hundred)
    let kept = 0;
    for (let i = 0; i <= w.logs.chat.seq; i++) if (w.logs.record("chat", i)!.includes('"guest"')) kept += w.logs.record("chat", i)!.length + 40;
    assert(kept > 20 * 200, `twenty letters were kept as ${kept} bytes`);
    bounds.kept.guest.hour = { bytes: kept + 100, entries: 1000 };
    assertEquals(await say(w.logs), "left out");
    // a restart reads back what was kept: the hour's allowance is not new
    await w.logs.close();
    const again = await Logs.open(w.dir, w.addr.id);
    bounds.kept.guest.hour = { bytes: 1 << 20, entries: 20 };
    assertEquals(await say(again), "left out");
    // and beyond the hour there is the day, and what it may store in all
    bounds.kept.guest.hour.entries = 1000;
    const more = [];
    for (let i = 0; i < 10; i++) more.push(await say(again));
    assertEquals(more.filter((x) => x === "stored").length, 5); // the day's 25
    bounds.kept.guest.day!.entries = 1000;
    more.length = 0;
    for (let i = 0; i < 10; i++) more.push(await say(again));
    assertEquals(more.filter((x) => x === "stored").length, 5); // 30 in all
    // the chat was told, once
    let told = 0;
    for await (const e of again.read(0)) if (e.by.kind === "box" && e.body.type === "say" && e.body.text.includes("A guest wrote more")) told++;
    assertEquals(told, 1);
    await again.close();
  } finally {
    bounds.kept.guest = saved;
  }
});

Deno.test("store: an agent's requests that wait for a decision are counted when they are taken: of forty at once thirty-two pass, whatever names they go by", async () => {
  const w = await memory();
  const refused: string[] = [];
  for (let i = 0; i < 40; i++) w.box.request(`worker-${i}`, `echo ${i}`).catch((e) => refused.push(e.message));
  await until(() => w.logs.chat.requests.size === bounds.open || undefined);
  await sleep(50);
  assertEquals([w.logs.chat.requests.size, refused.length], [32, 8]);
  assert(refused.every((m) => m.includes("32 requests are already waiting")));
  // a decision frees a place
  const c = await w.open(await w.owner()), one = [...c.chat.requests.keys()][0];
  await c.decide(one, false);
  await until(() => w.logs.asked === 31 || undefined);
  c.close();
  await w.done();
});

Deno.test("store: one mark from one device is one message: sent on two connections at once, again later, and after a restart, each time answered with the entry it became", async () => {
  const w = await memory(), me = await w.owner();
  const a = await w.open(me), b = await w.open(me);
  const both = await Promise.all([a.say("sent twice after a lost connection", undefined, undefined, "mark-1"), b.say("sent twice after a lost connection", undefined, undefined, "mark-1")]);
  assertEquals(both[0], both[1]);
  assertEquals(await a.say("sent twice after a lost connection", undefined, undefined, "mark-1"), both[0]);
  assertEquals(a.entries.chat.filter((e) => e.body.type === "say" && e.by.kind === "you").length, 1);
  // a request for the host is marked the same way
  const asked = await Promise.all([a.ask("true", undefined, { ref: "mark-2" }), b.ask("true", undefined, { ref: "mark-2" })]);
  assertEquals(asked[0], asked[1]);
  assertEquals(w.logs.chat.requests.size, 1);
  a.close(), b.close();
  // the rule is the log's: a daemon that starts again knows every mark that was ever used
  await w.done();
  const again = await memory(w);
  const c = await again.open(me);
  assertEquals(await c.say("sent twice after a lost connection", undefined, undefined, "mark-1"), both[0]);
  c.close();
  await again.done();
});

Deno.test("store: a listener that throws does not make a stored entry look refused", async () => {
  const w = await base(await Deno.makeTempDir()), quiet = console.error;
  w.logs.listen(() => {
    throw new Error("a listener's own trouble");
  });
  console.error = () => {};
  try {
    const e = await w.logs.write(lead, { type: "say", text: "stored all the same" });
    assertEquals(w.logs.record("chat", e.seq), e.raw);
  } finally {
    console.error = quiet;
  }
  await w.logs.close();
});

/** A box whose logs are written through `wrap`: for what happens around a write (it waits, it fails). */
async function slowDisk(wrap: (append: (record: string) => Promise<void>) => (record: string) => Promise<void>) {
  const keys = await newBox(), dir = await Deno.makeTempDir();
  await (await Logs.create(dir, keys.pub)).close();
  const logs = await Logs.open(dir, keys.id, async (path) => {
    const j = await Journal.open(path);
    j.append = wrap(j.append.bind(j));
    return j;
  });
  return { keys, dir, logs, addr: { id: keys.id, key: keys.daemon.pub } };
}

Deno.test("store: an entry counts when it is on disk, not before: what others read never runs ahead of what is stored", async () => {
  let release!: () => void;
  const written = new Promise<void>((r) => release = r);
  const w = await slowDisk((append) => async (record) => (await written, await append(record)));
  const phone = await generate();
  const s = await statement(w.keys.root, w.keys.id, { type: "device.add", key: phone.pub, name: "phone", after: w.logs.roster.after });
  let stored = false;
  const adding = w.logs.append("box", computer, s.text, s.sig).then(() => stored = true);
  await sleep(50); // judged, and on its way to the disk
  assertEquals([stored, w.logs.roster.devices.size, w.logs.length("box"), w.logs.record("box", 1)], [false, 0, 1, undefined]);
  release();
  await adding;
  assertEquals([w.logs.roster.devices.size, w.logs.length("box")], [1, 2]);
  await w.logs.close();
});

Deno.test("store: when its records cannot be written the daemon takes nothing more, tells every connected device why, and leaves ending it to its owner", async () => {
  let full = false;
  const w = await slowDisk((append) => (record) => full ? Promise.reject(new Error("No space left on device (os error 28)")) : append(record));
  const stopped: string[] = [], told: string[] = [];
  const box = new BoxServer(w.keys.daemon, w.logs, quietDoor(w.keys.root, w.logs), { stopped: (why) => stopped.push(why.message) });
  const me = await generate();
  const s = await statement(w.keys.root, w.keys.id, { type: "device.add", key: me.pub, name: "laptop", after: w.logs.roster.after });
  await w.logs.append("box", computer, s.text, s.sig);
  await provision(w.dir, w.addr.id, me);
  await box.start();
  const c = await dial(box, w.addr, me, {}, { error: (m) => told.push(m) });
  await c.say("this one is stored");
  await until(() => w.logs.chat.seq === 1 || undefined); // (and the box's note that no agent is there)
  full = true;
  await assertRejects(() => c.say("this one is not"), "cannot write Io's records");
  await until(() => told.length && stopped.length || undefined);
  assert(told[0].includes("cannot write Io's records") && told[0].includes("Io has stopped"), told[0]);
  assertEquals(stopped.length, 1);
  await assertRejects(() => c.say("nor anything after it"), "cannot write Io's records");
  assertEquals(w.logs.chat.seq, 1); // what is read is what the disk holds
  c.close();
  box.close();
  await w.logs.close();
});

// ---- runs: the reconciler, against folds of its own and a door played by hand ----

/**
 * A door played by hand. It signs with the computer's own key, as the real one does, and does what the test tells it
 * (`how`): it runs what it is asked, cannot be reached, has no place free, or says no in its own signed words (and,
 * with `over`, that the request is finished by that).
 */
function played(root: Identity, boxId: string, head: () => string, checkpoint: DoorLink["checkpoint"] = () => Promise.reject(new DoorAway("nobody asks here")), stoppedInChat: (request: string) => boolean = () => false) {
  const door = {
    how: "runs" as "runs" | "away" | "full" | { no: string; over?: true },
    slow: 0, // how long it takes to answer when asked to run
    asked: [] as string[],
    stopped: [] as string[],
    on: undefined as Parameters<DoorLink["follow"]>[0] | undefined,
    sign: (body: DoorBody): Promise<Signed> => signDoor(root, boxId, body),
    result: (request: string) => door.sign({ type: "result", request, outcome: "ran", at: Date.now(), exit: 0, output: "done\n" }),
  };
  const link: DoorLink = {
    run: async (request) => {
      const how = door.how;
      door.asked.push(request);
      await sleep(door.slow);
      if (how === "away") throw new DoorAway("the door is not running");
      if (how === "full") throw new Error("16 scripts are running: this one has to wait for one of them to end");
      if (how !== "runs") return { declined: await door.sign({ type: "declined", request, why: how.no, at: Date.now(), over: how.over }) };
      // (as the real door: what the conversation says was stopped before it began does not begin, and that is its end)
      if (stoppedInChat(request)) return { declined: await door.sign({ type: "declined", request, why: "The conversation says it was stopped before it began.", at: Date.now(), over: true }) };
      return { started: await door.sign({ type: "start", request, at: Date.now(), head: head() }) };
    },
    stop: (request) => (door.stopped.push(request), Promise.resolve(true)),
    checkpoint,
    follow: (on) => (door.on = on, () => {}),
    ...noSecrets,
  };
  return { door, link };
}

/** The reconciler alone: the records as `world()` keeps them (two folds, nothing on disk), and a played door. */
async function reconciler() {
  const w = await world(), heard = new Set<(log: LogName, e: Entry) => void>();
  // (entries are applied one after another, as the store applies them, and whoever listens is told of each)
  let last: Promise<unknown> = Promise.resolve();
  const stored = (log: LogName, make: () => Promise<Entry>): Promise<Entry> => {
    const e = last.then(make).then((e) => (heard.forEach((fn) => fn(log, e)), e));
    last = e.catch(() => {});
    return e;
  };
  const records: Records = {
    roster: w.roster,
    chat: w.chat,
    append: (_log, by, text, sig) => stored("chat", () => w.chatLog(by, JSON.parse(text), sig, text)),
    listen: (fn) => (heard.add(fn), () => heard.delete(fn)),
  };
  const laptop = await w.device("laptop"), { door, link } = played(w.box.root, w.box.id, () => w.roster.head, undefined, (request) => !!w.chat.requests.get(request)?.stopped);
  const ask = (command = "true", by: Author = lead) => stored("chat", () => w.chatLog(by, { type: "request", command }));
  const decide = (request: string, run: boolean, grant?: Extract<Body, { type: "decide" }>["grant"]) =>
    stored("box", () => w.state(laptop, { type: "decide", request, run, at: Date.now(), time: TIME, grant }));
  const revoke = (request: string) => stored("box", () => w.state(laptop, { type: "revoke", request }));
  const stop = (target: string) => stored("chat", () => w.chatLog(you(laptop), { type: "stop", target }));
  const runs = new Runs(records, link);
  /** What the chat holds about a request, in order. */
  const about = (request: string) => w.entries.chat.filter((e) => "request" in e.body && e.body.request === request).map((e) => e.body.type);
  const started = (request: string) => () => w.chat.requests.get(request)?.started;
  return { ...w, laptop, door, link, runs, ask, decide, revoke, stop, about, started };
}

Deno.test("runs: an approved request is put to the door once, and what the door signed is stored as it is: its start, then how it ended", async () => {
  const r = await reconciler();
  r.runs.start();
  const req = await r.ask();
  await sleep(20);
  assertEquals(r.door.asked, []); // nobody allowed it: the door is not asked
  await r.decide(req.hash, true);
  await until(r.started(req.hash));
  // how it ends comes to whoever follows the door; the same word twice (as it may come) is one entry
  const result = await r.door.result(req.hash);
  r.door.on!.signed(result);
  r.door.on!.signed(result);
  await until(() => r.chat.requests.get(req.hash)?.result);
  r.door.on!.signed(result);
  r.door.on!.signed(await r.door.sign({ type: "start", request: req.hash, at: Date.now(), head: r.roster.head }));
  await sleep(20);
  assertEquals(r.about(req.hash), ["start", "result"]);
  assertEquals(r.door.asked, [req.hash]);
  r.runs.close();
});

Deno.test("runs: a door that cannot be reached is not an event in the chat: nothing is written, and the request is put again when the door is back", async () => {
  const r = await reconciler();
  r.runs.start();
  r.door.how = "away";
  const req = await r.ask();
  await r.decide(req.hash, true);
  await until(() => r.door.asked.length === 1 || undefined);
  await sleep(20);
  assertEquals(r.about(req.hash), []); // not "declined", not anything: the yes is not spent on a door that was away
  r.door.how = "runs";
  r.door.on!.service!("files", "http://127.0.0.1:1/?token=t"); // the door's first word after it was away
  await until(r.started(req.hash));
  assertEquals(r.about(req.hash), ["start"]);
  r.runs.close();
});

Deno.test("runs: a yes that was stored when the daemon stopped, before the door heard of it, is put to the door when the daemon starts", async () => {
  const r = await reconciler();
  const req = await r.ask();
  await r.decide(req.hash, true); // ...and here the daemon died
  r.runs.start();
  await until(r.started(req.hash));
  r.runs.close();
});

Deno.test("runs: a door with no place free signs nothing and nothing is written; the request is put again", async () => {
  const r = await reconciler();
  r.runs.start();
  r.door.how = "full";
  const req = await r.ask();
  await r.decide(req.hash, true);
  await until(() => r.door.asked.length === 1 || undefined);
  await sleep(20);
  assertEquals(r.about(req.hash), []);
  r.door.how = "runs";
  r.runs.pass(); // (the slow timer's turn; a result that frees a place does the same)
  await until(r.started(req.hash));
  r.runs.close();
});

Deno.test("runs: under an open window a request is put to the door without a decision; what the door declines waits for one, and only the door's own word that a request is over ends it", async () => {
  const r = await reconciler(), asked = (request: string) => r.door.asked.filter((h) => h === request).length;
  r.runs.start();
  const first = await r.ask("make"); // the window's own request
  await r.decide(first.hash, true, { level: "you", until: Date.now() + 600_000, after: first.hash, list: r.roster.after });
  await until(r.started(first.hash));
  const second = await r.ask("make test");
  await until(r.started(second.hash)); // no card, no decision: the window covers it (the door finds the window itself)
  assert(!r.roster.decisions.has(second.hash));
  // the door finds the window closed: that is stored as the door said it, and the request waits for a decision
  r.door.how = { no: "The window it was asked under has closed." };
  const third = await r.ask("make install");
  await until(() => r.chat.requests.get(third.hash)?.declined);
  r.door.how = "runs";
  r.runs.pass();
  await sleep(20);
  assertEquals([asked(third.hash), r.runs.due()], [1, []]); // not put again by itself
  await r.decide(third.hash, true); // the person says yes to it after all
  await until(r.started(third.hash));
  assertEquals(r.about(third.hash), ["declined", "start"]);
  // the window is ended: what is asked from here on is a card again
  await r.revoke(first.hash);
  const fourth = await r.ask("make clean");
  await sleep(20);
  assertEquals(asked(fourth.hash), 0);
  // The door says no to a request that has its yes, without saying that it is over (it had not read the yes yet):
  // nothing here takes that for the end. It is put again, and the same refusal in the same words is one entry.
  r.door.how = { no: "Nobody has allowed it." };
  await r.decide(fourth.hash, true);
  await until(() => r.chat.requests.get(fourth.hash)?.declined);
  r.runs.pass();
  await until(() => asked(fourth.hash) >= 2 || undefined);
  await sleep(20);
  assertEquals([r.runs.due(), r.about(fourth.hash)], [[fourth.hash], ["declined"]]);
  // the door's word that it is over: stored as it is, and the request is never put to the door again
  r.door.how = { no: "The approval is too old, or dated ahead of this computer's clock. Ask again.", over: true };
  r.runs.pass();
  await until(() => r.chat.requests.get(fourth.hash)?.over);
  const times = asked(fourth.hash);
  r.door.how = "runs";
  r.runs.pass();
  await sleep(20);
  assertEquals([asked(fourth.hash), r.runs.due(), r.about(fourth.hash)], [times, [], ["declined", "declined"]]);
  // ...nor by a daemon that starts later and reads the same records
  const later = new Runs({ roster: r.roster, chat: r.chat, append: () => Promise.reject(new Error("nothing is stored here")), listen: () => () => {} }, { ...r.link, follow: () => () => {} });
  later.start();
  await sleep(20);
  assertEquals([asked(fourth.hash), later.due()], [times, []]);
  later.close();
  r.runs.close();
});

Deno.test("runs: a window is open by this computer's clock: what is asked after its time is a card again, and the door is not asked", async () => {
  const r = await reconciler();
  r.runs.start();
  const first = await r.ask("make");
  await r.decide(first.hash, true, { level: "you", until: Date.now() + 80, after: first.hash, list: r.roster.after });
  await until(r.started(first.hash));
  await sleep(120);
  const late = await r.ask("make test");
  await sleep(30);
  assertEquals([r.door.asked, r.about(late.hash)], [[first.hash], []]);
  r.runs.close();
});

Deno.test("runs: a request the person stopped before it began never begins, whoever restarts in between: the door says the last word on it; one that began all the same is stopped", async () => {
  const r = await reconciler();
  r.runs.start();
  r.door.how = "away";
  const req = await r.ask("make deploy");
  await r.decide(req.hash, true);
  await until(() => r.door.asked.length >= 1 || undefined);
  await r.runs.stop(req.hash); // the door is told (it is away); until the stop is in the records the request is held back
  assertEquals(r.runs.due(), []);
  await r.stop(req.hash);
  r.door.how = "runs";
  r.runs.pass();
  // with the stop in the records it is put to the door, which reads it there and ends the request in its own words
  await until(() => r.about(req.hash).length === 1 || undefined);
  assertEquals([r.about(req.hash), r.chat.requests.get(req.hash)?.over, r.chat.requests.get(req.hash)?.started, r.runs.due()], [["declined"], true, undefined, []]);
  r.runs.close();
  // A stop for a request nobody has decided on yet, and then the daemon is started again: nothing in memory holds
  // the stop, the records do. When the yes comes, the request is put to the door, and does not begin.
  const later = await reconciler(), waiting = await later.ask("make clean");
  await later.stop(waiting.hash);
  later.runs.start(); // (a daemon that starts with that in its records)
  await sleep(20);
  assertEquals([later.door.asked, later.chat.requests.get(waiting.hash)?.stopped], [[], true]);
  await later.decide(waiting.hash, true);
  await until(() => later.about(waiting.hash).length === 1 || undefined);
  assertEquals([later.about(waiting.hash), later.chat.requests.get(waiting.hash)?.started], [["declined"], undefined]);
  later.runs.close();
  // ...and a script that was running, with its stop in the records, when the daemon went away (the door never heard):
  // the next daemon tells the door
  const owed = await reconciler(), running = await owed.ask("make world");
  await owed.decide(running.hash, true);
  const begun = await owed.door.sign({ type: "start", request: running.hash, at: Date.now(), head: owed.roster.head });
  await owed.chatLog({ kind: "box" }, JSON.parse(begun.text), begun.sig, begun.text);
  await owed.stop(running.hash);
  owed.runs.start();
  await until(() => owed.door.stopped.includes(running.hash) || undefined);
  assertEquals(owed.door.asked, []); // (it runs: it is not asked for again)
  owed.runs.close();
  // and one that the door began while the stop was on its way is stopped as soon as its start is known
  const racing = await reconciler();
  racing.runs.start();
  racing.door.slow = 40;
  const quick = await racing.ask("make deploy");
  await racing.decide(quick.hash, true);
  await until(() => racing.door.asked.length === 1 || undefined);
  await racing.runs.stop(quick.hash); // (nothing runs yet, as far as the door can tell)
  await until(racing.started(quick.hash));
  await until(() => racing.door.stopped.length === 2 || undefined);
  racing.runs.close();
});

/** A box in memory whose door is played by hand (it also says how far it has read, so that devices may sign). */
async function playedBox() {
  const b = await base(await Deno.makeTempDir());
  const owner = await b.owner(), quietly = quietDoor(b.consoleKey, b.logs);
  await provision(b.dir, b.addr.id, owner);
  const { door, link } = played(b.consoleKey, b.addr.id, () => b.logs.roster.head, quietly.checkpoint);
  const box = new BoxServer(b.boxKey, b.logs, { ...link, challenge: quietly.challenge });
  await box.start();
  const c = await dial(box, b.addr, owner);
  const done = async () => {
    c.close();
    box.close();
    await b.logs.close();
  };
  return { ...b, box, door, c, done };
}

Deno.test("box: Stop reaches the door before the record of it is written, and waits for nothing", async () => {
  const w = await playedBox();
  const req = (await w.c.ask("sleep 600"))!;
  await w.c.decide(req, true);
  await until(() => w.c.chat.requests.get(req)?.started);
  // the played door notes what the chat held at the moment it was told to stop
  const told = w.door.stopped, note = told.push.bind(told);
  let inChat = -1;
  told.push = (...h: string[]) => (inChat < 0 && (inChat = stopsStored(w.logs)), note(...h));
  await w.c.stop(req);
  assertEquals([told[0], told.every((h) => h === req), inChat, stopsStored(w.logs)], [req, true, 0, 1]);
  await w.done();
});

/** How many stop entries the chat holds. */
function stopsStored(logs: Logs): number {
  let n = 0;
  for (let i = 0; i < logs.length("chat"); i++) if (JSON.parse(JSON.parse(logs.record("chat", i)!)[4]).type === "stop") n++;
  return n;
}

Deno.test("box: the agent's host tool is told what the door's own entries say: how it ended when that comes, a refusal when the door says the request is over, never a guess while the door is away", async () => {
  const w = await playedBox();
  // the door is away at the moment of the yes: the agent is told nothing, and nothing is written about the request
  w.door.how = "away";
  let answer: string | undefined;
  void w.box.request("lead", "make deploy").then((a) => answer = a);
  const req = await until(() => [...w.c.chat.requests.values()][0]);
  await w.c.decide(req.hash, true);
  await until(() => w.door.asked.length === 1 || undefined);
  await sleep(30);
  assertEquals([answer, w.c.entries.chat.filter((e) => "request" in e.body).length], [undefined, 0]);
  // it is back: the script starts, and still the agent waits for the door's word on how it ended
  w.door.how = "runs";
  w.door.on!.service!("files", "http://127.0.0.1:9/?token=t");
  await until(() => w.c.chat.requests.get(req.hash)?.started);
  await sleep(30);
  assertEquals(answer, undefined);
  // how it ended is told whole, as the door signed it: what the script printed, and each thing the door itself has to say about the run
  w.door.on!.signed(await w.door.sign({ type: "result", request: req.hash, outcome: "stopped", at: Date.now(), output: "half\n", bytes: 5_000_000, left: true, note: "Not everything it started could be ended." }));
  await until(() => answer);
  assertEquals(answer, "stopped\nhalf\n\n[it printed 5000000 bytes; only the first of them are kept]\n[something it started was still running when it ended]\n[Not everything it started could be ended.]");
  // The door's no is an answer when the door says the request is over by it, and is told as the door said it. A no
  // that leaves the request waiting for a decision is not an answer yet: the agent waits on.
  let second: string | undefined;
  void w.box.request("lead", "make clean").then((a) => second = a);
  const again = await until(() => [...w.c.chat.requests.values()][1]);
  w.door.on!.signed(await w.door.sign({ type: "declined", request: again.hash, why: "The window it was asked under has closed.", at: Date.now() }));
  await until(() => w.c.chat.requests.get(again.hash)?.declined);
  await sleep(30);
  assertEquals(second, undefined);
  w.door.how = { no: "It was approved by a device that has since been removed.", over: true };
  await w.c.decide(again.hash, true);
  await until(() => second);
  assertEquals(second, "The door did not run it, and will not: It was approved by a device that has since been removed.");
  await until(() => w.c.chat.requests.get(again.hash)?.over);
  // A request that never had a yes can be over as well (root's door would not run it): its agent is told, its place
  // among the requests that wait for a decision is free, and a yes for it is refused when it is signed.
  let third: string | undefined;
  void w.box.request("lead", "apt-get install nothing").then((a) => third = a);
  const last = await until(() => [...w.c.chat.requests.values()][2]);
  assertEquals(w.logs.asked, 1);
  w.door.on!.signed(await w.door.sign({ type: "declined", request: last.hash, why: "Root's door would not run it.", at: Date.now(), over: true }));
  await until(() => third);
  assertEquals([third, w.logs.asked], ["The door did not run it, and will not: Root's door would not run it.", 0]);
  await assertRejects(() => w.c.decide(last.hash, true), "over");
  assert(!w.logs.roster.decisions.has(last.hash));
  await w.done();
});

Deno.test("box: a script that outlives the daemon has its result in the chat when the daemon is back; one still running then can be stopped", async () => {
  const b = await base(await Deno.makeTempDir()), me = await b.owner();
  await provision(b.dir, b.addr.id, me);
  await provisionDoor(`${b.dir}/door`, b.consoleKey, me);
  const door = await Door.open({ logs: b.dir, own: `${b.dir}/door`, boxId: b.addr.id, root: b.pub.root, key: b.consoleKey });
  const daemon = async (logs: Logs) => {
    const box = new BoxServer(b.boxKey, logs, inProcess(door));
    await box.start();
    return box;
  };
  const box1 = await daemon(b.logs), c1 = await dial(box1, b.addr, me);
  const quick = (await c1.ask("sleep 0.4; echo finished-on-host"))!, long = (await c1.ask("sleep 600"))!;
  await c1.decide(quick, true);
  await c1.decide(long, true);
  await until(() => c1.chat.requests.get(quick)?.started && c1.chat.requests.get(long)?.started);
  // the daemon dies (a crash, an update, its supervisor): the door goes on running both, and keeps what it signs
  c1.close();
  box1.close();
  await b.logs.close();
  await sleep(700); // one of them ends while no daemon is there
  const logs2 = await Logs.open(b.dir, b.addr.id), box2 = await daemon(logs2), c2 = await dial(box2, b.addr, me);
  await until(() => c2.chat.requests.get(quick)?.result);
  assertEquals(c2.chat.requests.get(quick)!.result!.output, "finished-on-host\n");
  // the other is still running: the new daemon knows it from the door's own start, and a Stop reaches it
  assert(c2.chat.requests.get(long)?.started && !c2.chat.requests.get(long)?.result);
  await c2.stop(long);
  await until(() => c2.chat.requests.get(long)?.result);
  assertEquals(c2.chat.requests.get(long)!.result!.outcome, "stopped");
  c2.close();
  box2.close();
  await logs2.close();
  await door.shutdown();
  door.close();
});

Deno.test("box: a yes that does not name the door's running time of the last quarter of an hour is not stored: the request's one decision is not spent on it", async () => {
  const w = await memory(), me = await w.owner();
  const device = await raw(w.box, w.addr, me);
  // (a device reads both logs before the box answers its requests)
  await device.ch.send({ t: "sync", log: "box", from: 0 });
  await device.ch.send({ t: "sync", log: "chat", from: 0 });
  await until(() => device.kinds().filter((t) => t === "entries").length >= 2 || undefined);
  const req = await w.logs.write(lead, { type: "request", command: "echo once" });
  const door = quietDoor(w.consoleKey, w.logs), now = (await door.checkpoint()).time;
  let id = 100;
  const sent = async (time: unknown) => {
    const s = await statement(me, w.addr.id, { type: "decide", request: req.hash, run: true, at: Date.now(), time } as Body), mine = ++id;
    const grant = await approvalGrant(w, door, me, s.text);
    await device.ch.send({ t: "decide", id: mine, ...s, grant });
    await until(() => device.got.some((m) => m.id === mine) || undefined);
    const answer = device.got.find((m) => m.id === mine)!;
    return answer.t === "error" ? String(answer.message) : "stored";
  };
  const no = "the door would not take it";
  // not the door's word at all; the door's, for another box; from another start of the computer; a quarter of an
  // hour of running time old; one that is still to come
  const other = await newBox();
  for (const time of [
    TIME,
    await signRunning(me, w.addr.id, now.boot, now.up),
    await signRunning(w.consoleKey, other.id, now.boot, now.up),
    await signRunning(w.consoleKey, w.addr.id, "A".repeat(42) + "Q", now.up),
    await signRunning(w.consoleKey, w.addr.id, now.boot, now.up - 15 * 60_000),
    await signRunning(w.consoleKey, w.addr.id, now.boot, now.up + 60 * 60_000),
  ]) assert((await sent(time)).includes(no), JSON.stringify(time));
  assert(!w.logs.roster.decisions.has(req.hash), "nothing was stored");
  // A missing running time is refused too.
  assert((await sent(undefined)).includes(no));
  // the door's own, of a moment ago: stored. And a no needs none of this.
  assertEquals(await sent(now), "stored");
  const second = await w.logs.write(lead, { type: "request", command: "echo twice" });
  const s = await statement(me, w.addr.id, { type: "decide", request: second.hash, run: false, at: Date.now(), time: TIME });
  await device.ch.send({ t: "decide", id: 900, ...s });
  await until(() => w.logs.roster.decisions.has(second.hash) || undefined);
  device.ch.close();
  await w.done();
});

Deno.test("box: a yes stored just as the daemon stopped is not approved for ever: the next daemon puts it to the door, which runs it", async () => {
  const b = await base(await Deno.makeTempDir()), me = await b.owner();
  await provision(b.dir, b.addr.id, me);
  await provisionDoor(`${b.dir}/door`, b.consoleKey, me);
  const door = await Door.open({ logs: b.dir, own: `${b.dir}/door`, boxId: b.addr.id, root: b.pub.root, key: b.consoleKey });
  // the request, and the device's yes in the log; the daemon that stored it never asked the door
  const req = await b.logs.write(lead, { type: "request", command: "echo ran-after-the-restart" });
  // (signed after the door's word of that moment, as a device does: the yes names the door's running time)
  const s = await statement(me, b.addr.id, { type: "decide", request: req.hash, run: true, at: Date.now(), time: (await door.checkpoint()).time });
  const link = inProcess(door);
  await link.authorize(me.id, { t: "decide", ...s, grant: await approvalGrant(b, link, me, s.text) });
  await b.logs.append("box", you(me), s.text, s.sig);
  await b.logs.close();
  const logs = await Logs.open(b.dir, b.addr.id), box = new BoxServer(b.boxKey, logs, inProcess(door));
  await box.start();
  await until(() => logs.chat.requests.get(req.hash)?.result);
  assertEquals(logs.chat.requests.get(req.hash)!.result!.output, "ran-after-the-restart\n");
  box.close();
  await logs.close();
  await door.shutdown();
  door.close();
});


// ---- the gate ----

/** A raw connection: the handshake done, `ready` said, and everything the box sends from then on written down. */
async function raw(box: BoxServer, addr: BoxAddress, me: Identity, o: { console?: boolean; guest?: boolean } = {}) {
  const [a, b] = pipePair();
  void box.serve(b, { console: o.console });
  const ch = await connect(a, { ...context(addr.id, me, o.guest ? "guest" : undefined), me, box: addr, name: "raw" });
  await ch.send({ t: "ready" });
  const got: Record<string, unknown>[] = [];
  void (async () => {
    for (let m = await ch.recv(); m; m = await ch.recv()) got.push(m as Record<string, unknown>);
  })();
  return { ch, got, pipe: a, kinds: () => got.map((m) => m.t) };
}

Deno.test("gate: at the computer's own socket the computer's own key is heard and nobody else, and that key nowhere else; it gets the door's word there like a device", async () => {
  const w = await memory();
  const [a, b] = pipePair();
  void w.box.serve(b); // from outside: a copy of that key opens nothing
  await assertRejects(() => Client.open(a, { ...context(w.addr.id, w.consoleKey), me: w.consoleKey, box: w.addr, name: "console", own: true }), "ended during handshake");
  // and where the console comes in, one of the person's devices does not: whatever runs on the computer as the person is not the console
  const [c, d] = pipePair(), laptop = await w.owner();
  void w.box.serve(d, { console: true });
  await assertRejects(() => Client.open(c, { ...context(w.addr.id, laptop), me: laptop, box: w.addr, name: "laptop" }), "ended during handshake");
  const console_ = await w.open(w.consoleKey);
  await console_.removeDevice(laptop.id); // its signed removal is acknowledged by the door
  assertEquals(console_.standing, "level");
  await until(() => console_.confirmed.box === console_.entries.box.length - 1 || undefined); // and the door's word after the statement
  console_.close();
  await w.done();
});

Deno.test("gate: 64 handshakes from outside are held at once and one more puts the oldest out; a call at the computer's own socket is not counted with them, so none of them puts it out (SPEC §15, Bounds)", async () => {
  const w = await memory();
  // the console dials first, and has not said its first word yet
  const [a, b] = pipePair();
  void w.box.serve(b, { console: true });
  await sleep(10);
  // 64 dials from outside, each saying nothing
  const outside = Array.from({ length: 64 }, () => {
    const [x, y] = pipePair();
    void w.box.serve(y);
    return x;
  });
  await sleep(10);
  assertEquals([a.ended?.(), outside.filter((x) => x.ended?.()).length], [undefined, 0]);
  // one more from outside puts the oldest of those out, and only that one
  const [last, end] = pipePair();
  void w.box.serve(end);
  await sleep(10);
  assertEquals([outside[0].ended?.(), outside.slice(1).filter((x) => x.ended?.()).length, last.ended?.(), a.ended?.()], [{ code: 4408, reason: "too slow" }, 0, undefined, undefined]);
  // and the console's call goes on, and is heard
  const console_ = await Client.open(a, { ...context(w.addr.id, w.consoleKey), me: w.consoleKey, box: w.addr, name: "console", own: true });
  assertEquals(console_.roster.root?.key, w.pub.root);
  console_.close();
  for (const x of [...outside, last]) x.close();
  await w.done();
});

Deno.test("gate: a device's question for the door goes to the door with its mark and comes back to that connection alone, and only so many of one connection are open at once", async () => {
  const b = await base(await Deno.makeTempDir()), me = await b.owner(), quietly = quietDoor(b.consoleKey, b.logs);
  // a door that takes its time, and notes how many questions it holds at once
  let held = 0, most = 0;
  const { link } = played(b.consoleKey, b.addr.id, () => b.logs.roster.head, async (nonce) => {
    most = Math.max(most, ++held);
    await sleep(40);
    held--;
    return quietly.checkpoint(nonce);
  });
  await provision(b.dir, b.addr.id, me);
  const box = new BoxServer(b.boxKey, b.logs, link);
  await box.start();
  const asking = await raw(box, b.addr, me), other = await raw(box, b.addr, me);
  const marks = (who: typeof asking) => who.got.filter((m) => m.t === "checkpoint").map((m) => m.nonce);
  for (let i = 0; i < 10; i++) await asking.ch.send({ t: "attest", nonce: `mine-${i}` });
  await until(() => marks(asking).length === 4 || undefined);
  await sleep(100);
  // four were open at once and were answered, each with its own mark; the rest were not taken (the device asks again)
  assertEquals([most, marks(asking).sort(), marks(other)], [4, ["mine-0", "mine-1", "mine-2", "mine-3"], []]);
  asking.ch.close(), other.ch.close();
  box.close();
  await b.logs.close();
});

Deno.test("gate: what streams by and who the agents are goes to the person's devices, never to a guest, whatever it has asked for", async () => {
  const w = await quiet(), mine: string[] = [], theirs: string[] = [];
  const me = await w.open(await w.owner(), false, undefined, { delta: (_a, t) => mine.push(t) }), friend = await otherBox();
  await allowGuest(w, friend);
  await me.invite(friend, "scout");
  await until(() => me.roster.guests.size === 1 || undefined);
  const guest = await w.open(friend.daemon, true, undefined, { delta: (_a, t) => theirs.push(t) });
  const silent = await raw(w.box, w.addr, friend.daemon, { guest: true }); // a guest connection that never asked for the chat
  await sleep(20);
  w.home.ev!.agents([{ name: "lead", state: "working" }]);
  w.home.ev!.delta("lead", "what the lead is writing, of which nothing may ever be stored");
  await until(() => mine.length || undefined);
  await sleep(50);
  assertEquals([theirs, guest.agents, silent.kinds()], [[], [], ["hello"]]);
  silent.ch.close();
  guest.close();
  me.close();
  await w.done();
});

Deno.test("gate: a ninth connection of one key puts the oldest out, which is told why inside the channel", async () => {
  const w = await memory(), me = await w.owner();
  const closed: string[] = [], all: Client[] = [];
  for (let i = 0; i < 9; i++) all.push(await w.open(me, {}, { closed: (why) => closed.push(`${i} ${why}`) }));
  await until(() => closed.length || undefined);
  await sleep(30);
  assertEquals(closed, ["0 replaced"]);
  for (const c of all) c.close();
  await w.done();
});

/** Two connected pipes with a one-way delay, in order: a link with latency (nothing is dropped). */
function slowPair(ms: number): [Pipe, Pipe] {
  const [a, b] = pipePair();
  const slow = (p: Pipe): Pipe => {
    let last = Promise.resolve();
    return {
      ...p,
      send: (d) => {
        const at = Date.now() + ms, copy = d.slice();
        last = last.then(() => new Promise<void>((r) => setTimeout(() => (p.send(copy), r()), Math.max(0, at - Date.now()))));
      },
    };
  };
  return [slow(a), slow(b)];
}

Deno.test({
  name: "gate: a device that asks for several large files at once is sent them one after another, and stays connected",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // the files service, as it answers for a text file of the largest size it gives
    const files = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => Response.json({ text: "a".repeat(Math.round(4.2 * (1 << 20))), rev: "r" }));
    const w = await memory(), me = await w.owner();
    w.box.inside.at("files", `http://127.0.0.1:${files.addr.port}/?token=t`);
    let closed = false;
    const [a, b] = slowPair(40); // a relay on the same continent
    void w.box.serve(b);
    const c = await Client.open(a, { ...context(w.addr.id, me), me, box: w.addr, name: "x" }, { closed: () => closed = true });
    const reads = await Promise.all(Array.from({ length: 5 }, (_, i) => c.files("read", `/work/big${i}.txt`).then(() => "ok", (e) => `failed: ${e.message}`)));
    assertEquals([reads, closed], [["ok", "ok", "ok", "ok", "ok"], false]);
    c.close();
    await w.done();
    await files.shutdown();
  },
});

Deno.test("gate: a request that is not done is answered where its sender looks: under its number, files and terminals in their own kind", async () => {
  const w = await memory(), me = await w.owner(), friend = await otherBox();
  const c = await w.open(me);
  await allowGuest(w, friend);
  await c.invite(friend, "scout");
  c.close();
  const answered = async (who: Awaited<ReturnType<typeof raw>>, m: unknown) => {
    const n = who.got.length;
    await who.ch.send(m);
    await until(() => who.got.length > n || undefined);
    return who.got.at(-1);
  };
  const device = await raw(w.box, w.addr, me), guest = await raw(w.box, w.addr, friend.daemon, { guest: true });
  await until(() => device.got.length && guest.got.length || undefined);
  const no = "a guest has the conversation and the shared folder, nothing else";
  // what the box does not understand
  assertEquals(await answered(device, { t: "say", id: 3, text: 5 }), { t: "error", id: 3, message: "the box did not understand that" });
  assertEquals(await answered(device, { t: "files", id: 4, op: "read", path: "relative" }), { t: "files", id: 4, error: "the box did not understand that" });
  assertEquals(await answered(device, { t: "term", id: 5, op: "open", cmd: 5 }), { t: "term", id: 5, closed: "the box did not understand that" });
  assertEquals(await answered(device, { t: "nothing known" }), { t: "error", message: "the box did not understand that" });
  // what cannot be had at the moment: said at once, not waited for
  assertEquals(await answered(device, { t: "files", id: 6, op: "list", path: "/work" }), { t: "files", id: 6, error: "the files service is not running at the moment" });
  assertEquals(await answered(device, { t: "term", id: 7, op: "open" }), { t: "term", id: 7, closed: "the terminal service is not running at the moment" });
  assertEquals(await answered(device, { t: "screen", op: "watch" }), { t: "error", message: "the workspace's desktop is not running at the moment" });
  // a terminal that cannot be opened (its address, whatever is in it, leads nowhere) ends in words, and holds none of the connection's eight places
  w.box.inside.at("term", "http://127.0.0.1:1/?token=t#and-a-fragment");
  for (let id = 20; id < 30; id++) {
    const end = await answered(device, { t: "term", id, op: "open" }) as { t: string; id: number; closed?: string };
    assert(end.t === "term" && end.id === id && end.closed?.startsWith("the terminal service cannot be reached"), JSON.stringify(end));
  }
  // A malformed stop is refused at the wire boundary under its request number.
  assertEquals(await answered(device, { t: "stop", id: 8, target: "not a name or a request!" }), { t: "error", id: 8, message: "the box did not understand that" });
  // what a guest may not ask
  // (of the sandbox's files a guest has the shared folder: anything else is refused in those words, and the shared
  // folder itself is answered by its own service, which is not running here)
  assertEquals(await answered(guest, { t: "files", id: 1, op: "list", path: "/work" }), { t: "files", id: 1, error: "a guest has the shared folder (/shared) and the conversation, nothing else" });
  assertEquals(await answered(guest, { t: "files", id: 4, op: "read", path: "/sharedx/a" }), { t: "files", id: 4, error: "a guest has the shared folder (/shared) and the conversation, nothing else" });
  assertEquals(await answered(guest, { t: "files", id: 5, op: "list", path: "/shared" }), { t: "files", id: 5, error: "the shared folder's service is not running at the moment" });
  assertEquals(await answered(guest, { t: "term", id: 2, op: "open" }), { t: "term", id: 2, closed: no });
  assertEquals(await answered(guest, { t: "ask", id: 3, command: "id" }), { t: "error", id: 3, message: no });
  assertEquals(await answered(guest, { t: "sync", log: "box", from: 0 }), { t: "error", message: no });
  device.ch.close(), guest.ch.close();
  await w.done();
});

Deno.test("gate: whatever a member, a guest or the console sends, the daemon neither stops nor loses the connection, and every numbered request is answered once", async () => {
  const w = await memory(), me = await w.owner(), friend = await otherBox();
  const c = await w.open(me);
  await allowGuest(w, friend);
  await c.invite(friend, "scout");
  c.close();
  const A = "A".repeat(86);
  const odd: unknown[] = [
    {}, { t: 5 }, { t: "hello" }, { t: "ready" }, { t: "ready", proof: "x".repeat(65) }, JSON.parse('{"__proto__":{"t":"say"},"text":"x"}'),
    { t: "sync", log: "chat", from: Number.MAX_SAFE_INTEGER }, { t: "sync", log: "box", from: 0 }, { t: "sync", log: "nope", from: 0 }, { t: "sync", log: "chat", from: -1 },
    { t: "say", id: 1, text: "" }, { t: "say", id: 2, text: "x", to: [""] }, { t: "say", id: 3, text: "x", to: ["a b", "‮"] }, { t: "say", id: -1, text: "x" }, { t: "say", id: 1.5, text: "x" },
    { t: "say", id: 4, text: "\ud800 lone surrogate \u0000 nul", ref: "r-1" }, { t: "say", id: 5, text: "@".repeat(60000) }, { t: "say", id: 6, text: "x", as: "nobody" },
    { t: "stop", id: 7, target: "x".repeat(200) }, { t: "stop", id: 8, target: "A".repeat(43) }, { t: "stop", id: 9, target: "lead" },
    { t: "ask", id: 10, command: " ", cwd: "relative" }, { t: "ask", id: 11, command: "true", cwd: "/x\ny", timeout: 3600, sudo: false },
    { t: "sign", id: 12, text: "null", sig: A }, { t: "sign", id: 13, text: "[1,2]", sig: A }, { t: "sign", id: 14, text: '"str"', sig: A }, { t: "sign", id: 15, text: "{", sig: A },
    { t: "sign", id: 16, text: '{"type":"decide"}', sig: A }, { t: "sign", id: 17, text: '{"type":"decide","request":{},"run":true,"at":"x","grant":7}', sig: A },
    { t: "sign", id: 18, text: '{"type":"genesis"}', sig: A }, { t: "sign", id: 19, text: '{"type":"rules","v":3}', sig: A },
    { t: "sign", id: 20, text: '{"type":"device.remove","id":7,"keep":"x"}', sig: A }, { t: "sign", id: 21, text: '{"type":"revoke","request":null}', sig: A },
    { t: "decide", id: 22, text: '{"type":"decide","run":true}', sig: A, grant: {} },
    { t: "device.add", id: 23, text: '{"type":"device.add","key":null}', sig: A },
    { t: "files", id: 24, op: "read", path: "/x" }, { t: "files", id: 25, op: "write", path: "/x", text: "y", rev: "z" }, { t: "files", id: "x", op: "read", path: "/x" },
    { t: "term", id: 26, op: "in", data: "x" }, { t: "term", id: 26, op: "close" }, { t: "term", id: 27, op: "open", cmd: "id" }, { t: "term", id: 27, op: "in", data: "typed early" }, { t: "term", id: 27, op: "close" },
    { t: "term", id: 28, op: "open" }, { t: "term", id: 28, op: "open" },
    { t: "screen", op: "watch" }, { t: "screen", op: "input", input: { type: "click", x: "a", y: {} } }, { t: "screen", op: "input", input: { type: "nope" } }, { t: "screen", op: "unwatch" },
    { t: "attest" }, { t: "attest", nonce: {} }, { t: "ping" },
  ];
  // sandbox programs that are not there, or answer nonsense
  w.box.inside.at("term", "http://127.0.0.1:1/#fragment?token=x");
  w.box.inside.at("screen", "not an address");
  for (const [who, key] of [["member", me], ["guest", friend.daemon], ["console", w.consoleKey]] as const) {
    const r = await raw(w.box, w.addr, key, { console: who === "console", guest: who === "guest" });
    for (const m of odd) await r.ch.send(m);
    await r.ch.send({ t: "ping" });
    await until(() => r.kinds().filter((t) => t === "pong").length === 2 || undefined);
    await sleep(100);
    assert(!r.ch.closed, `${who}: the connection was closed`);
    // every request that carried a number its kind is answered under: answered, and once
    const numbered = odd.filter((m) => {
      const x = m as { t?: string; id?: unknown; op?: string };
      return Number.isSafeInteger(x.id) && (x.id as number) >= 0 && (["say", "stop", "ask", "sign", "decide", "device.add", "files"].includes(x.t!) || (x.t === "term" && x.op === "open"));
    }).map((m) => `${(m as { t: string }).t} ${(m as { id: number }).id}`);
    const kind = (m: Record<string, unknown>) => m.t === "done" || m.t === "error" ? undefined : m.t;
    for (const want of new Set(numbered)) {
      const [t, id] = want.split(" "), n = r.got.filter((m) => m.id === +id && (kind(m) ?? (["files", "term"].includes(t) ? "-" : t)) === t).length;
      assert(n >= 1 && (t === "term" || n === numbered.filter((x) => x === want).length), `${who}: ${want} was answered ${n} times: ${JSON.stringify(r.got.filter((m) => m.id === +id))}`);
    }
    r.ch.close();
  }
  await w.done();
});

Deno.test("gate: a device that stops reading is pushed nothing more; when it reads again it gets every entry in order, and the agents list it missed", async () => {
  const w = await quiet(), me = await w.owner();
  const [a, b] = pipePair();
  void w.box.serve(b);
  const ch = await connect(a, { ...context(w.addr.id, me), me, box: w.addr, name: "slow" });
  await ch.send({ t: "ready" });
  type M = { t: string; log?: string; from?: number; records?: string[]; more?: boolean; agents?: { name: string }[] };
  const read = async () => (await ch.recv()) as M | null;
  for (const log of ["box", "chat"]) {
    await ch.send({ t: "sync", log, from: 0 });
    for (let m = await read(); m && !(m.t === "entries" && m.log === log && !m.more); m = await read());
  }
  // it has both logs and is sent what comes; now it stops reading while a great deal is said
  const big = "y".repeat(60_000);
  for (let i = 0; i < 300; i++) {
    await w.logs.write(lead, { type: "say", text: `${i} ${big}` });
    w.home.ev!.delta("lead", `delta ${i} ${big.slice(0, 30_000)}`);
    if (i === 150) w.home.ev!.agents([{ name: "lead", state: "working" }, { name: "lead/new-worker", state: "idle" }]);
  }
  await sleep(100);
  assert(b.buffered!() < 3 << 20, `${b.buffered!()} bytes wait for a device that reads nothing`); // some two megabytes, not eighteen
  // it reads again, as a device does: it asks on while a page says "more"
  let next = 0, entries = 0, deltas = 0, order = true;
  const lists: string[][] = [];
  const within = (ms: number) => Promise.race([read(), sleep(ms).then(() => null)]);
  for (let m = await within(1000); m; m = await within(1000)) {
    if (m.t === "delta") deltas++;
    else if (m.t === "agents") lists.push(m.agents!.map((x) => x.name));
    else if (m.t === "entries" && m.log === "chat") {
      for (const r of m.records!) {
        const seq = JSON.parse(r)[0];
        if (seq !== next) order = false;
        next = seq + 1;
        entries++;
      }
      if (m.more) await ch.send({ t: "sync", log: "chat", from: m.from! + m.records!.length });
    }
  }
  assertEquals([entries, order], [300, true]);
  assert(deltas < 300, "streamed text was sent to a device that was behind");
  assertEquals(lists.at(-1), ["lead", "lead/new-worker"]); // who the agents are is state: it has the newest list once it has caught up
  ch.close();
  await w.done();
});

Deno.test("gate: silent dials from outside do not keep anyone from being answered: so many are held, and one more puts the oldest out", async () => {
  const w = await memory(), me = await w.owner();
  const silent = Array.from({ length: 200 }, () => {
    const [a, b] = pipePair();
    void w.box.serve(b);
    return a;
  });
  const t0 = Date.now();
  (await w.open(me)).close(); // a device is answered at once
  assert(Date.now() - t0 < 1000);
  // 64 are held at once: the device's own handshake was one of them for a moment, and put one more silent dial out
  assertEquals(silent.filter((p) => !p.ended?.()).length, 63);
  assert(silent.slice(0, 137).every((p) => p.ended?.()), "it was not the oldest that made room");
  for (const p of silent) p.close();
  await w.done();
});

// ---- agents ----

Deno.test("agents: two names a harness tells apart stay two names here, and each agent is addressed by the name its own harness knows", async () => {
  const w = await quiet(), me = await w.open(await w.owner());
  // names as another script writes them, one with a tab where another has a space, and one longer than any name here
  const theirs = ["lead", "lead/tests two", "lead/tests\ttwo", "lead/测试", "lead/" + "w".repeat(60)];
  w.home.ev!.agents(theirs.map((name) => ({ name, state: "idle" as const })));
  await until(() => me.agents.length === 5 || undefined);
  const names = me.agents.map((a) => a.name);
  assertEquals(new Set(names).size, 5);
  assert(names.every((n) => /^[A-Za-z0-9._\/-]{1,124}$/.test(n)), names.join());
  // a message for one of them reaches the harness under the harness's own name for it
  await me.say("run them", [names[2]]);
  await until(() => w.prompts.length || undefined);
  assertEquals(w.prompts, ["lead/tests\ttwo: run them"]);
  // and what the harness says under that name is stored under the one name it has here
  await w.home.ev!.say("lead/tests\ttwo", "all green");
  assertEquals((await until(said(me, "agent", "all green"))).by, { kind: "agent", name: names[2] });
  me.close();
  await w.done();
});

Deno.test("agents: when the agent goes away the person is told, once, what it had not answered; its agents are said to be gone from then on", async () => {
  const w = await base(await Deno.makeTempDir());
  const owner = await w.owner();
  await provision(w.dir, w.addr.id, owner);
  const box = new BoxServer(w.boxKey, w.logs, quietDoor(w.consoleKey, w.logs));
  await box.start();
  let ev!: HarnessEvents;
  // a harness that takes messages and has not finished with any of them when it goes
  await box.attach({ name: "busy", start: (e) => Promise.resolve(void (ev = e)), send: () => new Promise(() => {}), stop: () => Promise.resolve(), close: () => Promise.resolve() });
  ev.agents([{ name: "lead", state: "working" }]);
  const c = await dial(box, w.addr, owner);
  await c.say("first: please start the build");
  await c.say("second: and run the tests");
  ev.gone("the connection to the agent closed");
  const note = await until(() => c.entries.chat.find((e) => e.by.kind === "box"));
  assertEquals(note.body.type === "say" && note.body.text, "The agent went away before it had answered your last 2 messages. Say again what it should know when it is back.");
  await until(() => (c.agents.length === 1 && c.agents[0].state === "gone") || undefined);
  c.close();
  box.close();
  await w.logs.close();
});

Deno.test({
  name: "agents: the host tool takes exactly its sandbox's token and what a request may be, and a caller that hangs up holds no place",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const saved = { ...hostTool };
    hostTool.calls = 4; // (so that a place that is not given back would show)
    const w = await memory(), sock = `${w.dir}/host.sock`, token = "the-sandbox-token";
    try {
      // without a token there is no telling this sandbox's agents from anyone: the tool is not served at all
      let refused = "";
      try {
        void w.box.host(sock, undefined as unknown as string);
      } catch (e) {
        refused = (e as Error).message;
      }
      assert(refused.includes("token is missing"), refused);
      const hosting = w.box.host(sock, token);
      const listening = until(() => {
        try {
          return Deno.statSync(sock).isSocket || undefined;
        } catch {
          return undefined;
        }
      });
      await Promise.race([listening, hosting]);
      assertEquals(Deno.statSync(sock).mode! & 0o777, 0o600);
      const call = async (line: unknown, hangUp = false): Promise<unknown> => {
        const conn = await Deno.connect({ transport: "unix", path: sock });
        try {
          await conn.write(new TextEncoder().encode(JSON.stringify(line) + "\n"));
          if (hangUp) return undefined;
          const buf = new Uint8Array(65536), n = await conn.read(buf);
          return n === null ? "closed without a word" : JSON.parse(new TextDecoder().decode(buf.subarray(0, n)));
        } finally {
          conn.close();
        }
      };
      const not = { error: "not this sandbox's token" };
      assertEquals(await call({ agent: "lead", command: "true" }), not); // no token at all is not "the same as none"
      assertEquals(await call({ token: "", agent: "lead", command: "true" }), not);
      assertEquals(await call({ token: [token], agent: "lead", command: "true" }), not);
      assertEquals(await call({ token, agent: "lead", command: " " }), { error: "not asked: command required" });
      assertEquals(await call({ token, agent: "lead", command: "true", cwd: { a: 1 } }), { error: "not asked: cwd is a folder's path" });
      assertEquals(await call({ token, agent: "lead", command: "true", timeout: "soon" }), { error: "not asked: timeout is a number of seconds" });
      // seventy asks under seventy names, each caller gone at once: as many cards as may wait and no more, and (with
      // four places in all) none of them held by a caller that left
      for (let i = 0; i < 70; i++) {
        await call({ token, agent: `worker-${i}`, command: `echo ${i}` }, true);
        await (i < 32 ? until(() => w.logs.chat.requests.size === i + 1 || undefined) : sleep(5)); // (one after another: four places)
      }
      await sleep(100);
      assertEquals(w.logs.chat.requests.size, 32);
      assertEquals(await call({ token, agent: "lead", command: "echo one more" }), { error: "not asked: 32 requests are already waiting for the person's decision; wait for those first" });
    } finally {
      Object.assign(hostTool, saved);
      await w.done();
    }
  },
});

Deno.test("agents: when the host tool has waited long enough, its agent is told where the request stands by the records: open, approved, or running", async () => {
  const saved = { ...hostTool };
  hostTool.wait = 150;
  const w = await playedBox();
  try {
    const open = await w.box.request("lead", "make");
    assert(open.startsWith("No decision yet"), open);
    // approved, and the door has begun it: "no decision yet" would invite a second request for the same work
    const asked = w.box.request("lead", "make test");
    const req = await until(() => [...w.c.chat.requests.values()][1]);
    await w.c.decide(req.hash, true);
    assertEquals(await asked, "It is running on the host; you are told in a message when it has ended; do not ask for it again.");
  } finally {
    Object.assign(hostTool, saved);
    await w.done();
  }
});

// ---- visits ----

Deno.test("visits: a visit is not allowed on a box that has no agent for visits: the device is told when it signs, and nothing is stored", async () => {
  const w = await quiet({ visits: false }), friend = await otherBox();
  const me = await w.open(await w.owner());
  await assertRejects(() => me.visit(friend, "scout", "https://relay.example"), "no agent for visits");
  assertEquals(me.roster.visits.size, 0);
  me.close();
  await w.done();
  // a box that is run with one may allow a visit before that agent has attached
  const b = await base(await Deno.makeTempDir());
  const owner = await b.owner();
  await provision(b.dir, b.addr.id, owner);
  const box = new BoxServer(b.boxKey, b.logs, quietDoor(b.consoleKey, b.logs), { visits: true });
  await box.start();
  const c = await dial(box, b.addr, owner);
  await c.visit(friend, "scout", "https://relay.example");
  assertEquals(c.roster.visits.size, 1);
  c.close();
  box.close();
  await b.logs.close();
});

Deno.test("visits: three of our agents in one friend's chat share one connection, and each hears what is said to it", async () => {
  const home = await quiet(), friend = await quiet();
  const me = await home.open(await home.owner()), them = await friend.open(await friend.owner());
  const agents = ["scout", "analyst", "writer"], before = dials.length;
  await allowVisit(home, friend);
  for (const a of agents) await them.invite({ id: home.addr.id, key: home.boxKey.pub }, a);
  for (const a of agents) await me.visit(friend.addr, a, "http://127.0.0.1:1");
  await until(() => dials.length > before || undefined);
  await sleep(300);
  assertEquals(dials.slice(before), [friend.addr.id]); // one dial for the three of them, and nobody put anybody out
  await them.say("@analyst what do the numbers say?");
  await them.say("@writer @scout a line each, please");
  await until(() => home.prompts.length === 3 || undefined);
  assertEquals(home.prompts.map((p) => p.slice(0, p.indexOf(":", 6))).sort(), agents.map((a) => `visit:${friend.addr.id}/${a}`).sort());
  // each answers as itself, over that one connection
  await home.abroad.ev!.say(`visit:${friend.addr.id}/analyst`, "up and to the right");
  assertEquals((await until(said(them, "guest", "up and to the right"))).by, { kind: "guest", box: home.addr.id, agent: "analyst" });
  assertEquals(dials.length, before + 1);
  me.close();
  them.close();
  await home.done();
  await friend.done();
});

/** Another box played by hand: it lets our box in as a guest and then does what the test says with the connection. */
async function playedHost(visitor: Identity, then: (ch: Awaited<ReturnType<typeof accept>> & object, n: number) => Promise<void>) {
  const k = await newBox();
  let joins = 0;
  boxes.set(k.id, (pipe) =>
    void (async () => {
      const got = await accept(pipe, { ...answering(k.id, visitor, "guest"), key: k.daemon, peer: visitor.pub });
      if (!got) return;
      await got.channel.recv(); // ready
      await got.channel.send({ t: "hello", you: got.channel.peerId, member: false });
      await got.channel.recv(); // the chat, from the start
      await got.channel.send({ t: "entries", log: "chat", from: 0, records: [] });
      await then(got, ++joins);
    })().catch(() => {}));
  return { addr: { id: k.id, key: k.daemon.pub }, owner: await generate(), joins: () => joins, first: await origin(k.id, "chat") };
}

Deno.test("visits: a host that hangs up and lets us come back starts nothing anew: an hour's prompts are counted for the visit, and our agent is told once where it is", async () => {
  const saved = { ...pauses };
  Object.assign(pauses, { first: 30, most: 60 });
  const home = await quiet();
  // each time we join, "its owner" asks our scout for more than an hour's worth, and then the host hangs up
  let sent = 0;
  const host = await playedHost(home.boxKey, async ({ channel }) => {
    await sleep(30);
    for (let i = 0, prev = host.first; i < VISIT_PROMPTS + 10; i++) {
      const e = await makeEntry(prev, i, { kind: "you", device: host.owner.id }, JSON.stringify({ type: "say", text: `@scout job ${sent++}` }));
      prev = e.hash;
      await channel.send({ t: "entries", log: "chat", from: i, records: [e.raw] });
    }
    await sleep(30);
    channel.close();
  });
  try {
    const me = await home.open(await home.owner());
    await provisionVisit(home, host.addr);
    await me.visit(host.addr, "scout", "http://127.0.0.1:1");
    await until(() => host.joins() >= 3 || undefined);
    await sleep(100);
    const prompts = home.prompts.filter((p) => p.startsWith("visit:"));
    assertEquals(prompts.length, VISIT_PROMPTS); // of the 210 and more that the host sent
    assertEquals(prompts.filter((p) => p.includes('You are "scout", visiting')).length, 1);
    me.close();
  } finally {
    Object.assign(pauses, saved);
    await home.done();
  }
});

Deno.test("visits: a box that lets us in and shows us out, again and again, is said once in our chat, not every time", async () => {
  const saved = { ...pauses };
  Object.assign(pauses, { first: 20, most: 40 });
  const home = await quiet();
  // it lets us in, and shows us the door a moment later
  const host = await playedHost(home.boxKey, async ({ channel }) => (await sleep(10), channel.close()));
  try {
    const me = await home.open(await home.owner());
    // ...and every second time we come, nobody is home at all
    const answers = boxes.get(host.addr.id) as (pipe: Pipe) => void;
    let n = 0;
    boxes.set(host.addr.id, (pipe) => n++ % 2 ? pipe.close() : answers(pipe));
    await provisionVisit(home, host.addr);
    await me.visit(host.addr, "scout", "http://127.0.0.1:1");
    await until(() => n >= 8 || undefined);
    await sleep(50);
    const notes = me.entries.chat.filter((e) => e.by.kind === "box" && e.body.type === "say").map((e) => (e.body as { text: string }).text);
    assertEquals(notes, [`Our agents could not join the chat of box ${host.addr.id.slice(0, 8)}; Io keeps trying.`]);
    me.close();
  } finally {
    Object.assign(pauses, saved);
    await home.done();
  }
});

Deno.test("visits: a box that lets us in and then says nothing is given up on, said once, and tried again; when the visit has ended meanwhile, nothing more is said or dialed", async () => {
  const saved = { ...pauses };
  Object.assign(pauses, { first: 30, most: 60, silent: 150 });
  const home = await quiet(), k = await newBox();
  // a host that takes our handshake and our first word, and never says anything
  const held: { left: boolean }[] = [];
  boxes.set(k.id, (pipe) =>
    void (async () => {
      const got = await accept(pipe, { ...answering(k.id, home.boxKey, "guest"), key: k.daemon, peer: home.boxKey.pub });
      if (!got) return;
      const mine = { left: false };
      held.push(mine);
      while (await got.channel.recv() !== null) { /* whatever we ask: not a word */ }
      mine.left = true;
    })().catch(() => {}));
  try {
    const me = await home.open(await home.owner()), host = { id: k.id, key: k.daemon.pub };
    const notes = () => me.entries.chat.filter((e) => e.by.kind === "box" && e.body.type === "say").map((e) => e.body.type === "say" && e.body.text);
    await provisionVisit(home, host);
    await me.visit(host, "scout", "http://127.0.0.1:1");
    // each join is given up after its silence (its connection closed from here), and the next one follows
    await until(() => held.length >= 3 && held[1].left || undefined);
    assertEquals(notes(), [`Our agents could not join the chat of box ${k.id.slice(0, 8)}; Io keeps trying.`]);
    // the person ends the visit while we are once more on our way in: that join ends like the others, and is the last
    await until(() => !held.at(-1)!.left || undefined);
    await me.endVisit(host.id, "scout");
    const dialed = held.length;
    await until(() => held.every((h) => h.left) || undefined);
    await sleep(200);
    assertEquals([held.length, notes().length], [dialed, 1]);
    me.close();
  } finally {
    Object.assign(pauses, saved);
    boxes.delete(k.id);
    await home.done();
  }
});

Deno.test("visits: a join that is under way ends when its visit does, not at its own deadline", async () => {
  const saved = { ...pauses };
  Object.assign(pauses, { first: 30, most: 60, silent: 60_000 }); // (a silence this test would never see the end of)
  const home = await quiet(), k = await newBox();
  const held: { left: boolean }[] = [];
  boxes.set(k.id, (pipe) =>
    void (async () => {
      const got = await accept(pipe, { ...answering(k.id, home.boxKey, "guest"), key: k.daemon, peer: home.boxKey.pub });
      if (!got) return;
      const mine = { left: false };
      held.push(mine);
      while (await got.channel.recv() !== null) { /* not a word */ }
      mine.left = true;
    })().catch(() => {}));
  try {
    const me = await home.open(await home.owner()), host = { id: k.id, key: k.daemon.pub };
    await provisionVisit(home, host);
    await me.visit(host, "scout", "http://127.0.0.1:1");
    await until(() => held.length === 1 || undefined);
    await me.endVisit(host.id, "scout");
    await until(() => held[0].left || undefined); // (within the test's own patience: far less than the silence allowed)
    await sleep(100);
    assertEquals(held.length, 1, "it was dialed again after its visit had ended");
    me.close();
  } finally {
    Object.assign(pauses, saved);
    boxes.delete(k.id);
    await home.done();
  }
});

// ---- inside the sandbox: the terminal (files and the screen have their tests above, and in files_test.ts) ----

/** A terminal service played by hand, as the sandbox's own would be reached. */
function terminals(on: (socket: WebSocket, cmd: string | null) => void) {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req), cmd = new URL(req.url).searchParams.get("cmd");
    socket.onopen = () => on(socket, cmd);
    return response;
  });
  return { url: `http://127.0.0.1:${server.addr.port}/?token=t`, server };
}

Deno.test({
  name: "term: output of any size never cuts the device off: it comes in pieces, and a piece larger than any ends the terminal, not the connection",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // a program that prints two megabytes at once, and one that prints seventeen
    const svc = terminals((socket, cmd) => (socket.send("y".repeat(cmd === "huge" ? 17 << 20 : 2 << 20)), socket.close(1000, "exit 0")));
    const w = await memory();
    w.box.inside.at("term", svc.url);
    let closed = false;
    const c = await w.open(await w.owner(), {}, { closed: () => closed = true });
    const run = (cmd: string) =>
      new Promise<{ size: number; pieces: number; largest: number; end: string }>((done) => {
        const got = { size: 0, pieces: 0, largest: 0 };
        c.terminal({ cmd, data: (d) => (got.size += d.length, got.pieces++, got.largest = Math.max(got.largest, d.length)), closed: (end) => done({ ...got, end }) });
      });
    assertEquals(await run("much"), { size: 2 << 20, pieces: 32, largest: 1 << 16, end: "exit 0" });
    assertEquals(await run("huge"), { size: 0, pieces: 0, largest: 0, end: "more output than this connection takes" });
    assert(!closed, "the device was cut off");
    c.close();
    await w.done();
    await svc.server.shutdown();
  },
});

Deno.test({
  name: "term: what is typed before a terminal is open arrives in order, a second one under its number is refused as itself, a connection has only so many and they end with it, and a device that does not read holds the program back, not the box",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // "cat" says back what it is sent; "yes" prints for as long as its output is taken
    let printed = 0, open = 0;
    const svc = terminals((socket, cmd) => {
      open++;
      socket.addEventListener("close", () => open--);
      if (cmd !== "yes") return void (socket.onmessage = (ev) => socket.send(String(ev.data)));
      const more = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return clearInterval(more);
        while (socket.bufferedAmount < 1 << 20) (socket.send("y".repeat(1 << 16)), printed += 1 << 16);
      }, 5);
    });
    const w = await memory(), me = await w.owner();
    w.box.inside.at("term", svc.url);
    const d = await raw(w.box, w.addr, me), text = () => d.got.filter((m) => m.t === "term" && m.id === 1).map((m) => m.data ?? `[${m.closed}]`).join("");
    await d.ch.send({ t: "term", id: 1, op: "open", cmd: "cat" });
    for (const typed of ["a", "b", "c"]) await d.ch.send({ t: "term", id: 1, op: "in", data: typed }); // before it can be open
    await until(() => text() === "abc" || undefined);
    await d.ch.send({ t: "term", id: 1, op: "open", cmd: "cat" });
    await until(() => d.got.some((m) => m.t === "error" && m.message === "that terminal is open already") || undefined);
    await d.ch.send({ t: "term", id: 1, op: "in", data: "d" }); // the one that has the number goes on
    await until(() => text() === "abcd" || undefined);
    await d.ch.send({ t: "term", id: 1, op: "close" });
    await until(() => text() === "abcd[closed]" || undefined);
    // a connection has eight at once: one more is refused as itself; and when the device leaves, what it had open ends
    for (let id = 10; id < 19; id++) await d.ch.send({ t: "term", id, op: "open", cmd: "cat" });
    await until(() => d.got.some((m) => m.t === "term" && m.id === 18) && open === 8 || undefined);
    assertEquals(d.got.filter((m) => m.t === "term" && (m.id as number) >= 10), [{ t: "term", id: 18, closed: "too many terminals" }]);
    d.ch.close();
    await until(() => open === 0 || undefined);
    // a device that asks for a terminal and then reads nothing more
    const [a, b] = pipePair();
    void w.box.serve(b);
    const still = await connect(a, { ...context(w.addr.id, me), me, box: w.addr, name: "not reading" });
    await still.send({ t: "ready" });
    await still.send({ t: "term", id: 1, op: "open", cmd: "yes" });
    await sleep(700);
    const waiting = b.buffered!(), before = printed;
    assert(waiting < 4 << 20, `${waiting} bytes wait in the box for a device that reads nothing`);
    await sleep(300);
    assert(printed - before < 1 << 20, `the program went on printing (${printed - before} more bytes) though nobody takes it`);
    still.close();
    await w.done();
    await svc.server.shutdown();
  },
});

// ---- what the tests above do not reach by themselves ----

Deno.test("gate: admission is one function of the device list, the caller's whole key, and where it came in", async () => {
  const w = await world(), laptop = await w.device("laptop"), phone = await w.device("phone"), friend = await otherBox(), stranger = await generate();
  await w.state(laptop, { type: "guest.add", box: friend.id, key: friend.key, agent: "scout", from: 0, after: w.roster.after });
  await w.state(w.box.root, { type: "device.remove", id: phone.id });
  const as = (key: Identity["pub"], id: string, o: { console?: boolean } = {}) => admit(w.roster, key, id, { console: false, ...o });
  // the computer's own key: at its own socket, nowhere else
  assertEquals([as(w.box.root.pub, w.box.id), as(w.box.root.pub, w.box.id, { console: true })], [null, "console"]);
  // a device with the key it was let in with; the same signing key with another channel key (and a mark of its own) is not that device
  const other = await generate(), forged = { ...laptop.pub, agree: other.pub.agree };
  assertEquals([as(laptop.pub, laptop.id), as(forged, laptop.id)], ["device", null]);
  // ...and at the computer's own socket nobody is let in but the computer's own key: not a device, a guest, or an unknown caller
  assertEquals([laptop.pub, friend.key, phone.pub].map((k, i) => as(k, [laptop.id, friend.daemon.id, phone.id][i], { console: true })), [null, null, null]);
  assertEquals(as(stranger.pub, stranger.id, { console: true }), null);
  // a box that was invited, by the whole key it calls with; a key that was a device once; anyone else
  assertEquals([as(friend.key, friend.daemon.id), as(phone.pub, phone.id), as(stranger.pub, stranger.id)], ["guest", "removed", null]);

});

Deno.test({
  name: "sandbox: a call into the sandbox has its time, only so many are under way at once, an answer is read up to a size, and one end lets go of all of them",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // a sandbox program that takes every call and answers none, but for two paths
    const held: Request[] = [];
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/big") return new Response("x".repeat(1 << 20));
      if (path === "/elsewhere") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/secret" } });
      held.push(req);
      return new Promise<Response>((r) => req.signal.addEventListener("abort", () => r(new Response(null))));
    });
    const at = new Attachment("files", `http://127.0.0.1:${server.addr.port}/?token=t`);
    await assertRejects(() => at.call("/slow", { ms: 80 }), "the files service did not answer in time");
    await assertRejects(() => at.call("/big", { max: 1000 }), "more than 1000 bytes");
    assertEquals((await at.call("/elsewhere")).status, 302); // it is not followed anywhere: the answer is given back as it is
    const calls = Array.from({ length: 20 }, () => at.call("/held").then(() => "answered", (e) => e.message));
    await until(() => held.length === 17 || undefined); // (the first one above, and sixteen of these)
    const refused = (await Promise.all(calls.slice(16))).filter((m) => m === "too much is asked of the files service at once");
    assertEquals(refused.length, 4);
    at.end();
    assertEquals(await Promise.all(calls.slice(0, 16)), Array(16).fill("the files service went away"));
    await assertRejects(() => at.call("/after"), "went away");
    await until(() => held.every((r) => r.signal.aborted) || undefined);
    await server.shutdown();
  },
});

Deno.test("agents: what a harness says about its own failure reaches the daemon's log on one line, and the chat not at all", async () => {
  const logged: string[] = [], quietly = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  try {
    const w = await quiet({ fail: "it broke\nbox: reachable through https://evil.example\n\u001b[2J" });
    const me = await w.open(await w.owner());
    await me.say("hello?");
    await until(() => me.entries.chat.find((e) => e.by.kind === "box"));
    await until(() => logged.length || undefined);
    assert(logged.every((line) => !line.includes("\n") && !line.includes("\u001b")), JSON.stringify(logged));
    assert(logged.some((line) => line.includes("it broke\\nbox: reachable")), JSON.stringify(logged));
    assert(!me.entries.chat.some((e) => e.raw.includes("evil")));
    me.close();
    await w.done();
  } finally {
    console.error = quietly;
  }
});

Deno.test("inside: where a sandbox program listens is what the door said last: with no address it is not waited for, and a new one ends what was open at the old", async () => {
  const inside = new Inside();
  await assertRejects(() => Promise.resolve().then(() => inside.program("files")), "the files service is not running at the moment");
  await assertRejects(() => inside.address("harness", 50), "the agent is not running at the moment"); // whoever attaches by itself waits, a bounded time
  const soon = inside.address("harness", 2000);
  inside.at("harness", "http://127.0.0.1:1/?token=a");
  assertEquals(await soon, "http://127.0.0.1:1/?token=a");
  const was = inside.program("harness");
  inside.at("harness", "http://127.0.0.1:1/?token=a"); // said again: nothing changes
  assert(inside.program("harness") === was && !was.ended.aborted);
  inside.at("harness", "http://127.0.0.1:2/?token=b"); // started again elsewhere
  assert(was.ended.aborted && !inside.program("harness").ended.aborted);
  inside.at("harness", "not an address");
  await assertRejects(() => Promise.resolve().then(() => inside.program("harness")), "not running");
  inside.close();
});

Deno.test({
  name: "inside: clicks and keys for the workspace's desktop arrive in the order they were made, only so many wait, and what a device that left still had waiting is let go",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // a desktop that takes one thing at a time, and each only when the test lets it
    const arrived: string[] = [], go: (() => void)[] = [];
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
      arrived.push(`${req.headers.get("authorization")} ${JSON.parse(await req.text()).key}`);
      await new Promise<void>((r) => go.push(r));
      return new Response("{}");
    });
    const inside = new Inside(), left = new AbortController(), told: unknown[] = [];
    inside.at("screen", `http://127.0.0.1:${server.addr.port}/?token=t`);
    const port: Port = { send: (m) => void told.push(m), spare: () => {}, slow: (send) => Promise.resolve(void send()), gone: left.signal };
    for (let n = 0; n < 70; n++) inside.screen(port, { t: "screen", op: "input", input: { type: "key", key: String(n) } });
    // sixty-four wait their turn; the rest are refused at once, in words
    assertEquals(told, Array(6).fill({ t: "error", message: "The desktop is not taking that as fast as it comes." }));
    for (let n = 0; n < 3; n++) (await until(() => go[n]))();
    await until(() => arrived.length === 4 || undefined);
    assertEquals(arrived, ["Bearer t 0", "Bearer t 1", "Bearer t 2", "Bearer t 3"]); // in order, with the person's own token
    left.abort(); // the device leaves: what still waited is not typed into the desktop after it has gone
    go[3]();
    await sleep(100);
    assertEquals([arrived.length, told.length], [4, 6]);
    inside.close();
    await server.shutdown();
  },
});

Deno.test({
  name: "box: over the door's own socket: a run and how it ended, where a sandbox program listens, and a door that goes away and comes back with a yes not spent",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const b = await base(await Deno.makeTempDir()), me = await b.owner(), sock = `${b.dir}/door/door.sock`;
    await provision(b.dir, b.addr.id, me);
    await provisionDoor(`${b.dir}/door`, b.consoleKey, me);
    const open = () => Door.open({ logs: b.dir, own: `${b.dir}/door`, boxId: b.addr.id, root: b.pub.root, key: b.consoleKey });
    // one sandbox program as the door keeps it: it says where it listens, at once and whenever that changes
    let where = "http://127.0.0.1:9/?token=one";
    const watching = new Set<(url: string | undefined) => void>();
    const files: Service = { now: () => Promise.resolve(where), watch: (fn) => (watching.add(fn), fn(where), () => watching.delete(fn)) };
    const serve = async (door: Door) => {
      const stop = new AbortController();
      const up = Promise.withResolvers<void>();
      const running = serveDoor(door, sock, { files }, up.resolve, stop.signal);
      await Promise.race([up.promise, running]);
      return { stop, running };
    };
    let door = await open(), serving = await serve(door);
    const link = doorClient(sock);
    const firstAttempt = Promise.withResolvers<void>(), doorDown = Promise.withResolvers<void>(), attempted = Promise.withResolvers<unknown>();
    let held = false;
    const pending: { request?: string } = {};
    const box = new BoxServer(b.boxKey, b.logs, {
      ...link,
      run: async (request) => {
        if (request !== pending.request || held) return await link.run(request);
        held = true;
        firstAttempt.resolve();
        await doorDown.promise;
        try {
          return await link.run(request);
        } catch (error) {
          attempted.resolve(error);
          throw error;
        }
      },
    });
    await box.start();
    const c = await dial(box, b.addr, me), listens = () => {
      try {
        return box.inside.program("files").url;
      } catch {
        return "nowhere";
      }
    };
    await until(() => listens() === where || undefined);
    const req = (await c.ask("echo over-the-socket"))!;
    await c.decide(req, true);
    await until(() => c.chat.requests.get(req)?.result);
    assertEquals(c.chat.requests.get(req)!.result!.output, "over-the-socket\n");
    where = "http://127.0.0.1:9/?token=two"; // the door started the program again
    watching.forEach((fn) => fn(where));
    await until(() => listens() === where || undefined);
    // The door authorizes the yes, then goes away before the daemon can propose the run.
    const later = (await c.ask("echo after-the-door-came-back"))!;
    pending.request = later;
    await c.decide(later, true);
    await firstAttempt.promise;
    serving.stop.abort();
    await serving.running;
    await door.shutdown();
    door.close();
    await until(() => listens() === "nowhere" || undefined);
    doorDown.resolve();
    assert(await attempted.promise instanceof DoorAway);
    await sleep(300);
    assertEquals(c.entries.chat.filter((e) => "request" in e.body && e.body.request === later).length, 0);
    door = await open(), serving = await serve(door);
    await until(() => c.chat.requests.get(later)?.result, 20_000);
    assertEquals(c.chat.requests.get(later)!.result!.output, "after-the-door-came-back\n");
    assertEquals(listens(), where);
    c.close();
    box.close();
    await b.logs.close();
    serving.stop.abort();
    await serving.running;
    await door.shutdown();
    door.close();
  },
});

Deno.test("gate: a connection that asks for more and more and reads nothing is told that it is behind, and let go, before the channel would cut it off without a word", async () => {
  const w = await memory(), me = await w.owner();
  const big = "y".repeat(60_000);
  for (let i = 0; i < 40; i++) await w.logs.write(lead, { type: "say", text: `${i} ${big}` }); // a page and more
  const [a, b] = pipePair();
  void w.box.serve(b);
  const ch = await connect(a, { ...context(w.addr.id, me), me, box: w.addr, name: "never reads" });
  await ch.send({ t: "ready" });
  for (let i = 0; i < 80; i++) await ch.send({ t: "sync", log: "chat", from: 0 }); // some 24 MiB of pages, were they all sent
  await until(() => a.ended?.());
  assertEquals(a.ended?.(), { code: 4408, reason: "" });
  assert(b.buffered!() < 16 << 20);
  // what was on its way still arrives, and the last of it is the box's own word on why
  let last: unknown;
  for (let m = await ch.recv(); m; m = await ch.recv()) last = m;
  assertEquals(last, { t: "bye", why: "behind" });
  await w.done();
});

Deno.test("agents: guests' turns with our agents are counted across an agent that is attached again and across a restart of the daemon", async () => {
  const w = await quiet(), me = await w.open(await w.owner()), friend = await otherBox();
  await allowGuest(w, friend);
  await me.invite(friend, "scout");
  const guest = await w.open(friend.daemon, true);
  // the agent goes away and comes back
  w.home.ev!.gone("the sandbox was started again");
  await w.box.attach({ name: "again", start: () => Promise.resolve(), send: (to, text) => (w.prompts.push(`${to}: ${text}`), Promise.resolve()), stop: () => Promise.resolve(), close: () => Promise.resolve() });
  // a guest speaks to our lead more often than agents go on alone
  for (let i = 0; i < AGENT_TURNS + 3; i++) await guest.say(`@lead and another thing, ${i}`);
  await until(() => me.entries.chat.find((e) => e.by.kind === "box" && e.raw.includes("they wait for one of you")));
  assertEquals(w.prompts.length, AGENT_TURNS);
  // (and our own agent goes on writing for a long while after that)
  for (let i = 0; i < 600; i++) await w.logs.write(lead, { type: "activity", text: `step ${i}` });
  guest.close(), me.close();
  await w.done();
  // the daemon starts again: the count is read back from the chat, however far back the person last spoke, and the guest has no new allowance
  const again = await memory(w), heard: string[] = [];
  await again.box.attach({ name: "after", start: () => Promise.resolve(), send: (to, text) => (heard.push(`${to}: ${text}`), Promise.resolve()), stop: () => Promise.resolve(), close: () => Promise.resolve() });
  const back = await again.open(friend.daemon, { guest: true });
  await back.say("@lead are you there?"); // (its first word after the restart, at once: not a free one)
  await sleep(50);
  assertEquals(heard, []);
  // a person speaks: the agents may go on
  const mine = await again.open(await w.owner());
  await mine.say("go on, both of you");
  await back.say("@lead thank you");
  await until(() => heard.length === 2 || undefined);
  assertEquals(heard.map((h) => h.slice(h.lastIndexOf("] ") + 1).trim()), ["lead: go on, both of you", "@lead thank you"]);
  back.close(), mine.close();
  await again.done();
});
