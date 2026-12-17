// The person's own browser, lent to their agent (SPEC §7, §13): the agent's `browser` tool on its socket, the daemon,
// and stand-ins for the person's devices on real channels, one of which lends its browser (it answers the agent's calls
// as the extension would, from a grant it keeps itself). The box routes and decides nothing: it carries a call to the
// browser lent last, and only to it; it asks the devices that can lend theirs when none is lent, and waits for the
// person; and it tells the browser lent that its grant ends where the person stopped the agent, lent another, or the
// agent's task ended.
import { context } from "./world.ts";
import { assert, assertEquals } from "./assert.ts";
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { Client, type ClientEvents } from "../src/core/client.ts";
import { type Identity } from "../src/core/keys.ts";
import { statement } from "../src/core/log.ts";
import { lineReader, writeLine } from "../src/door/socket.ts";
import type { HarnessEvents } from "../src/box/harness.ts";
import { BoxServer } from "../src/box/box.ts";
import { browserTool, callOf } from "../src/box/browse.ts";
import { Logs } from "../src/box/logs.ts";
import type { BrowserCall, BrowserInfo } from "../src/core/wire.ts";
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

/** A device as the extension is one: it says whether it can lend its browser, keeps its grant, and answers calls. */
interface Lent {
  c: Client;
  calls: ({ id: number } & BrowserCall)[];
  wants: ({ agent: string; doing: string } | null)[];
  ends: string[];
  lists: BrowserInfo[][];
  /** The person's press on the card here: the grant stands, for `task` or an hour. */
  lend(task?: boolean): Promise<void>;
  /** How this device answers a call (the default: what it did, in a line). */
  answer: (call: { id: number } & BrowserCall) => { text?: string; error?: string } | undefined;
}

async function start() {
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
    start: (ev) => (harness = ev, ev.agents([{ name: "lead", state: "idle" }]), Promise.resolve()),
    send: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    close: () => Promise.resolve(),
  });
  void box.host(`${dir}/tools.sock`, token);
  while (!await Deno.stat(`${dir}/tools.sock`).then(() => true, () => false)) await sleep(5);
  await sleep(50);
  /** One call of one of Io's tools, as the agent's MCP server makes it; `left`: the caller hangs up. */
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
  /** A device that can lend its browser (the extension), connected, its word said. */
  const browser = async (name: string): Promise<Lent> => {
    const me = await device(name);
    const l = { calls: [], wants: [], ends: [], lists: [] } as unknown as Lent;
    l.answer = (call) => ({ text: `did ${call.action}${call.url ? ` ${call.url}` : ""}` });
    l.c = await open(me, {
      browse: (call) => {
        l.calls.push(call);
        const a = l.answer(call);
        if (a) void l.c.browsed(call.id, a);
      },
      browser: (m) => {
        if ("want" in m) l.wants.push(m.want ?? null);
        if (m.end) (l.ends.push(m.end), void l.c.lend(true));
      },
      browsers: (list) => l.lists.push(list),
    });
    l.lend = (task = false) => l.c.lend(true, { left: 3600, task, given: Date.now() });
    await l.c.lend(true);
    return l;
  };
  const done = async () => {
    box.close();
    await logs.close();
  };
  return { keys, logs, box, tool, open, device, browser, harness: () => harness, done };
}

Deno.test("browse: a call's fields are the tool's, each of its kind, and what each action needs is there", () => {
  assertEquals(callOf({ action: "click", n: 3.2 }), { action: "click", n: 3 });
  assertEquals(callOf({ action: "open", url: "https://example.org/a", tab: "new", other: "dropped" }), { action: "open", url: "https://example.org/a", tab: "new" });
  for (const bad of [{}, { action: "eval" }, { action: "click" }, { action: "type", n: 2 }, { action: "open" }, { action: "key" }, { action: "look", tab: "3" }, { action: "look", n: -1 },
    { action: "type", n: 1, text: "x".repeat(4097) }, { action: "open", url: "https://a\nb" }]) {
    let threw = false;
    try {
      callOf(bad);
    } catch {
      threw = true;
    }
    assert(threw, JSON.stringify(bad).slice(0, 80));
  }
});

