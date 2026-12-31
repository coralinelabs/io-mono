// io-inside guest: Io's agent in a workspace's machine. It runs there as root, started with the machine, and does what
// the door asks over the machine's own channel to the computer (vsock: no network is involved). Only the computer is
// listened to: a connection that comes from inside the machine itself is closed unread, whoever made it. It starts a
// program as one of the machine's users, with the environment it is given and nothing else; passes on what the
// program says, and what it is told; ends it; sets the clock; turns the machine off. It decides nothing.
// The other way, it keeps one Unix socket for each of the box's sockets that a user of the machine may call (the
// person's own agent's way to Io's tools; the visits account's way to the shared folders of other boxes), in a
// folder that only that user can enter. A connection made there is not passed on by the machine: the door is told of
// it, and takes it up from the computer's side. So nothing in the machine dials the computer, and what reaches one of
// the box's sockets came through a socket that its one user could open.
// And the door's way to one of Io's services that listens in the machine on a socket of its own (the desktop's): it
// asks for that service by name, and the agent opens the socket it was told at its start, as that service's user.
// It is the kernel's last choice when the machine runs out of memory (its unit says so), and what it starts is not:
// each program is set back to an ordinary score as it starts.
//   deno run --unstable-vsock -A guest.ts --port <vsock port> [--way <name>:<socket path>:<user>]… [--service <name>:<socket path>:<user>]…
// One connection, one request: a JSON line (at most 256 KiB), answered with JSON lines.
//   {op:"ping"}                              -> {ok:true}
//   {op:"clock", ms}                         -> {ok:true}            the machine's clock is set to that time
//   {op:"off"}                               -> {ok:true}            the machine turns itself off
//   {op:"run", user, argv, env?, cwd?, agent?} -> {started:pid}, then {o:<base64>} and {e:<base64>} as the program
//                                               writes (at most 36 KiB of it a line), then {exit:code} or
//                                               {exit:null,signal}. Lines to it meanwhile: {i:<base64>} (its input),
//                                               {eof:true}, {kill:"SIGTERM"|"SIGKILL"|"SIGINT"|"SIGHUP"}. A connection
//                                               that ends ends the program and everything it started (TERM, then KILL).
//                                               With agent:true, only as a user numbered 2000 to 2999.
//   {op:"end", user}                         -> {ended:n}            every program of that user ends (never root's)
//   {op:"ways"}                              -> {way:<name>, id} for each connection a user makes to one of the
//                                               sockets here, for as long as this connection lasts (one at a time:
//                                               a later one takes its place). While none lasts, such a connection
//                                               is closed at once.
//   {op:"attach", id}                        -> this connection and that one are one from here on, byte for byte.
//                                               One that is not taken up within 10 s is closed.
//   {op:"dial", service}                     -> this connection and one to that service's socket, opened as its
//                                               user, are one from here on, byte for byte (one that does not listen,
//                                               or that its user may not open: closed).
const arg = (n: string) => Deno.args.flatMap((a, i) => a === `--${n}` ? [Deno.args[i + 1]] : []);
const PORT = +(arg("port")[0] ?? 0), LINE = 256 << 10, PIECE = 36 << 10, COMPUTER = 2, WAITING = 64, TAKEN_MS = 10_000;
/** How many connections one way announces in a second at most: one user's crowd is not the door's whole work. */
const ANNOUNCED = 64;
/** The numbers of the agents the person's own agent sets up beside itself (2000-2999), and reusable Tier 2 worker pool (3000-3031). */
const AGENTS = { first: 2000, last: 2999 };
const SUBAGENTS = { first: 3000, last: 3031 };
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (b: Uint8Array) => {
  let s = "";
  for (let at = 0; at < b.length; at += 0x8000) s += String.fromCharCode(...b.subarray(at, at + 0x8000));
  return btoa(s);
};
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const shut = (c?: Deno.Conn) => {
  try {
    c?.close();
  } catch { /* closed */ }
};

