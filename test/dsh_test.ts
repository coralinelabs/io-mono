// deno-lint-ignore-file no-explicit-any -- parses JSON from another program, shapes as documented
// The dsh adapter against a stand-in that speaks dsh 0.4.0-rc.1's API: /connect and its cookie, unary calls,
// streams on /api/remote.mux, the lead's session and a worker in its catalog. This checks the adapter's half of the
// contract; it is not a substitute for running it against a real dsh (see DESIGN.md).
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { DshHarness } from "../src/box/dsh.ts";

/**
 * `hold`: from the second reading of the workers on, the call is taken and never answered (a dsh that hangs, or means
 * it). `gone`: it has no session of the name it is asked about (it was installed anew). `quiet`: a prompt is taken and
 * nothing is answered by itself (the test says what dsh reports, event by event).
 */
function fakeDsh(o: { memory?: boolean; stateError?: string; empty?: boolean; hold?: boolean; gone?: boolean; quiet?: boolean; queue?: { id: string; rpcId?: string }[]; reminders?: { id: string; title: string; status: string }[]; goneReminder?: string } = {}) {
  const calls: { method: string; args: any }[] = [];
  const streams = new Map<string, { endpoint: string; args: any }>();
  const opened: string[] = [], openedAt: number[] = []; // (what was opened over the mux, and how many calls had been made then)
  const held: Request[] = [];
  let ws: Pick<WebSocket, "send"> | undefined, projections = 0, made = 0;
  const catalog: { id: string; name: string; mode: string }[] = [];
  const send = (streamId: string, value: unknown) => ws?.send(JSON.stringify({ type: "item", streamId, value }));
  const toFollowers = (session: string, value: unknown) => {
    for (const [id, s] of streams) {
      const a = s.args.request?.address;
      if (s.endpoint === "session/follow" && (a?.sessionId === session || a?.childSessionId === session)) {
        send(id, value);
      }
    }
  };
  const changed = () => {
    for (const [id, s] of streams) if (s.endpoint === "session/observeProjections") send(id, { type: "projection" });
  };
  let seq = 0;
  /** One event of a session's, as dsh reports it to whoever follows; and text as it streams. */
  const event = (session: string, type: string, data: unknown) => toFollowers(session, { type: "event", event: { type, seq: ++seq, data } });
  const frame = (session: string, frame: unknown) => toFollowers(session, { type: "assistant-stream", frame });
  const delta = (session: string, text: string, attemptId?: string) => frame(session, { type: "chunk", attemptId, chunk: { type: "text-delta", index: 0, text } });
  /** The jobs a session has, as dsh lists them whole. */
  const rows = (session: string, jobs: unknown[]) => {
    for (const [id, s] of streams) if (s.endpoint === "job/list" && s.args.request?.sessionId === session) send(id, { type: "rows", jobs });
  };
  const reply = (session: string, text: string) => {
    for (const piece of [text.slice(0, 3), text.slice(3)]) delta(session, piece);
    toFollowers(session, { type: "event", event: { type: "tool/call", seq: ++seq, data: { name: "bash", arguments: JSON.stringify({ command: "npm test", description: "Run the tests" }) } } });
    toFollowers(session, {
      type: "event",
      event: { type: "assistant/message", seq: ++seq, data: { message: { content: [{ type: "text", text }] } } },
    });
    toFollowers(session, { type: "event", event: { type: "turn/end", seq: ++seq, data: { reason: { kind: "completed" } } } });
  };
  const receive = (text: string) => {
    const f = JSON.parse(text);
    if (f.type === "cancel") streams.delete(f.streamId);
    if (f.type !== "open") return;
    streams.set(f.streamId, { endpoint: f.endpoint, args: f.payload.args });
    (opened.push(f.endpoint), openedAt.push(calls.length));
    // (a snapshot with a record that carries no number: nothing a stream says may silence what follows)
    if (f.endpoint === "session/follow") send(f.streamId, { type: "snapshot", records: [{ event: {} }, {}], cursor: 0 });
    if (f.endpoint === "session/observeProjections") send(f.streamId, { type: "ready" });
  };
  const handle = async (req: Request) => {
    const url = new URL(req.url);
    if (url.pathname === "/connect") {
      if (url.searchParams.get("token") !== "T0KEN" || url.searchParams.get("interactions") !== "none") return new Response("no", { status: 401 });
      return new Response(null, {
        status: 302,
        headers: { location: "./api/remote.mux", "set-cookie": "dsh-auth-x=v2.ok; Path=/" },
      });
    }
    if (req.headers.get("cookie") !== "dsh-auth-x=v2.ok") return new Response("no cookie", { status: 401 });
    if (url.pathname === "/api/remote.mux") {
      const up = Deno.upgradeWebSocket(req);
      ws = up.socket;
      up.socket.onmessage = (ev) => receive(ev.data);
      return up.response;
    }
    const body = await req.json();
    const method = url.pathname.slice(5), args = body.payload.args;
    calls.push({ method, args });
    const ok = (value: unknown) =>
      Response.json({ type: "server-response", rpcId: body.rpcId, result: { ok: true, value } });
    if (method === "session/create") return ok({ sessionId: made++ ? `s-lead-${made}` : "s-lead" });
    // dsh's own commands (dsh-commands' execute): a known one answers what came of it; an unknown one, nothing
    if (method === "commands/execute") {
      const line = String(args.line);
      if (line === "/compact") return ok({ commandId: "cmd-1", result: { kind: "success", text: o.empty ? "No compactable history yet." : "Compacted 7 history items (~883 tokens)." } });
      if (line === "/goal") return ok({ commandId: "cmd-2", result: { kind: "success", text: "Goal\nStatus: paused\nObjective: Ship" } });
      if (/^\/goal (pause|resume|clear|edit )/i.test(line)) return ok({ commandId: "cmd-2", result: { kind: "success", text: "Goal updated." } });
      if (line.startsWith("/goal ")) return ok({ commandId: "cmd-2", result: { kind: "error", text: "A goal is already active.\nUse /goal clear first." } });
      if (line === "/plan" || line.startsWith("/plan ")) return ok({ commandId: "cmd-3", result: { kind: "success", text: line === "/plan off" ? "Plan mode off." : "Plan mode on." } });
      return Response.json({ type: "server-response", rpcId: body.rpcId, result: { ok: true } });
    }
    if (method === "session/state" && o.queue) return ok({ cursor: 0, active: true, running: true, queue: o.queue, pendingInput: [] });
    if (method === "session/state" && (o.gone || o.stateError)) return Response.json({ type: "server-response", rpcId: body.rpcId, result: { ok: false, error: { code: o.stateError ?? "session/not-found", message: "no such session" } } });
    if (method === "session/prompt" && o.quiet) return ok({ accepted: true });
    if (method === "schedule/list") return ok({ items: o.reminders ?? [], total: o.reminders?.length ?? 0 });
    if (method === "schedule/edit") {
      const id = args.request.id;
      return ok(id === o.goneReminder ? { id, code: "schedule_not_found" } : { id, deleted: true });
    }
    if (method === "session/projections") {
      // (held for as long as the caller holds on: it is let go when the caller gives the call up)
      if (o.hold && projections++ > 0) return (held.push(req), await new Promise<Response>((r) => req.signal.addEventListener("abort", () => r(new Response(null)))));
      return ok({ kind: "sequenced", asOfSeq: 0, values: { subagentCatalog: catalog } });
    }
    if (method === "session/prompt") {
      const text = args.request.content[0].text as string;
      if (text.includes("hire")) (catalog.push({ id: "s-tests", name: "tests", mode: "continuable" }), changed());
      if (text.includes("let go")) (catalog.length = 0, changed());
      setTimeout(() => reply("s-lead", `lead heard: ${text}`), 5);
      return ok({ accepted: true });
    }
    if (method === "subagents/prompt") {
      setTimeout(() => reply("s-tests", `tests heard: ${args.request.content[0].text}`), 5);
      return ok({ messageId: "m1" });
    }
    return ok({ accepted: true });
  };
  const flood = (n: number) => {
    for (let i = 0; i < n; i++) changed();
  };
  const end = (streamId: string) => ws?.send(JSON.stringify({ type: "end", streamId }));
  const timeouts: (number | undefined)[] = [];
  const common = { calls, streams, opened, openedAt, held, flood, event, frame, delta, rows, catalog, end, timeouts };
  // Exercise the real HTTP and WebSocket transport in the Linux integration suite.
  if (!o.memory && Deno.permissions.querySync({ name: "net", host: "127.0.0.1" }).state === "granted") {
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, handle);
    return { ...common, url: `http://127.0.0.1:${server.addr.port}/?token=T0KEN`, server };
  }
  // The same RPC and mux fixture in-process, including the deadline passed to the transport.
  const controller = new AbortController();
  let feed!: ReadableStreamDefaultController<string>;
  const reader = new ReadableStream<string>({ start(controller) { feed = controller; } }).getReader();
  const connection: Exclude<ConstructorParameters<typeof DshHarness>[0], string> = {
    token: "T0KEN",
    async call(path, options) {
      if (path === "/api/commands/execute") timeouts.push(options?.ms);
      const r = await handle(new Request("http://localhost" + path, { ...options, signal: controller.signal }));
      return { status: r.status, headers: r.headers, body: await r.bytes() };
    },
    socket() {
      ws = { send: (text) => feed.enqueue(String(text)) };
      return Promise.resolve({
        send: (text) => Promise.resolve(receive(text)),
        next: () => reader.read().then((r) => r.value ?? null),
      });
    },
    end() { controller.abort(); ws = undefined; void reader.cancel(); },
  };
  return { ...common, url: connection, server: { shutdown: () => reader.cancel() } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.test({
  name: "dsh adapter: the person's /clear is a new session of dsh's (the one before let go of and no longer followed, the new one kept as told); /compact and /goal run as dsh's own commands, never as a prompt; other \"/\" words are a message",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dsh = fakeDsh({ quiet: true }), kept: unknown[] = [], steps: string[] = [], ends: string[] = [];
    const h = new DshHarness(dsh.url, { cwd: "/work", kept: { read: () => undefined, write: (session, told, answered) => void kept.push([session, told, answered]), forget: () => {} } });
    const nothing = () => Promise.resolve();
    await h.start({
      say: nothing, delta: () => {}, failed: nothing, agents: () => {}, gone: () => {},
      activity: (a, t, _p, id) => Promise.resolve(void steps.push(`${a}: ${t}${id ? "" : " (no end)"}`)),
      ended: (a, _id, how, note) => Promise.resolve(void ends.push(`${a}: ${how}${note ? ` (${note})` : ""}`)),
    });
    const follows = () => [...dsh.streams.values()].filter((s) => s.endpoint === "session/follow").map((s) => s.args.request.address.sessionId);
    assertEquals(follows(), ["s-lead"]);
    await h.send("lead", "/clear");
    assertEquals(dsh.calls.filter((c) => c.method === "session/create").length, 2);
    // the session before: its goal cleared, its turn cancelled, its queue read to be emptied, and no longer followed
    assert(dsh.calls.some((c) => c.method === "commands/execute" && c.args.agentId === "s-lead" && c.args.line === "/goal clear"));
    assert(dsh.calls.some((c) => c.method === "session/cancel" && c.args.request.sessionId === "s-lead"));
    await until(() => follows().join() === "s-lead-2" ? true : undefined);
    assertEquals(kept.at(-1), ["s-lead-2", true, false]); // (after a restart it is given back, and told nothing of before)
    assertEquals([steps.at(-1), ends.at(-1)], ["lead: Started fresh", "lead: done"]);
    assert(!dsh.calls.some((c) => c.method === "session/prompt"), "a /clear is no prompt");

    // (a message that comes while a /clear makes its new session is given to that session, after it)
    await Promise.all([h.send("lead", "/clear"), h.send("lead", "right after")]);
    assertEquals(dsh.calls.filter((c) => c.method === "session/prompt").map((c) => [c.args.request.sessionId, c.args.request.content[0].text]), [["s-lead-3", "right after"]]);
    dsh.calls.splice(dsh.calls.findIndex((c) => c.method === "session/prompt"), 1);
    await h.send("lead", "/compact");
    const compact = dsh.calls.findLast((c) => c.method === "commands/execute")!;
    assertEquals(compact.args, { agentId: "s-lead-3", line: "/compact", submittedAttachments: [] });
    assertEquals([steps.at(-1), ends.at(-1)], ["lead: Requested conversation compaction", "lead: done (Compacted 7 history items (~883 tokens).)"]);
    // a goal dsh does not take: its first line, quietly, on the step
    await h.send("lead", "/goal  write the release notes ");
    assertEquals(dsh.calls.findLast((c) => c.method === "commands/execute")!.args.line, "/goal  write the release notes");
    assertEquals([steps.at(-1), ends.at(-1)], ["lead: Set the goal", "lead: failed (A goal is already active.)"]);
    await h.send("lead", "/plan");
    assertEquals(dsh.calls.findLast((c) => c.method === "commands/execute")!.args.line, "/plan");
    assertEquals([steps.at(-1), ends.at(-1)], ["lead: Entered plan mode", "lead: done (Plan mode on.)"]);
    await h.send("lead", "/plan off");
    assertEquals(dsh.calls.findLast((c) => c.method === "commands/execute")!.args.line, "/plan off");
    assertEquals([steps.at(-1), ends.at(-1)], ["lead: Left plan mode", "lead: done (Plan mode off.)"]);
    await h.send("lead", "/plan ship rev5");
    assertEquals(dsh.calls.findLast((c) => c.method === "commands/execute")!.args.line, "/plan ship rev5");
    assertEquals([steps.at(-1), ends.at(-1)], ["lead: Entered plan mode", "lead: done (Plan mode on.)"]);
    assert(!dsh.calls.some((c) => c.method === "session/prompt"), "a command is never given to the model as words");
    await h.send("lead", "/goal");
    assertEquals(steps.at(-1), "lead: Looked at the goal");
    // a "/" that is not one of these is a message like any other
    for (const text of ["/usr/bin is full", "/goals", "/compact now"]) await h.send("lead", text);
    assertEquals(dsh.calls.filter((c) => c.method === "session/prompt").map((c) => c.args.request.content[0].text), ["/usr/bin is full", "/goals", "/compact now"]);
    assertEquals(dsh.calls.filter((c) => c.method === "session/prompt").map((c) => c.args.request.sessionId), ["s-lead-3", "s-lead-3", "s-lead-3"]);
    await h.close();
    await dsh.server.shutdown();
  },
});

