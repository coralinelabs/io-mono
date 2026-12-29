// The wall's promises (development wall, bubblewrap): the agent is root inside, the host's files are not there unless
// shared, the host's programs cannot be changed, the sandbox's own files persist between runs, and each of Io's
// programs has no more of the sandbox than it needs. Then the promises of those programs themselves (the files
// service, the terminal, the screen): each is started inside a sandbox the way the door starts it and asked directly,
// the way the box asks. (What a device gets of them through the box is in files_test.ts and term_test.ts.)
import { assert, assertEquals } from "./assert.ts";
import { Bwrap, HOST_NETWORK, inside, Net, type Share, SHARED, UNSCOPED } from "../src/door/sandbox.ts";
import { Gateway, INSIDE } from "../src/net/gateway.ts";
import { Attachment } from "../src/box/sandbox.ts";
import { generate } from "../src/core/keys.ts";
import { memoryBox } from "./boxworld.ts";
import { runWith } from "../src/exec/secrets.ts";

const here = (p: string) => new URL(p, import.meta.url).pathname;
async function runs(cmd: string, ...args: string[]): Promise<boolean> {
  try {
    return (await new Deno.Command(cmd, { args, stdout: "null", stderr: "null" }).output()).success;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}
const scope = here("../tools/io-scope"), tools = { net: here("../tools/io-net"), scope };
// Where bubblewrap or the launchers cannot run there is no wall to test: such a test says "ignored", never "ok".
const noWall = !await runs("bwrap", "--version") || !await runs(scope, "true") || !await runs("/bin/sh", "-c", `test -x ${tools.net}`);
const noPython = !await runs("python3", "-c", "1");
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A folder for a test. They go when the tests are over: a sandbox that ran one of Io's programs keeps megabytes.
const folders: string[] = [];
const folder = async () => (folders.push(await Deno.makeTempDir()), folders.at(-1)!);
globalThis.addEventListener("unload", () => {
  for (const dir of folders) {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* gone, or not this test's to remove */ }
  }
});
// (what the kernel says under /proc is read by another program: the runtime reads there only with every permission)
const proc = async (path: string) => new TextDecoder().decode((await new Deno.Command("cat", { args: [`/proc/${path}`], stderr: "null" }).output()).stdout);

/**
 * Runs a script inside and gives what it printed, having made sure that it ran, to its end, and inside: as root, under
 * the sandbox's own name, with bubblewrap as the first process. A test of the wall that passes because nothing was
 * started says nothing.
 */
async function sh(sb: Bwrap, script: string): Promise<string> {
  const first = '[ "$(id -u) $(hostname) $(cat /proc/1/comm)" = "0 io-sandbox bwrap" ] || exit 97';
  const r = await inside(sb, ["sh", "-c", `exec 2>&1\n${first}\n${script}\necho ran-inside`]);
  assert(r.out.endsWith("ran-inside\n"), `not run to its end inside the sandbox (exit ${r.code}): ${r.out.slice(-400)}`);
  return r.out.slice(0, -"ran-inside\n".length);
}

// The network the sandboxes of these tests are in: one for all of them, made when the first is, as the door makes
// one for all the programs of a sandbox. (A sandbox on the computer's own network is not something these tests can
// make: there is no such thing.) Nothing answers at its gateway's socket unless a test puts a gateway there.
let shared: Promise<Net> | undefined;
const nets: Net[] = [];
async function network(): Promise<Net> {
  return await (shared ??= (async () => {
    const dir = await folder(), net = new Net(`${dir}/n`, tools, { reach: `${dir}/r` });
    await net.start();
    nets.push(net);
    return net;
  })());
}
globalThis.addEventListener("unload", () => nets.forEach((n) => n.stop()));

/** A sandbox in a folder of its own, as the door makes one. */
async function sandbox(share: Share[] = [], own?: Record<string, string>, dir?: string, net?: Net) {
  const sb = new Bwrap(dir ?? await folder(), share, scope, net ?? await network(), own);
  await sb.prepare();
  return sb;
}

Deno.test({
  name: "sandbox: what a program is given in its environment is put there inside the finished sandbox: no process on the computer holds a value, or a name its caller chose, in its environment or on its command line",
  ignore: noWall,
  fn: async () => {
    const sb = await sandbox(), dir = await folder(), mark = () => crypto.randomUUID().replaceAll("-", "");
    const value = `v${mark()}`, name = `N${mark().toUpperCase()}`, path = `/opt/${mark()}/bin:/usr/bin:/bin`;
    await Deno.writeTextFile(`${dir}/marks`, `${value}\n${name}\n${path}\n`);
    // a command with a secret, as the door runs one (src/exec/secrets.ts), through the real io-net and bubblewrap
    const ran = runWith((argv, env) => sb.spawn(argv, { env }), { [name]: value }, { command: "env | sort; sleep 2", path, timeout: 30 });
    await later(1000);
    // every process that holds any of them while it runs, and whether it is in the sandbox (its own process numbers)
    // or on the computer; the script that looks reads them from a file, so that its own command line holds none
    const look = 'me=$(readlink /proc/self/ns/pid); for f in $(grep -a -l -F -f "$1" /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null); do ' +
      'p=${f#/proc/}; p=${p%%/*}; [ "$(readlink /proc/$p/ns/pid)" = "$me" ] && w=outside || w=inside; echo "$w $f $(cat /proc/$p/comm)"; done';
    const seen = new TextDecoder().decode((await new Deno.Command("/bin/sh", { args: ["-c", look, "sh", `${dir}/marks`], stdout: "piped", stderr: "null" }).output()).stdout);
    const r = await ran;
    assert(!seen.includes("outside"), `held outside the sandbox:\n${seen}`);
    assert(/^inside \/proc\/[0-9]+\/environ (sh|sleep)$/m.test(seen), `the command itself was not given it:\n${seen}`);
    assert(r.output.includes(`${name}=[${name}]\n`) && r.output.includes(`PATH=${path}\n`) && r.output.includes("HOME=/root\n"), r.output);
    // a program that reads its own input has it after what it was given: what follows is all its own
    const reads = sb.spawn(["sh", "-c", 'read line; echo "$GIVEN:$line"'], { env: { GIVEN: "given" }, stdin: "piped" });
    const input = reads.stdin.getWriter();
    await input.write(new TextEncoder().encode("its own input\n"));
    await input.close();
    assertEquals(new TextDecoder().decode((await reads.output()).stdout), "given:its own input\n");
    // what is no variable is refused before anything is started
    for (const env of [{ "A B": "x" }, { "1A": "x" }, { A: "x\0y" }, { A: "x".repeat(600_000) }] as Record<string, string>[]) {
      let refused = "";
      try {
        sb.spawn(["true"], { env });
      } catch (e) {
        refused = (e as Error).message;
      }
      assert(refused.includes("environment"), JSON.stringify(env).slice(0, 40));
    }
  },
});

Deno.test({
  name: "sandbox: root inside, host files invisible, host programs read-only",
  ignore: noWall,
  fn: async () => {
    const dir = await folder();
    const secret = `${await folder()}/host-only`;
    const previous = Deno.env.get("IO_TEST_DOOR_SECRET");
    await Deno.writeTextFile(secret, "host only");
    try {
      const sb = await sandbox([], undefined, dir);
      const look = await sh(sb, `cat '${secret.replaceAll("'", "'\\''")}'; ls /home`);
      assert(!look.includes("host only") && look.includes("No such file"), "a host file was visible");
      assert((await sh(sb, "echo x > /usr/bin/io-probe")).includes("Read-only file system"), "the host's programs were writable");
      await sh(sb, "echo kept > /root/note");
      assertEquals(await sh(sb, "cat /root/note"), "kept\n");
      assertEquals(await Deno.readTextFile(`${dir}/root/note`), "kept\n"); // it lives in the sandbox's folder
      // it knows who it is (programs ask), and of the host's accounts it knows nothing: its own root,
      // and nobody
      const who = await sh(sb, "id -un; cut -d: -f1 /etc/passwd | tr '\\n' ' '; echo; getent hosts localhost | head -1");
      assertEquals(who.split("\n").slice(0, 2), ["root", "root nobody "]);
      // what a program inside is given is its whole environment, and none of it is on a command line: any user of
      // the computer can read those
      Deno.env.set("IO_TEST_DOOR_SECRET", "the door's own");
      const child = sb.spawn(["sh", "-c", 'echo "$MODEL_KEY [$IO_TEST_DOOR_SECRET]"; sleep 1'], { env: { MODEL_KEY: "a model's key" } });
      await later(300);
      const seen = await proc(`${child.pid}/cmdline`);
      assert(seen.includes("bwrap") && !seen.includes("a model's key"), "a secret was on the sandbox's command line");
      const out = await child.output();
      assertEquals(new TextDecoder().decode(out.stdout), "a model's key []\n");
    } finally {
      if (previous === undefined) Deno.env.delete("IO_TEST_DOOR_SECRET");
      else Deno.env.set("IO_TEST_DOOR_SECRET", previous);
      await Deno.remove(secret);
    }
  },
});

Deno.test({
  name: "sandbox: what Io shares in (its own program) cannot be changed from inside",
  ignore: noWall,
  fn: async () => {
    const program = await folder();
    await Deno.writeTextFile(`${program}/main.ts`, "original");
    const sb = await sandbox([{ host: program, inside: "/opt/io/src" }]);
    // it is there to be read, and both ways of changing it are refused, inside, by name
    const tried = await sh(sb, "cat /opt/io/src/main.ts; echo; echo replaced > /opt/io/src/main.ts; echo new > /opt/io/src/added");
    assertEquals(tried.split("\n")[0], "original");
    assertEquals(tried.split("Read-only file system").length - 1, 2);
    assertEquals(await Deno.readTextFile(`${program}/main.ts`), "original");
    assertEquals([...Deno.readDirSync(program)].map((e) => e.name), ["main.ts"]);
  },
});

Deno.test({
  name: "sandbox: there is none without the launcher, and nothing is started in one that is not prepared",
  ignore: noWall,
  fn: async () => {
    const refused = (make: () => unknown) => {
      try {
        make();
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    };
    const dir = await folder();
    const net = await network();
    // @ts-expect-error leaving the launcher out is a mistake the type checker names
    assert(refused(() => new Bwrap(dir, [])).includes("io-scope"));
    assert(refused(() => new Bwrap(dir, [], "", net)).includes("io-scope"));
    // ...and so is leaving out the network: there is no sandbox on the computer's own
    // @ts-expect-error a sandbox is made in a network of its own
    assert(refused(() => new Bwrap(dir, [], scope)).includes("network of its own"));
    // @ts-expect-error nor is "none" a network
    assert(refused(() => new Bwrap(dir, [], scope, undefined)).includes("network of its own"));
    // @ts-expect-error a network is made with Io's launchers, or not at all
    assert(refused(() => new Net(dir, {})).includes("launchers"));
    assert(refused(() => new Bwrap(dir, [], scope, net).spawn(["true"])).includes("not prepared"));
    // and with it, every process is under it: no new privileges, and its filter on the system calls
    assertEquals((await sh(await sandbox(), "grep -E 'NoNewPrivs|Seccomp:' /proc/self/status")).replace(/\s+/g, " ").trim(), "NoNewPrivs: 1 Seccomp: 2");
  },
});

Deno.test({
  name: "sandbox: the host's abstract sockets (a desktop session's) are out of reach",
  ignore: noWall || noPython,
  fn: async () => {
    const name = `io-probe-${crypto.randomUUID()}`;
    const listener = new Deno.Command("python3", {
      args: [
        "-c",
        `import socket,time\ns=socket.socket(socket.AF_UNIX)\ns.bind('\\0${name}')\ns.listen()\ntime.sleep(5)`,
      ],
    }).spawn();
    await later(300);
    const probe =
      `import socket\ns=socket.socket(socket.AF_UNIX)\ntry:\n  s.connect('\\0${name}'); print('reached')\nexcept OSError as e: print('blocked', e.errno)`;
    // (a sandbox without the launcher, said aloud: only to show what the launcher is for)
    // (the abstract sockets of the computer belong to the computer's network: so this one container is put there, as
    // only the gateway's ever is, to show that the launcher holds by itself)
    const plain = new Bwrap(await folder(), [], UNSCOPED, HOST_NETWORK), scoped = new Bwrap(await folder(), [], scope, HOST_NETWORK);
    await plain.prepare();
    await scoped.prepare();
    const open = await inside(plain, ["python3", "-c", probe]);
    const guarded = await inside(scoped, ["python3", "-c", probe]);
    listener.kill();
    await listener.status;
    assertEquals(open.out.trim(), "reached"); // on the computer's network they are in reach
    assertEquals(guarded.out.trim(), "blocked 1"); // under io-scope: EPERM
    // and a sandbox, in a network of its own, is not where they are at all
    assertEquals((await inside(await sandbox(), ["python3", "-c", probe])).out.trim(), "blocked 111", "nothing listens there: it is another network");
    // Ask for a fresh anonymous session keyring in the short-lived probe. The host's inherited
    // session may already be revoked. io-scope must reject the same keyctl call with EPERM.
    const keys = `import ctypes, platform
l = ctypes.CDLL(None, use_errno=True)
nr = {"x86_64": 250, "aarch64": 219}[platform.machine()]
r = l.syscall(nr, 1, ctypes.c_void_p())  # KEYCTL_JOIN_SESSION_KEYRING, NULL
print("keys", "open" if r >= 0 else ctypes.get_errno())`;
    assertEquals((await inside(plain, ["python3", "-c", keys])).out.trim(), "keys open");
    assertEquals((await inside(scoped, ["python3", "-c", keys])).out.trim(), "keys 1");
  },
});

Deno.test({
  name: "sandbox: system calls are made the computer's own way: any other way ends the program, and the refused calls are refused",
  ignore: noWall || noPython,
  fn: async () => {
    // one call of a family the launcher refuses, by its number (io_uring_register: 427 on both kinds of computer);
    // then, where there is one, a harmless call through the old 32-bit gate, where every number means something else
    const gate = Deno.build.arch !== "x86_64" ? "" : `
m = mmap.mmap(-1, 4096, prot=mmap.PROT_READ | mmap.PROT_WRITE | mmap.PROT_EXEC)
m.write(bytes([0xb8, 20, 0, 0, 0, 0xcd, 0x80, 0xc3]))  # mov eax, 20 (getpid, as 32-bit programs number it); int 0x80; ret
print("gate", ctypes.CFUNCTYPE(ctypes.c_int)(ctypes.addressof(ctypes.c_char.from_buffer(m)))() > 0)`;
    const probe = `import ctypes, mmap, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall(427, -1, 0, 0, 0)
print("io_uring_register", ctypes.get_errno()); sys.stdout.flush()${gate}`;
    const plain = new Bwrap(await folder(), [], UNSCOPED, await network());
    await plain.prepare();
    const open = (await inside(plain, ["python3", "-c", probe])).out, guarded = await sh(await sandbox(), `python3 -c '${probe}'; echo "exit $?"`);
    assert(!open.includes("io_uring_register 38"), "the kernel has no io_uring: nothing to compare with");
    assert(guarded.includes("io_uring_register 38"), "io_uring_register was not answered 'not there'"); // ENOSYS
    // (a computer whose kernel has no such gate has nothing to refuse there)
    if (open.includes("gate True")) assert(!guarded.includes("gate") && guarded.includes("exit 159"), `the 32-bit gate was open: ${guarded}`); // ended by SIGSYS
  },
});

Deno.test({
  name: "sandbox: a process inside cannot make a user namespace of its own",
  ignore: noWall,
  fn: async () => {
    // in one it would have every capability again, over mounts and a network stack of its own
    const out = await sh(await sandbox(), 'unshare -Ur true; echo "exit $?"; unshare -Urn true; echo "exit $?"');
    assertEquals(out.split("\n").filter((l) => l.startsWith("exit")), ["exit 1", "exit 1"]);
    assertEquals(out.split("No space left on device").length - 1, 2); // (how the kernel says "no more of these")
  },
});

Deno.test({
  name: "sandbox: what is kept in memory as files has a size, and /dev takes nothing",
  ignore: noWall,
  fn: async () => {
    const out = await sh(await sandbox(), "df -k --output=size,target / /tmp /dev/shm | tail -n 3; echo x > /dev/io-probe; echo y > /dev/shm/ok && echo z > /dev/null && echo devices-work");
    const sizes = Object.fromEntries(out.split("\n").slice(0, 3).map((l) => l.trim().split(/\s+/).reverse()));
    assertEquals(sizes, { "/": String(256 << 10), "/tmp": String(2048 << 10), "/dev/shm": String(1024 << 10) }); // in KiB
    assert(out.includes("Read-only file system") && out.includes("devices-work"), out);
  },
});

Deno.test({
  name: "sandbox: of the host's /etc/ssl only the certificates everyone may know are inside",
  ignore: noWall,
  fn: async () => {
    const out = await sh(await sandbox(), "ls /etc/ssl; echo --; ls /etc/ssl/certs | wc -l");
    const [names, count] = out.split("--\n");
    // (the folder beside them is where a computer keeps private keys, some for a group to read)
    assert(names.trim().split("\n").every((n) => ["", "certs", "openssl.cnf"].includes(n)), `more of /etc/ssl than certificates: ${names}`);
    const onHost = await Deno.stat("/etc/ssl/certs").then(() => [...Deno.readDirSync("/etc/ssl/certs")].length, () => 0);
    assertEquals(Number(count), onHost);
  },
});

Deno.test({
  name: "sandbox: the folder of Io's sudo helper (/usr/local/libexec/io) is out of sight, and will be when it is made later",
  ignore: noWall,
  fn: async () => {
    // the folder around it on this computer (or, where the helper's installer has yet to make that too, the one above)
    const [dir, hidden] = await Deno.stat("/usr/local/libexec").then(() => ["/usr/local/libexec", "io"], () => ["/usr/local", "libexec"]);
    const out = await sh(await sandbox(), `stat -f -c %T ${dir}; ls -A ${dir}; echo --; ls ${dir}/${hidden}; touch ${dir}/${hidden}`);
    const [seen, tried] = out.split("--\n");
    // inside it is not the host's folder but a small one of the sandbox's own, holding what the host's does except
    // that name: so what is made under that name on the host, now or later, is not there
    assertEquals(seen.trim().split("\n")[0], "tmpfs");
    assertEquals(seen.trim().split("\n").slice(1).sort(), [...Deno.readDirSync(dir)].map((e) => e.name).filter((n) => n !== hidden).sort());
    assert(tried.includes("No such file") && tried.includes("Read-only file system"), tried);
  },
});

Deno.test({
  name: "sandbox: each program has its part of it: the browser's holds neither the agent's home nor the projects, and what it leaves for the agent the agent cannot change",
  ignore: noWall,
  fn: async () => {
    const dir = await folder();
    // as the door builds them: the screen service's part, and the harness's, which sees one folder of the other
    const screen = new Bwrap(dir, [], scope, await network(), { "/root": "screen", "/run/io-screen": "screen-url" });
    const [, left] = await screen.prepare();
    const harness = await sandbox([{ host: left, inside: "/run/io-screen" }], undefined, dir);
    await sh(harness, "echo a token > /root/.agent; echo a project > /work/plan");
    const browser = await sh(screen, "pwd; ls -A /root; ls /work /run/io; echo here > /run/io-screen/url; echo cookies > /root/profile");
    assertEquals(browser.split("\n").slice(0, 2), ["/root", "ls: cannot access '/work': No such file or directory"]);
    assert(browser.includes("cannot access '/run/io'") && !browser.includes(".agent"), browser);
    const agent = await sh(harness, "cat /run/io-screen/url; echo elsewhere > /run/io-screen/url; ls -A /root");
    const [read, refused, home] = agent.split("\n");
    assertEquals([read, home], ["here", ".agent"]);
    assert(refused.includes("/run/io-screen/url: Read-only file system"), refused);
    assertEquals(await Deno.readTextFile(`${dir}/screen/profile`), "cookies\n"); // the browser's own home, on the host
  },
});

// ---- the sandbox's network ----

const until = async (what: () => boolean, ms = 5000) => {
  for (const t0 = Date.now(); !what(); await later(50)) assert(Date.now() - t0 < ms, "it did not come to that in time");
};

Deno.test({
  name: "files: for the agents of other boxes the service is for the shared folder alone: what is in it, by its real name, and no more than it may hold",
  ignore: noWall,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await folder(), net = await network();
    const own = new Bwrap(dir, [], scope, net, { "/root": "root", "/work": "work", [SHARED]: "shared" });
    await own.prepare();
    await sh(own, "mkdir -p /shared/docs; echo hello > /shared/docs/readme.md; echo private > /work/secret; ln -s /usr/bin /shared/out; ln -s /etc/passwd /shared/who");
    // as the door starts it: an account that is shown the shared folder and nothing else of the sandbox
    const guests = new Bwrap(dir, io("files"), scope, net, { [SHARED]: "shared" });
    await guests.prepare();
    const svc = await service(guests, "files", "--allow-net --allow-read --allow-write", ["--work", SHARED, "--root", SHARED, "--most", "65536"], {}, "shared");
    const call = async (path: string, init?: RequestInit) => {
      const r = await fetch(new URL(path, svc.url), { ...init, headers: { authorization: `Bearer ${svc.token}` } });
      return { status: r.status, body: await r.text() };
    };
    const q = (p: string) => encodeURIComponent(p);
    try {
      assertEquals(JSON.parse((await call("/list")).body).map((e: { name: string }) => e.name).sort(), ["docs", "out", "who"]);
      const read = JSON.parse((await call(`/read?path=${q("/shared/docs/readme.md")}`)).body);
      assertEquals(read.text, "hello\n");
      // what is not in the shared folder is none of its: by another path, by dots, or through a link that leads out
      for (const outside of ["/", "/usr", "/etc/passwd", "/shared/../etc/passwd", "/shared/out", "/shared/out/sh", "/shared/who", "/work/secret", "/sharedx"]) {
        assertEquals([(await call(`/list?path=${q(outside)}`)).status, (await call(`/read?path=${q(outside)}`)).status], [403, 403], outside);
      }
      assertEquals((await call(`/write?path=${q("/shared/out/planted")}`, { method: "POST", body: "x" })).status, 403);
      assertEquals((await call(`/write?path=${q("/tmp/planted")}`, { method: "POST", body: "x" })).status, 403);
      // a write lands in it, over the version that was read, as in the projects
      const wrote = await call(`/write?path=${q("/shared/docs/readme.md")}&rev=${read.rev}`, { method: "POST", body: "hello, and thanks\n" });
      assertEquals(wrote.status, 200);
      assertEquals(await sh(own, "cat /shared/docs/readme.md"), "hello, and thanks\n");
      assertEquals((await call(`/write?path=${q("/shared/docs/readme.md")}&rev=${read.rev}`, { method: "POST", body: "late" })).status, 409);
      // And the folder holds no more than its measure, which counts every file and folder for something (4,096)
      // beside its bytes: so far two folders' worth of links, a folder and a file, 16,421 in all of 65,536.
      const full = await call(`/write?path=${q("/shared/big.txt")}`, { method: "POST", body: "x".repeat(60000) });
      assertEquals([full.status, full.body], [507, "the shared folder is full"]);
      assertEquals((await call(`/write?path=${q("/shared/small.txt")}`, { method: "POST", body: "x".repeat(1000) })).status, 200);
      assertEquals((await call(`/write?path=${q("/shared/more.txt")}`, { method: "POST", body: "x".repeat(45000) })).status, 507);
      // a file in folders that are not there yet is counted with them: three folders and the file, 16,385, fit; one byte in ten more folders does not
      assertEquals((await call(`/write?path=${q("/shared/a/b/c/one.txt")}`, { method: "POST", body: "1" })).status, 200);
      assertEquals((await call(`/write?path=${q("/shared/d/e/f/g/h/i/j/k/l/m/one.txt")}`, { method: "POST", body: "1" })).status, 507);
      assertEquals((await sh(own, "ls /shared | tr '\\n' ' '")).trim(), "a docs out small.txt who", "and nothing of what was refused was made");
      // A path is not a way to make folders without end: more than 32 steps down is no path in the folder, said
      // at once and for reading as for writing.
      const far = `/shared/${"x/".repeat(33)}f.txt`;
      for (const r of [await call(`/write?path=${q(far)}`, { method: "POST", body: "1" }), await call(`/read?path=${q(far)}`), await call(`/list?path=${q(far)}`)]) {
        assertEquals([r.status, r.body], [400, "that is too far down in the shared folder: 32 steps at most"]);
      }
      // Writes under way together: a few wait, and one more is told at once that the folder is busy (it is not
      // kept: whoever asks without end fills no queue). None of them finds room that only another has: what was
      // taken is what fits. So far 37,902 are held; each of these adds 4,796, so five more fit and no sixth.
      const together = await Promise.all(Array.from({ length: 12 }, (_, i) => call(`/write?path=${q(`/shared/t${i}.txt`)}`, { method: "POST", body: "x".repeat(700) })));
      const said = (status: number) => together.filter((r) => r.status === status).length;
      assertEquals(said(200) + said(503) + said(507), 12, together.map((r) => `${r.status} ${r.body}`).join("; "));
      assert(said(200) >= 1 && said(200) <= 5 && said(503) >= 1, `${said(200)} written, ${said(503)} told the folder is busy, ${said(507)} told it is full`);
      assert(together.filter((r) => r.status === 503).every((r) => r.body === "the shared folder is busy with other writes: ask again"));
      let more = 0;
      while ((await call(`/write?path=${q(`/shared/u${more}.txt`)}`, { method: "POST", body: "x".repeat(700) })).status === 200) more++;
      assertEquals(said(200) + more, 5, "the measure holds for writes one after another and together alike");
      // (it runs as the account: nothing of the root's is in its container to begin with)
      assertEquals((await call(`/read?path=${q("/work/secret")}`)).status, 403);
    } finally {
      await svc.stop();
    }
  },
});

Deno.test({
  name: "box: an invited agent of another box has the shared folder through the box and Io's files service for that folder: it lists, reads and writes there, and nowhere else",
  ignore: noWall,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await folder(), net = await network();
    const own = new Bwrap(dir, [], scope, net, { "/root": "root", "/work": "work", [SHARED]: "shared" });
    await own.prepare();
    await sh(own, "echo 'the plan, for scout' > /shared/plan.md; echo private > /work/secret");
    const guests = new Bwrap(dir, io("files"), scope, net, { [SHARED]: "shared" });
    await guests.prepare();
    const svc = await service(guests, "files", "--allow-net --allow-read --allow-write", ["--work", SHARED, "--root", SHARED, "--most", String(1 << 20)], {}, "shared");
    const { box, logs, device, open } = await memoryBox();
    try {
      // (the daemon is told where the shared folder's service listens, as the door tells it)
      box.inside.at("shared", svc.url.href);
      const me = await device(), c = await open(me), friend = await generate();
      await c.invite({ id: (await generate()).id, key: friend.pub }, "scout");
      await later(50);
      const g = await open(friend, { guest: true });
      // the box's own agent put a file there for it: the guest finds it, reads it, and answers with one of its own
      assertEquals((await g.files("list", "/shared") as { name: string }[]).map((e) => e.name), ["plan.md"]);
      const plan = await g.files("read", "/shared/plan.md") as { text: string; rev: string };
      assertEquals(plan.text, "the plan, for scout\n");
      await g.files("write", "/shared/from-scout.md", "read it; two remarks");
      assertEquals(await sh(own, "cat /shared/from-scout.md"), "read it; two remarks");
      await g.files("write", "/shared/plan.md", "the plan, with scout's remarks\n", plan.rev);
      assertEquals(await Deno.readTextFile(`${dir}/shared/plan.md`), "the plan, with scout's remarks\n");
      // and that is all a guest has of the sandbox: not the projects, by any path, nor anything out of the folder
      for (const path of ["/work/secret", "/work", "/", "/shared/../work/secret", "/root"]) {
        let said = "";
        await g.files(path.endsWith("secret") ? "read" : "list", path).catch((e) => said = (e as Error).message);
        assert(said.includes("shared folder"), `${path}: ${said}`);
      }
      let planted = "";
      await g.files("write", "/work/planted", "x").catch((e) => planted = (e as Error).message);
      assert(planted.includes("a guest has the shared folder") && !await Deno.stat(`${dir}/work/planted`).then(() => true, () => false));
      g.close();
      c.close();
    } finally {
      box.close();
      await logs.close();
      await svc.stop();
    }
  },
});

