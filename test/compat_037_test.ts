// Bidirectional wire compatibility with released v0.3.7 (commit 39973fd), rules-6 gating,
// Files list pagination, and end-to-end root-signed `--forget-history` across Box, Door, RootDoor, and Client.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { b64, random, unb64, utf8 } from "../src/core/bytes.ts";
import { accept, connect, pipePair } from "../src/core/channel.ts";
import { BoxError, Client, HistoryError, Read } from "../src/core/client.ts";
import { signGrant } from "../src/core/door_auth.ts";
import { generate, sign } from "../src/core/keys.ts";
import { Chat, FIRST_RULES, makeEntry, origin, parseEntry, Roster, RULES, signCheckpoint, signRunning, spell, statement } from "../src/core/log.ts";
import { SIZE } from "../src/core/suite.ts";
import { encodeSignedGrant, grantArgs } from "../src/core/wire.ts";
import { BoxServer } from "../src/box/box.ts";
import { Gate, type Asks } from "../src/box/gate.ts";
import { Logs } from "../src/box/logs.ts";
import { Pairing } from "../src/box/pairing.ts";
import { within } from "../src/box/wait.ts";
import { clock, Door, permitBytes } from "../src/exec/door.ts";
import { doorClient } from "../src/door/socket.ts";
import { forgetHistoryText, JournalKeyring } from "../src/exec/journal_keyring.ts";
import { DoorAway } from "../src/exec/link.ts";
import { RootDoor } from "../src/exec/root_door.ts";
import { mergeHeads } from "../app/src/model.ts";
import { doorKey, provision, quietDoor } from "./boxworld.ts";
import { provisionDoor } from "./doorworld.ts";
import { answering, computer, context, genesisOf, lead, newBox, TIME, you } from "./world.ts";

// Vendored v0.3.7 (commit 39973fd) field allowlists for strict bidirectional wire checks.
const FROM_037: Record<string, string> = {
  hello: "t you member removed",
  bye: "t why",
  entries: "t log from records more prev",
  done: "t id hash",
  error: "t id message size limit",
  checkpoint: "t box chat at nonce sig time locked",
  pong: "t",
  delta: "t agent text",
  agents: "t agents",
  files: "t id result error",
  term: "t id data closed",
  screen: "t n jpeg w h url title down",
  secrets: "t id text sig",
  sealkey: "t id request offer",
  modelkey: "t id request offer",
  letkey: "t id request offer",
  "door.challenge": "t id action challenge bootId expiresMs",
  model: "t id ok models count wants as n refused",
  vaultkey: "t id open epoch wrap offer",
  browse: "t id agent action n x y text key dy url tab",
  browser: "t want end",
  browsers: "t list",
};

const TO_037: Record<string, string> = {
  sync: "t log from",
  say: "t id text to as ref",
  stop: "t id target nonce sig",
  ask: "t id command cwd timeout sudo ref",
  sign: "t id text sig",
  decide: "t id text sig grant",
  "device.add": "t id text sig grant",
  "door.challenge": "t id action",
  files: "t id op path text rev as offset len",
  term: "t id op cmd data",
  screen: "t op input",
  ping: "t",
  attest: "t nonce",
  answer: "t id question picked",
  sealkey: "t id request",
  letkey: "t id request",
  secret: "t id request purpose envelope",
  let: "t id request requestId purpose envelope grant",
  secrets: "t id nonce forget",
  vaultkey: "t id",
  unlock: "t id envelope",
  model: "t id look set sealed grant",
  rules: "t id",
  modelkey: "t id",
  browser: "t can grant no stop",
  browsed: "t id text image error",
  ready: "t",
};

function hasExactFields(v: unknown, allowed: string): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const set = new Set(allowed.split(" "));
  return Object.keys(v).every((k) => set.has(k));
}

function acceptsFrom037(m: unknown): boolean {
  if (!m || typeof m !== "object") return false;
  const x = m as Record<string, unknown>;
  if (typeof x.t !== "string" || !Object.hasOwn(FROM_037, x.t) || !hasExactFields(x, FROM_037[x.t])) return false;
  if (x.t === "agents") {
    if (!Array.isArray(x.agents) || x.agents.length > 64) return false;
    return x.agents.every((a) => hasExactFields(a, "name state note coming"));
  }
  return true;
}

