// A task the person's own agent hands an agent beside it (SPEC §13, `delegate`): on the box's side, the records the
// person sees (that agent's steps under its own name, and how each ended), the list of agents, and the short answer
// the person's own agent gets back; a task that outlasts its wait; stop; and what is refused. On the door's side, the
// task as it is asked and what of it reaches the workspace. The agent's runner is a stand-in, played by the test: what
// it prints is its word, as a real one's is.
import { context } from "./world.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { Client } from "../src/core/client.ts";
import { generate } from "../src/core/keys.ts";
import { statement } from "../src/core/log.ts";
import { hostTool } from "../src/box/agents.ts";
import { BoxServer } from "../src/box/box.ts";
import type { Ending, Harness } from "../src/box/harness.ts";
import { DELEGATE, Delegations } from "../src/box/delegate.ts";
import { Logs } from "../src/box/logs.ts";
import { doorClient, lineReader, serveDoor, serveLines, writeLine } from "../src/door/socket.ts";
import type { Started } from "../src/door/sandbox.ts";
import { Door } from "../src/exec/door.ts";
import { DoorAway, type Task, type TaskLine } from "../src/exec/link.ts";
import { FileSecrets, Keeper } from "../src/exec/secrets.ts";
import { taskOf, Tasks, TASKS } from "../src/exec/tasks.ts";
import { inProcess, provision } from "./boxworld.ts";
import { computer, newBox } from "./world.ts";
import { start } from "./delegateworld.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(check: () => T | undefined | false, ms = 5000): Promise<T> {
  for (const t0 = Date.now();; await sleep(5)) {
    const v = check();
    if (v !== undefined && v !== false) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out");
  }
}

