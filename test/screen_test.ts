// deno-lint-ignore-file no-explicit-any -- the service's answers are JSON of several shapes, read as they come
// The desktop's service (src/inside/screen.ts, SPEC §12): who a call is, by which socket it came in at; the person's
// hold on the desktop, also over what the agent was in the middle of; each step as the RFB events it is; a desktop that
// cannot start, said; and a desktop that is not wanted, ended. The desktop here is made of stand-ins: an RFB server in
// Python in the X server's place (it says what it is given), and programs that note how they were started; the real
// one, in a real machine, is test/vm_test.ts's.
import { request } from "node:http";
import { assert, assertEquals } from "./assert.ts";
import { memoryBox } from "./boxworld.ts";
import { within } from "../src/box/wait.ts";
import type { ScreenFrame } from "../src/core/wire.ts";
import { serve } from "../src/inside/screen.ts";

const runs = async (cmd: string, ...args: string[]) => await new Deno.Command(cmd, { args, stdout: "null", stderr: "null" }).output().then((o) => o.success, () => false);
const noPython = !await runs("python3", "-c", "1");
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The X server's stand-in: an RFB 3.8 server on the socket it is told, which says its display's number as Xtigervnc
// does (-displayfd 1), answers a whole screen when asked for one and what changed only after it was given something
// (as a screen changes), and notes every key and pointer event, a line each (in its home, as everything here does:
// a program of the desktop is given nothing of the service's environment but its home, its path and its language).
const XVNC = `#!/usr/bin/env python3
import os, socket, struct, sys, threading
a = sys.argv[1:]
path = a[a.index("-rfbunixpath") + 1]
log = open(os.path.join(os.environ["HOME"], "did"), "a", buffering=1)
log.write("Xtigervnc " + " ".join(a) + "\\n")
W, H = 1280, 800
s = socket.socket(socket.AF_UNIX)
s.bind(path)
s.listen(4)
print("7", flush=True)
def serve(c):
    buf = b""
    def need(n):
        nonlocal buf
        while len(buf) < n:
            d = c.recv(1 << 16)
            if not d: raise EOFError
            buf += d
        out, buf = buf[:n], buf[n:]
        return out
    c.sendall(b"RFB 003.008\\n"); need(12)
    c.sendall(bytes([1, 1])); need(1)
    c.sendall(struct.pack(">I", 0)); need(1)
    c.sendall(struct.pack(">HH", W, H) + bytes(16) + struct.pack(">I", 2) + b"Io")
    asked, changed = False, False
    def update(full):
        if full: c.sendall(struct.pack(">BxH", 0, 1) + struct.pack(">HHHHi", 0, 0, W, H, 0) + bytes([40, 30, 20, 0]) * (W * H))
        else: c.sendall(struct.pack(">BxH", 0, 1) + struct.pack(">HHHHi", 0, 0, 2, 2, 0) + bytes([200, 100, 50, 0]) * 4)
    while True:
        t = need(1)[0]
        if t == 0: need(19)
        elif t == 2: need(4 * struct.unpack(">xH", need(3))[0])
        elif t == 3:
            inc = need(9)[0]
            if not inc: update(True)
            elif changed: changed = False; update(False)
            else: asked = True
        elif t in (4, 5):
            m = need(7 if t == 4 else 5)
            if t == 4: log.write("key %s 0x%x\\n" % ("down" if m[0] else "up", struct.unpack(">xxxI", m)[0]))
            else: log.write("pointer %d %d,%d\\n" % ((m[0],) + struct.unpack(">xHH", m)))
            changed = True
            if asked: asked, changed = False, False; update(False)
        elif t == 6: need(struct.unpack(">xxxI", need(7))[0])
while True:
    c, _ = s.accept()
    threading.Thread(target=serve, args=(c,), daemon=True).start()
`;
// what every other program of the desktop is here: it notes how it was started, and stays (dbus-daemon makes its socket)
const STANDIN = `#!/bin/sh
echo "$(basename "$0") $*" >> "$HOME/did"
for a in "$@"; do case $a in --address=unix:path=*) : > "\${a#--address=unix:path=}" ;; esac; done
exec sleep 600
`;
// cjpeg: the same small picture whatever it is given
const CJPEG = `#!/bin/sh
cat > /dev/null
printf '\\377\\330\\377\\340\\000\\020JFIF\\000'
`;
// what the accessibility tree is read as: one window and two things to act on (slowly, while a file \`slow\` is there)
const LOOK = `import json, os, time
if os.path.exists(os.path.join(os.environ["HOME"], "..", "slow")): time.sleep(1.2)
print(json.dumps({"windows": [{"app": "Firefox", "title": "A page", "active": True}], "items": [{"role": "link", "name": "Next", "x": 100, "y": 200}, {"role": "entry", "name": "Search", "x": 300, "y": 40}], "text": "What the page says"}))`;

