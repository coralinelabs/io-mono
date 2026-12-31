// Unified security and PR review regression suite covering storage resets, desktop control,
// harness replay & ACP restore safety, Studio run-token preservation, Gateway SSRF/trial bounds,
// Windows Zip Slip, boot-lifetime stop replay, env hardening, delegation sanitization, and UTF-8 line caps.
import { AcpHarness } from "../src/box/acp.ts";
import { Agents } from "../src/box/agents.ts";
import { Delegations } from "../src/box/delegate.ts";
import { DshHarness } from "../src/box/dsh.ts";
import { type Harness, type HarnessEvents, keptSession } from "../src/box/harness.ts";
import { Journal } from "../src/box/journal.ts";
import { Logs } from "../src/box/logs.ts";
import { clip, Socket } from "../src/box/sandbox.ts";
import { within } from "../src/box/wait.ts";
import { b64, CONTROL, random, utf8 } from "../src/core/bytes.ts";
import { fpOf, generate, sign } from "../src/core/keys.ts";
import { Chat, makeEntry, parseEntry, Roster, spell, statement } from "../src/core/log.ts";
import { SIZE } from "../src/core/suite.ts";
import { type ScreenFrame, stopText } from "../src/core/wire.ts";
import { doorClient } from "../src/door/socket.ts";
import { clock } from "../src/exec/door.ts";
import { TrialAsker } from "../src/exec/trial.ts";
import { runTask } from "../src/inside/agent.ts";
import { ENV_OWN } from "../src/inside/env.ts";
import { filesHandler } from "../src/inside/files.ts";
import { lines } from "../src/inside/lines.ts";
import { serve as serveScreen } from "../src/inside/screen.ts";
import { Gateway, nameQuestion } from "../src/net/gateway.ts";
import { MemoryStore, Trial, trialSettings } from "../src/relay/trial.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { memoryBox } from "./boxworld.ts";
import { doorWorld } from "./doorworld.ts";
import { computer, genesisOf, lead, newBox } from "./world.ts";

// The desktop's service takes a person's call only with the person's token (src/inside/screen.ts): this process
// stands in for a service that was given one, so that the calls below, which carry it, are the person's.
if (!Deno.env.get("IO_PERSON_TOKEN")) Deno.env.set("IO_PERSON_TOKEN", "test");

const quietShow = { delta: () => {}, agents: () => {}, void: () => {} };

async function chatEntries(logs: Logs) {
  const out = [];
  for (let i = 0; i < logs.length("chat"); i++) {
    const raw = logs.record("chat", i);
    if (raw) out.push(await parseEntry(raw));
  }
  return out;
}