Deno.test({
  name: "sandbox: its network is its own: the computer's loopback is not in it, names are asked at its own address for them, and nothing inside can change any of that",
  ignore: noWall || noPython,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // a service on the computer's own loopback, as a model server or a database of the person's would be
    const host = Deno.listen({ hostname: "127.0.0.1", port: 0 }), port = (host.addr as Deno.NetAddr).port;
    let called = 0;
    void (async () => {
      for await (const c of host) (called++, c.close());
    })().catch(() => {});
    try {
      const out = await sh(await sandbox(), `
/usr/sbin/ip -br addr | awk '{print $1, $3}'
/usr/sbin/ip route | head -n 1 | cut -d' ' -f1
python3 -c '
import socket
s = socket.socket(); s.settimeout(3)
try:
    s.connect(("127.0.0.1", ${port})); print("reached the computer")
except OSError as e: print("its own loopback:", e.errno)
s = socket.socket(); s.settimeout(3)
try:
    s.connect(("93.184.216.34", 80)); s.send(b"x"); print("with no gateway:", s.recv(10))
except OSError as e: print("with no gateway:", e.errno)
'
/usr/sbin/nft flush ruleset 2>&1 | head -n 1
/usr/sbin/ip route del default 2>&1 | head -n 1
/usr/sbin/ip addr add 192.168.77.1/24 dev lo 2>&1 | head -n 1
grep nameserver /etc/resolv.conf`);
      const lines = out.trim().split("\n");
      assert(lines.includes("lo 127.0.0.1/8"), out);
      assert(lines.includes("default"), `everything has a way to be turned on: ${out}`);
      assert(lines.includes("its own loopback: 111"), `nothing of the computer's listens in there: ${out}`);
      assertEquals(called, 0, "the computer's service was not called");
      assert(/with no gateway: (104|b'')/.test(out), `a connection out leads to the gateway's socket, and nowhere when nobody is there: ${out}`);
      assertEquals(lines.filter((l) => l.includes("Operation not permitted")).length, 3, `the rules, the route and the addresses are not the sandbox's to change: ${out}`);
      assert(lines.includes(`nameserver ${INSIDE.names}`), out);
    } finally {
      host.close();
    }
  },
});

