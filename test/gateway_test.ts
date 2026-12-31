// The gateway (src/net/gateway.ts): what a sandbox's network may reach, decided outside it. Played here with the
// helper's side of the socket spoken by the test, and local servers in the places of the internet, the computer's
// resolver and the model.
import { address, addresses, asked, cut, Gateway, type GatewayOptions, hourly, INSIDE, isPublic, LIMITS, place, question as plainQuestion, resolver } from "../src/net/gateway.ts";
import { generate } from "../src/core/keys.ts";
import { TrialAsker } from "../src/exec/trial.ts";
import { assert, assertEquals } from "./assert.ts";

const text = new TextDecoder(), bytes = new TextEncoder();
const opts = { sanitizeResources: false, sanitizeOps: false };
/** The word a harness is given in the model's key's place (the door makes one for each network at each of its starts). */
const WORD = "BwcHBwcHBwcHBwcHBwcHBw";

/** Everything a connection says until it ends. */
async function all(conn: Deno.Conn): Promise<Uint8Array> {
  const parts: Uint8Array[] = [], piece = new Uint8Array(65536);
  for (let n = await conn.read(piece).catch(() => null); n !== null; n = await conn.read(piece).catch(() => null)) parts.push(piece.slice(0, n));
  try {
    conn.close();
  } catch { /* closed */ }
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  parts.reduce((at, p) => (out.set(p, at), at + p.length), 0);
  return out;
}

/** A gateway on a socket in a folder of its own, and a way to speak to it as the helper inside a sandbox does. */
async function world(o: GatewayOptions = {}) {
  const dir = await Deno.makeTempDir({ prefix: "io-g-" }), refused: string[] = [];
  const gateway = new Gateway({ private: dir, log: (line) => refused.push(line), words: [WORD], ...o });
  await gateway.start();
  gateway.serve(`${dir}/gateway.sock`, "sandbox");
  const say = async (first: string | Uint8Array) => {
    const conn = await Deno.connect({ transport: "unix", path: `${dir}/gateway.sock` });
    await conn.write(typeof first === "string" ? bytes.encode(first) : first);
    return conn;
  };
  return { dir, gateway, refused, say, all, end: async () => (await gateway.close(), await Deno.remove(dir, { recursive: true }).catch(() => {})) };
}

/** A TCP server on the loopback that answers each connection with `answer(what it was sent first)`. */
function server(answer: (got: Uint8Array) => Uint8Array | Promise<Uint8Array>) {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 }), seen: string[] = [];
  void (async () => {
    for await (const conn of listener) {
      void (async () => {
        const piece = new Uint8Array(65536), n = await conn.read(piece);
        if (n) {
          seen.push(text.decode(piece.subarray(0, n)));
          await conn.write(await answer(piece.subarray(0, n)));
        }
        conn.close();
      })().catch(() => {});
    }
  })().catch(() => {});
  return { port: (listener.addr as Deno.NetAddr).port, seen, close: () => listener.close() };
}

Deno.test("gateway: an address is taken in its one spelling, and a public one is one that is nobody's on this computer or its network", () => {
  assertEquals([address("1.2.3.4"), address("255.255.255.255"), address("0.0.0.0")], [0x01020304, 0xffffffff, 0]);
  for (const no of ["1.2.3", "1.2.3.4.5", "01.2.3.4", "1.2.3.256", "1.2.3.4 ", " 1.2.3.4", "1.2.3.-4", "0x7f.0.0.1", "127.1", "2130706433", "1.2.3.4\n", "::1", ""]) {
    assertEquals(address(no), undefined, no);
  }
  const is = (ip: string) => isPublic(address(ip)!);
  for (const yes of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0", "192.167.255.255", "198.17.255.255", "198.20.0.0", "223.255.255.255"]) {
    assert(is(yes), yes);
  }
  for (const no of ["0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.255.255.254", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.1", "192.88.99.1", "192.168.0.1", "192.168.255.255", "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.7", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255", "168.63.129.16"]) {
    assert(!is(no), no);
  }
});

Deno.test({
  name: "gateway: a connection for a public address is made and passed on whole; one for this computer, its network, or an address that is nobody's is never dialed",
  ...opts,
  fn: async () => {
    const internet = server((got) => bytes.encode(`you said: ${text.decode(got)}`)), dialed: string[] = [];
    const w = await world({
      own: new Set(["203.0.114.9"]),
      dial: (ip, port) => (dialed.push(`${ip}:${port}`), { hostname: "127.0.0.1", port: internet.port }),
    });
    try {
      const conn = await w.say("tcp 93.184.216.34 443\n");
      const ok = new Uint8Array(3);
      assertEquals([await conn.read(ok), text.decode(ok)], [3, "ok\n"], "the gateway says yes before anything is passed on");
      await conn.write(bytes.encode("hello"));
      assertEquals(text.decode(await w.all(conn)), "you said: hello");
      assertEquals(dialed, ["93.184.216.34:443"]);
      // refused: said to nobody, dialed nowhere, and ended without a yes
      const no = ["127.0.0.1 8080", "10.0.0.5 22", "192.168.2.10 30000", "169.254.169.254 80", "172.16.0.1 80", "100.64.0.1 80", "0.0.0.0 80", "224.0.0.1 80", "203.0.114.9 80", `${INSIDE.gateway} 80`, `${INSIDE.gateway} 22`, `${INSIDE.names} 80`, `${INSIDE.self} 80`];
      for (const to of no) assertEquals((await w.all(await w.say(`tcp ${to}\n`))).length, 0, to);
      assertEquals(dialed.length, 1, "none of them was dialed");
      assert(w.refused.some((l) => l.includes("sandbox: refused 192.168.2.10 port 30000")), "what was refused is said, with the network it came from");
      // what is not the one spelling of the one line is nothing
      for (const bad of ["tcp 93.184.216.34 443 x\n", "tcp 93.184.216.34\n", "tcp 093.184.216.34 443\n", "tcp 93.184.216.34 0\n", "tcp 93.184.216.34 70000\n", "TCP 93.184.216.34 443\n", "tcp example.com 443\n", "tcp ::1 443\n", "connect 93.184.216.34 443\n", "\n", "x".repeat(200)]) {
        assertEquals((await w.all(await w.say(bad))).length, 0, JSON.stringify(bad));
      }
      assertEquals(dialed.length, 1);
    } finally {
      internet.close();
      await w.end();
    }
  },
});

Deno.test({
  name: "gateway: a helper that says nothing, or half a line, is let go; and no more is under way at once for one network than its number",
  ...opts,
  fn: async () => {
    const was = { ...LIMITS };
    Object.assign(LIMITS, { hello: 150, atOnce: 3 });
    const internet = server(() => new Promise<Uint8Array>(() => {})); // (it takes the connection and never answers)
    const w = await world({ dial: () => ({ hostname: "127.0.0.1", port: internet.port }) });
    try {
      const t0 = Date.now();
      assertEquals((await w.all(await w.say("tcp 93.184.216.34"))).length, 0);
      assert(Date.now() - t0 < 2000, "half a line is not waited on for long");
      // three connections that stay open are the network's three; the fourth is closed at once
      const held = [];
      for (let i = 0; i < 3; i++) {
        const conn = await w.say("tcp 93.184.216.34 80\n"), ok = new Uint8Array(3);
        assertEquals(await conn.read(ok), 3);
        held.push(conn);
      }
      const t1 = Date.now();
      // (closed so soon that its first words may find nobody to take them: that is the same answer)
      const fourth = await w.say("tcp 93.184.216.34 80\n").then((c) => w.all(c), () => new Uint8Array(0));
      assertEquals(fourth.length, 0);
      assert(Date.now() - t1 < 1000);
      held[0].close();
      await new Promise((r) => setTimeout(r, 100));
      const again = await w.say("tcp 93.184.216.34 80\n"), ok = new Uint8Array(3);
      assertEquals(await again.read(ok), 3, "room again when one has ended");
      again.close();
      held.slice(1).forEach((c) => c.close());
    } finally {
      Object.assign(LIMITS, was);
      internet.close();
      await w.end();
    }
  },
});

/** A DNS question for `name` (type A), and an answer to it of `size` bytes in all. */
function question(name: string, id = 0x1234): Uint8Array {
  const labels = name.split(".").flatMap((l) => [l.length, ...bytes.encode(l)]);
  return new Uint8Array([id >> 8, id & 255, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, 1, 0, 1]);
}
function answerTo(q: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size).fill(7);
  out.set(q);
  out.set([0x81, 0x80, 0, 1, 0, 3], 2); // an answer, recursion done; one question, three records
  return out;
}