type User = { name: string; uid: number; gid: number; home: string; shell: string };
/** A user of this machine, by name, as its own list has it. */
async function userOf(name: unknown): Promise<User> {
  if (typeof name !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(name)) throw new Error("no such user");
  for (const line of (await Deno.readTextFile("/etc/passwd")).split("\n")) {
    const f = line.split(":");
    if (f[0] === name && f.length >= 7) return { name, uid: +f[2], gid: +f[3], home: f[5], shell: f[6] };
  }
  throw new Error("no such user");
}

async function groupOf(name: string): Promise<number> {
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(name)) throw new Error("no such group");
  for (const line of (await Deno.readTextFile("/etc/group")).split("\n")) {
    const f = line.split(":");
    if (f[0] === name && f.length >= 3) return +f[2];
  }
  throw new Error("no such group");
}
async function first(conn: Deno.Conn): Promise<{ line: string; rest: Uint8Array } | undefined> {
  let all = new Uint8Array(0);
  const buf = new Uint8Array(65536);
  for (;;) {
    const nl = all.indexOf(10);
    if (nl >= 0) return { line: dec.decode(all.subarray(0, nl)), rest: all.slice(nl + 1) };
    if (all.length > LINE) return undefined;
    const n = await conn.read(buf).catch(() => null);
    if (n === null) return undefined;
    const more = new Uint8Array(all.length + n);
    more.set(all), more.set(buf.subarray(0, n), all.length);
    all = more;
  }
}

/** The whole lines that follow, each at most `LINE` long (a longer one ends the reading). */
async function* lines(conn: Deno.Conn, rest: Uint8Array): AsyncGenerator<string> {
  const buf = new Uint8Array(65536);
  for (;;) {
    let from = 0;
    for (let nl = rest.indexOf(10, from); nl >= 0; nl = rest.indexOf(10, from)) {
      yield dec.decode(rest.subarray(from, nl));
      from = nl + 1;
    }
    rest = rest.slice(from);
    if (rest.length > LINE) return;
    const n = await conn.read(buf).catch(() => null);
    if (n === null) return;
    const all = new Uint8Array(rest.length + n);
    all.set(rest), all.set(buf.subarray(0, n), rest.length);
    rest = all;
  }
}

/** One writer for a connection: lines in the order they were said, each whole. */
function teller(conn: Deno.Conn) {
  let last: Promise<unknown> = Promise.resolve();
  return (o: unknown) => {
    const bytes = enc.encode(JSON.stringify(o) + "\n");
    return last = last.then(async () => {
      for (let at = 0; at < bytes.length;) at += await conn.write(bytes.subarray(at));
    }).catch(() => {});
  };
}

const SIGNALS = ["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"];
/** A signal for a program and everything it started (it leads a group of its own). */
const signal = (pid: number, sig: string) =>
  new Deno.Command("/usr/bin/kill", { args: [`-${sig.slice(3)}`, "--", `-${pid}`], stdout: "null", stderr: "null" }).output().catch(() => {});

/**
 * Whether the door has said that this start of the machine is set up (`up`). Until it has, no program of a user is
 * started here and none of Io's services is opened: what the door has root do at each start (who may call the port
 * for secrets, what a user sees of the others' programs) is not done yet, or, in a machine that started itself
 * again, not done at all. Root's programs are started: they are what sets a start up. An agent that is started again
 * begins here, with no start set up, and is told once more.
 */
let setUp = false;
const NOT_SET_UP = "this start of the machine is not set up: no program of a user is started in it yet";

