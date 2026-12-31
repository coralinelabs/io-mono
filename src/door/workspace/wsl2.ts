// Experimental WSL2 backend for the lab. Native Windows workspace installation is unsupported.
// Provisions a dedicated, isolated WSL2 Linux distro per workspace (`wsl.exe --import io-<name> <dir> <rootfs.tar.gz> --version 2`)
// so Io NEVER touches the user's personal WSL distro and runs inside Hyper-V hardware virtualization!
// Auto-detects nested KVM (`/dev/kvm`) when enabled on Windows 11; otherwise runs Io's static C `io-guest --unix /run/io-guest.sock`
// directly inside the isolated WSL2 distro with UID isolation (`cora` 1000, `desk` 1001, `visits` 1002, siblings 2000..2999),
// `/work` + `/shared` permissions, and `hidepid=invisible`.
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { checkOptName } from "./cloud-hypervisor.ts";
import type { Sandbox, Started } from "../sandbox.ts";
import { FIRST_AGENT, LAST_SUBAGENT, PORTABLE_FIRST as FIRST, SERVICES, USERS } from "./seed.ts";
import type { Workspace, WorkspaceHealth, WorkspaceOptions } from "./index.ts";

const dec = new TextDecoder();

type WslOptions = WorkspaceOptions & {
  /** Expected hexadecimal SHA-256 digest of the rootfs archive, when pinned by the installer. */
  rootfsSha256?: string;
};

function canonicalDirectory(dir: string): string {
  // The workspace may not exist yet. Resolve the deepest existing parent, then append the rest.
  const tail: string[] = [];
  for (let path = resolve(dir);;) {
    try {
      const canonical = join(Deno.realPathSync(path), ...tail);
      return Deno.build.os === "windows" ? canonical.toLowerCase() : canonical;
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound) || path === dirname(path)) throw e;
      tail.unshift(basename(path));
      path = dirname(path);
    }
  }
}

async function verifyRootfs(path: string, pin?: string): Promise<void> {
  const info = await Deno.lstat(path);
  if (!info.isFile || info.isSymlink) throw new Error("WSL2 rootfs must be a regular file, not a symlink");
  if (pin === undefined) return;
  if (!/^[0-9a-f]{64}$/i.test(pin)) throw new Error("invalid WSL2 rootfs SHA-256 pin");
  const hash = createHash("sha256");
  const file = await Deno.open(path, { read: true });
  for await (const bytes of file.readable) hash.update(bytes);
  const now = await Deno.lstat(path);
  if (
    !now.isFile || info.dev !== now.dev || info.ino !== now.ino || info.size !== now.size ||
    info.mtime?.getTime() !== now.mtime?.getTime() || hash.digest("hex") !== pin.toLowerCase()
  ) throw new Error("WSL2 rootfs does not match the pinned SHA-256 digest");
}

/**
 * How wsl.exe is told what to run: `--exec`, which starts the words after it as they are (the first is the program,
 * the rest are its arguments). After a bare `--`, or after nothing, wsl.exe hands everything that follows to the
 * user's shell as one line (`$SHELL -c "<the rest>"`), and that shell reads it again: a `$(…)`, a backquote or a `;`
 * in a path, a task or a kept value would be a command of that user's (root's, where the door has root run it), and
 * the `"$1"` of the scripts below would be that outer shell's, which has none.
 */
const RUN = "--exec";

/** A user's name as `wsl.exe -u` is given it: a plain account name, never a word wsl.exe could read as an option. */
const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
/** An agent's name, which is its user's in the distro (src/exec/tasks.ts, and BareMetal.agent): none of the forms above that Io's own accounts do not have. */
const AGENT_NAME = /^[a-z][a-z0-9-]{0,30}$/;
/** A name in a program's environment: env(1) reads a word without `=` as the program, and one that begins with `-` as an option of its own. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/;

/**
 * What an agent's program is started through, as that agent's own user, before anything of the caller's (its
 * environment, its program) is read: it goes on only where that user's number is one the agents have (FIRST_AGENT to
 * LAST_SUBAGENT, src/door/workspace/seed.ts), as the guest of a machine holds to it (src/inside/guest.ts,
 * tools/io-guest.c). The workspace itself holds to this (Workspace.agent, index.ts): a name the door let through that
 * is some other account of the distro's (`daemon`, `sync`, `www-data`, an image's default user) starts nothing. A
 * number that cannot be read is no agent's.
 */