Deno.test({
  name: "sandbox: what it reaches is what the gateway lets it: a name and a page from the internet, and neither the local network, nor an address that is nobody's, nor anything that is not a connection",
  ignore: noWall || noPython,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const net = await network(), dialed: string[] = [], refused: string[] = [];
    const internet = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => new Response(`the internet, asked for ${new URL(req.url).pathname} at ${req.headers.get("host")}`));
    // the computer's resolver, over TCP: every name is at 93.184.216.34, and has no other kind of address
    const names = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    void (async () => {
      for await (const c of names) {
        void (async () => {
          const buf = new Uint8Array(4096), n = (await c.read(buf))!, q = buf.subarray(2, n), type = (q[q.length - 4] << 8) | q[q.length - 3];
          const a = type === 1 ? [0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34] : [];
          const out = new Uint8Array([...q.subarray(0, 2), 0x81, 0x80, 0, 1, 0, a.length ? 1 : 0, 0, 0, 0, 0, ...q.subarray(12), ...a]);
          await c.write(new Uint8Array([out.length >> 8, out.length & 255, ...out]));
          c.close();
        })().catch(() => {});
      }
    })().catch(() => {});
    const gateway = new Gateway({
      names: { hostname: "127.0.0.1", port: (names.addr as Deno.NetAddr).port },
      dial: (ip, port) => (dialed.push(`${ip}:${port}`), { hostname: "127.0.0.1", port: internet.addr.port }),
      log: (line) => refused.push(line),
    });
    const served = gateway.serve(`${net.dir}/gateway.sock`, "sandbox");
    try {
      const out = await sh(await sandbox(), `python3 -c '
import socket, urllib.request
print("the name is at", socket.gethostbyname("io.example"))
print(urllib.request.urlopen("http://io.example:8080/hello", timeout=8).read().decode())
for at in [("192.168.1.1", 80), ("10.1.2.3", 22), ("169.254.169.254", 80), ("203.0.113.9", 80)]:
    s = socket.socket(); s.settimeout(3)
    try:
        s.connect(at); s.send(b"x"); print(at[0], "said", s.recv(10))
    except OSError as e: print(at[0], "error", e.errno)
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.settimeout(2)
try:
    u.sendto(b"x", ("93.184.216.34", 123)); print("udp said", u.recv(10))
except OSError as e: print("udp error", e.errno)
s6 = socket.socket(socket.AF_INET6); s6.settimeout(2)
try:
    s6.connect(("2606:2800:220:1:248:1893:25c8:1946", 80)); print("ipv6 connected")
except OSError as e: print("ipv6 error", e.errno)
'`);
      assert(out.includes("the name is at 93.184.216.34"), out);
      assert(out.includes("the internet, asked for /hello at io.example:8080"), out);
      assertEquals(dialed, ["93.184.216.34:8080"], "the one connection the gateway made");
      for (const no of ["192.168.1.1", "10.1.2.3", "169.254.169.254", "203.0.113.9"]) {
        assert(new RegExp(`${no.replaceAll(".", "\\.")} (error 104|said b'')`).test(out), `${no}: ${out}`);
        assert(refused.some((l) => l.includes(`refused ${no} port`)), `${no} was refused in words: ${refused}`);
      }
      // what is not a TCP connection or a question about a name does not leave at all: the kernel says so at once
      // (EPERM, or "the network cannot be reached": never a timeout, and never an answer)
      assert(/^udp error (1|101|111|113)$/m.test(out) && /^ipv6 error (1|101|111|113)$/m.test(out), out);
    } finally {
      served.close();
      await gateway.close();
      names.close();
      await internet.shutdown();
      await Deno.remove(`${net.dir}/gateway.sock`).catch(() => {});
    }
  },
});

