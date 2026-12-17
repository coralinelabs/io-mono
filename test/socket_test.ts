// The line between the box's daemon and its door (src/door/socket.ts, src/exec/link.ts): the daemon asks and is
// answered at once, with the door's signed words; whoever follows the door misses nothing it signed; nothing that
// runs, stalls or hangs on the line keeps a script from being stopped; and a door that is away is only that.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { verifyCheckpoint } from "../src/core/log.ts";
import { doorClient, serveDoor, serveLines, type Service, tuning } from "../src/door/socket.ts";
import type { Door } from "../src/exec/door.ts";
import { DoorAway, type Signed } from "../src/exec/link.ts";
import { doorWorld, said } from "./doorworld.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 600 && !ok(); i++) await sleep(10);
  assert(ok(), `${what} did not come about`);
};
const kind = (s: Signed) => JSON.parse(s.text).type as string;

/** A sandbox program as the door keeps one: the test says where it listens. */
function program() {
  const watchers = new Set<(url: string | undefined) => void>();
  let at: string | undefined;
  const service: Service = {
    now: () => at ? Promise.resolve(at) : Promise.reject(new Error("being started again")),
    watch: (fn) => (watchers.add(fn), at !== undefined && fn(at), () => void watchers.delete(fn)),
  };
  return { service, watchers, move: (url?: string) => (at = url, watchers.forEach((fn) => fn(url))) };
}

/** A door behind its socket, and someone on the line who follows it. */
async function line(o: { follow?: boolean } = {}) {
  const w = await doorWorld(), path = `${w.dir}/door.sock`, files = program();
  let stop = new AbortController(), served = Promise.resolve();
  const serve = async (door: Door) => {
    let up!: () => void;
    const listening = new Promise<void>((r) => up = r);
    served = serveDoor(door, path, { files: files.service }, up, (stop = new AbortController()).signal);
    await listening;
  };
  await serve(w.door);
  const link = doorClient(path), heard: Signed[] = [], where: [string, string | undefined][] = [], away: string[] = [];
  const on = { signed: (s: Signed) => void heard.push(s), service: (n: string, u?: string) => void where.push([n, u]), away: (why: string) => void away.push(why) };
  const unfollow = o.follow === false ? () => {} : link.follow(on);
  return {
    w, path, link, files, heard, where, away, on, serve,
    unserve: () => (stop.abort(), served),
    end: async () => {
      unfollow();
      stop.abort();
      await served;
      await w.door.shutdown();
    },
  };
}

Deno.test({
  name: "socket: asked to run, the door answers at once with its signed start, and how it ended follows; what it will not run it says, or says why not",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const l = await line(), w = l.w;
    const req = await w.ask("sleep 0.3; echo over the line");
    await w.decide(req.hash, true);
    const t0 = Date.now(), begun = await l.link.run(req.hash);
    assert("started" in begun && Date.now() - t0 < 250, "the answer waited for the script");
    await until(() => l.heard.some((s) => kind(s) === "result"), "the result");
    assertEquals(l.heard.map(kind), ["start", "result"]);
    assertEquals([l.heard[0], said(l.heard[1]).output], [begun.started, "over the line\n"]);
    // nothing to record: an error for whoever asked, in the door's words (and not "the door is away")
    const again = await assertRejects(() => l.link.run(req.hash), "already run");
    assert(!(again instanceof DoorAway));
    await assertRejects(async () => l.link.run((await w.ask("true")).hash), "not approved");
    // a refusal the person should read: the door's signed word, to be stored as it is
    const late = await w.ask("true");
    await w.decide(late.hash, true, w.laptop, Date.now() - 3600_000);
    const no = await l.link.run(late.hash);
    assert("declined" in no && kind(no.declined) === "declined");
    // and how far it has read, in answer to the question asked
    const c = await l.link.checkpoint("what-I-asked");
    assert(c.nonce === "what-I-asked" && c.box.hash === w.roster.head && await verifyCheckpoint(w.box.root.pub, w.box.id, c));
    await l.end();
  },
});

Deno.test({
  name: "socket: nothing that runs, stalls or hangs on the line keeps a script from being stopped",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const l = await line(), w = l.w;
    const req = await w.ask("echo going; sleep 30");
    await w.decide(req.hash, true);
    await l.link.run(req.hash);
    // callers that say nothing, callers that never finish their line, and as many followers as the door takes
    const idle = await Promise.all(Array.from({ length: 40 }, () => Deno.connect({ transport: "unix", path: l.path })));
    for (const c of idle.slice(0, 20)) await c.write(new TextEncoder().encode('{"run":"'));
    const more = Array.from({ length: 6 }, () => doorClient(l.path).follow({ signed: () => {} }));
    await sleep(100);
    const t0 = Date.now();
    assert(await l.link.stop(req.hash));
    assert((await l.link.checkpoint()).box.seq === w.roster.seq);
    assert(Date.now() - t0 < 500, `asking waited ${Date.now() - t0} ms`);
    await until(() => l.heard.some((s) => kind(s) === "result"), "the result");
    assertEquals(said(l.heard.find((s) => kind(s) === "result")!).outcome, "stopped");
    assertEquals(await l.link.stop(req.hash), false);
    more.forEach((stop) => stop());
    for (const c of idle) c.close();
    await l.end();
  },
});