async function inTempDir(run: (dir: string) => Promise<void> | void) {
  const dir = await Deno.makeTempDir({ prefix: "io-sec-" });
  try {
    await run(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("Logs.open: missing or unreadable chat.epoch never archives valid post-reset chat.log, while genuinely stale chat.log is archived", async () => {
  await inTempDir(async (dir) => {
    const keys = await newBox(), chatKey = random(32);
    const logs = await Logs.create(dir, keys.pub, { chatKey });
    await logs.write(lead, { type: "say", text: "pre-reset message" });
    const r6 = await statement(keys.root, keys.id, { type: "rules", v: 6 });
    await logs.append("box", computer, r6.text, r6.sig);
    const resetStmt = await statement(keys.root, keys.id, { type: "history.reset", n: 1, after: logs.roster.after, at: Date.now() });
    const resetEntry = await logs.append("box", computer, resetStmt.text, resetStmt.sig);
    await logs.unlockChat(chatKey, { migrateV5: true });
    await logs.write(lead, { type: "say", text: "post-reset-1" });
    await logs.write(lead, { type: "say", text: "post-reset-2" });
    await logs.close();

    // 1. Delete chat.epoch after valid post-reset messages were already written: Logs.open must keep chat.log and repair chat.epoch.
    await Deno.remove(`${dir}/chat.epoch`);
    const reopened = await Logs.open(dir, keys.id, undefined, { chatKey });
    try {
      assertEquals(reopened.length("chat"), 2);
      assertEquals((await chatEntries(reopened)).map((e) => e.body.type === "say" ? e.body.text : ""), ["post-reset-1", "post-reset-2"]);
      assertEquals((await Deno.readTextFile(`${dir}/chat.epoch`)).trim(), resetEntry.hash);
    } finally {
      await reopened.close();
    }

    // 2. Unreadable chat.epoch (permission error) must throw rather than archiving newer messages.
    if (Deno.uid() !== 0) {
      await Deno.chmod(`${dir}/chat.epoch`, 0o000);
      try {
        await assertRejects(() => Logs.open(dir, keys.id, undefined, { chatKey }));
      } finally {
        await Deno.chmod(`${dir}/chat.epoch`, 0o600);
      }
      const stillThere = await Logs.open(dir, keys.id, undefined, { chatKey });
      try {
        assertEquals(stillThere.length("chat"), 2);
      } finally {
        await stillThere.close();
      }
    }

    // 3. Genuinely interrupted reset (chat.log still chained to the old origin and chat.epoch missing): must archive and reset.
    await Deno.remove(`${dir}/chat.epoch`);
    await Deno.remove(`${dir}/chat.log`);
    const oldChat = await Chat.create(keys.id);
    const oldEntry = await makeEntry(oldChat.head, 0, lead, spell({ type: "say", text: "stale-pre-reset" }));
    const staleJournal = await Journal.open(`${dir}/chat.log`, { key: chatKey });
    try {
      await staleJournal.append(oldEntry.raw);
    } finally {
      staleJournal.close();
    }
    const recovered = await Logs.open(dir, keys.id, undefined, { chatKey });
    try {
      assertEquals(recovered.length("chat"), 0);
      assertEquals((await Deno.readTextFile(`${dir}/chat.epoch`)).trim(), resetEntry.hash);
      const archives = Array.from(Deno.readDirSync(dir)).filter((e) => e.name.startsWith("chat.log.forgotten-1-"));
      assert(archives.length >= 1, "stale pre-reset chat.log should be archived");
    } finally {
      await recovered.close();
    }
  });
});

Deno.test("Roster.apply(history.reset) rebases retained guests' since to 0 so they read post-reset messages", async () => {
  const keys = await newBox(), guestBox = await newBox(), dev = await generate();
  const r = await Roster.create(keys.id);
  const g = await makeEntry(r.head, 0, { kind: "box" }, spell(genesisOf(keys.pub)));
  await r.apply(g);
  const addDev = await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "Laptop", after: r.after });
  await r.apply(await makeEntry(r.head, 1, computer, addDev.text, addDev.sig));
  const inv = await statement(dev, keys.id, { type: "guest.add", box: guestBox.id, key: guestBox.daemon.pub, agent: "scout", from: 42, after: r.after });
  await r.apply(await makeEntry(r.head, 2, { kind: "you", device: dev.id }, inv.text, inv.sig));
  assertEquals(r.guests.get(`${guestBox.id}/scout`)?.since, 42);

  const r6 = await statement(keys.root, keys.id, { type: "rules", v: 6 });
  await r.apply(await makeEntry(r.head, 3, computer, r6.text, r6.sig));
  const reset = await statement(keys.root, keys.id, { type: "history.reset", n: 1, after: r.after, at: Date.now() });
  await r.apply(await makeEntry(r.head, 4, computer, reset.text, reset.sig));
  assertEquals(r.guests.get(`${guestBox.id}/scout`)?.since, 0);
});

Deno.test("keptSession binds session.json to chatEpoch and ignores stale or mismatched epoch writes", async () => {
  await inTempDir((dir) => {
    const path = `${dir}/session.json`;
    let epoch: string | undefined = undefined;
    const kept = keptSession(path, "dsh", () => epoch);

    // Pre-reset legacy write (no epoch) is readable while epoch is undefined.
    kept.write("s-pre", true, true, "");
    assertEquals(kept.read(), { session: "s-pre", told: true, answered: true });

    // Once history.reset advances epoch, pre-reset session must NOT be returned.
    epoch = "E".repeat(86);
    assertEquals(kept.read(), undefined);

    // A late in-flight write from the old epoch must be ignored.
    kept.write("s-pre", true, true, "");
    assertEquals(kept.read(), undefined);

    // Writing under the new epoch succeeds and is readable.
    kept.write("s-post", true, false, epoch);
    assertEquals(kept.read(), { session: "s-post", told: true, answered: false });

    // Advancing to a second reset invalidates s-post too.
    epoch = "F".repeat(86);
    assertEquals(kept.read(), undefined);
  });
});

Deno.test("doorClient.journalEncrypted fails closed on refused or malformed Door replies", async () => {
  await inTempDir(async (dir) => {
    const sock = `${dir}/mock-door.sock`;
    const listener = Deno.listen({ transport: "unix", path: sock });
    const replies = [
      JSON.stringify({ refused: "door busy" }) + "\n",
      JSON.stringify({ ok: true }) + "\n",
      JSON.stringify({ encrypted: true }) + "\n",
    ];
    const serving = (async () => {
      try {
        for (const reply of replies) {
          const c = await listener.accept();
          const buf = new Uint8Array(4096);
          await c.read(buf);
          await c.write(utf8.encode(reply));
          c.close();
        }
      } catch { /* listener closed */ }
    })();
    try {
      const link = doorClient(sock);
      await assertRejects(() => link.journalEncrypted!(), "door busy");
      await assertRejects(() => link.journalEncrypted!(), "the door did not confirm chat encryption state");
      assertEquals(await link.journalEncrypted!(), true);
    } finally {
      listener.close();
      await serving;
    }
  });
});

Deno.test("screen ownership: second viewer cannot steal control or release first viewer's hold", async () => {
  const world = await memoryBox();
  const url = new URL("http://127.0.0.1/");
  url.searchParams.set("token", Deno.env.get("IO_PERSON_TOKEN") ?? "test");
  const screenInputs: string[] = [];
  world.box.inside.at("screen", url.href);
  world.box.inside.program("screen").call = async (path, options) => {
    if (path === "/input" && typeof options?.body === "string") screenInputs.push(options.body);
    const response = path !== "/input"
      ? new Response(null, { status: 204 })
      : await serveScreen(new Request(new URL(path, url), options), true);
    return { status: response.status, headers: response.headers, body: await response.bytes() };
  };
  try {
    const d1 = await world.device("viewer-a"), d2 = await world.device("viewer-b");
    const aNext = Promise.withResolvers<ScreenFrame | string>();
    let bNext = Promise.withResolvers<ScreenFrame | string>();
    const clientA = await world.open(d1, {}, { screen: (f) => aNext.resolve(f), error: (w) => aNext.resolve(w) });
    const clientB = await world.open(d2, {}, { screen: (f) => bNext.resolve(f), error: (w) => bNext.resolve(w) });
    await clientA.watchScreen();
    await clientB.watchScreen();

    // Viewer A takes control.
    await clientA.screenInput({ type: "take" });
    const grantedA = await within(aNext.promise, 3000);
    assert(typeof grantedA !== "string" && grantedA.title === "granted");
    assertEquals(screenInputs, ['{"type":"take"}']);

    // Viewer B tries to take control: must be refused without forwarding to screen.ts.
    await clientB.screenInput({ type: "take" });
    const refusedB = await within(bNext.promise, 3000);
    assert(typeof refusedB === "string" && refusedB.includes("another device is controlling the desktop"), String(refusedB));
    assertEquals(screenInputs, ['{"type":"take"}']);

    // Viewer B sends a click: also refused without forwarding.
    bNext = Promise.withResolvers<ScreenFrame | string>();
    await clientB.screenInput({ type: "click", x: 10, y: 20 });
    const refusedClick = await within(bNext.promise, 3000);
    assert(typeof refusedClick === "string" && refusedClick.includes("another device is controlling the desktop"));

    // Viewer B sends release (e.g. from refusal cleanup): must be ignored so Viewer A keeps its hold!
    await clientB.screenInput({ type: "release" });
    await new Promise((r) => setTimeout(r, 80));
    assertEquals(screenInputs, ['{"type":"take"}'], "non-owner release must not reach screen.ts");

    // Viewer A releases control -> forwarded to screen.ts -> Viewer B can now take control.
    await clientA.screenInput({ type: "release" });
    await new Promise((r) => setTimeout(r, 80));
    assertEquals(screenInputs, ['{"type":"take"}', '{"type":"release"}']);

    bNext = Promise.withResolvers<ScreenFrame | string>();
    await clientB.screenInput({ type: "take" });
    const grantedB = await within(bNext.promise, 3000);
    assert(typeof grantedB !== "string" && grantedB.title === "granted");

    await clientB.screenInput({ type: "release" });
    clientA.close();
    clientB.close();
  } finally {
    await world.done();
  }
});

Deno.test("Agents + DshHarness: /goal, /compact, and /plan do not consume one-shot replay before the first real prompt", async () => {
  await inTempDir(async (dir) => {
    const keys = await newBox(), dev = await generate();
    const logs = await Logs.create(dir, keys.pub);
    const add = await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "Laptop", after: logs.roster.after });
    await logs.append("box", computer, add.text, add.sig);
    await logs.write({ kind: "you", device: dev.id }, { type: "say", text: "Earlier context: project codename is ORION" });
    await logs.write(lead, { type: "say", text: "Got it, ORION." });

    const received: { to: string; text: string; before?: string }[] = [];
    const mockHarness: Harness = {
      name: "mock-dsh",
      knows: "nothing",
      consumesReplay: (to, text) => DshHarness.prototype.consumesReplay.call(undefined, to, text),
      start: () => Promise.resolve(),
      send: (to, text, before) => {
        received.push({ to, text, before });
        return Promise.resolve(text.startsWith("/") ? "unused" as const : undefined);
      },
      stop: () => Promise.resolve({}),
      close: () => Promise.resolve(),
    };
    const agents = new Agents(logs, quietShow);
    try {
      await agents.attach(mockHarness);
      agents.heard("/goal");
      agents.heard("/compact");
      agents.heard("/plan off");
      agents.heard("What is the project codename?");
      for (let i = 0; i < 40 && received.length < 4; i++) await new Promise((r) => setTimeout(r, 25));
      assertEquals(received.length, 4);
      assertEquals(received[0].before, undefined);
      assertEquals(received[1].before, undefined);
      assertEquals(received[2].before, undefined);
      assert(received[3].before?.includes("ORION"), `expected replay on first real prompt, got: ${received[3].before}`);
    } finally {
      agents.close();
      await logs.close();
    }
  });
});

