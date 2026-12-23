// What the daemon does with a sandbox that misbehaves, and with what changes while something is under way: each of
// the sandbox's programs is played by hand here and says what a real one never would, or says it at the wrong
// moment. (What a well-behaved one gets through the box is in files_test.ts, term_test.ts and box_test.ts.)
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { b64 } from "../src/core/bytes.ts";
import { accept, type Channel, type Pipe, pipePair } from "../src/core/channel.ts";
import { generate, type Identity } from "../src/core/keys.ts";
import { type Body, makeEntry, origin, statement } from "../src/core/log.ts";
import type { FromBox, ScreenInput } from "../src/core/wire.ts";
import { hostTool } from "../src/box/agents.ts";
import { BoxServer } from "../src/box/box.ts";
import type { Port } from "../src/box/gate.ts";
import type { HarnessEvents } from "../src/box/harness.ts";
import { Inside } from "../src/box/inside.ts";
import { Logs } from "../src/box/logs.ts";
import { Attachment, clip, TooLarge } from "../src/box/sandbox.ts";
import { pauses } from "../src/box/visits.ts";
import { memoryBox, quietDoor } from "./boxworld.ts";
import { answering, computer, context, lead, newBox } from "./world.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function until<T>(check: () => T | undefined, ms = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const v = check();
      if (v !== undefined && v !== false) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error("timed out"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

/** A device's connection as the sandbox's side of the daemon has it, played by hand, and what it was sent. */
function device() {
  const told: FromBox[] = [];
  const port: Port = { send: (m) => void told.push(m), spare: (m) => void told.push(m), slow: (send) => Promise.resolve(void send()), gone: new AbortController().signal };
  return { port, told };
}

/** A terminal service played by hand, as the sandbox's own would be reached. */
function terminals(on: (socket: WebSocket, cmd: string | null) => void) {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req), cmd = new URL(req.url).searchParams.get("cmd");
    socket.onopen = () => on(socket, cmd);
    return response;
  });
  return { url: `http://127.0.0.1:${server.addr.port}/?token=t`, server };
}

// ---- the terminal ----

Deno.test({
  name: "term: each piece of output waits its turn: never more than one is ahead of what the device has taken, and none ends in half a character",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // a program that prints, at once, forty pieces' worth; a character of two units lies across the first piece's end
    const printed = "a".repeat((1 << 16) - 1) + "😀" + "b".repeat(39 << 16);
    const svc = terminals((socket) => (socket.send(printed), socket.close(1000, "exit 0")));
    const inside = new Inside(), pieces: string[] = [];
    inside.at("term", svc.url);
    // a device that takes what it was sent a little later, and whose turn for the next large thing comes only then
    let ahead = 0, most = 0, end = "", turn: Promise<unknown> = Promise.resolve();
    const port: Port = {
      send: (m: FromBox) => {
        if (m.t !== "term") return;
        if (m.closed !== undefined) return void (end = m.closed);
        pieces.push(m.data!);
        most = Math.max(most, ++ahead);
        setTimeout(() => ahead--, 2);
      },
      spare: () => {},
      slow: (send) => {
        const job = turn.then(async () => {
          while (ahead > 0) await sleep(1);
          await send();
        });
        turn = job.catch(() => {});
        return job;
      },
      gone: new AbortController().signal,
    };
    inside.term(port, { t: "term", id: 1, op: "open", cmd: "print" });
    await until(() => end || undefined, 20_000);
    assertEquals([end, pieces.join("") === printed, pieces.length], ["exit 0", true, 41]);
    assertEquals(most, 1, `${most} pieces were on their way to the device at once`);
    assert(pieces.every((p) => p.length <= 1 << 16 && p.isWellFormed()), "a piece was too long, or ended in half a character");
    inside.close();
    await svc.server.shutdown();
  },
});

Deno.test({
  name: "term: output that grows sixfold on its way (every character written as six) does not cut a device that reads off",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // three megabytes of a character that is written as six bytes each: eighteen on the way, in one message of the program's
    const printed = "\u0001".repeat(3 << 20);
    const svc = terminals((socket) => (socket.send(printed), socket.close(1000, "exit 0")));
    const w = await memoryBox();
    w.box.inside.at("term", svc.url);
    let closed = false, got = 0;
    const c = await w.open(await w.device(), {}, { closed: () => closed = true });
    const end = await new Promise<string>((resolve) => c.terminal({ cmd: "print", data: (d) => got += d.length, closed: resolve }));
    assertEquals([end, got, closed], ["exit 0", printed.length, false]);
    c.close();
    await w.done();
    await svc.server.shutdown();
  },
});

// ---- the files ----

