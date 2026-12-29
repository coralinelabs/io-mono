// Opt-in integration check. IO_DSH_SMOKE=1 starts real processes with disposable homes and
// synthetic credentials. IO_DSH_FIXTURE may point to a native, preinstalled runtime tree to
// run offline. Both recipes verify their own copy before launching the harness. Run this
// on an isolated build host. It exercises a real shell, without a VM or a live provider.
import { targets } from "../harness/locked/setup.ts";
import { AcpHarness } from "../src/box/acp.ts";
import { DshHarness } from "../src/box/dsh.ts";
import type { HarnessEvents, Kept } from "../src/box/harness.ts";
import { recipeFiles } from "../src/door/recipe.ts";
import { lines } from "../src/inside/lines.ts";
import { assert, assertEquals } from "./assert.ts";

const root = decodeURIComponent(new URL("../", import.meta.url).pathname);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Captured with the locked 0.4.0-rc.1 installation and Io's bare-metal recipe.
// Review additions as well as removals, especially installers or new host access.
const tools = [
  "apply_patch", "bash", "cordis_inspect", "create_goal", "edit", "get_goal", "glob", "grep",
  "job_kill", "job_list", "job_output", "list_agents",
  "list_mcp_resource_templates", "list_mcp_resources", "list_subagent_models", "mcp__io__ask", "mcp__io__ask_secret",
  "mcp__io__browser", "mcp__io__delegate", "mcp__io__host", "mcp__io__run_with_secret", "mcp__io__secrets",
  "mcp__io__set_model", "present", "read", "read_image", "read_mcp_resource", "schedule_create", "schedule_edit",
  "schedule_list", "schedule_view", "send_message", "skill", "subagent", "subagent_fork", "todo_write", "update_goal",
  "wait_agent", "web_fetch", "web_search", "write",
];
const model = "io-fixture";

function answer(text: string, stream: boolean, call?: { name: string; input: unknown }, overload = false): Response {
  const message = {
    type: "message", id: crypto.randomUUID(), role: "assistant", model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 },
  };
  if (!stream) return Response.json({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn" });
  const events = [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: call
      ? { type: "tool_use", id: crypto.randomUUID(), name: call.name, input: {} }
      : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: call
      ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
      : { type: "text_delta", text } },
    ...overload ? [{ type: "error", error: { type: "overloaded_error", message: "Retry this request" } }] : [
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ],
  ];
  return new Response(events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

// Only the model and the far side of Io's private MCP socket are stand-ins.
function fixture() {
  const failures: string[] = [];
  const replies: string[] = [];
  const preview: string[] = [];
  const requests: { names: string[]; history: string; model: string }[] = [];
  let workerSeen = false, startedWorker = false;
  const worker = Promise.withResolvers<void>(), lead = Promise.withResolvers<void>();
  const events: HarnessEvents = {
    say(agent, text) { replies.push(agent + ":" + text); return Promise.resolve(); },
    ended(_, _id, how, note) {
      if (how !== "done") failures.push(how + " " + (note ?? ""));
      return Promise.resolve();
    },
    failed(_, text, quote) { failures.push(text + " " + (quote ?? "")); return Promise.resolve(); },
    agents(list) { if (list.some((v) => v.name === "lead/editor")) workerSeen = true; },
    delta(agent, text) { preview.push(agent + ":" + text); },
    reset(agent) { preview.push(agent + " reset"); },
    gone() {}, activity: () => Promise.resolve(),
  };
  const serve = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    if (req.method === "GET") return Response.json({ data: [{ id: model, max_model_len: 131072 }] });
    const data = await req.json();
    if ("dsh_session_log" in data || "dsh_plugin_packages" in data) failures.push("Unexpected dsh request metadata");
    if (!data.tools?.length) {
      failures.push("Unexpected auxiliary model request");
      return answer("Fixture", data.stream);
    }
    if (data.tools.some((t: { name: string }) => /^(ask_user_question|plugin_)/.test(t.name))) {
      failures.push("Unexpected dsh question or plugin tool");
    }
    const history = JSON.stringify(data.messages);
    requests.push({ history, names: data.tools.map((t: { name: string }) => t.name).sort(), model: data.model });
    if (requests.length > 20) {
      failures.push("Unexpected loop in dsh smoke fixture");
      return new Response("Too many turns", { status: 400 });
    }
    if (history.includes("check-acp")) return answer("acp-ok", data.stream);
    if (history.includes("hold-current")) {
      if (!history.includes("tool_result")) {
        // A disposable reminder, due tomorrow. Stop should remove it from the real scheduler.
        const start = new Date(Date.now() + 86_400_000).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
        return answer("", data.stream, {
          name: "schedule_create",
          input: { title: "Smoke test", prompt: "fixture", target: "this_session", rrule: "DTSTART:" + start + "\nRRULE:FREQ=DAILY;COUNT=1" },
        });
      }
      await lead.promise;
      return answer("released", data.stream);
    }
    if (history.includes("spawn-editor")) {
      if (startedWorker) return answer("editor-started", data.stream);
      startedWorker = true;
      return answer("", data.stream, {
        name: "subagent", input: { name: "editor", description: "Review the sample", prompt: "review-sample" },
      });
    }
    if (history.includes("review-sample")) {
      await worker.promise;
      return answer(history.includes("editor-steer") ? "steered" : "reviewed", data.stream);
    }
    if (history.includes("follow-up")) {
      if (history.includes("shell-proof")) return answer("second-ok", data.stream);
      if (history.includes("Write test marker")) {
        failures.push("The shell did not return the expected output");
        return answer("failed", data.stream);
      }
      return answer("", data.stream, { name: "bash", input: { description: "Write test marker", command: "printf '%s-%s' shell proof" } });
    }
    // Break the first reply mid-stream. dsh retries the same step without ending the turn.
    if (history.includes("tool_result")) {
      if (requests.length === 2) return answer("superseded", data.stream, undefined, true);
      return answer("first-ok", data.stream);
    }
    return answer("", data.stream, { name: "mcp__io__delegate", input: { agent: "helper", task: "read the brief" } });
  });
  async function waitFor(reply: string | (() => boolean)) {
    const ready = typeof reply === "string" ? () => replies.includes(reply) : reply;
    for (let i = 0; i < 150 && !ready() && !failures.length; i++) await sleep(100);
    assertEquals(failures, []);
    assert(ready(), "Missing " + reply + " in " + JSON.stringify(replies));
  }
  return {
    events, requests, waitFor, failures, preview, worker, lead, sawWorker: () => workerSeen,
    url: "http://127.0.0.1:" + serve.addr.port + "/v1",
    close() { worker.resolve(); lead.resolve(); return serve.shutdown(); },
  };
}