Deno.test({
  name: "sandbox: a program inside that the box talks to is reached through the socket the wall makes for it, and no other way; a socket made anew leads to the new place only",
  ignore: noWall || noPython,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const net = await network(), sb = await sandbox();
    const child = sb.spawn(["sh", "-c", "mkdir -p /tmp/a /tmp/b; echo first > /tmp/a/x; echo second > /tmp/b/x; (cd /tmp/a && python3 -m http.server 7711 --bind 127.0.0.1) & cd /tmp/b && exec python3 -m http.server 7722 --bind 127.0.0.1"], { stdout: "null" });
    try {
      // (asked as the box asks: through the socket, in the words a server on its own address expects)
      const get = async (path: string) => {
        const at = new Attachment("probe", `unix:${path}?at=127.0.0.1:7711&token=none`);
        try {
          return new TextDecoder().decode((await at.call("/x", { ms: 3000 })).body);
        } catch (e) {
          return `no answer (${(e as Error).message})`;
        } finally {
          at.end();
        }
      };
      const path = await net.bridge("probe", 7711);
      for (let i = 0; i < 40 && (await get(path)).trim() !== "first"; i++) await later(200);
      assertEquals((await get(path)).trim(), "first", "through the wall's socket");
      assertEquals(path, `${net.reach}/probe.sock`);
      assert(net.reach !== net.dir, "where the box reaches services is not where the way out is");
      // from the computer's own loopback there is nothing at that port: it is another network
      const direct = await Deno.connect({ hostname: "127.0.0.1", port: 7711 }).then((c) => (c.close(), "connected"), (e) => e.name);
      assertEquals(direct, "ConnectionRefused");
      // the same name again, for another port: the socket leads there from now on
      assertEquals(await net.bridge("probe", 7722), path);
      for (let i = 0; i < 40 && (await get(path)).trim() !== "second"; i++) await later(200);
      assertEquals((await get(path)).trim(), "second");
      // A caller that hangs up altogether gives its place in the network back at once, whatever the service is
      // doing: here one that takes connections and never says a word. (Kept until the service ended them, such
      // places ran out: an invited agent's abandoned requests took the whole sandbox's network with them.)
      const quiet = sb.spawn(["python3", "-c", "import socket\ns = socket.socket()\ns.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\ns.bind(('127.0.0.1', 7733))\ns.listen(128)\nprint('up', flush=True)\nheld = []\nwhile True:\n    held.append(s.accept()[0])\n"]);
      try {
        await quiet.stdout.getReader().read();
        await net.bridge("probe", 7733);
        // (the helper's processes, counted from outside: itself, and one for each connection under way)
        const places = async () => {
          const rows = new TextDecoder().decode((await new Deno.Command("ps", { args: ["-e", "-o", "pid=,ppid=,comm="] }).output()).stdout).trim().split("\n").map((l) => l.trim().split(/\s+/));
          const under = new Set([String(net.pid)]);
          for (let grew = true; grew;) {
            grew = false;
            for (const [pid, parent] of rows) if (under.has(parent) && !under.has(pid)) (under.add(pid), grew = true);
          }
          return rows.filter(([pid, , comm]) => under.has(pid) && comm === "io-net").length;
        };
        const idle = await places();
        const calls = await Promise.all(Array.from({ length: 24 }, () => Deno.connect({ transport: "unix", path })));
        for (const c of calls) await c.write(new Uint8Array([1]));
        for (let i = 0; i < 40 && await places() < idle + 24; i++) await later(100);
        assertEquals(await places(), idle + 24, "each call under way has a place");
        for (const c of calls) c.close();
        // (each helper sees its caller hang up at once and ends; the wall's helper counts it free when it next looks,
        // within a second. A computer under heavy load can take longer to get there, so the wait is generous, and if
        // a helper is left, what it is doing is said: still running in a system call is a bug, a zombie is not)
        for (let i = 0; i < 150 && await places() > idle; i++) await later(100);
        const left = await places();
        if (left !== idle) {
          // (what each of this network's helpers is, and what each of its sockets still has at the other end)
          const out = async (cmd: string, args: string[]) => new TextDecoder().decode((await new Deno.Command(cmd, { args }).output()).stdout);
          const rows = (await out("ps", ["-e", "-o", "pid=,ppid=,stat=,wchan:32=,etime=,comm="])).split("\n").map((l) => l.trim());
          const tree = new Set([String(net.pid)]);
          for (let grew = true; grew;) {
            grew = false;
            for (const r of rows) {
              const [pid, parent] = r.split(/\s+/);
              if (tree.has(parent) && !tree.has(pid)) (tree.add(pid), grew = true);
            }
          }
          const sockets = (await out("ss", ["-xpnae"])) + (await out("ss", ["-tpnae"]));
          const said = await Promise.all(rows.filter((r) => tree.has(r.split(/\s+/)[0]) && / io-net$/.test(r)).map(async (r) => {
            const pid = r.split(/\s+/)[0];
            const fds = (await out("ls", ["-l", `/proc/${pid}/fd`])).split("\n").flatMap((l) => l.includes(" -> ") ? [l.split(/\s+/).slice(-3).join(" ")] : []).join(", ");
            const its = sockets.split("\n").filter((l) => l.includes(`pid=${pid},`)).map((l) => `    ${l.replace(/\s+/g, " ").trim()}`);
            return [`  ${r}`, `    fds: ${fds}`, ...its].join("\n");
          }));
          throw new Error(`and gives it back when its caller hangs up, though the service never answered: ${left} helpers, ${idle} expected\n${said.join("\n")}`);
        }
        // ...and so does one that hangs up while what it said is still on its way to a service that never takes it
        // (the helper is waiting to give the service a piece, and watches the caller meanwhile)
        const loud = await Deno.connect({ transport: "unix", path });
        const flood = loud.write(new Uint8Array(32 << 20)).catch(() => {});
        for (let i = 0; i < 40 && await places() < idle + 1; i++) await later(100);
        assertEquals(await places(), idle + 1, "the call under way has a place");
        await later(500);
        loud.close();
        await flood;
        for (let i = 0; i < 150 && await places() > idle; i++) await later(100);
        assertEquals(await places(), idle, "and gives it back when its caller hangs up in the middle of what it says to a service that does not read");
      } finally {
        quiet.kill("SIGKILL");
        await quiet.status;
      }
      net.unbridge("probe");
      await until(() => {
        try {
          Deno.statSync(path);
          return false;
        } catch {
          return true;
        }
      });
      assert((await get(path)).startsWith("no answer"), "taken away, it leads nowhere");
      // only a service's name and a port are taken
      for (const [name, port] of [["Probe", 7711], ["../x", 7711], ["probe", 0], ["probe", 70000], ["", 7711]] as const) {
        assert(await net.bridge(name, port).then(() => false, () => true), `${name} ${port}`);
      }
    } finally {
      child.kill();
      await child.status;
    }
  },
});

