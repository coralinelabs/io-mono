// What the daemon reaches inside the sandbox on a member's behalf: its files, a terminal, its desktop (to watch, and
// to take over). The door keeps those programs running and says where each listens now (through whoever follows it);
// the daemon only carries. A program that has no address at the moment is not waited for: that is said at once.
// Everything goes through an attachment (sandbox.ts): deadlines, caps, and an end to all of it when the address changes.
import { utf8 } from "../core/bytes.ts";
import { type FromBox, SCREEN_DOWN, type ScreenInput, type ToBox } from "../core/wire.ts";
import { filesOverHttp } from "./files.ts";

/** The sandbox's shared folder, by its name inside (src/door/sandbox.ts has it for the door). */
export const SHARED = "/shared";
import type { Port } from "./gate.ts";
import { Attachment, clip, type Socket, titled, TooLarge, whole } from "./sandbox.ts";
import { pause } from "./wait.ts";

/** Terminals one connection may have open, and what may wait: input typed before a terminal is open, clicks and keys for the desktop. */
const TERMS = 8, EARLY = 64, INPUTS = 64;
/** The largest piece of output a terminal may send at once; more ends that terminal (the connection stays). */
const TERM_MAX = 8 << 20;
/** ...and the largest piece of it that goes to a device at once, in characters: a size a device always accepts. */
const PIECE = 1 << 16;
/** The size of one step for the desktop as it is passed on. (What the wire admits comes to less: 4,096 characters of text, six bytes each at most.) */
const STEP = 32 << 10;

const words = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 200);

/** A person's step on the desktop, made anew from the fields its kind has: whatever else came with it goes no further. */
function step(i: ScreenInput): ScreenInput {
  if (i.type === "click" || i.type === "move" || i.type === "down" || i.type === "up") return { type: i.type, x: i.x, y: i.y, ...(i.button ? { button: i.button } : {}) };
  if (i.type === "scroll") return { type: i.type, x: i.x, y: i.y, dy: i.dy };
  if (i.type === "key") return { type: i.type, key: i.key };
  return i.type === "text" ? { type: i.type, text: i.text } : i.type === "take" ? { type: "take" } : { type: "release" };
}

interface Terminal {
  sock?: Socket; // once it is open
  early: string[]; // input typed before that, in order
  end(why: string): void;
}

export class Inside {
  #at = new Map<string, Attachment>(); // each program's attachment, by the name the door knows it by
  #waiting = new Map<string, Set<() => void>>(); // whoever waits for a program to have an address
  #terms = new Map<Port, Map<number, Terminal>>();
  #inputs = new Map<Port, { last: Promise<unknown>; waiting: number }>();
  #takes = new WeakMap<Port, number>();
  /** The connection currently holding desktop control, with listeners to drop ownership when it leaves or the desktop restarts. */
  #desktopOwner?: { port: Port; at: Attachment; left: () => void; ended: () => void };
  #controlChain: Promise<unknown> = Promise.resolve();
  /** The connections with a button down on the desktop, each with its one listener for its leaving or the desktop ending. */
  #pressed = new Map<Port, { at: Attachment; buttons: Set<number>; left: () => void; ended: () => void }>();
  #watching = new Map<Port, () => void>(); // the connections that watch the desktop, each with its one listener for its leaving
  #frame?: Extract<FromBox, { t: "screen" }>; // the newest picture, for a device that starts watching
  #polling = false;
  #closed = new AbortController();

