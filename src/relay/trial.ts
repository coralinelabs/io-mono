// The trial model (SPEC §18): a model a deployment lends every box whose name it keeps, so that its agent answers from
// its first start and can help the person connect a model of their own. The deployment's offer, not Io's: its block in
// the deployment's file says the model, the budgets and the origins (§17), and a relay given none lends nothing.
// What is here is the same for both relays: the block and its check; what a request for the model may be, and the three
// things the service changes in it; the API's own error shapes; the meter that reads what an answer says it used, as it
// passes; and the hub, which holds the keys' hashes, every count, the line of waiting requests and the origins' sockets,
// over a store and a set of sockets it is given (an object of the Worker's on Cloudflare, memory under Deno).
// An origin is a program of the deployment's beside its model (origin.ts): it dials the hub, proves itself with a key
// the block names, and carries each request to the model and the answer back, paced by what the caller takes.
import { b64, hash2, random, unutf8, utf8 } from "../core/bytes.ts";
import { checkPublic, fpOf, HASH, type Public, SIG, verify } from "../core/keys.ts";
import { NAME } from "../core/setup.ts";

// ---- the deployment's block ----

export interface TrialSettings {
  /** Who lends it, as the deployment calls itself where a person reads it ("the lab"): its domain where it says none. */
  by?: string;
  /** The model's id: what callers are told, and what the model's server is asked for. */
  model: string;
  /** The tokens the model takes in one request, and the most one answer may have. */
  context: number;
  answer: number;
  /** A name's tokens a UTC day, its requests a minute, and its requests at the model at once. */
  tokens: number;
  minute: number;
  atOnce: number;
  /** Optional daily token cap shared across all workspaces from one source IP (IPv4 or IPv6 /64). */
  ipTokens?: number;
  /** Optional lifetime token cap per workspace name (and per computer key across re-claims). */
  total?: number;
  /** Tiered priority scheduling: first `priority` tokens get Tier 0, next `standard` tokens get Tier 1, then Tier 2 (best-effort behind newer users). */
  priority?: number;
  standard?: number;
  /** True: no count of tokens refuses a request, and a name that used more goes behind instead (only beside `priority`, which says when). */
  soft?: boolean;
  /** True: the agent is told Io's welcome first (`welcome`), which says what this block gives and nothing it does not. */
  steer?: boolean;
  /** The service's own tokens a UTC day: what the deployment's computers give, whoever asks. */
  all: number;
  /** A name's trial ends this many days after its first key; none: no end. */
  days?: number;
  /** The full Revision 5 fingerprints of the origins the service takes. */
  origins: string[];
}

const FIELDS = new Set(["about", "by", "model", "context", "answer", "tokens", "ipTokens", "total", "priority", "standard", "soft", "steer", "minute", "atOnce", "all", "days", "origins"]);

/** A trial's block, read whole or not at all: anything that is not what it should be is said, by its name. */
export function trialSettings(v: unknown): TrialSettings {
  const no = (what: string): never => {
    throw new Error(`the trial's block: ${what}`);
  };
  if (!v || typeof v !== "object" || Array.isArray(v)) return no("not an object");
  const t = v as Record<string, unknown>;
  const odd = Object.keys(t).find((k) => !FIELDS.has(k));
  if (odd !== undefined) no(`${JSON.stringify(odd.slice(0, 40))} is nothing it holds`);
  const whole = (k: string, least: number, most: number): number =>
    Number.isSafeInteger(t[k]) && (t[k] as number) >= least && (t[k] as number) <= most ? t[k] as number : no(`${k} is not a whole number from ${least} to ${most}`);
  if (t.about !== undefined && typeof t.about !== "string") no("about is not words");
  // deno-lint-ignore no-control-regex -- a name a person reads: one line, nothing that moves the cursor
  if (t.by !== undefined && !(typeof t.by === "string" && /^[^\u0000-\u001f\u007f]{1,60}$/.test(t.by))) no("by is not a name of 1 to 60 characters");
  const model =typeof t.model === "string" && /^[A-Za-z0-9._:/-]{1,128}$/.test(t.model) ? t.model : no("model is not a model's id (1 to 128 of A-Z a-z 0-9 . _ : / -)");
  const context = whole("context", 1024, 10_000_000), answer = whole("answer", 1, context);
  const tokens = whole("tokens", 1, Number.MAX_SAFE_INTEGER), minute = whole("minute", 1, 10_000), atOnce = whole("atOnce", 1, 64);
  const ipTokens = t.ipTokens === undefined ? undefined : whole("ipTokens", 1, Number.MAX_SAFE_INTEGER);
  const total = t.total === undefined ? undefined : whole("total", 1, Number.MAX_SAFE_INTEGER);
  const priority = t.priority === undefined ? undefined : whole("priority", 1, Number.MAX_SAFE_INTEGER);
  const standard = t.standard === undefined ? undefined : whole("standard", 0, Number.MAX_SAFE_INTEGER);
  if (t.soft !== undefined && typeof t.soft !== "boolean") no("soft is not true or false");
  // (soft puts a name that used more behind instead of refusing it, and priority says when: alone it would put nobody behind)
  if (t.soft === true && priority === undefined) no("soft is true only beside priority, which says when a name that used more goes behind");
  if (standard !== undefined && priority === undefined) no("standard is given only beside priority, which it follows");
  if (t.steer !== undefined && typeof t.steer !== "boolean") no("steer is not true or false");
  const all = whole("all", 1, Number.MAX_SAFE_INTEGER), days = t.days === undefined ? undefined : whole("days", 1, 3650);
  const o = t.origins;
  if (!Array.isArray(o) || o.length > 16 || !o.every((k) => typeof k === "string" && HASH.test(k)) || new Set(o).size !== o.length) {
    no("origins is not a list of at most 16 public key fingerprints, each once");
  }
  return {
    ...(t.by === undefined ? {} : { by: t.by as string }),
    model, context, answer, tokens,
    ...(ipTokens === undefined ? {} : { ipTokens }),
    ...(total === undefined ? {} : { total }),
    ...(priority === undefined ? {} : { priority }),
    ...(standard === undefined ? {} : { standard }),
    ...(t.soft === true ? { soft: true } : {}),
    ...(t.steer === true ? { steer: true } : {}),
    minute, atOnce, all,
    ...(days === undefined ? {} : { days }),
    origins: [...o as string[]],
  };
}

/**
 * The trial as a Worker's variable says it (`TRIAL`, which the deployment's file is made into): the block as JSON, or
 * empty for none. A variable that is not there is no "none": a relay started without it says why, and lends nothing.
 */
