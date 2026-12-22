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
export const TASKS = {
  atOnce: 8,
  tier2AtOnce: 32,
  ms: 2 * 3600_000,
  drainMs: 15_000,
  line: 64 << 10,
  task: 16_000,
  cancelMs: 2_000,
};

/** A name an agent beside the person's own has: a user's name in the machine, none of Io's own. */
const NAME = /^[a-z][a-z0-9-]{0,30}$/, NOT_AGENTS = new Set(["root", "cora", "desk", "visits", "guests", "lead", "nobody"]);
const TOKEN = /^[A-Za-z0-9+/=_-]{16,128}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MODEL_ID = /^[\x21-\x7e]{1,200}$/;

export interface Task {
  user: string;
  run: string;
  task: string;
  cwd?: string;
  continue?: true;
  tier?: 1 | 2;
  delegateToken?: string;
  subsubMax?: number;
  subsubModel?: string;
  subsubHarness?: "dsh" | "acp";
  parentAgent?: string;
  providerId?: string;
  model?: string;
}

export interface TaskEnvResolver {
  tier1ModelEnv?(user: string): Record<string, string> | undefined;
  tier2ModelEnv?(parentAgent: string | undefined, providerId: string, model: string): Record<string, string> | undefined;
  ensurePool?(count: number): Promise<void>;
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
  const tier = x.tier === 2 ? 2 : 1;
  if (tier === 2) {
    if (x.user !== "pool" && (typeof x.user !== "string" || !/^sub[0-9]{2}$/.test(x.user))) {
      throw new Error("a tier-2 task runs in the subsubagent worker pool");
    }
  } else {
    if (typeof x.user !== "string" || !NAME.test(x.user) || NOT_AGENTS.has(x.user)) throw new Error("that is not an agent's name");
  }
  if (typeof x.run !== "string" || !/^[0-9a-f]{12}$/.test(x.run)) throw new Error("a run is named by 12 hexadecimal digits");
  // deno-lint-ignore no-control-regex -- what an agent or its program sends is read on one line: control characters are what is looked for
  if (typeof x.task !== "string" || !x.task.trim() || x.task.length > TASKS.task || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(x.task)) {
    throw new Error(`a task is 1 to ${TASKS.task} characters, with no control character but line breaks and tabs`);
  }
  // deno-lint-ignore no-control-regex -- what an agent or its program sends is read on one line: control characters are what is looked for
  if (x.cwd !== undefined && (typeof x.cwd !== "string" || !x.cwd.startsWith("/") || x.cwd.length > 4096 || /[\u0000-\u001f]/.test(x.cwd))) throw new Error("cwd is an absolute path in the workspace, on one line");
  if (x.continue !== undefined && x.continue !== true) throw new Error("continue is true, or left out");
  const out: Task = {
    user: x.user as string,
    run: x.run,
    task: x.task,
    cwd: x.cwd as string | undefined,
    continue: x.continue === true ? true : undefined,
    ...(tier === 2 ? { tier: 2 as const } : {}),
  };
  if (tier === 1 && typeof x.delegateToken === "string" && TOKEN.test(x.delegateToken)) {
    out.delegateToken = x.delegateToken;
    if (Number.isSafeInteger(x.subsubMax) && (x.subsubMax as number) >= 1 && (x.subsubMax as number) <= 16) {
      out.subsubMax = x.subsubMax as number;
    }
    if (typeof x.subsubModel === "string" && MODEL_ID.test(x.subsubModel)) out.subsubModel = x.subsubModel;
  }
  if (tier === 2) {
    if (typeof x.parentAgent === "string" && NAME.test(x.parentAgent)) out.parentAgent = x.parentAgent;
    if (typeof x.providerId === "string" && SLUG.test(x.providerId)) out.providerId = x.providerId;
    if (typeof x.model === "string" && MODEL_ID.test(x.model)) out.model = x.model;
    if (x.subsubHarness === "dsh" || x.subsubHarness === "acp") out.subsubHarness = x.subsubHarness;
  }
  return out;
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
  #env?: TaskEnvResolver;
  #users = new Set<string>(); // Tier 1 users used since Door started
  #tier2Users = new Set<string>(); // Tier 2 reusable pool users used since Door started
  #held = new Map<string, number>(); // Tier 1 active/stopping lock (max TASKS.atOnce = 8)
  #heldTier2 = new Map<string, number>(); // Independent Tier 2 pool lock (max TASKS.tier2AtOnce = 32; deadlock-free!)
  #unsure = new Set<string>();
  #poolReady?: Promise<void>;

  constructor(at: AgentPlace, env?: TaskEnvResolver) {
    this.#at = at;
    this.#env = env;
  }

  /** Whether one more Tier 1 task may begin now. */
  get full(): boolean {
    return this.#held.size >= TASKS.atOnce;
  }

  /** Whether one more Tier 2 subsubagent task may begin now (independent of Tier 1 slots). */
  get fullTier2(): boolean {
    return this.#heldTier2.size >= TASKS.tier2AtOnce;
  }

