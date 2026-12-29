// deno-lint-ignore-file no-explicit-any -- parses JSON from another program, shapes as documented
// The DeepSeek Harness, driven through its own API (dsh 0.4.0-rc.1: `dsh web` inside the sandbox). This file is
// the whole of Io's dsh support. dsh is in the sandbox: its streams are read one item at a time (the next only when
// the last was dealt with), every call has its time and goes nowhere but to dsh, and closing ends all of it.
// Written from dsh's documentation and source (see DESIGN.md), and checked against a stand-in that speaks its API.
//
//   POST /api/<ns>/<method> {type:"client-request", rpcId, method, payload:{args}}  (unary)
//   WebSocket /api/remote.mux: {type:"open"|"item"|"end"|"cancel", streamId, ...}  (streams)
//   GET /connect?token=…&interactions=none  ->  an owner cookie, bound to one mux socket
//
// What dsh reports of a session, as its events (dsh-session's types, and a session's own log as dsh keeps it):
//   tool/call {callId, name, arguments}   tool/result {message: {toolCallId, isError?}, error?: {code}}
//   job/registered {jobId, toolCall?: {rootCallId}}   job/settled {jobId, status, detail?: "exit code: 1"}
//     (every command of its bash tool runs as a job; one that goes on in the background outlives its call)
//   assistant/message {message, interrupted?}   user/message {source: {kind}}   turn/end {reason: {kind, error?}}
import { CONTROL } from "../core/bytes.ts";
import type { Ended } from "../core/log.ts";
import type { AgentInfo } from "../core/wire.ts";
import { type Ending, type Harness, type HarnessEvents, isLengthRefusal, type Kept, lengthRefusal, remindersLine, Said, unreadLine } from "./harness.ts";
import { Attachment, type Socket } from "./sandbox.ts";

type Mux = Pick<Socket, "next" | "send">;
type Connection = Pick<Attachment, "token" | "call" | "end"> & {
  socket(...args: Parameters<Attachment["socket"]>): Promise<Mux>;
};

class RpcError extends Error {
  constructor(method: string, readonly code: unknown, message: unknown) {
    super(`dsh ${method}: ${code ?? "failed"} ${message ?? ""}`);
  }
}

interface Child {
  id: string;
  mode: string;
  stream?: string; // the stream its output is followed on
}

/** How something ended, and a few words more. */
interface End {
  how: Ended;
  note?: string;
}

/** A tool call that is followed to its end: whose it is, what its result said, and the jobs it started that still run. */
interface Call {
  name: string;
  done?: End; // what its result said, once that has come (or how its turn ended, when that came first: `byTurn`)
  byTurn?: true;
  jobs: Set<string>; // the jobs it started that have not ended: a command that goes on in the background
  job?: End; // how the last of its jobs that ended, ended (a command's exit code)
}

const MAX_ITEM = 4 << 20; // no item of a stream is larger than this
const WORKERS = 63; // at most so many workers are followed (with the lead, the 64 names a list holds): what dsh reports is not ours to keep
const CALLS = 256; // tool calls and jobs that are followed to their end at a time
const JOBS = 64; // background jobs of one session that are named when it is stopped
const QUEUE = 64; // messages waiting in the lead's queue that a stop takes out
const REMINDERS = 100; // reminders a stop deletes

export class DshHarness implements Harness {
  readonly name = "dsh";
  #at: Connection;
  #cwd?: string;
  #visits: boolean;
  #cookie = "";
  #sock?: Mux;
  #ev?: HarnessEvents;
  #lead = "";
  #children = new Map<string, Child>(); // by the name dsh's workers have here ("lead/tests")
  #conversations = new Map<string, Promise<string>>(); // other conversations (visits) -> their own dsh session
  #streams = new Map<string, { item: (item: any) => unknown; follower?: string }>();
  #working = new Set<string>(); // who has a prompt under way
  #n = 0;
  #reading = false; // the workers are being read
  #again = false; // ...and changed meanwhile
  #listed = ""; // the list of agents as it was last said
  #kept?: Kept; // where the lead's session is remembered from one attachment to the next
  #calls = new Map<string, Call>(); // the tool calls that are followed to their end, by dsh's id for each
  #jobs = new Map<string, string>(); // the jobs that run, each with the call that started it
  #running = new Map<string, { session: string; listed: string[] }>(); // by participant: its session, and the labels of the jobs its list shows as running
  #told = false; // the lead's session has taken a message
  #answered = new Set<string>(); // the agents whose sessions have answered something: one that has not cannot be too long
  #leadStreams: string[] = []; // what follows the lead's session (its events, its jobs, its workers): let go at a /clear
  #clearing?: Promise<void>; // a /clear under way: what comes for the lead meanwhile is for the session it makes
  #sessionEpoch = ""; // chat epoch active when `#lead` was attached/created (guards late writes after history.reset)
  #emitChain: Promise<unknown> = Promise.resolve(); // serializes lead say/failed vs command [ended, say] pairs so replies never interleave
  /** After `start`: whether the lead has the session it had before (see `Harness`). */
  knows?: "all" | "nothing";

  /**
   * `url` is what `dsh web` prints at startup: http://<sandbox ip>:<port>/?token=…; `visits`: the account our agent
   * visits from; `kept`: where the session of this box's own conversation is remembered.
   */
  constructor(url: string | Connection, opts: { cwd?: string; visits?: boolean; kept?: Kept } = {}) {
    this.#visits = !!opts.visits;
    this.#at = typeof url === "string" ? new Attachment(this.#visits ? "visit-harness" : "harness", url) : url;
    this.#cwd = opts.cwd;
    this.#kept = opts.kept;
  }

