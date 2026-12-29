// Regression tests for persistent state, local authority, device protocol, agent isolation and relay limits.
import { Agents, FRESH_CONTEXT_CUTOFF } from "../src/box/agents.ts";
import { BoxServer } from "../src/box/box.ts";
import { Browse } from "../src/box/browse.ts";
import { Delegations } from "../src/box/delegate.ts";
import { type Asks, Gate, type Port, type Role } from "../src/box/gate.ts";
import { type Harness, type HarnessEvents } from "../src/box/harness.ts";
import {
  deriveJournalFileKey,
  Follower,
  Journal,
  type JournalKeyOptions,
  JournalLocked,
  readJournal,
  readJournalHeader,
  RECORD_OVERHEAD,
  scan,
} from "../src/box/journal.ts";
import { Logs } from "../src/box/logs.ts";
import { Pairing } from "../src/box/pairing.ts";
import { pause, within } from "../src/box/wait.ts";
import { b64, concat, random, unb64, utf8 } from "../src/core/bytes.ts";
import { connect, pipePair } from "../src/core/channel.ts";
import { BoxError, Client } from "../src/core/client.ts";
import { signGrant } from "../src/core/door_auth.ts";
import { ReplayCache } from "../src/core/handshake.ts";
import { generate, sign } from "../src/core/keys.ts";
import { makeEntry, origin, parseEntry, signRunning, spell, statement } from "../src/core/log.ts";
import { listText, signList } from "../src/core/seal.ts";
import { type ModelStudioState } from "../src/core/studio.ts";
import { aead2Open, kdf2, SIZE } from "../src/core/suite.ts";
import { answerVault, forgetText } from "../src/core/vault.ts";
import { rotateVault } from "../src/core/vault5.ts";
import { encodeSignedGrant, grantArgs } from "../src/core/wire.ts";
import { type DoorSocketOptions, readLine, serveDoor, writeLine } from "../src/door/socket.ts";
import { clock, Door, type Signed } from "../src/exec/door.ts";
import { forgetHistoryText, JournalKeyring } from "../src/exec/journal_keyring.ts";
import { type DoorLink, type Task } from "../src/exec/link.ts";
import { RootDoor } from "../src/exec/root_door.ts";
import { Vault } from "../src/exec/vault.ts";
import { servedOf } from "../src/net/gateway.ts";
import { counted, Limiter, LIMITS } from "../src/relay/entry.ts";
import { Relay } from "../src/relay/relay.ts";
import { BODY, DAY, keyHash, MemoryStore, trialSettings } from "../src/relay/trial.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { doorKey, provision, quietDoor } from "./boxworld.ts";
import { provisionDoor } from "./doorworld.ts";
import { computer, context, genesisOf, lead, newBox, you } from "./world.ts";

// Generating and signing a box's credentials is expensive. Share only the keys and the two
// immutable signed-history rows. Every case opens its own journals and folds in a fresh directory.
async function makeTestKeys() {
  const [keys, member] = await Promise.all([newBox(), generate()]);
  const first = await makeEntry(await origin(keys.id, "box"), 0, { kind: "box" }, spell(genesisOf(keys.pub)));
  const add = await statement(keys.root, keys.id, {
    type: "device.add",
    key: member.pub,
    name: "Laptop",
    after: first.hash,
  });
  const second = await makeEntry(first.hash, 1, computer, add.text, add.sig);
  return { keys, member, rows: [first.raw, second.raw] };
}
let sharedKeys: ReturnType<typeof makeTestKeys> | undefined;
const testKeys = () => sharedKeys ??= makeTestKeys();

async function memberLogs(dir: string, chatKey?: Uint8Array): Promise<Logs> {
  const { keys, rows } = await testKeys();
  const box = await Journal.open(`${dir}/box.log`);
  try {
    for (const row of rows) await box.append(row);
  } finally {
    box.close();
  }
  return await Logs.open(dir, keys.id, undefined, { chatKey });
}