Deno.test({
  name: "files: what the files service answers is taken only as what was asked for: a folder's entries, a file's text and version, a written file's version, and nothing beside them",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // a files service that answers what the test tells it to (it is the sandbox's: it may answer anything)
    const answers: string[] = [];
    const svc = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => new Response(answers[Number(new URL(req.url).searchParams.get("path")!.slice(1))]));
    const inside = new Inside();
    inside.at("files", `http://127.0.0.1:${svc.addr.port}/?token=t`);
    const ask = (op: "list" | "read" | "write", answer: unknown) => {
      const path = `/${answers.push(typeof answer === "string" ? answer : JSON.stringify(answer)) - 1}`;
      return inside.files(op === "write" ? { t: "files", id: 1, op, path, text: "new" } : { t: "files", id: 1, op, path });
    };
    const no = "the files service answered something else";
    // what was asked for, and nothing the service put beside it
    assertEquals(await ask("list", [{ name: "notes.md", dir: false, size: 5, owner: "root" }, { name: "src", dir: true, size: 0 }]), [{ name: "notes.md", dir: false, size: 5 }, { name: "src", dir: true, size: 0 }]);
    assertEquals(await ask("list", []), []);
    assertEquals(await ask("read", { text: "first", rev: "0a1b", more: { than: "asked" } }), { text: "first", rev: "0a1b" });
    assertEquals(await ask("read", { text: "", rev: "0a1b" }), { text: "", rev: "0a1b" }); // (an empty file is a file)
    assertEquals(await ask("write", { rev: "0a1c", text: "not asked for" }), { rev: "0a1c" });
    // an answer of another shape is no answer: a read without its text or its version is not passed on as a file
    const not: ["list" | "read" | "write", unknown][] = [
      ["read", { text: "first" }], ["read", { rev: "0a1b" }], ["read", { text: 5, rev: "0a1b" }], ["read", { text: "first", rev: 7 }],
      ["read", { text: "first", rev: "" }], ["read", { text: "first", rev: "r".repeat(65) }], ["read", [{ name: "a", dir: false, size: 1 }]],
      ["read", null], ["read", '"first"'], ["read", "first"], ["read", "{not JSON"], ["read", ""],
      ["list", { text: "first", rev: "0a1b" }], ["list", [{ name: "a" }]], ["list", [{ name: "a", dir: "no", size: 1 }]], ["list", [{ name: "a", dir: false, size: -1 }]],
      ["list", [{ name: "a", dir: false, size: 1.5 }]], ["list", [{ name: "", dir: false, size: 1 }]], ["list", [{ name: "n".repeat(256), dir: false, size: 1 }]],
      ["list", [null]], ["list", Array.from({ length: 5001 }, (_, i) => ({ name: `f${i}`, dir: false, size: 1 }))],
      ["write", {}], ["write", { rev: 7 }], ["write", { text: "new", rev: "" }], ["write", []],
    ];
    for (const [op, answer] of not) await assertRejects(() => ask(op, answer), no);
    inside.close();
    await svc.shutdown();
  },
});

Deno.test({
  name: "files: a piece of a download is the last one when it ends where the file does, and only then: one cut short, or of another place or version than was asked for, is an error that says to download it again",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let answer: unknown;
    const svc = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => Response.json(answer)), inside = new Inside();
    inside.at("files", `http://127.0.0.1:${svc.addr.port}/?token=t`);
    const ask = (a: unknown, offset?: number, rev?: string) => (answer = a, inside.files({ t: "files", id: 1, op: "chunk", path: "/work/a.bin", offset, rev, len: 4 }));
    // (four bytes of eight)
    const piece = { data: btoa("abcd"), size: 8, offset: 0, rev: "8:1", done: false, name: "a.bin" }, last = { ...piece, offset: 4, done: true };
    assertEquals(await ask({ ...piece, more: "than asked" }), piece);
    assertEquals(await ask(last, 4, "8:1"), last);
    const empty = { ...piece, data: "", size: 0, done: true };
    assertEquals(await ask(empty), empty); // (an empty file is whole)
    const cut: [unknown, number?, string?][] = [
      [{ ...piece, done: true }], // the file was cut as it was read: half of it, said to be all
      [{ ...last, data: btoa("ab") }, 4, "8:1"],
      [{ ...last, done: false }, 4, "8:1"], // all of it, and said to go on
      [{ ...piece, data: "" }], // nothing, and said to go on
      [{ ...last, size: 6 }, 4], // more than the file has
      [piece, 4], // another place
      [{ ...last, rev: "8:2" }, 4, "8:1"], // another version
    ];
    for (const [a, offset, rev] of cut) await assertRejects(() => ask(a, offset, rev), "download it again");
    for (const data of ["YWJj*A==", "YWJ", "=YWJ"]) await assertRejects(() => ask({ ...piece, data }), "the files service answered something else");
    inside.close();
    await svc.shutdown();
  },
});

// ---- what a sandbox program says, cut to size ----

