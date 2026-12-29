// Tasks the person's own agent hands the agents it set up beside itself (SPEC §13, `delegate`). Each is run by the
// door, in the workspace, as that agent's user; what its runner prints is that agent's word: read line by line,
// bounded, and made into the records under that agent's own name (its steps, and how each ended), so that the person
// sees on the one page what it does. What the person's own agent is told back is short on purpose: how it ended, its
// answer within a measure (and how long it was), the files it changed, where all of it is. That is the tool's point:
// a task costs the person's own agent a few hundred words, not everything the other program printed.
import { b64, CONTROL, random, UNSEEN } from "../core/bytes.ts";
import type { Ended } from "../core/log.ts";
import type { SubSubPool } from "../core/studio.ts";
import type { AgentInfo } from "../core/wire.ts";
import { DoorAway, type DoorLink, type Task } from "../exec/link.ts";
import type { Logs } from "./logs.ts";
import { clip } from "./sandbox.ts";

/**
 * How long a call waits unless told (and at most); Tier 2 wait bounds (<=45s to stay under ACP's 60s MCP limit);
 * what of an answer is told; how many files; how many runs are kept; steps followed of one run at a time; agents listed.
 */
export const DELEGATE = {
  wait: 600,
  most: 900,
  subWait: 30,
  subMost: 45,
  subTotal: 64,
  answer: 4_000,
  files: 50,
  kept: 128,
  steps: 256,
  records: 4_096,
  listed: 64,
};

export interface SeatPolicy {
  graphId: string;
  seatId: string;
  subsub?: SubSubPool;
}

function sameToken(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
/** A name an agent beside the person's own has (src/inside/agent.ts makes them so). */
const NAME = /^[a-z][a-z0-9-]{0,30}$/;
// Match chat.log's exact CONTROL + UNSEEN sets (including all 12 Unicode bidi controls) so sanitized steps never get dropped.
const CONTROL_G = new RegExp(CONTROL.source, "g");
const UNSEEN_G = new RegExp(UNSEEN.source, "gu");
const words = (v: unknown, most: number) =>
  String(v ?? "").replace(CONTROL_G, " ").replace(UNSEEN_G, " ").replace(/\s+/g, " ").trim().slice(0, most).toWellFormed();

/** The door, as a task needs it: a run, its runner's lines as they come, each taken before the next, and its end (SPEC §6.6). */
type Door = DoorLink["agent"];

/**
 * Folders no agent beside the person's own may enter, whose refusal needs no run: the person's projects and the person's
 * own agent's home (and root's). Any other is the kernel's to judge, as that agent (the door says when it refused).
 */
const CLOSED = /^\/(work|home\/cora|root)(\/|$)/;
const POOL_RESERVED = /^(pool|sub[0-9]{2})$/;

/**
 * Lexically normalizes an absolute workspace path and rejects traversal/empty/control segments
 * so `CLOSED` checks and `/shared` confinement can never be bypassed with `/./work` or `/shared/../work`.
 */
function normalizeAbsPath(raw: string): string | undefined {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.length > 4096 || CONTROL.test(raw) || UNSEEN.test(raw)) {
    return undefined;
  }
  const trimmed = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
  if (trimmed === "/") return "/";
  const parts = trimmed.slice(1).split("/");
  for (const p of parts) {
    if (!p || p === "." || p === "..") return undefined;
  }
  return `/${parts.join("/")}`;
}

interface File {
  path: string;
  change: string;
}
/** What the runner said at the end (its word: every field is looked at before it is used). */
interface End {
  how?: string;
  why?: string;
  answer?: string;
  length?: number;
  session?: string; // (that there is one to go on with: its value is the runner's to keep)
  anew?: boolean; // (asked to go on, it could not: it began a new conversation)
  files?: File[];
  more?: number;
  unknown?: boolean;
}

