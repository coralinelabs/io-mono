// The trial model (SPEC §18), for real on real sockets: the Deno relay with its names service and a trial, the origin
// as it runs (src/relay/origin.ts) dialing it, and a stand-in model behind the origin that speaks the three APIs, as a
// model's server answers them (with what it used, or without; slowly, or never ending), and says what it was asked.
// The Cloudflare relay runs the same hub in an object of its own (deploy/relay-cf/worker.ts).
import { NameService5 } from "../src/core/names5.ts";
import { assert, assertEquals } from "./assert.ts";
import { type BoxPublic, certify, exportSecret, generate, type Identity, importSecret, sign } from "../src/core/keys.ts";
import { claimOf, signBind, trialText } from "../src/core/setup.ts";
import { fileEvents, type NameRec } from "../src/relay/names.ts";
import { Relay } from "../src/relay/relay.ts";
import { type Origin, readKey, startOrigin } from "../src/relay/origin.ts";
import { BODY, contain, counted, DAY, dayOf, keyHash, LETS, MemoryStore, Meter, offerOf, type OriginNote, Trial, type TrialSettings, trialOf, trialSettings, TURNS, WORDS } from "../src/relay/trial.ts";

const text = new TextDecoder(), bytes = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(check: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 8000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await sleep(20);
  }
}
const io = (name: string, fn: () => Promise<void>) =>
  Deno.test({
    name,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: () => {
      let late: ReturnType<typeof setTimeout> | undefined;
      const never = new Promise<void>((_, no) => late = setTimeout(() => no(new Error("it did not finish")), 60_000));
      return Promise.race([fn(), never]).finally(() => clearTimeout(late));
    },
  });

const SETTINGS: TrialSettings = trialSettings({ model: "lab-model-1", context: 65536, answer: 4096, tokens: 1_000_000, minute: 100, atOnce: 4, all: 50_000_000, origins: [] });

/** A stand-in for the model's server: the three APIs, streamed or whole, with usage; and what it was asked. */
function standIn() {
  const asked: { path: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const state = { aborted: 0, produced: 0, models: 0, down: false };
  const sse = (events: unknown[], hold?: AbortSignal, big = 0) =>
    new ReadableStream<Uint8Array>({
      async pull(c) {
        if (big) {
          if (state.produced >= big) return c.close();
          const piece = new Uint8Array(65536).fill(97);
          state.produced += piece.length;
          return c.enqueue(piece);
        }
        const e = events.shift();
        if (e !== undefined) return c.enqueue(bytes.encode(`data: ${JSON.stringify(e)}\n\n`));
        if (!hold) return c.close();
        // (a stream that never ends ends only when its asker goes away: that is what is counted as aborted)
        await new Promise<void>((r) => hold.addEventListener("abort", () => (state.aborted++, r()), { once: true }));
        c.close();
      },
    });
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") return state.down ? new Response("down", { status: 503 }) : (state.models++, Response.json({ data: [{ id: "x" }] }));
    const body = await req.json() as Record<string, unknown>;
    asked.push({ path: url.pathname, body, headers: Object.fromEntries(req.headers) });
    const said = JSON.stringify(body.messages ?? body.input ?? "");
    const stream = body.stream === true, hang = said.includes("hang") ? req.signal : undefined;
    // (a model slow to answer what is not streamed: whole after three seconds, or nothing, its asker gone)
    if (said.includes("slow")) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, 3000);
        req.signal.addEventListener("abort", () => (clearTimeout(t), state.aborted++, r()), { once: true });
      });
      if (req.signal.aborted) return new Response("gone");
    }
    if (said.includes("fail")) return Response.json({ error: { message: "no" } }, { status: 400 });
    if (said.includes("big")) return new Response(sse([], undefined, 48 << 20), { headers: { "content-type": "application/octet-stream" } });
    if (said.includes("plain")) return Response.json({ answer: "x".repeat(400) });
    if (url.pathname === "/v1/messages") {
      if (!stream) return Response.json({ type: "message", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 1000 } });
      return new Response(
        sse([
          { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 1 } } },
          { type: "content_block_delta", delta: { text: "h" } },
          { type: "content_block_delta", delta: { text: "i" } },
          { type: "message_delta", usage: { output_tokens: 20 } },
          { type: "message_stop" },
        ], hang),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    const usage = url.pathname === "/v1/responses"
      ? { input_tokens: 1100, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 20 }
      : { prompt_tokens: 1100, prompt_tokens_details: { cached_tokens: 1000 }, completion_tokens: 20 };
    if (!stream) return Response.json({ id: "a", usage });
    const asks = (body.stream_options as { include_usage?: boolean } | undefined)?.include_usage;
    return new Response(sse([{ choices: [{ delta: { content: "hi" } }] }, ...(asks ? [{ choices: [], usage }] : []), ...(hang ? [] : [])], hang), { headers: { "content-type": "text/event-stream" } });
  });
  return { url: `http://127.0.0.1:${server.addr.port}`, asked, state, stop: () => server.shutdown() };
}

/** A relay with a names service and the trial; a clock the test moves; the trial's rows, to read. */
function relay(settings: TrialSettings, opts: { trial?: boolean } = {}) {
  const names = new Map<string, NameRec>(), store = new MemoryStore(), lines: string[] = [];
  const clock = { now: Date.parse("2026-11-22T10:00:00Z") };
  const named = (name: string) => ({ get: () => Promise.resolve(names.get(name)), put: (rec: NameRec) => Promise.resolve(void names.set(name, rec)) });
  const r = new Relay({
    names: named, local: true,
    trial: opts.trial === false ? undefined : { settings, store, now: () => clock.now, log: (l) => lines.push(l) },
  });
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req, info) => r.handle(req, info));
  const port = server.addr.port, host = `127.0.0.1:${port}`, url = `http://${host}`;
  return { r, names, named, boxes: new Map<string, { root: Identity; box: BoxPublic }>(), store, lines, clock, host, url, stop: async () => (r.close(), await server.shutdown()) };
}
type Started = ReturnType<typeof relay>;

let claimingDevice: Promise<Identity> | undefined;
/** The claim a device makes for `name` at that relay's names service, as its setup note makes it. */
const claimBy = (at: Started, name: string, device: Identity) =>
  claimOf({ name, relay: at.url, device: device.pub, deviceName: "a test", until: Date.now() + 60_000 });

