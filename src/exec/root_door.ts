// Minimal root-safe Door verification and execution core.
// Shared between `src/exec/sudo.ts` (which runs as root with zero vault/KEM/handshake/channel
// dependencies and receives zero encryption keys) and `src/exec/door.ts`.
import { Follower, Journal, JournalLocked } from "../box/journal.ts";
import { b64, hash2, hex, random, unb64, utf8 } from "../core/bytes.ts";
import { HASH, type Public, sameKey, verify } from "../core/keys.ts";
import {
  APPROVAL_MINUTES,
  Chat,
  covers,
  type Decision,
  GRANT_MINUTES,
  type Outcome,
  parseEntry,
  type Request,
  Roster,
  verifyRunning,
} from "../core/log.ts";

/** A place in a log: an entry's number and its hash. */
export interface Mark {
  seq: number;
  hash: string;
}

export interface RootPermit {
  request: string;
  decision: string;
  boot: string;
  until: number;
  sig: string;
}

/** What the door signs for root's helper (SPEC §6.7), and the helper checks; exported for the vectors' generator alone. */
export const permitBytes = (box: string, p: Omit<RootPermit, "sig">): Uint8Array =>
  utf8.encode(`${box}\n${p.request}\n${p.decision}\n${p.boot}\n${p.until}`);

export interface Result {
  outcome: Outcome;
  exit?: number;
  output?: string;
  ms?: number;
  bytes?: number; // how much the script printed, when not all of it is kept
  left?: true; // something it started was still running when its shell ended
  lost?: true; // the door was restarted before the output was kept
  note?: string; // the door's own sentence about the run: why it could not be started, or not all of it ended
}

/**
 * The door would not run it, for a reason the person should read (an approval that came too late, a window that had
 * closed): said in the chat as the door's own word. `over`: the request is finished by this (it had an approval of
 * its own, or root would not run it): the door keeps that on record and never runs it. Anything else that goes wrong
 * is an error for whoever asked.
 */
export class Refusal extends Error {
  constructor(message: string, readonly over: boolean) {
    super(message);
  }
}

export const MAX_OUTPUT = 64 << 10;
export const DEFAULT_TIMEOUT = 600;
export const MAX_TIMEOUT = 3600;
/** Scripts at once. One more is not refused for good: whoever asked asks again. */
export const MAX_RUNNING = 16;

const GONE = "no longer contains what the door verified before; refusing everything";
const CLOSED = "The window it was asked under has closed.";
const STOPPED = "The conversation says it was stopped before it began.";
const NOT_FOR_ROOT =
  "Root needs a yes from one of your devices that this computer's sudo helper knows. A device let in since the helper was installed is known to it when the helper is installed again.";
const FRESH = APPROVAL_MINUTES * 60_000;
const STALE =
  "The approval is no longer good: it was too old when this computer came to it, or the computer was restarted since. Ask again.";

const fallbackBootId = `proc-${Deno.build.os}-${hex(random(16))}`;