  /** The door says where a sandbox program listens now (nothing: not at the moment). What was open at its old address ends. */
  at(name: string, url: string | undefined): void {
    const was = this.#at.get(name);
    if (was?.url === url) return;
    was?.end();
    this.#at.delete(name);
    if (name === "screen") this.#frame = undefined; // (the old desktop's picture is not the first one shown of the new)
    try {
      if (url) this.#at.set(name, new Attachment(name, url));
    } catch { /* not an address: as good as none */ }
    for (const look of [...this.#waiting.get(name) ?? []]) look();
  }

  /** The program, to ask something of it now. One that has no address at the moment fails at once, with a sentence. */
  program(name: string): Attachment {
    const at = this.#at.get(name);
    if (!at) throw new Error(`${titled(name)} is not running at the moment`);
    return at;
  }

  /**
   * A program's address, as soon as the door has one for it (for whoever attaches to it by itself: a harness). It is
   * waited for `ms`, not for ever without a word: then this fails with the sentence that says it is not there.
   * `not`: an address that is over (the program it led to was ended): only another is taken.
   */
  address(name: string, ms: number, not?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const waiting = this.#waiting.get(name) ?? new Set(), late = setTimeout(() => (waiting.delete(look), reject(new Error(`${titled(name)} is not running at the moment`))), ms);
      const look = () => {
        const at = this.#at.get(name);
        if (at && at.url !== not) (clearTimeout(late), waiting.delete(look), resolve(at.url));
      };
      this.#waiting.set(name, waiting.add(look));
      look();
    });
  }

  /** A member's file request, passed to the files service. */
  files(m: Extract<ToBox, { t: "files" }>): Promise<unknown> {
    return filesOverHttp(this.program("files"), m.op, m.path, m.text, m.rev, m.offset, m.len);
  }

  /**
   * A file request of an agent beside the person's own: another box's that was invited here, or ours that visits
   * other boxes (it reads the folder itself, and writes this way). The shared folder is what such an agent has of
   * the sandbox, and all it has. It is passed to the files service that runs for that folder alone (an account of
   * the sandbox that is shown nothing else), which writes files of text and makes folders, and no link. What is
   * asked outside the folder is refused here already, by the path as it is spelled: a path with a step back or an
   * empty step is none of the folder's, whatever it would come to, and neither is one more than 32 steps down
   * (the service says the same: a path is not a way to make folders without end).
   */
  shared(m: Pick<Extract<ToBox, { t: "files" }>, "op" | "path" | "text" | "rev">, who = "a guest"): Promise<unknown> {
    try {
      this.sharedPath(m.path, who);
    } catch (e) {
      return Promise.reject(e);
    }
    return filesOverHttp(this.program("shared"), m.op, m.path, m.text, m.rev);
  }

  /** Whether a path is one in the shared folder, by its spelling: said in plain words when it is not. */
  sharedPath(path: unknown, who = "a guest"): void {
    const steps = typeof path === "string" && path.length <= 4096 && (path === SHARED || path.startsWith(`${SHARED}/`)) ? path.slice(SHARED.length + 1).split("/") : undefined;
    if (!steps || steps.length > 32 || (path !== SHARED && steps.some((s) => s === "" || s === "." || s === ".."))) {
      throw new Error(`${who} has the shared folder (${SHARED}) and the conversation, nothing else`);
    }
  }

  /**
   * A member's terminal in the sandbox: the box carries the stream to the terminal service and back, a piece at a
   * time, each when the device has taken what went before it (so a program that prints without end waits in the
   * sandbox, and the device's connection is never run over).
   */
  term(port: Port, m: Extract<ToBox, { t: "term" }>): void {
    const mine = this.#terms.get(port) ?? new Map<number, Terminal>(), id = m.id, has = mine.get(id);
    if (m.op === "in") {
      if (has?.sock) has.sock.send(m.data).catch(() => {});
      else if (has && has.early.length < EARLY) has.early.push(m.data);
      return;
    }
    if (m.op === "close") return has?.end("closed");
    // (a second one under a number in use is refused as itself: the terminal that has the number is not ended for it)
    if (has) return port.send({ t: "error", message: "that terminal is open already" });
    if (mine.size >= TERMS) return port.send({ t: "term", id, closed: "too many terminals" });
    const t: Terminal = {
      early: [],
      end: (why) => {
        if (mine.get(id) !== t) return;
        mine.delete(id);
        if (!mine.size) this.#terms.delete(port);
        port.gone.removeEventListener("abort", left);
        t.sock?.close();
        port.send({ t: "term", id, closed: why.slice(0, 200) });
      },
    };
    const left = () => t.end("disconnected");
    this.#terms.set(port, mine.set(id, t));
    port.gone.addEventListener("abort", left);
    void (async () => {
      const at = this.program("term"), q = new URLSearchParams({ token: at.token });
      if (m.cmd !== undefined) q.set("cmd", m.cmd);
      const sock = await at.socket(`/?${q}`);
      if (mine.get(id) !== t) return sock.close(); // closed meanwhile
      t.sock = sock;
      for (const typed of t.early.splice(0)) sock.send(typed).catch(() => {});
      for (let out = await sock.next(TERM_MAX); out !== null; out = await sock.next(TERM_MAX)) {
        // In pieces, each cut between two characters, and each waiting its own turn: one piece is on its way at a
        // time, however much the program printed at once and however that grows as it is written (a character can
        // take six bytes), and the program is not read on before the last piece has had its turn.
        for (let from = 0, to = 0; from < out.length && mine.get(id) === t; from = to) {
          const piece = out.slice(from, to = whole(out, from + PIECE));
          await port.slow(() => mine.get(id) === t && port.send({ t: "term", id, data: piece }));
        }
      }
      t.end(sock.reason || "closed"); // (its program's own last word: how it ended)
    })().catch((e) => t.end(e instanceof TooLarge ? "more output than this connection takes" : words(e)));
  }

