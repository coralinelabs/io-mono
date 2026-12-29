// What a person says to a workspace whose agent is not there yet (SPEC §13): while one is being set up, started or
// connected, their words wait for it, in order, through a restart of the daemon, and are given to it when it is
// there; where none is coming, they are told why, and are given to nobody. The daemon with a door that answers as the
// real one does (why it starts no agent), a harness played by the test, and a device; and the door's own words for a
// harness that could not be started.
import { context } from "./world.ts";
import { assert, assertEquals } from "./assert.ts";
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { Client } from "../src/core/client.ts";
import { generate } from "../src/core/keys.ts";
import { type Entry, statement } from "../src/core/log.ts";
import type { AgentInfo } from "../src/core/wire.ts";
import { BoxServer } from "../src/box/box.ts";
import { type Harness, Said } from "../src/box/harness.ts";
import { Logs } from "../src/box/logs.ts";
import { failedStart, noAgent } from "../src/exec/model.ts";
import { provision, quietDoor } from "./boxworld.ts";
import { computer, newBox } from "./world.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(check: () => T | undefined | false, ms = 5000): Promise<T> {
  for (const t0 = Date.now();; await sleep(5)) {
    const v = check();
    if (v !== undefined && v !== false) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out");
  }
}

const READY = "Getting ready. What you say waits until then.";
const NONE = "The agent has no model yet: connect one in the settings, in the line that shows the model. It starts when one is there.";
const FAILED = "The agent could not be started: its setup ended with an error (exit 1). Io keeps trying.";

/**
 * A box on disk whose door says why it starts no agent (`why`: what the real door answers, `{}` where it starts one;
 * nothing: a door that cannot be asked), and a daemon over it that can be started again (`daemon`).
 */
async function world(why: () => Record<string, unknown> | undefined) {
  const dir = await Deno.makeTempDir(), keys = await newBox();
  let logs = await Logs.create(dir, keys.pub);
  const laptop = await generate();
  const s = await statement(keys.root, keys.id, { type: "device.add", key: laptop.pub, name: "laptop", after: logs.roster.after });
  await logs.append("box", computer, s.text, s.sig);
  await provision(dir, keys.id, laptop);
  const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub };
  /**
   * A daemon over the records as they are, with the device connected; `again`: after the one before was closed;
   * `workspace`: a box with one, where a stop of the agent is the door's (it ends the agent's programs) and its harness
   * is attached anew after it.
   */
  const daemon = async (again = false, workspace = false) => {
    if (again) logs = await Logs.open(dir, keys.id);
    const model = (q: Record<string, unknown>) => {
      const w = q.why ? why() : { refused: "not asked here" };
      return w ? Promise.resolve(w) : Promise.reject(new Error("the door is away"));
    };
    const box = new BoxServer(keys.daemon, logs, { ...quietDoor(keys.root, logs), model, ...(workspace ? { end: () => Promise.resolve(1) } : {}) }, workspace ? { workspace } : undefined);
    await box.start();
    const lists: AgentInfo[][] = [];
    const [a, b] = pipePair();
    void box.serve(b);
    const c = await Client.open(a, { ...context(addr.id, laptop), me: laptop, box: addr, name: "x" }, { agents: (l) => lists.push(l) });
    /**
     * A harness that takes what it is given: what it was given, in its order, with what came ahead of it. `take`: how
     * its send settles for each (left out: at once), as an agent attached through ACP settles a prompt when its turn ends.
     */
    const given: { to: string; text: string; before?: string }[] = [];
    const harness = (knows: "all" | "nothing" = "nothing", begin: Promise<void> = Promise.resolve(), take?: (text: string) => Promise<void>): Harness => ({
      name: "played",
      knows,
      // (`begin`: its start waits for that, and fails where that does)
      start: (ev) => begin.then(() => ev.agents([{ name: "lead", state: "idle" }])),
      send: (to, text, before) => (given.push({ to, text, ...(before === undefined ? {} : { before }) }), take ? take(text) : Promise.resolve()),
      stop: () => Promise.resolve(),
      close: () => Promise.resolve(),
    });
    /** What the daemon's file of what is owed keeps as waiting for the person's own agent (`early`): its words, in order. */
    const waiting = (): string[] => {
      const kept = JSON.parse(Deno.readTextFileSync(`${logs.dir}/owed.json`)) as { early?: { text: string }[] };
      return (kept.early ?? []).map((m) => m.text);
    };
    /** The conversation as it is stored: who said what, and of what kind. */
    const lines = () =>
      c.entries.chat.map((e: Entry) => {
        const b = e.body, who = e.by.kind === "agent" ? e.by.name : e.by.kind;
        return b.type === "say" || b.type === "activity" || b.type === "failed" ? `${who} ${b.type}: ${b.text}` : `${who} ${b.type}`;
      });
    const close = async () => {
      c.close();
      box.close();
      await logs.close();
      await sleep(50);
    };
    return { box, c, lists, given, harness, waiting, lines, close };
  };
  return { daemon, done: () => Deno.remove(dir, { recursive: true }).catch(() => {}) };
}