async function runReadCmd(bin: string, args: string[]): Promise<string> {
  const out = await new Deno.Command(bin, {
    args,
    clearEnv: true,
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output().catch(() => undefined);
  return out?.success ? new TextDecoder().decode(out.stdout).trim() : "";
}

/**
 * A file under /proc, read by `cat`: this runtime keeps /proc closed to a program that lacks any permission at all,
 * and the door (which may run programs, and little else) is one. `what` is only ever a path written in this file.
 */
export async function proc(what: string): Promise<string> {
  const out = await new Deno.Command("/bin/sh", {
    args: ["-c", `exec cat ${what} 2>/dev/null`],
    clearEnv: true,
    env: { PATH: "/usr/bin:/bin" },
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output().catch(() => undefined);
  return out ? new TextDecoder().decode(out.stdout) : "";
}

/**
 * The clocks the door goes by (SPEC §6.2). The time of day (`now`) dates what it writes and signs, and is what a time
 * made elsewhere is measured against (a note's `expires`, a trial's end): anyone who can set the computer's clock, or
 * answer for its time service, can move it, so nothing the door holds for a while ends by it alone. That ends by a
 * clock nobody sets: how long the computer has been up (time asleep included), in this start of it. The door signs
 * that running time into every answer it gives a device, and a yes names the one its device was given last: the yes
 * is at most as old as the computer has been running since.
 */
export const clock = {
  now: (): number => Date.now(),
  /** How long the computer has been up, in milliseconds (whole seconds; the door needs --allow-sys=osUptime). */
  up: (): number => Deno.osUptime() * 1000,
  /**
   * This start of the computer: a name the kernel makes anew each time, which nobody sets.
   * Cross-platform: Linux `/proc/sys/kernel/random/boot_id`, macOS `sysctl -n kern.boottime`,
   * with a deterministic per-process fallback if neither kernel interface is accessible (e.g., Windows / procfs-less container).
   */
  boot: async (): Promise<string> => {
    if (Deno.build.os === "linux") {
      const id = (await proc("/proc/sys/kernel/random/boot_id")).trim();
      if (id) return id;
    } else if (Deno.build.os === "darwin") {
      const bt = await runReadCmd("/usr/sbin/sysctl", ["-n", "kern.boottime"]);
      if (bt) return `darwin:${bt}`;
    }
    return fallbackBootId;
  },
};

/** The first half of the Door boot ID identifies the host boot to the independent helper. */
export async function bootMark(boot: string): Promise<string> {
  return b64((await hash2(utf8.encode(`io/5 boot\0${boot}`))).slice(0, 16));
}

const stamp = (): number => Math.max(0, clock.now());

/** Processes by number: each one's group, and when it started (the kernel's own count since the computer came up). */
export async function processes(which = "[0-9]*"): Promise<Map<number, { group: number; started: string }>> {
  const all = new Map<number, { group: number; started: string }>();
  if (Deno.build.os !== "linux") return all;
  for (const line of (await proc(`/proc/${which}/stat`)).split("\n")) {
    const rest = line.slice(line.lastIndexOf(")") + 2).split(" "); // (after the name, which may hold anything)
    if (rest.length > 19 && rest[0] !== "Z" && rest[0] !== "X") all.set(parseInt(line), { group: +rest[2], started: rest[19] });
  }
  return all;
}

/**
 * Whether anything of a script's process group is alive among `all`: its first process, if that is still the one that
 * was started (a number that was given out again has another start), or else any other of the group (a group's number
 * is not given out again while one of it lives).
 */
export function lives(g: { pid: number; started?: string }, all: Map<number, { group: number; started: string }>): boolean {
  const first = all.get(g.pid);
  return first ? first.started === g.started : [...all.values()].some((p) => p.group === g.pid);
}

/**
 * What a script on the host starts with: the person's home and name, a plain search path, their language. Never the
 * door's own environment, which holds whatever the door was started with (a model's key, say). As root: root's own,
 * and a search path that holds nothing the person's account can write.
 */
function scriptEnv(asRoot: boolean): Record<string, string> {
  const system = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const rootPath = Deno.build.os === "darwin" ? "/usr/sbin:/usr/bin:/sbin:/bin" : system;
  if (asRoot) return { HOME: "/root", USER: "root", LOGNAME: "root", PATH: rootPath, LANG: Deno.env.get("LANG") ?? "C.UTF-8", SHELL: "/bin/sh" };
  const home = Deno.env.get("HOME") ?? "/", user = Deno.env.get("USER") ?? Deno.env.get("LOGNAME") ?? "";
  const env: Record<string, string> = { HOME: home, PATH: `${home}/.local/bin:${system}`, LANG: Deno.env.get("LANG") ?? "C.UTF-8", SHELL: "/bin/sh" };
  if (user) env.USER = env.LOGNAME = user;
  const runtime = Deno.env.get("XDG_RUNTIME_DIR"); // the person's session (systemctl --user and the like)
  if (runtime) env.XDG_RUNTIME_DIR = runtime;
  return env;
}

/**
 * `timeout` by its full path: which program starts a script is never left to a search path someone could add to.
 * It puts the script in a process group of its own and ends that group at the deadline even if the door is gone by
 * then (the door's own timer comes first, and says so in the result).
 */
let timeoutBinUser: string | undefined;
async function findTimeout(asRoot: boolean): Promise<string> {
  // When executing as root (io-sudo), never look inside user-writable prefixes like Homebrew (/opt/homebrew, /usr/local);
  // only OS-owned system paths (/usr/bin/timeout, /bin/timeout) are permitted (matching helperFlags --allow-read).
  if (asRoot) {
    let runningAsRoot = false;
    try {
      runningAsRoot = typeof Deno.uid === "function" && Deno.uid() === 0;
    } catch {
      runningAsRoot = false;
    }
    for (const p of ["/usr/bin/timeout", "/bin/timeout"]) {
      const st = await Deno.stat(p).catch(() => undefined);
      if (st?.isFile && st.mode !== null && (st.mode & 0o022) === 0 && (!runningAsRoot || st.uid === 0)) {
        return p;
      }
    }
    throw new Error("timeout is not installed in a root-owned system path on this computer (it is part of coreutils)");
  }
  if (timeoutBinUser) return timeoutBinUser;
  const candidates = Deno.build.os === "darwin"
    ? ["/usr/bin/timeout", "/bin/timeout", "/opt/homebrew/bin/gtimeout", "/usr/local/bin/gtimeout", "/opt/homebrew/bin/timeout", "/usr/local/bin/timeout"]
    : ["/usr/bin/timeout", "/bin/timeout"];
  for (const p of candidates) {
    if (await Deno.stat(p).then((s) => s.isFile, () => false)) return (timeoutBinUser = p);
  }
  throw new Error("timeout is not installed on this computer (it is part of coreutils)");
}

let draining = 0; // pipes of scripts that are over, still read (and thrown away) for what they left running

export async function execute(
  command: string,
  cwd: string | undefined,
  timeout: number,
  running: (stop: () => void) => void,
  asRoot = false,
  spawned?: (pid: number) => void,
  stopped?: () => boolean,
): Promise<Result> {
  // (how long it took is counted on a clock that only goes forward, whatever is done to the time of day meanwhile)
  const t0 = performance.now(), took = () => Math.round(performance.now() - t0);
  let child: Deno.ChildProcess;
  try {
    const bin = await findTimeout(asRoot);
    // (stopped since it was judged: it does not begin. Nothing is waited for from here until its stop is in place, so
    // a stop comes before this look, or finds it running)
    if (stopped?.()) return { outcome: "stopped", ms: took() };
    child = new Deno.Command(bin, {
      args: ["-s", "KILL", String(timeout + 5), "/bin/sh", "-c", `exec 2>&1\n${command}`], // one stream, in the order it was written
      cwd: cwd || Deno.env.get("HOME") || "/",
      clearEnv: true,
      env: scriptEnv(asRoot),
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).spawn();
  } catch (e) {
    return { outcome: "failed", note: `It could not be started: ${String((e as Error)?.message ?? e)}`, ms: took() };
  }
  spawned?.(child.pid);
  // only the first 64 KiB are kept, however much it prints
  let kept: Uint8Array[] | undefined = [], size = 0;
  const reader = child.stdout.getReader();
  const output = (async () => {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      if (kept && size < MAX_OUTPUT) kept.push(r.value.subarray(0, MAX_OUTPUT - size));
      size += r.value.length;
    }
  })().catch(() => {});
  let ended: "timeout" | "stopped" | undefined, over!: () => void, unstopped = "", exited = false;
  const killed = new Promise<void>((r) => over = r);
  const end = (why: "timeout" | "stopped") => {
    if (exited) return; // its shell has ended by itself: the script is over, and what it left running is not this stop's to end
    ended ??= why;
    try {
      Deno.kill(-child.pid, "SIGKILL"); // the whole group: the shell and everything it started
    } catch (e) {
      // anything but "no such group" means the door cannot do its job, and says so. No such group: it is gone, or
      // (stopped in its first instant) it has not made its own group yet: then the process itself is all there is
      if (!(e instanceof Deno.errors.NotFound)) unstopped = (e as Error).message;
      try {
        child.kill("SIGKILL");
      } catch { /* gone */ }
    }
    over();
  };
  running(() => end("stopped"));
  const timer = setTimeout(() => end("timeout"), timeout * 1000);
  // done when the script's own shell has exited; or at the deadline, or when you stop it
  const status = child.status.then((s) => (ended || (exited = true), s));
  await Promise.race([status, killed]);
  clearTimeout(timer);
  let code: number | undefined, left = false;
  if (ended) {
    // What was killed is gone at once; the output so far is taken and the pipe let go. Output still held by then is
    // held by something the script started that the kill did not reach (one in a session of its own): `left` says so.
    left = !await Promise.race([output.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 500))]);
    reader.cancel().catch(() => {});
    await Promise.race([status, new Promise((r) => setTimeout(r, 5000))]);
  } else {
    code = (await status).code;
    // The script is over. Something it started and left running (a server, say) may keep its output open: that goes
    // on, as the script meant it to. The door takes what was printed so far and reads the rest away (a pipe nobody
    // reads would end the program at its next line); only so many at once.
    const open = !await Promise.race([output.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 300))]);
    if (open && draining < 32) (draining++, output.finally(() => draining--));
    else if (open) reader.cancel().catch(() => {});
    // (something still holds its output, or, when it let go of that too, something of its group still runs)
    left = open || [...(await processes()).values()].some((p) => p.group === child.pid);
  }
  const bytes = new Uint8Array(await new Blob(kept as BlobPart[]).arrayBuffer());
  kept = undefined; // (what comes from here on is thrown away)
  const r: Result = { outcome: ended ?? (code === 0 ? "ran" : "failed"), output: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), ms: took() };
  if (!ended && code !== undefined && code >= 0 && code <= 255) r.exit = code;
  if (size > MAX_OUTPUT) r.bytes = size;
  if (left) r.left = true;
  if (unstopped) r.note = `Not everything it started could be stopped: ${unstopped}`;
  return r;
}

