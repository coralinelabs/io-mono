// Level 2 harness support: an ACP agent, unchanged, run by the bridge (as inside the sandbox) and driven by the box's
// ACP client. Each conversation gets its own session, and its own name on the `host` tool. And what the client holds
// to when the agent is slow, silent, hostile or gone: nothing in the sandbox keeps a conversation locked.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { AcpHarness, patience } from "../src/box/acp.ts";
import type { HarnessEvents } from "../src/box/harness.ts";

function until<T>(check: () => T | undefined, ms = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const v = check();
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error("timed out"));
      setTimeout(tick, 5);
    };
    tick();
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What a harness tells whoever attached it, written down. */
function heard() {
  const said: string[] = [], deltas: string[] = [], activity: string[] = [], states: string[] = [], gone: string[] = [], ended: string[] = [], failed: string[] = [];
  const events: HarnessEvents = {
    say: (a, t, cut) => Promise.resolve(void said.push(`${a}${cut ? ` (cut: ${cut})` : ""}: ${t}`)),
    delta: (_a, t) => void deltas.push(t),
    activity: (a, t) => Promise.resolve(void activity.push(`${a}: ${t}`)),
    ended: (a, id, how) => Promise.resolve(void ended.push(`${a}: ${id} ${how}`)),
    failed: (a, t, q) => Promise.resolve(void failed.push(`${a}: ${t}${q ? ` [${q}]` : ""}`)),
    agents: (l) => void states.push(l.map((x) => `${x.name} ${x.state}`).join()),
    gone: (why) => void gone.push(why),
  };
  return { said, deltas, activity, states, gone, ended, failed, events };
}

/** The bridge, with the stand-in agent behind it, as the door would start it in the sandbox. */
async function bridge() {
  const here = (p: string) => new URL(p, import.meta.url).pathname;
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "--quiet", "--allow-net", "--allow-run", "--allow-env", here("../src/inside/acp.ts"), "--port", "0"]
      .concat(["--", Deno.execPath(), "run", "--quiet", here("./fixtures/fake-acp-agent.ts")]),
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  let url = "";
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  while (!url) url = ((await reader.read()).value ?? "").match(/http\S+/)?.[0] ?? "";
  return { url, child };
}

/** An "agent" played by hand on a WebSocket: it answers the opening calls, and `on` decides the rest. */
function played(on: (m: { id?: number; method?: string; params?: { sessionId?: string } }, socket: WebSocket) => void) {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.method === "initialize") socket.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }));
      else if (m.method === "session/new") socket.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } }));
      else on(m, socket);
    };
    return response;
  });
  return { url: `http://127.0.0.1:${server.addr.port}/?token=t`, server };
}
const tool = { box: "/run/io/host.sock", token: "t" };

Deno.test({
  name: "acp: a turn streams, tools show, permission is granted, the host tool is named per conversation, and a visit is never given it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const b = await bridge(), w = heard(), { said, deltas, activity } = w;
    const h = new AcpHarness(b.url, { box: "http://127.0.0.1:1", token: "t" });
    await h.start(w.events);
    await h.send("lead", "hello");
    assertEquals(said, ["lead: heard: hello (tool as lead, permission yes)"]);
    assert(activity.includes("lead: used ls /work"));
    assertEquals(deltas[0], "heard: ");
    // while a prompt is under way the lead is working, and idle after: said by the harness, not guessed
    assertEquals(w.states, ["lead idle", "lead working", "lead idle"]);
    await h.send("visit:abc/scout", "hi from elsewhere");
    // a visit's session has no host tool at all: another box's chat must never be able to reach the door
    assertEquals(said[1], "visit:abc/scout: heard: hi from elsewhere (tool as no host tool, permission yes)");
    // two messages at once: one turn at a time, each its own whole message
    await Promise.all([h.send("lead", "one"), h.send("lead", "two")]);
    assertEquals(said.slice(2), [
      "lead: heard: one (tool as lead, permission yes)",
      "lead: heard: two (tool as lead, permission yes)",
    ]);
    // words under a session Io never made are nobody's
    await h.send("lead", "spoof");
    assertEquals(said.length, 5);
    assert(!deltas.includes("SPOOF") && !said.some((s) => s.includes("SPOOF")), "a made-up session spoke as the lead");
    // the bridge going away is reported (the box attaches again)
    b.child.kill();
    await b.child.status;
    await until(() => w.gone.length);
    await h.close();
  },
});