  async start(events: HarnessEvents, o: { stopped?: boolean } = {}): Promise<void> {
    this.#ev = events;
    // The recipe disables dsh's user-questions service, including native plan reviews.
    // Only Io's ask cards can wait for the person. A mode change requires /plan off.
    const r = await this.#at.call(`/connect?token=${encodeURIComponent(this.#at.token)}&interactions=none`);
    this.#cookie = (r.headers.get("set-cookie") ?? "").split(";")[0].slice(0, 4096);
    if (r.status !== 302 || !this.#cookie) throw new Error(`dsh refused the token (${r.status})`);
    const sock = this.#sock = await this.#at.socket("/api/remote.mux", { headers: { cookie: this.#cookie } });
    void this.#read(sock);
    if (this.#visits) return; // the visits account: a session per visit, made as each begins
    // The session the lead had before, if dsh still has it: dsh keeps its sessions, and prompts one on where it
    // was. Only a confirmed missing session permits replacing it. Leave the saved id alone on transport,
    // authorization, persistence or gateway errors so the next attachment can recover the same conversation.
    // (A session counts as one that knows only once it has taken a message: one that was made and never given
    // anything, by a daemon that stopped first, is told the conversation like a new one.)
    const epoch = this.#kept?.currentEpoch?.() ?? "";
    let still = this.#kept?.read();
    if (still) {
      try {
        await this.#call("session/state", { request: { sessionId: still.session } });
      } catch (error) {
        if (!(error instanceof RpcError && error.code === "session/not-found")) {
          this.#at.end();
          throw error;
        }
        still = undefined;
      }
    }
    const sessionId = still?.session ?? String((await this.#call("session/create", { request: this.#cwd ? { cwd: this.#cwd } : {} })).sessionId);
    if ((this.#kept?.currentEpoch?.() ?? "") !== epoch) {
      this.#at.end();
      throw new Error("chat history was reset while attaching");
    }
    this.#sessionEpoch = epoch;
    if (still === undefined) this.#kept?.write(sessionId, false, false, this.#sessionEpoch);
    this.#told = still?.told === true;
    // (a session it had before, which had answered something then: not one that only took a message, and was refused)
    if (still?.answered) this.#answered.add("lead");
    this.knows = this.#told ? "all" : "nothing";
    this.#lead = sessionId;
    // After a stop, what dsh kept of the stopped work on its disk is let go once more before the session is followed
    // and given anything (SPEC §13): a turn it began by itself as it started (a reminder whose time came while it was
    // down), what waits in its queue, and a reminder made in the moment before its programs were ended.
    if (o.stopped) {
      let unread = 0;
      if (still) {
        await this.#call("session/cancel", { request: { sessionId } }).catch(() => {/* nothing was under way */});
        unread = await this.#dropQueue().catch(() => 0);
      }
      const reminders = await this.#dropReminders().catch(() => []);
      // (what the stop's own letting go missed, its harness being slow to answer or a message coming in the moment
      // after it, is said as the stop says it, SPEC §13)
      if (unread) await this.#ev?.failed("lead", unreadLine(unread));
      if (reminders.length) await this.#ev?.failed("lead", remindersLine(reminders));
    }
    this.#followLead(sessionId);
    await this.#readWorkers();
  }

  /** The lead's session, followed: what it says and does, its jobs, and its workers. */
  #followLead(sessionId: string): void {
    const events = this.#follow("lead", { kind: "session", sessionId });
    // workers appear in the lead's projections; dsh has no "list workers" call for programs outside it
    const workers = this.#open("session/observeProjections", { request: { sessionId } }, () => this.#workers());
    this.#leadStreams = [events, `${events}j`, workers];
  }

  /** What dsh streams, one item at a time: the next is not taken before what the last one stores is stored. */
  async #read(sock: Mux): Promise<void> {
    try {
      for (let text = await sock.next(MAX_ITEM); text !== null; text = await sock.next(MAX_ITEM)) {
        try { // dsh lives in the sandbox: what it sends is untrusted, and a bad frame must not take the box down
          const f = JSON.parse(text);
          const stream = this.#streams.get(f?.streamId);
          if (!stream) continue; // includes late frames after /clear
          if (f.type === "item") await stream.item(f.value);
          else if (f.type === "end" || f.type === "error") {
            this.#streams.delete(f.streamId);
            // A root session cannot take another prompt without its output stream. Reattach.
            const name = stream.follower;
            if (name === "lead" || name?.startsWith("visit:")) break;
            if (name) {
              const child = this.#children.get(name);
              if (child) child.stream = undefined; // follow again at the next catalog update
              this.#cancel(`${f.streamId}j`);
              this.#running.delete(name);
              this.#busy(name, false);
              await this.#retire(name, "lost");
            }
            if (f.type === "error") await this.#ev?.failed("lead", "Io lost part of what the agent's software reports: some of what the agent does may not show here.", String(f.error?.message ?? ""));
          }
        } catch { /* not a frame of the protocol: the next one may be */ }
      }
    } catch { /* a frame larger than any: the connection is over */ }
    this.#at.end();
    this.#ev?.gone("the connection to dsh closed");
  }

  consumesReplay(to: string, text: string): boolean {
    if (to !== "lead") return true;
    const cmd = commandOf(text);
    return cmd === undefined || cmd === "clear";
  }

  async send(to: string, text: string, before?: string): Promise<void | "unused"> {
    // The person's commands to the lead (their message, as the records keep it): /clear starts a new session of
    // dsh's; /compact and /goal are dsh's own commands, run as dsh's composer runs them, never sent to the model.
    const command = to === "lead" ? commandOf(text) : undefined;
    if (command === "clear") {
      // (marked at once, before anything is awaited: what is given to the lead after it waits for its new session;
      // one /clear after another, in their order)
      const fresh = (this.#clearing ?? Promise.resolve()).then(() => this.#fresh());
      const mine: Promise<void> = this.#clearing = fresh.catch(() => {}).finally(() => {
        if (this.#clearing === mine) this.#clearing = undefined;
      });
      return await fresh;
    }
    // (what comes for the lead while a /clear makes its new session waits for that session: it is said after the clear)
    if (to === "lead") await this.#clearing;
    if (command) {
      await this.#command(command, text.trim());
      return "unused";
    }
    // (`before`: the conversation so far, for a session that has not seen it: ahead of the message, in the same prompt)
    const content = [{ type: "text", text: before === undefined ? text : `${before}\n\n${text}` }];
    const requestId = crypto.randomUUID();
    if (to === "lead") {
      const sid = this.#lead, ep = this.#sessionEpoch;
      await this.#call("session/prompt", { request: { requestId, sessionId: sid, mode: "queue", content } });
      if (this.#lead === sid && this.#sessionEpoch === ep && !this.#told) {
        this.#told = true;
        this.#kept?.write(sid, true, this.#answered.has("lead"), ep);
      }
    } else if (to.startsWith("visit:")) {
      // a conversation in another box gets a session of its own, so the two never mix
      if (!this.#conversations.has(to)) {
        const made = this.#call("session/create", { request: this.#cwd ? { cwd: this.#cwd } : {} }).then(({ sessionId }) => {
          this.#follow(to, { kind: "session", sessionId });
          return String(sessionId);
        });
        made.catch(() => this.#conversations.delete(to)); // (one that could not be made is made again at the next message)
        this.#conversations.set(to, made);
      }
      const sessionId = await this.#conversations.get(to)!;
      await this.#call("session/prompt", { request: { requestId, sessionId, mode: "queue", content } });
    } else {
      const child = this.#children.get(to);
      if (!child) throw new Error(`no worker named ${to}`);
      this.#followChild(to, child);
      // straight to the engineer, at its next step; the lead keeps working
      await this.#call("subagents/prompt", {
        request: { requestId, childSessionId: child.id, delivery: "steer", content },
      });
    }
    this.#busy(to, true);
  }