type DoorRecord =
  | { k: "start"; request: string; at: number; head: string; grant?: string }
  | { k: "end"; request: string; at: number; outcome: Outcome; exit?: number; ms?: number; bytes?: number; left?: true; note?: string }
  | { k: "refused"; request: string; why: string }
  | { k: "pin"; box: Mark; chat?: Mark; reset?: number }
  | { k: "group"; request: string; pid: number; boot: string; started?: string };

/** The last place in the box log that a door's own record commits to: whoever installs the helper shows a log that holds it. */
export function lastMark(records: string[]): Mark | undefined {
  let mark: Mark | undefined;
  for (const r of records) {
    const x = JSON.parse(r) as DoorRecord;
    if (x.k === "pin") mark = x.box;
  }
  return mark;
}

/**
 * The devices whose yes counts for root: those confirmed when the helper was installed that are still devices, and
 * every device one of them vouches for since (and theirs). The computer's own key is a file any program running as
 * the person can read, so neither it nor a device it added after the install is among them.
 */
export function rootTrusted(roster: Roster, pinned: Public[]): Set<string> {
  // (the keys the person confirmed, whole: a device counts if it is one of them, not if it merely shares an id)
  const trusted = new Set([...roster.devices.values()].filter((d) => pinned.some((p) => sameKey(p, d.key))).map((d) => d.id));
  for (let more = true; more;) {
    more = false;
    for (const d of roster.devices.values()) if (!trusted.has(d.id) && d.by && trusted.has(d.by)) (trusted.add(d.id), more = true);
  }
  return trusted;
}

