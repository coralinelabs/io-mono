// deno-lint-ignore-file no-explicit-any -- parses JSON from another program, shapes as the protocol documents them
// Any harness that speaks ACP (the Agent Client Protocol: Claude Code, Codex, Gemini CLI, dsh's `--profile acp`, ...),
// unchanged, through the bridge that runs it inside the sandbox (src/inside/acp.ts). One session per conversation, one
// prompt at a time per session. The person's own agent's sessions get Io's `host` tool, attached by Io itself; a
// visit's session (the account `visits`) gets the tools for the shared folders, and never that one. The agent is in the sandbox: what it sends is read one message at a time (the next only
// when the last was dealt with), every call has its time, and a turn that the agent does not end is ended here.
import { CONTROL } from "../core/bytes.ts";
import type { Ended } from "../core/log.ts";
import { type Ending, type Harness, type HarnessEvents, isLengthRefusal, type Kept, lengthRefusal, Said } from "./harness.ts";
import { stepOf } from "./dsh.ts";
import { Attachment, type Socket, TooLarge } from "./sandbox.ts";

/**
 * How a session's tool reaches the box: a socket's path inside the sandbox, and the token of whoever runs there.
 * `box`: the person's own agent's `host` tool (this box's own conversations). `abroad`: the visits account's `shared` tool
 * (the shared folder of the box a conversation is a visit to).
 */
export interface ToolSpec {
  box?: string;
  abroad?: string;
  token: string;
  /** Optional per-visit capability token minter (`<box>/<agent>` -> token), preventing cross-visit shared-folder access. */
  visitToken?: (visit: string) => string;
}

const MAX_TURN = 64 << 10; // of a turn's text, what is kept (a message holds 60,000 characters)
const MAX_MESSAGE = 4 << 20; // no message of the protocol is larger: the bridge passes none on that is
const WAITING = 8; // messages that may wait for one conversation
const STEPS = 256; // tool calls of one turn that are followed to their end
const CONTROL_G = new RegExp(CONTROL.source, "g");
/** How long the agent has: to answer a call, to give a sign of life within a turn, and to end a turn it was told to end. (Tests lower them.) */
export const patience = { call: 60_000, silent: 600_000, stop: 5_000 };

/** A turn that Io ended itself: the sentence is Io's own, and is said in the conversation as it is. */
class Over extends Error {}

/** JSON-RPC error returned by an ACP agent, preserving its numeric error code and data for restore classification. */
class AcpRpcError extends Error {
  readonly code?: number;
  readonly data?: string;
  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.code = code;
    if (data !== undefined) {
      try {
        this.data = typeof data === "string" ? data : JSON.stringify(data);
      } catch {
        this.data = String(data);
      }
    }
  }
}

function errorDetail(e: unknown): string {
  const msg = String((e as Error)?.message ?? e);
  return e instanceof AcpRpcError && e.data ? `${msg} ${e.data}` : msg;
}

function isUnsupportedRestore(e: unknown): boolean {
  if (e instanceof AcpRpcError && e.code === -32601) return true;
  return /\bmethod not found\b|\bnot offered\b|\bnot supported\b|\bunsupported\b/i.test(errorDetail(e));
}

function isMissingSession(e: unknown): boolean {
  const detail = errorDetail(e);
  if (e instanceof AcpRpcError && e.code === -32002) return true;
  if (e instanceof AcpRpcError && e.code === -32602 && /\bsession\b/i.test(detail)) return true;
  return /\bsession[\s/_-]*not[\s/_-]*found\b|\bno such session\b|\bunknown session\b|\bnot resumable\b|\bsession\b.*\b(missing|expired|invalid|deleted|not found)\b/i
    .test(detail);
}

/** Why a turn ended short of its end, by the protocol's own words for it, in Io's. */
const SHORT: Record<string, string | undefined> = Object.assign(Object.create(null), {
  max_tokens: "An answer was cut short: the model reached its limit for one answer.",
  max_turn_requests: "The agent stopped: it had taken as many steps as one turn may have.",
  refusal: "The model refused to go on, so this was not answered.",
});

/**
 * How long an ACP agent lets a call of a server Io attaches through ACP take, at the shortest: ACP has no field for it,
 * and dsh's and Codex's own is a minute (SPEC §13).
 */
export const ACP_TOOL_DEADLINE = 60_000;

