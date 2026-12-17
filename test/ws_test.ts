// Io's own WebSocket client (src/core/ws.ts): against Deno's server, against a raw server that sends what a real one
// never does, and beside Deno's built-in client, whose larger frames wait for an acknowledgement.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { openSocket } from "../src/core/channel.ts";
import { CLOSE_MS, DenoSocket, dial, MAX_MESSAGE, PROXY_VARIABLES, type Socket } from "../src/core/ws.ts";

const SIZES = [0, 1, 125, 126, 1024, 1025, 65535, 65536, 200_000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Deno's own server, echoing what it is sent; `seen` has each close it saw. */
function echoServer(o: { idleTimeout?: number } = {}) {
  const closes: { code: number; reason: string }[] = [];
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req, { idleTimeout: o.idleTimeout });
    socket.binaryType = "arraybuffer";
    socket.onmessage = (ev) => {
      if (typeof ev.data === "string" && ev.data.startsWith("close ")) {
        const [, code, reason] = ev.data.split(" ");
        return socket.close(Number(code), reason);
      }
      socket.send(ev.data);
    };
    socket.onclose = (ev) => closes.push({ code: ev.code, reason: ev.reason });
    return response;
  });
  return { url: `ws://127.0.0.1:${server.addr.port}/echo`, closes, stop: () => server.shutdown() };
}

/** Waits for a socket's next message. */
const next = (ws: Socket) =>
  new Promise<unknown>((r) => ws.addEventListener("message", (ev) => r((ev as MessageEvent).data), { once: true }));
const closed = (ws: Socket) =>
  new Promise<CloseEvent>((r) =>
    ws.readyState === 3
      ? r(new CloseEvent("close"))
      : ws.addEventListener("close", (ev) => r(ev as CloseEvent), { once: true })
  );
const opened = (ws: Socket) =>
  new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("close", () => reject(new Error("closed before it opened")), { once: true });
  });

Deno.test("ws: text and binary of every length class come back whole from Deno's server", async () => {
  const s = echoServer();
  try {
    const ws = await openSocket(s.url);
    assert(ws instanceof DenoSocket, "on Deno, with no proxy, the socket is Io's own");
    for (const n of SIZES) {
      const bytes = crypto.getRandomValues(new Uint8Array(Math.min(n, 65536)));
      const body = new Uint8Array(n);
      for (let at = 0; at < n; at += bytes.length) body.set(bytes.subarray(0, Math.min(bytes.length, n - at)), at);
      const back = next(ws);
      ws.send(body);
      const got = await back;
      assert(got instanceof ArrayBuffer, `binary ${n} comes back as an ArrayBuffer`);
      assertEquals(new Uint8Array(got), body, `binary ${n}`);
      const text = "é".repeat(Math.floor(n / 2)) + (n % 2 ? "x" : "");
      const said = next(ws);
      ws.send(text);
      assertEquals(await said, text, `text ${n}`);
    }
    assertEquals(ws.bufferedAmount, 0);
    ws.close(1000, "done");
    assertEquals((await closed(ws)).code, 1000);
  } finally {
    await s.stop();
  }
});

Deno.test("ws: bufferedAmount counts what send took and has not been written", async () => {
  const s = echoServer();
  try {
    const ws = await openSocket(s.url);
    const back = next(ws);
    ws.send(new Uint8Array(200_000));
    assertEquals(ws.bufferedAmount, 200_000, "taken, not yet written");
    await back;
    assertEquals(ws.bufferedAmount, 0);
    ws.close();
    await closed(ws);
  } finally {
    await s.stop();
  }
});

Deno.test("ws: the server's pings are answered, so a socket idle past its timeout stays open", async () => {
  const s = echoServer({ idleTimeout: 1 });
  try {
    const ws = await openSocket(s.url);
    await sleep(2500); // the server pings after a second without traffic, and closes a socket that does not answer
    assertEquals(ws.readyState, WebSocket.OPEN);
    const back = next(ws);
    ws.send("still here");
    assertEquals(await back, "still here");
    ws.close();
    await closed(ws);
  } finally {
    await s.stop();
  }
});