export interface RootDoorConfig {
  logs: string;
  own: string;
  boxId: string;
  root: Public;
  home?: string;
  trusted?: Public[];
  pinned?: Mark;
  owner?: number;
  permit?: RootPermit;
  /** Pre-decrypted chat records piped over stdin by Door (`--chat-stdin`); zero encryption keys ever enter root. */
  chatRecords?: string[];
}

/** Minimal root-side verifier and executor used exclusively by `io-sudo`. Holds zero vault/journal keys. */
export class RootDoor {
  #cfg: RootDoorConfig;
  #journal: Journal;
  #started = new Map<string, { at: number; head: string; grant?: string }>();
  #finished = new Map<string, Result>();
  #refused = new Map<string, string>();
  #stopped = new Set<string>();
  #running = new Map<string, () => void>();
  #claimed = new Set<string>();
  #pin?: { box: Mark; chat?: Mark; reset?: number };
  #timed = new Map<string, boolean>();
  #hostBoot = "";
  #decisionEntries = new Map<string, string>();
  #rootOk = new Map<string, boolean>();
  #roster?: Roster;
  #chat?: Chat;
  #chatEpoch?: string;
  #boxLog: Follower;
  #chatLog?: Follower;
  #chatPiped?: string[];
  #chatPipedConsumed = false;
  #queue: Promise<unknown> = Promise.resolve();
  #broken?: Error;
  #closing = false;

