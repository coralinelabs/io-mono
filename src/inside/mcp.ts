// deno-lint-ignore-file no-explicit-any -- parses JSON from another program, shapes as documented
// io-inside mcp: Io's tools for the person's own agent, for any harness in the sandbox (nearly every harness speaks
// MCP). It runs inside the sandbox, so it is untrusted by design: all it can do is ask. `host` asks for a script on
// the computer itself: the box shows you the exact command, and only your signature opens the door. `ask` puts a
// question with options to the person; `ask_secret` asks them for a secret, which they type on a device of theirs
// and which goes to the computer's door sealed, never through here; `run_with_secret` has the door run one command
// in the sandbox with secrets in its environment, and gives back what it printed, masked; `secrets` lists what is
// kept, by name; `browser` uses the person's own browser, where one of their devices lends it (what may be done there
// is that device's grant to say). No value of a secret ever passes through this program but in such a command's own output. It
// reaches the box through a Unix socket the door mounts for the person's own agent only (read-only): no port anyone
// else could take.
//   deno run --allow-{net=unix:,read=,write=}/run/io/host.sock --allow-env mcp.ts
//   env: IO_BOX (the socket's path), IO_TOKEN (this sandbox's token), IO_AGENT (the conversation's name)
// In the visits account there is no door. What an agent has there of the box it visits, beside the conversation, is
// that box's shared folder: with IO_ABROAD (a socket of the daemon's, mounted into that account only) this program
// offers the `shared_*` tools instead, and nothing of the host.
import { lines } from "./lines.ts";

const BOX = Deno.env.get("IO_BOX") ?? "/run/io/host.sock";
const ABROAD = Deno.env.get("IO_ABROAD") ?? "";
const TOKEN = Deno.env.get("IO_TOKEN") ?? "";
const AGENT = Deno.env.get("IO_AGENT") ?? "lead";
const MAX_LINE = 4 << 20; // larger than any message Io takes from an agent, or gives one

// What follows is in every request the agent's harness makes (SPEC §13, "What Io puts in every request"): each tool
// says what it is for, what it waits for and whose it is, once, and an argument says only what its name does not.
const TOOL = {
  name: "host",
  description: "Run a shell script on the person's computer itself, outside your workspace (its files, GPUs, devices): only for what needs that computer. " +
    "The person sees the exact script and approves or refuses it, unless a window they opened covers it, so do a step as one script (look around, then act). " +
    "Waits for that, then returns what it printed.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Run with /bin/sh -c as the person's user" },
      cwd: { type: "string", description: "A folder on that computer (your /work is not there), absolute and written plainly; default their home" },
      timeout: { type: "number", description: "Seconds: default 600, at most 3600" },
      sudo: { type: "boolean", description: "Root, only if it must: the person sees it" },
    },
    required: ["command"],
  },
};