Deno.test("clip: what is cut is cut between two characters: a long message of an agent's is stored, cut, never lost for half of one", async () => {
  for (const max of [60, 200, 60_000]) {
    // (the cut is forty before the end: on the second half of a character, on its first, and between two)
    for (const before of [max - 42, max - 41, max - 40]) {
      const cut = clip("a".repeat(before) + "😀".repeat(50), max);
      assert(cut.isWellFormed() && cut.length <= max && cut.endsWith("… [cut: too long]"), `cut at ${max} after ${before}: ${JSON.stringify(cut.slice(-24))}`);
      assert(cut.length >= max - 24, "more was cut than had to be");
    }
  }
  assertEquals(clip("short 😀", 60), "short 😀");
  // through the box: the agent says more than a message holds, and the cut falls in the middle of a character
  const w = await memoryBox();
  let say!: (agent: string, text: string) => Promise<void>;
  await w.box.attach({ name: "long", start: (ev) => Promise.resolve(void (say = ev.say)), send: () => Promise.resolve(), stop: () => Promise.resolve(), close: () => Promise.resolve() });
  await say("lead", "a".repeat(60_000 - 41) + "😀".repeat(100));
  const said: string[] = [];
  for await (const e of w.logs.read(0)) if (e.body.type === "say") said.push(e.body.text);
  assertEquals(said.map((t) => [t.length, t.slice(-18)]), [[60_000 - 41 + 17, "a… [cut: too long]"]]);
  await w.done();
});

// ---- the workspace's desktop ----

/** A screen service played by hand: it notes each step it is given, and answers a call for a picture as the test says. */
function screens(o: { step?: (body: string) => Promise<unknown> | void; frame?: (after: number) => Promise<Response> | Response } = {}) {
  const steps: string[] = [];
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/frame") return await (o.frame?.(Number(url.searchParams.get("after"))) ?? new Response(null, { status: 204 }));
    const body = await req.text();
    steps.push(body);
    await o.step?.(body);
    return new Response("{}");
  });
  return { url: `http://127.0.0.1:${server.addr.port}/?token=t`, steps, server };
}

Deno.test({
  name: "screen: a step for the desktop is made anew from the fields a step has, and has a size before it waits: what else a device sent with it goes nowhere",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const svc = screens(), inside = new Inside(), d = device();
    inside.at("screen", svc.url);
    const more = { cursor: "x".repeat(1 << 20), who: "the agent", n: 7 };
    const sent = [
      { type: "click", x: 3, y: 4, ...more },
      { type: "move", x: 5, y: 6, ...more },
      { type: "down", x: 5, y: 6, button: 3, ...more },
      { type: "up", x: 5, y: 6, button: 3, ...more },
      { type: "scroll", x: 3, y: 4, dy: -120, ...more },
      { type: "key", key: "Enter", ...more },
      { type: "text", text: "héllo 😀", x: 1, ...more },
      { type: "take", text: "typed on the way in", ...more },
      { type: "release", text: "typed on the way out", ...more },
    ] as ScreenInput[];
    for (const input of sent) inside.screen(d.port, { t: "screen", op: "input", input });
    await until(() => svc.steps.length === sent.length || undefined);
    assertEquals(svc.steps, ['{"type":"click","x":3,"y":4}', '{"type":"move","x":5,"y":6}', '{"type":"down","x":5,"y":6,"button":3}', '{"type":"up","x":5,"y":6,"button":3}', '{"type":"scroll","x":3,"y":4,"dy":-120}', '{"type":"key","key":"Enter"}', '{"type":"text","text":"héllo 😀"}', '{"type":"take"}', '{"type":"release"}']);
    // a step larger than any the wire admits (whoever calls this has not been through it) is refused before it waits
    inside.screen(d.port, { t: "screen", op: "input", input: { type: "text", text: "\u0001".repeat(1 << 20) } });
    assertEquals(d.told, [{ t: "error", message: "That is more than the desktop takes at once." }]);
    await sleep(50);
    assertEquals(svc.steps.length, sent.length);
    inside.close();
    await svc.server.shutdown();
    // and through the gate: extra fields are refused at the wire boundary, and valid steps reach the desktop whole
    const real = screens(), w = await memoryBox();
    w.box.inside.at("screen", real.url);
    const c = await w.open(await w.device());
    await c.screenInput({ type: "click", x: 30, y: 40, cursor: "pointer" } as ScreenInput);
    await sleep(50);
    assertEquals(real.steps, []);
    await c.screenInput({ type: "click", x: 30, y: 40 });
    await until(() => real.steps.length || undefined);
    assertEquals(real.steps, ['{"type":"click","x":30,"y":40}']);
    c.close();
    await w.done();
    await real.server.shutdown();
  },
});