async function run(conn: Deno.Conn, m: Record<string, unknown>, rest: Uint8Array): Promise<void> {
  const say = teller(conn);
  const user = await userOf(m.user), argv = m.argv, given = m.env ?? {};
  if (!setUp && user.uid !== 0) throw new Error(NOT_SET_UP);
  // (an agent the person's own agent set up is a user of these numbers, or a reusable Tier 2 pool slot)
  const isTier1 = user.uid >= AGENTS.first && user.uid <= AGENTS.last;
  const isTier2 = user.uid >= SUBAGENTS.first && user.uid <= SUBAGENTS.last;
  if (m.agent === true && !(isTier1 || isTier2)) throw new Error("not an agent's user");
  if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== "string")) throw new Error("argv is a list of words");
  if (typeof given !== "object" || given === null || Object.values(given).some((v) => typeof v !== "string")) throw new Error("env is names and their words");
  const cwd = typeof m.cwd === "string" ? m.cwd : user.home;
  const env: Record<string, string> = {
    HOME: user.home, USER: user.name, LOGNAME: user.name, SHELL: user.shell || "/bin/sh", LANG: "C.UTF-8",
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", ...(given as Record<string, string>),
  };
  // An agent's program (Io's runner, SPEC §13) changes into its folder as that agent, once it is that agent, so that
  // the kernel judges whether it may: root's change would take it past a folder closed to it, as /work is. One it may
  // not enter is said so on its error stream, and it ends with 126 before anything of it runs. And it runs on the
  // runtime's cache that root fills (this program's own), which no agent can write: one in its home would be its own to
  // change, and with it the runner.
  const agent = m.agent === true;
  const enter = agent ? ["/bin/sh", "-c", 'cd -- "$1" 2> /dev/null || { printf "io: %s may not enter %s\\n" "$USER" "$1" >&2; exit 126; }; shift; exec "$@"', "sh", cwd] : [];
  if (agent) env.DENO_DIR = Deno.env.get("DENO_DIR") || "/var/cache/io-deno";
  // a session of its own (so that all of it can be ended at once), an ordinary score for the kernel's choice when
  // memory runs out (this agent's is the lowest there is, and is not to be inherited), then that user with that user's
  // groups, and nothing of root's left; what it is given is its environment, and no word of it is on a command line
  const as = user.uid === 0 ? [] : ["/usr/bin/setpriv", `--reuid=${user.uid}`, `--regid=${user.gid}`, "--init-groups", "--"];
  const child = new Deno.Command("/usr/bin/setsid", {
    args: ["/usr/bin/choom", "-n", "0", "--", ...as, ...enter, ...argv as string[]],
    clearEnv: true, env, cwd: agent ? "/" : cwd, stdin: "piped", stdout: "piped", stderr: "piped",
  }).spawn();
  say({ started: child.pid });
  const pass = async (from: ReadableStream<Uint8Array>, key: "o" | "e") => {
    for await (const chunk of from) {
      for (let at = 0; at < chunk.length; at += PIECE) await say({ [key]: b64(chunk.subarray(at, at + PIECE)) });
    }
  };
  const out = Promise.all([pass(child.stdout, "o").catch(() => {}), pass(child.stderr, "e").catch(() => {})]);
  const input = child.stdin.getWriter();
  let over = false;
  // what the door says meanwhile; its going away is the end of the program
  (async () => {
    for await (const line of lines(conn, rest)) {
      let t: Record<string, unknown>;
      try {
        t = JSON.parse(line);
      } catch {
        break;
      }
      if (typeof t.i === "string") await input.write(unb64(t.i)).catch(() => {});
      else if (t.eof) await input.close().catch(() => {});
      else if (typeof t.kill === "string" && SIGNALS.includes(t.kill)) await signal(child.pid, t.kill);
    }
    if (over) return;
    await signal(child.pid, "SIGTERM");
    setTimeout(() => over || void signal(child.pid, "SIGKILL"), 5000);
  })().catch(() => {});
  const status = await child.status;
  over = true;
  await out;
  await say(status.signal ? { exit: null, signal: status.signal } : { exit: status.code });
  // (whatever it left running in its group goes with it: a program is one thing to the door)
  await signal(child.pid, "SIGKILL");
}

/** Only pgrep's "no matches" status certifies that the UID is free to reuse. */
export function processCount(code: number, text: string): number {
  const count = text.trim();
  if (code === 1 && (!count || count === "0")) return 0;
  if (code === 0 && /^[1-9][0-9]*$/.test(count) && Number.isSafeInteger(Number(count))) return Number(count);
  throw new Error(`pgrep could not confirm the process count (exit ${code})`);
}

/** How many programs that user has (root sees every one, whatever `/proc` hides from a user). */
async function programs(uid: number): Promise<number> {
  const counted = await new Deno.Command("/usr/bin/pgrep", { args: ["-c", "-u", String(uid)], clearEnv: true, stdout: "piped", stderr: "null" }).output();
  return processCount(counted.code, dec.decode(counted.stdout));
}