async function exercise(url: string, cwd: string, modelServer: ReturnType<typeof fixture>, listener: Deno.Listener) {
  const { events, requests, waitFor } = modelServer;
  let prior: ReturnType<Kept["read"]>;
  const kept: Kept = {
    read: () => prior,
    write(session, told, answered) { prior = { session, told, answered }; },
    forget() { prior = undefined; },
  };
  let h = new DshHarness(url, { cwd, kept });
  try {
    await h.start(events);
    assertEquals(h.knows, "nothing");
    // Receive a real MCP call through the stdio adapter. No access to a real door or agent.
    const sent = (async () => {
      using conn = await listener.accept();
      for await (const line of lines(conn.readable, 4096)) {
        await conn.write(new TextEncoder().encode('{"text":"helper-replied"}\n'));
        return JSON.parse(line);
      }
    })();
    sent.catch((err) => modelServer.failures.push(String(err)));
    await h.send("lead", "fixture-initial");
    await waitFor("lead:first-ok");
    assertEquals(modelServer.preview, ["lead:superseded", "lead reset", "lead:first-ok"]);
    assertEquals(requests[0].model, model);
    assertEquals(requests[0].names, tools);
    assert(requests[1].history.includes("helper-replied"));
    assertEquals(await sent, { token: "dummy", agent: "lead", tool: "delegate", to: "helper", task: "read the brief" });
    await h.close();
    h = new DshHarness(url, { cwd, kept });
    await h.start(events);
    assertEquals(h.knows, "all");
    await h.send("lead", "follow-up");
    await waitFor("lead:second-ok");
    const history = requests.at(-1)!.history;
    assert(history.includes("fixture-initial") && history.includes("first-ok"));
    // Hold a real dsh worker mid-turn so steering is tested while it is still active.
    await h.send("lead", "spawn-editor");
    await waitFor(() => modelServer.sawWorker() && requests.some((r) => r.history.includes("review-sample") && !r.history.includes("spawn-editor")));
    await h.send("lead/editor", "editor-steer");
    modelServer.worker.resolve();
    await waitFor("lead/editor:steered");
    await h.send("lead", "/plan");
    await h.send("lead", "/plan off");
    const session = kept.read()?.session;
    await h.send("lead", "/clear");
    assert(session && session !== kept.read()?.session);
    assertEquals((await h.stop()).unread, 0);
    // Keep the next turn active until Stop has drained the queue and retired the reminder.
    await h.send("lead", "hold-current");
    await waitFor(() => requests.some((r) => r.history.includes("hold-current") && r.history.includes("tool_result")));
    assert(!requests.at(-1)!.history.includes("fixture-initial"), "/clear kept old messages");
    await h.send("lead", "unread-request");
    const stopped = await h.stop();
    assertEquals(stopped.unread, 1);
    assertEquals(stopped.reminders, ["Smoke test"]);
    assertEquals((await h.stop()).reminders, []);
    modelServer.lead.resolve();
    await waitFor("lead:released");
    assertEquals(modelServer.failures, []);
    assert(!requests.some((r) => r.history.includes("unread-request")));
  } finally {
    await h.close();
  }
}

