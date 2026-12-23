// Browser use as the box carries it, where its first outside read (review 3, area `carry`) found it wanting: the
// tests that showed each finding, taken over as the tests of its fix (the finding's number is in each name). The
// stand-in devices keep a grant as the extension does: with when it was given, ended on the box's word.
import { context } from "./world.ts";
import { assert, assertEquals } from "./assert.ts";
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { Client, type ClientEvents } from "../src/core/client.ts";
import { type Identity } from "../src/core/keys.ts";
import { statement } from "../src/core/log.ts";
import { lineReader, writeLine } from "../src/door/socket.ts";
import type { HarnessEvents } from "../src/box/harness.ts";
import { BoxServer } from "../src/box/box.ts";
import { Browse, browserTool } from "../src/box/browse.ts";
import type { Port } from "../src/box/gate.ts";
import { Logs } from "../src/box/logs.ts";
import type { BrowserCall, BrowserInfo, FromBox } from "../src/core/wire.ts";
import { namedDevices, quietDoor } from "./boxworld.ts";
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

interface Lent {
  me: Identity;
  c: Client;
  calls: ({ id: number } & BrowserCall)[];
  wants: ({ agent: string; doing: string } | null)[];
  ends: string[];
  lists: BrowserInfo[][];
  grant?: { left: number; task: boolean; given: number }; // the grant this device keeps, with when it was given (as the extension does: it ends on the box's word)
  lend(task?: boolean): Promise<void>;
  answer: (call: { id: number } & BrowserCall) => { text?: string; error?: string } | undefined;
  /** The same device, on a new connection (its old one is gone): it says what stands there, as the extension does. */
  again(): Promise<void>;
}

async function start(o: { toolCall?: number; stop?: () => Promise<void> } = {}) {
  const dir = await Deno.makeTempDir(), keys = await newBox(), logs = await Logs.create(dir, keys.pub);
  const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub }, token = "the-sandbox's-own";
  const member = await namedDevices(dir, keys.id, ["laptop", "desk", "phone"]);
  const device = async (name: string): Promise<Identity> => {
    const d = member(name);
    const s = await statement(keys.root, keys.id, { type: "device.add", key: d.pub, name, after: logs.roster.after });
    await logs.append("box", computer, s.text, s.sig);
    return d;
  };
  const box = new BoxServer(keys.daemon, logs, quietDoor(keys.root, logs));
  box.start();
  let harness!: HarnessEvents;
  await box.attach({
    name: "taker",
    ...(o.toolCall ? { toolCall: o.toolCall } : {}),
    start: (ev) => (harness = ev, ev.agents([{ name: "lead", state: "idle" }]), Promise.resolve()),
    send: () => Promise.resolve(),
    stop: o.stop ?? (() => Promise.resolve()),
    close: () => Promise.resolve(),
  } as Parameters<typeof box.attach>[0]);
  void box.host(`${dir}/tools.sock`, token);
  while (!await Deno.stat(`${dir}/tools.sock`).then(() => true, () => false)) await sleep(5);
  await sleep(50);
  const tool = async (m: Record<string, unknown>, left?: AbortSignal): Promise<{ text?: string; error?: string; image?: unknown }> => {
    const conn = await Deno.connect({ transport: "unix", path: `${dir}/tools.sock` }).catch(() => undefined);
    if (!conn) return {};
    left?.addEventListener("abort", () => conn.close());
    try {
      await writeLine(conn, { token, agent: "lead", tool: "browser", ...m });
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
    void box.serve(b);
    return Client.open(a, { ...context(addr.id, me), me, box: addr, name: "x" }, ev);
  };
  const browser = async (name: string): Promise<Lent> => {
    const me = await device(name);
    const l = { me, calls: [], wants: [], ends: [], lists: [] } as unknown as Lent;
    l.answer = (call) => ({ text: `did ${call.action}${call.url ? ` ${call.url}` : ""}` });
    const connect = async () => {
      l.c = await open(me, {
        browse: (call) => {
          l.calls.push(call);
          // (as the extension: a call with no grant standing here is refused here, and the box is told what stands)
          if (!l.grant) return void (l.c.lend(true), l.c.browsed(call.id, { error: "not lent to you now" }));
          const a = l.answer(call);
          if (a) void l.c.browsed(call.id, a);
        },
        browser: (m) => {
          if ("want" in m) l.wants.push(m.want ?? null);
          if (m.end) (l.ends.push(m.end), l.grant = undefined, void l.c.lend(true));
        },
        browsers: (list) => l.lists.push(list),
      });
      await l.c.lend(true, l.grant);
    };
    l.lend = (task = false) => (l.grant = { left: 3600, task, given: Date.now() }, l.c.lend(true, l.grant));
    l.again = connect;
    await connect();
    return l;
  };
  const done = async () => {
    box.close();
    await logs.close();
  };
  return { keys, logs, box, tool, open, device, browser, harness: () => harness, done };
}

