// What Io's runner makes of an agent beside the person's own (SPEC §13, src/inside/agent.ts), for each protocol an
// agent may be set to speak (`acp`, `events`, `text`), against stand-ins of the tests' own (test/fixtures/agents/): the
// steps it takes and how each ended, what it asked to be allowed, its answer, its session and going on with it, a stop
// in the middle, one that never ends and one that prints without end; how an agent is said to be run, and what of its
// caller's environment `io-agent run` gives it; and the folder it worked in, looked at before and after. What a
// program prints is its word: a line that is not what it should be is passed over, and nothing it says is taken for
// more than it is.
import { assert, assertEquals } from "./assert.ts";
import { changes, commandOf, endLine, forwarded, LINE, look, own, type Outcome, patience, runTask, shown, type Told, Transcript, type Way, wayOf, wayToSet } from "../src/inside/agent.ts";

const fixture = (name: string) => new URL(`./fixtures/agents/${name}`, import.meta.url).pathname;
const WAYS: Record<"acp" | "events" | "text", Way> = {
  acp: { protocol: "acp", command: [Deno.execPath(), "run", "--quiet", "--no-config", "--allow-all", fixture("acp.ts")] },
  events: { protocol: "events", command: ["/bin/sh", fixture("events.sh")] },
  text: { protocol: "text", command: ["/bin/sh", fixture("text.sh")] },
};
const me = new TextDecoder().decode(new Deno.Command("id", { args: ["-un"], stdout: "piped" }).outputSync().stdout).trim();
// (a stop is waited for so long in the tests, not a second and a half; a program that ended is read 300 ms longer)
patience.cancel = 400;
patience.close = 300;

/**
 * One task, as the runner runs it, in a home of its own: what it told, the sessions it kept, its transcript, how it
 * ended, and how long it took. `stop`: when to stop it, from what it told (or after so many ms).
 */
async function task(way: Way, text: string, o: { session?: string; stop?: (t: Told) => boolean; after?: number; home?: string } = {}) {
  const home = o.home ?? await Deno.makeTempDir({ prefix: "io-a-" });
  const told: Told[] = [], kept: string[] = [], transcript: string[] = [], stop = new AbortController();
  if (o.after !== undefined) setTimeout(() => stop.abort(), o.after);
  const t0 = Date.now();
  const out: Outcome = await runTask({
    way, task: text, session: o.session, cwd: home, env: own(home, me, { NO_COLOR: "1" }), stop: stop.signal,
    transcript: { line: (t) => void transcript.push(t) },
    told: (t) => void (told.push(t), o.stop?.(t) && stop.abort()),
    keep: (s) => void kept.push(s),
  });
  return { out, told, kept, transcript, ms: Date.now() - t0, home, note: await Deno.readTextFile(`${home}/note.txt`).catch(() => undefined) };
}

Deno.test({
  name: "agent: an ACP agent's tool calls are its steps, what it asks to be allowed is allowed and said as its step, what it says after its steps is its answer, and its session is kept; a kind of update Io does not know and a request Io does not offer are passed over",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const r = await task(WAYS.acp, "say who you are");
    assertEquals(r.told, [
      { step: "t1", text: "Read notes.txt", path: `${r.home}/notes.txt` },
      { ended: "t1", how: "done" },
      { activity: "allowed: Write note.txt" },
      { step: "t2", text: "Write note.txt", path: `${r.home}/note.txt` },
      { ended: "t2", how: "done" },
    ]);
    assertEquals(r.out, { how: "done", answer: `I am ${me}, on: say who you are`, length: `I am ${me}, on: say who you are`.length, session: "acp-1" });
    assertEquals([r.kept, r.note], [["acp-1"], `${me}\n`]);
    // its transcript: all it printed, as it printed it (its first line is none of the protocol's), and what it was sent
    assert(r.transcript.some((t) => t.startsWith("a stand-in ACP agent")), r.transcript.join("\n"));
    const sent = r.transcript.flatMap((t) => JSON.parse(t.startsWith("{") ? t : "{}").sent ?? []);
    assertEquals(sent.map((m: { method?: string; error?: { code: number }; result?: unknown }) => m.method ?? (m.error ? `error ${m.error.code}` : "result")), ["initialize", "session/new", "session/prompt", "result", "error -32601"]);
    assertEquals(sent[3].result, { outcome: { outcome: "selected", optionId: "yes" } }, "allowed once: the next it asks is asked again, and said again");
    assertEquals(sent[1].params, { cwd: r.home, mcpServers: [] }, "a session in the task's folder, with no server of Io's");
    // a turn cut short at its model's limit is said in Io's words, with what there is of its answer
    const short = await task(WAYS.acp, "short one");
    assertEquals([short.out.how, short.out.why, short.out.answer], ["failed", "its answer was cut short: its model reached its limit for one answer", `I am ${me}, on: short one`]);
    // one that ends in the middle of its turn: how it ended, and its last words apart
    const crash = await task(WAYS.acp, "crash now");
    assertEquals([crash.out.how, crash.out.why], ["failed", "it ended with exit 3"]);
  },
});