  private constructor(cfg: RootDoorConfig, journal: Journal) {
    this.#cfg = cfg;
    this.#journal = journal;
    this.#boxLog = new Follower(`${cfg.logs}/box.log`, { durable: true, owner: cfg.owner });
    if (cfg.chatRecords !== undefined) {
      this.#chatPiped = cfg.chatRecords;
    } else {
      this.#chatLog = new Follower(`${cfg.logs}/chat.log`, { durable: true, owner: cfg.owner });
    }
    for (const r of journal.records) {
      const x = JSON.parse(r) as DoorRecord;
      if (x.k === "start") this.#started.set(x.request, { at: x.at, head: x.head, grant: x.grant });
      else if (x.k === "end") this.#finished.set(x.request, { outcome: x.outcome, exit: x.exit, ms: x.ms, bytes: x.bytes, left: x.left, note: x.note });
      else if (x.k === "refused") this.#refused.set(x.request, x.why);
      else if (x.k === "pin") this.#pin = { box: x.box, chat: x.chat, ...(x.reset !== undefined ? { reset: x.reset } : {}) };
      else if (x.k === "group") { /* not used in helper */ }
      else {
        throw new Error(
          `the door's own record holds something this Io does not know (${String((x as { k?: unknown }).k)}): another Io wrote there, a later one or one from before this one's rules. Nothing is run on a record this door cannot read whole`,
        );
      }
    }
  }

  static async open(cfg: RootDoorConfig): Promise<RootDoor> {
    await Deno.mkdir(`${cfg.own}/outbox`, { recursive: true, mode: 0o700 });
    const journal = await Journal.open(`${cfg.own}/door.log`, { wait: true });
    try {
      const door = new RootDoor(cfg, journal);
      const boot = await clock.boot();
      if (!boot || !Number.isFinite(clock.up())) {
        throw new Error("the door cannot tell this start of the computer from another, or how long it has been up");
      }
      door.#hostBoot = await bootMark(boot);
      return door;
    } catch (e) {
      journal.close();
      throw e;
    }
  }

