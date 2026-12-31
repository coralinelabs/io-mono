// io-inside screen: the workspace's desktop, and Io's service for it (SPEC §12). It runs in the workspace's machine as
// desk, a user of its own: the desktop (an X server that keeps its screen in memory and serves it over RFB, a window
// manager, a dock, a browser and the apps beside it) is desk's alone, and so is everything of it: its display, its
// input, its accessibility bus, the browser's profile. This service is the one way to it. It speaks RFB to the X server
// and nothing else: it keeps the screen as the server sends it, makes pictures of it, and gives the person's steps and
// the agent's as RFB pointer and key events.
//   deno run --allow-read --allow-write --allow-run --allow-env screen.ts --person <socket> --agent <socket>
//     [--look <look.py>] [--hold <ms>] [--idle <ms>] [--sweep]
// It listens on two Unix sockets and on no port: the person's (in desk's own folder, which only Io's agent in the
// machine opens, for the door: the box's calls come in there) and the agent's (in a folder of desk's and of the group
// of the person's own agent). Whose call it is, is which socket it came in at, and nothing it says. The box's calls
// carry the person's token as well: the door gives it in IO_PERSON_TOKEN, anew at each start, and it is written
// nowhere in here. Prints `io-screen: unix:<the person's socket>` once both listen.
import { sameToken } from "./env.ts";
//   the person's:  GET  /frame?after=N  the newest picture after N (waits up to 25 s): {n, jpeg, w, h, url, title, down?}
//                  POST /input          a step (below), or {type: "take"} (the desktop is theirs, and nothing is done)
//                                       or {type: "release"} (handed back); or, of the box's own and never a device's,
//                                       {type: "letgo"} (the device that had a button down has left: the button is let go)
//   the agent's:   GET  /shot           a picture now: {jpeg, w, h}
//                  GET  /look           the desktop as text: {windows: [{app, title, active}], items: [{n, role, name, x, y}], text}
//                  POST /input          a step
//                  POST /open           {app, url?}: `browser` (at that address), `terminal`, `files`, or a program by its name
//   a step: {type: "click" | "move" | "down" | "up", x, y, button?, double?} | {type: "scroll", x, y, dy} |
//           {type: "key", key} (one key, or keys held together: "Control+l", "ctrl+shift+t") | {type: "text", text}
// A desktop that cannot run here says so in place of a picture: /frame answers {n, jpeg: "", ..., down}, `down` being
// `install` (what it needs is not installed in the machine) or `start` (it stopped as it started). It is tried again
// when it is next wanted, half a minute later at the soonest.
// --sweep: at the desktop's end every program of this user but this service is ended (the machine's desk runs nothing
// else); without it, only the programs this service started.
const arg = (n: string, d = "") => (Deno.args.indexOf(`--${n}`) >= 0 ? Deno.args[Deno.args.indexOf(`--${n}`) + 1] : d);
const PERSON_SOCK = arg("person"), AGENT_SOCK = arg("agent"), LOOK = arg("look", "/opt/io/look.py");
/** The desktop's own folder: its cookie, the RFB server's socket, its buses. desk's alone (the door makes it so). */
const DIR = PERSON_SOCK.slice(0, PERSON_SOCK.lastIndexOf("/"));
const HOME = Deno.env.get("HOME") ?? "/home/desk", PATH = Deno.env.get("PATH") ?? "/usr/local/bin:/usr/bin:/bin";
/**
 * The person's token, as the door gave it at this start (read where it is asked for: nothing in here keeps it). A
 * service that was given none takes nobody for the person: no call at the person's socket is answered, and the
 * service does not start (below).
 */
const personToken = (): string | undefined => Deno.env.get("IO_PERSON_TOKEN") || undefined;
const HOLD = Number(arg("hold")) || 60_000, IDLE = Number(arg("idle")) || 10 * 60_000, SWEEP = Deno.args.includes("--sweep");
const W = 1280, H = 800;
const enc = new TextEncoder(), dec = new TextDecoder();
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
const b64 = (b: Uint8Array) => {
  let s = "";
  for (let at = 0; at < b.length; at += 0x8000) s += String.fromCharCode(...b.subarray(at, at + 0x8000));
  return btoa(s);
};

// ---- RFB, as a client of the X server's own socket: the screen kept here, and input given ----

/** A connection's bytes, taken as they are needed: a large piece is read straight into its own buffer. */
class Bytes {
  #buf = new Uint8Array(0);
  constructor(readonly conn: Deno.Conn) {}
  async take(n: number): Promise<Uint8Array> {
    if (this.#buf.length >= n) {
      const out = this.#buf.subarray(0, n);
      this.#buf = this.#buf.subarray(n);
      return out;
    }
    const out = new Uint8Array(n);
    out.set(this.#buf);
    let filled = this.#buf.length;
    this.#buf = new Uint8Array(0);
    while (filled < n) {
      const got = await this.conn.read(out.subarray(filled));
      if (got === null) throw new Error("the X server went away");
      filled += got;
    }
    return out;
  }
}

const u16 = (b: Uint8Array, at = 0) => (b[at] << 8) | b[at + 1];
const u32 = (b: Uint8Array, at = 0) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];

/**
 * The screen as the X server sends it (RFB 3.8, no security on a socket that is desk's alone), in 32 bits a pixel:
 * blue, green, red and a byte unused. `changed` is told after each update.
 */
class Rfb {
  w = W;
  h = H;
  fb = new Uint8Array(W * H * 4);
  updates = 0;
  area = 0; // how much of the screen changed since the newest picture was made of it, in pixels
  #asked = false;
  #writing: Promise<unknown> = Promise.resolve();
  #r: Bytes;
  closed: Promise<void>;
  changed = () => {};

  private constructor(readonly conn: Deno.Conn) {
    this.#r = new Bytes(conn);
    this.closed = Promise.resolve();
  }