/**
 * Everything in a folder goes, however deep it lies, and no link is followed: by find, in a program of its own, as
 * a worker's entries in the temporary folders go. Not by `Deno.remove` with `recursive`, which goes down on the
 * stack of the program that calls it: a chain of some twenty thousand folders, which a worker makes in a tenth of a
 * second, ends that program. Here that is the guest: its service is started again, and every program it had
 * started, which are all of its service, is ended first.
 */
async function emptied(dir: string): Promise<void> {
  const gone = await new Deno.Command("/usr/bin/find", {
    args: ["-P", dir, "-xdev", "-mindepth", "1", "-depth", "-delete"],
    clearEnv: true, stdout: "null", stderr: "null",
  }).output();
  if (!gone.success) throw new Error("could not clear the worker's folder");
}

/**
 * A stopped worker's private directories and its entries (even nested ones) in shared temporary storage.
 *
 * `slot`: the folder `runs` is in (`/var/lib/io-agents/subNN`), which is the worker's own to write as well, beside
 * what its runner keeps there. Given, the whole of it goes, whatever was put in it and however it was opened to
 * others, and it is made again as `io-agent ensure-pool` makes it (the worker's, read by `group`, 2750): the runner
 * makes `runs` in it anew, the group's to read as its transcripts are.
 */
