// Blue-team hardening of the WSL2 lab backend (src/door/workspace/wsl2.ts): what `wsl.exe` is handed, held as invariants.
//
// BLUE-08: every program is started with `--exec`. After a bare `--`, wsl.exe hands everything that follows to the
// user's shell as one line (`$SHELL -c "<the rest>"`: microsoft/WSL, src/windows/common/WslClient.cpp), which reads it
// again: a `$(…)` in a path, a task or a kept value would have run as that user, and as root where the door has root
// run it.
import { assert, assertEquals } from "./assert.ts";
import { Wsl2Workspace } from "../src/door/workspace/wsl2.ts";
import type { WorkspaceOptions } from "../src/door/workspace/index.ts";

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
