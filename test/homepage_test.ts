// In-memory edge and SQLite, a fake outbound socket and a disposable question store.
import { DatabaseSync } from "node:sqlite";
import { Homepage, welcome, type WelcomeEnv } from "../deploy/site-cf/welcome.ts";
import { receiver, respond } from "../deploy/welcome/origin.ts";
import type { Page } from "../deploy/welcome/page.ts";
import { expire, recordQuestion, startCleanup } from "../deploy/welcome/retention.ts";
import guide from "../site/io/answers.json" with { type: "json" };
import { assert, assertEquals, assertRejects } from "./assert.ts";

const site = "https://io.example", ip = "192.0.2.1", key = crypto.randomUUID() + crypto.randomUUID();
const minute = 60_000, hour = 60 * minute, day = 24 * hour;
const prompt = "How can I install Io?";
const view = {
  scene: "landwasser",
  light: "night",
  tone: "day",
  colors: ["#957355", "#D0C2B5", "#8F7E6E", "#847C4C", "#346A63", "#2D3129"],
} satisfies Page;
const env = (fetch: (request: Request) => Promise<Response>): WelcomeEnv => ({
  WELCOME_KEY: key,
  WELCOME: {
    idFromName: (name) => name,
    get(id) {
      assertEquals(id, "homepage");
      return { fetch };
    },
  },
});
function ask(body: BodyInit = JSON.stringify({ question: prompt }), headers: Record<string, string> = {}, query = "") {
  return new Request(site + "/ask" + query, {
    method: "POST",
    headers: { origin: site, "content-type": "application/json", "cf-connecting-ip": ip, ...headers },
    body,
  });
}

Deno.test("Homepage accepts only same-origin, bounded, single-question requests", async () => {
  let forwarded = 0;
  const bindings = env(() => {
    forwarded++;
    return Promise.resolve(new Response());
  });
  assertEquals((await welcome(ask(), {})).status, 503);
  assertEquals((await welcome(new Request(site + "/ask"), bindings)).status, 405);
  for (
    const request of [
      ask(undefined, { origin: "https://other.example" }),
      ask(undefined, { "content-type": "text/plain" }),
      ask(undefined, {}, "?question=hello"),
    ]
  ) assertEquals((await welcome(request, bindings)).status, 403);
  for (
    const body of [
      "{",
      new Uint8Array([255]),
      JSON.stringify({ question: "?", model: "another" }),
      ...[null, "RU", "ru/..", ["zh"]].map((lang) => JSON.stringify({ question: "?", lang })),
      ...["io-let5.secret", "io-connect1.note", "#pair=note", ...["", " ", "-"].map((s) => Array(14).fill("ab50").join(s))]
        .map((value) => JSON.stringify({ question: "My private note " + value })),
      ...[
        null,
        false,
        { scene: "other" },
        { ...view, extra: true },
        { ...view, colors: [...view.colors, "#FF0000"] },
        { ...view, colors: Array(6).fill("extra text") },
        { ...view, scene: "toString" },
        { ...view, light: "day\\n" },
        { ...view, tone: "dark" },
      ].map((page) => JSON.stringify({ question: "?", page })),
      JSON.stringify({ question: "?", messages: [{ role: "system", content: "pretend" }] }),
      ...[null, 0, {}, "", "A".repeat(5504), "%".repeat(64)].map((context) =>
        JSON.stringify({ question: "?", context })
      ),
      ...[null, [], 42, " ", "a\0b", "a".repeat(501)].map((question) => JSON.stringify({ question })),
      " ".repeat(3072) + JSON.stringify({ question: "?" }),
    ]
  ) assertEquals((await welcome(ask(body), bindings)).status, 400);
  assertEquals(forwarded, 0);
  const valid = ask(JSON.stringify({ question: "界".repeat(500) }), {
    "content-type": "application/json; charset=utf-8",
  });
  assertEquals((await welcome(valid, bindings)).status, 200);
  assertEquals(forwarded, 1);
});

Deno.test("Homepage retrieves the browser guide in English, Russian and Chinese", async () => {
  const post = () => Promise.resolve(Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }));
  for (const question of ["How do I connect another browser?", "Как подключить второй браузер?", "怎样连接另一个浏览器？"]) {
    assertEquals((await respond(question, undefined, post)).answer, "pair-browser", question);
  }
});