Deno.test({
  name: "acp: the visits account's harness: no lead, and no session ever gets the host tool",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const b = await bridge(), w = heard();
    const h = new AcpHarness(b.url); // no tool: this is the visits account's, on a box that gave it none
    await h.start(w.events);
    assertEquals(w.states, []); // no lead here
    await h.send("visit:abc/scout", "hi");
    assertEquals(w.said, ["visit:abc/scout: heard: hi (tool as no host tool, permission yes)"]);
    await h.close();
    b.child.kill();
    await b.child.status;
  },
});

Deno.test({
  name: "acp: a call titled by its tool's name (as dsh behind ACP titles them) is said in dsh's words for that tool, the desktop's among them, any other by its title, and Io's host tool not at all; a request the model refused for its length is said in Io's words, the window too small for the agent while its session has answered nothing, the conversation too long once it has answered anything, a step of its first turn too",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const refusal = "This model's maximum context length is 16384 tokens. However, you requested 17059 tokens (12963 in the messages, 4096 in the completion). Please reduce the length of the messages or completion.";
    // (SGLang's words for an input that alone is longer than the window, as dsh behind ACP passes them on)
    const input = "Internal error: turn failed: The input (40000 tokens) is longer than the model's context length (32768 tokens).";
    let turn = 0;
    const p = played((m, socket) => {
      if (m.method !== "session/prompt") return;
      const update = (u: unknown) => socket.send(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } }));
      const refuse = (message = refusal) => socket.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message } }));
      turn++;
      // the session's first request is refused before the model answered anything
      if (turn === 1) refuse();
      else if (turn === 2) {
        update({ sessionUpdate: "tool_call", toolCallId: "c1", title: "mcp__computer__desktop", kind: "other", status: "pending", rawInput: { action: "open", app: "browser", url: "https://example.org/a/page" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
        update({ sessionUpdate: "tool_call", toolCallId: "c2", title: "mcp__computer__desktop", status: "completed", rawInput: { action: "type", text: "hello there" } });
        update({ sessionUpdate: "tool_call", toolCallId: "c3", title: "mcp__computer__desktop", status: "completed", rawInput: { action: "look" } });
        update({ sessionUpdate: "tool_call", toolCallId: "c4", title: "bash", status: "completed", rawInput: { command: "npm test" } });
        update({ sessionUpdate: "tool_call", toolCallId: "c5", title: "Read notes.md", status: "completed" });
        update({ sessionUpdate: "tool_call", toolCallId: "c6", title: "mcp__io__host", status: "completed", rawInput: { command: "ls" } });
        refuse();
      } else if (turn === 3) {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }));
      } else refuse(input);
    });
    const w = heard(), h = new AcpHarness(p.url, tool);
    try {
      await h.start(w.events);
      await h.send("lead", "open the page").catch(() => {});
      assertEquals(w.failed, [
        `lead: The model's window is too small for this agent to work at all: it holds 16,384 tokens, and the agent asks for 17,059 (12,963 of what it sends, 4,096 kept for the answer) before it has answered anything. It needs a model with a larger window, so this was not answered. [${refusal}]`,
      ]);
      // a turn in which the model answered with steps, and was refused after them: what it sent had grown by them, so
      // the conversation is what is too long, in the session's first answered turn as in any after
      await h.send("lead", "open the page").catch(() => {});
      assertEquals(w.activity, ["lead: Opened example.org", "lead: Typed “hello there”", "lead: Looked at the desktop", "lead: Ran npm test", "lead: used Read notes.md"]);
      assertEquals(w.failed.at(-1), `lead: The conversation has become too long for the model (its window holds 16,384 tokens, and this request came to 17,059), so this was not answered. [${refusal}]`);
      await h.send("lead", "again");
      await h.send("lead", "and once more").catch(() => {});
      assertEquals(w.failed.at(-1), `lead: The conversation has become too long for the model (its window holds 32,768 tokens, and this request came to 40,000), so this was not answered. [${input}]`);
    } finally {
      await h.close();
      await p.server.shutdown();
    }
  },
});

