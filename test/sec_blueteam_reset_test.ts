// Blue-team invariant tests: a conversation that was reset (a verified, root-signed `history.reset`) is over for
// what waited in it, too.
//
// BLUE-23 (the red team's "CRYPTO-11"). The box lets go of what it holds for the agent when the history is reset
// (Agents.resetHistory), and the harness of the protocol ends the turn under way and takes a new session. A message
// that had been given to that harness and was waiting behind the turn under way was begun all the same, afterwards:
// said to the new session, and answered in the new conversation. So was one whose session was still being made when
// the reset came. And where the harness gave a message back (refused, or not used), the box put back what the
// message carried for the lead (Io's telling of the conversation so far) for the next one: after a reset, that is
// the conversation the person had put away. What waited in the box itself for an agent that was being started again,
// or that was still starting, was kept across the reset as well, and given to the agent once it was there. And a
// conversation that was being read back for a new session when the reset came was told to that session.
import { AcpHarness } from "../src/box/acp.ts";
import { Agents } from "../src/box/agents.ts";
import type { Harness, HarnessEvents } from "../src/box/harness.ts";
import { Logs } from "../src/box/logs.ts";
import { Socket } from "../src/box/sandbox.ts";
import { generate } from "../src/core/keys.ts";
import { statement } from "../src/core/log.ts";
import { assert, assertEquals } from "./assert.ts";
import { computer, lead, newBox } from "./world.ts";

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

async function until(what: () => boolean, why: string): Promise<void> {
  for (let i = 0; i < 400 && !what(); i++) await tick(5);
  assert(what(), why);
}

/** Whether a promise has settled within a moment, and how. */
function settled(p: Promise<unknown>): Promise<"done" | "failed" | "waiting"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"waiting">((r) => timer = setTimeout(() => r("waiting"), 1_000));
  return Promise.race([p.then(() => "done" as const, () => "failed" as const), late]).finally(() => clearTimeout(timer));
}