function until<T>(check: () => T | undefined, ms = 3000): Promise<T> {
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

Deno.test({
  name: "dsh adapter: lead, streaming, activity, a worker addressed directly and forgotten when it leaves, working and idle, stop",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dsh = fakeDsh();
    const said: string[] = [], deltas: string[] = [], activity: string[] = [], lead: string[] = [];
    let agents: string[] = [];
    const h = new DshHarness(dsh.url, { cwd: "/work" });
    await h.start({
      say: (a, t) => Promise.resolve(void said.push(`${a}: ${t}`)),
      delta: (_a, t) => void deltas.push(t),
      activity: (a, t, p) => Promise.resolve(void activity.push(`${a}: ${t}${p ? ` (${p})` : ""}`)),
      ended: () => Promise.resolve(),
      failed: () => Promise.resolve(),
      agents: (l) => (agents = l.map((x) => x.name), void lead.push(l[0].state)),
      gone: () => {},
    });
    assertEquals(dsh.calls[0], { method: "session/create", args: { request: { cwd: "/work" } } });
    await h.send("lead", "hello");
    await until(() => said.includes("lead: lead heard: hello"));
    assertEquals(deltas.join(""), "lead heard: hello");
    assert(activity.includes("lead: Ran npm test"), activity.join(" | "));
    // working while its prompt is under way, idle when its turn has ended: said by the harness, not guessed
    await until(() => lead.at(-1) === "idle");
    assertEquals(lead, ["idle", "working", "idle"]);

    await h.send("lead", "hire a tester");
    await until(() => agents.includes("lead/tests"));
    await h.send("lead/tests", "is it green?");
    await until(() => said.includes("lead/tests: tests heard: is it green?"));
    const direct = dsh.calls.find((c) => c.method === "subagents/prompt")!;
    assertEquals(direct.args.request.childSessionId, "s-tests");
    assertEquals(direct.args.request.delivery, "steer");

    // (a stop is the door's: the adapter only lets go of what dsh keeps, and cancels and interrupts nothing)
    await h.stop("lead/tests");
    assert(!dsh.calls.some((c) => c.method === "subagents/interruptByUser" || c.method === "session/cancel"));
    // a worker that left is no longer listed, and its streams are ended (what it says, and the jobs it has running)
    const followed = dsh.streams.size;
    await h.send("lead", "let go of the tester");
    await until(() => !agents.includes("lead/tests"));
    await until(() => dsh.streams.size === followed - 2);
    await h.close();
    await dsh.server.shutdown();
  },
});