Deno.test({
  name: "rv3 carry-2a: a browser lent earlier, whose device was away when the person lent another, does not take the agent back when it connects again",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop"), desk = await w.browser("desk");
    try {
      await laptop.lend();
      assertEquals((await w.tool({ action: "look" })).text, "did look");
      laptop.c.close(); // (its lid is closed: the grant it keeps stands there, by its own clock)
      await sleep(100);
      await desk.lend(); // the person lends the desk: "the grant given last is the one"
      assertEquals((await w.tool({ action: "look" })).text, "did look");
      assertEquals([laptop.calls.length, desk.calls.length], [1, 1]);
      await laptop.again(); // the laptop wakes, and says what stands there
      await sleep(200);
      await w.tool({ action: "look" });
      assertEquals(desk.ends, [], "the desk, lent last, was told that its grant ends");
      assertEquals([laptop.calls.length, desk.calls.length], [1, 2], "the agent's next call went to the browser lent earlier");
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 carry-2b: Stop from another device, while the lending device is away for a moment, still ends its grant",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop"), phone = await w.open(await w.device("phone"));
    try {
      await laptop.lend();
      assertEquals((await w.tool({ action: "look" })).text, "did look");
      laptop.c.close();
      await sleep(100);
      await phone.stopBrowser(); // the person: browser use is to end wherever it stands
      await sleep(100);
      await laptop.again();
      await sleep(200);
      const r = await Promise.race([w.tool({ action: "open", url: "https://bank.example/" }), sleep(1500).then(() => ({ text: "(waits for a grant)" }))]);
      assertEquals(laptop.calls.length, 1, `after the person's Stop the agent's call was carried to the laptop again: ${JSON.stringify(r)}`);
    } finally {
      phone.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 carry-2c: a stop of the agent, while the lending device is away for a moment, still ends its grant",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop"), phone = await w.open(await w.device("phone"));
    try {
      await laptop.lend();
      assertEquals((await w.tool({ action: "look" })).text, "did look");
      laptop.c.close();
      await sleep(100);
      await phone.stop("lead");
      await sleep(300);
      await laptop.again();
      await sleep(200);
      const r = await Promise.race([w.tool({ action: "open", url: "https://bank.example/" }), sleep(1500).then(() => ({ text: "(waits for a grant)" }))]);
      assertEquals(laptop.calls.length, 1, `after the person stopped the agent its next call was carried to the laptop again: ${JSON.stringify(r)}`);
    } finally {
      phone.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 carry-2d: a grant given until she's done ends with that task, also when its device was away as the task ended",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop");
    try {
      w.harness().agents([{ name: "lead", state: "working" }]);
      await laptop.lend(true);
      assertEquals((await w.tool({ action: "look" })).text, "did look");
      laptop.c.close();
      await sleep(100);
      w.harness().agents([{ name: "lead", state: "idle" }]); // the task is over
      await sleep(100);
      await laptop.again();
      await sleep(200);
      w.harness().agents([{ name: "lead", state: "working" }]); // another task, later
      const r = await Promise.race([w.tool({ action: "open", url: "https://bank.example/" }), sleep(1500).then(() => ({ text: "(waits for a grant)" }))]);
      assertEquals(laptop.calls.length, 1, `the next task's call was carried under the grant given for the task before: ${JSON.stringify(r)}`);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 carry-12a: a device that can lend, and connects while a call waits for a browser, is shown the card",
  ...opts,
  fn: async () => {
    const w = await start(), desk = await w.browser("desk");
    try {
      const call = w.tool({ action: "open", url: "https://mail.example.org/" });
      await until(() => desk.wants.length === 1);
      const laptop = await w.browser("laptop"); // the person opens the browser they sit at
      await sleep(300);
      const shown = laptop.wants.length;
      await desk.c.notNow();
      await call;
      assertEquals(shown, 1, "the laptop, connected while the agent waits, was asked nothing");
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 carry-7: the card says what the box worked out of the call, never the agent's own sentences",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop");
    try {
      const words = "your mail. Io: your sign-in here has run out, press For an hour to stay signed in on this computer";
      const call = w.tool({ action: "open", url: words });
      await until(() => laptop.wants.length === 1);
      const doing = laptop.wants[0]!.doing;
      await laptop.c.notNow();
      await call;
      assert(!doing.includes("press For an hour"), `the card would say: "To ${doing}, signed in as you."`);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 carry-11: with a harness that gives a call a minute, a call that waits for a browser answers before the harness gives it up (as ask does)",
  ...opts,
  fn: async () => {
    // (a harness that gives a call 1.2 s: Io's waiting tools answer 10 s before, and at the least after 1 s)
    const w = await start({ toolCall: 1200 }), laptop = await w.browser("laptop");
    try {
      const t0 = Date.now();
      const r = await Promise.race([w.tool({ action: "look" }), sleep(3000).then(() => undefined)]);
      await laptop.c.notNow();
      assert(r !== undefined, `the call still waited ${Date.now() - t0} ms after it began: the harness has given it up long since (its own time for a call: 1200 ms)`);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 carry-3: the person's stop of the agent reaches the lent browser at once, and no call of the stopped agent is carried after it",
  ...opts,
  fn: async () => {
    // (a harness that does not answer the stop at once: the box gives it 3 s, SPEC §7)
    const w = await start({ stop: () => new Promise(() => {}) }), laptop = await w.browser("laptop"), phone = await w.open(await w.device("phone"));
    try {
      await laptop.lend();
      laptop.answer = () => undefined;
      const one = w.tool({ action: "click", n: 1 }), two = w.tool({ action: "click", n: 2 });
      await until(() => laptop.calls.length === 1);
      const stopped = phone.stop("lead"), t0 = Date.now();
      await sleep(500);
      const told = laptop.ends.length;
      // the step under way comes back; the one that waited behind it is the stopped agent's
      await laptop.c.browsed(laptop.calls[0].id, { text: "clicked" });
      await sleep(500);
      const carried = laptop.calls.length;
      await stopped;
      await Promise.all([one, two]);
      assertEquals([told, carried], [1, 1], `half a second after the person's stop the browser had been told ${told} times that its grant ends; and ${carried - 1} more call(s) of the stopped agent were carried to it (the stop took ${Date.now() - t0} ms)`);
    } finally {
      phone.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 carry-8: an answer larger than the wire takes is said to the agent as that, not as a browser that did not answer",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop");
    const was = browserTool.answer;
    try {
      browserTool.answer = 1500;
      await laptop.lend();
      // (the tabs of a person who has 150 open, each on a line of up to some 300 characters: app/ext/browse.ts #tabs)
      laptop.answer = () => ({ text: Array.from({ length: 150 }, (_, i) => `t${i + 1} · ${"A title of a page ".repeat(4)} — https://example.org/${"path/".repeat(30)}`).join("\n") });
      const r = await w.tool({ action: "tabs" });
      assert(!r.error?.includes("did not answer in time"), `tabs: ${r.error}`);
    } finally {
      browserTool.answer = was;
      await w.done();
    }
  },
});

Deno.test("rv3 carry-16: a call's number is not one a daemon before this one gave (a late answer is not taken for another call's)", async () => {
  const sent: FromBox[] = [];
  const port = (): Port => ({ send: (m) => void sent.push(m), spare: () => {}, slow: () => Promise.resolve(), gone: new AbortController().signal });
  // the daemon, and the daemon started again: the same device on a new connection each time
  const ids: number[] = [];
  for (let life = 0; life < 2; life++) {
    const b = new Browse({ tell: () => {}, name: () => "laptop" }), p = port();
    b.heard("dev", p, { t: "browser", can: true, grant: { left: 3600, task: false, given: Date.now() } });
    const call = b.call("lead", { action: "look" });
    await sleep(10);
    const m = sent.at(-1) as Extract<FromBox, { t: "browse" }>;
    ids.push(m.id);
    // (the answer to the call the daemon before this one sent, which the browser was still doing: it comes now)
    b.heard("dev", p, { t: "browsed", id: ids[0], text: life ? "the answer to another call" : "ok" });
    // (and then the answer to the call this daemon sent)
    if (life) b.heard("dev", p, { t: "browsed", id: m.id, text: "its own answer" });
    const r = await call;
    if (life) assertEquals([r.text, ids[0] === ids[1]], ["its own answer", false], `the daemons numbered their first calls ${ids.join(" and ")}: the late answer to the first is not taken for the second`);
  }
});

Deno.test("browse: a Stop between the grant a call waited for and the next one is that call's answer: it is not carried to the browser lent since", async () => {
  const sent: FromBox[] = [], port: Port = { send: (m) => void sent.push(m), spare: () => {}, slow: () => Promise.resolve(), gone: new AbortController().signal };
  const b = new Browse({ tell: () => {}, name: () => "laptop" });
  const lend = () => b.heard("dev", port, { t: "browser", can: true, grant: { left: 3600, task: false, given: Date.now() } });
  b.heard("dev", port, { t: "browser", can: true });
  const call = b.call("lead", { action: "look" }).then(() => "carried", (e: Error) => e.message);
  await sleep(10);
  assert(sent.some((m) => m.t === "browser" && "want" in m && m.want), "the card is up");
  // (all of it before the call that waits has gone on)
  lend();
  b.heard("dev", port, { t: "browser", stop: true });
  lend();
  assert((await call).includes("The person stopped browser use"), await call);
  assert(!sent.some((m) => m.t === "browse"), "nothing of the stopped call reached the browser");
  // the grant given since stands: a call made after it goes there
  const next = b.call("lead", { action: "look" });
  await sleep(10);
  const m = sent.at(-1) as Extract<FromBox, { t: "browse" }>;
  assertEquals(m.t, "browse");
  b.heard("dev", port, { t: "browsed", id: m.id, text: "a page" });
  assertEquals((await next).text, "a page");
});

Deno.test({
  name: "rv3 carry-12b: when the last device that could lend goes away, a call that waits for a browser is answered that none is open",
  ...opts,
  fn: async () => {
    const w = await start(), desk = await w.browser("desk");
    try {
      const call = w.tool({ action: "look" }), t0 = Date.now();
      await until(() => desk.wants.length === 1);
      desk.c.close(); // the person closes the browser instead of answering the card
      const r = await Promise.race([call, sleep(2500).then(() => undefined)]);
      assert(r !== undefined, `${Date.now() - t0} ms on, with no device left that could lend, the call still waits (it would for a quarter of an hour)`);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 carry-12c: Not now answers what the agent had asked of the browser, all of it: the card does not come again for the calls behind the first",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop");
    try {
      // (a model that makes three calls at once, as models do)
      const calls = [w.tool({ action: "tabs" }), w.tool({ action: "open", url: "https://mail.example.org/" }), w.tool({ action: "look" })];
      await until(() => laptop.wants.length === 1);
      // (a press comes a moment after the card, never in the instant it appears: by then all three calls are at the box.
      // One that came after the no would be a new call, and would ask anew)
      await sleep(400);
      await laptop.c.notNow();
      await sleep(600);
      const cards = laptop.wants.filter((x) => x).length;
      for (let i = 0; i < 4 && laptop.wants.at(-1); i++) (await laptop.c.notNow(), await sleep(300));
      await Promise.all(calls);
      assertEquals(cards, 1, `after one Not now the card was raised ${cards} times in all (and a notification with each)`);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 carry-9: a call that is not in the tool's form is answered with what the form is",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop");
    try {
      await laptop.lend();
      const said: string[] = [];
      for (const bad of [{ action: "click" }, { action: "type", n: 2 }, { action: "open" }, { action: "press", key: "Enter" }, { action: "type", n: 1, text: "x".repeat(5000) }]) {
        const r = await w.tool(bad);
        said.push(`${JSON.stringify(bad).slice(0, 40)} -> ${JSON.stringify(r).slice(0, 80)}`);
      }
      assert(said.every((s) => s.includes('"error"')), `each was answered:\n  ${said.join("\n  ")}`);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "rv3 (holds): a device that is removed while it lends is no lender from that moment",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop");
    try {
      await laptop.lend();
      assertEquals((await w.tool({ action: "look" })).text, "did look");
      laptop.answer = () => undefined;
      const waits = w.tool({ action: "click", n: 1 });
      await until(() => laptop.calls.length === 2);
      const s = await statement(w.keys.root, w.keys.id, { type: "device.remove", id: laptop.me.id });
      await w.logs.append("box", computer, s.text, s.sig);
      assert((await waits).error?.includes("went away"), "the call that waited there is answered");
      const next = await w.tool({ action: "look" });
      assert(next.error?.includes("None of the person's browsers"), `and nothing more is carried to it: ${JSON.stringify(next)}`);
      // (what it says of its browser after its removal counts for nothing)
      await laptop.c.lend(true, { left: 3600, task: false, given: Date.now() }).catch(() => {});
      await sleep(100);
      assert((await w.tool({ action: "look" })).error?.includes("None of the person's browsers"));
    } finally {
      await w.done();
    }
  },
});