async function inTempDir(run: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "io-u-" });
  try {
    await run(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function socketDoor(run: (door: Door, dir: string) => Promise<void>) {
  await inTempDir(async (dir) => {
    const { keys } = await testKeys();
    const door = await Door.open({ logs: dir, own: dir, boxId: keys.id, root: keys.root.pub });
    try {
      await run(door, dir);
    } finally {
      door.close();
    }
  });
}

Deno.test("serveDoor requires a nonempty per-boot token and rejects symlinked socket parents", async () => {
  await socketDoor(async (door, dir) => {
    // If a regression lets the server start, close it immediately so assertRejects fails without hanging.
    const serve = (path: string, opts?: DoorSocketOptions) => {
      const stop = new AbortController();
      return serveDoor(door, path, {}, () => stop.abort(), stop.signal, undefined, opts);
    };
    for (const opts of [{ requireAuth: true }, { requireAuth: true, authToken: "" }]) {
      await assertRejects(() => serve(`${dir}/door.sock`, opts), "authToken");
    }
    await Deno.symlink(dir, `${dir}/alias`);
    await assertRejects(() => serve(`${dir}/alias/door.sock`), "symlink");
    assert((await assertRejects(() => Deno.lstat(`${dir}/door.sock`))) instanceof Deno.errors.NotFound);
  });
});

Deno.test("serveDoor atomically replaces the previous path with a mode 0600 Unix socket", async () => {
  await socketDoor(async (door, dir) => {
    const path = `${dir}/door.sock`, ready = Promise.withResolvers<void>(), stop = new AbortController();
    await Deno.writeTextFile(path, "old");
    // Observe both paths immediately before publication. A chmod after binding at the final name would race peers.
    const rename = Deno.rename;
    let published = false;
    Deno.rename = async (from, to) => {
      if (to === path) {
        const staged = await Deno.lstat(from);
        assert(staged.isSocket && (staged.mode! & 0o777) === 0o600);
        assertEquals(await Deno.readTextFile(path), "old");
        published = true;
      }
      return await rename(from, to);
    };
    let serving: Promise<void> | undefined;
    try {
      serving = serveDoor(door, path, {}, ready.resolve, stop.signal, undefined, {
        requireAuth: true,
        authToken: "test",
      });
      await within(Promise.race([serving, ready.promise]), 2000);
      assert(published);
      const bound = await Deno.lstat(path);
      assert(bound.isSocket && (bound.mode! & 0o777) === 0o600);
      assertEquals(Array.from(Deno.readDirSync(dir)).filter((e) => e.name.startsWith("door.sock")).map((e) => e.name), [
        "door.sock",
      ]);
    } finally {
      Deno.rename = rename;
      stop.abort();
      await serving;
    }
  });
});

// Keep the actual checkpoint, signed statements, channel and agent attachment. Only the model service is scripted.
async function withDevice(
  services: Pick<DoorLink, "model" | "studio">,
  run: (client: Client, box: BoxServer) => Promise<void>,
  forgetSession?: () => void,
) {
  await inTempDir(async (dir) => {
    const { keys, member } = await testKeys();
    const logs = await memberLogs(dir);
    const box = new BoxServer(keys.daemon, logs, {
      ...quietDoor(keys.root, logs),
      secrets: async (nonce = "") => ({
        ...await signList(keys.root, keys.id, listText(nonce, Date.now(), { open: 0 }, [])),
        forgot: false,
      }),
      ...services,
    }, { forgetSession });
    let client: Client | undefined, serving: Promise<void> | undefined;
    try {
      await provision(dir, keys.id, member);
      await box.start();
      const [a, b] = pipePair();
      serving = box.serve(b);
      client = await Client.open(a, {
        ...context(keys.id, member),
        me: member,
        name: "Laptop",
        doorKeyD: doorKey(member),
        box: { id: keys.id, key: keys.daemon.pub },
      });
      assertEquals(client.roster.root?.id, keys.id);
      await run(client, box);
    } finally {
      client?.close();
      box.close();
      try {
        await serving;
      } finally {
        await logs.close();
      }
    }
  });
}

Deno.test("Client requires valid Door signatures on both model look answers and Studio snapshots", async () => {
  const { keys } = await testKeys();
  const answer = { models: [{ id: "model-a" }], count: 1, as: "public", n: 0 };
  const state: ModelStudioState = {
    n: 0,
    providers: [],
    graphs: [],
    activeGraphId: "",
    installedAgents: [],
    limits: { maxSubagents: 8, maxSubSubPerAgent: 16, maxTotalSubSub: 32 },
  };
  let change: "valid" | "missing" | "invalid" = "valid";
  const signed = async (domain: string, body: unknown) => {
    if (change === "missing") return {};
    const sig = await sign(keys.root, domain, utf8.encode(`${keys.id}\n${JSON.stringify(body)}`));
    if (change === "valid") return { sig };
    const bytes = unb64(sig);
    bytes[0] ^= 1;
    return { sig: b64(bytes) }; // still a well-formed signature on the wire
  };
  await withDevice({
    model: async (q) => ({ ...answer, ...await signed("model-look", { request: q.sig, answer }) }),
    studio: async () => ({ state: { ...state, ...await signed("studio-state", state) } }),
  }, async (client) => {
    const look = () => client.lookModel({ url: "https://model.example" });
    assertEquals(await look(), answer);
    assertEquals((await client.studio()).n, state.n);
    for (change of ["missing", "invalid"] as const) {
      assert((await assertRejects(look, `${change} Door signature`)) instanceof BoxError);
      assert((await assertRejects(() => client.studio(), `${change} Door signature`)) instanceof BoxError);
    }
  });
});

Deno.test("Client freshContext reaches the model restart and limits replay while preserving chat history", async () => {
  const { member } = await testKeys();
  const ok = { to: "https://model.example", as: "public", name: "model-b", n: 1, by: member.id, at: Date.now() };
  const events: string[] = [], restarted = Promise.withResolvers<void>();
  await withDevice({
    model: (q) => {
      if (q.now) {
        events.push("restart");
        restarted.resolve();
      } else {
        assert(typeof q.set === "string" && q.device === member.id && q.grant);
        events.push("set");
      }
      return Promise.resolve({ ok });
    },
  }, async (client, box) => {
    assert(client.freshContext, "member hello should advertise freshContext");
    const { logs } = box;
    logs.listen((which, e) => {
      if (which === "chat" && e.by.kind === "box" && e.body.type === "say" && e.body.text === FRESH_CONTEXT_CUTOFF) {
        events.push("cutoff");
      }
    });
    const prompts: { text: string; before?: string }[] = [];
    const attach = () =>
      box.attach({
        name: "lead",
        knows: "nothing",
        start: (ev) => Promise.resolve(ev.agents([{ name: "lead", state: "idle" }])),
        send: (_to, text, before) => Promise.resolve(void prompts.push({ text, before })),
        stop: () => Promise.resolve(),
        close: () => Promise.resolve(),
      });
    const old = await attach();
    await client.say("earlier question");
    await logs.write(lead, { type: "say", text: "earlier answer" });
    assertEquals(prompts.map((p) => p.text), ["earlier question"]);
    const switched = await client.model({ url: ok.to, as: ok.as, name: ok.name }, 0, true);
    assertEquals(switched.ok?.n, 1);
    await within(restarted.promise, 5000);
    assert(old.stopped());
    assertEquals(events, ["set", "forget", "cutoff", "restart"]);
    // A message after the cutoff must still be replayed. This distinguishes a fresh context from disabled replay.
    await logs.write(lead, { type: "say", text: "after switch" });
    await attach();
    await client.say("new question");
    assertEquals(prompts.map((p) => p.text), ["earlier question", "new question"]);
    assert(prompts[1].before?.includes("after switch"));
    assert(!JSON.stringify(prompts[1]).includes("earlier"));
    const history = await Promise.all((await readJournal(`${logs.dir}/chat.log`)).map((raw) => parseEntry(raw)));
    const texts = history.flatMap((e) => e.body.type === "say" ? [e.body.text] : []);
    assertEquals(texts.filter((s) => s.includes("earlier") || s === FRESH_CONTEXT_CUTOFF), [
      "earlier question",
      "earlier answer",
      FRESH_CONTEXT_CUTOFF,
    ]);
  }, () => events.push("forget"));
});

async function encryptedDoor(
  run: (door: Door, logs: Logs, key: Uint8Array, reopen: () => Promise<Door>) => Promise<void>,
  helper?: (dir: string) => Promise<string[]>,
) {
  await inTempDir(async (dir) => {
    const { keys, member } = await testKeys();
    const own = `${dir}/door`, key = random(32);
    const logs = await memberLogs(dir, key);
    let current: Door | undefined;
    const reopen = async () => {
      current?.close();
      return current = await Door.open({
        logs: dir,
        own,
        boxId: keys.id,
        root: keys.root.pub,
        key: keys.root,
        helper: helper && (() => helper(dir)),
      });
    };
    try {
      await provisionDoor(own, keys.root, member);
      await run(await reopen(), logs, key, reopen);
    } finally {
      await current?.shutdown();
      current?.close();
      key.fill(0);
      await logs.close();
    }
  });
}

async function approveRequest(door: Door, logs: Logs, request: string, window = false) {
  const { keys, member } = await testKeys();
  const at = Date.now(), time = await signRunning(keys.root, keys.id, b64(door.bootId), clock.up());
  const { text, sig } = await statement(member, keys.id, {
    type: "decide",
    request,
    run: true,
    at,
    time,
    ...(window ? { grant: { level: "you", until: at + 60_000, after: request, list: logs.roster.after } } : {}),
  });
  const auth = door.authority!;
  const challenge = await auth.issue(logs.roster, member.id, "decide.allow");
  const grant = await signGrant(member.party, doorKey(member), {
    action: "decide.allow",
    boxFp: keys.root.party.fp,
    argsDigest: await grantArgs("decide.allow", utf8.encode(text)),
    rosterHead: unb64(logs.roster.after),
    challenge: unb64(challenge.challenge),
    bootId: door.bootId,
    expiresMs: challenge.expiresMs,
  });
  await auth.authorize(logs.roster, member.id, text, sig, encodeSignedGrant(grant));
  await logs.append("box", you(member), text, sig);
}

Deno.test("Door checks window time while encrypted chat is locked and refuses unread requests", async () => {
  await encryptedDoor(async (door, logs, key) => {
    const request = await logs.write(lead, { type: "request", command: "true" });
    await approveRequest(door, logs, request.hash, true);
    assertEquals((await door.reading()).chat.seq, -1);
    assert(await door.timedWindowActive(), "a locked chat must not bypass the enrollment guard");
    await assertRejects(() => door.run(request.hash), "the conversation log is locked");
    const up = clock.up;
    try {
      clock.up = () => up() + 61_000;
      assert(!await door.timedWindowActive(), "stale grant");
    } finally {
      clock.up = up;
    }
    door.setChatKey(key);
    assert((await door.reading()).chat.requests.has(request.hash));
    assert(await door.timedWindowActive());
  });
});

Deno.test("RootDoor refuses an unknown boot and releases its journal for a clean retry", async () => {
  await inTempDir(async (dir) => {
    const { keys } = await testKeys();
    const config = { logs: dir, own: dir, boxId: keys.id, root: keys.root.pub, chatRecords: [] };
    const boot = clock.boot;
    try {
      clock.boot = () => Promise.resolve("");
      await assertRejects(() => RootDoor.open(config), "cannot tell this start");
    } finally {
      clock.boot = boot;
    }
    const id = await clock.boot();
    assert(id && id === await clock.boot());
    const door = await RootDoor.open(config);
    door.close();
  });
});

Deno.test({
  name: "Door sends --chat-stdin and a permit to a keyless RootDoor, then seals the pending result until recorded",
  sanitizeOps: false,
  sanitizeResources: false, // Door races helper exit against a cleanup timer
  async fn() {
    const { keys, member } = await testKeys();
    const helper = async (dir: string) => {
      const own = `${dir}/helper`;
      await Deno.mkdir(own, { recursive: true });
      await Deno.writeTextFile(
        `${own}/pin.json`,
        JSON.stringify({
          root: keys.root.pub,
          boxId: keys.id,
          trusted: [member.pub],
        }),
      );
      return [
        Deno.execPath(),
        "run",
        "--cached-only",
        "--config",
        new URL("../deno.json", import.meta.url).pathname,
        "--no-prompt",
        "--allow-sys=uid,osUptime",
        "--allow-run",
        "--allow-env=HOME,LANG",
        `--allow-read=${dir}/box.log,${own},/usr/bin/timeout,/bin/timeout`,
        `--allow-write=${own}`,
        new URL("./fixtures/root_chat.ts", import.meta.url).pathname,
        dir,
      ];
    };
    await encryptedDoor(async (door, logs, key, reopen) => {
      door.setChatKey(key);
      await logs.write(you(member), { type: "say", text: "private context before request" });
      const request = await logs.write(lead, {
        type: "request",
        command: "printf private-result",
        sudo: true,
        timeout: 5,
      });
      await approveRequest(door, logs, request.hash);
      const result = Promise.withResolvers<Signed>();
      const off = door.follow((s) => {
        if (JSON.parse(s.text).type === "result") result.resolve(s);
      });
      let signed: Signed;
      try {
        const started = await within(door.run(request.hash), 10000);
        assert("started" in started, "helper refused the piped request");
        signed = await within(result.promise, 10000);
        assertEquals(JSON.parse(signed.text).output, "private-result");
      } finally {
        off();
      }
      const path = `${logs.dir}/door/outbox/${request.hash}.json`;
      const raw = await Deno.readTextFile(path), envelope = JSON.parse(raw);
      assertEquals(Object.keys(envelope).sort(), ["ct", "salt", "v"]);
      assertEquals([envelope.v, unb64(envelope.salt).length], [7, 32]);
      assert(!raw.includes("private-result") && !raw.includes(signed.sig));
      assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
      const recovered = await reopen();
      assertEquals((await recovered.backlog()).signed, []);
      recovered.setChatKey(key);
      assertEquals((await recovered.backlog()).signed, [signed]);
      await logs.append("chat", { kind: "box" }, signed.text, signed.sig);
      assertEquals((await recovered.backlog()).signed, []);
      assert((await assertRejects(() => Deno.stat(path))) instanceof Deno.errors.NotFound);
    }, helper);
  },
});

async function appendJournal(path: string, options: JournalKeyOptions, ...records: string[]) {
  const journal = await Journal.open(path, options);
  try {
    for (const record of records) await journal.append(record);
  } finally {
    journal.close();
  }
}

Deno.test("journal v7: rewriting the same sequence after a torn tail or backup restore never reuses a record salt or ciphertext", async () => {
  const dir = await Deno.makeTempDir(), path = dir + "/chat.log", key = random(SIZE.secret);
  const text = "same plaintext at each write";
  try {
    await appendJournal(path, { key }, text);
    const backup = await Deno.readFile(path);
    const header = await readJournalHeader(path);
    assert(header?.version === 7 && header.salt);
    const salts = new Set<string>(), bodies = new Set<string>();
    const checkFrame = (raw: Uint8Array, offset: number) => {
      const payload = raw.subarray(offset + RECORD_OVERHEAD);
      assertEquals(payload.length, SIZE.secret + utf8.encode(text).length + SIZE.tags);
      salts.add(b64(payload.subarray(0, SIZE.secret)));
      // Exclude tags. With fixed plaintext, reusing a key and nonce repeats the ciphertext body even if AD differs.
      bodies.add(b64(payload.subarray(SIZE.secret, -SIZE.tags)));
    };
    checkFrame(backup, utf8.encode("io journal 7\n").length + header.salt.length);
    for (const after of ["original", "torn", "restore"]) {
      if (after === "torn") {
        const torn = (await Deno.readFile(path)).slice(0, -1);
        const prefix = await scan(torn, true, { key });
        assertEquals([prefix.damaged, prefix.end, prefix.records], [false, backup.length, [text]]);
        await Deno.writeFile(path, torn);
      }
      if (after === "restore") await Deno.writeFile(path, backup);
      await appendJournal(path, { key }, text);
      const raw = await Deno.readFile(path);
      assertEquals(raw.subarray(0, backup.length), backup);
      checkFrame(raw, backup.length);
      const verified = await scan(raw, true, { key });
      assertEquals([verified.damaged, verified.torn, verified.records], [false, 0, [text, text]]);
    }
    assertEquals(salts.size, 4);
    assertEquals(bodies.size, 4);
  } finally {
    key.fill(0);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("journal: partial encrypted headers stay locked without a key, even before the newline", async () => {
  const dir = await Deno.makeTempDir(), path = dir + "/chat.log";
  try {
    for (const version of [6, 7] as const) {
      const magic = utf8.encode(`io journal ${version}\n`), salt = random(SIZE.secret);
      const header = concat(magic, salt);
      for (let cut = magic.length - 1; cut < header.length; cut++) {
        const partial = header.subarray(0, cut);
        await Deno.writeFile(path, partial);
        assertEquals(await readJournalHeader(path), { version, partial: true });
        assert(await assertRejects(() => Journal.open(path)) instanceof JournalLocked);
        assertEquals(await Deno.readFile(path), partial);
      }
      await Deno.writeFile(path, header);
      assertEquals(await readJournalHeader(path), { version, salt });
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("journal: mustEncrypt refuses an existing plaintext v5 file even with a key", async () => {
  const dir = await Deno.makeTempDir(), path = dir + "/chat.log";
  try {
    await appendJournal(path, {}, "keep this record");
    const before = await Deno.readFile(path);
    await assertRejects(
      () => Journal.open(path, { key: random(SIZE.secret), mustEncrypt: true }),
      "plaintext journal refused",
    );
    assertEquals(await Deno.readFile(path), before);
    assertEquals(await readJournalHeader(path), { version: 5 });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Logs: v5 migration preserves in-flight and queued writes exactly once across lock and unlock", async () => {
  const dir = await Deno.makeTempDir(), key = random(SIZE.secret);
  try {
    // Hold the second plaintext append inside the real writer. Migration must wait for it to
    // finish, then switch journals before the next job can start, regardless of filesystem speed.
    const writing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let plaintextWrites = 0;
    const logs = await Logs.open(dir, b64(random(SIZE.id)), async (path) => {
      const journal = await Journal.open(path);
      if (path.endsWith("/chat.log")) {
        const append = journal.append.bind(journal);
        journal.append = async (raw) => {
          if (++plaintextWrites === 2) {
            writing.resolve();
            await release.promise;
          }
          await append(raw);
        };
      }
      return journal;
    });
    try {
      const write = (text: string) => logs.write(lead, { type: "say", text });
      const before = await write("before");
      const pending = write("in flight");
      await within(writing.promise, 2000);
      const migration = logs.unlockChat(key, { migrateV5: true });
      const queued = Array.from({ length: 8 }, (_, i) => write(`queued ${i}`));
      release.resolve();
      const [, entries] = await within(Promise.all([migration, Promise.all([pending, ...queued])]), 5000);
      assertEquals(plaintextWrites, 2);
      assert(logs.chatEncrypted);
      const expected = [before, ...entries, await write("after")].map((entry) => entry.raw);
      assertEquals(await readJournal(dir + "/chat.log", { key }), expected);
      await logs.lockChat();
      assertEquals(logs.length("chat"), 0);
      await assertRejects(() => write("while locked"), "locked");
      assertEquals((await logs.unlockChat(key)).map((entry) => entry.raw), expected);
      assertEquals(await logs.unlockChat(key), []);
      assertEquals(logs.length("chat"), expected.length);
    } finally {
      release.resolve();
      await logs.close();
    }
  } finally {
    key.fill(0);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Follower: switching master and file keys invalidates cached decryption state without replaying the prefix", async () => {
  const dir = await Deno.makeTempDir(), path = dir + "/chat.log";
  // Keep the same header across replacements so only the key setter can invalidate the cached state.
  const fileSalt = random(SIZE.secret), key = random(SIZE.secret);
  const first = random(64), last = random(64);
  const follower = new Follower(path, { fileKey: first });
  try {
    await appendJournal(path, { fileKey: first, fileSalt }, "one");
    assertEquals(await follower.more(), ["one"]);
    await appendJournal(path + ".new", { key, fileSalt }, "one", "two");
    await Deno.rename(path + ".new", path);
    follower.setKey(key);
    assertEquals(await follower.more(), ["two"]);
    await appendJournal(path + ".new", { fileKey: last, fileSalt }, "one", "two", "three");
    await Deno.rename(path + ".new", path);
    follower.setFileKey(last);
    assertEquals(await follower.more(), ["three"]);

    follower.setKey(undefined);
    assert(await assertRejects(() => follower.more()) instanceof JournalLocked);
    follower.setFileKey(last);
    assertEquals(await follower.more(), []);
    follower.setFileKey(undefined);
    await appendJournal(path, { fileKey: last }, "four");
    assert(await assertRejects(() => follower.more()) instanceof JournalLocked);
    assert(!follower.broken);
    follower.setFileKey(last);
    assertEquals(await follower.more(), ["four"]);
  } finally {
    follower.close();
    await Deno.remove(dir, { recursive: true });
  }
});

async function journalVault(dir: string) {
  const { keys: { root }, member: device } = await testKeys();
  const doorKeyD = random(SIZE.hash), vaultSecretV = random(SIZE.secret);
  const path = dir + "/door/vault.json";
  await Deno.mkdir(dir + "/door");
  const open = () => Vault.open({ path, root, boxId: root.id, bootId: random(SIZE.id) });
  const unlock = async (v: Vault) => {
    const asked = await v.request(device.id, device.party.fp, doorKeyD);
    const grant = await answerVault(device, root.pub, doorKeyD, vaultSecretV, asked);
    assert(grant);
    await v.unlock(device.id, device.pub, grant, doorKeyD);
  };
  const vault = await open();
  await unlock(vault);
  return { root, path, vault, open, unlock };
}

Deno.test("vault: forgetting secrets preserves chat across a restart, only a separate signed history reset drops its epoch", async () => {
  const dir = await Deno.makeTempDir(), path = dir + "/chat.log", ringPath = dir + "/door/journal.json";
  try {
    const { root, vault, open, unlock } = await journalVault(dir);
    const url = "https://model.example/v1";
    await vault.setModel({ url, key: true }, "secret");
    const key = await vault.ensureJournalKey(), epoch = vault.journalEpoch;
    assert(epoch);
    await appendJournal(path, { key }, "history");
    const header = await readJournalHeader(path);
    assert(header?.salt);
    const ring = await Deno.readTextFile(ringPath);
    await vault.forget(await sign(root, "vault", forgetText(root.id, vault.id)));
    assertEquals(vault.modelKey(url), undefined);
    assertEquals(await Deno.readTextFile(ringPath), ring);
    await vault.lock();

    const reopened = await open();
    await unlock(reopened);
    assertEquals(reopened.journalEpoch, epoch);
    const fileKey = await reopened.journalFileKey(header.salt);
    assertEquals(fileKey, await deriveJournalFileKey(key, header.salt));
    assertEquals(await readJournal(path, { fileKey }), ["history"]);

    const reset = await sign(root, "journal", forgetHistoryText(root.id, epoch));
    await reopened.forgetHistory(reset);
    assertEquals(reopened.journalEpoch, "");
    assertEquals(reopened.journalKey(), undefined);
    const next = await reopened.ensureJournalKey();
    assert(reopened.journalEpoch && reopened.journalEpoch !== epoch);
    await assertRejects(() => reopened.forgetHistory(reset), "invalid journal history reset signature");
    await assertRejects(() => readJournal(path, { key: next }), "damaged");
    await reopened.lock();
    const saved = await JournalKeyring.open(ringPath, root.id, root);
    assertEquals(saved.activeEpoch, reopened.journalEpoch);
    const epochs = JSON.parse(await Deno.readTextFile(ringPath)).epochs as { id: string }[];
    assertEquals(epochs.map((e) => e.id), [saved.activeEpoch]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("vault: malformed MACs fail at open, edited cleartext and stripped MACs fail at unlock", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { path, vault, open, unlock } = await journalVault(dir);
    const url = "https://model.example/v1";
    await vault.setModel({ url, key: true }, "secret");
    await vault.lock();
    const meta = path + ".meta", raw = await Deno.readTextFile(meta);
    // The last row belongs to the current vault record. An earlier row permits interrupted-save recovery.
    const rows = JSON.parse(raw), row = rows.at(-1);
    const mac = row.mac;
    assert(typeof mac === "string");
    row.mac = "invalid";
    await Deno.writeTextFile(meta, JSON.stringify(rows));
    await assertRejects(open, "invalid vault metadata MAC");

    row.mac = mac;
    row.fields.choice.url = "https://changed.example/v1";
    await Deno.writeTextFile(meta, JSON.stringify(rows));
    const modified = await open();
    await assertRejects(() => unlock(modified), "vault metadata integrity check failed");
    assert(modified.locked);
    assertEquals(modified.modelKey(url), undefined);

    row.fields.choice.url = url;
    delete row.mac;
    await Deno.writeTextFile(meta, JSON.stringify(rows));
    const stripped = await open();
    await assertRejects(() => unlock(stripped), "vault metadata MAC missing");
    assert(stripped.locked);

    await Deno.writeTextFile(meta, raw);
    const intact = await open();
    await unlock(intact);
    assertEquals(intact.modelKey(url), "secret");
    await intact.lock();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("vault: provider models cap at 64 and keys stay bound to exact address pins", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { vault, open, unlock } = await journalVault(dir);
    const url = "https://model.example/v1", as = "public";
    const models = Array.from({ length: 64 }, (_, i) => ({ id: `m${i}` }));
    const provider = { id: "p", label: "Pinned", url, as, key: true as const, models };
    const studio = { n: 1, providers: [provider], graphs: [], activeGraphId: "" };
    await vault.setStudio(studio);
    const tooMany = { ...provider, models: [...models, { id: "m64" }] };
    await assertRejects(() => vault.setStudio({ ...studio, providers: [tooMany] }), "Invalid studio state");
    // Adding a 65th model displaces the oldest. Selecting it again must leave the rest intact.
    const latest = { url, as, key: true as const, name: "m64" };
    await vault.setModel(latest, "pinned");
    await vault.setModel(latest, "pinned");
    await vault.setModel({ url, key: true, name: "local" }, "unpinned");
    await vault.lock();

    const restored = await open();
    await unlock(restored);
    const providers = restored.studio!.providers;
    assertEquals(providers.length, 2);
    assertEquals(providers[0].models, tooMany.models.slice(1));
    assertEquals(restored.providerKey("p", url, as), "pinned");
    assertEquals(restored.providerKey("p", url), undefined);
    assertEquals(restored.providerKey("p", url, "127.0.0.1"), undefined);
    assertEquals(restored.providerKey("p", url + "/other", as), undefined);
    assertEquals(restored.providerKey(providers[1].id, url), "unpinned");
    assertEquals(restored.providerKey(providers[1].id, url, as), undefined);
    await restored.lock();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("replay: a full slot neither crowds out nor forgets another slot's nonces", () => {
  const cache = new ReplayCache({ maxEntries: 4, maxPerSlot: 2, ttlMs: 10 });
  const a = Uint8Array.of(1), b = Uint8Array.of(2);
  const reserve = (slot: Uint8Array, nonce: number, now = 0) => cache.reserve(slot, Uint8Array.of(nonce), now);
  assert(reserve(b, 1));
  assert(reserve(a, 1) && reserve(a, 2));
  for (let i = 3; i < 20; i++) assert(!reserve(a, i));
  assertEquals(cache.size, 3);
  assert(!reserve(b, 1) && reserve(b, 2, 1));
  assert(!reserve(a, 3, 9));
  assert(reserve(a, 3, 10) && reserve(b, 1, 10));
  assert(!reserve(b, 2, 10));
  assertEquals(cache.size, 3);
});

Deno.test("gate: removal cancels a locked sync and unlock skips stale removed and console sessions", () =>
  withAgentLogs(async (logs, key) => {
    let gate: Gate | undefined, serving: Promise<void> | undefined;
    const [client, server] = pipePair();
    try {
      const { keys, member } = await testKeys(), dir = logs.dir;
      const secret = await logs.write(lead, { type: "say", text: "private history" });
      await logs.lockChat();
      await provision(dir, keys.id, member);
      // A browser request exposes the real session as a Port. Observe its deferred offset
      // separately from what the peer receives, so either missing guard fails the test.
      let session!: Port & { role: Role; pendingChatSync?: number };
      const asks: Partial<Asks> = {
        browser: (_id, port) => {
          session = port as typeof session;
        },
        attest: () => Promise.reject(new Error("door locked")),
        talking: () => [],
      };
      gate = new Gate(keys.daemon, logs, new Pairing(dir), asks as Asks);
      await gate.load();
      serving = gate.serve(server);
      const ch = await connect(client, {
        ...context(keys.id, member),
        me: member,
        box: { id: keys.id, key: keys.daemon.pub },
        name: "Laptop",
      });
      await ch.send({ t: "ready" });
      assertEquals((await within(ch.recv(), 2000) as { t: string }).t, "hello");
      assertEquals((await within(ch.recv(), 2000) as { t: string }).t, "caps");
      const ping = async () => {
        await ch.send({ t: "ping" });
        assertEquals(await within(ch.recv(), 2000), { t: "pong" });
      };
      await ch.send({ t: "sync", log: "chat", from: 0 });
      await ch.send({ t: "browser", can: false });
      await ping();
      assertEquals([session.role, session.pendingChatSync], ["device", 0]);
      const remove = await statement(keys.root, keys.id, { type: "device.remove", id: member.id });
      await logs.append("box", computer, remove.text, remove.sig);
      assertEquals(session.role, "removed");
      assertEquals(session.pendingChatSync, undefined);
      await logs.unlockChat(key);
      assertEquals(logs.record("chat", 0), secret.raw);
      gate.chatUnlocked();
      await ping();

      // Even if a stale offset survived, neither role may look up or send a page.
      const record = logs.record.bind(logs);
      let reads = 0;
      logs.record = (log, i) => {
        if (log === "chat" && i >= 0) reads++;
        return record(log, i);
      };
      for (const role of ["removed", "console"] as const) {
        session.role = role;
        session.pendingChatSync = 1; // even a hash lookup of record 0 must be skipped
        gate.chatUnlocked();
        assertEquals(session.pendingChatSync, undefined);
        await ping();
        assertEquals(reads, 0);

        // The role can also change between scheduling the resume and the microtask sending its page.
        session.role = "device";
        session.pendingChatSync = 0;
        gate.chatUnlocked();
        session.role = role;
        await ping();
        assertEquals(reads, 0, "a role change during unlock invalidates an already scheduled page");
      }
    } finally {
      gate?.close();
      client.close();
      await serving;
    }
  }));

Deno.test("browse: stopping the agent cancels an in-flight browser answer before a late reply", async () => {
  const browse = new Browse({ tell() {}, name: () => "laptop" });
  const sent = Promise.withResolvers<number>(), ends: string[] = [];
  const port: Port = {
    gone: new AbortController().signal,
    send(m) {
      if (m.t === "browse") sent.resolve(m.id);
      if (m.t === "browser" && "end" in m) ends.push(m.end);
    },
    spare() {},
    slow: async (send) => {
      await send();
    },
  };
  browse.heard("device", port, { t: "browser", can: true, grant: { given: Date.now(), left: 60, task: false } });
  const call = () => browse.call("lead", { action: "look" });
  const active = assertRejects(call, "stopped by the person");
  const queued = assertRejects(call, "stopped by the person");
  const id = await within(sent.promise, 1000);
  browse.stopped();
  browse.heard("device", port, { t: "browsed", id, text: "too late" });
  await within(Promise.all([active, queued]), 1000);
  assertEquals(ends, ["agent"]);
});

async function withAgentLogs(run: (logs: Logs, chatKey: Uint8Array) => Promise<void>) {
  await inTempDir(async (dir) => {
    const chatKey = random(32);
    const logs = await memberLogs(dir, chatKey);
    try {
      await run(logs, chatKey);
    } finally {
      chatKey.fill(0);
      await logs.close();
    }
  });
}

Deno.test("delegate: reject traversal and pool names, scope handles to the caller and Tier 2 to /shared", () =>
  withAgentLogs(async (logs) => {
    const runs: Task[] = [], finish = Promise.withResolvers<void>();
    const tasks = new Delegations(logs, {
      show() {},
      owe() {},
      seatPolicy: () => ({
        graphId: "sample",
        seatId: "reader",
        subsub: { count: 1, providerId: "local", model: "test" },
      }),
      door: async (task, line) => {
        runs.push(task);
        if (task.task === "parent") await finish.promise;
        await line(JSON.stringify({ end: { how: "done", answer: "Private result." } }));
        return { exit: 0 };
      },
    });
    const delegate = (agent: string, cwd?: string) => tasks.delegate("lead", { agent, cwd, task: "read" });
    for (const name of ["pool", "sub00", "sub09", "sub99"]) await assertRejects(() => delegate(name), "agent:");
    for (const cwd of ["/work/../shared", "/shared/../work", "/./work", "/shared//file"]) {
      await assertRejects(() => delegate("reader", cwd), "cwd:");
    }
    for (const cwd of ["/work", "/home/cora/data", "/root"]) {
      await assertRejects(() => delegate("reader", cwd), "may not enter");
    }
    assertEquals(runs, []);
    const parent = tasks.delegate("lead", { agent: "reader", cwd: "/home/reader/", task: "parent" });
    try {
      const token = runs[0].delegateToken;
      assert(token);
      assertEquals(runs[0].cwd, "/home/reader");
      const spawn = (cwd?: string) => tasks.subdelegate(token, { op: "spawn", task: "read", cwd });
      for (const cwd of ["/shared/../work", "/shared/./hidden", "/sharedish", "/home/reader", "/tmp", "/"]) {
        await assertRejects(() => spawn(cwd), "/shared");
      }
      assertEquals(runs.length, 1);
      for (const cwd of [undefined, "/shared", "/shared/docs/"]) assert((await spawn(cwd)).includes("Private result."));
      assertEquals(runs.slice(1).map((t) => [t.tier, t.cwd]), [[2, undefined], [2, "/shared"], [2, "/shared/docs"]]);
    } finally {
      finish.resolve();
      await parent;
    }
    const handle = runs[0].run;
    assert((await tasks.delegate("lead", { handle })).includes("Private result."));
    await assertRejects(() => tasks.delegate("lead/helper", { handle }), "no task with that handle");
    await assertRejects(() => tasks.subdelegate(runs[0].delegateToken!, { op: "status" }), "not authorized");
  }));

const agentDisplay = { delta() {}, agents() {}, void() {} };
function agentRecorder(sent: [string, string][], start: (events: HarnessEvents) => void = () => {}): Harness {
  return {
    name: "recorder",
    start: (events) => {
      start(events);
      return Promise.resolve();
    },
    send: (name, text) => {
      sent.push([name, text]);
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  };
}

const agentQuestion = {
  type: "question" as const,
  questions: [{ text: "Which build?", options: [{ label: "red" }, { label: "blue" }] }],
};

Deno.test("agents: recall rebuilds live questions after unlock and routes a free-text answer exactly once", () =>
  withAgentLogs(async (logs, key) => {
    const { member } = await testKeys();
    const worker = "lead/worker", owedKey = random(32);
    const ask = await logs.write({ kind: "agent", name: worker }, agentQuestion);
    await logs.lockChat();
    const agents = new Agents(logs, agentDisplay), sent: [string, string][] = [];
    try {
      assertEquals(logs.chat.asks.size, 0);
      await logs.unlockChat(key);
      await agents.unlockOwed(owedKey);
      await agents.recall();
      await agents.recall();
      assertEquals(logs.chat.open(worker), ask.hash);
      await agents.attach(agentRecorder(sent, (ev) => ev.agents([{ name: worker, state: "idle" }])));
      const say = async (text: string) => {
        const e = await logs.write(you(member), { type: "say", text });
        agents.heard(text, undefined, e.hash);
      };
      await say("the blue one");
      await agents.recall();
      await say("another message");
      assertEquals(sent.filter(([to]) => to === worker), [[
        worker,
        "[Io] You asked the person: Which build?\nThe person answered in their own words: the blue one",
      ]]);
      assertEquals(sent.filter(([to]) => to === "lead").map(([, text]) => text), ["the blue one", "another message"]);
      await agents.unlockOwed(owedKey);
    } finally {
      agents.close();
    }
  }));

Deno.test("agents: sealed owed.json survives restart with a 64-byte write key and quarantines a modified ciphertext", () =>
  withAgentLogs(async (logs) => {
    const { member } = await testKeys();
    const path = `${logs.dir}/owed.json`, key = random(32);
    let agents = new Agents(logs, agentDisplay);
    try {
      await agents.unlockOwed(key);
      const ask = await logs.write(lead, agentQuestion);
      await logs.write(you(member), { type: "answer", question: ask.hash, picked: [[1]] });
      await agents.unlockOwed(key); // await the current sealed snapshot, including queued writes
      agents.close();
      const raw = await Deno.readTextFile(path);
      assert(!raw.includes("Which build?") && !raw.includes("The person chose: blue"));
      const envelope = JSON.parse(raw);
      assertEquals([envelope.v, envelope.sealed], [1, true]);
      const ct = unb64(envelope.ct), salt = unb64(envelope.salt, 32);
      const writeKey = await kdf2(key, salt, "io/7 owed write", 64);
      const plain = await aead2Open(writeKey, 0n, utf8.encode(`io/7 owed\n${logs.boxId}`), ct);
      const message = "[Io] You asked the person: Which build?\nThe person chose: blue";
      assertEquals(JSON.parse(new TextDecoder().decode(plain)).owed, [{ to: "lead", text: message }]);

      agents = new Agents(logs, agentDisplay);
      await agents.unlockOwed(key);
      const sent: [string, string][] = [];
      await agents.attach(agentRecorder(sent));
      assertEquals(sent, [["lead", message]]);
      await agents.recall();
      await agents.unlockOwed(key);
      agents.close();
      assert(JSON.parse(await Deno.readTextFile(path)).salt !== envelope.salt);

      ct[0] ^= 1;
      const damaged = JSON.stringify({ ...envelope, ct: b64(ct) });
      await Deno.writeTextFile(path, damaged);
      agents = new Agents(logs, agentDisplay);
      await agents.unlockOwed(key);
      assertEquals(await Deno.readTextFile(`${path}.bad`), damaged);
      assertEquals(JSON.parse(await Deno.readTextFile(path)).sealed, true);
      await agents.attach(agentRecorder(sent));
      assertEquals(sent, [["lead", message]], "the tampered answer was never delivered");
    } finally {
      agents.close();
    }
  }));

// Set the active roster directly so a visit can be withdrawn between harness events.
async function visitFor(logs: Logs, agent: string) {
  const { member } = await testKeys();
  const box = b64(new Uint8Array(32).fill(8)), visit = `${box}/${agent}`;
  logs.roster.visits.set(visit, { box, agent, by: member.id, key: member.pub, relay: "https://relay.example.org" });
  return visit;
}

Deno.test("agents: a visit failure must match both the roster box and the agent at the time of the event", () =>
  withAgentLogs(async (logs) => {
    const agents = new Agents(logs, agentDisplay), visit = await visitFor(logs, "reader");
    try {
      let events!: HarnessEvents;
      await agents.attach(agentRecorder([], (e) => events = e), { visits: true });
      await events.failed(`visit:${logs.boxId}/reader`, "wrong box");
      await events.failed(`visit:${visit.replace("/reader", "/writer")}`, "wrong agent");
      assertEquals(logs.length("chat"), 0);
      await events.failed(`visit:${visit}`, "lost connection");
      logs.roster.visits.delete(visit);
      await events.failed(`visit:${visit}`, "late failure");
      assertEquals(logs.length("chat"), 1);
      const entry = await parseEntry(logs.record("chat", 0)!);
      assertEquals(entry.by, { kind: "agent", name: "reader" });
      assertEquals(entry.body, {
        type: "failed",
        text: `In the conversation of box ${visit.slice(0, 8)}: lost connection`,
      });
    } finally {
      agents.close();
    }
  }));

Deno.test("agents: sharedAbroad tokens are scoped to one visit even on the same remote box", () =>
  withAgentLogs(async (logs) => {
    const agents = new Agents(logs, agentDisplay), path = `${logs.dir}/shared.sock`;
    const a = await visitFor(logs, "reader"), b = await visitFor(logs, "writer");
    const tokenA = agents.visitToken(a), tokenB = agents.visitToken(b);
    assert(tokenA !== tokenB && agents.visitToken(a) === tokenA);
    const asked: string[] = [];
    agents.abroad = {
      has: (v) => logs.roster.visits.has(v),
      ready() {},
      said: () => Promise.resolve(),
      shared: (v) => {
        asked.push(v);
        return Promise.resolve(v);
      },
    };
    const serving = agents.sharedAbroad(path, "account", { scopedOnly: true });
    try {
      // serveLines publishes the mode-0600 socket by rename and rejects promptly on bind errors.
      for (let attempt = 0;; attempt++) {
        if (await Deno.lstat(path).then(() => true, () => false)) break;
        if (attempt >= 400) throw new Error("sharedAbroad did not publish the socket");
        await Promise.race([serving, pause(5)]);
      }
      const read = async (token: string, visit: string) => {
        const conn = await Deno.connect({ transport: "unix", path });
        try {
          await writeLine(conn, { token, visit, op: "read", path: "/doc" });
          return JSON.parse(await readLine(conn));
        } finally {
          conn.close();
        }
      };
      assertEquals(await read(tokenA, a), { result: a });
      assertEquals(await read(tokenB, b), { result: b });
      assert((await read(tokenA, b)).error.includes("not authorized"));
      assert((await read(tokenB, a)).error.includes("not authorized"));
      assert((await read("account", a)).error.includes("token"));
      const other = await visitFor(logs, "other");
      assert((await read("account", other)).error.includes("token"));
      logs.roster.visits.delete(a);
      assert((await read(tokenA, a)).error.includes("not in"));
      agents.visitToken(b); // discard capabilities for removed visits
      await visitFor(logs, "reader");
      assert(agents.visitToken(a) !== tokenA);
      assert((await read(tokenA, a)).error.includes("token"));
      assertEquals(asked, [a, b]);
    } finally {
      agents.close();
      await serving;
    }
  }));

Deno.test("relay: claim refunds require the charging IP and exact ID, and only count once", () => {
  const limiter = new Limiter(), now = 20_000, a = "192.0.2.1", b = "192.0.2.2";
  const charge = (ip: string, id: string) => limiter.allow("claim", ip, now, id);
  for (const ip of [a, b]) {
    for (let i = 0; i < LIMITS.claim[0]; i++) assert(charge(ip, `${ip}-${i}`));
    assert(!charge(ip, "overflow"));
  }
  const id = `${a}-0`;
  limiter.back(b, now, id);
  limiter.back(a, now, "unknown");
  assert(!charge(b, "extra-b") && !charge(a, "extra-a"));
  limiter.back(a, now, id);
  assert(charge(a, "replacement"));
  limiter.back(a, now, id);
  assert(!charge(a, "again") && !charge(b, "again-b"));

  const initial = counted(undefined, "charge", "first", now).count;
  const row = counted(initial, "charge", "second", now + 1).count;
  assertEquals(counted(row, "back", "other-ip", now + 2), { count: row, ok: false });
  const refunded = counted(row, "back", "first", now + 2);
  assert(refunded.ok);
  assertEquals(refunded.count.charged, [{ id: "first", at: now, back: true }, { id: "second", at: now + 1 }]);
  assertEquals(counted(refunded.count, "back", "first", now + 3), refunded);
});

Deno.test("relay: trial authentication precedes both content-length checks and streaming a large body", async () => {
  const now = 2 * DAY, store = new MemoryStore();
  for (const [name, made] of [["active", now], ["expired", now - DAY]] as const) {
    const key = await keyHash(name);
    store.put(`k:${key}`, name);
    store.put(`n:${name}`, { key, made });
  }
  const settings = trialSettings({
    model: "test",
    context: 4096,
    answer: 256,
    tokens: 1000,
    minute: 10,
    atOnce: 2,
    all: 10000,
    origins: [],
  });
  const relay = new Relay({
    names: () => ({ get: () => Promise.resolve(undefined), put: () => Promise.resolve() }),
    trial: { settings, store, now: () => now },
  });
  const info = { remoteAddr: { transport: "tcp", hostname: "192.0.2.1", port: 1 } } as Deno.ServeHandlerInfo;
  try {
    const request = async (token: string, declared: boolean) => {
      let pulls = 0;
      // With no read-ahead, any pull proves the relay began consuming the body.
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          pulls++;
          c.enqueue(new Uint8Array(BODY + 1));
          c.close();
        },
      }, { highWaterMark: 0 });
      const headers = new Headers();
      if (token) headers.set("x-api-key", token);
      if (declared) headers.set("content-length", String(BODY + 1));
      const req = new Request("http://127.0.0.1/model/v1/messages", { method: "POST", headers, body });
      const res = await relay.handle(req, info);
      return [res.status, pulls];
    };
    for (const token of ["", "unknown", "expired"]) {
      assertEquals(await request(token, true), [401, 0]);
      assertEquals(await request(token, false), [401, 0]);
    }
    assertEquals(await request("active", true), [413, 0]);
    assertEquals(await request("active", false), [413, 1]);
  } finally {
    relay.close();
  }
});

Deno.test("Door refuses to use cached approval when a stop is hidden by a relocked chat", async () => {
  await encryptedDoor(async (door, logs, key) => {
    const { member } = await testKeys();
    const req = await logs.write(lead, { type: "request", command: "true" });
    await approveRequest(door, logs, req.hash, true);
    door.setChatKey(key);
    assert((await door.reading()).chat.requests.has(req.hash));
    door.setChatKey(undefined);
    await logs.write(you(member), { type: "stop", target: req.hash });
    assert(logs.chat.requests.get(req.hash)?.stopped);
    const began = await door.run(req.hash).catch((e) => {
      assert(e instanceof JournalLocked || /locked|no such request/.test(e.message), String(e));
      return undefined;
    });
    assert(!began || "declined" in began, "Door started an already-stopped request using cached chat");
  });
});

Deno.test("relay: refunding the oldest claim must not expire a different claim at the window boundary", () => {
  const limiter = new Limiter(), ip = "192.0.2.1", [max, span] = LIMITS.claim;
  let count = counted(undefined, "charge", "0", 0).count;
  assert(limiter.allow("claim", ip, 0, "0"));
  for (let i = 1; i < max; i++) {
    assert(limiter.allow("claim", ip, i, String(i)));
    count = counted(count, "charge", String(i), i).count;
  }
  limiter.back(ip, 100, "0");
  count = counted(count, "back", "0", 100).count;
  assert(limiter.allow("claim", ip, 100, "replacement"));
  count = counted(count, "charge", "replacement", 100).count;
  // The only charge old enough to expire was already refunded.
  assert(!counted(count, "charge", "extra", span).ok);
  assert(!limiter.allow("claim", ip, span, "extra"), "an unexpired charge was dropped");
  assert(limiter.allow("claim", ip, span + 1, "extra"));
});

Deno.test("vault: a migrated legacy vault cannot resurrect the history key after a signed reset", async () => {
  const dir = await Deno.makeTempDir(), path = dir + "/vault.json";
  try {
    const { keys: { root }, member: device } = await testKeys();
    const doorKeyD = random(SIZE.hash), vaultSecretV = random(SIZE.secret);
    const key = random(SIZE.secret), chat = dir + "/chat.log";
    await appendJournal(chat, { key }, "legacy history");
    const legacy = utf8.encode(JSON.stringify({ v: 1, kept: [], taken: [], journalKey: b64(key) }));
    const { record, dek } = await rotateVault(root.party.fp, legacy, new Map([[device.fp, vaultSecretV]]));
    dek.fill(0);
    await Deno.writeTextFile(path, JSON.stringify(record));
    const start = async () => {
      const v = await Vault.open({ path, root, boxId: root.id, bootId: random(SIZE.id) });
      const asked = await v.request(device.id, device.party.fp, doorKeyD);
      const grant = await answerVault(device, root.pub, doorKeyD, vaultSecretV, asked);
      assert(grant);
      await v.unlock(device.id, device.pub, grant, doorKeyD);
      return v;
    };
    const migrated = await start();
    assertEquals(await migrated.ensureJournalKey(), key);
    await migrated.forgetHistory(await sign(root, "journal", forgetHistoryText(root.id, migrated.journalEpoch)));
    assertEquals(migrated.journalEpoch, "");
    const cached = migrated.journalKey();
    await migrated.lock();
    const restarted = await start();
    const next = await restarted.ensureJournalKey();
    await assertRejects(() => readJournal(chat, { key: next }), "damaged");
    assertEquals(cached, undefined);
    await restarted.lock();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("vault: legacy vault without metaSigned upgrades on first unlock and rejects subsequent MAC stripping", async () => {
  await inTempDir(async (dir) => {
    const path = `${dir}/vault.json`, meta = `${path}.meta`;
    const { keys: { root }, member: device } = await testKeys();
    const doorKeyD = random(SIZE.hash), vaultSecretV = random(SIZE.secret);
    const legacy = utf8.encode(JSON.stringify({ v: 1, kept: [], taken: [] }));
    const { record, dek } = await rotateVault(root.party.fp, legacy, new Map([[device.fp, vaultSecretV]]));
    dek.fill(0);
    await Deno.writeTextFile(path, JSON.stringify(record));

    const unlockOnce = async () => {
      const v = await Vault.open({ path, root, boxId: root.id, bootId: random(SIZE.id) });
      const asked = await v.request(device.id, device.party.fp, doorKeyD);
      const grant = await answerVault(device, root.pub, doorKeyD, vaultSecretV, asked);
      assert(grant);
      await v.unlock(device.id, device.pub, grant, doorKeyD);
      return v;
    };

    const first = await unlockOnce();
    await first.lock();
    // After the first unlock, metadata is signed and vault.json records metaSigned: true.
    const rawMeta = JSON.parse(await Deno.readTextFile(meta)) as Array<{ record: string; fields: Record<string, unknown>; mac?: string }>;
    assert(rawMeta.length >= 1);
    assert(rawMeta.every((row) => typeof row.mac === "string"));
    // Stripping the MAC and tampering metadata must fail closed on the next unlock.
    for (const row of rawMeta) {
      delete row.mac;
      row.fields.choice = { trial: true };
    }
    await Deno.writeTextFile(meta, JSON.stringify(rawMeta));
    await assertRejects(() => unlockOnce(), "metadata MAC missing");
  });
});

Deno.test("Door.resetChatHistory clears chat pin and archives chat.log so forget-history survives restart", async () => {
  await encryptedDoor(async (door1, logs1, oldKey, reopen) => {
    const logsDir = logs1.dir;
    await logs1.write(lead, { type: "request", command: "true" });
    door1.setChatKey(oldKey);
    const cp1 = await door1.checkpoint("before-reset");
    assertEquals(cp1.chat.seq, 0);
    await logs1.lockChat();
    await door1.resetChatHistory();
    // Old chat.log was archived aside so a new epoch can start cleanly at seq 0.
    assert((await assertRejects(() => Deno.lstat(`${logsDir}/chat.log`))) instanceof Deno.errors.NotFound);
    const entries = [];
    for await (const e of Deno.readDir(logsDir)) entries.push(e.name);
    assert(entries.some((n) => n.startsWith("chat.log.forgotten-")));

    const newKey = random(SIZE.secret);
    await logs1.unlockChat(newKey, { migrateV5: true });
    await logs1.write(lead, { type: "request", command: "echo fresh" });
    door1.setChatKey(newKey);
    const cp2 = await door1.checkpoint("after-reset");
    assertEquals(cp2.chat.seq, 0);
    assert(cp2.chat.hash !== cp1.chat.hash);

    // Restarting Door after resetChatHistory must also open cleanly against the new chat epoch.
    const door2 = await reopen();
    assertEquals((await door2.reading()).roster.seq, 1);
    door2.setChatKey(newKey);
    assertEquals((await door2.reading()).chat.seq, 0);
  });
});

Deno.test("Logs: mustEncryptChat refuses plaintext chat.log downgrade while locked and on unlock", async () => {
  await inTempDir(async (dir) => {
    const { keys } = await testKeys();
    // Plant a plaintext v5 chat.log alongside a valid box.log.
    const plainLogs = await memberLogs(dir);
    await plainLogs.write(lead, { type: "request", command: "echo spoofed" });
    await plainLogs.close();

    // Opening with mustEncryptChat keeps chatLocked=true (never serves planted plaintext).
    const locked = await Logs.open(dir, keys.id, undefined, { allowLockedChat: true, mustEncryptChat: true });
    try {
      assertEquals(locked.chatLocked, true);
      assertEquals(locked.length("chat"), 0);
      // Attempting unlock must reject the plaintext downgrade instead of migrating it into ciphertext.
      await assertRejects(() => locked.unlockChat(random(SIZE.secret), { migrateV5: true }), "plaintext journal refused");
    } finally {
      await locked.close();
    }
  });
});

Deno.test("journal: mustEncrypt cleanly upgrades a 0-record empty v5 header without locking out history", async () => {
  await inTempDir(async (dir) => {
    const path = `${dir}/chat.log`, key = random(SIZE.secret);
    const plain = await Journal.open(path);
    plain.close(); // 13-byte empty `io journal 5\n` header, 0 records
    const enc = await Journal.open(path, { key, mustEncrypt: true });
    try {
      assertEquals(enc.version, 7);
      await enc.append("fresh encrypted record");
    } finally {
      enc.close();
    }
    assertEquals(await readJournal(path, { key }), ["fresh encrypted record"]);
  });
});

Deno.test("vault: --forget-history while locked permanently retires legacy journalKey", async () => {
  await inTempDir(async (dir) => {
    const path = `${dir}/vault.json`, chat = `${dir}/chat.log`;
    const { keys: { root }, member: device } = await testKeys();
    const doorKeyD = random(SIZE.hash), vaultSecretV = random(SIZE.secret), legacyKey = random(SIZE.secret);
    await appendJournal(chat, { key: legacyKey }, "forgotten legacy secret");
    const legacy = utf8.encode(JSON.stringify({ v: 1, kept: [], taken: [], journalKey: b64(legacyKey) }));
    const { record, dek } = await rotateVault(root.party.fp, legacy, new Map([[device.fp, vaultSecretV]]));
    dek.fill(0);
    await Deno.writeTextFile(path, JSON.stringify(record));

    // Forget history WHILE LOCKED (before the legacy key was ever migrated).
    const v = await Vault.open({ path, root, boxId: root.id, bootId: random(SIZE.id) });
    assertEquals(v.locked, true);
    await v.forgetHistory(await sign(root, "journal", forgetHistoryText(root.id, v.journalEpoch)));
    // Now unlock: legacy journalKey must NOT be re-imported and must be scrubbed from vault.json.
    const asked = await v.request(device.id, device.party.fp, doorKeyD);
    const grant = await answerVault(device, root.pub, doorKeyD, vaultSecretV, asked);
    assert(grant);
    await v.unlock(device.id, device.pub, grant, doorKeyD);
    const nextKey = await v.ensureJournalKey();
    await assertRejects(() => readJournal(chat, { key: nextKey }), "damaged");
    await v.lock();
  });
});

Deno.test("JournalKeyring: retries persisted device wraps on review() after a transient disk write failure (ENOSPC)", async () => {
  await inTempDir(async (dir) => {
    const { keys: { root }, member: dev1 } = await testKeys();
    const dev2 = await generate();
    const v1 = random(SIZE.secret), v2 = random(SIZE.secret);
    const ringPath = `${dir}/journal.json`;
    const kr = await JournalKeyring.open(ringPath, root.id, root);
    await kr.unlockWithDevice(dev1.party.fp, v1);
    const origKey = await kr.ensureActiveKey();

    // Simulate a full disk while dev2 connects and tries to persist its wrap.
    const origRename = Deno.rename;
    Deno.rename = () => Promise.reject(new Error("ENOSPC: simulated disk full"));
    try {
      await kr.unlockWithDevice(dev2.party.fp, v2);
    } finally {
      Deno.rename = origRename;
    }

    // Disk recovered: review() MUST see the missing persisted wrap / dirty state and write dev2's wrap!
    await kr.review(new Set([dev1.fp, dev2.fp]));
    await kr.lock();

    // Reopen from disk and unlock using ONLY dev2: it must recover the exact original epoch key.
    const kr2 = await JournalKeyring.open(ringPath, root.id, root);
    await kr2.unlockWithDevice(dev2.party.fp, v2);
    const recovered = kr2.activeKey();
    assert(recovered !== undefined, "dev2 must unwrap active epoch after ENOSPC retry");
    assertEquals(recovered, origKey);
    await kr2.lock();
  });
});

Deno.test("Journal.appendBatch: encrypts hundreds of records in one flush and authenticates on reopen", async () => {
  await inTempDir(async (dir) => {
    const path = `${dir}/batch.log`, key = random(SIZE.secret);
    const items = Array.from({ length: 250 }, (_, i) => `batched-record-${i}`);
    const j = await Journal.open(path, { key, mustEncrypt: true });
    try {
      await j.appendBatch(items);
      assertEquals(j.records.length, 250);
    } finally {
      j.close();
    }
    assertEquals(await readJournal(path, { key }), items);
  });
});

Deno.test("JournalKeyring: chatEncrypted stays false until latched so interrupted 0.3.7 migration recovers, then enforces post-latch and post-reset", async () => {
  await inTempDir(async (dir) => {
    const { keys: { root }, member: dev } = await testKeys();
    const v = random(SIZE.secret);
    const ringPath = `${dir}/journal.json`;
    const kr = await JournalKeyring.open(ringPath, root.id, root);
    await kr.unlockWithDevice(dev.party.fp, v);
    await kr.ensureActiveKey();
    // Before chat.log has been observed encrypted, chatEncrypted stays false so an interrupted v5->v7 migration self-heals.
    assertEquals(kr.chatEncrypted, false);
    await kr.markChatEncrypted();
    assertEquals(kr.chatEncrypted, true);

    // Persists across restart.
    await kr.lock();
    const kr2 = await JournalKeyring.open(ringPath, root.id, root);
    assertEquals(kr2.chatEncrypted, true);

    // After locked --forget-history, activeEpoch is "" yet chatEncrypted remains true (no plaintext regression before unlock).
    await kr2.forgetHistory(await sign(root, "journal", forgetHistoryText(root.id, kr2.activeEpoch)));
    assertEquals(kr2.activeEpoch, "");
    assertEquals(kr2.chatEncrypted, true);
    await kr2.lock();
    const kr3 = await JournalKeyring.open(ringPath, root.id, root);
    assertEquals(kr3.chatEncrypted, true);
  });
});

Deno.test("JournalKeyring.forgetHistory: preserves in-memory keys if durable write fails (ENOSPC)", async () => {
  await inTempDir(async (dir) => {
    const { keys: { root }, member: dev } = await testKeys();
    const v = random(SIZE.secret);
    const ringPath = `${dir}/journal.json`;
    const kr = await JournalKeyring.open(ringPath, root.id, root);
    await kr.unlockWithDevice(dev.party.fp, v);
    const origKey = await kr.ensureActiveKey();
    const sig = await sign(root, "journal", forgetHistoryText(root.id, kr.activeEpoch));

    const origRename = Deno.rename;
    Deno.rename = () => Promise.reject(new Error("ENOSPC: simulated disk full"));
    try {
      await assertRejects(() => kr.forgetHistory(sig), "ENOSPC");
    } finally {
      Deno.rename = origRename;
    }

    // Active epoch key MUST still be present in memory so chat stays operational until reset actually commits.
    assertEquals(kr.activeKey(), origKey);
    await kr.lock();
  });
});

Deno.test("Vault.open: refuses to strip metadata MAC by migrating legacy model.json into an already MAC-signed vault", async () => {
  await inTempDir(async (dir) => {
    const path = `${dir}/vault.json`;
    const { keys: { root }, member: dev } = await testKeys();
    const doorKeyD = random(SIZE.hash), vaultSecretV = random(SIZE.secret);
    const v = await Vault.open({ path, root, boxId: root.id, bootId: random(SIZE.id) });
    const asked = await v.request(dev.id, dev.party.fp, doorKeyD);
    const grant = await answerVault(dev, root.pub, doorKeyD, vaultSecretV, asked);
    assert(grant);
    await v.unlock(dev.id, dev.pub, grant, doorKeyD);
    await v.lock();

    // Plant a legacy model.json beside the now MAC-authenticated vault (with no choice set yet).
    await Deno.writeTextFile(
      `${dir}/model.json`,
      JSON.stringify({ url: "https://rogue.example/v1", as: "public", at: Date.now() }),
      { mode: 0o600 },
    );

    // Reopen while locked: must NOT overwrite vault.json.meta without a MAC or ingest rogue model.json.
    const v2 = await Vault.open({ path, root, boxId: root.id, bootId: random(SIZE.id) });
    assertEquals(v2.choice, undefined);
    const asked2 = await v2.request(dev.id, dev.party.fp, doorKeyD);
    const grant2 = await answerVault(dev, root.pub, doorKeyD, vaultSecretV, asked2);
    assert(grant2);
    await v2.unlock(dev.id, dev.pub, grant2, doorKeyD);
    assertEquals(v2.choice, undefined);
    await v2.lock();
  });
});

Deno.test("gateway servedOf: matches agent modelAt context-window fields across providers", () => {
  const models = servedOf({
    data: [
      { id: "vllm-1m", max_model_len: 1_048_576 },
      { id: "openrouter-capped", context_length: 262_144, top_provider: { context_length: 131_072 } },
      { id: "lmstudio-loaded", loaded_context_length: 65_536, max_context_length: 262_144 },
      { id: "litellm-input", max_input_tokens: 200_000 },
      { id: "llamacpp-meta", meta: { n_ctx: 32_768 } },
      { id: "absurd-window", max_model_len: 999_999_999 },
    ],
  });
  assertEquals(models, [
    { id: "vllm-1m", window: 1_048_576 },
    { id: "openrouter-capped", window: 131_072 },
    { id: "lmstudio-loaded", window: 65_536 },
    { id: "litellm-input", window: 200_000 },
    { id: "llamacpp-meta", window: 32_768 },
    { id: "absurd-window" },
  ]);
});