Deno.test("ws: close codes and reasons cross in both directions", async () => {
  const s = echoServer();
  try {
    const a = await openSocket(s.url);
    a.close(4426, "replaced");
    const ca = await closed(a);
    assertEquals(
      [ca.code, ca.reason, ca.wasClean],
      [4426, "replaced", true],
      "this side's close, as the server echoed it",
    );
    for (let i = 0; i < 50 && !s.closes.length; i++) await sleep(10);
    assertEquals(s.closes[0], { code: 4426, reason: "replaced" }, "and the server was told");
    const b = await openSocket(s.url);
    b.send("close 4427 gone");
    const cb = await closed(b);
    assertEquals([cb.code, cb.reason, cb.wasClean], [4427, "gone", true], "the server's close");
    assertEquals(b.readyState, WebSocket.CLOSED);
    const c = await openSocket(s.url);
    c.send("close 4499 x");
    assertEquals((await closed(c)).code, 4499);
    // what the built-in client refuses, this one refuses as well
    let refused = "";
    try {
      c.close(1001);
    } catch (e) {
      refused = (e as DOMException).name;
    }
    assertEquals(refused, "InvalidAccessError");
  } finally {
    await s.stop();
  }
});

/** A server on raw TCP: it reads the upgrade, answers with `answer(key)`, then does what `then` says (given the request's head). */
function rawServer(
  then: (conn: Deno.Conn, head: string) => Promise<void>,
  answer = (accept: string) =>
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
) {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const conns: Deno.Conn[] = [], served: Promise<void>[] = [];
  const serve = async (conn: Deno.Conn) => {
    let head = "";
    const buf = new Uint8Array(4096);
    while (!head.includes("\r\n\r\n")) {
      const n = await conn.read(buf);
      if (n === null) return;
      head += new TextDecoder().decode(buf.subarray(0, n));
    }
    const key = /sec-websocket-key: *(\S+)/i.exec(head)![1];
    const digest = await crypto.subtle.digest(
      "SHA-1",
      new TextEncoder().encode(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"),
    );
    await conn.write(new TextEncoder().encode(answer(btoa(String.fromCharCode(...new Uint8Array(digest))))));
    await then(conn, head);
  };
  const accepting = (async () => {
    for await (const c of listener) conns.push(c), served.push(serve(c).catch(() => {}));
  })().catch(() => {});
  return {
    url: `ws://127.0.0.1:${(listener.addr as Deno.NetAddr).port}/`,
    async stop() {
      listener.close();
      for (const c of conns) {
        try {
          c.close();
        } catch { /* closed by the test */ }
      }
      await accepting;
      await Promise.allSettled(served);
    },
  };
}

/** A frame as a server sends it: unmasked unless `mask`. */
function frame(b0: number, body: Uint8Array, o: { mask?: boolean; claim?: number } = {}): Uint8Array {
  const n = o.claim ?? body.length, head = n < 126 ? 2 : n < 65536 ? 4 : 10;
  const f = new Uint8Array(head + (o.mask ? 4 : 0) + body.length), v = new DataView(f.buffer);
  f[0] = b0;
  f[1] = (o.mask ? 0x80 : 0) | (n < 126 ? n : n < 65536 ? 126 : 127);
  if (head === 4) v.setUint16(2, n);
  if (head === 10) v.setBigUint64(2, BigInt(n));
  f.set(body, head + (o.mask ? 4 : 0)); // (a mask of zeros: the bytes as they are)
  return f;
}
const text = (s: string) => new TextEncoder().encode(s);
const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), at += p.length;
  return out;
};
const writeAll = async (conn: Deno.Conn, bytes: Uint8Array) => {
  for (let at = 0; at < bytes.length;) at += await conn.write(bytes.subarray(at));
};