Deno.test({
  name: "sandbox: a network that cannot be made anew is tried again for as long as it takes, also when a try fails before there is anything to watch",
  ignore: noWall,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // (bubblewrap by a name of this test's own, so that it can be taken away and put back)
    const at = await folder(), bwrap = `${at}/bwrap`, real = await Deno.realPath("/usr/bin/bwrap");
    await Deno.symlink(real, bwrap);
    // one that cannot be made at the start is whoever starts it's to hear of, at once
    const none = new Net(`${at}/none`, { ...tools, bwrap: `${at}/no-such-program` });
    let failed = "";
    await none.start().catch((e) => failed = (e as Error).message);
    none.stop();
    assert(failed.length > 0, "a first try that fails is said");
    const net = new Net(`${at}/n`, { ...tools, bwrap });
    await net.start();
    nets.push(net);
    const first = net.pid!;
    // its helper stops, and for a while no new one can even be started (nothing to watch end: the try itself fails)
    await Deno.remove(bwrap);
    Deno.kill(first, "SIGKILL");
    await until(() => net.pid === undefined);
    await new Promise((r) => setTimeout(r, 2500)); // (at least one try has failed by now)
    assertEquals(net.pid, undefined);
    await Deno.symlink(real, bwrap);
    await until(() => net.pid !== undefined, 20_000);
    assert(net.pid !== first);
    const sb = await sandbox([], undefined, undefined, net);
    assert((await sh(sb, "/usr/sbin/ip route | head -n 1")).startsWith("default"), "and it is set up like the first");
    net.stop();
  },
});