  /** The workspace's desktop: pictures to the devices that watch it, and a member's clicks and keys when they take it over. */
  screen(port: Port, m: Extract<ToBox, { t: "screen" }>): void {
    if (m.op === "unwatch") return this.#unwatch(port);
    if (port.gone.aborted) return; // (a connection that has ended watches nothing, and has no more steps)
    // (a device watches also while the desktop's service is being started, the first time after what the desktop
    // needs is installed: its pictures come once it is there. A step for a desktop that is not there is said at once.)
    if (m.op !== "input") {
      if (!this.#watching.has(port)) {
        const left = () => this.#unwatch(port);
        port.gone.addEventListener("abort", left, { once: true });
        this.#watching.set(port, left);
      }
      if (this.#frame) port.spare(this.#frame);
      try {
        this.program("screen");
      } catch (e) { // (said at once, as for anything that is not there; its pictures come once it is)
        port.send({ t: "error", message: (e as Error).message });
      }
      return void this.#watch();
    }
    // A take has no request ID on the wire. Count every attempt on this connection, including refusals.
    const take = m.input.type === "take" ? (this.#takes.get(port) ?? 0) + 1 : undefined;
    if (take !== undefined) this.#takes.set(port, take);
    const at = this.program("screen"); // (none at the moment: said at once)
    // In the order they were made: a click lands before the typing that follows it. Only so many wait, each of a
    // size, and each for the desktop that was there when it was made.
    const i = m.input, input = JSON.stringify(step(i)), q = this.#inputs.get(port) ?? { last: Promise.resolve(), waiting: 0 };
    if (utf8.encode(input).length > STEP) return port.send({ t: "error", message: "That is more than the desktop takes at once." });
    if (q.waiting >= INPUTS) return port.send({ t: "error", message: "The desktop is not taking that as fast as it comes." });
    q.waiting++;
    this.#inputs.set(port, q);
    q.last = q.last.then(async () => {
      // what a device that has left still had waiting is let go; and so is what waited for a desktop that has been
      // started again since: a click meant for the old page does not land on the new one
      if (port.gone.aborted || at.ended.aborted) return;
      if (i.type === "take") {
        await this.#controlOp(async () => {
          if (port.gone.aborted || at.ended.aborted) return;
          const owner = this.#owner(at);
          if (owner && owner.port !== port) throw new Error("another device is controlling the desktop");
          this.#own(port, at);
          try {
            const reply = await this.#input(at, input);
            const answer = JSON.parse(new TextDecoder().decode(reply));
            // Older services answer a successful take with just {ok:true}.
            if (answer?.ok !== true || (answer.granted !== undefined && answer.granted !== true)) throw new Error("control was not granted");
            if (port.gone.aborted || at.ended.aborted || !this.#watching.has(port)) {
              this.#disown(port, at);
              if (!at.ended.aborted && !port.gone.aborted) void this.#input(at, '{"type":"release"}').catch(() => {});
              return;
            }
            // An empty frame without 'down' cannot come from the picture feed. Send it reliably to this viewer alone.
            port.send({ t: "screen", n: take!, jpeg: "", w: 1, h: 1, url: "", title: "granted" });
          } catch (e) {
            this.#disown(port, at);
            throw e;
          }
        });
        return;
      }
      if (i.type === "release") {
        await this.#controlOp(async () => {
          if (at.ended.aborted) return;
          const owner = this.#owner(at);
          // A viewer that does not own desktop control must never release another device's hold.
          if (owner && owner.port !== port) {
            this.#lift(port);
            return;
          }
          this.#disown(port, at);
          try {
            await this.#input(at, input);
          } finally {
            this.#lift(port);
          }
        });
        return;
      }
      const owner = this.#owner(at);
      if (owner && owner.port !== port) throw new Error("another device is controlling the desktop");
      const btn = i.type === "down" ? (i.button ?? 1) : undefined;
      const added = btn !== undefined && !(this.#pressed.get(port)?.at === at && this.#pressed.get(port)?.buttons.has(btn));
      if (btn !== undefined) this.#press(port, at, btn);
      try {
        await this.#input(at, input);
      } catch (e) {
        if (added) this.#lift(port, btn);
        throw e;
      }
      if (i.type === "up") this.#lift(port, i.button ?? 1);
    }).catch((e) => port.send({ t: "error", message: `The desktop did not take that: ${words(e)}` })).finally(() => --q.waiting || this.#inputs.delete(port));
  }

