// macOS Virtualization.framework Workspace backend for Io (Apple Silicon & Intel Macs).
// Uses our self-signed native Swift helper `tools/io-vz` + standard APFS clonefile (`cp -c`) for instant CoW raw disks
// + native VZVirtioSocketDevice bridged to `${dir}/run/vsock.sock` speaking the EXACT same protocol as Cloud Hypervisor,
// talking to Io's zero-dep static C `io-guest` (`io-guest-aarch64` on arm64, `io-guest` on x86_64).
import { checkOptName, checkServiceName } from "./cloud-hypervisor.ts";
import type { Sandbox, Started } from "../sandbox.ts";
import { GUEST_PORT, PORTABLE_FIRST as FIRST, PORTABLE_NO_LOGINS as NO_LOGINS, seed, SERVICES, WAYS } from "./seed.ts";
import type { Workspace, WorkspaceHealth, WorkspaceOptions, WorkspaceSnapshot } from "./index.ts";

const enc = new TextEncoder(), dec = new TextDecoder();
const MIB = 1 << 20, GIB = 1 << 30;
const hostEnv = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
const MAC = "02:10:00:00:00:01";

const LAUNCH = `#!/bin/sh
ARGS="--port ${GUEST_PORT} ${
  Object.entries(WAYS).map(([name, w]) => `--way ${name}:${w.path}:${w.user}${"group" in w && w.group ? `:${w.group}` : ""}`).join(" ")
} ${Object.entries(SERVICES).map(([name, s]) => `--service ${name}:${s.path}:${s.user}`).join(" ")}"
if [ -x /opt/io/io-guest ]; then
  exec /opt/io/io-guest $ARGS
fi
exec /opt/io/deno run --quiet --unstable-vsock --allow-net --allow-run --allow-read --allow-write --allow-env --allow-sys /opt/io/guest.ts $ARGS
`;

const EACH_START_VZ = `set -eu
mount -o remount,hidepid=invisible /proc 2>/dev/null || true
if [ -f /sys/fs/selinux/enforce ]; then setenforce 0 2>/dev/null || true; fi
${NO_LOGINS}
mkdir -p /tmp/.X11-unix && chmod 1770 /tmp/.X11-unix 2>/dev/null || true
mountpoint -q /shared 2>/dev/null || mount /shared 2>/dev/null || true
if [ -e /opt/io/io-agent ]; then mkdir -p /usr/local/bin && ln -sfn /opt/io/io-agent /usr/local/bin/io-agent; fi
`;

const exists = (p: string) => Deno.stat(p).then(() => true, () => false);
const b64 = (b: Uint8Array) => {
  let s = "";
  for (let at = 0; at < b.length; at += 0x8000) s += String.fromCharCode(...b.subarray(at, at + 0x8000));
  return btoa(s);
};
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function* linesOf(conn: Deno.Conn, most: number): AsyncGenerator<string> {
  let rest = new Uint8Array(0);
  const buf = new Uint8Array(65536);
  for (;;) {
    const n = await conn.read(buf).catch(() => null);
    if (n === null) return;
    const all = new Uint8Array(rest.length + n);
    all.set(rest);
    all.set(buf.subarray(0, n), rest.length);
    let from = 0;
    for (let nl = all.indexOf(10, from); nl >= 0; nl = all.indexOf(10, from)) {
      if (nl - from <= most) yield dec.decode(all.subarray(from, nl));
      from = nl + 1;
    }
    rest = all.subarray(from);
    if (rest.length > most) rest = new Uint8Array(0);
  }
}

async function runQuiet(cmd: string, args: string[]): Promise<void> {
  const out = await new Deno.Command(cmd, { args, clearEnv: true, env: hostEnv, stdin: "null", stdout: "null", stderr: "piped" }).output();
  if (!out.success) throw new Error(`${cmd} failed: ${dec.decode(out.stderr).trim().slice(0, 300)}`);
}

/** macOS APFS CoW copy (`cp -c`) with graceful fallback to standard `cp`. */
async function apfsCopy(src: string, dst: string): Promise<void> {
  const r = await new Deno.Command("/bin/cp", { args: ["-c", src, dst], clearEnv: true, env: hostEnv, stdin: "null", stdout: "null", stderr: "null" }).output();
  if (!r.success) await runQuiet("/bin/cp", [src, dst]);
}

