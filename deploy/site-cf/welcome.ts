// Anonymous homepage chat. All replies are plain text.
// Only the published guide can supply link targets and labels.
import documents from "../../site/io/answers.json" with { type: "json" };
import { appPath, localePath } from "../../site/i18n/locales.ts";
import "../../app/src/sensitive.js";
import { isPage, type Page } from "../welcome/page.ts";

interface State {
  getWebSockets(): WebSocket[];
  acceptWebSocket(socket: WebSocket): void;
  setWebSocketAutoResponse(pair: unknown): void;
  storage: {
    sql: { exec<T>(query: string, ...values: (string | number)[]): { toArray(): T[] } };
    setAlarm(time: number): Promise<void>;
  };
}
declare const WebSocketPair: new () => { 0: WebSocket; 1: WebSocket };
declare const WebSocketRequestResponsePair: new (ping: string, pong: string) => unknown;
export interface WelcomeEnv {
  WELCOME_KEY?: string;
  WELCOME?: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}
const minute = 60_000, day = 1440 * minute;
const utf8 = new TextEncoder();
const json = (data: object, status = 200, retry?: number) =>
  Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(retry ? { "Retry-After": String(retry) } : {}),
    },
  });
const busy = () => json({ error: "offline" }, 503, 3);
const invalid = () => json({ error: "invalid" }, 400);
const { ioSensitive } = globalThis as typeof globalThis & { ioSensitive: (value: string, publicPage: boolean) => string };

export function network(ip: string) {
  // Only accept the edge's CF-Connecting-IP, never a forwarded list.
  if (!ip.includes(":")) return ip || "unknown";
  const [left, right] = ip.toLowerCase().split("::");
  const groups = left ? left.split(":") : [];
  const tail = right ? right.split(":") : [];
  while (groups.length + tail.length < 8) groups.push("0");
  return groups.concat(tail).slice(0, 4).map((part) => parseInt(part, 16).toString(16)).join(":");
}

interface Prompt {
  question: string;
  lang?: "en" | "ru" | "zh";
  context?: string;
  page?: Page;
}
// Up to three prior exchanges sealed by the welcome origin. No client-supplied roles.
const isContext = (s: unknown): s is string =>
  typeof s === "string" && s.length >= 64 && s.length <= 5500 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s);
const maxBytes = 3072 + 5500 + 192;
async function questionOf(request: Request): Promise<Prompt | null> {
  if (!request.body || Number(request.headers.get("content-length")) > maxBytes) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let offset = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.length + offset > bytes.length) {
        await reader.cancel();
        return null;
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)));
    if (
      typeof data?.question !== "string" ||
      (data.lang !== undefined && !["en", "ru", "zh"].includes(data.lang)) ||
      Object.keys(data).some((k) => k !== "question" && k !== "context" && k !== "page" && k !== "lang")
    ) {
      return null;
    }
    if (data.context !== undefined && !isContext(data.context)) return null;
    if (data.page !== undefined && !isPage(data.page)) return null;
    if (offset - (data.context?.length ?? 0) > 3072 + (data.page ? 192 : 0)) return null;
    const q = data.question;
    return q.trim() && q.length <= 500 && !q.includes("\0") && !ioSensitive(q, true)
      ? { question: q, context: data.context, page: data.page, lang: data.lang }
      : null;
  } catch {
    return null;
  }
}