Deno.test({
  name: "agent: an ACP agent goes on with its last session where it says it can take one up (what it says while it loads is not taken as new), and begins anew, saying so, where it has none",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const again = await task(WAYS.acp, "go on", { session: "acp-7" });
    assertEquals([again.out.how, again.out.session, again.out.anew, again.out.answer], ["done", "acp-7", undefined, `I am ${me}, on: go on (going on with acp-7)`]);
    assert(again.told.every((t) => !JSON.stringify(t).includes("before")), "nothing it said while it loaded is a step or its answer");
    const sent = again.transcript.flatMap((t) => JSON.parse(t.startsWith("{") ? t : "{}").sent ?? []).map((m: { method?: string }) => m.method);
    assertEquals(sent.slice(0, 3), ["initialize", "session/load", "session/prompt"]);
    // a session it does not have: a new one, said; and none kept, asked to go on: a new one, said
    for (const session of ["gone-1", ""]) {
      const anew = await task(WAYS.acp, "go on", { session });
      assertEquals([anew.out.how, anew.out.session, anew.out.anew], ["done", "acp-1", true], session);
    }
  },
});

Deno.test("agent: dsh resumes a saved ACP session without a load or a replacement session", async () => {
  const home = await Deno.makeTempDir();
  try {
    const script = `
      import { lines } from "${new URL("../src/inside/lines.ts", import.meta.url)}";
      for await (const text of lines(Deno.stdin.readable, 4096)) {
        const { method, id } = JSON.parse(text);
        const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
          : method === "session/resume" ? { configOptions: [] }
          : { stopReason: "end_turn" };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }`;
    const way: Way = { protocol: "acp", command: [Deno.execPath(), "eval", "--no-config", script] };
    const r = await task(way, "continue", { home, session: "saved" });
    assertEquals([r.out.how, r.out.session, r.out.anew, r.kept], ["done", "saved", undefined, ["saved"]], r.transcript.join("\n"));
    const sent = r.transcript.flatMap((line) => JSON.parse(line).sent ?? []);
    assertEquals(sent.map((m) => m.method), ["initialize", "session/resume", "session/prompt"]);
    assertEquals(sent[1].params, { sessionId: "saved", cwd: home, mcpServers: [] });
    assertEquals(sent[2].params.sessionId, "saved");
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test({
  name: "agent: an ACP agent stopped in the middle of its turn is told to cancel and ended: at once once it ends its turn, a moment later if it does not; one that prints a line without end is read without holding it",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const hang = await task(WAYS.acp, "hang on", { stop: (t) => "step" in t });
    assertEquals([hang.out.how, hang.out.session], ["stopped", "acp-1"]);
    const sent = hang.transcript.flatMap((t) => JSON.parse(t.startsWith("{") ? t : "{}").sent ?? []);
    assertEquals(sent.at(-1), { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "acp-1" } });
    assert(hang.ms < patience.cancel + 3000, `${hang.ms} ms`);
    // one that does not cancel is ended all the same, its moment after
    const deaf = await task(WAYS.acp, "deaf to it", { stop: (t) => "step" in t });
    assertEquals(deaf.out.how, "stopped");
    // a line without end: let go of as it comes, never held, and stopped as any other
    const flood = await task(WAYS.acp, "flood", { after: 1500 });
    assertEquals([flood.out.how, flood.told], ["stopped", []]);
    assert(flood.transcript.every((t) => t.length < 1 << 20), "no line of it was kept whole");
  },
});

Deno.test({
  name: "agent: a program of Io's events: its steps and how each ended, a line that is no event as a step's words, an event of a kind not listed passed over, its last line as its answer, its session kept and given back to go on with, and how it failed in its own words",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const r = await task(WAYS.events, "count to three");
    const session = r.kept[0];
    assert(/^ev-\d+$/.test(session), session);
    assertEquals(r.told, [
      { step: "s1", text: "writes note.txt", path: `${r.home}/note.txt` },
      { activity: "compiling: a line that is no event" },
      { ended: "s1", how: "done", note: undefined },
      { step: "s2", text: "tries the tests", path: undefined },
      { ended: "s2", how: "failed", note: "exit 1" },
    ]);
    assertEquals(r.out, { how: "done", answer: `I am ${me}, on: count to three`, length: `I am ${me}, on: count to three`.length, session });
    assert(r.transcript.includes('{"progress":50}') && r.transcript.includes(JSON.stringify({ stderr: "a word of its own, apart" })), r.transcript.join("\n"));
    assertEquals(r.note, `${me}\n`);
    // going on: it is given the session it said
    const again = await task(WAYS.events, "and on", { session });
    assertEquals(again.told.slice(0, 2), [{ step: "s0", text: `goes on with ${session}`, path: undefined }, { ended: "s0", how: "done", note: undefined }]);
    assertEquals(again.out.anew, undefined);
    // asked to go on with none kept, it is given none, and that is said
    assertEquals((await task(WAYS.events, "and on", { session: "" })).out.anew, true);
    // it said it failed: so it did, in its words, whatever its exit
    const failed = await task(WAYS.events, "fail please");
    assertEquals([failed.out.how, failed.out.why, failed.out.answer], ["failed", "the tests did not pass", `I am ${me}, on: fail please`]);
  },
});