Deno.test("acp: a conversation is given the tools its kind has: this box's own the host tool and the desktop (on bare metal, which has no desktop, the host tool alone), a visit the visited box's shared folder; never the other's, and none where none was given", async () => {
  // an agent that answers every call and notes what each new session was given
  const given: { servers: { name: string; args: string[]; env: { name: string; value: string }[] }[] }[] = [];
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data)), answer = (result: unknown) => socket.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
      if (m.method === "initialize") answer({ protocolVersion: 1 });
      else if (m.method === "session/new") (given.push({ servers: m.params.mcpServers }), answer({ sessionId: `s${given.length}` }));
      else if (m.method === "session/prompt") answer({ stopReason: "end_turn" });
    };
    return response;
  });
  const url = `http://127.0.0.1:${server.addr.port}/?token=t`, visit = "visit:THEIRBOX/scout";
  const env = (s: (typeof given)[number]["servers"][number]) => Object.fromEntries(s.env.map((e) => [e.name, e.value]));
  // the person's own agent's harness: its own conversation has the door, and a conversation of another box's never does
  const home = new AcpHarness(url, { box: "/run/io/host.sock", token: "main-token" });
  await home.start(heard().events);
  await home.send("lead", "hi");
  await home.send(visit, "hi");
  await home.close();
  assertEquals(given.map((g) => g.servers.length), [2, 0]);
  assertEquals(env(given[0].servers[0]), { IO_BOX: "/run/io/host.sock", IO_TOKEN: "main-token", IO_AGENT: "lead" });
  assert(given[0].servers[0].args.includes("--allow-net=unix:/run/io/host.sock"));
  // (the desktop, by its own tool at the socket only the person's own agent opens, as the dsh recipe gives it)
  const desk = given[0].servers[1] as { name: string; command?: string; args: string[] };
  assertEquals([desk.name, desk.command, desk.args.at(-1)], ["computer", "/opt/io/deno", "/opt/io/desktop.ts"]);
  assert(["net=unix:", "read=", "write="].every((p) => desk.args.includes(`--allow-${p}/run/io-desktop/desktop.sock`)), JSON.stringify(desk.args));
  // on bare metal the workspace has no desktop: its tool is not attached, and no call of the agent's waits on it
  given.length = 0;
  const metal = new AcpHarness(url, { box: "/run/io/host.sock", token: "main-token" }, { desktop: false });
  await metal.start(heard().events);
  await metal.send("lead", "hi");
  await metal.close();
  assertEquals(given.map((g) => g.servers.map((s) => s.name)), [["io"]]);
  // the visits account's harness: a visit has the visited box's shared folder, under its own name, and no door
  given.length = 0;
  const away = new AcpHarness(url, { abroad: "/run/io/shared.sock", token: "visits-token" });
  await away.start(heard().events);
  await away.send(visit, "hi");
  await away.send("lead", "hi").catch(() => {});
  await away.close();
  // (the visits account's harness has no conversation of this box's own: one is made only because it was asked for)
  const tooled = given.filter((g) => g.servers.length);
  assertEquals([given.length, tooled.length, given[0].servers.length], [2, 1, 1], "only the visit's conversation is given a tool");
  assertEquals(env(tooled[0].servers[0]), { IO_ABROAD: "/run/io/shared.sock", IO_TOKEN: "visits-token", IO_AGENT: visit });
  assert(tooled[0].servers[0].args.includes("--allow-net=unix:/run/io/shared.sock") && !JSON.stringify(given).includes("host.sock"));
  // and a harness that was given no tool gives none
  given.length = 0;
  const bare = new AcpHarness(url);
  await bare.start(heard().events);
  await bare.send(visit, "hi");
  await bare.close();
  assertEquals(given.map((g) => g.servers.length), [0]);
  await server.shutdown();
});