Deno.test({
  name: "ready: while an agent is being set up, started or connected, what the person says waits for it, in its order: said once, as a step of the agent's and no note, with the agent shown as coming and at work on it; and it is given when the agent is there, as the person's own messages, not as the conversation so far",
  ...opts,
  fn: async () => {
    const w = await world(() => ({})), d = await w.daemon();
    try {
      // (whoever keeps the harness attached looks, as it does twice a minute: one is coming, and nothing waits yet)
      await d.box.expect();
      await until(() => d.lists.length > 0);
      assertEquals(d.lists.at(-1), [{ name: "lead", state: "gone", coming: true, tier: 0 }]);
      await d.c.say("Hello Cora");
      await d.c.say("And a second thing");
      await until(() => d.lines().includes(`lead activity: ${READY}`));
      await sleep(100);
      // (said once, behind the first of them; no note of the box's: these turns are owed their answers)
      assertEquals([...d.lines()].sort(), ["you say: Hello Cora", "you say: And a second thing", `lead activity: ${READY}`].sort());
      assertEquals(d.lists.at(-1), [{ name: "lead", state: "working", coming: true, tier: 0 }]);
      // the agent is there: a new session, which is given the two as the person's own messages, in their order, and is
      // not told them as the conversation so far (nothing else was said: nothing is told)
      await d.box.attach(d.harness());
      await until(() => d.given.length === 2);
      assertEquals(d.given, [{ to: "lead", text: "Hello Cora" }, { to: "lead", text: "And a second thing" }]);
      assertEquals(d.lists.at(-1), [{ name: "lead", state: "idle", tier: 0 }]);
      // (and what is said now goes to it as ever)
      await d.c.say("Thanks");
      await until(() => d.given.length === 3);
      assertEquals(d.given[2], { to: "lead", text: "Thanks" });
      assertEquals(d.lines().filter((l) => l.startsWith("box ")), []);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "ready: a restart of the daemon while the agent is getting ready loses nothing that was said: what waited is read back, waits on, is not said to wait a second time, and is given when the agent is there",
  ...opts,
  fn: async () => {
    const w = await world(() => ({}));
    let d = await w.daemon();
    try {
      await d.c.say("Hello Cora");
      await d.c.say("And a second thing");
      await until(() => d.lines().includes(`lead activity: ${READY}`));
      await d.close();
      d = await w.daemon(true);
      await d.box.expect();
      await d.c.say("And a third, after the restart");
      await sleep(200);
      assertEquals(d.lines().filter((l) => l === `lead activity: ${READY}`).length, 1, "said once");
      assertEquals(d.lists.at(-1), [{ name: "lead", state: "working", coming: true, tier: 0 }]);
      await d.box.attach(d.harness());
      await until(() => d.given.length === 3);
      assertEquals(d.given.map((g) => g.text), ["Hello Cora", "And a second thing", "And a third, after the restart"]);
      assertEquals(d.lines().filter((l) => l.startsWith("box ")), []);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "ready: what the person says while their agent is coming is never dropped: 40 messages over 30 minutes (of the test's clock), 20 while the door starts one and 20 while its harness is held from starting, all wait, nothing says one was not kept, and when it starts it is given all 40, in order, each once the harness has taken the one before",
  ...opts,
  fn: async () => {
    const w = await world(() => ({})), d = await w.daemon(), day = Date.now;
    let passed = 0;
    Date.now = () => day() + passed;
    try {
      const said = Array.from({ length: 40 }, (_, i) => `message ${i + 1} of forty`);
      // twenty while none is attached and the door says one is coming, a message every 45 s; whoever keeps the
      // harness attached looks twice a minute, as it does
      for (const text of said.slice(0, 20)) {
        await d.c.say(text);
        passed += 45_000;
        await d.box.expect();
      }
      // its harness is attached and held from starting: twenty more, over the next quarter of an hour
      let begin!: () => void;
      const held = new Promise<void>((r) => begin = r);
      // (a harness that takes one message at a time, as an agent attached through ACP does: its send settles when it
      // has finished with the message, and it refuses a ninth that waits)
      let waiting = 0;
      const one = d.harness("nothing", held), slow = {
        ...one,
        send: async (to: string, text: string, before?: string) => {
          if (waiting >= 8) throw new Error("too many messages are waiting for this conversation");
          waiting++;
          await sleep(5);
          waiting--;
          return await one.send(to, text, before);
        },
      };
      const attached = d.box.attach(slow);
      for (const text of said.slice(20)) {
        await d.c.say(text);
        passed += 45_000;
        await d.box.expect();
      }
      await sleep(100);
      assertEquals([passed, d.given.length], [30 * 60_000, 0]);
      assertEquals(d.lines().filter((l) => l.startsWith("box ")), [], "nothing was let go, and nothing said not to be kept");
      // it starts: all forty, oldest first, as the person's own messages
      begin();
      await attached;
      await until(() => d.given.length === 40, 20_000);
      assertEquals(d.given.map((g) => g.text), said);
      assertEquals(d.lines().filter((l) => l.startsWith("box ")), []);
      // and what is said now goes to it as ever, behind them
      await d.c.say("and one more");
      await until(() => d.given.length === 41);
      assertEquals(d.given[40].text, "and one more");
    } finally {
      Date.now = day;
      await d.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "ready: where no agent is coming, a message is given to nobody and the conversation says why, in the door's sentence; a trial whose key is on its way is one that is coming; a door that cannot be asked says only that no agent is connected",
  ...opts,
  fn: async () => {
    let why: Record<string, unknown> | undefined = { waits: NONE, kind: "none" };
    const w = await world(() => why), d = await w.daemon();
    try {
      await d.c.say("Hello Cora");
      await until(() => d.lines().includes(`box say: ${NONE}`));
      assertEquals(d.lines(), ["you say: Hello Cora", `box say: ${NONE}`]);
      assert(!d.lists.some((l) => l.some((a) => a.coming)), "not shown as coming");
      // a trial that has not given its key, and refused nothing: it comes by itself, and what is said waits for it
      why = { waits: "The agent waits for its trial model: the service that lends it has not given this computer its key. Io keeps asking; you can also connect a model of your own in the settings, in the line that shows the model.", kind: "trial", soon: true };
      await d.c.say("Are you there?");
      await until(() => d.lines().includes(`lead activity: ${READY}`));
      // the door cannot be asked: nothing is known, and nothing waits (what waited is told so)
      why = undefined;
      await d.c.say("And now?");
      const away = "No agent is connected right now; Io keeps trying.";
      await until(() => d.lines().some((l) => l.startsWith(`box say: ${away}`)));
      assertEquals(d.lines().at(-1), `box say: ${away} The 2 messages you wrote while it was getting ready were not given to it: say them again when the agent is there.`);
      // the agent that comes later is given none of them (a new session is told the conversation so far, with them in it)
      why = {};
      await d.box.attach(d.harness());
      await d.c.say("Hello again");
      await until(() => d.given.length === 1);
      assertEquals(d.given[0].text, "Hello again");
      assert(d.given[0].before?.includes("Hello Cora") && d.given[0].before.includes("And now?"), d.given[0].before);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "ready: an agent that stops coming while something waits for it (its harness could not be started; or the one that runs cannot be reached) lets go of what waited, with the reason and how many were not given; until one is attached, what is said to one that cannot be reached is told so",
  ...opts,
  fn: async () => {
    let why: Record<string, unknown> = {};
    const w = await world(() => why), d = await w.daemon();
    try {
      await d.c.say("Hello Cora");
      await until(() => d.lines().includes(`lead activity: ${READY}`));
      // the harness's start came to nothing: the next look (twice a minute) finds the door's reason
      why = { waits: FAILED, kind: "failed" };
      await d.box.expect();
      const gone = `box say: ${FAILED} What you wrote while it was getting ready was not given to it: say it again when the agent is there.`;
      await until(() => d.lines().includes(gone));
      assertEquals(d.lists.at(-1)?.some((a) => a.coming), false);
      // it is started after all, and what is said now waits for it again, and is said to
      why = {};
      await d.c.say("Second try");
      await until(() => d.lines().filter((l) => l === `lead activity: ${READY}`).length === 2);
      // (what waits for one that is still said to come waits for as long as that takes: looked at again an hour
      // later, by the test's clock, nothing is let go)
      const day = Date.now;
      Date.now = () => day() + 3600_000;
      try {
        await d.box.expect();
        await sleep(40);
      } finally {
        Date.now = day;
      }
      assertEquals(d.lines().filter((l) => l.startsWith("box say:")), [gone]);
      // the daemon cannot reach the one that runs: said, and what waited is let go; what is said then is told the same
      await d.c.say("Third try");
      await sleep(100);
      assertEquals(d.lines().filter((l) => l === `lead activity: ${READY}`).length, 2, "said once for what waits");
      const unreached = "The agent cannot be reached; Io keeps trying.";
      d.box.unreached(unreached);
      await until(() => d.lines().at(-1) === `box say: ${unreached} The 2 messages you wrote while it was getting ready were not given to it: say them again when the agent is there.`);
      await d.c.say("Fourth try");
      await until(() => d.lines().at(-1) === `box say: ${unreached}`);
      // attached: given nothing of what was let go, and what is said now goes to it
      await d.box.attach(d.harness("all"));
      await d.c.say("Fifth try");
      await until(() => d.given.length === 1);
      assertEquals(d.given, [{ to: "lead", text: "Fifth try" }]);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "ready: what the person says to the lead while a harness is being attached that then does not start waits on for the one that does, and is not told that it was not taken",
  ...opts,
  fn: async () => {
    const w = await world(() => ({})), d = await w.daemon();
    try {
      let fail!: (e: Error) => void;
      const first = d.box.attach(d.harness("all", new Promise<void>((_, no) => fail = no)));
      await sleep(50);
      await d.c.say("Hello Cora");
      await sleep(100);
      fail(new Error("it does not answer yet"));
      await first.then(() => assert(false, "it did not start"), () => {});
      await until(() => d.lines().includes(`lead activity: ${READY}`));
      assert(!d.lines().some((l) => l.startsWith("box ")), d.lines().join(" | "));
      await d.box.attach(d.harness("all"));
      await until(() => d.given.length === 1);
      assertEquals(d.given, [{ to: "lead", text: "Hello Cora" }]);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "ready: a stop of the agent while something waits for it lets go of that as of what waits in a harness: it is said not to have been read, and the agent that comes is not given it",
  ...opts,
  fn: async () => {
    const w = await world(() => ({})), d = await w.daemon();
    try {
      await d.c.say("Hello Cora");
      await d.c.say("And a second thing");
      await until(() => d.lines().includes(`lead activity: ${READY}`));
      await d.c.stop("lead");
      await until(() => d.lines().includes("lead failed: 2 messages that were waiting were not read, because the agent was stopped."));
      await d.box.attach(d.harness("all"));
      await d.c.say("Start over");
      await until(() => d.given.some((g) => g.text === "Start over"));
      assertEquals(d.given.map((g) => g.text), ["Start over"]);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "ready: a message of what waited that the harness refuses in its own words as it is handed over (Said, as the ACP adapter does for a prompt that fails before it began) lets the hand-over go on: every later message is given, in its order",
  ...opts,
  fn: async () => {
    const w = await world(() => ({})), d = await w.daemon();
    try {
      await d.box.expect();
      await d.c.say("one, while no agent is there");
      await d.c.say("two, while no agent is there");
      await until(() => d.waiting().length === 2);
      let first = true;
      await d.box.attach(d.harness("all", Promise.resolve(), () => first ? (first = false, Promise.reject(new Said("the agent refused the prompt before it began"))) : Promise.resolve()));
      await until(() => d.given.length === 2);
      await d.c.say("three, after the agent is there");
      await until(() => d.given.length === 3);
      assertEquals(d.given.map((g) => g.text), ["one, while no agent is there", "two, while no agent is there", "three, after the agent is there"]);
      assertEquals(d.waiting(), []);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "ready: what the person writes after a stop waits for the harness that is started again, and is handed to it the same way: one message that harness refuses in its own words lets the next go on",
  ...opts,
  fn: async () => {
    const w = await world(() => ({})), d = await w.daemon(false, true);
    try {
      await d.box.attach(d.harness("all"));
      await d.c.stop("lead");
      await d.c.say("one, after the stop");
      await sleep(100);
      assertEquals(d.given, [], "it waits for the harness that is started again");
      let first = true;
      await d.box.attach(d.harness("all", Promise.resolve(), () => first ? (first = false, Promise.reject(new Said("the agent refused the prompt before it began"))) : Promise.resolve()));
      await until(() => d.given.length === 1);
      await d.c.say("two, once it is there");
      await until(() => d.given.length === 2);
      assertEquals(d.given.map((g) => g.text), ["one, after the stop", "two, once it is there"]);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

/** A harness's turns, each held until the test lets it end: an agent attached through ACP settles a prompt so. */
function turns() {
  const open: (() => void)[] = [];
  return { take: () => new Promise<void>((r) => open.push(r)), end: () => open.splice(0).forEach((f) => f()), get open() { return open.length; } };
}

Deno.test({
  name: "ready: what the person writes while what waited is handed over waits with it in the daemon's file, behind it: a restart of the daemon then loses none of it, and gives it in its order",
  ...opts,
  fn: async () => {
    const w = await world(() => ({}));
    let d = await w.daemon();
    try {
      await d.box.expect();
      await d.c.say("one, while no agent is there");
      await d.c.say("two, while no agent is there");
      await until(() => d.waiting().length === 2);
      const t1 = turns();
      await d.box.attach(d.harness("all", Promise.resolve(), t1.take));
      await until(() => d.given.length === 1);
      // (the agent works on the first; the person writes meanwhile: it waits behind the second, in the daemon's file)
      await d.c.say("three, while the agent works on the first");
      await until(() => d.waiting().length === 2);
      assertEquals(d.waiting(), ["two, while no agent is there", "three, while the agent works on the first"]);
      await d.close();
      d = await w.daemon(true);
      await d.box.expect();
      const t2 = turns();
      await d.box.attach(d.harness("all", Promise.resolve(), t2.take));
      for (let i = 0; i < 20 && d.given.length < 2; i++) (await sleep(50), t2.end());
      assertEquals(d.given.map((g) => g.text), ["two, while no agent is there", "three, while the agent works on the first"]);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "ready: a stop while what waited is handed over lets go of all of it alike, what the person wrote meanwhile too: it is said not to have been read, and the agent that comes is given none of it",
  ...opts,
  fn: async () => {
    const w = await world(() => ({})), d = await w.daemon(false, true);
    try {
      await d.box.expect();
      await d.c.say("one, while no agent is there");
      await d.c.say("two, while no agent is there");
      await until(() => d.waiting().length === 2);
      const t1 = turns();
      await d.box.attach(d.harness("all", Promise.resolve(), t1.take));
      await until(() => d.given.length === 1);
      await d.c.say("three, while the agent works on the first");
      await until(() => d.waiting().length === 2);
      await d.c.stop("lead");
      await until(() => d.lines().includes("lead failed: 2 messages that were waiting were not read, because the agent was stopped."));
      const before = d.given.length;
      await d.box.attach(d.harness("all"));
      await d.c.say("Start over");
      await until(() => d.given.some((g) => g.text === "Start over"));
      assertEquals(d.given.slice(before).map((g) => g.text), ["Start over"]);
      assertEquals(d.waiting(), []);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "ready: what the person writes after a stop and what they write while the harness started again comes up wait together in the daemon's file, and are given in the order they were written",
  ...opts,
  fn: async () => {
    const w = await world(() => ({})), d = await w.daemon(false, true);
    try {
      await d.box.attach(d.harness("all"));
      await d.c.stop("lead");
      await d.c.say("one, after the stop");
      let begin!: () => void;
      const attached = d.box.attach(d.harness("all", new Promise<void>((r) => begin = r)));
      await sleep(50);
      await d.c.say("two, while it starts again");
      await until(() => d.waiting().length === 2);
      begin();
      await attached;
      await until(() => d.given.length === 2);
      assertEquals(d.given.map((g) => g.text), ["one, after the stop", "two, while it starts again"]);
    } finally {
      await d.close();
      await w.done();
    }
  },
});

Deno.test("ready: the door's answer to why no agent is started: the model's reason first (a trial that refused nothing comes by itself: soon); then a harness whose start came to nothing, in the door's own words; nothing where one is started or runs", () => {
  assertEquals(noAgent(undefined, {}), {});
  assertEquals(noAgent({ kind: "none", words: NONE }, { failed: FAILED }), { waits: NONE, kind: "none" });
  assertEquals(noAgent({ kind: "trial", words: "The agent waits for its trial model." }, {}), { waits: "The agent waits for its trial model.", kind: "trial", soon: true });
  assertEquals(noAgent({ kind: "trial", words: "The agent waits for its trial model (no trial for this name)." }, { refused: true }), { waits: "The agent waits for its trial model (no trial for this name).", kind: "trial" });
  assertEquals(noAgent(undefined, { failed: FAILED }), { waits: FAILED, kind: "failed" });
  // how a start came to nothing, as the door says it: never in the program's words
  assertEquals(failedStart({ code: 1 }), FAILED);
  assertEquals(failedStart({ code: 0 }), "The agent could not be started: its setup ended before it was ready. Io keeps trying.");
  assertEquals(failedStart({ code: 143, signal: "SIGTERM" }), "The agent could not be started: its setup was ended before it was ready. Io keeps trying.");
  assertEquals(failedStart({ silent: 15 }), "The agent could not be started: it was not ready after 15 minutes. Io keeps trying.");
  assertEquals(failedStart({ error: "the workspace is not running\nnow" }), "The agent could not be started: it could not be run (the workspace is not running now). Io keeps trying.");
});