Deno.test({
  name: "sandbox: when the helper of a network stops, whoever started programs in it is told, nothing is started in it meanwhile, and a new one is made and set up like the first",
  ignore: noWall,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const at = await folder(), net = new Net(`${at}/n`, tools, { reach: `${at}/r` });
    await net.start();
    nets.push(net);
    const sb = await sandbox([], undefined, undefined, net);
    assert((await sh(sb, "/usr/sbin/ip route | head -n 1")).startsWith("default"));
    let told = 0;
    net.whenDown(() => told++);
    const first = net.pid!;
    Deno.kill(first, "SIGKILL");
    await until(() => told === 1);
    let refused = "";
    try {
      sb.spawn(["true"]);
    } catch (e) {
      refused = (e as Error).message;
    }
    assert(refused.includes("not up"), "nothing is started in a network that is gone");
    assert(await net.bridge("probe", 7711).then(() => false, () => true));
    await until(() => net.pid !== undefined, 8000);
    assert(net.pid !== first);
    assert((await sh(sb, "/usr/sbin/ip route | head -n 1")).startsWith("default"), "the new network has its way out turned as the first had");
    net.stop();
    await until(() => net.pid === undefined);
    await later(1300); // (stopped: it is not made again)
    assertEquals(net.pid, undefined);
  },
});