// What the person's own agent asks the person, and the secrets they give it. Io's own, so that they are the same under
// every harness: a question shows as a card on the person's devices, and a secret is typed there and never shown here.
// (One question as the box takes it, SPEC §13. The schema says every form the box takes, so that a harness which
// holds a call to the schema passes each of them on: several questions in a list, or one given plainly. A question's
// fields are in the list too, so what they need saying is said once, in the tool's description.)
const QUESTION = {
  question: { type: "string" },
  options: {
    type: "array",
    minItems: 2,
    maxItems: 6,
    items: { anyOf: [{ type: "string" }, { type: "object", properties: { label: { type: "string" }, description: { type: "string" } }, required: ["label"] }] },
  },
  multiple: { type: "boolean" },
};
const ASKS = [
  {
    name: "ask",
    description: "Ask the person to decide: one to four questions, on one card on all their devices. Each has two to six distinct answers to pick from, " +
      "each a label (one line, at most 80 characters) or {label, description} with a line more; multiple: they may pick several. " +
      "They pick, or write their own answer. Give questions, or one question with its options. One card at a time; waits for the answer.",
    inputSchema: {
      type: "object",
      properties: {
        questions: { type: "array", minItems: 1, maxItems: 4, items: { type: "object", properties: QUESTION, required: ["question", "options"] } },
        ...QUESTION,
      },
      // (One of the two forms is given: the list, or one question plainly. The schema requires neither by name: a
      // choice of forms at its top is not something every model's API takes, and the box says in words what is missing.)
    },
  },
  {
    name: "ask_secret",
    description: "Ask the person for a secret (an API token, a password, a login code): they type it on their own device, you never see it, and it is kept outside your workspace. " +
      "Never ask for one in the conversation, and never ask them to paste one there. Use host for whatever a service takes in a header (an API token, git over https): " +
      "it is bound to that service, you get an address to send its requests to without credentials, and it is added on the way; the address itself grants that, so use it " +
      "from your own programs, never in a web page or the conversation. Without host, run_with_secret puts it in one command's environment. Waits until it is saved.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Capital letters, digits and _, e.g. GITHUB_TOKEN" },
        purpose: { type: "string", description: "One plain sentence the person reads before they type" },
        host: { type: "string", description: "The service's host, e.g. api.github.com (github.com for git)" },
        path_prefix: { type: "string", description: "With host: only beneath this path, e.g. /acme/" },
        auth: { type: "string", enum: ["bearer", "basic", "header"], description: "Default bearer; basic for git" },
        user: { type: "string", description: "With basic, e.g. x-access-token" },
        header: { type: "string", description: "With header: its name, e.g. X-Api-Key" },
      },
      required: ["name", "purpose"],
    },
  },
  {
    name: "run_with_secret",
    description: "Run a command in your workspace with saved secrets that are not bound to a host in its environment, by their names. " +
      "Their values are masked in what comes back: never have it print one in another form.",
    inputSchema: {
      type: "object",
      properties: {
        secrets: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 16, description: "Names, never values" },
        command: { type: "string", description: "Run with /bin/sh -c" },
        cwd: { type: "string", description: "Absolute; default /work" },
        timeout: { type: "number", description: "Seconds: default 120, at most 840" },
      },
      required: ["secrets", "command"],
    },
  },
  {
    name: "secrets",
    description: "List the secrets the person saved for you, by name, and how each is used. Never a value.",
    inputSchema: { type: "object", properties: {} },
  },
  // The box's model (SPEC §18): the person's own, at an address, or the trial again. The agent asks; the person's
  // press on the card sets it.
  {
    name: "set_model",
    description: "Ask the person to set the model you run on: a server address (host:port or URL) and optional model id. " +
      "Io checks from their computer; do not test it yourself first or with host. Omitting model picks the first on multi-model servers (switch in Preferences). " +
      "The model changes only if they press Use this model (waits for that). " +
      "A key is never written here or in the conversation: if it wants a key, the server IS reachable—call ask_secret (no host), then call this again with key.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Server address or host:port, e.g. 192.168.1.5:18000 or http://127.0.0.1:8000/v1" },
        model: { type: "string", description: "Optional model id when serving several (defaults to the first listed)" },
        key: { type: "string", description: "A kept secret's name, never the key" },
        trial: { type: "boolean", description: "true, in place of url: the welcome/trial model again" },
      },
    },
  },
  // The agents beside the person's own (SPEC §13): Io's one tool for them, so that a task costs a few hundred words
  // and the person sees it on their page. Making them, saying how each runs, and running a command as one is the
  // shell's (io-agent). Io gives them no model: each uses its own, as it was logged in.
  {
    name: "delegate",
    description: "Hand a task to one of your helpers (io-agent add, then set) and wait for it. It runs as a user of its own, on its own model, " +
      "and cannot read your home or /work: give it a folder in /shared (cwd) with what it needs. The person sees its steps. " +
      "Returns how it ended, its answer (the first 4,000 characters), the files it changed there and its transcript's path. " +
      "One that outlasts wait returns a handle: its end comes as a message, and delegate {handle} waits again.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Its name (io-agent list)" },
        task: { type: "string", description: "What to do, with what it needs to know (at most 16,000 characters)" },
        cwd: { type: "string", description: "Absolute, in /shared; default its own home" },
        wait: { type: "number", description: "Seconds: default 600, at most 900" },
        continue: { type: "boolean", description: "Go on with its last conversation" },
        handle: { type: "string", description: "In place of agent and task: wait again for that task" },
      },
    },
  },
];