  static async open(path: string): Promise<Rfb> {
    const c = new Rfb(await Deno.connect({ transport: "unix", path }));
    try {
      const r = c.#r;
      if (!/^RFB 003\.00[78]\n$/.test(dec.decode(await r.take(12)))) throw new Error("not an RFB server");
      await c.#send(enc.encode("RFB 003.008\n"));
      const types = await r.take((await r.take(1))[0]);
      if (!types.includes(1)) throw new Error("the X server asks for a password");
      await c.#send(new Uint8Array([1]));
      if (u32(await r.take(4)) !== 0) throw new Error("the X server refused this client");
      await c.#send(new Uint8Array([1])); // shared: the X server keeps its other clients (there are none)
      const init = await r.take(24);
      c.w = u16(init, 0), c.h = u16(init, 2);
      await r.take(u32(init, 20)); // (its name)
      if (c.w < 1 || c.h < 1 || c.w > 8192 || c.h > 8192) throw new Error("a screen of no size this client takes");
      c.fb = new Uint8Array(c.w * c.h * 4);
      // 32 bits a pixel, 24 of them colour, little-endian, red at 16, green at 8, blue at 0
      await c.#send(new Uint8Array([0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]));
      // Raw, CopyRect, and a size that changes (it does not here: the size is fixed)
      const encodings = [0, 1, -223], set = new DataView(new ArrayBuffer(4 + 4 * encodings.length));
      set.setUint8(0, 2), set.setUint16(2, encodings.length);
      encodings.forEach((e, i) => set.setInt32(4 + 4 * i, e));
      await c.#send(new Uint8Array(set.buffer));
      c.closed = c.#loop();
      c.closed.catch(() => {});
      c.ask(false);
      return c;
    } catch (e) {
      c.close();
      throw e;
    }
  }

  #send(bytes: Uint8Array): Promise<unknown> {
    return this.#writing = this.#writing.then(async () => {
      for (let at = 0; at < bytes.length;) at += await this.conn.write(bytes.subarray(at));
    });
  }

  /** Asks for what changed (or, not incremental, for all of it), unless an ask is under way. */
  ask(incremental = true): void {
    if (this.#asked && incremental) return;
    this.#asked = true;
    const q = new DataView(new ArrayBuffer(10));
    q.setUint8(0, 3), q.setUint8(1, incremental ? 1 : 0), q.setUint16(6, this.w), q.setUint16(8, this.h);
    void this.#send(new Uint8Array(q.buffer)).catch(() => {});
  }

  pointer(mask: number, x: number, y: number): Promise<unknown> {
    const p = new DataView(new ArrayBuffer(6));
    p.setUint8(0, 5), p.setUint8(1, mask), p.setUint16(2, x), p.setUint16(4, y);
    return this.#send(new Uint8Array(p.buffer));
  }

  key(down: boolean, keysym: number): Promise<unknown> {
    const k = new DataView(new ArrayBuffer(8));
    k.setUint8(0, 4), k.setUint8(1, down ? 1 : 0), k.setUint32(4, keysym);
    return this.#send(new Uint8Array(k.buffer));
  }

  async #loop(): Promise<void> {
    const r = this.#r;
    for (;;) {
      const t = (await r.take(1))[0];
      if (t === 0) { // an update: rectangles, each whole within the screen
        const n = u16(await r.take(3), 1);
        for (let i = 0; i < n; i++) {
          const h = await r.take(12), x = u16(h, 0), y = u16(h, 2), w = u16(h, 4), hh = u16(h, 6), kind = new DataView(h.buffer, h.byteOffset).getInt32(8);
          if (kind === -223) { // the screen's new size: all of it follows
            if (w < 1 || hh < 1 || w > 8192 || hh > 8192) throw new Error("a screen of no size this client takes");
            this.w = w, this.h = hh, this.fb = new Uint8Array(w * hh * 4);
            continue;
          }
          if (x + w > this.w || y + hh > this.h) throw new Error("a rectangle outside the screen");
          const row = w * 4;
          this.area += w * hh;
          if (kind === 0) {
            const data = await r.take(row * hh);
            for (let j = 0; j < hh; j++) this.fb.set(data.subarray(j * row, (j + 1) * row), ((y + j) * this.w + x) * 4);
          } else if (kind === 1) {
            const s = await r.take(4), sx = u16(s, 0), sy = u16(s, 2);
            if (sx + w > this.w || sy + hh > this.h) throw new Error("a rectangle outside the screen");
            const copy = new Uint8Array(row * hh);
            for (let j = 0; j < hh; j++) copy.set(this.fb.subarray(((sy + j) * this.w + sx) * 4, ((sy + j) * this.w + sx) * 4 + row), j * row);
            for (let j = 0; j < hh; j++) this.fb.set(copy.subarray(j * row, (j + 1) * row), ((y + j) * this.w + x) * 4);
          } else throw new Error(`an encoding that was not asked for (${kind})`);
        }
        this.updates++;
        this.#asked = false;
        this.changed();
      } else if (t === 1) await r.take(5 + u16(await r.take(5), 3) * 6); // colours (not asked for)
      else if (t === 3) { // the server's clipboard: it sends none (SendCutText is off), and nothing of one is kept
        const len = u32(await r.take(7), 3);
        if (len > 1 << 20) throw new Error("too long");
        await r.take(len);
      } else if (t !== 2) throw new Error(`an RFB message this client does not know (${t})`);
    }
  }

  close(): void {
    try {
      this.conn.close();
    } catch { /* closed */ }
  }
}

// ---- keys: a key by its name (as a browser names it, or as X does), or a character, as an X keysym ----
const NAMED: Record<string, number> = {
  return: 0xff0d, enter: 0xff0d, tab: 0xff09, escape: 0xff1b, esc: 0xff1b, backspace: 0xff08, delete: 0xffff, del: 0xffff,
  insert: 0xff63, home: 0xff50, end: 0xff57, pageup: 0xff55, page_up: 0xff55, prior: 0xff55, pagedown: 0xff56, page_down: 0xff56,
  next: 0xff56, left: 0xff51, arrowleft: 0xff51, up: 0xff52, arrowup: 0xff52, right: 0xff53, arrowright: 0xff53, down: 0xff54,
  arrowdown: 0xff54, space: 0x20, menu: 0xff67, contextmenu: 0xff67, printscreen: 0xff61, print: 0xff61,
  shift: 0xffe1, control: 0xffe3, ctrl: 0xffe3, alt: 0xffe9, option: 0xffe9, meta: 0xffeb, super: 0xffeb, cmd: 0xffeb,
  command: 0xffeb, win: 0xffeb, os: 0xffeb,
};
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = 0xffbe + i - 1;
const MODIFIERS = new Set([0xffe1, 0xffe3, 0xffe9, 0xffeb]);

