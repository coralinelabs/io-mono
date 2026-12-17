// deno-lint-ignore-file no-explicit-any -- parses JSON from another program, shapes as documented
// Io's programs for a harness inside the sandbox, the way a harness sees them: separate processes on stdio. The door
// as an MCP tool (it lists one tool and forwards a call, with the sandbox's token, to the box: here a stand-in for the
// box's agents endpoint), the sandbox's browser as MCP tools, and the bridge that carries an ACP agent's lines to the
// box. What a harness or an agent sends them is the sandbox's word: none of it stops them, and none of it is held or
// passed on beyond what a message is.
import { assert, assertEquals } from "./assert.ts";

const here = (p: string) => new URL(p, import.meta.url).pathname;
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
const within = <T>(p: Promise<T>, what: string) =>
  Promise.race([p, later(20_000).then(() => Promise.reject(new Error(`${what}: nothing in 20 s`)))]) as Promise<T>;

/** One of the stdio tools as a harness starts it. */
function tool(file: string, perms: string[], args: string[] = [], env: Record<string, string> = {}) {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "--quiet", ...perms, here(`../src/inside/${file}`), ...args],
    env,
    stdin: "piped",
    stdout: "piped",
  }).spawn();
  const w = child.stdin.getWriter(), out = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const got = new Map<number, any>();
  let buf = "";
  return {
    raw: (text: string) => w.write(new TextEncoder().encode(text)),
    send: (o: unknown) => w.write(new TextEncoder().encode(JSON.stringify(o) + "\n")),
    /** Its answers by id, once there are `n`: each one a whole line of JSON, or this throws. */
    async replies(n: number): Promise<Map<number, any>> {
      while (got.size < n) {
        const { value, done } = await within(out.read(), `answer ${got.size + 1} of ${n}`);
        if (done) throw new Error(`the tool stopped after ${got.size} answers`);
        buf += value;
        for (const line of buf.split("\n").slice(0, -1)) got.set(JSON.parse(line).id, JSON.parse(line));
        buf = buf.slice(buf.lastIndexOf("\n") + 1);
      }
      return got;
    },
    async stop() {
      await w.close().catch(() => {});
      child.kill();
      await child.status;
    },
  };
}

/**
 * A stand-in for the box's end of the socket the door mounts for the person's own agent (one JSON line each way), and the
 * `host` tool pointed at it.
 */
async function box(answer: (m: any) => unknown, o: { hangUp?: boolean } = {}) {
  const path = `${await Deno.makeTempDir()}/host.sock`, listener = Deno.listen({ transport: "unix", path });
  const open: Deno.Conn[] = [];
  (async () => {
    for await (const conn of listener) {
      open.push(conn);
      (async () => {
        let text = "";
        const buf = new Uint8Array(4096);
        for (let n = await conn.read(buf); n !== null; n = await conn.read(buf)) {
          if ((text += new TextDecoder().decode(buf.subarray(0, n))).includes("\n")) break;
        }
        await conn.write(new TextEncoder().encode(JSON.stringify(answer(JSON.parse(text))) + "\n"));
        if (o.hangUp !== false) conn.close();
      })().catch(() => {});
    }
  })().catch(() => {});
  const env = { IO_BOX: path, IO_TOKEN: "tok", IO_AGENT: "lead" };
  return {
    host: () => tool("mcp.ts", [`--allow-net=unix:${path}`, `--allow-read=${path}`, `--allow-write=${path}`, "--allow-env"], [], env),
    /** The same program as the visits account has it: no door, the socket for the visited box's shared folder. */
    abroad: (conversation: string) =>
      tool("mcp.ts", [`--allow-net=unix:${path}`, `--allow-read=${path}`, `--allow-write=${path}`, "--allow-env"], [], { IO_ABROAD: path, IO_TOKEN: "tok", IO_AGENT: conversation }),
    close() {
      listener.close();
      for (const conn of open) {
        try {
          conn.close();
        } catch { /* closed already */ }
      }
    },
  };
}

