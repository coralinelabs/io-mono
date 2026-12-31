// The store: the box's two logs on disk and their folds. An entry is judged by the same rules devices and the door
// use, written, made durable, and only then does it count: the folds anyone here reads (`roster`, `chat`) hold
// nothing the disk does not. What waits to be stored waits in two lanes. What a device signed or said and what the
// door signed go first, always; what agents, guests and the box's own notes have to say waits behind them, within
// bounds: how much of each may wait, and how much of each is kept (stored bytes and entries: in an hour, and for a
// guest box also in a day and in all). What is kept is read back from the logs at start: a restart is no new allowance.
import { utf8 } from "../core/bytes.ts";
import { type BoxPublic, idOf } from "../core/keys.ts";
import { type Author, type Body, Chat, type Entry, FIRST_RULES, type LogName, makeEntry, parseEntry, Roster, spell } from "../core/log.ts";
import { Journal, type JournalKeyOptions, JournalLocked, RECORD_OVERHEAD, syncDir } from "./journal.ts";

/**
 * Whether an archive from history reset `#resetNum` already exists in `dir`. A folder that cannot be read is not a
 * folder without one: that is thrown, and nothing is put away or forgotten on the strength of it (the conversation
 * that is there now may be the one that came after that reset, and what is owed in it its own).
 */
async function hasResetArchive(dir: string, resetNum: number): Promise<boolean> {
  const prefix = `chat.log.forgotten-${resetNum}-`;
  for await (const e of Deno.readDir(dir)) {
    if (e.isFile && e.name.startsWith(prefix)) return true;
  }
  return false;
}

/** Atomically writes and fsyncs `chat.epoch` before renaming so a power loss never leaves a 0-byte marker. */
async function writeEpochFile(dir: string, epoch: string): Promise<void> {
  const epochFile = `${dir}/chat.epoch`;
  const tmpEpoch = `${epochFile}.new.${crypto.randomUUID().slice(0, 8)}`;
  const data = utf8.encode(`${epoch}\n`);
  const f = await Deno.open(tmpEpoch, { write: true, createNew: true, mode: 0o600 });
  try {
    for (let at = 0; at < data.length;) at += await f.write(data.subarray(at));
    await f.syncData();
  } catch (err) {
    try {
      f.close();
    } catch { /* ignore */ }
    await Deno.remove(tmpEpoch).catch(() => {});
    throw err;
  }
  f.close();
  try {
    await Deno.rename(tmpEpoch, epochFile);
    await syncDir(dir);
  } catch (err) {
    await Deno.remove(tmpEpoch).catch(() => {});
    throw err;
  }
}

/** A source that is neither the person nor the door: Cora/Tier 1 agents, Tier 2 subsubagents, one guest box, the box's own notes. */
type Kind = "agents" | "subsub" | "guest" | "box";
interface Limit {
  bytes: number;
  entries: number;
}

/**
 * The bounds, each with its one owner here (tests lower them). `waiting`: what may wait to be stored from a source,
 * in entries and characters. `kept`: what is stored from it: in an hour, and for a guest box in a day and in all (a
 * row counts as its bytes and its journal header: a one-letter message costs what it costs). `open`: requests of
 * the sandbox's agents that wait for a decision at once.
 */
export const bounds = {
  waiting: {
    agents: { bytes: 1 << 20, entries: 256 },
    subsub: { bytes: 512 << 10, entries: 128 },
    guest: { bytes: 1 << 20, entries: 16 },
    box: { bytes: 1 << 16, entries: 64 },
  } as Record<Kind, Limit>,
  kept: {
    agents: { hour: { bytes: 64 << 20, entries: 60_000 } },
    subsub: { hour: { bytes: 16 << 20, entries: 20_000 } },
    guest: { hour: { bytes: 2 << 20, entries: 600 }, day: { bytes: 16 << 20, entries: 4_000 }, all: { bytes: 256 << 20, entries: 100_000 } },
    box: { hour: { bytes: 1 << 20, entries: 600 } },
  } as Record<Kind, { hour: Limit; day?: Limit; all?: Limit }>,
  open: 32,
};

