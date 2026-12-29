// An origin of a deployment's trial model (SPEC §18): the program a deployment runs beside the model it lends. It dials
// the service on the deployment's relay (nobody dials it: it opens no port), proves itself with its key, which the
// deployment's file names, and carries each request it is given to the model and the answer back, many at once, each
// answer paced by what its caller takes. It keeps no secret but that key, and reaches the relay and its model only:
// of the model's server it asks the three paths of the model and nothing else, whatever it is sent. It dials again
// when a socket closes, and says when its model does not answer, so that the service gives it nothing meanwhile.
//   deno run --allow-net=<the relay's host>,<the model's host:port> --allow-read=<key file> \
//     --allow-env=HTTP_PROXY,HTTPS_PROXY,ALL_PROXY,http_proxy,https_proxy,all_proxy src/relay/origin.ts \
//     --relay https://<domain>/relay --key <file> --model http://127.0.0.1:30000 [--most 4]
//   deno run --allow-write=<its folder> src/relay/origin.ts --new-key <file>    makes its key, and prints its fingerprint
// (its runbook: deploy/origin.sh, or the unit deploy/io-origin.service)
import { gather } from "../core/bytes.ts";
import { exportSecret, generate, ID, type Identity, importSecret, type Secret, sign } from "../core/keys.ts";
import { dial, type Socket } from "../core/ws.ts";
import { BODY, CREDIT, frame, FRAME, HEADERS, originText, PATHS } from "./trial.ts";

/** An origin's own key: the one its file holds, or a new one that a file can hold. */
export const originKey = (stored?: Secret): Promise<Identity> => stored ? importSecret(stored) : generate({ extractable: true });

export interface OriginOptions {
  /** The relay's address, as a box is given it (https://<domain>/relay, or http://127.0.0.1:<port> on this computer). */
  relay: string;
  /** The origin's stored identity, as `--new-key` writes it. */
  seed: Secret;
  /** The model's address: what `/v1/…` follows. */
  model: string;
  /** How many requests it takes at once. */
  most?: number;
  log?: (line: string) => void;
  /** For a test: how often it asks its model whether it answers, and pings the service (ms). */
  every?: number;
  /** For a test: how long it waits, when stopped, for what it has under way (ms; 30 seconds otherwise). */
  patience?: number;
}