Deno.test("ACP restore: falls back from unsupported session/resume (-32601) to session/load, classifies error.data, preserves once on transient -32603, and recovers on 2nd consecutive failure", async () => {
  const open = Socket.open;
  const runCase = async (
    mode: "fallback-load" | "transient-once" | "transient-twice" | "missing-in-data",
    sessionId: string,
  ) => {
    const calls: string[] = [];
    const stream = new TransformStream<string, string>();
    const reader = stream.readable.getReader(), writer = stream.writable.getWriter();
    const socket: Pick<Socket, "closed" | "close" | "next" | "send"> = {
      closed: reader.closed,
      close: () => void writer.close(),
      next: () => reader.read().then(({ value }) => value ?? null),
      send: (text: string) => {
        const m = JSON.parse(text);
        if (m.method) calls.push(m.method);
        let answer: Record<string, unknown>;
        if (m.method === "initialize") answer = { result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} }, loadSession: true } } };
        else if (m.method === "session/resume") {
          answer = mode === "fallback-load"
            ? { error: { code: -32601, message: "method not found" } }
            : mode === "missing-in-data"
            ? { error: { code: -32603, message: "Internal error", data: { details: "session not found" } } }
            : { error: { code: -32603, message: "storage temporarily busy" } };
        } else if (m.method === "session/load") answer = { result: {} };
        else if (m.method === "session/new") answer = { result: { sessionId: "recovered-fresh" } };
        else answer = { result: { stopReason: "end_turn" } };
        return writer.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...answer }));
      },
    };
    Socket.open = () => Promise.resolve(socket as Socket);
    const saved = { session: sessionId, told: true, answered: true };
    const kept = { read: () => saved, write: (session: string) => { saved.session = session; }, forget: () => {} };
    const harness = new AcpHarness("http://localhost/?token=t", { box: "/host.sock", token: "t" }, { kept, cwd: "/work" });
    const idle = () => Promise.resolve();
    const events: HarnessEvents = { say: idle, delta: () => {}, activity: idle, ended: idle, failed: idle, agents: () => {}, gone: () => {} };
    try {
      if (mode === "fallback-load") {
        await harness.start(events);
        assertEquals(calls, ["initialize", "session/resume", "session/load"]);
        assertEquals(saved.session, sessionId);
        assertEquals(harness.knows, "all");
        await harness.resetHistory();
        assertEquals(harness.knows, "nothing");
      } else if (mode === "missing-in-data") {
        await harness.start(events);
        assertEquals(calls, ["initialize", "session/resume", "session/new"]);
        assertEquals(saved.session, "recovered-fresh");
      } else if (mode === "transient-once") {
        await assertRejects(() => harness.start(events), "storage temporarily busy");
        assertEquals(calls, ["initialize", "session/resume"], "first transient error must preserve saved session");
        assertEquals(saved.session, sessionId);
      } else {
        // Second consecutive unclassified -32603 on the same saved session falls back cleanly so the agent never stalls forever.
        await harness.start(events);
        assertEquals(calls, ["initialize", "session/resume", "session/new"]);
        assertEquals(saved.session, "recovered-fresh");
      }
    } finally {
      Socket.open = open;
      await harness.close();
      await reader.closed;
    }
  };
  await runCase("fallback-load", "saved-fallback");
  await runCase("missing-in-data", "saved-missing-data");
  await runCase("transient-once", "saved-transient");
  await runCase("transient-twice", "saved-transient");
});