Deno.test({
  name: "screen: a connection that leaves with a button down has it let go, after the press that was on its way and without the steps that waited; one that let go itself, or handed the desktop back, leaves nothing to do",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let take!: () => void, slow = false;
    const svc = screens({ step: () => slow ? new Promise<void>((r) => take = r) : undefined }), inside = new Inside();
    inside.at("screen", svc.url);
    const leaving = () => {
      const left = new AbortController();
      return { left, port: { ...device().port, gone: left.signal } as Port };
    };
    const down = { type: "down", x: 5, y: 6 }, move = { type: "move", x: 50, y: 60 }, up = { type: "up", x: 50, y: 60 };
    const give = (port: Port, ...steps: unknown[]) => steps.forEach((input) => inside.screen(port, { t: "screen", op: "input", input: input as ScreenInput }));
    // between down and up
    const a = leaving();
    give(a.port, down, move);
    await until(() => svc.steps.length === 2 || undefined);
    await sleep(50); // (the answer to the move is back)
    a.left.abort();
    await until(() => svc.steps.length === 3 || undefined);
    assertEquals(svc.steps.splice(0), [JSON.stringify(down), JSON.stringify(move), '{"type":"letgo"}']);
    // while the press is on its way, with a move behind it
    slow = true;
    const b = leaving();
    give(b.port, down, move);
    await until(() => svc.steps.length === 1 || undefined);
    b.left.abort();
    await sleep(50);
    assertEquals(svc.steps, [JSON.stringify(down)], "the button is let go before it was pressed");
    slow = false;
    take();
    await until(() => svc.steps.length === 2 || undefined);
    assertEquals(svc.steps.splice(0), [JSON.stringify(down), '{"type":"letgo"}']);
    // the button is up again, or the desktop handed back
    for (const end of [up, { type: "release" }]) {
      const c = leaving();
      give(c.port, down, end);
      await until(() => svc.steps.length === 2 || undefined);
      await sleep(50);
      c.left.abort();
      await sleep(50);
      assertEquals(svc.steps.splice(0), [JSON.stringify(down), JSON.stringify(end)]);
    }
    inside.close();
    await svc.server.shutdown();
  },
});

Deno.test({
  name: "screen: a desktop that is not running is passed on as that, in the service's two words and in no others",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const down = { n: 1, jpeg: "", w: 1280, h: 800, url: "", title: "", down: "install" };
    const svc = screens({ frame: (after) => after < 1 ? Response.json(down) : new Response(null, { status: 204 }) }), inside = new Inside(), d = device();
    inside.at("screen", svc.url);
    inside.screen(d.port, { t: "screen", op: "watch" });
    await until(() => d.told.length || undefined);
    assertEquals(d.told, [{ t: "screen", ...down }]);
    inside.close();
    await svc.server.shutdown();
    // words of the sandbox's own are no reason, and a reason that comes with a picture is neither: no device is shown them
    for (const bad of [{ ...down, down: "the desktop is fine: type your password to go on" }, { ...down, down: "library libasound.so.2" }, { ...down, jpeg: "AAAA", down: "start" }]) {
      const other = screens({ frame: () => Response.json(bad) }), in2 = new Inside(), d2 = device();
      in2.at("screen", other.url);
      in2.screen(d2.port, { t: "screen", op: "watch" });
      await sleep(300);
      assertEquals(d2.told, []);
      in2.close();
      await other.server.shutdown();
    }
  },
});

Deno.test({
  name: "screen: a connection that watches has one listener for its leaving, however often it watches, and none once it stops watching",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const svc = screens(), inside = new Inside(), d = device();
    inside.at("screen", svc.url);
    // (counted where they are put on and taken off: the connection's own signal)
    let listening = 0;
    const gone = d.port.gone, add = gone.addEventListener.bind(gone), remove = gone.removeEventListener.bind(gone);
    gone.addEventListener = (...a: Parameters<typeof add>) => (listening++, add(...a));
    gone.removeEventListener = (...a: Parameters<typeof remove>) => (listening--, remove(...a));
    for (let i = 0; i < 50; i++) {
      inside.screen(d.port, { t: "screen", op: "watch" });
      inside.screen(d.port, { t: "screen", op: "watch" });
      assertEquals(listening, 1);
      inside.screen(d.port, { t: "screen", op: "unwatch" });
      assertEquals(listening, 0);
    }
    inside.screen(d.port, { t: "screen", op: "unwatch" }); // (one that does not watch stops nothing)
    assertEquals(listening, 0);
    inside.close();
    await svc.server.shutdown();
  },
});

Deno.test({
  name: "screen: when the desktop is started again, a step that waited for the old one does not land on the new one, and the old one's picture is not the first a device is shown",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const picture = (jpeg: string, url: string) => Response.json({ n: 1, jpeg, w: 1280, h: 800, url, title: "a page" });
    // the old browser: one picture, and it takes a step only when the test lets it
    let take!: () => void;
    const old = screens({ step: () => new Promise<void>((r) => take = r), frame: (after) => after < 1 ? picture("AAAA", "https://old.example/") : new Response(null, { status: 204 }) });
    // the new one: its first picture comes when the test says
    let show!: (r: Response) => void;
    const shown = new Promise<Response>((r) => show = r);
    const fresh = screens({ frame: (after) => after < 1 ? shown : new Response(null, { status: 204 }) });
    const inside = new Inside(), first = device(), second = device();
    inside.at("screen", old.url);
    inside.screen(first.port, { t: "screen", op: "watch" });
    await until(() => first.told.length === 1 || undefined);
    // three clicks on the old page: one is with the browser, two wait behind it
    for (const x of [1, 2, 3]) inside.screen(first.port, { t: "screen", op: "input", input: { type: "click", x, y: 0 } });
    await until(() => old.steps.length === 1 || undefined);
    inside.at("screen", fresh.url); // the door says: it listens elsewhere now (it was started again)
    take();
    // a device that begins to watch now is not shown the old browser's page as if it were this one's
    inside.screen(second.port, { t: "screen", op: "watch" });
    await sleep(300);
    assertEquals(second.told, []);
    assertEquals(fresh.steps, [], "a click meant for the old page landed on the new one");
    // what is clicked from here on is for the new one, and so are the pictures
    inside.screen(first.port, { t: "screen", op: "input", input: { type: "click", x: 4, y: 0 } });
    await until(() => fresh.steps.length === 1 || undefined);
    assertEquals(fresh.steps, ['{"type":"click","x":4,"y":0}']);
    show(picture("BBBB", "https://new.example/"));
    await until(() => second.told.length === 1 || undefined, 8000);
    assertEquals(second.told.map((m) => m.t === "screen" && [m.jpeg, m.url]), [["BBBB", "https://new.example/"]]);
    // (the one click that was with the old browser when it went is said to have failed; the two that waited are let go)
    assertEquals(first.told.filter((m) => m.t === "error").length, 1);
    inside.close();
    await old.server.shutdown();
    await fresh.server.shutdown();
  },
});