Deno.test({
  name: "gateway: a name is asked of the computer's own resolver and answered whole; an answer too large for its way back is cut and marked so; over TCP the resolver is spoken to directly",
  ...opts,
  fn: async () => {
    let size = 100;
    // (the computer's resolver, as it speaks over TCP: two bytes of length, then the message)
    const names = server((got) => {
      const q = got.subarray(2, 2 + ((got[0] << 8) | got[1])), a = answerTo(q, size);
      return new Uint8Array([a.length >> 8, a.length & 255, ...a]);
    });
    const w = await world({ names: { hostname: "127.0.0.1", port: names.port } });
    try {
      const q = question("example.com");
      const ask = async () => {
        const got = await w.all(await w.say(new Uint8Array([...bytes.encode(`dns ${q.length}\n`), ...q])));
        return { length: (got[0] << 8) | got[1], message: got.subarray(2) };
      };
      const small = await ask();
      assertEquals([small.length, small.message.length, [...small.message.subarray(0, 2)]], [100, 100, [0x12, 0x34]]);
      size = 1232;
      assertEquals((await ask()).length, 1232, "as large as an answer may be on that way");
      size = 1233;
      const large = await ask(), m = large.message;
      assertEquals(m.length, q.length, "its head and its question, and no more");
      assertEquals([m[0], m[1], m[2] & 0x02, m[3], [...m.subarray(4, 12)]], [0x12, 0x34, 0x02, 0x80, [0, 1, 0, 0, 0, 0, 0, 0]]);
      assertEquals([...m.subarray(12)], [...q.subarray(12)]);
      assertEquals([...cut(q, answerTo(q, 4000))], [...m]);
      // a question that is not one, or larger than any: nothing
      for (const bad of ["dns 5\nabcde", `dns 99999\n`, "dns 20\nshort"]) assertEquals((await w.all(await w.say(bad))).length, 0, bad);
      // over TCP, to the address a sandbox has for names: the resolver itself, both ways
      const conn = await w.say(`tcp ${INSIDE.names} 53\n`), ok = new Uint8Array(3);
      assertEquals(await conn.read(ok), 3);
      size = 300;
      await conn.write(new Uint8Array([q.length >> 8, q.length & 255, ...q]));
      await (conn as Deno.UnixConn).closeWrite(); // (one question, and no more to come)
      const over = await w.all(conn);
      assertEquals([(over[0] << 8) | over[1], over.length], [300, 302]);
    } finally {
      names.close();
      await w.end();
    }
    // with no resolver, no answer, and nothing else in its place
    const none = await world();
    try {
      const q = question("example.com");
      assertEquals((await none.all(await none.say(new Uint8Array([...bytes.encode(`dns ${q.length}\n`), ...q])))).length, 0);
      assertEquals((await none.all(await none.say(`tcp ${INSIDE.names} 53\n`))).length, 0);
    } finally {
      await none.end();
    }
    assertEquals(resolver("# comment\nsearch lan\nnameserver 127.0.0.53\nnameserver 1.1.1.1\n"), { hostname: "127.0.0.53", port: 53 });
    assertEquals(resolver("nameserver fe80::1%eth0\n"), { hostname: "fe80::1", port: 53 });
    assertEquals(resolver("options edns0\n"), undefined);
  },
});