export async function clearPoolFiles(user: Pick<User, "uid" | "gid">, home: string, runs: string, temps: string[], slot?: { dir: string; group: number }): Promise<void> {
  if (slot && (runs !== `${slot.dir}/runs` || [home, ...temps].some((d) => d === slot.dir || d.startsWith(`${slot.dir}/`) || slot.dir.startsWith(`${d}/`)))) {
    throw new Error("invalid pool directory");
  }
  for (const dir of slot ? [home, slot.dir] : [home, runs]) {
    // The worker may have replaced runs with a link. Remove the entry itself and recreate it
    // under its original parent. Never run chmod or chown on anything the worker left behind.
    const parent = dir.slice(0, dir.lastIndexOf("/"));
    if (!(await Deno.lstat(parent)).isDirectory) throw new Error("invalid pool directory");
    try {
      const info = await Deno.lstat(dir);
      if (info.isDirectory) await emptied(dir);
      await Deno.remove(dir);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
    await Deno.mkdir(dir, { mode: 0o700 });
    await Deno.chown(dir, user.uid, dir === slot?.dir ? slot.group : user.gid);
    await Deno.chmod(dir, dir === slot?.dir ? 0o2750 : 0o700);
  }
  for (const temp of temps) {
    if (!(await Deno.lstat(temp)).isDirectory) throw new Error("invalid temporary directory");
    // find -P walks by lstat without following links. Its depth-first -delete unlinks
    // only matching entries relative to the open directory, even in a busy shared /tmp.
    const clean = await new Deno.Command("/usr/bin/find", {
      args: ["-P", temp, "-xdev", "-ignore_readdir_race", "-mindepth", "1", "-depth", "-uid", String(user.uid), "-delete"],
      clearEnv: true, stdout: "null", stderr: "null",
    }).output();
    if (!clean.success) throw new Error(`could not clear the worker's files in ${temp}`);
  }
}

/**
 * Every program of that user ends, wherever it went (another session, the background): signalled as that user, which
 * may signal all of its own and no other's, until none is left (a program that forks as it is ended is caught by the
 * next round). Never root. Answers how many there were.
 */
async function end(conn: Deno.Conn, m: Record<string, unknown>): Promise<void> {
  const user = await userOf(m.user);
  if (user.uid === 0) throw new Error("not root's programs");
  const had = await programs(user.uid);
  for (let i = 0; i < 50 && await programs(user.uid); i++) {
    await new Deno.Command("/usr/bin/choom", { args: ["-n", "0", "--", "/usr/bin/setpriv", `--reuid=${user.uid}`, `--regid=${user.gid}`, "--clear-groups", "--", "/usr/bin/kill", "-KILL", "--", "-1"], clearEnv: true, stdout: "null", stderr: "null" }).output().catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
  }
  if (await programs(user.uid) > 0) throw new Error(`${user.name} still has processes running`);
  // Reusable Tier 2 pool slots (sub01..sub32) must never carry files, instructions or binaries across parents.
  if (user.uid >= SUBAGENTS.first && user.uid <= SUBAGENTS.last) {
    const slot = `sub${String(user.uid - SUBAGENTS.first + 1).padStart(2, "0")}`;
    if (user.name !== slot || user.home !== `/home/${slot}`) throw new Error("invalid pool user");
    // (the slot's own folder with them: what a worker put beside its runner's records is another parent's to find)
    const dir = `/var/lib/io-agents/${slot}`;
    await clearPoolFiles(user, user.home, `${dir}/runs`, ["/tmp", "/var/tmp", "/dev/shm"], { dir, group: (await userOf("cora")).gid });
  }
  await teller(conn)({ ended: had });
}

/** Io's services that listen here on a socket of their own, by name, and their users: the door names a service, never a path. */
const SERVICES = new Map<string, { path: string; user: User }>();

// The box's sockets a user here may call. Who waits at one, until the door takes the connection up (each way's own:
// one user's crowd takes no place of another's); and where the door listens for them now.
const waiting = new Map<string, Deno.Conn>();
const ways = new Map<string, Set<string>>();
let told: ((o: unknown) => Promise<unknown>) | undefined;

/**
 * A socket here that one user may call. Each connection is the door's to take up, from the computer's side. Its
 * folder is root's, which that user's group may pass through and nobody but root may change: what root makes there,
 * and gives that user, is what that user is given, and no link put in its place.
 */
async function way(name: string, path: string, user: User, groupGid?: number): Promise<void> {
  const dir = path.slice(0, path.lastIndexOf("/"));
  await Deno.remove(dir, { recursive: true }).catch(() => {}); // (one an earlier agent made, whoever's it was)
  await Deno.mkdir(dir, { mode: 0o700 });
  if (groupGid !== undefined) {
    await Deno.chown(dir, 0, groupGid);
    await Deno.chmod(dir, 0o750);
  } else {
    await Deno.chown(dir, 0, user.gid);
    await Deno.chmod(dir, 0o710);
  }
  const l = Deno.listen({ transport: "unix", path });
  if (groupGid !== undefined) {
    await Deno.chown(path, 0, groupGid);
    await Deno.chmod(path, 0o660);
  } else {
    await Deno.chown(path, user.uid, user.gid);
    await Deno.chmod(path, 0o600);
  }
  const mine = new Set<string>();
  ways.set(name, mine);
  let second = 0, said = 0;
  for await (const c of l) {
    const say = told, id = crypto.randomUUID(), now = Math.floor(Date.now() / 1000);
    if (now !== second) (second = now, said = 0);
    // (nobody to take it up, too many of this way's wait already, or this way said too many this second: its caller
    // sees it end, and asks again)
    if (!say || mine.size >= WAITING || ++said > ANNOUNCED) {
      shut(c);
      continue;
    }
    waiting.set(id, c);
    mine.add(id);
    void say({ way: name, id });
    setTimeout(() => (mine.delete(id), waiting.delete(id) && shut(c)), TAKEN_MS);
  }
}

/** One of Io's services here, opened as its own user (who may open no more than that user may), as a connection's other end. */
function dial(service: { path: string; user: User }): Deno.ChildProcess {
  // (with an ordinary score for the kernel's choice when memory runs out, as every program this agent starts)
  return new Deno.Command("/usr/bin/choom", {
    args: ["-n", "0", "--", "/usr/bin/setpriv", `--reuid=${service.user.uid}`, `--regid=${service.user.gid}`, "--clear-groups", "--", "/usr/bin/socat", "-", `UNIX-CONNECT:${service.path}`],
    clearEnv: true, env: { PATH: "/usr/bin:/bin" }, stdin: "piped", stdout: "piped", stderr: "null",
  }).spawn();
}

async function serve(conn: Deno.Conn): Promise<void> {
  const say = teller(conn);
  try {
    const got = await first(conn);
    if (!got) return;
    const m = JSON.parse(got.line);
    if (m?.op === "ping") await say({ ok: true });
    else if (m?.op === "clock" && Number.isFinite(m.ms) && m.ms > 1.6e12 && m.ms < 4e12) {
      const set = await new Deno.Command("/usr/bin/date", { args: ["-u", "-s", `@${(m.ms / 1000).toFixed(3)}`], stdout: "null", stderr: "null" }).output();
      await say(set.success ? { ok: true } : { error: "the clock could not be set" });
    } else if (m?.op === "up") {
      setUp = true;
      await say({ ok: true });
    } else if (m?.op === "off") {
      await say({ ok: true });
      // Flush dirty ext4 delayed-allocation pages before poweroff so an interrupted setup never leaves 0-byte files.
      await new Deno.Command("/usr/bin/sync", { stdout: "null", stderr: "null" }).output().catch(() => {});
      await new Deno.Command("/usr/bin/systemctl", { args: ["poweroff"], stdout: "null", stderr: "null" }).output().catch(() => {});
    } else if (m?.op === "run") await run(conn, m, got.rest);
    else if (m?.op === "end") await end(conn, m);
    else if (m?.op === "ways") {
      told = say;
      for await (const _ of lines(conn, got.rest)) { /* nothing is said this way: its end is what is waited for */ }
      if (told === say) told = undefined;
    } else if (m?.op === "dial" && typeof m.service === "string" && SERVICES.has(m.service)) {
      if (!setUp) throw new Error(NOT_SET_UP);
      const c = dial(SERVICES.get(m.service)!), into = c.stdin.getWriter();
      try {
        if (got.rest.length) await into.write(got.rest);
        into.releaseLock();
        await Promise.all([c.stdout.pipeTo(conn.writable).catch(() => {}), conn.readable.pipeTo(c.stdin).catch(() => {})]);
      } finally {
        try {
          c.kill("SIGKILL");
        } catch { /* it has ended */ }
        await c.status;
      }
    } else if (m?.op === "attach" && typeof m.id === "string") {
      const c = waiting.get(m.id);
      if (!c) return;
      waiting.delete(m.id);
      for (const mine of ways.values()) mine.delete(m.id);
      try {
        if (got.rest.length) await c.write(got.rest);
        await Promise.all([c.readable.pipeTo(conn.writable).catch(() => {}), conn.readable.pipeTo(c.writable).catch(() => {})]);
      } finally {
        shut(c);
      }
    } else await say({ error: "not understood" });
  } catch (e) {
    await say({ error: String((e as Error)?.message ?? e).slice(0, 300) });
  } finally {
    shut(conn);
  }
}

if (import.meta.main) {
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 1023) throw new Error("--port: a vsock port that is root's to take (1 to 1023)");
  // (a way's socket is in a folder of its own, right under /run: the folder is made anew here, as root's)
  for (const w of arg("way")) {
    const [name, path, user, group] = w.split(":");
    if (!/^[a-z]{1,16}$/.test(name) || !/^\/run\/[a-z][a-z-]{0,30}\/[a-z][a-z.-]{0,30}$/.test(path ?? "") || !user) throw new Error("--way <name>:/run/<folder>/<socket>:<user>[:<group>]");
    const gid = group ? await groupOf(group) : undefined;
    way(name, path, await userOf(user), gid).catch((e) => console.error(`io-guest: ${path}: ${e.message}`));
  }
  for (const s of arg("service")) {
    const [name, path, user] = s.split(":");
    if (!/^[a-z]{1,16}$/.test(name) || !path?.startsWith("/run/") || path.includes("..") || !user) throw new Error("--service <name>:<socket under /run>:<user>");
    SERVICES.set(name, { path, user: await userOf(user) });
  }
  // deno-lint-ignore no-explicit-any -- the runtime's vsock is not in its stable types
  const listener = (Deno as any).listen({ transport: "vsock", cid: -1, port: PORT }) as Deno.Listener;
  console.log(`io-guest: listening on vsock port ${PORT}`);
  for await (const conn of listener) {
    // only the computer is listened to: what a program in this machine sends to this port is nobody's request
    // deno-lint-ignore no-explicit-any -- (as above)
    if ((conn.remoteAddr as any)?.cid === COMPUTER) void serve(conn);
    else shut(conn);
  }
}