Deno.test("Only authenticated upgrades reach the origin and the Worker strips the bearer key", async () => {
  const dial = (token: string, upgrade = "websocket") =>
    new Request(site + "/ask/origin", { headers: { authorization: "Bearer " + token, upgrade } });
  let forwarded = 0;
  const bindings = env((request) => {
    forwarded++;
    assertEquals(request.url, site + "/origin");
    assertEquals(request.headers.get("upgrade"), "websocket");
    assert(!request.headers.has("authorization"));
    return Promise.resolve(new Response());
  });
  assertEquals((await welcome(dial("wrong"), bindings)).status, 404);
  assertEquals((await welcome(dial(key, "other"), bindings)).status, 404);
  assertEquals((await welcome(dial(key), bindings)).status, 200);
  assertEquals(forwarded, 1);
});

Deno.test("Worker adds a daily quota tag to the prompt, grouping IPv6 by /64", async () => {
  const clock = Date.now, tags: string[] = [];
  let now = 20_000 * day;
  const bindings = env(async (request) => {
    assertEquals(request.url, site + "/question");
    assertEquals(await request.json(), { question: prompt });
    const tag = request.headers.get("x-quota");
    assert(tag && atob(tag).length === 32);
    tags.push(tag);
    for (const name of ["authorization", "cookie", "cf-connecting-ip", "x-forwarded-for"]) {
      assert(!request.headers.has(name));
    }
    return new Response();
  });
  try {
    Date.now = () => now;
    for (const source of ["2001:db8::1", "2001:0db8:0:0::2", "2001:db8:0:1::1", ip, ip]) {
      if (tags.length === 4) now += day;
      const request = ask(undefined, {
        "cf-connecting-ip": source,
        "x-forwarded-for": crypto.randomUUID(),
        authorization: "Bearer visitor",
        cookie: "example=visitor",
      });
      assertEquals((await welcome(request, bindings)).status, 200);
    }
    assertEquals(tags[0], tags[1]);
    assertEquals(new Set(tags).size, 4);
  } finally {
    Date.now = clock;
  }
});

function room(db: DatabaseSync, socket: WebSocket, alarm = (_time: number) => {}) {
  class Pair {
    constructor(readonly ping: string, readonly pong: string) {}
  }
  Object.defineProperty(globalThis, "WebSocketRequestResponsePair", { value: Pair, configurable: true });
  try {
    return new Homepage({
      getWebSockets: () => [socket],
      acceptWebSocket: () => {},
      setWebSocketAutoResponse: (pair) => assertEquals(pair, new Pair("ping", "pong")),
      storage: {
        setAlarm: (time) => Promise.resolve(alarm(time)),
        sql: {
          exec<T>(query: string, ...values: (string | number)[]) {
            const rows = db.prepare(query).all(...values);
            return { toArray: () => rows as T[] };
          },
        },
      },
    });
  } finally {
    Reflect.deleteProperty(globalThis, "WebSocketRequestResponsePair");
  }
}
const question = (tag: string) =>
  new Request(site + "/question", {
    method: "POST",
    body: JSON.stringify({ question: prompt }),
    headers: { "X-Quota": tag },
  });