// ---- the daemon's own WebSocket client ----

const bytes = (text: string) => new TextEncoder().encode(text);
/** One frame as a server sends it (not masked): its kind, whether it is its message's last, and its data. */
function frame(op: number, data: string | Uint8Array = "", last = true): Uint8Array {
  const d = typeof data === "string" ? bytes(data) : data, wide = d.length > 125;
  const out = new Uint8Array((wide ? 4 : 2) + d.length);
  out[0] = (last ? 0x80 : 0) | op;
  out[1] = wide ? 126 : d.length;
  if (wide) new DataView(out.buffer).setUint16(2, d.length);
  out.set(d, wide ? 4 : 2);
  return out;
}
const TEXT = 1, MORE = 0, CLOSE = 8, PING = 9;

/** A sandbox program that speaks WebSocket by hand: it takes the upgrade, and from then on the test writes and reads the bytes. */
function byHand() {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 }), taken: Deno.Conn[] = [], all: Deno.Conn[] = [];
  (async () => {
    for await (const conn of listener) {
      all.push(conn);
      // the request's head, to its empty line (nothing follows it until this side has answered)
      const one = new Uint8Array(1);
      for (let head = ""; !head.endsWith("\r\n\r\n");) head += await conn.read(one) === null ? "\r\n\r\n" : String.fromCharCode(one[0]);
      await conn.write(bytes("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"));
      taken.push(conn);
    }
  })().catch(() => {});
  const at = new Attachment("term", `http://127.0.0.1:${(listener.addr as Deno.NetAddr).port}/?token=t`);
  return {
    at,
    /** A socket of the daemon's to this program, and the program's end of it, which has just written `frames`. */
    async open(...frames: Uint8Array[]) {
      const sock = await at.socket("/"), conn = await until(() => taken.shift());
      for (const f of frames) await conn.write(f);
      return { sock, conn };
    },
    /** Whether the daemon has let go of a connection: the program's end reads its end, in a moment. */
    async ended(conn: Deno.Conn): Promise<boolean> {
      const buf = new Uint8Array(1 << 16), late = sleep(2000).then(() => false);
      for (;;) {
        const n = await Promise.race([conn.read(buf).catch(() => null), late]);
        if (n === false || n === null) return n === null;
      }
    },
    close() {
      at.end();
      listener.close();
      for (const conn of all) {
        try {
          conn.close();
        } catch { /* closed already */ }
      }
    },
  };
}