/** A character's keysym: Latin-1 as itself, any other as its Unicode number (the X server adds what its keyboard lacks). */
function charSym(c: string): number {
  const cp = c.codePointAt(0)!;
  if (c === "\n" || c === "\r") return 0xff0d;
  if (c === "\t") return 0xff09;
  return (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff) ? cp : 0x01000000 + cp;
}

/** Paste CRLF as a single Return. Skip a half character at the size limit. */
export function* pastedKeys(text: string): Generator<number> {
  for (const c of text.replaceAll("\r\n", "\n").slice(0, 4096)) if (c.isWellFormed()) yield charSym(c);
}

/** "Control+l", "ctrl+shift+t", "Return", "a": the keys held, in order, and the one pressed. Undefined: no such key. */
function keysOf(said: string): number[] | undefined {
  if (!said || said.length > 40) return undefined;
  const parts = said === "+" ? ["+"] : said.endsWith("++") ? [...said.slice(0, -2).split("+"), "+"] : said.split("+");
  const syms: number[] = [];
  for (const [i, p] of parts.entries()) {
    const last = i === parts.length - 1, named = NAMED[p.toLowerCase()];
    // (a key that is one character is that character; a name this does not know is no key, never its first letter)
    const sym = [...p].length === 1 ? (named !== undefined && p === " " ? named : charSym(p)) : named;
    if (sym === undefined || (!last && !MODIFIERS.has(sym))) return undefined;
    syms.push(sym);
  }
  return syms.length ? syms : undefined;
}

// ---- the desktop: started when it is first wanted, ended when it is not ----
class Unstartable extends Error {
  constructor(readonly word: "install" | "start", message: string) {
    super(message);
  }
}

interface Desktop {
  rfb: Rfb;
  env: Record<string, string>;
  programs: Deno.ChildProcess[];
  browser?: Deno.ChildProcess;
  over: Promise<unknown>; // when the X server has gone
}

/** A program of the desktop's, as desk, with the desktop's environment; what it says goes to this service's log, cut. */
function program(cmd: string, args: string[], env: Record<string, string>, out: "null" | "piped" = "null"): Deno.ChildProcess {
  const p = new Deno.Command(cmd, { args, env, clearEnv: true, cwd: HOME, stdin: "null", stdout: out, stderr: "piped" }).spawn();
  void (async () => {
    let said = "";
    for await (const chunk of p.stderr.pipeThrough(new TextDecoderStream())) said = (said + chunk).slice(-2000);
    const s = await p.status;
    if (s.code !== 0 && !s.signal && said.trim()) console.error(`io-screen: ${cmd} ended (${s.code}): ${said.trim().slice(-400)}`);
  })().catch(() => {});
  return p;
}

const exists = (p: string) => Deno.stat(p).then(() => true, () => false);
async function onPath(cmd: string): Promise<boolean> {
  for (const d of PATH.split(":")) if (await exists(`${d}/${cmd}`)) return true;
  return false;
}

/** The X server's cookie, in the file it and its clients read it from: 128 bits at random, for any display here. */
async function cookie(file: string): Promise<void> {
  const field = (b: Uint8Array) => [b.length >> 8, b.length & 255, ...b];
  const bytes = new Uint8Array([0xff, 0xff, ...field(new Uint8Array(0)), ...field(new Uint8Array(0)), ...field(enc.encode("MIT-MAGIC-COOKIE-1")), ...field(crypto.getRandomValues(new Uint8Array(16)))]);
  await Deno.remove(file).catch(() => {});
  await Deno.writeFile(file, bytes, { mode: 0o600, createNew: true });
}

let desktop: Promise<Desktop> | undefined, ending: Promise<void> | undefined;
let down: "install" | "start" | undefined, failed = 0, why = "";