Deno.test({
  name: "dsh adapter: however many changes dsh announces, one reading of its workers is under way at a time, and closing ends it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dsh = fakeDsh({ hold: true });
    let gone = "";
    const h = new DshHarness(dsh.url, { cwd: "/work" });
    const nothing = () => Promise.resolve();
    await h.start({ say: nothing, delta: () => {}, activity: nothing, ended: nothing, failed: nothing, agents: () => {}, gone: (why) => gone = why });
    dsh.flood(3000); // each one used to start a call of its own, with no deadline and no way to end it
    await until(() => dsh.held.length === 1);
    await new Promise((r) => setTimeout(r, 300));
    assertEquals(dsh.calls.filter((c) => c.method === "session/projections").length, 2); // the one at start, and one for all 3,000
    await h.close();
    await until(() => dsh.held[0].signal.aborted); // nothing of the attachment is left open behind it
    await until(() => gone);
    await dsh.server.shutdown();
  },
});

/** What the adapter tells whoever attached it, written down in the order it came. */
function written() {
  const all: string[] = [];
  const events = {
    say: (a: string, t: string, cut?: string) => Promise.resolve(void all.push(`${a} says${cut ? ` (cut: ${cut})` : ""}: ${t}`)),
    delta: (a: string, t: string) => void all.push(`${a} writes: ${t}`),
    activity: (a: string, t: string, p?: string, id?: string) => Promise.resolve(void all.push(`${a} step${id ? ` ${id}` : ""}: ${t}${p ? ` (${p})` : ""}`)),
    ended: (a: string, id: string, how: string, note?: string) => Promise.resolve(void all.push(`${a} ended ${id}: ${how}${note ? ` (${note})` : ""}`)),
    failed: (a: string, t: string, q?: string) => Promise.resolve(void all.push(`${a} failed: ${t}${q ? ` [${q}]` : ""}`)),
    agents: () => {},
    gone: () => {},
  };
  return { all, events };
}