Deno.test({
  name: "mcp: on a visit there is no door: the tools are the visited box's shared folder, asked of the box with the account's token under the visit's name, and a write to its own box's",
  sanitizeResources: false,
  fn: async () => {
    const seen: any[] = [];
    const b = await box((m) => {
      if (m.token !== "tok") return { error: "no" };
      delete m.token;
      seen.push(m);
      if (m.op === "list") return { result: [{ name: "docs", dir: true, size: 0 }, { name: "plan.md", dir: false, size: 8 }] };
      if (m.op === "read") return m.path === "/shared/plan.md" ? { result: { text: "the plan", rev: "r1" } } : { error: "no such file" };
      return m.rev === "stale" ? { error: "changed since you read it" } : { result: { rev: "r2" } };
    });
    const t = b.abroad("visit:THEIRBOX/scout");
    const call = (id: number, name: string, args: unknown) => t.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    await t.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await t.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await call(3, "shared_list", {});
    await call(4, "shared_read", { path: "/shared/plan.md" });
    await call(5, "shared_write", { path: "/shared/answer.md", text: "two remarks" });
    await call(6, "shared_write", { path: "/shared/plan.md", text: "late", rev: "stale" });
    await call(7, "shared_read", { path: "/shared/nothing.md" });
    await call(8, "host", { command: "id" });
    // (whatever else an agent puts into a call, the visit is the conversation's own and not the agent's to name)
    await call(9, "shared_list", { path: "/shared/docs", visit: "ANOTHERBOX/scout", token: "x" });
    const replies = await t.replies(9);
    await t.stop();
    b.close();
    assertEquals(replies.get(2).result.tools.map((x: { name: string }) => x.name), ["shared_list", "shared_read", "shared_write"]);
    assertEquals(replies.get(3).result.content[0].text, "folder\tdocs\n8 bytes\tplan.md");
    assertEquals(replies.get(4).result.content.map((c: { text: string }) => c.text), ["the plan", "version: r1"]);
    assertEquals([replies.get(5).result.isError, replies.get(5).result.content[0].text], [false, "written (version: r2)"]);
    assertEquals([replies.get(6).result.isError, replies.get(6).result.content[0].text], [true, "changed since you read it"]);
    assertEquals([replies.get(7).result.isError, replies.get(7).result.content[0].text], [true, "no such file"]);
    assertEquals(replies.get(8).error.message, "unknown tool", "there is no host tool on a visit");
    assertEquals(seen, [
      { visit: "THEIRBOX/scout", op: "list", path: "/shared" },
      { visit: "THEIRBOX/scout", op: "read", path: "/shared/plan.md" },
      { visit: "THEIRBOX/scout", op: "write", path: "/shared/answer.md", text: "two remarks" },
      { visit: "THEIRBOX/scout", op: "write", path: "/shared/plan.md", text: "late", rev: "stale" },
      { visit: "THEIRBOX/scout", op: "read", path: "/shared/nothing.md" },
      { visit: "THEIRBOX/scout", op: "list", path: "/shared/docs" },
    ]);
  },
});

Deno.test({
  name: "mcp: one `host` tool, forwarded with the sandbox token over the socket mounted into the sandbox",
  sanitizeResources: false,
  fn: async () => {
    const seen: unknown[] = [];
    const b = await box((m) => m.token !== "tok" ? { error: "no" } : (delete m.token, seen.push(m), { text: "ran (exit 0)\nhello from the host" }));
    const t = b.host();
    await t.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await t.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await t.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await t.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "host", arguments: { command: "echo hi" } } });
    await t.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "other", arguments: {} } });
    const replies = await t.replies(4);
    await t.stop();
    b.close();
    assertEquals(replies.get(1).result.serverInfo.name, "io");
    assertEquals(replies.get(2).result.tools.map((t: { name: string }) => t.name), ["host", "ask", "ask_secret", "run_with_secret", "secrets", "set_model", "delegate", "browser"]);
    assertEquals(replies.get(3).result.content[0].text, "ran (exit 0)\nhello from the host");
    assertEquals(seen, [{ agent: "lead", command: "echo hi" }]);
    assertEquals(replies.get(4).error.message, "unknown tool");
  },
});