/** What the chat is told, once, when something of a source was left out. (The box's own notes are left out without a word.) */
const LEFT_OUT: Partial<Record<Kind, string>> = {
  agents: "The agents wrote more than Io takes at once or keeps in an hour; some of what they said and did is not in the record.",
  subsub: "Subsubagents wrote more than Io keeps in an hour; some of their steps are only in their transcripts.",
  guest: "A guest wrote more than Io keeps from a guest; some of it is not in the record.",
};

/** Its source has no room: more of it waits, or more of it was kept, than Io takes. Nothing was stored. */
export class Full extends Error {}

// what was kept is counted in ten-minute steps: the hour and the day are the step under way and as many before it as make them whole
const STEP = 600_000, HOUR = 7, DAY = 145;

/** What was stored from one source: in each ten minutes of the past day, and in all. */
class Use {
  #steps = new Map<number, Limit>();
  #all: Limit = { bytes: 0, entries: 0 };

  add(at: number, bytes: number): void {
    const step = Math.floor(at / STEP), s = this.#steps.get(step) ?? { bytes: 0, entries: 0 };
    this.#steps.set(step, { bytes: s.bytes + bytes, entries: s.entries + 1 });
    this.#all = { bytes: this.#all.bytes + bytes, entries: this.#all.entries + 1 };
    for (const k of this.#steps.keys()) if (k <= step - DAY) this.#steps.delete(k);
  }

  /** Whether one more row of `bytes` is within what `allowed` says, as of `now`. */
  fits(allowed: { hour: Limit; day?: Limit; all?: Limit }, now: number, bytes: number): boolean {
    const step = Math.floor(now / STEP);
    const past = (steps: number): Limit => {
      const sum = { bytes: 0, entries: 0 };
      for (const [k, s] of this.#steps) if (k > step - steps && k <= step) (sum.bytes += s.bytes, sum.entries += s.entries);
      return sum;
    };
    const ok = (limit: Limit | undefined, used: Limit) => !limit || (used.bytes + bytes <= limit.bytes && used.entries < limit.entries);
    return ok(allowed.hour, past(HOUR)) && ok(allowed.day, past(DAY)) && ok(allowed.all, this.#all);
  }
}

interface Job {
  log: LogName;
  by: Author;
  text: string;
  sig: string | null;
  from?: { kind: Kind; key: string };
  placed: boolean; // it holds a place among the open requests until it is stored, or is not
  done: (e: Entry) => void;
  fail: (e: Error) => void;
}

/** Whose allowance an entry counts against; nobody's when it is the person's own or the door's (those go first). */
function sourceOf(by: Author, sig: string | null): Job["from"] {
  if (by.kind === "agent") {
    if (by.name !== "lead" && !by.name.startsWith("lead/") && by.name.includes("/")) return { kind: "subsub", key: "subsub" };
    return { kind: "agents", key: "agents" };
  }
  if (by.kind === "guest") return { kind: "guest", key: `guest ${by.box}` };
  if (by.kind === "box" && sig === null) return { kind: "box", key: "box" };
}

export class Logs {
  readonly dir: string;
  readonly boxId: string;
  /** The folds as far as the disk holds them: what anyone here reads, and decides by. */
  readonly roster: Roster;
  #chat: Chat;
  get chat(): Chat {
    return this.#chat;
  }
  /** Settles, with the reason, if a write ever fails. From then on nothing more is stored; whoever owns the store says so and stops. */
  readonly failed: Promise<Error>;
  #fail!: (why: Error) => void;
  #broken?: Error;
  // where an entry is judged before it is written: one step ahead of the folds above while a write is under way
  #staged: { roster: Roster; chat: Chat };
  #journals: { box: Journal; chat?: Journal };
  #mustEncryptChat: boolean;
  #listeners = new Set<(log: LogName, e: Entry) => void>();
  #first: Job[] = []; // what a device signed or said, and what the door signed
  #after: Job[] = []; // what agents, guests and the box itself have to say
  #storing = false;
  #exclusive = false; // held across live unlock/migration/lock so concurrent appends queue cleanly and never race
  #exclusiveWait: Promise<void> = Promise.resolve();
  #idle: (() => void)[] = [];
  #closed = false;
  #count: Record<LogName, number> = { box: 0, chat: 0 }; // how many entries of each log count (are stored, and announced)
  // each chat entry as a guest is given it: what people and agents said as stored, of anything else its place in the chain
  #views: string[] = [];
  #waiting = new Map<string, Limit>();
  #kept = new Map<string, Use>();
  #said = new Map<string, number>(); // the box's notes of the past hour, and when: one that is said once is not said again
  #open = new Set<string>(); // agents' requests that wait for a decision
  #taking = 0; // ...and those on their way into the chat

  private constructor(dir: string, boxId: string, folds: { roster: Roster; chat: Chat }[], journals: { box: Journal; chat?: Journal }, mustEncryptChat = false) {
    this.dir = dir;
    this.boxId = boxId;
    [{ roster: this.roster, chat: this.#chat }, this.#staged] = folds;
    this.#journals = journals;
    this.#mustEncryptChat = mustEncryptChat;
    this.failed = new Promise((r) => this.#fail = r);
  }

  /** Whether `chat.log` is encrypted and awaiting unlock before it can be read or written. */
  get chatLocked(): boolean {
    return this.#journals.chat === undefined;
  }

  /** Whether `chat.log` is currently open with current per-record salted encryption (`io journal 7`). */
  get chatEncrypted(): boolean {
    return this.#journals.chat?.version === 7;
  }

  /** Serializes exclusive lifecycle transitions (`unlockChat`, `lockChat`, `close`) with `#run` so no append ever races migration or reopen. */
  async #withExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.#exclusiveWait;
    this.#exclusiveWait = new Promise<void>((r) => release = r);
    await prev;
    this.#exclusive = true;
    try {
      if (this.#storing) await new Promise<void>((r) => this.#idle.push(r));
      return await fn();
    } finally {
      this.#exclusive = false;
      release();
      if (!this.#closed && !this.#broken && (this.#first.length || this.#after.length)) void this.#run();
    }
  }

  /**
   * Opens a box's logs and reads them through. `journal`: how a log's file is opened (a test puts something between
   * the store and the disk). When `opts.chatKey` is provided, `chat.log` is opened with `io journal 6` encryption
   * (while `box.log` stays `io journal 5` so device roster verification works before vault unlock). When
   * `opts.allowLockedChat` is true and `chat.log` is encrypted without a key yet, `box.log` opens normally and
   * `chatLocked` stays true until `unlockChat(key)` is called.
   */
  static async open(
    dir: string,
    boxId: string,
    journal?: (path: string) => Promise<Journal>,
    opts: { chatKey?: Uint8Array; chatFileKey?: Uint8Array; chatFileSalt?: Uint8Array; allowLockedChat?: boolean; mustEncryptChat?: boolean } = {},
  ): Promise<Logs> {
    const openBox = journal ?? ((path: string) => Journal.open(path));
    const chatKeyOpts: JournalKeyOptions & { mustEncrypt?: boolean } = {
      ...(opts.chatKey ? { key: opts.chatKey } : {}),
      ...(opts.chatFileKey ? { fileKey: opts.chatFileKey } : {}),
      ...(opts.chatFileSalt ? { fileSalt: opts.chatFileSalt } : {}),
      ...(opts.mustEncryptChat ? { mustEncrypt: true } : {}),
    };
    const openChat = journal ?? ((path: string) => Journal.open(path, chatKeyOpts));
    // Clean up any leftover temp files from an interrupted v5/v6 -> v7 chat migration.
    if (!journal) {
      try {
        for await (const e of Deno.readDir(dir)) {
          if (e.isFile && /^chat\.log\.enc\.[0-9a-f]{8}$/.test(e.name)) {
            await Deno.remove(`${dir}/${e.name}`).catch(() => {});
          }
        }
      } catch { /* dir read best-effort */ }
    }
    let boxJournal: Journal | undefined;
    let chatJournal: Journal | undefined;
    try {
      boxJournal = await openBox(`${dir}/box.log`);
      const folds: { roster: Roster; chat: Chat }[] = [];
      for (let i = 0; i < 2; i++) folds.push({ roster: await Roster.create(boxId), chat: await Chat.create(boxId) });
      const boxEntries: Entry[] = [];
      for (const raw of boxJournal.records) {
        const e = await parseEntry(raw);
        for (const f of folds) await f.roster.apply(e);
        boxEntries.push(e);
      }
      const chatEpoch = folds[0].roster.chatEpoch;
      if (chatEpoch !== undefined) {
        for (const f of folds) f.chat = await Chat.create(boxId, chatEpoch);
        if (!journal) {
          const epochFile = `${dir}/chat.epoch`;
          let recorded: string | undefined;
          try {
            recorded = (await Deno.readTextFile(epochFile)).trim();
          } catch (e) {
            if (!(e instanceof Deno.errors.NotFound)) throw e;
          }
          if (recorded !== chatEpoch) {
            const chatPath = `${dir}/chat.log`;
            let chatExists = true;
            try {
              await Deno.stat(chatPath);
            } catch (e) {
              if (e instanceof Deno.errors.NotFound) chatExists = false;
              else throw e;
            }
            const archiveAndReset = async () => {
              const archived = `${dir}/chat.log.forgotten-${folds[0].roster.historyResets}-${Date.now()}`;
              await Deno.rename(chatPath, archived).catch((e) => {
                if (!(e instanceof Deno.errors.NotFound)) throw e;
              });
              await Deno.remove(`${dir}/owed.json`).catch(() => {});
              await writeEpochFile(dir, chatEpoch);
            };
            if (!chatExists) {
              await Deno.remove(`${dir}/owed.json`).catch(() => {});
              await writeEpochFile(dir, chatEpoch);
            } else {
              let probe: Journal | undefined;
              let locked = false;
              try {
                probe = await openChat(chatPath);
              } catch (e) {
                if (opts.allowLockedChat && e instanceof JournalLocked) locked = true;
                else throw e;
              }
              if (probe) {
                if (probe.records.length > 0) {
                  const first = await parseEntry(probe.records[0]).catch(() => undefined);
                  if (first?.prev === folds[0].chat.head) {
                    // Existing chat.log already chains from this epoch's genesis; only the marker was missing/stale.
                    chatJournal = probe;
                    await writeEpochFile(dir, chatEpoch);
                  } else {
                    probe.close();
                    await archiveAndReset();
                  }
                } else if (await hasResetArchive(dir, folds[0].roster.historyResets)) {
                  // Reset already archived the prior log and left an empty current-epoch journal.
                  chatJournal = probe;
                  await writeEpochFile(dir, chatEpoch);
                } else {
                  probe.close();
                  await archiveAndReset();
                }
              } else if (locked) {
                if (await hasResetArchive(dir, folds[0].roster.historyResets)) {
                  // Prior epoch was already archived for this reset; keep the newer locked chat.log & owed.json intact.
                  await writeEpochFile(dir, chatEpoch);
                } else {
                  await archiveAndReset();
                }
              }
            }
          }
        }
      }
      if (!chatJournal) {
        try {
          chatJournal = await openChat(`${dir}/chat.log`);
        } catch (e) {
          if (!(opts.allowLockedChat && e instanceof JournalLocked)) throw e;
        }
      }
      const logs = new Logs(dir, boxId, folds, { box: boxJournal, chat: chatJournal }, opts.mustEncryptChat === true);
      for (const e of boxEntries) logs.#counted("box", e);
      if (chatJournal) {
        for (const raw of chatJournal.records) {
          const e = await parseEntry(raw);
          for (const f of folds) await f.chat.apply(e, f.roster);
          logs.#counted("chat", e);
        }
        for (const r of logs.chat.requests.values()) {
          if (r.by.kind === "agent" && !r.result && !r.over && !r.started && !r.stopped && !logs.roster.decisions.has(r.hash)) logs.#open.add(r.hash);
        }
      }
      return logs;
    } catch (e) {
      boxJournal?.close();
      chatJournal?.close(); // (a log that could not be read is not left locked)
      throw e;
    }
  }

  /**
   * Unlocks an encrypted `chat.log` (or migrates an open plaintext v5 / legacy v6 `chat.log` to per-record salted
   * `io journal 7` when `opts.migrateV5` is true). Serialized against `#run` so no concurrent append can ever be lost
   * during atomic rewrite/rename (A06). Accepts either a 32-byte master key (`Uint8Array`) or `JournalKeyOptions`
   * (including a pre-derived 64-byte `fileKey` + `fileSalt` so master K_j stays in Door).
   */
  unlockChat(
    keyOrOpts: Uint8Array | JournalKeyOptions,
    opts: { migrateV5?: boolean; migrateFileKey?: Uint8Array; migrateFileSalt?: Uint8Array } = {},
  ): Promise<Entry[]> {
    const keyOpts: JournalKeyOptions = keyOrOpts instanceof Uint8Array ? { key: keyOrOpts } : keyOrOpts;
    return this.#withExclusive(async () => {
      if (this.#closed) throw new Error("the logs are closed");
      if (this.#broken) throw this.#broken;
      const chatPath = `${this.dir}/chat.log`;
      const migrate = async (current: Journal): Promise<void> => {
        const records = [...current.records];
        const tempPath = `${chatPath}.enc.${crypto.randomUUID().slice(0, 8)}`;
        const writeOpts: JournalKeyOptions & { mustEncrypt: true } = opts.migrateFileKey
          ? { fileKey: opts.migrateFileKey, fileSalt: opts.migrateFileSalt, mustEncrypt: true }
          : { ...keyOpts, mustEncrypt: true };
        const fresh = await Journal.open(tempPath, writeOpts);
        let freshOpen = true;
        try {
          await fresh.appendBatch(records);
          if (fresh.records.length !== records.length) {
            throw new Error("chat migration record count mismatch");
          }
          freshOpen = false;
          fresh.close();
          current.close();
          this.#journals.chat = undefined;
          await Deno.rename(tempPath, chatPath);
          await syncDir(this.dir);
          this.#journals.chat = await Journal.open(chatPath, writeOpts);
          if (this.#journals.chat.records.length !== records.length) {
            throw new Error("chat migration verification mismatch after reopen");
          }
        } catch (e) {
          if (freshOpen) {
            freshOpen = false;
            try {
              fresh.close();
            } catch { /* ignore */ }
          }
          await Deno.remove(tempPath).catch(() => {});
          if (!this.#journals.chat) {
            // The journal as it was is opened again, and under the rule the logs are under: where the conversation
            // must be encrypted, a plain file that stands in its place by now is not opened, with a key or without.
            const must = this.#mustEncryptChat;
            this.#journals.chat = await Journal.open(chatPath, { ...keyOpts, ...(must ? { mustEncrypt: true } : {}) })
              .catch(() => must ? undefined : Journal.open(chatPath).catch(() => undefined));
          }
          throw e;
        }
      };

      if (this.#journals.chat) {
        if (this.#journals.chat.version === 7 || !opts.migrateV5) return [];
        await migrate(this.#journals.chat);
        this.#mustEncryptChat = true;
        return [];
      }

      const chatJournal = await Journal.open(chatPath, { ...keyOpts, ...(this.#mustEncryptChat ? { mustEncrypt: true } : {}) });
      const loaded: Entry[] = [];
      try {
        // Always rebuild fresh chat folds from scratch so unlock after lockChat never double-applies entries.
        const freshMain = await Chat.create(this.boxId, this.roster.chatEpoch);
        const freshStaged = await Chat.create(this.boxId, this.#staged.roster.chatEpoch);
        const folds = [{ roster: this.roster, chat: freshMain }, { roster: this.#staged.roster, chat: freshStaged }];
        this.#views = [];
        this.#count.chat = 0;
        this.#open.clear();
        this.#kept.clear();
        this.#said.clear();
        for (const raw of chatJournal.records) {
          const e = await parseEntry(raw);
          for (const f of folds) await f.chat.apply(e, f.roster);
          this.#counted("chat", e);
          loaded.push(e);
        }
        this.#chat = freshMain;
        this.#staged.chat = freshStaged;
        for (const r of this.#chat.requests.values()) {
          if (r.by.kind === "agent" && !r.result && !r.over && !r.started && !r.stopped && !this.roster.decisions.has(r.hash)) this.#open.add(r.hash);
        }
        this.#journals.chat = chatJournal;
        if (chatJournal.version < 7 && opts.migrateV5) {
          await migrate(chatJournal);
        }
        if (this.#journals.chat?.version === 7) this.#mustEncryptChat = true;
        return loaded;
      } catch (e) {
        // The conversation was locked, and is locked again: this unlock did not happen. No journal it opened stays
        // the logs' own (a closed one least of all: the next entry would be a write that failed, and every log is
        // refused after one), and what was read of it is forgotten, as lockChat forgets it. The caller, who was not
        // told of an unlock, finds a locked conversation at its next try.
        const left = this.#journals.chat;
        this.#journals.chat = undefined;
        for (const j of new Set([chatJournal, left])) {
          try {
            j?.close();
          } catch { /* closed already, where the migration closed it */ }
        }
        await this.#forgetChat();
        throw e;
      }
    });
  }

  /** Closes and zeroes the in-memory `chat.log` encryption key and resets chat folds cleanly while keeping `box.log` readable. */
  lockChat(): Promise<void> {
    return this.#withExclusive(async () => {
      if (this.#journals.chat) {
        this.#journals.chat.close();
        this.#journals.chat = undefined;
      }
      await this.#forgetChat();
    });
  }

  /** What was read of the conversation is forgotten: its folds start anew, as those of a locked one. */
  async #forgetChat(): Promise<void> {
    this.#chat = await Chat.create(this.boxId, this.roster.chatEpoch);
    this.#staged.chat = await Chat.create(this.boxId, this.#staged.roster.chatEpoch);
    this.#views = [];
    this.#count.chat = 0;
    this.#open.clear();
    this.#kept.clear();
    this.#said.clear();
  }

  /**
   * A new box: its log starts with the computer's own key (whose id is the box's), and that key vouching for the one
   * the daemon answers with.
   */
  static async create(dir: string, box: BoxPublic, opts: { chatKey?: Uint8Array } = {}): Promise<Logs> {
    const logs = await Logs.open(dir, await idOf(box.root), undefined, opts);
    try {
      if (logs.roster.seq >= 0) throw new Error("this box already exists");
      await logs.append("box", { kind: "box" }, spell({ type: "genesis", v: FIRST_RULES, root: box.root, box: box.key, cert: box.cert }));
      return logs;
    } catch (e) {
      await logs.close();
      throw e;
    }
  }

  /** One more entry counts: what is kept of it for reading, and against its source. (At start, for every entry there is.) */
  #counted(log: LogName, e: Entry): void {
    this.#count[log]++;
    if (log === "box") return;
    const said = e.body.type === "say" && e.by.kind !== "box";
    this.#views.push(said ? e.raw : JSON.stringify({ hidden: [e.seq, e.prev, e.hash] }));
    const from = sourceOf(e.by, e.sig);
    if (!from) return;
    let use = this.#kept.get(from.key);
    if (!use) this.#kept.set(from.key, use = new Use());
    use.add(e.at, utf8.encode(e.raw).length + RECORD_OVERHEAD);
    if (from.kind === "box" && e.body.type === "say") {
      this.#said.set(e.body.text, e.at);
      for (const [text, at] of this.#said) if (at < e.at - HOUR * STEP || this.#said.size > 256) this.#said.delete(text);
    }
  }

  /** How many entries of `log` count: a sync covers exactly these, whoever listens is told of each one after. */
  length(log: LogName): number {
    return this.#count[log];
  }

  /** One stored entry, or nothing. */
  record(log: LogName, i: number): string | undefined {
    const j = this.#journals[log];
    return j && i >= 0 && i < this.#count[log] ? j.records[i] : undefined;
  }

  /** One chat entry as a guest is given it: what was said as stored, of anything else only its place in the chain. */
  guestRecord(i: number): string | undefined {
    return i >= 0 && i < this.#count.chat ? this.#views[i] : undefined;
  }

  /** The chat's entries from `from` on, read again from what is stored (for whoever has to look something up at start). */
  async *read(from: number): AsyncGenerator<Entry> {
    const j = this.#journals.chat;
    if (!j) return;
    for (let i = Math.max(0, from); i < this.#count.chat; i++) yield await parseEntry(j.records[i]);
  }

  /** ...and from the newest one back, for whoever needs only the end of it. */
  async *back(): AsyncGenerator<Entry> {
    const j = this.#journals.chat;
    if (!j) return;
    for (let i = this.#count.chat - 1; i >= 0; i--) yield await parseEntry(j.records[i]);
  }

  /** `fn` is told of every entry once it counts, in order. What it throws is its own trouble: the entry is stored all the same. */
  listen(fn: (log: LogName, e: Entry) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /** How many requests of the sandbox's agents wait for a decision, those on their way into the chat included. */
  get asked(): number {
    return this.#open.size + this.#taking;
  }

  /**
   * Checks one entry by the rules and stores it. Resolves once it is on disk and counts, never before; rejects, with
   * nothing changed, when the rules refuse it, and with `Full` when its source has no room (the chat is told once).
   */
  append(log: LogName, by: Author, text: string, sig: string | null = null): Promise<Entry> {
    return this.#take(log, by, text, sig, false);
  }

  /** Something said or done in the chat by whoever does not sign: its body is spelled here, in its one way. */
  write(by: Author, body: Body): Promise<Entry> {
    return this.#take("chat", by, spell(body), null, false);
  }

  /**
   * An agent's request for the host. Its place among the requests that wait for a decision is taken now, when the
   * request is taken, not when it is stored (requests that arrive together cannot all pass); and the places are the
   * sandbox's, whatever names its agents go by.
   */
  request(by: Author, body: Extract<Body, { type: "request" }>): Promise<Entry> {
    if (this.asked >= bounds.open) return Promise.reject(new Full(`${bounds.open} requests are already waiting for the person's decision; wait for those first`));
    return this.#take("chat", by, spell(body), null, true);
  }

  #take(log: LogName, by: Author, text: string, sig: string | null, placed: boolean): Promise<Entry> {
    if (this.#closed) return Promise.reject(new Error("the logs are closed"));
    if (this.#broken) return Promise.reject(this.#broken);
    if (log !== "box" && log !== "chat") return Promise.reject(new Error("no such log"));
    if (log === "chat" && !this.#journals.chat) return Promise.reject(new Error("the conversation is locked until one of your devices unlocks the vault"));
    const from = sourceOf(by, sig);
    if (from) {
      const w = this.#waiting.get(from.key) ?? { bytes: 0, entries: 0 }, most = bounds.waiting[from.kind];
      if (w.entries >= most.entries || w.bytes + text.length > most.bytes) return Promise.reject(this.#leftOut(from.kind));
      this.#waiting.set(from.key, { bytes: w.bytes + text.length, entries: w.entries + 1 });
    }
    if (placed) this.#taking++;
    return new Promise((done, fail) => {
      (from ? this.#after : this.#first).push({ log, by, text, sig, from, placed, done, fail });
      void this.#run();
    });
  }

  /**
   * A note from the box itself in the chat. Its words are always Io's own: a note that quoted a harness or another
   * box would let them speak as the box. With `once`, the same words are not said again within the hour.
   */
  note(text: string, once = false): void {
    if (once && Date.now() - (this.#said.get(text) ?? 0) < HOUR * STEP) return;
    this.#said.set(text, Date.now()); // (from now, not from when it is stored: two that come together are one)
    this.write({ kind: "box" }, { type: "say", text }).catch((e) => this.#closed || console.error(`io-box: a note was not stored (${text}):`, e));
  }

  #leftOut(kind: Kind): Full {
    if (LEFT_OUT[kind]) this.note(LEFT_OUT[kind], true);
    return new Full(kind === "guest" ? "that is more than this box keeps from a guest" : "more than Io takes at once, or keeps in an hour");
  }

  /** One entry at a time, the person's and the door's before anyone else's. */
  async #run(): Promise<void> {
    if (this.#storing || this.#exclusive) return;
    this.#storing = true;
    try {
      for (let job = this.#first.shift() ?? this.#after.shift(); job; job = this.#first.shift() ?? this.#after.shift()) {
        if (job.from) {
          const w = this.#waiting.get(job.from.key)!;
          if (w.entries <= 1) this.#waiting.delete(job.from.key);
          else this.#waiting.set(job.from.key, { bytes: w.bytes - job.text.length, entries: w.entries - 1 });
        }
        await this.#store(job).then(job.done, job.fail);
        if (this.#exclusive) break;
      }
    } finally {
      this.#storing = false;
      for (const f of this.#idle.splice(0)) f();
    }
  }

  async #store({ log, by, text, sig, from, placed }: Job): Promise<Entry> {
    try {
      if (this.#broken) throw this.#broken;
      const staged = this.#staged, fold = log === "box" ? staged.roster : staged.chat;
      // Whose words these may still be is asked when their turn comes, not when they were taken: a device that was
      // removed, or a guest that was uninvited, while its words waited here has no words in the conversation (the
      // rules of the chat cannot say so themselves: who is in is the other log's to say).
      if (log === "chat" && by.kind === "you" && !staged.roster.devices.has(by.device)) throw new Error("that device is not one of this box's any more");
      if (log === "chat" && by.kind === "guest" && !staged.roster.guests.has(`${by.box}/${by.agent}`)) throw new Error("that agent is not invited here any more");
      const e = await makeEntry(fold.head, fold.seq + 1, by, text, sig);
      if (from && !(this.#kept.get(from.key) ?? new Use()).fits(bounds.kept[from.kind], e.at, utf8.encode(e.raw).length + RECORD_OVERHEAD)) throw this.#leftOut(from.kind);
      const target = this.#journals[log];
      if (!target) throw new Error("the conversation is locked until one of your devices unlocks the vault");
      await (log === "box" ? staged.roster.apply(e) : staged.chat.apply(e, staged.roster)); // the rules judge it: an entry they refuse changes nothing
      try {
        await target.append(e.raw);
        // on disk: now it counts. (The same entry by the same rules on the same records: it cannot be refused here.)
        await (log === "box" ? this.roster.apply(e) : this.chat.apply(e, this.roster));
      } catch (err) {
        // the disk, or this program: what is stored and what was judged no longer agree, and nothing more is taken
        this.#broken = new Error(`this computer cannot write Io's records (${(err as Error).message})`);
        for (const job of [...this.#first.splice(0), ...this.#after.splice(0)]) job.fail(this.#broken);
        this.#fail(this.#broken);
        throw this.#broken;
      }
      this.#counted(log, e);
      const b = e.body;
      if (log === "box" && b.type === "history.reset") {
        // Archive the previous epoch's chat.log atomically BEFORE emitting the entry to listeners so Door and clients
        // observe the archived/reset epoch consistently without needing Door write access to $M/box.
        if (this.#journals.chat) {
          this.#journals.chat.close();
          this.#journals.chat = undefined;
        }
        const archived = `${this.dir}/chat.log.forgotten-${this.roster.historyResets}-${Date.now()}`;
        await Deno.rename(`${this.dir}/chat.log`, archived).catch((err) => {
          if (!(err instanceof Deno.errors.NotFound)) throw err;
        });
        await Deno.remove(`${this.dir}/owed.json`).catch(() => {});
        await writeEpochFile(this.dir, e.hash);
        this.#chat = await Chat.create(this.boxId, e.hash);
        this.#staged.chat = await Chat.create(this.boxId, e.hash);
        this.#views = [];
        this.#count.chat = 0;
        this.#open.clear();
        this.#kept.clear();
        this.#said.clear();
        this.#mustEncryptChat = true;
      }
      // (a request waits for a decision until it has one, or has begun under a window, or is over)
      if (b.type === "request" && e.by.kind === "agent") this.#open.add(e.hash);
      else if (b.type === "result" || b.type === "decide" || b.type === "start" || (b.type === "declined" && b.over)) this.#open.delete(b.request);
      // (one that was stopped before it began waits for nobody: it is withdrawn, and keeps no place among them)
      else if (b.type === "stop" && log === "chat") this.#open.delete(b.target);
      for (const fn of this.#listeners) {
        try {
          fn(log, e);
        } catch (err) {
          console.error("io-box: a listener failed on a stored entry:", err);
        }
      }
      return e;
    } finally {
      if (placed) this.#taking--; // (in the same step as it is counted among the open ones, or given up)
    }
  }

  /** Closes after what is already waiting has been stored; later appends are refused. */
  async close(): Promise<void> {
    await this.#withExclusive(() => {
      this.#closed = true;
      this.#journals.box.close();
      this.#journals.chat?.close();
      return Promise.resolve();
    });
  }
}