/** How long it waits for a `pong`, for its model's answer to its question, and for what it has under way when stopped. */
const WAITS = { pong: 15_000, health: 10_000, stopping: 30_000, gather: 50, longest: 20 * 60_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const kib = (n: number) => `${(n / 1024).toFixed(1)} KiB`;

/** A request under way: its body as it comes from the service, its fetch, and what of its answer may be sent. */
interface Asked {
  id: number;
  path: string;
  body: ReadableStreamDefaultController<Uint8Array>;
  size: number;
  gone: AbortController;
  credit: number;
  more?: () => void;
  since: number;
}

export interface Origin {
  /** It says `bye`, ends what it has within 30 seconds, and closes. */
  stop(): Promise<void>;
  /** Whether a socket stands and has been proven. */
  readonly connected: boolean;
}

/** Starts an origin: it dials, proves itself, carries, and dials again, until it is stopped. */
export function startOrigin(o: OriginOptions): Origin {
  const log = o.log ?? ((l: string) => console.error(l)), most = o.most ?? 4, every = o.every ?? 30_000;
  const base = o.model.replace(/\/$/, ""), url = `${o.relay.replace(/\/$/, "").replace(/^http/, "ws")}/model/origin`;
  const host = new URL(o.relay).host;
  let stopping = false, connected = false, ready = true, failures = 0, ws: Socket | undefined, ended: (() => void) | undefined;
  const asked = new Map<number, Asked>();
  const key = originKey(o.seed);
  const send = (m: Record<string, unknown>) => {
    try {
      ws?.send(JSON.stringify(m));
    } catch { /* closed: its closing ends what it had */ }
  };

  // Its model, asked every half minute whether it answers: two that go unanswered, and it is not ready.
  const health = async () => {
    const ok = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(WAITS.health) }).then((r) => (void r.body?.cancel(), r.ok), () => false);
    failures = ok ? 0 : failures + 1;
    const now = ok || failures < 2 ? ok || ready : false;
    if (now !== ready) {
      ready = now;
      log(`origin: its model ${ready ? "answers again" : "does not answer"} at ${base}`);
      if (connected) send({ t: "ready", ok: ready });
    }
  };
  const checking = setInterval(() => void health(), every);
  Deno.unrefTimer(checking);

  /** One request: its body as the service sends it, to the model; the answer back, gathered, as credit allows. */
  const carry = async (a: Asked, body: ReadableStream<Uint8Array>, headers: Record<string, string>) => {
    let status = 0, out = 0;
    const late = setTimeout(() => a.gone.abort(), WAITS.longest);
    try {
      const r = await fetch(base + a.path, { method: "POST", headers, body, signal: a.gone.signal, duplex: "half" } as RequestInit);
      status = r.status;
      send({ t: "head", id: a.id, status: r.status, type: r.headers.get("content-type") ?? "application/octet-stream" });
      const reader = r.body?.getReader();
      // A stop ends the answer here too, not only through the signal its fetch was given: Deno's fetch lets go of that
      // at a garbage collection once nothing holds the answer but its body's reader (here once V8 has compiled this),
      // and the model then answered on to its end.
      a.gone.signal.addEventListener("abort", () => void reader?.cancel(a.gone.signal.reason).catch(() => {}), { once: true });
      let parts: Uint8Array[] = [], size = 0, timer: ReturnType<typeof setTimeout> | undefined, sending = Promise.resolve();
      const flush = () => {
        clearTimeout(timer), timer = undefined;
        const piece = gather(parts);
        parts = [], size = 0;
        out += piece.length;
        sending = sending.then(() => pass(a, piece));
        return sending;
      };
      for (let p = await reader?.read(); p && !p.done; p = await reader!.read()) {
        parts.push(p.value), size += p.value.length;
        if (size >= FRAME) await flush(); // (what is sent waits for credit: so does what is read after it)
        else timer ??= setTimeout(() => void flush(), WAITS.gather);
      }
      if (size) await flush();
      await sending;
      if (!a.gone.signal.aborted) send({ t: "end", id: a.id });
    } catch (e) {
      if (!a.gone.signal.aborted) send({ t: "end", id: a.id, error: String((e as Error).message ?? e).slice(0, 300) });
    } finally {
      clearTimeout(late);
      asked.delete(a.id);
      log(`origin: #${a.id} POST ${a.path} ${status || "-"}${a.gone.signal.aborted ? " (stopped)" : ""} in ${((Date.now() - a.since) / 1000).toFixed(1)} s (${kib(a.size)} asked, ${kib(out)} answered)`);
      if (!asked.size) ended?.();
    }
  };

  /** Bytes of an answer, as the service's credit for it allows, in messages of at most 64 KiB. */
  const pass = async (a: Asked, piece: Uint8Array) => {
    for (let at = 0; at < piece.length && !a.gone.signal.aborted;) {
      while (a.credit <= 0 && !a.gone.signal.aborted) await new Promise<void>((r) => a.more = r);
      // (and as the socket takes them: what it has not sent yet is not added to without end)
      while ((ws?.bufferedAmount ?? 0) > 4 * FRAME && !a.gone.signal.aborted) await sleep(10);
      const n = Math.min(piece.length - at, FRAME, a.credit);
      if (a.gone.signal.aborted) break;
      try {
        ws?.send(frame(a.id, piece.subarray(at, at + n)));
      } catch {
        a.gone.abort();
        break;
      }
      a.credit -= n, at += n;
    }
  };

  /** What the service says, once the socket is proven. */
  const said = (m: Record<string, unknown>) => {
    const a = typeof m.id === "number" ? asked.get(m.id) : undefined;
    if (m.t === "req" && Number.isInteger(m.id) && (m.id as number) > 0 && !asked.has(m.id as number)) {
      const id = m.id as number, path = m.path, h = m.headers as Record<string, unknown> | undefined;
      // only the three paths of the model, with the three headers, whatever the service sends
      const fine = m.method === "POST" && Object.values(PATHS).includes(path as string) && h && typeof h === "object" &&
        Object.entries(h).every(([k, v]) => (HEADERS as readonly string[]).includes(k) && typeof v === "string" && v.length <= 200);
      if (!fine || stopping) return send({ t: "end", id, error: stopping ? "this origin is stopping" : "not a request this origin takes" });
      if (asked.size >= most) return send({ t: "end", id, error: "origin at capacity" });
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({ start: (c) => void (body = c) });
      const one: Asked = { id, path: path as string, body, size: 0, gone: new AbortController(), credit: CREDIT, since: Date.now() };
      asked.set(id, one);
      void carry(one, stream, h as Record<string, string>);
    } else if (m.t === "sent" && a) {
      try {
        a.body.close();
      } catch { /* aborted */ }
    } else if (m.t === "more" && a && Number.isInteger(m.n) && (m.n as number) > 0) {
      a.credit += m.n as number;
      a.more?.(), a.more = undefined;
    } else if (m.t === "cancel" && a) {
      a.gone.abort();
      a.more?.();
    }
  };

  /** A request's bytes, from the service: its id, then the bytes, to its body. */
  const bytes = (b: Uint8Array) => {
    if (b.length < 4) return;
    const a = asked.get(new DataView(b.buffer, b.byteOffset, b.length).getUint32(0));
    if (!a) return;
    if ((a.size += b.length - 4) > BODY) {
      a.gone.abort();
      return a.body.error(new Error("a body larger than the trial takes"));
    }
    try {
      a.body.enqueue(b.slice(4));
    } catch { /* aborted */ }
  };

  /** One socket, from its dial to its close. */
  const session = () =>
    new Promise<void>((done) => {
      let pong: ReturnType<typeof setTimeout> | undefined, ping: ReturnType<typeof setInterval> | undefined;
      try {
        ws = dial(url);
      } catch (e) {
        log(`origin: cannot dial ${url}: ${(e as Error).message}`);
        return done();
      }
      ws.binaryType = "arraybuffer";
      ws.onmessage = async (ev) => {
        if (typeof ev.data !== "string") return bytes(new Uint8Array(ev.data as ArrayBuffer));
        if (ev.data === "pong") return void (clearTimeout(pong), pong = undefined);
        let m: Record<string, unknown>;
        try {
          m = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (typeof m.challenge === "string" && ID.test(m.challenge)) {
          const identity = await key;
          const sig = await sign(identity, "trial origin", originText(host, m.challenge));
          return send({ v: 5, origin: identity.pub, sig, most });
        }
        if (m.t === "ok") {
          connected = true;
          log(`origin: in at ${url} (${most} at once)`);
          if (!ready) send({ t: "ready", ok: false });
          ping = setInterval(() => {
            try {
              ws?.send("ping");
            } catch { /* closed */ }
            pong ??= setTimeout(() => ws?.close(4000, "no pong"), WAITS.pong);
          }, every);
          return;
        }
        if (connected) said(m);
      };
      ws.onclose = (ev) => {
        clearInterval(ping), clearTimeout(pong);
        connected = false, ws = undefined;
        // what was under way here is the service's no more: each ends with its socket
        for (const a of asked.values()) a.gone.abort(), a.more?.();
        if (!stopping) log(`origin: the socket closed (${ev.code}${ev.reason ? ` ${ev.reason}` : ""})`);
        done();
      };
      ws.onerror = () => {}; // (its close follows, and says it)
    });

  const running = (async () => {
    await health();
    for (let wait = 1000; !stopping;) {
      const t0 = Date.now();
      await session();
      if (stopping) break;
      if (Date.now() - t0 >= 60_000) wait = 1000;
      const pause = Math.round(wait * (0.75 + Math.random() * 0.5));
      log(`origin: dialing again in ${(pause / 1000).toFixed(1)} s`);
      await sleep(pause);
      wait = Math.min(wait * 2, 60_000);
    }
  })();

  return {
    get connected() {
      return connected;
    },
    async stop() {
      if (stopping) return await running;
      stopping = true;
      clearInterval(checking);
      if (connected) {
        send({ t: "bye" });
        if (asked.size) await Promise.race([new Promise<void>((r) => ended = r), sleep(o.patience ?? WAITS.stopping)]);
      }
      ws?.close(1000, "bye");
      for (const a of asked.values()) a.gone.abort();
      await running;
    },
  };
}

