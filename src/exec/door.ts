// The door: the only way anything crosses from the sandbox to the host. It runs as the person's user, apart from the
// box daemon, and trusts nothing the daemon says. It follows the box's two logs itself, from its own verified state
// (what it has read cannot be taken back, in a run or across restarts); checks every signature back to the
// computer's own key, which it was given at install; runs a script at most once (it records the start before
// running), and only the exact script that was requested and signed; and signs what it did with the computer's own
// key, so a device can tell the door's account from anything the daemon might write.
import { Follower, Journal, JournalLocked, JournalPlain, readJournal, syncDir } from "../box/journal.ts";
import { b64, unb64, unutf8, utf8 } from "../core/bytes.ts";
import { HASH, ID, type Identity, isPublic, type Public, publicBytes, sameKey, SIG, sign, verify } from "../core/keys.ts";
import { aead2Open, aead2Seal, encodeTuple, kdf2, random, SIZE } from "../core/suite.ts";
import { extractBrowserRequests } from "../connect_cli.ts";
import {
  APPROVAL_MINUTES,
  Chat,
  type Checkpoint,
  covers,
  type Decision,
  GRANT_MINUTES,
  isRunning,
  type ModelAsked,
  type ModelStated,
  type Outcome,
  parseEntry,
  type Request,
  Roster,
  RULES,
  signCheckpoint,
  signDoor,
  statement,
  verifyDoor,
  verifyRunning,
} from "../core/log.ts";
import { Authority, doorBoot } from "./authority.ts";
import { ReplayCache } from "../core/handshake.ts";
import { type ToBox, stopText } from "../core/wire.ts";
import { checkLook } from "../core/seal.ts";
import {
  bootMark,
  clock,
  DEFAULT_TIMEOUT,
  execute,
  lastMark,
  lives,
  MAX_RUNNING,
  MAX_TIMEOUT,
  type Mark,
  permitBytes,
  processes,
  Refusal,
  type Result,
  type RootPermit,
  rootTrusted,
} from "./root_door.ts";

export { bootMark, clock, lastMark, MAX_RUNNING, type Mark, permitBytes, Refusal, type Result, type RootPermit, rootTrusted };

/** Signed bytes for checking whether a specific browser enrollment is currently staged (root.key CLI only). */
export function stagedText(boxId: string, device: Public, requestId: string): Uint8Array {
  const pub = publicBytes(device);
  return encodeTuple("staged-enrollment", utf8.encode(boxId), utf8.encode(requestId), pub.sign, pub.agree);
}

/** Signed bytes for requesting sealed `io-connect1.` tokens from live member chat entries (root.key CLI only). */
export function connectTokensText(boxId: string, nonce: string): Uint8Array {
  return encodeTuple("connect-tokens", utf8.encode(boxId), utf8.encode(nonce));
}

export interface DoorConfig {
  logs: string; // the box's data directory (read only for the door)
  enrollmentTargets?: string[];
  own: string; // the door's own directory (its journal, what it signed and the chat does not show yet); the box daemon cannot write here
  boxId: string;
  root: Public; // the computer's own key, pinned at install
  /** The computer's own key itself: the door signs what it ran, and how far it has read, with it. (Not in the root helper.) */
  key?: Identity;
  /**
   * In the door: how to reach the sudo helper for a script that needs root (argv, e.g. ["/usr/bin/sudo", "-n", "/usr/
   * local/libexec/io/<box>/io-sudo"]), asked each time one is needed; or, as a sentence, why there is none to reach
   * (not installed, or from another version of Io). In the helper itself: `asRoot`, and it runs only those.
   */
  helper?: () => Promise<string[] | string>;
  asRoot?: boolean;
  /** In the helper: the person's home folder, where a script that names no folder runs (as the card says). */
  home?: string;
  /**
   * In the helper: the devices whose yes counts for root, as the person confirmed them when the helper was installed
   * (whole keys), and the last entry of the box log they were shown in (`pinned`): the log the helper reads must hold
   * that entry. Devices they have added since count too. The computer's own key never does, nor a device it added
   * afterwards. `owner`: the person's user number: the logs must be that user's own plain files.
   */
  trusted?: Public[];
  pinned?: Mark;
  owner?: number;
  permit?: RootPermit;
  /** Optional 32-byte encryption key for following an encrypted (`io journal 6`) chat.log. */
  chatKey?: Uint8Array;
  /**
   * Whether this computer keeps the conversation encrypted: what the door's own keyring says once chat.log has been
   * seen encrypted (door/journal.json, `chatEncrypted`). Asked at each reading. While it says yes, the door reads no
   * plain chat.log: the daemon writes that file and can put any file in its place, and the door, which trusts nothing
   * the daemon says, does not take the daemon's word for it that the conversation is a plain one after all. A plain
   * file there is to the door a conversation that is locked: nothing in it is read, and nothing is run from it.
   */
  chatEncrypted?: () => boolean;
  /** Called when the door can no longer go on (an entry of the logs was refused): its owner stops what runs and ends it. */
  broken?: (why: Error) => void;
}

/** What the door signed: the exact text that goes into the chat log, and the door's signature over it. */
export interface Signed {
  text: string;
  sig: string;
}

/** What the door answers when it is asked to run something: its signed start (the result follows), or its signed refusal. */
export type Begun = { started: Signed } | { declined: Signed };

const GONE = "no longer contains what the door verified before; refusing everything";
const CLOSED = "The window it was asked under has closed.";
const STOPPED = "The conversation says it was stopped before it began.";
const NOT_FOR_ROOT = "Root needs a yes from one of your devices that this computer's sudo helper knows. A device let in since the helper was installed is known to it when the helper is installed again.";
const FRESH = APPROVAL_MINUTES * 60_000; // how old a yes may be, by how long the computer has been running since
const STALE = "The approval is no longer good: it was too old when this computer came to it, or the computer was restarted since. Ask again.";
const ROOT_RUNS = "Root's helper is running this script already: it was asked directly, not by Io's door, which has no word on how it ends.";

/**
 * The time of day as the door writes it into what it signs. The records take it only as a time, and take none before
 * 1970: a clock that was set back that far while a script ran must not make its result one the chat cannot store.
 * (Nothing is begun under such a clock: see `run`. Nothing is decided by this number anywhere.)
 */
const stamp = (): number => Math.max(0, clock.now());

/** The kinds of record in the door's own journal. One this door does not know stops it: another Io wrote there. */
type Record_ =
  | { k: "start"; request: string; at: number; head: string; grant?: string }
  | { k: "end"; request: string; at: number; outcome: Outcome; exit?: number; ms?: number; bytes?: number; left?: true; note?: string }
  | { k: "refused"; request: string; why: string }
  | { k: "pin"; box: Mark; chat?: Mark; reset?: number }
  | { k: "group"; request: string; pid: number; boot: string; started?: string };

export class Door {
  #cfg: DoorConfig;
  #journal: Journal;
  #started = new Map<string, { at: number; head: string; grant?: string }>(); // every request this door began
  #finished = new Map<string, Result>(); // how each ended (without its output)
  #refused = new Map<string, string>(); // requests that are over without having run, and why
  #stopped = new Set<string>(); // requests this door was told to stop before they began (until the chat says so itself)
  #running = new Map<string, () => void>(); // request -> stop it
  #claimed = new Set<string>(); // being checked, run or signed right now, in this process
  #groups = new Map<string, { pid: number; boot: string; started?: string }>(); // request -> the process group it runs in, and when its first process started
  #said = new Map<string, Signed>(); // refusals that are not final, as signed: asked again, the same words
  #followers = new Set<(s: Signed) => void>();
  // The furthest points of both logs this door has committed to (it pins them before it signs anything that names
  // them, and before it lets go of anything it kept). Logs that no longer hold them are refused: who is in, what was
  // decided, which windows were ended and what the conversation held can only move forward.
  #pin?: { box: Mark; chat?: Mark; reset?: number };
  #timed = new Map<string, boolean>(); // every yes, by its request: whether the running time it names is this door's own word
  #hostBoot = "";
  // Each device's stops of its agent, by nonce, kept for the full lifetime of this Door boot
  // (stop frames carry no wall-clock expiry, so boot-lifetime retention prevents replay after 5 minutes).
  #stops = new ReplayCache({ maxEntries: 16_384, maxPerSlot: 2_048, ttlMs: 3_153_600_000_000 });
  authority?: Authority;
  onDeviceRemoval?: (roster: Roster) => Promise<void>;
  #mark = ""; // this start of the computer, as the door writes it into its running time
  #boot = "";
  #decisionEntries = new Map<string, string>();
  #rootOk = new Map<string, boolean>(); // in the helper: whether a decision's signer counted for root when it signed
  // the logs as this door has verified them so far, and where it reads on from
  #roster?: Roster;
  #chat?: Chat;
  #chatEpoch?: string;
  #boxLog: Follower;
  #chatLog: Follower;
  #chatKey?: Uint8Array;
  #chatLocked = false;
  #plainSaid = false; // (that chat.log is a plain file where an encrypted one is kept has been said)
  #queue: Promise<unknown> = Promise.resolve();
  #broken?: Error;
  #closing = false;
  #telling = false;
  #tellAgain = false;
  #vaultReviewDue = false;
  #untold = false; // the helper is owed a reading of the log (a removal, the end of a window)
  #begun = new Set<string>(); // requests whose start this door has signed in this run

