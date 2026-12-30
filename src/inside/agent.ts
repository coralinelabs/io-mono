// deno-lint-ignore-file no-explicit-any -- reads what another program prints, shapes as documented
// io-inside agent: the agents beside the person's own, in the workspace's machine (SPEC §13). Each is a user of the
// machine of its own, made here, with nothing of the person's own agent's: no home of hers, no projects, no model.
// What program it is, Io need not know: the person's own agent installs one as that user and logs it in, as on any
// computer, and says how a task is handed to it: the protocol it speaks (`acp`, Io's `events`, or plain `text`) and
// the command that starts it.
//   io-agent add NAME | set NAME --protocol P -- COMMAND… | run NAME [--cwd DIR] [--env VAR]… -- COMMAND… | remove NAME | list
//     the person's own agent's command, as root (/opt/io/io-agent asks sudo for that)
//   agent.ts exec
//     one task, as the agent's own user: the door starts it so (IO_TASK, IO_RUN, IO_CONTINUE in its environment, and
//     nothing else of anyone's), and the box reads what it prints, in lines of Io's own
//   agent.ts model
//     any user's, from the model's two names: the model the address serves and the sizes a harness's recipe gives its
//     program for it, a line each (deno run --quiet --no-config --allow-net --allow-env=IO_MODEL_URL,IO_MODEL_KEY agent.ts model)
// Nothing here runs on the computer, and nothing an agent's program prints is believed: it is read, bounded, and
// passed on as that program's word.
import { ENV_NAME, ENV_OWN } from "./env.ts";
import { lines } from "./lines.ts";

const ENTRIES = "/etc/io-agents", RUNS = "/var/lib/io-agents";
/** The last number given to an agent, kept: none is given twice (a file of `ENTRIES` that no agent's name can be). */
const GIVEN = `${ENTRIES}/.given`;
/** The numbers an agent's user may have: below are Io's own users, above is nobody's. */
export const FIRST = 2000, LAST = 2999;
/** Pre-provisioned reusable Tier 2 subsubagent pool UIDs (`sub01..sub32`). */
export const SUB_FIRST = 3000, SUB_LAST = 3031;
/** A name an agent is made under: a user's name in the machine, and a name the records take as it is. */
export const NAME = /^[a-z][a-z0-9-]{0,30}$/;
/** Names that are never an agent's: Io's own users, the lead's name in the records, and nobody. */
const NOT_AGENTS = new Set(["root", "cora", "desk", "visits", "guests", "lead", "nobody"]);
/** What a look at the folder a task works in counts at most, and how deep it goes. */
export const LOOK = { entries: 20_000, depth: 32 };
/** How much of what the program printed is told: of its answer, a step's words and a path; and the most a line of Io's is. */
const ANSWER = 8_000, WORDS = 200, PATH = 256;
export const LINE = 60_000;
/** The longest line of a program's that is read (an ACP message, an event): as the ACP bridge takes one. */
const MESSAGE = 4 << 20;
/** What a run's transcript keeps of what its program printed, in bytes; the rest is counted. */
export const TRANSCRIPT = 16 << 20;
/** A line of an `events` program's that is no event is a step's words at most this often (ms): the rest are in its transcript. */
const NOISE_MS = 1_000;

const enc = new TextEncoder(), dec = new TextDecoder();
const said = (text: string) => Deno.stdout.writeSync(enc.encode(text.endsWith("\n") ? text : `${text}\n`));
const str = (v: unknown) => typeof v === "string" ? v : "";

/** Scope the filter to this one run. Transcript lines can contain either raw text or JSON. */
function redactor(env: Record<string, string | undefined>) {
  const tokens = [env.IO_DELEGATE_TOKEN, env.IO_MODEL_KEY].filter((t): t is string => !!t);
  const forms = [...new Set(tokens.flatMap((t) => [t, JSON.stringify(t).slice(1, -1)]))].sort((a, b) => b.length - a.length);
  return (text: string) => {
    for (const t of forms) text = text.replaceAll(t, "[redacted]");
    return text;
  };
}

function runtimeTokens() {
  const tokens: Record<string, string | undefined> = {};
  for (const k of ["IO_DELEGATE_TOKEN", "IO_MODEL_KEY"]) {
    try {
      tokens[k] = Deno.env.get(k);
    } catch { /* a model discovery recipe may read only IO_MODEL_KEY */ }
  }
  return tokens;
}

// Match src/core/bytes.ts CONTROL (C0/DEL/C1 + all 12 Unicode bidi controls and line/paragraph separators).
// deno-lint-ignore no-control-regex -- what an agent or its program sends is read on one line: control characters are what is looked for
const CTRL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
// deno-lint-ignore no-control-regex -- global form for stripping
const CTRL_G = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g;

const line = (v: unknown, most = WORDS) => {
  const t = str(v).replace(CTRL_G, " ").replace(/\s+/g, " ").trim();
  return (t.length > most ? `${t.slice(0, most - 1)}…` : t).toWellFormed();
};

// ---------------------------------------------------------------------------------------------------------------
// How an agent is handed a task: the protocol its program speaks and the command that starts it, as `io-agent set`
// writes them into its entry (`/etc/io-agents/NAME`, root's: the agent reads it and cannot change it).

export const PROTOCOLS = ["acp", "events", "text"] as const;
export type Protocol = typeof PROTOCOLS[number];
export interface Way {
  protocol: Protocol;
  command: string[];
  managedModel?: boolean;
}
/** What a command may be: so many words, each so long, all of them so long. */
const COMMAND = { words: 64, word: 4_096, all: 16_384 };

/** A command as `set` takes one, or why it is not one (Io's sentence, thrown). */
export function commandOf(words: string[]): string[] {
  if (!words.length || !words[0]) throw new Error("the command is its program and that program's arguments, after --");
  if (words.length > COMMAND.words || words.some((w) => w.length > COMMAND.word || w.includes("\0")) || words.join(" ").length > COMMAND.all) {
    throw new Error(`a command is at most ${COMMAND.words} words, ${COMMAND.all.toLocaleString("en")} characters in all`);
  }
  return words;
}

/** An entry as it was written, or nothing where it says no way (an agent that was only added, or set by an earlier Io). */
export function wayOf(text: string): Way | undefined {
  const w = parsed(text);
  if (!w || !PROTOCOLS.includes(w.protocol) || !Array.isArray(w.command) || !w.command.every((x: unknown) => typeof x === "string")) return undefined;
  try {
    return {
      protocol: w.protocol,
      command: commandOf(w.command),
      ...(typeof w.managedModel === "boolean" ? { managedModel: w.managedModel } : {}),
    };
  } catch {
    return undefined;
  }
}

