import type { ToBox } from "../core/wire.ts";
// Runs: the only code in the daemon that knows a door exists. The daemon cannot run anything and cannot say that
// anything ran or did not: it proposes, the door judges for itself and signs, and what the door signed is stored as it
// is. Nothing here remembers that a request "is being asked": what should be put to the door is read from the two
// folds, each time (a reconciler). So whatever stops at the wrong moment (the daemon, the door, the line between
// them) loses nothing: an approved request is proposed again, and what the door did meanwhile is handed over when it
// is followed again. A door that cannot be reached is not an event in the chat.
import type { Grant, UnlockRequest } from "../core/vault.ts";
import { type Author, type Chat, type Checkpoint, covers, type DoorBody, type Entry, type LogName, type Roster } from "../core/log.ts";
import type { Sealed, SealKey } from "../core/seal.ts";
import { type Begun, DoorAway, type DoorLink, type Ran, type Signed, type Task, type TaskLine, type WithSecrets } from "../exec/link.ts";

/** The slow timer: what is due is put to the door again this often, whatever else happened or did not. */
const AGAIN_MS = 30_000;
/** ...and while the door could not be reached with something due, this soon. */
const SOON_MS = 2_000;

/** What the reconciler needs of the box's records: the two folds, a way to store what the door signed, and word of every entry. */
export interface Records {
  readonly roster: Roster;
  readonly chat: Chat;
  append(log: LogName, by: Author, text: string, sig: string | null): Promise<Entry>;
  listen(fn: (log: LogName, e: Entry) => void): () => void;
}

export class Runs {
  #logs: Records;
  #door: DoorLink;
  #service: (name: string, url: string | undefined) => void;
  #vaultOpen: () => void;
  #unsettled = new Set<string>(); // requests that are not over: no result, no last word of the door's, no refusal by the person
  #stops = new Set<string>(); // requests the person stopped, until their result is in
  #storing = new Set<string>(); // what the door signed that is on its way into the chat (by signature)
  #passing = false;
  #again = false;
  #away = false;
  #retry?: ReturnType<typeof setTimeout>;
  #end: (() => void)[] = [];

  /** `service`: told where a sandbox program listens now, as the door says it (nothing: not at the moment). */
  constructor(
    logs: Records,
    door: DoorLink,
    service: (name: string, url: string | undefined) => void = () => {},
    vaultOpen: () => void = () => {},
  ) {
    this.#logs = logs;
    this.#door = door;
    this.#service = service;
    this.#vaultOpen = vaultOpen;
  }