Deno.test("dsh adapter: a retry resets just the superseded preview before the next delta in the same step", async () => {
  const dsh = fakeDsh({ quiet: true }), w = written(), h = new DshHarness(dsh.url);
  try {
    await h.start({ ...w.events, reset: (name) => void w.all.push(`${name} reset`) });
    await until(() => dsh.streams.size === 3);
    const session = "s-lead", step = { turn: 1, step: 1 };
    dsh.event(session, "turn/start", { turn: 1 });
    dsh.frame(session, { type: "start", attemptId: "a", ...step });
    dsh.delta(session, "discard", "a");
    dsh.event(session, "assistant/attempt", step);
    dsh.frame(session, { type: "end", attemptId: "a", outcome: { kind: "committed", eventType: "assistant/attempt", seq: 2 } });
    dsh.frame(session, { type: "start", attemptId: "b", ...step });
    await until(() => w.all.includes("lead reset"));
    dsh.delta(session, "stale", "a");
    dsh.delta(session, "keep", "b");
    dsh.frame(session, { type: "chunk", attemptId: "b", chunk: { type: "block-start", index: 1, blockType: "text" } });
    dsh.delta(session, " me", "b");
    dsh.event(session, "assistant/message", { ...step, message: { content: [{ type: "text", text: "keep me" }] } });
    await until(() => w.all.includes("lead says: keep me"));
    assertEquals(w.all, ["lead writes: discard", "lead reset", "lead writes: keep", "lead writes:  me", "lead says: keep me"]);
  } finally {
    await h.close();
    await dsh.server.shutdown();
  }
});

Deno.test("dsh adapter: duplicate worker names only open one pair of streams and replacements keep their job list", async () => {
  const dsh = fakeDsh({ quiet: true }), w = written(), h = new DshHarness(dsh.url);
  const worker = (id: string) => ({ id, name: "tests", mode: "continuable" });
  const jobs = () => [...dsh.streams.values()].filter((s) => s.endpoint === "job/list").map((s) => s.args.request.sessionId);
  try {
    dsh.catalog.push(worker("old"), worker("new"));
    await h.start(w.events);
    await until(() => jobs().includes("new"));
    assertEquals(jobs(), ["s-lead", "new"]);
    assertEquals(dsh.streams.size, 5); // lead, projections and one worker
    dsh.catalog.push(worker("latest"));
    dsh.flood(2);
    await until(() => jobs().includes("latest"));
    assertEquals(jobs(), ["s-lead", "latest"]);
    assertEquals(dsh.streams.size, 5);
    dsh.rows("latest", [{ owner: "latest", status: "running", label: "deno test" }]);
    dsh.delta("latest", "running");
    await until(() => w.all.includes("lead/tests writes: running"));
    assertEquals((await h.stop()).jobs, ["deno test"]);
    dsh.catalog.length = 0;
    dsh.flood(1);
    await until(() => dsh.streams.size === 3);
    assertEquals(dsh.opened.filter((s) => s === "session/follow").length, 3); // lead, new, latest
  } finally {
    await h.close();
    await dsh.server.shutdown();
  }
});

Deno.test({
  name: "dsh adapter: what became of each step is said from what dsh reports (a result, a command's exit code, a job that goes on in the background), a turn that ended in an error is said in Io's words, and a presented file is a path",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dsh = fakeDsh({ quiet: true }), w = written(), h = new DshHarness(dsh.url, { cwd: "/work" });
    await h.start(w.events);
    await h.send("lead", "do things");
    const call = (callId: string, name: string, args: unknown) => dsh.event("s-lead", "tool/call", { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) });
    const result = (toolCallId: string, isError = false, error?: unknown) => dsh.event("s-lead", "tool/result", { turn: 1, step: 1, message: { role: "tool", toolCallId, isError, content: [] }, error });
    const job = (jobId: string, callId: string) => dsh.event("s-lead", "job/registered", { jobId, kind: "bash", toolCall: { callId, rootCallId: callId } });
    const settled = (jobId: string, status: string, detail?: string) => dsh.event("s-lead", "job/settled", { jobId, status, detail });
    // a file that is read: its result says it worked
    call("c1", "read", { file_path: "notes/a.md" });
    result("c1");
    // a command that fails: it runs as a job, whose exit code is how the step ended (its result is no error to dsh)
    call("c2", "bash", { command: "cat /nonexistent", description: "x" });
    job("j2", "c2");
    settled("j2", "completed", "exit code: 1");
    result("c2");
    // a search that failed, by the tool's own word
    call("c3", "web_search", { query: "bubblewrap" });
    result("c3", true, { name: "Error", code: "UPSTREAM" });
    // a command that goes on in the background: its call returns at once, and the step runs until the job has ended
    call("c4", "bash", { command: "sleep 90", description: "x", run_in_background: true });
    job("j4", "c4");
    result("c4");
    // what the harness's own `present` tool is given: its files as objects (the step read "[object Object]")
    call("c5", "present", { files: [{ path: "/work/poems/sea.md", description: "a poem" }, { path: "b.md" }] });
    result("c5");
    await until(() => w.all.includes("lead ended c5: done"));
    assertEquals(w.all, [
      "lead step c1: Read a.md (/work/notes/a.md)",
      "lead ended c1: done",
      "lead step c2: Ran cat /nonexistent",
      "lead ended c2: failed (exit 1)",
      "lead step c3: Searched the web for “bubblewrap”",
      "lead ended c3: failed",
      "lead step c4: Ran sleep 90",
      "lead step c5: Showed you sea.md and 1 more (/work/poems/sea.md)",
      "lead ended c5: done",
    ]);
    // the job ends later, long after its call: that is when the step has ended, and how
    settled("j4", "completed", "exit code: 0");
    await until(() => w.all.includes("lead ended c4: done"));
    // a turn that ends in an error: Io's own sentence for what failed, the provider's words only as a short quote
    dsh.event("s-lead", "turn/end", { turn: 1, reason: { kind: "error", error: { message: "DeepSeek Messages request failed (502)", code: "SERVER", status: 502 } } });
    await until(() => w.all.some((l) => l.startsWith("lead failed")));
    assertEquals(w.all.at(-1), "lead failed: The model could not be reached, so this was not answered. [DeepSeek Messages request failed (502)]");
    await h.close();
    await dsh.server.shutdown();
  },
});