// ---- Io's programs inside: started as the door starts them, asked as the box asks them ----

/** Io's own files as the door shares them in: the runtime and single programs, read-only. */
const io = (...names: string[]): Share[] =>
  [{ host: Deno.execPath(), inside: "/opt/io/deno" }].concat([...new Set([...names, "env"])].map((n) => ({ host: here(`../src/inside/${n}.ts`), inside: `/opt/io/${n}.ts` })));

/** One of them running in a sandbox: where it listens (as it printed), what it said beside that, and a way to stop it. */
async function service(sb: Bwrap, name: string, perms: string, args: string[] = [], env: Record<string, string> = {}, as = name) {
  const argv = ["/opt/io/deno", "run", "--quiet", ...perms.split(" "), `/opt/io/${name}.ts`, "--host", "127.0.0.1", "--port", "0", ...args];
  const child = sb.spawn(argv, { env: { DENO_NO_UPDATE_CHECK: "1", ...env } });
  let errors = "";
  const heard = (async () => {
    for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) errors += chunk;
  })();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let said = "";
  while (!said.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`${name} stopped before it said where it listens: ${(await heard, errors)}`);
    said += value;
  }
  // It listens on the sandbox's own loopback, where nothing outside can call. The wall makes a Unix socket that leads
  // there, as it does for the box; and so that a test can speak to it as to any address, a listener on the test's
  // own loopback passes each connection on to that socket.
  const printed = new URL(said.match(/http\S+/)![0]);
  const socket = await (await network()).bridge(as, +printed.port);
  const front = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  void (async () => {
    for await (const conn of front) {
      void (async () => {
        const to = await Deno.connect({ transport: "unix", path: socket });
        const one = (a: Deno.Conn, b: Deno.Conn) => a.readable.pipeTo(b.writable, { preventClose: true }).catch(() => {}).finally(() => (b as Deno.TcpConn).closeWrite().catch(() => {}));
        await Promise.all([one(conn, to), one(to, conn)]);
        for (const c of [conn, to]) {
          try {
            c.close();
          } catch { /* closed */ }
        }
      })().catch(() => conn.close());
    }
  })().catch(() => {});
  const url = new URL(printed.href);
  url.port = String((front.addr as Deno.NetAddr).port);
  return {
    url,
    /** Where it listens inside, as it printed it. */
    printed,
    token: url.searchParams.get("token")!,
    /** Its error output, whole, once it has stopped by itself. */
    last: async () => (await child.status, await heard, errors),
    stop: async () => {
      front.close();
      child.kill();
      await child.status;
      await heard;
    },
  };
}

