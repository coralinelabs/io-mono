// Fundamental 3: the log. Append-only, hash-chained entries; state is a fold. A box keeps two:
//   box   everything a key signs: who the devices, guests and visits are, and what the devices allowed (decisions,
//         windows). Every entry after the first is a statement, valid only if its signer is in at exactly that point.
//   chat  what was said and done: messages, activity, requests for the host, and what the door did about them (its
//         results, which the door signs); what became of each step an agent took. Nothing in it carries authority.
// Each log checks out by itself; what may run is read from the two together, and the door decides that alone.
// The same code runs on the box (to accept entries), on devices (to check what the box shows them), in the door and
// in the sudo helper. The rules use no clock: the same records always fold to the same state.
import { b64, CONTROL, hash2, unb64, UNSEEN, utf8 } from "./bytes.ts";
import { encodeTuple, SIZE } from "./suite.ts";
import { checkBox, checkPublic, HASH, ID, isPublic, type Identity, idOf, type Public, sameKey, SIG, sign, verify } from "./keys.ts";

export type Author =
  | { kind: "you"; device: string } // one of your devices
  | { kind: "computer" } // the computer's own key, at the computer: it lets devices in and out, and nothing else
  | { kind: "agent"; name: string } // an agent in this box's sandbox: "lead", or a worker "lead/tests"
  | { kind: "guest"; box: string; agent: string } // another box's agent, invited
  | { kind: "box" }; // the box itself: its notes, and the door's results

export type Outcome = "ran" | "failed" | "timeout" | "stopped" | "interrupted";

/** "you": scripts that run as the person; "sudo": as root, through the sudo helper. */
export type GrantLevel = "you" | "sudo";
/** Which key a model is stated with (SPEC §18): absent, none. */
export type ModelKey = { secret: string; request: string } | { seal: string; hash: string } | { kept: true };
/**
 * A model's address as Io takes one (SPEC §14): `http://` or `https://`, a host (a name, or an address, an IPv6 one in
 * brackets), a port if it has one, and a path; or a local Unix domain socket `unix:///abs/path.sock[:/prefix]`;
 * no user, no query, no fragment. In a statement it has no slash at its end.
 */