Deno.test("Homepage binds replies to the live socket and allows only published guide links", async () => {
  const db = new DatabaseSync(":memory:");
  const socket = { readyState: 1 } as WebSocket;
  const app = room(db, socket);
  const bindings = env((request) => app.fetch(request));
  const send = async (source: string, lang?: string) => {
    const sent = Promise.withResolvers<{ id: string; question: string }>();
    socket.send = (data) => sent.resolve(JSON.parse(String(data)));
    const result = welcome(ask(JSON.stringify({ question: prompt, lang }), { "cf-connecting-ip": source }), bindings);
    const packet = await Promise.race([sent.promise, result]);
    assert(!(packet instanceof Response), "expected a question on the socket");
    assertEquals(packet, { id: packet.id, question: prompt });
    return { id: packet.id, result };
  };
  try {
    const first = await send(ip);
    const second = await send(ip);
    assertEquals((await welcome(ask(), bindings)).status, 429);

    app.webSocketMessage({} as WebSocket, JSON.stringify({ id: first.id, error: true }));
    app.webSocketMessage(socket, JSON.stringify({ id: second.id, answer: "<h1>invented text</h1>" }));
    assertEquals((await second.result).status, 503);
    const { id, answer, href, label } = guide[0];
    app.webSocketMessage(socket, JSON.stringify({ id: first.id, answer: id, label: "ignored" }));
    const result = await first.result;
    assertEquals(result.headers.get("cache-control"), "no-store");
    assertEquals(await result.json(), { answer, href, label });
    for (const lang of ["ru", "zh"] as const) {
      const translated = await send("192.0.2.2", lang);
      app.webSocketMessage(socket, JSON.stringify({ id: translated.id, text: "Hello", answer: id, label: "ignored" }));
      assertEquals(await (await translated.result).json(), { answer: "Hello", href: "/" + lang + href, label: guide[0].labels[lang] });
    }
    const text = "雪".repeat(800);
    const chat = await send(ip);
    app.webSocketMessage(
      socket,
      JSON.stringify({ id: chat.id, text, answer: "unknown", href: "https://example.org", label: "bad" }),
    );
    assertEquals(await (await chat.result).json(), { answer: text });
    const known = await send(ip);
    app.webSocketMessage(
      socket,
      JSON.stringify({ id: known.id, text: "Hello", answer: id, href: "https://example.org", label: "bad" }),
    );
    assertEquals(await (await known.result).json(), { answer: "Hello", href, label });
    for (const bad of ["", "x".repeat(1601), 42]) {
      const invalid = await send(ip);
      app.webSocketMessage(socket, JSON.stringify({ id: invalid.id, text: bad, answer: id }));
      assertEquals((await invalid.result).status, 503);
    }
    const failed = await send(ip);
    app.webSocketMessage(socket, JSON.stringify({ id: failed.id, error: true, answer: null }));
    assertEquals((await failed.result).status, 503);
    const pending = await send(ip);
    app.webSocketClose(socket);
    assertEquals((await pending.result).status, 503);
    const rows = JSON.stringify(db.prepare("SELECT * FROM quota").all());
    assert(!rows.includes(prompt) && !rows.includes(ip));
  } finally {
    app.webSocketClose(socket);
    db.close();
  }
});

Deno.test("Homepage passes sealed follow-ups through the queue without saving the token or replaying the prompt", async () => {
  const db = new DatabaseSync(":memory:");
  const log: string[] = [];
  const receive = receiver((q) => {
    log.push(q);
    return Promise.resolve();
  }, (_q, _signal, history, page) => {
    assertEquals(page, view);
    return Promise.resolve({ text: history[0]?.[0] ?? "Hello", answer: null });
  });
  const socket = {
    readyState: 1,
    send(raw: string) {
      void receive(raw, new AbortController().signal).then((result) =>
        app.webSocketMessage(socket, JSON.stringify(result))
      );
    },
  } as unknown as WebSocket;
  const app = room(db, socket);
  const bindings = env((req) => app.fetch(req));
  const send = (question: string, context?: string) =>
    welcome(ask(JSON.stringify({ question, context, page: view })), bindings);
  try {
    const first = await (await send(prompt)).json();
    assert(first.context && first.turn === 1 && first.answer === "Hello");
    const second = await (await send("Why?", first.context)).json();
    assertEquals(second.answer, prompt);
    const third = await (await send("More", second.context)).json();
    assertEquals(third.turn, 3);
    const fourth = await (await send("Again", third.context)).json();
    assertEquals(fourth, { answer: prompt, turn: 4 });
    assertEquals((await (await send("Fresh", fourth.context)).json()).turn, 1);
    assertEquals((await (await send("Other tab")).json()).answer, "Hello");
    assertEquals((await send("Invalid token", "A".repeat(64))).status, 409);
    assertEquals(log, [prompt, "Why?", "More", "Again", "Fresh", "Other tab"]);
    const rows = db.prepare("SELECT * FROM quota").all();
    assert(!JSON.stringify(rows).includes(first.context));
    assertEquals(rows.length, 2);
    assert(rows.every((row) => row.n === 7));
  } finally {
    app.webSocketClose(socket);
    db.close();
  }
});