Deno.test({
  name: "files: text is shown exactly or not at all, a save of what was read changes no byte, and too much is not taken",
  ignore: noWall,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await folder(), sb = await sandbox(io("files"), undefined, dir);
    const svc = await service(sb, "files", "--allow-net --allow-read --allow-write");
    const call = async (op: string, path: string, body?: BodyInit, rev?: string) => {
      const q = new URLSearchParams({ path, ...(rev === undefined ? {} : { rev }) });
      const r = await fetch(`${svc.url.origin}/${op}?${q}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${svc.token}` }, body });
      return { status: r.status, said: await r.text() };
    };
    // a mark at the start of a file is part of it: shown, and still there after a save of what was shown
    const marked = [0xef, 0xbb, 0xbf, 0x68, 0x69];
    await Deno.writeFile(`${dir}/work/marked.txt`, new Uint8Array(marked));
    const read = JSON.parse((await call("read", "/work/marked.txt")).said);
    assertEquals(read.text, "\ufeffhi");
    assertEquals((await call("write", "/work/marked.txt", read.text, read.rev)).status, 200);
    assertEquals([...await Deno.readFile(`${dir}/work/marked.txt`)], marked);
    // bytes that are not UTF-8 are not shown as something else (a save would then write that something else)
    await Deno.writeFile(`${dir}/work/latin1.txt`, new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
    const not = await call("read", "/work/latin1.txt");
    assertEquals([not.status, not.said], [415, "not text (UTF-8): it cannot be shown here"]);
    // a file too large to show is refused before it is read, and so is a save of that size
    await Deno.writeFile(`${dir}/work/big.bin`, new Uint8Array(5 << 20));
    assertEquals((await call("read", "/work/big.bin")).status, 413);
    assertEquals((await call("write", "/work/new.txt", new Uint8Array(5 << 20), "")).status, 413);
    assertEquals([...Deno.readDirSync(`${dir}/work`)].map((e) => e.name).sort(), ["big.bin", "latin1.txt", "marked.txt"]);
    await svc.stop();
  },
});

Deno.test({
  name: "files: a new file in the projects folder gets its folder made, and only there; two spellings of one new file are one file",
  ignore: noWall,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await folder(), sb = await sandbox(io("files"), undefined, dir);
    const svc = await service(sb, "files", "--allow-net --allow-read --allow-write");
    const write = async (path: string, text: string) => {
      const r = await fetch(`${svc.url.origin}/write?${new URLSearchParams({ path, rev: "" })}`, { method: "POST", headers: { authorization: `Bearer ${svc.token}` }, body: text });
      await r.body?.cancel();
      return r.status;
    };
    const there = (p: string) => Deno.lstat(`${dir}/${p}`).then(() => true, () => false);
    // what a device attaches lands in /work/uploads, which nothing else makes: the first one makes it
    assertEquals(await write("/work/uploads/notes.txt", "attached"), 200);
    assertEquals(await Deno.readTextFile(`${dir}/work/uploads/notes.txt`), "attached");
    // elsewhere a file is written where its folder is, or not at all: by its name, and by where a link leads
    assertEquals(await write("/root/nowhere/x.txt", "x"), 400);
    await Deno.symlink("/root", `${dir}/work/out`);
    assertEquals(await write("/work/out/sub/x.txt", "x"), 400);
    assertEquals([await there("root/nowhere"), await there("root/sub")], [false, false]);
    // one new file under three names, a dozen writers at once: one of them makes it, the others are told it is there
    await Deno.mkdir(`${dir}/work/a`);
    const names = ["/work/a/new.txt", "/work/a/../a/new.txt", "/work/./a/new.txt"];
    const dozen = await Promise.all(Array.from({ length: 12 }, (_, i) => write(names[i % 3], `writer ${i}`)));
    assertEquals(dozen.toSorted(), [200, ...Array(11).fill(409)]);
    // a link that points at nothing is somebody's too: no file is put in its place
    await Deno.symlink("/work/not-yet", `${dir}/work/latest`);
    assertEquals(await write("/work/latest", "x"), 400);
    assert((await Deno.lstat(`${dir}/work/latest`)).isSymlink && !await there("work/not-yet"));
    await svc.stop();
  },
});

/** A WebSocket's other end by hand, so that the test decides when to read: how much text came, and how it closed. */
async function rawSocket(url: URL, query: string) {
  const conn = await Deno.connect({ hostname: url.hostname, port: +url.port });
  const head = `GET /?${query} HTTP/1.1\r\nHost: ${url.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";
  await conn.write(new TextEncoder().encode(head));
  let chunk = new Uint8Array(0), at = 0;
  const next = async (n: number): Promise<Uint8Array> => { // exactly the next n bytes
    const out = new Uint8Array(n);
    for (let got = 0; got < n;) {
      if (at === chunk.length) {
        const buf = new Uint8Array(1 << 16), read = await conn.read(buf);
        if (read === null) throw new Error("the connection ended in the middle of a frame");
        [chunk, at] = [buf.subarray(0, read), 0];
      }
      const take = Math.min(n - got, chunk.length - at);
      out.set(chunk.subarray(at, at + take), got);
      [at, got] = [at + take, got + take];
    }
    return out;
  };
  return async (): Promise<{ text: number; closed: string }> => {
    for (let seen = ""; !seen.endsWith("\r\n\r\n");) seen += String.fromCharCode((await next(1))[0]);
    for (let text = 0;;) { // the server's frames: a kind, a length in one of three sizes, then that many bytes
      const [kind, short] = await next(2);
      const length = (short & 127) === 126 ? new DataView((await next(2)).buffer).getUint16(0)
        : (short & 127) === 127 ? Number(new DataView((await next(8)).buffer).getBigUint64(0)) : short & 127;
      const data = await next(length);
      if ((kind & 15) <= 1) text += length;
      if ((kind & 15) === 8) return (conn.close(), { text, closed: `${(data[0] << 8) | data[1]} ${new TextDecoder().decode(data.subarray(2))}` });
    }
  };
}

Deno.test({
  name: "term: input a program does not read ends the terminal, and output nobody takes waits in the program: none is held without end, none is lost",
  ignore: noWall,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await folder(), sb = await sandbox(io("term"), undefined, dir);
    const svc = await service(sb, "term", "--allow-net --allow-run --allow-env");
    const query = (cmd: string) => `token=${svc.token}&cmd=${encodeURIComponent(cmd)}`;
    const there = (p: string) => Deno.stat(`${dir}/work/${p}`).then(() => true, () => false);
    // a program that takes no input, and more pasted into it at once than may wait for it
    const ws = new WebSocket(`ws://${svc.url.host}/?${query("trap 'echo hung up > /work/hup' HUP; sleep 30 & wait")}`);
    const closed = new Promise<string>((done) => ws.onclose = (ev) => done(`${ev.code} ${ev.reason}`));
    await new Promise((r) => ws.onopen = r);
    for (let i = 0; i < 24; i++) ws.send("x".repeat(1 << 16));
    assertEquals(await closed, "4408 more input than the program takes");
    for (let i = 0; i < 50 && !await there("hup"); i++) await later(100);
    assert(await there("hup"), "the program was left running");
    // a program with much to say, and a box that takes nothing for a while: more than the connection itself can hold
    const tcp = async (way: string) => Number((await proc(`sys/net/ipv4/tcp_${way}mem`)).trim().split(/\s+/)[2]) || 8 << 20;
    const total = 2 * (await tcp("r") + await tcp("w")) + (16 << 20);
    const drain = await rawSocket(svc.url, query(`head -c ${total} /dev/zero | tr '\\0' y; echo over > /work/over`));
    await later(2000);
    assert(!await there("over"), "the program ran on: all it said is held somewhere");
    assertEquals(await drain(), { text: total, closed: "1000 exit 0" });
    assert(await there("over"));
    await svc.stop();
  },
});