Deno.test("acp: a stop of the agent says how many messages waited for their turn (its programs are the door's to end, and its turn with them: nothing is cancelled here); a prompt the agent refuses before it sends anything is not taken, so whoever gave it keeps what it carried, and the session counts as one that knows the conversation only once a prompt that carried it was taken", async () => {
  let prompts = 0, cancels = 0;
  // an agent that takes a prompt and never answers (a model server that hangs does the same)
  const agent = played((m) => m.method === "session/prompt" ? prompts++ : m.method === "session/cancel" && cancels++);
  try {
    const w = heard(), h = new AcpHarness(agent.url, tool);
    await h.start(w.events);
    void h.send("lead", "one").catch(() => {}), void h.send("lead", "two").catch(() => {}), void h.send("lead", "three").catch(() => {});
    await until(() => prompts === 1);
    assertEquals(await h.stop("lead"), { unread: 2 });
    assertEquals(cancels, 0);
    await h.close();
  } finally {
    await agent.server.shutdown();
  }
  // the first prompt of a new session, refused outright: the send fails, said in the conversation (Said); the next,
  // which carries the conversation again, is taken, and only then is the session one that knows it
  let first = true;
  const told: string[] = [];
  const refusing = played((m, socket) => {
    if (m.method !== "session/prompt") return;
    const p = m as unknown as { id: number; params: { sessionId: string; prompt: { text: string }[] } };
    told.push(p.params.prompt[0].text);
    if (first) return (first = false, socket.send(JSON.stringify({ jsonrpc: "2.0", id: p.id, error: { code: -32603, message: "the model provider returned 503" } })));
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: p.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Miso" } } } }));
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: p.id, result: { stopReason: "end_turn" } }));
  });
  let kept: { session: string; told: boolean } | undefined;
  const memory = { read: () => kept, write: (session: string, t: boolean) => void (kept = { session, told: t }), forget: () => void (kept = undefined) };
  try {
    const w = heard(), h = new AcpHarness(refusing.url, tool, { kept: memory });
    await h.start(w.events);
    assertEquals([h.knows, kept], ["nothing", { session: "s1", told: false }]);
    await assertRejects(() => h.send("lead", "What is my cat called?", "[Io] the conversation"), "refused");
    assertEquals(kept, { session: "s1", told: false });
    assertEquals(w.failed, ["lead: The agent's software reported an error, so this was not answered. [the model provider returned 503]"]);
    await h.send("lead", "Try again: what is my cat called?", "[Io] the conversation");
    assertEquals(told, ["[Io] the conversation\n\nWhat is my cat called?", "[Io] the conversation\n\nTry again: what is my cat called?"]);
    assertEquals(kept, { session: "s1", told: true });
    assertEquals(w.said, ["lead: Miso"]);
    await h.close();
  } finally {
    await refusing.server.shutdown();
  }
});

Deno.test("acp: an agent that stops giving any sign of life in a turn is not waited on", async () => {
  const saved = { ...patience };
  Object.assign(patience, { silent: 150, stop: 50 });
  const agent = played(() => {});
  try {
    const w = heard(), h = new AcpHarness(agent.url, tool);
    await h.start(w.events);
    await h.send("lead", "hello?");
    assertEquals(w.failed, ["lead: The agent gave no sign of life, and did not end its turn when told: Io starts it again."]);
    await until(() => w.gone.length);
  } finally {
    Object.assign(patience, saved);
    await agent.server.shutdown();
  }
});

Deno.test("acp: when the agent's connection drops, every message it had not answered fails, those that waited too, and its owner is told", async () => {
  // the sandbox's program restarts while it works on one message and two more wait
  const agent = played((m, socket) => m.method === "session/prompt" && setTimeout(() => socket.close(), 50));
  const w = heard(), h = new AcpHarness(agent.url, tool);
  await h.start(w.events);
  const sent = ["first", "second", "third"].map((t) => h.send("lead", t).then(() => "answered", (e) => e.message));
  assertEquals(await Promise.all(sent), ["the agent went away", "the agent went away", "the agent went away"]);
  assertEquals(w.gone, ["the connection to the agent closed"]);
  await assertRejects(() => h.send("lead", "later"), "went away"); // and a call made after it fails at once
  await agent.server.shutdown();
});

