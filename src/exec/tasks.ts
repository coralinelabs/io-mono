// The door's part in a task the person's own agent hands an agent beside it (SPEC §13): the task as it is asked,
// checked; Io's runner started in the workspace as that agent's user and as no other; what the runner prints passed
// on line by line, as it comes, and then how it ended. The door decides nothing about the task itself. What it holds
// to: the run is that agent's (a user of the agents' numbers, never one of Io's own); its environment is the task and
// the run's id, and nothing of the person's own agent's: no model of hers, no word of the gateway's (an agent beside
// her uses a model of its own, as it was logged in); nothing is on a command line; and a run ends when whoever asked
// for it hangs up, or its time is up, with every program of that user. And it keeps the book of which users the
// person's own agent's tasks ran as, so that a stop of that agent ends theirs too (`users`, `end`).
import type { Started } from "../door/sandbox.ts";

/**
 * Tasks under way at once; how long one may run, and how long after that its last words may take to be told; the
 * longest line of the runner's that is passed on; the longest task; how long a run that is ended has to let go of
 * what it does (an ACP agent is told to cancel) before every program of its user ends.
 */
export const TASKS = { atOnce: 8, ms: 2 * 3600_000, drainMs: 15_000, line: 64 << 10, task: 16_000, cancelMs: 2_000 };

/** A name an agent beside the person's own has: a user's name in the machine, none of Io's own. */
const NAME = /^[a-z][a-z0-9-]{0,30}$/, NOT_AGENTS = new Set(["root", "cora", "desk", "visits", "guests", "lead", "nobody"]);

export interface Task {
  user: string;
  run: string;
  task: string;
  cwd?: string;
  continue?: true;
}

/**
 * A task the door does not run: the folder it was to work in is one its agent may not enter (the workspace says so
 * once the agent's program, as that agent, could not change into it, SPEC §13). Said as a refusal, in Io's words.
 */
export class TaskRefused extends Error {}

/** What the door needs of the workspace for a task (src/door/workspace: `agent`, `end`). */
export interface AgentPlace {
  /** A program as that agent: the workspace starts it only as one of the agents' users. */
  spawn(user: string, argv: string[], env: Record<string, string>, cwd?: string): Started;
  /** Every program of that user ends, wherever it went. */
  end(user: string): Promise<number>;
}

/** What is asked, in the form a task has, or why it is not that (Io's sentence, thrown). */
export function taskOf(m: unknown): Task {
  const x = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
  if (typeof x.user !== "string" || !NAME.test(x.user) || NOT_AGENTS.has(x.user)) throw new Error("that is not an agent's name");
  if (typeof x.run !== "string" || !/^[0-9a-f]{12}$/.test(x.run)) throw new Error("a run is named by 12 hexadecimal digits");
  // deno-lint-ignore no-control-regex -- what an agent or its program sends is read on one line: control characters are what is looked for
  if (typeof x.task !== "string" || !x.task.trim() || x.task.length > TASKS.task || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(x.task)) {
    throw new Error(`a task is 1 to ${TASKS.task} characters, with no control character but line breaks and tabs`);
  }
  // deno-lint-ignore no-control-regex -- what an agent or its program sends is read on one line: control characters are what is looked for
  if (x.cwd !== undefined && (typeof x.cwd !== "string" || !x.cwd.startsWith("/") || x.cwd.length > 4096 || /[\u0000-\u001f]/.test(x.cwd))) throw new Error("cwd is an absolute path in the workspace, on one line");
  if (x.continue !== undefined && x.continue !== true) throw new Error("continue is true, or left out");
  // (and nothing else of what was asked is read: no model, no address, nothing for the run's environment)
  return { user: x.user, run: x.run, task: x.task, cwd: x.cwd as string | undefined, continue: x.continue === true ? true : undefined };
}

/** The lines of a stream, as bytes up to each newline; one longer than `most` bytes is left out whole. */
async function eachLine(from: ReadableStream<Uint8Array>, most: number, each: (text: string) => Promise<void>): Promise<void> {
  const dec = new TextDecoder();
  let held: Uint8Array[] = [], size = 0, passing = false;
  for await (const chunk of from) {
    let at = 0;
    for (let nl = chunk.indexOf(10, at); nl >= 0; nl = chunk.indexOf(10, at)) {
      const piece = chunk.subarray(at, nl);
      if (!passing && size + piece.length <= most) await each(dec.decode(new Uint8Array(await new Blob([...held, piece] as BlobPart[]).arrayBuffer())));
      held = [], size = 0, passing = false, at = nl + 1;
    }
    const rest = chunk.subarray(at);
    if (passing || size + rest.length > most) (held = [], size = 0, passing = true);
    else (held.push(rest.slice()), size += rest.length);
  }
}

/** The tasks the door runs for the person's own agent, and the book of the users they ran as. */
export class Tasks {
  #at: AgentPlace;
  #users = new Set<string>(); // (since this door started; at most one for each number an agent may have)
  // The helpers that are at a task, or whose programs are being ended, and by how many of those: one task at a time
  // for each, whoever asks (a daemon started again has connections of its own), and none while a stop of its
  // programs is not yet answered (it would end the next task's). Those whose last stop the workspace did not confirm
  // are asked about again first.
  #held = new Map<string, number>();
  #unsure = new Set<string>();