  resetHistory(): Promise<void> {
    if (this.#visits || !this.#sock) return Promise.resolve();
    const fresh = (this.#clearing ?? Promise.resolve()).then(() => this.#fresh(true));
    const mine: Promise<void> = this.#clearing = fresh.catch(() => {}).finally(() => {
      if (this.#clearing === mine) this.#clearing = undefined;
    });
    return fresh.catch(() => {});
  }

  /**
   * /clear: the lead starts fresh, in a new session of dsh's (`session/create`), which is the one given back from now
   * on, also after a restart (it counts as told: Io does not tell it what was said before). dsh would go on with the
   * session before by itself (a turn under way, its queue, a goal's rounds): its goal is cleared, its turn cancelled,
   * its queue emptied, and it is no longer followed; its steps that were running are said to be stopped. What came of
   * it is a step of the lead's, which the conversation shows as the line under which Cora started fresh.
   */
  async #fresh(silent = false): Promise<void> {
    const step = silent ? undefined : crypto.randomUUID();
    if (step) await this.#ev?.activity("lead", "Started fresh", undefined, step);
    const epoch = this.#kept?.currentEpoch?.() ?? "";
    let made: string;
    try {
      made = String((await this.#call("session/create", { request: this.#cwd ? { cwd: this.#cwd } : {} })).sessionId);
    } catch (e) {
      if (step) await this.#ev?.ended("lead", step, "failed", "a new session could not be made");
      // On silent history.reset, never leave the pre-reset lead session live: drop the attachment to reattach fresh.
      if (silent) this.#at.end();
      throw new Said(String((e as Error).message));
    }
    await this.#call("commands/execute", { agentId: this.#lead, line: "/goal clear", submittedAttachments: [] }).catch(() => {/* it had none */});
    await this.#call("session/cancel", { request: { sessionId: this.#lead } }).catch(() => {/* nothing was under way */});
    await this.#dropQueue().catch(() => 0);
    for (const s of this.#leadStreams) this.#cancel(s);
    await this.#retire("lead", "stopped");
    this.#lead = made;
    this.#sessionEpoch = epoch;
    this.#told = !silent;
    this.knows = silent ? "nothing" : "all";
    this.#answered.delete("lead");
    this.#kept?.write(made, !silent, false, epoch);
    this.#busy("lead", false);
    this.#followLead(made);
    await this.#readWorkers().catch(() => {/* read again at its next change */});
    if (step) await this.#ev?.ended("lead", step, "done");
  }

  /**
   * One of dsh's own commands, for the lead (`commands/execute`, as dsh's own composer runs it: a "/" line given as a
   * prompt is only words to the model). dsh answers with what came of it, or with nothing for a command it does not
   * know. What came of it is a step of the lead's: done, or failed with the first line of dsh's words (/compact while
   * the agent works is refused so). A goal, once set, starts the lead's turns by itself until it is reached.
   */
  async #command(name: "compact" | "goal" | "plan", line: string): Promise<void> {
    const step = crypto.randomUUID(), session = this.#lead, epoch = this.#sessionEpoch;
    const arg = line.slice(name.length + 1).trim();
    const goal = name === "goal" ? goalAction(arg) : undefined;
    const label = name === "compact" ? "Requested conversation compaction"
      : goal ? goalLabel(goal)
      : arg.toLowerCase() === "off" ? "Left plan mode" : "Entered plan mode";
    await this.#ev?.activity("lead", label, undefined, step);
    let r: any;
    try {
      r = await this.#call("commands/execute", { agentId: session, line, submittedAttachments: [] }, name === "compact" ? 300_000 : undefined);
    } catch (e) {
      await this.#ev?.ended("lead", step, "failed", "it did not run");
      throw new Said(String((e as Error).message));
    }
    const result = r?.result;
    const text = typeof result?.text === "string" ? result.text.trim() : "";
    const note = firstLine(text);
    if (result?.kind !== "success") {
      return await this.#ev?.ended("lead", step, "failed", result ? note || "it did not run" : "not known here");
    }
    const isStatusReply = goal === "show" || goal === "pause" || goal === "clear";
    await this.#emit(async () => {
      const hasReply = isStatusReply && !!text && session === this.#lead;
      const endNote = name === "goal" ? (isStatusReply && !hasReply ? "Done" : undefined) : note || undefined;
      await this.#ev?.ended("lead", step, "done", endNote);
      if (session !== this.#lead) return; // /clear overtook this command
      // Status is a multi-line reply. Emit immediately after `ended` inside `#emit` so no active model turn can interleave.
      if (hasReply) await this.#ev?.say("lead", goal === "show" ? text : note);
    });
    if (session !== this.#lead || isStatusReply) return;
    if ((goal || (name === "plan" && arg && arg.toLowerCase() !== "off")) && !this.#told && this.#sessionEpoch === epoch) {
      this.#told = true;
      this.#kept?.write(session, true, this.#answered.has("lead"), epoch);
    }
  }

  /**
   * The person stopped the agent (SPEC §13): every program of dsh is about to be ended, by the door. What dsh keeps of
   * the work on its disk would begin it again by itself, so it is let go first: the messages that wait in the lead's
   * queue (dsh keeps its queue in the session, and would begin the next when it starts), and its reminders (dsh keeps
   * them, and delivers one whose time came while it was down when it starts). What was under way is named.
   */
  async stop(_target?: string): Promise<Ending> {
    const workers = [...this.#children.keys()].filter((name) => this.#working.has(name)).map((name) => name.slice("lead/".length));
    const jobs = [...this.#running.values()].flatMap((r) => r.listed).slice(0, JOBS);
    const unread = await this.#dropQueue().catch(() => 0);
    const reminders = await this.#dropReminders().catch(() => []);
    return { workers, jobs, reminders, unread };
  }

  /** Every message that waits in the lead's queue is taken out. How many of them were given by Io (the person's, or Io's own). */
  async #dropQueue(): Promise<number> {
    const state = await this.#call("session/state", { request: { sessionId: this.#lead } }).catch(() => undefined);
    const waiting = (Array.isArray(state?.queue) ? state.queue : []).filter((q: any) => typeof q?.id === "string").slice(0, QUEUE);
    let n = 0;
    for (const q of waiting) {
      await this.#call("session/updateQueue", { request: { sessionId: this.#lead, itemId: q.id, action: { kind: "remove" } } })
        .then(() => typeof q.rpcId === "string" && n++, () => {});
    }
    return n;
  }

  /** dsh's reminders, every one that has not ended, are deleted: their titles. */
  async #dropReminders(): Promise<string[]> {
    const list = await this.#call("schedule/list", { request: { limit: REMINDERS } }).catch(() => undefined);
    const titles: string[] = [];
    for (const t of (Array.isArray(list?.items) ? list.items : []).slice(0, REMINDERS)) {
      if (typeof t?.id !== "string" || t.status === "ended") continue;
      // A successful RPC can also report that the task disappeared between list and edit.
      const result = await this.#call("schedule/edit", { request: { id: t.id, action: "delete" } }).catch(() => undefined);
      if (result?.deleted === true) titles.push(String(t.title ?? "").slice(0, 120));
    }
    return titles;
  }

  close(): Promise<void> {
    this.#at.end();
    return Promise.resolve();
  }

  /** The lead's workers have changed. They are read one reading at a time; a change during one means one more after it. */
  #workers(): void {
    if (this.#reading) return void (this.#again = true);
    this.#reading = true;
    (async () => {
      do {
        this.#again = false;
        await this.#readWorkers();
      } while (this.#again);
    })().catch(() => {/* dsh did not say: the list stays as it was, and is read at the next change */}).finally(() => this.#reading = false);
  }

  /** Who the lead's workers are now. One that left is forgotten, and its stream ended. */
  async #readWorkers(): Promise<void> {
    const sessionId = this.#lead;
    const p = await this.#call("session/projections", { request: { sessionId } });
    if (sessionId !== this.#lead) return;
    const catalog = (Array.isArray(p?.values?.subagentCatalog) ? p.values.subagentCatalog : []) as { id: string; name?: string; label?: string; mode: string }[];
    const now = new Map<string, Child>();
    // The catalog grows oldest first. Pick the newest child of each name before opening any streams.
    for (const c of catalog.slice(-WORKERS)) {
      const name = `lead/${String(c?.name ?? c?.label ?? c?.id).slice(0, 200)}`, id = String(c?.id), mode = String(c?.mode), was = this.#children.get(name);
      now.set(name, was?.id === id && was.mode === mode ? was : { id, mode });
    }
    for (const [name, c] of this.#children) {
      if (now.get(name) === c) continue;
      this.#working.delete(name);
      this.#answered.delete(name);
      this.#running.delete(name);
      if (c.stream) {
        this.#cancel(c.stream);
        this.#cancel(`${c.stream}j`);
        await this.#retire(name, "lost");
      }
    }
    // Retire the old job list first, since its replacement is tracked under the same name.
    if (sessionId !== this.#lead) return;
    for (const [name, c] of now) this.#followChild(name, c);
    this.#children = now;
    this.#list();
  }

  #followChild(name: string, child: Child): void {
    if (child.stream || child.mode === "external") return;
    child.stream = this.#follow(name, { kind: "subagent", parentSessionId: this.#lead, childSessionId: child.id, mode: child.mode });
  }

  /** Who is there, and who has a prompt under way. */
  #list(): void {
    const state = (name: string) => this.#working.has(name) ? "working" as const : "idle" as const;
    const list: AgentInfo[] = [{ name: "lead", state: state("lead") }];
    for (const [name, c] of this.#children) list.push({ name, state: state(name), note: c.mode === "continuable" ? undefined : "cannot take messages" });
    const said = JSON.stringify(list); // (said when it changed, not every time dsh mentions it)
    if (said !== this.#listed) this.#ev?.agents(list);
    this.#listed = said;
  }

  /**
   * That agent's session has answered something (words, or a step): from now on its conversation is what a refusal for
   * length is about (SPEC §13). Kept with the lead's session, for after a restart.
   */
  #answers(name: string): void {
    if (this.#answered.has(name)) return;
    this.#answered.add(name);
    if (name === "lead" && this.#lead) this.#kept?.write(this.#lead, this.#told, true, this.#sessionEpoch);
  }

  #busy(name: string, working: boolean): void {
    if (name.startsWith("visit:") || this.#working.has(name) === working) return;
    working ? this.#working.add(name) : this.#working.delete(name);
    this.#list();
  }

  /**
   * One participant's output: live text, what it does and how each step ended, its finished messages. Returns the
   * stream it comes on. Beside it the list of that session's background jobs is followed (what a stop names).
   */
  #follow(name: string, address: Record<string, unknown>): string {
    let last = -1; // the newest event already seen: events come in order, so one number is enough
    let attempt: string | undefined, writing = false, retired = false;
    const reset = () => {
      if (writing) this.#ev?.reset?.(name);
      writing = false;
    };
    let selection: { id: string; command: string } | undefined, goalTool: string | undefined;
    const session = String(address.childSessionId ?? address.sessionId);
    const stream = this.#open("session/follow", { request: { address, assistantStream: true } }, async (item) => {
      if (item?.type === "snapshot") {
        // (only a number that is one moves the mark: a record without it does not silence everything after)
        for (const r of Array.isArray(item.records) ? item.records : []) if (Number.isSafeInteger(r?.event?.seq) && r.event.seq > last) last = r.event.seq;
        return;
      }
      if (item?.type === "assistant-stream") {
        const frame = item.frame, chunk = frame?.chunk, ct = chunk?.type;
        // dsh retries a failed attempt within the same step. Keep its partial text for a terminal
        // failure, but discard it as soon as a replacement starts, before its first delta.
        if (frame?.type === "start" || frame?.reset === true || ct === "start" || ct === "message-start" || ct === "response-start") {
          attempt = typeof frame.attemptId === "string" && frame.attemptId.length <= 200 ? frame.attemptId : undefined;
          retired = false;
          reset();
        }
        if (attempt !== undefined && frame?.attemptId !== undefined && frame.attemptId !== attempt) return;
        if (frame?.type === "end") retired = true;
        if (ct === "text-delta") {
          if (retired) return;
          writing = true;
          this.#busy(name, true);
          this.#answers(name);
          return this.#ev?.delta(name, String(chunk.text ?? ""));
        }
      }
      const e = item?.event, seq = e?.seq, d = e?.data;
      if (item?.type !== "event" || !Number.isSafeInteger(seq) || seq <= last) return;
      last = seq;
      if (e.type === "turn/start") this.#busy(name, true);
      else if (e.type === "command/run" && (d?.name === "plan" || d?.name === "goal")) {
        selection = { id: String(d.commandId).slice(0, 200), command: d.name };
      } else if (e.type === "command/done" && selection?.id === d?.commandId) {
        selection = undefined;
      } else if (e.type === "plan/mode" && typeof d?.active === "boolean") {
        // Changes inside a command or tool already have a step. Queued transitions can commit later.
        if (selection?.command !== "plan") await this.#ev?.activity(name, d.active ? "Entered plan mode" : "Left plan mode");
      } else if (e.type === "goal/change" && typeof d?.operation === "string") {
        if (selection?.command !== "goal" && !goalTool) await this.#ev?.activity(name, goalLabel(d.operation));
      } else if (e.type === "compaction/start" || e.type === "compaction/end") {
        // A standalone /compact has its own commands/execute step and a human-readable result.
        if (d?.sourceCommandId != null || d?.turn === null || typeof d?.compactionId !== "string") return;
        const id = `${stream}/compact/${d.compactionId.slice(0, 160)}`;
        if (e.type === "compaction/start") {
          await this.#progress(name, id, "Summarizing earlier messages");
        } else {
          const call = this.#calls.get(id);
          if (!call) return;
          call.done = typeof d.error === "string" ? { how: "failed", note: firstLine(d.error) } : { how: "done" };
          await this.#end(id, call);
        }
      } else if ((e.type === "llm/retry" || e.type === "llm/retry-started") && typeof d?.retryId === "string") {
        const id = `${stream}/retry/${d.retryId.slice(0, 160)}`;
        if (e.type === "llm/retry") {
          const delay = Number.isSafeInteger(d.delayMs) && d.delayMs > 0 ? ` in ${Math.ceil(d.delayMs / 1000)}s` : "";
          const count = Number.isSafeInteger(d.retry) ? ` ${d.retry}` : "";
          const max = Number.isSafeInteger(d.maxRetries) ? ` of ${d.maxRetries}` : "";
          await this.#progress(name, id, `Waiting for model retry${count}${max}${delay}`);
        } else {
          reset();
          const call = this.#calls.get(id);
          if (!call) return;
          call.done = { how: "done", note: "Retry started" };
          await this.#end(id, call);
        }
      } else if (e.type === "assistant/message") {
        const parts = Array.isArray(d?.message?.content) ? d.message.content : [];
        const text = parts.filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("");
        if (!text.trim()) return;
        writing = false;
        this.#answers(name);
        // (dsh ends a cancelled turn with what the model had said so far, marked: a message that was cut off)
        await this.#emit(() => this.#ev?.say(name, text, d?.interrupted === true ? "stopped" : undefined));
      } else if (e.type === "tool/call") {
        const step = stepOf(String(d?.name ?? "a tool"), d?.arguments), id = typeof d?.callId === "string" ? d.callId.slice(0, 200) : "";
        this.#answers(name);
        if (!step) return;
        const followed = !!id && !this.#calls.has(id) && this.#calls.size < CALLS;
        if (followed && (d?.name === "create_goal" || d?.name === "update_goal")) goalTool = id;
        if (followed) this.#calls.set(id, { name, jobs: new Set() });
        await this.#ev?.activity(name, step.text, step.path, followed ? id : undefined);
      } else if (e.type === "job/registered") {
        const id = String(d?.toolCall?.rootCallId ?? "").slice(0, 200), call = this.#calls.get(id), job = d?.jobId;
        if (typeof job !== "string") return;
        if (call && this.#jobs.size < CALLS) (this.#jobs.set(job, id), call.jobs.add(job));
      } else if (e.type === "job/settled") {
        const job = String(d?.jobId), id = this.#jobs.get(job), call = id === undefined ? undefined : this.#calls.get(id);
        this.#jobs.delete(job);
        if (!call) return;
        call.jobs.delete(job);
        call.job = jobEnd(d);
        if (call.done && !call.jobs.size) await this.#end(id!, call);
      } else if (e.type === "tool/result") {
        const id = String(d?.message?.toolCallId ?? "").slice(0, 200), call = this.#calls.get(id);
        if (id === goalTool) goalTool = undefined;
        if (!call) return;
        // (a call that dsh ended because its turn was stopped says so: its error is an abort, before it ran or after)
        call.done = d?.message?.isError ? { how: String(d?.error?.code).startsWith("ABORTED") ? "stopped" : "failed" } : { how: "done" };
        // a command that goes on in the background is running until its job has ended: said then
        if (!call.jobs.size) await this.#end(id, call);
      } else if (e.type === "turn/end") {
        writing = false;
        goalTool = undefined;
        const kind = String(d?.reason?.kind), how: Ended = kind === "completed" ? "done" : kind === "aborted" ? "stopped" : "failed";
        // a failed turn is said before the agent is idle, so that what it was writing is stored cut off, not let go
        const err = d?.reason?.error;
        if (kind === "completed") this.#answers(name);
        // (a request the model refused for its length, after dsh made the conversation as short as it can, or in a
        // server's words dsh takes for another refusal: said with the window and what was asked; where nothing was
        // answered yet, the window is too small for the agent at all)
        const said = String(err?.message ?? "");
        if (kind === "error") {
          const length = String(err?.code) === "CONTEXT_WINDOW_EXCEEDED" || isLengthRefusal(said);
          const text = length ? lengthRefusal(said, this.#answered.has(name)) : failure(err?.code, err?.status);
          await this.#emit(() => this.#ev?.failed(name, text, said, true));
        }
        else if (kind === "max-tokens") await this.#emit(() => this.#ev?.failed(name, "An answer was cut short: the model reached its limit for one answer.", undefined, true));
        else if (kind === "blocked") await this.#emit(() => this.#ev?.failed(name, "The agent's software did not let this turn go on, so this was not answered.", undefined, true));
        this.#busy(name, false);
        // a call of this turn whose result never came ends as the turn did: now, or when the last of its jobs ends
        for (const [id, call] of [...this.#calls]) {
          if (call.name !== name || call.done) continue;
          (call.done = { how }, call.byTurn = true);
          if (!call.jobs.size) await this.#end(id, call);
        }
      }
    }, { follower: name });
    // (the jobs that session has running now, as dsh lists them whole at every change: their labels, for a stop's line)
    this.#running.set(name, { session, listed: [] });
    this.#open("job/list", { request: { sessionId: session } }, (item) => {
      const r = this.#running.get(name);
      if (!r || r.session !== session || item?.type !== "rows" || !Array.isArray(item.jobs)) return;
      r.listed = item.jobs.filter((j: any) => j?.owner === session && j?.status === "running").slice(0, JOBS).map((j: any) => String(j?.label ?? j?.id ?? "a command").slice(0, 120));
    }, { id: `${stream}j` });
    return stream;
  }

  #emit(fn: () => Promise<void> | void): Promise<void> {
    const run = this.#emitChain.then(() => fn());
    this.#emitChain = run.catch(() => {});
    return run;
  }

  /** Follow automatic work like a tool step so cancellation and /clear also close it. */
  async #progress(name: string, id: string, text: string): Promise<void> {
    if (this.#calls.has(id) || this.#calls.size >= CALLS) return;
    this.#calls.set(id, { name, jobs: new Set() });
    await this.#ev?.activity(name, text, undefined, id);
  }

  /** A call is over: what its result said; or, where that was no error, how the command it ran ended. */
  async #end(id: string, call: Call): Promise<void> {
    this.#calls.delete(id);
    // (a command's own end, where its call said no error, or where nothing but its turn said anything)
    const end = (call.done?.how === "done" || call.byTurn) && call.job ? call.job : call.done ?? { how: "lost" as const };
    await this.#ev?.ended(call.name, id, end.how, end.note);
  }

  /** No more results or job events can arrive for a retired session. */
  async #retire(name: string, how: Ended): Promise<void> {
    for (const [id, call] of [...this.#calls]) {
      if (call.name !== name) continue;
      for (const job of call.jobs) this.#jobs.delete(job);
      this.#calls.delete(id);
      await this.#ev?.ended(name, id, how);
    }
  }

  #cancel(streamId: string): void {
    if (this.#streams.delete(streamId)) this.#say({ type: "cancel", streamId });
  }

  #open(endpoint: string, args: unknown, item: (value: any) => unknown, opts: { id?: string; follower?: string } = {}): string {
    const streamId = opts.id ?? `io-${++this.#n}`;
    this.#streams.set(streamId, { item, follower: opts.follower });
    this.#say({ type: "open", streamId, endpoint, payload: { args } });
    return streamId;
  }

  /** (A socket that does not take what it is sent ends, and with it the attachment: nothing waits on a send.) */
  #say(frame: unknown): void {
    this.#sock?.send(JSON.stringify(frame)).catch(() => {});
  }

