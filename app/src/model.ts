// What the page shows, worked out from the two logs this device has verified, with no page in it: the conversation
// folded into turns; what became of a request and whether a window is open, by the rules the door uses
// (src/core/log.ts: this file adds none) and in the door's time; what a removal takes along, in names; what a pairing link does
// to the box this browser is on; and what to keep of how far it has read. Pure: the tests hold it without a browser.
import { t } from "./i18n.ts";
import { locationOf } from "./files.ts";
import type { Heads } from "../../src/core/client.ts";
import { APPROVAL_MINUTES, type Ask, type Author, type Chat, covers, type Decision, type Entry, type GrantLevel, type LogName, type Request, type Roster, STEPS } from "../../src/core/log.ts";
import type { AgentInfo, PairLink } from "../../src/core/wire.ts";

/** Retained idle delegates and the lead waiting to start are not people working on this turn. */
export function team(agents: AgentInfo[], connected: boolean) {
  const lead = connected && agents.find((a) => a.name === "lead");
  const available = !!lead && !lead.coming && lead.state !== "gone";
  const helpers = new Set<string>();
  if (connected) {
    for (const a of agents) {
      if (a.name !== "lead" && !a.coming && a.state === "working") helpers.add(a.name);
    }
  }
  return { available, count: helpers.size };
}

export interface Line {
  seq: number;
  at: number;
  by: Author;
  text: string;
  /** An agent's message that is not whole: it was stopped in the middle of it (`stopped`), or went away there (`failed`). */
  cut?: "stopped" | "failed";
}
export interface Step {
  seq: number;
  at: number;
  agent: string;
  text: string;
  path?: string;
  /**
   * What the records say became of it (SPEC §5.3): it still runs, or it ended as done, failed or stopped. Nothing:
   * no end was ever said of it (an older record, a remark), or the box lost sight of it: how it ended is not known.
   */
  state?: "running" | "done" | "failed" | "stopped";
  /** The box's few words more about how it ended, such as "exit 1". */
  note?: string;
}
/** A device let in, or out: a line in the conversation, so that nobody joins unseen. */
export interface DeviceNote {
  seq: number; // its entry in the device list
  at: number;
  what: "joined" | "left";
  id: string;
  name: string;
  by?: string; // the device that signed it (nothing: the computer itself)
}
export type Item =
  | { kind: "say"; line: Line }
  // a note of the box's; with `failed`, what a turn of an agent's failed on, in Io's words (`line.by` is that agent),
  // and a short part of what its software or its model said about it (`quote`)
  | { kind: "note"; line: Line; failed?: { quote?: string } }
  | { kind: "stop"; line: Line }
  | { kind: "card"; req: Request } // the verified fold's own record of the request: what became of it is read there
  | { kind: "ask"; ask: Ask } // a question of the agent's, or a secret it asks for: the fold's own record, as above
  | { kind: "device"; note: DeviceNote };
export interface Turn {
  n: number;
  you?: Line;
  steps: Step[];
  items: Item[];
  first: { seq: number; at: number };
  last: { seq: number; at: number };
}

/** The two logs as this device has verified them (`entries`: the device list's own entries, to say what ended a window). */
export interface Logs {
  roster: Roster;
  chat: Chat;
  entries?: { box: Entry[] };
}

/** A window a yes opened, as it stands: scripts it covers run without asking until `until` (the door's time). */
export interface Win {
  request: string; // the request whose approval opened it (its name)
  level: GrantLevel;
  until: number;
  by: string;
  // open; ending: its end is stored and the door has not confirmed that it read it; ended: by "End now"; never: it
  // did not open, who is in had changed by the time it was stored (the yes is a plain yes); closed: its time is up;
  // gone: its device was removed
  state: "open" | "ending" | "ended" | "never" | "closed" | "gone";
}

/**
 * The window that came with decision `d`, as it stands. `now`: the door's time; `confirmed`: how far the door has
 * read of the device list. The one place that says whether a window is open, and what ended one: the entry that did
 * is named in the window itself (an "End now", or its own yes when it did not open).
 */
