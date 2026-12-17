// The computer's own socket: how the console (io pair, io devices, setup) reaches the daemon. A Unix socket in the
// daemon's folder, open to the person's account and nothing else: "at the computer" means "can open this file", which
// the operating system decides. A program in the sandbox, another account, a page in a browser or a forwarder from
// outside cannot (none of them has the file), and the computer's own key is admitted nowhere else. Over it runs the
// same channel as everywhere: this file only turns a stream of bytes into a pipe of messages.
import { unb64 } from "../core/bytes.ts";
import { SIZE } from "../core/suite.ts";
import type { Pipe } from "../core/channel.ts";

export function consoleContext(channel: string, rootFp: Uint8Array, box: string) {
  return { channelKey: unb64(channel, SIZE.hash), rootFp, slot: unb64(box, SIZE.id), role: "console" as const };
}

/** What a pipe holds of messages nobody has taken yet, at most (the channel above it counts end to end as well). */
const HELD = 16 << 20;

/** A connection as a pipe: each message is its length (4 bytes) and its bytes. */
export function streamPipe(conn: Deno.Conn): Pipe {
  const queue: Uint8Array[] = [], waiting: ((v: Uint8Array | null) => void)[] = [];
  let closed = false, writing: Promise<unknown> = Promise.resolve(), pending = 0, held = 0;
  const end = () => {
    if (closed) return;
    closed = true;
    try {
      conn.close();
    } catch { /* closed already */ }
    for (const w of waiting.splice(0)) w(null);
  };
  (async () => {
    const exactly = async (n: number): Promise<Uint8Array | null> => {
      const out = new Uint8Array(n);
      for (let at = 0; at < n;) {
        const r = await conn.read(out.subarray(at));
        if (r === null) return null;
        at += r;
      }
      return out;
    };
    try {
      for (;;) {
        const head = await exactly(4);
        if (!head) break;
        const len = new DataView(head.buffer).getUint32(0);
        if (len > 65535) break; // no message of the channel is larger: this is not one
        const data = await exactly(len);
        if (!data) break;
        const w = waiting.shift();
        if (w) w(data);
        else if (queue.push(data), (held += len) > HELD) break; // nobody is reading
      }
    } catch { /* gone */ }
    end();
  })();
  return {
    send: (d) => {
      if (closed) return;
      const framed = new Uint8Array(4 + d.length);
      new DataView(framed.buffer).setUint32(0, d.length);
      framed.set(d, 4);
      pending += framed.length;
      writing = writing.then(async () => {
        for (let at = 0; at < framed.length;) at += await conn.write(framed.subarray(at));
        pending -= framed.length;
      }).catch(end);
    },
    buffered: () => pending,
    next: () => queue.length ? Promise.resolve((held -= queue[0].length, queue.shift()!)) : closed ? Promise.resolve(null) : new Promise((r) => waiting.push(r)),
    // (after what was already given to send; a peer that takes none of it is not waited on for long)
    close: () => {
      const late = setTimeout(end, 5000);
      void writing.then(end, end).finally(() => clearTimeout(late));
    },
  };
}

/** How many may be at the computer's socket at once: the console is one person. */
const CONSOLES = 16;

/**
 * Listens on the computer's own socket (a socket left there is replaced) and hands each connection to `serve` as a
 * pipe. Returns once it listens; a failure to listen at first is an error, later ones are tried again.
 */
export async function consoleListen(path: string, serve: (pipe: Pipe) => Promise<unknown>): Promise<void> {
  await Deno.remove(path).catch(() => {});
  let listener = Deno.listen({ transport: "unix", path });
  await Deno.chmod(path, 0o600);
  let open = 0;
  (async () => {
    for (;;) {
      try {
        for await (const conn of listener) {
          if (open >= CONSOLES) {
            conn.close();
            continue;
          }
          open++;
          serve(streamPipe(conn)).catch(() => {}).finally(() => open--);
        }
      } catch (e) {
        console.error(`io: the computer's own socket: ${(e as Error).message}; listening again`);
      }
      await new Promise((r) => setTimeout(r, 1000));
      try {
        await Deno.remove(path).catch(() => {});
        listener = Deno.listen({ transport: "unix", path });
        await Deno.chmod(path, 0o600);
      } catch { /* tried again in a second */ }
    }
  })();
}

/** Reaches the daemon at the computer's own socket. */
export async function consoleDial(path: string): Promise<Pipe> {
  return streamPipe(await Deno.connect({ transport: "unix", path }));
}