Deno.test({
  name: "mcp: what the agent asks the person, and its secrets, are Io's own tools: each call goes to the box as that tool's, with what it was given and nothing made up; one that is given up is hung up on",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const seen: any[] = [];
    let hung = 0;
    // (a box that answers everything at once, but for a question called "wait": that one it leaves unanswered)
    const path = `${await Deno.makeTempDir()}/host.sock`, listener = Deno.listen({ transport: "unix", path });
    (async () => {
      for await (const conn of listener) {
        (async () => {
          let text = "";
          const buf = new Uint8Array(65536);
          for (let n = await conn.read(buf); n !== null; n = await conn.read(buf)) if ((text += new TextDecoder().decode(buf.subarray(0, n))).includes("\n")) break;
          const m = JSON.parse(text);
          seen.push(m);
          if (m.question === "wait") {
            while (await conn.read(buf).catch(() => null) !== null) { /* until it hangs up */ }
            hung++;
          } else {
            // (a picture of a page comes beside the text, from the browser that is lent)
            const answer = m.tool === "browser" && m.action === "screenshot" ? { text: "The view, 1280x800.", image: { jpeg: "AAAA", w: 1280, h: 800 } } : { text: `done: ${m.tool}` };
            await conn.write(new TextEncoder().encode(JSON.stringify(answer) + "\n"));
          }
          conn.close();
        })().catch(() => {});
      }
    })().catch(() => {});
    // Deno may prepend its node compatibility bin directory when the harness has no node.
    // Compare with the exact path a second child of the same runtime receives.
    const harnessPath = "/harness/bin:/usr/bin";
    const probe = await new Deno.Command(Deno.execPath(), {
      args: ["eval", 'console.log(Deno.env.get("PATH"))'],
      env: { PATH: harnessPath },
    }).output();
    const childPath = new TextDecoder().decode(probe.stdout).trim();
    assert(probe.success && childPath.endsWith(harnessPath));
    const t = tool("mcp.ts", [`--allow-net=unix:${path}`, `--allow-read=${path}`, `--allow-write=${path}`, "--allow-env"], [], { IO_BOX: path, IO_TOKEN: "tok", IO_AGENT: "lead", PATH: harnessPath });
    const call = (id: number, name: string, args: unknown) => t.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    await t.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const questions = [{ question: "Which?", options: [{ label: "A", description: "the first" }, { label: "B" }], multiple: true }, { question: "And?", options: [{ label: "x" }, { label: "y" }] }];
    await call(2, "ask", { questions });
    await call(3, "ask_secret", { name: "GITHUB_TOKEN", purpose: "to push", host: "github.com", path_prefix: "/acme/", auth: "basic", user: "x-access-token", value: "never passed on" });
    await call(4, "run_with_secret", { secrets: ["LOGIN_CODE"], command: "login --code \"$LOGIN_CODE\"", cwd: "/work/app", timeout: 30, path: "/an/agent's/own" });
    await call(5, "secrets", { anything: 1 });
    // (a model for it is no argument of the tool's: it is not passed on, whatever an older session's model writes)
    await call(6, "delegate", { agent: "coder", task: "Fix the test.", cwd: "/shared/p", wait: 30, continue: true, model: "http://10.0.2.2:81/OPENAI-x/v1" });
    // (the model is set with the name of a kept secret for its key, never a key: what else it is given is not passed on)
    await call(7, "set_model", { url: "http://127.0.0.1:8000/v1", model: "qwen", key: "MODEL_KEY", value: "never passed on" });
    await call(8, "ask", { question: "wait", options: ["a", "b"] });
    const replies = await t.replies(7);
    // every tool says what it is for the model that picks among them: a secret is never asked for in the conversation
    const tools = new Map<string, any>(replies.get(1).result.tools.map((x: any) => [x.name, x]));
    assert(tools.get("ask_secret").description.includes("never ask them to paste one there") && tools.get("ask").inputSchema.properties.questions.maxItems === 4);
    assertEquals(tools.get("run_with_secret").inputSchema.required, ["secrets", "command"]);
    for (const id of [2, 3, 4, 5, 6, 7]) assertEquals(replies.get(id).result.isError, false);
    assert(tools.get("set_model").description.includes("never written here or in the conversation") && tools.get("set_model").description.includes("do not test it yourself first"));
    assert(tools.get("set_model").description.startsWith("Ask the person to set the model") && tools.get("set_model").description.includes("only if they press Use this model"), "the agent asks: the press is the person's");
    assertEquals(replies.get(4).result.content[0].text, "done: run_with_secret");
    assertEquals(seen.slice(0, 6), [
      { token: "tok", agent: "lead", tool: "ask", questions },
      { token: "tok", agent: "lead", tool: "ask_secret", name: "GITHUB_TOKEN", purpose: "to push", host: "github.com", path_prefix: "/acme/", auth: "basic", user: "x-access-token" },
      // (where programs are looked for is this program's own word, as its harness started it: never the model's)
      { token: "tok", agent: "lead", tool: "run_with_secret", secrets: ["LOGIN_CODE"], command: 'login --code "$LOGIN_CODE"', cwd: "/work/app", timeout: 30, path: childPath },
      { token: "tok", agent: "lead", tool: "secrets" },
      // (the agent a task is for is `to` on the socket: `agent` is whose call it is, as on every line)
      { token: "tok", agent: "lead", tool: "delegate", to: "coder", task: "Fix the test.", cwd: "/shared/p", wait: 30, continue: true },
      { token: "tok", agent: "lead", tool: "set_model", url: "http://127.0.0.1:8000/v1", model: "qwen", key: "MODEL_KEY" },
    ]);
    // the harness gives the seventh call up (its agent was stopped): the box sees its caller hang up, and can end what it did for it
    while (seen.length < 7) await later(20);
    await t.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 8, reason: "stopped" } });
    for (let i = 0; i < 200 && !hung; i++) await later(20);
    assertEquals(hung, 1);
    // the person's browser: its own fields go to the box, nothing else, and a picture comes back as one
    // (numbers of their own: the call that was given up was the eighth, and what the tool may still say of it is not theirs)
    await call(9, "browser", { action: "click", n: 12, other: "dropped" });
    await call(10, "browser", { action: "screenshot" });
    let more = await t.replies(9);
    for (let n = 10; !(more.get(9) && more.get(10)); n++) more = await t.replies(n);
    assertEquals(more.get(9).result.content[0].text, "done: browser");
    assertEquals(more.get(10).result.content.map((c: any) => c.type), ["image", "text"]);
    assertEquals([more.get(10).result.content[0].data, more.get(10).result.content[0].mimeType], ["AAAA", "image/jpeg"]);
    assertEquals(seen.filter((m) => m.tool === "browser").map((m) => JSON.parse(JSON.stringify(m))), [
      { token: "tok", agent: "lead", tool: "browser", action: "click", n: 12 },
      { token: "tok", agent: "lead", tool: "browser", action: "screenshot" },
    ]);
    assert(tools.get("browser").description.includes("signed in as them") && tools.get("browser").inputSchema.required[0] === "action");
    await t.stop();
    listener.close();
  },
});