Deno.test({
  name: "gateway: the model is reached at the sandbox's own address for it, under the path the person gave and nothing beside it, with the key from outside in place of whatever was sent",
  ...opts,
  fn: async () => {
    const asked: { path: string; auth: string | null; other: string | null; cookie: string | null; body: string }[] = [];
    const model = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, async (req) => {
      asked.push({ path: new URL(req.url).pathname + new URL(req.url).search, auth: req.headers.get("authorization"), other: req.headers.get("x-api-key"), cookie: req.headers.get("cookie"), body: await req.text() });
      return new Response("data: one\n\ndata: two\n\n", { headers: { "content-type": "text/event-stream", "set-cookie": "a=b" } });
    });
    const w = await world({ model: { base: `http://127.0.0.1:${model.addr.port}/v1`, key: "the-real-key" } });
    try {
      const ask = async (request: string) => {
        const conn = await w.say(`tcp ${INSIDE.gateway} 80\n`), ok = new Uint8Array(3);
        assertEquals(await conn.read(ok), 3);
        await conn.write(bytes.encode(request));
        return text.decode(await w.all(conn));
      };
      const body = JSON.stringify({ model: "m", stream: true });
      const got = await ask(`POST /v1/chat/completions?x=1 HTTP/1.1\r\nHost: ${INSIDE.gateway}\r\nAuthorization: Bearer ${WORD}\r\nX-Api-Key: ${WORD}\r\nCookie: c=d\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      assert(got.startsWith("HTTP/1.1 200") && got.includes("data: one") && got.includes("data: two"), got.slice(0, 200));
      assert(!/set-cookie/i.test(got), "the model sets nothing in the sandbox but its answer");
      // (it sent a word for the key two ways: the key goes both, and the words go nowhere; nor does its cookie)
      assertEquals(asked, [{ path: "/v1/chat/completions?x=1", auth: "Bearer the-real-key", other: "the-real-key", cookie: null, body }]);
      // beside the path the person gave: not the model's, and the key goes nowhere
      for (const path of ["/", "/v2/chat", "/v1x", "/admin/keys"]) {
        assert((await ask(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`)).startsWith("HTTP/1.1 404"), path);
      }
      assertEquals(asked.length, 1);
      assert((await ask(`GET /v1 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`)).startsWith("HTTP/1.1 200"), "the path itself is under itself");
      // ...and two questions of how the model is served, read-only, at the root of its server beside that path:
      // llama.cpp's own words and Ollama's (what Io's runner sizes the agents' programs by, SPEC §12, §13); no other
      asked.length = 0;
      for (const path of ["/props", "/api/ps"]) assert((await ask(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`)).startsWith("HTTP/1.1 200"), path);
      assertEquals(asked.map((a) => [a.path, a.auth]), [["/props", "Bearer the-real-key"], ["/api/ps", "Bearer the-real-key"]]);
      for (const request of ["POST /props", "GET /props/x", "GET /props?x=1", "GET /api/ps/x", "GET /api/show", "DELETE /api/ps"]) {
        assert((await ask(`${request} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)).startsWith("HTTP/1.1 404"), request);
      }
      assertEquals(asked.length, 2);
      // the key goes the way the harness sent its word for it: a model that takes its key in a header of its own gets it there
      asked.length = 0;
      await ask(`GET /v1/models HTTP/1.1\r\nHost: x\r\nX-Api-Key: ${WORD}\r\nConnection: close\r\n\r\n`);
      await ask(`GET /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`);
      assertEquals(asked.map((a) => [a.auth, a.other]), [[null, "the-real-key"], ["Bearer the-real-key", null]]);
      // Only with the word the harness was given, in every key header it sends: none, another, or one right beside one
      // wrong is refused at once (whatever else shares the sandbox's network was not given it), and the model hears nothing
      asked.length = 0;
      for (const keys of ["", "Authorization: Bearer local\r\n", `X-Api-Key: ${WORD.slice(1)}A\r\n`, `Authorization: Bearer ${WORD}\r\nX-Api-Key: local\r\n`, `Authorization: ${WORD}\r\n`]) {
        assert((await ask(`GET /v1/models HTTP/1.1\r\nHost: x\r\n${keys}Connection: close\r\n\r\n`)).startsWith("HTTP/1.1 401"), keys);
      }
      assertEquals(asked.length, 0);
      // A path that leaves the person's only once someone on the way decodes it is not asked of the model at all
      // (the key would go with it): an encoded dot, slash or backslash, a parameter after a segment, an empty segment.
      asked.length = 0;
      for (const path of ["/v1/..%2f..%2fadmin/keys", "/v1/%2e%2e%2fadmin/keys", "/v1/..;/admin/keys", "/v1/..%5cadmin/keys", "/v1/%252e%252e/admin", "/v1//admin", "/v1/a;b/c"]) {
        assert((await ask(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`)).startsWith("HTTP/1.1 404"), path);
      }
      assertEquals(asked.length, 0);
      // A request whose own words make no address is answered as that, and is no word of the gateway's in the
      // door's log, however often it is sent.
      const errors: string[] = [], was = console.error;
      console.error = (...a: unknown[]) => void errors.push(a.join(" "));
      try {
        for (let i = 0; i < 50; i++) assert(/^HTTP\/1\.1 (400|500)/.test(await ask(`GET /v1/models HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n`)));
      } finally {
        console.error = was;
      }
      assertEquals([errors, w.refused, asked.length], [[], [], 0]);
    } finally {
      await w.end();
      await model.shutdown();
    }
    // So many questions for the model are under way at once, from everything in the sandboxes together, however
    // few connections carry them: one more is told to ask again.
    const limits = { ...LIMITS };
    let waiting = 0, let_go!: () => void;
    const gate = new Promise<void>((r) => let_go = r);
    const slow = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, async () => (waiting++, await gate, new Response("late")));
    LIMITS.model = 2;
    const busy = await world({ model: { base: `http://127.0.0.1:${slow.addr.port}/v1`, key: "k" } });
    try {
      const open = async () => {
        const conn = await busy.say(`tcp ${INSIDE.gateway} 80\n`), ok = new Uint8Array(3);
        await conn.read(ok);
        await conn.write(bytes.encode(`GET /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`));
        return conn;
      };
      const held = [await open(), await open()];
      for (let i = 0; i < 100 && waiting < 2; i++) await new Promise((r) => setTimeout(r, 20));
      assertEquals(waiting, 2);
      assert(text.decode(await busy.all(await open())).startsWith("HTTP/1.1 503"), "the third is told to ask again");
      assertEquals(waiting, 2, "and the model is not asked for it");
      let_go();
      for (const c of held) assert(text.decode(await busy.all(c)).includes("late"));
      assert(text.decode(await busy.all(await open())).includes("late"), "room again when those are answered");
    } finally {
      Object.assign(LIMITS, limits);
      let_go();
      await busy.end();
      await slow.shutdown();
    }
    // a box without a model: that address answers nobody
    const none = await world();
    try {
      assertEquals((await none.all(await none.say(`tcp ${INSIDE.gateway} 80\n`))).length, 0);
    } finally {
      await none.end();
    }
  },
});

/** A question for the model, asked through a network's socket as a harness in that sandbox asks it; what comes back, whole. */
async function asks(socket: string, path = "/v1/models"): Promise<string> {
  const conn = await Deno.connect({ transport: "unix", path: socket }), ok = new Uint8Array(3);
  await conn.write(bytes.encode(`tcp ${INSIDE.gateway} 80\n`));
  assertEquals(await conn.read(ok), 3);
  await conn.write(bytes.encode(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`));
  return text.decode(await all(conn));
}
/** Of what came back: its status, when it says to ask again (in seconds), and its words. */
const answer = (got: string) => ({ status: +got.slice(9, 12), again: /\r\nretry-after: (\d+)\r\n/i.exec(got)?.[1], says: got.slice(got.indexOf("\r\n\r\n") + 4) });

Deno.test({
  name: "gateway: so many questions are passed on to the model within an hour, from all sandboxes together; one more is answered 429 with when to ask again, and the model hears nothing of it; the hour moves on by the minute; 0 is no measure",
  ...opts,
  fn: async () => {
    const limits = { ...LIMITS }, MIN = 60_000;
    let heard = 0, now = 7 * MIN + 30_000;
    const model = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, () => (heard++, new Response("an answer")));
    // (the time is the test's to say: the gateway's own clock is how long it has run)
    const o = { model: { base: `http://127.0.0.1:${model.addr.port}/v1`, key: "k" }, now: () => now };
    const status = async (socket: string, path?: string) => answer(await asks(socket, path)).status;
    const full = (most: string, again: number, minutes: string) => ({ status: 429, again: `${again}`, says: `the model was asked ${most}, which is this box's measure for an hour: ask again in ${minutes}` });
    try {
      LIMITS.hourly = 5;
      const w = await world(o), main = `${w.dir}/gateway.sock`, visits = `${w.dir}/visits.sock`;
      w.gateway.serve(visits, "visits"); // (a second sandbox's network on the same gateway, as the visits account has one)
      try {
        // what is no question for the model does not count as one
        for (const path of ["/", "/v2/chat", "/v1/..%2fadmin"]) assertEquals(await status(main, path), 404, path);
        // five are passed on, whichever sandbox asks: the measure is one, for all of them together
        for (const from of [main, visits, main, main, visits]) assertEquals(await status(from), 200);
        assertEquals(heard, 5);
        // The sixth is not. It is told so in a sentence, and when to ask again: all five were asked in one minute,
        // and what a minute counted leaves the hour sixty-one minutes after that minute began.
        const sixth = await asks(main);
        assertEquals(answer(sixth), full("5 times", 3630, "61 minutes"));
        assert(/\r\ncontent-type: text\/plain/i.test(sixth), sixth);
        for (const from of [visits, main, visits]) assertEquals(await status(from, "/v1/chat/completions"), 429);
        assertEquals(heard, 5, "the model was asked five times, and heard nothing of the rest");
        // (in the door's log it is said once, however often a question is refused within the hour)
        assertEquals(w.refused, ["gateway: the model was asked 5 times, which is this box's measure for an hour (IO_MODEL_HOURLY): what the sandboxes ask it is refused until the hour has room again, in 61 minutes"]);
      } finally {
        await w.end();
      }
      // The hour moves on by the minute: what was asked in a minute leaves it sixty-one minutes after that minute
      // began, and exactly so much room is there again.
      LIMITS.hourly = 3;
      (heard = 0, now = 0);
      const v = await world(o), next = async () => answer(await asks(`${v.dir}/gateway.sock`));
      try {
        assertEquals([(await next()).status, (await next()).status], [200, 200]);
        now = 30 * MIN;
        assertEquals((await next()).status, 200);
        assertEquals(await next(), full("3 times", 1860, "31 minutes"));
        now = 61 * MIN - 1;
        assertEquals(await next(), full("3 times", 1, "a minute"), "an hour and most of a minute later the first two still count");
        now = 61 * MIN;
        assertEquals([(await next()).status, (await next()).status], [200, 200], "then they do not, and there is room for two");
        assertEquals(await next(), full("3 times", 1800, "30 minutes"));
        now = 91 * MIN;
        assertEquals((await next()).status, 200);
        assertEquals(await next(), full("3 times", 1860, "31 minutes"));
        now = 600 * MIN;
        assertEquals([(await next()).status, (await next()).status, (await next()).status, (await next()).status], [200, 200, 200, 429]);
        assertEquals(heard, 9, "of all that was asked, the model heard what was passed on");
      } finally {
        await v.end();
      }
      // asked all at once, no more are passed on than asked one after another
      LIMITS.hourly = 20;
      (heard = 0, now = 0);
      const many = await world(o);
      try {
        const got = await Promise.all(Array.from({ length: 60 }, () => status(`${many.dir}/gateway.sock`)));
        assertEquals([got.filter((s) => s === 200).length, got.filter((s) => s === 429).length, heard], [20, 40, 20]);
      } finally {
        await many.end();
      }
      // A question counts when the gateway sets out with it, whatever becomes of it: a model that is not reached
      // (nobody listens there) was asked all the same, and the hour is as full for it.
      LIMITS.hourly = 2;
      now = 0;
      const lost = await world({ model: { base: "http://127.0.0.1:1/v1" }, now: () => now });
      try {
        assertEquals([await status(`${lost.dir}/gateway.sock`), await status(`${lost.dir}/gateway.sock`), await status(`${lost.dir}/gateway.sock`)], [502, 502, 429]);
      } finally {
        await lost.end();
      }
      // Left to itself (no clock of the test's), the gateway counts the hour by how long it has run: the time of
      // day, set forward two hours, opens nothing.
      heard = 0;
      const own = await world({ model: o.model }), day = Date.now;
      try {
        assertEquals([await status(`${own.dir}/gateway.sock`), await status(`${own.dir}/gateway.sock`), await status(`${own.dir}/gateway.sock`)], [200, 200, 429]);
        Date.now = () => day() + 120 * MIN;
        assertEquals([await status(`${own.dir}/gateway.sock`), heard], [429, 2]);
      } finally {
        Date.now = day;
        await own.end();
      }
      // a measure of one is said as that
      LIMITS.hourly = 1;
      (heard = 0, now = 0);
      const one = await world(o);
      try {
        assertEquals([await status(`${one.dir}/gateway.sock`), heard], [200, 1]);
        assertEquals([answer(await asks(`${one.dir}/gateway.sock`)), heard], [full("once", 3660, "61 minutes"), 1]);
      } finally {
        await one.end();
      }
      // 0 is no measure: whatever is asked is passed on, and nothing is said of a measure
      LIMITS.hourly = 0;
      heard = 0;
      const none = await world(o);
      try {
        for (let i = 0; i < 12; i++) assertEquals(await status(`${none.dir}/gateway.sock`), 200);
        assertEquals([heard, none.refused], [12, []]);
      } finally {
        await none.end();
      }
    } finally {
      Object.assign(LIMITS, limits);
      await model.shutdown();
    }
  },
});

/** The gateway executable, outside its container here, with only the environment a door passes it. */
function gatewayProgram(dir: string, env: Record<string, string>, reads = "IO_MODEL_URL,IO_MODEL_KEY,IO_MODEL_HOURLY") {
  return new Deno.Command(Deno.execPath(), {
    args: [
      ...["run", "--quiet", "--allow-net", `--allow-read=${dir},/etc/resolv.conf`, `--allow-write=${dir}`, `--allow-env=${reads}`, "--allow-sys=networkInterfaces"],
      ...[new URL("../src/net/gateway.ts", import.meta.url).pathname, "--dir", `${dir}/net`, "--private", `${dir}/own`, "sandbox"],
    ],
    env: { DENO_DIR: Deno.env.get("DENO_DIR") ?? "", HOME: Deno.env.get("HOME") ?? "", DENO_NO_UPDATE_CHECK: "1", NO_COLOR: "1", ...env },
    clearEnv: true,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
}

Deno.test({
  name: "gateway: a whole model choice on its input, including on the next start; incomplete choices leave the previous pair in effect",
  ...opts,
  fn: async () => {
    const dir = await Deno.makeTempDir(), received: (string | null)[] = [];
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (r) => {
      received.push(r.headers.get("authorization"));
      return new Response("ok");
    });
    const url = `http://127.0.0.1:${server.addr.port}/v1`, key = "test-model-credential";
    try {
      await Deno.mkdir(dir + "/own");
      for (let start = 0; start < 2; start++) {
        // Each process begins with no model in its environment. The same line is replayed on the second start.
        const child = gatewayProgram(dir, {}, "IO_MODEL_HOURLY").spawn();
        const writer = child.stdin.getWriter(), reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
        const errors = new Response(child.stderr).text();
        try {
          const point = JSON.stringify({ url, keyed: "door", key });
          await writer.write(bytes.encode(`words ${WORD}\npoint 1 ${point}\npoint 2 {"url":"${url}","key":"discarded-credential"}\nmodel stale-credential\npoint {"url":"${url}"}\nsecrets 2 []\n`));
          let said = "";
          while (!said.includes("secrets 2\n")) {
            const line = await reader.read();
            if (line.done) throw new Error("the gateway stopped before it took its configuration");
            said += line.value;
          }
          assert(said.includes("point 1\n") && !said.includes("point 2\n"), "only a model choice in effect is acknowledged");
          assert(!said.includes(key) && !said.includes("discarded-credential"));
          assertEquals(answer(await asks(`${dir}/net/sandbox/gateway.sock`)).status, 200);
        } finally {
          child.kill();
          await child.status;
          await reader.cancel();
          writer.releaseLock();
          const log = await errors;
          assert(!log.includes(key) && !log.includes("discarded-credential"));
        }
      }
      assertEquals(received, [`Bearer ${key}`, `Bearer ${key}`]);
    } finally {
      await server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gateway: the hour's measure is a whole number in the gateway's environment (IO_MODEL_HOURLY), 0 for none; with anything else the gateway says so and does not start",
  ...opts,
  fn: async () => {
    assertEquals([LIMITS.hourly, hourly(undefined), hourly(""), hourly("0"), hourly("1"), hourly("6000"), hourly("250000"), hourly("9".repeat(15))], [6000, 6000, 6000, 0, 1, 6000, 250000, 999999999999999]);
    for (const no of ["-1", "+5", "1.5", "6e3", "0x10", "06000", "00", " 6000", "6000 ", "6000\n", "6,000", "1_000", "six", "٦٠٠٠", "NaN", "Infinity", "1" + "0".repeat(15), "7".repeat(100)]) {
      let said = "";
      try {
        hourly(no);
      } catch (e) {
        said = (e as Error).message;
      }
      // (said as it was found; of a long one its beginning, marked as cut)
      assert(said.startsWith(`IO_MODEL_HOURLY is ${JSON.stringify(no.length > 40 ? `${no.slice(0, 40)}…` : no)}: `) && said.length < 300, `${JSON.stringify(no)}: ${said}`);
    }
    // The program itself, started as the door starts it (outside its container here), with a model that counts
    // what it hears; asked for it, that model breaks off in the middle of an answer, or answers without end.
    const dir = await Deno.makeTempDir({ prefix: "io-g-" });
    await Deno.mkdir(`${dir}/own`);
    let heard = 0;
    const model = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {}, onError: () => new Response("", { status: 500 }) }, (req) => {
      heard++;
      if (req.url.endsWith("/breaks")) return new Response(new ReadableStream<Uint8Array>({ start: (to) => (to.enqueue(bytes.encode("half an ans")), void setTimeout(() => to.error(new Error("broke off")), 20)) }));
      if (!req.url.endsWith("/endless")) return new Response("an answer");
      let more: ReturnType<typeof setInterval> | undefined;
      const on = (to: ReadableStreamDefaultController<Uint8Array>) => {
        try {
          to.enqueue(bytes.encode("and more, "));
        } catch { // (nobody takes it any more)
          clearInterval(more);
        }
      };
      return new Response(new ReadableStream<Uint8Array>({ start: (to) => (on(to), void (more = setInterval(() => on(to), 5))), cancel: () => clearInterval(more) }));
    });
    const at = { IO_MODEL_URL: `http://127.0.0.1:${model.addr.port}/v1` };
    /** Started with that environment: its first line, and a way to end it, which gives what else it said (its log). */
    const started = async (env: Record<string, string>, reads?: string) => {
      const child = gatewayProgram(dir, env, reads).spawn(), lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      // (the words its harnesses ask the model with, as the door says them on its input)
      const input = child.stdin.getWriter();
      await input.write(bytes.encode(`words ${WORD}\n`));
      input.releaseLock();
      let line = "";
      while (!line.includes("\n")) {
        const { value, done } = await lines.read();
        if (done) break;
        line += value;
      }
      const end = async () => {
        child.kill("SIGTERM");
        const [errors] = await Promise.all([new Response(child.stderr).text(), child.status, lines.cancel().catch(() => {})]);
        return errors;
      };
      return { line, end };
    };
    try {
      // no number: said, with what would be one; nothing was listened for, and nothing made
      const refusing = gatewayProgram(dir, { ...at, IO_MODEL_HOURLY: "6k" }).spawn();
      await refusing.stdin.close();
      const no = await refusing.output();
      assertEquals([no.code, text.decode(no.stdout)], [2, ""]);
      assert(text.decode(no.stderr).startsWith('gateway: IO_MODEL_HOURLY is "6k": it says how many questions the model is asked within an hour at most'), text.decode(no.stderr));
      assert(!await Deno.stat(`${dir}/net`).then(() => true, () => false), "it made no socket for any network");
      // a number: it says its measure where it says that it listens, and keeps to it
      const four = await started({ ...at, IO_MODEL_HOURLY: "4" }), sock = `${dir}/net/sandbox/gateway.sock`;
      assertEquals(four.line, "gateway: listening for sandbox (the model: at most 4 questions an hour)\n");
      assertEquals(answer(await asks(sock)).status, 200);
      // An answer that breaks off, and whoever asked going away in the middle of one, are questions like any other,
      // and end neither the gateway nor its count (a gateway that is started again counts anew).
      assert((await asks(sock, "/v1/breaks")).includes("half an ans"));
      const away = await Deno.connect({ transport: "unix", path: sock }), some = new Uint8Array(4096);
      await away.write(bytes.encode(`tcp ${INSIDE.gateway} 80\n`));
      assertEquals(await away.read(new Uint8Array(3)), 3);
      await away.write(bytes.encode(`GET /v1/endless HTTP/1.1\r\nHost: x\r\nX-Api-Key: ${WORD}\r\n\r\n`));
      assert(text.decode(some.subarray(0, await away.read(some) ?? 0)).startsWith("HTTP/1.1 200"));
      away.close();
      assertEquals([answer(await asks(sock)).status, answer(await asks(sock)).status, heard], [200, 429, 4]);
      assert((await four.end()).includes("gateway: the model was asked 4 times, which is this box's measure for an hour (IO_MODEL_HOURLY)"), "what it says of the model goes where the door's log picks it up");
      // none given: its own number; 0: none; and no model, as before
      for (const [env, says] of [[at, "the model: at most 6000 questions an hour"], [{ ...at, IO_MODEL_HOURLY: "0" }, "the model: any number of questions an hour"], [{ IO_MODEL_HOURLY: "5" }, "no model yet, at most 5 questions an hour once set"]] as const) {
        const up = await started(env);
        await up.end();
        assertEquals(up.line, `gateway: listening for sandbox (${says})\n`);
      }
      // A variable its door does not let it read is one it was not given. A door from before there was the hour's
      // measure gives no leave for it: a gateway that door starts again from this file comes up with its own number.
      const old = await started({ ...at, IO_MODEL_HOURLY: "5" }, "IO_MODEL_URL,IO_MODEL_KEY");
      assertEquals(old.line, "gateway: listening for sandbox (the model: at most 6000 questions an hour)\n");
      assert(!(await old.end()).includes("IO_MODEL_HOURLY"), "and without a word about a variable it cannot read");
      // And a door from before the model's address had the name it has now gives it under the name of its own day,
      // with leave for that one: the gateway it starts again comes up without a model (and with everything else),
      // and says nothing of a variable it cannot read.
      const older = await started({ IO_MODEL: at.IO_MODEL_URL, IO_MODEL_KEY: "k", IO_MODEL_HOURLY: "5" }, "IO_MODEL,IO_MODEL_KEY,IO_MODEL_HOURLY");
      assertEquals(older.line, "gateway: listening for sandbox (no model yet, at most 5 questions an hour once set)\n");
      assert(!(await older.end()).includes("IO_MODEL_URL"));
    } finally {
      await model.shutdown();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "gateway: the model's use is said in the door's log, in few lines: once an hour while there was use (how often it was asked, how many bytes it answered, how many questions were refused), and once in an hour that its measure is full",
  ...opts,
  fn: async () => {
    const limits = { ...LIMITS }, MIN = 60_000, HOUR = 60 * MIN;
    let now = 0, rest!: () => void;
    const held = new Promise<void>((r) => rest = r);
    // (it answers a thousand bytes; or, asked for it, two pieces of three bytes, the second when the test says so)
    const model = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
      if (!req.url.endsWith("/slow")) return new Response("x".repeat(1000));
      return new Response(new ReadableStream<Uint8Array>({ start: (to) => (to.enqueue(bytes.encode("one")), void held.then(() => (to.enqueue(bytes.encode("two")), to.close()))) }));
    });
    LIMITS.hourly = 4;
    // (`look`: here the gateway looks every few milliseconds whether an hour is over, by the time the test says)
    const w = await world({ model: { base: `http://127.0.0.1:${model.addr.port}/v1` }, now: () => now, look: 5 });
    const sock = `${w.dir}/gateway.sock`, status = async () => answer(await asks(sock)).status;
    /** What the log holds from its line of that number on, once it holds that many (waited for, not for long). */
    const said = async (line: number) => {
      for (let i = 0; i < 400 && w.refused.length < line; i++) await new Promise((r) => setTimeout(r, 5));
      return w.refused.slice(line - 1);
    };
    try {
      assertEquals([await status(), await status(), await status()], [200, 200, 200]);
      // An answer that comes in pieces is passed on as it comes, counted as it passes: the first piece is here
      // before the model has sent the second.
      now = 59 * MIN + 59_000;
      const conn = await Deno.connect({ transport: "unix", path: sock }), ok = new Uint8Array(3);
      const stuck = setTimeout(() => conn.close(), 5000); // (a piece that was held back would be waited for without end)
      await conn.write(bytes.encode(`tcp ${INSIDE.gateway} 80\n`));
      assertEquals(await conn.read(ok), 3);
      await conn.write(bytes.encode(`GET /v1/slow HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`));
      let first = "";
      for (const piece = new Uint8Array(4096); !first.includes("one");) {
        const n = await conn.read(piece).catch(() => null);
        if (n === null) break;
        first += text.decode(piece.subarray(0, n));
      }
      clearTimeout(stuck);
      assert(first.startsWith("HTTP/1.1 200") && first.includes("one") && !first.includes("two"), first);
      rest();
      assert(text.decode(await all(conn)).includes("two"));
      assertEquals(w.refused, [], "nothing is said while the hour is under way");
      // When the hour is over it is said, by the gateway itself: nothing more needs to be asked for that.
      now = HOUR;
      assertEquals(await said(1), ["gateway: the model was asked 4 times in the last hour, 3006 bytes answered"]);
      // The measure is full: said when a question is first refused for it, and not at each one after.
      assertEquals(answer(await asks(sock)), { status: 429, again: "60", says: "the model was asked 4 times, which is this box's measure for an hour: ask again in a minute" });
      now = HOUR + 30_000;
      assertEquals([await status(), await status()], [429, 429]);
      assertEquals(w.refused.slice(1), ["gateway: the model was asked 4 times, which is this box's measure for an hour (IO_MODEL_HOURLY): what the sandboxes ask it is refused until the hour has room again, in a minute"]);
      now = 61 * MIN;
      assertEquals([await status(), await status()], [200, 200]);
      // the hour that began with that refusal: what was passed on in it, and how many questions were not
      now = 2 * HOUR;
      assertEquals(await said(3), ["gateway: the model was asked 2 times in the last hour, 2000 bytes answered; 3 more were refused (the measure is 4 an hour)"]);
      // an hour is said if there was use in it: of the seven after this one, nothing
      now = 2 * HOUR + 1;
      assertEquals(await status(), 200);
      now = 9 * HOUR;
      assertEquals(await said(4), ["gateway: the model was asked once in the last hour, 1000 bytes answered"]);
      await new Promise((r) => setTimeout(r, 40));
      assertEquals(w.refused.length, 4);
      // and a measure that is full in a later hour is said again
      assertEquals([await status(), await status(), await status(), await status(), await status()], [200, 200, 200, 200, 429]);
      assertEquals(w.refused.slice(4), ["gateway: the model was asked 4 times, which is this box's measure for an hour (IO_MODEL_HOURLY): what the sandboxes ask it is refused until the hour has room again, in 61 minutes"]);
    } finally {
      rest();
      Object.assign(LIMITS, limits);
      await w.end();
      await model.shutdown();
    }
  },
});

/** An answer to `q` that gives the name these IPv4 addresses (through another name first, as a relay behind a network of servers has it). */
function gives(q: Uint8Array, ips: string[]): Uint8Array {
  const alias = [0xc0, 0x0c, 0, 5, 0, 1, 0, 0, 0, 60, 0, 6, 3, 99, 100, 110, 0xc0, 0x0c]; // CNAME cdn.<the name>
  const records = ips.flatMap((ip) => [0xc0, q.length + 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...ip.split(".").map(Number)]);
  return new Uint8Array([...q.subarray(0, 2), 0x81, 0x80, 0, 1, 0, 1 + ips.length, 0, 0, 0, 0, ...q.subarray(12), ...alias, ...records]);
}

Deno.test("gateway: what a question asks about and what an answer gives are read with every length checked", () => {
  const q = question("Relay.Example.org");
  assertEquals(asked(q), "relay.example.org");
  assertEquals(addresses(gives(q, ["93.184.216.34", "93.184.216.35"])), ["93.184.216.34", "93.184.216.35"]);
  assertEquals(addresses(answerTo(q, 100)), [], "three records are promised and none holds together: none is taken");
  // not one question, a label that runs past the end, a pointer where a name should be spelled, nothing at all
  const two = new Uint8Array(q), long = new Uint8Array(q), pointer = new Uint8Array([...q.subarray(0, 12), 0xc0, 0x0c, 0, 1, 0, 1]);
  two[5] = 2;
  long[12] = 60;
  for (const bad of [two, long, pointer, q.subarray(0, 14), new Uint8Array(0)]) assertEquals(asked(bad), undefined);
  // One plain question, or nothing: not an answer, not an update or a notice, not with records of its own, not in
  // another class; and a name is its letters as they are sent. No other letter becomes one of them on the way
  // (the Kelvin sign is no k, a dot inside a label is no dot between labels), and none is taken that is not one.
  const flags = (b2: number) => Object.assign(new Uint8Array(q), { 2: b2 });
  const withRecord = new Uint8Array([...q, 0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 168, 1, 1]);
  withRecord[7] = 1;
  const chaos = new Uint8Array(q), spelled = (labels: number[][]) => new Uint8Array([...q.subarray(0, 12), ...labels.flatMap((l) => [l.length, ...l]), 0, 0, 1, 0, 1]);
  chaos[chaos.length - 1] = 3;
  const kelvin = spelled([[...bytes.encode("rela"), 0xe2, 0x84, 0xaa], [...bytes.encode("example")], [...bytes.encode("org")]]);
  const dotted = spelled([[...bytes.encode("relay.example")], [...bytes.encode("org")]]);
  for (const bad of [flags(0x81), flags(0x29), flags(0x21), withRecord, chaos, kelvin, dotted, spelled([[...bytes.encode("a b")]]), spelled([[0]])]) assertEquals(plainQuestion(bad), undefined);
  // what is asked on is that question and nothing else of what was sent: its number, whether to ask on, the name
  // as it was spelled, its type
  const extra = new Uint8Array([...q, 0, 0, 41, 16, 0, 0, 0, 0, 0, 0, 0]); // (with a record about the asker's own sizes, as most send)
  extra[11] = 1;
  const read = plainQuestion(extra)!;
  assertEquals([read.name, read.type, [...read.plain]], ["relay.example.org", 1, [...q]]);
  assertEquals(plainQuestion(spelled([[...bytes.encode("_dmarc")], [...bytes.encode("Example")], [...bytes.encode("org")]]))?.name, "_dmarc.example.org");
  // an answer cut off anywhere gives nothing (never a part of an address, never a read past its end)
  const whole = gives(q, ["93.184.216.34"]);
  for (let end = 12; end < whole.length; end++) assertEquals(addresses(whole.subarray(0, end)), [], `cut at ${end}`);
});

Deno.test({
  name: "gateway: a network with one place (the daemon's) reaches that place and nothing else: its name's addresses as they were answered to it, on its port; no other name, no other address, not the model",
  ...opts,
  fn: async () => {
    const relay = server((got) => bytes.encode(`the relay heard: ${text.decode(got)}`)), dialed: string[] = [], looked: string[] = [];
    const names = server((got) => {
      const q = got.subarray(2, 2 + ((got[0] << 8) | got[1])), a = gives(q, ["93.184.216.34"]);
      looked.push(asked(q) ?? "?");
      return new Uint8Array([a.length >> 8, a.length & 255, ...a]);
    });
    const model = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, () => new Response("the model"));
    const w = await world({
      names: { hostname: "127.0.0.1", port: names.port },
      model: { base: `http://127.0.0.1:${model.addr.port}`, key: "k" },
      dial: (ip, port) => (dialed.push(`${ip}:${port}`), { hostname: "127.0.0.1", port: relay.port }),
    });
    w.gateway.serve(`${w.dir}/daemon.sock`, "daemon", [{ hostname: "relay.example.org", port: 443 }]);
    const say = async (first: string | Uint8Array) => {
      const conn = await Deno.connect({ transport: "unix", path: `${w.dir}/daemon.sock` });
      await conn.write(typeof first === "string" ? bytes.encode(first) : first);
      return conn;
    };
    const ask = async (name: string) => {
      const q = question(name);
      return (await w.all(await say(new Uint8Array([...bytes.encode(`dns ${q.length}\n`), ...q])))).length;
    };
    const reach = async (to: string) => {
      const conn = await say(`tcp ${to}\n`), ok = new Uint8Array(3), n = await conn.read(ok).catch(() => null);
      if (n !== 3) return (conn.close(), "refused");
      await conn.write(bytes.encode("hello"));
      return text.decode(await w.all(conn));
    };
    try {
      // before its name was ever answered, its place has no address: nothing is reached
      assertEquals(await reach("93.184.216.34 443"), "refused");
      // another name is not looked up at all (the resolver never hears of it); its own is, however it is capitalized
      assertEquals(await ask("example.com"), 0);
      assertEquals(looked, []);
      assert(await ask("Relay.Example.ORG") > 12);
      assertEquals(looked, ["relay.example.org"]);
      // now the address it was given is its place, on the place's port and no other
      assertEquals(await reach("93.184.216.34 443"), "the relay heard: hello");
      assertEquals(dialed, ["93.184.216.34:443"]);
      for (const no of ["93.184.216.34 80", "93.184.216.35 443", "1.1.1.1 443", "127.0.0.1 443", `${INSIDE.gateway} 80`, `${INSIDE.names} 53`, "192.168.1.1 443"]) {
        assertEquals(await reach(no), "refused", no);
      }
      assertEquals(dialed.length, 1);
      // Its places are the door's to say, and to change: a visit allowed gives it that box's relay as well, a visit
      // ended takes it away, and with it the addresses its name was answered with.
      w.gateway.places("daemon", [{ hostname: "relay.example.org", port: 443 }, { hostname: "friend.example.net", port: 8443 }]);
      assertEquals(await reach("93.184.216.34 8443"), "refused", "the friend's relay has not been looked up yet");
      assert(await ask("friend.example.net") > 12);
      assertEquals(await reach("93.184.216.34 8443"), "the relay heard: hello");
      assertEquals(await reach("93.184.216.34 443"), "the relay heard: hello");
      w.gateway.places("daemon", [{ hostname: "relay.example.org", port: 443 }]);
      assertEquals(await reach("93.184.216.34 8443"), "refused", "the visit has ended");
      assertEquals(await ask("friend.example.net"), 0);
      assertEquals(await reach("93.184.216.34 443"), "the relay heard: hello");
      w.gateway.places("daemon", []);
      assertEquals(await reach("93.184.216.34 443"), "refused", "a network with no place reaches nothing");
      // (a sandbox's network is not one of named places, and is not made into one)
      let refused = "";
      try {
        w.gateway.places("sandbox", [{ hostname: "relay.example.org", port: 443 }]);
      } catch (e) {
        refused = (e as Error).message;
      }
      assert(refused.includes("not a network of named places"));
      assertEquals([place("relay.example.org:443"), place("127.0.0.1:17780"), place("relay.example.org"), place("a_b:1"), place("x:0"), place("x:70000"), place("[::1]:443")], [{ hostname: "relay.example.org", port: 443 }, { hostname: "127.0.0.1", port: 17780 }, undefined, undefined, undefined, undefined, undefined]);
      // a sandbox's network on the same gateway is none the wiser: the daemon's place means nothing there, and its own rules hold
      assertEquals(text.decode(await w.all(await (async () => {
        const conn = await w.say(`tcp ${INSIDE.gateway} 80\n`), ok = new Uint8Array(3);
        await conn.read(ok);
        await conn.write(bytes.encode(`GET / HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`));
        return conn;
      })())).includes("the model"), true);
    } finally {
      relay.close();
      names.close();
      await w.end();
      await model.shutdown();
    }
    // a place given as an address (the person's own relay on this computer, which the door pins): that address and
    // port, and no name at all
    const here = server((got) => bytes.encode(`the relay here heard: ${text.decode(got)}`));
    const v = await world({ names: { hostname: "127.0.0.1", port: 1 } });
    v.gateway.serve(`${v.dir}/daemon.sock`, "daemon", [{ hostname: "127.0.0.1", port: here.port, pinned: true }]);
    const direct = async (line: string) => {
      const conn = await Deno.connect({ transport: "unix", path: `${v.dir}/daemon.sock` });
      await conn.write(bytes.encode(line));
      const ok = new Uint8Array(3), n = await conn.read(ok).catch(() => null);
      if (n !== 3) return (conn.close(), "refused");
      await conn.write(bytes.encode("hello"));
      return text.decode(await v.all(conn));
    };
    try {
      assertEquals(await direct(`tcp 127.0.0.1 ${here.port}\n`), "the relay here heard: hello");
      assertEquals(await direct(`tcp 127.0.0.1 ${here.port + 1}\n`), "refused");
      assertEquals(await direct(`tcp 127.0.0.2 ${here.port}\n`), "refused");
      assertEquals(await direct("tcp 93.184.216.34 443\n"), "refused");
      const q = question("example.com");
      const conn = await Deno.connect({ transport: "unix", path: `${v.dir}/daemon.sock` });
      await conn.write(new Uint8Array([...bytes.encode(`dns ${q.length}\n`), ...q]));
      assertEquals((await v.all(conn)).length, 0);
    } finally {
      here.close();
      await v.end();
    }
  },
});

Deno.test({
  name: "gateway: for a network of named places, a name that only looks like a place's is not looked up, only its IPv4 addresses are asked for, a connection ends with its place, and its refusals are counted apart from a sandbox's",
  ...opts,
  fn: async () => {
    const looked: Uint8Array[] = [];
    const names = server((got) => {
      const q = got.subarray(2, 2 + ((got[0] << 8) | got[1])).slice(), a = gives(q, [asked(q) === "kite.example.org" ? "93.184.216.34" : "93.184.216.35"]);
      looked.push(q);
      return new Uint8Array([a.length >> 8, a.length & 255, ...a]);
    });
    // (relays that keep what is opened to them open)
    const far = Deno.listen({ hostname: "127.0.0.1", port: 0 }), kept: Deno.Conn[] = [];
    void (async () => {
      for await (const c of far) kept.push(c);
    })().catch(() => {});
    const w = await world({ names: { hostname: "127.0.0.1", port: names.port }, dial: () => ({ hostname: "127.0.0.1", port: (far.addr as Deno.NetAddr).port }) });
    const kite = { hostname: "kite.example.org", port: 443 }, friend = { hostname: "friend.example.net", port: 443 };
    w.gateway.serve(`${w.dir}/daemon.sock`, "daemon", [kite, friend]);
    const say = async (first: string | Uint8Array) => {
      const conn = await Deno.connect({ transport: "unix", path: `${w.dir}/daemon.sock` });
      await conn.write(typeof first === "string" ? bytes.encode(first) : first);
      return conn;
    };
    const send = async (q: Uint8Array) => await w.all(await say(new Uint8Array([...bytes.encode(`dns ${q.length}\n`), ...q])));
    const L = (t: string) => [...bytes.encode(t)];
    const spelled = (labels: number[][], type = 1, more: number[] = []) =>
      new Uint8Array([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, more.length ? 1 : 0, ...labels.flatMap((l) => [l.length, ...l]), 0, 0, type, 0, 1, ...more]);
    try {
      // A name that becomes the place's only in some table of letters, or only once its bytes are joined with dots,
      // is another name: the computer's resolver is not asked about it, and nothing it would say opens anything.
      for (const q of [spelled([[0xe2, 0x84, 0xaa, ...L("ite")], L("example"), L("org")]), spelled([L("kite.example"), L("org")]), spelled([L("kite"), L("example"), L("org"), L("evil")])]) {
        assertEquals((await send(q)).length, 0);
      }
      assertEquals([looked.length, w.refused.filter((l) => l.includes("daemon")).length], [0, 3]);
      // The place's name, in whatever case, with whatever else the asker put in its message: the resolver is asked
      // that one question and nothing else of it.
      const mixed = spelled([L("KiTe"), L("Example"), L("ORG")], 1, [0, 0, 41, 16, 0, 0, 0, 0, 0, 0, 0]);
      assert((await send(mixed)).length > 12);
      assertEquals(looked.map((q) => [...q]), [[...plainQuestion(mixed)!.plain]]);
      assertEquals(looked[0].length, mixed.length - 11, "nothing of the asker's own records went on");
      // Another kind of address than the one this network carries is not asked for: answered with nothing, here.
      const six = await send(spelled([L("kite"), L("example"), L("org")], 28));
      assertEquals([(six[0] << 8) | six[1], six[2 + 2] & 0x80, six[2 + 3] & 0x0f, [...six.subarray(2 + 4, 2 + 12)], looked.length], [six.length - 2, 0x80, 0, [0, 1, 0, 0, 0, 0, 0, 0], 1]);
      // A connection is to a place for as long as that is one: when a visit ends, what was open to its relay ends
      // with it, and what is open to the others goes on.
      assert((await send(spelled([L("friend"), L("example"), L("net")]))).length > 12);
      const open = async (ip: string) => {
        const conn = await say(`tcp ${ip} 443\n`), ok = new Uint8Array(3);
        assertEquals(await conn.read(ok), 3);
        return conn;
      };
      const ours = await open("93.184.216.34"), theirs = await open("93.184.216.35");
      const ended = (c: Deno.Conn) => Promise.race([c.read(new Uint8Array(1)).then((n) => n === null, () => true), new Promise<boolean>((r) => setTimeout(() => r(false), 300))]);
      w.gateway.places("daemon", [kite]);
      assertEquals([await ended(theirs), await ended(ours)], [true, false]);
      w.gateway.places("daemon", []);
      assertEquals(await ended(ours), true);
      // What one network is refused does not use up another's lines in the door's log: a sandbox refused a hundred
      // times in a minute, and the daemon's one refusal after that is still said.
      const before = w.refused.length;
      for (let i = 0; i < 100; i++) (await w.say("tcp 10.0.0.1 80\n")).close();
      await new Promise((r) => setTimeout(r, 300));
      (await say("tcp 127.0.0.1 22\n")).close();
      await new Promise((r) => setTimeout(r, 200));
      const since = w.refused.slice(before);
      assertEquals([since.filter((l) => l.startsWith("gateway: sandbox: refused")).length, since.filter((l) => l === "gateway: daemon: refused 127.0.0.1 port 22").length], [20, 1]);
    } finally {
      far.close();
      kept.forEach((c) => {
        try {
          c.close();
        } catch { /* closed */ }
      });
      names.close();
      await w.end();
    }
  },
});


Deno.test({
  name: "gateway: on its deployment's trial it sends the request the door signed, keeps the key it is given (and says nothing of it), asks the door for another when the trial knows that key no more, and the harness is told to ask again",
  ...opts,
  fn: async () => {
    const was = LIMITS.locked, heard: (string | null)[] = [], said: string[] = [], asked: string[] = [];
    LIMITS.locked = 200;
    let known = "key-one";
    // a stand-in for the trial: its key for whoever sends a request, and its model for whoever has a key it knows
    const trial = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/relay/model/key") {
        asked.push(await req.text());
        return Response.json({ key: known, until: Date.now() + 86_400_000, by: "the lab", model: "m", tokens: 1000 });
      }
      heard.push(req.headers.get("authorization"));
      return req.headers.get("authorization") === `Bearer ${known}` ? new Response("an answer") : new Response("{}", { status: 401, headers: { "io-trial": "unknown" } });
    });
    const w = await world({ model: { base: `http://127.0.0.1:${trial.addr.port}/relay/model`, later: true, trial: true }, said: (l) => said.push(l) });
    try {
      w.gateway.trialAgain(true);
      assertEquals(said, ["trial again"], "at its start it asks the door for a signed request");
      // before any key: a question waits a little, then is told so (the harness asks again), and the door is asked again
      const early = answer(await asks(`${w.dir}/gateway.sock`, "/relay/model/v1/models"));
      assert(early.status === 503 && early.says.startsWith("the trial model's key has not come yet"), JSON.stringify(early));
      // the door's signed request: sent as it came, and the key kept here; what is said of it holds no key
      await w.gateway.trialKey('{"name":"mara","at":1,"sig":"s"}');
      assertEquals(asked, ['{"name":"mara","at":1,"sig":"s"}']);
      assert(said.at(-1)!.startsWith("trial ok {") && !said.join("\n").includes("key-one"), said.join("\n"));
      assertEquals(JSON.parse(said.at(-1)!.slice(9)).tokens, 1000);
      const beforeReplay = [...said];
      await w.gateway.point({ url: `http://127.0.0.1:${trial.addr.port}/relay/model`, keyed: "trial" });
      assertEquals(said, beforeReplay, "replaying the same choice keeps the key already lent");
      assertEquals(answer(await asks(`${w.dir}/gateway.sock`, "/relay/model/v1/models")).status, 200);
      // (the root of the trial's server is no model's: what a model's own server is asked there is not asked of it, and its key goes nowhere there)
      assertEquals([answer(await asks(`${w.dir}/gateway.sock`, "/props")).status, answer(await asks(`${w.dir}/gateway.sock`, "/api/ps")).status, heard.length], [404, 404, 1]);
      // the trial puts that key out: the harness is told to ask again, the door is asked for another, and the next key
      // is the one the model is asked with
      known = "key-two";
      const renewing = answer(await asks(`${w.dir}/gateway.sock`, "/relay/model/v1/models"));
      assert(renewing.status === 503 && renewing.says.includes("being renewed"), JSON.stringify(renewing));
      assertEquals(said.at(-1), "trial again");
      await w.gateway.trialKey('{"name":"mara","at":2,"sig":"s"}');
      assertEquals(answer(await asks(`${w.dir}/gateway.sock`, "/relay/model/v1/models")).status, 200);
      assertEquals(heard, ["Bearer key-one", "Bearer key-one", "Bearer key-two"]);
    } finally {
      LIMITS.locked = was;
      await trial.shutdown();
      await w.end();
    }
  },
});