  /** Serialize take/release transitions across viewers so two devices never race for desktop ownership. */
  #controlOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#controlChain.then(fn);
    this.#controlChain = run.catch(() => {});
    return run;
  }

  #owner(at: Attachment): { port: Port; at: Attachment; left: () => void; ended: () => void } | undefined {
    const o = this.#desktopOwner;
    if (!o) return undefined;
    if (o.at !== at || o.port.gone.aborted || o.at.ended.aborted) {
      this.#disown(o.port, o.at);
      return undefined;
    }
    return o;
  }

  #own(port: Port, at: Attachment): void {
    const cur = this.#desktopOwner;
    if (cur?.port === port && cur.at === at) return;
    if (cur) this.#disown(cur.port, cur.at);
    const left = () => this.#disown(port, at);
    const ended = () => this.#disown(port, at);
    port.gone.addEventListener("abort", left, { once: true });
    at.ended.addEventListener("abort", ended, { once: true });
    this.#desktopOwner = { port, at, left, ended };
  }

  #disown(port: Port, at?: Attachment): void {
    const cur = this.#desktopOwner;
    if (!cur || cur.port !== port || (at && cur.at !== at)) return;
    cur.port.gone.removeEventListener("abort", cur.left);
    cur.at.ended.removeEventListener("abort", cur.ended);
    this.#desktopOwner = undefined;
  }

  /** One step given to the desktop's service. (Whose it is, is said by the token: the person's own, which the door gives out with the address.) */
  async #input(at: Attachment, body: string): Promise<Uint8Array> {
    const r = await at.call("/input", { method: "POST", headers: { authorization: `Bearer ${at.token}`, "content-type": "application/json" }, body, ms: 10_000, max: 1 << 16 });
    if (r.status !== 200) throw new Error(`it answered ${r.status}`);
    return r.body;
  }

  /**
   * A connection puts a button down. If it leaves before the button is up again, the desktop would go on dragging: its
   * service is told to let go, where the pointer is by its own count. The desktop stays the person's for the rest of
   * their minute all the same: a connection lost for a moment does not hand it back.
   */
  #press(port: Port, at: Attachment, button: number): void {
    const has = this.#pressed.get(port);
    if (has?.at === at) return void has.buttons.add(button);
    this.#lift(port); // (a button on the desktop before this one is no button on this)
    const ended = () => this.#lift(port);
    const left = () => {
      at.ended.removeEventListener("abort", ended);
      this.#pressed.delete(port);
      if (at.ended.aborted) return;
      // (after the step that is on its way, which may be the press itself)
      const last = this.#inputs.get(port)?.last ?? Promise.resolve();
      void last.then(() => at.ended.aborted ? undefined : this.#input(at, '{"type":"letgo"}')).catch(() => {});
    };
    port.gone.addEventListener("abort", left, { once: true });
    at.ended.addEventListener("abort", ended, { once: true });
    this.#pressed.set(port, { at, buttons: new Set([button]), left, ended });
  }

  /** ...and lets that button go (none said: all of them). */
  #lift(port: Port, button?: number): void {
    const has = this.#pressed.get(port);
    if (!has) return;
    if (button !== undefined) has.buttons.delete(button);
    if (button !== undefined && has.buttons.size) return;
    port.gone.removeEventListener("abort", has.left);
    has.at.ended.removeEventListener("abort", has.ended);
    this.#pressed.delete(port);
  }

  /** A connection watches no more (it said so, or it left): its listener goes with it. */
  #unwatch(port: Port): void {
    const owned = this.#desktopOwner?.port === port ? this.#desktopOwner.at : undefined;
    if (owned) {
      this.#disown(port, owned);
      if (!port.gone.aborted && !owned.ended.aborted) {
        void this.#controlOp(async () => {
          if (!owned.ended.aborted) await this.#input(owned, '{"type":"release"}');
        }).catch(() => {});
      }
    }
    const left = this.#watching.get(port);
    if (!left) return;
    port.gone.removeEventListener("abort", left);
    this.#watching.delete(port);
  }

  /** While anyone watches, the newest pictures of the workspace's desktop (long polls), to each device that keeps up. */
  #watch(): void {
    if (this.#polling) return;
    this.#polling = true;
    (async () => {
      let after = 0, from = "";
      while (this.#watching.size) {
        try {
          const at = this.program("screen");
          if (at.url !== from) (from = at.url, after = 0); // the service was started again: its pictures count from one again
          // (it holds the call until there is a new picture, not for ever)
          const r = await at.call(`/frame?after=${after}`, { headers: { authorization: `Bearer ${at.token}` }, ms: 60_000, max: 3 << 20 });
          if (at.ended.aborted) continue; // (it was started again while this came: an answer of the old one's)
          if (r.status === 204) { // none since the last one
            await pause(200, this.#closed.signal);
            continue;
          }
          if (r.status !== 200) throw new Error("no picture");
          const f = JSON.parse(new TextDecoder().decode(r.body));
          // the sandbox chooses every byte of this: a picture is base64 and nothing else (it ends up in a device's page)
          const size = (v: unknown) => Number.isFinite(v) && Number(v) >= 1 ? Math.min(Math.round(Number(v)), 8192) : undefined;
          // (or no picture: a desktop that is not running, and why, in one of the service's two words and no others)
          const down = typeof f?.down === "string" && SCREEN_DOWN.test(f.down) ? f.down as string : undefined;
          if (!(Number.isSafeInteger(f?.n) && f.n >= 0 && typeof f.jpeg === "string" && (down !== undefined ? f.jpeg === "" : /^[A-Za-z0-9+/]+={0,2}$/.test(f.jpeg)))) throw new Error("not a picture");
          after = f.n;
          this.#frame = { t: "screen", n: f.n, jpeg: f.jpeg, w: size(f.w) ?? 1280, h: size(f.h) ?? 800, url: clip(f.url, 2000), title: clip(f.title, 300), ...(down !== undefined ? { down } : {}) };
          for (const port of this.#watching.keys()) port.spare(this.#frame);
        } catch {
          await pause(2000, this.#closed.signal); // the desktop's service is being started (again), or sent something that is no picture
        }
      }
      this.#polling = false;
    })();
  }

  close(): void {
    this.#closed.abort();
    for (const port of [...this.#watching.keys()]) this.#unwatch(port);
    for (const at of this.#at.values()) at.end();
  }
}