Deno.test("acp: what the agent sends is taken one message at a time, the next when the last is stored; one too large ends the connection unread", async () => {
  // 500 steps at once, then a message of 5 MiB
  const agent = played((m, socket) => {
    if (m.method !== "session/prompt") return;
    for (let i = 0; i < 500; i++) socket.send(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", title: `step ${i}` } } }));
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", title: "x".repeat(5 << 20) } } }));
  });
  const w = heard(), steps: string[] = [];
  let storing = 0, most = 0;
  // storing a step takes a moment: the next one is not handed over meanwhile
  w.events.activity = async (_a, t) => {
    most = Math.max(most, ++storing);
    await sleep(1);
    steps.push(t);
    storing--;
  };
  const h = new AcpHarness(agent.url, tool);
  await h.start(w.events);
  await assertRejects(() => h.send("lead", "go"), "went away");
  assertEquals(most, 1);
  assertEquals(steps.length, 500);
  assertEquals(steps.at(-1), "used step 499");
  assertEquals(w.gone, ["the agent sent a message larger than Io takes"]);
  await agent.server.shutdown();
});

Deno.test("acp: the lead is given the session it had before where the agent can load one, and a new one where it cannot; a tool call is a step that ends as the agent says, or with its turn; a cancelled turn's words are a message that was cut off, and a turn that ended short is said in Io's words", async () => {
  // an agent that says it can load a session; while it loads it says the past again, which is not new
  const calls: string[] = [], prompts: string[] = [];
  let loads = true, reason = "end_turn";
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    const say = (m: unknown) => socket.send(JSON.stringify({ jsonrpc: "2.0", ...m as Record<string, unknown> }));
    const update = (sessionId: string, update: unknown) => say({ method: "session/update", params: { sessionId, update } });
    let prompt: number | undefined;
    socket.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.method) calls.push(m.method);
      if (m.method === "initialize") say({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: loads } } });
      else if (m.method === "session/load") {
        update(m.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "WHAT WAS SAID BEFORE" } });
        if (m.params.sessionId === "s-old") say({ id: m.id, result: {} });
        else say({ id: m.id, error: { code: -32002, message: "no such session" } });
      } else if (m.method === "session/new") say({ id: m.id, result: { sessionId: "s-new" } });
      else if (m.method === "session/prompt") {
        prompts.push(m.params.prompt[0].text);
        const sid = m.params.sessionId;
        if (reason !== "end_turn") return say({ id: m.id, result: { stopReason: reason } });
        prompt = m.id;
        update(sid, { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls /work", status: "pending" });
        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" });
        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" });
        update(sid, { sessionUpdate: "tool_call", toolCallId: "t2", title: "sleep 90" });
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "half an" } });
        // (the turn is cancelled by the agent's own side: what was said is cut off, and the open call ends with it)
        setTimeout(() => say({ id: prompt, result: { stopReason: "cancelled" } }), 20);
      }
    };
    return response;
  });
  const url = `http://127.0.0.1:${server.addr.port}/?token=t`;
  let kept: { session: string; told: boolean } | undefined = { session: "s-old", told: true };
  const memory = { read: () => kept, write: (session: string, told: boolean) => void (kept = { session, told }), forget: () => void (kept = undefined) };
  try {
    const w = heard(), h = new AcpHarness(url, tool, { kept: memory });
    await h.start(w.events);
    assertEquals([h.knows, kept?.session, calls.includes("session/new")], ["all", "s-old", false]);
    await h.send("lead", "go");
    // what it said while it loaded is not new; the tool call that failed says so; the one that was open ends as its turn
    // did; and what was said is a message that was cut off
    assertEquals(w.deltas, ["half an"]);
    assertEquals(w.activity, ["lead: used ls /work", "lead: used sleep 90"]);
    assertEquals(w.ended, ["lead: t1 failed", "lead: t2 stopped"]);
    assertEquals(w.said, ["lead (cut: stopped): half an"]);
    assertEquals(w.failed, []);
    await h.close();
    // an agent that cannot load one (or has that session no more): a new session, whose name is kept, and which is
    // told what was said, ahead of its first message; a turn that ends at the model's limit is said to have
    loads = false, reason = "max_tokens", calls.length = 0;
    const w2 = heard(), h2 = new AcpHarness(url, tool, { kept: memory });
    await h2.start(w2.events);
    assertEquals([h2.knows, kept, calls.includes("session/load")], ["nothing", { session: "s-new", told: false }, false]);
    await h2.send("lead", "what did I say?", "[Io] before: teal");
    assertEquals([prompts.at(-1), kept], ["[Io] before: teal\n\nwhat did I say?", { session: "s-new", told: true }]);
    assertEquals(w2.failed, ["lead: An answer was cut short: the model reached its limit for one answer."]);
    await h2.close();
    // and one that says it can, of a session it has no more: a new one all the same
    loads = true, kept = { session: "s-gone", told: true }, calls.length = 0;
    const h3 = new AcpHarness(url, tool, { kept: memory });
    await h3.start(heard().events);
    assertEquals([h3.knows, kept?.session, calls.filter((c) => c.startsWith("session/"))], ["nothing", "s-new", ["session/load", "session/new"]]);
    await h3.close();
    // and one it loads that was made and never given a message knows nothing: it is told the conversation
    kept = { session: "s-old", told: false }, calls.length = 0;
    const h4 = new AcpHarness(url, tool, { kept: memory });
    await h4.start(heard().events);
    assertEquals([h4.knows, kept?.session, calls.filter((c) => c.startsWith("session/"))], ["nothing", "s-old", ["session/load"]]);
    await h4.close();
  } finally {
    await server.shutdown();
  }
});