  private constructor(cfg: DoorConfig, journal: Journal) {
    this.#cfg = cfg;
    this.#journal = journal;
    // (what it reads is made durable before it counts: a power cut does not take back what the door acted on)
    this.#boxLog = new Follower(`${cfg.logs}/box.log`, { durable: true, owner: cfg.owner });
    this.#chatLog = new Follower(`${cfg.logs}/chat.log`, { durable: true, owner: cfg.owner, key: cfg.chatKey, mustEncrypt: cfg.chatEncrypted });
    if (cfg.chatKey) this.#chatKey = cfg.chatKey.slice();
    for (const r of journal.records) {
      const x = JSON.parse(r) as Record_;
      if (x.k === "start") this.#started.set(x.request, { at: x.at, head: x.head, grant: x.grant });
      else if (x.k === "end") this.#finished.set(x.request, { outcome: x.outcome, exit: x.exit, ms: x.ms, bytes: x.bytes, left: x.left, note: x.note });
      else if (x.k === "refused") this.#refused.set(x.request, x.why);
      else if (x.k === "pin") this.#pin = { box: x.box, chat: x.chat, ...(x.reset !== undefined ? { reset: x.reset } : {}) };
      else if (x.k === "group") this.#groups.set(x.request, { pid: x.pid, boot: x.boot, started: x.started });
      else {
        throw new Error(
          `the door's own record holds something this Io does not know (${String((x as { k?: unknown }).k)}): another Io wrote there, a later one or one from before this one's rules. Nothing is run on a record this door cannot read whole`,
        );
      }
    }
  }

  /** The box's log directory that this door reads (`box.log` and `chat.log`). */
  get logsDir(): string {
    return this.#cfg.logs;
  }

