// Bare-metal workspace backend (--dangerously-bare-metal): ONLY enabled when the person explicitly passes
// `--dangerously-bare-metal` (or persisted IO_BARE_METAL=1). Intended solely for dedicated sandbox devices that cannot
// run a VM (e.g. a Raspberry Pi without /dev/kvm or Linux < 6.12, or a WSL/VPS without nested virtualization).
//
// Security honesty: there is NO VM boundary and NO separate Linux UID isolation between agent users here—the device
// itself is the sandbox. Io still enforces the PQ-E2EE channel, signed append-only logs, device-signed host command
// approvals, memory-only encrypted vault, and gateway-side model API key separation.
import { resolve } from "node:path";
import { kill } from "node:process";
import type { Sandbox, Started } from "../sandbox.ts";
import type { Workspace, WorkspaceHealth, WorkspaceOptions } from "./index.ts";
import type { SERVICES } from "./seed.ts";

const enc = new TextEncoder();
const poolUser = /^sub(?:0[1-9]|[12][0-9]|3[0-2])$/;
const hostEnv = { PATH: "/usr/bin:/bin", LANG: "C" };

interface Tracked {
  pid: number;
  exited: boolean;
  kill(sig?: Deno.Signal): void;
}

// Signal zero checks the process group even after its leader has been reaped.
function groupGone(pid: number): boolean {
  try {
    kill(-pid, 0);
    return false;
  } catch (e) {
    return (e as { code?: string }).code === "ESRCH";
  }
}

async function survivors(groups: Tracked[]): Promise<Tracked[]> {
  const orphans = groups.filter((p) => p.exited && !groupGone(p.pid));
  const leaders = groups.filter((p) => !p.exited);
  if (!orphans.length) return leaders;
  // A zombie cannot write files and may wait forever for its new parent to reap it.
  const ps = await new Deno.Command("/bin/ps", {
    args: ["-axo", "pid=,pgid=,stat="], clearEnv: true, env: hostEnv, stdin: "null",
  }).output();
  const rows = new TextDecoder().decode(ps.stdout).trim();
  if (!ps.success || !rows) throw new Error("cannot verify process group exit");
  const running = new Set<number>(), reused = new Set<number>();
  for (const row of rows.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(row);
    if (!m) throw new Error("cannot read process group status");
    if (!m[3].startsWith("Z")) running.add(Number(m[2]));
    // The original leader has already been reaped. A new process with its PID is unrelated.
    if (m[1] === m[2]) reused.add(Number(m[1]));
  }
  return [...leaders, ...orphans.filter((p) => running.has(p.pid) && !reused.has(p.pid))];
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({ start: (c) => c.close() });
}

async function copyPipe(src: Deno.Conn, dst: Deno.Conn): Promise<void> {
  const buf = new Uint8Array(32768);
  try {
    for (;;) {
      const n = await src.read(buf);
      if (n === null) break;
      for (let at = 0; at < n;) at += await dst.write(buf.subarray(at, n));
    }
  } catch { /* closed */ } finally {
    try {
      dst.close();
    } catch { /* closed */ }
    try {
      src.close();
    } catch { /* closed */ }
  }
}

export class BareMetal implements Workspace {
  readonly kind = "bare-metal (no VM isolation)";
  #o: WorkspaceOptions;
  #root: string;
  #work: string;
  #shared: string;
  #opt: string;
  #homes: string;
  #run: string;
  #health: WorkspaceHealth = { state: "stopped", since: Date.now() };
  #onUp: (() => Promise<void>)[] = [];
  #onDown: (() => void)[] = [];
  #ready?: Promise<void>;
  #stopped = false;
  #draining = new Map<string, Promise<number>>();
  #procs = new Map<string, Set<Tracked>>();
  #bridges = new Map<string, { listener: Deno.Listener; path: string }>();

  constructor(o: WorkspaceOptions) {
    if (o.bareMetal !== true) throw new Error("BareMetal requires explicit bareMetal: true (--dangerously-bare-metal)");
    this.#o = o;
    this.#root = resolve(o.dir, "bare");
    this.#work = `${this.#root}/work`;
    this.#shared = `${this.#root}/shared`;
    this.#opt = `${this.#root}/opt`;
    this.#homes = `${this.#root}/home`;
    this.#run = `${this.#root}/run`;
  }