/** The service, as the door starts it (but for --sweep, which would end every program of the user it runs as). */
async function desktop(more: string[] = [], o: { x?: boolean } = {}) {
  const dir = await Deno.makeTempDir({ prefix: "io-desk-" }), bin = `${dir}/bin`, home = `${dir}/home`;
  await Deno.mkdir(bin), await Deno.mkdir(home), await Deno.mkdir(`${dir}/d`, { mode: 0o700 }), await Deno.mkdir(`${dir}/a`);
  const put = (name: string, text: string) => Deno.writeTextFile(`${bin}/${name}`, text, { mode: 0o755 });
  if (o.x !== false) await put("Xtigervnc", XVNC);
  for (const name of ["openbox", "tint2", "dbus-daemon", "firefox-esr", "lxterminal", "pcmanfm"]) await put(name, STANDIN);
  await put("xwallpaper", STANDIN.replace("exec sleep 600", "exit 0")); // (it sets the wallpaper, and ends)
  await put("cjpeg", CJPEG);
  await Deno.writeTextFile(`${dir}/look.py`, LOOK);
  const person = `${dir}/d/desktop.sock`, agent = `${dir}/a/desktop.sock`, token = crypto.randomUUID().replaceAll("-", "");
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run", "--quiet", `--allow-net=unix:${person},unix:${agent},unix:${dir}/d/rfb.sock`, "--allow-read", "--allow-write", "--allow-run", "--allow-env",
      new URL("../src/inside/screen.ts", import.meta.url).pathname, "--person", person, "--agent", agent, "--look", `${dir}/look.py`, ...more,
    ],
    clearEnv: true,
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, USER: "desk", IO_PERSON_TOKEN: token, DENO_DIR: Deno.env.get("DENO_DIR") ?? `${home}/.deno` },
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  let errors = "";
  void (async () => {
    for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) errors += chunk;
  })().catch(() => {});
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let said = "";
  while (!said.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the service stopped before it listened: ${errors}`);
    said += value;
  }
  void (async () => {
    while (!(await reader.read()).done) { /* read on */ }
  })().catch(() => {});
  /** One call, at the person's socket (with their token, unless said) or the agent's. */
  const call = (who: "person" | "agent" | "anyone", path: string, body?: unknown): Promise<{ status: number; said: any }> =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string> = { host: "desktop", ...(who === "person" ? { authorization: `Bearer ${token}` } : {}) };
      const req = request({ socketPath: who === "agent" ? agent : person, path, method: body === undefined ? "GET" : "POST", headers }, (res) => {
        let text = "";
        res.on("data", (b: Uint8Array) => text += new TextDecoder().decode(b));
        res.on("end", () => {
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch { /* not JSON */ }
          resolve({ status: res.statusCode ?? 0, said: parsed });
        });
      });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  const did = async () => (await Deno.readTextFile(`${home}/did`).catch(() => "")).split("\n").filter(Boolean);
  return {
    dir, said, call, did,
    /** What the service said on its error output. */
    errors: () => errors,
    /** What the desktop was given as input, a line each (keys and the pointer). */
    events: async () => (await did()).filter((l) => /^(key|pointer) /.test(l)),
    stop: async () => {
      child.kill();
      await child.status;
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    },
  };
}

const HELD = { error: "the person has taken over the desktop; wait until they hand it back, then look again" };

// The desktop's service takes a person's call only with the person's token (src/inside/screen.ts): this process
// stands in for a service that was given one, so that the calls below, which carry it, are the person's.
if (!Deno.env.get("IO_PERSON_TOKEN")) Deno.env.set("IO_PERSON_TOKEN", "test");

Deno.test("screen: only an acknowledged take reaches its viewer, with the request number intact through Client", async () => {
  const world = await memoryBox();
  const replies = [{ ok: true, granted: false }, {}, { ok: true }];
  // Pass the box's requests directly to the service, first simulating a refusal, a missing grant and an older service.
  const url = new URL("http://127.0.0.1/");
  url.searchParams.set("token", Deno.env.get("IO_PERSON_TOKEN") ?? "test");
  world.box.inside.at("screen", url.href);
  world.box.inside.program("screen").call = async (path, options) => {
    const response = path !== "/input" ? new Response(null, { status: 204 })
      : options?.body === '{"type":"take"}' && replies.length ? Response.json(replies.shift())
      : await serve(new Request(new URL(path, url), options), true);
    return { status: response.status, headers: response.headers, body: await response.bytes() };
  };
  try {
    const first = await world.device(), second = await world.device("observer");
    const seen: ScreenFrame[] = [];
    const observer = await world.open(second, {}, { screen: (frame) => seen.push(frame) });
    let next = Promise.withResolvers<ScreenFrame | string>();
    const client = await world.open(first, {}, { screen: (frame) => next.resolve(frame), error: (why) => next.resolve(why) });
    await observer.watchScreen();
    await client.watchScreen();
    for (let n = 1; n <= 4; n++) {
      next = Promise.withResolvers<ScreenFrame | string>();
      await client.screenInput({ type: "take" });
      const result = await within(next.promise, 3000);
      if (n < 3) assert(typeof result === "string" && result.includes("control was not granted"));
      else {
        assert(typeof result !== "string");
        assertEquals([result.n, result.title, result.jpeg, result.down], [n, "granted", "", undefined]);
      }
      await client.screenInput({ type: "release" });
    }
    assertEquals(seen, []);
    client.close();
    observer.close();
  } finally {
    await world.done();
  }
});

Deno.test({
  name: "screen: whose call it is is which socket it came in at, and the person holds the desktop over the agent's every step and look, whatever the agent says of itself",
  ignore: noPython,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const d = await desktop(["--hold", "600"]);
    try {
      assert(d.said.startsWith(`io-screen: unix:${d.dir}/d/desktop.sock`), d.said);
      // each socket is its own: the person's has pictures and steps, the agent's has looks, pictures and apps
      assertEquals((await d.call("anyone", "/frame?after=0")).status, 401); // (the person's socket, without their token)
      assertEquals((await d.call("person", "/look")).status, 404);
      assertEquals((await d.call("agent", "/frame?after=0")).status, 404);
      const frame = await d.call("person", "/frame?after=0");
      assert(frame.status === 200 && frame.said.n >= 1 && frame.said.jpeg === "/9j/4AAQSkZJRgA=" && frame.said.w === 1280 && frame.said.url === "", `${JSON.stringify(frame.said).slice(0, 120)} ${d.errors()}`);
      assertEquals((await d.call("agent", "/look")).said, {
        windows: [{ app: "Firefox", title: "A page", active: true }],
        items: [{ n: 1, role: "link", name: "Next", x: 100, y: 200 }, { n: 2, role: "entry", name: "Search", x: 300, y: 40 }],
        text: "What the page says",
      });
      assertEquals((await d.call("agent", "/shot")).said, { jpeg: "/9j/4AAQSkZJRgA=", w: 1280, h: 800 });
      // the desktop was started as the door has it: its X server on its own socket only, the rest after it
      const started = (await d.did()).map((l) => l.split(" ")[0]);
      assertEquals(started.slice(0, 5).sort(), ["Xtigervnc", "dbus-daemon", "openbox", "tint2", "xwallpaper"]);
      const x = (await d.did())[0];
      for (const f of ["-nolisten tcp", "-nolisten local", "-rfbport -1", "-rfbunixmode 0600", "-displayfd 1", "-nolock", "-SecurityTypes None"]) assert(x.includes(f), `${f}: ${x}`);
      // the agent clicks on thing 1 of its look; then the person takes the desktop: from then on the agent neither
      // acts nor sees, also when it says it is the person
      assertEquals((await d.call("agent", "/input", { type: "click", n: 1 })).status, 200);
      assertEquals(await d.call("person", "/input", { type: "take" }), { status: 200, said: { ok: true, granted: true } });
      for (const [path, body] of [["/look"], ["/shot"], ["/input", { type: "key", key: "a" }], ["/input", { who: "you", type: "release" }], ["/open", { app: "terminal" }]] as const) {
        assertEquals(await d.call("agent", path, body), { status: 409, said: HELD }, path);
      }
      // while the person watches, it stays theirs for longer than a hold lasts by itself
      for (const since = Date.now(); Date.now() - since < 1200; await later(150)) assertEquals((await d.call("person", "/frame?after=-1")).status, 200);
      assertEquals((await d.call("agent", "/look")).status, 409);
      // handed back (a button they still held is let go), it is the agent's again
      assertEquals((await d.call("person", "/input", { type: "down", x: 5, y: 6 })).status, 200);
      assertEquals((await d.call("person", "/input", { type: "release" })).status, 200);
      assertEquals((await d.call("agent", "/look")).status, 200);
      assertEquals((await d.call("agent", "/open", { app: "terminal" })).said, { ok: true, said: "opened terminal" });
      assertEquals((await d.call("agent", "/open", { app: "../../bin/sh" })).status, 400);
      assertEquals((await d.call("agent", "/open", { app: "browser", url: "javascript:alert(1)" })).status, 400);
      assertEquals((await d.call("agent", "/open", { app: "browser", url: "debian.org" })).said, { ok: true, said: "opened https://debian.org in the browser" });
      await later(300);
      // the agent's click went to thing 1's place; the person's press, and its letting go at the hand-back
      const pointer = (await d.events()).filter((l) => l.startsWith("pointer"));
      assertEquals(pointer, ["pointer 0 100,200", "pointer 1 100,200", "pointer 0 100,200", "pointer 0 5,6", "pointer 1 5,6", "pointer 0 5,6"]);
      assert((await d.did()).some((l) => l === "firefox-esr --profile " + `${d.dir}/home/.io/browser https://debian.org`), (await d.did()).join("\n"));
    } finally {
      await d.stop();
    }
  },
});

