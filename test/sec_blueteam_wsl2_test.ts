// Blue-team hardening of the WSL2 lab backend (src/door/workspace/wsl2.ts): what `wsl.exe` is handed, held as invariants.
//
// BLUE-08: every program is started with `--exec`. After a bare `--`, wsl.exe hands everything that follows to the
// user's shell as one line (`$SHELL -c "<the rest>"`: microsoft/WSL, src/windows/common/WslClient.cpp), which reads it
// again: a `$(…)` in a path, a task or a kept value would have run as that user, and as root where the door has root
// run it.
//
// BLUE-01: the wall every workspace backend keeps around an agent's programs. `Workspace.agent(user)` promises that an
// agent's program is "started only as a user of the numbers those agents have, which the workspace itself holds to, and
// never as one of Io's own" (src/door/workspace/index.ts). The machine backends hold to it in the guest, the bare one
// by the name; the WSL2 backend held to nothing: `agent()` was `as()`, and whatever name the door's own denylist let
// through (`daemon`, `sync`, `www-data`, an image's default user) was handed to `wsl.exe -u` as it was.
import { assert, assertEquals } from "./assert.ts";
import { FIRST_AGENT, LAST_SUBAGENT } from "../src/door/workspace/seed.ts";
import { AGENT_WALL, Wsl2Workspace } from "../src/door/workspace/wsl2.ts";
import type { WorkspaceOptions } from "../src/door/workspace/index.ts";

const dec = new TextDecoder();

function throws(fn: () => unknown, includes: string): void {
  try {
    fn();
  } catch (e) {
    const said = (e as Error).message;
    if (!said.includes(includes)) throw new Error(`threw "${said}", expected it to include "${includes}"`);
    return;
  }
  throw new Error(`expected a throw that includes "${includes}"`);
}

/** A workspace in a scratch folder, with `wsl.exe` replaced by something that only notes what it was given. */
async function lab(run: (ws: Wsl2Workspace, calls: string[][]) => void | Promise<void>): Promise<void> {
  const tmp = await Deno.realPath(await Deno.makeTempDir({ prefix: "io-blue-wsl-" }));
  await Deno.writeTextFile(`${tmp}/rootfs.tar.gz`, "image");
  const o: WorkspaceOptions = {
    dir: `${tmp}/vm`,
    reach: `${tmp}/reach`,
    network: `${tmp}/net`,
    tools: { net: "unused", scope: "unused" },
    kit: `${tmp}/kit`,
    image: `${tmp}/rootfs.tar.gz`,
    opt: {},
  };
  const calls: string[][] = [];
  const original = Object.getOwnPropertyDescriptor(Deno, "Command")!;
  Object.defineProperty(Deno, "Command", {
    configurable: true,
    value: class {
      constructor(command: string, options: Deno.CommandOptions) {
        assert(command.endsWith("wsl.exe"));
        assert(options.clearEnv);
        calls.push(options.args!);
      }
      output() {
        return Promise.resolve({ success: true, code: 0, signal: null, stdout: new Uint8Array(), stderr: new Uint8Array() });
      }
      spawn() {
        const empty = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });
        return {
          stdin: { getWriter: () => ({ write: () => Promise.resolve(), close: () => Promise.resolve() }) },
          stdout: empty(),
          stderr: empty(),
          status: Promise.resolve({ success: true, code: 0, signal: null }),
          kill() {},
        };
      }
    },
  });
  try {
    await run(new Wsl2Workspace(o), calls);
  } finally {
    Object.defineProperty(Deno, "Command", original);
    await Deno.remove(tmp, { recursive: true });
  }
}

/** Where wsl.exe stops reading its own options: the first of the words it knows that for. */
const stops = (args: string[]) => args.findIndex((a) => a === "--" || a === "--exec" || a === "-e");
/** What `wsl.exe` was told to run in the distro: its words after `--exec`. */
const inside = (args: string[]) => args.slice(stops(args) + 1);
/** What `wsl.exe` itself was told: its words up to `--exec`. */
const outside = (args: string[]) => args.slice(0, stops(args) + 1);