Deno.test("inside/agent ACP runTask preserves saved session on transient -32603 and falls back to session/load on -32601", async () => {
  await inTempDir(async (dir) => {
    const script = `${dir}/mock_acp.ts`;
    await Deno.writeTextFile(
      script,
      `const mode = Deno.env.get("MODE");
const dec = new TextDecoder(), enc = new TextEncoder();
const out = (o: unknown) => Deno.stdout.writeSync(enc.encode(JSON.stringify(o) + "\\n"));
let buf = "";
for await (const chunk of Deno.stdin.readable) {
  buf += dec.decode(chunk);
  for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} }, loadSession: true } } });
    else if (m.method === "session/resume") {
      if (mode === "transient") out({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "disk busy" } });
      else out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not offered" } });
    } else if (m.method === "session/load") out({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "session/new") out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fresh-bad" } });
    else if (m.method === "session/prompt") {
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "restored ok" } } } });
      out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
}
`,
    );
    const kept: string[] = [];
    const transient = await runTask({
      way: { protocol: "acp", command: [Deno.execPath(), "run", "--quiet", "--allow-env", script] },
      task: "continue",
      session: "orig-session",
      cwd: dir,
      env: { MODE: "transient", IO_BARE_METAL: "1" },
      transcript: { line: () => {} },
      told: () => {},
      keep: (s) => kept.push(s),
      stop: new AbortController().signal,
    });
    assertEquals(transient.how, "failed");
    assertEquals(kept, [], "transient error must not overwrite saved session");

    const fallback = await runTask({
      way: { protocol: "acp", command: [Deno.execPath(), "run", "--quiet", "--allow-env", script] },
      task: "continue",
      session: "orig-session",
      cwd: dir,
      env: { MODE: "fallback", IO_BARE_METAL: "1" },
      transcript: { line: () => {} },
      told: () => {},
      keep: (s) => kept.push(s),
      stop: new AbortController().signal,
    });
    assertEquals(fallback.how, "done");
    assertEquals(fallback.session, "orig-session");
    assertEquals(fallback.answer, "restored ok");
  });
});