  #note(r: Record_): Promise<void> {
    return this.#journal.append(JSON.stringify(r));
  }

  static async open(cfg: DoorConfig): Promise<Door> {
    await Deno.mkdir(`${cfg.own}/outbox`, { recursive: true, mode: 0o700 });
    // the helper is one process per script: a second one waits its turn; a second door is a mistake, and says so
    const journal = await Journal.open(`${cfg.own}/door.log`, { wait: !!cfg.asRoot });
    try {
      const door = new Door(cfg, journal);
      // (without these two the door could not tell an old yes from a new one: it does not start)
      door.#boot = await clock.boot();
      if (!door.#boot || !Number.isFinite(clock.up())) throw new Error("the door cannot tell this start of the computer from another, or how long it has been up");
      door.#hostBoot = await bootMark(door.#boot);
      door.#mark = b64(doorBoot(unb64(door.#hostBoot)));
      if (cfg.key) {
        // (a challenge it gives ends by how long the computer has been up, as a yes ages: §6.2)
        door.authority = await Authority.open(`${cfg.own}/intents.json`, cfg.key, unb64(door.#mark), cfg.enrollmentTargets ?? [], () => clock.up());
      }
      if (!cfg.asRoot) await door.#leftovers();
      return door;
    } catch (e) {
      journal.close();
      throw e;
    }
  }

  /**
   * A door that was killed outright (not stopped) may have left a script running with nobody to stop it. At its
   * next start the door ends what is still there of it, before it says the script was interrupted: on the same boot,
   * and only the very group it started (see lives).
   */
  async #leftovers(): Promise<void> {
    const left = [...this.#groups].filter(([hash, g]) => !this.#finished.has(hash) && g.boot === this.#boot);
    if (!left.length) return;
    const all = await processes();
    for (const [hash, g] of left) {
      if (!lives(g, all)) continue;
      try {
        Deno.kill(-g.pid, "SIGKILL");
        console.error(`door: ended what an earlier door left running (request ${hash.slice(0, 8)})`);
      } catch { /* gone meanwhile */ }
    }
  }

  /** One thing at a time: reading on, checking, and recording a start never interleave. */
  #serial<T>(job: () => Promise<T>): Promise<T> {
    const p = this.#queue.then(job);
    this.#queue = p.catch(() => {});
    return p;
  }

  /** Supplies or clears the 32-byte encryption key for following an encrypted (`io journal 6`) chat.log. */
  setChatKey(key: Uint8Array | undefined): void {
    this.#chatKey?.fill(0);
    this.#chatKey = key ? key.slice() : undefined;
    this.#chatLog.setKey(key);
  }

  /**
   * Coordinated reset for `io unlock --forget-history` (F1): drops the Door's chat key, optionally archives the
   * unopenable `chat.log` (skipped in production where Box/CLI owns `$M/box` and Door lacks `$M/box` write access),
   * resets the in-memory chat fold and follower to the current `roster.chatEpoch`, clears the chat pin in `door.log`,
   * and discards stale outbox entries sealed under the forgotten chat history so the next unlock starts cleanly.
   */
  resetChatHistory(opts: { archiveFile?: boolean } = {}): Promise<void> {
    return this.#serial(async () => {
      const archiveFile = opts.archiveFile !== false;
      this.#chatKey?.fill(0);
      this.#chatKey = undefined;
      this.#chatLocked = false;
      this.#chatLog.close();
      const chatPath = `${this.#cfg.logs}/chat.log`;
      if (archiveFile) {
        const archived = `${chatPath}.forgotten-${Date.now()}`;
        await Deno.rename(chatPath, archived).catch((e) => {
          if (!(e instanceof Deno.errors.NotFound)) throw e;
        });
      }
      this.#chatLog = new Follower(chatPath, { durable: true, owner: this.#cfg.owner, mustEncrypt: this.#cfg.chatEncrypted });
      this.#chatEpoch = this.#roster?.chatEpoch;
      this.#chat = await Chat.create(this.#cfg.boxId, this.#chatEpoch);
      const reset = this.#roster?.historyResets ?? this.#pin?.reset ?? 0;
      if (this.#pin && (this.#pin.chat !== undefined || (this.#pin.reset ?? 0) !== reset)) {
        const next = { box: this.#pin.box, ...(reset > 0 ? { reset } : {}) };
        await this.#note({ k: "pin", ...next });
        this.#pin = next;
      }
      await this.#clearOutbox();
    });
  }

  async #clearOutbox(): Promise<void> {
    const outboxDir = `${this.#cfg.own}/outbox`;
    try {
      for await (const e of Deno.readDir(outboxDir)) {
        if (e.isFile && e.name.endsWith(".json")) {
          await Deno.remove(`${outboxDir}/${e.name}`).catch(() => {});
        }
      }
    } catch { /* no outbox dir */ }
  }

  async #applyHistoryReset(roster: Roster): Promise<void> {
    this.#chatKey?.fill(0);
    this.#chatKey = undefined;
    this.#chatLocked = false;
    this.#chatLog.close();
    this.#chatLog = new Follower(`${this.#cfg.logs}/chat.log`, { durable: true, owner: this.#cfg.owner, mustEncrypt: this.#cfg.chatEncrypted });
    this.#chatEpoch = roster.chatEpoch;
    this.#chat = await Chat.create(this.#cfg.boxId, this.#chatEpoch);
    await this.#clearOutbox();
    await this.#pinNow(false);
  }

  /**
   * Reads on in both logs, from where this door stopped: every new entry is checked by the same rules the box and
   * the devices use, against everything this door verified before it. Nothing is read twice, so within a run the
   * daemon cannot take back what the door has seen; across restarts the marks in the door's own journal say how
   * far it had come, and logs that no longer hold them are refused. An entry that is refused stops the door for good
   * (until it is started again and reads from the beginning): it never skips one. A file that could not be read
   * this time is read at the next.
   */
  review(): Promise<void> {
    return this.#serial(() => this.#readOn());
  }

  /**
   * Reads on, and hands over the two logs as this door has verified them: who is in, and what was said. For what
   * the door does beside running scripts and judges by the same records (the secrets it keeps).
   */
  async reading(): Promise<{ roster: Roster; chat: Chat }> {
    await this.review();
    return { roster: this.#roster!, chat: this.#chat! };
  }

  get bootId(): Uint8Array {
    return unb64(this.#mark, 32);
  }

  async authorizeStop(device: string, frame: Extract<ToBox, { t: "stop" }>): Promise<void> {
    const { roster } = await this.reading();
    const member = roster.devices.get(device);
    if (frame.boot !== undefined && frame.boot !== this.#mark) {
      throw new Error("stop request is from another Door boot");
    }
    if (
      !member || !await verify(member.key, "stop", stopText(this.#cfg.boxId, frame.target, frame.nonce, frame.boot), frame.sig) ||
      !roster.devices.has(device) || !this.#stops.reserve(unb64(device, 32), unb64(frame.nonce, 32), clock.up())
    ) {
      throw new Error("invalid or repeated stop request");
    }
  }

  async authorizeStudio(device: string, payloadBytes: Uint8Array, grant: unknown): Promise<void> {
    if (!this.authority) throw new Error("door has no grant authority");
    const { roster } = await this.reading();
    await this.authority.studio(roster, device, payloadBytes, grant);
  }

  /**
   * Root-signed check whether an enrollment is currently staged for `(device, requestId)`.
   * Returns a boolean only — never exposes the pairing `channel` key over unauthenticated `door.sock` callers.
   */
  async verifyStaged(device: unknown, requestId: unknown, sig: unknown): Promise<boolean> {
    if (!this.authority) throw new Error("this Door has no authority");
    if (!isPublic(device) || typeof requestId !== "string" || !ID.test(requestId) || typeof sig !== "string" || !SIG.test(sig)) {
      throw new Error("invalid staged enrollment check");
    }
    if (!await verify(this.#cfg.root, "staged enrollment", stagedText(this.#cfg.boxId, device, requestId), sig)) {
      throw new Error("invalid staged enrollment signature");
    }
    const { roster } = await this.reading();
    try {
      this.authority.admission(device, requestId, roster);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Root-signed query returning sealed `io-connect1.` ciphertexts found in verified live member `say` entries
   * when `chat.log` is encrypted on disk. Never returns any other conversation text.
   */
  async connectTokens(nonce: unknown, sig: unknown): Promise<string[]> {
    if (typeof nonce !== "string" || !ID.test(nonce) || typeof sig !== "string" || !SIG.test(sig)) {
      throw new Error("invalid connect tokens request");
    }
    if (!await verify(this.#cfg.root, "connect tokens", connectTokensText(this.#cfg.boxId, nonce), sig)) {
      throw new Error("invalid connect tokens signature");
    }
    const { roster } = await this.reading();
    if (!this.#chatKey) return [];
    const rows = await readJournal(`${this.#cfg.logs}/chat.log`, { key: this.#chatKey, mustEncrypt: this.#cfg.chatEncrypted?.() === true }).catch(() => [] as string[]);
    const chat = await Chat.create(this.#cfg.boxId, roster.chatEpoch);
    const seen = new Set<string>();
    const tokens: string[] = [];
    for (const raw of rows) {
      const e = await parseEntry(raw);
      await chat.apply(e, roster);
      if (e.by.kind === "you" && roster.devices.has(e.by.device) && e.body.type === "say" && e.body.text.includes("io-connect1.")) {
        for (const tok of extractBrowserRequests(e.body.text)) {
          if (!seen.has(tok)) {
            seen.add(tok);
            tokens.push(tok);
          }
        }
      }
    }
    return tokens.slice(-64);
  }

  /**
   * A statement that names the box's model, by its entry, as this door has verified the box log by now (SPEC §18),
   * with what the door judges of it: whether its signer is in, whether who is in is as it was signed against,
   * whether the running time it names is the door's own word of this start and at most a quarter of an hour old; and
   * the agent's card it names. Nothing: the log holds no such statement.
   */
  async modelStated(hash: string): Promise<{ s: ModelStated; in: boolean; current: boolean; fresh: boolean; card?: { model: ModelAsked; open: boolean } } | undefined> {
    const { roster, chat } = await this.reading(), s = roster.models.get(hash);
    if (!s) return undefined;
    if (s.ask !== undefined && this.#chatLocked) return undefined;
    const age = clock.up() - s.time.up;
    const fresh = s.time.boot === this.#mark && age >= 0 && age <= FRESH && await verifyRunning(roster.root!.key, this.#cfg.boxId, s.time);
    const a = s.ask !== undefined ? chat.asks.get(s.ask) : undefined;
    return { s, in: s.by === this.#cfg.boxId || roster.devices.has(s.by), current: s.after === roster.after, fresh, ...(a?.model ? { card: { model: a.model, open: !a.end } } : {}) };
  }

  /**
   * Whether a device that is in (or the computer's own key, at the computer) signed this question what an address
   * lists, with this door's running time of at most a quarter of an hour ago (SPEC §18).
   */
  async lookSigned(device: unknown, url: string, name: string | undefined, time: unknown, sig: unknown): Promise<boolean> {
    if (typeof device !== "string" || !isRunning(time)) return false;
    const { roster } = await this.reading(), key = device === this.#cfg.boxId ? roster.root?.key : roster.devices.get(device)?.key, age = clock.up() - time.up;
    return !!key && time.boot === this.#mark && age >= 0 && age <= FRESH && await verifyRunning(roster.root!.key, this.#cfg.boxId, time) &&
      await checkLook(key, this.#cfg.boxId, url, name, time, sig);
  }

  /**
   * The computer's own statement that moves this box's records to the rules this Io reads (SPEC §5.2, §18), for the
   * daemon to store; nothing where they follow them already. Asked when a model is first to be stated.
   */
  async rules(): Promise<{ text: string; sig: string } | undefined> {
    const { roster } = await this.reading();
    if (roster.rules >= RULES || !this.#cfg.key) return undefined;
    return await statement(this.#cfg.key, this.#cfg.boxId, { type: "rules", v: RULES });
  }

  async #readOn(): Promise<void> {
    if (this.#broken) throw this.#broken;
    const roster = this.#roster ??= await Roster.create(this.#cfg.boxId);
    // (a read that fails has moved nothing: it is not a verdict on the logs, and the next one tries again)
    const rows = async (log: Follower) => {
      try {
        return await log.more();
      } catch (e) {
        if (log.broken) this.#stop(e as Error);
        throw e;
      }
    };
    // The box log, as far as it goes now. What is read is applied before anything else is read.
    const readBox = async () => {
      // what it must hold: the point this door committed to, and (in the helper) the entry its person was shown
      // when they confirmed their devices: a log without that one is not the list they saw
      const pin = this.#pin, held = [pin?.box, this.#cfg.pinned].filter((m): m is Mark => !!m);
      const box = await rows(this.#boxLog);
      await this.#judged(async () => {
        try {
          for (const raw of box) {
            const e = await parseEntry(raw);
            const needsGrant = e.body.type === "device.add" || (e.body.type === "decide" && e.body.run);
            const device = e.by.kind === "you" ? e.by.device : this.#cfg.boxId;
            if (needsGrant && this.authority && (!e.sig || !this.authority.allowsEntry(roster, device, e.body, e.sig))) {
              throw new Error("the log contains a grant without a matching Door intent");
            }
            await roster.apply(e);
            if (e.seq === 0 && (roster.root?.id !== this.#cfg.boxId || !sameKey(roster.root.key, this.#cfg.root))) {
              throw new Error("the box log is not rooted in this computer's own key");
            }
            if (held.some((m) => e.seq === m.seq && e.hash !== m.hash)) throw new Error(`the box log ${GONE}`);
            // for root, a yes counts only if its device counts where the yes stands in the log: nothing done to the
            // list afterwards makes an older yes into one for root
            if (e.body.type === "decide") this.#decisionEntries.set(e.body.request, e.hash);
            if (e.body.type === "decide" && this.#cfg.asRoot) {
              this.#rootOk.set(e.body.request, rootTrusted(roster, this.#cfg.trusted ?? []).has(roster.decisions.get(e.body.request)!.by));
            }
            // root's helper hears of a removal, the end of a window, and a history reset at once: owed until it has heard.
            const t = e.body.type;
            if (t === "device.remove" || t === "revoke" || t === "history.reset") this.#untold = true;
            if (t === "device.remove") this.#vaultReviewDue = true;
          }
          // rooted in this computer's own key, the whole of it, as pinned at install
          if (roster.seq >= 0 && (roster.root?.id !== this.#cfg.boxId || !sameKey(roster.root.key, this.#cfg.root))) {
            throw new Error("the box log is not rooted in this computer's own key");
          }
          // it only moves forward: a daemon that drops a removal to revive a stolen device, or the end of a window, is caught here
          if (held.some((m) => roster.seq < m.seq)) throw new Error(`the box log ${GONE}`);
        } finally {
          // who is in and what was allowed is pinned as soon as it is read: also what was read before an entry that
          // is refused (the door stops there, and what it had read cannot be taken back before it starts again)
          if (roster.seq > (this.#pin?.box.seq ?? -1) || (this.#pin && (this.#pin.reset ?? 0) !== roster.historyResets)) {
            await this.#pinNow(false);
          }
        }
      });
    };
    await readBox();
    if (!this.#chat) {
      this.#chatEpoch = roster.chatEpoch;
      this.#chat = await Chat.create(this.#cfg.boxId, this.#chatEpoch);
    } else if (this.#chatEpoch !== roster.chatEpoch) {
      await this.#applyHistoryReset(roster);
    }
    const chat = this.#chat!;
    const pin = this.#pin;
    const chatPin = (pin?.reset ?? 0) === roster.historyResets ? pin?.chat : undefined;
    let said: string[];
    try {
      said = await rows(this.#chatLog);
      this.#chatLocked = false;
      this.#plainSaid = false;
    } catch (e) {
      if (e instanceof JournalLocked) {
        this.#chatLocked = true;
        // (a plain file where the conversation is kept encrypted: said once, and held as locked for as long as it is there)
        if (e instanceof JournalPlain && !this.#plainSaid) {
          this.#plainSaid = true;
          console.error("door: chat.log is a plain file, and this computer keeps its conversation encrypted: the door does not read it, and runs nothing from it");
        }
        // Encrypted chat.log awaits vault unlock; still verify box.log decision timestamps BEFORE returning so
        // timedWindowActive() accurately enforces timed-window guards while chat.log is locked (A04).
        await this.#judged(() => this.#times());
        if (this.#vaultReviewDue && this.onDeviceRemoval) {
          await this.onDeviceRemoval(roster);
          this.#vaultReviewDue = false;
        }
        if (this.#untold) this.tellHelper();
        return;
      }
      throw e;
    }
    await this.#judged(async () => {
      if (said.length && roster.seq < 0) throw new Error("the conversation has entries, and the box's own log has none");
      const kept: string[] = [];
      for (const raw of said) {
        const e = await parseEntry(raw);
        await chat.apply(e, roster);
        if (chatPin && e.seq === chatPin.seq && e.hash !== chatPin.hash) throw new Error(`the chat log ${GONE}`);
        // (the end of a request: its result, or the door's refusal for good. A refusal that leaves the request
        // open is not what the door keeps for it)
        if (this.#cfg.key && (e.body.type === "result" || (e.body.type === "declined" && e.body.over))) kept.push(e.body.request);
      }
      if (chatPin && chat.seq < chatPin.seq) throw new Error(`the chat log ${GONE}`);
      // the chat is pinned when the door lets go of something it kept because the chat now holds it (a chat cut
      // back to before that is then refused, not signed for again)
      if (kept.length) await this.#pinNow(true);
      for (const request of kept) await Deno.remove(`${this.#cfg.own}/outbox/${request}.json`).catch(() => {});
    });
    // The box log once more, after the conversation. The two files are read at two moments: this makes the later
    // one the list's, so every removal and every "end now" that was stored before a request this door has just read
    // is read with it.
    if (said.length) {
      await readBox();
      if (this.#chatEpoch !== roster.chatEpoch) await this.#applyHistoryReset(roster);
    }
    await this.#judged(() => this.#times());
    if (this.#vaultReviewDue && this.onDeviceRemoval) {
      await this.onDeviceRemoval(roster);
      this.#vaultReviewDue = false;
    }
    if (this.#untold) this.tellHelper();
  }

  /**
   * For every yes it has not judged before: whether the running time it names is this door's own word (signed by
   * the computer's key, for this box). One that is not has no time left. (The helper looks only at what concerns
   * root.) Nothing is noted: it is read again from the log, like everything else, when the door starts.
   */
  async #times(): Promise<void> {
    const roster = this.#roster!, chat = this.#chat!;
    for (const d of roster.decisions.values()) {
      if (!d.run || this.#timed.has(d.request)) continue;
      if (this.#cfg.asRoot && d.grant?.level !== "sudo" && !chat.requests.get(d.request)?.sudo) continue;
      this.#timed.set(d.request, await verifyRunning(roster.root!.key, this.#cfg.boxId, d.time));
    }
  }

  /**
   * Whether a yes (`left`) or the window that came with it (`open`) is still good: the running time it names is the
   * door's own, from this start of the computer, and the computer has not been up for longer since than a yes
   * lasts (a quarter of an hour), or than the window was given for. No time of day is asked.
   */
  #good(d: Decision, part: "left" | "open"): boolean {
    if (this.#timed.get(d.request) !== true) return false;
    if (b64(unb64(d.time.boot, 32).subarray(0, 16)) !== this.#hostBoot) return false;
    const age = clock.up() - d.time.up;
    const lasts = part === "left" ? FRESH : d.grant ? Math.min(d.grant.until - d.at, GRANT_MINUTES[d.grant.level] * 60_000) : 0;
    return age >= 0 && age <= lasts;
  }

  /** What is judged here is a verdict: an entry that is refused, or a record of the door's own that cannot be written, stops the door. */
  async #judged(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (e) {
      this.#stop(e as Error);
      throw e;
    }
  }

  /** An entry was refused, or the logs no longer hold what was verified: the door answers nothing more, and says so to its owner. */
  #stop(why: Error): void {
    if (this.#broken) return;
    this.#broken = why;
    this.#cfg.broken?.(why);
  }

  /** Commits to the logs as read so far: the box log always, the chat when something this door signs or lets go of names it. */
  async #pinNow(chat: boolean): Promise<void> {
    const r = this.#roster!, c = this.#chat, was = this.#pin;
    if (r.seq < 0) return;
    const reset = r.historyResets;
    const sameEpoch = (was?.reset ?? 0) === reset;
    const nextChat = chat && c && c.seq >= 0 ? { seq: c.seq, hash: c.head } : sameEpoch ? was?.chat : undefined;
    const next = {
      box: { seq: r.seq, hash: r.head },
      ...(nextChat ? { chat: nextChat } : {}),
      ...(reset > 0 ? { reset } : {}),
    };
    if (was && was.box.seq === next.box.seq && was.chat?.seq === next.chat?.seq && (was.reset ?? 0) === reset) return;
    await this.#note({ k: "pin", ...next });
    this.#pin = next;
  }

  /**
   * The relays of the boxes this box's agent visits now, as the device list says (each visit was signed by a device
   * that is in): the places the daemon's network reaches beside its own relay. Read by the door, where the daemon
   * has no say.
   */
  visited(): string[] {
    return [...new Set([...(this.#roster?.visits.values() ?? [])].map((v) => v.relay))];
  }

  /**
   * The sudo helper runs only when asked, so it would not learn of a removal or an ended window by itself. The door
   * has it read the log whenever one comes by, and again until it has: from then on the helper, too, refuses a log
   * without it. (At each script the helper reads the log to its end in any case: this is about what it refuses later.)
   */
  tellHelper(): void {
    if (!this.#cfg.helper || this.#cfg.asRoot) return void (this.#untold = false);
    if (this.#telling) return void (this.#tellAgain = true);
    this.#telling = true;
    (async () => {
      for (let tries = 0; tries < 6; tries++) {
        this.#tellAgain = false;
        const helper = await this.#cfg.helper!().catch(() => "");
        if (typeof helper === "string") { // none installed (or not this version's: it is not used, and says so when asked)
          this.#untold = false;
          break;
        }
        this.#untold = false;
        const out = await new Deno.Command(helper[0], { args: [...helper.slice(1), "--review"], stdin: "null", stdout: "null", stderr: "null" })
          .output().catch(() => undefined);
        if (!out?.success) this.#untold = true; // (still owed: asked again here, and at the door's next reading if these run out)
        if (out?.success && !this.#tellAgain) break;
        if (!out?.success) {
          console.error("door: the sudo helper could not be told of a change to the device list or a window; trying again");
          await new Promise((r) => setTimeout(r, 2000 * (tries + 1)));
        }
      }
      this.#telling = false;
    })();
  }

  /**
   * Whether a timed script window is open, or something a script left from one is still seen to run: a script that
   * opened a window or ran under one, until it ends, and from then on for as long as its process group has anything
   * alive in it (the group is on the door's own record: a door started again on the same boot looks for it as well).
   * Owner browser enrollment is refused while any of that holds, so that an unattended window does not admit a
   * browser by itself; a one-time approval carries no window, and passes.
   *
   * It sees no more than the system tells it. Not covered: a program that left its group (`setsid`, a service, a timer
   * or a job it set up), what a script for root left running (the helper's groups are not on this record), and a
   * computer without /proc. Such a program runs as the person, or as root, and can read the computer's own key: this
   * guards against a window that admits more than was meant, and is no wall around what was let run on the computer.
   */
  async timedWindowActive(): Promise<boolean> {
    if (this.#windowNow()) return true;
    const left = [...this.#finished].filter(([hash, r]) => r.left && this.#ofWindow(hash))
      .flatMap(([hash]) => this.#groups.get(hash) ?? []).filter((g) => g.boot === this.#boot);
    if (!left.length) return false;
    const all = await processes();
    // (and once more: a window may have been opened while the processes were read)
    return left.some((g) => lives(g, all)) || this.#windowNow();
  }

  /** Whether a script ran under a window, or its own approval opened one (whatever became of that window since). */
  #ofWindow(hash: string): boolean {
    return this.#started.get(hash)?.grant !== undefined || this.#roster?.decisions.get(hash)?.grant !== undefined;
  }

  /** Whether a window is open, or a script of one is running, being checked or being signed for. */
  #windowNow(): boolean {
    for (const hash of this.#claimed) if (this.#ofWindow(hash)) return true;
    const roster = this.#roster;
    if (!roster) return false;
    for (const d of roster.decisions.values()) {
      if (d.grant && d.run && d.grant.revoked === undefined && roster.devices.has(d.by) && this.#good(d, "open")) {
        return true;
      }
    }
    return false;
  }

  /** Stops everything that is running (the door is being stopped: nothing it started outlives it unwatched). */
  stopAll(): void {
    for (const stop of this.#running.values()) stop();
  }

  /** The door is being stopped: it takes nothing new, ends what runs, and waits a moment for those to be on record. */
  async shutdown(): Promise<void> {
    this.#closing = true;
    for (let i = 0; i < 100; i++) {
      this.stopAll(); // (again each time: one that was only just starting has its stop by now)
      if (!this.#claimed.size) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /**
   * Whether the request may run now, and under what: its own approval, still good (see #good), by a device that is
   * still in; or, if it has no decision, a window such a device opened that covers it and is still open (the door
   * finds it itself). Reads nothing: it judges the logs as far as this door has read them.
   */
  #check(hash: string): { req: Request; grant?: string } {
    if (this.#chatLocked) throw new JournalLocked("the conversation log is locked");
    const roster = this.#roster!, chat = this.#chat!;
    const req = chat.requests.get(hash);
    if (!req) throw new Error("no such request");
    // (a start the chat shows counts like the door's own record of it: nothing runs a second time)
    if (req.result || req.started || req.over || this.#started.has(hash) || this.#refused.has(hash)) throw new Error("already run, or over");
    if (this.#cfg.asRoot && !req.sudo) throw new Error("not a script that asked for root"); // the helper runs only those
    // for root, only a device counts, and only one whose place goes back to the devices confirmed at install
    const trusted = this.#cfg.asRoot ? rootTrusted(roster, this.#cfg.trusted ?? []) : undefined;
    const forRoot = (d: Decision) => !trusted || (trusted.has(d.by) && this.#rootOk.get(d.request) === true);
    // What may run and was stopped before it began does not begin, and that is its end: by the conversation (a stop
    // there is the daemon's word, and can only keep a script from running), or because this door was told so itself
    // a moment before. Said only of a request that would have run: the door signs nothing about one nobody allowed.
    const unlessStopped = <T>(may: T): T => {
      if (req.stopped || this.#stopped.has(hash)) throw new Refusal(STOPPED, true);
      return may;
    };
    const d = roster.decisions.get(hash);
    if (d) {
      if (!d.run) throw new Error("refused");
      if (!roster.devices.has(d.by)) throw new Refusal("It was approved by a device that has since been removed.", true);
      if (!forRoot(d)) throw new Refusal(NOT_FOR_ROOT, true);
      // an approval is for now: one held back and brought out later is not run, nor one dated ahead
      if (!this.#good(d, "left")) throw new Refusal(STALE, true);
      return unlessStopped({ req });
    }
    let why: string | undefined;
    for (const w of [...roster.decisions.values()].reverse()) {
      if (!w.grant || !w.run || w.grant.revoked !== undefined || !roster.devices.has(w.by) || !covers(roster, w, chat, req)) continue;
      const no = !this.#good(w, "open") ? CLOSED : forRoot(w) ? undefined : NOT_FOR_ROOT;
      if (!no) return unlessStopped({ req, grant: w.request });
      why ??= no;
    }
    if (why) throw new Refusal(why, false);
    throw new Error("not approved");
  }

  /** Reads on, judges, and records the start, as one step: nothing that reaches the log in between is missed, and a script is on record as started before it starts. */
  #reserve(hash: string): Promise<{ req: Request; at: number; head: string; grant?: string }> {
    return this.#serial(async () => {
      if (this.#closing) throw new Error("the door is being stopped");
      await this.#readOn();
      const { req, grant } = this.#check(hash);
      if (this.#cfg.asRoot) {
        const permit = this.#cfg.permit;
        if (!permit || permit.request !== hash || permit.decision !== this.#decisionEntries.get(grant ?? hash) ||
          permit.boot !== this.#hostBoot || !Number.isSafeInteger(permit.until) || permit.until < clock.up() ||
          !await verify(this.#cfg.root, "helper permit", permitBytes(this.#cfg.boxId, permit), permit.sig)) {
          throw new Refusal("no matching Door authorization", false);
        }
      }
      await this.#pinNow(true); // what this start names is committed to first
      // (told to stop while it was judged and that was committed to: it does not begin, as in #check)
      if (this.#stopped.has(hash)) throw new Refusal(STOPPED, true);
      const start = { at: stamp(), head: this.#roster!.head, grant };
      // (a script for root is root's to begin: the door notes its start when root's helper says it has, see run)
      if (!req.sudo || this.#cfg.asRoot) await this.#began(hash, start);
      return { req, ...start };
    });
  }

  /** The start of a script, on this door's own record: from here on it is never started again. */
  async #began(hash: string, start: { at: number; head: string; grant?: string }): Promise<void> {
    await this.#note({ k: "start", request: hash, ...start });
    this.#started.set(hash, start);
  }

  /** Notes which process group a script runs in (see #leftovers). Not in the helper: its scripts end with its input. */
  #noteGroup(hash: string, pid: number): void {
    if (this.#cfg.asRoot) return;
    processes(String(pid)).then((p) => {
      const g = { pid, boot: this.#boot, started: p.get(pid)?.started };
      this.#groups.set(hash, g);
      return this.#note({ k: "group", request: hash, ...g });
    }).catch(() => {});
  }

  /**
   * In the helper: checks, then runs the script, once, and says what happened (unsigned: it answers its door).
   * `started` is called once the start is on the helper's own record, before the script runs.
   */
  async execute(hash: string, started?: (grant?: string) => Promise<void> | void): Promise<Result> {
    // claimed before any await: a second call for the same request, however close, finds it taken
    if (this.#started.has(hash) || this.#claimed.has(hash)) throw new Error("already run");
    this.#claimed.add(hash);
    // (held for as long as it runs: someone who asks the helper for this request meanwhile is told it runs)
    const lock = await Deno.open(`${this.#cfg.own}/running.${hash}`, { write: true, create: true, mode: 0o600 });
    try {
      await lock.lock(true);
      const { req, grant } = await this.#reserve(hash);
      await started?.(grant);
      const timeout = Math.min(req.timeout ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);
      // The helper is one process for each script, and the next one must not wait for this script to end: it lets go
      // of its record while the script runs (the start is in it; whoever reads it next sees that), and takes it
      // again to write how it ended.
      const path = `${this.#cfg.own}/door.log`;
      if (this.#cfg.asRoot) this.#journal.close();
      const result = await execute(req.command, req.cwd ?? this.#cfg.home, timeout, (stop) => this.#running.set(hash, stop), !!this.#cfg.asRoot, undefined, () => this.#stopped.has(hash));
      this.#running.delete(hash);
      if (this.#cfg.asRoot) this.#journal = await Journal.open(path, { wait: true });
      await this.#end(hash, result);
      return result;
    } finally {
      this.#claimed.delete(hash);
      lock.close();
      await Deno.remove(`${this.#cfg.own}/running.${hash}`).catch(() => {});
    }
  }

  async #end(hash: string, r: Result): Promise<void> {
    await this.#note({ k: "end", request: hash, at: stamp(), outcome: r.outcome, exit: r.exit, ms: r.ms, bytes: r.bytes, left: r.left, note: r.note });
    this.#finished.set(hash, { ...r, output: undefined }); // (known here only once it is on record)
  }

  /**
   * In the helper: what became of a script it was asked for before (someone asks a second time): how it ended, by
   * its own record; `running` while the first asker's script still runs; nothing if it never began it.
   */
  async ran(hash: string): Promise<Result | "running" | undefined> {
    if (!this.#started.has(hash)) return undefined;
    const done = this.#finished.get(hash);
    if (done) return done;
    const lock = await Deno.open(`${this.#cfg.own}/running.${hash}`, { write: true }).catch(() => undefined);
    try {
      return lock && !await lock.tryLock(true) ? "running" : { outcome: "interrupted" };
    } finally {
      lock?.close();
    }
  }

  /**
   * Asked to run a request. If it may run (see #check), the door records its start, signs it, and runs the script:
   * the answer is the signed start, and the signed result follows when the script ends (to whoever follows the
   * door, and kept until the chat shows it). If it may not, for a reason the person should read, the answer is the
   * door's signed word that it would not. Each is the text the box stores in the chat as it is.
   */
  async run(hash: string): Promise<Begun> {
    const key = this.#cfg.key, boxId = this.#cfg.boxId;
    if (!key) throw new Error("this door has no key to sign what it runs");
    // (what the door signs carries its time, which the records take only as a time: a clock that has never been set
    // is the computer's trouble, said as that, before anything is run under it)
    if (clock.now() < 0) throw new Error("this computer's clock reads a time before 1970: nothing is run until it is set");
    if (this.#refused.has(hash)) throw new Error("that request is over: the door would not run it");
    if (this.#started.has(hash) || this.#claimed.has(hash)) throw new Error("already run");
    // (counted where a request is taken, before anything is waited for: so many at once means so many)
    if (this.#claimed.size >= MAX_RUNNING) throw new Error(`${MAX_RUNNING} scripts are running: this one has to wait for one of them to end`);
    // (held until what the door signs for this request is kept: nobody else signs for it meanwhile)
    this.#claimed.add(hash);
    let carried = false;
    try {
      const r = await this.#reserve(hash);
      const timeout = Math.min(r.req.timeout ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);
      let work: Promise<Result>, grant = r.grant;
      // its start, signed once it is on record and before the script runs: from then on "running" is the door's word
      const begin = () => signDoor(key, boxId, { type: "start", request: hash, at: r.at, head: r.head, grant });
      let started: Signed;
      if (this.#closing) {
        started = await begin();
        work = Promise.resolve({ outcome: "stopped" as const });
      } else if (r.req.sudo) {
        // root's own door decides whether it begins, and under what: the start is the door's word only once the
        // helper has it on its record
        const root = await this.#asRoot(hash, timeout, r.grant);
        if ("refused" in root) throw new Refusal(root.refused, root.over);
        grant = root.grant;
        await this.#serial(() => this.#began(hash, { at: r.at, head: r.head, grant }));
        started = await begin();
        work = root.result;
      } else {
        started = await begin();
        work = execute(r.req.command, r.req.cwd, timeout, (stop) => this.#running.set(hash, stop), false, (pid) => this.#noteGroup(hash, pid), () => this.#stopped.has(hash));
      }
      this.#begun.add(hash);
      this.#tell(started);
      carried = true;
      void this.#carry(hash, work, grant);
      return { started };
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      // For a script that asked for root, the door's last word waits for root's own record: a door before this one
      // may have died after root began it and before it had the start on its own record. Then how that ended is its
      // end, signed with `lost` (§6.7), not that it was not run.
      if (e.over && !this.#cfg.asRoot && this.#chat?.requests.get(hash)?.sudo) {
        const root = await this.#rootsRecord(hash);
        if (root === "running") return { declined: await this.#decline(hash, new Refusal(ROOT_RUNS, true)) };
        if (root) {
          const start = await this.#serial(async () => {
            await this.#pinNow(true);
            const at = { at: stamp(), head: this.#roster!.head };
            await this.#began(hash, at);
            return at;
          });
          const started = await signDoor(key, boxId, { type: "start", request: hash, ...start });
          this.#begun.add(hash);
          this.#tell(started);
          carried = true;
          void this.#carry(hash, Promise.resolve({ ...root, output: undefined, lost: true as const }));
          return { started };
        }
      }
      return { declined: await this.#decline(hash, e) };
    } finally {
      if (!carried) this.#claimed.delete(hash);
    }
  }

  /** The script runs to its end; then what happened is signed, kept, recorded and told. Nothing here can fail the door. */
  async #carry(hash: string, work: Promise<Result>, grant?: string): Promise<void> {
    try {
      const r = await work.catch((e): Result => ({ outcome: "failed", note: `The door could not run it: ${(e as Error).message}` }));
      this.#running.delete(hash);
      const signed = await this.#keep(hash, await signDoor(this.#cfg.key!, this.#cfg.boxId, { type: "result", request: hash, ...r, at: stamp(), grant }));
      await this.#end(hash, r);
      this.#tell(signed);
    } catch (e) {
      console.error(`door: could not record how request ${hash.slice(0, 8)} ended:`, e); // (it is closed as interrupted at the next start)
    } finally {
      this.#running.delete(hash);
      this.#claimed.delete(hash);
      this.#begun.delete(hash);
    }
  }

  /**
   * The door's signed word that it would not run a request. One that ends the request (`over`) is on record before
   * it is signed, kept until the chat shows it, and said the same way every time.
   */
  async #decline(hash: string, why: Refusal): Promise<Signed> {
    const key = this.#cfg.key!, said = this.#said.get(hash);
    await this.#serial(() => this.#pinNow(true)); // (the chat that holds this request is committed to before the door signs for it)
    if (!why.over) {
      // (asked again for the same reason, the same words: one refusal is not many entries)
      if (said && JSON.parse(said.text).why === why.message.slice(0, 500)) return said;
      const signed = await signDoor(key, this.#cfg.boxId, { type: "declined", request: hash, why: why.message, at: stamp() });
      this.#said.set(hash, signed);
      if (this.#said.size > 1024) this.#said.delete(this.#said.keys().next().value!);
      return signed;
    }
    if (!this.#refused.has(hash)) {
      await this.#note({ k: "refused", request: hash, why: why.message });
      this.#refused.set(hash, why.message); // (known here only once it is on record)
    }
    const kept = await this.#kept(hash);
    if (kept) return kept;
    const signed = await this.#keep(hash, await signDoor(key, this.#cfg.boxId, { type: "declined", request: hash, why: this.#refused.get(hash)!, at: stamp(), over: true }));
    this.#tell(signed);
    return signed;
  }

  /** Whoever follows the door is told what it signs, as it signs it. */
  #tell(s: Signed): void {
    for (const fn of this.#followers) {
      try {
        fn(s);
      } catch { /* a follower's trouble is its own */ }
    }
  }

  /** Follows the door: `fn` is given everything the door signs from now on (ask `backlog()` for what came before). */
  follow(fn: (s: Signed) => void): () => void {
    this.#followers.add(fn);
    return () => this.#followers.delete(fn);
  }

  /** Keeps what the door signed for a request until the chat shows it: sealed under chatKey when encrypted mode is active, written whole, and durable after a power cut. */
  async #keep(request: string, signed: Signed): Promise<Signed> {
    const dir = `${this.#cfg.own}/outbox`, path = `${dir}/${request}.json`, tmp = `${path}.${crypto.randomUUID()}.tmp`;
    let payload: string;
    if (this.#chatKey) {
      const salt = random(SIZE.secret);
      const ad = encodeTuple("outbox-ad", utf8.encode(this.#cfg.boxId), utf8.encode(request), salt);
      const outKey = await kdf2(this.#chatKey, encodeTuple("outbox-key", utf8.encode(this.#cfg.boxId), utf8.encode(request), salt), "io/7 outbox", 64);
      try {
        const ct = await aead2Seal(outKey, 0n, ad, utf8.encode(JSON.stringify(signed)));
        payload = JSON.stringify({ v: 7, salt: b64(salt), ct: b64(ct) });
      } finally {
        outKey.fill(0);
      }
    } else {
      payload = JSON.stringify(signed);
    }
    const file = await Deno.open(tmp, { write: true, createNew: true, mode: 0o600 });
    try {
      const bytes = utf8.encode(payload);
      for (let at = 0; at < bytes.length;) at += await file.write(bytes.subarray(at));
      await file.syncData();
    } finally {
      file.close();
    }
    await Deno.rename(tmp, path);
    await syncDir(dir);
    return signed;
  }

  /** What is kept for a request, if it is there and whole (a file that is not is as good as none). */
  async #kept(request: string): Promise<Signed | undefined> {
    try {
      const raw = JSON.parse(await Deno.readTextFile(`${this.#cfg.own}/outbox/${request}.json`)) as Record<string, unknown>;
      let s: Signed;
      if (raw?.v === 7 && typeof raw.salt === "string" && ID.test(raw.salt) && typeof raw.ct === "string") {
        if (!this.#chatKey) return undefined;
        const salt = unb64(raw.salt, SIZE.secret);
        const ad = encodeTuple("outbox-ad", utf8.encode(this.#cfg.boxId), utf8.encode(request), salt);
        const outKey = await kdf2(this.#chatKey, encodeTuple("outbox-key", utf8.encode(this.#cfg.boxId), utf8.encode(request), salt), "io/7 outbox", 64);
        let plain: Uint8Array | undefined;
        try {
          plain = await aead2Open(outKey, 0n, ad, unb64(raw.ct));
          s = JSON.parse(unutf8.decode(plain)) as Signed;
        } finally {
          outKey.fill(0);
          plain?.fill(0);
        }
      } else {
        s = raw as unknown as Signed;
      }
      if (typeof s?.text !== "string" || typeof s.sig !== "string") return undefined;
      // (the door's own signature over it, for this request: a file that was damaged is not handed on for ever)
      return (await verifyDoor(this.#cfg.root, this.#cfg.boxId, s))?.request === request ? { text: s.text, sig: s.sig } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * What the door has signed, or has to say, that the chat does not show yet: the starts of scripts that are
   * running now, results the daemon never recorded (it stopped first), scripts that started and never finished
   * because the door itself was stopped, and what was refused for good. Each is the door's signed word; nothing is
   * ever run again. Asking twice gives the same answers until the chat holds them. At most about a megabyte at a
   * time (`more` says there is more: whoever asks records these and asks again); `running`: how many scripts run now.
   */
  backlog(): Promise<{ signed: Signed[]; running: number; more: boolean }> {
    const key = this.#cfg.key;
    if (!key) return Promise.resolve({ signed: [], running: 0, more: false });
    // (one at a time, like everything that reads on and signs: two who ask together get the same signed words)
    return this.#serial(async () => {
      await this.#readOn();
      const signed: Signed[] = [], chat = this.#chat!, boxId = this.#cfg.boxId;
      let size = 0, more = false;
      const full = () => size > 1 << 20 && (more = true);
      for (const [hash, start] of this.#started) {
        if (full()) break;
        const req = chat.requests.get(hash);
        if (!req || req.result || req.over || this.#refused.has(hash)) continue; // not this chat's to record, or recorded, or refused (below)
        let s: Signed | undefined;
        if (this.#claimed.has(hash)) { // running, or being signed for, right now: its start, once the door has signed it, if the chat lacks it
          if (this.#begun.has(hash) && !req.started) s = await signDoor(key, boxId, { type: "start", request: hash, at: start.at, head: start.head, grant: start.grant });
        } else {
          s = await this.#kept(hash);
          if (!s) {
            let ended = this.#finished.get(hash);
            if (!ended) { // it started and the door was stopped under it
              ended = { outcome: "interrupted" };
              await this.#end(hash, ended);
            }
            const r: Result = ended.outcome === "interrupted" ? ended : { ...ended, lost: true };
            s = await this.#keep(hash, await signDoor(key, boxId, { type: "result", request: hash, ...r, at: stamp(), grant: start.grant }));
          }
        }
        if (s) (signed.push(s), size += s.text.length);
      }
      for (const [hash, why] of this.#refused) {
        if (full()) break;
        const req = chat.requests.get(hash);
        if (!req || req.over || req.result || this.#claimed.has(hash)) continue;
        const s = await this.#kept(hash) ?? await this.#keep(hash, await signDoor(key, boxId, { type: "declined", request: hash, why, at: stamp(), over: true }));
        (signed.push(s), size += s.text.length);
      }
      return { signed, running: this.#running.size, more };
    });
  }

  /**
   * How far this door has read both logs, signed, with what the asker chose (`nonce`) in it. A device holds the same
   * entries or it does not: so the door and every device follow one history, or a device notices; and a device
   * knows that its "End now" or a removal has reached the door when a checkpoint names that entry or a later one.
   * The door commits to both places before it says so. Its `at` is the door's clock: what devices sign by.
   */
  async checkpoint(nonce = ""): Promise<Checkpoint> {
    const key = this.#cfg.key;
    if (!key) throw new Error("this door has no key to sign with");
    const at = await this.#serial(async () => {
      await this.#readOn();
      await this.#pinNow(true);
      return { box: { seq: this.#roster!.seq, hash: this.#roster!.head }, chat: { seq: this.#chat!.seq, hash: this.#chat!.head } };
    });
    return await signCheckpoint(key, this.#cfg.boxId, { ...at, at: stamp(), nonce }, this.#mark, clock.up());
  }

  /**
   * A script that asked for root goes to the sudo helper: a root-owned copy of this door that re-checks the same logs
   * against its own pinned key, keeps its own record of what ran, and only then runs it as root. The helper says
   * when it has the script on its record and runs it; or that it would not (then nothing ran). Answers once that is
   * known; how the script ended follows. The door cannot signal a root process: it holds the helper's input open,
   * and closing it tells the helper to stop.
   */
  async #asRoot(hash: string, timeout: number, grant?: string, again = false): Promise<{ result: Promise<Result>; grant?: string } | { refused: string; over: boolean }> {
    const helper = await this.#cfg.helper?.().catch((e) => String(e?.message ?? e)) ??
      "This script needs root, and this door has no sudo helper to give it to.";
    if (typeof helper === "string") return { refused: helper, over: true }; // why there is none, in Io's own words
    const t0 = performance.now(), ms = () => Math.round(performance.now() - t0);
    const decision = this.#decisionEntries.get(grant ?? hash);
    if (!decision || !this.#cfg.key) throw new Error("no Door authorization for the helper");
    const body = { request: hash, decision, boot: this.#hostBoot, until: clock.up() + 60_000 };
    const permit = { ...body, sig: await sign(this.#cfg.key, "helper permit", permitBytes(this.#cfg.boxId, body)) };
    // Told to stop since it was judged: root's helper is not asked to begin it (nothing is waited for from here until
    // its stop is in place). Asked again after trouble, the helper may have begun it already: that is for its record
    // to say, and nothing is said now.
    if (this.#stopped.has(hash)) {
      if (again) throw new Error("it was stopped, and the sudo helper did not say whether it had begun it");
      return { refused: STOPPED, over: true };
    }
    let child: Deno.ChildProcess;
    // (where the conversation is kept encrypted, the helper is given it as the door read it with its key, or not
    // started: it is never left to read a file of the daemon's for itself, which it would read as a plain one)
    const must = this.#cfg.chatEncrypted?.() === true;
    if (must && !this.#chatKey) throw new JournalLocked("the conversation log is locked");
    const pipeChat = !!this.#chatKey;
    const chatLines = pipeChat ? await readJournal(`${this.#cfg.logs}/chat.log`, { key: this.#chatKey, mustEncrypt: must }) : undefined;
    if (this.#stopped.has(hash)) {
      if (again) throw new Error("it was stopped, and the sudo helper did not say whether it had begun it");
      return { refused: STOPPED, over: true };
    }
    try {
      child = new Deno.Command(helper[0], {
        args: [
          ...helper.slice(1),
          "--request",
          hash,
          "--permit",
          b64(utf8.encode(JSON.stringify(permit))),
          ...(pipeChat ? ["--chat-stdin"] : []),
        ],
        stdin: "piped",
        stdout: "piped",
        stderr: "null",
      }).spawn();
    } catch (e) {
      throw new Error(`the sudo helper could not be started: ${(e as Error).message}`); // (trouble, not a refusal: asked again)
    }
    const input = child.stdin.getWriter();
    const hangUp = () => void input.close().catch(() => {});
    this.#running.set(hash, hangUp);
    if (chatLines) {
      let stoppedDuringPipe = false;
      for (const rec of chatLines) {
        if (this.#stopped.has(hash)) { stoppedDuringPipe = true; break; }
        await input.write(utf8.encode(`${rec}\n`)).catch(() => {});
      }
      if (stoppedDuringPipe || this.#stopped.has(hash)) {
        // Closing stdin before the empty sentinel aborts sudo helper cleanly before execution.
        hangUp();
      } else {
        // Empty sentinel line ends the piped chat stream; stdin remains open for stop-on-EOF.
        await input.write(new Uint8Array([10])).catch(() => {});
        if (this.#stopped.has(hash)) hangUp();
      }
    } else if (this.#stopped.has(hash)) {
      hangUp();
    }
    // Its answers are lines of JSON, the last one around at most 64 KiB of output: read up to a size that always
    // holds them. The helper's own deadline is the script's; the door's bounds the wait for a helper that says
    // nothing more (its input is closed then, and half a minute later it is not waited on any longer).
    const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    const timer = setTimeout(hangUp, (timeout + 30) * 1000), last = setTimeout(() => void reader.cancel().catch(() => {}), (timeout + 60) * 1000);
    let text = "", begun!: (v: { grant?: string } | undefined) => void;
    const began = new Promise<{ grant?: string } | undefined>((r) => begun = r);
    type Line = Result & { started?: true; grant?: string; refused?: string; over?: boolean; failed?: string; already?: Result | "running" };
    const line = (l: string | undefined): Line | undefined => {
      try {
        const v = JSON.parse(l ?? "");
        return v && typeof v === "object" ? v as Line : undefined;
      } catch {
        return undefined;
      }
    };
    const all = (async () => {
      try {
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
          if ((text += r.value).length > 1 << 20) break;
          const first = text.includes("\n") ? line(text.slice(0, text.indexOf("\n"))) : undefined;
          if (first?.started === true) begun({ grant: typeof first.grant === "string" ? first.grant : undefined });
        }
      } catch { /* the helper went away: its answer is whatever came */ }
      begun(undefined);
      clearTimeout(timer);
      clearTimeout(last);
      hangUp();
      // (a helper that does not end is not waited on for ever: its script has its own deadline, and its record)
      await Promise.race([child.status.catch(() => {}), new Promise((r) => setTimeout(r, 10_000))]);
      return line(text.trim().split("\n").pop());
    })();
    const start = await began;
    if (!start) {
      this.#running.delete(hash);
      const out = await all;
      // root's own judgement: it would not, and whether that ends the request
      if (typeof out?.refused === "string") return { refused: `The sudo helper would not run it: ${out.refused}`, over: out.over !== false };
      if (out?.already === "running") {
        return { refused: ROOT_RUNS, over: true };
      }
      // root's own record of a script it ran before the door asked (someone called the helper directly): that is how it ended
      if (out?.already && typeof out.already === "object") return { result: Promise.resolve({ ...out.already, output: undefined, lost: true as const }) };
      if (this.#stopped.has(hash) && !again) return { refused: STOPPED, over: true };
      // Anything else is trouble, and nothing is known from it (the helper could not work, or its answer was lost
      // on the way: it may have begun). It is asked once more: its own record says what became of the script.
      if (!again) return await this.#asRoot(hash, timeout, grant, true);
      throw new Error(`the sudo helper did not answer${typeof out?.failed === "string" ? `: ${out.failed}` : ""}`);
    }
    return {
      grant: start.grant,
      result: all.then((out): Result => {
        if (!out || typeof out.outcome !== "string" || !["ran", "failed", "timeout", "stopped", "interrupted"].includes(out.outcome)) {
          return { outcome: "interrupted", note: "The sudo helper stopped without saying how the script ended.", ms: ms() };
        }
        return {
          outcome: out.outcome,
          exit: Number.isInteger(out.exit) && out.exit! >= 0 && out.exit! <= 255 ? out.exit : undefined,
          output: typeof out.output === "string" ? out.output : undefined,
          ms: ms(),
          bytes: Number.isSafeInteger(out.bytes) && out.bytes! >= 0 ? out.bytes : undefined,
          left: out.left === true ? true : undefined,
          note: typeof out.note === "string" ? out.note : undefined,
        };
      }),
    };
  }

  /**
   * What root's helper has on its own record of a script that asked for root (`--ran`: it runs and judges nothing):
   * how it ended, that it runs now, or nothing; nothing as well where there is no helper to ask. Trouble is thrown,
   * after a second try: nothing is known then, and nothing is said.
   */
  async #rootsRecord(hash: string): Promise<Result | "running" | undefined> {
    const helper = await this.#cfg.helper?.().catch(() => undefined);
    if (!Array.isArray(helper)) return undefined;
    for (let i = 0; i < 2; i++) {
      const out = await new Deno.Command(helper[0], { args: [...helper.slice(1), "--request", hash, "--ran"], stdin: "null", stdout: "piped", stderr: "null", signal: AbortSignal.timeout(30_000) })
        .output().catch(() => undefined);
      let said: { none?: unknown; already?: unknown } | undefined;
      try {
        said = JSON.parse(new TextDecoder().decode(out?.stdout).trim().split("\n").pop() ?? "");
      } catch { /* trouble */ }
      if (said?.none === true) return undefined;
      if (said?.already === "running") return "running";
      if (said?.already && typeof said.already === "object") return said.already as Result;
    }
    throw new Error("the sudo helper did not say what its own record holds of it");
  }

  /**
   * Stops a running command and everything it started. (Stopping is not a privilege: it only ends what you allowed.)
   * Every stop of what has not ended is remembered: one that has not begun does not begin when it is asked for a
   * moment later (the chat's own record of the stop may still be on its way to the disk), nor when the door judged it
   * a moment before and has not started its script yet (it looks again just before).
   */
  stop(hash: string): boolean {
    const stop = this.#running.get(hash);
    stop?.();
    if (!this.#finished.has(hash) && HASH.test(hash)) {
      this.#stopped.add(hash);
      if (this.#stopped.size > 4096) this.#stopped.delete(this.#stopped.values().next().value!);
    }
    return !!stop;
  }

  close(): void {
    this.#chatKey?.fill(0);
    this.#chatKey = undefined;
    this.#chatLog.close();
    this.#journal.close();
  }
}