Deno.test({
  name: "browse: no browser can be lent: the call is answered at once, and nothing is asked of anyone; the agent is told where the extension is had (the service's page for the extension says how to add it), and not to look for it itself",
  ...opts,
  fn: async () => {
    const w = await start(), phone = await w.open(await w.device("phone"));
    try {
      const r = await w.tool({ action: "open", url: "https://example.org" });
      assert(r.error?.includes("None of the person's browsers with Io is open now"), r.error);
      assert(r.error?.includes("the service's page for the extension says how to add it") && r.error.includes("cannot add it for them"), r.error);
      assertEquals(phone.browsers, []);
    } finally {
      phone.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "browse: no grant stands: the devices that can lend show the card with what the agent would do; a press lends the browser, and the call goes to it, and only to it",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop"), desk = await w.browser("desk"), phone = await w.open(await w.device("phone"));
    try {
      const call = w.tool({ action: "open", url: "https://mail.example.org/inbox" });
      await until(() => laptop.wants.length > 0 && desk.wants.length > 0);
      assertEquals(laptop.wants[0], { agent: "lead", doing: "open mail.example.org" });
      assertEquals(desk.wants[0], laptop.wants[0]);
      await laptop.lend(true);
      assertEquals(await call, { text: "did open https://mail.example.org/inbox" });
      assertEquals([laptop.calls.length, desk.calls.length], [1, 0]);
      assertEquals(laptop.calls[0], { t: "browse", id: laptop.calls[0].id, agent: "lead", action: "open", url: "https://mail.example.org/inbox" } as unknown as typeof laptop.calls[0]);
      // the card goes from every device once it is answered
      await until(() => desk.wants.at(-1) === null && laptop.wants.at(-1) === null);
      // every device is told who lends a browser, the phone that cannot lend one among them
      const told = await until(() => phone.browsers.length ? phone.browsers : undefined);
      assertEquals(told.map((b) => [b.name, b.task]), [["laptop", true]]);
      // a call while the grant stands goes there at once, nothing asked; what the device says it did is the answer
      laptop.answer = () => ({ error: "That page is Io's own, and Cora never uses it." });
      assertEquals(await w.tool({ action: "open", url: "https://io.example/app" }), { error: "That page is Io's own, and Cora never uses it." });
      assertEquals(desk.wants.filter((x) => x).length, 1);
    } finally {
      phone.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "browse: not now on the card, the person's own words, and a quarter of an hour each answer a call that waits for a browser",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop");
    const was = browserTool.want;
    try {
      // not now
      const one = w.tool({ action: "look" });
      await until(() => laptop.wants.length === 1);
      await laptop.c.notNow();
      assert((await one).error?.includes("The person said not now"));
      // the person writes to the agent instead
      const two = w.tool({ action: "tabs" });
      await until(() => laptop.wants.length === 3);
      await laptop.c.say("no, use your own computer for that");
      assert((await two).error?.includes("The person wrote to you instead of lending their browser"));
      // nobody answers
      browserTool.want = 200;
      assert((await w.tool({ action: "look" })).error?.includes("has not lent their browser yet"));
      assertEquals(laptop.calls.length, 0);
    } finally {
      browserTool.want = was;
      await w.done();
    }
  },
});

Deno.test({
  name: "browse: the browser lent last is the one: the one lent before is told that its grant ends, and is sent nothing more",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop"), desk = await w.browser("desk");
    try {
      await laptop.lend();
      await until(() => w.box && laptop.lists.some((l) => l.length === 1));
      assertEquals((await w.tool({ action: "look" })).text, "did look");
      await desk.lend();
      await until(() => laptop.ends.includes("elsewhere"));
      assertEquals((await w.tool({ action: "look" })).text, "did look");
      assertEquals([laptop.calls.length, desk.calls.length], [1, 1]);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "browse: an answer counts only from the browser the call went to, in its time; a browser that goes away answers what waited",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop"), desk = await w.browser("desk");
    const was = browserTool.answer;
    try {
      await laptop.lend();
      // another device answers the call that went to the laptop: nothing comes of it
      laptop.answer = () => undefined;
      const call = w.tool({ action: "look" });
      await until(() => laptop.calls.length === 1);
      await desk.c.browsed(laptop.calls[0].id, { text: "not mine to say" });
      await laptop.c.browsed(laptop.calls[0].id, { text: "the laptop's own answer" });
      assertEquals(await call, { text: "the laptop's own answer" });
      // a browser that does not answer in time
      browserTool.answer = 200;
      assert((await w.tool({ action: "click", n: 4 })).error?.includes("did not answer in time"));
      // one that goes away while a call waits
      browserTool.answer = 10_000;
      const lost = w.tool({ action: "scroll" });
      await until(() => laptop.calls.length === 3);
      laptop.c.close();
      assert((await lost).error?.includes("went away"));
      // and with it gone, nothing is lent: the card goes to the desk
      const next = w.tool({ action: "look" });
      await until(() => desk.wants.length === 1);
      await desk.lend();
      assertEquals((await next).text, "did look");
    } finally {
      browserTool.answer = was;
      await w.done();
    }
  },
});

Deno.test({
  name: "browse: the person stops the agent, or stops browser use from another device: the browser lent is told its grant ends, and what waited is answered",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop"), phone = await w.open(await w.device("phone"));
    try {
      await laptop.lend();
      laptop.answer = () => undefined;
      const call = w.tool({ action: "look" });
      await until(() => laptop.calls.length === 1);
      await phone.stop("lead");
      assert((await call).error?.includes("you were stopped by the person"));
      await until(() => laptop.ends.includes("agent"));
      // Stop from the phone, for browser use alone
      await laptop.lend();
      await phone.stopBrowser();
      await until(() => laptop.ends.includes("stopped"));
    } finally {
      phone.close();
      await w.done();
    }
  },
});

Deno.test({
  name: "browse: a grant for the task ends when the agent's task does; a grant for an hour does not",
  ...opts,
  fn: async () => {
    const w = await start(), laptop = await w.browser("laptop");
    try {
      await laptop.lend(false);
      await until(() => laptop.lists.length > 0);
      w.harness().agents([{ name: "lead", state: "working" }]);
      await sleep(50);
      w.harness().agents([{ name: "lead", state: "idle" }]);
      await sleep(100);
      assertEquals(laptop.ends, []);
      await laptop.lend(true);
      w.harness().agents([{ name: "lead", state: "working" }]);
      await sleep(50);
      w.harness().agents([{ name: "lead", state: "idle" }]);
      await until(() => laptop.ends.includes("done"));
    } finally {
      await w.done();
    }
  },
});