  /** A bounded unary call. Manual compaction can take a full model request. */
  async #call(method: string, args: unknown, timeoutMs?: number): Promise<any> {
    const r = await this.#at.call(`/api/${method}`, {
      method: "POST",
      ms: timeoutMs,
      headers: { "content-type": "application/json", cookie: this.#cookie },
      body: JSON.stringify({ type: "client-request", rpcId: crypto.randomUUID(), method, payload: { args } }),
    });
    if (r.status !== 200) throw new Error(`dsh ${method}: HTTP ${r.status}`);
    const { result } = JSON.parse(new TextDecoder().decode(r.body));
    if (result?.ok === false) throw new RpcError(method, result.error?.code, result.error?.message);
    if (result?.ok !== true) throw new Error(`dsh ${method}: invalid response`);
    return result.value;
  }
}

/** The person's message to the lead, when it is one of the commands Io offers that dsh takes (/clear, /compact, /goal, /plan). */
export function commandOf(text: string): "clear" | "compact" | "goal" | "plan" | undefined {
  const m = /^\/(clear|compact|goal|plan)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return undefined;
  const has = !!m[2]?.trim();
  if ((m[1] === "clear" || m[1] === "compact") && has) return undefined;
  return m[1] as "clear" | "compact" | "goal" | "plan";
}