Deno.test("No daily prompt cutoff, minute backstops survive hibernation and usage resets at midnight UTC", async () => {
  const db = new DatabaseSync(":memory:"), clock = Date.now;
  let now = 20_000 * day, wake = 0;
  const socket = {
    readyState: 1,
    send(data: string) {
      app.webSocketMessage(socket, JSON.stringify({ id: JSON.parse(data).id, text: "Hello!" }));
    },
  } as unknown as WebSocket;
  let app = room(db, socket, (time) => wake = time);
  try {
    Date.now = () => now;
    for (let i = 0; i < 30; i++) assertEquals((await app.fetch(question("a"))).status, 200);
    assertEquals(wake, now + day);
    app = room(db, socket);
    const limited = await app.fetch(question("a"));
    assertEquals(limited.status, 429);
    assertEquals(limited.headers.get("retry-after"), "60");
    assertEquals((await app.fetch(question("b"))).status, 200);
    db.exec("UPDATE quota SET burst=180 WHERE tag='all'");
    assertEquals((await app.fetch(question("c"))).status, 429);
    now += minute;
    db.exec("UPDATE quota SET n=12345");
    assertEquals((await app.fetch(question("a"))).status, 200);
    assertEquals((await app.fetch(question("c"))).status, 200);
    now = wake;
    assertEquals((await app.fetch(question("c"))).status, 200);
    app.alarm();
    assertEquals(db.prepare("SELECT tag, n FROM quota ORDER BY tag").all(), [{ tag: "all", n: 1 }, { tag: "c", n: 1 }]);
  } finally {
    Date.now = clock;
    db.close();
  }
});

function simulated(db: DatabaseSync) {
  const sent: { id: string; question: string }[] = [];
  const socket = {
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw)),
  } as unknown as WebSocket;
  const app = room(db, socket);
  const results: Promise<Response>[] = [];
  return {
    sent,
    async enqueue(tag: string) {
      results.push(
        app.fetch(
          new Request(site + "/question", {
            method: "POST",
            body: JSON.stringify({ question: tag }),
            headers: { "X-Quota": tag },
          }),
        ),
      );
      // Drain the request body, without waiting for the response.
      await new Promise((resolve) => setTimeout(resolve, 0));
      return results.length - 1;
    },
    result: (index: number) => results[index],
    reply(index: number) {
      app.webSocketMessage(socket, JSON.stringify({ id: sent[index].id, text: "OK" }));
    },
    close() {
      app.webSocketClose(socket);
      db.close();
    },
  };
}

Deno.test("Loaded homepage favors new networks, promotes older requests and releases waiters on disconnect", async () => {
  const db = new DatabaseSync(":memory:"), clock = Date.now;
  const t = simulated(db);
  let now = 20_000 * day;
  try {
    Date.now = () => now;
    await t.enqueue("repeat");
    t.reply(0);
    await t.enqueue("first");
    await t.enqueue("second");
    const regular = await t.enqueue("repeat");
    assertEquals((await t.result(await t.enqueue("repeat"))).status, 429);
    const fresh = await t.enqueue("new");
    assertEquals(t.sent.length, 3);
    t.reply(1);
    assertEquals(t.sent[3].question, "new");
    assertEquals(db.prepare("SELECT n FROM quota WHERE tag='repeat'").get()?.n, 1);
    now += 2100;
    const later = await t.enqueue("later");
    t.reply(2);
    assertEquals(t.sent[4].question, "repeat");
    t.reply(3);
    assertEquals((await t.result(fresh)).status, 200);
    t.reply(4);
    assertEquals((await t.result(regular)).status, 200);
    await t.enqueue("other");
    const queued = await t.enqueue("waiting");
    t.close();
    assertEquals((await t.result(later)).status, 503);
    assertEquals((await t.result(queued)).status, 503);
  } finally {
    Date.now = clock;
    if (db.isOpen) t.close();
  }
});