Deno.test({
  name: "socket: a follower is given at once what the chat lacks, only so many follow, and one that leaves takes its watching with it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const l = await line({ follow: false }), w = l.w;
    // a script ran with nobody on the line: its result is kept, and the first follower has it without asking
    const req = await w.ask("echo nobody was there");
    await w.decide(req.hash, true);
    await w.run(req.hash);
    l.files.move("http://127.0.0.1:4100/?token=a");
    const stops = [l.link.follow(l.on)];
    await until(() => l.heard.length === 1 && l.where.length === 1, "the backlog");
    assertEquals([said(l.heard[0]).output, l.where], ["nobody was there\n", [["files", "http://127.0.0.1:4100/?token=a"]]]);
    // where a sandbox program listens is said when it changes, and nothing while it is being started again
    l.files.move(undefined), l.files.move("http://127.0.0.1:4101/?token=b");
    await until(() => l.where.length === 3, "the new address");
    assertEquals(l.where.slice(1), [["files", undefined], ["files", "http://127.0.0.1:4101/?token=b"]]);
    // four follow at most; the fifth is told so, keeps asking, and gets in when one leaves
    const fifth: string[] = [], got: Signed[] = [];
    for (let i = 0; i < 3; i++) stops.push(doorClient(l.path).follow({ signed: () => {} }));
    await until(() => l.files.watchers.size === 4, "four followers");
    stops.push(doorClient(l.path).follow({ signed: (s) => void got.push(s), away: (why) => void fifth.push(why) }));
    await until(() => fifth.length > 0, "the fifth's answer");
    assert(fifth[0].includes("as many as it takes") && l.files.watchers.size === 4);
    stops[1]();
    await until(() => got.length === 1, "the fifth getting in");
    // once the chat holds it, nobody is given it again; and followers that left watch nothing any more
    await w.record(l.heard[0]);
    stops.forEach((stop) => stop());
    await until(() => l.files.watchers.size === 0, "the watchers ending");
    const later: Signed[] = [], last = l.link.follow({ signed: (s) => void later.push(s) });
    await until(() => l.files.watchers.size === 1, "the last follower");
    await sleep(100);
    assertEquals(later, []);
    last();
    await l.end();
  },
});

Deno.test({
  name: "socket: a door that is away is only that: nothing is known, the daemon asks again, and a follower finds the door when it is back",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const l = await line(), w = l.w;
    l.files.move("http://127.0.0.1:4100/");
    await until(() => l.where.length === 1, "the address");
    const req = await w.ask("echo while it was away");
    await w.decide(req.hash, true);
    await l.unserve();
    await until(() => l.away.length > 0, "away");
    // (what the door said of its programs held only while the line did)
    assertEquals(l.where.at(-1), ["files", undefined]);
    assert(await assertRejects(() => l.link.run(req.hash)) instanceof DoorAway);
    assert(await assertRejects(() => l.link.checkpoint()) instanceof DoorAway);
    // something that takes the call and never answers is away too, after a while
    const mute = Deno.listen({ transport: "unix", path: `${w.dir}/mute.sock` }), held: Deno.Conn[] = [];
    (async () => {
      for await (const c of mute) held.push(c);
    })().catch(() => {});
    tuning.askMs = 200;
    try {
      const err = await assertRejects(() => doorClient(`${w.dir}/mute.sock`).run(req.hash), "did not answer");
      assert(err instanceof DoorAway);
    } finally {
      tuning.askMs = 60_000;
      held.forEach((c) => c.close());
      mute.close();
    }
    // the door is back (the same one, listening again): the follower finds it by itself and misses nothing
    await l.serve(w.door);
    await until(() => l.where.at(-1)?.[1] === "http://127.0.0.1:4100/", "the address again");
    assert("started" in await l.link.run(req.hash));
    await until(() => l.heard.some((s) => kind(s) === "result"), "the result");
    assertEquals(said(l.heard.find((s) => kind(s) === "result")!).output, "while it was away\n");
    await l.end();
  },
});

Deno.test({
  name: "socket: a caller that connects and hangs up as fast as it can does not keep the process from its other work, and the socket still answers",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await Deno.makeTempDir(), path = `${dir}/s.sock`, stop = new AbortController();
    let up!: () => void;
    const listening = new Promise<void>((r) => up = r);
    const served = serveLines(path, 0o600, (m) => Promise.resolve({ heard: m.say }), { listening: up, signal: stop.signal });
    await listening;
    // the process's other work, timed: a turn of the timers and a look at a file, again and again
    const worst = async (ms: number) => {
      let most = 0;
      for (const end = performance.now() + ms; performance.now() < end;) {
        const began = performance.now();
        await sleep(1);
        await Deno.stat(dir);
        most = Math.max(most, performance.now() - began);
      }
      return most;
    };
    const idle = await worst(300);
    // one connector, in a process of its own: connect, hang up, again, for two seconds
    const code = `const until = Date.now() + 2000; let n = 0; while (Date.now() < until) { try { (await Deno.connect({ transport: "unix", path: ${JSON.stringify(path)} })).close(); n++; } catch { /* turned away */ } } console.log(n);`;
    const flood = new Deno.Command(Deno.execPath(), { args: ["eval", code], stdout: "piped", stderr: "null" }).spawn();
    await sleep(300);
    const during = await worst(1200);
    const came = Number(new TextDecoder().decode((await flood.output()).stdout).trim());
    assert(came > 200, `the connector did connect (${came} times)`);
    // (taken as fast as they came, the turns in between took as long as the flood: seconds)
    assert(during < 400, `other work went on during the flood: worst turn ${Math.round(during)} ms (idle: ${Math.round(idle)} ms)`);
    // and the socket still answers a caller that says something
    const conn = await Deno.connect({ transport: "unix", path });
    await conn.write(new TextEncoder().encode('{"say":"hello"}\n'));
    const buf = new Uint8Array(256), n = await conn.read(buf);
    conn.close();
    assertEquals(JSON.parse(new TextDecoder().decode(buf.subarray(0, n ?? 0))), { heard: "hello" });
    stop.abort();
    await served;
    await Deno.remove(dir, { recursive: true });
  },
});
