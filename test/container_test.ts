// The daemon's container, as the runbook builds it (demo/box.sh `contained`, §14): what the one process strangers
// reach is given, looked at from inside by a program that asks for everything. The runtime's own permissions say the
// same; this holds whatever they come to.
import { assert, assertEquals } from "./assert.ts";

const here = (p: string) => new URL(p, import.meta.url).pathname;
const repo = here("..").replace(/\/$/, "");

async function runs(...cmd: string[]): Promise<boolean> {
  try {
    return (await new Deno.Command(cmd[0], { args: cmd.slice(1), stdout: "null", stderr: "null" }).output()).success;
  } catch {
    return false;
  }
}
// (a workspace is a machine: its files (tools/vm-fetch.sh, named by IO_VM or vm/ in the repository) and /dev/kvm)
const kit = Deno.env.get("IO_VM") ?? new URL("../vm", import.meta.url).pathname;
const noMachine = !(await new Deno.Command("/bin/sh", { args: ["-c", "test -r /dev/kvm && test -w /dev/kvm"] }).output()).success ||
  !await Deno.stat(`${kit}/image.raw`).then(() => true, () => false);
const noWall = !await runs("/usr/bin/bwrap", "--version") || !await runs(here("../tools/io-scope"), "true") || !await runs("/usr/bin/python3", "-c", "0") ||
  !await runs("/bin/sh", "-c", `test -x ${here("../tools/io-net")}`);

/** What the probe finds inside. */
interface Seen {
  uid: number;
  env: string[];
  box: string[];
  there: Record<string, boolean>;
  home: string[];
  writes: Record<string, string>;
  abstract: string;
  signal: string;
  door: string;
  npm: string[];
  links: string[];
  loopback: string;
  out: string;
  names: string;
  hosts: string[];
  userns: string;
}

// (python: it is in every container that holds /usr, and reaches an abstract socket in one line)
const PROBE = `
import json, os, signal, socket, sys
m, home, name, outside, src, port = sys.argv[1:7]
def tried(f):
    try:
        f(); return "done"
    except OSError as e:
        return e.__class__.__name__
def dial(address):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(3); s.connect(address); s.close()
def write(path):
    open(path, "w").close(); os.remove(path)
def call(host, port):
    s = socket.socket(); s.settimeout(3); s.connect((host, port)); s.send(b"x")
    if not s.recv(1): raise ConnectionAbortedError()
print(json.dumps({
    "uid": os.getuid(),
    "env": sorted(k for k in os.environ if k not in ("LC_CTYPE", "PWD")),
    "box": sorted(os.listdir(m)),
    "there": {p: os.path.lexists(os.path.join(m, p)) for p in ("root.key", "box.pub", "door", "sandbox", "visits", "console.seen", "box/box.key", "run/door.sock")},
    "home": sorted(os.listdir(home)) if os.path.isdir(home) else [],
    "writes": {p: tried(lambda p=p: write(p)) for p in (m + "/box/probe", m + "/agents/probe", m + "/run/probe", src + "/probe", "/usr/probe")},
    "abstract": tried(lambda: dial("\\0" + name)),
    "signal": tried(lambda: os.kill(int(outside), 0)),
    "door": tried(lambda: dial(m + "/run/door.sock")),
    "npm": sorted(os.listdir(m + "/box/.deno/npm/registry.npmjs.org")),
    "links": sorted(n for _, n in socket.if_nameindex()),
    "loopback": tried(lambda: call("127.0.0.1", int(port))),
    "out": tried(lambda: call("93.184.216.34", 80)),
    "names": open("/etc/resolv.conf").read().splitlines()[0],
    "hosts": open("/etc/hosts").read().split(),
    "userns": tried(lambda: os.unshare(os.CLONE_NEWUSER)),
}))
`;