Deno.test({
  name: "agent: a program of Io's events that never ends is stopped with all it started; one that prints without end has a step's words a second at most, and is stopped as any other",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const hang = await task(WAYS.events, "hang on", { stop: (t) => "step" in t });
    assertEquals([hang.out.how, hang.told], ["stopped", [{ step: "s1", text: "waits for something", path: undefined }]]);
    assert(hang.ms < 3000, `${hang.ms} ms`);
    const flood = await task(WAYS.events, "flood", { after: 2500 });
    assertEquals(flood.out.how, "stopped");
    assert(flood.told.length >= 2 && flood.told.length <= 4 && flood.told.every((t) => "activity" in t && t.activity === "a line that is no event"), JSON.stringify(flood.told));
    assert(flood.transcript.length > 1000, `${flood.transcript.length} lines`);
  },
});

Deno.test({
  name: "agent: any program at all, as text: given its task in IO_TASK and on its input, what it prints is its answer, bounded as it is told while it is counted whole; a failure is its exit and its last words apart; one that never ends, or prints without end, is stopped",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const r = await task(WAYS.text, "read me");
    assertEquals(r.out, { how: "done", answer: `I am ${me}. I read: read me\n(and IO_TASK says the same)`, length: `I am ${me}. I read: read me\n(and IO_TASK says the same)\n`.length });
    assertEquals([r.told, r.note, r.transcript], [[], `${me}\n`, [`I am ${me}. I read: read me`, "(and IO_TASK says the same)"]]);
    // it keeps no session: asked to go on, it begins anew, and that is said
    assertEquals((await task(WAYS.text, "read me", { session: "" })).out.anew, true);
    const failed = await task(WAYS.text, "fail it");
    assertEquals([failed.out.how, failed.out.why], ["failed", "it ended with exit 4: it did not work"]);
    const hang = await task(WAYS.text, "hang on", { after: 300 });
    assertEquals(hang.out.how, "stopped");
    // (told to end, a program has its moment to: one that does not take it is ended then, with all of its session)
    const deaf = await task({ protocol: "text", command: ["/bin/sh", "-c", "trap '' TERM; while :; do sleep 0.1; done"] }, "x", { after: 200 });
    assert(deaf.out.how === "stopped" && deaf.ms >= 150 + patience.cancel && deaf.ms < 3000, `${deaf.ms} ms`);
    const flood = await task(WAYS.text, "flood", { after: 1500 });
    assertEquals(flood.out.how, "stopped");
    assert(flood.out.answer.length <= 8_000 && flood.out.length > 100_000, `${flood.out.answer.length} kept of ${flood.out.length}`);
  },
});