/** Reads frames the client sends, unmasked, until `want` of them have come. */
async function readFrames(conn: Deno.Conn, want: number): Promise<{ opcode: number; body: Uint8Array }[]> {
  const out: { opcode: number; body: Uint8Array }[] = [];
  let acc = new Uint8Array(0);
  const buf = new Uint8Array(65536);
  while (out.length < want) {
    const n = await conn.read(buf);
    if (n === null) break;
    const more = new Uint8Array(acc.length + n);
    more.set(acc), more.set(buf.subarray(0, n), acc.length), acc = more;
    for (;;) {
      if (acc.length < 2) break;
      assert(acc[1] & 0x80, "every client frame is masked");
      let len = acc[1] & 0x7f, at = 2;
      if (len === 126) len = (acc[2] << 8) | acc[3], at = 4;
      else if (len === 127) len = Number(new DataView(acc.buffer).getBigUint64(2)), at = 10;
      if (acc.length < at + 4 + len) break;
      const mask = acc.subarray(at, at + 4), body = acc.slice(at + 4, at + 4 + len);
      for (let i = 0; i < len; i++) body[i] ^= mask[i & 3];
      out.push({ opcode: acc[0] & 0x0f, body });
      acc = acc.slice(at + 4 + len);
    }
  }
  return out;
}

Deno.test("ws: a fragmented message is put back together, with a ping between its parts answered", async () => {
  let pong: { opcode: number; body: Uint8Array } | undefined;
  const s = rawServer(async (conn) => {
    await conn.write(frame(0x01, text("hel")));
    await conn.write(frame(0x89, text("are you there")));
    await conn.write(frame(0x00, text("lo, ")));
    await conn.write(frame(0x80, text("world")));
    await conn.write(frame(0x02, new Uint8Array([1, 2])));
    await conn.write(frame(0x80, new Uint8Array([3])));
    [pong] = await readFrames(conn, 1);
    await conn.write(frame(0x88, new Uint8Array([0x11, 0x4b, ...text("bye")]))); // 4427 "bye"
    await readFrames(conn, 1); // its answer
  });
  try {
    const ws = dial(s.url);
    ws.binaryType = "arraybuffer";
    const got: unknown[] = [];
    ws.onmessage = (ev) => got.push(ev.data);
    const end = closed(ws);
    const ev = await end;
    assertEquals(got[0], "hello, world");
    assertEquals([...new Uint8Array(got[1] as ArrayBuffer)], [1, 2, 3]);
    assertEquals(pong?.opcode, 10);
    assertEquals(new TextDecoder().decode(pong?.body), "are you there", "the pong carries the ping's bytes");
    assertEquals([ev.code, ev.reason], [4427, "bye"]);
  } finally {
    await s.stop();
  }
});

Deno.test("ws: a message cut into a great many parts, empty ones among them, comes whole, and the next is its own", async () => {
  const whole = new Uint8Array(300_000), fill = crypto.getRandomValues(new Uint8Array(65536));
  for (let at = 0; at < whole.length; at += fill.length) whole.set(fill.subarray(0, whole.length - at), at);
  const s = rawServer(async (conn) => {
    const out: Uint8Array[] = [];
    let at = 0;
    for (const n of [0, 1, 0, 0, 125, 126, 1, 65535, 0, 65536, 3, 100_000]) {
      out.push(frame(at || out.length ? 0x00 : 0x02, whole.subarray(at, at + n)));
      at += n;
    }
    for (let i = 0; i < 20_000; i++) out.push(frame(0x00, new Uint8Array(0)));
    out.push(frame(0x80, whole.subarray(at)), frame(0x81, text("after")), frame(0x88, new Uint8Array([0x03, 0xe8])));
    await writeAll(conn, join(out));
    await readFrames(conn, 1); // its answer to the close
  });
  try {
    const ws = dial(s.url);
    ws.binaryType = "arraybuffer";
    const got: unknown[] = [];
    ws.onmessage = (ev) => got.push(ev.data);
    const ev = await closed(ws);
    assertEquals(got.length, 2);
    assert(got[0] instanceof ArrayBuffer && got[0].byteLength === whole.length, "one message, of its own length");
    assertEquals(new Uint8Array(got[0]), whole);
    assertEquals(got[1], "after");
    assertEquals(ev.code, 1000);
  } finally {
    await s.stop();
  }
});