  get workDir(): string {
    return this.#work;
  }
  get sharedDir(): string {
    return this.#shared;
  }
  get optDir(): string {
    return this.#opt;
  }

  async prepare(): Promise<void> {
    for (const d of [this.#root, this.#work, `${this.#work}/uploads`, this.#shared, this.#opt, this.#homes, `${this.#homes}/cora`, `${this.#homes}/visits`, `${this.#homes}/desk`, `${this.#homes}/guests`, this.#run, this.#o.reach]) {
      if (d !== this.#o.reach) this.#under(d);
      await Deno.mkdir(d, { recursive: true, mode: 0o700 });
    }
    // Mirror Io's read-only helper programs into <bare>/opt with 0500/0400 modes.
    for (const [name, src] of Object.entries(this.#o.opt)) {
      if (name.includes("/") || name === "." || name === "..") continue;
      const dst = `${this.#opt}/${name}`;
      await Deno.remove(dst).catch(() => {});
      if (name === "deno") {
        // Avoid Deno.symlink (requires unscoped --allow-write) and avoid copying the full runtime binary.
        const escaped = src.replaceAll("'", "'\\''");
        await Deno.writeTextFile(dst, `#!/bin/sh\nexec '${escaped}' "$@"\n`, { mode: 0o500 });
        await Deno.chmod(dst, 0o500);
      } else {
        await Deno.copyFile(src, dst);
        const exec = name.endsWith(".sh") || name === "io-agent" || name === "io-subagent";
        await Deno.chmod(dst, exec ? 0o500 : 0o400);
      }
    }
  }

  start(): Promise<void> {
    this.#stopped = false;
    this.#health = { state: "starting", since: Date.now() };
    this.#ready = (async () => {
      for (const fn of this.#onUp) await fn();
      this.#health = { state: "up", since: Date.now() };
      this.#o.said?.(`WARNING: running --dangerously-bare-metal in ${this.#root} (no VM isolation; intended only for dedicated sandbox devices)`);
    })();
    return this.#ready;
  }

  ready(): Promise<void> {
    return this.#ready ?? Promise.resolve();
  }

  whenUp(fn: () => Promise<void>): void {
    this.#onUp.push(fn);
  }

  whenDown(fn: () => void): void {
    this.#onDown.push(fn);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    for (const name of [...this.#bridges.keys()]) this.unreach(name);
    const users = new Set([...this.#procs.keys(), ...this.#draining.keys()]);
    const results = await Promise.allSettled([...users].map((user) => this.#drain(user)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    this.#health = { state: "stopped", since: Date.now() };
    for (const fn of this.#onDown) fn();
  }

  #homeOf(user: string): string {
    if (!/^[a-z0-9_-]+$/i.test(user)) throw new Error("invalid workspace user");
    return `${this.#homes}/${user}`;
  }

  /** Normalize within one mount and reject links, including dangling links and links in existing parents. */
  #under(base: string, suffix = ""): string {
    const target = resolve(base, "." + suffix);
    if (target !== base && !target.startsWith(base + "/")) throw new Error("path outside bare workspace");
    let path = this.#root;
    for (const name of target.slice(this.#root.length).split("/")) {
      if (name) path += "/" + name;
      try {
        if (Deno.lstatSync(path).isSymlink) throw new Error("symlink in bare workspace path");
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) break;
        throw e;
      }
    }
    return target;
  }

  /** Unmapped arguments are ordinary command words. Working directories and extraction targets must map. */
  #mapArg(a: string, user: string, home: string, kind: "arg" | "cwd" | "put" = "arg"): string {
    const mounts = [["/work", this.#work], ["/shared", this.#shared], [`/home/${user}`, home]];
    if (kind !== "put") mounts.push(["/opt/io", this.#opt], ["/run/io-desktop", this.#run]);
    for (const [mount, base] of mounts) {
      if (a === mount || a.startsWith(mount + "/")) return this.#under(base, a.slice(mount.length));
    }
    if (kind !== "arg") throw new Error("path outside bare workspace");
    if (a === "/run/io/host.sock" && this.#o.ways?.host) return this.#o.ways.host;
    if (a === "/run/io-visits/shared.sock" && this.#o.ways?.shared) return this.#o.ways.shared;
    if (a === "/run/io-delegate/delegate.sock" && this.#o.ways?.delegate) return this.#o.ways.delegate;
    return a;
  }

  #mapEnv(user: string, home: string, given: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {
      HOME: home,
      USER: Deno.env.get("USER") ?? user,
      LOGNAME: Deno.env.get("LOGNAME") ?? user,
      SHELL: "/bin/sh",
      LANG: "C.UTF-8",
      PATH: `${home}/.local/bin:${home}/node/bin:${home}/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
      IO_BARE_METAL: "1",
      IO_WORK: this.#work,
      IO_SHARED: this.#shared,
      IO_OPT: this.#opt,
    };
    for (const [k, v] of Object.entries(given)) {
      if (k === "IO_BOX" && this.#o.ways?.host) out[k] = this.#o.ways.host;
      else if (k === "IO_ABROAD" && this.#o.ways?.shared) out[k] = this.#o.ways.shared;
      else if (k === "IO_DELEGATE_SOCK" && this.#o.ways?.delegate) out[k] = this.#o.ways.delegate;
      else out[k] = v;
    }
    if (poolUser.test(user)) {
      // Bare workers share the host UID. Keep temporary files alongside .io-runs in the slot's private home.
      const tmp = this.#under(home, "/.tmp");
      Deno.mkdirSync(tmp, { recursive: true, mode: 0o700 });
      Object.assign(out, { HOME: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp });
    }
    return out;
  }

  #sandboxFor(user: string, label: string, agent = false): Sandbox {
    return {
      kind: label,
      spawn: (argv, opts = {}): Started => {
        if (this.#stopped || this.#draining.has(user)) throw new Error("workspace user is stopping");
        const home = this.#under(this.#homeOf(agent ? `agent-${user}` : user));
        const mapped = argv.map((a) => this.#mapArg(a, user, home));
        Deno.mkdirSync(home, { recursive: true, mode: 0o700 });
        const rawCwd = opts.cwd ? this.#mapArg(opts.cwd, user, home, "cwd") : user === "cora" ? this.#under(this.#work) : home;
        const env = this.#mapEnv(user, home, opts.env ?? {});
        if (agent) env.USER = env.LOGNAME = user;
        // (detached: the program leads a session and process group of its own, on Linux and on a Mac alike, so that
        // ending it ends everything it started)
        const child = new Deno.Command(mapped[0], {
          args: mapped.slice(1),
          cwd: rawCwd,
          clearEnv: true,
          env,
          detached: true,
          stdin: opts.stdin ?? "null",
          stdout: opts.stdout ?? "piped",
          stderr: "piped",
        }).spawn();
        let set = this.#procs.get(user);
        if (!set) this.#procs.set(user, set = new Set());
        const killGroup = (sig: Deno.Signal = "SIGTERM") => {
          try {
            Deno.kill(-child.pid, sig);
          } catch {
            try {
              child.kill(sig);
            } catch { /* ended */ }
          }
        };
        const entry: Tracked = { pid: child.pid, exited: false, kill: killGroup };
        set.add(entry);
        const status = child.status.then((s) => {
          entry.exited = true;
          if (groupGone(entry.pid)) set?.delete(entry);
          return { success: s.success, code: s.code, signal: s.signal };
        });
        const stdin = opts.stdin === "piped" ? child.stdin.getWriter() : undefined;
        return {
          status,
          stdout: opts.stdout === "null" ? emptyStream() : child.stdout,
          stderr: child.stderr,
          kill: killGroup,
          write: stdin ? (bytes) => stdin.write(bytes) : undefined,
          end: stdin ? () => stdin.close().catch(() => {}) : undefined,
          output: async () => {
            const readAll = async (r: ReadableStream<Uint8Array>) => {
              const parts: Uint8Array[] = [];
              let len = 0;
              for await (const p of r) (parts.push(p), len += p.length);
              const joined = new Uint8Array(len);
              let at = 0;
              for (const p of parts) (joined.set(p, at), at += p.length);
              return joined;
            };
            const [st, stdout, stderr] = await Promise.all([
              status,
              opts.stdout === "null" ? Promise.resolve(new Uint8Array()) : readAll(child.stdout),
              readAll(child.stderr),
            ]);
            return { ...st, stdout, stderr };
          },
        };
      },
    };
  }

  as(user: string): Sandbox {
    return this.#sandboxFor(user, this.kind);
  }

  agent(user: string): Sandbox {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(user)) throw new Error(`invalid agent name: ${user}`);
    return this.#sandboxFor(user, `${this.kind} agent`, true);
  }

  async end(user: string): Promise<number> {
    if (user === "root") throw new Error("refusing to end root");
    return await this.#drain(user);
  }

  #drain(user: string): Promise<number> {
    const pending = this.#draining.get(user);
    if (pending) return pending;
    const draining = this.#finish(user).finally(() => this.#draining.delete(user));
    this.#draining.set(user, draining);
    return draining;
  }

  async #finish(user: string): Promise<number> {
    let alive = await survivors([...(this.#procs.get(user) ?? [])]);
    const killed = alive.length;
    for (const p of alive) p.kill("SIGTERM");
    const start = performance.now();
    while (alive.length) {
      await new Promise((done) => setTimeout(done, 25));
      alive = await survivors(alive);
      if (performance.now() - start > 400) for (const p of alive) p.kill("SIGKILL");
      if (alive.length && performance.now() - start > 5000) throw new Error(`could not stop ${user}'s process groups`);
    }
    // Clean only after confirmed termination. Removing the leaf removes a symlink itself, never its target.
    if (poolUser.test(user)) {
      this.#under(this.#homes);
      for (const name of [user, `agent-${user}`]) {
        const home = this.#homeOf(name);
        try {
          await Deno.remove(home, { recursive: true });
        } catch (e) {
          if (e instanceof Deno.errors.NotFound) continue;
          throw e;
        }
        await Deno.mkdir(home, { mode: 0o700 });
      }
    }
    this.#procs.delete(user);
    return killed;
  }

  async reach(name: string, to: number | keyof typeof SERVICES): Promise<string> {
    if (!/^[a-z0-9_-]{1,32}$/i.test(name)) throw new Error("invalid service name");
    this.unreach(name);
    const path = `${this.#o.reach}/${name}.sock`;
    await Deno.remove(path).catch(() => {});
    const listener = Deno.listen({ transport: "unix", path });
    await Deno.chmod(path, 0o600);
    this.#bridges.set(name, { listener, path });
    void (async () => {
      for await (const client of listener) {
        void (async () => {
          try {
            const upstream = typeof to === "number"
              ? await Deno.connect({ hostname: "127.0.0.1", port: to })
              : await Deno.connect({ transport: "unix", path: `${this.#run}/${to}.sock` });
            await Promise.all([copyPipe(client, upstream), copyPipe(upstream, client)]);
          } catch {
            try {
              client.close();
            } catch { /* closed */ }
          }
        })();
      }
    })().catch(() => {});
    return path;
  }

  unreach(name: string): void {
    const b = this.#bridges.get(name);
    if (!b) return;
    this.#bridges.delete(name);
    try {
      b.listener.close();
    } catch { /* closed */ }
    try {
      Deno.removeSync(b.path);
    } catch { /* gone */ }
  }

  async put(user: string, into: string, tar: AsyncIterable<Uint8Array>): Promise<void> {
    const home = this.#homeOf(user);
    const dest = this.#mapArg(into, user, home, "put");
    await Deno.mkdir(dest, { recursive: true, mode: 0o700 });
    this.#under(dest);
    const p = new Deno.Command("/usr/bin/tar", {
      args: ["--no-overwrite-dir", "--no-same-permissions", "--no-same-owner", "-C", dest, "-xf", "-"],
      clearEnv: true, env: hostEnv,
      stdin: "piped",
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const w = p.stdin.getWriter(), output = p.output();
    try {
      for await (const chunk of tar) await w.write(chunk);
      await w.close();
    } catch (e) {
      try { p.kill("SIGKILL"); } catch { /* exited */ }
      await w.abort().catch(() => {});
      await output;
      throw e;
    }
    const out = await output;
    if (!out.success) throw new Error(`tar extract failed: ${new TextDecoder().decode(out.stderr).slice(0, 200)}`);
  }

  clock(): Promise<void> {
    // Host clock is already the workspace clock on bare metal.
    return Promise.resolve();
  }

  health(): WorkspaceHealth {
    return { ...this.#health };
  }

  static check(): Promise<string[]> {
    const os = `${Deno.build.os}/${Deno.build.arch}`;
    return Promise.resolve([
      `bare-metal mode (${os}): no VM wall (explicit --dangerously-bare-metal; use only on dedicated sandbox devices)`,
    ]);
  }
}

export const BARE_MARKER = enc.encode("bare-metal\n");
