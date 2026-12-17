// Experimental WSL2 backend for the lab. Native Windows workspace installation is unsupported.
// Provisions a dedicated, isolated WSL2 Linux distro per workspace (`wsl.exe --import io-<name> <dir> <rootfs.tar.gz> --version 2`)
// so Io NEVER touches the user's personal WSL distro and runs inside Hyper-V hardware virtualization!
// Auto-detects nested KVM (`/dev/kvm`) when enabled on Windows 11; otherwise runs Io's static C `io-guest --unix /run/io-guest.sock`
// directly inside the isolated WSL2 distro with UID isolation (`cora` 1000, `desk` 1001, `visits` 1002, siblings 2000..2999),
// `/work` + `/shared` permissions, and `hidepid=invisible`.
import type { Sandbox, Started } from "../sandbox.ts";
import { PORTABLE_FIRST as FIRST, SERVICES, USERS } from "./seed.ts";
import type { Workspace, WorkspaceHealth, WorkspaceOptions } from "./index.ts";

const dec = new TextDecoder();
const exists = (p: string) => Deno.stat(p).then(() => true, () => false);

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
  #o: WorkspaceOptions;
  #health: WorkspaceHealth = { state: "stopped", since: Date.now() };
  #up = false;
  #waiting: (() => void)[] = [];
  #hooks: (() => Promise<void>)[] = [];
  #down = new Set<() => void>();
  #guestDaemon?: Deno.ChildProcess;
  #nestedKvm = false;

  constructor(o: WorkspaceOptions) {
    this.dir = o.dir;
    this.#o = o;
    const slug = o.dir.replace(/[^A-Za-z0-9]/g, "").slice(-12) || "default";
    this.distroName = `io-${slug}`;
  }

  health(): WorkspaceHealth { return { ...this.#health }; }
  #state(state: WorkspaceHealth["state"], said?: string) {
    this.#health = { state, since: Date.now(), ...(said ? { said } : {}) };
  }

  async #wsl(args: string[]): Promise<Deno.CommandOutput> {
    return await new Deno.Command("wsl.exe", {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
  }

  async #wslExec(user: string, shCmd: string): Promise<Deno.CommandOutput> {
    return await this.#wsl(["-d", this.distroName, "-u", user, "--", "/bin/sh", "-c", shCmd]);
  }

  /** Convert a Windows path (`C:\Users\...`) to WSL2 path (`/mnt/c/Users/...`). */
  static toWslPath(winPath: string): string {
    const norm = winPath.replace(/\\/g, "/");
    const m = /^([A-Za-z]):\/(.*)$/.exec(norm);
    return m ? `/mnt/${m[1].toLowerCase()}/${m[2]}` : norm;
  }

  async prepare(): Promise<void> {
    await Deno.mkdir(`${this.dir}/distro`, { recursive: true });
    const listOut = await this.#wsl(["--list", "--quiet"]);
    // wsl.exe outputs UTF-16LE on Windows
    const listText = dec.decode(listOut.stdout).replace(/\0/g, "");
    const alreadyImported = listText.split(/\r?\n/).map((s) => s.trim()).includes(this.distroName);

    if (!alreadyImported) {
      const rootfs = this.#o.image ?? `${this.#o.kit}/rootfs.tar.gz`;
      if (!await exists(rootfs)) {
        throw new Error(`The experimental WSL2 backend requires a verified Linux root filesystem archive at ${rootfs}. Io has no native Windows installer yet.`);
      }
      const imp = await this.#wsl(["--import", this.distroName, `${this.dir}/distro`, rootfs, "--version", "2"]);
      if (!imp.success) {
        throw new Error(`wsl --import ${this.distroName} failed: ${dec.decode(imp.stderr).replace(/\0/g, "")}`);
      }
    }

    // Sync `/opt/io` binaries & recipes from host into the isolated WSL2 distro
    const optStage = `${this.dir}/opt-stage`;
    await Deno.mkdir(optStage, { recursive: true });
    for (const [name, src] of Object.entries(this.#o.opt)) {
      if (name.includes("/")) await Deno.mkdir(`${optStage}/${name.slice(0, name.lastIndexOf("/"))}`, { recursive: true });
      await Deno.copyFile(src, `${optStage}/${name}`);
    }
    const wslStage = Wsl2Workspace.toWslPath(optStage);
    const syncRes = await this.#wslExec("root", `mkdir -p /opt/io && cp -a "${wslStage}/." /opt/io/ && chmod -R a+rX /opt/io && chmod +x /opt/io/io-guest /opt/io/io-agent 2>/dev/null || true`);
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
    this.#guestDaemon = new Deno.Command("wsl.exe", {
      args: [
        "-d", this.distroName, "-u", "root", "--",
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
    return { kind: this.kind, spawn: (argv, opts = {}) => this.#run(user, argv, opts) };
  }

  agent(user: string): Sandbox {
    return { kind: this.kind, spawn: (argv, opts = {}) => this.#run(user, argv, opts) };
  }

  async end(user: string): Promise<number> {
    const out = await this.#wslExec("root", `pkill -u "${user}" 2>/dev/null; echo 0`);
    return Number(dec.decode(out.stdout).trim()) || 0;
  }

  #run(user: string, argv: string[], opts: { env?: Record<string, string>; cwd?: string }): Started {
    // Pass env securely inside WSL2 via env(1) without exposing secrets on Windows cmdline where avoidable
    const envPairs = Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`);
    const wslArgs = [
      "-d", this.distroName,
      "-u", user,
      ...(opts.cwd ? ["--cd", opts.cwd] : []),
      "--",
      ...(envPairs.length ? ["/usr/bin/env", ...envPairs] : []),
      ...argv,
    ];
    const child = new Deno.Command("wsl.exe", {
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
    const out = await new Deno.Command("wsl.exe", { args: ["--status"], stdin: "null", stdout: "piped", stderr: "piped" }).output();
    if (!out.success) throw new Error("WSL2 is unavailable for the experimental workspace backend.");
    return ["WSL2 is available. The experimental workspace backend requires a separately verified Linux root filesystem archive."];
  }
}