export const MODEL_URL =
  /^(?:https?:\/\/(?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*)?|unix:\/\/(?:[a-z0-9][a-z0-9._-]{0,63}|\/[A-Za-z0-9._/-]{1,106})(?::\/[A-Za-z0-9._~!$&'()*+,;=@/-]*)?)$/;

/**
 * Parses a named local Unix-domain-socket model URL (`unix://NAME` or `unix://NAME:/v1`) resolved inside `$M/models`.
 */
export function parseNamedUnixModelUrl(url: string): { name: string; path: string } | null {
  const m = /^unix:\/\/([a-z0-9][a-z0-9._-]{0,63})(?::(\/[A-Za-z0-9._~!$&'()*+,;=@/-]*))?$/.exec(url);
  if (!m || m[1].includes("..")) return null;
  const path = m[2] ?? "";
  if (path.includes("//") || path.split("/").some((part) => part === "." || part === "..")) return null;
  return { name: m[1], path: path.replace(/\/$/, "") };
}

/**
 * Parses a local Unix-domain-socket model URL (`unix:///path/to/sock` or `unix:///path/to/sock:/v1`).
 * Rejects path traversal (`..`), repeated slashes (`//`), percent-encoding, and paths exceeding `sun_path` (107 bytes).
 */
export function parseUnixModelUrl(url: string): { socket: string; path: string } | undefined {
  if (!url.startsWith("unix:///")) return undefined;
  const rest = url.slice("unix://".length);
  const sep = rest.indexOf(":");
  const socket = sep < 0 ? rest : rest.slice(0, sep);
  const path = sep < 0 ? "" : rest.slice(sep + 1).replace(/\/+$/, "");
  if (
    !socket.startsWith("/") || socket.length > 107 || socket.includes("//") ||
    !/^\/[A-Za-z0-9._/-]+$/.test(socket) || socket.split("/").some((p) => p === "." || p === "..")
  ) return undefined;
  if (
    path !== "" && (
      !path.startsWith("/") || path.includes("//") ||
      !/^\/[A-Za-z0-9._~!$&'()*+,;=@/-]*$/.test(path) || path.split("/").some((p) => p === "." || p === "..")
    )
  ) return undefined;
  return { socket, path };
}
/**
 * A model's address as a person wrote it (`192.168.2.5:18000`, `localhost:11434`, `api.example.com/v1`, or a whole
 * `http(s)://` one) as Io asks it (SPEC §18): without the slashes at its end, and, written with no scheme, given
 * `http://` only where its host as written is this computer or the person's own network (`localhost`, a name in
 * `.local`, `[::1]`, or an IPv4 address of four decimal numbers in 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16 or
 * 100.64/10), `https://` everywhere else, whatever its port: a name that begins with such digits is out on the
 * internet, and a guess never sends what the agent asks, or the model's key, there in the clear. Text with another
 * scheme, or with a character no address has, is given back trimmed, for MODEL_URL to refuse.
 */
export function normalizeModelUrl(raw: string): string {
  const s = raw.trim().replace(/\/+$/, "");
  if (!s || s.length > 2000 || /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /[\s\\<>'"`]/.test(s)) return s;
  const host = (s.split("/")[0] ?? "").replace(/:[0-9]{1,5}$/, "").toLowerCase();
  const four = /^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$/.exec(host)?.slice(1).map(Number);
  const [a, b] = four?.every((n) => n <= 255) ? four : [-1, -1];
  const own = host === "localhost" || host === "[::1]" || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.local$/.test(host) || a === 127 || a === 10 ||
    a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 169 && b === 254 || a === 100 && b >= 64 && b <= 127;
  return `${own ? "http" : "https"}://${s}`;
}
/** What an address was when it was looked at: `public`, `unix`, or the one address it had (IPv4 in its one spelling, IPv6 in lowercase). */
export const MODEL_AS = /^(?:public|unix|(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}|[0-9a-f:]{2,39})$/;
/** How long a window may stay open: an hour for scripts as you, a quarter of an hour for sudo. */
export const GRANT_MINUTES: Record<GrantLevel, number> = { you: 60, sudo: 15 };

export type Body =
  // ---- the box log ----
  // `v`: the revision of these rules the records follow. `root`: the computer's own key (the box's id is its id).
  // `box`: the key the daemon answers the network with, and `cert`: the computer's key vouching for it.
  | { type: "genesis"; v: number; root: Public; box: Public; cert: string }
  // who is in. `after`: the entry that last changed who is in, as the signer saw it: nothing is added or removed
  // against a list the signer did not have
  | { type: "device.add"; key: Public; name: string; after: string; requestId?: string }
  // `keep`: devices the removed one let in that stay. Whoever signs this and stays vouches for them from now on; a
  // signer that keeps itself, and whatever a device keeps as it signs itself out, is on its own
  // (no `after`: a removal fits any later list, so nothing a device does to the list can outrun its own removal)
  | { type: "device.remove"; id: string; keep?: string[] }
  // another box's agent may join the chat. `box`: that box's id; `key`: the key it answers and calls with (the device
  // that signs this has checked that the box's own key vouches for it); `from`: the first chat entry it sees
  | { type: "guest.add"; box: string; key: Public; agent: string; from: number; after: string }
  | { type: "guest.remove"; box: string; agent: string; after: string }
  // ...and where your own agents may go: one of yours joins another box's chat (that box must invite it too)
  | { type: "visit.add"; box: string; key: Public; agent: string; relay: string; after: string }
  | { type: "visit.remove"; box: string; agent: string; after: string }
  // the computer moves its records to a later revision of these rules (signed by its own key, never by a device).
  // Of such an entry these rules read `v` and nothing else: the rest belongs to the rules it names
  | { type: "rules"; v: number }
  // what a device allows. `request`: the hash of the request's entry in the chat (so it covers the exact script, where
  // it runs and for how long, and everything said before it). `at`: when the device signed, in the door's time: the
  // door's clock as the device last heard it from the door itself (a checkpoint), plus the time passed since.
  // A yes may open a window: scripts at that level asked for after the request `after` (the last one the device had
  // seen: the window's own, or a later one) run without asking until `until` (the door's time, like `at`).
  // `list`: who was in when the device signed (the entry that last changed that, as in `after` of a statement about the
  // list): a window opens only against the list its device saw.
  // `time`: the door's running time as it last told this device (signed by the door): what the door goes by to know
  // how old a yes is at most. `at` and `until` are times of day, for people; a window's length is their difference.
  | { type: "decide"; request: string; run: boolean; at: number; time: Running; grant?: { level: GrantLevel; until: number; after: string; list: string } }
  // ends a window early. A window is named by the request whose approval opened it
  | { type: "revoke"; request: string }
  // (rules 5) names the box's model (SPEC §18): the person's press. `n`: the number of this choice, one more than the
  // one in effect (the door's to judge). `to`: `trial`, or the address exactly as the door will ask it. With an
  // address: the model's `name`; its `key` (none; a kept secret, by its name and the request it was sealed for; a
  // seal, by its request id and the hash of its sealed bytes; or the one the choice in effect has); and `as`, what
  // the address was when it was looked at: `public`, or the one address it had (the gateway keeps to it). `ask`: the
  // agent's card this press was on. `at` and `time` as a decision's; `after` as a statement's about who is in.
  | { type: "model"; n: number; to: string; name?: string; key?: ModelKey; as?: string; ask?: string; at: number; time: Running; after: string }
  // (rules 6) resets the conversation chain to a fresh origin derived from this entry's hash, signed by the computer's
  // own key alone (`io unlock --forget-history`). Paired devices, Door, and RootDoor all observe this entry in box.log
  // and cleanly transition to the new chat epoch instead of failing with a history-fork error.
  | { type: "history.reset"; n: number; after: string; at: number }
  // ---- the chat log ----
  // `ref`: a mark the sending device chose, so that a message sent again after a lost connection is not said twice
  | { type: "say"; text: string; to?: string[]; ref?: string }
  | { type: "activity"; text: string; path?: string } // path: the file the step was about, in the sandbox
  | { type: "stop"; target: string }
  | { type: "request"; command: string; cwd?: string; timeout?: number; sudo?: true; ref?: string }
  // The door's own entries, each signed by it with the computer's key (the box only stores them). `at`: the door's
  // clock. A start: the door has recorded the start of this script and runs it now; `head` is the last entry of the
  // box log it had verified then (so anyone can tell what it knew: a removal before that entry, it had seen).
  | { type: "start"; request: string; at: number; head: string; grant?: string }
  // The door would not run it, and why, in Io's own sentence: an approval that came too late, a window that had
  // closed. `over`: the request is finished by this (it had an approval of its own, or root would not run it): the
  // door never runs it, and nothing of the door's follows. Without it the request waits for a decision again.
  | { type: "declined"; request: string; why: string; at: number; over?: true }
  // What the door did. `interrupted`: the door was stopped between recording the start and recording an end; the
  // script may have run in part, in whole or not at all, and is never run again. `output` is what the script
  // printed and nothing else; what the door has to say about it is in fields of its own: `bytes` (how much there
  // was, when not all of it is kept), `left` (something the script started was still running when its shell ended),
  // `lost` (the door was restarted before the output was kept: the outcome is from its own record), `note` (the
  // door's own sentence about the run: why it could not be started, why not everything it started could be ended).
  | {
    type: "result";
    request: string;
    outcome: Outcome;
    at: number;
    exit?: number;
    output?: string;
    ms?: number;
    bytes?: number;
    left?: true;
    lost?: true;
    note?: string;
    grant?: string; // it ran under this window (named by the window's request), not a decision of its own
  }
  // ---- what an agent of this box asks the person (none of it carries authority: it is conversation) ----
  // One to four questions on one card, each with what may be picked (`multiple`: more than one of them). The card is
  // open until it is answered, the person says something, it or its agent is stopped, or the same agent asks the
  // next thing.
  | { type: "question"; questions: Question[] }
  // What one of the person's devices picked: for each question of the card, places among its options, from 0.
  | { type: "answer"; question: string; picked: number[][] }
  // A secret is asked for, by name, and what for. With `host` it is bound: only ever added to requests for that host
  // (beneath `prefix`), outside the sandbox, sent the way `auth` says. Without, it is put into the environment of
  // commands the agent runs with it. The person types it on a device, which seals it for the door: no entry holds it.
  | { type: "secret"; name: string; purpose: string; host?: string; prefix?: string; auth?: "bearer" | "basic" | "header"; user?: string; header?: string }
  // The door keeps a value for that secret, sealed by `device`: the daemon's word that the door said so (what the
  // door keeps is the door's to say, in its own signed list).
  | { type: "kept"; secret: string; device: string }
  // The person's own agent asks for the box's model to be set (SPEC §18): a card on the person's devices, where the
  // press is. `to`: `trial` or an address; `secret`: the name of the kept secret its key is; `as`: what the door's
  // look found the address to be. And the daemon's word that the door made what the card asked for, by a statement
  // `device` signed.
  | { type: "model.ask"; to: string; name?: string; secret?: string; as?: string }
  | { type: "model.set"; ask: string; device: string }
  // ---- what became of an agent's work (conversation as well: the daemon's word, from what a harness reports) ----
  // A step whose end will be said: it is running from here until an `ended` of the same agent names it. (An
  // `activity` is a step of which no end is said: it is never running, and nothing is known of how it ended.)
  | { type: "step"; text: string; path?: string }
  // How a step of that agent ended (`of`: the step's hash); or that a message of its was cut off (`of`: that `say`'s
  // hash, `how`: `stopped` or `failed`). `note`: the box's few words more, such as an exit code.
  | { type: "ended"; of: string; how: Ended; note?: string }
  // A turn of that agent ended in an error, or something it was given was not read: `text` is Io's own sentence for
  // what failed, `quote` a short part of what the agent's software or its model said about it.
  | { type: "failed"; text: string; quote?: string };

/**
 * How a step ended: it did what it was to do; it failed (its tool said so, or its command's exit code did); it was
 * stopped; or the box lost sight of it (the agent's software went away, or the box was started again, while it ran).
 */
export type Ended = "done" | "failed" | "stopped" | "lost";
const ENDED: readonly string[] = ["done", "failed", "stopped", "lost"];
/** Steps that are running at a time: with one more, the oldest of them is lost. */
export const STEPS = 256;

/** One thing that may be picked in answer to a question: what it is called, and a line more about it. */
export interface Option {
  label: string;
  note?: string;
}

/** One question of a card: its words, two to six things to pick, and whether more than one of them may be. */
export interface Question {
  text: string;
  options: Option[];
  multiple?: true;
}

/**
 * Every kind of entry, with its fields in the one order they are written in (`?`: may be absent). A body is spelled
 * in exactly one way: these fields, in this order, as `JSON.stringify` writes them. So one meaning has one text, one
 * signature and one hash, on every device and in any program.
 */
const SHAPES: Record<string, string[]> = Object.assign(Object.create(null), { // (no name finds anything but a kind: not `constructor` either)
  genesis: ["type", "v", "root", "box", "cert"],
  "device.add": ["type", "key", "name", "after", "requestId?"],
  "device.remove": ["type", "id", "keep?"],
  "guest.add": ["type", "box", "key", "agent", "from", "after"],
  "guest.remove": ["type", "box", "agent", "after"],
  "visit.add": ["type", "box", "key", "agent", "relay", "after"],
  "visit.remove": ["type", "box", "agent", "after"],
  rules: ["type", "v"],
  "history.reset": ["type", "n", "after", "at"],
  decide: ["type", "request", "run", "at", "time", "grant?"],
  revoke: ["type", "request"],
  model: ["type", "n", "to", "name?", "key?", "as?", "ask?", "at", "time", "after"],
  say: ["type", "text", "to?", "ref?"],
  activity: ["type", "text", "path?"],
  stop: ["type", "target"],
  request: ["type", "command", "cwd?", "timeout?", "sudo?", "ref?"],
  start: ["type", "request", "at", "head", "grant?"],
  declined: ["type", "request", "why", "at", "over?"],
  result: ["type", "request", "outcome", "at", "exit?", "output?", "ms?", "bytes?", "left?", "lost?", "note?", "grant?"],
  question: ["type", "questions"],
  answer: ["type", "question", "picked"],
  secret: ["type", "name", "purpose", "host?", "prefix?", "auth?", "user?", "header?"],
  kept: ["type", "secret", "device"],
  "model.ask": ["type", "to", "name?", "secret?", "as?"],
  "model.set": ["type", "ask", "device"],
  step: ["type", "text", "path?"],
  ended: ["type", "of", "how", "note?"],
  failed: ["type", "text", "quote?"],
});
const MODEL_KEY = ["secret?", "request?", "seal?", "hash?", "kept?"];
const GRANT = ["level", "until", "after", "list"], RUNNING = ["boot", "up", "sig"], QUESTION = ["text", "options", "multiple?"], OPTION = ["label", "note?"];

/** The one spelling of a body (or of a part of one): its fields in their order, those that are absent left out. */
function inOrder(o: Record<string, unknown>, order: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of order) {
    const k = f.replace("?", "");
    if (o[k] !== undefined) out[k] = o[k];
  }
  return out;
}

/** A body as it is written: the text that is signed, stored and hashed. */
export function spell(body: Body): string {
  const b = body as unknown as Record<string, unknown>, order = SHAPES[body.type];
  if (!order) fail(`no such kind of entry: ${body.type}`);
  const out = inOrder(b, order);
  if (body.type === "decide" && body.grant) out.grant = inOrder(body.grant, GRANT);
  if ((body.type === "decide" || body.type === "model") && isObject(body.time)) out.time = inOrder(body.time as unknown as Record<string, unknown>, RUNNING);
  // (which key a model is stated with: one of three forms, each with its fields in their order; it is no public key)
  if (body.type === "model") {
    if (isObject(body.key)) out.key = inOrder(body.key as unknown as Record<string, unknown>, MODEL_KEY);
    return JSON.stringify(out);
  }
  if (body.type === "question" && Array.isArray(body.questions)) {
    out.questions = body.questions.map((q) => {
      if (!isObject(q)) return q;
      const one = inOrder(q, QUESTION);
      if (Array.isArray(one.options)) one.options = one.options.map((o) => isObject(o) ? inOrder(o, OPTION) : o);
      return one;
    });
  }
  for (const k of ["key", "root", "box"]) {
    const v = out[k] as Public | undefined;
    if (v && typeof v === "object") out[k] = { sign: v.sign, agree: v.agree };
  }
  return JSON.stringify(out);
}

/** Revision of the log rules. */
export const RULES = 6;
/** Genesis revision for new boxes: stays at 5 so v0.3.7 clients stay compatible until a rules-6 feature is used. */
export const FIRST_RULES = 5;

/** A box whose records follow rules this Io does not read: nothing is guessed across revisions. */
export class RulesError extends Error {
  constructor(readonly rules: unknown, at: number) {
    // (which of the two is behind is said: a later Io than the box's records is no reason to "update")
    const older = typeof rules === "number" && rules < RULES;
    super(`log: from entry ${at} on this box's records follow rules ${rules}; this Io reads rules ${RULES} (${older ? "the records are from an earlier Io: until a first release nothing is carried over, and the box is made anew" : "update it"})`);
  }
}

/**
 * The key made on the computer itself lets devices in and out, and nothing else. It is a file on that computer, which
 * any program running as the person can read: it must not be able to approve a script, open a window or invite anyone.
 * Those take one of the person's devices.
 */
const OWN_KEY = "the computer's own key only adds and removes devices, and names the box's model";
/** An approval is good for this long after its device signed it, in the door's own time (which is what `at` is in). */
export const APPROVAL_MINUTES = 15;

export type LogName = "box" | "chat";
/** Statements that change who is in: each becomes the entry the next one names (`after`); all but a removal of a device name the last. */
const ROSTER = new Set(["device.add", "device.remove", "guest.add", "guest.remove", "visit.add", "visit.remove", "rules", "history.reset"]);
/** Everything a key signs: all of it lives in the box log. */
export const STATEMENTS: ReadonlySet<string> = new Set([...ROSTER, "decide", "revoke", "model"]);

/**
 * The stored and transmitted form: [seq, prev, at, by, body text, signature, salt]. Hashes are over these exact bytes.
 * `salt`: 32 random bytes the box adds to every entry, so that an entry's hash says nothing about what it holds (a
 * guest is given the hashes of entries it may not read, and must not be able to test guesses against them).
 */
type Row = [number, string, number, Author, string, string | null, string];

export interface Entry {
  seq: number;
  prev: string;
  at: number; // the box's clock when it stored the entry: the box's word, and nothing is decided by it
  by: Author;
  body: Body;
  text: string; // the body exactly as signed
  sig: string | null;
  raw: string; // the row exactly as stored
  hash: string;
}

function fail(why: string): never {
  throw new Error(`log: ${why}`);
}

export { CONTROL };
const CONTROL_ALL = new RegExp(CONTROL.source, "g");

/** A relay as anything may name it: an https address, or one on this computer (http://127.0.0.1:port) for trying things. */
export const RELAY = /^(https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~\/-]*)?|http:\/\/127\.0\.0\.1:\d{1,5})$/;

/** No entry is bigger than this (UTF-16 code units of its stored row): every valid message fits, whatever it contains. */
export const MAX_ROW = 512 << 10;
const MAX_STATEMENT = 4096;
export function isRequestId(v: unknown): v is string {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{22,43}$/.test(v)) return false;
  try {
    const size = unb64(v).length;
    return size >= 16 && size <= SIZE.id;
  } catch {
    return false;
  }
}

export const MAX_KEY_STATEMENT = 12_288;
// Genesis contains two public sets and their certificate (over 21 KiB of JSON).
const MAX_GENESIS = 2 * MAX_KEY_STATEMENT;
const KEY_STATEMENTS = new Set(["device.add", "guest.add", "visit.add"]);

/** Read the canonical text of a signed box statement. Authority is checked when applying the log. */
export function parseStatement(text: unknown): Body | undefined {
  if (typeof text !== "string" || text.length > MAX_KEY_STATEMENT) return undefined;
  try {
    const body = JSON.parse(text);
    if (!isObject(body) || typeof body.type !== "string" || !STATEMENTS.has(body.type) ||
      !statementSizeFits(text, body) || !plain(body)) return undefined;
    const typed = body as unknown as Body;
    if (spell(typed) !== text) return undefined;
    if (KEY_STATEMENTS.has(body.type) && !isPublic(body.key)) return undefined;
    if (body.type === "device.add" && body.requestId !== undefined && !isRequestId(body.requestId)) return undefined;
    return typed;
  } catch {
    return undefined;
  }
}

function statementSizeFits(text: string, body: Record<string, unknown>): boolean {
  let max = MAX_STATEMENT;
  if (body.type === "genesis") max = MAX_GENESIS;
  else if (typeof body.type === "string" && KEY_STATEMENTS.has(body.type)) max = MAX_KEY_STATEMENT;
  else if ((body.type === "decide" || body.type === "model") && isRunning(body.time)) max += body.time.sig.length;
  return utf8.encode(text).length <= max;
}

/**
 * An agent's name is an identifier: ASCII letters, digits, `.`, `_`, `-`, 1 to 40 of them (lead, scout); an author's
 * is an agent's or one of its workers' (lead/tests: up to three parts). Nothing in it can fail to be seen, pass for a
 * separator, or mean something else on another device. What a harness calls its agents is made into one (cleanName).
 */
const NAME = "A-Za-z0-9._\\-";
const AGENT = new RegExp(`^[${NAME}]{1,40}$`);
const AUTHOR = new RegExp(`^[${NAME}]{1,40}(/[${NAME}]{1,40}){0,2}$`);
// `@name` in a message: an `@` that does not follow a name character, then name characters (and `/` between parts)
const NOT_NAME = new RegExp(`[^${NAME}]`, "g"), MENTION = new RegExp(`(?:^|[^${NAME}/@])@([${NAME}/]{1,122})`, "g");
const TYPE = /^[a-z][a-z0-9.-]{0,31}$/;
const REF = /^[A-Za-z0-9_-]{1,32}$/;

/** An entry's hash, from the row as it is stored. */
export async function hashOf(raw: string): Promise<string> {
  return b64(await hash2(utf8.encode(raw)));
}

/** The `prev` of a log's first entry: ties the chain to one box, one log, and (after a history reset) one reset hash. */
export async function origin(boxId: string, log: LogName, epoch?: string): Promise<string> {
  return b64(await hash2(
    epoch === undefined
      ? encodeTuple("log", utf8.encode(boxId), utf8.encode(log))
      : encodeTuple("log", utf8.encode(boxId), utf8.encode(log), utf8.encode(epoch)),
  ));
}

/**
 * Reads one stored row. A row and the body inside it are JSON in exactly one spelling: what `JSON.stringify` writes
 * (no spaces, no second way to write a number or a character, no name twice). Anything else is refused, so the bytes
 * that were hashed and signed can be read in one way only, by any program.
 */
export async function parseEntry(raw: string): Promise<Entry> {
  if (typeof raw !== "string" || raw.length > MAX_ROW) fail("entry too large");
  let row: Row, body: Body;
  try {
    row = JSON.parse(raw);
  } catch {
    fail("malformed entry");
  }
  // (its make-up is checked, to a bounded depth, before it is written out again to compare: nothing is walked blind)
  if (!Array.isArray(row) || row.length !== 7 || !plain(row)) fail("malformed entry");
  const [seq, prev, at, by, text, sig, salt] = row;
  if (
    !Number.isSafeInteger(seq) || seq < 0 || typeof prev !== "string" || !HASH.test(prev) || !Number.isSafeInteger(at) || at < 0 ||
    typeof text !== "string" || !(sig === null || (typeof sig === "string" && SIG.test(sig))) ||
    typeof salt !== "string" || !ID.test(salt) || JSON.stringify(row) !== raw
  ) fail("malformed entry");
  try {
    body = JSON.parse(text);
  } catch {
    fail("malformed entry");
  }
  if (!isObject(body) || typeof body.type !== "string" || !TYPE.test(body.type) || !plain(body) || JSON.stringify(body) !== text) {
    fail("malformed entry");
  }
  return { seq, prev, at, by, body, text, sig, raw, hash: await hashOf(raw) };
}

/**
 * What any body is made of, in kinds this Io knows and in those it does not: whole numbers every program holds
 * exactly; strings that are text (no half of a surrogate pair: such a string has no bytes of its own); members with
 * plain names (a letter, then letters, digits, `_`: nothing an engine would move or treat as its own); at most eight
 * levels. With the round trip through `JSON.stringify`, and each known kind's members in their one order, a body is
 * built from its meaning in one way, in any language.
 */
const MEMBER = /^[a-z][A-Za-z0-9_]{0,31}$/;
function plain(v: unknown, depth = 0): boolean {
  if (typeof v === "number") return Number.isSafeInteger(v);
  if (typeof v === "string") return v.isWellFormed();
  if (typeof v !== "object" || v === null) return true;
  if (depth >= 8) return false;
  if (Array.isArray(v)) return v.every((x) => plain(x, depth + 1));
  return Object.entries(v).every(([k, x]) => MEMBER.test(k) && plain(x, depth + 1));
}

export function makeEntry(
  prev: string,
  seq: number,
  by: Author,
  text: string,
  sig: string | null = null,
  at = Date.now(),
): Promise<Entry> {
  const salt = b64(crypto.getRandomValues(new Uint8Array(SIZE.id)));
  return parseEntry(JSON.stringify([seq, prev, at, by, text, sig, salt] satisfies Row));
}

function signedBytes(boxId: string, log: LogName, text: string): Uint8Array {
  return utf8.encode(`${boxId}\n${log}\n${text}`);
}

/** A key's statement for one box: the body's text exactly as it will be stored, and the signature over it. */
export async function statement(me: Identity, boxId: string, body: Body) {
  const text = spell(body);
  if (!parseStatement(text)) fail("invalid statement");
  return { text, sig: await sign(me, "statement", signedBytes(boxId, "box", text)) };
}

/** What only the door signs, each under a name of its own: none can pass for a statement, nor for another. */
export type DoorBody = Extract<Body, { type: "start" | "result" | "declined" }>;

/** Code-point-safe truncation that never splits a UTF-16 surrogate pair and guarantees a well-formed string. */
function clipWellFormed(s: string, max: number): string {
  const wf = s.toWellFormed();
  if (wf.length <= max) return wf;
  const end = max > 0 && wf.charCodeAt(max - 1) >= 0xd800 && wf.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
  return wf.slice(0, end);
}

/**
 * The door says what it did (it started a script, how one ended, or that it would not run one): signed with the
 * computer's own key. The text is the body exactly as the chat stores it.
 */
export async function signDoor(key: Identity, boxId: string, body: DoorBody) {
  // (cut to what the chat takes: the door never signs a text its own rules refuse)
  if (body.type === "result") {
    body = {
      ...body,
      output: body.output === undefined ? undefined : clipWellFormed(body.output, 70_000),
      ms: body.ms === undefined ? undefined : Math.max(0, Math.round(body.ms)),
      note: body.note === undefined ? undefined : (clipWellFormed(body.note.replace(CONTROL_ALL, " "), 200) || undefined),
    };
  } else if (body.type === "declined") {
    body = { ...body, why: clipWellFormed(body.why.replace(CONTROL_ALL, " "), 500) || "It was not run." };
  }
  const text = spell(body);
  return { text, sig: await sign(key, body.type, signedBytes(boxId, "chat", text)) };
}

/** What the door signed, read back: its body if it is one of the door's kinds and the signature is the computer's own key's over exactly this text. */
export async function verifyDoor(root: Public, boxId: string, s: { text: string; sig: string }): Promise<DoorBody | undefined> {
  try {
    const body = JSON.parse(s.text) as DoorBody;
    if (!isObject(body) || !DOOR.has(body.type) || !SIG.test(s.sig)) return undefined;
    return await verify(root, body.type, signedBytes(boxId, "chat", s.text), s.sig) ? body : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The door's running time, signed by it: which start of the computer this is (`boot`: a mark the door makes of what
 * the kernel calls this start, the same for as long as the computer stays up) and how long the computer had been up
 * when the door said so (`up`, in milliseconds, time asleep included). A yes names the one its device was given last
 * (§11). So the door knows the most a yes can be old, by a clock nobody sets: no time of day is in that judgement.
 */
export interface Running {
  boot: string;
  up: number;
  sig: string;
}

const BOOT = ID;

/** Whether this has the form of a running time (whether the door signed it is `verifyRunning`'s to say). */
export function isRunning(r: unknown): r is Running {
  const x = r as Running;
  return isObject(r) && Object.keys(r).length === 3 && typeof x.boot === "string" && BOOT.test(x.boot) && whole(x.up, 0, Number.MAX_SAFE_INTEGER) &&
    typeof x.sig === "string" && SIG.test(x.sig);
}

const runningBytes = (boxId: string, boot: string, up: number): Uint8Array => utf8.encode(`${boxId}\n${boot}\n${up}`);

export async function signRunning(key: Identity, boxId: string, boot: string, up: number): Promise<Running> {
  if (!BOOT.test(boot) || !whole(up, 0, Number.MAX_SAFE_INTEGER)) fail("bad running time"); // (never one the door's own readers would refuse)
  return { boot, up, sig: await sign(key, "running", runningBytes(boxId, boot, up)) };
}

export async function verifyRunning(root: Public, boxId: string, r: Running): Promise<boolean> {
  return isRunning(r) && await verify(root, "running", runningBytes(boxId, r.boot, r.up), r.sig);
}

/**
 * How far the door has read both logs, and when: signed by it. A device holds the same entries at those places or it
 * does not, so a device can tell that the door acts on the history the device sees, and that what the device signed
 * (a removal, the end of a window) has reached the door: it has when a checkpoint names that entry or a later one of
 * the chain the device holds. `nonce`: what the device that asked chose (or nothing): an answer with it was made
 * after the question. `at`: the time of day on the door's computer, for dating what people read. `time`: the door's
 * running time at that moment, which a device names in a yes it signs after this answer.
 */
export interface Checkpoint {
  box: { seq: number; hash: string };
  chat: { seq: number; hash: string };
  at: number;
  nonce: string;
  time: Running;
  sig: string;
}

/** What a device may send to be answered with: up to 32 characters of base64url. */
export const NONCE = /^[A-Za-z0-9_-]{0,32}$/;

function checkpointBytes(boxId: string, c: Omit<Checkpoint, "sig">): Uint8Array {
  return utf8.encode(`${boxId}\n${c.box.seq}\n${c.box.hash}\n${c.chat.seq}\n${c.chat.hash}\n${c.at}\n${c.nonce}\n${c.time.boot}\n${c.time.up}`);
}

/** The door's answer, signed, with its running time (`boot`, `up`) signed in it and apart, for a yes to name. */
export async function signCheckpoint(key: Identity, boxId: string, c: Omit<Checkpoint, "sig" | "time">, boot: string, up: number): Promise<Checkpoint> {
  if (typeof c.nonce !== "string" || !NONCE.test(c.nonce)) fail("bad nonce"); // (never a text the door's own readers would refuse)
  const all = { box: c.box, chat: c.chat, at: c.at, nonce: c.nonce, time: await signRunning(key, boxId, boot, up) };
  return { ...all, sig: await sign(key, "checkpoint", checkpointBytes(boxId, all)) };
}

export async function verifyCheckpoint(root: Public, boxId: string, c: Checkpoint): Promise<boolean> {
  const place = (p: unknown) => {
    const x = p as { seq: unknown; hash: unknown };
    return isObject(p) && Object.keys(p).length === 2 && Number.isSafeInteger(x.seq) && (x.seq as number) >= -1 && typeof x.hash === "string" && HASH.test(x.hash);
  };
  if (!isObject(c) || Object.keys(c).length !== 6 || !place(c.box) || !place(c.chat) || !Number.isSafeInteger(c.at) || c.at < 0) return false;
  if (typeof c.nonce !== "string" || !NONCE.test(c.nonce) || typeof c.sig !== "string" || !SIG.test(c.sig) || !isRunning(c.time)) return false;
  // (the running time is the door's by its own signature too: a device never signs after one the door would not take)
  return await verify(root, "checkpoint", checkpointBytes(boxId, c), c.sig) && await verifyRunning(root, boxId, c.time);
}

/**
 * What a harness calls an agent, made into a valid author name (it is untrusted and may be anything). A name that is
 * one already stays as it is. Any other keeps what it has of name characters and gets a mark made from the whole of
 * it, so that two names a harness tells apart are still two names here (two agents named in another script are not
 * both `---`).
 */
export function cleanName(name: unknown): string {
  const mark = (p: string) => {
    let h = 0x811c9dc5; // (a small fixed hash of the name as given: for telling names apart, nothing rests on it)
    for (const ch of p) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
    return `${p.replace(NOT_NAME, "").slice(0, 31) || "agent"}-${h.toString(16).padStart(8, "0")}`;
  };
  // (three parts at most: what a harness nests deeper is the third part, marked with the whole of the rest)
  const all = String(name ?? "").split("/").filter(Boolean);
  const parts = all.slice(0, 3).map((p, i) => i === 2 && all.length > 3 ? mark(all.slice(2).join("/")) : AGENT.test(p) ? p : mark(p));
  return parts.join("/") || "agent";
}

/**
 * Who a message is for: the names in `to`, and every `@name` in its text. A person's message that names nobody is for
 * the host's lead; an agent's message is for nobody but those it names (agents speak to agents only by name).
 */
export function addressees(b: { text: string; to?: string[] }): string[] {
  const named = [...(b.to ?? [])];
  for (const m of b.text.matchAll(MENTION)) {
    named.push(m[1].replace(/[./]+$/, ""));
  }
  return [...new Set(named)].filter(Boolean);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Exactly the fields of its kind, in their one order (see SHAPES): two programs that read the same entry must not
 * differ on a field one of them ignores, and one meaning has one spelling.
 */
function shape(o: unknown, order: string[]): void {
  if (!isObject(o)) fail("malformed entry");
  const keys = Object.keys(o), want = order.filter((f) => !f.endsWith("?") || f.slice(0, -1) in o).map((f) => f.replace("?", ""));
  if (keys.length !== want.length || keys.some((k, i) => k !== want[i])) fail("an entry's fields are not the ones of its kind, in their order");
}

const whole = (v: unknown, lo: number, hi: number): v is number => Number.isSafeInteger(v) && (v as number) >= lo && (v as number) <= hi;

function text(v: unknown, max: number, what: string): string {
  if (typeof v !== "string" || !v.length || v.length > max) fail(`${what} is empty or too long`);
  return v;
}

/** A name a person reads (a device's): something to see, on one line, and nothing in it that cannot be seen. */
function label(v: unknown, what: string): string {
  // (no space at either end: said by the character itself, never by what some runtime trims. Every other blank is
  // among the unseen, by the one list)
  if (UNSEEN.test(text(v, 80, what)) || /[\n\t]/.test(v as string) || !/[^ ]/.test(v as string) || /^ | $/.test(v as string)) {
    fail(`${what} is blank, or holds characters that cannot be seen`);
  }
  return v as string;
}

function author(by: unknown): Author {
  const a = by as Record<string, unknown>;
  // (its fields in one order as well: the row is one spelling)
  const has = (...keys: string[]) => isObject(by) && Object.keys(by).join() === keys.join();
  const ok = ((a?.kind === "box" || a?.kind === "computer") && has("kind")) ||
    (a?.kind === "you" && has("kind", "device") && typeof a.device === "string" && ID.test(a.device)) ||
    (a?.kind === "agent" && has("kind", "name") && typeof a.name === "string" && AUTHOR.test(a.name)) ||
    (a?.kind === "guest" && has("kind", "box", "agent") && typeof a.box === "string" && ID.test(a.box) &&
      typeof a.agent === "string" && AGENT.test(a.agent));
  if (!ok) fail("bad author");
  return by as Author;
}

function chain(state: { seq: number; head: string }, e: Entry) {
  if (e.seq !== state.seq + 1 || e.prev !== state.head) fail(`entry ${e.seq} does not continue the chain`);
}

export interface Member {
  id: string;
  key: Public;
  name: string;
  // Who vouches for it: a key that signed for it (the device that added it, or kept it and stayed; the computer's own
  // key, by the box's id). Nobody, for a device that was kept by a device that left: it is on its own, and `kept`
  // says by whom. What a device let in leaves with it; one that is on its own leaves when it is removed itself.
  by?: string;
  kept?: string;
}

/**
 * Whether the window that came with a decision still stands: its device is in, and it was not ended. (The yes itself
 * stands while its device is in: ending its window does not take the yes for its own request back.)
 */
export function standing(roster: Roster, d: Decision | undefined): d is Decision {
  return !!d && roster.devices.has(d.by) && d.grant?.revoked === undefined;
}

/** What a device allowed for one request, and the window that came with it, if any. */
export interface Decision {
  request: string;
  run: boolean;
  by: string; // the device that signed it
  seq: number; // its place in the box log
  at: number; // when that device signed it: the door's time as that device last heard it (§11), not the device's own clock
  time: Running; // the door's running time that device was given last: what the door judges the age of a yes by
  grant?: Grant;
}

/** A window opened with a yes: scripts at its level, asked for after the request `after`, run without a card until `until`. */
export interface Grant {
  level: GrantLevel;
  until: number;
  after: string; // the last request its device had seen: what is asked after that one is covered
  revoked?: number; // the box-log entry that ended it early: an "end now"; or its own entry, when it did not open
}

/** Another box's agent, invited: named by that box's id; `key` is what that box calls with. */
export interface Guest {
  box: string;
  key: Public;
  agent: string;
  since: number;
  by: string;
}

/** One of our agents, allowed into another box's chat. */
export interface Visit {
  box: string;
  key: Public;
  agent: string;
  relay: string;
  by: string;
}

/** Fold of the box log: who may speak with authority, who is invited, and what the devices allowed. */
export class Roster {
  seq = -1;
  head: string;
  boxId: string;
  rules = FIRST_RULES;
  /** Number of root-signed chat history resets applied in `box.log` (rules 6). */
  historyResets = 0;
  /** `box.log` sequence number of the latest root-signed `history.reset` entry (-1 before any reset). */
  historyResetSeq = -1;
  /** Hash of the latest root-signed `history.reset` entry in `box.log`; undefined before any reset. */
  chatEpoch?: string;
  /** The statements that named the box's model (rules 5), by their entries: the newest of them (the door judges, SPEC §18). */
  models = new Map<string, ModelStated>();
  /** The entry that last changed who is in: what the next such statement must name. */
  after = "";
  root?: Member; // the computer's own key
  box?: Public; // the key the daemon answers with
  devices = new Map<string, Member>(); // current devices (the computer's own key is not among them)
  // Every key that has or had a place here, by id, with the kind of place. A key has one kind for good: one that was
  // a device never comes back (a removed key stays removed), as a device or as anything else; the box's own two keys
  // are never devices or guests; another box's key never becomes one of ours.
  known = new Map<string, "own" | "device" | "other">();
  // Devices, guests and visits remember which device vouches for them, and end with it: a thief who adds a device or
  // invites a box with a stolen phone loses all of it the moment the phone is removed.
  guests = new Map<string, Guest>(); // by `${box}/${agent}`
  visits = new Map<string, Visit>(); // the same
  decisions = new Map<string, Decision>(); // by request (the hash of its chat entry); the first is final
  /** Each device that was removed, with the entry that removed it: such a key may still be shown the list up to there. */
  gone = new Map<string, number>();
  #busy = false;
  #enrollments = new Set<string>();

  constructor(boxId: string, origin: string) {
    this.boxId = boxId;
    this.head = origin;
  }

  static async create(boxId: string): Promise<Roster> {
    return new Roster(boxId, await origin(boxId, "box"));
  }

  /** The same fold, to go on by itself: nothing in it is shared with this one (what is private is copied by hand). */
  copy(): Roster {
    const r = Object.assign(new Roster(this.boxId, this.head), structuredClone({ ...this }));
    r.#enrollments = new Set(this.#enrollments);
    return r;
  }

  member(id: string): Member | undefined {
    return id === this.root?.id ? this.root : this.devices.get(id);
  }

  activeVisits(): Visit[] {
    return [...this.visits.values()];
  }

  /**
   * The invitations a calling key holds: which box it is, which of its agents may speak here, and the first chat
   * entry it may read. The key is compared whole (what signs, what is dialed, and the mark that joins them).
   */
  guestOf(key: Public | undefined): { box: string; agents: string[]; since: number } | undefined {
    const g = [...this.guests.values()].filter((x) => sameKey(x.key, key));
    return g.length ? { box: g[0].box, agents: g.map((x) => x.agent), since: g.reduce((min, x) => Math.min(min, x.since), Infinity) } : undefined;
  }

  /** A device and everything it let in, and theirs: what leaves with it (but for `without`, and what those let in). */
  under(id: string, without: Set<string> = new Set()): Set<string> {
    const all = new Set([id]);
    for (let more = true; more;) {
      more = false;
      for (const d of this.devices.values()) {
        if (!all.has(d.id) && !without.has(d.id) && all.has(d.by!)) (all.add(d.id), more = true);
      }
    }
    return all;
  }

  /**
   * The signer of a statement: it must be in right now, at this very place in the log (so a removed device's
   * signature is worth nothing from its removal on, in anyone's reading), and the signature must be its own.
   */
  async #signer(e: Entry, by: Author): Promise<string> {
    if ((by.kind !== "you" && by.kind !== "computer") || !e.sig) fail(`${e.body.type} must be signed by one of your keys`);
    // (each kind of author has its own kind of key: a device is never written as the computer, nor the computer as one)
    const m = by.kind === "computer" ? this.root : this.devices.get(by.device);
    if (!m) fail("not signed by one of this box's keys");
    if (!await verify(m.key, "statement", signedBytes(this.boxId, "box", e.text), e.sig)) fail("bad signature");
    return m.id;
  }

  /** Another box's key, for a guest or a visit: sound, never one of ours, and one key for one box. */
  async #other(box: unknown, key: unknown, agent: unknown, what: string): Promise<string> {
    if (!await checkPublic(key) || typeof agent !== "string" || !AGENT.test(agent)) fail(`bad ${what}`);
    if (typeof box !== "string" || !ID.test(box) || box === this.boxId) fail(`bad ${what}`);
    const id = await idOf(key as Public), was = this.known.get(id);
    // (a box's id is its computer's key's, which never calls or answers: the key here is another one)
    if (was === "own" || was === "device" || id === box) fail(`bad ${what}`);
    for (const x of [...this.guests.values(), ...this.visits.values()]) {
      if ((x.box === box) !== sameKey(x.key, key as Public)) fail("that box is known here by another key (end what it has first)");
    }
    return id;
  }

  /**
   * Checks one entry against everything before it and applies it; throws (and changes nothing) if it is invalid.
   * One at a time: an entry is judged against the list as the one before it left it.
   */
  async apply(e: Entry): Promise<void> {
    if (this.#busy) fail("entries are applied one at a time");
    this.#busy = true;
    try {
      await this.#apply(e);
    } finally {
      this.#busy = false;
    }
  }

  async #apply(e: Entry): Promise<void> {
    chain(this, e);
    const by = author(e.by), b = e.body;
    if ((b.type === "genesis" || STATEMENTS.has(b.type)) && !statementSizeFits(e.text, b as unknown as Record<string, unknown>)) fail("statement too long");
    if (b.type === "genesis") {
      // the revision first, and nothing else of an entry that names another: the rest is that revision's to read
      if (e.seq === 0 && whole(b.v, 0, Number.MAX_SAFE_INTEGER) && b.v !== FIRST_RULES) throw new RulesError(b.v, 0);
      shape(b, SHAPES.genesis);
      if (e.seq !== 0 || by.kind !== "box" || e.sig !== null || b.v !== FIRST_RULES) fail("bad genesis");
      // (one check of a box's keys, here as everywhere: both sound, two different keys, the computer's vouching for
      // the whole of the daemon's)
      if (!await checkBox({ root: b.root, key: b.box, cert: b.cert })) fail("bad genesis");
      if (await idOf(b.root) !== this.boxId) fail("genesis names another box");
      this.root = { id: this.boxId, key: b.root, name: "this computer" };
      this.box = b.box;
      this.known.set(this.boxId, "own");
      this.known.set(await idOf(b.box), "own");
      this.after = e.hash;
    } else {
      if (!this.root) fail("the box log must start with its genesis");
      if (!STATEMENTS.has(b.type)) fail(`${b.type} does not belong in the box log`);
      const signer = await this.#signer(e, by), own = signer === this.root.id;
      if (b.type === "rules") {
        // only the computer itself moves its records to other rules; of the entry that says so these rules read the
        // revision and nothing else (the rest is the new revision's to read), and this Io stops there
        if (!own) fail("only the computer itself moves its records to other rules");
        if (!whole(b.v, this.rules + 1, Number.MAX_SAFE_INTEGER)) fail("bad rules");
        if (b.v > RULES) throw new RulesError(b.v, e.seq);
        // (rules this Io reads: of the entry itself they say what the ones before said, and it changes the list's
        // latest entry as it did, so that nothing stated under the rules before lands under these)
        shape(b, SHAPES.rules);
        this.rules = b.v;
        this.after = e.hash;
        this.seq = e.seq;
        this.head = e.hash;
        return;
      }
      shape(b, SHAPES[b.type]);
      const current = (after: unknown) => after === this.after || fail("statement made against an older device list");
      // each case checks everything before it changes anything
      if (b.type === "device.add") {
        current(b.after);
        if (b.requestId !== undefined && (!isRequestId(b.requestId) || this.#enrollments.has(b.requestId))) fail("invalid or used enrollment request");
        // a key has one place for good: a removed key stays removed (a device that comes back pairs a new key), the
        // box's own keys are never devices, and neither is a key another box calls with
        if (!await checkPublic(b.key)) fail("cannot add that device");
        const id = await idOf(b.key);
        if (this.known.has(id)) fail("cannot add that device");
        const name = label(b.name, "device name");
        // (the list a person reads when a device is lost: no two in it look alike)
        for (const d of this.devices.values()) if (d.name === name) fail("a device that is in has that name");
        if (b.requestId !== undefined) this.#enrollments.add(b.requestId);
        this.devices.set(id, { id, key: b.key, name, by: signer });
        this.known.set(id, "device");
      } else if (b.type === "device.remove") {
        // (no `after`: it fits any later list. A removed key never comes back, so one sent again removes nothing.)
        if (typeof b.id !== "string" || !this.devices.has(b.id)) fail("no such device");
        // `keep` is a set, written the one way a set is: ids in ascending order, each once
        const keep = b.keep ?? [];
        if (
          !Array.isArray(keep) || !keep.length && b.keep !== undefined || keep.length > 64 ||
          keep.some((k, i) => typeof k !== "string" || !ID.test(k) || k === b.id || (i > 0 && keep[i - 1] >= k))
        ) fail("bad keep list");
        // Only what would leave with it is kept. A name in the list that would not leave (it left already, or
        // someone else answers for it by now) is passed over: nothing done to the list in between makes a removal
        // invalid.
        const leaving = this.under(b.id), kept = new Set(keep.filter((k) => leaving.has(k)));
        // a signer that would leave with this removal says so: it keeps itself, or it is the one signing itself out
        const out = signer === b.id, stays = !leaving.has(signer);
        if (!out && !stays && !kept.has(signer)) fail("a device that would leave with this removal keeps itself, or signs itself out");
        const gone = this.under(b.id, kept);
        // Who vouches for what is kept: only ever a key that signs for it. A signer that stays on its own account
        // takes what it keeps as its own. A signer that keeps itself, and what a device keeps as it signs itself
        // out, is on its own from here: nobody that is in ever signed for it.
        for (const k of kept) {
          const d = this.devices.get(k)!;
          if (stays || (!out && k !== signer)) d.by = signer;
          else (d.by = undefined, d.kept = b.id);
        }
        for (const d of gone) (this.devices.delete(d), this.gone.set(d, e.seq));
        for (const [k, g] of this.guests) if (gone.has(g.by)) this.guests.delete(k);
        for (const [k, v] of this.visits) if (gone.has(v.by)) this.visits.delete(k);
      } else if (b.type === "model") {
        // Its form and its signer (a device, or the computer's own key): whether it is made is the door's to judge.
        current(b.after);
        if (!whole(b.n, 1, Number.MAX_SAFE_INTEGER)) fail("a model's statement carries its number");
        if (!whole(b.at, 0, Number.MAX_SAFE_INTEGER) || !isRunning(b.time)) fail("a model's statement carries the time it was signed, and the door's running time");
        if (b.ask !== undefined && (typeof b.ask !== "string" || !HASH.test(b.ask))) fail("bad card");
        modelNamed(b, "statement");
        if (b.to !== "trial" && b.key !== undefined) {
          const k = b.key as Record<string, unknown>, keys = isObject(k) ? Object.keys(k).join() : "";
          const sound = keys === "secret,request" ? typeof k.secret === "string" && SECRET_NAME.test(k.secret) && typeof k.request === "string" && HASH.test(k.request)
            : keys === "seal,hash" ? typeof k.seal === "string" && HASH.test(k.seal) && typeof k.hash === "string" && HASH.test(k.hash)
            : keys === "kept" && k.kept === true;
          if (!sound) fail("bad key of a model");
        }
        this.models.set(e.hash, { hash: e.hash, seq: e.seq, by: signer, n: b.n, to: b.to, name: b.name, key: b.key, as: b.as, ask: b.ask, at: b.at, time: { boot: b.time.boot, up: b.time.up, sig: b.time.sig }, after: b.after });
        if (this.models.size > MODELS) this.models.delete(this.models.keys().next().value!);
      } else if (b.type === "history.reset") {
        if (this.rules < 6) fail("history.reset requires rules 6");
        if (!own) fail("only the computer itself resets chat history");
        current(b.after);
        if (!whole(b.n, 1, Number.MAX_SAFE_INTEGER) || b.n !== this.historyResets + 1) fail("bad history reset number");
        if (!whole(b.at, 0, Number.MAX_SAFE_INTEGER)) fail("bad history reset timestamp");
        this.historyResets = b.n;
        this.historyResetSeq = e.seq;
        this.chatEpoch = e.hash;
        // Rebase retained guests onto the restarted chat origin so they receive new epoch messages from seq 0.
        for (const g of this.guests.values()) g.since = 0;
      } else if (own) {
        fail(OWN_KEY);
      } else if (b.type === "guest.add") {
        current(b.after);
        const id = await this.#other(b.box, b.key, b.agent, "guest");
        if (!whole(b.from, 0, Number.MAX_SAFE_INTEGER)) fail("bad guest horizon");
        if (this.guests.has(`${b.box}/${b.agent}`)) fail("that agent is already invited");
        this.guests.set(`${b.box}/${b.agent}`, { box: b.box, key: b.key, agent: b.agent, since: b.from, by: signer });
        this.known.set(id, "other");
        // (An invited agent is an agent beside this box's own, like any other: it has the conversation and the
        // shared folder, and no rule of its own. A window that is open stays open: it is the person's word about
        // what their own agent may ask of the host, and only that agent asks. Until rules 4 an invitation ended
        // every window.)
      } else if (b.type === "guest.remove") {
        current(b.after);
        if (typeof b.box !== "string" || typeof b.agent !== "string" || !this.guests.delete(`${b.box}/${b.agent}`)) fail("no such guest");
      } else if (b.type === "visit.add") {
        current(b.after);
        const id = await this.#other(b.box, b.key, b.agent, "visit");
        // (a visit's relay: https, or this computer's own at its root; a pairing link takes a relay's address by
        // §10's one rule, which also gives this computer's a path)
        if (typeof b.relay !== "string" || b.relay.length > 300 || !RELAY.test(b.relay)) fail("bad relay");
        if (this.visits.has(`${b.box}/${b.agent}`)) fail("that visit is already allowed (end it first)");
        this.visits.set(`${b.box}/${b.agent}`, { box: b.box, key: b.key, agent: b.agent, relay: b.relay, by: signer });
        this.known.set(id, "other");
      } else if (b.type === "visit.remove") {
        current(b.after);
        if (typeof b.box !== "string" || typeof b.agent !== "string" || !this.visits.delete(`${b.box}/${b.agent}`)) fail("no such visit");
      } else if (b.type === "decide") {
        if (typeof b.request !== "string" || !HASH.test(b.request) || typeof b.run !== "boolean") fail("bad decision");
        if (!whole(b.at, 0, Number.MAX_SAFE_INTEGER)) fail("a decision carries the time it was signed");
        // (its form only: whether the door signed it is the door's to judge, and one it did not sign is a yes that
        // has no time left, never an entry that stops a reader)
        if (!isRunning(b.time)) fail("a decision names the door's running time its device was given");
        if (this.decisions.has(b.request)) fail("already decided");
        const g = b.grant;
        if (g !== undefined) {
          shape(g, GRANT);
          // a window comes with a yes, and lasts at most its length from the moment its device signed it
          const sound = b.run && (g.level === "you" || g.level === "sudo") && typeof g.after === "string" && HASH.test(g.after) &&
            typeof g.list === "string" && HASH.test(g.list) && whole(g.until, b.at + 1, b.at + GRANT_MINUTES[g.level] * 60_000);
          if (!sound) fail("bad window");
        }
        // A window is the person's word to their own agent, given against who was in when they gave it. It opens
        // only if nothing about who is in has changed since its device signed (`list` is still the latest such
        // entry): a yes that was on its way while a device was removed, or anyone came or went, opens nothing.
        // Either way the yes counts for its own request.
        const opens = g !== undefined && g.list === this.after;
        this.decisions.set(b.request, {
          request: b.request,
          run: b.run,
          by: signer,
          seq: e.seq,
          at: b.at,
          time: { boot: b.time.boot, up: b.time.up, sig: b.time.sig },
          // (a window that does not open is ended by its own entry)
          grant: g && { level: g.level, until: g.until, after: g.after, ...(opens ? {} : { revoked: e.seq }) },
        });
      } else if (b.type === "revoke") {
        const g = typeof b.request === "string" ? this.decisions.get(b.request)?.grant : undefined;
        if (!g || g.revoked !== undefined) fail("no such window open");
        g.revoked = e.seq;
      }
      if (ROSTER.has(b.type)) this.after = e.hash;
    }
    this.seq = e.seq;
    this.head = e.hash;
  }
}

export interface Request {
  hash: string;
  seq: number;
  at: number;
  by: Author;
  command: string;
  cwd?: string;
  timeout?: number;
  sudo?: true;
  // the door's word that it runs: when, by its clock; the last box-log entry it had verified then; under which window
  started?: { at: number; head: string; grant?: string };
  declined?: string; // why the door would not run it, the last time it was asked to
  over?: true; // ...and that refusal was final: the door never runs it
  stopped?: true; // the conversation says the person stopped it: one that has not begun does not begin
  result?: Extract<Body, { type: "result" }>;
}

/**
 * Whether the window that came with decision `d` covers request `r` in this chat, as things stand: the decision's
 * device is in and the window was not ended (`standing`). The window's own request (the one the decision was for)
 * must be here, and at the window's level; so must the request the window names (`after`: the last one its device had
 * seen, the window's own or a later one). Then the window covers what was asked after that one, at its level or
 * below (a window for root lets scripts as you through as well). Requests are named by their hashes, which hold
 * everything before them: a window means nothing in another chat than the one its device saw. Time is not judged
 * here: whoever runs things goes by its own clock.
 */
export function covers(roster: Roster, d: Decision | undefined, chat: { requests: Map<string, Request> }, r: Request): boolean {
  const g = d?.grant;
  if (!g || !d.run || !standing(roster, d)) return false;
  const opener = chat.requests.get(d.request), prior = chat.requests.get(g.after);
  return !!opener && !!prior && prior.seq >= opener.seq && (g.level === "sudo") === !!opener.sudo && r.seq > prior.seq &&
    (g.level === "sudo" || !r.sudo);
}

/** A statement that names the box's model, as the box log holds it: its entry, its signer (a device's id, or the box's own), and what it says. */
export interface ModelStated {
  hash: string;
  seq: number;
  by: string;
  n: number;
  to: string;
  name?: string;
  key?: ModelKey;
  as?: string;
  ask?: string;
  at: number;
  time: Running;
  after: string;
}
/** So many of them are kept in memory (the door judges one within a quarter of an hour of its signing). */
const MODELS = 64;

/** What a statement or a card says of the model it names: `trial` and nothing else, or an address with its name, pin and (a card's) secret. */
function modelNamed(b: { to: unknown; name?: unknown; key?: unknown; as?: unknown; secret?: unknown }, what: string): void {
  if (b.to === "trial") {
    if (b.name !== undefined || b.key !== undefined || b.as !== undefined || b.secret !== undefined) fail(`the trial is named alone in a model's ${what}`);
    return;
  }
  if (typeof b.to !== "string" || b.to.length > 2000 || !MODEL_URL.test(b.to) || b.to.endsWith("/")) fail("not a model's address");
  if (b.to.startsWith("unix://") && !parseNamedUnixModelUrl(b.to) && !parseUnixModelUrl(b.to)) fail("not a model's address");
  if (b.name !== undefined && (typeof b.name !== "string" || !b.name.length || b.name.length > 200 || !b.name.isWellFormed() || CONTROL_ALL.test(b.name) || b.name !== b.name.trim())) fail("bad name of a model");
  if (typeof b.as !== "string" || !MODEL_AS.test(b.as)) fail(`a model's ${what} says what its address was looked at as`);
  if (b.secret !== undefined && (typeof b.secret !== "string" || !SECRET_NAME.test(b.secret))) fail("bad secret of a model");
}

/** A model the person's own agent asked for (its card), as the chat says it. */
export type ModelAsked = Omit<Extract<Body, { type: "model.ask" }>, "type">;

/** A secret as it is asked for: its name, what for, and what it is bound to (nothing: it goes into a command's environment). */
export type Wanted = Omit<Extract<Body, { type: "secret" }>, "type">;

/**
 * What an agent of this box asked the person (a question, or a secret), and what became of it, by the chat alone.
 * It is open until the first of: an answer that names it; a stop of it, or of its agent; anything the person says
 * (their own words are then the answer); the next thing the same agent asks. A secret that the door keeps is `kept`,
 * whatever had closed it before: that is its last word.
 */
export interface Ask {
  hash: string;
  seq: number;
  at: number;
  by: string; // the agent that asked
  questions?: Question[]; // a card of one to four questions
  secret?: Wanted;
  model?: ModelAsked; // the box's model, to be set by the person's press
  end?:
    | { how: "answered"; seq: number; picked: number[][]; device: string } // what was picked, question by question
    | { how: "kept"; seq: number; device: string }
    | { how: "set"; seq: number; device: string } // the door made the model the card asked for
    | { how: "said" | "stopped" | "replaced"; seq: number };
}

/** The door's own kinds of entry: each signed by it, under its kind's name. */
const DOOR = new Set(["start", "result", "declined"]);

/** A secret's name: what a command finds it under in its environment. */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** A host as a secret names one: at least two parts of lower-case letters, digits and hyphens, the last of letters. */
export const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const PREFIX = /^\/(?:[A-Za-z0-9._~-]+\/){1,16}$/;
/** The headers a connection is framed by: each connection's own, so none of them carries a secret. */
export const FRAMING: ReadonlySet<string> = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "keep-alive", "expect", "proxy-authorization", "proxy-connection"]);

/** A line of text a person is shown: something in it, nothing that steers a screen, no line break or tab. */
function line(v: unknown, max: number, what: string): string {
  if (CONTROL.test(text(v, max, what)) || /[\n\t]/.test(v as string)) fail(`${what} is one line of plain text`);
  return v as string;
}

/**
 * A card of questions as far as it can be judged by itself: one to four of them, each with its words and two to six
 * things to pick, no two of a question alike.
 */
function asked(b: Extract<Body, { type: "question" }>): void {
  if (!Array.isArray(b.questions) || b.questions.length < 1 || b.questions.length > 4) fail("one to four questions are asked at a time");
  for (const q of b.questions) {
    shape(q, QUESTION);
    if (CONTROL.test(text(q.text, 2000, "question"))) fail("a question is plain text");
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 6) fail("a question has two to six things to pick");
    for (const o of q.options) {
      shape(o, OPTION);
      line(o.label, 80, "what may be picked");
      if (o.note !== undefined && CONTROL.test(text(o.note, 300, "a note on what may be picked"))) fail("a note is plain text");
    }
    if (new Set(q.options.map((o) => o.label)).size !== q.options.length) fail("two things to pick are called the same");
    if (q.multiple !== undefined && q.multiple !== true) fail("bad question");
  }
}

/** Places among `n` things, in ascending order, each once: one of them, unless more may be picked. */
const places = (p: unknown, n: number, multiple: boolean): p is number[] =>
  Array.isArray(p) && p.length >= 1 && p.length <= (multiple ? n : 1) && p.every((x, i) => whole(x, 0, n - 1) && (i === 0 || p[i - 1] < x));

/** A secret as it is asked for, judged by itself: a name, what for, and bound to a host with all that takes, or to none. */
function wanted(b: Extract<Body, { type: "secret" }>): void {
  if (typeof b.name !== "string" || !SECRET_NAME.test(b.name)) fail("a secret's name is capital letters, digits and underscores, beginning with a letter");
  line(b.purpose, 500, "what a secret is for");
  if (b.host === undefined) {
    if (b.prefix !== undefined || b.auth !== undefined || b.user !== undefined || b.header !== undefined) fail("only a secret that is bound to a host says how it is sent there");
    return;
  }
  if (typeof b.host !== "string" || !HOST.test(b.host)) fail("a secret is bound to a host by its name, in lower case");
  if (b.prefix !== undefined && (typeof b.prefix !== "string" || b.prefix.length > 200 || !PREFIX.test(b.prefix) || b.prefix.split("/").some((p) => /^\.+$/.test(p)))) {
    fail("a secret's path begins and ends with /, in plain parts");
  }
  if (b.auth !== "bearer" && b.auth !== "basic" && b.auth !== "header") fail("a bound secret is sent as bearer, basic or header");
  if ((b.auth === "basic") !== (b.user !== undefined) || (b.user !== undefined && (typeof b.user !== "string" || !/^[A-Za-z0-9._@+-]{1,100}$/.test(b.user)))) {
    fail("basic takes a user's name, and nothing else does");
  }
  if ((b.auth === "header") !== (b.header !== undefined) || (b.header !== undefined && (typeof b.header !== "string" || !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(b.header) || FRAMING.has(b.header.toLowerCase())))) {
    fail("header takes a header's name that no connection is framed by, and nothing else does");
  }
}

/** Something said, as far as it can be judged by itself: its text and whom it is for. */
function said(b: Extract<Body, { type: "say" }>): void {
  text(b.text, 64 << 10, "message");
  if (b.to !== undefined && (!Array.isArray(b.to) || !b.to.length || b.to.length > 16 || !b.to.every((t) => typeof t === "string" && AUTHOR.test(t)))) {
    fail("bad addressees");
  }
}

/**
 * An entry a guest is shown, checked as far as a guest can: it is something said, by a person, an agent or a guest,
 * in the one spelling, with no signature. (A guest sees no device list, so who said it is the host box's word.)
 */
export function checkSaid(e: Entry): void {
  const by = author(e.by), b = e.body;
  if (b.type !== "say" || by.kind === "box" || by.kind === "computer" || e.sig !== null) fail("not something a guest is shown");
  shape(b, SHAPES.say);
  said(b);
  if (b.ref !== undefined && (by.kind !== "you" || typeof b.ref !== "string" || !REF.test(b.ref))) fail("bad mark");
}

/** Fold of the chat log, as far as anything depends on it: the requests for the host, and the door's results. */
export class Chat {
  seq = -1;
  head: string;
  requests = new Map<string, Request>();
  /**
   * The marks devices put on what they sent (`ref`), with the entry each became: a device uses a mark once. Sent
   * again (after a lost connection, from a second window), it is the same message, and no second entry: an entry
   * with a mark its device used before is not valid.
   */
  refs = new Map<string, string>();
  /** What the box's agents asked the person (questions, and secrets), by the hash of the entry that asked. */
  asks = new Map<string, Ask>();
  /**
   * The steps that are running: each by its entry's hash, with the agent that took it. A step leaves when an `ended`
   * of its agent names it; and when there are more than `STEPS`, the oldest does (it is lost).
   */
  steps = new Map<string, string>();
  #open = new Map<string, string>(); // each agent's one open question or secret (its newest), by the agent's name
  #busy = false;

  constructor(origin: string) {
    this.head = origin;
  }

  /** What an agent has open for the person right now (the hash of that entry), if anything. */
  open(agent: string): string | undefined {
    return this.#open.get(agent);
  }

  /** Something an agent has open is over, by entry `seq`. */
  #close(hash: string, end: NonNullable<Ask["end"]>): void {
    const a = this.asks.get(hash);
    if (!a) return;
    a.end = end;
    if (this.#open.get(a.by) === hash) this.#open.delete(a.by);
  }

  /** An agent asks the next thing: what it had open is replaced, and this is what it has open now. */
  #ask(e: Entry, by: Author, a: Pick<Ask, "questions" | "secret" | "model">): void {
    if (by.kind !== "agent") fail("only this box's own agents ask the person");
    const was = this.#open.get(by.name);
    if (was) this.#close(was, { how: "replaced", seq: e.seq });
    this.asks.set(e.hash, { hash: e.hash, seq: e.seq, at: e.at, by: by.name, ...a });
    this.#open.set(by.name, e.hash);
  }

  static async create(boxId: string, epoch?: string): Promise<Chat> {
    return new Chat(await origin(boxId, "chat", epoch));
  }

  /** Resets this chat fold to a new chain origin after a verified `history.reset` entry in `box.log`. */
  reset(newOrigin: string): void {
    this.seq = -1;
    this.head = newOrigin;
    this.requests.clear();
    this.refs.clear();
    this.asks.clear();
    this.steps.clear();
    this.#open.clear();
  }

  /** The same fold, to go on by itself: nothing in it is shared with this one (what is private is copied by hand). */
  copy(): Chat {
    const c = Object.assign(new Chat(this.head), structuredClone({ ...this }));
    c.#open = new Map(this.#open);
    return c;
  }

  /** A device's mark on what it sent: only a device has one, and each of its marks once. */
  #mark(e: Entry, by: Author, ref: unknown): void {
    if (ref === undefined) return;
    if (by.kind !== "you" || typeof ref !== "string" || !REF.test(ref)) fail("bad mark");
    const key = `${by.device}/${ref}`;
    if (this.refs.has(key)) fail("that mark was used before: it is the same message, sent again");
    this.refs.set(key, e.hash);
  }

  /**
   * Checks one entry and applies it. Of the box log it needs one thing only, which never changes: the computer's own
   * key, to check what the door signed. An entry of a kind this Io does not know keeps its place in the chain and
   * means nothing here (speech may gain kinds; anything that could run something may not: that takes new rules).
   */
  async apply(e: Entry, roster: Roster): Promise<void> {
    if (this.#busy) fail("entries are applied one at a time");
    this.#busy = true;
    try {
      await this.#apply(e, roster);
    } finally {
      this.#busy = false;
    }
  }

  async #apply(e: Entry, roster: Roster): Promise<void> {
    chain(this, e);
    const by = author(e.by), b = e.body, who = by.kind;
    // (the computer's own key signs who is in, in the box log: nothing in the conversation is its)
    if (who === "computer") fail("the computer's own key says nothing in the conversation");
    if (SHAPES[b.type] && !STATEMENTS.has(b.type) && b.type !== "genesis") shape(b, SHAPES[b.type]);
    if (DOOR.has(b.type)) {
      // the door's own account, signed with the computer's key: the box cannot write one itself
      if (who !== "box" || !e.sig || !roster.root || !await verify(roster.root.key, b.type, signedBytes(roster.boxId, "chat", e.text), e.sig)) {
        fail(`a ${b.type} is the door's to sign`);
      }
    } else if (e.sig !== null) fail("only the door's own entries carry a signature");
    if (b.type === "say") {
      said(b);
      this.#mark(e, by, b.ref);
      // what the person says while an agent has something open for them is their answer to it, in their own words
      if (who === "you") for (const hash of [...this.#open.values()]) this.#close(hash, { how: "said", seq: e.seq });
    } else if (b.type === "question") {
      asked(b);
      this.#ask(e, by, { questions: b.questions.map((q) => ({ text: q.text, options: q.options.map((o) => ({ label: o.label, note: o.note })), multiple: q.multiple })) });
    } else if (b.type === "answer") {
      if (by.kind !== "you") fail("only you answer what your agent asks");
      const a = typeof b.question === "string" ? this.asks.get(b.question) : undefined;
      if (!a?.questions || a.end) fail("no such question is open");
      // for each question of the card, in their order: places among what it offers, one unless it takes more
      const qs = a.questions, p = b.picked;
      if (!Array.isArray(p) || p.length !== qs.length || !p.every((one, i) => places(one, qs[i].options.length, !!qs[i].multiple))) {
        fail("an answer picks among what each question offers");
      }
      this.#close(a.hash, { how: "answered", seq: e.seq, picked: p.map((one) => [...one]), device: by.device });
    } else if (b.type === "secret") {
      wanted(b);
      this.#ask(e, by, { secret: { name: b.name, purpose: b.purpose, host: b.host, prefix: b.prefix, auth: b.auth, user: b.user, header: b.header } });
    } else if (b.type === "kept") {
      // the daemon's word that the door keeps it (the door's own word is its signed list): last, whatever closed it
      if (who !== "box") fail("that a secret is kept is the box's to say");
      const a = typeof b.secret === "string" ? this.asks.get(b.secret) : undefined;
      if (!a?.secret || a.end?.how === "kept") fail("kept without a secret that was asked for, or a second time");
      if (typeof b.device !== "string" || !ID.test(b.device)) fail("bad device");
      this.#close(a.hash, { how: "kept", seq: e.seq, device: b.device });
    } else if (b.type === "model.ask") {
      if (by.kind !== "agent" || by.name !== "lead") fail("only the person's own agent asks for the box's model");
      modelNamed(b, "card");
      this.#ask(e, by, { model: { to: b.to, name: b.name, secret: b.secret, as: b.as } });
    } else if (b.type === "model.set") {
      // the daemon's word that the door made it (the door's own word is its signed list)
      if (who !== "box") fail("that a model is set is the box's to say");
      const a = typeof b.ask === "string" ? this.asks.get(b.ask) : undefined;
      if (!a?.model || a.end) fail("set without a model that is asked for");
      if (typeof b.device !== "string" || !ID.test(b.device)) fail("bad device");
      this.#close(a.hash, { how: "set", seq: e.seq, device: b.device });
    } else if (b.type === "activity" || b.type === "step") {
      // (a step whose end will be said is one of this box's own agents': a guest's is its word alone)
      if (by.kind !== "agent" && (who !== "guest" || b.type === "step")) fail("only agents report activity");
      text(b.text, 64 << 10, "activity");
      if (b.path !== undefined && (typeof b.path !== "string" || !/^\/[^\n\t]{0,1023}$/.test(b.path) || CONTROL.test(b.path))) {
        fail("bad path");
      }
      if (b.type === "step" && by.kind === "agent") {
        this.steps.set(e.hash, by.name);
        if (this.steps.size > STEPS) this.steps.delete(this.steps.keys().next().value!);
      }
    } else if (b.type === "ended") {
      // how a step ended, or that a message was cut off: its form is judged here, and what it names is its reader's
      // to find (one that names nothing that is open means nothing, and stops no reader)
      if (by.kind !== "agent") fail("only this box's own agents say how their work ended");
      if (typeof b.of !== "string" || !HASH.test(b.of) || !ENDED.includes(b.how)) fail("bad end");
      if (b.note !== undefined) line(b.note, 200, "a note on how something ended");
      if (this.steps.get(b.of) === by.name) this.steps.delete(b.of);
    } else if (b.type === "failed") {
      if (by.kind !== "agent") fail("only this box's own agents say that a turn of theirs failed");
      line(b.text, 500, "what failed");
      if (b.quote !== undefined) line(b.quote, 200, "what was said about a failure");
    } else if (b.type === "stop") {
      if (who !== "you") fail("only you can stop work");
      // an agent or one of its workers, or a request (its hash)
      if (typeof b.target !== "string" || !(AUTHOR.test(b.target) || HASH.test(b.target))) fail("bad target");
      // a request that was stopped stays stopped: whoever reads the chat knows it from the chat (it is the daemon's
      // word, like everything said here: it can only keep something from running, which the daemon can do anyway)
      const req = this.requests.get(b.target);
      if (req && !req.result && !req.over) req.stopped = true;
      // what an agent has open for the person is closed by a stop of it, or of that agent
      const open = this.asks.has(b.target) ? b.target : this.#open.get(b.target);
      if (open && !this.asks.get(open)!.end) this.#close(open, { how: "stopped", seq: e.seq });
    } else if (b.type === "request") {
      // the door exists only inside your own sandbox, and for you
      if (who !== "agent" && who !== "you") fail("only your agents or you can ask for a host command");
      // what you see must be what you sign: no characters that move the cursor, erase or reorder text
      if (/^[ \t\n]*$/.test(text(b.command, 8192, "command")) || CONTROL.test(b.command)) fail("bad command");
      const folder = b.cwd === undefined ? "/" : text(b.cwd, 4096, "folder");
      // a folder is written the one way that reads as where it is: no empty part, no "." and no ".." in it (what a
      // person is shown is where the script runs, not something that works out to another place)
      if (!folder.startsWith("/") || CONTROL.test(folder) || /[\n\t]/.test(folder)) fail("bad folder");
      if (folder !== "/" && folder.slice(1).split("/").some((part) => part === "" || part === "." || part === "..")) fail("bad folder");
      if (b.timeout !== undefined && !whole(b.timeout, 1, 3600)) fail("bad timeout");
      if (b.sudo !== undefined && b.sudo !== true) fail("bad sudo");
      this.#mark(e, by, b.ref);
      this.requests.set(e.hash, { hash: e.hash, seq: e.seq, at: e.at, by, command: b.command, cwd: b.cwd, timeout: b.timeout, sudo: b.sudo });
    } else if (b.type === "start") {
      const req = typeof b.request === "string" ? this.requests.get(b.request) : undefined;
      if (!req || req.started || req.result || req.over) fail("a start without its request, a second one, or one for a request that is over");
      if (!whole(b.at, 0, Number.MAX_SAFE_INTEGER) || typeof b.head !== "string" || !HASH.test(b.head)) fail("bad start");
      if (b.grant !== undefined && (typeof b.grant !== "string" || !HASH.test(b.grant))) fail("bad window");
      req.started = { at: b.at, head: b.head, grant: b.grant };
      req.declined = undefined;
    } else if (b.type === "declined") {
      const req = typeof b.request === "string" ? this.requests.get(b.request) : undefined;
      if (!req || req.started || req.result || req.over) fail("declined without its request, after it ran, or after it was over");
      if (!whole(b.at, 0, Number.MAX_SAFE_INTEGER) || CONTROL.test(text(b.why, 500, "reason"))) fail("bad reason");
      if (b.over !== undefined && b.over !== true) fail("bad refusal");
      req.declined = b.why;
      if (b.over) req.over = true;
    } else if (b.type === "result") {
      const req = typeof b.request === "string" ? this.requests.get(b.request) : undefined;
      if (!req || req.result || req.over) fail("a result without its request, a second one, or one for a request that is over");
      if (!["ran", "failed", "timeout", "stopped", "interrupted"].includes(b.outcome)) fail("bad outcome");
      if (!whole(b.at, 0, Number.MAX_SAFE_INTEGER)) fail("bad result");
      if (b.exit !== undefined && !whole(b.exit, 0, 255)) fail("bad exit");
      if (b.output !== undefined && (typeof b.output !== "string" || b.output.length > 70_000)) fail("bad output");
      if (b.ms !== undefined && !whole(b.ms, 0, Number.MAX_SAFE_INTEGER)) fail("bad duration");
      if (b.bytes !== undefined && !whole(b.bytes, 0, Number.MAX_SAFE_INTEGER)) fail("bad size");
      if ((b.left !== undefined && b.left !== true) || (b.lost !== undefined && b.lost !== true)) fail("bad result");
      if (b.note !== undefined && CONTROL.test(text(b.note, 200, "remark"))) fail("bad result");
      if (b.grant !== undefined && (typeof b.grant !== "string" || !HASH.test(b.grant))) fail("bad window");
      req.result = b;
    } else if (STATEMENTS.has(b.type) || b.type === "genesis") {
      fail(`${b.type} does not belong in the chat log`);
    }
    this.seq = e.seq;
    this.head = e.hash;
  }
}