export async function welcome(request: Request, env: WelcomeEnv): Promise<Response> {
  const url = new URL(request.url);
  const key = env.WELCOME_KEY;
  if (!env.WELCOME || !key || key.length < 40) return busy();
  const room = () => env.WELCOME!.get(env.WELCOME!.idFromName("homepage"));
  if (url.pathname === "/ask/origin") {
    // Only the outbound process can take this socket. The browser never
    // receives a credential or the model server's address.
    if (
      request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      request.headers.get("authorization") !== "Bearer " + key
    ) return json({}, 404);
    return room().fetch(new Request(url.origin + "/origin", { headers: { Upgrade: "websocket" } }));
  }
  if (request.method !== "POST") return json({}, 405);
  if (
    url.search || request.headers.get("origin") !== url.origin ||
    request.headers.get("content-type")?.split(";")[0].trim() !== "application/json"
  ) return json({}, 403);
  const prompt = await questionOf(request);
  if (!prompt) return invalid();
  const source = network(request.headers.get("cf-connecting-ip") ?? "");
  const epoch = Math.floor(Date.now() / day);
  const hmac = await crypto.subtle.importKey("raw", utf8.encode(key), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const tag = await crypto.subtle.sign("HMAC", hmac, utf8.encode(epoch + "|" + source));
  try {
    return await room().fetch(
      new Request(url.origin + "/question", {
        method: "POST",
        headers: { "X-Quota": btoa(String.fromCharCode(...new Uint8Array(tag))) },
        body: JSON.stringify(prompt),
      }),
    );
  } catch {
    return busy();
  }
}

interface Job {
  socket: WebSocket;
  tag: string;
  resolve(response: Response): void;
  timer: ReturnType<typeof setTimeout>;
}
interface Queued extends Job {
  prompt: Prompt;
  since: number;
  used: number;
}
interface Pending extends Job {
  started: number;
  lang: Prompt["lang"];
}

const maxQueue = 8, waitMs = 3500;

// Only counts survive hibernation. The queue is deliberately short and in memory.
// Keep the origin's two slots available to everyone when it's responsive.
export class Homepage {
  private readonly state: State;
  private readonly active = new Map<string, Pending>();
  private readonly queue: Queued[] = [];
  private capacity = 2;

  constructor(state: State) {
    this.state = state;
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    state.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS quota (tag TEXT PRIMARY KEY, d INTEGER, n INTEGER, m INTEGER, burst INTEGER)",
    );
  }

  private usage(tag: string, now: number) {
    const d = Math.floor(now / day), m = Math.floor(now / minute);
    const rows = this.state.storage.sql.exec<{ tag: string; n: number; m: number; burst: number }>(
      "SELECT * FROM quota WHERE d=? AND tag IN (?, 'all')",
      d,
      tag,
    ).toArray();
    const limited = rows.some((q) => q.m === m && q.burst >= (q.tag === "all" ? 180 : 30));
    return {
      used: rows.find((q) => q.tag === tag)?.n ?? 0,
      retry: limited ? Math.ceil(((m + 1) * minute - now) / 1000) : 0,
      first: !rows.some((q) => q.tag === "all"),
    };
  }

  // Charge at dispatch, never on admission to the queue. The daily count
  // affects order only. The minute limits are backstops for automation.
  private count(tag: string, now: number, first: boolean) {
    const d = Math.floor(now / day), m = Math.floor(now / minute);
    if (first) void this.state.storage.setAlarm((d + 1) * day);
    this.state.storage.sql.exec(
      `INSERT INTO quota VALUES (?, ?, 1, ?, 1), ('all', ?, 1, ?, 1)
      ON CONFLICT(tag) DO UPDATE SET n=IIF(d=excluded.d,n+1,1), burst=IIF(m=excluded.m,burst+1,1),
      d=excluded.d, m=excluded.m`,
      tag,
      d,
      m,
      d,
      m,
    );
  }
  alarm() {
    this.state.storage.sql.exec("DELETE FROM quota WHERE d < ?", Math.floor(Date.now() / day));
  }

  private order(now: number) {
    // New networks first, then lighter use and FIFO ties. Promote anyone
    // who's already waited two seconds to avoid starvation.
    const rank = (q: Queued) => now - q.since >= 2000 ? -1 : q.used;
    this.queue.sort((a, b) => rank(a) - rank(b) || a.since - b.since);
  }

  private drop(job: Queued) {
    const index = this.queue.indexOf(job);
    if (index < 0) return;
    this.queue.splice(index, 1);
    clearTimeout(job.timer);
    job.resolve(busy());
  }

  private finish(id: string, response: Response) {
    const task = this.active.get(id);
    if (!task) return;
    clearTimeout(task.timer);
    this.active.delete(id);
    const elapsed = Date.now() - task.started;
    // Use real reply latency to back off and recover, without sending probes.
    if (!response.ok || elapsed >= 3500) this.capacity = 1;
    else if (elapsed < 1500) this.capacity = 2;
    task.resolve(response);
    this.dispatch();
  }

  private dispatch() {
    while (this.queue.length && this.active.size < this.capacity) {
      const now = Date.now();
      this.order(now);
      const job = this.queue.shift()!;
      const { socket, tag, resolve, prompt } = job;
      clearTimeout(job.timer);
      if (socket.readyState !== 1 || now - job.since >= waitMs) {
        resolve(busy());
        continue;
      }
      const { retry, first } = this.usage(tag, now);
      if (retry) {
        resolve(json({ error: "limit" }, 429, retry));
        continue;
      }
      const id = crypto.randomUUID();
      try {
        this.count(tag, now, first);
        const timer = setTimeout(() => this.finish(id, busy()), 13000);
        const { lang, ...inference } = prompt;
        this.active.set(id, { tag, socket, resolve, timer, started: now, lang });
        socket.send(JSON.stringify({ id, ...inference }));
      } catch {
        if (this.active.has(id)) this.finish(id, busy());
        else resolve(busy());
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/origin") {
      for (const old of this.state.getWebSockets()) {
        old.close(1000, "Replaced");
        this.webSocketClose(old);
      }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
    }
    const tag = request.headers.get("X-Quota");
    if (!tag) return invalid();
    const prompt = await questionOf(request);
    if (!prompt) return invalid();
    const socket = this.state.getWebSockets().find((s) => s.readyState === 1);
    if (!socket) return busy();
    // People behind one address can share idle capacity, but not fill the queue.
    const running = [...this.active.values()].filter((w) => w.tag === tag).length;
    if (running >= 2 || this.queue.some((q) => q.tag === tag)) {
      return json({ error: "wait" }, 429, 2);
    }
    const since = Date.now();
    const { used, retry } = this.usage(tag, since);
    if (retry) return json({ error: "limit" }, 429, retry);
    return await new Promise<Response>((resolve) => {
      const timer = setTimeout(() => this.drop(job), waitMs);
      const job = { socket, tag, prompt, resolve, timer, since, used };
      this.queue.push(job);
      if (this.queue.length > maxQueue) {
        this.order(since);
        this.drop(this.queue.at(-1)!);
      }
      this.dispatch();
    });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string" || message.length > 16000) return;
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }
    const task = this.active.get(data?.id);
    if (!task || task.socket !== socket) return;
    if (data.expired) return this.finish(data.id, json({ error: "expired" }, 409));
    if (data.error || (data.context !== undefined && !isContext(data.context))) return this.finish(data.id, busy());
    if (
      data.turn !== undefined &&
      (![1, 2, 3, 4].includes(data.turn) || (data.turn === 4) !== (data.context === undefined))
    ) {
      return this.finish(data.id, busy());
    }
    const doc = documents.find((d) => d.id === data.answer);
    // An older origin sends only a document ID during a rolling update.
    const answer = data.text === undefined ? doc?.answer : data.text;
    if (typeof answer !== "string" || !answer.trim() || answer.length > 1600 || answer.includes("\0")) {
      return this.finish(data.id, busy());
    }
    const lang = task.lang ?? "en";
    const href = doc && (doc.href === "/app/" && task.lang ? appPath(lang, false) : localePath(lang, doc.href));
    const label = doc && (lang === "en" ? doc.label : doc.labels[lang]);
    this.finish(data.id, json({ answer, href, label, context: data.context, turn: data.turn }));
  }

  webSocketClose(socket: WebSocket) {
    for (const job of [...this.queue]) if (job.socket === socket) this.drop(job);
    for (const [id, task] of this.active) if (task.socket === socket) this.finish(id, busy());
  }
  webSocketError(socket: WebSocket) {
    this.webSocketClose(socket);
  }
}