/** A box's keys, and its name bound to it at that relay's names service (as a setup leaves it). */
async function bound(at: Started, name: string): Promise<{ root: Identity; box: BoxPublic }> {
  const existing = at.boxes.get(name);
  if (existing) return existing;
  const [root, daemon, device] = await Promise.all([generate(), generate(), claimingDevice ??= generate()]);
  const box: BoxPublic = { root: root.pub, key: daemon.pub, cert: await certify(root, daemon.pub) };
  const names = new NameService5(at.url, fileEvents(at.named), { allowLocalRelay: true });
  const claim = await claimBy(at, name, device);
  assert((await names.claim(name, claim)).ok);
  const bind = await signBind(device.party, { origin: at.url, name, n: 1, claimDigest: claim.claimDigest, box, relay: at.url, recovery: "A".repeat(86) });
  assert((await names.bind(name, bind)).ok);
  const made = { root, box };
  at.boxes.set(name, made);
  return made;
}

/** A key request, signed as a box's door signs it. */
async function keyFor(at: Started, name: string, root: Identity, o: { at?: number; op?: "key" | "drop"; host?: string } = {}) {
  const when = o.at ?? at.clock.now, op = o.op ?? "key";
  const sig = await sign(root, "trial", trialText(op, o.host ?? at.host, name, when));
  const r = await fetch(`${at.url}/model/key`, { method: "POST", body: JSON.stringify({ name, at: when, sig, ...(op === "drop" ? { drop: true } : {}) }) });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}

/** An origin with a key of its own, which the trial's block names. */
async function origin(at: Started, model: string, most = 4): Promise<{ o: Origin; pub: string }> {
  const key = await generate({ extractable: true }), seed = exportSecret(key), pub = key.fp;
  at.r.opts.trial!.settings.origins.push(pub);
  const o = startOrigin({ relay: at.url, seed, model, most, every: 150, patience: 0, log: () => {} });
  await until(() => o.connected);
  return { o, pub };
}

const MESSAGES = { model: "deepseek-flash", max_tokens: 256000, stream: true, thinking: { type: "enabled" }, messages: [{ role: "user", content: "hello" }] };
/** Asks the trial's model as a harness does, through the gateway that puts the key in. */
function ask(at: Started, key: string, path = "/v1/messages", body: Record<string, unknown> = MESSAGES, more: Record<string, string> = {}, signal?: AbortSignal) {
  return fetch(`${at.url}/model${path}`, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", accept: "text/event-stream", "anthropic-version": "2023-06-01", "x-api-key": key, ...more },
    body: JSON.stringify(body),
  });
}
const usedBy = (at: Started, name: string) => (at.store.get<{ used?: number }>(`n:${name}`)?.used ?? 0);

io("trial: a relay lends a model where its deployment says so: the offer anyone may read, the one model's list, and nothing else under /model", async () => {
  const none = relay(SETTINGS, { trial: false }), at = relay({ ...SETTINGS, origins: [], days: 30 });
  try {
    const no = await fetch(`${none.url}/model`);
    assertEquals([no.status, (await no.json()).error], [404, "this service lends no model"]);
    const offer = await fetch(`${at.url}/model`);
    assertEquals(offer.headers.get("access-control-allow-origin"), "*");
    assertEquals(await offer.json(), { model: "lab-model-1", context: 65536, answer: 4096, tokens: 1_000_000, minute: 100, atOnce: 4, days: 30 });
    const list = await (await fetch(`${at.url}/model/v1/models`)).json();
    // (with the tokens it takes in one request, where vLLM and SGLang say it: a recipe sizes its program by that)
    assertEquals([list.object, list.data[0].id, list.data[0].type, list.first_id, list.data[0].max_model_len], ["list", "lab-model-1", "model", "lab-model-1", 65536]);
    // (a harness's upload of an image fails as an API's request for a path it lacks fails: it sends the image inline)
    const files = await fetch(`${at.url}/model/v1/files`, { method: "POST", body: "x" });
    assertEquals([files.status, (await files.json()).error.type], [404, "not_found_error"]);
    const other = await fetch(`${at.url}/model/v1/embeddings`, { method: "POST", body: "{}" });
    assertEquals([other.status, (await other.json()).error.code], [404, "not_found"]);
    // with no key, or one that is none: the shape of the API asked, and the word that a box asks for another
    const keyless = await fetch(`${at.url}/model/v1/messages`, { method: "POST", body: "{}" });
    assertEquals([keyless.status, keyless.headers.get("io-trial"), (await keyless.json()).error.type], [401, "unknown", "authentication_error"]);
    const wrong = await ask(at, "no-such-key", "/v1/chat/completions", { messages: [] });
    assertEquals([wrong.status, wrong.headers.get("io-trial"), (await wrong.json()).error], [401, "unknown", { message: WORDS.key, type: "invalid_request_error", code: "invalid_api_key" }]);
  } finally {
    await none.stop(), await at.stop();
  }
});

io("trial: a name's key is given to the computer of the box it points at, on its signature; each request good once; a key good for a day, until the next or until it is given up", async () => {
  const at = relay({ ...SETTINGS, origins: [] });
  try {
    const { root } = await bound(at, "alice");
    const first = await keyFor(at, "alice", root);
    assertEquals(first.status, 200);
    assert(typeof first.body.key === "string" && /^[A-Za-z0-9_-]{43}$/.test(first.body.key as string), "a key, spelled as a key is");
    assertEquals([first.body.until, first.body.model, first.body.tokens], [at.clock.now + DAY, "lab-model-1", 1_000_000]);
    // the same request again, or one signed with an earlier time: good once, and the last time taken is said
    assertEquals((await keyFor(at, "alice", root)).status, 409);
    const earlier = await keyFor(at, "alice", root, { at: at.clock.now - 1000 });
    assertEquals([earlier.status, earlier.body.at], [409, at.clock.now]);
    // another signer; a name not bound; another service's name in the text; a time outside the ten minutes
    assertEquals((await keyFor(at, "alice", await generate(), { at: at.clock.now + 1 })).status, 403);
    assertEquals((await keyFor(at, "nobody", root, { at: at.clock.now + 2 })).status, 403);
    assertEquals((await keyFor(at, "alice", root, { at: at.clock.now + 3, host: "relay.example.org" })).status, 403);
    assertEquals((await keyFor(at, "alice", root, { at: at.clock.now + 11 * 60_000 })).status, 400);
    const claimed = await generate();
    const names = new NameService5(at.url, fileEvents(at.named));
    assert((await names.claim("carol", await claimBy(at, "carol", claimed))).ok);
    assertEquals((await keyFor(at, "carol", claimed, { at: at.clock.now + 4 })).status, 403);
    // the key is known: it is refused for want of an origin, not for itself
    assertEquals((await ask(at, first.body.key as string)).status, 529);
    // a new key puts the one before out at once
    const second = await keyFor(at, "alice", root, { at: at.clock.now + 5 });
    assertEquals(second.status, 200);
    const old = await ask(at, first.body.key as string);
    assertEquals([old.status, old.headers.get("io-trial")], [401, "unknown"]);
    assertEquals((await ask(at, second.body.key as string)).status, 529);
    // given up, it is known no more; and a key a day old is known no more
    assertEquals((await keyFor(at, "alice", root, { at: at.clock.now + 6, op: "drop" })).body, { ok: true });
    assertEquals((await ask(at, second.body.key as string)).status, 401);
    const third = await keyFor(at, "alice", root, { at: at.clock.now + 7 });
    at.clock.now += DAY;
    assertEquals((await ask(at, third.body.key as string)).status, 401);
    // what the service keeps of a key: its hash, never the key
    for (const v of at.store.rows.values()) assert(![first, second, third].some((k) => v.includes(k.body.key as string)), "no key is kept");
  } finally {
    await at.stop();
  }
});