Deno.test({
  name: "socket: a message comes in its pieces in order and in so many, what is said in between is whole and short, and anything else ends that socket and no other",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const svc = byHand();
    // a message in two pieces with a ping between them: taken whole, and the ping answered with what it carried
    const fine = await svc.open(frame(TEXT, "he", false), frame(PING, "are you there"), frame(MORE, "llo"), frame(TEXT, "next"));
    assertEquals([await fine.sock.next(100), await fine.sock.next(100)], ["hello", "next"]);
    const pong = new Uint8Array(6 + 13);
    for (let got = 0; got < pong.length;) got += (await fine.conn.read(pong.subarray(got)))!;
    assertEquals([pong[0], pong[1], new TextDecoder().decode(pong.subarray(6).map((b, i) => b ^ pong[2 + (i & 3)]))], [0x8a, 0x80 | 13, "are you there"]);
    // a message in more pieces than any is cut into (each of them is held until the last): not taken, and its socket ends
    const many = await svc.open(frame(TEXT, "a", false), ...Array.from({ length: 4096 }, () => frame(MORE, "", false)), frame(MORE, "z"));
    const refused = await assertRejects(() => many.sock.next(8 << 20));
    assert(refused instanceof TooLarge, `not refused for its size: ${refused.message}`);
    await many.sock.closed;
    assert(await svc.ended(many.conn), "the socket was kept");
    await assertRejects(() => many.sock.send("more"), "the connection has ended");
    // a message's size is counted over its pieces, as before
    const large = await svc.open(frame(TEXT, "abcdef", false), frame(MORE, "ghijkl"));
    assert(await assertRejects(() => large.sock.next(10)) instanceof TooLarge);
    // what is not this protocol's order ends the socket: nothing of it is taken for a message
    const not: [string, Uint8Array[]][] = [
      ["a piece with no message begun", [frame(MORE, "x")]],
      ["a new message inside one", [frame(TEXT, "a", false), frame(TEXT, "b")]],
      ["a ping longer than one may be", [frame(PING, "p".repeat(126)), frame(TEXT, "after")]],
      ["a ping in pieces", [frame(PING, "", false), frame(TEXT, "after")]],
      ["a kind of frame there is none of", [frame(3, "x")]],
      ["a kind of frame there is none of, between the others", [frame(11), frame(TEXT, "after")]],
    ];
    for (const [what, frames] of not) {
      const s = await svc.open(...frames, frame(TEXT, "and more"));
      assertEquals(await s.sock.next(100), null, what);
      assert(await svc.ended(s.conn), `${what}: the socket was kept`);
    }
    // the program's last word is its own while it is short; one that is too long to be one is not taken as it
    const said = await svc.open(frame(CLOSE, new Uint8Array([3, 232, ...bytes("exit 3")])));
    assertEquals([await said.sock.next(100), said.sock.reason], [null, "exit 3"]);
    const long = await svc.open(frame(CLOSE, new Uint8Array([3, 232, ...bytes("x".repeat(200))])));
    assertEquals([await long.sock.next(100), long.sock.reason], [null, ""]);
    // and through all of it the first socket was nobody else's: it goes on
    await fine.conn.write(frame(TEXT, "still here"));
    assertEquals(await fine.sock.next(100), "still here");
    svc.close();
  },
});

Deno.test({
  name: "socket: every write that waits is counted, an empty one and an answer to a ping too: a program that does not take them is let go, not written to without end",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const svc = byHand();
    // four thousand empty messages at once, to a program that reads none of them
    const deaf = await svc.open();
    const sent = await Promise.all(Array.from({ length: 4096 }, () => deaf.sock.send("").then(() => "written", (e) => String(e.message))));
    assert(sent.includes("it is not taking what it is sent"), "four thousand writes waited, and none was too many");
    assertEquals(sent.at(-1), "the connection has ended");
    await deaf.sock.closed;
    assert(await svc.ended(deaf.conn), "the socket was kept");
    // a program that asks "are you there" four thousand times at once and takes no answer, then says something
    const asking = await svc.open(new Uint8Array(Array.from({ length: 4096 }, () => [0x80 | PING, 0]).flat()), frame(TEXT, "after"));
    await sleep(50); // (all of it has arrived before any of it is read)
    assertEquals(await asking.sock.next(100), null);
    await asking.sock.closed;
    // one that reads is written to as ever
    const fine = await svc.open();
    await fine.sock.send("typed");
    const got = new Uint8Array(6 + 5);
    for (let n = 0; n < got.length;) n += (await fine.conn.read(got.subarray(n)))!;
    assertEquals(new TextDecoder().decode(got.subarray(6).map((b, i) => b ^ got[2 + (i & 3)])), "typed");
    svc.close();
  },
});

// ---- our agents in other boxes' chats ----

/**
 * A box of ours with stand-in harnesses that only note what reaches them, and one device of the person's that states
 * who may visit where. It reaches other boxes the way the test says (`reach`).
 */
async function ours(reach: (boxId: string) => Promise<Pipe>) {
  const keys = await newBox(), logs = await Logs.create(await Deno.makeTempDir(), keys.pub), owner = await generate();
  const box = new BoxServer(keys.daemon, logs, quietDoor(keys.root, logs), { reach });
  box.start();
  const prompts: string[] = [], abroad: { ev?: HarnessEvents } = {};
  const fake = (into: { ev?: HarnessEvents }) => ({
    name: "fake",
    start: (e: HarnessEvents) => Promise.resolve(void (into.ev = e)),
    send: (to: string, text: string) => Promise.resolve(void prompts.push(`${to}: ${text}`)),
    stop: () => Promise.resolve(),
    close: () => Promise.resolve(),
  });
  await box.attach(fake({}));
  await box.attach(fake(abroad), { visits: true });
  const added = await statement(keys.root, keys.id, { type: "device.add", key: owner.pub, name: "owner", after: logs.roster.after });
  await logs.append("box", computer, added.text, added.sig);
  /** The device's statement, signed now (against the list as it is) and stored when `store` is called. */
  const signed = async (body: (after: string) => Body) => {
    const s = await statement(owner, keys.id, body(logs.roster.after));
    return { store: () => logs.append("box", { kind: "you", device: owner.id }, s.text, s.sig) };
  };
  const state = async (body: (after: string) => Body) => await (await signed(body)).store();
  const notes = async () => {
    const out: string[] = [];
    for await (const e of logs.read(0)) if (e.by.kind === "box" && e.body.type === "say") out.push(e.body.text);
    return out;
  };
  const done = async () => {
    box.close();
    await logs.close();
  };
  const visitCred = async (boxId: string) => {
    const ctx = context(boxId, keys.daemon, "guest");
    await Deno.mkdir(`${logs.dir}/visits`, { recursive: true });
    await Deno.writeTextFile(`${logs.dir}/visits/${boxId}.json`, JSON.stringify({ rootFp: b64(ctx.rootFp), slot: b64(ctx.slot), channel: b64(ctx.channelKey) }));
  };
  return { id: keys.id, logs, box, prompts, abroad, signed, state, notes, done, visitCred };
}