Deno.test({
  name: "screen: when the person takes the desktop, what the agent was in the middle of does not go on, nor is it told",
  ignore: noPython,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const d = await desktop();
    try {
      assertEquals((await d.call("agent", "/look")).status, 200); // (the desktop is up)
      // the agent looks; the desktop is slow to be read this time, and the person takes it meanwhile (and even hands
      // it back at once): what was read is not given to the agent, as it was read of a desktop the person has had
      await Deno.writeTextFile(`${d.dir}/slow`, "");
      const looking = d.call("agent", "/look");
      await later(300);
      assertEquals((await d.call("person", "/input", { type: "take" })).status, 200);
      assertEquals((await d.call("person", "/input", { type: "release" })).status, 200);
      assertEquals(await looking, { status: 409, said: HELD });
      // a step the agent begins after that is its own again
      await Deno.remove(`${d.dir}/slow`);
      assertEquals((await d.call("agent", "/input", { type: "key", key: "Return" })).status, 200);
    } finally {
      await d.stop();
    }
  },
});

/** A step of the agent's whose call has come in and whose body follows only when the test says (`rest`): begun before, done after. */
async function begun(path: string, step: unknown): Promise<{ rest: () => Promise<number> }> {
  const body = JSON.stringify(step), conn = await Deno.connect({ transport: "unix", path });
  const write = (text: string) => conn.write(new TextEncoder().encode(text));
  await write(`POST /input HTTP/1.1\r\nhost: desktop\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body.slice(0, 1)}`);
  return {
    rest: async () => {
      await write(body.slice(1));
      return Number((await new Response(conn.readable).text()).split(" ")[1]);
    },
  };
}