io("trial: a name's trial ends the days its deployment says after its first key, and a source begins five names' trials a day", async () => {
  const at = relay({ ...SETTINGS, origins: [], days: 30 });
  try {
    const { root } = await bound(at, "dora");
    const first = await keyFor(at, "dora", root);
    assertEquals(first.body.ends, at.clock.now + 30 * DAY);
    at.clock.now += 29 * DAY + DAY / 2;
    const late = await keyFor(at, "dora", root);
    assertEquals(late.status, 200);
    at.clock.now += DAY / 2;
    const over = await keyFor(at, "dora", root);
    assertEquals([over.status, over.body.ended], [403, true]);
    // a key it had, used after the end: the plain words, in the shape of a quota, which a harness does not ask again for
    const used = await ask(at, late.body.key as string);
    const said = await used.json();
    assertEquals([used.status, said.error.type, said.error.code, said.error.message], [429, "rate_limit_error", "insufficient_quota", WORDS.over("2026-12-22")]);
    // five names' first keys from one source in a day; a sixth waits for the next day; a name's next key is no first
    for (let i = 0; i < 5; i++) assertEquals((await keyFor(at, `name${i}`, (await bound(at, `name${i}`)).root)).status, 200);
    const sixth = await bound(at, "name9");
    assertEquals((await keyFor(at, "name9", sixth.root)).status, 429);
    assertEquals((await keyFor(at, "name0", (await bound(at, "name0")).root, { at: at.clock.now + 1 })).status, 200);
    at.clock.now += DAY;
    assertEquals((await keyFor(at, "name9", sixth.root)).status, 200);
  } finally {
    await at.stop();
  }
});