// What Io puts in every request its agent's harness makes (SPEC §13): the definitions of its tools, measured as the
// JSON they are listed in. One that grows past its measure is a decision, made here, not a drift.
const MEASURE = { lead: 8_300, visit: 850 };

Deno.test({
  name: "mcp: the tools' definitions, which are in every request of the agent's, fit their measure: the person's own agent's with the desktop's, and a visit's",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const list = async (file: string, env: Record<string, string> = {}) => {
      const t = tool(file, ["--allow-env"], [], env);
      await t.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const tools = (await t.replies(1)).get(1).result.tools;
      await t.stop();
      return tools;
    };
    const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
    const lead = [...await list("mcp.ts"), ...await list("desktop.ts")], visit = await list("mcp.ts", { IO_ABROAD: "/unused" });
    assert(bytes(lead) <= MEASURE.lead, `the person's own agent carries ${bytes(lead)} bytes of definitions, over ${MEASURE.lead}`);
    assert(bytes(visit) <= MEASURE.visit, `a visit carries ${bytes(visit)} bytes of definitions, over ${MEASURE.visit}`);
    // (both ways to ask take the same fields; a harness that holds a call to the schema passes either on)
    const ask = lead.find((t: any) => t.name === "ask").inputSchema.properties;
    assertEquals(ask.questions.items.properties, { question: ask.question, options: ask.options, multiple: ask.multiple });
  },
});

