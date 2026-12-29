// Exercise the installed helper commands over an isolated socket, without a model or a real workspace.
import { assert, assertEquals } from "./assert.ts";
import { delegationServers } from "../src/inside/agent.ts";
import { BareMetal } from "../src/door/workspace/bare-metal.ts";

Deno.test("only a delegated Tier 1 gets an ACP server with the single worker socket", () => {
  const sock = "/run/io-delegate/delegate.sock";
  const env = { IO_DELEGATE_TOKEN: "example", IO_DELEGATE_SOCK: sock };
  assertEquals(delegationServers({}), []);
  assertEquals(delegationServers({ ...env, IO_TIER: "2" }), []);
  const [server] = delegationServers(env);
  assertEquals(server.command, "/opt/io/deno");
  assertEquals(server.args.at(-1), "/opt/io/sub-mcp.ts");
  assertEquals(server.args.filter((s) => s.startsWith("--allow-")), [
    `--allow-net=unix:${sock}`, `--allow-read=${sock}`, `--allow-write=${sock}`,
    "--allow-env=IO_DELEGATE_SOCK,IO_DELEGATE_TOKEN,IO_SUBSUB_MAX,IO_SUBSUB_MODEL",
  ]);
});

Deno.test("staged CLI and ACP server can both ask the assigned worker broker for status", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-worker-" });
  const socket = dir + "/delegate.sock", token = "test-only";
  const inside = (name: string) => decodeURIComponent(new URL("../src/inside/" + name, import.meta.url).pathname);
  const ws = new BareMetal({
    bareMetal: true, dir, network: dir + "/net", reach: dir + "/reach", kit: "",
    tools: { net: "", scope: "" }, ways: { delegate: socket },
    opt: { deno: Deno.execPath(), "io-subagent": inside("io-subagent"), "sub-mcp.ts": inside("sub-mcp.ts"), "lines.ts": inside("lines.ts") },
  });
  const listen = Deno.listen({ transport: "unix", path: socket });
  const enc = new TextEncoder(), dec = new TextDecoder();
  const requests: unknown[] = [];
  const broker = (async () => {
    for await (const conn of listen) {
      try {
        let line = "";
        const buf = new Uint8Array(512);
        while (!line.includes("\n")) {
          const n = await conn.read(buf);
          if (n === null) break;
          line += dec.decode(buf.subarray(0, n));
        }
        requests.push(JSON.parse(line));
        await conn.write(enc.encode('{"text":"active 0"}\n'));
      } finally {
        conn.close();
      }
    }
  })();
  try {
    await ws.prepare();
    const env = {
      IO_OPT: ws.optDir, IO_DELEGATE_SOCK: socket, IO_DELEGATE_TOKEN: token,
      DENO_DIR: dir + "/cache", DENO_NO_UPDATE_CHECK: "1", HOME: dir, PATH: ws.optDir + ":/usr/bin:/bin",
    };
    const [mcp] = delegationServers(env);
    const cli = await new Deno.Command(ws.optDir + "/io-subagent", { args: ["status"], clearEnv: true, env }).output();
    assert(cli.success && dec.decode(cli.stdout).trim() === "active 0", dec.decode(cli.stderr));
    const child = new Deno.Command(mcp.command, {
      args: mcp.args, clearEnv: true, env, stdin: "piped", stdout: "piped", stderr: "piped",
    }).spawn();
    const input = child.stdin.getWriter();
    await input.write(enc.encode('{"jsonrpc":"2.0","method":"tools/call","params":{"name":"subagent_status","arguments":{}},"id":1}\n'));
    await input.close();
    const result = await child.output();
    assert(result.success && dec.decode(result.stdout).includes("active 0"), dec.decode(result.stderr));
    assertEquals(requests.length, 2);
    for (const req of requests) {
      const r = req as Record<string, string>;
      assertEquals([r.op, r.token], ["status", token]);
    }
  } finally {
    listen.close();
    await broker;
    await ws.stop();
    await Deno.remove(dir, { recursive: true });
  }
});