Deno.test({
  name: "screen: a button that is down is let go where the pointer was last let be: when its device leaves between down and up, when the hold runs out, and when the person takes over; a step that is refused moves that place nowhere",
  ignore: noPython,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const d = await desktop(["--hold", "1500"]);
    let from = 0;
    /** What the pointer was given since the last time this was asked, once it is `n` events (and no more come). */
    const given = async (n: number) => {
      const all = async () => (await d.events()).filter((l) => l.startsWith("pointer"));
      for (let i = 0; i < 60 && (await all()).length < from + n; i++) await later(50);
      await later(100);
      const now = (await all()).slice(from);
      from += now.length;
      return now;
    };
    const person = async (step: unknown) => assertEquals((await d.call("person", "/input", step)).status, 200, JSON.stringify(step));
    try {
      assertEquals((await d.call("agent", "/look")).status, 200); // (the desktop is up)
      // the device leaves between down and up (the box says so): let go where it was dragged to, and still the person's
      await person({ type: "down", x: 5, y: 6 });
      await person({ type: "move", x: 50, y: 60 });
      await person({ type: "letgo" });
      assertEquals((await d.call("agent", "/look")).status, 409, "a device that left has not handed the desktop back");
      assertEquals(await given(4), ["pointer 0 5,6", "pointer 1 5,6", "pointer 1 50,60", "pointer 0 50,60"]);
      await person({ type: "letgo" }); // (nothing is down: nothing is done)
      assertEquals(await given(0), []);
      // nobody says anything: it is let go when the hold runs out, before the agent does anything
      await person({ type: "down", x: 7, y: 8, button: 3 });
      await later(1800);
      assertEquals(await given(3), ["pointer 0 7,8", "pointer 4 7,8", "pointer 0 7,8"]);
      // the person takes over what the agent had down: let go where the agent had it, then their own step
      assertEquals((await d.call("agent", "/input", { type: "down", x: 10, y: 20 })).status, 200);
      const late = await begun(`${d.dir}/a/desktop.sock`, { type: "move", x: 900, y: 700 });
      await later(200);
      await person({ type: "down", x: 30, y: 40 });
      assertEquals(await given(5), ["pointer 0 10,20", "pointer 1 10,20", "pointer 0 10,20", "pointer 0 30,40", "pointer 1 30,40"]);
      // a move the agent had begun before that is refused, and the person's button is let go where it is, not there
      assertEquals(await late.rest(), 409);
      await person({ type: "release" });
      assertEquals(await given(1), ["pointer 0 30,40"]);
    } finally {
      await d.stop();
    }
  },
});