async function start(): Promise<Desktop> {
  for (const need of ["Xtigervnc", "openbox", "tint2", "dbus-daemon", "xwallpaper", "cjpeg", "firefox-esr"]) {
    if (!await onPath(need)) throw new Unstartable("install", `${need} is not installed in the machine`);
  }
  const auth = `${DIR}/Xauthority`, rfbSock = `${DIR}/rfb.sock`, bus = `${DIR}/bus`;
  await cookie(auth);
  for (const s of [rfbSock, bus]) await Deno.remove(s).catch(() => {});
  const base = {
    HOME, PATH, LANG: "C.UTF-8", SHELL: "/bin/sh",
    XDG_DATA_DIRS: "/usr/local/share:/usr/share",
    USER: Deno.env.get("USER") ?? "desk", LOGNAME: Deno.env.get("USER") ?? "desk",
  };
  // The X server: its screen in memory, served over RFB on a socket of desk's alone; no TCP port, no abstract socket,
  // and the first display number that is free. Its sockets' folder is desk's alone to write (the machine makes it so at
  // each start), and it keeps no lock file in /tmp, where any user could hold a number by leaving one.
  const x = program("Xtigervnc", [
    "-displayfd", "1", "-nolock", "-geometry", `${W}x${H}`, "-depth", "24", "-dpi", "96", "-desktop", "Io", "-auth", auth,
    "-nolisten", "tcp", "-nolisten", "local", "-rfbport", "-1", "-rfbunixpath", rfbSock, "-rfbunixmode", "0600",
    "-SecurityTypes", "None", "-AcceptSetDesktopSize=0", "-SendCutText=0", "-AcceptCutText=0", "-SendPrimary=0", "-SetPrimary=0",
  ], base, "piped");
  const programs = [x];
  try {
    // (its display's number, said on its output once it listens; read on, so that nothing it says waits)
    let number = "", said = "";
    void (async () => {
      for await (const chunk of x.stdout.pipeThrough(new TextDecoderStream())) number ||= (said = (said + chunk).slice(0, 64)).match(/^(\d{1,5})\n/)?.[1] ?? "";
    })().catch(() => {});
    for (let i = 0; i < 100 && !number; i++) await later(50);
    if (!/^\d+$/.test(number)) throw new Unstartable("start", "the X server did not start");
    // (its one socket is desk's alone: the cookie is the gate, and this is a second one)
    await Deno.chmod(`/tmp/.X11-unix/X${number}`, 0o700).catch(() => {});
    const env = {
      ...base, DISPLAY: `:${number}`, XAUTHORITY: auth, XDG_RUNTIME_DIR: DIR, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}`,
      // what the apps say of themselves to the accessibility bus, for `look`; dark, as Io is
      GNOME_ACCESSIBILITY: "1", QT_LINUX_ACCESSIBILITY_ALWAYS_ON: "1", GTK_THEME: "Adwaita:dark", MOZ_CRASHREPORTER_DISABLE: "1",
    };
    programs.push(program("dbus-daemon", ["--session", `--address=unix:path=${bus}`, "--nofork", "--nopidfile"], env));
    for (let i = 0; i < 60 && !await exists(bus); i++) await later(50);
    const look = await setUp();
    // (the wallpaper is on the screen before anything is shown of it: the first picture is the desktop, not black)
    const paper = program("xwallpaper", ["--zoom", look.wallpaper], env);
    programs.push(paper);
    await Promise.race([paper.status, later(3000)]);
    programs.push(program("openbox", ["--config-file", look.openbox], env));
    programs.push(program("tint2", ["-c", look.tint2], env));
    let rfb!: Rfb;
    for (let i = 0; i < 40; i++) {
      rfb = await Rfb.open(rfbSock).catch(() => undefined as unknown as Rfb);
      if (rfb) break;
      await later(100);
    }
    if (!rfb) throw new Unstartable("start", "the X server's screen could not be read");
    rfb.changed = () => changed(rfb);
    const d: Desktop = { rfb, env, programs, over: Promise.race([x.status, rfb.closed]).catch(() => {}) };
    void d.over.then(() => {
      if (desktop && current === d) void end("the X server stopped");
    });
    return d;
  } catch (e) {
    for (const p of programs) {
      try {
        p.kill("SIGKILL");
      } catch { /* ended */ }
    }
    throw e instanceof Unstartable ? e : new Unstartable("start", (e as Error).message);
  }
}

let current: Desktop | undefined;
/** The desktop, started if it is not running: a want of it. */
function up(): Promise<Desktop> {
  wanted = Date.now();
  if (desktop) return desktop;
  if (down && Date.now() - failed < 30_000) return Promise.reject(new Unstartable(down, why));
  const starting = (ending ?? Promise.resolve()).then(start);
  desktop = starting;
  starting.then((d) => {
    if (desktop !== starting) return; // (it was ended while it started: that end takes it)
    (current = d, wanted = Date.now()); // (it was wanted until it was there)
    pointer = { ...pointer, mask: 0 }; // (a button that was down on the desktop before is not down on this one)
    down = undefined;
    frame = { ...frame, down: undefined };
  }, (e) => {
    console.error(`io-screen: the desktop could not start: ${(e as Error).message}`);
    down = e instanceof Unstartable ? e.word : "start";
    (failed = Date.now(), why = (e as Error).message);
    if (desktop === starting) desktop = undefined;
    show();
  });
  return starting;
}

/** The desktop is ended: its programs, and (with --sweep) every other program of this user's but this one. */
function end(why: string): Promise<void> {
  const was = desktop;
  desktop = undefined;
  console.log(`io-screen: the desktop ends (${why})`);
  return ending = (async () => {
    // (one that was still starting is ended once it has: what it started is ended with it)
    const d = await was?.catch(() => undefined);
    if (current === d) current = undefined;
    d?.rfb.close();
    const programs = d?.programs ?? [];
    const signal = async (sig: Deno.Signal) => {
      for (const p of programs) {
        try {
          p.kill(sig);
        } catch { /* ended */ }
      }
      for (const pid of SWEEP ? await theirs() : []) {
        try {
          Deno.kill(pid, sig);
        } catch { /* ended */ }
      }
    };
    await signal("SIGTERM"); // (the browser writes what it keeps, and ends)
    await Promise.race([Promise.all(programs.map((p) => p.status)), later(5000)]);
    for (let i = 0; SWEEP && i < 50 && (await theirs()).length; i++) await later(100);
    await signal("SIGKILL");
  })().finally(() => ending = undefined);
}

/** Every program of this user but this service (in the machine, a user sees its own programs only). */
async function theirs(): Promise<number[]> {
  const out = await new Deno.Command("/bin/sh", { args: ["-c", 'exec pgrep -u "$(id -u)"'], clearEnv: true, env: { PATH }, stdout: "piped", stderr: "null" }).output();
  return dec.decode(out.stdout).split("\n").filter(Boolean).map(Number).filter((pid) => pid !== Deno.pid);
}

// ---- its look: a wallpaper of Io's sky, a dock, the windows' frames ----

/** Io's sky (app.css, .sky and .clouds) as the desktop's wallpaper, made once, as a JPEG. */
async function wallpaper(file: string): Promise<void> {
  const rgb = new Uint8Array(W * H * 3);
  const stops: [number, number[]][] = [[0, [0x27, 0x40, 0x6a]], [0.34, [0x43, 0x60, 0x9a]], [0.62, [0x85, 0x7f, 0xae]], [0.83, [0xc5, 0x95, 0x97]], [1, [0xe6, 0xa8, 0x87]]];
  // [centre x, centre y, radius x, radius y (of the screen), colour, its strength at the centre, where it has faded]
  const glows: [number, number, number, number, number[], number, number][] = [
    [0.80, 0.74, 0.62, 0.42, [244, 163, 132], 0.55, 0.7], [0.14, 0.88, 0.50, 0.36, [255, 176, 141], 0.42, 0.7],
    [0.42, 0.18, 0.76, 0.56, [126, 146, 206], 0.34, 0.72], [0.30, 0.42, 0.30, 0.16, [255, 214, 200], 0.36, 1],
    [0.64, 0.34, 0.38, 0.16, [214, 200, 236], 0.30, 1], [0.50, 0.56, 0.26, 0.14, [255, 190, 170], 0.27, 1],
    [0.78, 0.50, 0.32, 0.14, [230, 200, 225], 0.23, 1],
  ];
  let seed = 7;
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1), i = stops.findIndex(([at]) => at >= t), [a0, c0] = stops[Math.max(0, i - 1)], [a1, c1] = stops[i];
    const f = a1 === a0 ? 0 : (t - a0) / (a1 - a0), row = c0.map((v, k) => v + (c1[k] - v) * f);
    for (let x = 0; x < W; x++) {
      const c = [...row];
      for (const [cx, cy, rx, ry, g, s, fade] of glows) {
        const d = Math.hypot((x / W - cx) / rx, (y / H - cy) / ry);
        if (d >= fade) continue;
        const a = s * (fade === 1 ? (1 - d) ** 2 * (1 + 2 * d) : 1 - d / fade); // (the clouds' edges soft, as a blur leaves them)
        for (let k = 0; k < 3; k++) c[k] = c[k] * (1 - a) + g[k] * a;
      }
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const grain = ((seed >> 16) % 7) - 3, o = (y * W + x) * 3;
      for (let k = 0; k < 3; k++) rgb[o + k] = Math.max(0, Math.min(255, Math.round(c[k] * 0.92 + grain)));
    }
  }
  await Deno.writeFile(file, await jpeg(rgb, W, H, 92));
}

/** What the window manager and the dock are told (Io's, in desk's home), made anew at each start of the desktop. */
async function setUp(): Promise<{ wallpaper: string; openbox: string; tint2: string }> {
  const at = `${HOME}/.io/desktop`, theme = `${HOME}/.themes/Io/openbox-3`;
  await Deno.mkdir(at, { recursive: true });
  await Deno.mkdir(theme, { recursive: true });
  const pic = `${at}/sky-1.jpg`;
  if (!await exists(pic)) await wallpaper(pic);
  const font = (place: string, size: number, bold = false) => `<font place="${place}"><name>DejaVu Sans</name><size>${size}</size><weight>${bold ? "Bold" : "Normal"}</weight></font>`;
  const press = (ctx: string, more = "") => `<context name="${ctx}">${["Left", "Middle", "Right"].map((b) => `<mousebind button="${b}" action="Press"><action name="Focus"/><action name="Raise"/></mousebind>`).join("")}${more}</context>`;
  const click = (ctx: string, action: string) => `<context name="${ctx}"><mousebind button="Left" action="Click"><action name="${action}"/></mousebind></context>`;
  await Deno.writeTextFile(`${at}/openbox.xml`, `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
<focus><focusNew>yes</focusNew><followMouse>no</followMouse></focus>
<placement><policy>Smart</policy><center>yes</center></placement>
<theme><name>Io</name><titleLayout>LIC</titleLayout><keepBorder>no</keepBorder><animateIconify>no</animateIconify>${font("ActiveWindow", 9, true)}${font("InactiveWindow", 9, true)}${font("MenuItem", 10)}${font("MenuHeader", 10, true)}${font("OnScreenDisplay", 10)}</theme>
<desktops><number>1</number></desktops>
<keyboard><keybind key="A-Tab"><action name="NextWindow"/></keybind></keyboard>
<mouse><dragThreshold>4</dragThreshold><doubleClickTime>400</doubleClickTime>
${press("Frame", '<mousebind button="A-Left" action="Drag"><action name="Move"/></mousebind>')}${press("Client")}${press("Titlebar", '<mousebind button="Left" action="Drag"><action name="Move"/></mousebind><mousebind button="Left" action="DoubleClick"><action name="ToggleMaximize"/></mousebind>')}${press("Top")}${press("Left")}${press("Right")}${press("Bottom")}
${click("Close", "Close")}${click("Iconify", "Iconify")}
</mouse>
<applications><application type="normal"><maximized>true</maximized><decor>yes</decor></application></applications>
</openbox_config>
`);
  await Deno.writeTextFile(`${theme}/themerc`, `# Io: the windows' frames, in the app's colours
border.width: 0
padding.width: 10
padding.height: 7
window.handle.width: 0
window.client.padding.width: 0
window.client.padding.height: 0
window.active.title.bg: flat solid
window.active.title.bg.color: #151a28
window.inactive.title.bg: flat solid
window.inactive.title.bg.color: #10141f
window.active.label.bg: parentrelative
window.inactive.label.bg: parentrelative
window.active.label.text.color: #eef1f6
window.inactive.label.text.color: #7d8698
window.label.text.justify: center
window.active.button.unpressed.bg: parentrelative
window.active.button.unpressed.image.color: #c4cbd8
window.active.button.hover.bg: flat solid
window.active.button.hover.bg.color: #232b3e
window.active.button.pressed.bg: flat solid
window.active.button.pressed.bg.color: #2c3650
window.inactive.button.unpressed.bg: parentrelative
window.inactive.button.unpressed.image.color: #5f677a
menu.border.width: 0
menu.title.bg: flat solid
menu.title.bg.color: #151a28
menu.title.text.color: #9fd3e0
menu.items.bg: flat solid
menu.items.bg.color: #151a28
menu.items.text.color: #e6e9f0
menu.items.active.bg: flat solid
menu.items.active.bg.color: #26304a
menu.items.active.text.color: #ffffff
osd.bg: flat solid
osd.bg.color: #151a28
osd.label.text.color: #e6e9f0
`);
  // the dock: the browser, the terminal and the files, and the windows that are open; glass over the sky
  const apps = ["firefox-esr", "lxterminal", "pcmanfm"].map((a) => `/usr/share/applications/${a}.desktop`);
  await Deno.writeTextFile(`${at}/tint2rc`, `# Io's dock
rounded = 16
border_width = 1
border_sides = TBLR
background_color = #0e1220 70
border_color = #ffffff 14
background_color_hover = #0e1220 70
border_color_hover = #ffffff 14
background_color_pressed = #0e1220 70
border_color_pressed = #ffffff 14

rounded = 10
border_width = 0
background_color = #ffffff 12
border_color = #ffffff 0
background_color_hover = #ffffff 18
border_color_hover = #ffffff 0
background_color_pressed = #ffffff 24
border_color_pressed = #ffffff 0

panel_items = LT
panel_size = 0 58
panel_margin = 0 10
panel_padding = 12 7 8
panel_background_id = 1
wm_menu = 0
panel_dock = 0
panel_position = bottom center horizontal
panel_layer = top
panel_monitor = all
panel_shrink = 1
autohide = 0
strut_policy = follow_size
disable_transparency = 0
font_shadow = 0
mouse_effects = 1
mouse_hover_icon_asb = 100 0 12
mouse_pressed_icon_asb = 100 0 -8

launcher_padding = 0 0 8
launcher_background_id = 0
launcher_icon_background_id = 0
launcher_icon_size = 36
launcher_icon_asb = 100 0 0
launcher_icon_theme = Adwaita
launcher_icon_theme_override = 0
startup_notifications = 0
launcher_tooltip = 1
${apps.map((a) => `launcher_item_app = ${a}`).join("\n")}

taskbar_mode = single_desktop
taskbar_padding = 8 0 6
taskbar_background_id = 0
taskbar_active_background_id = 0
taskbar_name = 0
taskbar_distribute_size = 0
task_text = 0
task_icon = 1
task_centered = 1
task_maximum_size = 44 44
task_padding = 4 4 0
task_tooltip = 1
task_icon_asb = 100 0 0
task_background_id = 0
task_active_background_id = 2
task_urgent_background_id = 2
task_iconified_icon_asb = 60 0 0
mouse_left = toggle_iconify
mouse_middle = none
mouse_right = close
mouse_scroll_up = none
mouse_scroll_down = none

tooltip_show_timeout = 0.4
tooltip_hide_timeout = 0.1
tooltip_padding = 8 6
tooltip_background_id = 1
tooltip_font_color = #eef1f6 100
tooltip_font = DejaVu Sans 9
`);
  return { wallpaper: pic, openbox: `${at}/openbox.xml`, tint2: `${at}/tint2rc` };
}

// ---- pictures: the screen as a JPEG (Debian's cjpeg), with the pointer drawn where it is ----

/** RGB pixels as a JPEG, made by cjpeg from a picture it is given on its input. */
async function jpeg(rgb: Uint8Array, w: number, h: number, quality: number): Promise<Uint8Array> {
  const p = new Deno.Command("cjpeg", { args: ["-quality", String(quality)], clearEnv: true, env: { PATH }, stdin: "piped", stdout: "piped", stderr: "null" }).spawn();
  const writer = p.stdin.getWriter();
  const fed = (async () => {
    await writer.write(enc.encode(`P6\n${w} ${h}\n255\n`));
    for (let at = 0; at < rgb.length; at += 1 << 20) await writer.write(rgb.subarray(at, at + (1 << 20)));
    await writer.close();
  })().catch(() => {});
  const out = new Uint8Array(await new Response(p.stdout).arrayBuffer());
  await fed;
  if (!(await p.status).success || out.length < 4) throw new Error("the picture could not be made");
  return out;
}

// An arrow, where the pointer is: 1 is its edge, 2 its inside
const ARROW = [
  "1", "11", "121", "1221", "12221", "122221", "1222221", "12222221", "122222221", "1222222221", "12222211111", "1221221",
  "121 1221", "11  1221", "1    1221", "     1221", "      11",
];
// (as the X server was last told it: a step that is refused moves nothing here. `person`: whose step that was)
let pointer = { x: W >> 1, y: H >> 1, mask: 0, person: false };

/** Whatever button is down is let go, where the pointer is. */
async function letGo(): Promise<void> {
  if (!pointer.mask) return;
  pointer = { ...pointer, mask: 0 };
  await current?.rfb.pointer(0, pointer.x, pointer.y).catch(() => {});
}

/** The screen as RGB, with the pointer on it. */
function pixels(r: Rfb): Uint8Array {
  const n = r.w * r.h, rgb = new Uint8Array(n * 3), fb = r.fb;
  for (let i = 0, o = 0; i < n; i++, o += 3) (rgb[o] = fb[i * 4 + 2], rgb[o + 1] = fb[i * 4 + 1], rgb[o + 2] = fb[i * 4]);
  ARROW.forEach((line, dy) => [...line].forEach((c, dx) => {
    const x = pointer.x + dx, y = pointer.y + dy;
    if (c === " " || x >= r.w || y >= r.h) return;
    rgb.fill(c === "1" ? 20 : 250, (y * r.w + x) * 3, (y * r.w + x) * 3 + 3);
  }));
  return rgb;
}

let frame: { n: number; jpeg: string; w: number; h: number; url: string; title: string; down?: string } = { n: 0, jpeg: "", w: W, h: H, url: "", title: "" };
let waiters: (() => void)[] = [];
let watched = 0, wanted = Date.now(), made = 0, making: Promise<void> | undefined, again = false, stepped = 0;
let madeBy: Rfb | undefined, madeOf = -1; // which screen the newest picture is of, and after which of its updates
const show = () => waiters.splice(0).forEach((f) => f());

/** A new picture for whoever watches: at most ten a second (one, for a small change of its own), the newest screen each time. */
function changed(r: Rfb): void {
  if (Date.now() - watched > 30_000) return; // (nobody watches: no picture is made, and the screen is asked for no more)
  r.ask();
  if (making) return void (again = true);
  making = (async () => {
    // (what changes a little on its own, a caret that blinks, a spinner, is shown once a second; anything else, and
    // whatever follows a step, at once)
    const small = r.area < r.w * r.h / 100 && Date.now() - stepped > 2000;
    await later(Math.max(0, made + (small ? 1000 : 100) - Date.now()));
    made = Date.now();
    try {
      const of = r.updates, picture = (r.area = 0, await jpeg(pixels(r), r.w, r.h, 60));
      (madeBy = r, madeOf = of);
      frame = { n: frame.n + 1, jpeg: b64(picture), w: r.w, h: r.h, url: "", title: "" };
      show();
    } catch (e) {
      console.error(`io-screen: ${(e as Error).message}`);
    }
  })().finally(() => {
    making = undefined;
    if (again) (again = false, changed(r));
  });
}

/** After a step, a picture within 300 ms, whether the screen changed or not. */
function after(d: Desktop): void {
  const before = frame.n;
  d.rfb.ask();
  setTimeout(() => frame.n === before && current === d && changed(d.rfb), 300);
}

// ---- what the agent is told of the desktop as text: its windows, and what the active one shows (look.py) ----
type Item = { n: number; role: string; name: string; x: number; y: number };
let items: Item[] = [];

async function look(d: Desktop): Promise<{ windows: unknown[]; items: Item[]; text: string }> {
  const p = new Deno.Command("python3", { args: ["-I", LOOK], clearEnv: true, env: d.env, stdin: "null", stdout: "piped", stderr: "piped" }).spawn();
  const late = setTimeout(() => {
    try {
      p.kill("SIGKILL");
    } catch { /* ended */ }
  }, 15_000);
  const out = await p.output().finally(() => clearTimeout(late));
  let read: { windows?: unknown[]; items?: { role: string; name: string; x: number; y: number }[]; text?: string };
  try {
    read = JSON.parse(dec.decode(out.stdout));
  } catch {
    throw new Error(`the desktop could not be read as text: ${dec.decode(out.stderr).trim().split("\n").pop()?.slice(0, 200) || "no answer"}`);
  }
  items = (read.items ?? []).slice(0, 300).map((i, k) => ({ n: k + 1, role: String(i.role).slice(0, 40), name: String(i.name ?? "").slice(0, 120), x: +i.x | 0, y: +i.y | 0 }));
  return { windows: (read.windows ?? []).slice(0, 40), items, text: String(read.text ?? "").slice(0, 12_000) };
}

// ---- apps: the browser, the terminal and the files, or any program of the machine's, as desk ----
const APPS: Record<string, string> = { browser: "firefox-esr", firefox: "firefox-esr", terminal: "lxterminal", files: "pcmanfm" };

async function open(d: Desktop, app: string, url: string, step: () => void): Promise<string> {
  const cmd = APPS[app] ?? app;
  if (!/^[a-z0-9][a-z0-9.+_-]{0,63}$/i.test(cmd) || !await onPath(cmd)) throw new Error(`there is no app "${app.slice(0, 64)}" in the workspace`);
  if (url && !/^(https?:\/\/|about:)\S{1,2000}$/i.test(url) && !/^[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(url)) throw new Error("an address begins with http:// or https://");
  const address = url && !/^[a-z]+:/i.test(url) ? `https://${url}` : url;
  step();
  if (cmd === "firefox-esr") {
    const profile = `${HOME}/.io/browser`;
    await Deno.mkdir(profile, { recursive: true, mode: 0o700 });
    const running = d.browser && !await Promise.race([d.browser.status.then(() => true), later(0).then(() => false)]);
    // (one that runs is handed the address, and opens it in a tab of its own)
    const p = program(cmd, ["--profile", profile, ...(running && address ? ["--new-tab"] : []), ...(address ? [address] : [])], d.env);
    if (!running) (d.browser = p, d.programs.push(p));
    return address ? `opened ${address} in the browser` : "opened the browser";
  }
  d.programs.push(program(cmd, [], d.env));
  return `opened ${app}`;
}

// ---- the service: the person's socket and the agent's, each its own ----
// While the person holds the desktop (they took it, or did something on it), the agent waits: it neither acts nor
// sees, and its calls are answered with a sentence saying so, until the person hands it back, or has neither touched
// it nor looked at it for a minute (`--hold`, in ms). Taking it is one step, and counted: `taken` goes up with
// everything the person does. An agent's call notes the count as it comes in; from then on each step it would take,
// and each thing it would be told, is let through only while the count is still that one and nobody holds the
// desktop. So what the agent was in the middle of when the person took the desktop does not go on, and tells the
// agent nothing of it.
let held = 0, taken = 0, over: ReturnType<typeof setTimeout> | undefined;
/** The desktop is the person's for a minute from now. When that is over, a button they left down is let go: the agent's next step is no drag of theirs. */
function hold(): void {
  held = Date.now() + HOLD;
  clearTimeout(over);
  over = setTimeout(() => void (Date.now() >= held && pointer.person && letGo()), HOLD + 20);
  Deno.unrefTimer(over);
}
const HELD = "the person has taken over the desktop; wait until they hand it back, then look again";
class Held extends Error {}
const json = (v: unknown, status = 200) => Response.json(v, { status });
const BUTTONS: Record<string, number> = { "1": 1, "2": 2, "3": 4, left: 1, middle: 2, right: 4 };
const clamp = (v: unknown, most: number) => Math.max(0, Math.min(most - 1, Math.round(Number(v)) || 0));

/** A step on the desktop (`person`: theirs, or the agent's), as RFB events: each one is sent only while `still` lets it. */
async function input(d: Desktop, b: Record<string, unknown>, still: () => void, person: boolean): Promise<void> {
  const r = d.rfb, send = async (f: () => Promise<unknown>) => (still(), await f());
  if (["click", "move", "down", "up", "scroll"].includes(String(b.type))) {
    // (at a place, or on thing n of the agent's last look)
    const item = b.n === undefined ? undefined : items.find((i) => i.n === Number(b.n));
    if (b.n !== undefined && !item) throw new Error(`there is no thing ${String(b.n).slice(0, 10)} in the last look: look again`);
    const x = clamp(item?.x ?? b.x ?? pointer.x, r.w), y = clamp(item?.y ?? b.y ?? pointer.y, r.h), button = BUTTONS[String(b.button ?? 1)] ?? 1;
    // (where the pointer is and what is down change with the event that is sent, and only then: a step that is refused
    // leaves the place where a button is let go as it was, and one cut off after its press leaves the press on record)
    const point = (mask: () => number) => send(() => (pointer = { x, y, mask: mask(), person }, r.pointer(pointer.mask, x, y)));
    const press = (which: number) => point(() => pointer.mask | which), lift = (which: number) => point(() => pointer.mask & ~which);
    // (a button the other one left down is not carried along: a hold that ran out this very moment)
    if (pointer.mask && pointer.person !== person) await send(letGo);
    await point(() => pointer.mask);
    if (b.type === "down") await press(button);
    else if (b.type === "up") await lift(button);
    else if (b.type === "click") {
      // Give the X server / dock (tint2) a brief moment to process hover and press before release.
      await later(20);
      for (let i = 0; i < (b.double === true ? 2 : 1); i++) {
        await press(button);
        await later(35);
        await lift(button);
        if (b.double === true && i === 0) await later(50);
      }
    } else if (b.type === "scroll") {
      // a notch is 100 (as a mouse's wheel says in a browser): down is the wheel's fifth button, up its fourth
      const dy = Math.round(Number(b.dy) || 0), notches = Math.min(15, Math.max(dy ? 1 : 0, Math.round(Math.abs(dy) / 100)));
      for (let i = 0; i < notches; i++) {
        await press(dy > 0 ? 16 : 8);
        await lift(dy > 0 ? 16 : 8);
      }
    }
  } else if (b.type === "key") {
    const syms = keysOf(String(b.key ?? ""));
    if (!syms) throw new Error(`there is no key "${String(b.key ?? "").slice(0, 40)}"`);
    for (const s of syms) await send(() => r.key(true, s));
    for (const s of [...syms].reverse()) await send(() => r.key(false, s));
  } else if (b.type === "text") {
    for (const s of pastedKeys(String(b.text ?? ""))) {
      await send(() => r.key(true, s));
      await send(() => r.key(false, s));
    }
  } else throw new Error("not a step");
  stepped = Date.now();
  after(d);
}

export async function serve(req: Request, person: boolean): Promise<Response> {
  // A person's call carries the person's token. Where the service was given none, that is nobody's call: it used to
  // be anybody's, and every caller at that socket was taken for the person.
  const token = person ? personToken() : undefined;
  if (person && (token === undefined || !sameToken(req.headers.get("authorization"), `Bearer ${token}`))) return new Response("no", { status: 401 });
  const url = new URL(req.url), mine = taken;
  // (asked when an agent's call comes in, before each step it takes, and before it is told anything)
  const still = () => {
    if (!person && (taken !== mine || Date.now() < held)) throw new Held(HELD);
  };
  // a person who still looks at what they took keeps it: their minute counts from their last look as from their last step
  const looked = () => {
    if (person && Date.now() < held) hold();
  };
  try {
    still();
    if (person && url.pathname === "/frame") {
      watched = Date.now();
      looked();
      const after = Number(url.searchParams.get("after") ?? -1);
      const d = await up().catch(() => undefined);
      // (a screen that has changed since its last picture is shown now; one that cannot start is said, as a picture of
      // its own, newer than any the box was sent)
      if (d && d.rfb.updates && (madeBy !== d.rfb || madeOf !== d.rfb.updates)) changed(d.rfb);
      else if (d) d.rfb.ask();
      else if (down && frame.down !== down) (frame = { n: frame.n + 1, jpeg: "", w: W, h: H, url: "", title: "", down }, show());
      if (frame.n <= after) {
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(() => (waiters = waiters.filter((f) => f !== r), r()), 25_000);
        });
      }
      looked();
      return frame.n > after ? json(frame) : new Response(null, { status: 204 });
    }
    if (req.method === "POST" && url.pathname === "/input") {
      const b = await req.json();
      if (person) {
        // the person hands the desktop back, or does something on it: then it is theirs, from this step on
        if (b?.type === "release") {
          held = 0;
          clearTimeout(over);
          over = undefined;
          // (a button they still held is let go: the desktop is handed back as it rests)
          await letGo();
          return json({ ok: true });
        }
        if (b?.type === "letgo") {
          // (nobody did anything: whose the desktop is stays as it is)
          if (pointer.person) await letGo();
          return json({ ok: true });
        }
        hold();
        taken++;
        // (what the agent had down is let go where it was, before the person's own step)
        if (!pointer.person) await letGo();
        // A release can arrive while we wait for the pointer. Only acknowledge a hold that still stands.
        if (b?.type === "take") return json({ ok: true, granted: Date.now() < held });
      }
      await input(await up(), b ?? {}, still, person);
      still();
      return json({ ok: true });
    }
    if (person) return new Response("not found", { status: 404 });
    if (url.pathname === "/shot") {
      const d = await up();
      d.rfb.ask();
      const before = d.rfb.updates;
      for (let i = 0; i < 6 && d.rfb.updates === before; i++) await later(50); // (what changed a moment ago, first)
      const picture = await jpeg(pixels(d.rfb), d.rfb.w, d.rfb.h, 75);
      still();
      return json({ jpeg: b64(picture), w: d.rfb.w, h: d.rfb.h });
    }
    if (url.pathname === "/look") {
      const seen = await look(await up());
      still();
      return json(seen);
    }
    if (req.method === "POST" && url.pathname === "/open") {
      const b = await req.json(), d = await up();
      const said = await open(d, String(b?.app ?? ""), String(b?.url ?? ""), still);
      after(d);
      return json({ ok: true, said });
    }
    return new Response("not found", { status: 404 });
  } catch (e) {
    if (e instanceof Unstartable) return json({ error: `the desktop cannot start (${e.word}): ${e.message}` }, 503);
    return json({ error: (e as Error).message }, e instanceof Held ? 409 : 400);
  }
}

