// Fundamental 2: the wall. Its containers, and a sandbox's own network. The workspace itself is a machine of its own
// (vm.ts); what is made here is what stands around it and beside it: bubblewrap containers (no root needed: their
// own user, mount, pid, ipc and uts namespaces, the host's programs read-only) for the gateway and for trying the
// wall, and the network a sandbox has to itself (`Net`), where what is reached is decided outside it, by Io's
// gateway (src/net/gateway.ts): the computer's own services and the local network are not among it.
import { INSIDE } from "../net/gateway.ts";

/** A program that was started in a sandbox: what it says, how it ended, and a way to end it. */
export interface Started {
  readonly status: Promise<{ success: boolean; code: number; signal: Deno.Signal | null }>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  kill(sig?: Deno.Signal): void;
  output(): Promise<{ success: boolean; code: number; signal: Deno.Signal | null; stdout: Uint8Array; stderr: Uint8Array }>;
  /** (a machine's program: what it is told on its input) */
  write?(bytes: Uint8Array): Promise<void>;
  /** (...and that its input has ended) */
  end?(): Promise<void>;
}

export interface Sandbox {
  readonly kind: string;
  /** Starts a program inside the sandbox: as its root (a container), or as the user this is for (a machine). */
  spawn(argv: string[], opts?: { env?: Record<string, string>; stdout?: "piped" | "null"; stdin?: "piped" | "null"; cwd?: string }): Started;
}

/** A host path a sandbox's programs may see, read-only unless `write`. */
export type Share = { host: string; inside: string; write?: boolean };

/** Said in place of the io-scope launcher by a test that shows what the wall is without it. Nothing else runs so. */
export const UNSCOPED = Symbol("without io-scope");

/**
 * Said in place of a network of its own by the one container that is on the computer's: the gateway's, which is
 * the way out for all the others. Nothing an agent's program runs in is made so.
 */
export const HOST_NETWORK = Symbol("on the computer's own network");

// What a container may keep in memory as files. Left alone, each of these takes up to half the computer's memory, in
// every container: now the stray files outside the sandbox's folders, /tmp and shared memory have a size, and /dev
// itself takes nothing more than its devices.
const MIB = 1 << 20, ROOT = 256 * MIB, TMP = 2048 * MIB, SHM = 1024 * MIB;

/** The most a program is given beside the sandbox's usual environment, in bytes (io-scope's ENV_MOST, SPEC §12). */
export const ENV_MOST = 512 << 10;

/**
 * How this computer finds names (the `hosts:` line of its `/etc/nsswitch.conf`), for the one container that asks as
 * the computer does (the gateway's): the files and DNS where it says nothing, or more than a line of such words.
 */
async function hostsLine(): Promise<string> {
  const text = await Deno.readTextFile("/etc/nsswitch.conf").catch(() => "");
  const line = /^hosts:[ \t]*([A-Za-z0-9_ \t=\[\]!-]{1,200})$/m.exec(text)?.[1].trim().replace(/[ \t]+/g, " ");
  return `hosts: ${line || "files dns"}`;
}

/**
 * The workspace's shared folder, as it is named inside: the one place where files pass between the person's own
 * agent and the agents beside it (as `/Users/Shared` is on a Mac). In the machine it is a disk of its own (vm.ts).
 */
export const SHARED = "/shared";

export class Bwrap implements Sandbox {
  readonly kind = "bwrap (shared kernel)";
  #dir: string;
  #share: string[];
  #scope: string | typeof UNSCOPED;
  #net: Net | typeof HOST_NETWORK;
  #own: Record<string, string>;
  #mine: string[] = [];
  #bwrap = "";