interface Run {
  handle: string;
  agent: string;
  by: string; // who handed it on (its tool call's agent)
  tier: 1 | 2;
  parentHandle?: string;
  parentAgent?: string;
  graphId?: string;
  seatId?: string;
  delegateToken?: string;
  subsubMax: number;
  subsubProfile?: SubSubPool;
  childSeq: number;
  cwd?: string;
  began: number;
  steps: number; // its steps and activities, as the runner said them
  recorded: number; // of those, how many are in the records (DELEGATE.records at most, and one that says there were more)
  newest?: string;
  running: Map<string, string | undefined>; // the runner's id for a step -> the entry it became
  stop: AbortController;
  stopped: boolean;
  told?: string; // what its agent is told, once it has ended
  waiting: Set<(text: string) => void>;
  late: boolean; // its call was answered before it ended: its end is given as a message
}

export class Delegations {
  #logs: Logs;
  #door: Door;
  #show: () => void;
  #owe: (to: string, text: string) => void;
  #seatPolicy?: (agent: string) => SeatPolicy | undefined;
  #runs = new Map<string, Run>(); // by handle, the newest last
  #latePath?: string;
  #gone = new Map<string, { by: string; text: string }>();
  #known = new Set<string>(); // Tier 1 agents that have had a task since the daemon started
  #halted = new Set<string>(); // agents the person stopped: no task until the person writes again

  constructor(
    logs: Logs,
    o: {
      door: Door;
      show: () => void;
      owe: (to: string, text: string) => void;
      dir?: string;
      seatPolicy?: (agent: string) => SeatPolicy | undefined;
    },
  ) {
    this.#logs = logs;
    this.#door = o.door;
    this.#show = o.show;
    this.#owe = o.owe;
    this.#latePath = o.dir ? `${o.dir}/tasks.json` : undefined;
    this.#seatPolicy = o.seatPolicy;
  }