/** A command as a person reads it: each word as a shell would take it, cut to a line. */
export function shown(command: string[], most = 160): string {
  const t = command.map((w) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`).join(" ");
  return line(t, most);
}

// ---------------------------------------------------------------------------------------------------------------
// One task, run as its agent's protocol says. What a program prints is its word: a line that is not what it should
// be is passed over (one of an `events` program's that is no event is said as its step, with no end), and nothing it
// says is taken for more than it is.

/** One of Io's lines: a step begins (`step`, the program's own id for it), a step ends, or a step of which no end is said. */
export type Told = { step: string; text: string; path?: string } | { ended: string; how: "done" | "failed"; note?: string } | { activity: string; path?: string };

/** How long a program has: to begin speaking ACP, to answer a call, to let go when told to cancel, to end once its task is over. (Tests lower them.) */
export const patience = { start: 120_000, call: 60_000, cancel: 1_500, close: 2_000 };

/** One task as the runner runs it, apart from where its runner keeps things (so that it can be tried anywhere). */
export interface TaskRun {
  way: Way;
  task: string;
  /** Asked to go on (`continue: true`): the session kept to go on with, or "" where none is kept. */
  session?: string;
  cwd: string;
  /** The program's environment: its agent's own, to which its protocol adds what it is given. */
  env: Record<string, string>;
  transcript: { line(text: string): void };
  told: (t: Told) => void;
  /** A session to go on with, once it is known. */
  keep: (session: string) => void;
  /** A stop: what is under way is cancelled, and the program and all it started in its session are ended. */
  stop: AbortSignal;
}

/**
 * How a task ended: its answer (the first ANSWER characters, and how long it was), the session to go on with, and,
 * where it was asked to go on, whether it could not and began anew.
 */
export interface Outcome {
  how: "done" | "failed" | "stopped";
  why?: string;
  answer: string;
  length: number;
  session?: string;
  anew?: true;
}

const parsed = (text: string): any => {
  try {
    const m = JSON.parse(text);
    return m && typeof m === "object" && !Array.isArray(m) ? m : undefined;
  } catch {
    return undefined;
  }
};
const absolute = (p: unknown) => typeof p === "string" && /^\/[^\n\t]{0,1023}$/.test(p) && !CTRL.test(p) ? p.toWellFormed() : undefined;

/** The steps begun, and of them those not ended: each is begun once and ended once (bounded: the oldest are let go). */
class Open {
  #seen = new Set<string>();
  #open = new Set<string>();
  begin(id: string): boolean {
    if (this.#seen.has(id)) return false;
    this.#seen.add(id), this.#open.add(id);
    if (this.#seen.size > 4096) this.#seen.delete(this.#seen.values().next().value!);
    if (this.#open.size > 4096) this.#open.delete(this.#open.values().next().value!);
    return true;
  }
  end(id: string): boolean {
    return this.#open.delete(id);
  }
}

/** An answer as it comes: its first ANSWER characters, and how long it is in all. */
class Answer {
  text = "";
  length = 0;
  #limit: number;
  constructor(env: Record<string, string>) {
    // Keep a little extra so a credential straddling the answer limit can be filtered whole.
    this.#limit = ANSWER + Math.max(env.IO_DELEGATE_TOKEN?.length ?? 0, env.IO_MODEL_KEY?.length ?? 0);
  }
  add(piece: string): void {
    this.length += piece.length;
    if (this.text.length < this.#limit) this.text += piece.slice(0, this.#limit - this.text.length);
  }
  /** In place of what was said before. */
  set(text: string): void {
    this.text = text.slice(0, this.#limit);
    this.length = text.length;
  }
  get said(): boolean {
    return this.text.trim() !== "";
  }
}

/** A shell command as a step names it: the command, without the shell it was wrapped in. */
function command(c: unknown): string {
  const text = Array.isArray(c) ? c.map(String).join(" ") : str(c);
  const m = /^(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(text.trim());
  return line(m ? m[2] : text, WORDS - 5);
}

/** An ACP agent's tool call in a few words: its own title, or what its kind and what it was given say. */
function about(u: any): string {
  const title = line(u?.title);
  if (title) return title;
  const input = u?.rawInput ?? {}, file = absolute(u?.locations?.[0]?.path)?.split("/").pop();
  if (typeof input.command === "string" || Array.isArray(input.command)) return `runs ${command(input.command)}`;
  const verb = ({ read: "reads", edit: "edits", delete: "deletes", move: "moves", search: "searches", execute: "runs a command", think: "thinks", fetch: "fetches" } as Record<string, string>)[str(u?.kind)];
  return line(`${verb ?? "uses a tool"}${file ? ` ${file}` : ""}`);
}

/** Why a turn ended short of its end, by ACP's own words for it, in Io's. */
const SHORT: Record<string, string | undefined> = Object.assign(Object.create(null), {
  max_tokens: "its answer was cut short: its model reached its limit for one answer",
  max_turn_requests: "it took as many steps as one turn may have",
  refusal: "its model refused to go on",
});


/**
 * One task: the agent's command started as its protocol says, in `cwd`, with the agent's own environment (and, for
 * `events` and `text`, the task in `IO_TASK`, and for `events` the session to go on with in `IO_SESSION`), in a
 * session of its own in a guest or the runner's tracked session on bare metal. What it prints goes to the transcript as it
 * printed it (what it wrote apart, each line as JSON).
 */
export async function runTask(task: TaskRun): Promise<Outcome> {
  const redact = redactor(task.env);
  // Apply the same filter at each output boundary, including custom transcript sinks. A
  // final pass over assembled answers catches tokens split across writes or ACP updates.
  const clean = <T extends Told | Outcome>(value: T): T =>
    Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === "string" ? redact(v) : v])) as T;
  const r: TaskRun = {
    ...task,
    transcript: { line: (t) => task.transcript.line(redact(t)) },
    told: (t) => task.told(clean(t)),
    keep: (session) => task.keep(redact(session)),
  };
  if (r.stop.aborted) return { how: "stopped", answer: "", length: 0 };
  const p = r.way.protocol, quit = new AbortController();
  const given = p === "acp" ? {} : { IO_TASK: r.task, ...(p === "events" && r.session ? { IO_SESSION: r.session } : {}) };
  // The bare backend tracks the runner's whole group until its last member exits.
  const detached = r.env.IO_BARE_METAL !== "1";
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(r.way.command[0], {
      args: r.way.command.slice(1), clearEnv: true, env: { ...r.env, ...given }, cwd: r.cwd, detached,
      stdin: p === "events" ? "null" : "piped", stdout: "piped", stderr: "piped",
    }).spawn();
  } catch (e) {
    return { how: "failed", why: `its command could not be started (${line(redact(str((e as Error)?.message)), 300)})`, answer: "", length: 0 };
  }
  const group = (sig: Deno.Signal) => {
    try {
      if (detached) Deno.kill(-child.pid, sig);
      else child.kill(sig);
    } catch { /* nothing of it is left */ }
  };
  let apart = "", over = false, late: ReturnType<typeof setTimeout> | undefined;
  const errs = (async () => {
    for await (const t of lines(child.stderr, MESSAGE, { last: true, signal: quit.signal })) {
      const safe = redact(t);
      r.transcript.line(JSON.stringify({ stderr: safe }));
      apart = `${apart}\n${safe}`.slice(-1000);
    }
  })().catch(() => {});
  // (a program that has ended is read a moment longer, for what is still on its way: what it left running in the
  // background, holding its output, is not waited for)
  void child.status.then(() => over || (late = setTimeout(() => quit.abort(), patience.close)));
  const ended = async () => {
    const s = await child.status, last = apart.trim().split("\n").pop()?.trim();
    return `it ended with exit ${s.code}${last ? `: ${last}` : ""}`;
  };
  // (stopped: an ACP agent is told to cancel first, below; any other program is told to end, with all it started in
  // its session, and is ended its moment after)
  let kill: ReturnType<typeof setTimeout> | undefined;
  const stopped = () => {
    if (p === "acp") return;
    group("SIGTERM");
    kill = setTimeout(() => group("SIGKILL"), patience.cancel);
  };
  r.stop.addEventListener("abort", stopped, { once: true });
  try {
    const run = { r, child, quit: quit.signal, ended, group };
    const out = p === "acp" ? await acp(run) : p === "events" ? await events(run) : await text(run);
    const safe = clean(r.stop.aborted ? { ...out, how: "stopped", why: undefined } : out);
    safe.answer = safe.answer.slice(0, ANSWER);
    return safe;
  } finally {
    over = true;
    r.stop.removeEventListener("abort", stopped);
    clearTimeout(late), clearTimeout(kill);
    // (and stopped is stopped: what is left of its session, however it took its moment, ends now)
    if (r.stop.aborted) group("SIGKILL");
    quit.abort();
    await errs;
  }
}

/** What each protocol is given: the task, its program, the end of reading it, how it ended in words, its session's signal. */
interface Running {
  r: TaskRun;
  child: Deno.ChildProcess;
  quit: AbortSignal;
  ended: () => Promise<string>;
  group: (sig: Deno.Signal) => void;
}

/**
 * `events`: Io's own NDJSON, for a program that is not an ACP agent (with a small adapter of the agent's own, as a
 * script in its home): `{step, text, path?}` begins a step, `{ended, how, note?}` ends one (`how`: `done` or
 * `failed`), `{answer}` is its answer (the last one said), `{session}` the session to go on with, `{failed}` that it
 * failed and why. A line that is no event is a step's words, of which no end is said (one a second at most: the rest
 * are in its transcript); an event of another kind is passed over.
 */
async function events({ r, child, quit, ended }: Running): Promise<Outcome> {
  const answer = new Answer(r.env);
  let failed: string | undefined, session: string | undefined, noise = -Infinity;
  try {
    for await (const t of lines(child.stdout, MESSAGE, { last: true, signal: quit })) {
      r.transcript.line(t);
      const m = parsed(t);
      if (m === undefined) {
        if (t.trim() && Date.now() - noise >= NOISE_MS) (noise = Date.now(), r.told({ activity: line(t) }));
      } else if ("step" in m) {
        if (typeof m.step === "string" && line(m.step) && typeof m.text === "string") r.told({ step: line(m.step), text: line(m.text) || "…", path: absolute(m.path) });
      } else if ("ended" in m) {
        if (typeof m.ended === "string" && line(m.ended) && (m.how === "done" || m.how === "failed")) r.told({ ended: line(m.ended), how: m.how, note: line(m.note) || undefined });
      } else if ("answer" in m) {
        if (typeof m.answer === "string") answer.set(m.answer);
      } else if ("session" in m) {
        if (typeof m.session === "string" && line(m.session)) r.keep(session = line(m.session));
      } else if ("failed" in m) {
        if (typeof m.failed === "string") failed = line(m.failed, 500) || "it said it failed";
      }
    }
  } catch { /* its output was let go */ }
  // (asked to go on, it was given no session where none was kept: then it began anew, whatever it said)
  const out = { answer: answer.text.trim(), length: answer.length, ...(session ? { session } : {}), ...(r.session === "" ? { anew: true as const } : {}) };
  if (r.stop.aborted) return { how: "stopped", ...out };
  const code = (await child.status).code;
  return code === 0 && failed === undefined ? { how: "done", ...out } : { how: "failed", why: failed ?? await ended(), ...out };
}

/** `text`: any program at all. It is given the task in `IO_TASK` and on its input; what it prints is its answer. */
async function text({ r, child, quit, ended }: Running): Promise<Outcome> {
  const answer = new Answer(r.env), input = child.stdin.getWriter();
  void input.write(enc.encode(r.task.endsWith("\n") ? r.task : `${r.task}\n`)).then(() => input.close()).catch(() => {});
  let rest = "";
  try {
    for await (const piece of child.stdout.pipeThrough(new TextDecoderStream(), { signal: quit })) {
      answer.add(piece);
      // (and its lines into the transcript, as it printed them: one too long to be a line is kept as it stands)
      rest += piece;
      for (let nl = rest.indexOf("\n"); nl >= 0; nl = rest.indexOf("\n")) (r.transcript.line(rest.slice(0, nl)), rest = rest.slice(nl + 1));
      if (rest.length > MESSAGE) (r.transcript.line(rest), rest = "");
    }
  } catch { /* its output was let go */ }
  if (rest) r.transcript.line(rest);
  // (it keeps no session: asked to go on, it began anew)
  const out = { answer: answer.text.trim(), length: answer.length, ...(r.session !== undefined ? { anew: true as const } : {}) };
  if (r.stop.aborted) return { how: "stopped", ...out };
  const code = (await child.status).code;
  return code === 0 ? { how: "done", ...out } : { how: "failed", why: await ended(), ...out };
}

/** Only a delegated Tier 1 process receives this server. Restrict each permission to its one socket. */
export function delegationServers(env: Record<string, string>) {
  const sock = env.IO_DELEGATE_SOCK, token = env.IO_DELEGATE_TOKEN, opt = env.IO_OPT || "/opt/io";
  if (!sock || !token || env.IO_TIER === "2") return [];
  return [{
    name: "io-subagents",
    command: `${opt}/deno`,
    args: [
      "run", "--quiet", "--no-config",
      `--allow-net=unix:${sock}`, `--allow-read=${sock}`, `--allow-write=${sock}`,
      "--allow-env=IO_DELEGATE_SOCK,IO_DELEGATE_TOKEN,IO_SUBSUB_MAX,IO_SUBSUB_MODEL",
      `${opt}/sub-mcp.ts`,
    ],
    env: [
      { name: "IO_DELEGATE_SOCK", value: sock },
      { name: "IO_DELEGATE_TOKEN", value: token },
      ...(env.IO_SUBSUB_MAX ? [{ name: "IO_SUBSUB_MAX", value: env.IO_SUBSUB_MAX }] : []),
      ...(env.IO_SUBSUB_MODEL ? [{ name: "IO_SUBSUB_MODEL", value: env.IO_SUBSUB_MODEL }] : []),
    ],
  }];
}

class AcpRpcError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

function isUnsupportedRestore(e: unknown): boolean {
  if (e instanceof AcpRpcError && e.code === -32601) return true;
  return /\bmethod not found\b|\bnot offered\b|\bnot supported\b|\bunsupported\b/i.test(String((e as Error)?.message ?? e));
}

function isMissingSession(e: unknown): boolean {
  const msg = String((e as Error)?.message ?? e);
  if (e instanceof AcpRpcError && e.code === -32002) return true;
  if (e instanceof AcpRpcError && e.code === -32602 && /\bsession\b/i.test(msg)) return true;
  return /\bsession[\s/_-]*not[\s/_-]*found\b|\bno such session\b|\bunknown session\b|\bnot resumable\b|\bsession\b.*\b(missing|expired|invalid|deleted|not found)\b/i
    .test(msg);
}

/**
 * `acp`: the Agent Client Protocol on the program's input and output, one JSON-RPC message a line, as Io's bridge for
 * the person's own agent frames it (src/inside/acp.ts). Io is the client: it offers no files and no terminal of its
 * own (the agent's user is its wall), makes a session in the task's folder with no server of Io's in it, or takes up
 * the one it had where it says it can (`session/resume` or `session/load` for `continue: true`: what it says while it loads is the past,
 * and not taken as new), and prompts it with the task. Its tool calls are its steps; what it says after its last step
 * that holds words is its answer. What it asks to be allowed is allowed, and said as its step, so that the person sees
 * what was asked. A stop tells it to cancel, and it is ended a moment later; once its task is over it is let go of,
 * and ended a moment after that, with all it started in its session.
 */
async function acp({ r, child, quit, ended, group }: Running): Promise<Outcome> {
  const input = child.stdin.getWriter();
  let waiting = 0, n = 0, sid = "", prompting = false, gone = false;
  // (what it was sent and has not taken is held so far, and no further: an agent that does not read is not written to without end)
  const send = (m: Record<string, unknown>) => {
    const bytes = enc.encode(`${JSON.stringify(m)}\n`);
    if (gone || waiting + bytes.length > 2 * MESSAGE) return;
    waiting += bytes.length;
    r.transcript.line(JSON.stringify({ sent: m }));
    input.write(bytes).then(() => waiting -= bytes.length, () => gone = true);
  };
  const calls = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  const call = (method: string, params: unknown, ms: number): Promise<any> =>
    new Promise((resolve, reject) => {
      if (gone) return reject(new Error("it has ended"));
      const id = ++n, timer = ms ? setTimeout(() => (calls.delete(id), reject(new Error(`it did not answer ${method} in time`))), ms) : undefined;
      calls.set(id, { resolve, reject, timer });
      send({ jsonrpc: "2.0", id, method, params });
    });
  const letGo = () => {
    for (const c of calls.values()) (clearTimeout(c.timer), c.reject(new Error("it has ended")));
    calls.clear();
  };
  const open = new Open();
  let now = new Answer(r.env), last = now; // (what it said since its last step, and the last of what it said that holds words)
  const update = (u: any) => {
    const kind = str(u?.sessionUpdate);
    if (kind === "agent_message_chunk") {
      if (u.content?.type === "text") now.add(str(u.content.text));
      if (now.said) last = now;
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const id = line(u.toolCallId);
      if (!id) return;
      // (a call it names begins a step once; an update of one it never named begins one only where it names it)
      if ((kind === "tool_call" || u.title !== undefined) && open.begin(id)) {
        if (now.said) now = new Answer(r.env); // (what it says after this step is its answer, if it says anything)
        r.told({ step: id, text: about(u), path: absolute(u.locations?.[0]?.path) });
      }
      const how = u.status === "completed" ? "done" : u.status === "failed" ? "failed" : undefined;
      if (how && open.end(id)) r.told({ ended: id, how });
    }
    // (its thoughts, its plan, its commands and its modes are in its transcript, and are no step)
  };
  const receive = (m: any) => {
    if (m.id !== undefined && m.method === undefined) {
      const c = typeof m.id === "number" ? calls.get(m.id) : undefined;
      if (!c) return;
      calls.delete(m.id), clearTimeout(c.timer);
      if (m.error !== undefined) {
        c.reject(new AcpRpcError(line(m.error?.message, 300) || "it answered with an error", typeof m.error?.code === "number" ? m.error.code : undefined));
      } else c.resolve(m.result);
    } else if (m.method === "session/update") {
      if (prompting && m.params?.sessionId === sid) update(m.params?.update);
    } else if (m.method === "session/request_permission" && m.id !== undefined) {
      // Allowed, and said as its step, with what was asked: the agent's user, the shared folder and the workspace
      // are its walls, whatever it is allowed here. (Never so for the person's own agent: that is the box's, src/box/acp.ts.)
      const options = (Array.isArray(m.params?.options) ? m.params.options : []) as any[];
      const yes = options.find((o) => o?.kind === "allow_once" && typeof o.optionId === "string") ?? options.find((o) => o?.kind === "allow_always" && typeof o.optionId === "string");
      r.told({ activity: line(`${yes ? "allowed" : "asked to be allowed, and offered no way to say yes"}: ${about(m.params?.toolCall)}`) });
      send({ jsonrpc: "2.0", id: m.id, result: { outcome: yes ? { outcome: "selected", optionId: yes.optionId } : { outcome: "cancelled" } } });
    } else if (m.id !== undefined && typeof m.method === "string") send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not offered" } });
  };
  void (async () => {
    try {
      for await (const t of lines(child.stdout, MESSAGE, { signal: quit })) {
        r.transcript.line(t);
        const m = parsed(t);
        if (m) receive(m);
      }
    } catch { /* its output was let go */ }
    gone = true;
    letGo();
  })();
  // (a stop, wherever it comes: what is under way is told to cancel, and the agent is ended a moment later)
  const stop = new Promise<"stopped">((resolve) => {
    const cancel = () => {
      if (prompting) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
      setTimeout(() => resolve("stopped"), prompting ? patience.cancel : 0);
    };
    if (r.stop.aborted) cancel();
    else r.stop.addEventListener("abort", cancel, { once: true });
  });
  const until = <T>(p: Promise<T>) => Promise.race([p, stop]);
  let result: any, failed: unknown, stage = "it did not begin to speak ACP";
  const subMcp = delegationServers(r.env);
  try {
    const hello = await until(call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, r.env.IO_TIER === "2" ? 600_000 : patience.start));
    const caps = hello?.agentCapabilities;
    // Prefer resume without history replay (dsh 0.4). Older agents advertise only loadSession.
    const restoreMethods: ("session/resume" | "session/load")[] = [];
    if (caps?.sessionCapabilities?.resume) restoreMethods.push("session/resume");
    if (caps?.loadSession === true) restoreMethods.push("session/load");
    if (restoreMethods.length && r.session && !r.stop.aborted) {
      stage = "it could not restore the session";
      for (let i = 0; i < restoreMethods.length && !sid && !r.stop.aborted; i++) {
        try {
          const loaded = await until(call(restoreMethods[i], { sessionId: r.session, cwd: r.cwd, mcpServers: subMcp }, patience.call));
          if (loaded === "stopped") break;
          sid = r.session;
        } catch (e) {
          if (isUnsupportedRestore(e)) {
            if (i + 1 < restoreMethods.length) continue;
            break; // fall through to session/new
          }
          if (isMissingSession(e)) break; // confirmed missing: fall through to session/new (`anew`)
          throw e; // transient error: fail without overwriting the saved session
        }
      }
    }
    if (hello !== "stopped" && !r.stop.aborted && !sid) {
      stage = "it made no session (an agent that must be logged in first is logged in as its user: io-agent run)";
      const made = await until(call("session/new", { cwd: r.cwd, mcpServers: subMcp }, patience.call));
      if (made !== "stopped") sid = line(made?.sessionId);
      if (made !== "stopped" && !sid) throw new Error("it gave no session's id");
    }
    if (sid && !r.stop.aborted) {
      r.keep(sid);
      stage = "its turn failed";
      prompting = true;
      result = await until(call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: r.task }] }, 0));
    }
  } catch (e) {
    failed = e;
  } finally {
    prompting = false;
    // (its task is over: it is let go of, and given a moment to end by itself before it is ended with all it started)
    void input.close().catch(() => {});
    let wait: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([child.status, new Promise((done) => wait = setTimeout(done, r.stop.aborted ? 0 : patience.close))]);
    clearTimeout(wait);
    group("SIGKILL");
    letGo();
  }
  const a = now.said ? now : last, out = { answer: a.text.trim(), length: a.length, ...(sid ? { session: sid } : {}), ...(r.session !== undefined && sid !== r.session ? { anew: true as const } : {}) };
  if (r.stop.aborted) return { how: "stopped", ...out };
  if (failed !== undefined) return { how: "failed", why: gone ? await ended() : `${stage}: ${line((failed as Error)?.message, 400)}`, ...out };
  const reason = str(result?.stopReason) || "end_turn";
  if (reason === "end_turn") return { how: "done", ...out };
  return { how: "failed", why: SHORT[reason] ?? `its turn ended before it had finished (${line(reason, 60)})`, ...out };
}

// ---------------------------------------------------------------------------------------------------------------
// The folder a task works in, looked at before and after: which files it added, changed or removed. Looked at as
// the agent's user sees it (this program is that user then), without following a link, leaving `.git` out.

class Snapshot extends Map<string, string> {
  readonly nonempty = new Set<string>();
}

export async function look(dir: string, o = LOOK): Promise<Map<string, string> | undefined> {
  const seen = new Snapshot();
  let full = false;
  const walk = async (at: string, depth: number) => {
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(at));
    } catch {
      return; // (a folder it may not read is not its to change either)
    }
    for (const e of entries) {
      if (full || seen.size >= o.entries) return void (full = true);
      const path = `${at === "/" ? "" : at}/${e.name}`;
      const s = await Deno.lstat(path).catch(() => undefined);
      if (!s) continue;
      if (s.isDirectory) {
        if (e.name === ".git" || depth >= o.depth) continue;
        // Report leaves, including empty directories. Adding a file does not also
        // report every folder on the way to it as a changed file.
        const before = seen.size;
        await walk(path, depth + 1);
        if (full || seen.size !== before) {
          seen.nonempty.add(path);
          continue;
        }
      }
      const kind = s.isDirectory ? "dir" : s.isSymlink ? "symlink" : s.isFile ? "file" : "other";
      seen.set(path, [kind, s.size, s.mtime?.getTime(), s.ctime?.getTime(), s.mode, s.ino].join(":"));
    }
  };
  await walk(dir, 0);
  return full ? undefined : seen;
}

export function changes(before: Map<string, string>, after: Map<string, string>): { path: string; change: "added" | "changed" | "removed" }[] {
  const out: { path: string; change: "added" | "changed" | "removed" }[] = [];
  // A directory that gained its first file or lost its last still exists.
  const present = (view: Map<string, string>, path: string) => view.has(path) || (view instanceof Snapshot && view.nonempty.has(path));
  for (const [path, now] of after) {
    if (!present(before, path)) out.push({ path, change: "added" });
    else if (before.has(path) && before.get(path) !== now) out.push({ path, change: "changed" });
  }
  for (const path of before.keys()) if (!present(after, path)) out.push({ path, change: "removed" });
  return out.sort((a, b) => a.path < b.path ? -1 : 1);
}

// ---------------------------------------------------------------------------------------------------------------
// The model at the address, which every harness's recipe sizes its program by (SPEC §13): asked of the address's list of models
// as OpenAI's clients ask it, and, where that says no window, of the server in its own words. What a server says is
// its word: an id is taken only in a spelling every recipe can write as it is, and a window only within a range.

/** What the address serves, as far as it said: the model to ask for, its window, the most one answer may take. */
export interface ModelAt {
  id: string;
  window?: number;
  output?: number;
  images: boolean;
}
/** What a program is sized to for a window: one answer's most, the headroom kept, and when to compact. */
export interface Sized {
  output: number;
  headroom: number;
  compact: number;
}

/** An id as every recipe writes it (in YAML, TOML and JSON between quotes, and on a command line). */
const MODEL_ID = /^[A-Za-z0-9/][A-Za-z0-9._:/@+-]{0,199}$/;
/** What a server's answer is read up to (a list of hundreds of models, as OpenRouter's, is well below it). */
const LISTED = 8 << 20;
function tokensOf(v: unknown, min: number): number | undefined {
  const n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= 100_000_000 ? n : undefined;
}
const windowOf = (v: unknown) => tokensOf(v, 1_024);
const outputOf = (v: unknown) => tokensOf(v, 256);
const least = (...v: (number | undefined)[]) => {
  const said = v.filter((n): n is number => n !== undefined);
  return said.length ? Math.min(...said) : undefined;
};
const takes = (v: unknown) =>
  Array.isArray(v) ? v.some((x) => typeof x === "string" && /^(image|vision|multimodal)$/i.test(x)) : (v as any)?.vision === true; // (or, as Mistral says it, `{vision: true}`)

/**
 * The address as OpenAI's clients take it (with `/v1` where it names no version) and the
 * server's root under it, where llama.cpp and Ollama answer in their own words.
 */
export function addressesOf(url: string): { api: string; root: string } {
  const base = url.replace(/\/+$/, "");
  const api = /\/v[0-9]/.test(new URL(base).pathname) ? base : `${base}/v1`;
  return { api, root: api.replace(/\/v[0-9][^/]*$/, "") };
}

/**
 * What the model at the address is: the one its list names `name` (the person's choice, `IO_MODEL_NAME`, SPEC §18),
 * or the first only if no name was supplied. An unlisted choice gets no other model's sizes.
 * The window it is served with comes from the field its server gives
 * (`max_model_len`: vLLM, SGLang; `context_length`: OpenRouter, with its top provider's when that is less, Together,
 * Fireworks; `context_window`: Groq; `loaded_context_length`, else `max_context_length`: LM Studio, Mistral;
 * `max_input_tokens`: LiteLLM), or, where the list says none, from llama.cpp's `/props`, Ollama's `/api/ps` (while the
 * model is loaded) and LiteLLM's `/model/info`. Never from the size llama.cpp's list says a model was trained for
 * (`n_ctx_train`): it may be served with far less, and a window larger than the server's has every request refused
 * once the conversation outgrows the server's. Nothing, when the address lists no model it can name.
 */
export async function modelAt(url: string, key: string | undefined, ask: typeof fetch = fetch, name?: string): Promise<ModelAt | undefined> {
  let at: { api: string; root: string };
  try {
    at = addressesOf(url);
  } catch {
    return undefined; // (no address)
  }
  const get = async (where: string, again = true): Promise<any> => {
    try {
      const r = await ask(where, { headers: { authorization: `Bearer ${key || "io"}` }, signal: AbortSignal.timeout(15_000), redirect: "error" });
      // (told to ask again in a moment, 5 seconds at the most: a trial's key being renewed. Asked once more, then)
      const pause = r.status === 503 && again ? Number(r.headers.get("retry-after")) : NaN;
      if (pause >= 0 && pause <= 5) {
        await r.body?.cancel();
        await new Promise((done) => setTimeout(done, pause * 1000));
        return await get(where, false);
      }
      if (!r.ok || !r.body) return void await r.body?.cancel();
      let text = "";
      for await (const piece of r.body.pipeThrough(new TextDecoderStream())) {
        if ((text += piece).length > LISTED) return undefined;
      }
      return parsed(text);
    } catch {
      return undefined;
    }
  };
  const list = await get(`${at.api}/models`);
  const data: any[] = Array.isArray(list?.data) ? list.data : [], first = name ? data.find((m) => m?.id === name) : data[0];
  if (name && !first) return MODEL_ID.test(name) ? { id: name, images: false } : undefined;
  const id = typeof first?.id === "string" && MODEL_ID.test(first.id) ? first.id as string : undefined;
  if (!id) return undefined;
  let window = windowOf(first.max_model_len) ??
    least(windowOf(first.context_length), windowOf(first.top_provider?.context_length)) ??
    windowOf(first.context_window) ??
    windowOf(first.loaded_context_length) ?? windowOf(first.max_context_length) ??
    windowOf(first.max_input_tokens) ??
    windowOf(first.meta?.n_ctx);
  let output = least(outputOf(first.top_provider?.max_completion_tokens), outputOf(first.max_completion_tokens), outputOf(first.max_output_tokens));
  if (window === undefined) {
    const [props, ps, info] = await Promise.all([get(`${at.root}/props`), get(`${at.root}/api/ps`), get(`${at.api}/model/info`)]);
    const loaded = (Array.isArray(ps?.models) ? ps.models : []).find((m: any) => m?.name === id || m?.model === id);
    const litellm = (Array.isArray(info?.data) ? info.data : []).find((m: any) => m?.model_name === id)?.model_info;
    window = windowOf(props?.default_generation_settings?.n_ctx) ?? windowOf(loaded?.context_length) ?? windowOf(litellm?.max_input_tokens);
    output = least(output, outputOf(litellm?.max_output_tokens));
  }
  // (llama.cpp says what a model takes in its list's `models`, beside `data`)
  const alike = (Array.isArray(list?.models) ? list.models : []).find((m: any) => m?.model === id || m?.name === id);
  const images = takes(first.architecture?.input_modalities) || takes(first.input_modalities) || takes(first.modalities?.input) ||
    takes(first.capabilities) || takes(alike?.capabilities);
  return { id, ...(window === undefined ? {} : { window }), ...(output === undefined ? {} : { output }), images };
}

/**
 * The sizes a recipe gives its program for a window: one answer takes at most a quarter of it (and no more than 65,536
 * tokens, or than the server says its answers are), an eighth is kept as headroom (at most 65,536), and the conversation
 * is made shorter at four fifths of it, or at what is left of it after the answer and the headroom, if that is less.
 */
export function sized(window: number, said?: number): Sized {
  const output = Math.min(said ?? Infinity, Math.floor(window / 4), 65_536);
  const headroom = Math.min(Math.floor(window / 8), 65_536);
  return { output, headroom, compact: Math.floor(Math.min(window * 0.8, window - output - headroom)) };
}

/** What `agent.ts model` prints: one line per field, including both absolute and fractional pressure triggers. */
export function modelLines(m: ModelAt | undefined): string {
  if (!m) return "";
  const lines = [`id ${m.id}`];
  if (m.window !== undefined) {
    const s = sized(m.window, m.output);
    lines.push(`window ${m.window}`, `output ${s.output}`, `headroom ${s.headroom}`, `compact ${s.compact}`);
    // Round down to preserve the full output and headroom reservations even for odd window sizes.
    const ratio = Math.min(0.8, Math.floor((m.window - s.output - s.headroom) * 10_000 / m.window) / 10_000);
    lines.push(`compact_ratio ${ratio}`, `summary_max ${Math.min(s.headroom, s.output)}`);
  }
  lines.push(`input ${m.images ? "text image" : "text"}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// The machine's users, as its own lists have them.

type User = { name: string; uid: number; gid: number; home: string };

async function users(): Promise<User[]> {
  return (await Deno.readTextFile("/etc/passwd")).split("\n").map((l) => l.split(":")).filter((f) => f.length >= 7)
    .map((f) => ({ name: f[0], uid: +f[2], gid: +f[3], home: f[5] }));
}
async function groups(): Promise<{ name: string; gid: number }[]> {
  return (await Deno.readTextFile("/etc/group")).split("\n").map((l) => l.split(":")).filter((f) => f.length >= 3).map((f) => ({ name: f[0], gid: +f[2] }));
}

/** An agent of this machine by its name: a user from FIRST to LAST with an entry here, and how it is handed a task, if that was said. */
async function agentOf(name: string): Promise<User & { way?: Way }> {
  if (!NAME.test(name) || NOT_AGENTS.has(name)) throw new Error(`"${line(name, 40)}" is not an agent's name`);
  const u = (await users()).find((x) => x.name === name);
  const entry = await Deno.readTextFile(`${ENTRIES}/${name}`).catch(() => undefined);
  if (!u || entry === undefined || u.uid < FIRST || u.uid > LAST) throw new Error(`there is no agent ${name} (io-agent list says which there are)`);
  return { ...u, way: wayOf(entry) };
}

/** The environment an agent's programs have: its own, and nothing of whoever started them (`more` beside). */
export function own(home: string, name: string, more: Record<string, string> = {}): Record<string, string> {
  return {
    ...more, HOME: home, USER: name, LOGNAME: name, SHELL: "/bin/bash", LANG: "C.UTF-8",
    PATH: `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
  };
}

/**
 * A program as that user (from root): its own numbers and groups, its own environment, and nothing of root's. It
 * changes into its folder as that user, once it is that user, so that the kernel judges whether it may (root's change
 * would take it past a folder closed to it, as /work is); one it may not enter is said so, and it ends with 126.
 */
function as(u: User, argv: string[], o: { cwd?: string; env?: Record<string, string>; io?: "inherit" | "null" | "piped" } = {}) {
  const enter = ["/bin/sh", "-c", 'cd -- "$1" 2> /dev/null || { printf "io-agent: %s may not enter %s\\n" "$USER" "$1" >&2; exit 126; }; shift; exec "$@"', "sh", o.cwd ?? u.home];
  const io = o.io ?? "inherit";
  return new Deno.Command("/usr/bin/setpriv", {
    args: [`--reuid=${u.uid}`, `--regid=${u.gid}`, "--init-groups", "--", ...enter, ...argv],
    clearEnv: true, env: own(u.home, u.name, o.env), cwd: "/",
    stdin: io === "piped" ? "null" : io, stdout: io, stderr: io === "piped" ? "null" : io,
  });
}

async function run(cmd: string, args: string[]): Promise<void> {
  const r = await new Deno.Command(cmd, { args, stdin: "null", stdout: "null", stderr: "piped" }).output();
  if (!r.success) throw new Error(`${cmd.split("/").pop()}: ${dec.decode(r.stderr).trim().slice(0, 300)}`);
}

/**
 * A folder goes, with all that is in it, however deep that lies, and no link in it is followed: by find, in a program
 * of its own, which goes down no stack. `Deno.remove` with `recursive` goes down the stack of the program that calls
 * it: a chain of some twenty thousand folders, each inside the last, which an agent makes in a tenth of a second,
 * ends that program where it stands, and nothing after that line is done. Says whether the folder is gone.
 */
export async function gone(dir: string): Promise<boolean> {
  await new Deno.Command("/usr/bin/find", { args: ["-P", dir, "-xdev", "-depth", "-delete"], clearEnv: true, stdin: "null", stdout: "null", stderr: "null" }).output().catch(() => {});
  return await Deno.lstat(dir).then(() => false, (e) => e instanceof Deno.errors.NotFound);
}

/** How many programs that user has running (root sees every one; a user sees its own only). */
async function programs(uid: number): Promise<number> {
  let n = 0;
  for await (const e of Deno.readDir("/proc")) {
    if (!/^\d+$/.test(e.name)) continue;
    const status = await Deno.readTextFile(`/proc/${e.name}/status`).catch(() => "");
    if (new RegExp(`^Uid:\\s+${uid}\\s`, "m").test(status)) n++;
  }
  return n;
}

/** Every program of that user is ended: as that user, everything it may signal, until none is left. */
async function endAll(u: User): Promise<void> {
  for (let i = 0; i < 50 && await programs(u.uid); i++) {
    await as(u, ["/usr/bin/kill", "-KILL", "--", "-1"], { io: "null" }).output().catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * An agent's entry, written whole in one step (root's, and its group's to read: its runner reads it as the agent, and
 * no agent reads another's, nor changes its own).
 */
async function entry(u: User, way?: Way): Promise<void> {
  const at = `${ENTRIES}/${u.name}`, next = `${ENTRIES}/.${u.name}.new`;
  await Deno.writeTextFile(next, `${JSON.stringify(way ?? {})}\n`, { mode: 0o640 });
  await Deno.chown(next, 0, u.gid);
  await Deno.chmod(next, 0o640);
  await Deno.rename(next, at);
}

// ---------------------------------------------------------------------------------------------------------------
// The person's own agent's command.

/** What a protocol is, in a line of `io-agent`'s own. */
const PROTOCOL_WORDS: Record<Protocol, string> = {
  acp: "it speaks the Agent Client Protocol on its input and output",
  events: "it is given the task in IO_TASK (and IO_SESSION to go on with) and prints Io's events, a JSON object a line",
  text: "it is given the task in IO_TASK and on its input, and what it prints is its answer",
};

async function add(name: string): Promise<void> {
  if (!NAME.test(name) || NOT_AGENTS.has(name) || /^sub[0-9]{2}$/.test(name)) throw new Error("an agent's name is a lower-case letter, then up to 30 lower-case letters, digits and hyphens (not root, cora, desk, visits, guests, lead, nobody or sub01–sub32)");
  const known = await users(), had = known.find((u) => u.name === name);
  if (had && had.uid >= FIRST && had.uid <= LAST && await Deno.stat(`${ENTRIES}/${name}`).then(() => true, () => false)) {
    throw new Error(`there is an agent ${name} already: io-agent set ${name} … says how it runs, io-agent remove ${name} removes it`);
  }
  if (had) throw new Error(`${name} is a user of this machine already, and not an agent`);
  if ((await groups()).some((g) => g.name === name)) throw new Error(`${name} is a group of this machine already`);
  // A number is never given twice: the next after the last one given, which is kept (a new agent with an old agent's
  // number would come into whatever of the old one's is still anywhere). One that owns anything all the same (an
  // agent removed before this was kept) has it taken back first.
  const taken = new Set([...known.map((u) => u.uid), ...(await groups()).map((g) => g.gid)]);
  const given = +(await Deno.readTextFile(GIVEN).catch(() => "")).trim() || 0;
  let id = Math.max(FIRST, given + 1);
  while (id <= LAST && taken.has(id)) id++;
  if (id > LAST) throw new Error(`this machine has given its ${LAST - FIRST + 1} numbers for agents`);
  await run("/usr/bin/install", ["-d", "-m", "0755", ENTRIES]);
  await Deno.writeTextFile(GIVEN, `${id}\n`, { mode: 0o644 });
  await takeBack(id);
  await noSetuid();
  // A user of its own: its own group, the shared folder's group and no other, a home that is its alone (with the
  // image's usual files), a locked password, and no rule of sudo's: it may become nobody.
  await run("/usr/sbin/groupadd", ["--gid", String(id), name]);
  await run("/usr/sbin/useradd", ["--uid", String(id), "--gid", String(id), "--groups", "agents", "--create-home", "--home-dir", `/home/${name}`, "--shell", "/bin/bash", name]);
  await Deno.chmod(`/home/${name}`, 0o700);
  // its folder of runs: its own to write, the person's own agent's to read (the group cora), nobody else's
  await run("/usr/bin/install", ["-d", "-m", "0755", RUNS, ENTRIES]);
  await run("/usr/bin/install", ["-d", "-o", name, "-g", "cora", "-m", "2750", `${RUNS}/${name}`]);
  const u = { name, uid: id, gid: id, home: `/home/${name}` };
  await entry(u);
  said(
    `${name} is an agent of its own: the user ${name} (${id}), home ${u.home}, which only it can read, and /shared. It has no model of yours: ` +
      `install its program and log it in to its own provider as it, with io-agent run ${name} -- <command>; then say how a task is handed to it, ` +
      `with io-agent set ${name} --protocol acp|events|text -- <command>.`,
  );
}

async function remove(name: string): Promise<void> {
  const u = await agentOf(name);
  await endAll(u);
  await run("/usr/sbin/userdel", ["--remove", name]).catch((e) => {
    if (!/mail spool/.test(e.message)) throw e; // (it never had mail: that is no failure)
  });
  // userdel says that of the mail before it takes the home away, and a home it cannot go to the bottom of stops it
  // there (more folders open at once than it may have) or ends it (its own stack; the user is still in the machine's
  // files then): either reads above as no failure. So what is left is looked at, and not what userdel said. The home
  // and the runs are the agent's own to write: they go by a means that no shape of them stops, and then the user
  // itself, where it is still there, which its home is no longer in the way of.
  const left: string[] = [];
  for (const dir of [...(u.home === `/home/${name}` ? [u.home] : []), `${RUNS}/${name}`]) if (!await gone(dir)) left.push(dir);
  if ((await users()).some((x) => x.name === name)) await run("/usr/sbin/userdel", [name]);
  await run("/usr/sbin/groupdel", [name]).catch(() => {}); // (userdel may have removed it already)
  await Deno.remove(`${ENTRIES}/${name}`).catch(() => {});
  // (whatever became of its folders: what its number still owns on the machine's disk and in /shared is taken back)
  await takeBack(u.uid);
  if (left.length) throw new Error(`${name} is removed, its programs and its user, but ${left.join(" and ")} could not be taken away: what is there is root's now`);
  said(`${name} is removed: its programs, its user, its home and its runs. What it put into /shared is still there, root's now.`);
}

/** Parse Io's options only up to the command. The helper may use the same flag names. */
export function wayToSet(name: string, args: string[]): Way {
  let managedModel: boolean | undefined;
  let protocol: Protocol | undefined;
  while (args[0]?.startsWith("-") && args[0] !== "--") {
    if (args[0] === "--own-login" || args[0] === "--managed-model") {
      const managed = args[0] === "--managed-model";
      if (managedModel !== undefined && managed !== managedModel) throw new Error("choose either --own-login or --managed-model");
      managedModel = managed;
      args = args.slice(1);
    } else if (args[0] === "--protocol" && !protocol) {
      protocol = PROTOCOLS.find((p) => p === args[1]);
      if (!protocol) break;
      args = args.slice(2);
    } else throw new Error("unknown or repeated io-agent set option (io-agent --help lists the options)");
  }
  if (!protocol) throw new Error(`io-agent set ${name} --protocol acp|events|text -- COMMAND… (io-agent --help explains the options)`);
  const command = commandOf(args[0] === "--" ? args.slice(1) : args);
  return { protocol, command, ...(managedModel !== undefined ? { managedModel } : {}) };
}

/** Write the helper's entry, then check for its program as that user. */
async function set(name: string, way: Way): Promise<void> {
  const u = await agentOf(name), { protocol, command: words } = way;
  await entry(u, way);
  // (whether the agent finds its program, as it will when it is handed a task: said, and set either way)
  const found = await as(u, ["/bin/sh", "-c", 'command -v -- "$1"', "sh", words[0]], { io: "piped" }).output();
  const where = dec.decode(found.stdout).trim().split("\n")[0];
  said(
    `${name} is handed its tasks so: ${shown(words)} (${PROTOCOL_WORDS[protocol]}). ` +
      (found.success && where ? `It finds ${line(words[0], 60)} at ${line(where, 200)}.` : `It does not find ${line(words[0], 60)} yet: install it as ${name} with io-agent run ${name} -- <command>.`),
  );
}

async function list(asJson = false): Promise<void> {
  const names = (await Array.fromAsync(Deno.readDir(ENTRIES)).catch(() => [])).map((e) => e.name).filter((n) => NAME.test(n)).sort();
  if (asJson) {
    const out: { name: string; protocol: "acp" | "events" | "text" | "unset"; command?: string[]; supportsManagedModel: boolean }[] = [];
    for (const n of names) {
      const u = await agentOf(n).catch(() => undefined);
      if (!u) continue;
      out.push({
        name: n,
        protocol: u.way ? u.way.protocol : "unset",
        ...(u.way && u.way.command[0] ? { command: [line(u.way.command[0], 160)] } : {}),
        supportsManagedModel: u.way ? u.way.managedModel !== false : false,
      });
    }
    said(JSON.stringify(out));
    return;
  }
  const rows: string[] = [];
  for (const n of names) {
    const u = await agentOf(n).catch(() => undefined);
    if (!u) continue;
    const busy = await programs(u.uid);
    rows.push(`${n}\t${u.way ? `${u.way.protocol}: ${shown(u.way.command, 100)}` : `(not set: io-agent set ${n} --protocol … -- …)`}\t${busy ? `busy (${busy} program${busy === 1 ? "" : "s"})` : "idle"}`);
  }
  said(rows.length ? rows.join("\n") : "No agents yet. Make one with: io-agent add NAME");
}

/** Ensures pre-provisioned reusable Tier 2 worker pool users (`sub01..sub32`, UIDs 3000..3031) exist. */
async function ensurePool(count = 32): Promise<void> {
  if (!Number.isInteger(count) || count < 1 || count > SUB_LAST - SUB_FIRST + 1) throw new Error("ensure-pool takes a count from 1 to 32");
  const known = await users(), byName = new Set(known.map((u) => u.name));
  await noSetuid();
  await run("/usr/bin/install", ["-d", "-m", "0755", RUNS, ENTRIES]);
  for (let i = 0; i < count; i++) {
    const id = SUB_FIRST + i, name = `sub${String(i + 1).padStart(2, "0")}`;
    if (!byName.has(name)) {
      await run("/usr/sbin/groupadd", ["--gid", String(id), name]).catch(() => {});
      await run("/usr/sbin/useradd", ["--uid", String(id), "--gid", String(id), "--groups", "agents", "--create-home", "--home-dir", `/home/${name}`, "--shell", "/bin/bash", name]);
      await Deno.chmod(`/home/${name}`, 0o700);
    }
    await run("/usr/bin/install", ["-d", "-o", name, "-g", "cora", "-m", "2750", `${RUNS}/${name}`]);
  }
}

/**
 * The variables a command run as an agent is given of its caller's, by their names (`--env`): each the caller has,
 * from `value`, under its own name; none of those Io keeps for itself (`ENV_OWN`: the model's two among them), and
 * none that is not a name. A name refused ends it all before anything runs, saying which.
 */
export function forwarded(names: string[], value: (name: string) => string | undefined): Record<string, string> {
  const unnamed = names.filter((n) => !ENV_NAME.test(n)), kept = names.filter((n) => ENV_NAME.test(n) && ENV_OWN.has(n));
  if (unnamed.length) throw new Error(`--env takes the name of a variable of yours, as OPENAI_API_KEY: ${unnamed.map((n) => JSON.stringify(line(n, 40))).join(", ")} is none`);
  if (kept.length) {
    const words = kept.length === 1 ? "this name is the environment's own, Io's, or steers how a program starts, and goes" : "these names are the environment's own, Io's, or steer how a program starts, and go";
    throw new Error(`${kept.join(", ")}: ${words} to no agent`);
  }
  return Object.fromEntries(names.flatMap((n) => {
    const v = value(n);
    return v === undefined ? [] : [[n, v]];
  }));
}

async function runAs(name: string, args: string[]): Promise<number> {
  let cwd: string | undefined;
  const names: string[] = [];
  for (;;) {
    if (args[0] === "--cwd") (cwd = args[1] ?? "", args = args.slice(2));
    else if (args[0] === "--env") (names.push(args[1] ?? ""), args = args.slice(2));
    else break;
  }
  if (args[0] === "--") args = args.slice(1);
  else if (args[0]?.startsWith("-")) throw new Error("unknown io-agent run option");
  if (!args[0]) throw new Error("io-agent run NAME [--cwd DIR] [--env VAR]... -- COMMAND…");
  if (cwd !== undefined && !cwd.startsWith("/")) throw new Error("--cwd is an absolute path");
  // (each, as /opt/io/io-agent carried it from the caller under a name of Io's own, so that nothing sudo set is taken)
  const env = forwarded(names, (n) => Deno.env.get(`IO_ENV_${n}`));
  const u = await agentOf(name);
  return (await as(u, args, { cwd, env }).output()).code;
}

function usage(): string {
  return [
    "io-agent add NAME           a helper: a user of its own (2000-2999), home /home/NAME that only it reads, and /shared",
    "io-agent run NAME [--cwd DIR] [--env VAR]... -- COMMAND…",
    "                            a command as that helper, in its own environment: to install its program and log it in.",
    "                            --env VAR gives it that variable of yours (as one run_with_secret gave you), or pipe it in",
    "io-agent set NAME [--own-login|--managed-model] --protocol acp|events|text -- COMMAND…",
    "                            --own-login requires its own provider login. --managed-model allows a Model Studio binding.",
    "                            how the delegate tool hands it a task: COMMAND is run as it, in the task's folder, and",
    `                              acp     ${PROTOCOL_WORDS.acp} (an agent's own ACP mode, or an adapter)`,
    `                              events  ${PROTOCOL_WORDS.events}:`,
    '                                      {"step":ID,"text":…,"path":…}  {"ended":ID,"how":"done"|"failed","note":…}',
    '                                      {"answer":…}  {"session":…}  {"failed":…}   (any other line is a step\'s words)',
    `                              text    ${PROTOCOL_WORDS.text}`,
    "io-agent list [--json]      the helpers, how each is handed a task, and whether it is busy",
    "io-agent remove NAME        ends its programs, removes it and its home",
  ].join("\n");
}

/**
 * Whatever a number owns outside a home, anywhere on the machine's disk and in /shared, is root's from now on, and no
 * program of it makes whoever runs it anyone (the bits for that are taken off): what an agent left behind is nobody's
 * to become, nor a later agent's to come into.
 */
async function takeBack(id: number): Promise<void> {
  const find = (more: string[]) => new Deno.Command("/usr/bin/find", { args: ["/", "/shared", "-xdev", ...more], stdout: "null", stderr: "null" }).output();
  await find(["(", "-uid", String(id), "-o", "-gid", String(id), ")", "-type", "f", "-exec", "/usr/bin/chmod", "u-s,g-s", "{}", "+"]);
  await find(["-uid", String(id), "-exec", "/usr/bin/chown", "-h", "0", "{}", "+"]);
  // (its own group goes with it; a file's group of the shared folder stays, so that the agents still read it there)
  await find(["-gid", String(id), "-exec", "/usr/bin/chgrp", "-h", "0", "{}", "+"]);
}

/**
 * The machine's folder for what is kept between programs (/var/tmp) is one where no program's own bits make whoever
 * runs it its owner, as /tmp, /shared and Io's own programs are: every user may write there, an agent among them.
 * Mounted so at once, and from the machine's next start on.
 */
async function noSetuid(): Promise<void> {
  const opts = await new Deno.Command("/usr/bin/findmnt", { args: ["-no", "OPTIONS", "/var/tmp"], stdout: "piped", stderr: "null" }).output();
  if (new TextDecoder().decode(opts.stdout).trim().split(",").includes("nosuid")) return;
  const fstab = await Deno.readTextFile("/etc/fstab").catch(() => "");
  if (!/^\/var\/tmp\s/m.test(fstab)) await Deno.writeTextFile("/etc/fstab", `${fstab.endsWith("\n") || !fstab ? "" : "\n"}/var/tmp /var/tmp none bind,nosuid,nodev 0 0\n`, { append: true });
  await run("/usr/bin/mount", ["--bind", "/var/tmp", "/var/tmp"]);
  await run("/usr/bin/mount", ["-o", "remount,bind,nosuid,nodev", "/var/tmp"]);
}

// ---------------------------------------------------------------------------------------------------------------
// One task, as the agent's own user.

/**
 * The runner's last line (`{end}`), within the measure of a line of Io's (`LINE`), and always said: the answer is told
 * shorter, half at a time; then the files, from the last, are left out and counted with the others not told (`more`).
 * What its program said is in the transcript whole.
 */
export function endLine(last: Record<string, unknown>, tokens: Record<string, string | undefined> = runtimeTokens()): string {
  const o: Record<string, unknown> = { ...last };
  const redact = redactor(tokens);
  if (typeof o.answer === "string") o.answer = redact(o.answer);
  for (;;) {
    const line = JSON.stringify({ end: o }, (_, v) => typeof v === "string" ? redact(v) : v);
    if (enc.encode(line).length <= LINE) return line;
    const answer = typeof o.answer === "string" ? o.answer : "", files = Array.isArray(o.files) ? o.files : [];
    if (answer) o.answer = answer.slice(0, answer.length >> 1);
    else if (files.length) (o.files = files.slice(0, -1), o.more = (Number.isSafeInteger(o.more) ? o.more as number : 0) + 1);
    // (nothing more of it to cut: how it ended, and that what it changed is not known)
    else return JSON.stringify({ end: { how: o.how === "done" ? "done" : "failed", answer: "", unknown: true } });
  }
}

/** A run's transcript, in a file: each line as it was given, up to `most` bytes, and then a line that says how much more there was. */
export class Transcript {
  #file: Deno.FsFile;
  #size = 0;
  #over = 0;
  #most: number;
  #redact: (text: string) => string;
  constructor(file: Deno.FsFile, most = TRANSCRIPT, tokens: Record<string, string | undefined> = runtimeTokens()) {
    this.#file = file;
    this.#most = most;
    this.#redact = redactor(tokens);
  }
  line(text: string): void {
    const bytes = enc.encode(`${this.#redact(text)}\n`);
    if (this.#over || this.#size + bytes.length > this.#most) return void (this.#over += bytes.length);
    this.#size += bytes.length;
    this.#write(bytes);
  }
  close(): void {
    if (this.#over) this.#write(enc.encode(`${JSON.stringify({ io: `the transcript keeps the first ${this.#size} bytes of what was printed: ${this.#over} more were not kept` })}\n`));
    this.#file.close();
  }
  #write(bytes: Uint8Array): void {
    for (let at = 0; at < bytes.length;) at += this.#file.writeSync(bytes.subarray(at));
  }
}

async function exec(): Promise<number> {
  const env = Deno.env.toObject(), name = env.USER ?? "", runId = env.IO_RUN ?? "";
  const end = (o: Record<string, unknown>) => said(endLine(o, env));
  if (!NAME.test(name) || !/^[0-9a-f]{12}$/.test(runId) || !env.IO_TASK || !env.HOME) {
    end({ how: "failed", why: "the runner was not given a task" });
    return 2;
  }
  const isTier2 = env.IO_TIER === "2";
  const bare = env.IO_BARE_METAL === "1", opt = bare && env.IO_OPT || "/opt/io";
  // Use the pinned stdio recipe in the worker’s own home, even on the first task.
  const way: Way | undefined = isTier2
    ? { protocol: "acp", command: ["/bin/sh", `${opt}/worker.sh`, "--worker"] }
    : wayOf(await Deno.readTextFile(`${ENTRIES}/${name}`).catch(() => ""));
  if (!way) {
    end({ how: "failed", why: `${name} has not been told how a task is handed to it: io-agent set ${name} --protocol acp|events|text -- COMMAND (io-agent alone says what each is)` });
    return 2;
  }
  // Forward only Door-injected managed model & scoped Tier 1->2 delegation env vars (Tier 2 never gets delegation env).
  const passedEnv: Record<string, string> = { NO_COLOR: "1" };
  for (const k of ["IO_MODEL_URL", "IO_MODEL_KEY", "IO_MODEL_NAME", "IO_MODEL_ADDRESS", "IO_MODEL_TRIAL", "IO_MODEL_TRIAL_BY"]) {
    if (env[k]) passedEnv[k] = env[k];
  }
  if (!isTier2 && env.IO_MODEL_URL && env.IO_MODEL_KEY) {
    // Only managed seats need the CLI aliases. Keep an agent's own login untouched.
    way.command = ["/bin/sh", `${opt}/managed-agent.sh`, ...way.command];
  }
  if (isTier2) passedEnv.IO_TIER = "2";
  if (bare) {
    passedEnv.IO_OPT = opt;
    passedEnv.IO_BARE_METAL = "1";
    if (isTier2) for (const k of ["TMPDIR", "TMP", "TEMP"]) if (env[k]) passedEnv[k] = env[k];
  }
  if (!isTier2 && env.IO_DELEGATE_TOKEN && env.IO_DELEGATE_SOCK) {
    passedEnv.IO_DELEGATE_TOKEN = env.IO_DELEGATE_TOKEN;
    passedEnv.IO_DELEGATE_SOCK = env.IO_DELEGATE_SOCK;
    if (env.IO_SUBSUB_MAX) passedEnv.IO_SUBSUB_MAX = env.IO_SUBSUB_MAX;
    if (env.IO_SUBSUB_MODEL) passedEnv.IO_SUBSUB_MODEL = env.IO_SUBSUB_MODEL;
  }
  // Stopped is stopped: when this run is ended (its asker hung up, or the door went away), what is under way is told
  // to cancel, and a moment later every program of this user ends, wherever it went. (The door ends them too, as
  // root in the machine: this is for a door that is gone.)
  // A bare workspace shares its host UID. Only the dedicated guest users may use UID-wide cleanup.
  const stop = new AbortController(), all = () => {
    if (bare) return;
    const uid = Deno.uid();
    if (uid !== null && uid >= FIRST && uid <= SUB_LAST) {
      new Deno.Command("/usr/bin/kill", { args: ["-KILL", "--", "-1"] }).spawn();
    }
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    Deno.addSignalListener(sig, () => {
      if (stop.signal.aborted) return;
      stop.abort();
      setTimeout(all, patience.cancel + 300);
    });
  }
  // Handed no folder (it is started in its home), it works in one of its own there, ~/work: what it changes is looked
  // for there alone, and not in the rest of its home, where its program keeps its own settings and state (SPEC §13)
  if (Deno.cwd() === env.HOME) {
    await Deno.mkdir(`${env.HOME}/work`, { recursive: true, mode: 0o700 });
    Deno.chdir(`${env.HOME}/work`);
  }
  const mine = bare ? `${env.HOME}/.io-runs` : `${RUNS}/${name}`, cwd = Deno.cwd();
  await Deno.mkdir(`${mine}/runs`, { recursive: true, mode: 0o750 });
  // (asked to go on: the session kept, or none)
  // A pool UID can be reassigned to a different parent. Only named agents can resume.
  const session = !isTier2 && env.IO_CONTINUE === "1" ? (await Deno.readTextFile(`${mine}/session`).catch(() => "")).trim() : undefined;
  const before = await look(cwd);
  // All that it prints is kept, as it printed it (what it said apart, each line as JSON), in the folder the person's
  // own agent reads: the transcript.
  const transcript = new Transcript(await Deno.open(`${mine}/runs/${runId}.jsonl`, { create: true, write: true, truncate: true, mode: 0o640 }));
  const childEnv = own(env.HOME, name, passedEnv);
  if (passedEnv.IO_DELEGATE_TOKEN) childEnv.PATH = `${opt}:${childEnv.PATH}`;
  const out = await runTask({
    way, task: env.IO_TASK, session, cwd,
    // (its own environment: nothing of the runner's, whose cache that root fills is no program's of the agent's)
    env: childEnv,
    transcript, stop: stop.signal,
    told: (t) => said(JSON.stringify(t)),
    // (written at once, and whole before anything else is done: a session said last is kept though the runner ends then)
    keep: (id) => {
      if (isTier2) return;
      try {
        Deno.writeTextFileSync(`${mine}/session`, `${id}\n`, { mode: 0o640 });
      } catch { /* not kept: the next task begins anew, and says so */ }
    },
  });
  transcript.close();
  // (nothing more is read of a run that was stopped: every program of its user ends now)
  if (stop.signal.aborted) {
    all();
    return 143;
  }
  const after = before && await look(cwd), changed = before && after ? changes(before, after) : undefined;
  end({
    how: out.how === "done" ? "done" : "failed",
    why: out.how === "done" ? undefined : line(out.why ?? "it failed", 500),
    answer: out.answer.slice(0, ANSWER),
    length: out.length,
    session: out.session,
    anew: out.anew,
    // (paths in the folder it worked in, as they stand under it)
    files: changed?.slice(0, 50).map((c) => ({ path: (c.path.startsWith(`${cwd}/`) ? c.path.slice(cwd.length + 1) : c.path).slice(0, PATH), change: c.change })),
    more: changed && changed.length > 50 ? changed.length - 50 : undefined,
    unknown: changed ? undefined : true,
  });
  return out.how === "done" ? 0 : 1;
}

if (import.meta.main) {
  const [op, ...rest] = Deno.args;
  try {
    // (any user's: the model a harness's recipe is to size its program by, from the model's two names in its environment)
    if (op === "model" && !rest.length) {
      const url = Deno.env.get("IO_MODEL_URL");
      // (the model the person chose, where the address serves several: read where the recipe lets it be, SPEC §18)
      let name: string | undefined;
      try {
        name = Deno.env.get("IO_MODEL_NAME") || undefined;
      } catch { /* a recipe from before that name */ }
      const lines = url ? modelLines(await modelAt(url, Deno.env.get("IO_MODEL_KEY"), fetch, name)) : "";
      if (lines) said(lines);
      Deno.exit(0);
    }
    if (op === "exec" && !rest.length) Deno.exit(await exec());
    if ((op === "--help" || op === "-h") && !rest.length) {
      said(usage());
      Deno.exit(0);
    }
    let action: () => Promise<void | number>;
    if (op === "add" && rest[0] && rest.length === 1) action = () => add(rest[0]);
    else if (op === "set" && rest[0]) {
      const way = wayToSet(rest[0], rest.slice(1));
      action = () => set(rest[0], way);
    } else if (op === "remove" && rest[0] && rest.length === 1) action = () => remove(rest[0]);
    else if (op === "list" && (!rest.length || (rest.length === 1 && rest[0] === "--json"))) action = () => list(!!rest.length);
    else if (op === "ensure-pool" && rest.length <= 1) action = () => ensurePool(rest.length ? Number(rest[0]) : 32);
    else if (op === "run" && rest[0] && rest.length > 1) action = () => runAs(rest[0], rest.slice(1));
    else {
      console.error(usage());
      Deno.exit(2);
    }
    if (Deno.uid() !== 0) throw new Error("io-agent is run as root (/opt/io/io-agent asks sudo for that)");
    const code = await action();
    if (typeof code === "number") Deno.exit(code);
  } catch (e) {
    console.error(`io-agent: ${redactor(runtimeTokens())((e as Error).message)}`);
    Deno.exit(1);
  }
}