/** Writes an origin's identity to a private file and returns its fingerprint for the trial settings. */
export async function newKey(file: string): Promise<string> {
  const key = await originKey();
  await Deno.writeTextFile(file, `${JSON.stringify(exportSecret(key))}\n`, { createNew: true, mode: 0o600 });
  return key.fp;
}

/** Reads an origin's key from its file: one that others may read, or that holds anything else, is refused. */
export async function readKey(file: string, credential = false): Promise<Secret> {
  const info = await Deno.stat(file), mode = info.mode ?? 0;
  if (!info.isFile) throw new Error(`${file} is not a file`);
  // (the credential systemd hands a service that runs as a user of its own is root's, 0400, with an ACL that lets that
  // user read it: stat says the ACL's mask in the group's bits. Only others' are looked at then: none may be there)
  if (credential && mode & 0o007) throw new Error(`${file} is a file others can read: it is no credential of this service's`);
  if (!credential && mode & 0o077) throw new Error(`${file} is not a file only this user can read (chmod 600 it)`);
  try {
    const stored = JSON.parse(await Deno.readTextFile(file)) as Secret;
    if (!stored || stored.v !== 5) throw new Error("invalid identity");
    await originKey(stored);
    return stored;
  } catch {
    throw new Error(`${file} does not hold an origin's key (make one with --new-key)`);
  }
}