Deno.test({
  name: "mcp: an answer of the box's that is not a result is told as a failure, in words: never \"undefined\" as if the script had run",
  sanitizeResources: false,
  fn: async () => {
    // a box that answers each call with what the test has for its command
    const answers: Record<string, unknown> = {
      full: { refused: "too many are asking at once" }, // the socket's own word when every place on it is taken: nothing was asked
      no: { error: "not asked: command required" },
      empty: {},
      number: { text: 5 },
      nothing: null,
      list: ["ran (exit 0)"],
      word: "ran (exit 0)",
      silent: { text: "" }, // (a script that printed nothing ran all the same)
    };
    const b = await box((m) => answers[m.command]), t = b.host(), names = Object.keys(answers);
    for (const [i, command] of names.entries()) await t.send({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "host", arguments: { command } } });
    const replies = await t.replies(names.length);
    await t.stop();
    b.close();
    const told = (command: string) => replies.get(names.indexOf(command) + 1).result;
    const failed = (text: string) => ({ content: [{ type: "text", text }], isError: true });
    assertEquals(told("full"), failed("not asked: too many are asking at once"));
    assertEquals(told("no"), failed("not asked: command required"));
    for (const command of ["empty", "number", "nothing", "list", "word"]) {
      assertEquals(told(command), failed("the box answered something else: nothing is known here of what became of this request"), command);
    }
    assertEquals(told("silent"), { content: [{ type: "text", text: "" }], isError: false });
  },
});

Deno.test({
  name: "mcp: what is not a message does not stop the tool, and a line too long to be one is let go by to its end",
  sanitizeResources: false,
  fn: async () => {
    const b = await box(() => ({ text: "" })), t = b.host();
    await t.raw('this is not JSON\n\nnull\n5\n[1]\n"id"\n');
    await t.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    // more than a message may be, with no end yet; then its end, which reads like a message and is not one
    await t.raw("x".repeat((4 << 20) + 1));
    await later(300);
    await t.raw('{"jsonrpc":"2.0","id":99,"method":"ping"}\n');
    await t.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    assertEquals([...(await t.replies(2)).keys()], [1, 2]);
    await t.stop();
    b.close();
  },
});

Deno.test({
  name: "mcp: answers come whole and one after another when many are ready at once, each taken at its line's end and not when the box hangs up",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    // a box that answers and stays on the line; forty large answers at once, to a harness that is slow to read
    const b = await box(() => ({ text: "y".repeat(60_000) }), { hangUp: false }), t = b.host();
    for (let id = 1; id <= 40; id++) void t.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "host", arguments: { command: "x" } } });
    await later(500);
    const replies = await t.replies(40);
    assertEquals([...replies.keys()].toSorted((a, b) => a - b), Array.from({ length: 40 }, (_, i) => i + 1));
    assert([...replies.values()].every((m) => m.result.content[0].text.length === 60_000));
    await t.stop();
    b.close();
  },
});