export function trialOf(said: string | undefined): TrialSettings | null | { no: string } {
  if (said === undefined) {
    return { no: "this relay was started without its TRIAL variable (deploy/relay-cf/deploy.sh writes it from the deployment's file, empty for none): it lends no model until it has it" };
  }
  if (said === "") return null;
  try {
    const s = trialSettings(JSON.parse(said));
    // (a block that lists no origin lends nothing: nobody could answer what it lent)
    return s.origins.length ? s : null;
  } catch (e) {
    return { no: `this relay's TRIAL variable cannot be read: ${(e as Error).message}` };
  }
}

/** What anyone may read of the trial. */
export const offerOf = (s: TrialSettings) => ({
  ...(s.by ? { by: s.by } : {}),
  model: s.model,
  context: s.context,
  answer: s.answer,
  tokens: s.tokens,
  ...(s.priority !== undefined ? { priority: s.priority } : {}),
  ...(s.standard !== undefined ? { standard: s.standard } : {}),
  ...(s.soft ? { soft: true } : {}),
  minute: s.minute,
  atOnce: s.atOnce,
  ...(s.days ? { days: s.days } : {}),
});

/**
 * The one model, as both kinds of client read a list of models, with the tokens it takes in one request where vLLM and
 * SGLang say it (`max_model_len`), which a recipe sizes its program by.
 */
export const modelsOf = (s: TrialSettings, host: string) => ({
  object: "list",
  data: [{ id: s.model, object: "model", type: "model", display_name: s.model, created: 0, created_at: "1970-01-01T00:00:00Z", owned_by: host, max_model_len: s.context }],
  has_more: false,
  first_id: s.model,
  last_id: s.model,
});

// ---- what is asked ----

/** The APIs of the model, by the path each is asked at. */
export type Api = "messages" | "chat" | "responses";
export const PATHS: Readonly<Record<Api, string>> = { messages: "/v1/messages", chat: "/v1/chat/completions", responses: "/v1/responses" };
/** The headers of a request that go on to the model, and nothing else. */
export const HEADERS = ["content-type", "accept", "anthropic-version"] as const;
/** The most a request's body may be, and a key request's. */
export const BODY = 4 << 20;
/** How far a key request's time may be from the service's clock. */
export const WINDOW = 10 * 60_000;

/** What a request under `/model` asks for (the relay's entry reads it: src/relay/entry.ts). */
export type TrialAsk = { op: "offer" | "models" | "key" | "origin" } | { op: "api"; api: Api } | { op: "none"; api: Api };

export function trialRoute(path: string, method: string): TrialAsk | undefined {
  if (path !== "/model" && !path.startsWith("/model/")) return undefined;
  const rest = path.slice("/model".length);
  if (rest === "" && method === "GET") return { op: "offer" };
  if (rest === "/key" && method === "POST") return { op: "key" };
  if (rest === "/origin" && method === "GET") return { op: "origin" };
  if (rest === "/v1/models" && method === "GET") return { op: "models" };
  const api = (Object.keys(PATHS) as Api[]).find((a) => PATHS[a] === rest);
  if (api && method === "POST") return { op: "api", api };
  // (answered in the shape of the API its path is under: a harness that uploads images to /v1/files sends them inline)
  return { op: "none", api: /^\/v1\/(messages|files)(\/|$)/.test(rest) ? "messages" : "chat" };
}

/** The key a request for the model carries, as the gateway sends it: `x-api-key`, `authorization: Bearer`, or `api-key`. */
export function keyOf(h: Headers): string | undefined {
  const k = h.get("x-api-key") ?? /^Bearer (\S+)$/i.exec(h.get("authorization") ?? "")?.[1] ?? h.get("api-key") ?? "";
  return k && k.length <= 512 ? k : undefined;
}

/** What the service keeps of a key: the Revision 5 digest of its text. */
export const keyHash = async (key: string): Promise<string> => b64(await hash2(utf8.encode(key)));

/** The headers of a request that go on to the model. */
export const passOn = (h: Headers): Record<string, string> =>
  Object.fromEntries(HEADERS.flatMap((k) => h.get(k) !== null ? [[k, h.get(k)!.slice(0, 200)]] : []));

/** A request for a key, as it is sent (`{name, at, sig, drop?}`): what it asks, or why it is no such request. */
export function keyAsk(b: Record<string, unknown> | null, now: number): { name: string; at: number; sig: string; op: "key" | "drop" } | string {
  if (!b) return "not JSON, or too much of it, or too long in coming";
  const { name, at, sig, drop } = b;
  if (typeof name !== "string" || !NAME.test(name)) return "not a name Io takes";
  if (typeof at !== "number" || !Number.isSafeInteger(at) || Math.abs(now - at) >= WINDOW) return "its time is not within ten minutes of the service's clock";
  if (typeof sig !== "string" || !SIG.test(sig)) return "no signature";
  if (drop !== undefined && drop !== true) return "drop is true, or not there";
  return { name, at, sig, op: drop ? "drop" : "key" };
}

export interface Contained {
  body: Uint8Array;
  stream: boolean;
  /** The answer's bound, as the request now asks for it. */
  bound: number;
}

/**
 * What of a request goes on to the model, for each API, by its top-level fields (SPEC §18): what the recipes' programs
 * send (dsh, Anthropic's Messages; OpenCode, OpenAI's chat completions; Codex, OpenAI's Responses API) and the plain
 * controls of one reply, and nothing else. A list of what goes, not of what does not: a field that would have the
 * server answer with other weights (SGLang's lora_path), do work beyond the one reply (a background request, a stored
 * response), or more than one reply (n) is never passed on, nor any such field a server adds later.
 */
export const LETS: Readonly<Record<Api, ReadonlySet<string>>> = {
  messages: new Set(["model", "messages", "system", "max_tokens", "stream", "tools", "tool_choice", "thinking", "output_config", "temperature", "top_p", "top_k", "stop_sequences", "metadata"]),
  chat: new Set([
    "model", "messages", "max_tokens", "max_completion_tokens", "stream", "stream_options", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "stop",
    "seed", "presence_penalty", "frequency_penalty", "response_format", "reasoning_effort", "user",
  ]),
  responses: new Set(["model", "input", "instructions", "max_output_tokens", "stream", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "text", "include", "store", "prompt_cache_key", "temperature", "top_p", "truncation", "user"]),
};

/**
 * What the agent is told first where the block says `steer` (SPEC §18): that it runs on the welcome model the deployment
 * lends, a shared service, with what the block gives and nothing it does not (how its speed goes down with use where it
 * names `priority`; that the tokens it uses never cut it off where it is `soft`); to mention once that the person can
 * connect a model of their own, and otherwise help as asked; and how to go about set_model and ask_secret.
 */