  #note(r: DoorRecord): Promise<void> {
    return this.#journal.append(JSON.stringify(r));
  }

  #serial<T>(job: () => Promise<T>): Promise<T> {
    const p = this.#queue.then(job);
    this.#queue = p.catch(() => {});
    return p;
  }

  review(): Promise<void> {
    return this.#serial(() => this.#readOn());
  }

  async #readOn(): Promise<void> {
    if (this.#broken) throw this.#broken;
    const roster = this.#roster ??= await Roster.create(this.#cfg.boxId);
    const rows = async (log: Follower) => {
      try {
        return await log.more();
      } catch (e) {
        if (log.broken) this.#broken ??= e as Error;
        throw e;
      }
    };
    const readBox = async () => {
      const pin = this.#pin, held = [pin?.box, this.#cfg.pinned].filter((m): m is Mark => !!m);
      const box = await rows(this.#boxLog);
      await this.#judged(async () => {
        try {
          for (const raw of box) {
            const e = await parseEntry(raw);
            await roster.apply(e);
            if (e.seq === 0 && (roster.root?.id !== this.#cfg.boxId || !sameKey(roster.root.key, this.#cfg.root))) {
              throw new Error("the box log is not rooted in this computer's own key");
            }
            if (held.some((m) => e.seq === m.seq && e.hash !== m.hash)) throw new Error(`the box log ${GONE}`);
            if (e.body.type === "decide") {
              this.#decisionEntries.set(e.body.request, e.hash);
              this.#rootOk.set(e.body.request, rootTrusted(roster, this.#cfg.trusted ?? []).has(roster.decisions.get(e.body.request)!.by));
            }
          }
          if (roster.seq >= 0 && (roster.root?.id !== this.#cfg.boxId || !sameKey(roster.root.key, this.#cfg.root))) {
            throw new Error("the box log is not rooted in this computer's own key");
          }
          if (held.some((m) => roster.seq < m.seq)) throw new Error(`the box log ${GONE}`);
        } finally {
          if (roster.seq > (this.#pin?.box.seq ?? -1) || (this.#pin && (this.#pin.reset ?? 0) !== roster.historyResets)) {
            await this.#pinNow(false);
          }
        }
      });
    };
    await readBox();
    if (!this.#chat || this.#chatEpoch !== roster.chatEpoch) {
      if (this.#chat && this.#chatLog) {
        this.#chatLog.close();
        this.#chatLog = new Follower(`${this.#cfg.logs}/chat.log`, { durable: true, owner: this.#cfg.owner });
      }
      this.#chatEpoch = roster.chatEpoch;
      this.#chat = await Chat.create(this.#cfg.boxId, this.#chatEpoch);
    }
    const chat = this.#chat!;
    const pin = this.#pin;
    const chatPin = (pin?.reset ?? 0) === roster.historyResets ? pin?.chat : undefined;
    let said: string[];
    if (this.#chatPiped !== undefined) {
      said = this.#chatPipedConsumed ? [] : this.#chatPiped;
      this.#chatPipedConsumed = true;
    } else {
      try {
        said = await rows(this.#chatLog!);
      } catch (e) {
        if (e instanceof JournalLocked) {
          await this.#judged(() => this.#times());
          return;
        }
        throw e;
      }
    }
    await this.#judged(async () => {
      if (said.length && roster.seq < 0) throw new Error("the conversation has entries, and the box's own log has none");
      for (const raw of said) {
        const e = await parseEntry(raw);
        await chat.apply(e, roster);
        if (chatPin && e.seq === chatPin.seq && e.hash !== chatPin.hash) throw new Error(`the chat log ${GONE}`);
      }
      if (chatPin && chat.seq < chatPin.seq) throw new Error(`the chat log ${GONE}`);
    });
    if (said.length) {
      await readBox();
      if (this.#chatEpoch !== roster.chatEpoch) {
        if (this.#chatLog) {
          this.#chatLog.close();
          this.#chatLog = new Follower(`${this.#cfg.logs}/chat.log`, { durable: true, owner: this.#cfg.owner });
        }
        this.#chatEpoch = roster.chatEpoch;
        this.#chat = await Chat.create(this.#cfg.boxId, this.#chatEpoch);
      }
    }
    await this.#judged(() => this.#times());
  }

  async #times(): Promise<void> {
    const roster = this.#roster!, chat = this.#chat!;
    for (const d of roster.decisions.values()) {
      if (!d.run || this.#timed.has(d.request)) continue;
      if (d.grant?.level !== "sudo" && !chat.requests.get(d.request)?.sudo) continue;
      this.#timed.set(d.request, await verifyRunning(roster.root!.key, this.#cfg.boxId, d.time));
    }
  }

  #good(d: Decision, part: "left" | "open"): boolean {
    if (this.#timed.get(d.request) !== true) return false;
    if (b64(unb64(d.time.boot, 32).subarray(0, 16)) !== this.#hostBoot) return false;
    const age = clock.up() - d.time.up;
    const lasts = part === "left" ? FRESH : d.grant ? Math.min(d.grant.until - d.at, GRANT_MINUTES[d.grant.level] * 60_000) : 0;
    return age >= 0 && age <= lasts;
  }

  async #judged(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (e) {
      this.#broken ??= e as Error;
      throw e;
    }
  }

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

  #check(hash: string): { req: Request; grant?: string } {
    const roster = this.#roster!, chat = this.#chat!;
    const req = chat.requests.get(hash);
    if (!req) throw new Error("no such request");
    if (req.result || req.started || req.over || this.#started.has(hash) || this.#refused.has(hash)) throw new Error("already run, or over");
    if (!req.sudo) throw new Error("not a script that asked for root");
    const trusted = rootTrusted(roster, this.#cfg.trusted ?? []);
    const forRoot = (d: Decision) => trusted.has(d.by) && this.#rootOk.get(d.request) === true;
    const unlessStopped = <T>(may: T): T => {
      if (req.stopped || this.#stopped.has(hash)) throw new Refusal(STOPPED, true);
      return may;
    };
    const d = roster.decisions.get(hash);
    if (d) {
      if (!d.run) throw new Error("refused");
      if (!roster.devices.has(d.by)) throw new Refusal("It was approved by a device that has since been removed.", true);
      if (!forRoot(d)) throw new Refusal(NOT_FOR_ROOT, true);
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

  #reserve(hash: string): Promise<{ req: Request; at: number; head: string; grant?: string }> {
    return this.#serial(async () => {
      if (this.#closing) throw new Error("the door is being stopped");
      await this.#readOn();
      const { req, grant } = this.#check(hash);
      const permit = this.#cfg.permit;
      if (
        !permit || permit.request !== hash || permit.decision !== this.#decisionEntries.get(grant ?? hash) ||
        permit.boot !== this.#hostBoot || !Number.isSafeInteger(permit.until) || permit.until < clock.up() ||
        !await verify(this.#cfg.root, "helper permit", permitBytes(this.#cfg.boxId, permit), permit.sig)
      ) {
        throw new Refusal("no matching Door authorization", false);
      }
      await this.#pinNow(true);
      if (this.#stopped.has(hash)) throw new Refusal(STOPPED, true);
      const start = { at: stamp(), head: this.#roster!.head, grant };
      await this.#note({ k: "start", request: hash, ...start });
      this.#started.set(hash, start);
      return { req, ...start };
    });
  }

  async execute(hash: string, started?: (grant?: string) => Promise<void> | void): Promise<Result> {
    if (this.#started.has(hash) || this.#claimed.has(hash)) throw new Error("already run");
    this.#claimed.add(hash);
    const lock = await Deno.open(`${this.#cfg.own}/running.${hash}`, { write: true, create: true, mode: 0o600 });
    try {
      await lock.lock(true);
      const { req, grant } = await this.#reserve(hash);
      await started?.(grant);
      const timeout = Math.min(req.timeout ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);
      const path = `${this.#cfg.own}/door.log`;
      this.#journal.close();
      const result = await execute(
        req.command,
        req.cwd ?? this.#cfg.home,
        timeout,
        (stop) => this.#running.set(hash, stop),
        true,
        undefined,
        () => this.#stopped.has(hash),
      );
      this.#running.delete(hash);
      this.#journal = await Journal.open(path, { wait: true });
      await this.#note({
        k: "end",
        request: hash,
        at: stamp(),
        outcome: result.outcome,
        exit: result.exit,
        ms: result.ms,
        bytes: result.bytes,
        left: result.left,
        note: result.note,
      });
      this.#finished.set(hash, { ...result, output: undefined });
      return result;
    } finally {
      this.#claimed.delete(hash);
      lock.close();
      await Deno.remove(`${this.#cfg.own}/running.${hash}`).catch(() => {});
    }
  }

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

  stop(hash: string): boolean {
    const stop = this.#running.get(hash);
    stop?.();
    if (!this.#finished.has(hash) && HASH.test(hash)) {
      this.#stopped.add(hash);
      if (this.#stopped.size > 4096) this.#stopped.delete(this.#stopped.values().next().value!);
    }
    return !!stop;
  }

  async shutdown(): Promise<void> {
    this.#closing = true;
    for (let i = 0; i < 100; i++) {
      for (const stop of this.#running.values()) stop();
      if (!this.#claimed.size) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  close(): void {
    this.#boxLog.close();
    this.#chatLog?.close();
    this.#journal.close();
  }
}