Deno.test({
  name: "desktop: one tool, which asks the desktop's service at the agent's socket, reads its look out as text, gives a picture as an image, and says so when the desktop is not running or the person holds it; a call the harness gave up makes no step",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const seen: string[] = [], dir = await Deno.makeTempDir(), sock = `${dir}/desktop.sock`;
    let held = false;
    const look = {
      windows: [{ app: "Firefox", title: "An example — Mozilla Firefox", active: true }],
      items: [{ n: 1, role: "link", name: "More", x: 100, y: 200 }],
      text: "words",
    };
    const service = Deno.serve({ path: sock, onListen() {} }, async (req) => {
      const path = new URL(req.url).pathname;
      seen.push(`${req.method} ${path}${req.method === "POST" ? ` ${await req.text()}` : ""}`);
      if (held) return Response.json({ error: "the person has taken over the desktop; wait until they hand it back, then look again" }, { status: 409 });
      if (path === "/look") return Response.json(look);
      if (path === "/shot") return Response.json({ jpeg: "/9j/4AAQ", w: 1280, h: 800 });
      return Response.json({ ok: true, said: "opened https://example.org in the browser" });
    });
    const t = tool("desktop.ts", [`--allow-net=unix:${sock}`, `--allow-read=${sock}`, `--allow-write=${sock}`], ["--socket", sock, "--wait", "3000"]);
    const call = async (id: number, args: Record<string, unknown>) => {
      await t.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "desktop", arguments: args } });
      return (await t.replies(id)).get(id).result;
    };
    await t.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (await t.replies(1)).get(1).result.tools;
    assertEquals(tools.map((x: { name: string }) => x.name), ["desktop"]);
    const looked = "Windows:\nFirefox: An example — Mozilla Firefox (active)\n\nwords\n\nThings to act on:\n[1] link \"More\" at 100,200";
    assertEquals(await call(2, { action: "look" }), { content: [{ type: "text", text: looked }] });
    assertEquals(await call(3, { action: "screenshot" }), { content: [{ type: "image", data: "/9j/4AAQ", mimeType: "image/jpeg" }, { type: "text", text: "The desktop, 1280x800." }] });
    assertEquals((await call(4, { action: "click", n: 1 })).content[0].text, `Clicked thing 1.\n\n${looked}`);
    assertEquals((await call(5, { action: "key", keys: "ctrl+l" })).content[0].text, `Pressed ctrl+l.\n\n${looked}`);
    assertEquals(seen, ["GET /look", "GET /shot", 'POST /input {"type":"click","n":1,"button":1,"double":false}', "GET /look", 'POST /input {"type":"key","key":"ctrl+l"}', "GET /look"]);
    // what the tool cannot do is said in words, and nothing is asked
    assertEquals(await call(6, { action: "click" }), { content: [{ type: "text", text: "click needs x and y, or n from the last look" }], isError: true });
    // while the person holds the desktop, the service's own words come back
    held = true;
    assertEquals(await call(7, { action: "look" }), { content: [{ type: "text", text: "the person has taken over the desktop; wait until they hand it back, then look again" }], isError: true });
    // while the desktop's service is not running, a call waits for it a while (it may be setting itself up), then says so
    await service.shutdown();
    const t0 = Date.now();
    assertEquals(await call(8, { action: "look" }), {
      content: [{ type: "text", text: "the desktop is not running, and did not come up while this waited (the first time after the workspace starts, it sets itself up first: about a minute): try again in a while" }],
      isError: true,
    });
    assert(Date.now() - t0 >= 2500, "it waited");
    // and one that comes up while a call waits is answered
    const late = call(9, { action: "look" });
    await later(800);
    const again = Deno.serve({ path: sock, onListen() {} }, () => Response.json(look));
    assertEquals(await late, { content: [{ type: "text", text: looked }] });
    await again.shutdown();
    // a call the harness gave up while it waited (its own time for a call was up, and it told its model that the call
    // failed) makes no step once the desktop is up, and is answered nothing; the call after it is answered as ever
    seen.length = 0;
    await t.send({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "desktop", arguments: { action: "type", text: "echo stale" } } });
    await later(300);
    await t.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99, reason: "Request timed out" } });
    const back = Deno.serve({ path: sock, onListen() {} }, async (req) => {
      seen.push(`${req.method} ${new URL(req.url).pathname}${req.method === "POST" ? ` ${await req.text()}` : ""}`);
      return Response.json(look);
    });
    await later(2600);
    assertEquals(seen, []);
    assertEquals(await call(10, { action: "look" }), { content: [{ type: "text", text: looked }] });
    assertEquals(seen, ["GET /look"]);
    await back.shutdown();
    await t.stop();
  },
});

