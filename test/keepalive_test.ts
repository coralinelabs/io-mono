// Heartbeats: a link through a relay can die without a word (a half-open connection, an edge that dropped it). Both
// ends ping; the relay answers; a link silent for too long is closed, and the box dials the relay again.
import { assert, assertEquals } from "./assert.ts";
import { KEEPALIVE, openSocket, socketPipe } from "../src/core/channel.ts";
import { linkRelay } from "../src/box/relaylink.ts";
import { newBox } from "./world.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.test("keepalive: pings are answered, pongs are not data, and a silent link is closed", async () => {
  const saved = { ...KEEPALIVE };
  Object.assign(KEEPALIVE, { everyMs: 50, deadAfterMs: 200 });
  let serverSock: WebSocket | undefined, answer = true;
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    serverSock = socket;
    socket.onmessage = (ev) => { if (ev.data === "ping" && answer) socket.send("pong"); };
    return response;
  });
  try {
    const ws = await openSocket(`ws://127.0.0.1:${server.addr.port}/`);
    const pipe = socketPipe(ws, { keepalive: true });
    await sleep(300);
    assertEquals(ws.readyState, WebSocket.OPEN, "a link that answers stays open");
    serverSock!.send(new Uint8Array([1, 2, 3]));
    assertEquals([...(await pipe.next())!], [1, 2, 3], "data still flows, pongs are not part of it");
    answer = false; // the far end goes quiet: no pongs, nothing at all
    await sleep(500);
    assert(ws.readyState >= WebSocket.CLOSING, "a silent link is closed, so its owner can dial again");
    assertEquals(await pipe.next(), null);
  } finally {
    Object.assign(KEEPALIVE, saved);
    await server.shutdown();
  }
});

Deno.test("keepalive: a box dials the relay again when its control socket goes silent", async () => {
  const saved = { ...KEEPALIVE };
  Object.assign(KEEPALIVE, { everyMs: 50, deadAfterMs: 250 });
  const box = await newBox();
  let dials = 0, ready = 0;
  // a relay that proves the box and says ready, and then never answers a ping (an edge that dropped the socket)
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    dials++;
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onopen = () => socket.send(JSON.stringify({ challenge: "c" }));
    socket.onmessage = (ev) => {
      if (typeof ev.data === "string" && ev.data.startsWith("{")) (ready++, socket.send(JSON.stringify({ ready: true })));
    };
    return response;
  });
  const link = linkRelay(`http://127.0.0.1:${server.addr.port}`, box.daemon, box.pub, box.id, () => Promise.resolve());
  try {
    await sleep(1800);
    assert(dials >= 2, `it dialed again after the relay went silent (${dials} dials)`);
    assert(ready >= 2, "and proved its key again each time");
  } finally {
    link.stop();
    Object.assign(KEEPALIVE, saved);
    await server.shutdown();
  }
});

/**
 * A peer that completes the WebSocket upgrade and then keeps the connection and answers nothing at all, not even a
 * close: what a half-open link, or a relay that is stuck, looks like from this end.
 */
function silentServer(afterUpgrade: (conn: Deno.Conn) => Promise<void> = () => Promise.resolve()) {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const conns: Deno.Conn[] = [];
  let dials = 0;
  (async () => {
    for await (const conn of listener) {
      conns.push(conn);
      (async () => {
        const buf = new Uint8Array(8192);
        let req = "";
        while (!req.includes("\r\n\r\n")) {
          const r = await conn.read(buf);
          if (r === null) return;
          req += new TextDecoder().decode(buf.subarray(0, r));
        }
        const key = /sec-websocket-key: (.+)\r\n/i.exec(req)![1].trim();
        const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"));
        const accept = btoa(String.fromCharCode(...new Uint8Array(digest)));
        await conn.write(new TextEncoder().encode(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        ));
        dials++;
        await afterUpgrade(conn);
      })().catch(() => {});
    }
  })().catch(() => {});
  return {
    port: (listener.addr as Deno.NetAddr).port,
    dials: () => dials,
    close: () => {
      listener.close();
      for (const c of conns) {
        try {
          c.close();
        } catch { /* gone */ }
      }
    },
  };
}

/** One short text frame from a server. */
const textFrame = (s: string) => new Uint8Array([0x81, s.length, ...new TextEncoder().encode(s)]);

Deno.test({
  name: "keepalive: a link that never answers again, not even a close, still frees whoever waits on it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const saved = { ...KEEPALIVE };
    Object.assign(KEEPALIVE, { everyMs: 50, deadAfterMs: 200 });
    const srv = silentServer();
    try {
      const pipe = socketPipe(await openSocket(`ws://127.0.0.1:${srv.port}/`), { keepalive: true });
      const got = await Promise.race([pipe.next(), sleep(3000).then(() => "still waiting")]);
      assertEquals(got, null, "the reader was told that the link is gone");
    } finally {
      Object.assign(KEEPALIVE, saved);
      srv.close();
    }
  },
});

Deno.test({
  name: "keepalive: a box dials again when its relay keeps the connection and goes silent for good",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const saved = { ...KEEPALIVE };
    Object.assign(KEEPALIVE, { everyMs: 50, deadAfterMs: 250 });
    const box = await newBox();
    // it plays the relay's part: a challenge, then ready, then nothing more, whatever it is sent
    const srv = silentServer(async (conn) => {
      await conn.write(textFrame(JSON.stringify({ challenge: "c" })));
      await sleep(100);
      await conn.write(textFrame(JSON.stringify({ ready: true })));
    });
    const link = linkRelay(`http://127.0.0.1:${srv.port}`, box.daemon, box.pub, box.id, () => Promise.resolve());
    try {
      await sleep(2500);
      assert(srv.dials() >= 2, `it dialed again (${srv.dials()} dials)`);
    } finally {
      link.stop();
      Object.assign(KEEPALIVE, saved);
      srv.close();
    }
  },
});

Deno.test("keepalive: an address that takes the connection and never answers is given up on", async () => {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 }); // accepts, and says nothing
  const conns: Deno.Conn[] = [];
  (async () => {
    for await (const c of listener) conns.push(c);
  })().catch(() => {});
  try {
    const t0 = Date.now();
    let failed = "";
    await openSocket(`ws://127.0.0.1:${(listener.addr as Deno.NetAddr).port}/?t=secret-tag`, 300).catch((e) => failed = e.message);
    assert(failed.includes("no answer") && !failed.includes("secret-tag"), failed);
    assert(Date.now() - t0 < 2000);
  } finally {
    listener.close();
    for (const c of conns) c.close();
  }
});