  /**
   * Follows the door from here on, and puts to it what is due: now, when it comes back, after every entry that may
   * have changed what is due, and on a slow timer.
   */
  start(): void {
    const { roster, chat } = this.#logs;
    for (const r of chat.requests.values()) if (!r.result && !r.over && roster.decisions.get(r.hash)?.run !== false) this.#unsettled.add(r.hash);
    // (what the person stopped is in the records, and is read from there: a restart forgets no stop)
    this.#end.push(this.#logs.listen((_log, e) => {
      const b = e.body;
      if (b.type === "history.reset") {
        this.resetChat();
        return;
      }
      if (b.type === "request") this.#unsettled.add(e.hash);
      else if (b.type === "result" || (b.type === "declined" && b.over) || (b.type === "decide" && !b.run)) (this.#unsettled.delete(b.request), this.#stops.delete(b.request));
      else if (b.type === "stop" && this.#unsettled.has(b.target)) this.#stops.add(b.target);
      // something was asked, allowed, stopped, or is over (and its place at the door is free): what is due may have changed
      if (b.type === "request" || b.type === "decide" || b.type === "result" || b.type === "stop") this.pass();
    }));
    // the door's first word after it was away says that it is back
    const back = () => this.#away && (this.#away = false, this.pass());
    this.#end.push(this.#door.follow({
      signed: (s) => (back(), void this.#record(s)),
      service: (name, url) => (url && back(), this.#service(name, url)),
      vaultOpen: () => (back(), this.#vaultOpen()),
      away: () => this.#away = true,
    }));
    const timer = setInterval(() => this.pass(), AGAIN_MS);
    this.#end.push(() => clearInterval(timer));
    this.pass();
  }

  /** Clears cached chat-request indices after a root-signed `history.reset` starts a fresh chat epoch. */
  resetChat(): void {
    this.#unsettled.clear();
    this.#stops.clear();
    this.#storing.clear();
  }

  /** Re-indexes unsettled chat requests after an encrypted chat.log unlocks and triggers a reconciliation pass. */
  resync(): void {
    const { roster, chat } = this.#logs;
    for (const r of chat.requests.values()) {
      if (!r.result && !r.over && roster.decisions.get(r.hash)?.run !== false) this.#unsettled.add(r.hash);
    }
    this.pass();
  }

  /**
   * The requests to put to the door now, read from the records: approved, or with no decision and covered by a window
   * that is open by this computer's clock (which is the door's own); not begun, not finished, and not over by the
   * door's own word (`over`: nothing here guesses when a refusal is final). One the door declined without that word
   * waits for a decision, and is put again once it has an approval of its own. One the person stopped is held back
   * until its stop is in the records; then it is put to the door like any other, and the door, which reads the stop
   * there, says the last word on it (so its agent is told, and the request has an end).
   */
  due(now = Date.now()): string[] {
    const { roster, chat } = this.#logs, out: string[] = [];
    const open = [...roster.decisions.values()].filter((w) => w.grant && now <= w.grant.until);
    for (const hash of this.#unsettled) {
      const r = chat.requests.get(hash), d = roster.decisions.get(hash);
      if (!r || r.started || r.result || r.over || (this.#stops.has(hash) && !r.stopped)) continue;
      if (d ? d.run : r.declined === undefined && open.some((w) => covers(roster, w, chat, r))) out.push(hash);
    }
    return out;
  }

  /** Puts to the door everything that is due. One pass at a time; a change meanwhile means one more. */
  pass(): void {
    if (this.#passing) return void (this.#again = true);
    this.#passing = true;
    void (async () => {
      do {
        this.#again = false;
        // a script the person stopped that runs all the same (it began before the door heard) is stopped now
        for (const hash of this.#unsettled) {
          const r = this.#logs.chat.requests.get(hash);
          if (r?.started && !r.result && (r.stopped || this.#stops.has(hash))) await this.#door.stop(hash);
        }
        for (const hash of this.due()) await this.#propose(hash);
      } while (this.#again);
    })().catch((e) => {
      // The door cannot be reached: nothing is known, nothing is written. What is due stays due, and is put again at
      // the door's next word, or at the next tick. (Anything else is this program's own fault, and is said.)
      // (a door that comes back with nothing to say says nothing: while something is due, it is tried again soon)
      if (e instanceof DoorAway) (this.#away = true, this.#soon());
      else console.error("io-box: runs:", e);
    }).finally(() => this.#passing = false);
  }

  #soon(): void {
    this.#retry ??= setTimeout(() => (this.#retry = undefined, this.pass()), SOON_MS);
  }

  async #propose(hash: string): Promise<void> {
    // (looked at again as its turn comes: a stop may have arrived while an earlier one of this pass was at the door)
    const now = this.#logs.chat.requests.get(hash);
    if (!now || now.started || now.result || now.over || (this.#stops.has(hash) && !now.stopped)) return;
    let begun: Begun;
    try {
      begun = await this.#door.run(hash);
    } catch (e) {
      if (e instanceof DoorAway) throw e;
      // It did not sign anything: it runs as many as it takes, or it has this one begun or over already and says so
      // through what it signed. Nothing to record; whatever is still due is put again.
      return;
    }
    await this.#record("started" in begun ? begun.started : begun.declined);
    if ("started" in begun && (this.#stops.has(hash) || this.#logs.chat.requests.get(hash)?.stopped)) await this.#door.stop(hash);
  }

  /** Stores what the door signed, as it is. One the chat holds already (it came as an answer and to whoever follows, or twice) is let go. */
  async #record(s: Signed): Promise<void> {
    let b: DoorBody;
    try {
      b = JSON.parse(s.text);
    } catch {
      return;
    }
    const r = this.#logs.chat.requests.get(String(b?.request));
    // (after a result or the door's last word nothing of the door's follows; a start is followed by its result alone;
    // a refusal said again in the same words is the same refusal, unless this time it is the last word)
    const held = !!r && (!!r.result || !!r.over || (b.type !== "result" && !!r.started) || (b.type === "declined" && !b.over && r.declined === b.why));
    if (held || this.#storing.has(s.sig)) return;
    this.#storing.add(s.sig);
    await this.#logs.append("chat", { kind: "box" }, s.text, s.sig)
      .catch((e) => console.error(`io-box: what the door signed was not stored: ${(e as Error).message}`)) // (the rules' own words)
      .finally(() => this.#storing.delete(s.sig));
  }

  /**
   * The person stops a script. The door is told now: stopping is no privilege and waits for nothing, least of all for
   * the chat. If the door cannot be told, or the script has not begun, the stop is not lost: its request is not put
   * to the door any more, and one that begins all the same is stopped at the next pass.
   */
  async stop(request: string): Promise<void> {
    if (this.#unsettled.has(request)) this.#stops.add(request);
    await this.#door.stop(request).catch(() => {});
  }

  /** The person stopped their agent: the door ends every program of it in the workspace, and starts it again (SPEC §6.6). */
  end(device: string, frame: Extract<ToBox, { t: "stop" }>): Promise<number> {
    return this.#door.end ? this.#door.end(device, frame) : Promise.reject(new Error("this box has no workspace"));
  }

  /** How far the door has read, and its clock, signed by it, with `nonce` in it. */
  checkpoint(nonce = ""): Promise<Checkpoint> {
    return this.#door.checkpoint(nonce);
  }

  /**
   * The secrets (SPEC §6.8), which are the door's: a sealed one is handed over as it came (the daemon cannot read
   * it); what the door keeps is its own signed word; and a command with secrets in its environment is the door's to
   * start, in the sandbox. Each is passed on, and nothing of it is kept here.
   */
  sealKey(device: string, request: string): Promise<SealKey> {
    return this.#door.sealKey(device, request);
  }
  keep(device: string, sealed: Sealed): Promise<string> {
    return this.#door.keep(device, sealed);
  }
  secrets(nonce = "", forget?: string): Promise<{ text: string; sig: string; forgot: boolean }> {
    return this.#door.secrets(nonce, forget);
  }
  /** The box's model (SPEC §18): set, the trial again, or what an address lists, by the door; its answer as it is. */
  model(q: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.#door.model ? this.#door.model(q) : Promise.reject(new Error("this computer's door sets no model"));
  }
  studio(q: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.#door.studio
      ? this.#door.studio(q)
      : Promise.resolve({ error: "this computer does not support Agent Graph Studio", code: "unsupported" });
  }
  rules(): Promise<{ text: string; sig: string } | undefined> {
    return this.#door.rules ? this.#door.rules() : Promise.reject(new Error("this computer's door sets no model"));
  }
  modelKey(device: string): Promise<SealKey> {
    return this.#door.modelKey ? this.#door.modelKey(device) : Promise.reject(new Error("this computer's door sets no model"));
  }
  withSecrets(secrets: string[], o: WithSecrets, gone?: AbortSignal): Promise<Ran> {
    return this.#door.withSecrets(secrets, o, gone);
  }
  /** The vault (§6.9): a device's copy of its key, and the key sealed for the door. Passed on as they are. */
  vaultKey(device: string): Promise<UnlockRequest | "open"> {
    return this.#door.vaultKey(device);
  }
  unlock(device: string, grant: Grant): Promise<void> {
    return this.#door.unlock(device, grant);
  }
  get hasJournalFileKey(): boolean {
    return typeof this.#door.journalFileKey === "function";
  }
  journalFileKey(salt: string, version: 6 | 7 = 7): Promise<string | null> {
    return this.#door.journalFileKey ? this.#door.journalFileKey(salt, version) : Promise.resolve(null);
  }
  /** A task for an agent beside the person's own: the door's to run, in the workspace, as that agent (SPEC §13). */
  agent(task: Task, line: TaskLine, gone?: AbortSignal): Promise<{ exit: number; said?: string; timeout?: true }> {
    return this.#door.agent(task, line, gone);
  }

  close(): void {
    clearTimeout(this.#retry);
    for (const end of this.#end.splice(0)) end();
  }
}