Deno.test({
  name: "screen: half a character in a text (where it was cut) is no key: what is around it is typed",
  ignore: noPython,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const d = await desktop();
    try {
      assertEquals((await d.call("person", "/input", { type: "text", text: "a\ud83db" })).status, 200);
      for (let i = 0; i < 60 && (await d.events()).length < 4; i++) await later(50);
      assertEquals(await d.events(), ["key down 0x61", "key up 0x61", "key down 0x62", "key up 0x62"]);
    } finally {
      await d.stop();
    }
  },
});

Deno.test({
  name: "screen: a step reaches the desktop as it was made: keys held together, a character as itself, a key by its name, the right button, the wheel; and no other key as a letter",
  ignore: noPython,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const d = await desktop();
    try {
      // Pasting a Windows line ending presses Return once.
      for (const step of [{ type: "key", key: "Control+l" }, { type: "text", text: "é😀\r\n" }, { type: "key", key: "Enter" }, { type: "click", x: 10, y: 20, button: 3 }, { type: "scroll", x: 10, y: 20, dy: 200 }]) {
        assertEquals((await d.call("person", "/input", step)).status, 200, JSON.stringify(step));
      }
      for (const no of [{ type: "key", key: "Shiftt" }, { type: "key", key: "l+Control" }, { type: "dance" }]) assertEquals((await d.call("person", "/input", no)).status, 400, JSON.stringify(no));
      // (the stand-in notes what it is given as it reads it: a moment after the service sent it)
      for (let i = 0; i < 60 && (await d.events()).length < 20; i++) await later(50);
      assertEquals(await d.events(), [
        "key down 0xffe3", "key down 0x6c", "key up 0x6c", "key up 0xffe3",
        "key down 0xe9", "key up 0xe9", "key down 0x101f600", "key up 0x101f600", "key down 0xff0d", "key up 0xff0d",
        "key down 0xff0d", "key up 0xff0d",
        "pointer 0 10,20", "pointer 4 10,20", "pointer 0 10,20",
        "pointer 0 10,20", "pointer 16 10,20", "pointer 0 10,20", "pointer 16 10,20", "pointer 0 10,20",
      ]);
    } finally {
      await d.stop();
    }
  },
});