Deno.test({
  name: "agent: a command its agent does not have, or that cannot be started, is said as that; and a program left running in the background, holding the output of one that has ended, is not waited for",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const none = await task({ protocol: "text", command: ["no-such-program-of-io"] }, "x");
    assert(none.out.how === "failed" && /^its command could not be started \(.*no-such-program-of-io/.test(none.out.why ?? ""), JSON.stringify(none.out));
    const t0 = Date.now(), left = await task({ protocol: "text", command: ["/bin/sh", "-c", "sleep 10 & echo done"] }, "x");
    assertEquals([left.out.how, left.out.answer], ["done", "done"]);
    assert(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
  },
});

Deno.test("agent: how an agent is run is said in its entry, a protocol and a command; anything else there is no way to run it, and a command is bounded", () => {
  assertEquals(wayOf(`${JSON.stringify({ protocol: "acp", command: ["gemini", "--experimental-acp"] })}\n`), { protocol: "acp", command: ["gemini", "--experimental-acp"] });
  for (const bad of ["", "{}", "recipe=codex\n", '{"protocol":"other","command":["x"]}', '{"protocol":"text","command":[]}', '{"protocol":"text","command":[""]}', '{"protocol":"text","command":"x"}', '{"protocol":"text","command":[1]}']) {
    assertEquals(wayOf(bad), undefined, bad);
  }
  assertEquals(commandOf(["sh", "-c", "a 'quoted' line\nand another"]), ["sh", "-c", "a 'quoted' line\nand another"]);
  for (const bad of [[], [""], Array(65).fill("x"), ["x".repeat(4097)], Array(8).fill("x".repeat(4000))]) {
    assert(((): boolean => {
      try {
        commandOf(bad);
        return false;
      } catch {
        return true;
      }
    })(), `${bad.length} words`);
  }
  assertEquals(shown(["codex-acp", "--model", "a model's name", "it's"]), "codex-acp --model 'a model'\\''s name' 'it'\\''s'");
});

Deno.test("agent: io-agent rejects conflicting login modes and invalid usage before touching a helper", async () => {
  const agent = new URL("../src/inside/agent.ts", import.meta.url).pathname;
  const cli = (...args: string[]) => new Deno.Command(Deno.execPath(), {
    args: ["run", "--no-config", agent, ...args], stdin: "null",
  }).output();
  const dec = new TextDecoder();
  const flags = ["--own-login", "--managed-model"];
  for (const flag of flags) {
    const words = ["helper", ...flags];
    assertEquals(wayToSet("test", [flag, "--protocol", "acp", "--", ...words]), {
      protocol: "acp", command: words, managedModel: flag === "--managed-model",
    });
    const conflict = await cli("set", "test", flag, "--protocol", "acp", flags.find((f) => f !== flag)!, "--", "helper");
    assert(!conflict.success && dec.decode(conflict.stderr).includes("either --own-login or --managed-model"));
  }
  for (const args of [["unknown"], ["set"], ["list", "--typo"], ["remove", "test", "extra"]]) {
    const out = await cli(...args);
    assertEquals(out.code, 2, dec.decode(out.stderr));
  }
  assert((await cli("--help")).success);
});

Deno.test("agent: io-subagent rejects unknown and incomplete flags and accepts literal task text after --", async () => {
  const opt = await Deno.makeTempDir();
  try {
    await Deno.symlink(Deno.execPath(), opt + "/deno");
    const script = new URL("../src/inside/io-subagent", import.meta.url).pathname;
    const cli = (...args: string[]) => new Deno.Command("/bin/sh", {
      args: [script, ...args], clearEnv: true, env: { IO_OPT: opt, DENO_DIR: opt + "/cache" },
    }).output();
    const dec = new TextDecoder();
    for (const args of [
      ["spawn", "--unknown", "task"], ["spawn", "task", "--wait"], ["spawn", "task", "--cwd"],
      ["spawn", "--cwd", "--wait", "5", "task"], ["spawn", "--wait", "invalid", "task"], ["spawn", "--cwd", "/shared"],
      ["wait"], ["wait", "handle", "--wait"], ["wait", "handle", "--other", "5"], ["status", "--other"], ["stop", "handle", "extra"],
    ]) {
      const r = await cli(...args);
      assertEquals(r.code, 2, args.join(" ") + "\n" + dec.decode(r.stderr));
      assert(dec.decode(r.stderr).includes("Usage: io-subagent"));
    }
    // A valid request reaches the delegation check. No token or broker is needed for this test.
    const literal = await cli("spawn", "--cwd", "/shared", "--wait", "5", "--", "--flag");
    assertEquals(literal.code, 1);
    assert(dec.decode(literal.stderr).includes("no subsubagents are assigned"));
  } finally {
    await Deno.remove(opt, { recursive: true });
  }
});

Deno.test("agent: io-agent run gives its agent of its caller's environment only what is named, and none of the names Io keeps for itself, the model's among them: a name refused ends it before anything runs, saying which", () => {
  const theirs: Record<string, string> = { OPENAI_API_KEY: "sk-1", LOGIN_CODE: "", IO_MODEL_KEY: "the word" };
  const get = (n: string) => theirs[n];
  // (what the caller does not have is not set; an empty value is a value)
  assertEquals(forwarded(["OPENAI_API_KEY", "LOGIN_CODE", "NOT_THERE"], get), { OPENAI_API_KEY: "sk-1", LOGIN_CODE: "" });
  assertEquals(forwarded([], get), {});
  const refused = (names: string[]) => {
    try {
      return `ran: ${JSON.stringify(forwarded(names, get))}`;
    } catch (e) {
      return (e as Error).message;
    }
  };
  for (const name of ["IO_MODEL_URL", "IO_MODEL_KEY", "IO_ENV_X", "LD_PRELOAD", "LD_LIBRARY_PATH", "GLIBC_TUNABLES", "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "NO_COLOR", "BASH_ENV", "ENV", "IFS", "PS4", "SHELLOPTS", "BASHOPTS", "PROMPT_COMMAND", "CDPATH", "GLOBIGNORE"]) {
    const said = refused(["OPENAI_API_KEY", name]);
    assertEquals(said, `${name}: this name is the environment's own, Io's, or steers how a program starts, and goes to no agent`);
  }
  assertEquals(refused(["LD_PRELOAD", "PATH"]), "LD_PRELOAD, PATH: these names are the environment's own, Io's, or steer how a program starts, and go to no agent");
  for (const name of ["", "A-B", "1X", "X=1", "X Y", "a;rm -rf /", "x".repeat(129)]) assert(refused([name]).startsWith("--env takes the name of a variable"), name);
  // its own environment: the six it is given, which nothing forwarded stands in for
  const sorted = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).sort());
  assertEquals(sorted(own("/home/coder", "coder", { HOME: "/root", OPENAI_API_KEY: "sk-1" })), sorted({
    OPENAI_API_KEY: "sk-1", HOME: "/home/coder", USER: "coder", LOGNAME: "coder", SHELL: "/bin/bash", LANG: "C.UTF-8", PATH: "/home/coder/.local/bin:/usr/local/bin:/usr/bin:/bin",
  }));
});