/** Reads what the client sends after one large frame of `large` bytes, frame by frame, to its close frame. */
async function afterLarge(conn: Deno.Conn, large: number): Promise<{ opcode: number; body: Uint8Array }[]> {
  const buf = new Uint8Array(1 << 20), head: number[] = [];
  let left = 14 + large, rest = new Uint8Array(0); // (the large frame: a header of 10 bytes, a mask of 4, its body)
  while (left > 0) {
    const n = await conn.read(buf);
    if (n === null) throw new Error("closed within the large frame");
    for (let i = 0; i < n && head.length < 2; i++) head.push(buf[i]);
    if (n > left) rest = buf.slice(left, n);
    left -= Math.min(left, n);
  }
  assertEquals(head, [0x82, 0xff], "the large frame is one binary frame with a 64-bit length");
  const out: { opcode: number; body: Uint8Array }[] = [];
  for (;;) {
    while (rest.length >= 6 && rest.length >= 6 + (rest[1] & 0x7f)) {
      const len = rest[1] & 0x7f, mask = rest.subarray(2, 6), body = rest.slice(6, 6 + len);
      for (let i = 0; i < len; i++) body[i] ^= mask[i & 3];
      out.push({ opcode: rest[0] & 0x0f, body });
      rest = rest.slice(6 + len);
      if (out.at(-1)!.opcode === 8) return out;
    }
    const n = await conn.read(buf);
    if (n === null) return out;
    rest = join([rest, buf.subarray(0, n)]);
  }
}

Deno.test("ws: pings that come while nothing can be written leave one answer waiting, the latest", async () => {
  const PINGS = 1000, LARGE = 24 << 20; // (more than a loopback connection's buffers take: the writer is held)
  let sent!: () => void, pinged!: () => void;
  const wasSent = new Promise<void>((r) => sent = r), werePinged = new Promise<void>((r) => pinged = r);
  let frames: { opcode: number; body: Uint8Array }[] = [];
  const s = rawServer(async (conn) => {
    await wasSent;
    await sleep(200); // nothing here has read: the client's writer is in the middle of its large frame
    await writeAll(conn, join(Array.from({ length: PINGS }, (_, i) => frame(0x89, text(String(i))))));
    await sleep(300); // the client has read every ping, and could write no answer
    pinged();
    frames = await afterLarge(conn, LARGE);
    await writeAll(conn, frame(0x88, new Uint8Array([0x03, 0xe8])));
  });
  try {
    const ws = dial(s.url);
    await opened(ws);
    ws.send(new Uint8Array(LARGE));
    sent();
    await werePinged;
    ws.close(1000, "");
    assertEquals((await closed(ws)).code, 1000);
    const pongs = frames.filter((f) => f.opcode === 10).map((f) => new TextDecoder().decode(f.body));
    assert(pongs.length >= 1 && pongs.length <= 2, `${pongs.length} answers to ${PINGS} pings`);
    assertEquals(pongs.at(-1), String(PINGS - 1), "the answer that waited is the last ping's");
    assertEquals(frames.at(-1)?.opcode, 8, "and the close came after it");
  } finally {
    await s.stop();
  }
});

Deno.test("ws: the upgrade asks as Deno's own client does: its User-Agent, no Origin, nothing negotiated", async () => {
  let head = "";
  const s = rawServer(async (conn, asked) => {
    head = asked;
    await writeAll(conn, frame(0x88, new Uint8Array([0x03, 0xe8])));
    await readFrames(conn, 1);
  });
  try {
    await closed(dial(s.url + "a/b?c=d"));
    const lines = head.split("\r\n").filter(Boolean),
      names = lines.slice(1).map((l) => l.split(":")[0].toLowerCase()).sort();
    assertEquals(lines[0], "GET /a/b?c=d HTTP/1.1");
    assertEquals(names, ["connection", "host", "sec-websocket-key", "sec-websocket-version", "upgrade", "user-agent"]);
    assert(lines.includes(`User-Agent: Deno/${Deno.version.deno}`), "the User-Agent Deno's client sends");
  } finally {
    await s.stop();
  }
});