  /**
   * `dir` is the sandbox's folder on the host. `share` lists host paths its programs may see (a writable share is a
   * change to the wall, so it comes from a command approved through the door). `scope` is the io-scope launcher
   * (tools/io-scope.c): every process in the sandbox starts under it, so none can reach the host's abstract Unix sockets
   * (they belong to a network, and the gateway's container is on the computer's), signal anything outside, or use the
   * parts of the kernel it refuses.
   * `net` is the network these programs are in: a sandbox's own, which every container of that sandbox shares. There
   * is no sandbox on the computer's network: only the gateway's container says `HOST_NETWORK`.
   * `own` says which of the sandbox's own folders these programs see, by where they are inside (`dir`/name on the
   * host, made when missing, and theirs to write). Several of these over one `dir` are several views of one sandbox:
   * each program gets no more of it than it needs.
   */
  constructor(
    dir: string,
    share: Share[],
    scope: string | typeof UNSCOPED,
    net: Net | typeof HOST_NETWORK,
    own: Record<string, string> = { "/root": "root", "/work": "work" },
  ) {
    // (also for a caller no type checker looked at: a scope that was left out is not taken for "none", nor a network)
    if (scope !== UNSCOPED && (typeof scope !== "string" || !scope)) throw new Error("no sandbox without the io-scope launcher");
    if (net !== HOST_NETWORK && !(net instanceof Net)) throw new Error("no sandbox without a network of its own");
    this.#dir = dir;
    this.#scope = scope;
    this.#net = net;
    this.#own = own;
    if (scope !== UNSCOPED) share = [...share, { host: scope, inside: "/opt/io/io-scope" }];
    this.#share = share.flatMap((s) => [s.write ? "--bind" : "--ro-bind", s.host, s.inside]);
  }