// The person's own browser, where they lend it (SPEC §13): one tool, few verbs, numbered things from the last look (it
// takes the desktop tool's words where they mean the same: one vocabulary for both computers).
const BROWSER = {
  name: "browser",
  description: "The person's own browser, signed in as them: for what needs their accounts or open tabs (your desktop for the rest). " +
    "It works while they lend it; they see your tab and can stop you. look: the page as text with numbered things (text: only lines with it); " +
    "click n, or x,y from a screenshot; type text into n; key (Enter, Escape, Tab, Backspace, BrowserBack); scroll dy, or n into view; screenshot; " +
    "open url; tabs, or tab to switch. Each step returns the page after it.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["look", "click", "type", "key", "scroll", "screenshot", "open", "tabs"] },
      n: { type: "number" },
      x: { type: "number" },
      y: { type: "number" },
      text: { type: "string" },
      key: { type: "string" },
      dy: { type: "number" },
      url: { type: "string" },
      tab: { type: "string" },
    },
    required: ["action"],
  },
};

// (the visited box's shared folder: the one place where files pass between this account and that box's own agent)
const SHARED = [
  {
    name: "shared_list",
    description: "List a folder of the visited box's /shared, the one place where files pass between you and its agent.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "Absolute, under /shared; default /shared" } } },
  },
  {
    name: "shared_read",
    description: "Read a text file in the visited box's /shared: its text and its version.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "shared_write",
    description: "Write a whole text file in the visited box's /shared. To replace one, give the version you read: if it changed since, nothing is written.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, text: { type: "string" }, rev: { type: "string" } }, required: ["path", "text"] },
  },
];

/** The calls under way, by the number their harness gave each: one that is given up there is hung up on here (the box then ends what it was doing for it). */
const open = new Map<number | string, () => void>();

/** One JSON line to a socket of the box's, and its one line back (or nothing, if it is not one). `id`: the call's number, so that it can be given up. */
async function asked(socket: string, request: unknown, id?: number | string): Promise<any> {
  const conn = await Deno.connect({ transport: "unix", path: socket });
  if (id !== undefined) {
    open.set(id, () => {
      try {
        conn.close();
      } catch { /* already closed */ }
    });
  }
  try {
    const line = new TextEncoder().encode(JSON.stringify(request) + "\n");
    for (let at = 0; at < line.length;) at += await conn.write(line.subarray(at));
    let text = "", end = -1;
    const buf = new Uint8Array(65536), dec = new TextDecoder();
    while (end < 0 && text.length <= 2 * MAX_LINE) {
      const n = await conn.read(buf);
      if (n === null) break;
      const piece = dec.decode(buf.subarray(0, n), { stream: true });
      end = piece.indexOf("\n") < 0 ? -1 : text.length + piece.indexOf("\n");
      text += piece;
    }
    if (end < 0) throw new Error("the box did not answer");
    try {
      return JSON.parse(text.slice(0, end));
    } catch {
      return undefined; // not an answer of any kind
    }
  } finally {
    if (id !== undefined) open.delete(id);
    try {
      conn.close();
    } catch { /* already closed */ }
  }
}

/**
 * A call of one of the person's own agent's tools: one line to the box, and the answer when the box has one (for
 * `host`, once the person has decided, or after 15 minutes; for a question or a secret, once they have answered).
 * What became of it is `{text}`, and nothing else is. The box's no is told as a no: `{error}`, or from its socket,
 * when every place on it is taken, `{refused}` (nothing was asked then). An answer of any other kind is a failure
 * too, and is never passed on as what a script printed or a person said.
 */