Deno.test("WSL starts every program with --exec, so that no word of it is read again by a shell of the distro's", async () => {
  await lab(async (ws, calls) => {
    // words a shell would read as its own, in every place a caller's word goes: the program's, its environment's,
    // a folder to put into and one to get from
    const words = ["/bin/echo", "$(id)", "`id`", "a;b", "a b", "$HOME", 'q"q', "a\nb", "--", "-e", ">/etc/passwd"];
    const task = "say $(id) and `id`; rm -rf ~ & 'x' \"y\"";
    await ws.start();
    ws.as("cora").spawn(words, { env: { IO_TASK: task }, cwd: "/work/$(id)" });
    ws.as("root").spawn(["/bin/true"]);
    ws.agent("helper").spawn(["/opt/io/deno", "run", "/opt/io/agent.ts"], { env: { IO_TASK: task } });
    await ws.put("cora", "/work/$(id)", (async function* () {})());
    await ws.get("cora", "/work/a;b");
    await ws.end("sub01");
    await ws.stop();

    const ran = calls.filter((args) => args.includes("-d"));
    // (the copy into /opt/io, the first start's script, the look for KVM, io-guest, the clock; then the five above and `end`)
    assertEquals(ran.length, 11);
    for (const args of ran) {
      assertEquals(args[stops(args)], "--exec", `wsl.exe was not told --exec: ${JSON.stringify(args).slice(0, 200)}`);
      // and before it only the distro, the user and the folder: nothing of a caller's is an option of wsl.exe's
      const own = outside(args).slice(0, -1);
      assertEquals(own.slice(0, 3), ["-d", ws.distroName, "-u"]);
      assert(own.length === 4 || (own.length === 6 && own[4] === "--cd"), JSON.stringify(own));
    }
    // each word arrives as the one word it was, in its place
    const echo = ran.find((args) => args.includes("/bin/echo"))!;
    assertEquals(outside(echo), ["-d", ws.distroName, "-u", "cora", "--cd", "/work/$(id)", "--exec"]);
    assertEquals(inside(echo), ["/usr/bin/env", `IO_TASK=${task}`, ...words]);
    const put = ran.find((args) => args.some((a) => a.includes("-xf -")))!, get = ran.find((args) => args.some((a) => a.includes("-cf -")))!;
    assertEquals(inside(put).slice(0, 2), ["/bin/sh", "-c"]);
    assertEquals([put.at(-2), put.at(-1)], ["sh", "/work/$(id)"]);
    assertEquals([get.at(-2), get.at(-1)], ["sh", "/work/a;b"]);
    // a script of Io's own is one word after `/bin/sh -c`, and what it is given follows as words of their own
    for (const args of ran.filter((a) => inside(a)[0] === "/bin/sh")) assertEquals(inside(args)[1], "-c");
    assert(!calls.some((args) => args.includes("--shell-type")), "no shell of the distro's is asked for");
  });
});

Deno.test("WSL agent programs start only through the agents' wall, as the first thing their user runs", async () => {
  await lab((ws, calls) => {
    ws.agent("helper").spawn(["/opt/io/deno", "run", "/opt/io/agent.ts"], { env: { IO_AGENT: "helper" }, cwd: "/work" });
    const helper = calls.at(-1)!;
    assertEquals(outside(helper), ["-d", ws.distroName, "-u", "helper", "--cd", "/work", "--exec"]);
    // (the wall before env(1) and before the program: nothing the caller gave is read until it has held)
    assertEquals(inside(helper), ["/bin/sh", "-c", AGENT_WALL, "sh", "/usr/bin/env", "IO_AGENT=helper", "/opt/io/deno", "run", "/opt/io/agent.ts"]);

    // names that are accounts of a distro, or Io's own, and that a denylist of names may not know: the name is
    // handed on, and the wall is what stands in front of each of them
    for (const user of ["root", "daemon", "sync", "www-data", "cora", "desk", "visits", "guests", "sub01"]) {
      ws.agent(user).spawn(["/bin/true"]);
      const args = calls.at(-1)!;
      assertEquals(args[args.indexOf("-u") + 1], user);
      assertEquals(inside(args), ["/bin/sh", "-c", AGENT_WALL, "sh", "/bin/true"]);
    }

    // Io's own accounts are started as they were, by `as`: no wall, and nothing else added
    ws.as("cora").spawn(["/bin/true"]);
    assertEquals(inside(calls.at(-1)!), ["/bin/true"]);
    ws.as("root").spawn(["/bin/true"], { env: { A: "1" } });
    assertEquals(inside(calls.at(-1)!), ["/usr/bin/env", "A=1", "/bin/true"]);
  });
});