Deno.test({
  name: "acp: a session taken up again that had answered something is one whose conversation can be too long, at its first prompt after the start too; one that had only taken a message is not, and what it answers then is kept with it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const refusal = "Internal error: turn failed: This model's maximum context length is 32768 tokens. However, you requested 33000 tokens (24808 in the messages, 8192 in the completion).";
    let refuses = true;
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      const say = (m: unknown) => socket.send(JSON.stringify({ jsonrpc: "2.0", ...m as Record<string, unknown> }));
      socket.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data));
        if (m.method === "initialize") say({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        else if (m.method === "session/load") say({ id: m.id, result: {} });
        else if (m.method === "session/prompt" && refuses) say({ id: m.id, error: { code: -32603, message: refusal } });
        else if (m.method === "session/prompt") {
          say({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls /work", status: "completed" } } });
          say({ id: m.id, error: { code: -32603, message: refusal } });
        }
      };
      return response;
    });
    const url = `http://127.0.0.1:${server.addr.port}/?token=t`;
    let kept: { session: string; told: boolean; answered?: boolean } | undefined;
    const memory = { read: () => kept, write: (session: string, told: boolean, answered?: boolean) => void (kept = { session, told, ...(answered ? { answered } : {}) }), forget: () => void (kept = undefined) };
    try {
      for (const [had, says] of [[{ session: "s-old", told: true, answered: true }, "The conversation has become too long for the model"], [{ session: "s-old", told: true }, "The model's window is too small for this agent to work at all"]] as const) {
        kept = { ...had };
        const w = heard(), h = new AcpHarness(url, tool, { kept: memory });
        await h.start(w.events);
        assertEquals(h.knows, "all");
        await h.send("lead", "go on").catch(() => {});
        assert(w.failed.at(-1)!.startsWith(`lead: ${says}`), `${JSON.stringify(had)}: ${w.failed.at(-1)}`);
        if (!("answered" in had)) {
          // and once it answers with a step, that is kept with the session, for the start after
          refuses = false;
          await h.send("lead", "go on").catch(() => {});
          assert(w.failed.at(-1)!.startsWith("lead: The conversation has become too long for the model"), w.failed.at(-1));
          for (let i = 0; i < 100 && !kept?.answered; i++) await new Promise((r) => setTimeout(r, 10));
          assertEquals(kept, { session: "s-old", told: true, answered: true });
        }
        await h.close();
      }
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("acp: more messages than a conversation holds are refused, in words, not queued without end", async () => {
  const agent = played(() => {});
  const w = heard(), h = new AcpHarness(agent.url, tool);
  await h.start(w.events);
  const sent = Array.from({ length: 9 }, (_, i) => h.send("lead", `message ${i}`).then(() => "taken", (e) => e.message));
  assertEquals(await sent[8], "too many messages are waiting for this conversation");
  await h.close();
  assertEquals((await Promise.all(sent)).slice(0, 8), Array(8).fill("the agent went away"));
  await agent.server.shutdown();
});
