// deno-lint-ignore-file no-explicit-any -- parses JSON from another program, shapes as documented
// io-inside desktop: the workspace's desktop as one tool (MCP over stdio), for the person's own agent's harness (SPEC
// §13). The desktop is the one the person watches live and can take over: every step here is a real click or key on
// it, given by the desktop's service (screen.ts), which runs as the desktop's own user. This program reaches that
// service at a socket in the machine that only the person's own agent can open, and nothing else of the desktop: no
// display, no input of its own, no accessibility bus.
//   deno run --allow-{net=unix:,read=,write=}<socket> desktop.ts [--socket <socket>]      (the socket: /run/io-desktop/desktop.sock)
import { request } from "node:http";

const at = Deno.args.indexOf("--socket");
const SOCKET = at >= 0 ? Deno.args[at + 1] : "/run/io-desktop/desktop.sock";
/**
 * How long a call waits for a desktop that is not listening yet: less than any harness gives a call of this tool (an
 * ACP agent's minute, SPEC §13), with room for the step after it, so that no step is made once the harness has told
 * its model the call failed.
 */
export const DESKTOP_WAIT = 45_000;
// (--wait <ms>: that wait, for tests, which make it short)
const waits = Deno.args.indexOf("--wait");
const WAIT = waits >= 0 ? Number(Deno.args[waits + 1]) || 0 : DESKTOP_WAIT;
const MAX_LINE = 4 << 20; // larger than any message a harness has for this tool
// (tool definitions are in every request a harness makes: this one is kept short)
const TOOL = {
  name: "desktop",
  description: "Your workspace's desktop (Linux, 1280x800): a browser, a terminal, files, any app you install. The person can watch it and take it over; " +
    "while they hold it, you wait. look: what it shows as text, with numbered things; screenshot: a picture; click x,y or n; type; key (Return, ctrl+l); " +
    "scroll dy (100 a notch, down positive); open app (browser with url, terminal, files, or a program). Each step returns the look after it.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["look", "screenshot", "click", "type", "key", "scroll", "open"] },
      x: { type: "number" },
      y: { type: "number" },
      n: { type: "number" },
      button: { type: "string", enum: ["left", "middle", "right"] },
      double: { type: "boolean" },
      text: { type: "string" },
      keys: { type: "string" },
      dy: { type: "number" },
      app: { type: "string" },
      url: { type: "string" },
    },
    required: ["action"],
  },
};

/** The desktop's service is not listening: no call reached it (so one may be made again). */
class NotUp extends Error {
  constructor() {
    super("the desktop is not running at the moment");
  }
}

/** The harness gave the call up: nothing more is asked of the desktop for it. */
class GivenUp extends Error {
  constructor() {
    super("the call was given up");
  }
}

/**
 * One call to the desktop's service, waiting for a service that is still coming up: after the workspace's first start
 * it first puts what the desktop needs into the machine, which takes about a minute. A call that never reached it is
 * the only kind made again; and none is made for a call the harness gave up (`given`), however long it had waited.
 */
async function service(given: AbortSignal, path: string, body?: unknown): Promise<any> {
  const until = Date.now() + WAIT;
  for (;;) {
    if (given.aborted) throw new GivenUp();
    try {
      return await once(path, body);
    } catch (e) {
      if (!(e instanceof NotUp)) throw e;
      if (Date.now() >= until) {
        throw new Error("the desktop is not running, and did not come up while this waited (the first time after the workspace starts, it sets itself up first: about a minute): try again in a while");
      }
      await settle(Math.min(2000, Math.max(0, until - Date.now())));
    }
  }
}

