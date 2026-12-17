// A box whose agent hands tasks to agents beside it (SPEC §13, `delegate`), for the tests of it: the daemon, its logs,
// a door in its process that takes statements and runs nothing but tasks, a harness played by the test, a device
// that reads the records, and the tools' socket the harness's agent calls. The runner of a task is the test's: a
// stand-in that says what a runner prints (each line taken before the next), or the real one, in a real workspace.
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { Client } from "../src/core/client.ts";
import { generate } from "../src/core/keys.ts";
import { type Entry, RULES, statement } from "../src/core/log.ts";
import { listText, signList } from "../src/core/seal.ts";
import type { AgentInfo } from "../src/core/wire.ts";
import { BoxServer } from "../src/box/box.ts";
import type { Harness, HarnessEvents } from "../src/box/harness.ts";
import { Logs } from "../src/box/logs.ts";
import { lineReader, writeLine } from "../src/door/socket.ts";
import { Door } from "../src/exec/door.ts";
import type { Task, TaskLine } from "../src/exec/link.ts";
import { doorKey, inProcess, provision } from "./boxworld.ts";
import { provisionDoor } from "./doorworld.ts";
import { computer, context, newBox } from "./world.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The runner as the door would run it: the test says what it prints (each line taken before the next, `say` as JSON,
 * `line` as it is), and when it ends.
 */
export type Runner = (t: Task, say: (o: unknown) => void | Promise<void>, gone: AbortSignal, line: TaskLine) => Promise<{ exit: number; said?: string; timeout?: true }>;

export async function start(runner: Runner, o: { toolCall?: number; settle?: number } = {}) {
  const dir = await Deno.makeTempDir(), keys = await newBox(), logs = await Logs.create(dir, keys.pub);
  const d = await generate();
  await logs.append("box", computer, ...(await statement(keys.root, keys.id, { type: "device.add", key: d.pub, name: "laptop", after: logs.roster.after }).then((s) => [s.text, s.sig] as const)));
  await provisionDoor(`${dir}/door`, keys.root, d);
  const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
  const tasks: Task[] = [];
  // (a door that takes a statement of the model and makes it: the trial again, for whoever signed it)
  const modelAsks: string[] = [];
  const link = {
    ...inProcess(door, 50),
    agent: (t: Task, line: TaskLine, gone?: AbortSignal) => (tasks.push(t), runner(t, (o) => line(JSON.stringify(o)), gone ?? new AbortController().signal, line)),
    rules: async () => logs.roster.rules >= RULES ? undefined : await statement(keys.root, keys.id, { type: "rules", v: RULES }),
    secrets: async (nonce = "") => ({ ...await signList(keys.root, keys.id, listText(nonce, Date.now(), { open: 0 }, [])), forgot: false }),
    model: (q: Record<string, unknown>) => (modelAsks.push(Object.keys(q).join()), Promise.resolve(q.set || q.now ? { ok: { to: "trial", n: 1, by: d.id, at: 5 } } : {})),
  };
  const box = new BoxServer(keys.daemon, logs, link, { settle: o.settle });
  await provision(dir, keys.id, d);
  await box.start();
  const given: { to: string; text: string }[] = [];
  let ev!: HarnessEvents;
  const harness: Harness = {
    name: "played",
    knows: "all",
    // (`toolCall`: a harness that gives a call of a tool that long, as an agent attached through ACP does)
    ...(o.toolCall ? { toolCall: o.toolCall } : {}),
    start: (e) => (ev = e, e.agents([{ name: "lead", state: "working" }]), Promise.resolve()),
    send: (to, text) => (given.push({ to, text }), Promise.resolve()),
    stop: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  await box.attach(harness);
  const [a, b] = pipePair();
  void box.serve(b);
  const lists: AgentInfo[][] = [];
  const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub };
  const c = await Client.open(a, { ...context(keys.id, d), me: d, box: addr, doorKeyD: doorKey(d), name: "x" }, { agents: (l) => lists.push(l) });
  const sock = `${dir}/tools.sock`, token = "the-sandbox's-own";
  void box.host(sock, token);
  while (!await Deno.stat(sock).then(() => true, () => false)) await sleep(5);
  const tool = async (m: Record<string, unknown>): Promise<{ text?: string; error?: string }> => {
    const conn = await Deno.connect({ transport: "unix", path: sock });
    try {
      await writeLine(conn, { token, agent: "lead", tool: "delegate", ...m });
      return JSON.parse(await lineReader(conn)() || "{}");
    } finally {
      try {
        conn.close();
      } catch { /* closed */ }
    }
  };
  const lines = () =>
    c.entries.chat.map((e: Entry) => {
      const b = e.body, who = e.by.kind === "agent" ? e.by.name : e.by.kind, of = (h: string) => c.entries.chat.find((x) => x.hash === h)?.body;
      if (b.type === "step" || b.type === "activity") return `${who} ${b.type}: ${b.text}${b.path ? ` (${b.path})` : ""}`;
      if (b.type === "ended") return `${who}: "${(of(b.of) as { text?: string })?.text}" ended ${b.how}${b.note ? ` (${b.note})` : ""}`;
      if (b.type === "say") return `${who} says: ${b.text}`;
      return `${who} ${b.type}${b.type === "stop" ? ` ${b.target}` : ""}`;
    });
  const done = async () => {
    c.close();
    box.close();
    await logs.close();
    await door.shutdown();
    door.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  };
  return { c, tool, lines, lists, tasks, given, modelAsks, ev: () => ev, attach: () => box.attach(harness), done };
}