export const AGENT_WALL = `u=$(/usr/bin/id -u 2>/dev/null || /bin/id -u) || exit 126; ` +
  `if [ "$u" -ge ${FIRST_AGENT} ] && [ "$u" -le ${LAST_SUBAGENT} ]; then exec -- "$@"; fi; ` +
  `echo "io: user $u is not one of the agents' users" >&2; exit 126`;

/** Keep host credentials and WSLENV out of the distribution. */
function wsl(options: Deno.CommandOptions): Deno.Command {
  const root = Deno.build.os === "windows" ? Deno.env.get("SystemRoot") ?? "C:\\Windows" : undefined;
  return new Deno.Command(root ? join(root, "System32", "wsl.exe") : "wsl.exe", {
    ...options, clearEnv: true, env: root ? { SystemRoot: root, WINDIR: root } : {},
  });
}

const WSL_BOOTSTRAP = `set -eu
mkdir -p /opt/io /work /shared /var/lib/io /run/io
mount -o remount,hidepid=invisible /proc 2>/dev/null || true
if ! grep -q '^agents:' /etc/group 2>/dev/null; then
  groupadd -r agents 2>/dev/null || addgroup agents 2>/dev/null || true
fi
DEF_SH="/bin/sh"; [ -x /bin/bash ] && DEF_SH="/bin/bash"
for pair in "cora:${USERS.cora}" "desk:${USERS.desk}" "visits:${USERS.visits}" "guests:${USERS.guests}"; do
  u=\${pair%%:*}; idn=\${pair##*:}
  if ! id "$u" >/dev/null 2>&1; then
    useradd -m -u "$idn" -G agents -s "$DEF_SH" "$u" 2>/dev/null || adduser -D -u "$idn" -s "$DEF_SH" "$u" 2>/dev/null || true
  fi
done
${FIRST}
`;

// Lab-only until it has the wall: WSL's own network, /mnt/c and Windows interop stay on, and values go on a Windows command line.
export class Wsl2Workspace implements Workspace {
  readonly kind = "an isolated Windows WSL2 Linux workspace";
  readonly dir: string;
  readonly distroName: string;
  #o: WslOptions;
  #health: WorkspaceHealth = { state: "stopped", since: Date.now() };
  #up = false;
  #waiting: (() => void)[] = [];
  #hooks: (() => Promise<void>)[] = [];
  #down = new Set<() => void>();
  #guestDaemon?: Deno.ChildProcess;
  #nestedKvm = false;

  constructor(o: WslOptions) {
    this.dir = canonicalDirectory(o.dir);
    this.#o = o;
    const slug = createHash("sha256").update(this.dir).digest("hex").slice(0, 32);
    this.distroName = `io-${slug}`;
  }