io("trial: the three APIs through a real origin: the model is asked what the harness asked but for the model, the answer's bound and a stream's usage, and each answer is counted as it said, cached input at a tenth", async () => {
  const model = standIn(), at = relay({ ...SETTINGS, origins: [] });
  const { o } = await origin(at, model.url);
  try {
    const key = (await keyFor(at, "erin", (await bound(at, "erin")).root)).body.key as string;
    const r = await ask(at, key, "/v1/messages", MESSAGES, { "x-deepseek-harness-user-id": "u1", cookie: "c=1" });
    assertEquals([r.status, r.headers.get("content-type"), r.headers.get("cache-control")], [200, "text/event-stream", "no-store"]);
    const said = await r.text();
    assert(said.includes('"message_stop"') && said.includes('"text":"i"'), "the answer as the model gave it");
    const seen = model.asked[0];
    assertEquals([seen.path, seen.body.model, seen.body.max_tokens, seen.body.thinking], ["/v1/messages", "lab-model-1", 4096, { type: "enabled" }]);
    assertEquals([seen.headers["anthropic-version"], seen.headers["x-api-key"], seen.headers["authorization"], seen.headers["x-deepseek-harness-user-id"], seen.headers.cookie], ["2023-06-01", undefined, undefined, undefined, undefined]);
    await until(() => usedBy(at, "erin") === 220);
    // chat completions, streamed: asked to say its usage, and counted by it
    const chat = await ask(at, key, "/v1/chat/completions", { model: "x", stream: true, max_completion_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    assert((await chat.text()).includes('"usage"'));
    assertEquals([model.asked[1].body.stream_options, model.asked[1].body.max_completion_tokens], [{ include_usage: true }, 100]);
    await until(() => usedBy(at, "erin") === 440);
    // the Responses API, whole
    const resp = await ask(at, key, "/v1/responses", { model: "x", input: "hi" });
    assertEquals([(await resp.json()).id, model.asked[2].body.max_output_tokens], ["a", 4096]);
    await until(() => usedBy(at, "erin") === 660);
    // an answer that says nothing it used: its request's bytes and its own, by four
    const plain = { model: "x", input: "plain" }, answer = await (await ask(at, key, "/v1/responses", plain)).text();
    await until(() => usedBy(at, "erin") === 660 + Math.ceil(JSON.stringify(plain).length / 4) + Math.ceil(answer.length / 4));
    const before = usedBy(at, "erin");
    // what the model's server refused cost it nothing
    assertEquals((await ask(at, key, "/v1/responses", { input: "fail" })).status, 400);
    await sleep(100);
    assertEquals(usedBy(at, "erin"), before);
    assertEquals((at.store.get<{ used: number }>("all"))!.used, before);
    // too large, or not one object: refused before anything is asked
    const big = await fetch(`${at.url}/model/v1/messages`, { method: "POST", headers: { "x-api-key": key }, body: "x".repeat(BODY + 1) });
    assertEquals([big.status, (await big.json()).error.type], [413, "request_too_large"]);
    const list = await fetch(`${at.url}/model/v1/chat/completions`, { method: "POST", headers: { "x-api-key": key }, body: "[]" });
    assertEquals([list.status, (await list.json()).error.type], [400, "invalid_request_error"]);
    assert(at.lines.some((l) => l.startsWith("trial: erin /v1/messages 200 220 tokens (100 new, 1000 cached, 20 out)")), at.lines.join("\n"));
  } finally {
    await o.stop(), await at.stop(), await model.stop();
  }
});

io("trial: only what each API's clients send goes on to the model: more replies than one, or work in the background, are refused in the API's shape and never asked; other weights cannot be named", async () => {
  const model = standIn(), at = relay({ ...SETTINGS, origins: [] });
  const { o } = await origin(at, model.url);
  try {
    const key = (await keyFor(at, "lena", (await bound(at, "lena")).root)).body.key as string;
    const n = await ask(at, key, "/v1/chat/completions", { messages: [{ role: "user", content: "hi" }], n: 4 });
    assertEquals([n.status, await n.json()], [400, { error: { message: "The trial gives one reply to a request: n is 1.", type: "invalid_request_error", code: "invalid_request" } }]);
    const background = await ask(at, key, "/v1/responses", { input: "hi", background: true });
    assertEquals([background.status, (await background.json()).error.message], [400, "The trial answers a request while it is asked: it takes no background request."]);
    assertEquals(model.asked.length, 0, "neither was asked of the model");
    // a server's own controls (SGLang's adapter, its request id, a second weights' name) go nowhere
    const chat = await ask(at, key, "/v1/chat/completions", { model: "lab-model-1:adapter", messages: [{ role: "user", content: "hi" }], lora_path: "private-tune", rid: "x", return_hidden_states: true, n: 1 });
    assertEquals(chat.status, 200);
    await chat.text();
    assertEquals(Object.keys(model.asked[0].body).sort(), ["max_tokens", "messages", "model"]);
    assertEquals(model.asked[0].body.model, "lab-model-1");
    const resp = await ask(at, key, "/v1/responses", { input: "hi", store: true, previous_response_id: "r1" });
    await resp.text();
    assertEquals([model.asked[1].body.store, model.asked[1].body.previous_response_id], [false, undefined]);
  } finally {
    await o.stop(), await at.stop(), await model.stop();
  }
});

io("trial: a request the model never answered is counted all the same once it reached an origin: its reservation where the service cut it, its input where its origin or its caller went first; one that waited in line and went is not", async () => {
  const model = standIn(), at = relay({ ...SETTINGS, origins: [], atOnce: 1, tokens: 1e9, all: 1e9 });
  let { o } = await origin(at, model.url);
  const was = TURNS.longest;
  try {
    const key = (await keyFor(at, "morgan", (await bound(at, "morgan")).root)).body.key as string;
    const slow = { model: "x", max_tokens: 100, messages: [{ role: "user", content: "slow" }] }, len = JSON.stringify(slow).length;
    // cut by the service: what it held in reserve for it (its input, by four, and the answer it allowed)
    TURNS.longest = 400;
    const cut = await ask(at, key, "/v1/messages", slow);
    assertEquals([cut.status, (await cut.json()).error.type], [502, "api_error"]);
    await until(() => usedBy(at, "morgan") === Math.ceil(len / 4) + 100);
    TURNS.longest = was;
    // its origin went away first: its input
    let before = usedBy(at, "morgan");
    const going = ask(at, key, "/v1/messages", slow);
    await until(() => model.asked.length === 2);
    await o.stop();
    assertEquals((await going).status, 502);
    await until(() => usedBy(at, "morgan") === before + Math.ceil(len / 4));
    ({ o } = await origin(at, model.url));
    // its caller went first: its input; and one that waited in line behind it and went, nothing
    before = usedBy(at, "morgan");
    const first = new AbortController(), second = new AbortController();
    const one = ask(at, key, "/v1/messages", slow, {}, first.signal).catch(() => undefined);
    await until(() => model.asked.length === 3);
    const two = ask(at, key, "/v1/messages", slow, {}, second.signal).catch(() => undefined);
    await sleep(200);
    second.abort();
    await two;
    first.abort();
    await one;
    await until(() => usedBy(at, "morgan") === before + Math.ceil(len / 4));
    await sleep(200);
    assertEquals(usedBy(at, "morgan"), before + Math.ceil(len / 4), "the one that never left the line costs nothing");
    assert(at.lines.some((l) => l.includes("(its reservation: the service cut it)")) && at.lines.some((l) => l.includes("(its input: no answer came)")), at.lines.join("\n"));
  } finally {
    TURNS.longest = was;
    await o.stop(), await at.stop(), await model.stop();
  }
});

io("trial: a socket that says it is an origin and proves nothing is closed when its time to prove itself is over, with nothing asked of it", async () => {
  const at = relay({ ...SETTINGS, origins: [] }), was = TURNS.proof;
  TURNS.proof = 300;
  try {
    const ws = new WebSocket(`${at.url.replace("http", "ws")}/model/origin`);
    const said: string[] = [];
    ws.onmessage = (e) => said.push(String(e.data));
    const closed = new Promise<number>((r) => ws.onclose = (e) => r(e.code));
    const t0 = Date.now(), code = await closed;
    assertEquals(code, 4408);
    assert(Date.now() - t0 < 2000 && said.length === 1 && said[0].startsWith('{"challenge":'), `${Date.now() - t0} ms, ${said.join(" ")}`);
  } finally {
    TURNS.proof = was;
    await at.stop();
  }
});

io("trial: a name's minute, its day, the service's day, and its places at once: refused in the API's shape and in plain words, or waiting its turn", async () => {
  const model = standIn(), at = relay({ ...SETTINGS, origins: [], minute: 3, tokens: 500, all: 1200, atOnce: 2 });
  const { o } = await origin(at, model.url, 8);
  try {
    const erin = (await keyFor(at, "erin", (await bound(at, "erin")).root)).body.key as string;
    for (let i = 0; i < 3; i++) await (await ask(at, erin)).text();
    const minute = await ask(at, erin);
    const m = await minute.json();
    assertEquals([minute.status, m.error.type, +minute.headers.get("retry-after")! > 0], [429, "rate_limit_error", true]);
    assert(m.error.message.startsWith("The trial takes 3 requests a minute from one workspace: ask again in "), m.error.message);
    at.clock.now += 60_000;
    // three answers of 220: the third was let in below 500, and with it the day is spent
    await until(() => usedBy(at, "erin") === 660);
    const day = await ask(at, erin);
    assertEquals([day.status, await day.json()], [429, { type: "error", error: { type: "rate_limit_error", message: WORDS.day, code: "insufficient_quota" } }]);
    const chat = await ask(at, erin, "/v1/chat/completions", { messages: [] });
    assertEquals(await chat.json(), { error: { message: WORDS.day, type: "insufficient_quota", code: "insufficient_quota" } });
    // the next UTC day renews it; the service's own day is shared by every name: 1,100 counted, one more let in
    at.clock.now = Date.parse("2026-11-23T00:00:01Z");
    const fred = (await keyFor(at, "fred", (await bound(at, "fred")).root)).body.key as string;
    const gina = (await keyFor(at, "gina", (await bound(at, "gina")).root)).body.key as string;
    for (const k of [erin, erin, fred, fred, gina]) await (await ask(at, k)).text();
    await until(() => (at.store.get<{ used: number }>("all"))!.used === 1100);
    await (await ask(at, gina)).text();
    const all = await ask(at, erin);
    assertEquals([all.status, (await all.json()).error.message], [429, WORDS.all]);
  } finally {
    await o.stop(), await at.stop(), await model.stop();
  }
});

io("trial: a name's places at the model at once: the rest wait their turn, as many again at most; one ends, and a waiting one goes", async () => {
  const model = standIn(), at = relay({ ...SETTINGS, origins: [], atOnce: 2 });
  const { o } = await origin(at, model.url, 8);
  try {
    const key = (await keyFor(at, "hal", (await bound(at, "hal")).root)).body.key as string;
    const hang = { ...MESSAGES, messages: [{ role: "user", content: "hang" }] }, stops = [0, 1, 2, 3].map(() => new AbortController());
    const hung = () => model.asked.filter((a) => JSON.stringify(a.body).includes("hang")).length;
    const going = stops.map((c) => ask(at, key, "/v1/messages", hang, {}, c.signal).catch(() => undefined));
    await until(() => hung() === 2);
    await sleep(150);
    assertEquals([hung(), at.r && hung()], [2, 2], "no more than two at the model at once");
    const fifth = await ask(at, key, "/v1/messages", hang);
    assertEquals([fifth.status, (await fifth.json()).error.message], [429, WORDS.line(2)]);
    stops[0].abort();
    await until(() => hung() === 3);
    for (const c of stops) c.abort();
    await Promise.all(going);
    await until(() => model.state.aborted >= 3);
  } finally {
    await o.stop(), await at.stop(), await model.stop();
  }
});

Deno.test("trial: an authorized request that grows past the byte limit during rewriting gets a 413 before dispatch", async () => {
  const key = await keyHash("active"), store = new MemoryStore();
  store.put(`k:${key}`, "ivy");
  store.put("n:ivy", { key, made: Date.now() });
  const relay = new Relay({
    names: () => ({ get: () => Promise.resolve(undefined), put: () => Promise.resolve() }),
    trial: { settings: SETTINGS, store },
  });
  try {
    // The caller's JSON fits by one byte. Adding the model and answer bound puts it over the origin's limit.
    const body = JSON.stringify({ messages: ["é".repeat((BODY - 18) / 2)] });
    assertEquals(bytes.encode(body).length, BODY - 1);
    const req = new Request("http://127.0.0.1/model/v1/messages", { method: "POST", headers: { "x-api-key": "active" }, body });
    const info = { remoteAddr: { transport: "tcp", hostname: "192.0.2.1", port: 1 } } as Deno.ServeHandlerInfo;
    const res = await relay.handle(req, info);
    assertEquals([res.status, (await res.json()).error.type], [413, "request_too_large"]);
  } finally {
    relay.close();
  }
});

io("trial: origins: who may be one, how two share the load, what becomes of what one had when it goes, and one whose model does not answer", async () => {
  const one = standIn(), two = standIn(), at = relay({ ...SETTINGS, origins: [] });
  try {
    const key = (await keyFor(at, "ivy", (await bound(at, "ivy")).root)).body.key as string;
    // no origin: answered at once, as overloaded (Anthropic's 529, OpenAI's 503), with when to ask again
    const none = await ask(at, key);
    assertEquals([none.status, none.headers.get("retry-after"), (await none.json()).error], [529, "30", { type: "overloaded_error", message: WORDS.down }]);
    // an origin with a key the block does not name is let in for nothing
    const stranger = startOrigin({ relay: at.url, seed: exportSecret(await generate({ extractable: true })), model: one.url, every: 150, log: () => {} });
    await sleep(400);
    assertEquals(stranger.connected, false);
    await stranger.stop();
    // two origins, one place each: two requests at once, one at each
    const a = await origin(at, one.url, 1), b = await origin(at, two.url, 1);
    const hang = { ...MESSAGES, messages: [{ role: "user", content: "hang" }] };
    const first = await ask(at, key, "/v1/messages", hang), second = await ask(at, key, "/v1/messages", hang);
    assertEquals([first.status, second.status, one.asked.length, two.asked.length], [200, 200, 1, 1]);
    // the one with the first goes away: its answer breaks off, and the model is no longer asked
    const reading = first.text().then(() => "whole", () => "broke");
    await a.o.stop();
    assertEquals(await reading, "broke");
    await until(() => one.state.aborted === 1);
    void second.body?.cancel();
    await until(() => two.state.aborted === 1);
    // its model stops answering: after two questions unanswered it is given nothing, and comes back when it answers
    two.state.down = true;
    await until(async () => (await ask(at, key, "/v1/responses", { input: "x" })).status === 503);
    two.state.down = false;
    await until(async () => (await ask(at, key, "/v1/responses", { input: "x" })).status === 200);
    await b.o.stop();
  } finally {
    await at.stop(), await one.stop(), await two.stop();
  }
});

io("trial: an answer is paced by what its caller takes, so a caller that reads slowly holds back only its own; one that goes away stops the model's request, and what passed is counted", async () => {
  const model = standIn(), at = relay({ ...SETTINGS, origins: [], tokens: 1e12, all: 1e12 });
  const { o } = await origin(at, model.url);
  try {
    const key = (await keyFor(at, "jay", (await bound(at, "jay")).root)).body.key as string;
    const slow = await ask(at, key, "/v1/responses", { input: "big" });
    await sleep(600);
    assert(model.state.produced < 24 << 20, `the model was not read far ahead of the caller: ${model.state.produced} bytes`);
    // meanwhile another request of the same name is answered whole
    assertEquals((await (await ask(at, key, "/v1/responses", { input: "x" })).json()).id, "a");
    let total = 0;
    for await (const piece of slow.body!) total += piece.length;
    assertEquals(total, 48 << 20);
    // a caller that goes away: the model's request is aborted, and what passed is counted (no usage was said)
    const before = usedBy(at, "jay"), stop = new AbortController();
    const going = await ask(at, key, "/v1/messages", { ...MESSAGES, messages: [{ role: "user", content: "hang" }] }, {}, stop.signal);
    const reader = going.body!.getReader();
    await reader.read();
    stop.abort();
    await until(() => model.state.aborted >= 1);
    await until(() => usedBy(at, "jay") > before);
    // and where the origin's fetch has let go of the signal it was given, as Deno's does at a garbage collection once
    // nothing holds the answer but its body's reader (in carry() once V8 has compiled it): the origin stops the model's
    // answer all the same (this caller lets go by its reader)
    const real = globalThis.fetch;
    globalThis.fetch = (to: RequestInfo | URL, init?: RequestInit) => real(to, String(to).startsWith(`${model.url}/`) ? { ...init, signal: undefined } : init);
    try {
      const again = (await ask(at, key, "/v1/messages", { ...MESSAGES, messages: [{ role: "user", content: "hang" }] })).body!.getReader();
      await again.read();
      await again.cancel();
      await until(() => model.state.aborted >= 2);
    } finally {
      globalThis.fetch = real;
    }
  } finally {
    await o.stop(), await at.stop(), await model.stop();
  }
});

Deno.test("trial: the block is read whole or not at all, by the name of what is wrong; the Worker's variable is the block, empty for none, and missing is no none", () => {
  const ok = { model: "m", context: 2048, answer: 1024, tokens: 10, minute: 1, atOnce: 1, all: 10, origins: [] };
  assertEquals(trialSettings({ ...ok, about: "words", days: 30 }), { model: "m", context: 2048, answer: 1024, tokens: 10, minute: 1, atOnce: 1, all: 10, days: 30, origins: [] });
  const no = (change: Record<string, unknown>, says: string) => {
    let said = "";
    try {
      trialSettings({ ...ok, ...change });
    } catch (e) {
      said = (e as Error).message;
    }
    assert(said.includes(says), `refused, naming ${says}: ${said || "taken"}`);
  };
  no({ model: "a b" }, "model"), no({ context: 512 }, "context"), no({ answer: 4096 }, "answer"), no({ tokens: 0 }, "tokens");
  no({ minute: 1.5 }, "minute"), no({ atOnce: 65 }, "atOnce"), no({ all: "10" }, "all"), no({ days: 0 }, "days");
  no({ origins: ["x"] }, "origins"), no({ atonce: 1 }, '"atonce" is nothing it holds');
  // (soft puts a name that used more behind instead of refusing it: only beside priority, which says when)
  no({ soft: true }, "soft is true only beside priority");
  no({ standard: 5 }, "standard is given only beside priority");
  assertEquals(trialSettings({ ...ok, soft: true, priority: 5 }), { model: "m", context: 2048, answer: 1024, tokens: 10, priority: 5, soft: true, minute: 1, atOnce: 1, all: 10, origins: [] });
  const pub = "a".repeat(85) + "A";
  no({ origins: [pub, pub] }, "origins");
  assertEquals(trialOf(""), null);
  assert("no" in (trialOf(undefined) as object) && "no" in (trialOf("{") as object));
  // (a block that lists no origin lends nothing: nobody could answer what it lent)
  assertEquals(trialOf(JSON.stringify(ok)), null);
  assertEquals(trialOf(JSON.stringify({ ...ok, origins: [pub] })), { ...ok, origins: [pub] });
  assertEquals(offerOf({ ...ok, days: 3 }), { model: "m", context: 2048, answer: 1024, tokens: 10, minute: 1, atOnce: 1, days: 3 });
});

Deno.test("trial: what changes in a request, and what an answer says it used, for each API", () => {
  const s = trialSettings({ model: "m", context: 2048, answer: 1000, tokens: 10, minute: 1, atOnce: 1, all: 10, origins: [] });
  const of = (api: "messages" | "chat" | "responses", body: unknown) => {
    const c = contain(api, bytes.encode(JSON.stringify(body)), s);
    return "why" in c ? c : { ...c, body: JSON.parse(text.decode(c.body)) };
  };
  // what goes on is what each API's clients send, and nothing else (SPEC §18): the rest is left out, whatever it is
  assertEquals(of("messages", { model: "x", max_tokens: 5000, extra: [1], dsh_plugin_packages: { v: 1 }, thinking: { type: "enabled" }, lora_path: "a" }), {
    body: { model: "m", max_tokens: 1000, thinking: { type: "enabled" } },
    stream: false,
    bound: 1000,
  });
  assertEquals(of("chat", { max_tokens: 10, stream: true, stream_options: { other: 1 } }), { body: { max_tokens: 10, stream: true, stream_options: { include_usage: true }, model: "m" }, stream: true, bound: 10 });
  assertEquals(of("chat", { max_completion_tokens: 2000, max_tokens: 50, n: 1, best_of: 3, rid: "r", stream_options: { include_usage: true } }), { body: { max_completion_tokens: 1000, max_tokens: 50, model: "m" }, stream: false, bound: 50 });
  assertEquals(of("chat", {}), { body: { model: "m", max_tokens: 1000 }, stream: false, bound: 1000 });
  assertEquals(of("responses", { max_output_tokens: -3 }), { body: { max_output_tokens: 1000, model: "m", store: false }, stream: false, bound: 1000 });
  // Codex's request, field by field as it sends it (store false; its metadata left out)
  const codex = { model: "x", stream: true, input: [], tools: [], tool_choice: "auto", parallel_tool_calls: true, reasoning: { summary: "auto" }, store: false, include: ["reasoning.encrypted_content"], prompt_cache_key: "k", client_metadata: { session_id: "s" } };
  assertEquals(of("responses", codex), {
    body: { model: "m", stream: true, input: [], tools: [], tool_choice: "auto", parallel_tool_calls: true, reasoning: { summary: "auto" }, store: false, include: ["reasoning.encrypted_content"], prompt_cache_key: "k", max_output_tokens: 1000 },
    stream: true,
    bound: 1000,
  });
  // more replies than one, or work after the answer: refused in words, and the model is not asked
  assertEquals(of("chat", { n: 2 }), { status: 400, why: "The trial gives one reply to a request: n is 1." });
  assertEquals(of("responses", { background: true }), { status: 400, why: "The trial answers a request while it is asked: it takes no background request." });
  assertEquals(of("responses", { background: false, store: true, previous_response_id: "r" }), { body: { store: false, model: "m", max_output_tokens: 1000 }, stream: false, bound: 1000 });
  assert(!LETS.chat.has("n") && !LETS.responses.has("background") && !LETS.messages.has("lora_path"), "the lists name what goes on, and nothing that picks other weights or other work");
  assertEquals((of("messages", [1]) as { status: number }).status, 400);
  const meter = (api: "messages" | "chat" | "responses", stream: boolean, pieces: string[]) => {
    const m = new Meter(api, stream);
    for (const p of pieces) m.add(bytes.encode(p));
    m.end();
    return { usage: m.usage, events: m.events };
  };
  // a stream's numbers come in two events, and in pieces that split its lines anywhere
  const events = 'data: {"type":"message_start","message":{"usage":{"input_tokens":300,"cache_creation_input_tokens":7,"cache_read_input_tokens":13000}}}\n\ndata: {"type":"content_block_delta"}\n\ndata: {"type":"message_delta","usage":{"output_tokens":40}}\n\n';
  const cut = [events.slice(0, 33), events.slice(33, 140), events.slice(140)];
  assertEquals(meter("messages", true, cut), { usage: { fresh: 307, cached: 13000, output: 40 }, events: 3 });
  assertEquals(counted({ fresh: 307, cached: 13000, output: 40 }), 1647);
  assertEquals(meter("chat", true, ['data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":40}}}\n', "data: [DONE]\n"]).usage, { fresh: 10, cached: 40, output: 5 });
  assertEquals(meter("responses", false, ['{"usage":{"input_tokens":9,"output_tokens":', '2,"input_tokens_details":{"cached_tokens":4}}}']).usage, { fresh: 5, cached: 4, output: 2 });
  assertEquals(meter("responses", true, ["data: {}\n"]), { usage: undefined, events: 1 });
});

Deno.test("trial: an origin's key is a file only its user reads, and holds a key", async () => {
  const dir = await Deno.makeTempDir(), file = `${dir}/key`;
  try {
    const key = await generate({ extractable: true });
    await Deno.writeTextFile(file, JSON.stringify(exportSecret(key)) + "\n", { mode: 0o600 });
    assertEquals((await importSecret(await readKey(file))).fp, key.fp);
    await Deno.chmod(file, 0o644);
    let said = "";
    await readKey(file).catch((e) => said = e.message);
    assert(said.includes("only this user can read"), said);
    await Deno.writeTextFile(`${dir}/bad`, "not a key\n", { mode: 0o600 });
    await readKey(`${dir}/bad`).catch((e) => said = e.message);
    assert(said.includes("does not hold an origin's key"), said);
    // the credential systemd hands a service of its own user: root's, 0400, and an ACL that lets that user read it,
    // whose mask stat says as the group's bits (0440). Taken as that; any other file so is not; nor one others read
    await Deno.chmod(file, 0o440);
    said = "";
    await readKey(file).catch((e) => said = e.message);
    assert(said.includes("only this user can read"), said);
    assertEquals((await importSecret(await readKey(file, true))).fp, key.fp);
    await Deno.chmod(file, 0o444);
    said = "";
    await readKey(file, true).catch((e) => said = e.message);
    assert(said.includes("others can read"), said);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("trial: welcome steer injects system prompt server-side, and ipTokens + total + computer-key caps hold across names", async () => {
  const s = trialSettings({ model: "m", context: 8192, answer: 512, tokens: 1000, ipTokens: 1200, total: 1500, steer: true, minute: 10, atOnce: 2, all: 10_000, origins: [] });
  for (const [api, body] of [
    ["messages", { model: "x", messages: [{ role: "user", content: "hi" }] }],
    ["chat", { model: "x", messages: [{ role: "user", content: "hi" }] }],
    ["responses", { model: "x", input: "hi" }],
  ] as const) {
    const c = contain(api, new TextEncoder().encode(JSON.stringify(body)), s);
    assert(!("why" in c), JSON.stringify(c));
    const out = JSON.parse(new TextDecoder().decode(c.body));
    const injected = api === "messages" ? out.system : api === "responses" ? out.instructions : out.messages[0]?.content;
    assert(typeof injected === "string" && injected.includes("welcome model") && injected.includes("set_model"), `${api}: ${injected}`);
  }
  // it says of the service what the block gives and nothing more: here caps and no tiers, so neither speeds nor that it
  // never cuts off; with priority alone, two speeds and still no word of a cutoff; and who lends it, where it is named
  const said = (b: TrialSettings) => {
    const c = contain("responses", bytes.encode("{}"), b);
    assert(!("why" in c));
    return JSON.parse(text.decode(c.body)).instructions as string;
  };
  assert(!/priority|best-effort|cut off|cutoff/.test(said(s)), said(s));
  const tiered = said({ ...s, priority: 100, by: "Example Labs" });
  assert(tiered.startsWith("You are running on the welcome model lent by Example Labs, a shared service (priority speed at first, then best-effort behind newer users once higher usage is reached). Once,"), tiered);
  const store = new MemoryStore();
  let t = 1_700_000_000_000;
  const sock = { send() {}, close() {} };
  const notes = new Map<typeof sock, { host: string; challenge: string; at: number; key?: string; most?: number; ready?: boolean; gone?: boolean }>();
  const s2 = { ...s, origins: ["A".repeat(86)] };
  const hub = new Trial({
    settings: s2,
    store,
    now: () => t,
    sockets: { add: (x, n) => notes.set(x, n), list: () => [...notes.keys()], note: (x) => notes.get(x), keep: (x, n) => notes.set(x, n) },
  });
  notes.set(sock, { host: "h", challenge: "c", at: t, key: s2.origins[0], most: 4, ready: true });
  const a = await hub.issue({ name: "alice", root: "ROOT1", at: 1, op: "key", source: "203.0.113.9" });
  const b = await hub.issue({ name: "bob", root: "ROOT2", at: 1, op: "key", source: "203.0.113.9" });
  const ah = await keyHash(a.body.key as string), bh = await keyHash(b.body.key as string);
  // Simulate 900 tokens used by alice from IP 203.0.113.9, leaving 300 in shared ipTokens (1200)
  store.put("n:alice", { ...store.get<Record<string, unknown>>("n:alice")!, day: new Date(t).toISOString().slice(0, 10), used: 900, total: 900 });
  store.put("ip:203.0.113.9", { day: new Date(t).toISOString().slice(0, 10), used: 1200 });
  const blockedIp = await hub.ask({ hash: bh, api: "chat", stream: false, bound: 10, bytes: 20, body: new Uint8Array(), headers: {}, source: "203.0.113.9" });
  assertEquals(blockedIp.status, 429);
  assert((await blockedIp.text()).includes("Preferences"));
  // Next day resets daily IP cap, but ROOT1 lifetime total cap (1500) blocks a re-claimed name from the same computer key
  t += DAY;
  const a2 = await hub.issue({ name: "alice2", root: "ROOT1", at: 2, op: "key", source: "198.51.100.2" });
  const a2h = await keyHash(a2.body.key as string);
  store.put("r:ROOT1", { used: 1500 });
  const blockedRoot = await hub.ask({ hash: a2h, api: "chat", stream: false, bound: 10, bytes: 20, body: new Uint8Array(), headers: {}, source: "198.51.100.2" });
  assertEquals(blockedRoot.status, 429);
  assert((await blockedRoot.text()).includes("welcome allowance is used up"));
  void ah;
});

Deno.test("trial: soft tiered scheduling prioritizes newer users (100k priority, 500k fast, best-effort beyond) with no hard cap", async () => {
  const s = trialSettings({
    model: "m",
    context: 8192,
    answer: 512,
    tokens: 600_000,
    priority: 100_000,
    standard: 500_000,
    soft: true,
    steer: true,
    minute: 30,
    atOnce: 3,
    all: 500_000,
    origins: ["A".repeat(86)],
  });
  const offer = offerOf(s);
  assertEquals([offer.priority, offer.standard, offer.soft], [100_000, 500_000, true]);
  const steered = contain("chat", new TextEncoder().encode(JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] })), s);
  assert(!("why" in steered));
  const sys = JSON.parse(new TextDecoder().decode(steered.body)).messages[0].content as string;
  assert(sys.includes("do not refuse tasks") && sys.includes("ask_secret"), sys);
  assert(sys.startsWith("You are running on the welcome model lent by the service this workspace was set up with, a shared service (priority speed at first, then fast standard speed, then best-effort behind newer users once higher usage is reached; the tokens it uses never cut it off). Once,"), sys);

  const store = new MemoryStore();
  const t = 1_700_000_000_000, day = new Date(t).toISOString().slice(0, 10);
  const sent: number[] = [];
  const sock = {
    send(d: string | ArrayBuffer | Uint8Array) {
      if (typeof d === "string") {
        const m = JSON.parse(d);
        if (m.t === "req") sent.push(m.id);
      }
    },
    close() {},
  };
  const notes = new Map<typeof sock, { host: string; challenge: string; at: number; key?: string; most?: number; ready?: boolean; gone?: boolean }>();
  const hub = new Trial({
    settings: s,
    store,
    now: () => t,
    sockets: { add: (x, n) => notes.set(x, n), list: () => [...notes.keys()], note: (x) => notes.get(x), keep: (x, n) => notes.set(x, n) },
  });
  notes.set(sock, { host: "h", challenge: "c", at: t, key: s.origins[0], most: 1, ready: true });
  const mk = async (name: string, root: string, ip: string, used: number) => {
    const k = await hub.issue({ name, root, at: 1, op: "key", source: ip });
    const row = store.get<Record<string, unknown>>(`n:${name}`)!;
    store.put(`n:${name}`, { ...row, day, used, total: used });
    store.put(`r:${root}`, { used });
    return await keyHash(k.body.key as string);
  };
  // Even far above `all` and `tokens`, soft mode never returns 429.
  store.put("all", { day, used: 9_999_999 });
  const blocker = await mk("blk", "R0", "198.51.100.1", 0);
  const heavy = await mk("heavy", "R1", "198.51.100.2", 800_000); // Tier 2 (best-effort)
  const fast = await mk("fast", "R2", "198.51.100.3", 250_000);   // Tier 1 (fast)
  const fresh = await mk("fresh", "R3", "198.51.100.4", 0);       // Tier 0 (priority)

  const go = (hash: string, ip: string) => hub.ask({ hash, api: "chat", stream: false, bound: 10, bytes: 20, body: new Uint8Array(), headers: {}, source: ip });
  const pBlk = go(blocker, "198.51.100.1"); // id 1 occupies the single slot immediately
  const pHeavy = go(heavy, "198.51.100.2"); // id 2 queued first (Tier 2)
  const pFast = go(fast, "198.51.100.3");   // id 3 queued second (Tier 1)
  const pFresh = go(fresh, "198.51.100.4"); // id 4 queued last (Tier 0)
  assertEquals(sent, [1]);

  const finish = async (id: number) => {
    await hub.message(sock, JSON.stringify({ t: "head", id, status: 200, type: "application/json" }));
    await hub.message(sock, JSON.stringify({ t: "end", id }));
  };
  await finish(1);
  assertEquals(sent, [1, 4], "Tier 0 new user dispatched before Tier 1 and Tier 2");
  await finish(4);
  assertEquals(sent, [1, 4, 3], "Tier 1 fast user dispatched before Tier 2");
  await finish(3);
  assertEquals(sent, [1, 4, 3, 2], "Tier 2 heavy user still answered without hard cutoff");
  await finish(2);
  const [rBlk, rFresh, rFast, rHeavy] = await Promise.all([pBlk, pFresh, pFast, pHeavy]);
  assertEquals([rBlk.status, rFresh.status, rFast.status, rHeavy.status], [200, 200, 200, 200]);
  assertEquals([rFresh.headers.get("x-io-trial-tier"), rFast.headers.get("x-io-trial-tier"), rHeavy.headers.get("x-io-trial-tier")], ["priority", "fast", "best-effort"]);
  for (const r of [rBlk, rFresh, rFast, rHeavy]) await r.body?.cancel();
});

Deno.test("trial: with 64 waiting, a request of a better tier takes the place of the worst placed only where it is let in: while no origin is ready it is refused, and nothing waiting is", async () => {
  const s = trialSettings({ model: "m", context: 8192, answer: 512, tokens: 1e12, priority: 1000, minute: 1000, atOnce: 64, all: 1e12, origins: ["A".repeat(86)] });
  const store = new MemoryStore(), t = 1_700_000_000_000, sock = { send() {}, close() {} }, notes = new Map<typeof sock, OriginNote>();
  const hub = new Trial({ settings: s, store, now: () => t, sockets: { add: (x, n) => notes.set(x, n), list: () => [...notes.keys()], note: (x) => notes.get(x), keep: (x, n) => notes.set(x, n) } });
  notes.set(sock, { host: "h", challenge: "c", at: t, key: s.origins[0], most: 1, ready: true });
  const keyed = async (name: string, used: number) => {
    const k = await hub.issue({ name, root: name, at: 1, op: "key", source: name });
    store.put(`n:${name}`, { ...store.get<Record<string, unknown>>(`n:${name}`)!, day: dayOf(t), used, total: used });
    return await keyHash(k.body.key as string);
  };
  const heavy = await keyed("heavy", 5000), fresh = await keyed("fresh", 0), stop = new AbortController(), answered: Response[] = [];
  const go = (hash: string) => hub.ask({ hash, api: "chat", stream: false, bound: 10, bytes: 20, body: new Uint8Array(), headers: {}, signal: stop.signal });
  // a name of the third tier (one at the model at once): one request at the origin's one place, and 64 waiting
  const waiting = Array.from({ length: 65 }, () => go(heavy).then((r) => (answered.push(r), r)));
  assertEquals(hub.busy, { line: 64, at: 1 });
  // its model stops answering: a request of the first tier is refused for want of a ready origin, and takes nobody's place
  await hub.message(sock, JSON.stringify({ t: "ready", ok: false }));
  const down = await go(fresh);
  assertEquals([down.status, (await down.json()).error.code], [503, "unavailable"]);
  assertEquals([hub.busy, answered.length], [{ line: 64, at: 1 }, 0], "nothing waiting was refused for it");
  // it answers again: the request of the first tier takes the place of the waiting one that used the most, refused in its stead
  await hub.message(sock, JSON.stringify({ t: "ready", ok: true }));
  const taking = go(fresh);
  await sleep(0);
  assertEquals([hub.busy, answered.length, answered[0]?.status, (await answered[0]?.json())?.error.code], [{ line: 64, at: 1 }, 1, 503, "busy"]);
  stop.abort();
  for (const r of await Promise.all([...waiting, taking])) if (!r.bodyUsed) await r.body?.cancel();
});