Deno.test({
  name: "dsh adapter: a request the model refused for its length is said in Io's words with the window and what was asked: the model's window too small for the agent while the session has answered nothing, the conversation too long after it has",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dsh = fakeDsh({ quiet: true }), w = written(), h = new DshHarness(dsh.url, { cwd: "/work" });
    await h.start(w.events);
    await h.send("lead", "hello");
    const refused = (message: string) =>
      dsh.event("s-lead", "turn/end", { turn: 1, reason: { kind: "error", error: { message, code: "CONTEXT_WINDOW_EXCEEDED", status: 400 } } });
    const sglang = "Requested token count exceeds the model's maximum context length of 16384 tokens. You requested a total of 17059 tokens: 12963 tokens from the input messages and 4096 tokens for the completion.";
    refused(sglang);
    await until(() => w.all.some((l) => l.startsWith("lead failed")));
    assertEquals(w.all.at(-1), `lead failed: The model's window is too small for this agent to work at all: it holds 16,384 tokens, and the agent asks for 17,059 (12,963 of what it sends, 4,096 kept for the answer) before it has answered anything. It needs a model with a larger window, so this was not answered. [${sglang}]`);
    // (a server that says no numbers: the same, without them)
    refused("prompt is too long");
    await until(() => w.all.filter((l) => l.startsWith("lead failed")).length === 2);
    assert(w.all.at(-1)!.startsWith("lead failed: The model's window is too small for this agent to work at all: what the agent asks before it has answered anything"), w.all.at(-1));
    // once the session has answered, a refusal for its length is the conversation's
    dsh.event("s-lead", "turn/end", { turn: 2, reason: { kind: "completed" } });
    const vllm = "This model's maximum context length is 32768 tokens. However, you requested 33000 tokens (24808 in the messages, 8192 in the completion).";
    refused(vllm);
    await until(() => w.all.filter((l) => l.startsWith("lead failed")).length === 3);
    assertEquals(w.all.at(-1), `lead failed: The conversation has become too long for the model (its window holds 32,768 tokens, and this request came to 33,000), so this was not answered. [${vllm}]`);
    await h.close();
    await dsh.server.shutdown();
  },
});

/** The id of the newest prompt Io gave that session: what dsh puts into the turn it begins for it. */
const promptId = (dsh: ReturnType<typeof fakeDsh>) => dsh.calls.filter((c) => c.method === "session/prompt").at(-1)!.args.request.requestId;
const callsOf = (dsh: ReturnType<typeof fakeDsh>, method: string) => dsh.calls.filter((c) => c.method === method);

Deno.test({
  name: "dsh adapter: a stop lets go of what dsh would begin again by itself (every message in the lead's queue, counted where it was Io's; every reminder that has not ended, by its title) and names what was under way; nothing is cancelled, interrupted or killed through dsh, since the door ends its programs",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const queue = [{ id: "q-1", rpcId: "io-prompt" }, { id: "q-2" }] as { id: string; rpcId: string }[];
    const reminders = [
      { id: "t-1", title: "Deploy check", status: "active" }, { id: "t-2", title: "Weekly report", status: "paused" },
      { id: "t-3", title: "Done once", status: "ended" }, { id: "t-4", title: "Already deleted", status: "active" },
    ];
    const dsh = fakeDsh({ quiet: true, queue, reminders, goneReminder: "t-4" }), w = written(), h = new DshHarness(dsh.url, { cwd: "/work" });
    await h.start(w.events);
    dsh.catalog.push({ id: "s-tests", name: "tests", mode: "continuable" }, { id: "s-docs", name: "docs", mode: "continuable" });
    dsh.flood(1); // signal the catalog change even when the initial projection has already arrived
    await h.send("lead", "hire two");
    await until(() => [...dsh.streams.values()].filter((s) => s.endpoint === "session/follow").length === 3);
    // the lead and one worker at work, the other idle; a command of the lead's in the background
    dsh.event("s-tests", "turn/start", { turn: 1 });
    dsh.rows("s-lead", [{ id: "bash-1", owner: "s-lead", status: "running", label: "sleep 300; echo done" }, { id: "bash-2", owner: "s-lead", status: "completed", label: "ls" }]);
    await sleep(50);
    const ending = await h.stop("lead");
    assertEquals(ending, { workers: ["tests"], jobs: ["sleep 300; echo done"], reminders: ["Deploy check", "Weekly report"], unread: 1 });
    assertEquals(callsOf(dsh, "session/updateQueue").map((c) => c.args.request.itemId), ["q-1", "q-2"]);
    assertEquals(callsOf(dsh, "schedule/edit").map((c) => c.args.request), [{ id: "t-1", action: "delete" }, { id: "t-2", action: "delete" }, { id: "t-4", action: "delete" }]);
    for (const m of ["session/cancel", "subagents/interruptByUser", "job/kill"]) assertEquals(callsOf(dsh, m), [], m);
    // (what the stopped programs still report until they are ended is recorded as it comes: nothing is held back)
    dsh.event("s-lead", "assistant/message", { message: { content: [{ type: "text", text: "a last word" }] } });
    await until(() => w.all.includes("lead says: a last word"));
    await h.close();
    await dsh.server.shutdown();
  },
});