  /**
   * At the daemon's start: the tasks the daemon before this one did not see end, ended with it (its connection to the
   * door was theirs). Whoever handed each on is told so, as a late answer is (SPEC §13), and its handle says the same.
   */
  recall(): void {
    if (!this.#latePath) return;
    let kept: unknown;
    try {
      kept = JSON.parse(Deno.readTextFileSync(this.#latePath));
    } catch {
      return; // (none, or none readable: nothing to tell)
    }
    for (const k of (Array.isArray(kept) ? kept : []).slice(-DELEGATE.kept) as { handle?: unknown; agent?: unknown; by?: unknown }[]) {
      if (typeof k?.handle !== "string" || !/^[0-9a-f]{12}$/.test(k.handle) || typeof k.agent !== "string" || !NAME.test(k.agent)) continue;
      if (typeof k.by !== "string" || !k.by || k.by.length > 130) continue;
      const text = `The task you handed ${k.agent} (handle ${k.handle}) was ended when Io was started again, before it had finished: nothing more is known of it.`;
      this.#gone.set(k.handle, { by: k.by, text });
      this.#owe(k.by, `[Io] ${text}`);
    }
    this.#keepLate();
  }

  /**
   * The tasks that have not ended yet, kept in the daemon's file when one is handed on and when one ends: a daemon that
   * dies at once (killed, or out of memory) runs nothing of its own first, and what is on disk is all the next one has.
   */
  #keepLate(): void {
    if (!this.#latePath) return;
    const late = [...this.#runs.values()].filter((r) => !r.told && r.tier === 1).map((r) => ({ handle: r.handle, agent: r.agent, by: r.by }));
    try {
      Deno.writeTextFileSync(`${this.#latePath}.new`, JSON.stringify(late), { mode: 0o600 });
      Deno.renameSync(`${this.#latePath}.new`, this.#latePath);
    } catch (e) {
      console.error(`io-box: the tasks under way could not be kept: ${(e as Error)?.message ?? e}`);
    }
  }

  /** Tier 1 agents and their active Tier 2 subsubagents, enriched with live graph/seat/parent telemetry. */
  list(): AgentInfo[] {
    const out: AgentInfo[] = [];
    for (const name of this.#known) {
      const run = [...this.#runs.values()].find((r) => r.tier === 1 && r.agent === name && !r.told);
      const latest = run ?? [...this.#runs.values()].findLast((r) => r.tier === 1 && r.agent === name);
      const children = run ? [...this.#runs.values()].filter((c) => c.tier === 2 && c.parentHandle === run.handle) : [];
      const activeChildren = children.filter((c) => !c.told);
      const subsubMax = run ? run.subsubMax : (this.#seatPolicy?.(name)?.subsub?.count ?? 0);
      out.push({
        name,
        state: run ? "working" : "idle",
        ...(run ? { note: clip(`a task for ${run.by}`, 200) } : {}),
        tier: 1,
        ...(latest?.graphId ? { graphId: latest.graphId } : {}),
        ...(latest?.seatId ? { seatId: latest.seatId } : {}),
        ...(subsubMax > 0 ? { subsubActive: activeChildren.length, subsubMax } : {}),
      });
      for (const c of activeChildren) {
        out.push({
          name: c.agent,
          state: "working",
          note: clip(c.newest || `subtask for ${name}`, 200),
          tier: 2,
          parent: name,
          ...(c.graphId ? { graphId: c.graphId } : {}),
          ...(c.seatId ? { seatId: c.seatId } : {}),
        });
      }
    }
    return out.slice(0, DELEGATE.listed);
  }

  /** Whether `name` is one of them (Tier 1 or active Tier 2 child). */
  has(name: string): boolean {
    if (this.#known.has(name)) return true;
    return [...this.#runs.values()].some((r) => r.tier === 2 && r.agent === name && !r.told);
  }

  /** Stops target run(s) and cascades cancellation to all Tier 2 children of any stopped Tier 1 run. */
  stop(target: string): void {
    const all = target === "lead" || target.startsWith("lead/");
    const stoppedParents = new Set<string>();
    for (const r of this.#runs.values()) {
      if (r.told) continue;
      if (all || r.agent === target || (r.tier === 2 && r.parentAgent === target)) {
        if (r.tier === 1) {
          this.#halted.add(r.agent);
          stoppedParents.add(r.handle);
        }
        r.stopped = true;
        r.stop.abort();
      }
    }
    if (stoppedParents.size) {
      for (const c of this.#runs.values()) {
        if (!c.told && c.parentHandle && stoppedParents.has(c.parentHandle)) {
          c.stopped = true;
          c.stop.abort();
        }
      }
    }
    if (this.#known.has(target)) this.#halted.add(target);
  }

  /** The person wrote: the agents they stopped may be handed tasks again. */
  heard(): void {
    this.#halted.clear();
  }

  /**
   * The `delegate` tool (SPEC §13). `by`: the agent whose call this is; `most`: the longest this call may wait (ms),
   * where its harness gives a call less time than the wait asked for.
   */
  async delegate(by: string, a: Record<string, unknown>, gone?: AbortSignal, most = Infinity): Promise<string> {
    if (a.wait !== undefined && !(Number.isFinite(a.wait) && (a.wait as number) >= 1)) throw new Error("wait is a number of seconds");
    const wait = Math.min(Math.min(Math.round((a.wait as number | undefined) ?? DELEGATE.wait), DELEGATE.most) * 1000, most);
    if (a.handle !== undefined) {
      const r = typeof a.handle === "string" ? this.#runs.get(a.handle) : undefined;
      const lost = typeof a.handle === "string" ? this.#gone.get(a.handle) : undefined;
      if (!r && lost && lost.by === by) return lost.text;
      if (!r || r.tier !== 1 || r.by !== by) throw new Error(`there is no task with that handle (the ${DELEGATE.kept} newest are kept)`);
      return r.told ? (r.late = false, r.told) : await this.#wait(r, wait, gone);
    }
    const agent = typeof a.agent === "string" ? a.agent : "";
    if (!NAME.test(agent) || agent === "lead" || POOL_RESERVED.test(agent)) {
      throw new Error("agent: the name of an agent you made with io-agent add (io-agent list says which there are)");
    }
    if (typeof a.task !== "string" || !a.task.trim()) throw new Error("task: what it is to do, in plain words");
    // (the door takes a task of so many characters, and no control character but line breaks and tabs)
    // deno-lint-ignore no-control-regex -- what an agent or its program sends is read on one line: control characters are what is looked for
    const task = a.task.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ");
    if (task.length > 16_000) throw new Error("task: at most 16,000 characters (put more into a file in /shared, and name it)");
    let normCwd: string | undefined;
    if (a.cwd !== undefined) {
      if (typeof a.cwd !== "string") throw new Error("cwd: the folder it works in, as an absolute path (in /shared, or its own home)");
      normCwd = normalizeAbsPath(a.cwd);
      if (!normCwd) throw new Error("cwd: the folder it works in, as an absolute path (in /shared, or its own home)");
      // (a folder that is closed to every agent beside you is refused at once, in words: the kernel would refuse it)
      if (CLOSED.test(normCwd)) {
        throw new Error(`${agent} may not enter ${normCwd}: the person's /work and your own home are closed to the agents beside you. Put what it needs into /shared, and hand it that folder`);
      }
    }
    // (an agent beside the person's own uses a model of its own, as it was logged in: Io gives it none, SPEC §13)
    if (a.model !== undefined) throw new Error(`model: Io gives a helper no model; ${agent} uses its own, as it was logged in (io-agent run ${agent} -- …)`);
    if (this.#halted.has(agent)) throw new Error(`the person stopped ${agent}: it takes no task until they write again`);
    const busy = [...this.#runs.values()].find((r) => r.tier === 1 && r.agent === agent && !r.told);
    if (busy) throw new Error(`${agent} is at work on a task already (handle ${busy.handle}): wait for it with delegate {handle}, or hand this one to another agent`);
    const policy = this.#seatPolicy?.(agent);
    const subsub = policy?.subsub && policy.subsub.count > 0 ? policy.subsub : undefined;
    const delegateToken = subsub ? b64(random(16)) : undefined;
    const run: Run = {
      handle: crypto.randomUUID().replaceAll("-", "").slice(0, 12),
      agent,
      by,
      tier: 1,
      graphId: policy?.graphId,
      seatId: policy?.seatId,
      delegateToken,
      subsubMax: subsub?.count ?? 0,
      subsubProfile: subsub,
      childSeq: 0,
      cwd: normCwd,
      began: Date.now(),
      steps: 0,
      recorded: 0,
      running: new Map(),
      stop: new AbortController(),
      stopped: false,
      waiting: new Set(),
      late: false,
    };
    this.#runs.set(run.handle, run);
    this.#pruneRuns();
    this.#known.delete(agent);
    this.#known.add(agent);
    for (const name of [...this.#known]) {
      if (this.#known.size <= DELEGATE.listed) break;
      if (![...this.#runs.values()].some((x) => x.tier === 1 && x.agent === name && !x.told)) this.#known.delete(name);
    }
    this.#show();
    const t: Task = {
      user: agent,
      run: run.handle,
      task,
      cwd: run.cwd,
      continue: a.continue === true ? true : undefined,
      tier: 1,
      ...(run.graphId ? { graphId: run.graphId } : {}),
      ...(run.seatId ? { seatId: run.seatId } : {}),
      ...(delegateToken && subsub ? {
        delegateToken, subsubMax: subsub.count, subsubModel: subsub.model, subsubHarness: subsub.harness,
      } : {}),
    };
    this.#keepLate();
    void this.#go(run, t);
    return await this.#wait(run, wait, gone);
  }

  #pruneRuns(): void {
    while (this.#runs.size > DELEGATE.kept) {
      const old = [...this.#runs.values()].find((r) => r.told);
      if (!old) break;
      this.#runs.delete(old.handle);
    }
  }

  #findParentByToken(token: string): Run | undefined {
    if (!token) return undefined;
    for (const r of this.#runs.values()) {
      if (r.tier === 1 && !r.told && !r.stopped && r.delegateToken && sameToken(r.delegateToken, token)) return r;
    }
    return undefined;
  }

  /** Authenticates a Tier 1 delegation token and returns its parent run handle without allocating resources. */
  parentHandleForToken(token: string): string | undefined {
    const parent = this.#findParentByToken(token);
    return parent && parent.subsubProfile && parent.subsubMax > 0 ? parent.handle : undefined;
  }

  /**
   * Scoped Tier 1 -> Tier 2 subsubagent broker called via /run/io-delegate/delegate.sock.
   * Authenticates caller via per-run ephemeral IO_DELEGATE_TOKEN; strictly enforces depth <= 2,
   * per-parent count N, CLOSED paths, and <=45s wait chunks (safe for ACP's 60s MCP deadline).
   */
  async subdelegate(token: string, req: Record<string, unknown>, gone?: AbortSignal): Promise<string> {
    const parent = this.#findParentByToken(token);
    if (!parent || !parent.subsubProfile || parent.subsubMax <= 0) {
      throw new Error("subsubagent delegation is not authorized for this run");
    }
    const op = typeof req.op === "string" ? req.op : "";
    const clampWait = (w: unknown) => {
      const sec = typeof w === "number" && Number.isFinite(w) ? Math.round(w) : DELEGATE.subWait;
      return Math.max(1, Math.min(sec, DELEGATE.subMost)) * 1000;
    };

    if (op === "status") {
      const h = typeof req.handle === "string" ? req.handle : undefined;
      const kids = [...this.#runs.values()].filter((c) => c.tier === 2 && c.parentHandle === parent.handle && (!h || c.handle === h));
      const active = kids.filter((c) => !c.told).length;
      if (h && !kids.length) throw new Error("no subsubagent with that handle belongs to this run");
      const lines = [`Subsubagents for ${parent.agent}: ${active}/${parent.subsubMax} active (${parent.subsubProfile.model}).`];
      for (const c of kids) {
        lines.push(`- ${c.handle} (${c.agent}): ${c.told ? (c.stopped ? "stopped" : "finished") : `working (${c.steps} steps${c.newest ? `, ${c.newest}` : ""})`}`);
      }
      return lines.join("\n");
    }

    if (op === "stop") {
      const h = typeof req.handle === "string" ? req.handle : undefined;
      const kids = [...this.#runs.values()].filter((c) => c.tier === 2 && c.parentHandle === parent.handle && !c.told && (!h || c.handle === h));
      if (h && !kids.length) return `Subsubagent ${h} is not running.`;
      for (const c of kids) {
        c.stopped = true;
        c.stop.abort();
      }
      this.#show();
      return kids.length ? `Stopped ${kids.length} subsubagent${kids.length === 1 ? "" : "s"}.` : "No running subsubagents to stop.";
    }

    if (op === "wait") {
      const h = typeof req.handle === "string" ? req.handle : "";
      const c = this.#runs.get(h);
      if (!c || c.tier !== 2 || c.parentHandle !== parent.handle) {
        throw new Error("no subsubagent with that handle belongs to this run");
      }
      if (c.told) return c.told;
      return await this.#wait(c, clampWait(req.wait), gone);
    }

    if (op === "spawn") {
      if (typeof req.task !== "string" || !req.task.trim()) throw new Error("task: non-empty subtask instructions required");
      // deno-lint-ignore no-control-regex -- single-line sanitization
      const task = req.task.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ");
      if (task.length > 16_000) throw new Error("task: at most 16,000 characters");
      let childCwd: string | undefined;
      if (req.cwd !== undefined) {
        const norm = typeof req.cwd === "string" ? normalizeAbsPath(req.cwd) : undefined;
        if (!norm) throw new Error("cwd: normalized absolute path in /shared");
        if (CLOSED.test(norm) || (norm !== "/shared" && !norm.startsWith("/shared/"))) {
          throw new Error(`subsubagent may not enter ${norm}: use a folder in /shared`);
        }
        childCwd = norm;
      }
      const activeKids = [...this.#runs.values()].filter((c) => c.tier === 2 && c.parentHandle === parent.handle && !c.told);
      if (activeKids.length >= parent.subsubMax) {
        throw new Error(`all ${parent.subsubMax} dedicated subsubagent slots for ${parent.agent} are busy: wait for or stop one first`);
      }
      if (parent.childSeq >= DELEGATE.subTotal) {
        throw new Error(`at most ${DELEGATE.subTotal} subsubagents may be spawned in one ${parent.agent} run`);
      }
      const idx = ++parent.childSeq;
      const childName = `${parent.agent}/sub-${idx}`;
      // Inherit parent.cwd only when normalized and strictly within /shared; never enter a Tier 1 parent's private home.
      const parentNorm = parent.cwd ? normalizeAbsPath(parent.cwd) : undefined;
      const defaultCwd = parentNorm && (parentNorm === "/shared" || parentNorm.startsWith("/shared/")) ? parentNorm : undefined;
      const child: Run = {
        handle: crypto.randomUUID().replaceAll("-", "").slice(0, 12),
        agent: childName,
        by: parent.agent,
        tier: 2,
        parentHandle: parent.handle,
        parentAgent: parent.agent,
        graphId: parent.graphId,
        seatId: parent.seatId,
        subsubMax: 0,
        childSeq: 0,
        cwd: childCwd ?? defaultCwd,
        began: Date.now(),
        steps: 0,
        recorded: 0,
        running: new Map(),
        stop: new AbortController(),
        stopped: false,
        waiting: new Set(),
        late: false,
      };
      this.#runs.set(child.handle, child);
      this.#pruneRuns();
      this.#show();
      const t: Task = {
        user: "pool",
        run: child.handle,
        task,
        cwd: child.cwd,
        tier: 2,
        ...(child.graphId ? { graphId: child.graphId } : {}),
        ...(child.seatId ? { seatId: child.seatId } : {}),
        parentAgent: parent.agent,
        providerId: parent.subsubProfile.providerId,
        model: parent.subsubProfile.model,
        subsubHarness: parent.subsubProfile.harness,
      };
      void this.#go(child, t);
      return await this.#wait(child, clampWait(req.wait), gone);
    }

    throw new Error("unknown subsubagent op (expected spawn, wait, status, or stop)");
  }

  /** Waits for a run's end, at most `ms`: then it is told where it stands, and its end comes later as a message. */
  #wait(r: Run, ms: number, gone?: AbortSignal): Promise<string> {
    return new Promise((resolve) => {
      const done = (text: string) => {
        clearTimeout(timer);
        gone?.removeEventListener("abort", left);
        r.waiting.delete(done);
        resolve(text);
      };
      const left = () => (r.late = true, done(""));
      const timer = setTimeout(() => (r.late = true, done(this.#standing(r))), ms);
      r.waiting.add(done);
      gone?.addEventListener("abort", left);
      if (gone?.aborted) left();
    });
  }

  #standing(r: Run): string {
    const newest = r.newest ? ` Its newest step: ${r.newest}.` : "";
    if (r.tier === 2) {
      return `${r.agent} is still at work (${minutes(Date.now() - r.began)}, ${r.steps} step${r.steps === 1 ? "" : "s"} so far).${newest} ` +
        `Its handle is ${r.handle}: call subagent_wait({handle: "${r.handle}"}) to keep waiting.`;
    }
    return `${r.agent} is still at work (${minutes(Date.now() - r.began)}, ${r.steps} step${r.steps === 1 ? "" : "s"} so far).${newest} ` +
      `Its handle is ${r.handle}: delegate {handle: "${r.handle}"} waits for it again, and you are told in a message when it has ended.`;
  }

  /** One run, from the door's first line to its end. */
  async #go(r: Run, t: Task): Promise<void> {
    const by = { kind: "agent" as const, name: r.agent };
    let end: End | undefined, exit: number | undefined, said: string | undefined, away: string | undefined, refused: string | undefined, timeout: true | undefined, slot: string | undefined;
    const line = (text: string) => this.#line(r, text, (e) => end = e).catch(() => {});
    try {
      ({ exit, said, timeout, slot } = await this.#door(t, line, r.stop.signal));
    } catch (e) {
      if (e instanceof DoorAway) away = "this computer's door could not be reached, or went away: nothing more is known of the task";
      else refused = words((e as Error)?.message ?? e, 300) || "the door would not run it";
    }
    // Revoke the parent's delegation token BEFORE cancelling Tier 2 children so no orphan can race-spawn.
    if (r.tier === 1) {
      r.delegateToken = undefined;
      for (const c of this.#runs.values()) {
        if (!c.told && c.tier === 2 && c.parentHandle === r.handle) {
          c.stopped = true;
          c.stop.abort();
        }
      }
    }
    for (const of of r.running.values()) {
      if (of) await this.#logs.write(by, { type: "ended", of, how: (r.stopped ? "stopped" : "lost") as Ended }).catch(() => {});
    }
    r.running.clear();
    r.told = this.#result(r, end, { exit, said, away, refused, timeout, slot });
    this.#show();
    this.#keepLate();
    if (r.waiting.size) {
      for (const done of [...r.waiting]) done(r.told);
      r.late = false;
    } else if (r.late && !r.stopped && r.tier === 1) {
      r.late = false;
      this.#owe(r.by, `[Io] The task you handed ${r.agent} (handle ${r.handle}) has ended.\n${r.told}`);
    }
  }

  /**
   * One line of the runner's: a step begins or ends, a step of which no end is said (an activity), or the run's end
   * is said. Anything else is passed over. A run puts so many steps into the records, and no more: one more is said
   * once, and the rest are in its transcript.
   */
  async #line(r: Run, text: string, ended: (e: End) => void): Promise<void> {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    const by = { kind: "agent" as const, name: r.agent };
    const begun = typeof m.step === "string" && typeof m.text === "string", said = typeof m.activity === "string";
    if (begun || said) {
      const body = { text: words(begun ? m.text : m.activity, 200) || "…", path: pathOf(m.path) };
      r.steps++;
      r.newest = body.text;
      if (r.recorded > DELEGATE.records) return;
      if (++r.recorded > DELEGATE.records) {
        return void await this.#logs.write(by, { type: "activity", text: `has taken more steps than the records keep for one task: the rest are in its transcript` }).catch(() => {});
      }
      // a step whose end will be said is followed while there is room; any other is a step of which no end is said
      const id = begun ? (m.step as string).slice(0, 200) : undefined;
      if (id === undefined || r.running.has(id) || r.running.size >= DELEGATE.steps) return void await this.#logs.write(by, { type: "activity", ...body }).catch(() => {});
      r.running.set(id, await this.#logs.write(by, { type: "step", ...body }).then((e) => e.hash, () => undefined));
    } else if (typeof m.ended === "string") {
      const id = m.ended.slice(0, 200), of = r.running.get(id), how = m.how === "failed" ? "failed" : "done";
      r.running.delete(id);
      if (of) await this.#logs.write(by, { type: "ended", of, how, note: words(m.note, 200) || undefined }).catch(() => {});
    } else if (m.end && typeof m.end === "object") ended(m.end as End);
  }

  /** What the person's own agent is told of a run that has ended: short, plain, and bounded. */
  #result(r: Run, end: End | undefined, o: { exit?: number; said?: string; away?: string; refused?: string; timeout?: true; slot?: string }): string {
    const took = `after ${minutes(Date.now() - r.began)}, ${r.steps} step${r.steps === 1 ? "" : "s"}`;
    const timeUp = !r.stopped && !o.away && o.timeout === true;
    const how = r.stopped ? " was stopped" : o.away ? " is not known to have ended" : timeUp ? "'s time was up" : end?.how === "done" && o.exit === 0 ? " is done" : " failed";
    const lines = [`${r.agent}${how} (${took}).`];
    if (!r.stopped) {
      const why = o.away ?? o.refused ?? (timeUp ? "it ran for two hours, the most a task may, and was ended." : "");
      const failed = end?.how === "done" && o.exit === 0 ? "" : words(end?.why, 500) || (o.exit !== undefined ? `its runner ended with exit ${o.exit}${o.said ? `: ${words(o.said, 300)}` : ""}` : "");
      if (why || failed) lines.push(`Why: ${why || failed}`);
    }
    const answer = typeof end?.answer === "string"
      // deno-lint-ignore no-control-regex -- strip ANSI CSI escape sequences and control/bidi characters from untrusted child output
      ? end.answer.replace(/\r\n?/g, "\n").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(CONTROL_G, "").toWellFormed()
      : "";
    const length = Number.isSafeInteger(end?.length) ? Math.max(end!.length!, answer.length) : answer.length;
    if (answer.trim()) {
      const shown = answer.length > DELEGATE.answer ? answer.slice(0, DELEGATE.answer).toWellFormed() : answer;
      lines.push(`Its answer:\n${shown.trim()}`);
      if (length > shown.length) lines.push(`[its answer was ${length.toLocaleString("en")} characters; the first ${shown.length.toLocaleString("en")} are above, and all of it is in the transcript]`);
      lines.push(`[end of ${r.agent}'s answer]`);
    } else if (!r.stopped) lines.push("It gave no answer.");
    if (!r.stopped && end?.anew === true) lines.push("It could not go on with its last conversation: this task began a new one.");
    const where = r.cwd ? ` in ${r.cwd}` : "";
    const files = Array.isArray(end?.files) ? end!.files!.slice(0, DELEGATE.files).flatMap((f) => typeof f?.path === "string" && /^(added|changed|removed)$/.test(f.change) ? [`${words(f.path, 256)} (${f.change})`] : []) : [];
    const more = Number.isSafeInteger(end?.more) && end!.more! > 0 ? `, and ${end!.more} more` : "";
    if (end?.unknown) lines.push(`Files it changed${where}: not known (the folder is too large to look at whole).`);
    else if (files.length) lines.push(`Files it changed${where}: ${files.join(", ")}${more}.`);
    else if (more) lines.push(`It changed ${end!.more} files${where}, whose names are too long to tell here.`);
    else if (end) lines.push(`It changed no file${where}.`);
    const transcriptOwner = r.tier === 2 ? o.slot : r.agent;
    if (!o.refused && transcriptOwner) lines.push(`Its transcript: /var/lib/io-agents/${transcriptOwner}/runs/${r.handle}.jsonl (all it printed; you can read it, no other agent can).`);
    // (where its program said a session to go on with: the protocol it speaks keeps one, SPEC §13)
    if (r.tier !== 2 && !r.stopped && typeof end?.session === "string" && end.session) lines.push(`To go on with it: delegate {agent: "${r.agent}", continue: true, task: …}.`);
    return lines.join("\n");
  }
}

/** One absolute path, as a step's `path` takes it, or nothing. */
function pathOf(p: unknown): string | undefined {
  return typeof p === "string" && /^\/[^\n\t]{0,1023}$/.test(p) && !CONTROL.test(p) && !UNSEEN.test(p) ? p : undefined;
}

function minutes(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}