  constructor(at: AgentPlace) {
    this.#at = at;
  }

  /** Whether one more may begin now. */
  get full(): boolean {
    return this.#held.size >= TASKS.atOnce;
  }

  #hold(user: string): void {
    this.#held.set(user, (this.#held.get(user) ?? 0) + 1);
  }

  #let(user: string): void {
    const n = (this.#held.get(user) ?? 1) - 1;
    if (n > 0) this.#held.set(user, n);
    else this.#held.delete(user);
  }

  /** The agents' users the person's own agent's tasks have run as since this door started: its stop ends theirs. */
  users(): string[] {
    return [...this.#users];
  }

  /** Every program of that user ends; one whose end is not confirmed is remembered as such. */
  #end(user: string): Promise<void> {
    return this.#at.end(user).then(() => void this.#unsure.delete(user), () => void this.#unsure.add(user));
  }

  /** Every program of every one of those users ends (a stop of the person's own agent: what it handed on stops too). */
  async end(): Promise<void> {
    // (each is held while it is ended, so that no task of its starts under that stop)
    await Promise.all(this.users().map((u) => (this.#hold(u), this.#end(u).finally(() => this.#let(u)))));
  }

  /**
   * Runs one task: the runner, as that agent's user, in `cwd`, with the task and the run's id in its environment and
   * nothing else of anyone's. Each line it prints goes to `line`, which is waited for before the next is read (a
   * reader that is slow holds the runner up, and nothing piles up here). When `gone` settles or its time is up, the
   * runner is told to end (it has `TASKS.cancelMs` to let go of what it does), and then every program of that user
   * ends. Resolves with its exit code, and the last words of what it wrote apart.
   */
  async run(t: Task, line: (text: string) => Promise<void>, gone?: Promise<unknown>): Promise<{ exit: number; said?: string; timeout?: true }> {
    if (this.#held.has(t.user)) throw new TaskRefused(`${t.user} is at a task already, or its last one is still being stopped: ask again when it has ended, or hand this to another agent`);
    if (this.full) throw new TaskRefused(`${TASKS.atOnce} tasks of agents run already: ask again when one has ended`);
    this.#hold(t.user);
    this.#users.add(t.user);
    let stopping: Promise<void> | undefined;
    try {
      if (this.#unsure.has(t.user)) {
        await this.#end(t.user);
        if (this.#unsure.has(t.user)) throw new TaskRefused(`the workspace did not confirm that ${t.user}'s last task was stopped: ask again in a while, or hand this to another agent`);
      }
      const env = { IO_TASK: t.task, IO_RUN: t.run, ...(t.continue ? { IO_CONTINUE: "1" } : {}), NO_COLOR: "1", DENO_NO_UPDATE_CHECK: "1" };
      // (no configuration of a folder's is taken: the folder is the agent's to write)
      const child = this.#at.spawn(t.user, ["/opt/io/deno", "run", "--quiet", "--no-config", "--allow-all", "/opt/io/agent.ts", "exec"], env, t.cwd);
      let over = false, timedOut = false;
      const end = () => {
        if (over) return;
        over = true;
        try {
          child.kill("SIGTERM");
        } catch { /* it has ended */ }
        // (and, once the runner has let go of what it does or its moment is up, whatever of that agent's it started,
        // wherever it went: stopped is stopped)
        let wait: ReturnType<typeof setTimeout> | undefined;
        stopping = Promise.race([child.status.catch(() => {}), new Promise((r) => wait = setTimeout(r, TASKS.cancelMs))])
          .then(() => (clearTimeout(wait), this.#end(t.user)));
      };
      const timer = setTimeout(() => (timedOut = true, end()), TASKS.ms);
      void gone?.then(end, end);
      let said = "";
      await Promise.all([
        eachLine(child.stdout, TASKS.line, line).catch(end),
        (async () => {
          for await (const piece of child.stderr.pipeThrough(new TextDecoderStream())) said = (said + piece).slice(-1000);
        })().catch(() => {}),
      ]);
      const status = await child.status;
      over = true; // (what it left running after it ended well is its own, until it is stopped)
      clearTimeout(timer);
      const last = said.trim().split("\n").pop()?.trim();
      // (a folder the agent may not enter: its program, as that agent, could not change into it, and ran nothing)
      if (status.code === 126 && last === `io: ${t.user} may not enter ${t.cwd}`) {
        throw new TaskRefused(`${t.user} may not enter ${t.cwd}: that folder is closed to it (an agent beside the person's own works in /shared, or in its own home)`);
      }
      return { exit: status.code, ...(last ? { said: last.slice(0, 300) } : {}), ...(timedOut ? { timeout: true as const } : {}) };
    } finally {
      // (its place is given back once its stop, if one was asked, is answered: the answer to the task does not wait)
      if (stopping) void stopping.finally(() => this.#let(t.user));
      else this.#let(t.user);
    }
  }
}