export function windowOf(d: Decision, logs: Logs, now: number, confirmed: number): Win | undefined {
  const g = d.grant;
  if (!g || !d.run) return undefined;
  // (an end that is stored counts once the door has confirmed reading it; until then, and while its time lasts, it is ending)
  const ended = () => g.revoked === d.seq ? "never" : confirmed < g.revoked! && now <= g.until ? "ending" : "ended";
  const state = !logs.roster.devices.has(d.by) ? "gone" : g.revoked !== undefined ? ended() : now > g.until ? "closed" : "open";
  return { request: d.request, level: g.level, until: g.until, by: d.by, state };
}

/** The windows that are open, or ending and not yet confirmed closed: what runs without asking right now. */
export function windows(logs: Logs, now: number, confirmed: number): Win[] {
  const out: Win[] = [];
  for (const d of logs.roster.decisions.values()) {
    const w = windowOf(d, logs, now, confirmed);
    if (w && (w.state === "open" || w.state === "ending")) out.push(w);
  }
  return out;
}

/**
 * What became of a request, each from an entry that says so:
 * - ask: nothing yet; it needs you (`declined`: the door would not run it, why, and that it can still be decided);
 * - allowed: a window of yours covers it, and your computer has not said yet that it runs;
 * - approved: a device said yes, and your computer has not said yet that it runs (the yes is good until `until`);
 * - lapsed: a yes that will not run: too old for the door ("late"), or its device was removed ("gone");
 * - running: the door's signed word that it started;
 * - refused: a device said no;
 * - unrun: the door's signed word that it did not run it and never will, and why (`by`: who had said yes, if anyone);
 *   or, with `withdrawn`, the conversation's own: it was stopped before it began (by a stop of it, or of the agent
 *   that asked), so no yes makes it run, and the door says so if one comes;
 * - done: the door's signed result.
 */
export type CardState =
  | { kind: "ask"; declined?: string }
  | { kind: "allowed"; window: Win }
  | { kind: "approved"; by: string; until: number }
  | { kind: "lapsed"; by: string; why: "late" | "gone" }
  | { kind: "running"; since: number; by?: string; window?: string }
  | { kind: "refused"; by: string }
  | { kind: "unrun"; by?: string; why: string; withdrawn?: true }
  | { kind: "done"; result: NonNullable<Request["result"]>; by?: string; window?: string };

/** `now`: the door's time. `open`: the open windows, when whoever asks has them already (one walk for many cards). */
export function stateOf(req: Request, logs: Logs, now: number, open: Win[] = windows(logs, now, Infinity)): CardState {
  const d = logs.roster.decisions.get(req.hash);
  if (req.result) return { kind: "done", result: req.result, by: d?.run ? d.by : undefined, window: req.result.grant };
  if (req.started) return { kind: "running", since: req.started.at, by: d?.run ? d.by : undefined, window: req.started.grant };
  // (that a refusal ends the request is the door's to say, in the refusal itself: never worked out from who decided what)
  if (req.over) return { kind: "unrun", by: d?.run ? d.by : undefined, why: req.declined ?? "" };
  if (d && !d.run) return { kind: "refused", by: d.by };
  // (stopped before it began: withdrawn. It will not begin, whatever is decided: §5.4)
  if (req.stopped) return { kind: "unrun", by: d?.run ? d.by : undefined, why: t("It was stopped before it began."), withdrawn: true };
  if (d) {
    if (!logs.roster.devices.has(d.by)) return { kind: "lapsed", by: d.by, why: "gone" };
    const until = d.at + APPROVAL_MINUTES * 60_000;
    return now > until ? { kind: "lapsed", by: d.by, why: "late" } : { kind: "approved", by: d.by, until };
  }
  if (!req.declined) {
    const w = open.find((w) => w.state === "open" && covers(logs.roster, logs.roster.decisions.get(w.request), logs.chat, req));
    if (w) return { kind: "allowed", window: w };
  }
  return { kind: "ask", declined: req.declined };
}