/** The desktop's tool (src/inside/desktop.ts), at the socket only the person's own agent opens (SPEC §12, §13). */
const DESKTOP = "/run/io-desktop/desktop.sock";

/** One conversation: its turns come one after another, each with its own text. */
interface Talk {
  waiting: number; // messages given and not finished with, the one whose turn it is included
  last: Promise<unknown>; // the turn before the next one
  text: string; // what the agent has said in the turn under way
  heard: number; // when the agent last gave a sign of life in it
  updates: number; // what the agent has sent in the turn under way (none: it did not take the prompt)
  steps: Set<string>; // the tool calls of the turn under way whose end has not been said
  end?: (why: Error) => void; // ends the turn under way, on Io's side
  ending?: ReturnType<typeof setTimeout>;
  resets: number; // how often `history.reset` emptied it: a turn given before the last of them is not begun, and says nothing
}

export class AcpHarness implements Harness {
  /** Bounded consecutive unclassified restore failure counts per saved session ID so transient errors preserve once without looping forever. */
  static #restoreFailures = new Map<string, number>();
  readonly name = "acp";
  #at: Attachment;
  #tool?: ToolSpec;
  #cwd: string;
  #sock?: Socket;
  #ev?: HarnessEvents;
  #n = 0;
  #calls = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  #sessions = new Map<string, Promise<string>>(); // conversation -> ACP session id
  #sessionGen = 0; // monotonic generation bumped on resetHistory() even without #kept
  #names = new Map<string, string>(); // ACP session id -> conversation
  #talks = new Map<string, Talk>(); // by conversation
  #state = "";
  #gone = false;
  #kept?: Kept; // where the lead's session is remembered from one attachment to the next
  #desktop: boolean; // the workspace has a desktop (on bare metal it has none, SPEC §12)
  #canResume = false;
  #canLoad = false;
  #told = false; // the lead's session has taken a message
  #answered = new Set<string>(); // the conversations whose sessions have answered something: one that has not cannot be too long
  #sessionEpoch = ""; // chat epoch active when lead's ACP session was opened (guards late writes after history.reset)
  /** What an ACP agent gives a call of a server Io attaches through ACP, which has no field for it (SPEC §13). */
  readonly toolCall = ACP_TOOL_DEADLINE;
  /** After `start`: whether the lead has the session it had before (see `Harness`). */
  knows?: "all" | "nothing";

  /**
   * `url` is what the bridge prints: http://<sandbox ip>:<port>/?token=…; a `tool` with `box`: the person's own
   * agent's harness; `kept`: where the session of this box's own conversation is remembered; `desktop`: false where
   * the workspace has no desktop (bare metal), whose tool is then not attached.
   */
  constructor(url: string, tool?: ToolSpec, opts: { cwd?: string; kept?: Kept; desktop?: boolean } = {}) {
    this.#at = new Attachment(tool?.box ? "harness" : "visit-harness", url);
    this.#tool = tool;
    this.#cwd = opts.cwd ?? "/work";
    this.#kept = opts.kept;
    this.#desktop = opts.desktop ?? true;
  }