Deno.test("delegate: both tiers carry the graph's worker harness through task validation", async () => {
  const dir = await Deno.makeTempDir(), keys = await newBox(), logs = await Logs.create(dir, keys.pub);
  const runs: Task[] = [], finish = Promise.withResolvers<void>();
  const tasks = new Delegations(logs, {
    show() {}, owe() {},
    seatPolicy: () => ({ graphId: "graph", seatId: "seat", subsub: { providerId: "p", model: "m", count: 1, harness: "dsh" } }),
    door: async (t, line) => {
      runs.push(taskOf(t));
      if (t.tier === 1) await finish.promise;
      await line(JSON.stringify({ end: { how: "done", answer: "ok" } }));
      return { exit: 0 };
    },
  });
  const parent = tasks.delegate("lead", { agent: "coder", task: "run" });
  try {
    await tasks.subdelegate(runs[0].delegateToken!, { op: "spawn", task: "check", harness: "acp" });
    assertEquals(runs.map((r) => [r.user, r.subsubHarness]), [["coder", "dsh"], ["pool", "dsh"]]);
    await assertRejects(() => tasks.delegate("lead", { handle: "bad" }), "the 128 newest are kept");
  } finally {
    finish.resolve();
    await parent;
    await logs.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name: "delegate: its steps are the agent's own in the records, it is in the list while it works, and its agent gets a short answer back",
  ...opts,
  async fn() {
    const w = await start(async (_t, say) => {
      await say({ step: "item_1", text: "runs npm test" });
      await say({ ended: "item_1", how: "done" });
      await say({ step: "item_2", text: "edits fib.py", path: "/shared/p/fib.py" });
      await say({ step: "item_3", text: "runs\nsomething\telse" });
      await say({ ended: "item_2", how: "failed", note: "exit 1" });
      await say({ ended: "nothing-begun", how: "done" });
      await say("not one of Io's lines");
      await sleep(30);
      await say({ end: { how: "done", answer: `${"A".repeat(4500)}B`, length: 9000, files: [{ path: "fib.py", change: "changed" }, { path: "test_fib.py", change: "added" }, { path: "x", change: "eaten" }], more: 3 } });
      return { exit: 0 };
    });
    try {
      const r = await w.tool({ to: "coder", task: "Make the tests pass.\nKeep it small.", cwd: "/shared/p" });
      const text = r.text ?? "";
      assert(/^coder is done \(after \d+ s, 3 steps\)\.$/m.test(text), text);
      assert(text.includes(`Its answer:\n${"A".repeat(4000)}\n[its answer was 9,000 characters; the first 4,000 are above, and all of it is in the transcript]`), text.slice(-600));
      assert(text.includes("Files it changed in /shared/p: fib.py (changed), test_fib.py (added), and 3 more."), text);
      const [t] = w.tasks;
      assertEquals({ user: t.user, task: t.task, cwd: t.cwd }, { user: "coder", task: "Make the tests pass.\nKeep it small.", cwd: "/shared/p" });
      assert(/^[0-9a-f]{12}$/.test(t.run) && text.includes(`Its transcript: /var/lib/io-agents/coder/runs/${t.run}.jsonl`), text);
      assert(text.length < 4800, `the whole answer is short: ${text.length}`);
      await until(() => w.lines().some((l) => l.includes('"runs something else" ended')));
      assertEquals(w.lines().filter((l) => l.startsWith("coder")), [
        "coder step: runs npm test",
        'coder: "runs npm test" ended done',
        "coder step: edits fib.py (/shared/p/fib.py)",
        "coder step: runs something else",
        'coder: "edits fib.py" ended failed (exit 1)',
        'coder: "runs something else" ended lost',
      ]);
      // (in the list while it works, idle after; the lead's own list is kept as it is)
      assert(w.lists.some((l) => l.some((a) => a.name === "coder" && a.state === "working") && l.some((a) => a.name === "lead")));
      await until(() => w.lists.at(-1)?.some((a) => a.name === "coder" && a.state === "idle"));
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "delegate: a step its runner says no end of is an activity; a task puts so many steps into the records and says once that there were more; its agent is told how to go on only where its program keeps a session, and that it began anew where it could not go on",
  ...opts,
  async fn() {
    const was = DELEGATE.records;
    DELEGATE.records = 6;
    const w = await start(async (t, say) => {
      if (t.task === "many") {
        await say({ activity: "allowed: Write note.txt", path: "/shared/p/note.txt" });
        for (let i = 0; i < 10; i++) await say({ step: `s${i}`, text: `step ${i}` }), await say({ ended: `s${i}`, how: "done" });
        await say({ end: { how: "done", answer: "many steps", session: "acp-1" } });
      } else await say({ end: { how: "done", answer: "once", ...(t.continue ? { anew: true } : {}) } });
      return { exit: 0 };
    });
    try {
      const many = (await w.tool({ to: "coder", task: "many" })).text ?? "";
      assert(/^coder is done \(after \d+ s, 11 steps\)\.$/m.test(many) && many.includes("To go on with it: delegate"), many);
      // (the device has the records a moment after the box)
      await until(() => w.lines().some((l) => l.startsWith("coder activity: has taken more steps")));
      assertEquals(w.lines().filter((l) => l.startsWith("coder")), [
        "coder activity: allowed: Write note.txt (/shared/p/note.txt)",
        "coder step: step 0",
        'coder: "step 0" ended done',
        "coder step: step 1",
        'coder: "step 1" ended done',
        "coder step: step 2",
        'coder: "step 2" ended done',
        "coder step: step 3",
        'coder: "step 3" ended done',
        "coder step: step 4",
        'coder: "step 4" ended done',
        "coder activity: has taken more steps than the records keep for one task: the rest are in its transcript",
      ]);
      // a program that keeps no session is not offered to be gone on with; one that could not go on says so
      const once = (await w.tool({ to: "coder", task: "once" })).text ?? "";
      assert(once.includes("Its answer:\nonce") && !once.includes("To go on with it") && !once.includes("began a new one"), once);
      const anew = (await w.tool({ to: "coder", task: "again", continue: true })).text ?? "";
      assert(anew.includes("It could not go on with its last conversation: this task began a new one."), anew);
      assertEquals(w.tasks.at(-1)?.continue, true);
    } finally {
      DELEGATE.records = was;
      await w.done();
    }
  },
});

Deno.test({
  name: "delegate: a task that outlasts its wait gives a handle, its end reaches its agent as a message, and the handle asks for it",
  ...opts,
  async fn() {
    let release!: () => void;
    const later = new Promise<void>((r) => release = r);
    const w = await start(async (_t, say) => {
      await say({ step: "s1", text: "builds the site" });
      await later;
      await say({ ended: "s1", how: "done" });
      await say({ end: { how: "done", answer: "Built.", files: [] } });
      return { exit: 0 };
    });
    try {
      const first = (await w.tool({ to: "builder", task: "Build it.", wait: 1 })).text ?? "";
      const handle = /handle is ([0-9a-f]{12})/.exec(first)?.[1];
      assert(handle && first.startsWith("builder is still at work") && first.includes("Its newest step: builds the site."), first);
      // one agent, one task at a time
      assert((await w.tool({ to: "builder", task: "Something else." })).error?.includes(`at work on a task already (handle ${handle})`));
      release();
      const message = await until(() => w.given.find((g) => g.text.startsWith("[Io] The task you handed builder")));
      assertEquals(message.to, "lead");
      assert(message.text.includes("builder is done") && message.text.includes("Its answer:\nBuilt.") && message.text.includes("It changed no file."), message.text);
      assertEquals((await w.tool({ handle })).text, message.text.slice(message.text.indexOf("\n") + 1));
      assert((await w.tool({ handle: "000000000000" })).error?.includes("no task with that handle"));
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "delegate: a task that still runs when the box's model is changed goes on: the change waits for the lead's turn and not for it, nothing ends it, and its end reaches whoever handed it out; a stop still ends it",
  ...opts,
  async fn() {
    const finish = Promise.withResolvers<void>();
    const w = await start((t, say, gone) =>
      new Promise((resolve) => {
        say({ step: "s1", text: "runs a long job" });
        gone.addEventListener("abort", () => resolve({ exit: 143 }));
        if (t.task === "Run the long job.") {
          void finish.promise.then(async () => (await say({ end: { how: "done", answer: "the job is done", session: "s-1" } }), resolve({ exit: 0 })));
        }
      }), { settle: 2000 });
    try {
      // (the lead's own turn is over: what still works is the task it handed out, on a model of its own)
      w.ev().agents([{ name: "lead", state: "idle" }]);
      const call = w.tool({ to: "coder", task: "Run the long job." });
      await until(() => w.lines().includes("coder step: runs a long job"));
      const t0 = Date.now(), pressed = await w.c.model({ trial: true });
      assertEquals(pressed.ok?.to, "trial");
      await until(() => w.modelAsks.includes("now"));
      assert(Date.now() - t0 < 1500, `the change did not wait for the task (${Date.now() - t0} ms)`);
      await until(() => w.lines().some((l) => l.startsWith("box says: laptop set the model to the trial model again")));
      // the harness is started again on the model and attaches anew; the task runs on, and nothing of it was ended
      await w.attach();
      await sleep(100);
      assert(!w.lines().some((l) => l.includes("ended stopped") || l.includes("ended lost")), w.lines().join("\n"));
      finish.resolve();
      const reply = await call, text = reply.text ?? JSON.stringify(reply);
      assert(text.startsWith("coder is done") && text.includes("Its answer:\nthe job is done") && text.includes("To go on with it"), text);
      // and a stop of it, by its name, ends a task as ever
      const next = w.tool({ to: "coder", task: "Another long job." });
      await until(() => w.lines().filter((l) => l === "coder step: runs a long job").length === 2);
      await w.c.stop("coder");
      assert(((await next).text ?? "").startsWith("coder was stopped"), "stopped");
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "delegate: stop means stop: a stop of the lead or of the agent ends its task, what ran is stopped, and it takes no task until the person writes",
  ...opts,
  async fn() {
    const w = await start((_t, say, gone) =>
      new Promise((resolve) => {
        say({ step: "s1", text: "runs a long job" });
        gone.addEventListener("abort", () => resolve({ exit: 143 }));
      })
    );
    try {
      for (const target of ["lead", "coder"]) {
        const call = w.tool({ to: "coder", task: "Run the long job." });
        await until(() => w.lines().filter((l) => l === "coder step: runs a long job").length === (target === "lead" ? 1 : 2));
        await w.c.stop(target);
        const reply = await call, text = reply.text ?? JSON.stringify(reply);
        assert(text.startsWith("coder was stopped") && !text.includes("Why"), text);
        await until(() => w.lines().filter((l) => l === 'coder: "runs a long job" ended stopped').length === (target === "lead" ? 1 : 2));
        // (the agent whose task was stopped takes no task until the person writes, whichever was stopped: a stop of
        // the lead holds nothing of the lead's back, SPEC §7, its programs being ended and started again)
        const replied = await w.tool({ to: "coder", task: "Again." }), again = replied.error ?? `${target}: ${JSON.stringify(replied)}`;
        assert(again.includes("the person stopped coder"), again);
        await w.c.say("go on");
      }
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "delegate: what is no task is refused before anything is written, and a door that refuses or is away is said as that",
  ...opts,
  async fn() {
    let next: "refuse" | "away" = "refuse";
    const w = await start(() => next === "refuse" ? Promise.reject(new Error("not an agent's user")) : Promise.reject(new DoorAway("the door went away")));
    try {
      for (const [m, says] of [
        [{ to: "lead", task: "x" }, "agent: the name of an agent"],
        [{ to: "Coder", task: "x" }, "agent: the name of an agent"],
        [{ to: "coder" }, "task: what it is to do"],
        [{ to: "coder", task: "x".repeat(16_001) }, "at most 16,000 characters"],
        [{ to: "coder", task: "x", cwd: "shared" }, "cwd: the folder it works in"],
        [{ to: "coder", task: "x", wait: 0 }, "wait is a number of seconds"],
        // (an agent beside the person's own has no model of hers, nor one she names: it uses its own)
        [{ to: "coder", task: "x", model: "http://10.0.2.2/v1" }, "Io gives a helper no model; coder uses its own"],
      ] as const) assert((await w.tool(m)).error?.includes(says), JSON.stringify(m));
      assertEquals(w.tasks.length, 0);
      assert(!w.lines().some((l) => l.startsWith("coder")));
      const refused = (await w.tool({ to: "coder", task: "x" })).text ?? "";
      assert(refused.startsWith("coder failed") && refused.includes("Why: not an agent's user"), refused);
      next = "away";
      const away = (await w.tool({ to: "coder", task: "x" })).text ?? "";
      assert(away.startsWith("coder is not known to have ended") && away.includes("door could not be reached"), away);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "delegate: the door runs a task as an agent's user only, with the task in its environment and nothing of the person's own agent's model, line by line, and ends it when its asker hangs up, a moment after its runner is told to",
  ...opts,
  async fn() {
    const dir = await Deno.makeTempDir(), keys = await newBox();
    const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
    const keeper = await Keeper.open({ key: keys.root, boxId: keys.id, store: new FileSecrets(`${dir}/secrets.json`), reading: () => door.reading() });
    const started: { user: string; argv: string[]; env: Record<string, string>; cwd?: string }[] = [];
    let hangs: number | undefined, deaf: number | undefined; // (the processes of the tasks that hang: this test's own, by their numbers)
    // (a stand-in for the workspace: a program on this computer that says what it was given, and lines of its own)
    const spawn = (user: string, argv: string[], env: Record<string, string>, cwd?: string): Started => {
      started.push({ user, argv, env, cwd });
      const script = env.IO_TASK === "hang" ? "echo begun; exec sleep 30"
        : env.IO_TASK === "quoted" ? "head -c 65536 /dev/zero; echo; echo after"
        : env.IO_TASK === "deaf" ? "trap '' TERM; echo begun; while :; do sleep 0.1; done"
        : 'echo "task: $IO_TASK"; echo "given: $(env | cut -d= -f1 | grep -E "^(IO_|DENO_|NO_COLOR)" | sort | tr "\\n" " ")"; head -c 70000 /dev/zero | tr "\\0" x; echo; echo after; echo apart >&2; exit 3';
      const child = new Deno.Command("/bin/sh", { args: ["-c", script], env, clearEnv: true, stdout: "piped", stderr: "piped" }).spawn();
      if (env.IO_TASK === "hang") hangs = child.pid;
      if (env.IO_TASK === "deaf") deaf = child.pid;
      return { status: child.status, stdout: child.stdout, stderr: child.stderr, kill: (s) => child.kill(s), output: () => child.output() };
    };
    const path = `${dir}/door.sock`, stop = new AbortController();
    const ended: string[] = [];
    // (the workspace's end of every program of a user: here, of the one that does not end when it is told)
    const tasks = new Tasks({ spawn, end: (user) => (ended.push(user), deaf && Deno.kill(deaf, "SIGKILL"), Promise.resolve(1)) });
    await new Promise<void>((up) => void serveDoor(door, path, {}, up, stop.signal, { keeper, agent: tasks }));
    try {
      const link = doorClient(path), got: string[] = [];
      const ok = { user: "coder", run: "0123456789ab", task: "Count to three." };
      for (const [bad, says] of [
        [{ ...ok, user: "cora" }, "not an agent's name"],
        [{ ...ok, user: "root" }, "not an agent's name"],
        [{ ...ok, run: "../x" }, "12 hexadecimal digits"],
        [{ ...ok, task: "a\u0000b" }, "no control character"],
        [{ ...ok, cwd: "relative" }, "absolute path"],
      ] as const) {
        const said = await link.agent(bad as Task, () => {}).then(() => "ran", (e) => (e as Error).message);
        assert(said.includes(says), `${JSON.stringify(bad)}: ${said}`);
      }
      assertEquals(started.length, 0);
      const end = await link.agent({ ...ok, cwd: "/shared/p" }, (l) => void got.push(l));
      assertEquals(end, { exit: 3, said: "apart" });
      assertEquals(got, ["task: Count to three.", "given: DENO_NO_UPDATE_CHECK IO_RUN IO_TASK NO_COLOR ", "after"], "the line of 70,000 bytes is left out whole");
      assertEquals(started[0].user, "coder");
      assertEquals(started[0].cwd, "/shared/p");
      assertEquals(started[0].argv.slice(-2), ["/opt/io/agent.ts", "exec"]);
      assert(!started[0].argv.some((a) => a.includes("Count")), "nothing of the task is on a command line");
      // a task that names a model, as an older daemon's did, is given nothing of it: what is asked beyond a task's form is not read
      await link.agent({ ...ok, model: "http://10.0.2.2:81/OPENAI-abc/v1" } as Task, () => {});
      assertEquals(Object.keys(started[1].env).sort(), ["DENO_NO_UPDATE_CHECK", "IO_RUN", "IO_TASK", "NO_COLOR"]);
      // a line of the runner's is measured as the runner wrote it: one of 64 KiB whose every byte the door's JSON
      // writes as six reaches the daemon whole, and so does the next
      const quoted: string[] = [];
      assertEquals(await link.agent({ ...ok, task: "quoted" }, (l) => void quoted.push(l)), { exit: 0, said: undefined });
      assert(quoted.length === 2 && quoted[0] === "\0".repeat(65536) && quoted[1] === "after", `${quoted.length} lines`);
      // its asker hangs up: the run is ended
      const gone = new AbortController(), lines: string[] = [];
      const running = link.agent({ ...ok, task: "hang" }, (l) => void lines.push(l), gone.signal).then(() => "ended", (e) => e instanceof DoorAway ? "away" : String(e));
      await until(() => lines.includes("begun"));
      const t0 = Date.now();
      gone.abort();
      assertEquals(await running, "away");
      await sleep(200);
      // (its own process, by its number: gone, or ended and not yet taken away; whatever else on this computer sleeps is not this test's)
      const state = await Deno.readTextFile(`/proc/${hangs}/stat`).then((t) => t.slice(t.lastIndexOf(") ") + 2, t.lastIndexOf(") ") + 3), () => "gone");
      assert(hangs !== undefined && (state === "gone" || state === "Z"), `the run was ended (its process is ${state})`);
      assert(Date.now() - t0 < 5000);
      // (every program of that agent ends with it, wherever it went; and the door keeps the book of whom it ran as)
      assertEquals(ended, ["coder"], "a run that ended well leaves what it left running; a stopped one ends it all");
      assertEquals(tasks.users(), ["coder"]);
      await tasks.end();
      assertEquals(ended, ["coder", "coder"]);
      // a runner told to end has its moment to let go of what it does (an ACP agent's cancel): one that does not end
      // in it is ended then, with every program of its agent
      const was = TASKS.cancelMs, heard: string[] = [], told = new AbortController();
      TASKS.cancelMs = 600;
      try {
        const late = link.agent({ ...ok, task: "deaf" }, (l) => void heard.push(l), told.signal).catch(() => "away");
        await until(() => heard.includes("begun"));
        const t1 = Date.now();
        told.abort();
        await until(() => ended.length === 3, 5000);
        assert(Date.now() - t1 >= 550, `its programs were ended ${Date.now() - t1} ms after it was told`);
        await late;
      } finally {
        TASKS.cancelMs = was;
      }
    } finally {
      stop.abort();
      await door.shutdown();
      door.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "delegate: a folder its agent may not enter is refused in words: the person's /work and the lead's own home before anything runs, any other as the door says the kernel refused it",
  ...opts,
  async fn() {
    const w = await start(() => Promise.reject(new Error("coder may not enter /srv/x: that folder is closed to it (an agent beside the person's own works in /shared, or in its own home)")));
    try {
      for (const cwd of ["/work", "/work/proj", "/home/cora", "/home/cora/notes", "/root/x"]) {
        const e = (await w.tool({ to: "coder", task: "x", cwd })).error ?? "";
        assert(e.includes(`coder may not enter ${cwd}`) && e.includes("/shared"), `${cwd}: ${e}`);
      }
      assertEquals(w.tasks.length, 0, "nothing was asked of the door");
      const t = (await w.tool({ to: "coder", task: "x", cwd: "/srv/x" })).text ?? "";
      assert(t.startsWith("coder failed") && t.includes("Why: coder may not enter /srv/x: that folder is closed to it"), t);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "delegate: a task whose time was up is said as that, not as a failure",
  ...opts,
  async fn() {
    const w = await start(async (_t, say) => {
      await say({ step: "s1", text: "builds the world" });
      await sleep(10);
      return { exit: 1, timeout: true };
    });
    try {
      const t = (await w.tool({ to: "coder", task: "Build it all." })).text ?? "";
      assert(/^coder's time was up \(after \d+ s, 1 step\)\.$/m.test(t), t);
      assert(t.includes("Why: it ran for two hours, the most a task may, and was ended."), t);
    } finally {
      await w.done();
    }
  },
});

Deno.test({
  name: "delegate: the door refuses, in words, a folder the kernel did not let the agent enter, and says when a run's time was up",
  ...opts,
  async fn() {
    const dir = await Deno.makeTempDir(), keys = await newBox();
    const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
    const keeper = await Keeper.open({ key: keys.root, boxId: keys.id, store: new FileSecrets(`${dir}/secrets.json`), reading: () => door.reading() });
    // (the workspace: the agent's program changes into its folder as itself, and one it may not enter says so)
    const spawn = (_user: string, _argv: string[], env: Record<string, string>): Started => {
      const script = env.IO_TASK === "closed" ? 'echo "io: coder may not enter /srv/x" >&2; exit 126'
        : env.IO_TASK === "report" ? `exec awk 'BEGIN { for (i=0; i<4096; i++) printf "%04096d\\n", i }'`
        : "exec sleep 30";
      const child = new Deno.Command("/bin/sh", { args: ["-c", script], env, clearEnv: true, stdout: "piped", stderr: "piped" }).spawn();
      return { status: child.status, stdout: child.stdout, stderr: child.stderr, kill: (s) => child.kill(s), output: () => child.output() };
    };
    const path = `${dir}/door.sock`, stop = new AbortController();
    const tasks = new Tasks({ spawn, end: () => Promise.resolve(1) });
    await new Promise<void>((up) => void serveDoor(door, path, {}, up, stop.signal, { keeper, agent: tasks }));
    const was = { ...TASKS };
    try {
      const link = doorClient(path), ok = { user: "coder", run: "0123456789ab", task: "closed", cwd: "/srv/x" };
      const refused = await link.agent(ok, () => {}).then((r) => `ran: ${JSON.stringify(r)}`, (e) => (e as Error).message);
      assert(refused.startsWith("coder may not enter /srv/x: that folder is closed to it"), refused);
      TASKS.ms = 300;
      const timed = await link.agent({ ...ok, task: "long", cwd: undefined }, () => {});
      assertEquals(timed.timeout, true);
      // an asker that keeps its connection and never reads: when the task's time and its last words' are up, the
      // door lets the connection go, and the task its place, though a line is still being written to it
      TASKS.atOnce = 1, TASKS.drainMs = 100;
      const stalled = await Deno.connect({ transport: "unix", path });
      try {
        await writeLine(stalled, { agent: { ...ok, task: "report", cwd: undefined } });
        await until(() => tasks.full);
        await until(() => !tasks.full, 2000).catch(() => assert(false, "the task whose time was up still holds its place"));
        const next = await link.agent(ok, () => {}).catch((e) => (e as Error).message);
        assert(typeof next === "string" && next.startsWith("coder may not enter"), "the next task reached the workspace");
      } finally {
        stalled.close();
      }
    } finally {
      Object.assign(TASKS, was);
      stop.abort();
      await door.shutdown();
      door.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "delegate: a task whose daemon went away before it ended, whether its call was answered early or still waited: the daemon started again tells its agent so, and its handle says the same",
  ...opts,
  async fn() {
    const dir = await Deno.makeTempDir(), keys = await newBox();
    let logs = await Logs.create(dir, keys.pub);
    const d = await generate();
    await logs.append("box", computer, ...(await statement(keys.root, keys.id, { type: "device.add", key: d.pub, name: "laptop", after: logs.roster.after }).then((s) => [s.text, s.sig] as const)));
    const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
    // the door's side of a run: it goes on until its asker hangs up (the daemon that asked went away), then ends
    const runs: string[] = [];
    const link = () => ({
      ...inProcess(door, 50),
      agent: (t: Task, line: TaskLine, gone?: AbortSignal) =>
        new Promise<{ exit: number }>((_ok, fail) => {
          runs.push(t.user);
          line(JSON.stringify({ step: "s1", text: "builds the thing" }));
          gone?.addEventListener("abort", () => fail(new DoorAway("the door went away")));
        }),
    });
    const daemon = async (n: number) => {
      const box = new BoxServer(keys.daemon, logs, link());
      await box.start();
      const given: string[] = [];
      await box.attach({
        name: `played-${n}`, knows: "all",
        start: (e) => (e.agents([{ name: "lead", state: "working" }]), Promise.resolve()),
        send: (_to, text) => (given.push(text), Promise.resolve()), stop: () => Promise.resolve({}), close: () => Promise.resolve(),
      });
      const sock = `${dir}/tools-${n}.sock`;
      void box.host(sock, "tok");
      while (!await Deno.stat(sock).then(() => true, () => false)) await sleep(5);
      const tool = async (m: Record<string, unknown>) => {
        const conn = await Deno.connect({ transport: "unix", path: sock });
        try {
          await writeLine(conn, { token: "tok", agent: "lead", tool: "delegate", ...m });
          return JSON.parse(await lineReader(conn)() || "{}");
        } finally {
          try {
            conn.close();
          } catch { /* closed */ }
        }
      };
      return { box, given, tool };
    };
    try {
      const one = await daemon(1);
      const first = await one.tool({ to: "coder", task: "Build it.", wait: 1 });
      const handle = /handle is ([0-9a-f]{12})/.exec(first.text ?? "")?.[1];
      assert(handle, first.text);
      // another, whose call still waits: kept on disk from the moment it is handed, as the one answered early is, so
      // that a daemon that dies at once (killed, or out of memory: nothing of its own runs then) leaves it told too
      void one.tool({ to: "tester", task: "Test it.", wait: 600 }).catch(() => {});
      await until(() => runs.includes("tester"));
      const kept = JSON.parse(await Deno.readTextFile(`${dir}/tasks.json`)) as { agent: string; by: string }[];
      assertEquals(kept.map((k) => [k.agent, k.by]), [["coder", "lead"], ["tester", "lead"]]);
      // the daemon goes away (an update) before the tasks have ended: its connection to the door closes with it
      one.box.close();
      await logs.close();
      await sleep(50);
      logs = await Logs.open(dir, keys.id);
      const two = await daemon(2);
      const told = `[Io] The task you handed coder (handle ${handle}) was ended when Io was started again, before it had finished: nothing more is known of it.`;
      // (what is owed to one agent is given to it together)
      const both = () => two.given.join("\n\n").split("\n\n");
      const tester = () => both().find((t) => /^\[Io\] The task you handed tester \(handle [0-9a-f]{12}\) was ended when Io was started again/.test(t));
      await until(() => both().includes(told) && tester(), 3000).catch(() => assertEquals(both(), [told, "and one for tester"]));
      assertEquals((await two.tool({ handle, wait: 1 })).text, told.slice("[Io] ".length));
      two.box.close();
    } finally {
      await logs.close().catch(() => {});
      await door.shutdown();
      door.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "delegate: from the moment the person stops the lead, its tool calls are refused and what comes for it waits for the harness started again, also while the harness takes its time over its own stop",
  ...opts,
  async fn() {
    const dir = await Deno.makeTempDir(), keys = await newBox(), logs = await Logs.create(dir, keys.pub);
    const d1 = await generate(), d2 = await generate();
    for (const [d, name] of [[d1, "laptop"], [d2, "phone"]] as const) {
      await logs.append("box", computer, ...(await statement(keys.root, keys.id, { type: "device.add", key: d.pub, name, after: logs.roster.after }).then((s) => [s.text, s.sig] as const)));
    }
    const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
    const runs: string[] = [];
    let leadConn: Deno.Conn | undefined;
    const link = {
      ...inProcess(door, 50),
      agent: (t: Task, line: TaskLine, gone?: AbortSignal) =>
        new Promise<{ exit: number }>((resolve) => {
          runs.push(t.user);
          line(JSON.stringify({ step: "s1", text: "runs the long job" }));
          gone?.addEventListener("abort", () => resolve({ exit: 143 }));
        }),
      // the door's end of the lead: every program of cora ends (its tool call's connection with it)
      end: () => {
        try {
          leadConn?.close();
        } catch { /* closed */ }
        return Promise.resolve(3);
      },
    };
    await provision(dir, keys.id, d1, d2);
    const box = new BoxServer(keys.daemon, logs, link, { workspace: true });
    await box.start();
    const ending: string[] = [], again: string[] = [];
    const played = (given: string[], stopMs: number): Harness => ({
      name: "played",
      knows: "all",
      start: (e) => (e.agents([{ name: "lead", state: "working" }]), Promise.resolve()),
      send: (_to, text) => (given.push(text), Promise.resolve()),
      stop: () => new Promise<Ending>((r) => setTimeout(() => r({}), stopMs)),
      close: () => Promise.resolve(),
    });
    await box.attach(played(ending, 300));
    const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub };
    const open = async (d: typeof d1) => {
      const [a, b] = pipePair();
      void box.serve(b);
      return await Client.open(a, { ...context(addr.id, d), me: d, box: addr, name: "x" }, {});
    };
    const c1 = await open(d1), c2 = await open(d2);
    const sock = `${dir}/tools.sock`, token = "tok";
    void box.host(sock, token);
    while (!await Deno.stat(sock).then(() => true, () => false)) await sleep(5);
    try {
      const stopping = c1.stop("lead");
      await sleep(50);
      // the lead, still running while its harness stops, hands on a task; and the person writes from the other device
      leadConn = await Deno.connect({ transport: "unix", path: sock });
      await writeLine(leadConn, { token, agent: "lead", tool: "delegate", to: "coder", task: "Run the long job.", wait: 60 });
      const answer = lineReader(leadConn)().then((l) => JSON.parse(l || "{}"), () => ({ error: "hung up" }));
      await sleep(30);
      await c2.say("Do it the other way instead.");
      await stopping;
      const got = await answer;
      assert(String(got.error ?? "").includes("you were stopped by the person"), JSON.stringify(got));
      assertEquals(runs, [], "no task was handed on in the moment of the stop");
      await box.attach(played(again, 0));
      await until(() => again.some((g) => g.includes("Do it the other way instead.")));
      assert(!ending.some((g) => g.includes("Do it the other way instead.")), "the harness being ended was given nothing more");
    } finally {
      c1.close(), c2.close();
      box.close();
      await logs.close();
      await door.shutdown();
      door.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "delegate: with a harness that gives a call of a tool less time than the wait asked for (an agent attached through ACP: a minute), the call is answered before the harness would give it up, with the task's handle, and the task's end comes as a message",
  ...opts,
  async fn() {
    let release!: () => void;
    const later = new Promise<void>((r) => release = r), before = hostTool.before;
    hostTool.before = 300;
    const w = await start(async (_t, say) => {
      await say({ step: "s1", text: "builds the site" });
      await later;
      await say({ ended: "s1", how: "done" });
      await say({ end: { how: "done", answer: "Built.", files: [] } });
      return { exit: 0 };
    }, { toolCall: 1500 });
    try {
      // (it asks to wait ten minutes: the call has 1.2 s)
      const t0 = Date.now(), first = (await w.tool({ to: "builder", task: "Build it.", wait: 600 })).text ?? "", took = Date.now() - t0;
      assert(first.startsWith("builder is still at work") && /handle is [0-9a-f]{12}/.test(first), first);
      assert(took >= 900 && took < 1500 + 2000, `answered after ${took} ms`);
      release();
      const message = await until(() => w.given.find((g) => g.text.startsWith("[Io] The task you handed builder")));
      assert(message.text.includes("builder is done") && message.text.includes("Its answer:\nBuilt."), message.text);
    } finally {
      hostTool.before = before;
      await w.done();
    }
  },
});

/** A door with a stand-in workspace: a task "hold" runs until it is ended, any other says one line and exits; `end` is the test's. */
async function doorOf(end: (user: string) => Promise<number>) {
  const dir = await Deno.makeTempDir(), keys = await newBox(), path = `${dir}/door.sock`, stop = new AbortController();
  const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
  const keeper = await Keeper.open({ key: keys.root, boxId: keys.id, store: new FileSecrets(`${dir}/secrets.json`), reading: () => door.reading() });
  const starts: string[] = [];
  const spawn = (user: string, _argv: string[], env: Record<string, string>): Started => {
    starts.push(user);
    const child = new Deno.Command("/bin/sh", { args: ["-c", env.IO_TASK === "hold" ? "echo working; exec sleep 30" : "echo finished"], clearEnv: true, stdout: "piped", stderr: "piped" }).spawn();
    return { status: child.status, stdout: child.stdout, stderr: child.stderr, kill: (s) => child.kill(s), output: () => child.output() };
  };
  const tasks = new Tasks({ spawn, end });
  await new Promise<void>((up) => void serveDoor(door, path, {}, up, stop.signal, { keeper, agent: tasks }));
  let n = 0;
  const task = (user: string, what = "finish"): Task => ({ user, run: (++n).toString(16).padStart(12, "0"), task: what });
  // (each call on a connection of its own, as a daemon started again has: the door alone sees them all)
  const ask = (t: Task, gone?: AbortSignal, line: (l: string) => void = () => {}) => doorClient(path).agent(t, line, gone).then((r) => `exit ${r.exit}`, (e) => (e as Error).message);
  return { starts, tasks, task, ask, close: async () => (stop.abort(), await door.shutdown(), door.close(), await Deno.remove(dir, { recursive: true }).catch(() => {})) };
}

Deno.test({
  name: "delegate: the door gives a helper one task at a time, whoever asks, and keeps it from the next until the stop of its last is answered; a stop that was not is asked again first",
  ...opts,
  async fn() {
    // the workspace's answer to a stop of a user's programs: held until the test lets it go, or a failure
    let held = Promise.withResolvers<number>(), asked = Promise.withResolvers<void>(), fails = false;
    const ends: string[] = [];
    const w = await doorOf((user) => (ends.push(user), asked.resolve(), fails ? Promise.reject(new Error("no answer")) : held.promise));
    const gone = new AbortController(), working = Promise.withResolvers<void>();
    try {
      // a task under way for builder: another for builder, asked on another connection, starts nothing
      const first = w.ask(w.task("builder", "hold"), gone.signal, () => working.resolve());
      await working.promise;
      assert((await w.ask(w.task("builder"))).includes("builder is at a task already"), "refused, by the helper's name");
      assertEquals(await w.ask(w.task("tester")), "exit 0");
      assertEquals(w.starts, ["builder", "tester"]);
      // its asker hangs up: the runner is ended, and builder's programs are asked to end; until that is answered
      // builder takes no task, though its runner has gone
      gone.abort();
      await Promise.all([first, asked.promise]);
      await sleep(100);
      assert((await w.ask(w.task("builder"))).includes("still being stopped"), "refused while its stop is not answered");
      assertEquals(w.starts, ["builder", "tester"]);
      held.resolve(1);
      await sleep(50);
      assertEquals(await w.ask(w.task("builder")), "exit 0");
      // a stop the workspace did not confirm: the helper's next task first asks for it again, and runs only once it is
      fails = true, asked = Promise.withResolvers<void>();
      const again = new AbortController(), on = Promise.withResolvers<void>();
      const second = w.ask(w.task("builder", "hold"), again.signal, () => on.resolve());
      await on.promise;
      again.abort();
      await Promise.all([second, asked.promise]);
      await sleep(50);
      const ended = ends.length;
      assert((await w.ask(w.task("builder"))).includes("did not confirm"), "refused while its stop cannot be confirmed");
      assertEquals(ends.length, ended + 1, "and its stop was asked for again");
      fails = false, held = Promise.withResolvers<number>();
      held.resolve(0);
      assertEquals(await w.ask(w.task("builder")), "exit 0");
      assertEquals([w.starts.filter((u) => u === "builder").length, ends.length], [4, ended + 2]);
    } finally {
      gone.abort();
      held.resolve(0);
      await w.close();
    }
  },
});

Deno.test({
  name: "delegate: a task's next line is read once the records have its last, so a slow journal slows that task and holds nothing for it, while another task goes on",
  ...opts,
  async fn() {
    const dir = await Deno.makeTempDir(), keys = await newBox(), logs = await Logs.create(dir, keys.pub);
    const path = `${dir}/door.sock`, stop = new AbortController(), up = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const write = logs.write.bind(logs);
    logs.write = async (by, body) => {
      if (body.type === "step") (entered.resolve(), await resume.promise);
      return await write(by, body);
    };
    // (the door: each task on a connection of its own, its lines one after another)
    const served = serveLines(path, 0o600, async (m, stay) => {
      const { say } = stay();
      if (m.agent.user === "coder") for (const l of [{ step: "one", text: "edits one file" }, { ended: "one", how: "done" }]) await say({ line: JSON.stringify(l) });
      await say({ line: JSON.stringify({ end: { how: "done", answer: "Ready." } }) });
      await say({ exit: 0 });
    }, { signal: stop.signal, listening: up.resolve });
    const link = doorClient(path), taken: string[] = [];
    const tasks = new Delegations(logs, {
      door: (t, line, gone) => link.agent(t, (text) => (t.user === "coder" && taken.push(text), line(text)), gone),
      show() {}, owe() {},
    });
    await up.promise;
    const first = tasks.delegate("lead", { agent: "coder", task: "Edit the file." });
    try {
      await entered.promise;
      const second = await tasks.delegate("lead", { agent: "reader", task: "Read the file." });
      assert(second.includes("reader is done") && second.includes("Ready."), second);
      assertEquals(taken.length, 1, "nothing more of coder's was read while its step was being written");
      resume.resolve();
      const answer = await first;
      assertEquals(taken.length, 3);
      assert(answer.includes("coder is done") && answer.includes("1 step") && answer.includes("Ready."), answer);
    } finally {
      resume.resolve();
      await first;
      stop.abort();
      await served;
      await logs.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "delegate: a stop hangs up on the task while its line is being written, and what came after that line is not read; only a reply that says so is a refusal, and one the daemon cannot read leaves the end unknown",
  ...opts,
  async fn() {
    const dir = await Deno.makeTempDir(), path = `${dir}/door.sock`, listener = Deno.listen({ transport: "unix", path });
    const ask = (gone?: AbortSignal, line: (l: string) => void | Promise<void> = () => {}) =>
      doorClient(path).agent({ user: "coder", run: "0123456789ab", task: "Read the file." }, line, gone)
        .then((r) => `exit ${r.exit}`, (e) => e instanceof DoorAway ? "unknown" : (e as Error).message);
    try {
      const stop = new AbortController(), resume = Promise.withResolvers<void>(), started = Promise.withResolvers<void>(), seen: string[] = [];
      const running = ask(stop.signal, async (l) => (seen.push(l), started.resolve(), await resume.promise));
      const conn = await listener.accept(), next = lineReader(conn);
      await next();
      await conn.write(new TextEncoder().encode('{"line":"first"}\n{"line":"second"}\n{"exit":0}\n'));
      await started.promise;
      stop.abort();
      assertEquals(await next(), "", "the door is hung up on while the line is being written");
      resume.resolve();
      assertEquals([await running, seen], ["unknown", ["first"]]);
      conn.close();
      for (const [reply, said] of [
        ['{"exit":0}\n', "exit 0"], ['{"refused":"no such agent"}\n', "no such agent"], ['{"line":"unfinished', "unknown"],
        ["not json\n", "unknown"], ['{"other":true}\n', "unknown"], ['{"exit":"0"}\n', "unknown"],
      ]) {
        const result = ask(), c = await listener.accept();
        await lineReader(c)();
        await c.write(new TextEncoder().encode(reply));
        c.close();
        assertEquals(await result, said, reply);
      }
    } finally {
      listener.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