export function welcome(s: TrialSettings): string {
  const gives = [
    ...(s.priority === undefined ? [] : [`priority speed at first, ${s.standard ? "then fast standard speed, " : ""}then best-effort behind newer users once higher usage is reached`]),
    ...(s.soft ? ["the tokens it uses never cut it off"] : []),
  ];
  return `You are running on the welcome model lent by ${s.by ?? "the service this workspace was set up with"}, a shared service${gives.length ? ` (${gives.join("; ")})` : ""}. ` +
    "Once, briefly in the opening reply of a new conversation, welcome the user and mention they can connect their own model endpoint anytime by sharing an IP:port, URL, or provider (or in Preferences). After that opening mention, help naturally with whatever they ask—do not refuse tasks or repeatedly push setup. Only bring up connecting their own model again when it comes up naturally (for example long/heavy jobs, wanting another model, privacy, or slower replies). Whenever the user shares a model address, IP, port, or provider, call set_model immediately without asking them to run curl first. If set_model says the address wants a key (authentication required), the server IS reachable—do not say it failed to respond; call ask_secret immediately (with no host) and then call set_model again with key set to that secret's name. If a LAN/remote address cannot be reached, note it could not be contacted from this computer (if the model runs on the same machine, suggest 127.0.0.1:<port>, or check whether it uses https:// or needs a key). Keep replies warm, natural, and concise.";
}

function withSteer(api: Api, o: Record<string, unknown>, text: string): void {
  if (api === "messages") {
    if (typeof o.system === "string" && o.system.trim()) o.system = `${text}\n\n${o.system}`;
    else if (Array.isArray(o.system)) o.system = [{ type: "text", text }, ...o.system];
    else o.system = text;
  } else if (api === "responses") {
    o.instructions = typeof o.instructions === "string" && o.instructions.trim() ? `${text}\n\n${o.instructions}` : text;
  } else if (api === "chat") {
    const msgs = Array.isArray(o.messages) ? o.messages : [];
    o.messages = [{ role: "system", content: text }, ...msgs];
  }
}

/**
 * A request's body as it goes to the model: the fields its API lets through (`LETS`, the rest left out), with four
 * things made the trial's. `model` is the trial's (a caller names its own, and a server's other names are its other
 * weights); the answer's bound is the least of what was asked and the block's `answer`, in that API's own field (set
 * where there is none); a chat completion that is streamed is asked to say its usage, which it would not otherwise;
 * and a response is not stored. Where the block says `steer`, the agent is told Io's welcome first (`welcome`). A
 * request for more replies than one (`n`), or for one in the background, is refused: the trial reserves and bounds one
 * reply, and answers it while it is asked.
 */