export class Conversation {
  turns: Turn[] = [];
  cards = new Map<string, Turn>(); // the turn each request's card is in
  last = { seq: -1, at: 0 };
  #notes: DeviceNote[];
  #running = new Map<string, { step: Step; turn: Turn }>(); // the steps that are running, by their entry (at most `STEPS`, as §5.3 counts them)
  #said = new Map<string, { line: Line; turn: Turn }>(); // the last messages agents said, by their entry: one of them may be marked as cut off
  #owed: Turn[] = []; // the turns the lead is still answering, oldest first, while newer words of yours wait behind them (see add)
  #cmdTurns: { turn: Turn; labels: Set<string>; reply: boolean }[] = []; // control command turns awaiting their lead step/reply while an earlier turn is still answering
  #cmdSteps = new Map<string, Turn>(); // running control-command step entry hash -> its command turn (when it may emit a direct lead status reply)
  #nextCmdReply?: { turn: Turn; at: number }; // command turn whose step just finished with a direct status reply queued next from lead

  /** `notes`: who was let in and out, by the device list; each takes its place in the conversation by its time. */
  constructor(notes: DeviceNote[] = []) {
    this.#notes = [...notes].sort((a, b) => a.at - b.at || a.seq - b.seq);
  }

  /** The conversation as the logs have it now: every chat entry in order, the device list's notes among them. */
  static from(entries: Entry[], chat: Chat, notes: DeviceNote[] = []): Conversation {
    const c = new Conversation(notes);
    for (const e of entries) c.add(e, chat);
    c.#due(Infinity);
    return c;
  }