Deno.test("New traffic can displace a repeat in the bounded queue without charging the displaced prompt", async () => {
  const db = new DatabaseSync(":memory:"), t = simulated(db);
  try {
    await t.enqueue("returning");
    t.reply(0);
    await t.enqueue("one");
    await t.enqueue("two");
    const last = await t.enqueue("returning");
    for (let i = 0; i < 7; i++) await t.enqueue("fresh" + i);
    await t.enqueue("new");
    assertEquals((await t.result(last)).status, 503);
    const overflow = await t.enqueue("overflow");
    assertEquals((await t.result(overflow)).status, 503);
    assertEquals(db.prepare("SELECT n FROM quota WHERE tag='all'").get()?.n, 3);
    t.reply(1);
    assertEquals(t.sent[3].question, "fresh0");
  } finally {
    t.close();
  }
});

Deno.test("Slow model cuts concurrency, expired prompts are not sent, and fast replies restore both slots", async () => {
  const db = new DatabaseSync(":memory:"), clock = Date.now, t = simulated(db);
  let now = 20_000 * day;
  try {
    Date.now = () => now;
    await t.enqueue("slow1");
    await t.enqueue("slow2");
    const expired = await t.enqueue("old");
    now += 4000;
    t.reply(0);
    await t.enqueue("next");
    await t.enqueue("following");
    assertEquals(t.sent.length, 2);
    t.reply(1);
    assertEquals((await t.result(expired)).status, 503);
    assertEquals(t.sent[2].question, "next");
    assertEquals(t.sent.length, 3);
    await t.enqueue("last");
    t.reply(2);
    assertEquals(t.sent.slice(3).map((m) => m.question), ["following", "last"]);
    assertEquals(db.prepare("SELECT n FROM quota WHERE tag='all'").get()?.n, 5);
  } finally {
    Date.now = clock;
    t.close();
  }
});

Deno.test("Question store requires private permissions, authenticates ciphertext by name and expires only its own files", async () => {
  const parent = await Deno.makeTempDir({ prefix: "io-homepage-" });
  const dir = parent + "/questions";
  const get = Deno.env.get, interval = globalThis.setInterval;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    Deno.env.get = (name) =>
      name === "IO_QUESTION_DIR" ? dir : name === "IO_QUESTION_KEY" ? "23".repeat(32) : undefined;
    globalThis.setInterval = new Proxy(interval, {
      apply(fn, self, args) {
        assertEquals(args[1], hour);
        return timer = Reflect.apply(fn, self, args);
      },
    });
    await Deno.mkdir(dir);
    await Deno.chmod(dir, 0o755);
    await assertRejects(startCleanup, "private");
    await Deno.remove(dir);
    await startCleanup();
    assert(timer !== undefined);
    assertEquals((await Deno.stat(dir)).mode! & 0o777, 0o700);
    await recordQuestion(prompt);
    const files = await Array.fromAsync(Deno.readDir(dir));
    assertEquals(files.length, 1);
    const name = files[0].name, file = dir + "/" + name, created = Number(name.slice(0, 13));
    assertEquals((await Deno.stat(file)).mode! & 0o777, 0o600);
    const data = await Deno.readFile(file);
    assert(!new TextDecoder().decode(data).includes(prompt));
    const secret = await crypto.subtle.importKey("raw", new Uint8Array(32).fill(0x23), "AES-GCM", false, ["decrypt"]);
    const decrypt = (id: string) =>
      crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: data.subarray(0, 12),
          additionalData: new TextEncoder().encode(id),
        },
        secret,
        data.subarray(12),
      );
    assertEquals(new TextDecoder().decode(await decrypt(name)), prompt);
    await assertRejects(() => decrypt(name + ".renamed"));
    await Deno.writeTextFile(dir + "/keep.question", "unrelated");
    await expire(dir, created + 30 * day - hour - 1);
    assert((await Deno.stat(file)).isFile);
    await expire(dir, created + 30 * day - hour);
    assertEquals((await Array.fromAsync(Deno.readDir(dir))).map((f) => f.name), ["keep.question"]);
  } finally {
    clearInterval(timer);
    globalThis.setInterval = interval;
    Deno.env.get = get;
    await Deno.remove(parent, { recursive: true });
  }
});