Deno.test({
  name: "container: the daemon is given its own folder, the door's socket and a network of its own; not the computer's key, the door's folder, the person's home, the computer's network or anyone to signal",
  ignore: noWall,
  fn: async () => {
    // (a short path: the box's sockets live under it)
    const dir = await Deno.makeTempDir({ prefix: "io-c-" }), m = `${dir}/m`, deno = Deno.execPath();
    const env = { DENO: deno, DENO_DIR: Deno.env.get("DENO_DIR") ?? "", PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin", HOME: Deno.env.get("HOME") ?? "" };
    const home = env.HOME || "/nonexistent";
    // the person's side of things, as the daemon must not find them: a door's socket that answers, and an abstract
    // socket (the desktop's are such) that anyone on the computer's network can otherwise reach
    const name = `io-container-test-${Deno.pid}`;
    const outside = new Deno.Command("/usr/bin/python3", {
      args: ["-c", `import socket,sys,time\ns=socket.socket(socket.AF_UNIX);s.bind("\\0${name}");s.listen(4)\nprint("ready",flush=True)\ntime.sleep(60)`],
      stdout: "piped",
      stderr: "null",
    }).spawn();
    let door: Deno.Listener | undefined;
    // a service on the computer's own loopback, as the person's own programs have them
    const service = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    let called = 0;
    void (async () => {
      for await (const c of service) (called++, c.close());
    })().catch(() => {});
    try {
      const made = await new Deno.Command(deno, {
        args: ["run", "--quiet", `--allow-read=${dir}`, `--allow-write=${dir}`, "--allow-env=HOME", "src/main.ts", "init", "--dir", m, "--relay", "http://127.0.0.1:1"],
        cwd: repo,
        env,
        clearEnv: true,
        stdout: "null",
        stderr: "piped",
      }).output();
      assert(made.success, new TextDecoder().decode(made.stderr));
      const reader = outside.stdout.getReader();
      assert(new TextDecoder().decode((await reader.read()).value).includes("ready"));
      reader.releaseLock();
      door = Deno.listen({ transport: "unix", path: `${m}/run/door.sock` });
      void (async () => {
        for await (const c of door!) c.close();
      })().catch(() => {});
      // the control: from out here the abstract socket answers (so a refusal inside is the container's doing)
      assert(await runs("/usr/bin/python3", "-c", `import socket\ns=socket.socket(socket.AF_UNIX);s.connect("\\0${name}")`), "the abstract socket of this test does not answer");

      const out = await new Deno.Command("/bin/sh", {
        args: ["demo/box.sh", "inside", dir, "/usr/bin/python3", "-c", PROBE, m, home, name, String(Deno.pid), `${repo}/src`, String((service.addr as Deno.NetAddr).port)],
        cwd: repo,
        env,
        clearEnv: true,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const text = new TextDecoder().decode(out.stdout);
      assert(out.success && text.trim().startsWith("{"), `the probe did not run: ${new TextDecoder().decode(out.stderr)} ${text}`);
      const seen = JSON.parse(text) as Seen;

      // an empty environment but for what the runbook sets, and as the person (in a user namespace of its own)
      assertEquals(seen.env, ["DENO_DIR", "DENO_NO_UPDATE_CHECK", "HOME", "PATH"]);
      assertEquals(seen.uid, Deno.uid());
      // of the box's folder: its own, the folders of its two sockets for agents (the host tool's, and the one for
      // other boxes' shared folders), and the door's socket folder. Nothing else is there at all
      assertEquals(seen.box, ["abroad", "agents", "box", "run"]);
      assertEquals(seen.there, {
        "root.key": false,
        "box.pub": false,
        door: false,
        sandbox: false,
        visits: false,
        "console.seen": false,
        "box/box.key": true,
        "run/door.sock": true,
      });
      // of the person's home: at most the way down to Io's own files (nothing beside them on that way)
      const way = [repo, deno, dir, env.DENO_DIR].filter((p) => p.startsWith(`${home}/`)).map((p) => p.slice(home.length + 1).split("/")[0]);
      assertEquals(seen.home.filter((n) => !way.includes(n)), []);
      // it writes its own folder and the host tool's; the door's socket folder, Io's source and the system are read-only
      assertEquals(seen.writes, {
        [`${m}/box/probe`]: "done",
        [`${m}/agents/probe`]: "done",
        [`${m}/run/probe`]: "OSError",
        [`${repo}/src/probe`]: "OSError",
        "/usr/probe": "OSError",
      });
      // it calls the door (a socket in a folder); the desktop's sockets are not there for it at all (they belong to
      // the computer's network, and it is in one of its own); and there is nobody out here for it to signal
      assertEquals([seen.door, seen.abstract, seen.signal], ["done", "ConnectionRefusedError", "ProcessLookupError"]);
      // nor does it make itself a user namespace of its own (in which it would be root over a network of its making)
      assert(seen.userns !== "done", `a further user namespace: ${seen.userns}`);
      // of the computer's list of names it is shown none: every name it looks up is asked through the gateway
      assertEquals(seen.hosts.filter((w) => !["127.0.0.1", "::1", "localhost", "ip6-localhost"].includes(w)), []);
      // That network holds nothing but the daemon: the computer's loopback services are not in it, names are asked at
      // its own address for them, and what it sends out goes to the gateway, which is not there in this test: so it
      // goes nowhere (with the gateway there, it reaches the box's relay and nothing else: test/gateway_test.ts).
      assert(seen.links.includes("lo") && seen.links.every((l) => ["lo", "io0"].includes(l)), String(seen.links));
      assertEquals([seen.loopback, called], ["ConnectionRefusedError", 0]);
      assert(["ConnectionResetError", "ConnectionAbortedError"].includes(seen.out), seen.out);
      assertEquals(seen.names, "nameserver 10.0.2.3");
      // of everything the person's runtime has ever fetched, it is shown the one library Io needs (and what that stands on)
      assertEquals(seen.npm, ["@noble"]);
    } finally {
      service.close();
      door?.close();
      try {
        outside.kill();
      } catch { /* it had ended */ }
      await outside.status;
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "net: a program run in a network of its own is started again, in a new one, when that network goes away; and when the program ends by itself, so does its supervisor, with the program's own word",
  ignore: noWall,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-n-" }), deno = Deno.execPath();
    const env = { DENO_DIR: Deno.env.get("DENO_DIR") ?? "", PATH: "/usr/bin:/bin", HOME: Deno.env.get("HOME") ?? "" };
    const io = (...program: string[]) =>
      new Deno.Command(deno, {
        args: ["run", "--quiet", "--allow-run", "--allow-read", `--allow-write=${dir}`, "src/main.ts", "net", "--dir", dir, "--name", "probe", "--", ...program],
        cwd: repo,
        env,
        clearEnv: true,
        stdout: "piped",
        stderr: "piped",
      }).spawn();
    try {
      // (it says where it is each time it begins: the name of the network it finds itself in is the kernel's own)
      const child = io("/bin/sh", "-c", "echo began in $(readlink /proc/self/ns/net); exec sleep 30");
      const said: string[] = [], reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      const next = async () => {
        while (!said.join("").includes("\n")) {
          const { value, done } = await reader.read();
          if (done) throw new Error("the supervisor ended");
          said.push(value);
        }
        const all = said.join(""), end = all.indexOf("\n");
        said.splice(0, said.length, all.slice(end + 1));
        return all.slice(0, end);
      };
      const first = await next();
      assert(first.startsWith("began in net:["), first);
      const mine = new TextDecoder().decode((await new Deno.Command("readlink", { args: ["/proc/self/ns/net"] }).output()).stdout).trim();
      assert(first !== `began in ${mine}`, "the program is not in the computer's network");
      // the network's helper is ended from outside, as a fault would end it
      const holders = new TextDecoder().decode((await new Deno.Command("pgrep", { args: ["-P", String(child.pid), "-f", "io-net hold"] }).output()).stdout).trim().split("\n").filter(Boolean);
      assertEquals(holders.length, 1, "the supervisor holds one network up");
      Deno.kill(+holders[0], "SIGKILL");
      const second = await next();
      // (another network is told by its helper being another process: the kernel's number for a network is given
      // again as soon as the one before is gone, so the two lines may well read the same)
      const anew = new TextDecoder().decode((await new Deno.Command("pgrep", { args: ["-P", String(child.pid), "-f", "io-net hold"] }).output()).stdout).trim().split("\n").filter(Boolean);
      assert(second.startsWith("began in net:[") && anew.length === 1 && anew[0] !== holders[0], `started again, in a network made anew: ${second}, held by ${anew} after ${holders}`);
      child.kill("SIGTERM");
      await child.status;
      // a program that ends by itself: its exit is the supervisor's
      const brief = await io("/bin/sh", "-c", "exit 7").output();
      assertEquals(brief.code, 7);
      // and it runs nothing without a name for the network and a program
      assertEquals((await new Deno.Command(deno, { args: ["run", "--quiet", "--allow-run", "--allow-read", `--allow-write=${dir}`, "src/main.ts", "net", "--dir", dir], cwd: repo, env, clearEnv: true, stdout: "null", stderr: "null" }).output()).code, 1);
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "door: the one place the daemon's network reaches is the relay in the door's own pin, whatever the daemon writes into its own files",
  ignore: noWall,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-p-" }), m = `${dir}/m`, deno = Deno.execPath();
    const env = { DENO_DIR: Deno.env.get("DENO_DIR") ?? "", PATH: "/usr/bin:/bin", HOME: Deno.env.get("HOME") ?? "" };
    const io = (perms: string[], ...words: string[]) => new Deno.Command(deno, { args: ["run", "--quiet", ...perms, "src/main.ts", ...words], cwd: repo, env, clearEnv: true, stdout: "piped", stderr: "piped" });
    let door: Deno.ChildProcess | undefined;
    try {
      const made = await io([`--allow-read=${dir}`, `--allow-write=${dir}`, "--allow-env=HOME"], "init", "--dir", m, "--relay", "http://127.0.0.1:17999").output();
      assert(made.success, new TextDecoder().decode(made.stderr));
      assertEquals(JSON.parse(await Deno.readTextFile(`${m}/door/pin.json`)).relay, "http://127.0.0.1:17999", "the door's pin holds the relay the box was made with");
      // a daemon that was taken over names another place in the file that is its own to write: a service of the
      // person's on this computer, as it would
      const cfg = JSON.parse(await Deno.readTextFile(`${m}/box/config.json`));
      await Deno.writeTextFile(`${m}/box/config.json`, JSON.stringify({ ...cfg, relay: "http://127.0.0.1:5432" }));
      door = io(["--allow-read", `--allow-write=${m}`, `--allow-net=unix:${m}/run/door.sock`, "--allow-run", "--allow-env", "--allow-sys=osUptime,uid"], "door", "--dir", m).spawn();
      let said = "";
      const reader = door.stdout.pipeThrough(new TextDecoderStream()).getReader();
      for (const t0 = Date.now(); !said.includes("door: listening on") && Date.now() - t0 < 30_000;) {
        const { value, done } = await reader.read();
        if (done) break;
        said += value;
      }
      assert(said.includes("gateway: listening for daemon=127.0.0.1:17999"), `the gateway is told the pin's place: ${said}`);
      assert(!said.includes("5432"), "and nothing of the daemon's own word");
      assertEquals((await Deno.readTextFile(`${m}/net/daemon/computer`)).trim(), "17999", "the port turned to the gateway for the daemon is the pin's too");
    } finally {
      try {
        door?.kill("SIGTERM");
      } catch { /* it had ended */ }
      await door?.status;
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "door: how many questions the model is asked within an hour is the door's to pass on to its gateway, as its own environment has it; with what is no number the door says so and starts nothing",
  ignore: noWall,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-p-" }), m = `${dir}/m`, deno = Deno.execPath(), text = new TextDecoder();
    // (a model's address at which nobody listens: nothing is asked of it here)
    const env = { DENO_DIR: Deno.env.get("DENO_DIR") ?? "", PATH: "/usr/bin:/bin", HOME: Deno.env.get("HOME") ?? "", IO_MODEL_URL: "http://127.0.0.1:17998/v1" };
    const io = (set: Record<string, string>, perms: string[], ...words: string[]) =>
      new Deno.Command(deno, { args: ["run", "--quiet", ...perms, "src/main.ts", ...words], cwd: repo, env: { ...env, ...set }, clearEnv: true, stdout: "piped", stderr: "piped" });
    const asDoor = ["--allow-read", `--allow-write=${m}`, `--allow-net=unix:${m}/run/door.sock`, "--allow-run", "--allow-env", "--allow-sys=osUptime,uid"];
    let door: Deno.ChildProcess | undefined;
    try {
      const made = await io({}, [`--allow-read=${dir}`, `--allow-write=${dir}`, "--allow-env=HOME"], "init", "--dir", m, "--relay", "http://127.0.0.1:17999").output();
      assert(made.success, text.decode(made.stderr));
      door = io({ IO_MODEL_HOURLY: "7" }, asDoor, "door", "--dir", m).spawn();
      let said = "";
      const reader = door.stdout.pipeThrough(new TextDecoderStream()).getReader();
      for (const t0 = Date.now(); !said.includes("door: listening on") && Date.now() - t0 < 30_000;) {
        const { value, done } = await reader.read();
        if (done) break;
        said += value;
      }
      // (the gateway says its measure where it says that it listens: in its container, the variable has reached it)
      assert(said.includes("gateway: listening for daemon=127.0.0.1:17999 (no model yet, at most 7 questions an hour once set)"), said);
      door.kill("SIGTERM");
      await door.status;
      door = undefined;
      // no number: the door says which variable, and what it holds; no gateway was started, and nothing else
      // (a door that went on with it would run until it is ended: ended here after a while, which is no refusal)
      const refusing = io({ IO_MODEL_HOURLY: "7 thousand" }, asDoor, "door", "--dir", m).spawn();
      const late = setTimeout(() => refusing.kill("SIGKILL"), 20_000);
      const no = await refusing.output().finally(() => clearTimeout(late));
      assertEquals([no.code, text.decode(no.stdout)], [1, ""]);
      assert(text.decode(no.stderr).startsWith('io door: IO_MODEL_HOURLY is "7 thousand": it says how many questions the model is asked within an hour at most'), text.decode(no.stderr));
      // And a model's address that is none (a person typed it, without its beginning), or that says more than an
      // address the gateway passes on whole (a user and a password, a query, a fragment, which would be lost on the way
      // to the model): said in the same way, in a sentence that shows what one is, and nothing started.
      for (const url of ["api.model.example/v1", "https://api.model.example/v1?api-version=2", "https://api.model.example/v1#models", "https://me:secret@api.model.example/v1", "https://api.model.example/v1?"]) {
        const nowhere = io({ IO_MODEL_URL: url }, asDoor, "door", "--dir", m).spawn();
        const later = setTimeout(() => nowhere.kill("SIGKILL"), 20_000);
        const none = await nowhere.output().finally(() => clearTimeout(later));
        assertEquals([none.code, text.decode(none.stdout)], [1, ""], url);
        assert(text.decode(none.stderr).startsWith(`io door: IO_MODEL_URL is "${url}": a model's address is http:// or https://, a host, a port if it has one, and a path`), text.decode(none.stderr));
      }
    } finally {
      try {
        door?.kill("SIGTERM");
      } catch { /* it had ended */ }
      await door?.status;
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "door: a recipe is read once and run from the door's own copy, by its path in the sandbox, at every restart the same: nothing of it is on a command line",
  ignore: noWall || noMachine,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-p-" }), m = `${dir}/m`, deno = Deno.execPath(), text = new TextDecoder();
    const env = { DENO_DIR: Deno.env.get("DENO_DIR") ?? "", PATH: "/usr/bin:/bin", HOME: Deno.env.get("HOME") ?? "", IO_VM_MEMORY: "2048" };
    const io = (perms: string[], ...words: string[]) => new Deno.Command(deno, { args: ["run", "--quiet", ...perms, "src/main.ts", ...words], cwd: repo, env, clearEnv: true, stdout: "piped", stderr: "piped" });
    // (a recipe in a folder of the person's, with a space in its path; it says how it was run, and ends, to be started again)
    // (it asks no model of the box's, and says so: this box has none, and a recipe that asks one waits for it, SPEC §18)
    await Deno.mkdir(`${dir}/my recipes`);
    const recipe = `${dir}/my recipes/mine.sh`, first = "# io-protocol: echo\n# io-model: none\necho \"recipe one, run as $0\"\necho \"its words: $(tr '\\0' ' ' < /proc/$$/cmdline)\"\nsleep 1\n";
    await Deno.writeTextFile(recipe, first);
    let door: Deno.ChildProcess | undefined;
    try {
      const made = await io([`--allow-read=${dir}`, `--allow-write=${dir}`, "--allow-env=HOME"], "init", "--dir", m, "--relay", "http://127.0.0.1:17999").output();
      assert(made.success, text.decode(made.stderr));
      door = io(["--allow-read", `--allow-write=${m}/door,${m}/run,${m}/net,${m}/sandbox,${m}/abroad,${m}/gateway,${m}/agents/host.sock`, `--allow-net=unix:${m}/run/door.sock,unix:${m}/sandbox/run/vsock.sock,unix:${m}/sandbox/run/api.sock`, "--allow-run", "--allow-env", "--allow-sys=osUptime,uid,systemMemoryInfo"], "door", "--dir", m, "--harness", recipe, "--vm", kit).spawn();
      let said = "", changed = false;
      const reader = door.stdout.pipeThrough(new TextDecoderStream()).getReader();
      for (const t0 = Date.now(); (said.match(/harness: recipe one/g) ?? []).length < 2 && Date.now() - t0 < 45_000;) {
        // (a read is waited for only until the 45 s are over: a door that says nothing fails the test, it does not hang it)
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<{ value: undefined; done: true }>((ok) => timer = setTimeout(() => ok({ value: undefined, done: true }), Math.max(0, 45_000 - (Date.now() - t0))));
        const { value, done } = await Promise.race([reader.read(), late]).finally(() => clearTimeout(timer));
        if (done) break;
        said += value;
        // once it has run, the recipe is changed where it is: the door goes on with what it read
        if (!changed && said.includes("harness: recipe one")) (changed = true, await Deno.writeTextFile(recipe, first.replace("recipe one", "recipe two")));
      }
      assert(said.includes("harness: recipe one, run as /opt/io/harness.sh"), `run by its path in the sandbox: ${said}`);
      assert(said.includes("harness: its words: sh /opt/io/harness.sh "), `and nothing of it on its command line: ${said}`);
      assertEquals((said.match(/harness: recipe one/g) ?? []).length, 2, `started again, with the bytes it read at the start: ${said}`);
      assert(!said.includes("recipe two"), said);
      assertEquals(await Deno.readTextFile(`${m}/door/harness.sh`), first, "the door's own copy is the bytes it read");
      assertEquals((await Deno.stat(`${m}/door/harness.sh`)).mode! & 0o777, 0o600);
    } finally {
      try {
        door?.kill("SIGTERM");
      } catch { /* it had ended */ }
      await door?.status;
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// A name of this computer's own hosts file that is on its loopback and is not `localhost` (Debian and Ubuntu write
// the computer's own name so): what only the hosts file answers. Where there is none, the test below is passed over.
const ownName = await Deno.readTextFile("/etc/hosts").then((t) => {
  for (const line of t.split("\n")) {
    const m = /^(127\.[0-9]+\.[0-9]+\.[0-9]+)\s+(.+)$/.exec(line.replace(/#.*$/, "").trim());
    const name = m?.[2].split(/\s+/).find((n) => !n.startsWith("localhost") && /^[a-z0-9][a-z0-9.-]{0,62}$/.test(n));
    if (m && name) return { ip: m[1], name };
  }
  return undefined;
}, () => undefined);

Deno.test({
  name: "door: its gateway asks the computer's own name service for a model's name, in its container as outside it: a name that this computer's hosts file alone answers is found, and is what a statement would pin",
  ignore: noWall || !ownName,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-p-" }), m = `${dir}/m`, deno = Deno.execPath(), { ip, name } = ownName!;
    const env = { DENO_DIR: Deno.env.get("DENO_DIR") ?? "", PATH: "/usr/bin:/bin", HOME: Deno.env.get("HOME") ?? "" };
    const io = (perms: string[], ...words: string[]) => new Deno.Command(deno, { args: ["run", "--quiet", ...perms, "src/main.ts", ...words], cwd: repo, env, clearEnv: true, stdout: "piped", stderr: "piped" });
    // a model server at that address of the computer's own
    const model = Deno.serve({ hostname: ip, port: 0, onListen: () => {} }, (req) => new URL(req.url).pathname.endsWith("/models") ? Response.json({ data: [{ id: "m1" }] }) : new Response("an answer"));
    let door: Deno.ChildProcess | undefined;
    try {
      const made = await io([`--allow-read=${dir}`, `--allow-write=${dir}`, "--allow-env=HOME"], "init", "--dir", m, "--relay", "http://127.0.0.1:17999").output();
      assert(made.success, new TextDecoder().decode(made.stderr));
      door = io(["--allow-read", `--allow-write=${m}`, `--allow-net=unix:${m}/run/door.sock`, "--allow-run", "--allow-env", "--allow-sys=osUptime,uid"], "door", "--dir", m).spawn();
      let said = "";
      const reader = door.stdout.pipeThrough(new TextDecoderStream()).getReader();
      for (const t0 = Date.now(); !(said.includes("door: listening on") && said.includes("gateway: listening")) && Date.now() - t0 < 30_000;) {
        const { value, done } = await reader.read();
        if (done) break;
        said += value;
      }
      assert(said.includes("gateway: listening"), said);
      // the daemon's question what the address lists (a look), on the door's socket
      const conn = await Deno.connect({ transport: "unix", path: `${m}/run/door.sock` });
      await conn.write(new TextEncoder().encode(JSON.stringify({ model: { look: { url: `http://${name}:${model.addr.port}/v1` } } }) + "\n"));
      let got = "";
      const piece = new Uint8Array(65536);
      for (const t0 = Date.now(); !got.includes("\n") && Date.now() - t0 < 30_000;) {
        const n = await conn.read(piece);
        if (n === null) break;
        got += new TextDecoder().decode(piece.subarray(0, n));
      }
      conn.close();
      assertEquals(JSON.parse(got.split("\n")[0]), { models: [{ id: "m1" }], count: 1, as: ip, n: 0 }, `${name} is ${ip} by this computer's hosts file`);
    } finally {
      try {
        door?.kill("SIGTERM");
      } catch { /* it had ended */ }
      await door?.status;
      await model.shutdown();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});
