import { assert, assertEquals } from "./assert.ts";
import { carry } from "../src/door/earlier.ts";
import { BareMetal } from "../src/door/workspace/bare-metal.ts";
import { policy } from "../src/door/workspace/balloon.ts";
import { checkWorkspace } from "../src/door/workspace/index.ts";
import { Gateway } from "../src/net/gateway.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
const GIB = 2 ** 30;
const dec = new TextDecoder();
const enc = new TextEncoder();

Deno.test("BareMetal requires explicit bareMetal: true opt-in", () => {
  let err: unknown;
  try {
    new BareMetal({
      dir: "/tmp/unused",
      network: "/tmp/unused-net",
      reach: "/tmp/unused-reach",
      tools: { net: "", scope: "" },
      kit: "",
      opt: {},
    });
  } catch (e) {
    err = e;
  }
  assert(err instanceof Error && err.message.includes("bareMetal: true"), String(err));
});

Deno.test("BareMetal imports earlier workspaces including empty folders and literal file names", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir());
  const ws = new BareMetal({
    dir, network: `${dir}/net`, reach: `${dir}/reach`, tools: { net: "", scope: "" }, kit: "", opt: {}, bareMetal: true,
  });
  try {
    await ws.prepare();
    await Deno.mkdir(`${dir}/work`);
    await Deno.mkdir(`${dir}/shared`);
    const names = ["--version", ".hidden", "two\nlines"];
    for (const name of names) await Deno.writeTextFile(`${dir}/work/${name}`, name);
    assert(await carry(dir, ws.put.bind(ws), { said() {}, failed: console.error }));
    for (const name of names) assertEquals(await Deno.readTextFile(`${ws.workDir}/${name}`), name);
    assert((await Deno.stat(`${dir}/carried.shared`)).isFile);
  } finally {
    await ws.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("BareMetal prepares directories, spawns/ends process groups, and bridges reach() sockets", opts, async () => {
  const tmp = await Deno.makeTempDir({ prefix: "io-bare-test-" });
  const helper = `${tmp}/hello.sh`;
  await Deno.writeTextFile(helper, "#!/bin/sh\necho ok\n");
  const warnings: string[] = [];
  const ws = new BareMetal({
    dir: `${tmp}/sandbox`,
    network: `${tmp}/net`,
    reach: `${tmp}/reach`,
    tools: { net: "", scope: "" },
    kit: "",
    opt: { "hello.sh": helper },
    bareMetal: true,
    said: (line) => warnings.push(line),
  });
  let echoServer: Deno.Listener | undefined;
  try {
    await ws.prepare();
    await ws.start();
    assertEquals(ws.health().state, "up");
    assert(warnings.some((w) => w.includes("--dangerously-bare-metal")));

    const out = await ws.as("cora").spawn(["sh", "-c", 'printf "%s|%s|%s" "$IO_BARE_METAL" "$(pwd)" "$IO_WORK"']).output();
    assert(out.success, dec.decode(out.stderr));
    const [flag, cwd, work] = dec.decode(out.stdout).split("|");
    assertEquals(flag, "1");
    assertEquals(cwd, ws.workDir);
    assertEquals(work, ws.workDir);

    const optOut = await ws.as("cora").spawn(["sh", "/opt/io/hello.sh"]).output();
    assert(optOut.success, dec.decode(optOut.stderr));
    assertEquals(dec.decode(optOut.stdout).trim(), "ok");

    // Process group termination via end("cora")
    const sleeper = ws.as("cora").spawn(["sh", "-c", "sleep 60"]);
    const ended = await ws.end("cora");
    assertEquals(ended, 1);
    const st = await sleeper.status;
    assert(!st.success);

    // what a program started ends with it (its own session, on a Mac as on Linux)
    const parent = ws.as("cora").spawn(["sh", "-c", "sleep 60 & echo $!; wait"]);
    const reader = parent.stdout!.getReader();
    const grandchild = Number(dec.decode((await reader.read()).value).trim());
    reader.releaseLock();
    assert(grandchild > 0);
    assertEquals(await ws.end("cora"), 1);
    await parent.status;
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
      const stat = await Deno.readTextFile(`/proc/${grandchild}/stat`).catch(() => "");
      alive = stat !== "" && !/^\d+ \(.*\) Z/.test(stat);
      if (alive) await new Promise((r) => setTimeout(r, 50));
    }
    assert(!alive, "a program's own child outlived it");

    // reach() Unix socket <-> 127.0.0.1 bridge
    echoServer = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const port = (echoServer.addr as Deno.NetAddr).port;
    void (async () => {
      for await (const c of echoServer!) {
        const b = new Uint8Array(64);
        const n = await c.read(b);
        if (n) await c.write(b.subarray(0, n));
        c.close();
      }
    })().catch(() => {});

    const sock = await ws.reach("echo", port);
    const conn = await Deno.connect({ transport: "unix", path: sock });
    await conn.write(enc.encode("ping-bare"));
    const reply = new Uint8Array(64);
    const n = await conn.read(reply);
    conn.close();
    assertEquals(dec.decode(reply.subarray(0, n ?? 0)), "ping-bare");

    // unreach() stays idempotent even if the socket file was already removed
    await Deno.remove(sock);
    ws.unreach("echo");

    const lines = await checkWorkspace({ tools: { net: "", scope: "" }, scratch: tmp, bareMetal: true });
    assert(lines.some((l) => l.includes("--dangerously-bare-metal")));
  } finally {
    echoServer?.close();
    await ws.stop();
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
});

Deno.test("balloon policy keeps compact 4 GiB devices (e.g. Raspberry Pi 400) balloonable", () => {
  const pi = policy(4 * GIB, 2 * GIB);
  assert(pi.most > 0, `expected pi.most > 0, got ${pi.most}`);
  assertEquals(pi.reserve, 1 * GIB);
  assertEquals(pi.most, 1 * GIB);
  // Standard >= 8 GiB hosts keep original 2 GiB / 10% reserve and 2 GiB / 25% floor.
  const desktop = policy(64 * GIB, 16 * GIB);
  assertEquals(desktop.memory - desktop.most, 4 * GIB);
});

Deno.test("Gateway.serveModelLoopback keeps capability-word auth and API key separation", opts, async () => {
  const tmp = await Deno.makeTempDir({ prefix: "io-gw-loop-" });
  let sawAuth: string | null = null;
  const upstream = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    sawAuth = req.headers.get("authorization");
    return Response.json({ object: "list", data: [{ id: "local-test" }] });
  });
  const upPort = (upstream.addr as Deno.NetAddr).port;
  const gw = new Gateway({
    private: tmp,
    words: ["AAAAAAAAAAAAAAAAAAAAAQ"],
    model: { base: `http://127.0.0.1:${upPort}/v1`, key: "real-secret-api-key", as: "127.0.0.1" },
  });
  try {
    await gw.start();
    const port = gw.serveModelLoopback();
    const unauth = await fetch(`http://127.0.0.1:${port}/v1/models`);
    await unauth.body?.cancel();
    assertEquals(unauth.status, 401);
    assertEquals(sawAuth, null);

    const ok = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { authorization: "Bearer AAAAAAAAAAAAAAAAAAAAAQ" },
    });
    assertEquals(ok.status, 200);
    const body = await ok.json();
    assertEquals(body.data[0].id, "local-test");
    assertEquals(sawAuth, "Bearer real-secret-api-key");
  } finally {
    await gw.close();
    await upstream.shutdown();
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
});
