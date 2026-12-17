// What the box's own agent asks the person, end to end (SPEC §7, §13): the agent's tool on its socket, the daemon,
// the real door behind its real socket with the secrets it keeps, and a device. A question is answered once, by a
// pick or by the person's own words; a secret is sealed on the device and kept by the door, and nothing the daemon
// stores, says to the agent or sends anywhere holds its value.
import { doorKey, provisionDoor } from "./doorworld.ts";
import { provision } from "./boxworld.ts";
import { computer, context, newBox, TEST_CONSOLE_KEY } from "./world.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { Client, type ClientEvents, Decided, Said, Unfit } from "../src/core/client.ts";
import { generate, type Identity } from "../src/core/keys.ts";
import { type Entry, statement } from "../src/core/log.ts";
import { hostTool } from "../src/box/agents.ts";
import { BoxServer } from "../src/box/box.ts";
import { Logs } from "../src/box/logs.ts";
import { doorClient, lineReader, serveDoor, writeLine } from "../src/door/socket.ts";
import { Door } from "../src/exec/door.ts";
import { FileSecrets, Keeper } from "../src/exec/secrets.ts";
import { seal, type SealKey } from "../src/core/seal.ts";
import { INSIDE } from "../src/net/gateway.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(check: () => T | undefined | false, ms = 5000): Promise<T> {
  for (const t0 = Date.now();; await sleep(5)) {
    const v = check();
    if (v !== undefined && v !== false) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out");
  }
}
/** A command "in the sandbox", for a test: on this computer, with exactly the environment it is given. */
const local = (argv: string[], env: Record<string, string>) =>
  new Deno.Command(argv[0], { args: argv.slice(1), env: { PATH: "/usr/bin:/bin", ...env }, clearEnv: true, stdin: "null", stdout: "piped", stderr: "piped" }).spawn();

/**
 * A whole box: its logs on disk, the real door with a keeper of secrets behind the door's own socket, the daemon, a
 * harness that takes what it is given (and says nothing), the agent's tools on their socket, and the person's laptop.
 */
async function start(o: { lies?: boolean; toolCall?: number; bare?: boolean } = {}) {
  const dir = await Deno.makeTempDir(), keys = await newBox(), logs = await Logs.create(dir, keys.pub);
  const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub }, token = "the-sandbox's-own";
  const add = async (d: Identity, name: string) => {
    const s = await statement(keys.root, keys.id, { type: "device.add", key: d.pub, name, after: logs.roster.after });
    await logs.append("box", computer, s.text, s.sig);
    return d;
  };
  const [laptop, phone] = await Promise.all([generate(), generate()]);
  await add(laptop, "laptop");
  await provision(dir, keys.id, laptop, phone);
  await provisionDoor(`${dir}/door`, keys.root, laptop, phone);
  const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
  const keeper = await Keeper.open({ key: keys.root, boxId: keys.id, store: new FileSecrets(`${dir}/door/secrets.json`), reading: () => door.reading(), authority: door.authority });
  const stop = new AbortController();
  await new Promise<void>((up) => void serveDoor(door, `${dir}/door.sock`, {}, up, stop.signal, { keeper, spawn: local }));
  // (`lies`: a daemon that asks the door for its list where a device asked it to let go of a secret)
  const link = doorClient(`${dir}/door.sock`);
  // (`bare`: the workspace runs on bare metal, as the daemon is told)
  const box = new BoxServer(keys.daemon, logs, o.lies ? { ...link, secrets: (nonce) => link.secrets(nonce) } : link, { consoleKey: TEST_CONSOLE_KEY, bare: o.bare });
  box.start();
  const given: string[] = [], stopped: string[] = [];
  await box.attach({
    name: "taker",
    // (`toolCall`: a harness that gives a call of a tool that long, as an agent attached through ACP does)
    ...(o.toolCall ? { toolCall: o.toolCall } : {}),
    start: (ev) => (ev.agents([{ name: "lead", state: "idle" }]), Promise.resolve()),
    send: (to, text) => (given.push(`${to}: ${text}`), Promise.resolve()),
    stop: (target) => (stopped.push(target), Promise.resolve()),
    close: () => Promise.resolve(),
  });
  void box.host(`${dir}/tools.sock`, token);
  while (!await Deno.stat(`${dir}/tools.sock`).then(() => true, () => false)) await sleep(5);
  await sleep(50);
  /** One call of one of Io's tools, as the agent's MCP server makes it; `left`: the caller hangs up. */
  const tool = async (m: Record<string, unknown>, left?: AbortSignal): Promise<{ text?: string; error?: string }> => {
    const conn = await Deno.connect({ transport: "unix", path: `${dir}/tools.sock` });
    left?.addEventListener("abort", () => conn.close());
    try {
      await writeLine(conn, { token, agent: "lead", ...m });
      return JSON.parse(await lineReader(conn)() || "{}");
    } catch {
      return {};
    } finally {
      try {
        conn.close();
      } catch { /* closed */ }
    }
  };
  const open = (me: Identity, ev: ClientEvents = {}) => {
    const [a, b] = pipePair();
    void box.serve(b, { console: me.id === keys.id });
    return Client.open(a, { ...context(addr.id, me), me, box: addr, doorKeyD: doorKey(me), name: "x", own: me.id === keys.id }, ev);
  };
  const c = await open(laptop);
  const done = async () => {
    c.close();
    box.close();
    stop.abort();
    await logs.close();
    await door.shutdown();
    door.close();
  };
  /** What the agent has open for the person now, once this device has it. */
  const asked = () => until(() => c.chat.open("lead"));
  const stored = () => Deno.readTextFile(`${dir}/chat.log`);
  const device = async (name: string) => {
    await c.addDevice(phone.pub, name);
    return phone;
  };
  return { dir, keys, logs, laptop, device, door, keeper, box, c, open, given, stopped, tool, asked, stored, done, doorAway: () => stop.abort() };
}