Deno.test({
  name: "dsh adapter: started again after a stop, the session dsh still has is given back, and before it is followed a turn dsh began by itself is cancelled, its queue emptied and a reminder made in the moment before the stop deleted; started again for any other reason, nothing of that",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let kept: { session: string; told: boolean } | undefined = { session: "s-lead", told: true };
    const k = { read: () => kept, write: (session: string, told: boolean) => void (kept = { session, told }), forget: () => void (kept = undefined) };
    for (const stopped of [true, false]) {
      const dsh = fakeDsh({ queue: [{ id: "q-9", rpcId: "" }], reminders: [{ id: "t-9", title: "A moment before", status: "active" }] });
      const h = new DshHarness(dsh.url, { cwd: "/work", kept: k });
      await h.start(written().events, { stopped });
      assertEquals(h.knows, "all");
      const methods = dsh.calls.map((c) => c.method);
      if (stopped) {
        assertEquals(methods.slice(0, 6), ["session/state", "session/cancel", "session/state", "session/updateQueue", "schedule/list", "schedule/edit"]);
        assertEquals(dsh.calls[1].args.request, { sessionId: "s-lead" });
        // (and only then is the session followed: what the cancel ended is in what it was before, not news)
        assertEquals(dsh.opened[0], "session/follow");
        assert(dsh.openedAt[0] >= 6, `followed after the cleanup (${dsh.openedAt[0]} calls before)`);
      } else {
        for (const m of ["session/cancel", "session/updateQueue", "schedule/list", "schedule/edit"]) assert(!methods.includes(m), m);
      }
      await h.close();
      await dsh.server.shutdown();
    }
  },
});

Deno.test({
  name: "dsh adapter: a session that has answered anything is one the conversation can outgrow: steps and words of its first turn count, and what it answered before a restart; a refusal in SGLang's words for an input too long is one for its length too",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const vllm = "This model's maximum context length is 32768 tokens. However, you requested 33000 tokens (24808 in the messages, 8192 in the completion).";
    const sglang = "The input (40000 tokens) is longer than the model's context length (32768 tokens).";
    const refused = (dsh: ReturnType<typeof fakeDsh>, message: string, code = "CONTEXT_WINDOW_EXCEEDED") =>
      dsh.event("s-lead", "turn/end", { turn: 1, reason: { kind: "error", error: { message, code, status: 400 } } });
    // the first turn of a new session reads two files and says a word, and only then is refused
    let kept: { session: string; told: boolean; answered?: boolean } | undefined;
    const k = { read: () => kept, write: (session: string, told: boolean, answered?: boolean) => void (kept = { session, told, ...(answered ? { answered } : {}) }), forget: () => void (kept = undefined) };
    const dsh = fakeDsh({ quiet: true }), w = written(), h = new DshHarness(dsh.url, { cwd: "/work", kept: k });
    await h.start(w.events);
    await h.send("lead", "Summarise the reports.");
    dsh.event("s-lead", "tool/call", { turn: 1, step: 1, callId: "c1", name: "read", arguments: JSON.stringify({ file_path: "a.md" }) });
    dsh.delta("s-lead", "I have read a.md; now b.md.");
    await until(() => w.all.some((l) => l.includes("Read a.md")));
    refused(dsh, vllm);
    // (the step that was open ends as its turn did, after the line that says why)
    const failed = () => w.all.filter((l) => l.startsWith("lead failed"));
    await until(() => failed().length === 1);
    assertEquals(failed().at(-1), `lead failed: The conversation has become too long for the model (its window holds 32,768 tokens, and this request came to 33,000), so this was not answered. [${vllm}]`);
    assertEquals(kept?.answered, true, "that it answered is kept with the session");
    // (SGLang's words for an input longer than the window, which dsh takes for a request it did not accept)
    refused(dsh, sglang, "INVALID_REQUEST");
    await until(() => failed().length === 2);
    assertEquals(failed().at(-1), `lead failed: The conversation has become too long for the model (its window holds 32,768 tokens, and this request came to 40,000), so this was not answered. [${sglang}]`);
    await h.close();
    await dsh.server.shutdown();
    // started again: a session that took a message and never answered it is still one that has answered nothing
    for (const [had, says] of [[{ session: "s-lead", told: true }, "The model's window is too small"], [{ session: "s-lead", told: true, answered: true }, "The conversation has become too long"]] as const) {
      kept = { ...had };
      const d2 = fakeDsh({ quiet: true }), w2 = written(), h2 = new DshHarness(d2.url, { cwd: "/work", kept: k });
      await h2.start(w2.events);
      await h2.send("lead", "Try again.");
      refused(d2, vllm);
      await until(() => w2.all.some((l) => l.startsWith("lead failed")));
      assert(w2.all.at(-1)!.startsWith(`lead failed: ${says}`), `${JSON.stringify(had)}: ${w2.all.at(-1)}`);
      await h2.close();
      await d2.server.shutdown();
    }
  },
});

Deno.test({
  name: "dsh adapter: what the restart after a stop takes out of dsh's queue, and the reminders it deletes then, are said as the stop says them (they were missed by the stop's own letting go)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let kept: { session: string; told: boolean } | undefined = { session: "s-lead", told: true };
    const k = { read: () => kept, write: (session: string, told: boolean) => void (kept = { session, told }), forget: () => void (kept = undefined) };
    const queue = [{ id: "q-1", rpcId: "io-1" }, { id: "q-2", rpcId: "io-2" }, { id: "q-3" }];
    const dsh = fakeDsh({ queue, reminders: [{ id: "t-1", title: "Deploy check", status: "active" }] }), w = written();
    const h = new DshHarness(dsh.url, { cwd: "/work", kept: k });
    await h.start(w.events, { stopped: true });
    assertEquals(w.all.filter((l) => l.includes("failed")), [
      "lead failed: 2 messages that were waiting were not read, because the agent was stopped.",
      "lead failed: Its reminder “Deploy check” was deleted, because the agent was stopped.",
    ]);
    await h.close();
    await dsh.server.shutdown();
  },
});