/** The ACP bridge around a stand-in for an agent (a shell script), and a box's end of it. */
async function bridge(agent: string) {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "--quiet", "--allow-net", "--allow-run", "--allow-env", here("../src/inside/acp.ts"), "--port", "0", "--", "sh", "-c", agent],
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let said = "";
  while (!said.includes("\n")) said += (await reader.read()).value ?? "";
  const url = said.match(/http\S+/)![0].replace(/^http/, "ws");
  return {
    /** A box connects: what it is sent, and how its connection ends. */
    async connect() {
      const ws = new WebSocket(url), got: string[] = [];
      const closed = new Promise<string>((done) => ws.onclose = (ev) => done(`${ev.code} ${ev.reason}`));
      ws.onmessage = (ev) => got.push(String(ev.data));
      await new Promise((r) => ws.onopen = r);
      return { ws, got, closed, has: async (line: string) => {
        for (let i = 0; i < 200 && !got.includes(line); i++) await later(25);
        return got.includes(line);
      } };
    },
    async stop() {
      child.kill();
      await child.status;
    },
  };
}

Deno.test({
  name: "acp bridge: the end of a line too long to be a message is not a message of its own",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    // an agent that, once asked, writes more than a message may be, pauses, and ends that line with what reads like one
    const b = await bridge(`read go; head -c ${(4 << 20) + 1} /dev/zero | tr '\\0' x; sleep 0.3; echo '{"forged":1}'; echo '{"real":1}'; cat > /dev/null`);
    const box = await b.connect();
    box.ws.send('{"go":1}');
    assert(await box.has('{"real":1}'), "the line after the long one did not come");
    assertEquals(box.got, ['{"real":1}']);
    await b.stop();
  },
});

Deno.test({
  name: "acp bridge: one box at a time speaks to the agent, and an agent that does not read is not written to without end",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    // an agent that says back what it is told
    const echo = await bridge("cat"), first = await echo.connect();
    first.ws.send('"one"');
    assert(await first.has('"one"'));
    const second = await echo.connect();
    try { // (the first may still be writing as it is let go: that is no longer the box's word)
      first.ws.send('"late"');
    } catch { /* it knows already */ }
    await within(first.closed, "the first box was not let go");
    second.ws.send('"two"');
    assert(await second.has('"two"'));
    assertEquals([first.got, second.got], [['"one"'], ['"two"']]);
    await echo.stop();
    // an agent that reads nothing: what waits for it has a size, and past it the box is let go (it tries again later)
    const deaf = await bridge("exec sleep 5"), box = await deaf.connect();
    let sent = 0;
    for (; sent < 64 && box.ws.readyState === WebSocket.OPEN; sent++, await later(20)) box.ws.send("x".repeat(1 << 20));
    await within(box.closed, "the box was not let go");
    assert(sent < 64, "64 MiB were taken for an agent that reads none");
    await deaf.stop();
  },
});