/** Dials a raw server that does `then` and says how the socket ended, and whether it ever opened. */
async function ending(then: (conn: Deno.Conn) => Promise<void>, answer?: (accept: string) => string) {
  const s = rawServer(then, answer);
  try {
    const ws = dial(s.url);
    let open = false, error = false;
    ws.onopen = () => open = true;
    ws.onerror = () => error = true;
    const ev = await closed(ws);
    return { code: ev.code, reason: ev.reason, open, error };
  } finally {
    await s.stop();
  }
}
const hold = (conn: Deno.Conn) => readFrames(conn, 1).then(() => {});

Deno.test("ws: what a server must never send ends the connection with the protocol's code", async () => {
  assertEquals(
    await ending(async (c) => (await c.write(frame(0x82, new Uint8Array(4), { mask: true })), await hold(c))),
    {
      code: 1002,
      reason: "a masked frame from the server",
      open: true,
      error: true,
    },
  );
  assertEquals(
    (await ending(async (c) => (await c.write(frame(0xc2, new Uint8Array(1))), await hold(c)))).code,
    1002,
    "a reserved bit",
  );
  assertEquals(
    (await ending(async (c) => (await c.write(frame(0x83, new Uint8Array(1))), await hold(c)))).code,
    1002,
    "an unknown opcode",
  );
  assertEquals(
    (await ending(async (c) => (await c.write(frame(0x89, new Uint8Array(126))), await hold(c)))).code,
    1002,
    "a ping over 125 bytes",
  );
  assertEquals(
    (await ending(async (c) => (await c.write(frame(0x09, new Uint8Array(1))), await hold(c)))).code,
    1002,
    "a ping in parts",
  );
  assertEquals(
    (await ending(async (c) => (await c.write(frame(0x80, new Uint8Array(1))), await hold(c)))).code,
    1002,
    "a continuation of nothing",
  );
  assertEquals(
    (await ending(async (c) => (await c.write(frame(0x81, new Uint8Array([0xff]))), await hold(c)))).code,
    1007,
    "text that is not UTF-8",
  );
  // an oversized frame is refused from its header, before its bytes come
  assertEquals(
    await ending(async (
      c,
    ) => (await c.write(frame(0x82, new Uint8Array(0), { claim: 2 * MAX_MESSAGE })), await hold(c))),
    {
      code: 1009,
      reason: "frame too large",
      open: true,
      error: true,
    },
  );
  // and so is a message too large in parts each within bounds
  assertEquals(
    (await ending(async (c) => {
      await c.write(frame(0x02, new Uint8Array(MAX_MESSAGE / 2 + 1)));
      await c.write(frame(0x80, new Uint8Array(MAX_MESSAGE / 2 + 1)));
      await hold(c);
    })).code,
    1009,
  );
});

