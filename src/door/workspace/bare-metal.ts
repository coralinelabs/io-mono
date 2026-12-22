// Bare-metal workspace backend (--dangerously-bare-metal): ONLY enabled when the person explicitly passes
// `--dangerously-bare-metal` (or persisted IO_BARE_METAL=1). Intended solely for dedicated sandbox devices that cannot
// run a VM (e.g. a Raspberry Pi without /dev/kvm or Linux < 6.12, or a WSL/VPS without nested virtualization).
//
// Security honesty: there is NO VM boundary and NO separate Linux UID isolation between agent users here—the device
// itself is the sandbox. Io still enforces the PQ-E2EE channel, signed append-only logs, device-signed host command
// approvals, memory-only encrypted vault, and gateway-side model API key separation.
import type { Sandbox, Started } from "../sandbox.ts";
import type { Workspace, WorkspaceHealth, WorkspaceOptions } from "./index.ts";
import type { SERVICES } from "./seed.ts";

const enc = new TextEncoder();

interface Tracked {
  pid: number;
  kill(sig?: Deno.Signal): void;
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
  #procs = new Map<string, Set<Tracked>>();
  #bridges = new Map<string, { listener: Deno.Listener; path: string }>();

  constructor(o: WorkspaceOptions) {
    if (o.bareMetal !== true) throw new Error("BareMetal requires explicit bareMetal: true (--dangerously-bare-metal)");
    this.#o = o;
    this.#root = `${o.dir}/bare`;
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
    for (const name of [...this.#bridges.keys()]) this.unreach(name);
    for (const user of [...this.#procs.keys()]) await this.end(user);
    this.#health = { state: "stopped", since: Date.now() };
    for (const fn of this.#onDown) fn();
  }

  #homeOf(user: string): string {
    const clean = user.replace(/[^a-z0-9_-]/gi, "_");
    return `${this.#homes}/${clean}`;
  }

  /** Rewrites standard guest paths (`/opt/io/...`, `/work`, `/shared`, `/run/io/...`) to the bare-metal tree. */
  #mapArg(a: string): string {
    if (a === "/opt/io") return this.#opt;
    if (a.startsWith("/opt/io/")) return `${this.#opt}${a.slice("/opt/io".length)}`;
    if (a === "/work") return this.#work;
    if (a.startsWith("/work/")) return `${this.#work}${a.slice("/work".length)}`;
    if (a === "/shared") return this.#shared;
    if (a.startsWith("/shared/")) return `${this.#shared}${a.slice("/shared".length)}`;
    if (a === "/run/io/host.sock" && this.#o.ways?.host) return this.#o.ways.host;
    if (a === "/run/io-visits/shared.sock" && this.#o.ways?.shared) return this.#o.ways.shared;
    if (a === "/run/io-delegate/delegate.sock" && this.#o.ways?.delegate) return this.#o.ways.delegate;
    if (a === "/run/io-desktop/desktop.sock") return `${this.#run}/desktop.sock`;
    if (a === "/run/io-desktop") return this.#run;
    return a;
  }

  #mapEnv(user: string, given: Record<string, string>): Record<string, string> {
    const home = this.#homeOf(user);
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
    return out;
  }

  #sandboxFor(user: string, label: string): Sandbox {
    return {
      kind: label,
      spawn: (argv, opts = {}): Started => {
        const mapped = argv.map((a) => this.#mapArg(a));
        const home = this.#homeOf(user);
        try {
          Deno.mkdirSync(home, { recursive: true, mode: 0o700 });
        } catch { /* exists */ }
        const rawCwd = opts.cwd ? this.#mapArg(opts.cwd) : user === "cora" ? this.#work : home;
        const env = this.#mapEnv(user, opts.env ?? {});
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
        const entry: Tracked = { pid: child.pid, kill: killGroup };
        set.add(entry);
        const status = child.status.then((s) => {
          set?.delete(entry);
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
    return this.#sandboxFor(`agent-${user}`, `${this.kind} agent`);
  }

  async end(user: string): Promise<number> {
    if (user === "root") throw new Error("refusing to end root");
    const sets = [this.#procs.get(user), this.#procs.get(`agent-${user}`)].filter((s): s is Set<Tracked> => !!s && s.size > 0);
    let killed = 0;
    if (sets.length) {
      const list = sets.flatMap((s) => [...s]);
      killed = list.length;
      for (const p of list) p.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 400));
      for (const p of list) p.kill("SIGKILL");
      for (const s of sets) s.clear();
    }
    // Reusable Tier 2 pool slots must never retain files across parents.
    if (/^sub[0-9]{2}$/.test(user)) {
      const home = this.#homeOf(`agent-${user}`);
      try {
        for await (const entry of Deno.readDir(home)) {
          await Deno.remove(`${home}/${entry.name}`, { recursive: true });
        }
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      }
    }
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
    const dest = into === "/work" || into.startsWith("/work/")
      ? this.#mapArg(into)
      : into === "/shared" || into.startsWith("/shared/")
      ? this.#mapArg(into)
      : this.#homeOf(user);
    await Deno.mkdir(dest, { recursive: true, mode: 0o700 });
    const p = new Deno.Command("tar", {
      args: ["-xf", "-", "-C", dest, "--no-same-owner"],
      stdin: "piped",
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const w = p.stdin.getWriter();
    for await (const chunk of tar) await w.write(chunk);
    await w.close();
    const out = await p.output();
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