// Lab-only until it has the wall Io's own macOS backend (darwin-vz.ts) has: not chosen by openWorkspace.
export class MacOsVzWorkspace implements Workspace {
  readonly kind = "a virtual machine under macOS Virtualization.framework (io-vz)";
  readonly dir: string;
  #o: WorkspaceOptions;
  #health: WorkspaceHealth = { state: "stopped", since: Date.now() };
  #child?: Deno.ChildProcess;
  #up = false;
  #stopped = false;
  #first = false;
  #waiting: (() => void)[] = [];
  #hooks: (() => Promise<void>)[] = [];
  #down = new Set<() => void>();
  #served = new Map<string, Deno.Listener>();
  #said: (line: string) => void;
  #snapDir?: string;

  constructor(o: WorkspaceOptions) {
    this.dir = o.dir;
    this.#o = o;
    this.#said = o.said ?? ((l) => console.error(l));
  }

  get #vsock(): string { return `${this.dir}/run/vsock.sock`; }
  get #ctl(): string { return `${this.dir}/run/ctl.sock`; }
  get #vzBin(): string { return this.#o.tools.guest ? `${this.#o.kit}/io-vz` : `${this.#o.kit}/io-vz`; }

  health(): WorkspaceHealth { return { ...this.#health }; }
  #state(state: WorkspaceHealth["state"], said?: string) {
    this.#health = { state, since: Date.now(), ...(said ? { said } : {}) };
  }

  async prepare(): Promise<void> {
    const opt = Object.entries(this.#o.opt);
    for (const [name] of opt) checkOptName(name);
    await Deno.mkdir(`${this.dir}/run`, { recursive: true, mode: 0o700 });
    const vzBin = `${this.#o.kit}/io-vz`;
    if (!await exists(vzBin)) {
      throw new Error(`${vzBin} is missing: run tools/build-macos.sh on macOS to compile and sign io-vz`);
    }

    if (this.#o.restore) {
      this.#snapDir = await Deno.realPath(this.#o.restore);
      for (const f of ["disk.raw", "shared.img", "opt.img", "efi.nvram"]) {
        if (await exists(`${this.#snapDir}/${f}`) && !await exists(`${this.dir}/${f}`)) {
          await apfsCopy(`${this.#snapDir}/${f}`, `${this.dir}/${f}`);
        }
      }
      this.#first = false;
      return;
    }

    const baseImage = this.#o.image ?? `${this.#o.kit}/image.raw`;
    if (!await exists(baseImage)) throw new Error(`${baseImage} is missing`);
    const disk = `${this.dir}/disk.raw`;
    if (!await exists(disk)) {
      await apfsCopy(baseImage, disk);
      const targetSize = Math.max(this.#o.limits?.disk ?? 16 * GIB, (await Deno.stat(disk)).size);
      await Deno.truncate(disk, targetSize);
      await Deno.writeFile(`${this.dir}/seed.img`, seed(crypto.randomUUID(), undefined, { portable: true, shell: this.#o.guestShell, hostname: this.#o.hostname }), { mode: 0o600 });
    }
    this.#first = await exists(`${this.dir}/seed.img`);

    // Create /opt/io read-only FAT/ext4 disk image (uses hdiutil or mke2fs on macOS)
    const optImg = `${this.dir}/opt.img`;
    if (!await exists(optImg)) {
      const stage = `${this.dir}/opt.stage`;
      await Deno.remove(stage, { recursive: true }).catch(() => {});
      await Deno.mkdir(stage, { mode: 0o755 });
      for (const [name, src] of opt) {
        await Deno.copyFile(src, `${stage}/${name}`);
        await Deno.chmod(`${stage}/${name}`, name.includes(".") ? 0o644 : 0o755);
      }
      await Deno.writeTextFile(`${stage}/guest.sh`, LAUNCH, { mode: 0o755 });
      // Prefer e2fsprogs mke2fs (Homebrew) if installed, else hdiutil UDTO/raw FAT32 volume labelled IOOPT
      const hasMke2fs = await exists("/opt/homebrew/opt/e2fsprogs/sbin/mke2fs") || await exists("/usr/local/opt/e2fsprogs/sbin/mke2fs");
      if (hasMke2fs) {
        const mke = await exists("/opt/homebrew/opt/e2fsprogs/sbin/mke2fs") ? "/opt/homebrew/opt/e2fsprogs/sbin/mke2fs" : "/usr/local/opt/e2fsprogs/sbin/mke2fs";
        await runQuiet(mke, ["-q", "-F", "-t", "ext4", "-L", "IOOPT", "-m", "0", "-d", stage, optImg, "256M"]);
      } else {
        await runQuiet("/usr/bin/hdiutil", ["create", "-quiet", "-srcfolder", stage, "-volname", "IOOPT", "-fs", "MS-DOS", "-format", "UDTO", `${optImg}.cdr`]);
        await Deno.rename(`${optImg}.cdr`, optImg);
      }
      await Deno.remove(stage, { recursive: true }).catch(() => {});
    }

    const shared = `${this.dir}/shared.img`;
    if (!await exists(shared)) {
      await (await Deno.open(shared, { create: true, write: true, mode: 0o600 })).close();
      await Deno.truncate(shared, 2 * GIB);
    }
  }

  async start(): Promise<void> {
    await this.prepare();
    this.#stopped = false;
    this.#state("starting");
    for (const s of [this.#vsock, this.#ctl]) await Deno.remove(s).catch(() => {});

    const cpus = this.#o.limits?.cpus ?? 2;
    const memMb = Math.floor((this.#o.limits?.memory ?? 2 * GIB) / MIB);
    const args = [
      "--cpus", String(cpus),
      "--memory-mb", String(memMb),
      "--disk", `${this.dir}/disk.raw`,
      "--opt", `${this.dir}/opt.img`,
      "--shared", `${this.dir}/shared.img`,
      "--efi-store", `${this.dir}/efi.nvram`,
      "--vsock", this.#vsock,
      "--ctl", this.#ctl,
      "--mac", MAC,
      ...(this.#first ? ["--seed", `${this.dir}/seed.img`] : []),
      ...(this.#o.kernel ? ["--kernel", this.#o.kernel, ...(this.#o.initramfs ? ["--initramfs", this.#o.initramfs] : []), ...(this.#o.cmdline ? ["--cmdline", this.#o.cmdline] : [])] : []),
      ...(this.#snapDir ? ["--restore", `${this.#snapDir}/vz-state.vzvmsave`] : []),
    ];

    const child = new Deno.Command(`${this.#o.kit}/io-vz`, { args, clearEnv: true, env: hostEnv, stdin: "null", stdout: "piped", stderr: "piped" }).spawn();
    this.#child = child;
    void child.stderr.pipeTo(new WritableStream({ write: (c) => this.#said(dec.decode(c).trim()) })).catch(() => {});
    void child.stdout.pipeTo(new WritableStream({ write: () => {} })).catch(() => {});
    void child.status.then(() => {
      if (this.#up) {
        this.#up = false;
        if (!this.#stopped) {
          this.#state("down", "io-vz exited");
          for (const fn of this.#down) fn();
        }
      }
    });

    const deadline = Date.now() + (this.#o.boot ?? 180_000);
    while (Date.now() < deadline) {
      const ok = await this.#ask({ op: "ping" }, 2000).then((a) => a.ok === true, () => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, this.#snapDir ? 25 : 150));
    }
    await this.clock();
    if (!this.#snapDir) {
      if (this.#first) {
        const r = await this.as("root").spawn(["/bin/sh", "-c", FIRST]).output();
        if (!r.success) throw new Error(`macOS VZ first-start failed: ${dec.decode(r.stderr)}`);
        await Deno.remove(`${this.dir}/seed.img`).catch(() => {});
        this.#first = false;
      }
      await this.as("root").spawn(["/bin/sh", "-c", EACH_START_VZ]).output();
    }
    await this.#ask({ op: "up" });
    for (const fn of this.#hooks) await fn();
    this.#up = true;
    this.#state("up");
    this.#waiting.splice(0).forEach((r) => r());
  }

  ready(): Promise<void> { return this.#up ? Promise.resolve() : new Promise((r) => this.#waiting.push(r)); }
  whenUp(fn: () => Promise<void>): void { this.#hooks.push(fn); }
  whenDown(fn: () => void): void { this.#down.add(fn); }

  async #dial(ms = 5000): Promise<Deno.Conn> {
    const conn = await Deno.connect({ transport: "unix", path: this.#vsock });
    const t = setTimeout(() => { try { conn.close(); } catch { /* closed */ } }, ms);
    try {
      await conn.write(enc.encode(`CONNECT ${GUEST_PORT}\n`));
      const buf = new Uint8Array(32);
      let got = "";
      while (!got.includes("\n")) {
        const n = await conn.read(buf);
        if (n === null) throw new Error("io-vz guest agent not ready");
        got += dec.decode(buf.subarray(0, n));
      }
      if (!got.startsWith("OK ")) throw new Error("io-vz vsock connect rejected");
      return conn;
    } finally {
      clearTimeout(t);
    }
  }

  async #ask(q: Record<string, unknown>, ms = 10_000): Promise<Record<string, unknown>> {
    let conn: Deno.Conn | undefined;
    try {
      conn = await this.#dial(ms);
      await conn.write(enc.encode(JSON.stringify(q) + "\n"));
      for await (const line of linesOf(conn, 4096)) return JSON.parse(line);
      throw new Error("no response from io-guest");
    } finally {
      try { conn?.close(); } catch { /* closed */ }
    }
  }

  async #ctlAsk(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const conn = await Deno.connect({ transport: "unix", path: this.#ctl });
    try {
      await conn.write(enc.encode(JSON.stringify(req) + "\n"));
      for await (const line of linesOf(conn, 4096)) return JSON.parse(line);
      return { ok: false, error: "empty ctl response" };
    } finally {
      try { conn.close(); } catch { /* closed */ }
    }
  }

  async clock(): Promise<void> {
    await this.#ask({ op: "clock", ms: Date.now() });
  }

  as(user: string): Sandbox {
    return { kind: this.kind, spawn: (argv, opts = {}) => this.#run(user, argv, opts, false) };
  }

  agent(user: string): Sandbox {
    return { kind: this.kind, spawn: (argv, opts = {}) => this.#run(user, argv, opts, true) };
  }

  async end(user: string): Promise<number> {
    const a = await this.#ask({ op: "end", user }, 15_000);
    return typeof a.ended === "number" ? a.ended : 0;
  }

  #run(user: string, argv: string[], opts: { env?: Record<string, string>; cwd?: string }, agent: boolean): Started {
    let conn: Deno.Conn | undefined;
    let out!: ReadableStreamDefaultController<Uint8Array>, err!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (out = c) });
    const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (err = c) });
    let sent!: () => void;
    let chain: Promise<void> = new Promise((r) => (sent = r));
    const tell = (o: unknown) => {
      const b = enc.encode(JSON.stringify(o) + "\n");
      return (chain = chain.then(async () => { if (conn) await conn.write(b); }).catch(() => {}));
    };
    const status = (async () => {
      let code: number | null = null, signal: string | null = null;
      try {
        conn = await this.#dial();
        await conn.write(enc.encode(JSON.stringify({ op: "run", user, argv, env: opts.env ?? {}, ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(agent ? { agent: true } : {}) }) + "\n"));
        sent();
        for await (const line of linesOf(conn, 128 << 10)) {
          const m = JSON.parse(line);
          if (typeof m.out === "string") out.enqueue(unb64(m.out));
          else if (typeof m.err === "string") err.enqueue(unb64(m.err));
          else if (Object.hasOwn(m, "code")) { code = m.code; signal = m.signal ?? null; break; }
        }
      } catch (e) {
        err.enqueue(enc.encode(String(e) + "\n"));
      } finally {
        try { conn?.close(); } catch { /* closed */ }
        try { out.close(); } catch { /* closed */ }
        try { err.close(); } catch { /* closed */ }
      }
      return { success: code === 0 && !signal, code: code ?? -1, signal: (signal ?? null) as Deno.Signal | null };
    })();
    return {
      stdout,
      stderr,
      status,
      write: (b) => tell({ in: b64(b) }),
      end: () => tell({ eof: true }),
      kill: (sig: Deno.Signal = "SIGTERM") => void tell({ kill: sig }),
      output: async () => {
        const readAll = async (s: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(s).arrayBuffer());
        const [o, e, s] = await Promise.all([readAll(stdout), readAll(stderr), status]);
        return { ...s, stdout: o, stderr: e };
      },
    };
  }

  async stop(opts?: { immediate?: boolean }): Promise<void> {
    this.#stopped = true;
    this.#up = false;
    this.#state("stopped");
    for (const n of [...this.#served.keys()]) this.unreach(n);
    if (this.#child) {
      if (!opts?.immediate) {
        await this.#ask({ op: "off" }, 3000).catch(() => {});
        await this.#ctlAsk({ op: "stop" }).catch(() => {});
      }
      try { this.#child.kill("SIGKILL"); } catch { /* ended */ }
      await this.#child.status.catch(() => {});
    }
  }

  async reach(name: string, to: number | keyof typeof SERVICES): Promise<string> {
    if (typeof to === "number") throw new Error("macOS VZ port forwarding uses native guest services; pass a named service");
    checkServiceName(name, this.#o.reach);
    if (!Object.hasOwn(SERVICES, to)) throw new Error("not a service's name");
    if (this.#served.has(name)) this.unreach(name);
    const path = `${this.#o.reach}/${name}.sock`;
    await Deno.remove(path).catch(() => {});
    const l = Deno.listen({ transport: "unix", path });
    await Deno.chmod(path, 0o600);
    this.#served.set(name, l);
    void (async () => {
      for await (const here of l) {
        void (async () => {
          const there = await this.#dial().catch(() => undefined);
          if (!there) { here.close(); return; }
          await there.write(enc.encode(JSON.stringify({ op: "dial", service: to }) + "\n"));
          await Promise.all([there.readable.pipeTo(here.writable).catch(() => {}), here.readable.pipeTo(there.writable).catch(() => {})]);
          try { here.close(); } catch { /* closed */ }
          try { there.close(); } catch { /* closed */ }
        })();
      }
    })();
    return path;
  }

  unreach(name: string): void {
    checkServiceName(name, this.#o.reach);
    const l = this.#served.get(name);
    if (!l) return;
    this.#served.delete(name);
    try { l.close(); } catch { /* closed */ }
    try { Deno.removeSync(`${this.#o.reach}/${name}.sock`); } catch { /* gone */ }
  }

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

  async snapshot(destDir: string): Promise<WorkspaceSnapshot> {
    await Deno.mkdir(destDir, { recursive: true, mode: 0o700 });
    const destReal = await Deno.realPath(destDir);
    await this.as("root").spawn(["/bin/sync"]).output();
    const p = await this.#ctlAsk({ op: "pause" });
    if (!p.ok) throw new Error(`io-vz pause failed: ${p.error}`);
    try {
      const s = await this.#ctlAsk({ op: "snapshot", path: `${destReal}/vz-state.vzvmsave` });
      if (!s.ok) throw new Error(`io-vz snapshot failed: ${s.error}`);
      for (const f of ["disk.raw", "shared.img", "opt.img", "efi.nvram"]) {
        if (await exists(`${this.dir}/${f}`)) await apfsCopy(`${this.dir}/${f}`, `${destReal}/${f}`);
      }
    } finally {
      await this.#ctlAsk({ op: "resume" }).catch(() => {});
    }
    const meta: WorkspaceSnapshot = {
      id: `vz_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
      dir: destReal,
      diskFile: "disk.raw",
      memory: this.#o.limits?.memory ?? 2 * GIB,
      cpus: this.#o.limits?.cpus ?? 2,
      created: new Date().toISOString(),
    };
    await Deno.writeTextFile(`${destReal}/meta.json`, JSON.stringify(meta, null, 2));
    return meta;
  }
}