  /** Folds one chat entry in; returns the turn it changed (an old one, when a start or a result arrives late). */
  add(e: Entry, chat: Chat): Turn {
    const b = e.body, at = { seq: e.seq, at: e.at };
    this.#due(e.at);
    this.last = at;
    if (b.type === "say" && e.by.kind === "you") {
      // Your words that come before the lead has answered the ones before them wait for that answer, as a harness
      // that queues them has them wait: what the agents do next, and the lead's answer, belong to the turn the lead
      // was answering, and the new turn begins under it. (Not after a quarter of an hour in which that turn heard
      // nothing: then the new words are a turn of their own, whatever came before.)
      // (more than one may wait so: the lead answers them one after another, each in its turn)
      // (after /clear nothing is owed: Cora starts fresh, and what she was answering before is let go with it)
      const prev = this.turns.at(-1);
      // Any later user message invalidates an unconsumed adjacent command status reply slot (e.g. legacy v0.3.7 boxes).
      this.#nextCmdReply = undefined;
      if (/^\/clear$/.test(b.text.trim())) {
        this.#owed = [];
        this.#cmdTurns = [];
        this.#cmdSteps.clear();
      } else if (prev && !this.#owed.includes(prev) && owes(prev, e)) this.#owed.push(prev);
      const t = this.#start(at, { ...at, by: e.by, text: b.text });
      const cmd = commandMeta(b.text);
      if (cmd) {
        this.#cmdTurns.push({ turn: t, ...cmd });
        if (this.#cmdTurns.length > STEPS) this.#cmdTurns.shift();
      }
      return t;
    }
    if (b.type === "start" || b.type === "result" || b.type === "declined") return this.cards.get(b.request) ?? this.#current(at);
    // an answer, the note that a secret is kept, and a stop of the question itself change the card they are for; so
    // does a stop of a request that had not begun (it is withdrawn: its card says so, and no line beside it does)
    const begun = (hash: string) => !!chat.requests.get(hash)?.started || !!chat.requests.get(hash)?.result;
    const asked = b.type === "answer" ? b.question : b.type === "kept" ? b.secret : b.type === "model.set" ? b.ask
      : b.type === "stop" && (chat.asks.has(b.target) || (chat.requests.has(b.target) && !begun(b.target))) ? b.target : undefined;
    if (asked !== undefined) return this.cards.get(asked) ?? this.#current(at);
    // how a step ended, or that a message was cut off: said of the step or the message it names (anything else it
    // names means nothing, and shows nothing)
    if (b.type === "ended") {
      const by = e.by.kind === "agent" ? e.by.name : undefined, ran = this.#running.get(b.of), said = this.#said.get(b.of);
      if (ran && ran.step.agent === by) {
        this.#running.delete(b.of);
        // (`lost`: the box did not follow it to its end, and nothing is known of how it ended)
        ran.step.state = b.how === "lost" ? undefined : b.how;
        ran.step.note = b.note;
        const cmdTurn = this.#cmdSteps.get(b.of);
        if (cmdTurn) {
          this.#cmdSteps.delete(b.of);
          if (b.how === "done" && b.note === undefined) this.#nextCmdReply = { turn: cmdTurn, at: e.at };
        }
        return ran.turn;
      }
      if (said && said.line.by.kind === "agent" && said.line.by.name === by && (b.how === "stopped" || b.how === "failed")) {
        said.line.cut = b.how;
        return said.turn;
      }
      return this.#current(at);
    }
    // Control command status replies (/goal, /goal pause, /goal clear) arrive immediately after `ended`.
    // Keep the slot across concurrent tool steps/activities from an answering turn, but expire it after 10s
    // or on lead failure / next user message (so legacy v0.3.7 boxes without a status reply cannot steal later answers).
    if (b.type === "say" && isLead(e.by) && this.#nextCmdReply) {
      const slot = this.#nextCmdReply;
      this.#nextCmdReply = undefined;
      if (e.at - slot.at <= 10_000) {
        const t = slot.turn;
        t.last = at;
        const line: Line = { ...at, by: e.by, text: b.text };
        t.items.push({ kind: "say", line });
        this.#said.set(e.hash, { line, turn: t });
        if (this.#said.size > STEPS) this.#said.delete(this.#said.keys().next().value!);
        return t;
      }
    }
    if (isLead(e.by) && b.type === "failed") this.#nextCmdReply = undefined;
    // Control command steps attach to their own command turn instead of the earlier answering turn.
    if (b.type === "step" && isLead(e.by) && this.#cmdTurns.length) {
      const idx = this.#cmdTurns.findIndex((c) => c.labels.has(b.text));
      if (idx >= 0) {
        const cmd = this.#cmdTurns.splice(idx, 1)[0];
        const t = cmd.turn;
        t.last = at;
        const step: Step = { ...at, agent: agentName(e.by), text: b.text, path: b.path, state: "running" };
        t.steps.push(step);
        this.#running.set(e.hash, { step, turn: t });
        if (cmd.reply) {
          this.#cmdSteps.set(e.hash, t);
          if (this.#cmdSteps.size > STEPS) this.#cmdSteps.delete(this.#cmdSteps.keys().next().value!);
        }
        if (this.#running.size > STEPS) {
          const [oldest, lost] = this.#running.entries().next().value!;
          this.#running.delete(oldest);
          this.#cmdSteps.delete(oldest);
          lost.step.state = undefined;
        }
        return t;
      }
    }
    // (an agent's work goes to the turn the lead is answering; the rest, to the newest)
    const t = e.by.kind === "agent" ? this.answering() ?? this.#current(at) : this.#current(at);
    t.last = at;
    // the lead's answer, or its failure, ends the wait of the turn it answers; a stop of yours ends every wait, and so
    // does a note of the box's (it says what became of the agents, and of what waited for them)
    if ((b.type === "say" || b.type === "failed") && isLead(e.by)) this.#owed.shift();
    else if ((b.type === "say" || b.type === "failed") && e.by.kind === "box" || b.type === "stop") {
      this.#owed = [];
      this.#cmdTurns = [];
      this.#cmdSteps.clear();
      this.#nextCmdReply = undefined;
    }
    if (b.type === "say") {
      const line: Line = { ...at, by: e.by, text: b.text };
      t.items.push({ kind: e.by.kind === "box" ? "note" : "say", line });
      if (e.by.kind === "agent") {
        this.#said.set(e.hash, { line, turn: t });
        if (this.#said.size > STEPS) this.#said.delete(this.#said.keys().next().value!);
      }
    } else if (b.type === "activity") t.steps.push({ ...at, agent: agentName(e.by), text: b.text, path: b.path });
    else if (b.type === "step") {
      // a step whose end the box will say: running from here on. With more than so many, the oldest is lost
      const step: Step = { ...at, agent: agentName(e.by), text: b.text, path: b.path, state: "running" };
      t.steps.push(step);
      this.#running.set(e.hash, { step, turn: t });
      if (this.#running.size > STEPS) {
        const [oldest, lost] = this.#running.entries().next().value!;
        this.#running.delete(oldest);
        lost.step.state = undefined;
      }
    } else if (b.type === "failed") t.items.push({ kind: "note", line: { ...at, by: e.by, text: b.text }, failed: { quote: b.quote } });
    else if (b.type === "stop") t.items.push({ kind: "stop", line: { ...at, by: e.by, text: b.target } });
    else if (b.type === "request") {
      const req = chat.requests.get(e.hash);
      if (req) (this.cards.set(e.hash, t), t.items.push({ kind: "card", req }));
    } else if (b.type === "question" || b.type === "secret" || b.type === "model.ask") {
      const ask = chat.asks.get(e.hash);
      if (ask) (this.cards.set(e.hash, t), t.items.push({ kind: "ask", ask }));
    }
    // (a kind of entry this app does not know yet keeps its place and shows nothing)
    return t;
  }

  /** A device was let in or out just now: said where the conversation is. */
  note(n: DeviceNote): Turn {
    const t = this.#current({ seq: this.last.seq, at: n.at });
    t.items.push({ kind: "device", note: n });
    return t;
  }

  #due(at: number): void {
    while (this.#notes.length && this.#notes[0].at <= at) this.note(this.#notes.shift()!);
  }

  #start(at: { seq: number; at: number }, you?: Line): Turn {
    const t: Turn = { n: this.turns.length, you, steps: [], items: [], first: at, last: at };
    this.turns.push(t);
    return t;
  }

  #current(at: { seq: number; at: number }): Turn {
    return this.turns.at(-1) ?? this.#start(at);
  }

  /** The turn the lead's work goes to now: the one it is still answering while newer words wait, or else the newest. */
  answering(): Turn | undefined {
    return this.#owed[0] ?? this.turns.at(-1);
  }

  /**
   * The turns that hold a card which may still change: a request nothing has settled yet, or one whose yes opened a
   * window (it says how that window stands). What a decision, the door's word or the passing of time is drawn into.
   */
  unsettled(roster: Roster): Turn[] {
    return this.turns.filter((t) => t.items.some((it) => it.kind === "ask" ? !it.ask.end : it.kind === "card" && (!it.req.result || roster.decisions.get(it.req.hash)?.grant)));
  }

  /** Requests that need you: nobody has decided them and no open window lets them through. */
  pending(logs: Logs, now: number, open = windows(logs, now, Infinity)): Request[] {
    const out: Request[] = [];
    for (const t of this.turns) for (const it of t.items) if (it.kind === "card" && stateOf(it.req, logs, now, open).kind === "ask") out.push(it.req);
    return out;
  }

  /** Files the agents worked on that the person's files can open (`opens`), newest first. */
  recent(limit = 6): string[] {
    const out: string[] = [];
    for (let i = this.turns.length - 1; i >= 0 && out.length < limit; i--) {
      const steps = this.turns[i].steps;
      for (let j = steps.length - 1; j >= 0 && out.length < limit; j--) {
        const p = steps[j].path;
        if (p && !p.endsWith('/') && opens(p) && !out.includes(p)) out.push(p);
      }
    }
    return out;
  }
}

const isLead = (by: Author) => by.kind === "agent" && by.name === "lead";

/**
 * Whether the person's files can open a file of a step: one in /work or /shared, the folders the files service (the
 * person's own agent's user) shows. A file in an agent's own home is that agent's alone: it is words, not a file.
 */
export const opens = (path: string): boolean => !!locationOf("", path)?.segments.length;

/**
 * Whether the lead still owes turn `t` its answer when your next words come (entry `e`): the turn began with your words,
 * nothing of the lead's has answered it (a message, a failure), nobody was stopped in it, and it heard something in
 * the last quarter of an hour. (Words that answer what the lead asked there, a question or a secret, wait for nothing:
 * they are what it waited for.)
 */
function owes(t: Turn, e: Entry): boolean {
  return !!t.you && !quiet(t.you.text) && !unset(t) && e.at - t.last.at < 15 * 60_000 && !t.items.some((it) =>
    it.kind === "stop" || ((it.kind === "say" || (it.kind === "note" && it.failed)) && isLead(it.line.by)) ||
    // (a note of the box's in it: what became of the message is said, and the lead owes it nothing, as when no agent
    // was there to take it)
    (it.kind === "note" && it.line.by.kind === "box") || (it.kind === "ask" && it.ask.end?.how === "said" && it.ask.end.seq === e.seq)
  );
}

/**
 * The person's message is one of the commands Cora's software takes that do not start a model turn
 * (/clear, /compact, /plan, /plan off, bare /goal, /goal status|pause|resume|clear): no model answer is owed to it,
 * and what is said next is a turn of its own.
 */
export const quiet = (text: string): boolean =>
  /^\/(?:clear|compact|plan(?:\s+[Oo][Ff][Ff])?|goal(?:\s+(?:[Ss][Tt][Aa][Tt][Uu][Ss]|[Pp][Aa][Uu][Ss][Ee]|[Rr][Ee][Ss][Uu][Mm][Ee]|[Cc][Ll][Ee][Aa][Rr]))?)$/
    .test(text.trim());

/** Expected step label(s) and whether a harness control command may emit a direct lead status `say`. */
function commandMeta(text: string): { labels: Set<string>; reply: boolean } | undefined {
  const m = /^\/(compact|goal|plan)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return undefined;
  const cmd = m[1], arg = (m[2] ?? "").trim();
  if (cmd === "compact") return arg ? undefined : { labels: new Set(["Requested conversation compaction"]), reply: false };
  if (cmd === "plan") {
    if (!arg) return { labels: new Set(["Entered plan mode"]), reply: false };
    if (arg.toLowerCase() === "off") return { labels: new Set(["Left plan mode"]), reply: false };
    return undefined;
  }
  if (!arg || /^status$/i.test(arg)) return { labels: new Set(["Looked at the goal"]), reply: true };
  if (/^pause$/i.test(arg)) return { labels: new Set(["Paused the goal"]), reply: true };
  if (/^clear$/i.test(arg)) return { labels: new Set(["Cleared the goal"]), reply: true };
  if (/^resume$/i.test(arg)) return { labels: new Set(["Resumed the goal"]), reply: false };
  return undefined;
}

/** A /goal or /plan task of the person's that Cora's software did not take (its step failed): no answer comes to it. */
const unset = (t: Turn): boolean => /^\/(goal|plan)\s/.test(t.you?.text.trim() ?? "") && t.steps.find((s) => s.agent === "lead")?.state === "failed";

/** What the person's agents have asked and nothing has closed: a question to answer, a secret to type. */
export function asking(chat: Chat): Ask[] {
  return [...chat.asks.values()].filter((a) => !a.end);
}

export function agentName(by: Author): string {
  return by.kind === "agent" ? by.name : by.kind === "guest" ? `${by.agent}@${by.box.slice(0, 6)}` : by.kind === "you" ? "you" : "box";
}

/**
 * Is that agent working right now, by the box's account; left out: is any of the person's agents (the lead, its
 * workers, or an agent it handed a task to), so that a stop is offered while anything of theirs runs.
 */
export function working(agents: AgentInfo[], who?: string): boolean {
  return agents.some((a) => (who === undefined || a.name === who) && a.state === "working");
}

/**
 * What removing device `id` does, in what a person is shown before they say yes. Which devices stay and which leave
 * is the client's to say (`by`: its `removal(id)`, the one place that rule lives); this adds their names, what else
 * ends with them, and how many will be left.
 */
export function removal(roster: Roster, me: string, id: string, by: { keep: string[]; leaving: Set<string> }) {
  const name = (d: string) => roster.devices.get(d)?.name ?? t("a device");
  return {
    gone: [...by.leaving].filter((d) => d !== id).map(name), // what leaves with it
    alone: by.keep.filter((d) => d !== me).map(name), // what stays on its own
    self: by.keep.includes(me), // this device stays, on its own
    // invitations and visits end with the device that signed them
    guests: [...roster.guests.values()].filter((g) => by.leaving.has(g.by)).map((g) => g.agent),
    visits: [...roster.visits.values()].filter((v) => by.leaving.has(v.by)).map((v) => v.agent),
    left: roster.devices.size - by.leaving.size, // devices that will be in afterwards
  };
}

/** Unknown capabilities are deliberately inconclusive, especially with an older host. */
export function unlockRisk(devices: readonly { id: string; canUnlock?: boolean }[], leaving: ReadonlySet<string>) {
  if (devices.some((d) => d.canUnlock === true && !leaving.has(d.id))) return "safe";
  if (!devices.length || devices.some((d) => d.canUnlock === undefined)) return "unknown";
  return devices.some((d) => d.canUnlock && leaving.has(d.id)) ? "last" : "unknown";
}

/** What this browser is on, as far as a link is concerned (the kept record has these and more). */
export interface Belongs {
  box?: { boxId: string; relay: string };
  parted?: string;
  setup?: unknown;
  joining?: { link: PairLink };
}

/**
 * What a pairing link does to this browser. A link is only an address anyone can make, so it never does anything by
 * itself: every answer but "in" is a question put to the person, and staying is the default.
 * - join: this browser has nothing (or was removed and forgot its key): it would join that computer, with a new key;
 * - in: it is on that computer already (the link's code is not used);
 * - again: it is on that computer, and stopped because the history parted: it would join anew, with a new key;
 * - reach: the same computer, reached through another relay than the one this browser knows;
 * - move: it is on another computer, or setting one up: it would leave that for the link's.
 */
export function whatLinkDoes(on: Belongs | undefined, link: PairLink): "join" | "in" | "again" | "reach" | "move" {
  if (on?.joining && on.joining.link.box === link.box && on.joining.link.code === link.code) return "in";
  if (on?.box?.boxId === link.box) return on.parted ? "again" : on.box.relay === link.relay ? "in" : "reach";
  return on?.box || on?.setup ? "move" : "join";
}

/**
 * What to keep of how far this browser has read. `kept`: what it holds already (another tab may have written it);
 * `mine`: the last entries this tab has verified; `at`: the hash this tab holds at a place. The same place must hold
 * the same entry in both, compared by hash and not by number: where it does not, two tabs of one browser were shown
 * two histories (`parted` says where), and nothing is kept. Only ever forwards.
 */
export function mergeHeads(kept: Heads | undefined, mine: Heads, at: (log: LogName, seq: number) => string | undefined): { heads: Heads; moved: boolean; parted?: string } {
  const heads: Heads = { ...kept };
  let moved = false;
  for (const log of ["box", "chat"] as const) {
    const k = kept?.[log], m = mine[log];
    if (log === "chat") {
      const kr = k?.reset ?? 0, mr = m?.reset ?? 0;
      if (mr > kr) {
        if (m) heads.chat = m;
        else delete heads.chat;
        moved = true;
        continue;
      }
      if (mr < kr) continue;
    }
    if (!m) continue;
    if (k && k.seq >= 0 && k.seq <= m.seq && at(log, k.seq) !== k.hash) {
      return { heads: { ...kept }, moved: false, parted: `another tab of this browser was shown a different entry ${k.seq} of the ${log === "box" ? "device list" : "conversation"}` };
    }
    if (!k || k.seq < m.seq) (heads[log] = m, moved = true);
  }
  return { heads, moved };
}

/** The earlier work in a reply, summarized by the verb each step starts with. */
export function summary(steps: Step[]): string {
  const kinds: [RegExp, (n: number) => string][] = [
    [/^read\b/i, (n) => n === 1 ? t("read a file") : t("read {count} files", { count: n })],
    [/^(searched|looked up|found)\b/i, (n) => n === 1 ? t("searched once") : t("searched {count} times", { count: n })],
    [/^(edited|wrote|changed|created|removed|deleted|moved)\b/i, (n) => n === 1 ? t("changed a file") : t("changed {count} files", { count: n })],
    [/^(ran|executed)\b/i, (n) => n === 1 ? t("ran a command") : t("ran {count} commands", { count: n })],
    [/^(opened|browsed|visited|clicked|typed|pressed|scrolled|looked at the page)\b/i, (n) => n === 1 ? t("used the browser once") : t("used the browser {count} times", { count: n })],
  ];
  const counts = new Map<number, number>();
  let other = 0;
  for (const s of steps) {
    const k = kinds.findIndex(([re]) => re.test(s.text));
    if (k < 0) other++;
    else counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const parts = [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([k, n]) => kinds[k][1](n));
  if (other) parts.push(parts.length
    ? other === 1 ? t("1 other step") : t("{count} other steps", { count: other })
    : other === 1 ? t("1 step") : t("{count} steps", { count: other }));
  // (and what did not go well, by what the records say of each step: a line of work is not all ticks)
  for (const how of ["failed", "stopped"] as const) {
    const n = steps.filter((s) => s.state === how).length;
    if (n) parts.push(how === "failed" ? t("{count} failed", { count: n }) : t("{count} stopped", { count: n }));
  }
  const text = parts.join(", ");
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}