if (import.meta.main) {
  const opt = (name: string) => {
    const at = Deno.args.indexOf(`--${name}`);
    return at < 0 ? undefined : Deno.args[at + 1];
  };
  try {
    const made = opt("new-key");
    if (made) {
      console.log(await newKey(made));
      Deno.exit(0);
    }
    const relay = opt("relay"), file = opt("key"), model = opt("model"), most = +(opt("most") ?? 4);
    if (!relay || !file || !model) throw new Error("--relay <the relay's address> --key <file> [--credential] --model <the model's address> [--most N]; or --new-key <file>");
    if (!/^(https:\/\/|http:\/\/127\.0\.0\.1:)/.test(relay)) throw new Error("--relay is https://…, or http://127.0.0.1:<port> on this computer");
    if (!/^https?:\/\//.test(model)) throw new Error("--model is http://… or https://…");
    if (!Number.isInteger(most) || most < 1 || most > 64) throw new Error("--most is a whole number from 1 to 64");
    // (--credential: the key is the credential systemd hands this service, io-origin.service)
    const origin = startOrigin({ relay, seed: await readKey(file, Deno.args.includes("--credential")), model, most });
    console.error(`origin: dialing ${relay}, for the model at ${model}`);
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      Deno.addSignalListener(signal, () => void origin.stop().then(() => Deno.exit(0)));
    }
  } catch (e) {
    console.error(`origin: ${(e as Error).message}`);
    Deno.exit(2);
  }
}
