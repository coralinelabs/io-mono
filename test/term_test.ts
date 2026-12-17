// The terminal: a member runs commands in the sandbox (here a temp folder, no sandbox) through the box, interactively
// or one at a time; a guest cannot. The host is not reachable this way: the service only runs where it was started.
// (What the service itself holds for a terminal, each way, asked directly: sandbox_test.ts.)
import { assert, assertEquals } from "./assert.ts";
import { generate } from "../src/core/keys.ts";
import { memoryBox } from "./boxworld.ts";

Deno.test({
  name: "term: one command, an interactive shell, and nothing for guests",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const work = await Deno.makeTempDir();
    const svc = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--quiet",
        "--allow-net",
        "--allow-run",
        "--allow-env",
        new URL("../src/inside/term.ts", import.meta.url).pathname,
        "--port",
        "0",
        "--cwd",
        work,
      ],
      stdout: "piped",
    }).spawn();
    const reader = svc.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let url = "";
    while (!url) url = ((await reader.read()).value ?? "").match(/http\S+/)?.[0] ?? "";
    const w = await memoryBox(), { box, logs } = w;
    box.inside.at("term", url);
    const open = (me: Awaited<ReturnType<typeof generate>>, guest = false) => w.open(me, { guest });
    const device = await w.device();
    const c = await open(device);
    const one = await c.sandbox("echo hello; pwd; exit 3");
    assertEquals(one.output, `hello\n${await Deno.realPath(work)}\n`);
    assertEquals(one.end, "exit 3");
    // interactive: write input, read output
    let out = "";
    const ended = new Promise<string>((done) => {
      const t = c.terminal({ cmd: "read line; echo got:$line", data: (d) => out += d, closed: done });
      t.write("typed\n");
    });
    assertEquals(await ended, "exit 0");
    assertEquals(out, "got:typed\n");
    // a guest gets nothing
    const friend = await generate();
    await c.invite({ id: (await generate()).id, key: friend.pub }, "scout");
    await new Promise((r) => setTimeout(r, 50));
    const g = await open(friend, true);
    const r = await g.sandbox("id");
    assert(r.end.includes("a guest has the conversation and the shared folder, nothing else"), "a guest ran a command");
    assertEquals(r.output, "");
    g.close();
    c.close();
    box.close();
    await logs.close();
    svc.kill();
    await svc.status;
  },
});

Deno.test({
  name: "term: output of any size never cuts the device off: it comes in pieces, or ends the terminal",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // a hostile terminal service (it lives in the sandbox): one 17 MiB frame
    const big = "z".repeat(17 << 20);
    let big2 = "";
    const svc = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onopen = () => (socket.send(big2 || big), socket.close(1000, "exit 0"));
      return response;
    });
    const w = await memoryBox(), { box, logs } = w;
    box.inside.at("term", `http://127.0.0.1:${svc.addr.port}/?token=x`);
    let closed = false;
    const c = await w.open(await w.device(), {}, { closed: () => closed = true });
    const r = await c.sandbox("anything");
    assertEquals(r.output, ""); // 17 MiB at once is more than a connection holds: the terminal ends instead
    assertEquals(r.end, "more output than this connection takes");
    assert(!closed, "the device was cut off");
    big2 = "y".repeat(2 << 20); // 2 MiB in one frame: split into pieces a device accepts
    // (counted as it comes: `sandbox()` itself keeps only the first megabyte of what a command prints)
    let got = 0;
    const end = await new Promise<string>((resolve) => c.terminal({ cmd: "anything", data: (d) => got += d.length, closed: resolve }));
    assertEquals([got, end], [big2.length, "exit 0"]);
    assertEquals((await c.sandbox("anything")).output.length, 1 << 20);
    c.close();
    box.close();
    await logs.close();
    await svc.shutdown();
  },
});

Deno.test({
  name: "term: a shell that cannot be started ends its terminal and not the service, and closing a terminal ends what it started",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // (a PATH with sh and sleep and no script, as on a computer without util-linux's: the interactive shell cannot start)
    const work = await Deno.makeTempDir(), bin = await Deno.makeTempDir();
    for (const p of ["sh", "sleep"]) await Deno.symlink(new TextDecoder().decode((await new Deno.Command("sh", { args: ["-c", `command -v ${p}`] }).output()).stdout).trim(), `${bin}/${p}`);
    const svc = new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", "--allow-net", "--allow-run", "--allow-env", new URL("../src/inside/term.ts", import.meta.url).pathname, "--port", "0", "--cwd", work],
      env: { PATH: bin },
      stdout: "piped",
    }).spawn();
    const reader = svc.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let url = "";
    while (!url) url = ((await reader.read()).value ?? "").match(/http\S+/)?.[0] ?? "";
    const dial = (cmd?: string) => {
      const ws = new WebSocket(url.replace(/^http/, "ws") + (cmd ? `&cmd=${encodeURIComponent(cmd)}` : ""));
      let out = "";
      ws.onmessage = (ev) => out += String(ev.data);
      const closed = new Promise<{ code: number; reason: string; out: string }>((done) => ws.onclose = (ev) => done({ code: ev.code, reason: ev.reason, out }));
      return { ws, closed, out: () => out };
    };
    try {
      assertEquals((({ code, reason }) => ({ code, reason }))(await dial().closed), { code: 1011, reason: "the shell could not be started" });
      const one = await dial("echo still here").closed;
      assertEquals([one.out, one.reason], ["still here\n", "exit 0"]);
      // a program the shell left running in the background ends when the terminal is closed
      const t = dial("sleep 60 & echo $!; wait");
      while (!/^\d+\n/.test(t.out())) await new Promise((r) => setTimeout(r, 20));
      const pid = +t.out().trim();
      t.ws.close();
      await t.closed;
      const gone = async () => {
        try {
          return (await Deno.readTextFile(`/proc/${pid}/stat`)).split(") ")[1]?.startsWith("Z") ?? true;
        } catch {
          return true;
        }
      };
      for (let i = 0; i < 200 && !await gone(); i++) await new Promise((r) => setTimeout(r, 25));
      assert(await gone(), "a program the terminal started outlived it");
    } finally {
      svc.kill();
      await svc.status;
      await Deno.remove(work, { recursive: true });
      await Deno.remove(bin, { recursive: true });
    }
  },
});