  /**
   * Makes what is missing, and says which host folders these programs will write: the sandbox's own, by their real
   * names (a link is followed once, here, so whoever starts a sandbox can see where it leads before anything runs).
   */
  async prepare(): Promise<string[]> {
    await Deno.mkdir(`${this.#dir}/etc`, { recursive: true });
    // what programs look up before they do anything: who they are, and how names are found. The sandbox's own, not
    // the host's (which names the person, and every account on the computer).
    const etc: Record<string, string> = {
      passwd: "root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n",
      group: "root:x:0:\nnogroup:x:65534:\n",
      hosts: "127.0.0.1 localhost io-sandbox\n::1 localhost ip6-localhost\n",
      // (the gateway's container, on the computer's network, finds names as the computer does: its sources for
      // them, in its order, SPEC §12; who anyone is stays the container's own)
      "nsswitch.conf": `passwd: files\ngroup: files\n${this.#net === HOST_NETWORK ? await hostsLine() : "hosts: files dns"}\n`,
      // names are asked at the sandbox's own address for them, which the gateway answers (the computer's resolver
      // is the computer's: its address means nothing in here)
      "resolv.conf": `nameserver ${INSIDE.names}\noptions timeout:5 attempts:2\n`,
    };
    for (const [name, text] of Object.entries(etc)) await Deno.writeTextFile(`${this.#dir}/etc/${name}`, text);
    const real: string[] = [];
    for (const name of Object.values(this.#own)) {
      await Deno.mkdir(`${this.#dir}/${name}`, { recursive: true });
      real.push(await Deno.realPath(`${this.#dir}/${name}`));
    }
    this.#mine = Object.keys(this.#own).flatMap((inside, i) => ["--bind", real[i], inside]);
    this.#bwrap = await findBwrap();
    return real;
  }

  spawn(argv: string[], opts: { env?: Record<string, string>; stdout?: "piped" | "null"; stdin?: "piped" | "null" } = {}): Deno.ChildProcess {
    if (!this.#bwrap) throw new Error("the sandbox is not prepared");
    // The sandbox's usual environment, the same for every program of it: the launchers outside (io-net, bubblewrap)
    // are given this and nothing else. What a program is given beside it (a token, a secret, a search path of its
    // caller's) travels on its input to io-scope, which puts it into the program's environment inside the finished
    // sandbox (tools/io-scope.c `--env`): never in the environment or on the command line of a process on the
    // computer, which the person's account can read, and whose loader acts on some names before any sandbox is made.
    const usual = { HOME: "/root", PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", NO_COLOR: "1" };
    const given = new TextEncoder().encode(Object.entries(opts.env ?? {}).map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== "string" || v.includes("\0")) throw new Error(`not a variable for a program's environment: ${k.slice(0, 64)}`);
      return `${k}=${v}\0`;
    }).join("") + "\0");
    if (given.length > ENV_MOST) throw new Error(`a program is given at most ${ENV_MOST} bytes of environment`);
    if (this.#scope === UNSCOPED && given.length > 1) throw new Error("a container without io-scope is given nothing beside the sandbox's usual environment");
    const net = this.#net;
    // (the gateway's container, on the computer's network, asks the computer's own name service, as every program on
    // the computer does: its resolver, its hosts file, and the sockets its other sources (systemd's resolver, mDNS, a
    // cache) are asked through, all read-only; a sandbox asks the gateway, and has a hosts file of its own)
    const names = net === HOST_NETWORK
      ? ["/etc/resolv.conf", "/etc/hosts", "/etc/gai.conf", "/etc/host.conf", "/run/systemd/resolve", "/run/avahi-daemon", "/run/nscd"].flatMap((f) => ["--ro-bind-try", f, f])
      : ["--ro-bind", `${this.#dir}/etc/resolv.conf`, "/etc/resolv.conf"];
    const etc = ["passwd", "group", ...(net === HOST_NETWORK ? [] : ["hosts"]), "nsswitch.conf"].flatMap((f) => ["--ro-bind-try", `${this.#dir}/etc/${f}`, `/etc/${f}`]);
    const args = [
      // (the network it is started in: for a sandbox, its own, which `Net.inside` puts this very command into)
      "--unshare-all", "--share-net",
      // a user namespace of its own, and none of its own making inside: in one, a process would have every capability
      // again, over mounts and a network stack of its own (the usual ground for a way out through the kernel)
      "--unshare-user", "--disable-userns",
      "--die-with-parent", "--new-session",
      "--uid", "0", "--gid", "0", "--hostname", "io-sandbox",
      "--size", String(ROOT), "--tmpfs", "/",
      "--ro-bind", "/usr", "/usr",
      ...withoutHelper(),
      "--symlink", "usr/bin", "/bin",
      "--symlink", "usr/sbin", "/sbin",
      "--symlink", "usr/lib", "/lib",
      "--symlink", "usr/lib64", "/lib64",
      ...names,
      // what a program needs to check a certificate: the authorities everyone knows, and how OpenSSL is set up. Not
      // the folder they are kept in, which also holds the computer's private keys (some for a group to read, and a
      // process in here still has the person's groups)
      "--ro-bind-try", "/etc/ssl/certs", "/etc/ssl/certs",
      "--ro-bind-try", "/etc/ssl/openssl.cnf", "/etc/ssl/openssl.cnf",
      "--ro-bind-try", "/etc/ca-certificates", "/etc/ca-certificates",
      // the host's choice among programs that go by one name (cc, awk, editor: links into /usr), and its library index
      "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
      "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
      ...etc,
      "--proc", "/proc",
      "--dev", "/dev", "--size", String(SHM), "--tmpfs", "/dev/shm", "--remount-ro", "/dev",
      "--size", String(TMP), "--tmpfs", "/tmp",
      ...this.#mine,
      ...this.#share,
      "--chdir", ["/work", "/root"].find((d) => d in this.#own) ?? "/",
      "--",
      ...(this.#scope === UNSCOPED ? [] : ["/opt/io/io-scope", opts.stdin === "piped" ? "--env-input" : "--env"]),
      ...argv,
    ];
    // (nothing of the door's own environment leaks in, and nothing given shows on a command line)
    const [program, ...rest] = net === HOST_NETWORK ? [this.#bwrap, ...args] : net.inside([this.#bwrap, ...args]);
    const scoped = this.#scope !== UNSCOPED;
    const child = new Deno.Command(program, { args: rest, clearEnv: true, env: usual, stdin: scoped ? "piped" : opts.stdin ?? "null", stdout: opts.stdout ?? "piped", stderr: "piped" }).spawn();
    if (scoped) {
      // what the program is given comes first on its input; after it, that input is the caller's (`piped`) or ends
      const input = child.stdin.getWriter(), sent = input.write(given);
      if (opts.stdin === "piped") (sent.catch(() => {}), input.releaseLock());
      else void sent.then(() => input.close()).catch(() => {});
    }
    return child;
  }
}

// What the kernel is told about a sandbox's network, once, from outside it: every TCP connection to anywhere but the
// sandbox itself is turned to the helper's port, and so is every DNS question; whatever else would leave (other UDP,
// pings, anything over IPv6) is refused at once, in the kernel's own words, instead of going nowhere in silence.
// (`computer`: ports on the computer's own loopback that are turned to the gateway as well, for a network whose one
// place is there: a relay run on this computer. The gateway still decides.)
const rules = (computer: number[]) => `
table ip io {
  chain turn {
    type nat hook output priority -100; policy accept;${computer.length ? `\n    ip daddr 127.0.0.0/8 tcp dport { ${computer.join(", ")} } redirect to :15001` : ""}
    fib daddr type local return
    meta l4proto tcp redirect to :15001
    udp dport 53 redirect to :15053
  }
  chain leave {
    type filter hook output priority 0; policy accept;
    fib daddr type local accept
    reject with icmp type net-unreachable
  }
}
table ip6 io {
  chain leave {
    type filter hook output priority 0; policy accept;
    fib daddr type local accept
    reject
  }
}
`;
// An address of its own and a way "out" that leads nowhere (a device that drops what it is given): so programs find
// a network as they expect one, and every connection has a route to be turned on. Where the kernel has no such
// device, the loopback stands in for it.
const SETUP = `ip=$1; nft=$2
{ "$ip" link add io0 type dummy && "$ip" addr add ${INSIDE.self}/${INSIDE.bits} dev io0 && "$ip" link set io0 up && "$ip" route add default via ${INSIDE.gateway} dev io0; } 2> /dev/null ||
  "$ip" route add default dev lo || exit 1
exec "$nft" -f -`;


/**
 * A sandbox's own network: nothing in it but the sandbox. It is made by a small container that holds only Io's
 * helper (tools/io-net.c `hold`), and set up from outside it, once: the programs of the sandbox, which are started
 * into it afterwards, have no say over it (it belongs to a user namespace above theirs). The helper passes every
 * connection and every DNS question of the sandbox to the gateway, through the gateway's socket in `dir`; and for a
 * service inside that the box talks to, it makes a Unix socket that leads to that service (`bridge`), in another
 * folder (`reach`): whoever is shown that one (the daemon) is not shown a gateway's socket, which is a way out.
 * If the helper stops, the network is made anew (`whenDown` says so first: what ran in the old one is in a network
 * that leads nowhere, and is ended by whoever started it).
 */
/**
 * What a workspace's backend has the network set up with, for a workspace that is not a program in the network but
 * stands behind something the network holds: where the workspace is (the helper takes connections that come from
 * there on any of its addresses, and a bridge leads there), the script that makes that something (run once, from
 * outside, as `SETUP` is: `$1` is `ip`, `$2` is `nft`, and the rules come on its input), and those rules.
 */
export interface Guest {
  address: string;
  setup: string;
  rules: string;
}

export class Net {
  /** On the host: the folder of the gateway's socket for this network (`gateway.sock`, the gateway's to make). */
  readonly dir: string;
  /** On the host: the folder of the sockets that lead to services inside, if this network has any. */
  readonly reach?: string;
  #tools: { net: string; scope: string; bwrap?: string };
  #computer: number[];
  #guest?: Guest;
  #pid?: number;
  #input?: WritableStreamDefaultWriter<Uint8Array>;
  #asked = new Map<string, { done: (path: string) => void; failed: (e: Error) => void }>();
  #down = new Set<() => void>();
  #stopped = false;
  #pause = 500;
  #child?: Deno.ChildProcess;

  /**
   * `tools`: Io's two launchers, by their paths on the host (tools/io-net, tools/io-scope). `computer`: ports on the
   * computer's own loopback that connections from this network are handed to the gateway for (the daemon's network,
   * when its relay runs on this computer); a sandbox's network has none.
   */
  /**
   * `tools`: Io's two launchers, and (where it is not the computer's usual one) the bubblewrap to use. `guest`: the
   * sandbox of this network is not a program in it but a workspace of its own (src/door/workspace), behind what its
   * backend sets up here (`Guest`): what it sends is turned to the helper as a program's would be, and a service
   * inside is reached at its address.
   */
  constructor(dir: string, tools: { net: string; scope: string; bwrap?: string }, o: { computer?: number[]; reach?: string; guest?: Guest } = {}) {
    if (!tools?.net || !tools?.scope) throw new Error("no network for a sandbox without Io's launchers (tools/io-net, tools/io-scope)");
    if ((o.computer ?? []).some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) throw new Error("not a port");
    if (o.guest && o.computer?.length) throw new Error("a machine's network has no place on the computer's own loopback");
    this.dir = dir;
    this.#tools = tools;
    this.#computer = o.computer ?? [];
    this.#guest = o.guest;
    this.reach = o.reach;
  }

  /** Io's launcher for networks, by its path on the host (the machine's monitor is handed its device by it). */
  get tool(): string {
    return this.#tools.net;
  }

  /** Brings the network up; from then on it is kept up until `stop`. */
  async start(): Promise<void> {
    await Deno.mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (this.reach) await Deno.mkdir(this.reach, { recursive: true, mode: 0o700 });
    await this.#up(true);
  }

  /**
   * Makes the network anew: after a second; after a pause that grows to a minute while that keeps failing, as a
   * program is started again. A try that fails before there is a helper (whose end would be noticed) is followed by
   * the next one from here: a network is tried for as long as nobody stopped it.
   */
  #again(held: boolean): void {
    if (this.#stopped) return;
    this.#pause = held ? 1000 : Math.min(this.#pause * 2, 60_000);
    console.error(`door: a network is down; making it anew in ${this.#pause / 1000} s`);
    setTimeout(() => {
      const before = this.#child;
      void this.#up().catch((e) => {
        console.error(`door: ${e.message}`);
        if (this.#child === before) this.#again(false); // (no helper was started by that try: nothing else would try again)
      });
    }, this.#pause);
  }

  async #up(first = false): Promise<void> {
    const bwrap = this.#tools.bwrap ?? await findBwrap(), ip = await findTool("ip"), nft = await findTool("nft");
    const child = this.#child = new Deno.Command(bwrap, {
      args: [
        "--unshare-all", "--unshare-user", "--uid", "0", "--gid", "0", "--die-with-parent", "--new-session", "--hostname", "io-net",
        "--ro-bind", "/usr", "/usr",
        ...withoutHelper(),
        "--symlink", "usr/lib", "/lib",
        "--symlink", "usr/lib64", "/lib64",
        "--ro-bind", this.#tools.net, "/opt/io/io-net",
        "--ro-bind", this.#tools.scope, "/opt/io/io-scope",
        "--bind", this.dir, "/run/net",
        ...(this.reach ? ["--bind", this.reach, "/run/reach"] : []),
        "--chdir", "/",
        "--", "/opt/io/io-scope", "/opt/io/io-net", "hold", "/run/net/gateway.sock", this.reach ? "/run/reach" : "/run/net",
        ...(this.#guest ? [this.#guest.address] : []),
      ],
      clearEnv: true,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const input = child.stdin.getWriter(), began = Date.now();
    let held!: () => void, never!: (e: Error) => void, ended = false;
    const holding = new Promise<void>((yes, no) => (held = yes, never = no));
    void lines(child.stdout, (line) => {
      const [word, name] = line.split(" ");
      if (word === "holding") return held();
      const asked = this.#asked.get(name);
      if (!asked || !["bridged", "failed"].includes(word)) return;
      this.#asked.delete(name);
      if (word === "bridged") asked.done(`${this.reach}/${name}.sock`);
      else asked.failed(new Error(`no socket could be made for ${name} (is ${this.reach} too long a path?)`));
    });
    void lines(child.stderr, (line) => console.error(`door: the sandbox's network: ${line.slice(0, 300)}`));
    void child.status.then(() => {
      ended = true;
      never(new Error("the helper of the sandbox's network stopped before it was up"));
      if (this.#child !== child) return;
      this.#pid = this.#input = undefined;
      for (const a of this.#asked.values()) a.failed(new Error("the sandbox's network went away"));
      this.#asked.clear();
      for (const fn of this.#down) fn();
      this.#again(Date.now() - began > 60_000);
    });
    const late = setTimeout(() => never(new Error("the helper of the sandbox's network did not come up")), 10_000);
    try {
      await holding;
      // its network, set up from outside: by the same user, in the user namespace that network belongs to
      const setup = new Deno.Command(this.#tools.net, {
        args: ["enter", String(child.pid), "admin", "--", "/bin/sh", "-c", this.#guest?.setup ?? SETUP, "sh", ip, nft],
        clearEnv: true,
        stdin: "piped",
        stdout: "null",
        stderr: "piped",
      }).spawn();
      const told = setup.stdin.getWriter();
      await told.write(new TextEncoder().encode(this.#guest?.rules ?? rules(this.#computer)));
      await told.close();
      const done = await setup.output();
      if (!done.success) throw new Error(`the sandbox's network could not be set up: ${new TextDecoder().decode(done.stderr).trim().slice(0, 300)}`);
    } catch (e) {
      // (its helper is ended, which is noticed like any stop of it: a network that was up before is tried again,
      // after a pause; one that could not be made the first time is whoever started it's to hear of, and is left)
      if (first) this.#stopped = true;
      try {
        child.kill();
      } catch { /* it has ended */ }
      throw e;
    } finally {
      clearTimeout(late);
    }
    // (a helper that stopped while its network was being set up holds nothing up: the next one is on its way, and
    // until it is there the network is down)
    if (ended || this.#child !== child) return;
    this.#pid = child.pid;
    this.#input = input;
  }

  /** The process that holds this network up, while it is up. */
  get pid(): number | undefined {
    return this.#pid;
  }

  /** A command, as it is run inside this network (Io's launcher takes it there, and becomes it). */
  inside(argv: string[]): string[] {
    if (this.#pid === undefined) throw new Error("the sandbox's network is not up");
    return [this.#tools.net, "enter", String(this.#pid), "--", ...argv];
  }

  /**
   * A Unix socket on the host that leads to `port` on the sandbox's own loopback: its path. Asked again for the same
   * name, it is made anew (what waited at the old one does not reach the new port).
   */
  bridge(name: string, port: number): Promise<string> {
    if (!/^[a-z-]{1,24}$/.test(name) || !Number.isInteger(port) || port < 1 || port > 65535) return Promise.reject(new Error("not a service's name and port"));
    const input = this.#input;
    if (!this.reach) return Promise.reject(new Error("this network has no services to be reached"));
    if (!input) return Promise.reject(new Error("the sandbox's network is not up"));
    return new Promise<string>((done, failed) => {
      this.#asked.get(name)?.failed(new Error(`${name} was asked for again`));
      const late = setTimeout(() => (this.#asked.get(name)?.done === settle && this.#asked.delete(name), failed(new Error(`no socket was made for ${name} in time`))), 5000);
      const settle = (path: string) => (clearTimeout(late), done(path));
      this.#asked.set(name, { done: settle, failed: (e) => (clearTimeout(late), failed(e)) });
      input.write(new TextEncoder().encode(`bridge ${name} ${port}\n`)).catch(failed);
    });
  }

  /** That service is nowhere now: its socket is taken away. */
  unbridge(name: string): void {
    if (/^[a-z-]{1,24}$/.test(name)) this.#input?.write(new TextEncoder().encode(`unbridge ${name}\n`)).catch(() => {});
  }

  /** `fn` is told when this network has gone away (its helper stopped); a new one is made after that. */
  whenDown(fn: () => void): void {
    this.#down.add(fn);
  }

  stop(): void {
    this.#stopped = true;
    try {
      this.#child?.kill();
    } catch { /* it has ended */ }
  }
}

/** What a program printed, a whole line at a time (a line longer than any of ours is cut). */
async function lines(from: ReadableStream<Uint8Array>, each: (line: string) => void): Promise<void> {
  let rest = "";
  try {
    for await (const chunk of from.pipeThrough(new TextDecoderStream())) {
      const all = (rest + chunk).split("\n");
      rest = (all.pop() ?? "").slice(-1024);
      for (const line of all) if (line) each(line);
    }
  } catch { /* it ended */ }
}

/**
 * The host's /usr is in view, and in it the folder where Io's sudo helper keeps which devices count for root
 * (/usr/local/libexec/io). So the folder around it is shown as it is now, without that one: the helper's own stays
 * out of sight, also when it is installed while a sandbox runs. Where its installer has yet to make the folder
 * around it too, the same is done one folder up.
 */
function withoutHelper(): string[] {
  for (const [dir, hidden] of [["/usr/local/libexec", "io"], ["/usr/local", "libexec"]]) {
    try {
      const others = [...Deno.readDirSync(dir)].filter((e) => e.name !== hidden).map((e) => `${dir}/${e.name}`);
      return ["--perms", "0555", "--size", "65536", "--tmpfs", dir, ...others.flatMap((p) => ["--ro-bind-try", p, p]), "--remount-ro", dir];
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e; // (no such folder on this computer: the one above it, then)
    }
  }
  return [];
}

/** One of the computer's own tools for its network, by its full path (never by a search path). */
async function findTool(name: string): Promise<string> {
  for (const dir of ["/usr/sbin", "/sbin", "/usr/bin", "/bin"]) {
    if (await Deno.stat(`${dir}/${name}`).then((s) => s.isFile, () => false)) return `${dir}/${name}`;
  }
  throw new Error(`this computer has no ${name} (${name === "nft" ? "the nftables package" : "iproute2"}): a sandbox's network cannot be set up without it`);
}

/** bubblewrap by its full path: which program builds the wall is not left to a search path. */
async function findBwrap(): Promise<string> {
  for (const p of ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]) {
    if (await Deno.stat(p).then((s) => s.isFile, () => false)) return p;
  }
  throw new Error("bubblewrap (bwrap) is not installed on this computer");
}

/** Runs a command to completion inside the sandbox and returns its output (tests, recipes). */
export async function inside(sb: Sandbox, argv: string[]): Promise<{ code: number; out: string }> {
  const out = await sb.spawn(argv).output();
  return { code: out.code, out: new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr) };
}