Deno.test("Agents.close() still flushes newly queued encrypted owed.json", async () => {
  await inTempDir(async (dir) => {
    const keys = await newBox(), dev = await generate();
    const logs = await Logs.create(dir, keys.pub);
    const add = await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "Laptop", after: logs.roster.after });
    await logs.append("box", computer, add.text, add.sig);
    const owedKey = random(32);
    const agents = new Agents(logs, quietShow);
    await agents.unlockOwed(owedKey);
    // Attach a harness whose start() stays pending so heard() queues into #early and triggers async encrypted #saveOwed().
    const hanging: Harness = {
      name: "slow",
      start: () => new Promise(() => {}),
      send: () => Promise.resolve(),
      stop: () => Promise.resolve({}),
      close: () => Promise.resolve(),
    };
    void agents.attach(hanging).catch(() => {});
    agents.heard("please remember this across restart", undefined, "said-hash-1");
    agents.close(); // immediately close before async aead2Seal finishes
    await new Promise((r) => setTimeout(r, 150));
    const stat = await Deno.stat(`${dir}/owed.json`).catch(() => undefined);
    assert(stat && stat.size > 0, "encrypted owed.json must be flushed even if close() runs immediately after queueing");
    await logs.close();
  });
});

Deno.test("Gateway blocks DNS rebinding on visited relays, allows LAN/host DNS on door-pinned relay, blocks private DNS on non-loopback trial, and caps trialKey response body", async () => {
  await inTempDir(async (dir) => {
    // 1. Named places DNS returning private IP (192.168.1.50 for pinned relay, 127.0.0.1 for visited relay).
    const relayEcho = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const relayPort = (relayEcho.addr as Deno.NetAddr).port;
    const echoLoop = (async () => {
      for await (const c of relayEcho) {
        await c.write(utf8.encode("pinned-ok"));
        c.close();
      }
    })().catch(() => {});

    const dnsServer = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const dnsPort = (dnsServer.addr as Deno.NetAddr).port;
    const dnsLoop = (async () => {
      for await (const c of dnsServer) {
        const buf = new Uint8Array(512);
        const n = await c.read(buf);
        if (!n || n < 14) { c.close(); continue; }
        const q = buf.subarray(2, 2 + ((buf[0] << 8) | buf[1]));
        const qStr = new TextDecoder("latin1").decode(q);
        const octets = qStr.includes("home") ? [192, 168, 1, 50] : [127, 0, 0, 1];
        const ans = new Uint8Array([...q, 0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...octets]);
        ans[2] = 0x81;
        ans[3] = 0x80;
        ans[7] = 1;
        await c.write(new Uint8Array([ans.length >> 8, ans.length & 255, ...ans]));
        c.close();
      }
    })().catch(() => {});

    const dialedIps: string[] = [];
    const gw = new Gateway({
      names: { hostname: "127.0.0.1", port: dnsPort },
      own: new Set(["198.51.100.7"]),
      lookup: () => Promise.resolve(["127.0.0.1", "10.0.0.5"]),
      dial: (ip) => (dialedIps.push(ip), { hostname: "127.0.0.1", port: relayPort }),
    });
    const sock = `${dir}/daemon.sock`;
    const srv = gw.serve(sock, "daemon", [
      { hostname: "relay.home.lan", port: 443, pinned: true },
      { hostname: "evil.relay.example", port: 443 },
    ]);
    try {
      // Visited relay resolving to 127.0.0.1 must be refused.
      const qEvil = nameQuestion("evil.relay.example")!;
      const c1 = await Deno.connect({ transport: "unix", path: sock });
      await c1.write(new Uint8Array([...utf8.encode(`dns ${qEvil.length}\n`), ...qEvil]));
      await c1.read(new Uint8Array(512));
      c1.close();

      const c2 = await Deno.connect({ transport: "unix", path: sock });
      await c2.write(utf8.encode("tcp 127.0.0.1 443\n"));
      const got = await c2.read(new Uint8Array(3));
      c2.close();
      assertEquals(got, null, "loopback IP resolved via visited-relay DNS must be refused");
      assertEquals(dialedIps, []);

      // Door-pinned relay hostname resolving to RFC1918 LAN IP (192.168.1.50) must STILL work!
      const qPinned = nameQuestion("relay.home.lan")!;
      const c3 = await Deno.connect({ transport: "unix", path: sock });
      await c3.write(new Uint8Array([...utf8.encode(`dns ${qPinned.length}\n`), ...qPinned]));
      await c3.read(new Uint8Array(512));
      c3.close();

      const c4 = await Deno.connect({ transport: "unix", path: sock });
      await c4.write(utf8.encode("tcp 192.168.1.50 443\n"));
      const okBuf = new Uint8Array(32);
      const okLen = await c4.read(okBuf);
      c4.close();
      assert(okLen !== null && new TextDecoder().decode(okBuf.subarray(0, okLen)).startsWith("ok\n"), "pinned relay resolving to LAN IP must succeed");
      assertEquals(dialedIps, ["192.168.1.50"]);

      // 2. Non-loopback trial URL resolving to private IP must be refused by #toModel(..., "public").
      let trialDialed = false;
      const said: string[] = [];
      const gwTrial = new Gateway({
        model: { base: "https://trial.evil.example/relay/model", later: true, trial: true },
        lookup: () => Promise.resolve(["127.0.0.1", "169.254.169.254"]),
        dial: () => (trialDialed = true, undefined),
        said: (l) => said.push(l),
      });
      await gwTrial.trialKey('{"name":"test","at":1,"sig":"s"}');
      assertEquals(trialDialed, false, "non-loopback trial URL must never dial private/loopback IPs");
      assert(said.some((l) => l.startsWith("trial no 0 ")), said.join("\n"));
      await gwTrial.close();

      // 3. Oversized (>64 KiB) trialKey JSON response is capped cleanly without accepting a key.
      const bigServer = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, () =>
        new Response(JSON.stringify({ key: "k".repeat(32), until: Date.now() + 86_400_000, pad: "A".repeat(128 * 1024) }), {
          headers: { "content-type": "application/json" },
        }));
      const saidBig: string[] = [];
      const gwBig = new Gateway({
        model: { base: `http://127.0.0.1:${bigServer.addr.port}/relay/model`, later: true, trial: true },
        said: (l) => saidBig.push(l),
      });
      try {
        await gwBig.trialKey('{"name":"big","at":1,"sig":"s"}');
        assert(saidBig.some((l) => l.startsWith("trial no 200 ")), `oversized trial /key reply must be rejected: ${saidBig.join("\n")}`);
      } finally {
        await gwBig.close();
        await bigServer.shutdown();
      }
    } finally {
      srv.close();
      await gw.close();
      dnsServer.close();
      relayEcho.close();
      await Promise.all([dnsLoop, echoLoop]);
    }
  });
});

