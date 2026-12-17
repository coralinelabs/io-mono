import { unb64 } from "../core/bytes.ts";
import { SIZE } from "../core/suite.ts";
import { readState } from "../exec/state.ts";
// Our agents in other boxes' chats. This box connects there as a guest, with its daemon's key (the other box's owner
// invited it; ours allowed the visit): one connection for each visited box, for all of our agents invited there. What
// is said to one of our agents there reaches the visits harness as that visit's own conversation, and what it
// answers goes back; our own chat records it first, so the person always sees where their agents spoke. The same
// for a file it writes in that box's shared folder, or leaves in ours: noted here before it is asked for (what it
// lists and reads there is not).
// The other box is not ours and not trusted: it decides who it says spoke, never how much our agents do for it. How
// often an agent of ours is prompted from there, and how long agents go on among themselves, is counted for each
// visit and kept across connections (hanging up and letting us come back starts nothing anew).
import type { Pipe } from "../core/channel.ts";
import { Client } from "../core/client.ts";
import { type Identity, sameKey } from "../core/keys.ts";
import { addressees, type Entry, type Visit } from "../core/log.ts";
import { type Abroad, AGENT_TURNS, type Agents, why } from "./agents.ts";
import type { Logs } from "./logs.ts";
import { clip } from "./sandbox.ts";
import { pause } from "./wait.ts";

/** At most this many messages from another box's chat reach one visiting agent of ours in an hour, whoever is said to send them. */
export const VISIT_PROMPTS = 60;
/**
 * The pause before joining a box again: it grows from `first` to `most` with every try, and starts over only after a
 * visit that held for `steady` (a box that lets us in and hangs up is not joined the faster for it). `silent`: how
 * long a box we are joining may say nothing (a long conversation takes its time to arrive; silence is not that).
 * Tests lower them.
 */
export const pauses = { first: 5_000, most: 300_000, steady: 60_000, silent: 30_000 };

/** What is counted for one visit (`<box>/<agent>`), for as long as the device list allows it. */
interface Counted {
  hour: number[]; // when our agent was prompted from that chat, this past hour
  turns: number; // messages from that chat's agents to ours since a person spoke there
  told: boolean; // our agent has been told where it is
}

export class Visits implements Abroad {
  #me: Identity;
  #logs: Logs;
  #agents: Agents;
  #dial: (boxId: string, relay: string) => Promise<Pipe>;
  #there = new Map<string, Client>(); // the box we are in now, by its id
  #joining = new Set<string>(); // boxes that have their loop
  #opening = new Map<string, Pipe>(); // the connection of a join that is under way, by box
  #counted = new Map<string, Counted>();
  #closed = new AbortController();

  /**
   * `me`: the daemon's key (other boxes invite it). `dial`: reaches another box through the relay its owner named.
   */
  constructor(me: Identity, logs: Logs, agents: Agents, dial: (boxId: string, relay: string) => Promise<Pipe>) {
    this.#me = me;
    this.#logs = logs;
    this.#agents = agents;
    this.#dial = dial;
    // whoever is in changed: what we may visit is looked at again, whatever wrote the entry
    logs.listen((log, e) => log === "box" && e.body.type !== "decide" && e.body.type !== "revoke" && this.ready());
  }