function acceptsTo037(m: unknown): boolean {
  if (!m || typeof m !== "object") return false;
  const x = m as Record<string, unknown>;
  if (typeof x.t !== "string" || !Object.hasOwn(TO_037, x.t) || !hasExactFields(x, TO_037[x.t])) return false;
  if (x.t === "files" && x.op === "list") {
    return x.offset === undefined && x.len === undefined && x.text === undefined && x.rev === undefined;
  }
  return true;
}

async function setupBoxDir() {
  const dir = await Deno.makeTempDir({ prefix: "io-compat-" });
  const keys = await newBox(), member = await generate();
  const logs = await Logs.create(dir, keys.pub);
  const add = await statement(keys.root, keys.id, { type: "device.add", key: member.pub, name: "Laptop", after: logs.roster.after });
  await logs.append("box", computer, add.text, add.sig);
  await provision(dir, keys.id, member);
  return { dir, keys, member, logs };
}

Deno.test("compat 0.3.7: upgraded box sends v0.3.7-valid hello, strips agents & model.sig for legacy clients, and upgrades on caps ack", async () => {
  const { dir, keys, member, logs } = await setupBoxDir();
  const answer = { models: [{ id: "m1" }], count: 1, as: "public", n: 0 };
  const sig = await sign(keys.root, "model-look", utf8.encode(`${keys.id}\n${JSON.stringify({ request: "req", answer })}`));
  const asks: Partial<Asks> = {
    attest: () => Promise.reject(new Error("no door")),
    talking: () => [],
    writing: () => undefined,
    model: () => Promise.resolve({ ...answer, sig }),
    studio: () => Promise.resolve({ error: "unsupported", code: "unsupported" }),
  };
  const gate = new Gate(keys.daemon, logs, new Pairing(dir), asks as Asks);
  await gate.load();
  // Broadcast 70 extended AgentInfo entries (exceeds v0.3.7 cap of 64 and includes extended fields).
  const manyAgents = Array.from({ length: 70 }, (_, i) => ({
    name: i === 0 ? "lead" : `worker-${i}`,
    state: "idle" as const,
    tier: (i === 0 ? 0 : 1) as 0 | 1,
    graphId: "g1",
    seatId: `s-${i}`,
  }));
  gate.agents(manyAgents);

  const [c1, s1] = pipePair();
  const serving1 = gate.serve(s1);
  try {
    // 1. Legacy v0.3.7 client: does NOT send `{ t: "caps", v: 2 }`.
    const ch = await connect(c1, { ...context(keys.id, member), me: member, box: { id: keys.id, key: keys.daemon.pub }, name: "OldApp" });
    await ch.send({ t: "ready" });
    const first = await within(ch.recv(), 2000) as Record<string, unknown>;
    assertEquals(first.t, "hello");
    assert(acceptsFrom037(first), `v0.3.7 client must accept hello: ${JSON.stringify(first)}`);

    const second = await within(ch.recv(), 2000) as Record<string, unknown>;
    assertEquals(second.t, "caps");
    assert(!acceptsFrom037(second), "v0.3.7 client drops unknown caps frame cleanly");

    await ch.send({ t: "sync", log: "box", from: 0 });
    assertEquals((await within(ch.recv(), 2000) as Record<string, unknown>).t, "entries");
    await ch.send({ t: "sync", log: "chat", from: 0 });
    assertEquals((await within(ch.recv(), 2000) as Record<string, unknown>).t, "entries");

    const agentsMsg = await within(ch.recv(), 2000) as { t: string; agents: Record<string, unknown>[] };
    assertEquals(agentsMsg.t, "agents");
    assertEquals(agentsMsg.agents.length, 64, "legacy client receives at most 64 agents");
    assert(acceptsFrom037(agentsMsg), "legacy client receives v0.3.7-exact agent fields");

    // Model look reply MUST omit `sig` for legacy clients.
    const lookTime = await signRunning(keys.root, keys.id, b64(random(SIZE.id)), 10);
    await ch.send({ t: "model", id: 9, look: { url: "https://api.example/v1", time: lookTime, sig } });
    const modelMsg = await within(ch.recv(), 2000) as Record<string, unknown>;
    assertEquals(modelMsg.t, "model");
    assertEquals(modelMsg.sig, undefined, "legacy client must not receive unknown sig field on model reply");
    assert(acceptsFrom037(modelMsg), `v0.3.7 client must accept model reply: ${JSON.stringify(modelMsg)}`);

    // 2. Upgraded client sends `{ t: "caps", v: 2 }` and immediately receives full extended agents + signed model reply!
    await ch.send({ t: "caps", v: 2 });
    const fullAgents = await within(ch.recv(), 2000) as { t: string; agents: { tier?: number }[] };
    assertEquals(fullAgents.t, "agents");
    assertEquals(fullAgents.agents.length, 70);
    assertEquals(fullAgents.agents[0].tier, 0);

    await ch.send({ t: "model", id: 10, look: { url: "https://api.example/v1", time: lookTime, sig } });
    const signedModel = await within(ch.recv(), 2000) as Record<string, unknown>;
    assertEquals(signedModel.t, "model");
    assertEquals(signedModel.sig, sig, "upgraded client receives Door signature on model reply");

    ch.close();
  } finally {
    gate.close();
    await serving1;
    await logs.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("compat 0.3.7: upgraded Client connects to a v0.3.7 box without sending caps/boot/list-offset, and fails closed on unsigned lookModel", async () => {
  const keys = await newBox(), member = await generate();
  const first = await makeEntry(await origin(keys.id, "box"), 0, { kind: "box" }, spell(genesisOf(keys.pub)));
  const add = await statement(keys.root, keys.id, { type: "device.add", key: member.pub, name: "Laptop", after: first.hash });
  const second = await makeEntry(first.hash, 1, computer, add.text, add.sig);
  const chatOrigin = await origin(keys.id, "chat");
  const boot = b64(random(SIZE.id));

  const [a, b] = pipePair();
  const receivedByOldBox: Record<string, unknown>[] = [];
  const oldBoxLoop = (async () => {
    const ctx = answering(keys.id, member);
    const firstFrame = await b.next();
    assert(firstFrame);
    const got = await accept(b, {
      first: firstFrame,
      key: keys.daemon,
      ...ctx,
      peer: member.pub,
    });
    assert(got);
    const ch = got.channel;
    for (let raw = await ch.recv(); raw !== null; raw = await ch.recv()) {
      const m = raw as Record<string, unknown>;
      receivedByOldBox.push(m);
      assert(acceptsTo037(m), `v0.3.7 box rejected frame from upgraded client: ${JSON.stringify(m)}`);
      if (m.t === "ready") {
        // v0.3.7 box sends ONLY hello (NO caps!).
        await ch.send({ t: "hello", you: member.id, member: true });
      } else if (m.t === "sync" && m.log === "box") {
        await ch.send({ t: "entries", log: "box", from: 0, records: [first.raw, second.raw] });
      } else if (m.t === "sync" && m.log === "chat") {
        await ch.send({ t: "entries", log: "chat", from: 0, records: [] });
      } else if (m.t === "attest") {
        const cp = await signCheckpoint(keys.root, keys.id, { box: { seq: 1, hash: second.hash }, chat: { seq: -1, hash: chatOrigin }, at: Date.now(), nonce: String(m.nonce ?? "") }, boot, 100);
        await ch.send({ t: "checkpoint", ...cp });
      } else if (m.t === "stop") {
        assertEquals(m.boot, undefined, "must not send boot field to v0.3.7 box");
        await ch.send({ t: "done", id: m.id });
      } else if (m.t === "files") {
        await ch.send({ t: "files", id: m.id, result: [{ name: "a.txt", dir: false, size: 1 }] });
      } else if (m.t === "model") {
        await ch.send({ t: "model", id: m.id, models: [{ id: "m1" }], count: 1, as: "public", n: 0 });
      }
    }
  })();

  const client = await Client.open(a, {
    ...context(keys.id, member),
    me: member,
    box: { id: keys.id, key: keys.daemon.pub },
    name: "NewApp",
  });
  try {
    assertEquals(client.hasStudio, false);
    assertEquals(client.freshContext, false);
    await client.attest();
    await client.stop("lead");
    const listed = await client.files("list", "/work", undefined, undefined, undefined, 0, 100);
    assertEquals(listed, [{ name: "a.txt", dir: false, size: 1 }]);
    // lookModel against an unsigned v0.3.7 box must fail closed with an upgrade message.
    assert(await assertRejects(() => client.lookModel({ url: "https://api.example/v1" }), "update Io on this computer first") instanceof BoxError);
    assert(!receivedByOldBox.some((m) => m.t === "caps"), "never send caps to a v0.3.7 box");
  } finally {
    client.close();
    await oldBoxLoop;
  }
});

Deno.test("rules 6: history.reset requires rules 6 while existing rules-5 unix:// models remain readable", async () => {
  const keys = await newBox(), dev = await generate();
  const r = await Roster.create(keys.id);
  const g = await makeEntry(r.head, 0, { kind: "box" }, spell(genesisOf(keys.pub)));
  await r.apply(g);
  assertEquals(r.rules, FIRST_RULES);
  assertEquals(FIRST_RULES, 5);
  assertEquals(RULES, 6);

  const add = await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "Laptop", after: r.after });
  await r.apply(await makeEntry(r.head, 1, computer, add.text, add.sig));

  // Under rules 5, historical unix:// model statements & cards remain readable so existing boxes open cleanly,
  // while history.reset strictly requires rules 6.
  const unixModel5 = await statement(dev, keys.id, {
    type: "model",
    n: 1,
    to: "unix://ganymede:/v1",
    name: "deepseek",
    as: "unix",
    at: 5,
    time: TIME,
    after: r.after,
  });
  await r.apply(await makeEntry(r.head, 2, you(dev), unixModel5.text, unixModel5.sig));
  assertEquals(r.models.size, 1);

  const chat5 = await Chat.create(keys.id);
  await chat5.apply(await makeEntry(chat5.head, 0, lead, spell({ type: "model.ask", to: "unix://ganymede:/v1", name: "deepseek", as: "unix" })), r);
  assertEquals(chat5.asks.size, 1);

  const reset5 = await statement(keys.root, keys.id, { type: "history.reset", n: 1, after: r.after, at: 5 });
  await assertRejects(async () => await r.apply(await makeEntry(r.head, 3, computer, reset5.text, reset5.sig)), "rules 6");

  // Upgrade to rules 6 via root.key.
  const r6 = await statement(keys.root, keys.id, { type: "rules", v: 6 });
  await r.apply(await makeEntry(r.head, 3, computer, r6.text, r6.sig));
  assertEquals(r.rules, 6);

  // Under rules 6, non-root still cannot sign history.reset; root can, and historyResetSeq tracks the entry seq.
  const devReset = await statement(dev, keys.id, { type: "history.reset", n: 1, after: r.after, at: 5 });
  await assertRejects(async () => await r.apply(await makeEntry(r.head, 4, you(dev), devReset.text, devReset.sig)), "only the computer itself");

  const rootReset = await statement(keys.root, keys.id, { type: "history.reset", n: 1, after: r.after, at: 5 });
  const resetEntry = await makeEntry(r.head, 4, computer, rootReset.text, rootReset.sig);
  await r.apply(resetEntry);
  assertEquals(r.historyResets, 1);
  assertEquals(r.historyResetSeq, 4);
  assertEquals(r.chatEpoch, resetEntry.hash);
});

Deno.test("forget-history E2E: root-signed history.reset cleanly transitions Box, Door, RootDoor (sudo helper), and paired Clients while blocking unauthorized rollback", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-reset-e2e-" });
  const boxDir = `${dir}/box`, doorDir = `${dir}/door`, rootDir = `${dir}/root-helper`;
  await Deno.mkdir(boxDir, { recursive: true });
  await Deno.mkdir(doorDir, { recursive: true });
  await Deno.mkdir(rootDir, { recursive: true });
  const keys = await newBox(), dev = await generate();
  const chatKey1 = random(SIZE.secret), chatKey2 = random(SIZE.secret);

  try {
    // 1. Setup Box + Door + RootDoor (sudo helper) with encrypted epoch-0 chat.log.
    const logs = await Logs.create(boxDir, keys.pub, { chatKey: chatKey1 });
    const add = await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "Workstation", after: logs.roster.after });
    await logs.append("box", computer, add.text, add.sig);
    await provision(boxDir, keys.id, dev);
    await provisionDoor(doorDir, keys.root, dev);

    const door = await Door.open({ logs: boxDir, own: doorDir, boxId: keys.id, root: keys.pub.root, key: keys.root, chatKey: chatKey1 });
    const box = new BoxServer(keys.daemon, logs, {
      ...quietDoor(keys.root, logs),
      checkpoint: (nonce) => door.checkpoint(nonce),
    });
    await box.start();

    // Paired Client connects in epoch 0, writes a chat message + root script request, and saves Read + Heads!
    const read0 = await Read.none(keys.id);
    const [pC0, pB0] = pipePair();
    const serve0 = box.serve(pB0);
    const client0 = await Client.open(pC0, {
      ...context(keys.id, dev),
      me: dev,
      box: { id: keys.id, key: keys.daemon.pub },
      name: "Workstation",
      doorKeyD: doorKey(dev),
      read: read0,
    });
    await client0.attest();
    await client0.say("epoch-0 secret message");
    const req0 = await logs.write(lead, { type: "request", command: "printf ok0", sudo: true });

    // Approve req0 and execute it via RootDoor so RootDoor pins chat.log in epoch 0!
    const at0 = Date.now(), time0 = await signRunning(keys.root, keys.id, b64(door.bootId), clock.up());
    const dec0 = await statement(dev, keys.id, { type: "decide", request: req0.hash, run: true, at: at0, time: time0 });
    const ch0 = await door.authority!.issue(logs.roster, dev.id, "decide.allow");
    const g0 = await signGrant(dev.party, doorKey(dev), {
      action: "decide.allow",
      boxFp: keys.root.party.fp,
      argsDigest: await grantArgs("decide.allow", utf8.encode(dec0.text)),
      rosterHead: unb64(logs.roster.after),
      challenge: unb64(ch0.challenge),
      bootId: door.bootId,
      expiresMs: ch0.expiresMs,
    });
    await door.authority!.authorize(logs.roster, dev.id, dec0.text, dec0.sig, encodeSignedGrant(g0));
    const decEntry0 = await logs.append("box", you(dev), dec0.text, dec0.sig);
    await door.checkpoint("ep0");

    const hostBoot = b64(unb64(b64(door.bootId), 32).subarray(0, 16));
    const permit0Body = { request: req0.hash, decision: decEntry0.hash, boot: hostBoot, until: clock.up() + 60_000 };
    const permit0 = { ...permit0Body, sig: await sign(keys.root, "helper permit", permitBytes(keys.id, permit0Body)) };
    const ep0Chat = Array.from({ length: logs.length("chat") }, (_, i) => logs.record("chat", i)!);
    const rd0 = await RootDoor.open({
      logs: boxDir,
      own: rootDir,
      boxId: keys.id,
      root: keys.pub.root,
      trusted: [dev.pub],
      permit: permit0,
      chatRecords: ep0Chat,
    });
    const res0 = await rd0.execute(req0.hash);
    assertEquals([res0.outcome, res0.output], ["ran", "ok0"]);
    rd0.close();

    // Save paired browser state before reset.
    const savedRead = read0.copy();
    const savedHeads = client0.heads();
    const oldChatRow0 = logs.record("chat", 0)!;
    client0.close();
    await serve0;

    // 2. Root-signed history.reset (what `io unlock --forget-history` appends to box.log).
    const r6 = await statement(keys.root, keys.id, { type: "rules", v: 6 });
    await logs.append("box", computer, r6.text, r6.sig);
    const resetStmt = await statement(keys.root, keys.id, {
      type: "history.reset",
      n: 1,
      after: logs.roster.after,
      at: Date.now(),
    });
    const resetEntry = await logs.append("box", computer, resetStmt.text, resetStmt.sig);

    // Box atomically archived old chat.log and locked chat for the new epoch (Door never touched $M/box!).
    assertEquals(logs.chatLocked, true);
    assertEquals(logs.roster.historyResets, 1);
    assertEquals(logs.roster.chatEpoch, resetEntry.hash);
    const boxFiles = Array.from(Deno.readDirSync(boxDir), (e) => e.name);
    assert(boxFiles.some((n) => n.startsWith("chat.log.forgotten-1-")), "old chat.log archived by Box");
    assertEquals((await Deno.readTextFile(`${boxDir}/chat.epoch`)).trim(), resetEntry.hash);

    // Replay protection: an epoch-0 chat record is rejected under the new epoch-1 chat origin!
    const freshChatFold = await Chat.create(keys.id, resetEntry.hash);
    await assertRejects(() => freshChatFold.apply(JSON.parse(oldChatRow0), logs.roster));

    // Unlock fresh epoch-1 chat.log with a new encryption key and notify Door.
    await logs.unlockChat(chatKey2, { migrateV5: true });
    door.setChatKey(chatKey2);
    await door.review();
    await logs.write(lead, { type: "say", text: "welcome to epoch 1" });

    // 3. Paired Client reconnects with pre-reset `savedRead` and `savedHeads`: NO HistoryError!
    const [pC1, pB1] = pipePair();
    const serve1 = box.serve(pB1);
    const client1 = await Client.open(pC1, {
      ...context(keys.id, dev),
      me: dev,
      box: { id: keys.id, key: keys.daemon.pub },
      name: "Workstation",
      doorKeyD: doorKey(dev),
      read: savedRead,
      seen: savedHeads,
    });
    await client1.attest();
    assertEquals(client1.roster.historyResets, 1);
    assertEquals(client1.entries.chat.length, 1);
    assertEquals(client1.entries.chat[0].body, { type: "say", text: "welcome to epoch 1" });
    // `mergeHeads` advances stored browser heads cleanly from epoch 0 to epoch 1 with zero parted error!
    const merged = mergeHeads(savedHeads, client1.heads(), (log, seq) => client1.entries[log][seq]?.hash);
    assertEquals(merged.parted, undefined);
    assertEquals(merged.moved, true);
    assertEquals(merged.heads.chat?.reset, 1);

    // 4. RootDoor (sudo helper) runs a new root script in epoch 1 WITHOUT reinstalling!
    const req1 = await logs.write(lead, { type: "request", command: "printf ok1", sudo: true });
    const at1 = Date.now(), time1 = await signRunning(keys.root, keys.id, b64(door.bootId), clock.up());
    const dec1 = await statement(dev, keys.id, { type: "decide", request: req1.hash, run: true, at: at1, time: time1 });
    const ch1 = await door.authority!.issue(logs.roster, dev.id, "decide.allow");
    const g1 = await signGrant(dev.party, doorKey(dev), {
      action: "decide.allow",
      boxFp: keys.root.party.fp,
      argsDigest: await grantArgs("decide.allow", utf8.encode(dec1.text)),
      rosterHead: unb64(logs.roster.after),
      challenge: unb64(ch1.challenge),
      bootId: door.bootId,
      expiresMs: ch1.expiresMs,
    });
    await door.authority!.authorize(logs.roster, dev.id, dec1.text, dec1.sig, encodeSignedGrant(g1));
    const decEntry1 = await logs.append("box", you(dev), dec1.text, dec1.sig);
    await door.checkpoint("ep1");

    const permit1Body = { request: req1.hash, decision: decEntry1.hash, boot: hostBoot, until: clock.up() + 60_000 };
    const permit1 = { ...permit1Body, sig: await sign(keys.root, "helper permit", permitBytes(keys.id, permit1Body)) };
    const ep1Chat = Array.from({ length: logs.length("chat") }, (_, i) => logs.record("chat", i)!);
    const rd1 = await RootDoor.open({
      logs: boxDir,
      own: rootDir,
      boxId: keys.id,
      root: keys.pub.root,
      trusted: [dev.pub],
      permit: permit1,
      chatRecords: ep1Chat,
    });
    const res1 = await rd1.execute(req1.hash);
    assertEquals([res1.outcome, res1.output], ["ran", "ok1"]);
    rd1.close();

    // 5. Unauthorized rollback WITHOUT another root-signed history.reset is STILL blocked by RootDoor!
    const rdBad = await RootDoor.open({
      logs: boxDir,
      own: rootDir,
      boxId: keys.id,
      root: keys.pub.root,
      trusted: [dev.pub],
      permit: permit1,
      chatRecords: [],
    });
    await assertRejects(() => rdBad.review(), "no longer contains what the door verified before");
    rdBad.close();

    // And unauthorized chat truncation on Client without history.reset still triggers HistoryError!
    const badHeads = { ...client1.heads(), chat: { seq: 99, hash: "A".repeat(86), reset: 1 } };
    const [pBadC, pBadB] = pipePair();
    const serveBad = box.serve(pBadB);
    assert(
      await assertRejects(() =>
        Client.open(pBadC, {
          ...context(keys.id, dev),
          me: dev,
          box: { id: keys.id, key: keys.daemon.pub },
          name: "Workstation",
          seen: badHeads,
        })
      ) instanceof HistoryError,
    );
    await serveBad;

    client1.close();
    await serve1;
    box.close();
    door.close();
    await logs.close();
  } finally {
    chatKey1.fill(0);
    chatKey2.fill(0);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("stop boot mismatch: Agents.stop propagates Door boot mismatch and Client.stop re-attests and succeeds on retry", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-stop-boot-" });
  try {
    const keys = await newBox(), dev = await generate();
    const logs = await Logs.create(dir, keys.pub);
    const add = await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "Laptop", after: logs.roster.after });
    await logs.append("box", computer, add.text, add.sig);
    await provision(dir, keys.id, dev);

    const boot1 = b64(random(SIZE.id));
    const boot2 = b64(random(SIZE.id));
    let currentBoot = boot1;
    const seenBoots: string[] = [];

    const fakeDoor = {
      ...quietDoor(keys.root, logs),
      checkpoint: (nonce = "") =>
        signCheckpoint(
          keys.root,
          keys.id,
          { box: { seq: logs.roster.seq, hash: logs.roster.head }, chat: { seq: logs.chat.seq, hash: logs.chat.head }, at: Date.now(), nonce },
          currentBoot,
          100,
        ),
      end: (_device: string, frame: { boot?: string }) => {
        seenBoots.push(frame.boot ?? "");
        if (frame.boot !== currentBoot) {
          return Promise.reject(new Error("stop request is from another Door boot"));
        }
        return Promise.resolve(1);
      },
    };

    const box = new BoxServer(keys.daemon, logs, fakeDoor, { workspace: true });
    await box.start();
    const [pc, pb] = pipePair();
    const serving = box.serve(pb);
    const client = await Client.open(pc, {
      ...context(keys.id, dev),
      me: dev,
      box: { id: keys.id, key: keys.daemon.pub },
      name: "Laptop",
    });

    // Establish cached Door boot1, then simulate Door restarting with boot2.
    await client.attest();
    currentBoot = boot2;
    await client.stop("lead");

    assertEquals(seenBoots, [boot1, boot2], "Client.stop must retry once with freshly attested Door boot");
    // Only ONE stop entry should be recorded (the first failed boot-mismatch attempt must not record a bogus stop).
    const chatEntries = await Promise.all(
      Array.from({ length: logs.length("chat") }, (_, i) => parseEntry(logs.record("chat", i)!)),
    );
    const stops = chatEntries.filter((e) => e.body.type === "stop");
    assertEquals(stops.length, 1);

    client.close();
    await serving;
    box.close();
    await logs.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("forget-history B1/M1: offline DoorAway.notRunning fallback and stale pre-reset checkpoint immunity", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-reset-b1m1-" });
  try {
    const keys = await newBox(), dev = await generate();
    const v = random(SIZE.secret);

    // B1: doorClient marks missing socket as DoorAway.notRunning === true so offline fallback wipes journal.json,
    // while a connected socket closing mid-RPC has notRunning === false (never races a live Door).
    const ringPath = `${dir}/journal.json`;
    const kr = await JournalKeyring.open(ringPath, keys.id, keys.root);
    await kr.unlockWithDevice(dev.party.fp, v);
    await kr.ensureActiveKey();
    const active = kr.activeEpoch;
    assert(active.length > 0);
    await kr.lock();
    const sig = await sign(keys.root, "journal", forgetHistoryText(keys.id, active));

    const missingErr = await assertRejects(() => doorClient(`${dir}/missing-door.sock`).forgetHistory!(active, sig));
    assert(missingErr instanceof DoorAway && missingErr.notRunning === true, "missing door.sock must report notRunning=true");

    // Live socket that closes without replying must NOT set notRunning=true.
    const liveSock = `${dir}/live-door.sock`;
    const listener = Deno.listen({ transport: "unix", path: liveSock });
    const acceptOne = (async () => {
      const conn = await listener.accept();
      conn.close();
      listener.close();
    })();
    const closedErr = await assertRejects(() => doorClient(liveSock).forgetHistory!(active, sig));
    await acceptOne;
    assert(closedErr instanceof DoorAway && closedErr.notRunning === false, "abrupt close from live door must report notRunning=false");

    // Offline keyring fallback wipes active epoch and keeps chatEncrypted latched.
    const krOff = await JournalKeyring.open(ringPath, keys.id, keys.root);
    await krOff.forgetHistory(sig);
    assertEquals(krOff.activeEpoch, "");
    assertEquals(krOff.chatEncrypted, true);
    await krOff.lock();

    // M1: Stale pre-reset Door checkpoint arriving AFTER client has applied history.reset must NOT stick #ahead or part Client!
    const boxDir = `${dir}/box`;
    await Deno.mkdir(boxDir, { recursive: true });
    const logs = await Logs.create(boxDir, keys.pub);
    const add = await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "Laptop", after: logs.roster.after });
    await logs.append("box", computer, add.text, add.sig);
    await provision(boxDir, keys.id, dev);
    await logs.write(lead, { type: "say", text: "old-0" });
    await logs.write(lead, { type: "say", text: "old-1" });

    const r6 = await statement(keys.root, keys.id, { type: "rules", v: 6 });
    const r6Entry = await logs.append("box", computer, r6.text, r6.sig);
    const resetStmt = await statement(keys.root, keys.id, { type: "history.reset", n: 1, after: logs.roster.after, at: Date.now() });
    await logs.append("box", computer, resetStmt.text, resetStmt.sig);
    await logs.unlockChat(random(SIZE.secret), { migrateV5: true });
    await logs.write(lead, { type: "say", text: "new-epoch-0" });

    const boot = b64(random(SIZE.id));
    let sendStaleFirst = true;
    const preResetBoxSeq = r6Entry.seq; // strictly < resetEntry.seq!
    const preResetBoxHash = r6Entry.hash;
    const fakeOldChatHash = "B".repeat(86);

    const doorStub = {
      ...quietDoor(keys.root, logs),
      checkpoint: (nonce = "") => {
        if (sendStaleFirst) {
          sendStaleFirst = false;
          // Signed over pre-reset box seq with an old-epoch chat seq/hash that does NOT match new epoch!
          return signCheckpoint(
            keys.root,
            keys.id,
            { box: { seq: preResetBoxSeq, hash: preResetBoxHash }, chat: { seq: 1, hash: fakeOldChatHash }, at: Date.now(), nonce },
            boot,
            100,
          );
        }
        return signCheckpoint(
          keys.root,
          keys.id,
          { box: { seq: logs.roster.seq, hash: logs.roster.head }, chat: { seq: logs.chat.seq, hash: logs.chat.head }, at: Date.now(), nonce },
          boot,
          200,
        );
      },
    };
    const box = new BoxServer(keys.daemon, logs, doorStub);
    await box.start();
    const [pc, pb] = pipePair();
    const serving = box.serve(pb);
    const client = await Client.open(pc, {
      ...context(keys.id, dev),
      me: dev,
      box: { id: keys.id, key: keys.daemon.pub },
      name: "Laptop",
    });

    // First attest gets the stale pre-reset checkpoint (box.seq < historyResetSeq, chat.seq = 1 with old hash):
    // must NOT throw HistoryError and must NOT leave client stuck "behind".
    await client.attest();
    assertEquals(client.standing, "level");
    // Now advance epoch-1 chat to seq 1 (same seq number as stale checkpoint) and attest again: must stay healthy!
    await logs.write(lead, { type: "say", text: "new-epoch-1" });
    await client.attest();
    assertEquals(client.standing, "level");
    assertEquals(client.entries.chat.length, 2);

    client.close();
    await serving;
    box.close();
    await logs.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