export function contain(api: Api, bytes: Uint8Array, s: TrialSettings): Contained | { status: 400 | 413; why: string } {
  if (bytes.length > BODY) return { status: 413, why: WORDS.big };
  let v: unknown;
  try {
    v = JSON.parse(unutf8.decode(bytes));
  } catch {
    return { status: 400, why: "The request's body is not JSON." };
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { status: 400, why: "The request's body is not one JSON object." };
  const o = v as Record<string, unknown>, stream = o.stream === true;
  if (api === "chat" && o.n !== undefined && o.n !== 1) return { status: 400, why: "The trial gives one reply to a request: n is 1." };
  if (api === "responses" && o.background === true) return { status: 400, why: "The trial answers a request while it is asked: it takes no background request." };
  for (const f of Object.keys(o)) if (!LETS[api].has(f)) delete o[f];
  o.model = s.model;
  if (api === "responses") o.store = false;
  const capped = (f: string) => o[f] = Number.isSafeInteger(o[f]) && (o[f] as number) > 0 ? Math.min(o[f] as number, s.answer) : s.answer;
  const fields = api === "messages" ? ["max_tokens"] : api === "responses" ? ["max_output_tokens"] : ["max_completion_tokens", "max_tokens"].filter((f) => o[f] !== undefined);
  const bound = Math.min(...(fields.length ? fields : ["max_tokens"]).map(capped));
  if (api === "chat") {
    if (stream) o.stream_options = { include_usage: true };
    else delete o.stream_options;
  }
  if (s.steer) withSteer(api, o, welcome(s));
  const body = utf8.encode(JSON.stringify(o));
  if (body.length > BODY) return { status: 413, why: WORDS.big };
  return { body, stream, bound };
}

// ---- refusals, in the API's own shape ----

export type Why = "key" | "day" | "all" | "over" | "minute" | "line" | "down" | "busy" | "unreachable" | "big" | "bad" | "none";
const SHAPES: Record<Why, { status: number; anthropic: string; openai: [string, string]; quota?: true }> = {
  key: { status: 401, anthropic: "authentication_error", openai: ["invalid_request_error", "invalid_api_key"] },
  day: { status: 429, anthropic: "rate_limit_error", openai: ["insufficient_quota", "insufficient_quota"], quota: true },
  all: { status: 429, anthropic: "rate_limit_error", openai: ["insufficient_quota", "insufficient_quota"], quota: true },
  over: { status: 429, anthropic: "rate_limit_error", openai: ["insufficient_quota", "insufficient_quota"], quota: true },
  minute: { status: 429, anthropic: "rate_limit_error", openai: ["requests", "rate_limit_exceeded"] },
  line: { status: 429, anthropic: "rate_limit_error", openai: ["requests", "rate_limit_exceeded"] },
  down: { status: 503, anthropic: "overloaded_error", openai: ["server_error", "unavailable"] },
  busy: { status: 503, anthropic: "overloaded_error", openai: ["server_error", "busy"] },
  unreachable: { status: 502, anthropic: "api_error", openai: ["server_error", "unreachable"] },
  big: { status: 413, anthropic: "request_too_large", openai: ["invalid_request_error", "request_too_large"] },
  bad: { status: 400, anthropic: "invalid_request_error", openai: ["invalid_request_error", "invalid_request"] },
  none: { status: 404, anthropic: "not_found_error", openai: ["invalid_request_error", "not_found"] },
};

/** The words a person reads where the turn failed. */
export const WORDS = {
  big: `The request is larger than the trial takes (${BODY >> 20} MiB).`,
  key: "This trial key is not known here (it was replaced, given up, or is a day old): Io asks for a new one by itself.",
  day: "The trial's limit for today is reached; it renews at 00:00 UTC. Connect your own model in Preferences to go on.",
  ipDay: "Today's welcome allowance from this network is reached; it renews at 00:00 UTC. Connect your own model in Preferences to go on.",
  total: "Your welcome allowance is used up. Connect your own model in Preferences to go on.",
  all: "The trial has given all it gives today; it renews at 00:00 UTC. Connect your own model in Preferences to go on.",
  over: (date: string) => `The trial of this workspace's name ended on ${date}; it does not renew. Connect your own model to go on.`,
  minute: (n: number, s: number) => `The trial takes ${n} requests a minute from one workspace: ask again in ${s} seconds.`,
  line: (n: number) => `The trial is answering ${n} requests of this workspace already: ask again when one has ended.`,
  down: "The trial model cannot be reached just now; ask again in a minute.",
  busy: "The trial model is busy; ask again in a few seconds.",
  unreachable: (why: string) => `The trial model could not be reached: ${why}`,
};

/** A refusal in the shape of the API that was asked (overloaded is 529 to Anthropic's clients, as their API says it). */
export function refusal(api: Api, why: Why, message: string, retry?: number): Response {
  const s = SHAPES[why], status = api === "messages" && (why === "down" || why === "busy") ? 529 : s.status;
  const body = api === "messages"
    ? { type: "error", error: { type: s.anthropic, message, ...(s.quota ? { code: "insufficient_quota" } : {}) } }
    : { error: { message, type: s.openai[0], code: s.openai[1] } };
  const headers: Record<string, string> = { "cache-control": "no-store", ...(retry ? { "retry-after": String(retry) } : {}), ...(why === "key" ? { "io-trial": "unknown" } : {}) };
  return Response.json(body, { status, headers });
}

// ---- what an answer says it used ----

/** An answer's tokens: the input that was not read from the server's cache, what was, and the output. */
export interface Usage {
  fresh: number;
  cached: number;
  output: number;
}
/** What a request is counted: the input that was not cached, the output, and a tenth of what was cached. */
export const counted = (u: Usage): number => u.fresh + u.output + Math.ceil(u.cached / 10);

/**
 * Reads what an answer says it used as it passes, piece by piece: for a stream, each `data:` line that speaks of
 * `usage`; for a whole answer, its JSON at its end (4 MiB of it at most). Of each number the largest that was said, so
 * that a stream cut short after its last event still says it. It also counts the events and bytes, for an estimate.
 */
export class Meter {
  events = 0;
  bytes = 0;
  #text = "";
  #whole = true;
  #dec = new TextDecoder();
  #seen = new Map<string, number>();

  constructor(readonly api: Api, readonly stream: boolean) {}

  add(piece: Uint8Array): void {
    this.bytes += piece.length;
    const t = this.#dec.decode(piece, { stream: true });
    if (this.stream) return this.#lines(this.#text + t, false);
    if (this.#whole && this.#text.length + t.length <= 4 << 20) this.#text += t;
    else (this.#whole = false, this.#text = "");
  }

  end(): void {
    const t = this.#text + this.#dec.decode();
    if (this.stream) this.#lines(t, true);
    else if (this.#whole) this.#read(t);
    this.#text = "";
  }

  #lines(text: string, last: boolean): void {
    const lines = text.split("\n");
    this.#text = last ? "" : lines.pop()!;
    for (const l of lines) {
      if (!l.startsWith("data:")) continue;
      this.events++;
      if (l.includes('"usage"')) this.#read(l.slice(5));
    }
    // (no event is this long: what is held of one is let go)
    if (this.#text.length > 1 << 20) this.#text = "";
  }

  #read(text: string): void {
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(text);
    } catch {
      return;
    }
    const at = (v: unknown) => v && typeof v === "object" ? v as Record<string, unknown> : undefined;
    for (const u of [at(o?.usage), at(at(o?.message)?.usage), at(at(o?.response)?.usage)]) {
      if (!u) continue;
      const note = (k: string, v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 && this.#seen.set(k, Math.max(this.#seen.get(k) ?? 0, v as number));
      for (const k of ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "prompt_tokens", "completion_tokens", "output_tokens"]) note(k, u[k]);
      note("prompt_cached", at(u.prompt_tokens_details)?.cached_tokens);
      note("input_cached", at(u.input_tokens_details)?.cached_tokens);
    }
  }

  /** What the answer said it used, or nothing where it said nothing. */
  get usage(): Usage | undefined {
    if (!this.#seen.size) return undefined;
    const n = (k: string) => this.#seen.get(k) ?? 0;
    if (this.api === "messages") return { fresh: n("input_tokens") + n("cache_creation_input_tokens"), cached: n("cache_read_input_tokens"), output: n("output_tokens") };
    if (this.api === "chat") {
      const cached = Math.min(n("prompt_cached"), n("prompt_tokens"));
      return { fresh: n("prompt_tokens") - cached, cached, output: n("completion_tokens") };
    }
    const cached = Math.min(n("input_cached"), n("input_tokens"));
    return { fresh: n("input_tokens") - cached, cached, output: n("output_tokens") };
  }
}

// ---- the origins' frames ----

/** The most of a request's bytes in one message, and the most of a text message. */
export const FRAME = 65_536, TEXT = 4096;
const ORIGIN_PROOF_MAX = 16_000;
/** What an origin may send of an answer before its caller has taken any. */
export const CREDIT = 262_144;
/** What an origin signs to prove itself (domain `trial origin`): the service's own name and its challenge. */
export const originText = (host: string, challenge: string): Uint8Array => utf8.encode(`${host}\n${challenge}`);
/** A request's bytes as one message: its id, then the bytes. */
export function frame(id: number, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const f = new Uint8Array(4 + bytes.length);
  new DataView(f.buffer).setUint32(0, id);
  f.set(bytes, 4);
  return f;
}

// ---- the hub ----

/** Where the hub keeps its rows. Every call is one step (nothing is awaited inside it): a read, a change and a write
 * of a row with nothing awaited between them cannot cross another request's. */
export interface TrialStore {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
  delete(key: string): void;
}

/** A store in memory: the Deno relay's, and the tests'. */
export class MemoryStore implements TrialStore {
  readonly rows = new Map<string, string>();
  get<T>(key: string): T | undefined {
    const v = this.rows.get(key);
    return v === undefined ? undefined : JSON.parse(v) as T;
  }
  put(key: string, value: unknown): void {
    this.rows.set(key, JSON.stringify(value));
  }
  delete(key: string): void {
    this.rows.delete(key);
  }
}

/** What the hub knows of an origin's socket, kept on the socket itself (a Worker's object finds it there after a sleep). */
export interface OriginNote {
  host: string;
  challenge: string;
  at: number;
  key?: string;
  most?: number;
  ready?: boolean;
  gone?: boolean;
}

export interface Sock {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** The origins' sockets as the hub wants them (the Worker keeps them as its runtime's; the Deno relay in a map). */
export interface OriginSockets<S extends Sock> {
  add(s: S, note: OriginNote): void;
  list(): S[];
  note(s: S): OriginNote | undefined;
  keep(s: S, note: OriginNote): void;
}

/** A name's row: its key's hash, the computer's key it was given to, the last request's time, when the key was made
 * and when the name's first was; its day's tokens; its minute's requests. */
interface Row {
  key?: string;
  root?: string;
  at: number;
  made?: number;
  first?: number;
  day?: string;
  used?: number;
  total?: number;
  minute?: number;
  asked?: number;
}

/** A request under way: waiting in the line, or at an origin. */
interface Req<S> {
  id: number;
  name: string;
  root?: string;
  source?: string;
  tier: 0 | 1 | 2;
  tierUsed: number;
  api: Api;
  stream: boolean;
  bytes: number;
  reserve: number;
  headers: Record<string, string>;
  body: Uint8Array | ReadableStream<Uint8Array>;
  since: number;
  meter: Meter;
  answer: (r: Response) => void;
  origin?: S;
  status?: number;
  head?: boolean;
  done?: boolean;
  closing?: boolean;
  cut?: boolean; // (the service ended it: its time at its origin was over)
  want?: boolean;
  queued: Uint8Array[];
  c?: ReadableStreamDefaultController<Uint8Array>;
  timer?: ReturnType<typeof setTimeout>;
}

export const DAY = 24 * 3600_000;
const MINUTE = 60_000;
/** How long a request waits for its turn, how many may wait in all, how long one may take at its origin, how long an
 * origin has to prove itself, and how many names' trials a source may begin in a day. */
export const TURNS = { wait: 60_000, line: 64, longest: 20 * 60_000, proof: 10_000, firsts: 5 };

/** A day as the counts go by it: the UTC date. */
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface TrialOptions<S extends Sock> {
  settings: TrialSettings;
  store: TrialStore;
  sockets: OriginSockets<S>;
  /** For a test: what time it is, in milliseconds. */
  now?: () => number;
  /** One line for each origin that comes or goes and each request that ends: never what was asked or answered. */
  log?: (line: string) => void;
}

export class Trial<S extends Sock> {
  #o: TrialOptions<S>;
  /** Each name's requests at the model, waiting, and what they reserved; per-IP and total reserved. */
  #flights = new Map<string, { at: number; waiting: number; reserved: number }>();
  #ipReserved = new Map<string, number>();
  #rootReserved = new Map<string, number>();
  #reserved = 0;
  #line: Req<S>[] = [];
  /** What each origin has under way, by its socket (found anew after a sleep: then nothing was under way). */
  #mem = new Map<S, { load: number; reqs: Map<number, Req<S>> }>();
  #proving = new WeakSet<S>();
  #next = 1;

  constructor(o: TrialOptions<S>) {
    this.#o = o;
  }

  get settings(): TrialSettings {
    return this.#o.settings;
  }

  #now(): number {
    return this.#o.now?.() ?? Date.now();
  }

  #flight(name: string) {
    let f = this.#flights.get(name);
    if (!f) this.#flights.set(name, f = { at: 0, waiting: 0, reserved: 0 });
    return f;
  }

  #memOf(s: S) {
    let m = this.#mem.get(s);
    if (!m) this.#mem.set(s, m = { load: 0, reqs: new Map() });
    return m;
  }

  /**
   * A key for a name (or its key given up), for the computer whose signature the names service has checked (`root`:
   * that key's signing half). In one step once the key is made: its time is later than the last for the name, the
   * name's trial is not over, a name's first key is within its source's day, and the key before it is put out.
   */
  async issue(q: { name: string; root: string; at: number; op: "key" | "drop"; source: string }): Promise<{ status: number; body: Record<string, unknown> }> {
    const key = b64(random(32)), hash = await keyHash(key);
    const s = this.#o.settings, store = this.#o.store, now = this.#now(), row = store.get<Row>(`n:${q.name}`) ?? { at: 0 };
    if (q.at <= row.at) return { status: 409, body: { error: "a request for this name's trial came with a later time already: sign one with a later time", at: row.at } };
    if (q.op === "drop") {
      if (row.key) store.delete(`k:${row.key}`);
      store.put(`n:${q.name}`, { ...row, key: undefined, made: undefined, at: q.at });
      return { status: 200, body: { ok: true } };
    }
    const ends = s.days && row.first !== undefined ? row.first + s.days * DAY : undefined;
    if (ends !== undefined && now >= ends) return { status: 403, body: { error: `${q.name}'s trial ended on ${dayOf(ends)}`, ended: true } };
    if (row.first === undefined) {
      const src = store.get<{ day: string; count: number }>(`s:${q.source}`), day = dayOf(now), count = src?.day === day ? src.count : 0;
      if (count >= TURNS.firsts) return { status: 429, body: { error: "that is a lot of new trials from one place for one day; try again tomorrow" } };
      store.put(`s:${q.source}`, { day, count: count + 1 });
    }
    if (row.key) store.delete(`k:${row.key}`);
    const first = row.first ?? now;
    store.put(`k:${hash}`, q.name);
    store.put(`n:${q.name}`, { ...row, key: hash, root: q.root, at: q.at, made: now, first });
    this.#o.log?.(`trial: ${q.name} has a new key`);
    return { status: 200, body: { key, until: now + DAY, ...offerOf(s), ...(s.days ? { ends: first + s.days * DAY } : {}) } };
  }

  /** Cheap pre-body authentication check: whether `hash` currently maps to a live, non-expired trial key. */
  hasKey(hash: string): boolean {
    if (typeof hash !== "string" || !hash) return false;
    const store = this.#o.store, now = this.#now();
    const name = store.get<string>(`k:${hash}`), row = name === undefined ? undefined : store.get<Row>(`n:${name}`);
    return name !== undefined && !!row && row.key === hash && row.made !== undefined && now - row.made < DAY;
  }

  /**
   * A request for the model, its body read and edited (`contain`) and its key hashed by whoever took it in: let in if
   * its name's trial, minute and day and the service's day have room, then its turn waited for, and sent to an origin.
   * The answer's head is the response; its body follows as it comes, paced by what the caller takes.
   */
  ask(a: { hash: string; api: Api; stream: boolean; bound: number; bytes: number; body: Uint8Array | ReadableStream<Uint8Array>; headers: Record<string, string>; source?: string; signal?: AbortSignal }): Promise<Response> {
    const s = this.#o.settings, store = this.#o.store, now = this.#now();
    const name = store.get<string>(`k:${a.hash}`), row = name === undefined ? undefined : store.get<Row>(`n:${name}`);
    if (name === undefined || !row || row.key !== a.hash || row.made === undefined || now - row.made >= DAY) return Promise.resolve(refusal(a.api, "key", WORDS.key));
    const ends = s.days && row.first !== undefined ? row.first + s.days * DAY : undefined;
    if (ends !== undefined && now >= ends) return Promise.resolve(refusal(a.api, "over", WORDS.over(dayOf(ends))));
    const day = dayOf(now), minute = Math.floor(now / MINUTE), asked = row.minute === minute ? row.asked ?? 0 : 0;
    if (asked >= s.minute) {
      const wait = Math.max(1, Math.ceil(((minute + 1) * MINUTE - now) / 1000));
      return Promise.resolve(refusal(a.api, "minute", WORDS.minute(s.minute, wait), wait));
    }
    // (what its name has under way, looked at and not made: a request that is refused leaves nothing of its name)
    const flown = this.#flights.get(name), held = flown?.reserved ?? 0, all = store.get<{ day: string; used: number }>("all");
    const root = row.root, src = a.source && a.source.length <= 128 ? a.source : undefined;
    const dayUsed = (row.day === day ? row.used ?? 0 : 0) + held;
    const totalUsed = (row.total ?? 0) + held;
    const rootUsed = root ? (store.get<{ used: number }>(`r:${root}`)?.used ?? 0) + (this.#rootReserved.get(root) ?? 0) : 0;
    const ipRow = src ? store.get<{ day: string; used: number }>(`ip:${src}`) : undefined;
    const ipUsed = src ? (ipRow?.day === day ? ipRow.used : 0) + (this.#ipReserved.get(src) ?? 0) : 0;
    if (!s.soft) {
      if (s.total !== undefined && (totalUsed >= s.total || rootUsed >= s.total)) return Promise.resolve(refusal(a.api, "over", WORDS.total));
      if (dayUsed >= s.tokens) return Promise.resolve(refusal(a.api, "day", WORDS.day));
      if (s.ipTokens !== undefined && src && ipUsed >= s.ipTokens) return Promise.resolve(refusal(a.api, "day", WORDS.ipDay));
      if ((all?.day === day ? all.used : 0) + this.#reserved >= s.all) return Promise.resolve(refusal(a.api, "all", WORDS.all));
    }
    const tierUsed = Math.max(totalUsed, rootUsed, ipUsed);
    const tier: 0 | 1 | 2 = s.priority === undefined ? 0
      : tierUsed < s.priority ? 0
      : tierUsed < s.priority + (s.standard ?? 0) ? 1
      : 2;
    if ((flown?.waiting ?? 0) >= s.atOnce) return Promise.resolve(refusal(a.api, "line", WORDS.line(s.atOnce), 5));
    // (before a place is taken from anyone: nothing waiting gives its place to a request that is not let in)
    if (!this.#ready().length) return Promise.resolve(refusal(a.api, "down", WORDS.down, 30));
    if (this.#line.length >= TURNS.line) {
      // When full, let newer / higher-priority users preempt the lowest-priority queued request.
      let victim = -1;
      if (s.priority !== undefined) {
        for (let i = 0; i < this.#line.length; i++) {
          const q = this.#line[i];
          const worse = q.tier > tier || (q.tier === tier && tier === 2 && q.tierUsed > tierUsed);
          if (!worse) continue;
          if (victim < 0 || q.tier > this.#line[victim].tier || (q.tier === this.#line[victim].tier && q.tierUsed > this.#line[victim].tierUsed)) victim = i;
        }
      }
      if (victim < 0) return Promise.resolve(refusal(a.api, "busy", WORDS.busy, 10));
      const drop = this.#line[victim];
      drop.answer(refusal(drop.api, "busy", WORDS.busy, 10));
      this.#finish(drop);
    }
    // let in: counted in its minute, and its reservation held while it is under way
    store.put(`n:${name}`, { ...row, minute, asked: asked + 1 });
    const reserve = Math.ceil(a.bytes / 4) + a.bound;
    // (its name's count as it is kept now: the request whose place was taken above may have been this name's last,
    // and its count was put away with it; one held from before would be counted on, and kept by nobody)
    const f = this.#flight(name);
    f.reserved += reserve, f.waiting++, this.#reserved += reserve;
    if (src) this.#ipReserved.set(src, (this.#ipReserved.get(src) ?? 0) + reserve);
    if (root) this.#rootReserved.set(root, (this.#rootReserved.get(root) ?? 0) + reserve);
    return new Promise<Response>((answer) => {
      const r: Req<S> = { id: this.#next++, name, root, source: src, tier, tierUsed, api: a.api, stream: a.stream, bytes: a.bytes, reserve, headers: a.headers, body: a.body, since: now, meter: new Meter(a.api, a.stream), answer, queued: [] };
      this.#line.push(r);
      r.timer = setTimeout(() => (r.answer(refusal(r.api, "busy", WORDS.busy, 10)), this.#finish(r)), TURNS.wait);
      if (a.signal?.aborted) return this.#gone(r);
      a.signal?.addEventListener("abort", () => this.#gone(r), { once: true });
      this.#dispatch();
    });
  }

  /** The origins that may be given a request: proven, ready, staying, and still among the block's (others are closed). */
  #ready(): S[] {
    const now = this.#now(), out: S[] = [];
    for (const s of this.#o.sockets.list()) {
      const n = this.#o.sockets.note(s);
      if (!n) continue;
      if (!n.key) {
        if (now - n.at > TURNS.proof) s.close(4408, "an origin proves itself within 10 seconds");
        continue;
      }
      if (!this.#o.settings.origins.includes(n.key)) {
        s.close(4401, "not an origin of this trial");
        continue;
      }
      if (n.ready && !n.gone) out.push(s);
    }
    return out;
  }

  /** Each request that may go, to the ready origin with the most room; priority tiers put newer users first while keeping best-effort requests moving. */
  #dispatch(): void {
    const tiered = this.#o.settings.priority !== undefined;
    if (tiered && this.#line.length > 1) {
      const now = this.#now();
      const eff = (r: Req<S>) => (r.tier === 2 && now - r.since >= 45_000 ? 1 : r.tier);
      this.#line.sort((a, b) => eff(a) - eff(b) || a.tierUsed - b.tierUsed || a.since - b.since || a.id - b.id);
    }
    const ready = this.#ready();
    if (!ready.length) return;
    let totalCap = 0, tier2Active = 0;
    if (tiered) {
      for (const s of ready) {
        totalCap += this.#o.sockets.note(s)!.most ?? 0;
        for (const active of this.#memOf(s).reqs.values()) if (active.tier === 2) tier2Active++;
      }
    }
    const tier2Cap = Math.max(1, Math.floor(totalCap / 2));
    for (let i = 0; i < this.#line.length; i++) {
      const r = this.#line[i], f = this.#flight(r.name);
      const limit = tiered && r.tier === 2 ? 1 : this.#o.settings.atOnce;
      if (f.at >= limit) continue;
      if (tiered && r.tier === 2 && totalCap >= 2 && tier2Active >= tier2Cap) continue;
      let best: S | undefined, room = 0;
      for (const s of ready) {
        const left = (this.#o.sockets.note(s)!.most ?? 0) - this.#memOf(s).load;
        if (left > room) (best = s, room = left);
      }
      if (!best) return; // (no origin has room: none of the others can go either)
      this.#line.splice(i--, 1);
      f.waiting--, f.at++;
      if (r.tier === 2) tier2Active++;
      clearTimeout(r.timer);
      this.#send(r, best);
    }
  }

  #send(r: Req<S>, o: S): void {
    const m = this.#memOf(o);
    m.load++, m.reqs.set(r.id, r), r.origin = o;
    try {
      o.send(JSON.stringify({ t: "req", id: r.id, method: "POST", path: PATHS[r.api], headers: r.headers }));
    } catch {
      return this.#broke(r, "its origin went away");
    }
    r.timer = setTimeout(() => (r.cut = true, this.#cancel(r, "it took longer than 20 minutes")), TURNS.longest);
    // the body, in messages, as it is read; then that it is whole
    const send = (piece: Uint8Array) => {
      for (let at = 0; at < piece.length && !r.done; at += FRAME) o.send(frame(r.id, piece.subarray(at, at + FRAME)));
    };
    void (async () => {
      if (r.body instanceof Uint8Array) send(r.body);
      else {
        const reader = r.body.getReader();
        for (let p = await reader.read(); !p.done && !r.done; p = await reader.read()) send(p.value);
      }
      if (!r.done) o.send(JSON.stringify({ t: "sent", id: r.id }));
    })().catch(() => this.#cancel(r, "its request could not be sent"));
  }

  /** What an origin says. */
  async message(s: S, data: string | ArrayBuffer): Promise<void> {
    const n = this.#o.sockets.note(s);
    if (!n) return s.close(4400, "not an origin's socket");
    if (!n.key) {
      if (this.#proving.has(s)) return s.close(4400, "duplicate proof");
      this.#proving.add(s);
      try {
        return await this.#prove(s, n, data);
      } finally {
        this.#proving.delete(s);
      }
    }
    if (typeof data !== "string") return this.#bytes(s, new Uint8Array(data));
    if (data === "ping") return s.send("pong"); // (where the runtime does not answer it itself)
    if (data.length > TEXT) return s.close(4413, "a message too large");
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(data);
    } catch {
      return s.close(4400, "not a message of the trial's");
    }
    if (!m || typeof m !== "object") return s.close(4400, "not a message of the trial's");
    // (a request the service has let go of meanwhile, its caller gone: what its origin still says of it is passed over)
    const r = typeof m.id === "number" ? this.#memOf(s).reqs.get(m.id) : undefined;
    switch (m.t) {
      case "head":
        if (!Number.isInteger(m.status) || (m.status as number) < 200 || (m.status as number) > 599 || typeof m.type !== "string") break;
        if (r && !r.head && !r.done) this.#head(r, m.status as number, m.type.slice(0, 200));
        return;
      case "end":
        if (m.error !== undefined && typeof m.error !== "string") break;
        if (r && !r.done) this.#end(r, m.error === undefined ? undefined : (m.error as string).slice(0, 500));
        return;
      case "ready":
        if (typeof m.ok !== "boolean") break;
        this.#o.sockets.keep(s, { ...n, ready: m.ok });
        this.#o.log?.(`trial: origin ${n.key.slice(0, 8)}: its model ${m.ok ? "answers" : "does not answer"}`);
        if (m.ok) this.#dispatch();
        return;
      case "bye":
        this.#o.sockets.keep(s, { ...n, gone: true });
        if (!this.#memOf(s).load) s.close(1000, "bye");
        return;
    }
    s.close(4400, "not a message of the trial's");
  }

  async #prove(s: S, n: OriginNote, data: string | ArrayBuffer): Promise<void> {
    if (this.#now() - n.at > TURNS.proof) return s.close(4408, "an origin proves itself within 10 seconds");
    let m: Record<string, unknown> | undefined;
    try {
      m = typeof data === "string" && data.length <= ORIGIN_PROOF_MAX ? JSON.parse(data) : undefined;
    } catch { /* below */ }
    if (!m || typeof m !== "object") return s.close(4400, "not an origin's proof");
    if (m.v !== 5) return s.close(4426, "another version of the trial's origins");
    const pub = m.origin as Public, most = m.most;
    if (!checkPublic(pub) || typeof m.sig !== "string" || !SIG.test(m.sig) || !Number.isInteger(most) || (most as number) < 1 || (most as number) > 64) {
      return s.close(4400, "not an origin's proof");
    }
    const key = await fpOf(pub);
    if (!this.#o.settings.origins.includes(key) || !await verify(pub, "trial origin", originText(n.host, n.challenge), m.sig)) {
      return s.close(4401, "not an origin of this trial");
    }
    // a newer socket of the same origin takes the older one's place: that one is given nothing new, and goes once
    // what it has has ended
    for (const other of this.#o.sockets.list()) {
      const was = other === s ? undefined : this.#o.sockets.note(other);
      if (was?.key !== key || was.gone) continue;
      this.#o.sockets.keep(other, { ...was, gone: true });
      if (!this.#memOf(other).load) other.close(4409, "a newer socket of this origin took its place");
    }
    this.#o.sockets.keep(s, { ...n, key, most: most as number, ready: true });
    s.send(JSON.stringify({ t: "ok" }));
    this.#o.log?.(`trial: origin ${key.slice(0, 8)} is in (${most} at once)`);
    this.#dispatch();
  }

  #bytes(s: S, b: Uint8Array): void {
    if (b.length < 4 || b.length > 4 + FRAME) return s.close(4413, "not a request's bytes");
    const r = this.#memOf(s).reqs.get(new DataView(b.buffer, b.byteOffset, b.length).getUint32(0));
    if (!r || !r.head || r.done) return; // (what was on its way when the caller went away)
    const piece = b.slice(4);
    r.meter.add(piece);
    if (r.want && r.c) {
      r.want = false;
      r.c.enqueue(piece);
      this.#grant(r, piece.length);
    } else r.queued.push(piece);
  }

  #grant(r: Req<S>, n: number): void {
    try {
      if (!r.done) r.origin?.send(JSON.stringify({ t: "more", id: r.id, n }));
    } catch { /* gone: its closing ends the request */ }
  }

  /** The model's answer began: the caller is answered with its status, and its body as the origin sends it. */
  #head(r: Req<S>, status: number, type: string): void {
    r.head = true, r.status = status;
    const body = status === 204 || status === 304 ? null : new ReadableStream<Uint8Array>({
      start: (c) => void (r.c = c),
      pull: (c) => {
        const p = r.queued.shift();
        if (p) return void (c.enqueue(p), this.#grant(r, p.length));
        if (r.closing) return c.close();
        r.want = true;
      },
      cancel: () => this.#gone(r),
    }, { highWaterMark: 0 });
    const headers: Record<string, string> = { "content-type": type, "cache-control": "no-store" };
    if (this.#o.settings.priority !== undefined) {
      headers["x-io-trial-tier"] = r.tier === 0 ? "priority" : r.tier === 1 ? "fast" : "best-effort";
    }
    r.answer(new Response(body, { status, headers }));
  }

  /** The answer is whole, or broke off (`error`); before its head, no answer came (what it reached is counted, `#finish`). */
  #end(r: Req<S>, error?: string): void {
    if (!r.head) {
      r.answer(refusal(r.api, "unreachable", WORDS.unreachable(error ?? "its origin ended without an answer")));
      return this.#finish(r);
    }
    if (error !== undefined) {
      try {
        r.c?.error(new Error(`the trial model's answer broke off: ${error}`));
      } catch { /* closed */ }
    } else {
      r.closing = true;
      if (r.want && !r.queued.length) {
        r.want = false;
        try {
          r.c?.close();
        } catch { /* closed */ }
      }
    }
    this.#finish(r);
  }

  /** The caller went away: its origin stops asking the model, and what it used so far is counted. */
  #gone(r: Req<S>): void {
    if (r.done) return;
    if (r.origin) this.#tell(r, { t: "cancel", id: r.id });
    if (!r.head) r.answer(refusal(r.api, "busy", WORDS.busy));
    this.#finish(r);
  }

  /** Ended by the service itself (its time is over, or its body could not be sent): as if the caller went away. */
  #cancel(r: Req<S>, why: string): void {
    if (r.done) return;
    this.#tell(r, { t: "cancel", id: r.id });
    this.#broke(r, why);
  }

  #broke(r: Req<S>, why: string): void {
    if (r.done) return;
    if (!r.head) r.answer(refusal(r.api, "unreachable", WORDS.unreachable(why)));
    else {
      try {
        r.c?.error(new Error(`the trial model's answer broke off: ${why}`));
      } catch { /* closed */ }
    }
    this.#finish(r);
  }

  #tell(r: Req<S>, m: Record<string, unknown>): void {
    try {
      r.origin?.send(JSON.stringify(m));
    } catch { /* gone */ }
  }

  /** A request is over, however: its place, its reservation and its tokens are settled, and the next one may go. */
  #finish(r: Req<S>, tokens?: number): void {
    if (r.done) return;
    r.done = true;
    clearTimeout(r.timer);
    const f = this.#flight(r.name), store = this.#o.store;
    if (r.origin) {
      const m = this.#mem.get(r.origin);
      if (m) {
        m.load--, m.reqs.delete(r.id);
        if (!m.load && this.#o.sockets.note(r.origin)?.gone) r.origin.close(4409, "it said bye, or a newer socket took its place");
      }
      f.at--;
    } else {
      const i = this.#line.indexOf(r);
      if (i >= 0) this.#line.splice(i, 1);
      f.waiting--;
    }
    f.reserved -= r.reserve, this.#reserved -= r.reserve;
    if (r.source) {
      const left = (this.#ipReserved.get(r.source) ?? 0) - r.reserve;
      if (left > 0) this.#ipReserved.set(r.source, left);
      else this.#ipReserved.delete(r.source);
    }
    if (r.root) {
      const left = (this.#rootReserved.get(r.root) ?? 0) - r.reserve;
      if (left > 0) this.#rootReserved.set(r.root, left);
      else this.#rootReserved.delete(r.root);
    }
    if (!f.at && !f.waiting) this.#flights.delete(r.name);
    r.meter.end();
    // (a stream that did not end whole may not have said its output yet: each event that passed is a token of it at least)
    const said = r.meter.usage, status = r.status ?? 0;
    const u = said && r.stream && !r.closing ? { ...said, output: Math.max(said.output, r.meter.events) } : said;
    // (what the model's server refused cost it nothing; what said nothing is estimated by its bytes and events; one that
    // reached an origin and ended before any answer came, its input at least, which the model may have read, and where
    // the service cut it, all it held in reserve for it: only what never left the line costs nothing)
    const n = tokens ?? (status >= 400 && status < 500 ? 0 : u ? counted(u)
      : r.head ? Math.ceil(r.bytes / 4) + (r.stream ? r.meter.events : Math.ceil(r.meter.bytes / 4))
      : r.origin ? (r.cut ? r.reserve : Math.ceil(r.bytes / 4)) : 0);
    const now = this.#now(), day = dayOf(now);
    if (n) {
      const row = store.get<Row>(`n:${r.name}`);
      if (row) store.put(`n:${r.name}`, { ...row, day, used: (row.day === day ? row.used ?? 0 : 0) + n, total: (row.total ?? 0) + n });
      if (r.root) {
        const rr = store.get<{ used: number }>(`r:${r.root}`);
        store.put(`r:${r.root}`, { used: (rr?.used ?? 0) + n });
      }
      if (r.source) {
        const ip = store.get<{ day: string; used: number }>(`ip:${r.source}`);
        store.put(`ip:${r.source}`, { day, used: (ip?.day === day ? ip.used : 0) + n });
      }
      const all = store.get<{ day: string; used: number }>("all");
      store.put("all", { day, used: (all?.day === day ? all.used : 0) + n });
    }
    const how = u ? `${u.fresh} new, ${u.cached} cached, ${u.output} out` : r.head ? "estimated" : r.origin ? r.cut ? "its reservation: the service cut it" : "its input: no answer came" : "not asked";
    this.#o.log?.(`trial: ${r.name} ${PATHS[r.api]} ${r.status ?? "-"} ${n} tokens (${how}) in ${now - r.since} ms`);
    this.#dispatch();
  }

  /**
   * An origin dials in: it is told its challenge, and has 10 seconds to prove itself; one that has not then is closed
   * (whatever else happens meanwhile: a socket that says nothing holds a place of its source's).
   */
  open(s: S, host: string): void {
    const challenge = b64(random(32));
    this.#o.sockets.add(s, { host, challenge, at: this.#now() });
    s.send(JSON.stringify({ challenge }));
    const late = setTimeout(() => {
      if (this.#o.sockets.note(s)?.key) return;
      try {
        s.close(4408, "an origin proves itself within 10 seconds");
      } catch { /* closed already */ }
    }, TURNS.proof + 50);
    (globalThis as { Deno?: { unrefTimer(id: number): void } }).Deno?.unrefTimer(late as unknown as number);
  }

  /** An origin's socket closed: what it had under way breaks, and the line goes to the others. */
  closed(s: S): void {
    const m = this.#mem.get(s);
    this.#mem.delete(s);
    for (const r of m?.reqs.values() ?? []) this.#broke(r, "its origin went away");
    this.#dispatch();
  }

  /** For a test: what is under way and waiting. */
  get busy(): { line: number; at: number } {
    let at = 0;
    for (const m of this.#mem.values()) at += m.load;
    return { line: this.#line.length, at };
  }

  /** How many names have a request waiting or under way: between its requests, nothing is kept of a name here. */
  get names(): number {
    return this.#flights.size;
  }
}