  async start(events: HarnessEvents): Promise<void> {
    this.#ev = events;
    const sock = this.#sock = await this.#at.socket(`/?token=${encodeURIComponent(this.#at.token)}`);
    void this.#read(sock);
    const said = await this.#call("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    // ACP resume reattaches the tools without replaying history. Older agents offer only load.
    const caps = said?.agentCapabilities;
    this.#canResume = Boolean(caps?.sessionCapabilities?.resume);
    this.#canLoad = caps?.loadSession === true;
    if (!this.#tool?.box) return; // the visits account: sessions are made as visits begin
    await this.#session("lead");
    this.#working();
  }

  /** What the agent sends, one message at a time: the next is not taken before what the last one stores is stored. */
  async #read(sock: Socket): Promise<void> {
    let why = "the connection to the agent closed";
    try {
      for (let text = await sock.next(MAX_MESSAGE); text !== null; text = await sock.next(MAX_MESSAGE)) {
        try { // the agent lives in the sandbox: what it sends is untrusted, and nothing it sends may stop the box
          await this.#receive(JSON.parse(text));
        } catch { /* not a message of the protocol: the next one may be */ }
      }
    } catch (e) {
      why = e instanceof TooLarge ? "the agent sent a message larger than Io takes" : "the connection to the agent failed";
    }
    // gone: every call fails (those made after this, too), and whoever owns the attachment is told
    this.#gone = true;
    for (const c of this.#calls.values()) (clearTimeout(c.timer), c.reject(new Error("the agent went away")));
    this.#calls.clear();
    this.#at.end();
    this.#ev?.gone(why);
  }

  /**
   * Gives the agent a message. Settles when the agent has finished with it (its turn ended, was stopped, or failed
   * in a way that is said where its steps are); fails when the message was never taken: too many wait already, or
   * the agent went away first.
   */
  send(to: string, text: string, before?: string): Promise<void> {
    if (to !== "lead" && !to.startsWith("visit:")) return Promise.reject(new Error(`${to}: this harness has no workers Io can reach`));
    // (`before`: the conversation so far, for a session that has not seen it: ahead of the message, in the same prompt)
    if (before !== undefined) text = `${before}\n\n${text}`;
    const t = this.#talks.get(to) ?? { waiting: 0, last: Promise.resolve(), text: "", heard: 0, updates: 0, steps: new Set<string>(), resets: 0 };
    // at most a few messages wait for one conversation: more than that is not a conversation any more
    if (t.waiting >= WAITING) return Promise.reject(new Error("too many messages are waiting for this conversation"));
    t.waiting++;
    this.#talks.set(to, t);
    this.#working();
    // (a message that waits belongs to the conversation as it was when it was given: after a `history.reset` it is
    // let go, as the turn under way is, and is never said to the session that comes after)
    const of = t.resets;
    const turn = t.last.then(() => this.#turn(to, text, t, of)).finally(() => (t.waiting--, this.#working()));
    t.last = turn.catch(() => {});
    return turn;
  }

  /**
   * One prompt, the protocol's turn: when it ends, what was said becomes one message. `of`: how often the
   * conversation had been emptied when the message was given. Emptied since, the message is of a conversation that
   * is no more: its turn is not begun (also where the reset came while its session was being made), and one under
   * way says nothing more.
   */
  async #turn(to: string, text: string, t: Talk, of: number): Promise<void> {
    if (t.resets !== of) return;
    let sid: string;
    try {
      sid = await this.#session(to);
    } catch (e) {
      if (t.resets !== of) return;
      throw e;
    }
    if (t.resets !== of) return;
    t.text = "";
    t.updates = 0;
    t.steps.clear();
    t.heard = Date.now();
    // a turn has no fixed length (work takes what it takes), but an agent that gives no sign of life is not waited on
    const watch = setInterval(() => Date.now() - t.heard > patience.silent && this.#end(to, "gave no sign of life"), Math.min(patience.silent / 4, 15_000));
    try {
      const ended = new Promise<never>((_, no) => t.end = no);
      const r = await Promise.race([this.#call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] }, 0), ended]);
      if (t.resets !== of) return;
      this.#heard(to);
      const reason = String(r?.stopReason ?? "end_turn"), stopped = reason === "cancelled";
      if (reason === "end_turn") this.#answers(to);
      // what was said becomes one message: whole, or cut off where the turn was stopped
      const finalText = t.text.toWellFormed();
      if (finalText.trim()) await this.#ev?.say(to, finalText, stopped ? "stopped" : undefined);
      // (a call whose end the agent never said is not known to have done its work: lost, unless the turn was stopped)
      await this.#steps(to, t, stopped ? "stopped" : "lost");
      // (a turn that ended short of its end, and not by a stop, is said in Io's words; the agent's own word for it beside them)
      if (!stopped && reason !== "end_turn") await this.#ev?.failed(to, SHORT[reason] ?? "The turn ended before the agent had finished.", SHORT[reason] ? undefined : reason);
    } catch (e) {
      if (t.resets !== of) return;
      if (this.#gone) throw e; // (it never answered this message: whoever gave it is told so)
      const finalText = t.text.toWellFormed();
      if (finalText.trim()) await this.#ev?.say(to, finalText, "failed");
      await this.#steps(to, t, "failed");
      // Io's own sentence where the failure is Io's to name (the turn was ended here); the agent's words only as a quote
      // (a request the model refused for its length: said with the window and what was asked; where nothing was
      // answered in the session yet, the window is too small for the agent at all)
      const words = String((e as Error).message);
      if (e instanceof Over) await this.#ev?.failed(to, e.message);
      else if (isLengthRefusal(words)) await this.#ev?.failed(to, lengthRefusal(words, this.#answered.has(to)), words);
      else await this.#ev?.failed(to, "The agent's software reported an error, so this was not answered.", words);
      // (refused before it sent anything: the agent did not take this message, and whoever gave it keeps what it
      // carried, such as the conversation for a new session, for the next. Why is said in the conversation already)
      if (!t.updates && !(e instanceof Over)) throw new Said("the agent refused the prompt before it began");
    } finally {
      clearInterval(watch);
      clearTimeout(t.ending);
      t.end = t.ending = undefined;
    }
  }

  /**
   * Ends the turn under way in a conversation, whatever the agent does: it is told to cancel, and if it still holds
   * the turn a moment later, the turn is over here and the connection is closed (whoever keeps it attached makes a
   * clean one). Nothing in the sandbox can keep a conversation locked.
   */
  #end(conversation: string, why: string): void {
    const t = this.#talks.get(conversation), sid = this.#sessions.get(conversation);
    if (!t?.end || t.ending) return;
    void sid?.then((sessionId) => this.#say({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }), () => {});
    t.ending = setTimeout(() => {
      t.end?.(new Over(`The agent ${why}, and did not end its turn when told: Io starts it again.`));
      // (that turn may still be talking in its session, which carries no turn's name: the session is not given back)
      if (conversation === "lead") this.#kept?.forget();
      this.#at.end();
    }, patience.stop);
  }

  /** The lead's session has taken a message: from now on it is one that knows the conversation. */
  #heard(conversation: string): void {
    if (conversation !== "lead" || this.#told) return;
    this.#told = true;
    const epoch = this.#sessionEpoch;
    void this.#sessions.get("lead")?.then((sid) => this.#kept?.write(sid, true, this.#answered.has("lead"), epoch), () => {});
  }

  /**
   * That conversation's session has answered something (words, thought or a step): from now on its conversation is
   * what a refusal for length is about (SPEC §13). Kept with the lead's session, for after a restart.
   */
  #answers(conversation: string): void {
    if (this.#answered.has(conversation)) return;
    this.#answered.add(conversation);
    const epoch = this.#sessionEpoch;
    if (conversation === "lead") void this.#sessions.get("lead")?.then((sid) => this.#kept?.write(sid, this.#told, true, epoch), () => {});
  }

  /** The turn is over: every tool call of it whose end the agent did not say ends as the turn did. */
  async #steps(to: string, t: Talk, how: Ended): Promise<void> {
    for (const id of [...t.steps]) (t.steps.delete(id), await this.#ev?.ended(to, id, how));
  }

  /**
   * The person stopped the agent: its programs are about to be ended, by the door, and with them everything it had
   * running. ACP has no way to say what that is; what waits here for its turn is not read (said by the box).
   */
  stop(_target?: string): Promise<Ending> {
    const t = this.#talks.get("lead");
    return Promise.resolve({ unread: Math.max(0, (t?.waiting ?? 0) - (t?.end ? 1 : 0)) });
  }

  resetHistory(): Promise<void> {
    this.#sessionGen++;
    const prev = this.#sessions.get("lead");
    this.#sessions.delete("lead");
    for (const [sid, conv] of [...this.#names]) {
      if (conv === "lead") (this.#names.delete(sid), AcpHarness.#restoreFailures.delete(sid));
    }
    const talk = this.#talks.get("lead");
    if (talk) {
      talk.resets++;
      talk.text = "";
      talk.steps.clear();
      talk.end?.(new Over("Conversation history was reset."));
    }
    this.#answered.delete("lead");
    this.#told = false;
    this.knows = "nothing";
    this.#sessionEpoch = this.#kept?.currentEpoch?.() ?? "";
    this.#kept?.forget();
    if (prev) {
      void prev.then((sessionId) => this.#say({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }), () => {});
    }
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.#at.end();
    return Promise.resolve();
  }

  /** The lead is working while any message of its conversation is not finished with. (The visits account has no lead.) */
  #working(): void {
    const state = this.#talks.get("lead")?.waiting ? "working" : "idle";
    if (!this.#tool?.box || this.#gone || state === this.#state) return;
    this.#ev?.agents([{ name: "lead", state: this.#state = state }]);
  }

  /**
   * A session per conversation, each with the one tool of Io's that its kind of conversation has, named after it:
   * this box's own conversation, the `host` tool; a visit, the `shared` tool for that box's shared folder.
   */
  #session(name: string): Promise<string> {
    if (!this.#sessions.has(name)) {
      const visit = name.startsWith("visit:"), socket = visit ? this.#tool?.abroad : this.#tool?.box;
      const tok = visit && this.#tool?.visitToken ? this.#tool.visitToken(name.slice("visit:".length)) : (this.#tool?.token ?? "");
      const env = [
        { name: visit ? "IO_ABROAD" : "IO_BOX", value: socket ?? "" },
        { name: "IO_TOKEN", value: tok },
        { name: "IO_AGENT", value: name },
      ];
      const io = {
        name: "io",
        command: "/opt/io/deno",
        args: [
          "run",
          "--quiet",
          ...["net=unix:", "read=", "write="].map((p) => `--allow-${p}${socket}`),
          "--allow-env",
          "/opt/io/mcp.ts",
        ],
        env,
      };
      // the visits account has no door at all, and no conversation driven by another box's chat ever gets it: such
      // a conversation has that box's shared folder, and this box's own conversation never has that. The person's own
      // agent's conversation also has the desktop, by its own tool, as the dsh recipe gives it (SPEC §13), where the
      // workspace has one: on bare metal there is none to wait for
      const desktop = {
        name: "computer",
        command: "/opt/io/deno",
        args: ["run", "--quiet", ...["net=unix:", "read=", "write="].map((p) => `--allow-${p}${DESKTOP}`), "/opt/io/desktop.ts"],
        env: [],
      };
      const mcpServers = !socket ? [] : visit || !this.#desktop ? [io] : [io, desktop];
      // This box's own conversation is the session it was before, where the agent can take one up again and still
      // has it: it then knows what was said. What it sends while it loads is the past, said again: no session is
      // followed under that name until the load is over. Anything else is a new session, which Io tells what was said.
      // (one that was made and never given a message knows nothing, loaded or not: it is told the conversation)
      const restoreMethods: ("session/resume" | "session/load")[] = [];
      if (this.#canResume) restoreMethods.push("session/resume");
      if (this.#canLoad) restoreMethods.push("session/load");
      const epoch = this.#kept?.currentEpoch?.() ?? "";
      const gen = this.#sessionGen;
      const had = name === "lead" && restoreMethods.length ? this.#kept?.read() : undefined;
      const made = (r: any, loaded: boolean) => {
        if (name === "lead" && (this.#sessionGen !== gen || (this.#kept?.currentEpoch?.() ?? "") !== epoch)) {
          throw new Error("chat history was reset while opening session");
        }
        const sid = loaded ? had!.session : String(r?.sessionId);
        if (had) AcpHarness.#restoreFailures.delete(had.session);
        this.#names.set(sid, name);
        // (a session it had before, which had answered something then: not one that only took a message, and was refused)
        if (loaded && had!.answered) this.#answered.add(name);
        if (name === "lead") {
          this.#sessionEpoch = epoch;
          this.#told = loaded && had!.told;
          this.knows = this.#told ? "all" : "nothing";
          if (!loaded) this.#kept?.write(sid, false, false, epoch);
        }
        return sid;
      };
      const fresh = () => this.#call("session/new", { cwd: this.#cwd, mcpServers }).then((r) => made(r, false));
      const restore = async (): Promise<string> => {
        if ((AcpHarness.#restoreFailures.get(had!.session) ?? 0) >= 2) return await fresh();
        for (let i = 0; i < restoreMethods.length; i++) {
          try {
            const r = await this.#call(restoreMethods[i], { sessionId: had!.session, cwd: this.#cwd, mcpServers });
            return made(r, true);
          } catch (e) {
            if (isUnsupportedRestore(e)) {
              if (i + 1 < restoreMethods.length) continue;
              return await fresh();
            }
            if (isMissingSession(e)) return await fresh();
            // Preserve the saved session across one transient unclassified failure, then fall back to session/new
            // on the second consecutive failure (keeping the counter until a fresh session actually succeeds so an
            // agent that crashes on restore does not loop forever).
            const next = (AcpHarness.#restoreFailures.get(had!.session) ?? 0) + 1;
            if (AcpHarness.#restoreFailures.size >= 64 && !AcpHarness.#restoreFailures.has(had!.session)) {
              AcpHarness.#restoreFailures.delete(AcpHarness.#restoreFailures.keys().next().value!);
            }
            AcpHarness.#restoreFailures.set(had!.session, next);
            if (next >= 2) return await fresh();
            throw e;
          }
        }
        return await fresh();
      };
      const p = had ? restore() : fresh();
      p.catch(() => {
        if (this.#sessions.get(name) === p) this.#sessions.delete(name);
      });
      this.#sessions.set(name, p);
    }
    return this.#sessions.get(name)!;
  }

  async #receive(m: any): Promise<void> {
    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && !m.method) {
      const c = this.#calls.get(m.id);
      this.#calls.delete(m.id);
      clearTimeout(c?.timer);
      if (m.error) {
        c?.reject(
          new AcpRpcError(
            String(m.error.message ?? "error"),
            typeof m.error.code === "number" ? m.error.code : undefined,
            m.error.data,
          ),
        );
      } else c?.resolve(m.result);
      return;
    }
    if (m.method === "session/update") {
      const u = m.params?.update ?? {}, name = this.#names.get(String(m.params?.sessionId)), t = name === undefined ? undefined : this.#talks.get(name);
      if (name === undefined || !t) return; // a session Io did not make
      t.heard = Date.now();
      const id = typeof u.toolCallId === "string" ? u.toolCallId.slice(0, 200).toWellFormed() : "";
      // (only a turn that is under way says anything: what comes between turns is no one's)
      if (!t.end) return;
      t.updates++;
      this.#heard(name);
      if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk" || u.sessionUpdate === "tool_call") this.#answers(name);
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
        const said = String(u.content.text).slice(0, MAX_TURN);
        if (t.text.length < MAX_TURN) t.text += said; // the log keeps 60,000 characters of a message anyway
        this.#ev?.delta(name, said);
      } else if (u.sessionUpdate === "tool_call") {
        // a tool call the agent names is followed to its end: by what the agent says became of it, or to the turn's
        const title = String(u.title ?? u.kind ?? "a tool");
        // (a call titled by its tool's name, as dsh behind ACP titles them, is said in the words of dsh's step for that
        // tool, from what it was given; any other by the agent's own title; Io's host tool is no step: its card is)
        const cleanTitle = title.replace(CONTROL_G, " ").replace(/\s+/g, " ").trim().slice(0, 200).toWellFormed() || "a tool";
        const step = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(title) ? stepOf(title, JSON.stringify(u.rawInput ?? {})) : { text: `used ${cleanTitle}` };
        if (step === null) return;
        const followed = !!id && !t.steps.has(id) && t.steps.size < STEPS;
        if (followed) t.steps.add(id);
        await this.#ev?.activity(name, step.text, step.path, followed ? id : undefined);
        if (followed) await this.#status(name, t, id, u.status);
      } else if (u.sessionUpdate === "tool_call_update") await this.#status(name, t, id, u.status);
      return;
    }
    if (m.method === "session/request_permission" && m.id !== undefined) {
      // inside the sandbox the agent may do anything: the sandbox is the boundary, the door the only way out
      const options = (Array.isArray(m.params?.options) ? m.params.options : []) as { optionId: string; kind?: string }[];
      const allow = options.find((o) => o?.kind === "allow_once") ?? options.find((o) => o?.kind === "allow_always");
      const outcome = allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" };
      return this.#say({ jsonrpc: "2.0", id: m.id, result: { outcome } });
    }
    if (m.id !== undefined && m.method) this.#say({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not offered" } });
  }

  /** What the agent says became of a tool call (`completed`, `failed`), said of its step; any other word leaves it running. */
  async #status(name: string, t: Talk, id: string, status: unknown): Promise<void> {
    const how: Ended | undefined = status === "completed" ? "done" : status === "failed" ? "failed" : undefined;
    if (how && t.steps.delete(id)) await this.#ev?.ended(name, id, how);
  }

  /** A call the agent answers within `ms` (0: it has no fixed time; whoever makes it watches over it), or not at all. */
  #call(method: string, params: unknown, ms = patience.call): Promise<any> {
    const id = ++this.#n;
    return new Promise((resolve, reject) => {
      if (this.#gone) return reject(new Error("the agent went away"));
      const late = () => (this.#calls.delete(id), reject(new Error(`the agent did not answer in time (${method})`)));
      this.#calls.set(id, { resolve, reject, timer: ms ? setTimeout(late, ms) : undefined });
      this.#say({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** (A socket that does not take what it is sent ends, and with it every call: nothing waits on a send.) */
  #say(message: unknown): void {
    this.#sock?.send(JSON.stringify(message)).catch(() => {});
  }
}