Deno.test("ws: an upgrade that is not exactly right never opens", async () => {
  const wrong = await ending(
    () => sleep(0).then(() => {}),
    () =>
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: AAAAAAAAAAAAAAAAAAAAAAAAAAA=\r\n\r\n",
  );
  assertEquals(wrong, { code: 1006, reason: "", open: false, error: true }, "a wrong Sec-WebSocket-Accept");
  const refused = await ending(
    () => sleep(0).then(() => {}),
    () => "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n",
  );
  assertEquals(refused.open, false, "an answer that is not 101");
  const endless = await ending(
    () => sleep(0).then(() => {}),
    () => `HTTP/1.1 101 Switching Protocols\r\n${"X-A: b\r\n".repeat(4000)}\r\n`,
  );
  assertEquals(endless.open, false, "a head without end");
  // openSocket says it could not reach the address, as it does for the built-in client
  const s = rawServer(() => sleep(0).then(() => {}), () => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
  try {
    await assertRejects(() => openSocket(s.url), "cannot reach");
  } finally {
    await s.stop();
  }
});

Deno.test("ws: a close the other side never answers ends the connection after a bounded wait", async () => {
  let started = 0;
  const s = rawServer(async (c) => {
    await readFrames(c, 1); // the close, never answered
    await sleep(CLOSE_MS + 1000);
  });
  try {
    const ws = await openSocket(s.url);
    started = Date.now();
    ws.close(4400, "bye");
    const ev = await closed(ws);
    assertEquals([ev.code, ev.wasClean], [1006, false]);
    assert(Date.now() - started >= CLOSE_MS - 50 && Date.now() - started < CLOSE_MS + 900);
  } finally {
    await s.stop();
  }
});

Deno.test("ws: with a proxy set, or one it may not know of, the built-in client is used, which goes through it", () => {
  const before = Deno.env.get("HTTPS_PROXY");
  try {
    Deno.env.set("HTTPS_PROXY", "http://127.0.0.1:9");
    const viaProxy = dial("wss://127.0.0.1:9/");
    assert(!(viaProxy instanceof DenoSocket) && viaProxy instanceof WebSocket);
    viaProxy.onerror = () => {};
    viaProxy.close();
  } finally {
    if (before === undefined) Deno.env.delete("HTTPS_PROXY");
    else Deno.env.set("HTTPS_PROXY", before);
  }
});

Deno.test("ws: a program that may not read the proxy variables uses the built-in client; one given them, its own", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const script = `${dir}/which.ts`;
    await Deno.writeTextFile(
      script,
      `import { DenoSocket, dial } from ${JSON.stringify(new URL("../src/core/ws.ts", import.meta.url).href)};
const ws = dial("ws://127.0.0.1:9/");
ws.onerror = () => {};
console.log(ws instanceof DenoSocket ? "own" : "built-in");
Deno.exit(0);
`,
    );
    const which = async (...flags: string[]) => {
      const env = Object.fromEntries(Object.entries(Deno.env.toObject()).filter(([k]) => !/_proxy$/i.test(k)));
      const r = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--quiet",
          "--no-prompt",
          "--no-config",
          "--cached-only",
          `--allow-read=${dir}`,
          "--allow-net=127.0.0.1:9",
          ...flags,
          script,
        ],
        env,
        clearEnv: true,
        stdout: "piped",
        stderr: "piped",
      }).output();
      return new TextDecoder().decode(r.stdout).trim() || new TextDecoder().decode(r.stderr);
    };
    assertEquals(await which(), "built-in", "it cannot tell whether a proxy is set");
    assertEquals(await which("--allow-env=HOME"), "built-in");
    assertEquals(await which(`--allow-env=HOME,${PROXY_VARIABLES}`), "own", "it can, and none is");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name: "ws: a frame goes out in one write, and comes back without the 40 ms the built-in client waits",
  // (the built-in client's socket and its pending ops end a moment after its close event: they are its, not Io's)
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const s = echoServer();
    const round = async (ws: Socket, body: Uint8Array<ArrayBuffer>) => {
      const t0 = performance.now(), back = next(ws);
      ws.send(body);
      await back;
      return performance.now() - t0;
    };
    const median = (xs: number[]) => xs.sort((a, b) => a - b)[xs.length >> 1];
    try {
      const body = crypto.getRandomValues(new Uint8Array(3274)); // a resumed exchange's first message
      const own = await openSocket(s.url);
      // the writes the frame takes: one, of its header (4 bytes), its mask (4) and its body
      const probe = await Deno.connect({ hostname: "127.0.0.1", port: Number(new URL(s.url).port) });
      const proto = Object.getPrototypeOf(probe) as { write(b: Uint8Array): Promise<number> };
      probe.close();
      const write = proto.write, sizes: number[] = [];
      proto.write = function (this: Deno.Conn, b: Uint8Array) {
        sizes.push(b.length);
        return write.call(this, b);
      };
      try {
        await round(own, body);
      } finally {
        proto.write = write;
      }
      assertEquals(sizes, [3274 + 8], "one write for the whole frame");
      const native = new WebSocket(s.url);
      native.binaryType = "arraybuffer";
      await opened(native);
      const mine: number[] = [], theirs: number[] = [];
      for (let i = 0; i < 5; i++) mine.push(await round(own, body)), theirs.push(await round(native, body));
      console.log(
        `3,274 bytes there and back: Io's client ${median(mine).toFixed(1)} ms, Deno's built-in ${
          median(theirs).toFixed(1)
        } ms (medians of 5)`,
      );
      own.close(), native.close();
      await Promise.all([closed(own), closed(native)]);
    } finally {
      await s.stop();
    }
  },
});