async function own(name: string, a: Record<string, unknown>, id: number | string): Promise<unknown> {
  const said = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });
  const args = name === "host" ? { command: a.command, cwd: a.cwd, timeout: a.timeout, ...(a.sudo === true ? { sudo: true } : {}) }
    // (one question may come without the list around it: the box takes both)
    : name === "ask" ? { tool: name, questions: a.questions, question: a.question, options: a.options, multiple: a.multiple }
    : name === "ask_secret" ? { tool: name, name: a.name, purpose: a.purpose, host: a.host, path_prefix: a.path_prefix, auth: a.auth, user: a.user, header: a.header }
    // (where this harness looks for programs: a command with a secret finds what the agent's other commands find)
    : name === "run_with_secret" ? { tool: name, secrets: a.secrets, command: a.command, cwd: a.cwd, timeout: a.timeout, path: Deno.env.get("PATH") }
    // (on the socket `agent` is whose call this is: the agent the task is for is `to`)
    : name === "delegate" ? { tool: name, to: a.agent, task: a.task, cwd: a.cwd, wait: a.wait, continue: a.continue, handle: a.handle }
    : name === "set_model" ? { tool: name, url: a.url, model: a.model, key: a.key, trial: a.trial }
    // (the browser's own fields: on the socket `agent` is whose call this is, as on every tool's line)
    : name === "browser" ? { tool: name, action: a.action, n: a.n, x: a.x, y: a.y, text: a.text, key: a.key, dy: a.dy, url: a.url, tab: a.tab }
    : { tool: name };
  const reply = await asked(BOX, { token: TOKEN, agent: AGENT, ...args }, id);
  // (a picture of a page comes as one, before what was done)
  const image = reply?.image;
  if (typeof reply?.text === "string" && image && typeof image.jpeg === "string") {
    return { content: [{ type: "image", data: image.jpeg, mimeType: "image/jpeg" }, { type: "text", text: reply.text }], isError: false };
  }
  if (typeof reply?.text === "string") return said(reply.text);
  return said(typeof reply?.error === "string" ? reply.error : typeof reply?.refused === "string" ? `not asked: ${reply.refused}` : "the box answered something else: nothing is known here of what became of this request", true);
}

/** A call of one of the shared-folder tools: asked of the box, which asks the box that is visited. */
async function shared(name: string, a: Record<string, unknown>): Promise<unknown> {
  const op = name.slice("shared_".length), said = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });
  const reply = await asked(ABROAD, { token: TOKEN, visit: AGENT.replace(/^visit:/, ""), op, path: a.path ?? "/shared", ...(op === "write" ? { text: a.text, rev: a.rev } : {}) });
  if (typeof reply?.error === "string" || reply?.result === undefined) return said(typeof reply?.error === "string" ? reply.error : typeof reply?.refused === "string" ? reply.refused : "the box answered something else", true);
  const r = reply.result;
  if (op === "list") return said(Array.isArray(r) ? r.map((e) => `${e.dir ? "folder" : `${e.size} bytes`}\t${e.name}`).join("\n") || "(empty)" : "(nothing)");
  if (op === "read") return { content: [{ type: "text", text: String(r.text) }, { type: "text", text: `version: ${r.rev}` }], isError: false };
  return said(`written (version: ${r.rev})`);
}

type Rpc = { jsonrpc: "2.0"; id?: number | string; method: string; params?: any };

async function answer(m: Rpc): Promise<unknown> {
  switch (m.method) {
    case "initialize":
      return {
        protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "io", version: "1" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: ABROAD ? SHARED : [TOOL, ...ASKS, BROWSER] };
    case "tools/call": {
      if (ABROAD) {
        if (!SHARED.some((t) => t.name === m.params?.name)) throw new Error("unknown tool");
        return await shared(m.params.name, m.params.arguments ?? {});
      }
      if (![TOOL, ...ASKS, BROWSER].some((t) => t.name === m.params?.name)) throw new Error("unknown tool");
      return await own(m.params.name, m.params.arguments ?? {}, m.id!);
    }
    default:
      throw Object.assign(new Error(`method not found: ${m.method}`), { code: -32601 });
  }
}

// one answer after another, each written whole: a write may take only part of it, and two may be ready at once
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
    continue; // not a message: the next line may be one
  }
  // a call the harness gives up (its agent was stopped): hung up on, so that the box ends what it was doing for it
  if (m?.method === "notifications/cancelled") open.get(m.params?.requestId)?.();
  if (m?.id === undefined) continue; // notifications need no answer
  answer(m).then(
    (result) => out({ jsonrpc: "2.0", id: m.id, result }),
    (e) => out({ jsonrpc: "2.0", id: m.id, error: { code: e.code ?? -32000, message: String(e.message ?? e) } }),
  );
}