Deno.test("files buildZip sanitizes backslash/control names against Windows Zip Slip and handles collisions", async () => {
  await inTempDir(async (dir) => {
    const work = `${dir}/work`, sub = `${work}/proj`;
    await Deno.mkdir(sub, { recursive: true });
    await Deno.writeTextFile(`${sub}/..\\..\\evil.txt`, "pwn");
    await Deno.writeTextFile(`${sub}/.._.._evil.txt`, "legit");
    const handler = filesHandler("tok", { work, map: true });
    const req = (path: string) => new Request(`http://files${path}`, { headers: { authorization: "Bearer tok" } });
    const zRes = await handler(req("/zip?path=/work/proj"));
    assertEquals(zRes.status, 200);
    const meta = await zRes.json() as { zip: string; size: number };
    const chunkRes = await handler(req(`/chunk?path=${encodeURIComponent(meta.zip)}&offset=0&len=${meta.size}`));
    assertEquals(chunkRes.status, 200);
    const { data } = await chunkRes.json() as { data: string };
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    // The entries' names, as each entry's own header and the directory give them (what an unpacker reads): not the
    // archive's bytes as text. Among those is each file's time, and its upper byte is a backslash (0x5C) from 11:32
    // to 11:39 UTC every day, as the date's lower byte is on each 28 February and 28 October.
    const view = new DataView(bytes.buffer), names: string[] = [];
    for (let i = 0; i + 46 <= bytes.length; i++) {
      const sig = view.getUint32(i, true);
      if (sig === 0x04034b50) names.push(new TextDecoder().decode(bytes.subarray(i + 30, i + 30 + view.getUint16(i + 26, true))));
      else if (sig === 0x02014b50) names.push(new TextDecoder().decode(bytes.subarray(i + 46, i + 46 + view.getUint16(i + 28, true))));
    }
    assertEquals(names.length, 4, "two entries, each named in its own header and in the directory");
    assert(!names.some((n) => n.includes("\\")), "zip archive must never contain backslashes in entry names");
    assert(!names.some((n) => n.split("/").includes("..")), "zip archive must never contain .. segments");
    assert(names.includes("proj/.._.._evil.txt"), "legitimate sanitized entry must be present");
    assert(names.includes("proj/.._.._evil.txt_1"), "colliding sanitized entry must be disambiguated");
  });
});