  /** Our agents that may be in `box`'s chat now, by the device list. */
  #allowed(box: string): Visit[] {
    return this.#logs.roster.activeVisits().filter((v) => v.box === box);
  }

  /**
   * The device list as it is now: every box we may visit has its loop (while a visits agent is attached), a box that
   * none of ours may visit any more is left, and what was counted for a visit that ended is forgotten.
   */
  ready(): void {
    const boxes = new Set(this.#logs.roster.activeVisits().map((v) => v.box));
    for (const [box, c] of this.#there) if (!boxes.has(box)) c.close();
    for (const [box, pipe] of this.#opening) if (!boxes.has(box)) pipe.close(); // (a join under way ends with its visit, not at its own deadline)
    for (const visit of this.#counted.keys()) if (!this.#logs.roster.visits.has(visit)) this.#counted.delete(visit);
    for (const box of boxes) if (!this.#joining.has(box)) void this.#keep(box);
  }

  /**
   * For as long as the device list allows a visit to `box` and a visits agent is attached, Io keeps it up: a
   * connection that ends, or a join that fails (the other owner has not invited us yet, their box is away), is tried
   * again after a pause that grows, and said once an hour.
   */
  async #keep(box: string): Promise<void> {
    this.#joining.add(box);
    try {
      for (let wait = pauses.first; !this.#closed.signal.aborted && this.#agents.visiting && this.#allowed(box).length; wait = Math.min(wait * 2, pauses.most)) {
        const since = Date.now();
        await this.#join(box).catch((e) => {
          if (this.#closed.signal.aborted || !this.#allowed(box).length) return; // (given up from here: not news)
          console.error(`io-box: visit to box ${box}: ${why(e)}`); // (their words go to the daemon's log, never into a note)
          this.#logs.note(`Our agents could not join the chat of box ${box.slice(0, 8)}; Io keeps trying.`, true);
        });
        if (Date.now() - since > pauses.steady) wait = pauses.first / 2; // it held: the next pause is the first one again
        await pause(wait, this.#closed.signal);
      }
    } finally {
      this.#joining.delete(box);
    }
  }

  /** Joins that chat and stays until the connection ends; throws if it cannot join. */
  async #join(box: string): Promise<void> {
    const v = this.#allowed(box)[0];
    // What is dialed here is that box at this key, whole. A visit may end while the dial or the join is under way,
    // and be allowed again naming another key: the connection is kept only while a visit still names the key it was
    // made for (not just the box), and is otherwise let go; the visit there is now is joined at its own key next.
    const still = () => !this.#closed.signal.aborted && this.#allowed(box).some((now) => sameKey(now.key, v.key));
    let live = false, left!: () => void;
    const ended = new Promise<void>((r) => left = r);
    const credential = await readState<{ rootFp: string; slot: string; channel: string }>(`${this.#logs.dir}/visits/${box}.json`);
    if (!credential) throw new Error("the visit has no scoped channel credential");
    const rootFp = unb64(credential.rootFp, SIZE.hash);
    const slot = unb64(credential.slot, SIZE.id), channelKey = unb64(credential.channel, SIZE.hash);
    const reach = async () => {
      const pipe = await this.#dial(box, v.relay);
      if (!still()) pipe.close();
      // (a box that lets us in and then says nothing is given up on by the client itself, which closes what it had open)
      else this.#opening.set(box, pipe);
      return pipe;
    };
    const c = await Client.dial(reach, { me: this.#me, box: { id: box, key: v.key }, name: "a visiting box", guest: true, keep: 1, deadline: pauses.silent, role: "guest", rootFp, slot, channelKey }, {
      // what was said before we arrived is history, not a question
      entry: (_log, e) => live && this.#heard(box, e),
      closed: () => left(),
    }).catch((e) => {
      if (!still()) return undefined; // (the visit ended while it was dialed: given up, and not news)
      throw e;
    }).finally(() => this.#opening.delete(box));
    if (!c) return;
    // the visits may have ended while we were joining (their signer was removed): then we leave at once
    if (!still() || this.#there.has(box)) return c.close();
    this.#there.set(box, c);
    live = true;
    await ended;
    if (this.#there.get(box) === c) this.#there.delete(box);
  }

  #count(visit: string): Counted {
    let n = this.#counted.get(visit);
    if (!n) this.#counted.set(visit, n = { hour: [], turns: 0, told: false });
    return n;
  }

  /** Something was said in a chat we visit. Each of our agents there hears what is said to it by name, within its bounds. */
  #heard(box: string, e: Entry): void {
    // (a row from another box is that box's word: nothing in it is taken for more than text; our own words coming back are not news)
    const b = e.body as { type: string; text?: unknown; to?: unknown }, by = e.by as { kind?: string; name?: unknown; box?: unknown };
    if (b.type !== "say" || typeof b.text !== "string" || (by.kind === "guest" && by.box === this.#logs.boxId)) return;
    const named = addressees({ text: b.text, to: Array.isArray(b.to) ? b.to.filter((t) => typeof t === "string") : undefined });
    for (const { agent } of this.#allowed(box)) {
      const visit = `${box}/${agent}`, n = this.#count(visit);
      if (by.kind === "you") n.turns = 0; // a person spoke (so that box says): the agents may go on
      if (!named.includes(agent)) continue;
      if (by.kind !== "you" && ++n.turns > AGENT_TURNS) continue; // agents alone: ours waits for a person
      const now = Date.now();
      while (n.hour.length && n.hour[0] < now - 3_600_000) n.hour.shift();
      if (n.hour.length >= VISIT_PROMPTS) {
        this.#logs.note(`Our ${agent} answered ${VISIT_PROMPTS} messages in the chat of box ${box.slice(0, 8)} this past hour; it waits before answering more there.`, true);
        continue;
      }
      n.hour.push(now);
      const who = by.kind === "you" ? "the host's owner" : clip(by.kind === "agent" ? by.name : by.kind, 60);
      // the first time, the agent learns where it is: the harness knows nothing of boxes or visits
      const intro = n.told ? "" : `(You are "${agent}", visiting the chat of another box as a guest. Each ` +
        `message says who wrote it; answer in your own words, they are posted there as "${agent}". The folder ` +
        `/shared on your own machine is your own box's: what its agent gave you to take along, and where you ` +
        `leave what you bring back for it; you read and write it like any folder. If you were given the tools ` +
        `shared_list, shared_read and shared_write: they are for the shared folder of the box you visit, where ` +
        `its own agent puts what you are to have.)\n\n`;
      n.told = true;
      this.#agents.toVisit(visit, `${intro}[${who}] ${clip(b.text, 60_000)}`)
        .catch((err) => console.error(`io-box: visit ${visit}: ${why(err)}`)); // not a note: that box chose the words
    }
  }

  has(visit: string): boolean {
    return this.#logs.roster.visits.has(visit) && this.#there.has(visit.slice(0, visit.indexOf("/")));
  }

  /** Our agent answers in another box's chat. Our own chat records it first, so the person always sees where it spoke. */
  async said(visit: string, text: string): Promise<void> {
    const v = this.#logs.roster.visits.get(visit); // (the name is the visits account's to give: only a visit that is allowed counts)
    if (!v) return;
    const c = this.#there.get(v.box), there = v.box.slice(0, 8);
    const away = () => this.#logs.note(`Our ${v.agent} answered in the chat of box ${there}, but is not there at the moment.`, true);
    if (!c) return away();
    await this.#logs.write({ kind: "agent", name: v.agent }, { type: "activity", text: `said in the chat of box ${there}: ${text}` });
    // The record took its time. This very visit may have ended meanwhile (another agent of ours can keep the
    // connection there open), and the connection may be another one by now: the answer goes out only under the
    // allowance it was given under, on the connection it was meant for. Otherwise the person is told it did not.
    if (this.#logs.roster.visits.get(visit) !== v || this.#there.get(v.box) !== c) return away();
    await c.say(text, undefined, v.agent).catch((e) => console.error(`io-box: visit ${visit}: ${why(e)}`));
  }

  /**
   * A file request in the shared folder of the box a visit is to, sent as a guest there (which is all our agent is
   * in that box: the conversation and the shared folder). Only under a visit that stands, on the connection it runs
   * on; the answer is that box's word.
   */
  async shared(visit: string, op: "list" | "read" | "write", path: string, text?: string, rev?: string): Promise<unknown> {
    const v = this.#logs.roster.visits.get(visit), c = v && this.#there.get(v.box);
    if (!v || !c) throw new Error("our agent is not in that box's conversation at the moment");
    // (what our agent changes in another box's folder is in our conversation first, as what it says there is)
    if (op === "write") await this.#logs.write({ kind: "agent", name: v.agent }, { type: "activity", text: `writes ${clip(path, 200)} in the shared folder of box ${v.box.slice(0, 8)}` });
    if (this.#logs.roster.visits.get(visit) !== v || this.#there.get(v.box) !== c) throw new Error("our agent is not in that box's conversation at the moment");
    return await c.files(op, path, text, rev, op === "write" ? v.agent : undefined);
  }

  close(): void {
    this.#closed.abort();
    for (const c of this.#there.values()) c.close();
    for (const pipe of this.#opening.values()) pipe.close();
  }
}