const QUESTION = { tool: "ask", question: "Which database?", options: [{ label: "Postgres", description: "what the team runs" }, "SQLite", { label: "Neither" }] };

Deno.test({
  name: "asking: the agent's question is a card on every device; the first pick answers it, and the agent is told what was picked",
  ...opts,
  fn: async () => {
    const w = await start(), phone = await w.open(await w.device("phone"));
    try {
      const call = w.tool(QUESTION), q = await w.asked();
      const ask = w.c.chat.asks.get(q)!;
      assertEquals([ask.by, ask.questions?.length, ask.questions?.[0].text, ask.questions?.[0].options], ["lead", 1, "Which database?", [{ label: "Postgres", note: "what the team runs" }, { label: "SQLite" }, { label: "Neither" }]]);
      assertEquals((await until(() => phone.chat.asks.get(q)))?.questions?.[0].text, "Which database?");
      assert(await w.c.answer(q, [[1]]));
      assertEquals(await call, { text: "The person chose: SQLite" });
      // the other device sees how it ended, and its own pick comes too late (the box says so, in the rules' words)
      assertEquals((await until(() => phone.chat.asks.get(q)?.end))?.how, "answered");
      assert((await assertRejects(() => phone.answer(q, [[0]]), "no such question is open")) instanceof Said);
      // several may be picked where the question says so
      const many = w.tool({ ...QUESTION, multiple: true }), q2 = await w.asked();
      await assertRejects(() => w.c.answer(q2, [[2, 0]]), "picks among");
      await w.c.answer(q2, [[0, 2]]);
      assertEquals(await many, { text: "The person chose: Postgres; Neither" });
      // up to four questions in one call are one card, answered as a whole: each has its pick, and a question that
      // takes one pick takes one
      const card = w.tool({ tool: "ask", questions: [{ question: "Which database?", options: ["Postgres", "SQLite"] }, { question: "And the port?", options: ["5432", "15432"] }, { question: "Which extras?", options: ["a", "b", "c"], multiple: true }] });
      const q3 = await w.asked();
      assertEquals(w.c.chat.asks.get(q3)?.questions?.map((x) => [x.text, x.multiple]), [["Which database?", undefined], ["And the port?", undefined], ["Which extras?", true]]);
      await assertRejects(() => w.c.answer(q3, [[0]]), "picks among");
      await assertRejects(() => w.c.answer(q3, [[0, 1], [0], [0]]), "picks among");
      await w.c.answer(q3, [[1], [0], [0, 2]]);
      assertEquals(await card, { text: "The person chose:\n- Which database?: SQLite\n- And the port?: 5432\n- Which extras?: a; c" });
      assert((await w.tool({ tool: "ask", questions: [] })).error?.includes("one to four"));
      assert((await w.tool({ tool: "ask", questions: Array(5).fill({ question: "?", options: ["a", "b"] }) })).error?.includes("one to four"));
      // nothing of this was said to the agent a second time, as a message
      assertEquals(w.given, []);
      // a question that is none is refused where it is asked, in words the agent can act on; nothing is stored of it
      const before = w.logs.length("chat");
      assert((await w.tool({ tool: "ask", question: "?", options: ["only one"] })).error?.includes("two to six"));
      assert((await w.tool({ tool: "ask", options: ["a", "b"] })).error?.includes("a question, please"));
      assert((await w.tool({ tool: "ask", question: "?", options: ["same", "same"] })).error?.includes("called the same"));
      assert((await w.tool({ tool: "ask", question: "?", options: "a, b" })).error?.includes("options"));
      assertEquals((await w.tool({ tool: "nope" })).error, "Io has no such tool");
      assertEquals(w.logs.length("chat"), before);
      // the computer's own key answers nothing: it is no device of the person's
      const con = await w.open(w.keys.root);
      await assertRejects(() => con.answer(q, [[0]]), "the console may administer devices and inspect the model");
      con.close();
    } finally {
      phone.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "asking: the person's own words answer what is open: the waiting agent is given them as the answer, and not a second time as a message",
  ...opts,
  fn: async () => {
    const w = await start();
    try {
      const call = w.tool(QUESTION), q = await w.asked();
      await w.c.say("neither of them: use the one we already have");
      assertEquals(await call, { text: "The person answered in their own words: neither of them: use the one we already have" });
      assertEquals(w.c.chat.asks.get(q)?.end?.how, "said");
      await sleep(50);
      assertEquals(w.given, []);
      // with nothing open, what the person says is a message for the agent, as ever
      await w.c.say("and tell me when it is done");
      await until(() => w.given.length === 1);
      assertEquals(w.given, ["lead: and tell me when it is done"]);
      // a card that is closed by its own cross, and the agent's next question in place of its last
      const closed = w.tool(QUESTION), q2 = await w.asked();
      await w.c.stop(q2);
      assertEquals(await closed, { text: "The person closed the question without answering." });
      assertEquals(w.stopped, [], "closing a card stops nobody");
      const first = w.tool(QUESTION), q3 = await w.asked();
      const second = w.tool({ ...QUESTION, question: "And which port?" });
      assertEquals(await first, { text: "You have asked the person something else since: this is closed." });
      const q4 = await until(() => w.c.chat.open("lead") !== q3 && w.c.chat.open("lead"));
      // a stop of the agent closes what it has open, and stops it
      await w.c.stop("lead");
      await second;
      assertEquals([w.c.chat.asks.get(q4)?.end?.how, w.stopped], ["stopped", ["lead"]]);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "asking: an answer that comes when nobody waits for it any more reaches the agent as a message",
  ...opts,
  fn: async () => {
    const w = await start(), wait = hostTool.wait;
    hostTool.wait = 150;
    try {
      // the tool has waited as long as it does: the question stays open, and it says so
      const late = await w.tool(QUESTION), q = await w.asked();
      assert(late.text?.includes("has not answered yet") && w.c.chat.asks.get(q)?.end === undefined);
      await w.c.answer(q, [[0]]);
      await until(() => w.given.length === 1);
      assertEquals(w.given, ["lead: [Io] You asked the person: Which database?\nThe person chose: Postgres"]);
      // a caller that hung up: the same
      const left = new AbortController(), gone = w.tool({ ...QUESTION, question: "And the port?" }, left.signal), q2 = await until(() => w.c.chat.open("lead"));
      left.abort();
      await gone;
      await sleep(50);
      await w.c.answer(q2, [[2]]);
      await until(() => w.given.length === 2);
      assert(w.given[1].endsWith("The person chose: Neither"));
    } finally {
      hostTool.wait = wait;
      await w.done();
    }
  },
});

Deno.test({
  name: "asking: a secret is typed on a device, sealed there and kept by the door; the records say that it is kept and hold nothing of it; the agent uses it by name and is never told it",
  ...opts,
  fn: async () => {
    const w = await start(), value = "424242-the-code";
    try {
      // not bound: for a command's environment
      const call = w.tool({ tool: "ask_secret", name: "LOGIN_CODE", purpose: " the code  the login\nasks for " }), s = await w.asked();
      assertEquals(w.c.chat.asks.get(s)?.secret, { name: "LOGIN_CODE", purpose: "the code the login asks for" } as never);
      // what a device will not seal is said before anything is sealed
      assert((await assertRejects(() => w.c.giveSecret(s, ""), "nothing to keep")) instanceof Unfit);
      const kept = await w.c.giveSecret(s, value);
      const said = await call;
      assert(said.text?.startsWith("The person saved LOGIN_CODE.") && said.text.includes("run_with_secret") && !said.text.includes(value), said.text);
      const end = w.c.chat.asks.get(s)?.end;
      assertEquals([end?.how, end?.how === "kept" && end.device, w.c.entries.chat.at(-1)?.hash], ["kept", w.laptop.id, kept]);
      assert((await assertRejects(() => w.c.giveSecret(s, value), "saved already")) instanceof Decided);
      // the agent runs a command with it: noted in the conversation first, and what it printed comes back masked
      const ran = await w.tool({ tool: "run_with_secret", secrets: ["LOGIN_CODE"], command: 'echo "the code is $LOGIN_CODE"', cwd: w.dir, path: "/usr/bin:/bin" });
      assertEquals(ran, { text: "exit 0\nthe code is [LOGIN_CODE]\n" });
      // (a step, and how it ended is said of it: by the command's exit code)
      const noted = w.c.entries.chat.findLast((e: Entry) => e.body.type === "step");
      assertEquals(noted?.body.type === "step" && noted.body.text, 'runs a command with LOGIN_CODE: echo "the code is $LOGIN_CODE"');
      const ended = await until(() => w.c.entries.chat.find((e: Entry) => e.body.type === "ended" && e.body.of === noted?.hash));
      assertEquals(ended.body.type === "ended" && [ended.body.how, ended.body.note], ["done", undefined]);
      // bound to a host: the agent is told where to send its requests, and the one line for git; it goes into no environment
      const bound = w.tool({ tool: "ask_secret", name: "GITHUB_TOKEN", purpose: "to push the branch", host: "GitHub.com", path_prefix: "/acme/", auth: "basic", user: "x-access-token" }), g = await w.asked();
      assertEquals(w.c.chat.asks.get(g)?.secret?.host, "github.com");
      assert((await assertRejects(() => w.c.giveSecret(g, "two\nlines"), "one line")) instanceof Unfit);
      await w.c.giveSecret(g, "tok_realtoken");
      // (its address holds the word the door made for it, which the door's list says and the gateway requires)
      const cap = w.keeper.bound().find((b) => b.name === "GITHUB_TOKEN")!.cap;
      const how = (await bound).text ?? "", base = `http://${INSIDE.gateway}:${INSIDE.secrets}/GITHUB_TOKEN-${cap}/acme/`;
      assert(how.includes(`send requests for https://github.com/acme/… to ${base}…`) && how.includes(`git config --global url."${base}".insteadOf "https://github.com/acme/"`) && how.includes("basic auth, for the user x-access-token"), how);
      assertEquals(w.keeper.bound().map((b) => [b.name, b.host, b.prefix, b.value]), [["GITHUB_TOKEN", "github.com", "/acme/", "tok_realtoken"]]);
      assert((await w.tool({ tool: "run_with_secret", secrets: ["GITHUB_TOKEN"], command: "env" })).error?.includes("bound to github.com"));
      // what is kept is the door's to say: to a device, signed; to the agent, by name and use
      assertEquals((await w.c.secrets()).secrets.map((k) => [k.name, k.device, k.host]), [["GITHUB_TOKEN", w.laptop.id, "github.com"], ["LOGIN_CODE", w.laptop.id, undefined]]);
      const names = (await w.tool({ tool: "secrets" })).text ?? "";
      assert(names.includes("GITHUB_TOKEN. It never enters your workspace") && names.includes("LOGIN_CODE. It is never shown to you"), names);
      // nothing the daemon stored, said to the agent or sent to the device holds either value
      const everything = `${await w.stored()} ${await Deno.readTextFile(`${w.dir}/box.log`)} ${JSON.stringify(w.given)} ${JSON.stringify(w.c.entries.chat.map((e) => e.raw))} ${how} ${names}`;
      assert(!everything.includes(value) && !everything.includes("tok_realtoken") && !everything.includes("424242"));
      assert((await Deno.readTextFile(`${w.dir}/door/secrets.json`)).includes(value), "the door's own folder holds it");
      // the person removes one: the door lets go of it and says so, the conversation has a note, the agent's command finds none
      assertEquals((await w.c.secrets("LOGIN_CODE")).secrets.map((k) => k.name), ["GITHUB_TOKEN"]);
      await until(() => w.c.entries.chat.some((e) => e.body.type === "say" && e.by.kind === "box" && e.body.text.includes("The secret LOGIN_CODE was removed")));
      assert((await w.tool({ tool: "run_with_secret", secrets: ["LOGIN_CODE"], command: "env" })).error?.includes("no secret is kept under the name LOGIN_CODE"));
      assertEquals((await w.c.secrets("LOGIN_CODE")).secrets.length, 1); // (gone already: nothing more to let go of, and no second note)
      // what is asked for has a form, said to the agent in words; and a name the environment has itself is not asked under
      assert((await w.tool({ tool: "ask_secret", name: "token", purpose: "x" })).error?.includes("capital letters"));
      assert((await w.tool({ tool: "ask_secret", name: "TOKEN" })).error?.includes("empty or too long"));
      for (const name of ["PATH", "USER", "IO_MODEL_KEY"]) assert((await w.tool({ tool: "ask_secret", name, purpose: "x" })).error?.includes("environment has itself"), name);
      assert((await w.tool({ tool: "ask_secret", name: "TOKEN", purpose: "x", auth: "basic" })).error?.includes("give the host too"));
      assert((await w.tool({ tool: "ask_secret", name: "TOKEN", purpose: "x", host: "localhost" })).error?.includes("bound to a host by its name"));
      assert((await w.tool({ tool: "run_with_secret", secrets: ["tok_realtoken"], command: "env" })).error?.includes("never their values"));
      assert((await w.tool({ tool: "run_with_secret", secrets: [], command: "env" })).error?.includes("names of the secrets"));
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "asking: on bare metal nothing adds a bound secret to a request, and the agent is told no address for one: one asked for before is said to be of no use here, and none is asked for (SPEC §15)",
  ...opts,
  fn: async () => {
    const w = await start({ bare: true });
    try {
      // one the agent asked for before this computer ran Io on bare metal, which the person gives now: the agent, which
      // waits for it no more, is told so in a message, and the secrets tool lists it, each with no address
      const before = await w.logs.write({ kind: "agent", name: "lead" }, { type: "secret", name: "API_TOKEN", purpose: "to call the API", host: "api.example.com", auth: "bearer" });
      await until(() => w.c.chat.asks.get(before.hash));
      await w.c.giveSecret(before.hash, "tok_realtoken");
      const cap = (await until(() => w.keeper.bound().find((b) => b.name === "API_TOKEN")))!.cap;
      const told = await until(() => w.given.find((g) => g.includes("The person saved API_TOKEN")));
      // an unbound one is used as anywhere else
      const call = w.tool({ tool: "ask_secret", name: "LOGIN_CODE", purpose: "the code the login asks for" }), s = await w.asked();
      await w.c.giveSecret(s, "424242-the-code");
      assert((await call).text?.includes("run_with_secret"));
      const names = (await w.tool({ tool: "secrets" })).text ?? "";
      const useless = "It is for requests to https://api.example.com/…, and cannot be used here";
      assert(told.includes(useless) && names.includes(`API_TOKEN. ${useless}`) && names.includes("LOGIN_CODE. It is never shown to you"), `${told}\n${names}`);
      assert(![told, names].some((t) => t.includes(INSIDE.gateway) || t.includes(cap) || t.includes("git config")), `${told}\n${names}`);
      // a bound one is refused before the person is asked for anything, and the agent is told the way that works
      const refused = await w.tool({ tool: "ask_secret", name: "GITHUB_TOKEN", purpose: "to push the branch", host: "github.com" });
      assert(refused.error?.includes("cannot be used on this computer") && refused.error.includes("without host"), JSON.stringify(refused));
      assert(!w.c.chat.open("lead") && !(await w.stored()).includes("GITHUB_TOKEN"));
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "asking: a secret the person does not give is said so; one sealed for a card their words had just closed is kept all the same; a command with a secret ends when its agent is stopped; and a door that is away is given nothing",
  ...opts,
  fn: async () => {
    const w = await start();
    try {
      const call = w.tool({ tool: "ask_secret", name: "NPM_TOKEN", purpose: "to publish the package" });
      await w.asked();
      await w.c.say("I have none: publish it by hand later");
      assertEquals(await call, { text: "The person did not save NPM_TOKEN. They wrote instead: I have none: publish it by hand later" });
      const closed = w.tool({ tool: "ask_secret", name: "NPM_TOKEN", purpose: "to publish the package" }), s = await w.asked();
      await w.c.stop(s);
      assertEquals(await closed, { text: "The person did not save NPM_TOKEN: they closed the request." });
      assertEquals(w.given, []);
      // a secret sealed for a card that the person's own words had closed a moment before is kept all the same, and
      // the agent, which waits no more, is told in a message
      const again = w.tool({ tool: "ask_secret", name: "NPM_TOKEN", purpose: "to publish the package" }), s2 = await w.asked();
      await w.c.say("wait");
      await again;
      await w.c.giveSecret(s2, "npm_abc");
      await until(() => w.given.length === 1);
      assert(w.given[0].startsWith("lead: [Io] The person saved NPM_TOKEN.") && !w.given[0].includes("npm_abc"), w.given[0]);
      assertEquals(w.c.chat.asks.get(s2)?.end?.how, "kept");
      // a command that runs with it is ended when the person stops the agent
      // (a minute: however busy the computer is, the stop comes long before the command would end by itself, and how
      // soon it ends is counted from the stop)
      const slow = w.tool({ tool: "run_with_secret", secrets: ["NPM_TOKEN"], command: "sleep 60; echo done", cwd: w.dir });
      const step = await until(() => w.c.entries.chat.find((e) => e.body.type === "step" && e.body.text.includes("sleep 60")), 30_000);
      // ...and so is one whose call names another agent: the call's agent is whatever its caller says, and this
      // socket is the person's own agent's alone, so a stop of that agent ends every command that came through it
      const named = w.tool({ tool: "run_with_secret", agent: "someone-else", secrets: ["NPM_TOKEN"], command: "sleep 61; echo done", cwd: w.dir });
      await until(() => w.c.entries.chat.find((e) => e.body.type === "step" && e.body.text.includes("sleep 61")), 30_000);
      await sleep(200);
      const t0 = Date.now();
      await w.c.stop("lead");
      assertEquals(await slow, { error: "it was stopped" });
      assertEquals(await Promise.race([named, sleep(4000).then(() => ({ error: "still running 4 s after the stop" }))]), { error: "it was stopped" });
      assert(Date.now() - t0 < 4000, `ended ${Date.now() - t0} ms after the stop`);
      // (and the step says so: stopped, not done)
      const ended = await until(() => w.c.entries.chat.find((e) => e.body.type === "ended" && e.body.of === step.hash), 30_000);
      assertEquals(ended.body.type === "ended" && ended.body.how, "stopped");
      // (a stop holds nothing back afterwards: the agent asks what it likes, and the person answers or writes)
      const after = w.tool({ tool: "ask_secret", name: "OTHER", purpose: "x" });
      await w.asked();
      await w.c.say("go on");
      assertEquals(await after, { text: "The person did not save OTHER. They wrote instead: go on" });
      // a door that is away gives no key: nothing is sealed, nothing is saved, and that is what is said
      const q = w.tool({ tool: "ask_secret", name: "OTHER", purpose: "x" }), s3 = await w.asked();
      w.doorAway();
      await assertRejects(() => w.c.giveSecret(s3, "a-value"), "door did not answer");
      assertEquals(w.c.chat.asks.get(s3)?.end, undefined);
      void q;
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "asking: a secret the door kept, whose answer was lost on its way, is said to be kept when the device tries again, and the conversation is told; a removal the door did not make is not taken for one",
  ...opts,
  fn: async () => {
    const w = await start();
    try {
      // the door keeps it, and what it said was lost: the daemon wrote no `kept`, and the agent still waits
      const call = w.tool({ tool: "ask_secret", name: "LOGIN_CODE", purpose: "the code" }), s = await w.asked();
      const k = await w.keeper.sealKey(w.laptop.id, s) as SealKey;
      await w.keeper.keep(w.laptop.id, await seal(w.laptop, k, "424242", { root: w.keys.root.pub, doorKeyD: doorKey(w.laptop), purpose: "secret" }));
      assertEquals(w.c.chat.asks.get(s)?.end, undefined);
      // the person tries again: the door says it keeps it, the daemon writes what the chat lacked, and nobody types it twice
      assert((await assertRejects(() => w.c.giveSecret(s, "424242"), "saved already")) instanceof Error);
      assertEquals((await until(() => w.c.chat.asks.get(s)?.end))?.how, "kept");
      assert((await call).text?.startsWith("The person saved LOGIN_CODE."));
    } finally {
      await w.done();
    }
    // a daemon that turns a removal into a reading: the device is given the door's own list, which still holds it, and says so
    const l = await start({ lies: true });
    try {
      const call = l.tool({ tool: "ask_secret", name: "NPM_TOKEN", purpose: "to publish" }), s = await l.asked();
      await l.c.giveSecret(s, "npm_abc");
      await call;
      await assertRejects(() => l.c.secrets("NPM_TOKEN"), "still keeps NPM_TOKEN: it was not removed");
      assertEquals((await l.c.secrets()).secrets.map((k) => k.name), ["NPM_TOKEN"]);
    } finally {
      await l.done();
    }
  },
});

Deno.test({
  name: "asking: with a harness that gives a call of a tool less time than Io's own waits (an agent attached through ACP: a minute), a call is answered before the harness would give it up: a question that its card is still open, with the person's answer after as a message; a command with a secret has that time, is ended at it, and its answer says why",
  ...opts,
  fn: async () => {
    // (a call is answered 300 ms before the harness's 2.3 s for it are up: after 2 s)
    const w = await start({ toolCall: 2300 }), before = hostTool.before;
    hostTool.before = 300;
    try {
      const t0 = Date.now(), late = await w.tool(QUESTION), q = await w.asked(), took = Date.now() - t0;
      assert(late.text?.includes("has not answered yet") && w.c.chat.asks.get(q)?.end === undefined, JSON.stringify(late));
      assert(took >= 1500 && took < 2300, `answered after ${took} ms`);
      await w.c.answer(q, [[0]]);
      await until(() => w.given.length === 1);
      assertEquals(w.given, ["lead: [Io] You asked the person: Which database?\nThe person chose: Postgres"]);
      // a command with a secret: the call's 2 s, not the 300 it asks for, nor the 120 it would have unasked
      // (the command becomes its last program, so that ending it leaves nothing of it running on this computer)
      const call = w.tool({ tool: "ask_secret", name: "LOGIN_CODE", purpose: "the code" }), s = await w.asked();
      await w.c.giveSecret(s, "424242");
      await call;
      for (const timeout of [300, undefined]) {
        const t1 = Date.now(), ran = await w.tool({ tool: "run_with_secret", secrets: ["LOGIN_CODE"], command: "echo began; exec sleep 25", cwd: w.dir, path: "/usr/bin:/bin", timeout });
        assertEquals(ran, { text: "its time was up (2 s: a call of a tool gets no longer from the software you run in), and it was ended\nbegan\n" });
        assert(Date.now() - t1 < 2300 + 2000, `ended after ${Date.now() - t1} ms`);
      }
      // (one that asks for less has what it asks for, and is told nothing of the call's time)
      const brief = await w.tool({ tool: "run_with_secret", secrets: ["LOGIN_CODE"], command: "echo began; exec sleep 25", cwd: w.dir, path: "/usr/bin:/bin", timeout: 1 });
      assertEquals(brief, { text: "its time was up, and it was ended\nbegan\n" });
    } finally {
      hostTool.before = before;
      await w.done();
    }
  },
});