Deno.test("WSL refuses a user or an environment name that wsl.exe or env(1) would read as something else", async () => {
  await lab((ws, calls) => {
    for (const user of ["", "-e", "--exec", "--system", "--user", "a b", "a\nb", "A", "9lives", "a;b", "a/b", "x".repeat(33)]) {
      throws(() => ws.as(user), "invalid workspace user");
    }
    for (const user of ["", "-e", "--exec", "--system", "Root", "a b", "a\nb", "_apt", "9lives", "a;b", "a_b", "x".repeat(32)]) {
      throws(() => ws.agent(user), "invalid agent name");
    }
    throws(() => ws.as(undefined as unknown as string), "invalid workspace user");
    throws(() => ws.agent(undefined as unknown as string), "invalid agent name");
    for (const name of ["", "-i", "-S x", "A=B", "A B", "1A", "A\nB", "A-B"]) {
      throws(() => ws.as("cora").spawn(["/bin/true"], { env: { [name]: "v" } }), "invalid environment name");
      throws(() => ws.agent("helper").spawn(["/bin/true"], { env: { [name]: "v" } }), "invalid environment name");
    }
    assertEquals(calls, [], "nothing was started for what was refused");
  });
});

Deno.test("the agents' wall lets only an agent's user number through, and says so otherwise", {
  ignore: Deno.build.os === "windows",
}, async () => {
  assert(AGENT_WALL.includes(`-ge ${FIRST_AGENT}`) && AGENT_WALL.includes(`-le ${LAST_SUBAGENT}`), "the wall is held to the agents' numbers");
  const uid = Deno.uid();
  assert(uid !== null);
  const mine = uid >= FIRST_AGENT && uid <= LAST_SUBAGENT;
  // (run as wsl.exe --exec runs it: the words as they are, the wall the one script of `/bin/sh -c`)
  const run = (wall: string, ...program: string[]) =>
    new Deno.Command("/bin/sh", {
      args: ["-c", wall, "sh", ...program],
      clearEnv: true,
      env: { PATH: "/usr/bin:/bin" },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
  // as whoever runs the tests: an agent's number goes on, any other (a person's, root's, a system account's) does not
  const out = await run(AGENT_WALL, "/bin/echo", "ran");
  if (mine) {
    assert(out.success, dec.decode(out.stderr));
    assertEquals(dec.decode(out.stdout), "ran\n");
  } else {
    assertEquals(out.code, 126);
    assertEquals(dec.decode(out.stdout), "", "nothing of the program ran");
    assert(dec.decode(out.stderr).includes("is not one of the agents' users"), dec.decode(out.stderr));
  }
  // the same wall drawn around this very number goes on (so it is the range that refused above, and not a wall that
  // refuses everyone), and one drawn just beside it does not
  const around = (from: number, to: number) => AGENT_WALL.replace(`-ge ${FIRST_AGENT}`, `-ge ${from}`).replace(`-le ${LAST_SUBAGENT}`, `-le ${to}`);
  const through = await run(around(uid, uid), "/bin/echo", "ran");
  assert(through.success, dec.decode(through.stderr));
  assertEquals(dec.decode(through.stdout), "ran\n");
  const below = await run(around(uid + 1, uid + 2), "/bin/echo", "ran"), above = await run(around(uid - 2, uid - 1), "/bin/echo", "ran");
  assertEquals([below.code, above.code], [126, 126]);
  assertEquals(dec.decode(below.stdout) + dec.decode(above.stdout), "");
  // what goes on is the program's own words, each as it was: the wall reads none of them
  const words = ["$(echo no)", "`echo no`", "a b", ";", "$u", '"'];
  const said = await run(around(uid, uid), "/usr/bin/printf", "%s\\n", ...words);
  assertEquals(dec.decode(said.stdout), words.join("\n") + "\n");
});