  health(): WorkspaceHealth { return { ...this.#health }; }
  #state(state: WorkspaceHealth["state"], said?: string) {
    this.#health = { state, since: Date.now(), ...(said ? { said } : {}) };
  }

  async #wsl(args: string[]): Promise<Deno.CommandOutput> {
    return await wsl({
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
  }

  async #wslExec(user: string, shCmd: string, ...args: string[]): Promise<Deno.CommandOutput> {
    return await this.#wsl(["-d", this.distroName, "-u", user, RUN, "/bin/sh", "-c", shCmd, "sh", ...args]);
  }

  /** Convert a Windows path (`C:\Users\...`) to WSL2 path (`/mnt/c/Users/...`). */
  static toWslPath(winPath: string): string {
    const norm = winPath.replace(/\\/g, "/");
    const m = /^([A-Za-z]):\/(.*)$/.exec(norm);
    return m ? `/mnt/${m[1].toLowerCase()}/${m[2]}` : norm;
  }

  async prepare(): Promise<void> {
    const opt = Object.entries(this.#o.opt);
    for (const [name] of opt) checkOptName(name);
    await Deno.mkdir(`${this.dir}/distro`, { recursive: true });
    const listOut = await this.#wsl(["--list", "--quiet"]);
    if (!listOut.success) throw new Error("could not list WSL2 distributions");
    // wsl.exe outputs UTF-16LE on Windows
    const listText = dec.decode(listOut.stdout).replace(/\0/g, "");
    const alreadyImported = listText.split(/\r?\n/).map((s) => s.trim()).includes(this.distroName);

    if (!alreadyImported) {
      const rootfs = this.#o.image ?? `${this.#o.kit}/rootfs.tar.gz`;
      await verifyRootfs(rootfs, this.#o.rootfsSha256);
      const imp = await this.#wsl(["--import", this.distroName, `${this.dir}/distro`, rootfs, "--version", "2"]);
      if (!imp.success) {
        throw new Error(`wsl --import ${this.distroName} failed: ${dec.decode(imp.stderr).replace(/\0/g, "")}`);
      }
    }

    // Sync `/opt/io` binaries & recipes from host into the isolated WSL2 distro
    const optStage = `${this.dir}/opt-stage`;
    await Deno.remove(optStage, { recursive: true }).catch((e) => { if (!(e instanceof Deno.errors.NotFound)) throw e; });
    await Deno.mkdir(optStage, { mode: 0o700 });
    for (const [name, src] of opt) await Deno.copyFile(src, `${optStage}/${name}`);
    const wslStage = Wsl2Workspace.toWslPath(optStage);
    const syncRes = await this.#wslExec(
      "root",
      'set -e; mkdir -p /opt/io; cp -a -- "$1/." /opt/io/; chmod -R a+rX /opt/io; chmod +x /opt/io/io-guest /opt/io/io-agent 2>/dev/null || true',
      wslStage,
    );
    if (!syncRes.success) throw new Error(`WSL2 /opt/io sync failed: ${dec.decode(syncRes.stderr)}`);

    const bootRes = await this.#wslExec("root", WSL_BOOTSTRAP);
    if (!bootRes.success) throw new Error(`WSL2 bootstrap failed: ${dec.decode(bootRes.stderr)}`);

    // Detect if nested /dev/kvm is exposed inside WSL2 (Windows 11 nested virtualization)
    const kvmRes = await this.#wslExec("root", "test -r /dev/kvm && test -w /dev/kvm && echo KVM");
    this.#nestedKvm = dec.decode(kvmRes.stdout).includes("KVM");
  }

  async start(): Promise<void> {
    await this.prepare();
    this.#state("starting");
    // Keep the isolated WSL2 distro warm and start static `io-guest --unix /run/io-guest.sock` inside it
    this.#guestDaemon = wsl({
      args: [
        "-d", this.distroName, "-u", "root", RUN,
        "/bin/sh", "-c",
        'rm -f /run/io-guest.sock; if [ -x /opt/io/io-guest ]; then exec /opt/io/io-guest --unix /run/io-guest.sock; else exec sleep infinity; fi',
      ],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).spawn();

    await this.clock();
    for (const fn of this.#hooks) await fn();
    this.#up = true;
    this.#state("up", this.#nestedKvm ? "WSL2 (nested KVM ready)" : "WSL2 (Hyper-V isolated Linux kernel)");
    this.#waiting.splice(0).forEach((r) => r());
  }

  ready(): Promise<void> { return this.#up ? Promise.resolve() : new Promise((r) => this.#waiting.push(r)); }
  whenUp(fn: () => Promise<void>): void { this.#hooks.push(fn); }
  whenDown(fn: () => void): void { this.#down.add(fn); }

  async clock(): Promise<void> {
    // WSL2 automatically syncs clock with Hyper-V host; verify guest is responsive
    await this.#wslExec("root", "true");
  }

  as(user: string): Sandbox {
    if (typeof user !== "string" || !USER_NAME.test(user)) throw new Error("invalid workspace user");
    return { kind: this.kind, spawn: (argv, opts = {}) => this.#run(user, argv, opts) };
  }

  /**
   * An agent's programs: started only under an agent's name, and through AGENT_WALL, which the distro runs as that
   * user before anything else and which goes on only for a user whose number the agents have. Never one of Io's own
   * accounts or the distro's, whatever name was let through to here.
   */
  agent(user: string): Sandbox {
    if (typeof user !== "string" || !AGENT_NAME.test(user)) throw new Error(`invalid agent name: ${String(user).slice(0, 64)}`);
    return { kind: this.kind, spawn: (argv, opts = {}) => this.#run(user, argv, opts, true) };
  }

  async end(user: string): Promise<number> {
    if (user === "root" || !/^[a-z][a-z0-9-]{0,30}$/.test(user)) throw new Error("invalid user");
    const out = await this.#wslExec("root", 'pkill -u "$1" 2>/dev/null; echo 0', user);
    return Number(dec.decode(out.stdout).trim()) || 0;
  }

  #run(user: string, argv: string[], opts: { env?: Record<string, string>; cwd?: string }, agent = false): Started {
    // Pass env securely inside WSL2 via env(1) without exposing secrets on Windows cmdline where avoidable
    if (!argv.length) throw new Error("empty command");
    const env = Object.entries(opts.env ?? {});
    for (const [k] of env) if (!ENV_NAME.test(k)) throw new Error("invalid environment name");
    const envPairs = env.map(([k, v]) => `${k}=${v}`);
    if (envPairs.length && argv[0].includes("=")) throw new Error("invalid command name");
    const wslArgs = [
      "-d", this.distroName,
      "-u", user,
      ...(opts.cwd ? ["--cd", opts.cwd] : []),
      RUN,
      // (the wall comes first, as the agent's user: nothing the caller gave is read before it has held)
      ...(agent ? ["/bin/sh", "-c", AGENT_WALL, "sh"] : []),
      ...(envPairs.length ? ["/usr/bin/env", ...envPairs] : []),
      ...argv,
    ];
    const child = wsl({
      args: wslArgs,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    return {
      stdout: child.stdout,
      stderr: child.stderr,
      status: child.status.then((s) => ({ success: s.success, code: s.code, signal: s.signal ?? null })),
      write: async (b) => { await writer.write(b); },
      end: async () => { await writer.close().catch(() => {}); },
      kill: (sig?: Deno.Signal) => { try { child.kill(sig ?? "SIGTERM"); } catch { /* ended */ } },
      output: async () => {
        const readAll = async (s: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(s).arrayBuffer());
        const [o, e, s] = await Promise.all([readAll(child.stdout), readAll(child.stderr), child.status]);
        return { success: s.success, code: s.code, signal: s.signal ?? null, stdout: o, stderr: e };
      },
    };
  }

  async stop(): Promise<void> {
    this.#up = false;
    this.#state("stopped");
    try { this.#guestDaemon?.kill("SIGKILL"); } catch { /* ended */ }
    await this.#wsl(["--terminate", this.distroName]).catch(() => {});
  }

  reach(name: string, _to: number | keyof typeof SERVICES): Promise<string> {
    // WSL2 mirrors localhost ports to Windows automatically
    return Promise.resolve(`${this.#o.reach}/${name}.sock`);
  }

  unreach(_name: string): void {}

  async put(user: string, into: string, tar: AsyncIterable<Uint8Array>): Promise<void> {
    const p = this.as(user).spawn(["/bin/sh", "-c", 'mkdir -p "$1" && exec tar -C "$1" -xf - --no-same-owner --no-overwrite-dir', "sh", into]);
    for await (const chunk of tar) await p.write!(chunk);
    await p.end!();
    const done = await p.output();
    if (!done.success) throw new Error(dec.decode(done.stderr).trim().slice(0, 300));
  }

  async get(user: string, from: string): Promise<Uint8Array> {
    const done = await this.as(user).spawn(["/bin/sh", "-c", 'exec tar -C "$1" -cf - .', "sh", from]).output();
    if (!done.success) throw new Error(dec.decode(done.stderr).trim().slice(0, 300));
    return done.stdout;
  }

  static async check(): Promise<string[]> {
    const out = await wsl({ args: ["--status"], stdin: "null", stdout: "piped", stderr: "piped" }).output();
    if (!out.success) throw new Error("WSL2 is unavailable for the experimental workspace backend.");
    return ["WSL2 is available. The experimental workspace backend requires a separately verified Linux root filesystem archive."];
  }
}