/** One call to the desktop's service over its socket: its answer, or what it said went wrong. */
function once(path: string, body?: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: SOCKET, path, method: body === undefined ? "GET" : "POST", headers: { host: "desktop", "content-type": "application/json" } }, (res) => {
      const parts: Uint8Array[] = [];
      let size = 0;
      res.on("data", (piece: Uint8Array) => (size += piece.length) > 8 << 20 ? req.destroy(new Error("too much")) : parts.push(piece));
      res.on("end", () => {
        clearTimeout(late);
        let said: any = {};
        try {
          said = JSON.parse(new TextDecoder().decode(new Uint8Array(parts.flatMap((p) => [...p]))));
        } catch { /* not JSON */ }
        if (res.statusCode === 200) resolve(said);
        else reject(new Error(said.error ?? `the desktop said ${res.statusCode}`));
      });
    });
    // (a desktop that does not answer is not waited on for ever)
    const late = setTimeout(() => req.destroy(new Error("the desktop did not answer in time")), 100_000);
    req.on("error", (e: Error) => {
      clearTimeout(late);
      reject((e as { code?: string }).code === "ENOENT" || (e as { code?: string }).code === "ECONNREFUSED" ? new NotUp() : e);
    });
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** The desktop as the agent reads it: its windows, what the active one says, and what it can act on, by number. */
function looked(l: { windows: { app: string; title: string; active: boolean }[]; items: { n: number; role: string; name: string; x: number; y: number }[]; text: string }): string {
  const windows = l.windows.map((w) => `${w.app || "an app"}: ${w.title || "(no title)"}${w.active ? " (active)" : ""}`).join("\n");
  const items = l.items.map((i) => `[${i.n}] ${i.role}${i.name ? ` "${i.name}"` : ""} at ${i.x},${i.y}`).join("\n");
  return `${windows ? `Windows:\n${windows}` : "No window is open (the dock at the bottom has the browser, the terminal and the files)."}\n\n` +
    `${l.text || "(no text it says)"}\n\n${items ? `Things to act on:\n${items}` : "Nothing to act on that says what it is."}`;
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
const num = (v: unknown) => Number.isFinite(Number(v)) ? Math.round(Number(v)) : undefined;

async function call(name: string, a: any, given: AbortSignal): Promise<{ type: string; [k: string]: unknown }[]> {
  if (name !== "desktop") throw new Error("unknown tool");
  const action = String(a?.action ?? ""), text = (s: string) => [{ type: "text", text: s }];
  const step = async (input: unknown, ms: number, said: string) => {
    await service(given, "/input", input);
    await settle(ms);
    return text(`${said}\n\n${looked(await service(given, "/look"))}`);
  };
  switch (action) {
    case "look":
      return text(looked(await service(given, "/look")));
    case "screenshot": {
      const s = await service(given, "/shot");
      return [{ type: "image", data: s.jpeg, mimeType: "image/jpeg" }, { type: "text", text: `The desktop, ${s.w}x${s.h}.` }];
    }
    case "click": {
      const where = a?.n !== undefined ? { n: num(a.n) } : { x: num(a?.x), y: num(a?.y) };
      if (where.n === undefined && (where.x === undefined || where.y === undefined)) throw new Error("click needs x and y, or n from the last look");
      const button = ({ left: 1, middle: 2, right: 3 } as Record<string, number>)[String(a?.button ?? "left")] ?? 1;
      return step({ type: "click", ...where, button, double: a?.double === true }, 900, `Clicked ${where.n !== undefined ? `thing ${where.n}` : `at ${where.x},${where.y}`}.`);
    }
    case "type":
      if (typeof a?.text !== "string" || !a.text) throw new Error("type needs text");
      if (a.text.length > 4096) throw new Error("at most 4,096 characters at a time");
      return step({ type: "text", text: a.text }, 400, "Typed it.");
    case "key":
      return step({ type: "key", key: String(a?.keys ?? a?.key ?? "") }, 900, `Pressed ${String(a?.keys ?? a?.key ?? "").slice(0, 40)}.`);
    case "scroll":
      return step({ type: "scroll", ...(num(a?.x) !== undefined && num(a?.y) !== undefined ? { x: num(a.x), y: num(a.y) } : { x: 640, y: 400 }), dy: num(a?.dy) ?? 300 }, 500, "Scrolled.");
    case "open": {
      const done = await service(given, "/open", { app: String(a?.app ?? (a?.url ? "browser" : "")), url: String(a?.url ?? "") });
      await settle(2500);
      return text(`${done.said ?? "Opened it"}.\n\n${looked(await service(given, "/look"))}`);
    }
    default:
      throw new Error("action is one of look, screenshot, click, type, key, scroll, open");
  }
}

type Rpc = { jsonrpc: "2.0"; id?: number | string; method: string; params?: any };

async function answer(m: Rpc, given: AbortSignal): Promise<unknown> {
  switch (m.method) {
    case "initialize":
      return { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "io-desktop", version: "1" } };
    case "ping":
      return {};
    case "tools/list":
      return { tools: [TOOL] };
    case "tools/call":
      try {
        return { content: await call(String(m.params?.name), m.params?.arguments, given) };
      } catch (e) {
        return { content: [{ type: "text", text: (e as Error).message }], isError: true };
      }
    default:
      throw Object.assign(new Error(`method not found: ${m.method}`), { code: -32601 });
  }
}

/**
 * The harness's lines, one whole line at a time. A line too long to be a message is let go by, all of it, and never
 * held: what comes after its end is a line of its own again.
 */
async function* lines(from: ReadableStream<Uint8Array>, max: number): AsyncGenerator<string> {
  let buf = "", passing = false; // passing: in the middle of a line that was too long
  for await (const chunk of from.pipeThrough(new TextDecoderStream())) {
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      if (!passing && nl <= max) yield buf.slice(0, nl);
      passing = false;
      buf = buf.slice(nl + 1);
    }
    if (buf.length > max) (buf = "", passing = true);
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
// the calls under way, by the harness's own name for each
const under = new Map<number | string, AbortController>();
// (read as a program only: a test reads the wait above from this file)
if (import.meta.main) {
  for await (const line of lines(Deno.stdin.readable, MAX_LINE)) {
    let m: Rpc;
    try {
      m = JSON.parse(line);
    } catch {
      continue; // not a message: the next line may be one
    }
    // a call the harness gives up (its own time for a call was up, or its agent was stopped) waits no more and makes no
    // step: the harness has told its model that the call failed, and a step made after that is one nobody expects
    if (m?.method === "notifications/cancelled") under.get(m.params?.requestId)?.abort();
    if (m?.id === undefined) continue; // notifications need no answer
    const id = m.id, given = new AbortController();
    under.set(id, given);
    // (a call that was given up is answered nothing: nobody waits for it)
    answer(m, given.signal).then(
      (result) => given.signal.aborted || out({ jsonrpc: "2.0", id, result }),
      (e) => given.signal.aborted || out({ jsonrpc: "2.0", id, error: { code: (e as any).code ?? -32000, message: String(e.message ?? e) } }),
    ).finally(() => under.get(id) === given && under.delete(id));
  }
}