Deno.test({
  name: "dsh adapter: a call whose turn ends before its result ends when its job does, by the job's exit code; the newest workers are followed, since dsh's catalog only grows, as many as fit with the lead in one list",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dsh = fakeDsh({ quiet: true }), w = written(), h = new DshHarness(dsh.url, { cwd: "/work" });
    await h.start(w.events);
    // a call whose turn ends in an error before its result, while its command still runs: it ends when the job does
    await h.send("lead", "build it");
    dsh.event("s-lead", "user/message", { source: { kind: "user", rpcId: promptId(dsh) }, content: [] });
    dsh.event("s-lead", "tool/call", { callId: "c9", name: "bash", arguments: JSON.stringify({ command: "make", description: "x" }) });
    dsh.event("s-lead", "job/registered", { jobId: "j9", owner: "s-lead", toolCall: { rootCallId: "c9" } });
    dsh.event("s-lead", "turn/end", { reason: { kind: "error", error: { message: "boom", code: "SERVER", status: 503 } } });
    dsh.event("s-lead", "job/settled", { jobId: "j9", status: "completed", detail: "exit code: 2" });
    await until(() => w.all.includes("lead ended c9: failed (exit 2)"));
    await h.close();
    await dsh.server.shutdown();
    // 70 workers made over the session's life: the newest 63 are followed (with the lead, the 64 names of a list)
    const many = fakeDsh({ quiet: true });
    for (let i = 1; i <= 70; i++) many.catalog.push({ id: `s-w${i}`, name: `w${i}`, mode: "continuable" });
    const h2 = new DshHarness(many.url, { cwd: "/work" });
    let listed = 0;
    await h2.start({ ...written().events, agents: (l) => void (listed = l.length) });
    const followed = (id: string) => [...many.streams.values()].some((s) => s.endpoint === "session/follow" && s.args.request.address.childSessionId === id);
    await until(() => followed("s-w70") && followed("s-w8"));
    assertEquals(followed("s-w7"), false);
    assertEquals(listed, 64);
    await h2.close();
    await many.server.shutdown();
  },
});
Deno.test({
  name: "dsh adapter: the lead is given the session it had before where dsh still has it, and a new one where it has not; a new session is told what was said, ahead of its first message",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // dsh still has the session Io kept: no new one is made, that one is followed and prompted on, and nothing is to be told
    let kept: { session: string; told: boolean } | undefined = { session: "s-before", told: true };
    const memory = { read: () => kept, write: (session: string, told: boolean) => void (kept = { session, told }), forget: () => void (kept = undefined) };
    const dsh = fakeDsh({ quiet: true }), h = new DshHarness(dsh.url, { cwd: "/work", kept: memory });
    await h.start(written().events);
    assertEquals(h.knows, "all");
    assertEquals(dsh.calls.map((c) => c.method).filter((m) => m === "session/create" || m === "session/state"), ["session/state"]);
    assert([...dsh.streams.values()].some((s) => s.endpoint === "session/follow" && s.args.request.address.sessionId === "s-before"));
    await h.send("lead", "hello again");
    assertEquals(dsh.calls.at(-1)!.args.request.sessionId, "s-before");
    assertEquals(kept, { session: "s-before", told: true });
    await h.close();
    await dsh.server.shutdown();
    // dsh has it no more (it was installed anew): a new session, whose name is kept, and which knows nothing yet
    const anew = fakeDsh({ quiet: true, gone: true }), h2 = new DshHarness(anew.url, { cwd: "/work", kept: memory });
    await h2.start(written().events);
    assertEquals([h2.knows, kept], ["nothing", { session: "s-lead", told: false }]);
    await h2.close();
    // attached again before it was given anything (the daemon was started again in between): dsh has that session,
    // and it knows nothing all the same; it is told, and only then is it one that knows
    const again = fakeDsh({ quiet: true }), h3 = new DshHarness(again.url, { cwd: "/work", kept: memory });
    await h3.start(written().events);
    assertEquals([h3.knows, again.calls.some((c) => c.method === "session/create")], ["nothing", false]);
    await h3.send("lead", "what did I say?", "[Io] before: the person said teal");
    assertEquals(again.calls.at(-1)!.args.request.content, [{ type: "text", text: "[Io] before: the person said teal\n\nwhat did I say?" }]);
    assertEquals(kept, { session: "s-lead", told: true });
    await h3.close();
    await again.server.shutdown();
    await anew.server.shutdown();
  },
});

Deno.test("dsh in-process: /compact gets five minutes and reports a no-op, /goal shows status and labels each control", async () => {
  const dsh = fakeDsh({ memory: true, empty: true }), w = written(), kept: string[] = [];
  const h = new DshHarness(dsh.url, { kept: { read: () => undefined, write: (_id, told) => void kept.push(String(told)), forget() {} } });
  try {
    await h.start(w.events);
    for (const line of ["/compact", "/goal", "/goal pause", "/goal CLEAR"]) await h.send("lead", line);
    assertEquals(kept, ["false"]);
    for (const line of ["/goal resume", "/goal edit Ship", "/goal pause deployments"]) await h.send("lead", line);
    assertEquals(kept, ["false", "true"]);
    assertEquals(dsh.timeouts, [300_000, undefined, undefined, undefined, undefined, undefined, undefined]);
    assertEquals(w.all.filter((s) => s.includes(" step ")).map((s) => s.split(": ")[1]), [
      "Requested conversation compaction", "Looked at the goal", "Paused the goal", "Cleared the goal", "Resumed the goal", "Changed the goal", "Set the goal",
    ]);
    assert(w.all[1].endsWith("done (No compactable history yet.)"));
    assert(w.all.includes("lead says: Goal\nStatus: paused\nObjective: Ship"));
    assert(!dsh.calls.some((c) => c.method === "session/prompt"));
  } finally {
    await h.close();
  }
});