const CONTROL_G = new RegExp(CONTROL.source, "g");

function firstLine(text: string): string {
  return text.split(/[\r\n]/, 1)[0].replace(CONTROL_G, " ").trim().slice(0, 200).toWellFormed();
}

/** Match dsh-command-goal: "pause deployment" is an objective, "pause" is a control. */
function goalAction(arg: string): string {
  if (!arg || /^status$/i.test(arg)) return "show";
  if (/^(pause|resume|clear)$/i.test(arg)) return arg.toLowerCase();
  return /^edit(?:\s|$)/i.test(arg) ? "edit" : "create";
}

function goalLabel(action: string): string {
  switch (action) {
    case "show": return "Looked at the goal";
    case "create": return "Set the goal";
    case "pause": return "Paused the goal";
    case "resume": return "Resumed the goal";
    case "clear": return "Cleared the goal";
    case "complete": return "Marked the goal done";
    case "block": case "blocked": return "Said the goal is blocked";
    default: return "Changed the goal";
  }
}

/** How a job of dsh's ended, as a step says it: a command's exit code, or that it was killed. */
function jobEnd(d: any): End {
  if (d?.status === "killed") return { how: "stopped" };
  if (d?.status !== "completed") return { how: "failed" };
  const exit = /^exit code: (\d{1,3})$/.exec(String(d.detail ?? ""))?.[1];
  return exit === undefined || exit === "0" ? { how: "done" } : { how: "failed", note: `exit ${exit}` };
}