async function recipe(dir: string, server: string, name: string, check: (url: string) => Promise<void>) {
  const host = Deno.build.os === "linux" ? "127.0.0.2" : "127.0.0.1";
  const child = new Deno.Command("/bin/sh", {
    args: [root + "harness/" + name + ".sh"], cwd: dir + "/work", detached: true, clearEnv: true,
    stdin: "null", stdout: "piped", stderr: "piped",
    env: {
      HOME: dir + "/home", IO_OPT: dir + "/opt", IO_BARE_METAL: "1", IO_WORK: dir + "/work", IO_SHARED: dir + "/shared",
      IO_MODEL_KEY: "placeholder", IO_MODEL_URL: server, SANDBOX_IP: host, IO_BOX: dir + "/box", IO_TOKEN: "dummy", IO_AGENT: "lead",
    },
  }).spawn();
  const ready = Promise.withResolvers<string>();
  let log = "";
  const drain = async (s: ReadableStream<Uint8Array>) => {
    for await (const line of lines(s, 8192)) {
      log = (log + line.replace(/token=\S+/g, "[redacted]") + "\n").slice(-2048);
      const match = line.match(/http:\/\/127\.0\.0\.[12]:\d+\/\?token=[\w.~-]+/);
      if (match) ready.resolve(match[0]);
    }
  };
  const done = Promise.all([child.status, drain(child.stdout), drain(child.stderr)]);
  const stop = () => {
    try { Deno.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
  };
  child.status.then(() => ready.reject(new Error(name + " exited before startup")));
  let timer = setTimeout(() => ready.reject(new Error(name + " startup timed out")), 900_000);
  try {
    const url = await ready.promise;
    clearTimeout(timer);
    timer = setTimeout(stop, 90_000);
    await check(url);
  } catch (err) {
    throw new Error(name + " integration failed\n" + log, { cause: err });
  } finally {
    clearTimeout(timer);
    stop();
    await done;
  }
}

Deno.test({
  name: "dsh integration: locked web and ACP recipes with a local model and Io's MCP server",
  ignore: Deno.env.get("IO_DSH_SMOKE") !== "1",
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "io-dsh-" });
    const s = fixture();
    try {
      for (const folder of ["work", "opt", "home", "shared"]) await Deno.mkdir(dir + "/" + folder);
      await Deno.symlink(Deno.execPath(), dir + "/opt/deno");
      for (const [name, source] of Object.entries(recipeFiles())) await Deno.copyFile(source, dir + "/opt/" + name);
      for (const f of ["acp", "agent", "env", "lines", "mcp"]) await Deno.copyFile(root + "src/inside/" + f + ".ts", dir + "/opt/" + f + ".ts");
      const fixtureDir = Deno.env.get("IO_DSH_FIXTURE");
      if (fixtureDir) {
        assert(fixtureDir.startsWith("/") && (await Deno.lstat(fixtureDir)).isDirectory, "Expected a native runtime directory");
        const platform = Deno.build.os + (Deno.build.arch === "aarch64" ? "-arm64" : "-x64");
        const digest = targets[platform as keyof typeof targets][1];
        const copy = await new Deno.Command("cp", { args: ["-R", fixtureDir, dir + "/home/.io-harness-" + digest] }).output();
        assert(copy.success, new TextDecoder().decode(copy.stderr));
      }
      using listener = Deno.listen({ transport: "unix", path: dir + "/box" });
      await recipe(dir, s.url, "dsh", (url) => exercise(url, dir + "/work", s, listener));
      await recipe(dir, s.url, "dsh-acp", async (url) => {
        const acp = new AcpHarness(url, undefined, { cwd: dir + "/work", desktop: false });
        try {
          await acp.start(s.events);
          await acp.send("lead", "check-acp");
          await s.waitFor("lead:acp-ok");
          assertEquals((await acp.stop()).unread, 0);
        } finally {
          await acp.close();
        }
      });
    } finally {
      await s.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