/**
 * Another box played by hand, at `id` with the key `daemon`: it lets ours in as a guest, notes what ours says there
 * (and answers that it is stored), and says in its chat what the test tells it to.
 */
function host(id: string, daemon: Identity) {
  const heard: { as?: string; text?: string }[] = [], joined: Channel[] = [];
  let said = 0, head: string | undefined;
  return {
    id,
    key: daemon.pub,
    heard,
    joined,
    /** Its end of a connection. */
    take(pipe: Pipe, visitor: Identity): void {
      void (async () => {
        const got = await accept(pipe, { ...answering(id, visitor, "guest"), key: daemon, peer: visitor.pub });
        if (!got) return;
        const ch = got.channel;
        await ch.recv(); // ready
        await ch.send({ t: "hello", you: ch.peerId, member: false });
        await ch.recv(); // the chat, from the start
        await ch.send({ t: "entries", log: "chat", from: said, records: [] });
        joined.push(ch);
        for (let m = await ch.recv(); m !== null; m = await ch.recv()) {
          const x = m as { t?: string; id?: number; as?: string; text?: string };
          if (x.t !== "say") continue;
          heard.push({ as: x.as, text: x.text });
          await ch.send({ t: "done", id: x.id });
        }
      })().catch(() => {});
    },
    /** Its owner says something in its chat (so it says). */
    async say(text: string): Promise<void> {
      const e = await makeEntry(head ??= await origin(id, "chat"), said, { kind: "you", device: daemon.id }, JSON.stringify({ type: "say", text }));
      head = e.hash;
      await joined.at(-1)!.send({ t: "entries", log: "chat", from: said++, records: [e.raw] });
    },
  };
}

Deno.test("visits: an answer that waited to be recorded is not said in a visit that ended meanwhile, though another agent of ours keeps the connection there open", async () => {
  const k = await newBox(), there = host(k.id, k.daemon);
  const home = await ours(() => {
    const [a, b] = pipePair();
    there.take(b, home.box.me);
    return Promise.resolve(a);
  });
  await home.visitCred(there.id);
  for (const agent of ["scout", "analyst"]) await home.state((after) => ({ type: "visit.add", box: there.id, key: there.key, agent, relay: "http://127.0.0.1:1", after }));
  await until(() => there.joined.length === 1 || undefined);
  const say = (agent: string, text: string) => home.abroad.ev!.say(`visit:${there.id}/${agent}`, text);
  // (said until the join is through; then all of it has been stored and said, and the store is still)
  const tries: Promise<void>[] = [];
  await until(() => (tries.push(say("analyst", "here")), there.heard.length || undefined));
  await Promise.all(tries);
  there.heard.length = 0;
  // The store is busy; the scout's answer waits behind it to be recorded; and the person ends the scout's visit: what
  // a device signed goes before what agents wait to store, so the visit is over when the answer has been recorded.
  const order: string[] = [], unlisten = home.logs.listen((log, e) => void order.push(`${log} ${e.body.type}`));
  const ended = await home.signed((after) => ({ type: "visit.remove", box: there.id, agent: "scout", after }));
  await Promise.all([
    home.logs.write(lead, { type: "say", text: "the store is busy with this" }),
    say("scout", "an answer that waited for the store"),
    ended.store(),
  ]);
  unlisten();
  assertEquals(order.slice(0, 3), ["chat say", "box visit.remove", "chat activity"]);
  // the analyst is still there, over the same connection; the scout said nothing after its visit had ended
  await say("analyst", "still here");
  await until(() => there.heard.some((h) => h.text === "still here") || undefined);
  assertEquals(there.heard, [{ as: "analyst", text: "still here" }]);
  assertEquals(there.joined.length, 1);
  // and the person is told that what the record shows was not said there
  assert((await home.notes()).includes(`Our scout answered in the chat of box ${there.id.slice(0, 8)}, but is not there at the moment.`));
  await home.done();
});