Deno.test({
  name: "gateway: a trial that will not lend its key says why, at once and in the API's own shape: an ended trial, or none lent, as a quota that a harness does not ask again for; the door is told it ended, and stops asking",
  ...opts,
  fn: async () => {
    const was = LIMITS.locked, said: string[] = [];
    // (a question that waited for a key would wait this long: none does)
    LIMITS.locked = 20_000;
    let refusing: { status: number; body: Record<string, unknown> } = { status: 403, body: { error: "dora's trial ended on 2026-11-22", ended: true } };
    const trial = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, () => Response.json(refusing.body, { status: refusing.status }));
    const w = await world({ model: { base: `http://127.0.0.1:${trial.addr.port}/relay/model`, later: true, trial: true }, said: (l) => said.push(l) });
    const root = await generate(), dir = await Deno.makeTempDir({ prefix: "io-te-" }), sent: string[] = [];
    try {
      await w.gateway.trialKey('{"name":"dora","at":1,"sig":"s"}');
      assertEquals(said.at(-1), `trial no 403 {"error":"dora's trial ended on 2026-11-22","ended":true}`);
      const t0 = Date.now();
      const m = answer(await asks(`${w.dir}/gateway.sock`, "/relay/model/v1/messages"));
      assert(Date.now() - t0 < 3000, "answered at once");
      const words = "The trial model this box was lent has ended (dora's trial ended on 2026-11-22): it does not renew. Connect a model of your own to go on";
      assertEquals([m.status, JSON.parse(m.says).error.type, JSON.parse(m.says).error.code], [429, "rate_limit_error", "insufficient_quota"]);
      assert(JSON.parse(m.says).error.message.startsWith(words), m.says);
      const c = answer(await asks(`${w.dir}/gateway.sock`, "/relay/model/v1/chat/completions"));
      assertEquals([c.status, JSON.parse(c.says).error.type, JSON.parse(c.says).error.code], [429, "insufficient_quota", "insufficient_quota"]);
      assert(!said.includes("trial again"), "nothing more is asked of the door for a trial that ended");
      // the door stops asking: what the gateway says at its start, or later, asks nothing; its list keeps what it knew
      await Deno.writeTextFile(`${dir}/trial.json`, JSON.stringify({ by: "the lab", tokens: 1000, ends: 5 }));
      const asker = new TrialAsker({ name: "dora", names: "https://names.example" }, root, `${dir}/trial.json`);
      asker.through((l) => sent.push(l));
      assert(asker.heard(said.at(-1)!) && asker.heard("trial again"));
      await new Promise((r) => setTimeout(r, 50));
      assertEquals([sent.length, asker.said()], [0, { trial: { by: "the lab", tokens: 1000, ends: 5 } }]);
      // a refusal that may pass (this computer's clock is off): said as that, and asked again later by the door itself
      refusing = { status: 400, body: { error: "its time is not within ten minutes of the service's clock" } };
      await w.gateway.trialKey('{"name":"dora","at":2,"sig":"s"}');
      const clock = answer(await asks(`${w.dir}/gateway.sock`, "/relay/model/v1/responses"));
      assertEquals([clock.status, JSON.parse(clock.says).error.code], [503, "unavailable"]);
      assert(JSON.parse(clock.says).error.message.includes("clock"), clock.says);
      // none lent: as a quota too
      refusing = { status: 404, body: { error: "this service lends no model" } };
      await w.gateway.trialKey('{"name":"dora","at":3,"sig":"s"}');
      const none = answer(await asks(`${w.dir}/gateway.sock`, "/relay/model/v1/messages"));
      assertEquals([none.status, JSON.parse(none.says).error.code], [429, "insufficient_quota"]);
      assert(JSON.parse(none.says).error.message.startsWith("The service this box was set up with lends no trial model"), none.says);
    } finally {
      LIMITS.locked = was;
      await trial.shutdown();
      await w.end();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gateway: a model whose key is the door's to give waits for it a little: until it comes a question is told the vault is locked and the model hears nothing, and once the door says it the model is asked with it",
  ...opts,
  fn: async () => {
    const was = LIMITS.locked, heard: (string | null)[] = [];
    LIMITS.locked = 200;
    const model = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => (heard.push(req.headers.get("authorization")), new Response("an answer")));
    const w = await world({ model: { base: `http://127.0.0.1:${model.addr.port}/v1`, later: true } });
    try {
      const locked = answer(await asks(`${w.dir}/gateway.sock`));
      assert(locked.status === 503 && locked.says.startsWith("locked"), JSON.stringify(locked));
      assertEquals(heard, []);
      // a question that comes while the vault opens waits for the key, and is asked with it
      const waiting = asks(`${w.dir}/gateway.sock`);
      await new Promise((r) => setTimeout(r, 50));
      // (the door says the model again, whole: its address, its pin and its key in one line)
      await w.gateway.point({ url: `http://127.0.0.1:${model.addr.port}/v1`, keyed: "door", key: "the-vault's-key" });
      assertEquals(answer(await waiting).status, 200);
      assertEquals(heard, ["Bearer the-vault's-key"]);
    } finally {
      LIMITS.locked = was;
      await model.shutdown();
      await w.end();
    }
  },
});