Deno.test({
  name: "screen: a desktop that cannot start says why, in place of a picture; one that nobody wants is ended",
  ignore: noPython,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const none = await desktop([], { x: false });
    try {
      const said = await none.call("person", "/frame?after=0");
      assertEquals([said.status, said.said.jpeg, said.said.down], [200, "", "install"]);
      assertEquals((await none.call("agent", "/look")).said, { error: "the desktop cannot start (install): Xtigervnc is not installed in the machine" });
    } finally {
      await none.stop();
    }
    const d = await desktop(["--idle", "1000"]);
    try {
      assertEquals((await d.call("agent", "/look")).status, 200);
      // (the desktop's programs are found by their folder: the stand-ins are in it, and so is the service, which stays)
      const pids = async () => new TextDecoder().decode((await new Deno.Command("pgrep", { args: ["-af", `${d.dir}/bin/|${d.dir}/home/`], stdout: "piped" }).output()).stdout).split("\n").filter(Boolean);
      assert((await pids()).length > 0);
      let left = ["?"];
      for (let i = 0; i < 100 && left.length; i++) (await later(100), left = await pids());
      assertEquals(left, [], `the desktop's programs were not ended ${d.errors()}`);
      assertEquals((await d.call("agent", "/look").catch((e) => ({ status: String(e) }))).status, 200, `and it is started again when it is wanted ${d.errors()}`);
    } finally {
      await d.stop();
    }
  },
});

Deno.test("desktop: what it needs is asked for again by itself until it is had: after a wait that doubles up to its most, each time said; a new asking ends what an earlier one left trying", async () => {
  const { untilHad } = await import("../src/door/desktop.ts");
  const at: number[] = [], said: string[] = [];
  let fails = 3;
  const needs = () => (at.push(Date.now()), fails-- > 0 ? Promise.reject(new Error("Debian could not be reached from the machine")) : Promise.resolve());
  const ask = untilHad(needs, { ready: () => Promise.resolve(), said: (line: string) => void said.push(line), had: "it is there now", first: 40, most: 100 });
  // the first asking is its caller's to hear of (who starts the service either way), with when it is asked again
  let heard = "";
  await ask().catch((e) => heard = e.message);
  assertEquals(heard, "Debian could not be reached from the machine; it is asked for again in 0.04 s");
  // and it is asked again by itself: after 40 ms, then 80, then 100 (its most), and had at the fourth asking: no more
  await new Promise((r) => setTimeout(r, 600));
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  assertEquals(at.length, 4, gaps.join(" "));
  assert(gaps[0] >= 38 && gaps[0] < 78 && gaps[1] >= 78 && gaps[1] < 130 && gaps[2] >= 98 && gaps[2] < 160, gaps.join(" "));
  assertEquals(said, ["Debian could not be reached from the machine; it is asked for again in 0.08 s", "Debian could not be reached from the machine; it is asked for again in 0.1 s", "it is there now"]);
  // asked anew while an earlier asking is still being tried again (the service was started again): one goes on, not two
  at.length = 0, fails = 3;
  await ask().catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  await ask().catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  assertEquals(at.length, 4, `${at.length} askings`);
  // one that is had at once leaves nothing trying
  at.length = 0;
  await ask();
  await new Promise((r) => setTimeout(r, 150));
  assertEquals(at.length, 1);
});