if (import.meta.main) {
  if (!PERSON_SOCK.startsWith("/") || !AGENT_SOCK.startsWith("/")) throw new Error("usage: screen.ts --person <socket> --agent <socket>");
  // (said at its start, where the door reads it, and not by every one of the person's calls being refused later)
  if (personToken() === undefined) {
    console.error("io-screen: the person's token was not given (IO_PERSON_TOKEN): nobody could be told from the person, so this service does not start");
    Deno.exit(1);
  }
  // The desktop is ended when nobody has watched it, the agent has not called and nobody holds it, for a while.
  setInterval(() => {
    if (desktop && !ending && Date.now() >= held && Date.now() - Math.max(wanted, watched) > IDLE) void end("not wanted");
  }, Math.min(15_000, IDLE));

  // When the machine runs short of memory, the desktop's programs are the first its kernel ends: this service's mark,
  // which every program it starts takes on (a user may raise its own; the runtime does not open /proc to it itself).
  await new Deno.Command("/bin/sh", { args: ["-c", "echo 500 > /proc/$PPID/oom_score_adj"], clearEnv: true, stdout: "null", stderr: "null" }).output().catch(() => {});
  for (const s of [PERSON_SOCK, AGENT_SOCK]) await Deno.remove(s).catch(() => {});
  // Told to stop (by the guest agent, or a test): the desktop's programs end with this service, and are never left
  // running after it with nobody to end them.
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    Deno.addSignalListener(sig, () => void end("this service was told to stop").catch(() => {}).finally(() => Deno.exit(0)));
  }
  let listening = 0;
  const listened = async (path: string, mode: number) => {
    await Deno.chmod(path, mode);
    if (++listening === 2) console.log(`io-screen: unix:${PERSON_SOCK}`);
  };
  // (the person's: desk's own folder, opened only by Io's agent for the door; the agent's: its folder's group is the
  // person's own agent's, and the socket is that group's to call)
  Deno.serve({ path: PERSON_SOCK, onListen: () => void listened(PERSON_SOCK, 0o600) }, (req) => serve(req, true));
  Deno.serve({ path: AGENT_SOCK, onListen: () => void listened(AGENT_SOCK, 0o660) }, (req) => serve(req, false));
}