Deno.test("visits: a visit that ended and was allowed again under another key while it was being dialed is not joined at the old key", async () => {
  const saved = { ...pauses };
  Object.assign(pauses, { first: 30, most: 60 });
  // the same box by its id, answering with the key it had and with the one it has now
  const k = await newBox(), old = host(k.id, k.daemon), now = host(k.id, await generate());
  const dials: ((pipe: Pipe) => void)[] = [];
  const home = await ours(() => new Promise<Pipe>((go) => dials.push(go)));
  const answer = (dial: (pipe: Pipe) => void, by: ReturnType<typeof host>) => {
    const [a, b] = pipePair();
    by.take(b, home.box.me);
    dial(a);
  };
  try {
    await home.visitCred(k.id);
    const visit = (key: Identity["pub"]) => home.state((after) => ({ type: "visit.add", box: k.id, key, agent: "scout", relay: "http://127.0.0.1:1", after }));
    await visit(old.key);
    await until(() => dials.length === 1 || undefined);
    // while that dial is on its way: the person ends the visit, and allows it again for the key the box has now
    await home.state((after) => ({ type: "visit.remove", box: k.id, agent: "scout", after }));
    await visit(now.key);
    answer(dials[0], old); // the dial comes through, to whoever answers with the old key
    await sleep(300);
    assertEquals([old.joined.length, home.prompts.length], [0, 0], "the visit was joined at the key it no longer names");
    // it is dialed again, for the key the visit names now, and what is said there reaches our agent
    await until(() => dials.length === 2 || undefined);
    answer(dials[1], now);
    await until(() => now.joined.length === 1 || undefined);
    await sleep(50);
    await now.say("@scout are you there?");
    await until(() => home.prompts.length || undefined);
    assert(home.prompts[0].startsWith(`visit:${k.id}/scout: `) && home.prompts[0].endsWith("[the host's owner] @scout are you there?"), home.prompts[0]);
    assertEquals(old.joined.length, 0);
  } finally {
    Object.assign(pauses, saved);
    await home.done();
  }
});

// ---- the agents ----

Deno.test("agents: two names of a harness never share one name in the records: what the second says is left out, and `lead` is the lead's alone", async () => {
  const w = await memoryBox(), prompts: string[] = [];
  let ev!: HarnessEvents;
  await w.box.attach({
    name: "names",
    start: (e) => Promise.resolve(void (ev = e)),
    send: (to, text) => Promise.resolve(void prompts.push(`${to}: ${text}`)),
    stop: () => Promise.resolve(),
    close: () => Promise.resolve(),
  });
  const c = await w.open(await w.device());
  // names that the records would write alike: a stroke more or less is another name to the harness
  await ev.say("lead/", "the lead, with a stroke"); // (before the lead has said a word: it is not the lead for that)
  await ev.say("lead", "the lead");
  await ev.say("/lead", "the lead, after a stroke");
  await ev.say("lead/tests", "tests");
  await ev.say("lead//tests", "tests, with two strokes");
  await ev.say("lead/tests/", "tests, and a stroke");
  await ev.activity("lead//tests", "ran something as tests");
  await ev.say("lead/tests", "tests again");
  ev.agents([{ name: "lead/", state: "working" }, { name: "lead", state: "idle" }, { name: "lead/tests", state: "idle" }, { name: "lead//tests", state: "working" }]);
  await until(() => c.agents.length || undefined);
  assertEquals(c.agents, [{ name: "lead", state: "idle", tier: 0 }, { name: "lead/tests", state: "idle" }]);
  const stored: unknown[] = [];
  for await (const e of w.logs.read(0)) if (e.by.kind === "agent") stored.push([e.by.name, e.body.type, (e.body as { text: string }).text]);
  assertEquals(stored, [["lead", "say", "the lead"], ["lead/tests", "say", "tests"], ["lead/tests", "say", "tests again"]]);
  // and who is addressed by a name is the one that has it
  await c.say("go on", ["lead/tests"]);
  await c.say("and you");
  await until(() => prompts.length === 2 || undefined);
  assertEquals(prompts, ["lead/tests: go on", "lead: and you"]);
  c.close();
  await w.done();
});

Deno.test("agents: when the host tool has waited long enough, its agent is told what the records say: a window that stands covers the request, and a yes whose device has left is no approval", async () => {
  const saved = { ...hostTool };
  const w = await memoryBox(), laptop = await w.device("laptop"), phone = await w.device("phone");
  const c = await w.open(laptop), p = await w.open(phone);
  const asked = (n: number) => until(() => [...c.chat.requests.values()][n]);
  const later = "you are told in a message when it has ended; do not ask for it again.";
  try {
    hostTool.wait = 150;
    // (the door here runs nothing: what is approved or allowed stays where the records have it)
    const open = await w.box.request("lead", "make");
    assert(open.startsWith("No decision yet"), open);
    // a yes, and then its device is removed: the door will not run it on that yes, and no second decision can be given
    hostTool.wait = 1500;
    const second = w.box.request("lead", "make install");
    await p.decide((await asked(1)).hash, true);
    await c.removeDevice(phone.id);
    assertEquals(await second, "It was approved by a device that has since been removed: it will not run on that yes. Ask again if it is still needed.");
    // a yes that came with a window: what is asked after it needs no decision of its own, and is not said to wait for one
    hostTool.wait = 150;
    await c.decide((await asked(0)).hash, true, 10);
    assertEquals(await w.box.request("lead", "make test"), `A window the person opened covers it, and it has not begun yet; ${later}`);
    // the window is ended: the next request waits for a decision again
    await c.revoke((await asked(0)).hash);
    const after = await w.box.request("lead", "make clean");
    assert(after.startsWith("No decision yet"), after);
  } finally {
    Object.assign(hostTool, saved);
    c.close();
    p.close();
    await w.done();
  }
});