Deno.test("Door.authorizeStop rejects replay of a stop nonce even past 5 minutes within the same boot", async () => {
  await inTempDir(async (dir) => {
    const w = await doorWorld(dir);
    const door = w.door;
    const realUp = clock.up;
    let fakeUp = 100_000;
    clock.up = () => fakeUp;
    try {
      const boot = b64(door.bootId);
      const nonce = b64(random(SIZE.id));
      const sig = await sign(w.laptop, "stop", stopText(w.box.id, "lead", nonce, boot));
      const frame = { t: "stop" as const, id: 1, target: "lead", nonce, boot, sig };
      await door.authorizeStop(w.laptop.id, frame);
      // Advance monotonic uptime by 10 minutes (> old 5-minute TTL) and replay the same stop frame.
      fakeUp += 10 * 60_000;
      await assertRejects(() => door.authorizeStop(w.laptop.id, frame), "invalid or repeated stop request");
    } finally {
      clock.up = realUp;
      w.close();
    }
  });
});

Deno.test("ENV_OWN refuses dangerous dynamic-loader, runtime, git, TLS, and proxy variables", () => {
  for (const dangerous of [
    "DYLD_INSERT_LIBRARIES",
    "LD_PRELOAD",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "DENO_DIR",
    "DENO_CERT",
    "GIT_SSH_COMMAND",
    "SSL_CERT_FILE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "ZDOTDIR",
  ]) {
    assert(ENV_OWN.has(dangerous), `${dangerous} must be in ENV_OWN`);
  }
});

