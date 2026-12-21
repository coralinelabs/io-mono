// deno-lint-ignore-file no-explicit-any -- parses JSON-RPC over stdio and NDJSON over Unix delegate socket
// io-inside sub-mcp: strictly scoped Tier 1 -> Tier 2 subsubagent MCP bridge.
// Runs ONLY inside a Tier 1 agent's ACP session when Door injected IO_DELEGATE_TOKEN + IO_DELEGATE_SOCK.
// Has ZERO access to /run/io/host.sock, Cora's secrets, host commands, or browser lending.
// Wait chunks are capped at <=45s to stay safely under ACP's 60s MCP tool-call deadline.
import { lines } from "./lines.ts";

const SOCK = Deno.env.get("IO_DELEGATE_SOCK") ?? "/run/io-delegate/delegate.sock";
const TOKEN = Deno.env.get("IO_DELEGATE_TOKEN") ?? "";
const MAX_CHILDREN = +(Deno.env.get("IO_SUBSUB_MAX") ?? "0") || 0;
const SUB_MODEL = Deno.env.get("IO_SUBSUB_MODEL") ?? "";
const MAX_LINE = 4 << 20;
const MAX_WAIT_SEC = 45;

const modelHint = SUB_MODEL ? ` (${SUB_MODEL})` : "";
const countHint = MAX_CHILDREN > 0 ? ` Up to ${MAX_CHILDREN} may run concurrently.` : "";

const TOOLS = [
  {
    name: "subagent_spawn",
    description: `Spawn one of your dedicated Tier 2 subsubagents${modelHint} for a focused subtask and wait up to 45 seconds.` +
      `${countHint} Subsubagents cannot spawn further subagents. Give them a folder in /shared if they need your files. ` +
      `If the subtask is still running after wait, this returns a handle; call subagent_wait({handle}) to continue waiting.`,
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Focused subtask instructions (at most 16,000 characters)" },
        cwd: { type: "string", description: "Absolute working directory in /shared (optional)" },
        wait: { type: "number", description: "Seconds to wait before returning handle (default 30, max 45)" },
      },
      required: ["task"],
    },
  },
  {
    name: "subagent_wait",
    description: "Wait up to 45 seconds for one of your spawned subsubagent handles to finish.",
    inputSchema: {
      type: "object",
      properties: {
        handle: { type: "string", description: "12-hex handle returned by subagent_spawn" },
        wait: { type: "number", description: "Seconds to wait (default 30, max 45)" },
      },
      required: ["handle"],
    },
  },
  {
    name: "subagent_status",
    description: "Check active and recent subsubagent handles and remaining concurrency slots.",
    inputSchema: {
      type: "object",
      properties: {
        handle: { type: "string", description: "Optional specific handle to inspect" },
      },
    },
  },
  {
    name: "subagent_stop",
    description: "Stop one running subsubagent by handle, or omit handle to stop all of your running subsubagents.",
    inputSchema: {
      type: "object",
      properties: {
        handle: { type: "string", description: "Optional handle to stop (omit to stop all)" },
      },
    },
  },
];

const open = new Map<number | string, () => void>();

async function askDelegate(request: Record<string, unknown>, id?: number | string): Promise<any> {
  if (!TOKEN) return { error: "subsubagent delegation is not enabled for this run" };
  const conn = await Deno.connect({ transport: "unix", path: SOCK });
  if (id !== undefined) {
    open.set(id, () => {
      try {
        conn.close();
      } catch { /* closed */ }
    });
  }
  try {
    const payload = new TextEncoder().encode(JSON.stringify({ token: TOKEN, ...request }) + "\n");
    for (let at = 0; at < payload.length;) at += await conn.write(payload.subarray(at));
    let text = "", end = -1;
    const buf = new Uint8Array(65536), dec = new TextDecoder();
    while (end < 0 && text.length <= 2 * MAX_LINE) {
      const n = await conn.read(buf);
      if (n === null) break;
      const piece = dec.decode(buf.subarray(0, n), { stream: true });
      end = piece.indexOf("\n") < 0 ? -1 : text.length + piece.indexOf("\n");
      text += piece;
    }
    if (end < 0) return { error: "the delegation broker did not answer" };
    try {
      return JSON.parse(text.slice(0, end));
    } catch {
      return { error: "the delegation broker answered with malformed JSON" };
    }
  } finally {
    if (id !== undefined) open.delete(id);
    try {
      conn.close();
    } catch { /* closed */ }
  }
}

async function callTool(name: string, args: Record<string, unknown>, id: number | string): Promise<unknown> {
  const said = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });
  const clampWait = (w: unknown) => {
    const n = typeof w === "number" && Number.isFinite(w) ? Math.round(w) : 30;
    return Math.max(1, Math.min(n, MAX_WAIT_SEC));
  };
  let req: Record<string, unknown>;
  if (name === "subagent_spawn") {
    req = { op: "spawn", task: args.task, ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}), wait: clampWait(args.wait) };
  } else if (name === "subagent_wait") {
    req = { op: "wait", handle: args.handle, wait: clampWait(args.wait) };
  } else if (name === "subagent_status") {
    req = { op: "status", ...(typeof args.handle === "string" ? { handle: args.handle } : {}) };
  } else if (name === "subagent_stop") {
    req = { op: "stop", ...(typeof args.handle === "string" ? { handle: args.handle } : {}) };
  } else {
    return said(`unknown tool: ${name}`, true);
  }
  const reply = await askDelegate(req, id);
  if (typeof reply?.text === "string") return said(reply.text, false);
  return said(typeof reply?.error === "string" ? reply.error : typeof reply?.refused === "string" ? reply.refused : "subsubagent request failed", true);
}

type Rpc = { jsonrpc: "2.0"; id?: number | string; method: string; params?: any };

async function answer(m: Rpc): Promise<unknown> {
  switch (m.method) {
    case "initialize":
      return {
        protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "io-subagents", version: "1" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      if (!TOOLS.some((t) => t.name === m.params?.name)) throw new Error("unknown tool");
      return await callTool(m.params.name, m.params.arguments ?? {}, m.id!);
    }
    default:
      throw Object.assign(new Error(`method not found: ${m.method}`), { code: -32601 });
  }
}

let writing = Promise.resolve();
const out = (o: unknown) => {
  const bytes = new TextEncoder().encode(JSON.stringify(o) + "\n");
  writing = writing.then(async () => {
    for (let at = 0; at < bytes.length;) at += await Deno.stdout.write(bytes.subarray(at));
  });
};

for await (const line of lines(Deno.stdin.readable, MAX_LINE)) {
  let m: Rpc;
  try {
    m = JSON.parse(line);
  } catch {
    continue;
  }
  if (m?.method === "notifications/cancelled") open.get(m.params?.requestId)?.();
  if (m?.id === undefined) continue;
  answer(m).then(
    (result) => out({ jsonrpc: "2.0", id: m.id, result }),
    (e) => out({ jsonrpc: "2.0", id: m.id, error: { code: e.code ?? -32000, message: String(e.message ?? e) } }),
  );
}