  #hold(user: string, tier2 = false): void {
    const map = tier2 ? this.#heldTier2 : this.#held;
    map.set(user, (map.get(user) ?? 0) + 1);
  }

  #let(user: string, tier2 = false): void {
    const map = tier2 ? this.#heldTier2 : this.#held;
    const n = (map.get(user) ?? 1) - 1;
    if (n > 0) map.set(user, n);
    else map.delete(user);
  }

  #acquireTier2Slot(): string | undefined {
    let fallback: string | undefined;
    for (let i = 1; i <= TASKS.tier2AtOnce; i++) {
      const slot = `sub${String(i).padStart(2, "0")}`;
      if (this.#heldTier2.has(slot)) continue;
      if (!this.#unsure.has(slot)) return slot;
      fallback ??= slot;
    }
    return fallback;
  }

  /** All agent users (Tier 1 + Tier 2) that tasks have run as since this door started. */
  users(): string[] {
    return [...new Set([...this.#users, ...this.#tier2Users])];
  }

  /** Every program of that user ends; one whose end is not confirmed is remembered as such. */
  #end(user: string): Promise<void> {
    return this.#at.end(user).then(() => void this.#unsure.delete(user), () => void this.#unsure.add(user));
  }

  /** Every program of every Tier 1 and Tier 2 user ends (a stop of the person's own agent). */
  async end(): Promise<void> {
    await Promise.all([
      ...[...this.#users].map((u) => (this.#hold(u, false), this.#end(u).finally(() => this.#let(u, false)))),
      ...[...this.#tier2Users].map((u) => (this.#hold(u, true), this.#end(u).finally(() => this.#let(u, true)))),
    ]);
  }

  async run(t: Task, line: (text: string) => Promise<void>, gone?: Promise<unknown>): Promise<{ exit: number; said?: string; timeout?: true; slot?: string }> {
    const isTier2 = t.tier === 2;
    let user = t.user;
    if (isTier2) {
      if (this.fullTier2) throw new TaskRefused(`${TASKS.tier2AtOnce} subsubagent tasks run already: wait for one to finish`);
      if (user === "pool") {
        const slot = this.#acquireTier2Slot();
        if (!slot) throw new TaskRefused(`${TASKS.tier2AtOnce} subsubagent tasks run already: wait for one to finish`);
        user = slot;
      } else if (this.#heldTier2.has(user)) {
        throw new TaskRefused(`${user} is busy already`);
      }
      this.#hold(user, true);
      this.#tier2Users.add(user);
    } else {
      if (this.#held.has(user)) throw new TaskRefused(`${user} is at a task already, or its last one is still being stopped: ask again when it has ended, or hand this to another agent`);
      if (this.full) throw new TaskRefused(`${TASKS.atOnce} tasks of agents run already: ask again when one has ended`);
      this.#hold(user, false);
      this.#users.add(user);
    }

    let stopping: Promise<void> | undefined;
    try {
      if (isTier2 && this.#env?.ensurePool) {
        this.#poolReady ??= this.#env.ensurePool(TASKS.tier2AtOnce).catch((e) => {
          this.#poolReady = undefined;
          throw e;
        });
        await this.#poolReady;
      }
      if (this.#unsure.has(user)) {
        await this.#end(user);
        if (this.#unsure.has(user)) throw new TaskRefused(`the workspace did not confirm that ${user}'s last task was stopped: ask again in a while, or hand this to another agent`);
      }

      // Resolve Door-managed credential-less Gateway model env (never accepted raw from untrusted callers)
      const modelEnv = isTier2
        ? (t.providerId && t.model ? this.#env?.tier2ModelEnv?.(t.parentAgent, t.providerId, t.model) : undefined)
        : this.#env?.tier1ModelEnv?.(user);

      const env: Record<string, string> = {
        IO_TASK: t.task,
        IO_RUN: t.run,
        ...(t.continue ? { IO_CONTINUE: "1" } : {}),
        ...(isTier2 ? { IO_TIER: "2" } : {}),
        ...(modelEnv ?? {}),
        ...(!isTier2 && t.delegateToken
          ? {
            IO_DELEGATE_TOKEN: t.delegateToken,
            IO_DELEGATE_SOCK: "/run/io-delegate/delegate.sock",
            ...(t.subsubMax ? { IO_SUBSUB_MAX: String(t.subsubMax) } : {}),
            ...(t.subsubModel ? { IO_SUBSUB_MODEL: t.subsubModel } : {}),
          }
          : {}),
        NO_COLOR: "1",
        DENO_NO_UPDATE_CHECK: "1",
      };
      const child = this.#at.spawn(user, ["/opt/io/deno", "run", "--quiet", "--no-config", "--allow-all", "/opt/io/agent.ts", "exec"], env, t.cwd);
      let over = false, timedOut = false;
      const end = () => {
        if (over) return;
        over = true;
        try {
          child.kill("SIGTERM");
        } catch { /* it has ended */ }
        let wait: ReturnType<typeof setTimeout> | undefined;
        stopping = Promise.race([child.status.catch(() => {}), new Promise((r) => wait = setTimeout(r, TASKS.cancelMs))])
          .then(() => (clearTimeout(wait), this.#end(user)));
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
      over = true;
      clearTimeout(timer);
      // Reusable Tier 2 pool slots ALWAYS reap any stray processes before returning to the free pool.
      if (isTier2 && !stopping) stopping = this.#end(user);
      const last = said.trim().split("\n").pop()?.trim();
      if (status.code === 126 && last === `io: ${user} may not enter ${t.cwd}`) {
        throw new TaskRefused(`${user} may not enter ${t.cwd}: that folder is closed to it (an agent beside the person's own works in /shared, or in its own home)`);
      }
      return { exit: status.code, ...(last ? { said: last.slice(0, 300) } : {}), ...(timedOut ? { timeout: true as const } : {}), ...(isTier2 ? { slot: user } : {}) };
    } finally {
      if (stopping) void stopping.finally(() => this.#let(user, isTier2));
      else this.#let(user, isTier2);
    }
  }
}