/**
 * What a turn that ended in an error is called in the conversation: Io's own sentence, chosen by dsh's code for the
 * failure and the HTTP status the model's provider gave, never by their words (those are quoted beside it, cut).
 */
function failure(code: unknown, status: unknown): string {
  const c = String(code), s = typeof status === "number" ? status : 0;
  const what = c === "RATE_LIMIT" || c === "QUOTA" || s === 429 ? "The model is not taking more questions for now"
    : c === "AUTH" ? "The model did not accept the key it was asked with"
    : c === "SERVER" || s >= 500 ? "The model could not be reached"
    : c === "INVALID_REQUEST" || c.startsWith("HTTP_") ? "The model did not accept what it was asked"
    : "The agent's software reported an error";
  return `${what}, so this was not answered.`;
}

/**
 * One of dsh's tool calls as a step a person reads ("Read workshops.html", "Ran npm test"), with the file it was about.
 * The arguments are dsh's (a JSON string, the model's own): read as untrusted, cut short, and shown as text.
 */
export function stepOf(tool: string, argsJson: unknown): { text: string; path?: string } | null {
  let a: Record<string, unknown> = {};
  try {
    const v = typeof argsJson === "string" ? JSON.parse(argsJson) : argsJson;
    if (v && typeof v === "object") a = v as Record<string, unknown>;
  } catch { /* not JSON: the tool's name alone */ }
  const str = (k: string) => typeof a[k] === "string" ? (a[k] as string).trim() : "";
  const short = (t: string, n = 64) => {
    const line = t.split("\n")[0].replace(CONTROL_G, " ").trim();
    return (line.length > n || t.includes("\n") ? `${line.slice(0, n).trimEnd()}…` : line).toWellFormed();
  };
  const abs = (p: string) => !p ? undefined : (p.startsWith("/") ? p : `/work/${p.replace(/^\.\//, "")}`).slice(0, 1024).toWellFormed();
  const base = (p: string) => p.split("/").filter(Boolean).pop() ?? p;
  const host = (u: string) => {
    try {
      return new URL(u).host;
    } catch {
      return short(u, 48);
    }
  };
  const file = (verb: string, k = "file_path") => {
    const p = str(k) || str("path");
    return p ? { text: `${verb} ${base(p)}`, path: abs(p) } : { text: `${verb} a file` };
  };
  switch (tool) {
    case "read":
      return file("Read");
    case "read_image":
      return file("Looked at");
    case "write":
      return file("Wrote");
    case "edit":
      return file("Edited");
    case "str_replace_editor": {
      const verb = { view: "Read", create: "Wrote", str_replace: "Edited", insert: "Edited", undo_edit: "Undid an edit to" }[str("command")];
      return file(verb ?? "Edited", "path");
    }
    case "apply_patch": {
      const files = [...str("input").matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
      return files.length
        ? { text: `Edited ${files.slice(0, 3).map(base).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}`, path: abs(files[0]) }
        : { text: "Edited files" };
    }
    case "bash":
    case "pwsh": {
      const cmd = str("command"), what = str("description");
      return { text: cmd && cmd.length <= 56 && !cmd.includes("\n") ? `Ran ${cmd}` : `Ran a command: ${short(what || cmd)}` };
    }
    case "run_code":
      return { text: `Ran code: ${short(str("description") || "a script")}` };
    case "glob":
      return { text: `Looked for ${short(str("pattern"), 48)}` };
    case "grep":
      return { text: `Searched for ${short(str("pattern"), 48)}` };
    case "web_search": {
      const q = Array.isArray(a.queries) ? String(a.queries[0] ?? "") : str("query");
      return { text: `Searched the web for “${short(q, 56)}”` };
    }
    case "web_fetch":
      return { text: `Read ${host(str("url"))}` };
    case "subagent":
    case "subagent_oar":
    case "subagent_fork": {
      // (the task goes on the sentence after "to": its first letter is no capital, unless the word is all capitals)
      const task = short(str("description") || "help", 56).replace(/^to /i, "");
      return { text: `Asked ${short(str("name") || "a helper", 24)} to ${/^[A-Z][^A-Z]/.test(task) ? task[0].toLowerCase() + task.slice(1) : task}` };
    }
    // dsh's own tools for what it started and whom it works with
    case "job_output":
      return { text: "Looked at a command's output" };
    case "job_list":
      return { text: "Looked at the commands that run" };
    case "job_kill":
      return { text: "Stopped a command" };
    case "wait_agent":
      return { text: "Waited for a helper" };
    case "list_agents":
      return { text: "Looked at the helpers" };
    case "send_message":
      return { text: "Wrote to a helper" };
    case "todo_write":
      return { text: "Updated the plan" };
    case "create_goal":
      return { text: "Set the goal" };
    case "update_goal":
      return { text: goalLabel(str("action")) };
    case "get_goal":
      return { text: "Looked at the goal" };
    case "stagehand_navigate":
      return { text: `Opened ${host(str("url"))}` };
    case "stagehand_act":
      return { text: `On the page: ${short(str("instruction"), 56)}` };
    case "stagehand_extract":
    case "stagehand_observe":
    case "stagehand_screenshot":
      return { text: "Looked at the page" };
    case "present": {
      // (dsh's `present` takes each of its files as `{path, description?}`; a plain path is taken as well)
      const first = Array.isArray(a.files) ? a.files[0] : undefined, of = first && typeof first === "object" ? (first as { path?: unknown }).path : first;
      const f = typeof of === "string" ? of.trim() : "", more = Array.isArray(a.files) ? a.files.length - 1 : 0;
      return f ? { text: `Showed you ${base(f)}${more > 0 ? ` and ${more} more` : ""}`, path: abs(f) } : { text: "Showed you something" };
    }
    case "mcp__io__host":
      return null; // the request itself is in the chat, as a card with the exact script
    case "mcp__io__delegate":
      // (the agent it is for shows its own steps under its name; this says who was handed what, or that it was waited for)
      return str("handle") ? { text: "Waited for a task it handed on" } : { text: `Handed ${short(str("agent"), 31) || "an agent"} a task: ${short(str("task"), 80)}` };
    // Io's browser tool (src/inside/mcp.ts): the person's own browser, which they lent the agent
    case "mcp__io__browser": {
      const act = str("action");
      if (act === "open") return { text: `Opened ${host(str("url"))} in your browser` };
      if (act === "type") return { text: `Typed “${short(str("text"), 40)}” in your browser` };
      if (act === "key") return { text: `Pressed ${short(str("key"), 16)} in your browser` };
      if (act === "click") return { text: "Clicked in your browser" };
      if (act === "scroll") return { text: "Scrolled in your browser" };
      if (act === "tabs") return { text: "Looked at your browser's tabs" };
      return { text: "Looked at a page in your browser" };
    }
    // Io's own desktop tool (src/inside/desktop.ts): the workspace's desktop, the one the person watches
    case "mcp__computer__desktop": {
      const act = str("action");
      if (act === "open") return { text: str("url") ? `Opened ${host(str("url"))}` : `Opened the ${short(str("app"), 24) || "app"}` };
      if (act === "type") return { text: `Typed “${short(str("text"), 40)}”` };
      if (act === "key") return { text: `Pressed ${short(str("keys"), 16)}` };
      if (act === "click") return { text: "Clicked on the desktop" };
      if (act === "scroll") return { text: "Scrolled" };
      return { text: "Looked at the desktop" };
    }
    default:
      // (a tool this does not know is named as words, not as an identifier: "Used plugin manager")
      return { text: `Used ${short(tool.replace(/^mcp__[^_]+__/, "").replace(/[_-]+/g, " ").trim(), 40) || "a tool"}` };
  }
}
