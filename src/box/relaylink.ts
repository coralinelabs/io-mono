import { unb64 } from "../core/bytes.ts";
// The box's side of the relay: keep a control socket open, prove the daemon's key once per connection, and open a
// fresh socket for every dial the relay tells of. The relay is dialed again, after a pause that grows, until stopped.
// A relay is trusted to carry and for nothing else: whatever it sends is read as one of three small exact messages
// before anything is done with it, and anything else ends that link (which is dialed again), never the box.
import { KEEPALIVE, openSocket, type Pipe, socketPipe, takeEarly } from "../core/channel.ts";
import type { Socket } from "../core/ws.ts";
import { type BoxPublic, ID, type Identity, sign } from "../core/keys.ts";
import { acceptText, relayText } from "../relay/proof.ts";

export function wsUrl(relay: string): string {
  return relay.replace(/^http/, "ws").replace(/\/$/, "");
}

/** How many of a control connection's dials are being taken at once (a socket each, until it is open), and how many more wait their turn. */
const TAKING = 16, WAITING = 256;
/** How long a relay has, from the connection, to say that the box is reachable through it. */
const READY_MS = 20_000;

/** A relay's message, if it is one: exactly `{challenge}`, `{ready: true}` or `{incoming, m1}`. */
function said(data: unknown): { challenge: string } | { ready: true } | { incoming: string; m1: Uint8Array } | undefined {
  try {
    if (typeof data !== "string" || data.length > 24_576) return undefined;
    const m = JSON.parse(data), fields = m && typeof m === "object" && !Array.isArray(m) ? Object.keys(m).join() : "";
    if (fields === "challenge" && typeof m.challenge === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(m.challenge)) return m;
    if (fields === "ready" && m.ready === true) return m;
    // (a dial's name goes into an address: it is an id, and nothing else gets there)
    if (Object.keys(m ?? {}).length === 2 && typeof m.incoming === "string" && ID.test(m.incoming) &&
      typeof m.m1 === "string" && m.m1.length <= 22_000) {
      const m1 = unb64(m.m1);
      if (m1.length <= 16 << 10) return { incoming: m.incoming, m1 };
    }
  } catch { /* not JSON */ }
  return undefined;
}

/**
 * `me`: the daemon's own key; `box`: the box's public record (the computer's key vouching for the daemon's); `id`: its
 * id; `serve`: what is done with each connection a caller dialed (its first message is already waiting in the pipe).
 */
export function linkRelay(
  relay: string,
  me: Identity,
  box: BoxPublic,
  id: string,
  serve: (pipe: Pipe, m1: Uint8Array) => Promise<void>,
  log: (msg: string) => void = () => {},
  allowM1?: (m1: Uint8Array) => Promise<boolean> | boolean,
): { stop(): void } {
  // what the box signs names the relay it is at, by the name in the relay's address: its word is good at no other
  const base = wsUrl(relay), host = new URL(relay.replace(/^ws/, "http")).host;
  let stopped = false, ws: Socket | undefined, wait = 1000, wake = () => {};
  // Dials are taken so many at a time, the rest waiting their turn: however many a relay announces at once, the box
  // opens a few sockets, and from the open socket on the daemon counts for itself.
  // What a control connection announced is that connection's, and ends with it, so that nothing it left behind
  // stands before the next connection's dials (each has fifteen seconds at the relay): the dials still waiting their
  // turn are dropped, and the sockets being opened are left to finish by themselves, each within the time a socket
  // has to open (one that does open is a caller's like any other), outside the next connection's count. `opening`
  // counts those of every connection, and `next` is the turn of the connection that is there now: a relay that keeps
  // dropping its connection has at most twice a connection's sockets being opened, never sixteen more each time.
  let opening = 0, next = () => {};
  const take = async ({ incoming: session, m1 }: { incoming: string; m1: Uint8Array }) => {
    if (m1.length === 0) return;
    if (allowM1 && !await allowM1(m1)) return;
    if (stopped) return;
    const sig = await sign(me, "relay accept", acceptText(host, id, session));
    const socket = await openSocket(`${base}/a/${id}/${session}`);
    if (stopped) return socket.close();
    socket.send(JSON.stringify({ sig }));
    const pipe = socketPipe(socket, { keepalive: true });
    if (stopped) return pipe.close();
    void (async () => await serve(pipe, m1))().catch((e) => log(`a connection ended badly: ${e?.message ?? e}`));
  };
  const run = async () => {
    while (!stopped) {
      try {
        const s = ws = await openSocket(`${base}/box/${id}`);
        if (stopped) s.close();
        // this connection's own: the dials waiting their turn, how many are being taken, and whether it is still there
        const waiting: { incoming: string; m1: Uint8Array }[] = [];
        let taking = 0, live = true, done!: () => void;
        next = () => {
          while (!stopped && live && taking < TAKING && opening < 2 * TAKING && waiting.length) {
            taking++, opening++;
            // (a dial that cannot be taken is gone, or was taken: that is the relay's affair)
            void take(waiting.shift()!).catch(() => {}).finally(() => (taking--, opening--, next()));
          }
        };
        const closed = new Promise<void>((resolve) => done = resolve);
        const gone = () => (live = false, waiting.length = 0, done());
        s.addEventListener("close", () => gone());
        // (a dead link does not answer a close either: this does not wait for the close to be confirmed)
        const end = (code: number, why: string) => {
          s.onmessage = null;
          try {
            s.close(code, why);
          } catch { /* closing already */ }
          gone();
        };
        // the relay answers pings; a control socket that goes quiet is gone, whatever its state says: dial again
        let heard = Date.now(), state: "new" | "proving" | "ready" = "new";
        const beat = setInterval(() => {
          if (Date.now() - heard > KEEPALIVE.deadAfterMs) return end(4408, "relay silent");
          if (s.readyState === WebSocket.OPEN) s.send("ping");
        }, KEEPALIVE.everyMs);
        // ...and one that answers pings and never says the box is reachable is no use either
        const unready = setTimeout(() => end(4408, "relay not ready"), READY_MS);
        closed.then(() => (clearInterval(beat), clearTimeout(unready)));
        // a challenge, then ready, then dials: in that order, each as it is spelled, or this is not the relay's protocol
        const onMessage = async (ev: MessageEvent) => {
          heard = Date.now();
          if (ev.data === "pong") return;
          const m = said(ev.data);
          if (m && "challenge" in m && state === "new") {
            state = "proving";
            s.send(JSON.stringify({ box, sig: await sign(me, "relay", relayText(host, m.challenge)) }));
          } else if (m && "ready" in m && state === "proving") {
            state = "ready";
            clearTimeout(unready);
            wait = 1000;
            log(`reachable through ${relay}`);
          } else if (m && "incoming" in m && state === "ready") {
            if (waiting.length < WAITING) waiting.push(m);
            next();
          } else end(4400, "not the relay protocol");
        };
        // each message within its own bounds: whatever goes wrong with one ends this link, and nothing else
        const hear = (ev: MessageEvent) => void onMessage(ev).catch(() => end(4400, "not the relay protocol"));
        s.onmessage = hear;
        for (const ev of takeEarly(s)) hear(ev);
        await closed;
      } catch { /* relay unreachable */ }
      if (stopped) break;
      log(`relay connection lost; retrying in ${wait / 1000}s`);
      await new Promise<void>((r) => {
        const t = setTimeout(r, wait);
        wake = () => (clearTimeout(t), r());
      });
      wait = Math.min(wait * 2, 60_000);
    }
  };
  void run();
  return {
    stop() {
      stopped = true;
      ws?.close();
      wake();
    },
  };
}