Deno.test("agent: /opt/io/io-agent carries the variables `run` names, and only those the caller has, each under a name of Io's own and as it was; a name that is none is not carried, and nothing after the command is looked at", async () => {
  // (the wrapper up to where it asks sudo, which no test does: then what it carried)
  const dir = await Deno.makeTempDir({ prefix: "io-w-" });
  try {
    const text = await Deno.readTextFile(new URL("../src/inside/io-agent", import.meta.url));
    await Deno.writeTextFile(`${dir}/w.sh`, `${text.slice(0, text.indexOf("export DENO_DIR"))}env | grep '^IO_ENV_' | sort; echo "keep=$keep"\n`);
    const carried = async (env: Record<string, string>, ...args: string[]) =>
      new TextDecoder().decode((await new Deno.Command("/bin/sh", { args: [`${dir}/w.sh`, ...args], clearEnv: true, env: { PATH: "/usr/bin:/bin", ...env }, stdout: "piped" }).output()).stdout).trim();
    const value = 'a "quoted" $value; `not run`\\';
    assertEquals(
      await carried({ KEY: value, EMPTY: "", OTHER: "not named" }, "run", "coder", "--cwd", "/shared", "--env", "KEY", "--env", "a;b", "--env", "EMPTY", "--env", "MISSING", "--", "sh", "--env", "OTHER"),
      `IO_ENV_EMPTY=\nIO_ENV_KEY=${value}\nkeep=,IO_ENV_KEY,IO_ENV_EMPTY`,
    );
    assertEquals(await carried({ KEY: "x" }, "list", "--env", "KEY"), "keep=");
    assertEquals(await carried({ KEY: "x" }, "run", "coder", "cmd", "--env", "KEY"), "keep=");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("agent: a run's transcript keeps what was printed up to its measure, and then says how much more there was", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-t-" });
  try {
    const t = new Transcript(await Deno.open(`${dir}/t.jsonl`, { create: true, write: true }), 21);
    for (const l of ["0123456789", "abcdefghi", "not kept", "nor this"]) t.line(l);
    t.close();
    assertEquals((await Deno.readTextFile(`${dir}/t.jsonl`)).split("\n"), ["0123456789", "abcdefghi", JSON.stringify({ io: "the transcript keeps the first 21 bytes of what was printed: 18 more were not kept" }), ""]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("agent: the folder a task works in is looked at before and after, without following a link or going into .git", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/src/.git`, { recursive: true });
    await Deno.writeTextFile(`${dir}/src/a.py`, "a");
    await Deno.writeTextFile(`${dir}/src/gone.txt`, "g");
    await Deno.writeTextFile(`${dir}/src/.git/HEAD`, "ref");
    const outside = await Deno.makeTempDir();
    await Deno.writeTextFile(`${outside}/secret`, "s");
    await Deno.symlink(outside, `${dir}/link`);
    const before = (await look(dir))!;
    assertEquals([...before.keys()].map((p) => p.slice(dir.length)).sort(), ["/link", "/src/a.py", "/src/gone.txt"]);
    await new Promise((r) => setTimeout(r, 20));
    await Deno.writeTextFile(`${dir}/src/a.py`, "a, longer");
    await Deno.writeTextFile(`${dir}/src/b.py`, "b");
    await Deno.remove(`${dir}/src/gone.txt`);
    await Deno.writeTextFile(`${dir}/src/.git/HEAD`, "another ref");
    await Deno.writeTextFile(`${outside}/secret`, "changed outside");
    const after = (await look(dir))!;
    assertEquals(changes(before, after).map((c) => [c.path.slice(dir.length), c.change]), [["/src/a.py", "changed"], ["/src/b.py", "added"], ["/src/gone.txt", "removed"]]);
    // a folder larger than is looked at whole is not known, and said so (nothing is made up of half of it)
    assertEquals(await look(dir, { entries: 2, depth: 32 }), undefined);
    await Deno.remove(outside, { recursive: true });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("agent: the runner's last line fits, whatever the files it lists are named: its answer is cut first, then files are left out and counted, and it is never not said", () => {
  const enc = new TextEncoder();
  // 50 files whose names are nearly all control characters: each is six bytes as JSON, past the line's measure
  const files = Array.from({ length: 50 }, (_, i) => ({ path: `${String(i).padStart(2, "0")}${"\u0001".repeat(250)}`, change: "added" }));
  const t0 = Date.now(), line = endLine({ how: "done", answer: "A".repeat(10_000), length: 10_000, files });
  assert(Date.now() - t0 < 2000, "it comes at once");
  assert(enc.encode(line).length <= LINE, `${enc.encode(line).length} bytes`);
  const end = JSON.parse(line).end;
  assertEquals(end.answer, "", "the answer is cut first");
  assert(end.files.length < 50 && end.more === 50 - end.files.length, `${end.files.length} files and ${end.more} more`);
  // and a short one is as it was
  assertEquals(JSON.parse(endLine({ how: "done", answer: "ok", files: [{ path: "a", change: "added" }] })).end, { how: "done", answer: "ok", files: [{ path: "a", change: "added" }] });
});