Deno.test("dsh in-process: /plan stays active through an Io ask, only explicit /plan off exits", async () => {
  const dsh = fakeDsh({ memory: true }), w = written(), h = new DshHarness(dsh.url);
  const event = (type: string, data: unknown) => dsh.event("s-lead", type, data);
  try {
    await h.start(w.events);
    await h.send("lead", "/plan review deployment");
    event("command/run", { commandId: "cmd-3", name: "plan" });
    event("plan/mode", { active: true });
    event("command/done", { commandId: "cmd-3", kind: "success" });
    event("turn/start", { turn: 1 });
    event("assistant/message", { message: { content: [{ type: "text", text: "# Deployment plan" }] } });
    event("tool/call", { callId: "review", name: "mcp__io__ask", arguments: "{}" });
    event("tool/result", { message: { toolCallId: "review" } });
    event("turn/end", { reason: { kind: "completed" } });
    await until(() => w.all.includes("lead ended review: done"));
    assertEquals(w.all.filter((s) => s.includes("Entered plan mode")).length, 1);
    assert(w.all.includes("lead says: # Deployment plan"));
    assert(!w.all.some((s) => s.includes("Left plan mode")));
    assert(!dsh.opened.includes("$events"));
    await h.send("lead", "/plan off");
    assertEquals(dsh.calls.filter((c) => c.method === "commands/execute").map((c) => c.args.line), ["/plan review deployment", "/plan off"]);
    assert(w.all.at(-1)?.endsWith("done (Plan mode off.)"));
  } finally {
    await h.close();
  }
});

Deno.test("dsh in-process: automatic compaction and retry steps span the wait, without exposing the request or stale preview", async () => {
  const dsh = fakeDsh({ memory: true }), w = written(), h = new DshHarness(dsh.url);
  const event = (type: string, data: unknown) => dsh.event("s-lead", type, data);
  try {
    await h.start({ ...w.events, reset: (a) => void w.all.push(a + " reset") });
    event("turn/start", { turn: 2 });
    event("compaction/start", { compactionId: "manual", turn: null, sourceCommandId: "cmd-1" });
    event("compaction/end", { compactionId: "manual", turn: null, sourceCommandId: "cmd-1" });
    for (const [compactionId, error] of [["a", undefined], ["b", "Summary failed\ndetails"]]) {
      event("compaction/start", { compactionId, turn: 2 });
      event("compaction/end", { compactionId, turn: 2, error });
    }
    dsh.frame("s-lead", { type: "start", attemptId: "a" });
    dsh.delta("s-lead", "partial", "a");
    dsh.frame("s-lead", { type: "end", attemptId: "a" });
    dsh.delta("s-lead", "late", "a");
    event("llm/retry", { retryId: "r", retry: 2, maxRetries: 5, delayMs: 1500, failure: { message: "private" } });
    event("llm/retry-started", { retryId: "r", retry: 2 });
    dsh.frame("s-lead", { type: "start", attemptId: "b" });
    dsh.delta("s-lead", "replacement", "b");
    event("goal/change", { operation: "block" });
    event("plan/mode", { active: false });
    event("llm/retry", { retryId: "cancel", retry: 1, delayMs: 0 });
    event("turn/end", { reason: { kind: "aborted" } });
    await until(() => w.all.at(-1)?.endsWith(": stopped"));
    assertEquals(w.all, [
      "lead step io-1/compact/a: Summarizing earlier messages", "lead ended io-1/compact/a: done",
      "lead step io-1/compact/b: Summarizing earlier messages", "lead ended io-1/compact/b: failed (Summary failed)",
      "lead writes: partial", "lead step io-1/retry/r: Waiting for model retry 2 of 5 in 2s",
      "lead reset", "lead ended io-1/retry/r: done (Retry started)", "lead writes: replacement",
      "lead step: Said the goal is blocked", "lead step: Left plan mode",
      "lead step io-1/retry/cancel: Waiting for model retry 1", "lead ended io-1/retry/cancel: stopped",
    ]);
  } finally {
    await h.close();
  }
});

Deno.test("dsh in-process: only session/not-found replaces a saved session, only a current lead end disconnects it", async () => {
  for (const stateError of ["gateway/not-found", "session/writer-held", "session/not-found"]) {
    const dsh = fakeDsh({ memory: true, stateError }), w = written(), saved: string[] = [];
    const h = new DshHarness(dsh.url, { kept: { read: () => ({ session: "saved", told: true }), write: (id) => void saved.push(id), forget() {} } });
    try {
      if (stateError !== "session/not-found") {
        await assertRejects(() => h.start(w.events), stateError);
        assertEquals(dsh.calls.map((c) => c.method), ["session/state"]);
        assertEquals(saved, []);
        continue;
      }
      let gone = 0;
      await h.start({ ...w.events, gone: () => { gone++; } });
      assertEquals(saved, ["s-lead"]);
      const follow = () => [...dsh.streams].find(([, s]) => s.endpoint === "session/follow")![0];
      const before = follow();
      await h.send("lead", "/clear");
      dsh.end(before);
      dsh.event("s-lead-2", "plan/mode", { active: true });
      await until(() => w.all.includes("lead step: Entered plan mode"));
      assertEquals(gone, 0);
      dsh.end(follow());
      await until(() => gone === 1);
    } finally {
      await h.close();
    }
  }
});

Deno.test("dsh in-process: an ended worker stream retires its steps and can be followed again", async () => {
  const dsh = fakeDsh({ memory: true }), w = written(), h = new DshHarness(dsh.url);
  dsh.catalog.push({ id: "s-tests", name: "tests", mode: "continuable" });
  const follow = () => [...dsh.streams].find(([, s]) => s.args.request?.address?.childSessionId === "s-tests")?.[0];
  try {
    await h.start(w.events);
    const stream = follow()!;
    dsh.event("s-tests", "turn/start", { turn: 1 });
    dsh.event("s-tests", "compaction/start", { turn: 1, compactionId: "a" });
    dsh.end(stream);
    dsh.streams.delete(stream);
    await until(() => w.all.includes(`lead/tests ended ${stream}/compact/a: lost`));
    assert(!dsh.streams.has(stream + "j"));
    dsh.flood(1);
    await until(follow);
    assert(follow() !== stream);
    dsh.event("s-tests", "plan/mode", { active: true });
    await until(() => w.all.includes("lead/tests step: Entered plan mode"));
  } finally {
    await h.close();
  }
});