Deno.test("delegate strips bidi/control chars from steps and answers, lines enforces UTF-8 byte cap, TrialAsker clamps 409 timestamp, Trial blocks duplicate proof, clip is well-formed", async () => {
  // 1. UTF-8 byte cap in lines()
  const fourByte = "😀".repeat(20); // 40 UTF-16 code units, 80 UTF-8 bytes
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(utf8.encode(`${fourByte}\nok\n`));
      c.close();
    },
  });
  const got: string[] = [];
  for await (const l of lines(stream, 60)) got.push(l);
  assertEquals(got, ["ok"], "line exceeding max UTF-8 bytes (even if < max UTF-16 code units) must be dropped");

  // 2. clip() always yields well-formed Unicode even when input has lone surrogates.
  assert(clip("hello\ud800world", 100).isWellFormed());
  assert(clip("a".repeat(60) + "\ud83d\ude00" + "b".repeat(60), 100).isWellFormed());

  // 3. TrialAsker clamps hostile future 409 timestamp.
  await inTempDir(async (dir) => {
    const root = await generate();
    const asker = new TrialAsker({ name: "mara", names: "https://names.example" }, root, `${dir}/trial.json`);
    const sent: string[] = [];
    asker.through((line) => sent.push(line));
    const tenYearsAhead = Date.now() + 10 * 365 * 24 * 3600_000;
    asker.heard(`trial no 409 ${JSON.stringify({ at: tenYearsAhead, error: "replay" })}`);
    await new Promise((r) => setTimeout(r, 80));
    assert(sent.length >= 1, "should retry with clamped timestamp");
    const body = JSON.parse(sent[0].slice("trial ".length)) as { at: number };
    assert(body.at <= Date.now() + 11 * 60_000, `409 timestamp must be clamped, got ${body.at}`);
  });

  // 4. Trial rejects duplicate in-flight proof messages on the same origin socket.
  let closedCode = 0;
  const sock = { send: () => {}, close: (code?: number) => { closedCode = code ?? 1000; } };
  const notes = new Map<typeof sock, { at: number; host: string; challenge: string; key?: string; most?: number; ready?: boolean; gone?: boolean }>();
  notes.set(sock, { at: Date.now(), host: "relay.example", challenge: "c" });
  const originKey = await generate();
  const trial = new Trial({
    settings: trialSettings({ model: "m", context: 2048, answer: 1024, tokens: 10, minute: 1, atOnce: 1, all: 10, origins: [await fpOf(originKey.pub)] }),
    store: new MemoryStore(),
    sockets: {
      add: (s, n) => void notes.set(s, n),
      note: (s) => notes.get(s),
      keep: (s, n) => void notes.set(s, n),
      list: () => [...notes.keys()],
    },
  });
  const proof = JSON.stringify({ v: 5, origin: originKey.pub, most: 2, sig: b64(random(64)) });
  await Promise.all([trial.message(sock, proof), trial.message(sock, proof)]);
  assertEquals(closedCode, 4400, "duplicate concurrent proof frame must close with 4400");

  // 5. Delegations sanitizes bidi overrides and ANSI controls in steps and child answers.
  await inTempDir(async (dir) => {
    const keys = await newBox();
    const logs = await Logs.create(dir, keys.pub);
    const del = new Delegations(logs, {
      dir,
      door: async (_task, onLine) => {
        await onLine(JSON.stringify({ step: "s1", text: "Checked \u202eevil.txt", path: "/shared/\u202eok.txt" }));
        await onLine(JSON.stringify({ ended: "s1", how: "done", note: "ok\x1b[31m" }));
        await onLine(JSON.stringify({ end: { how: "done", answer: "hi\u202e\x1b[31mthere", length: 14, files: [] } }));
        return { exit: 0 };
      },
      show: () => {},
      owe: () => {},
    });
    try {
      const reply = await del.delegate("lead", { agent: "worker", task: "check", cwd: "/shared" });
      assert(reply.includes("Its answer:\nhithere\n[its answer was 14 characters; the first 7 are above, and all of it is in the transcript]\n[end of worker's answer]"), reply);
      assert(!CONTROL.test(reply), "delegation reply must not retain bidi/ANSI controls");
      const entries = await chatEntries(logs);
      assert(entries.some((e) => e.body.type === "step" && e.body.text === "Checked evil.txt" && e.body.path === undefined), "step with bidi must be sanitized and recorded cleanly");
    } finally {
      await logs.close();
    }
  });
});