/** An agent of the protocol at the other end of the harness's socket: it answers when the test says so. */
function agent() {
  const stream = new TransformStream<string, string>();
  const reader = stream.readable.getReader(), writer = stream.writable.getWriter();
  const prompts: { id: number; session: string; text: string }[] = [];
  const held: (() => void)[] = [];
  const to = (m: unknown) => writer.write(JSON.stringify(m));
  const it = {
    prompts,
    holdSessions: false, // a session that is asked for is not made until `makeSessions`
    sessions: 0,
    closed: reader.closed,
    makeSessions: () => held.splice(0).forEach((make) => make()),
    /** Says `text` in a turn, and ends the turn. */
    answer: async (prompt: { id: number; session: string }, text: string) => {
      await to({ jsonrpc: "2.0", method: "session/update", params: { sessionId: prompt.session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      await to({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } });
    },
    socket: {
      closed: reader.closed,
      close: () => void writer.close().catch(() => {}),
      next: () => reader.read().then(({ value }) => value ?? null),
      send: (text: string) => {
        const m = JSON.parse(text);
        if (m.method === "initialize") return to({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        if (m.method === "session/new") {
          const make = () => void to({ jsonrpc: "2.0", id: m.id, result: { sessionId: `session-${++it.sessions}` } });
          it.holdSessions ? held.push(make) : make();
        } else if (m.method === "session/prompt") {
          prompts.push({ id: m.id, session: String(m.params.sessionId), text: String(m.params.prompt[0].text) });
        }
        return Promise.resolve(); // (what it is only told, such as `session/cancel`, has no answer)
      },
    } as Pick<Socket, "closed" | "close" | "next" | "send">,
  };
  return it;
}

Deno.test("acp: a message that was waiting when the history was reset is not said to the session that comes after, nor one whose session was still being made", async () => {
  const open = Socket.open, a = agent();
  Socket.open = () => Promise.resolve(a.socket as Socket);
  const said: string[] = [];
  const idle = () => Promise.resolve();
  const events: HarnessEvents = {
    say: (_agent, text) => (said.push(text), Promise.resolve()),
    delta: () => {},
    activity: idle,
    ended: idle,
    failed: (_agent, text) => (said.push(`failed: ${text}`), Promise.resolve()),
    agents: () => {},
    gone: () => {},
  };
  let epoch = "one";
  const kept = { read: () => undefined, write: () => {}, forget: () => {}, currentEpoch: () => epoch };
  const harness = new AcpHarness("http://localhost/?token=t", { box: "/host.sock", token: "t" }, { cwd: "/work", kept });
  const texts = () => a.prompts.map((p) => `${p.session}: ${p.text}`);
  try {
    await harness.start(events);
    // One message whose turn is under way, and one that waits behind it.
    const under = harness.send("lead", "BEFORE, under way"), waiting = harness.send("lead", "BEFORE, waiting");
    await until(() => a.prompts.length === 1, "the first message was not given to the agent");
    assertEquals(texts(), ["session-1: BEFORE, under way"]);

    epoch = "two";
    await harness.resetHistory();
    assertEquals(await settled(under), "done", "the turn under way was not let go at the reset");
    assertEquals(await settled(waiting), "done", "a message that waited when the history was reset is still held, or was refused");
    await tick();
    assertEquals(texts(), ["session-1: BEFORE, under way"], "a message of the conversation before the reset was said to the agent after it");

    // The conversation after the reset is a new session's, and is answered as ever.
    const after = harness.send("lead", "AFTER");
    await until(() => a.prompts.length === 2, "the first message after the reset was not given to the agent");
    assertEquals(texts()[1], "session-2: AFTER");
    await a.answer(a.prompts[1], "an answer in the new conversation");
    assertEquals(await settled(after), "done");
    assertEquals(said, ["an answer in the new conversation"]);

    // A reset that comes while a message's session is still being made: that message is of the conversation before.
    epoch = "three";
    await harness.resetHistory();
    a.holdSessions = true;
    const making = harness.send("lead", "BEFORE the second reset, its session not made yet");
    await tick();
    epoch = "four";
    await harness.resetHistory();
    a.holdSessions = false;
    a.makeSessions();
    assertEquals(await settled(making), "done", "a message whose session was being made at the reset is still held, or was refused");
    await tick();
    assertEquals(texts().length, 2, `a message of before the reset was said to a session made across it: ${texts().at(-1)}`);

    const last = harness.send("lead", "AFTER the second reset");
    await until(() => a.prompts.length === 3, "the message after the second reset was not given to the agent");
    assert(texts()[2].endsWith(": AFTER the second reset"), texts()[2]);
    assert(a.prompts[2].session !== a.prompts[1].session, "the conversation after a reset was given the session of the one before");
    await a.answer(a.prompts[2], "and one more");
    assertEquals(await settled(last), "done");
    assertEquals(said, ["an answer in the new conversation", "and one more"]);
  } finally {
    Socket.open = open;
    await harness.close();
    await a.closed;
  }
});

for (const how of ["refused", "did not use"] as const) {
  Deno.test(`agents: Io's telling of the conversation so far, carried by a message that the harness ${how}, is not put back after the history was reset`, async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-blue-reset-" });
    const keys = await newBox(), device = await generate();
    const logs = await Logs.create(dir, keys.pub);
    const add = await statement(keys.root, keys.id, { type: "device.add", key: device.pub, name: "Laptop", after: logs.roster.after });
    await logs.append("box", computer, add.text, add.sig);
    await logs.write({ kind: "you", device: device.id }, { type: "say", text: "Earlier: the project's codename is ORION" });
    await logs.write(lead, { type: "say", text: "Got it, ORION." });

    const given: { text: string; before?: string }[] = [];
    const answers: { taken: (v?: "unused") => void; refused: (e: Error) => void }[] = [];
    const harness: Harness = {
      name: "mock",
      knows: "nothing", // a new session: the first message carries the conversation so far
      start: () => Promise.resolve(),
      send: (_to, text, before) => {
        given.push({ text, before });
        return new Promise<void | "unused">((taken, refused) => answers.push({ taken, refused }));
      },
      stop: () => Promise.resolve({}),
      close: () => Promise.resolve(),
    };
    const agents = new Agents(logs, { delta: () => {}, agents: () => {}, void: () => {} });
    const error = console.error;
    console.error = () => {}; // (the box says on its own output that a message was not taken)
    try {
      await agents.attach(harness);
      agents.heard("What is the codename?");
      await until(() => given.length === 1, "the message was not given to the harness");
      assert(given[0].before?.includes("ORION"), "the premise: the first message carries the conversation so far");

      // The history is reset (as the box does it at a verified `history.reset`) while the harness still has the
      // message; only then does the harness give it back.
      agents.resetHistory();
      how === "refused" ? answers[0].refused(new Error("the session was cancelled")) : answers[0].taken("unused");
      await tick();

      agents.heard("A new conversation");
      await until(() => given.length === 2, "the message after the reset was not given to the harness");
      assertEquals(given[1].text, "A new conversation");
      assert(!JSON.stringify(given[1]).includes("ORION"), `the conversation before the reset was told to the agent after it: ${given[1].before}`);
      assertEquals(given[1].before, undefined);
      answers[1].taken();
      await tick();
    } finally {
      console.error = error;
      agents.close();
      await logs.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  });
}

/** A harness that takes what it is given, and says nothing. (`knows`: "all", its session is the one it had before.) */
function taking(start: Promise<void> = Promise.resolve(), knows: "all" | "nothing" = "all") {
  const given: string[] = [];
  const harness: Harness = {
    name: "mock",
    knows,
    start: () => start,
    send: (_to, text, before) => (given.push(before === undefined ? text : `${before}\n\n${text}`), Promise.resolve()),
    stop: () => Promise.resolve({}),
    close: () => Promise.resolve(),
  };
  return { harness, given };
}

async function withAgents(run: (agents: Agents, logs: Logs) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "io-blue-reset-" });
  const keys = await newBox(), device = await generate();
  const logs = await Logs.create(dir, keys.pub);
  const add = await statement(keys.root, keys.id, { type: "device.add", key: device.pub, name: "Laptop", after: logs.roster.after });
  await logs.append("box", computer, add.text, add.sig);
  await logs.write({ kind: "you", device: device.id }, { type: "say", text: "Earlier: the project's codename is ORION" });
  await logs.write(lead, { type: "say", text: "Got it, ORION." });
  const agents = new Agents(logs, { delta: () => {}, agents: () => {}, void: () => {} });
  try {
    await run(agents, logs);
  } finally {
    agents.close();
    await logs.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("agents: what the person wrote while their agent was being started again is not given to it after the history was reset", async () => {
  await withAgents(async (agents) => {
    const one = taking(), two = taking();
    await agents.attach(one.harness);
    assert(agents.restarting(), "the premise: an agent is attached, and is being started again");
    agents.heard("BEFORE the reset, for the agent that is being started again");
    agents.resetHistory();
    await agents.attach(two.harness);
    agents.heard("AFTER the reset");
    await until(() => two.given.includes("AFTER the reset"), "the message after the reset was not given to the agent");
    await tick();
    assertEquals(one.given, []);
    assertEquals(two.given, ["AFTER the reset"], "what waited from before the reset was given to the agent after it");
  });
});

Deno.test("agents: what came for the lead while its harness was starting is not given to it after the history was reset", async () => {
  await withAgents(async (agents) => {
    let started!: () => void;
    const slow = taking(new Promise<void>((r) => started = r));
    const attaching = agents.attach(slow.harness);
    await tick();
    agents.guest("friend", "a".repeat(64), "BEFORE the reset, from a guest", ["lead"]);
    agents.resetHistory();
    started();
    await attaching;
    agents.heard("AFTER the reset");
    await until(() => slow.given.includes("AFTER the reset"), "the message after the reset was not given to the agent");
    await tick();
    assertEquals(slow.given, ["AFTER the reset"], "what waited from before the reset was given to the agent after it");
  });
});

Deno.test("agents: a conversation that was reset while it was read back for a new session is not told to that session", async () => {
  await withAgents(async (agents, logs) => {
    const fresh = taking(Promise.resolve(), "nothing");
    // The reset comes while the conversation is being read back for the session: after its last entry was read.
    const back = logs.back.bind(logs);
    let read = 0;
    logs.back = async function* () {
      for await (const e of back()) (read++, yield e);
      agents.resetHistory();
    };
    await agents.attach(fresh.harness);
    assert(read >= 2, "the premise: the conversation was read back for the new session");
    agents.heard("AFTER the reset");
    await until(() => fresh.given.length === 1, "the message after the reset was not given to the agent");
    assert(!fresh.given[0].includes("ORION"), `the conversation before the reset was told to the new session: ${fresh.given[0].slice(0, 300)}`);
    assertEquals(fresh.given, ["AFTER the reset"]);
  });
});