Deno.test({
  name: "gateway: model proxy refuses TRACE, enforces tenant /props isolation, supports /v1beta/openai paths, and treats host IPv6 as non-public",
  ...opts,
  fn: async () => {
    const seen: string[] = [];
    const model = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
      seen.push(`${req.method} ${new URL(req.url).pathname}`);
      return Response.json({ data: [{ id: "m1" }] });
    });
    const w = await world({ model: { base: `http://127.0.0.1:${model.addr.port}/tenant/v1beta/openai`, key: "secret" } });
    try {
      const sendRaw = async (raw: string) => {
        const c = await w.say(`tcp ${INSIDE.gateway} 80\n`), ok = new Uint8Array(3);
        assertEquals(await c.read(ok), 3);
        await c.write(bytes.encode(raw));
        return text.decode(await w.all(c));
      };
      assert((await sendRaw(`TRACE /tenant/v1beta/openai/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`)).startsWith("HTTP/1.1 405"));
      assertEquals(answer(await asks(`${w.dir}/gateway.sock`, "/props")).status, 404);
      assertEquals(answer(await asks(`${w.dir}/gateway.sock`, "/api/ps")).status, 404);
      assertEquals(answer(await asks(`${w.dir}/gateway.sock`, "/tenant/v1beta/openai/models")).status, 200);
      const probed = await w.gateway.probe({ url: `http://127.0.0.1:${model.addr.port}/tenant/v1beta/openai` });
      assert(!("error" in probed) && probed.count === 1, JSON.stringify(probed));
      assertEquals(seen, ["GET /tenant/v1beta/openai/models", "GET /tenant/v1beta/openai/models"]);
    } finally {
      await model.shutdown();
      await w.end();
    }
    let dialed = false;
    const w6 = await world({
      own: new Set(["2001:db9::1"]),
      lookup: () => Promise.resolve(["2001:db9::1"]),
      dial: () => (dialed = true, undefined),
    });
    try {
      const p = await w6.gateway.probe({ url: "http://v6self.example/v1", as: "public" });
      assert("error" in p && !dialed, JSON.stringify(p));
    } finally {
      await w6.end();
    }
  },
});
