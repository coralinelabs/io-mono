// deno-lint-ignore-file no-explicit-any -- one JSON line from another process, checked where it is used
// The box daemon reaches the door over a local socket that only the person's user and the daemon can open (see
// src/exec/link.ts for what may be asked). JSON lines. A connection asks one thing and gets one line back:
//   {"run": request}               -> {"started": signed} | {"declined": signed} | {"refused": why}
//   {"stop": request}              -> {"stopped": true|false}
//   {"end": "agent"}               -> {"ended": n} | {"refused": why}   (a stop of the person's own agent: SPEC §6.6)
//   {"checkpoint": true, "nonce"}  -> {"ok": checkpoint} | {"refused": why}
// or it stays, and is told things as they happen:
//   {"follow": true}               -> {"signed": signed}, {"service": name, "url"?: where}, one per line, for as long
//                                     as the connection lasts
//   {"agent": task}                -> {"line": text} for each line an agent's runner prints, then {"exit", "said"?, "timeout"?} | {"refused": why}
// Asking never waits for a script to end and never for a sandbox program to come up, so nothing that runs or stalls
// can keep the person from stopping it: every request is answered at once, and only so many may stay.
import { readJournalHeader } from "../box/journal.ts";
import { b64, unb64, utf8 } from "../core/bytes.ts";
import { isSealed, sealHash } from "../core/seal.ts";
import type { OwnerConsole } from "../core/owner_enrollment.ts";
import { studioGrantBytes } from "../core/studio.ts";
import type { UnlockRequest } from "../core/vault.ts";
import type { Door } from "../exec/door.ts";
import { type Begun, DoorAway, type DoorLink, Kept, type Signed } from "../exec/link.ts";
import { commandOf, type Keeper, Locked, type Ran, runWith, SECRETS, type WithSecrets } from "../exec/secrets.ts";
import { type Task, taskOf, TaskRefused, type Tasks, TASKS } from "../exec/tasks.ts";
import { type Checkpoint, NONCE } from "../core/log.ts";
import { HASH, ID, type Public } from "../core/keys.ts";
import { toBox } from "../core/wire.ts";
import type { Started } from "./sandbox.ts";

/**
 * The lines of a connection, one at a time: each is its bytes up to a newline, decoded once (a character is never cut
 * in two between reads), and what came after the newline is kept for the next. "" when the other side is gone.
 */
export function lineReader(conn: Deno.Conn, max = 8 << 20): () => Promise<string> {
  let rest = new Uint8Array(0);
  return async () => {
    const parts: Uint8Array[] = [];
    for (let size = 0;;) {
      const end = rest.indexOf(10);
      if (end >= 0) {
        // (counted in bytes through the newline, as every other piece of the line is)
        if ((size += end) > max) throw new Error("line too long");
        parts.push(rest.subarray(0, end));
        rest = rest.slice(end + 1);
        break;
      }
      parts.push(rest);
      if ((size += rest.length) > max) throw new Error("line too long");
      const buf = new Uint8Array(65536), n = await conn.read(buf);
      if (n === null) {
        rest = new Uint8Array(0);
        break;
      }
      rest = buf.subarray(0, n);
    }
    // (text as it is, or not a line: bytes that are not UTF-8 are nobody's request)
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await new Blob(parts as BlobPart[]).arrayBuffer());
  };
}

/** A connection's first line. */
export function readLine(conn: Deno.Conn, max?: number): Promise<string> {
  return lineReader(conn, max)();
}

export async function writeLine(conn: Deno.Conn, o: unknown): Promise<void> {
  const bytes = new TextEncoder().encode(JSON.stringify(o) + "\n");
  for (let at = 0; at < bytes.length;) at += await conn.write(bytes.subarray(at));
}

/**
 * A sandbox program the door keeps running: where it listens now (`now` rejects while it is being started again),
 * and `watch` to be told where it listens (at once, if it does) and each time that changes (nothing: not at the
 * moment). `watch` gives back the way to end the watching.
 */
export interface Service {
  now(): Promise<string>;
  watch(fn: (url: string | undefined) => void): () => void;
}
export type DoorServices = Record<string, Service>;

/**
 * Serves a Unix socket (one left at `path` is replaced; the first time it cannot be made is an error, afterwards it
 * is made again): each connection's first line goes to `handle`, which answers with one line, or keeps the
 * connection (`stay`) and writes to it as it likes. Whoever can reach the socket cannot use it up or end it: a caller
 * has a few seconds to say what it wants, an answer is never waited on for long by design of what can be asked, and
 * only so many connections are open at once (more are turned away with a line that says so), and connections are
 * taken one for each turn of the timers, however fast they come: a caller that connects and hangs up in a loop
 * waits where the kernel keeps it, and the process's other work is done in between (taken as fast as they came,
 * such a caller alone kept a daemon from answering its devices). It serves until `signal` says to stop: then the
 * socket and every connection on it are closed.
 */
async function removeStaleSocket(sockPath: string, refuseActive = false): Promise<void> {
  let st: Deno.FileInfo;
  try {
    st = await Deno.lstat(sockPath);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return;
    throw e;
  }
  if (st.isSymlink || !st.isSocket) {
    throw new Error(`refusing to replace non-socket at ${sockPath}`);
  }
  if (refuseActive) {
    let probe: Deno.Conn | undefined;
    try {
      probe = await Deno.connect({ transport: "unix", path: sockPath });
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return;
      if (e instanceof Deno.errors.NotCapable) throw e;
      // ConnectionRefused / peer error confirms no live listener is bound: safe to unlink stale socket.
      await Deno.remove(sockPath).catch((re) => {
        if (!(re instanceof Deno.errors.NotFound)) throw re;
      });
      return;
    }
    try {
      probe.close();
    } catch { /* closed */ }
    throw new Error(`socket already in use: ${sockPath}`);
  }
  await Deno.remove(sockPath).catch((re) => {
    if (!(re instanceof Deno.errors.NotFound)) throw re;
  });
}

export async function serveLines(
  path: string,
  mode: number,
  handle: (m: any, stay: () => { say(o: unknown): Promise<void>; gone: Promise<void>; close(): void }) => Promise<unknown>,
  o: { max?: number; lineMs?: number; line?: number; listening?: () => void; signal?: AbortSignal } = {},
): Promise<void> {
  // (`line`: how long a caller's one line may be; 64 KiB unless what is asked there carries a file)
  const max = o.max ?? 256, lineMs = o.lineMs ?? 5000, size = o.line ?? 64 << 10;
  let first = true;
  const conns = new Set<Deno.Conn>();
  const shut = (c: { close(): void } | undefined) => {
    try {
      c?.close();
    } catch { /* closed already */ }
  };
  const maxSunPath = Deno.build.os === "darwin" ? 103 : 107;
  const pathBytes = utf8.encode(path).length;
  if (pathBytes > maxSunPath) {
    throw new Error(`socket path exceeds OS sun_path limit (${pathBytes} > ${maxSunPath} bytes): ${path}`);
  }
  const slash = path.lastIndexOf("/");
  if (slash > 0) {
    const parent = path.slice(0, slash);
    const st = await Deno.lstat(parent);
    if (st.isSymlink || !st.isDirectory) {
      throw new Error(`socket parent directory must be a real directory, not a symlink: ${parent}`);
    }
  }
  while (!o.signal?.aborted) {
    let listener: Deno.Listener | undefined;
    const stop = () => (shut(listener), conns.forEach(shut));
    try {
      const atomicBind = mode === 0o600 && pathBytes + 4 <= maxSunPath;
      if (atomicBind) {
        const tmp = `${path}.tmp`;
        try {
          await removeStaleSocket(tmp, true);
          listener = Deno.listen({ transport: "unix", path: tmp });
          await Deno.chmod(tmp, mode);
          await Deno.rename(tmp, path);
        } catch (err) {
          if (listener) {
            shut(listener);
            listener = undefined;
            await Deno.remove(tmp).catch(() => {});
          }
          if (!(err instanceof Deno.errors.NotCapable)) throw err;
        }
      }
      if (!listener) {
        await removeStaleSocket(path, false);
        listener = Deno.listen({ transport: "unix", path });
        await Deno.chmod(path, mode);
      }
      o.signal?.addEventListener("abort", stop, { once: true });
      if (first) o.listening?.();
      first = false;
      for await (const conn of listener) {
        await new Promise((r) => setTimeout(r, 1)); // (one for each turn of the timers: see above)
        if (conns.size >= max) {
          writeLine(conn, { refused: "too many are asking at once" }).catch(() => {}).finally(() => shut(conn));
          continue;
        }
        conns.add(conn);
        (async () => {
          let stayed = false;
          const slow = setTimeout(() => shut(conn), lineMs);
          try {
            const next = lineReader(conn, size);
            const line = await next();
            clearTimeout(slow);
            const answer = await handle(JSON.parse(line), () => {
              stayed = true;
              // (it stays until the other side hangs up: nothing more is read from it but that)
              const gone = (async () => {
                while (await next().catch(() => "")) { /* a line after the first means nothing */ }
              })();
              // what is said to it goes out whole and in turn (two lines never run into each other); one that does
              // not take what it is told is let go, not kept in memory
              let writing: Promise<void> = Promise.resolve(), waiting = 0;
              const say = (o: unknown): Promise<void> => {
                const size = JSON.stringify(o).length;
                if ((waiting += size) > 8 << 20) {
                  shut(conn);
                  return Promise.reject(new Error("it does not take what it is told"));
                }
                return writing = writing.then(() => writeLine(conn, o)).finally(() => waiting -= size);
              };
              return { say, gone, close: () => shut(conn) };
            });
            if (!stayed) await writeLine(conn, answer);
            else await answer;
          } catch {
            /* a caller that sent nothing, or not a request, or went away */
          } finally {
            clearTimeout(slow);
            conns.delete(conn);
            shut(conn);
          }
        })();
      }
    } catch (e) {
      if (o.signal?.aborted) break;
      if (first) throw new Error(`cannot listen on ${path}: ${(e as Error).message}`);
      console.error(`io: the socket ${path}: ${(e as Error).message}; listening again`);
    }
    o.signal?.removeEventListener("abort", stop);
    stop();
    if (!o.signal?.aborted) await new Promise((r) => setTimeout(r, 1000));
  }
}

/** At most this many stay with the door at once (the daemon is one; a second one during a restart; the rest are not it). */
const FOLLOWERS = 4;

/**
 * What the door does in the workspace for its socket: the secrets it keeps (the keeper), and how a command is started
 * there as the person's own agent with some of them in its environment; and how a task is run as an agent beside it
 * (`agent`: the tasks it runs as those agents, and the book of the users they ran as); and how every program of the
 * person's own agent is ended when the person stops it (`end`: how many there were, SPEC §6.6). Nothing:
 * this door has no workspace to run one in.
 */
export interface DoorInside {
  keeper: Keeper;
  spawn?: (argv: string[], env: Record<string, string>) => Started;
  agent?: Tasks;
  end?: () => Promise<number>;
  /** The box's model set (or the trial again, or an address's list looked at): SPEC §18, "The person's own model". */
  model?: (q: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Multi-provider & 3-tier Agent Graph Studio operations. */
  studio?: (device: string, q: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

/** Per-boot authentication options for `serveDoor`: protects door.sock against same-UID host peers. */
export interface DoorSocketOptions {
  /** Per-boot shared secret token required on every daemon IPC request over door.sock. */
  authToken?: string;
  /** Fail closed at startup if `authToken` is missing or empty. Always enabled by `io door`. */
  requireAuth?: boolean;
  /** Allow strictly single-purpose root.key-signed host CLI operations without `authToken`. Default true. */
  allowRootSignedWithoutToken?: boolean;
  /** Invoked after a verified `forgethistory` reset so a supervising Door can restart its box daemon cleanly. */
  onHistoryReset?: () => void;
}

function sameToken(a: string, b: string): boolean {
  let d = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) d |= (a.charCodeAt(i) | 0) ^ b.charCodeAt(i);
  return d === 0 && b.length > 0;
}

function isRootSignedOnly(m: Record<string, unknown>): boolean {
  const keys = Object.keys(m).filter((k) => k !== "auth");
  if (keys.length !== 1) return false;
  const k = keys[0];
  return k === "bootstrap" || k === "ownerEnrollment" || k === "vaultforget" ||
    k === "forgethistory" || k === "staged" || k === "connecttokens";
}

export function serveDoor(
  door: Door,
  path: string,
  services: DoorServices = {},
  listening?: () => void,
  signal?: AbortSignal,
  secrets?: DoorInside,
  opts?: DoorSocketOptions,
): Promise<void> {
  if (opts?.requireAuth && !opts.authToken) {
    return Promise.reject(new Error("door socket requires a per-boot authToken"));
  }
  const refused = (e: unknown) => ({ refused: String((e as Error)?.message ?? e) });
  const names = new Map(Object.entries(services)); // (a map: no name reaches anything but a service)
  let followers = 0, commands = 0;
  const syncDoorChatKey = async () => {
    if (!secrets) return;
    const key = await secrets.keeper.journalKey().catch(() => undefined);
    if (!key) return;
    try {
      door.setChatKey(key);
    } finally {
      key.fill(0);
    }
  };
  void syncDoorChatKey();
  const unopenDoor = secrets?.keeper.opened(() => void syncDoorChatKey());
  return serveLines(path, 0o600, async (m, stay) => {
    if (!m || typeof m !== "object") return { refused: "not a request" };
    if (opts?.authToken) {
      const tok = typeof m.auth === "string" ? m.auth : "";
      const rootBypass = opts.allowRootSignedWithoutToken !== false && isRootSignedOnly(m as Record<string, unknown>);
      if (!rootBypass && !sameToken(tok, opts.authToken)) {
        return { refused: "unauthorized door socket caller" };
      }
    }
    const authority = door.authority;
    if (m.challenge || m.letkey || m.let || m.bootstrap || m.ownerEnrollment || m.authorize || m.admission) {
      if (!authority) return { refused: "this Door has no authority" };
      try {
        const { roster } = await door.reading();
        if (m.challenge) return { ok: await authority.issue(roster, m.device, m.challenge) };
        if (m.letkey) return { ok: await authority.offer(roster, m.device, m.letkey, "let-note") };
        if (m.admission) return { ok: authority.admission(m.admission, m.requestId, roster) };
        if (m.bootstrap) {
          await authority.bootstrap(roster, m.bootstrap.text, m.bootstrap.sig);
          return { ok: true };
        }
        if (m.ownerEnrollment) {
          if (await door.timedWindowActive()) {
            throw new Error("A timed script window is open, or something started under one is still running. End the window in Io and let that finish before connecting a new browser.");
          }
          await authority.ownerEnrollment(roster, m.ownerEnrollment?.note, m.ownerEnrollment?.after, m.ownerEnrollment?.signature);
          return { ok: true };
        }
        const frame = toBox(m.let ?? m.authorize);
        if (frame?.t === "let") {
          const { request, purpose, envelope, requestId, grant } = frame;
          return { ok: await authority.let(roster, m.device, requestId, { request, purpose, envelope }, grant) };
        }
        if (frame?.t !== "decide" && frame?.t !== "device.add") throw new Error("invalid grant request");
        await authority.authorize(roster, m.device, frame.text, frame.sig, frame.grant);
        return { ok: true };
      } catch (e) {
        return refused(e);
      }
    }
    if (typeof m.stop === "string") return { stopped: door.stop(m.stop) };
    // (the person stopped their agent: its programs in the workspace end, and it is started again. Nothing else)
    if (m.end !== undefined) {
      if (m.end !== "agent") return { refused: "not a request" };
      if (!secrets?.end) return { refused: "this box has no workspace" };
      const frame = toBox(m.frame);
      if (frame?.t !== "stop" || !(frame.target === "lead" || frame.target.startsWith("lead/"))) return { refused: "invalid agent stop" };
      return await door.authorizeStop(m.device, frame).then(() => secrets.end!()).then((ended) => ({ ended }), refused);
    }
    if (m.checkpoint === true) {
      // (the question as it was asked, or none: never another in its place)
      if (m.nonce !== undefined && (typeof m.nonce !== "string" || !NONCE.test(m.nonce))) return { refused: "not a question the door answers" };
      // (and, while the vault is locked, that it is: a hint to the devices to open it, not signed, §6.9)
      return await door.checkpoint(m.nonce ?? "").then((ok) => ({ ok, ...(secrets?.keeper.locked ? { locked: true } : {}) }), refused);
    }
    if (typeof m.run === "string") return await door.run(m.run).catch(refused);
    // The secrets (SPEC §6.8). The key a secret for a request is sealed for is the door's to make and to sign; a
    // sealed one is kept or it is not, and why; the list is the door's signed word. None of these waits on anything
    // but the door's own reading.
    // The vault (SPEC §6.9): a device's copy of its key and the door's key for this start, signed; the vault's key,
    // sealed for the door by whoever opened a copy; and the vault given up, on the computer's own word.
    if (m.staged !== undefined) {
      try {
        return { ok: await door.verifyStaged(m.staged?.device, m.staged?.requestId, m.staged?.sig) };
      } catch (e) {
        return refused(e);
      }
    }
    if (m.connecttokens !== undefined) {
      try {
        return { ok: await door.connectTokens(m.connecttokens?.nonce, m.connecttokens?.sig) };
      } catch (e) {
        return refused(e);
      }
    }
    if (m.vaultkey !== undefined || m.unlock !== undefined || m.vaultforget !== undefined || m.forgethistory !== undefined) {
      if (!secrets) return { refused: "this door keeps no secrets" };
      if (m.vaultkey !== undefined) return await secrets.keeper.vaultKey(m.vaultkey).then((r) => r === "open" ? { open: true } : { ok: r }, refused);
      const u = m.unlock;
      if (u !== undefined) return await secrets.keeper.unlock(u?.device, { envelope: u?.envelope }).then(() => ({ opened: true }), refused);
      if (m.forgethistory !== undefined) {
        return await secrets.keeper.forgetHistory(m.forgethistory?.epoch, m.forgethistory?.sig).then(async () => {
          await door.review().catch(() => {});
          // Never write to $M/box from Door (demo/box.sh excludes $M/box from Door's --allow-write); Box/CLI archives chat.log via history.reset.
          await door.resetChatHistory({ archiveFile: false });
          opts?.onHistoryReset?.();
          return { forgot: true };
        }, refused);
      }
      return await secrets.keeper.forgetVault(m.vaultforget?.vault, m.vaultforget?.sig).then(() => ({ forgot: true }), refused);
    }
    if (m.journalencrypted === true) {
      if (secrets && !secrets.keeper.journalEncrypted) {
        const hdr = await readJournalHeader(`${door.logsDir}/chat.log`).catch(() => undefined);
        if (hdr && (hdr.version === 6 || hdr.version === 7)) {
          await secrets.keeper.markChatEncrypted().catch(() => {});
          return { encrypted: true };
        }
      }
      return { encrypted: secrets ? secrets.keeper.journalEncrypted : false };
    }
    if (m.journalkey === true) {
      if (!secrets) return { refused: "this door keeps no secrets" };
      if (typeof m.salt !== "string" || !ID.test(m.salt)) {
        return { refused: "a file salt is required" };
      }
      try {
        const version = m.version === 6 ? 6 : 7;
        const salt = unb64(m.salt, 32);
        const fileKey = await secrets.keeper.journalFileKey(salt, version);
        if (!fileKey) return { locked: true };
        const master = await secrets.keeper.journalKey().catch(() => undefined);
        try {
          // Ensure Door holds the journal key BEFORE returning the derived fileKey to BoxServer.
          if (master) door.setChatKey(master);
          return { fileKey: b64(fileKey) };
        } finally {
          master?.fill(0);
          fileKey.fill(0);
        }
      } catch (e) {
        return e instanceof Locked ? { locked: true } : refused(e);
      }
    }
    // The box's model (SPEC §18): set, the trial again, or what an address lists; and the key a device seals the
    // model's key for, made for that one seal.
    if (m.model !== undefined) {
      if (!secrets?.model || !m.model || typeof m.model !== "object") return { refused: "this door sets no model" };
      try {
        if (m.model.set !== undefined) {
          if (!authority || typeof m.model.set !== "string" || !HASH.test(m.model.set)) throw new Error("invalid model grant");
          await authority.model((await door.reading()).roster, m.model.device, m.model.set, m.model.grant);
        }
        return await secrets.model(m.model);
      } catch (e) {
        return refused(e);
      }
    }
    if (m.studio !== undefined) {
      if (!secrets?.studio || !m.studio || typeof m.studio !== "object") {
        return { error: "this computer does not support Agent Graph Studio", code: "unsupported" };
      }
      try {
        const s = m.studio as Record<string, unknown>;
        const device = typeof s.device === "string" ? s.device : "";
        if (s.op !== "get") {
          if (!device) throw new Error("invalid studio grant");
          if (s.op === "saveProvider" && s.input && typeof s.input === "object" && "key" in s.input && (s.input as Record<string, unknown>).key !== undefined) {
            throw new Error("provider API keys must be sealed for the Door");
          }
          const sHash = s.sealed && isSealed(s.sealed, "model-key") ? await sealHash(s.sealed) : undefined;
          const bytes = studioGrantBytes({
            op: String(s.op ?? ""),
            shown: Number(s.shown ?? -1),
            ...(s.input ? { input: s.input as never } : {}),
            ...(typeof s.providerId === "string" ? { providerId: s.providerId } : {}),
            ...(s.graph ? { graph: s.graph as never } : {}),
            ...(typeof s.activate === "boolean" ? { activate: s.activate } : {}),
            ...(typeof s.graphId === "string" ? { graphId: s.graphId } : {}),
            ...(sHash ? { sealHash: sHash } : {}),
            ...(typeof s.secretRequest === "string" ? { secretRequest: s.secretRequest } : {}),
          });
          await door.authorizeStudio(device, bytes, s.grant);
        }
        return await secrets.studio(device, s);
      } catch (e) {
        return { error: String((e as Error)?.message ?? e).slice(0, 500), code: "invalid" };
      }
    }
    // (the computer's own statement that moves the records to the rules this Io reads: for the daemon to store)
    if (m.rules === true) return await door.rules().then((ok) => ok ? { ok } : {}, refused);
    if (m.modelkey !== undefined) {
      if (!secrets) return { refused: "this door keeps no secrets" };
      return await secrets.keeper.modelSealKey(m.modelkey).then((ok) => ({ ok }), refused);
    }
    if (m.sealkey !== undefined || m.keep !== undefined || m.secrets === true || m.with !== undefined) {
      if (!secrets) return { refused: "this door keeps no secrets" };
      if (m.sealkey !== undefined) return await secrets.keeper.sealKey(m.device, m.sealkey).then((ok) => "kept" in ok ? { kept: ok.kept } : { ok }, refused);
      const k = m.keep;
      if (k !== undefined) return await secrets.keeper.keep(k?.device, { request: k?.request, purpose: k?.purpose, envelope: k?.envelope }).then((kept) => ({ kept }), refused);
      if (m.secrets === true) return await secrets.keeper.list(m.nonce ?? "", m.forget).catch(refused);
      // A command in the sandbox with secrets in its environment: refused at once, or answered when it has ended.
      // Only so many at a time; one whose asker hangs up is ended.
      if (!secrets.spawn) return { refused: "this box has no workspace to run a command in" };
      if (commands >= SECRETS.atOnce) return { refused: "as many commands with secrets run as the door takes at once: ask again" };
      let values: Record<string, string>, what: WithSecrets;
      try {
        [values, what] = [secrets.keeper.env(m.with?.secrets), commandOf(m.with)];
      } catch (e) {
        return refused(e);
      }
      commands++;
      const line = stay();
      try {
        await line.say(await runWith(secrets.spawn, values, what, line.gone).then((ran) => ({ ran }), refused)).catch(() => {});
      } finally {
        commands--;
      }
      return;
    }
    // A task for an agent beside the person's own (SPEC §13): refused at once, or the runner's lines as they come and
    // then its end. Only so many at a time; one whose asker hangs up is ended.
    if (m.agent !== undefined) {
      const inside = secrets?.agent;
      if (!inside) return { refused: "this box has no workspace to run an agent in" };
      let task: Task;
      try {
        task = taskOf(m.agent);
      } catch (e) {
        return refused(e);
      }
      if (task.tier === 2 ? inside.fullTier2 : inside.full) {
        return { refused: task.tier === 2 ? `${TASKS.tier2AtOnce} subsubagent tasks run already: wait for one to finish` : `${TASKS.atOnce} tasks of agents run already: ask again when one has ended` };
      }
      const line = stay();
      // (an asker that keeps its connection and does not read holds the task up, as a slow one does, but not past its
      // time and its last words': then the connection is let go, and with it whatever was being written to it)
      const late = setTimeout(line.close, TASKS.ms + TASKS.drainMs);
      try {
        // (a folder its agent may not enter is a refusal, in Io's words: nothing of the task ran)
        const end = await inside.run(task, (text) => line.say({ line: text }), line.gone).catch((e) =>
          e instanceof TaskRefused ? { refused: e.message } : { exit: 1, said: String((e as Error)?.message ?? e).slice(0, 300) }
        );
        await line.say(end).catch(() => {});
      } finally {
        clearTimeout(late);
      }
      return;
    }
    if (m.follow !== true) return { refused: "not a request" };
    if (followers >= FOLLOWERS) return { refused: "the door is followed by as many as it takes" };
    followers++;
    const line = stay();
    let live = true;
    const say = (o: unknown) => void (live && line.say(o).catch(() => live = false));
    // where the sandbox's programs listen, now and whenever it changes
    const unwatch = [...names].map(([name, s]) => s.watch((url) => say({ service: name, url })));
    // everything it signs from now on, and what the chat may lack of what it signed before: at once, and again on
    // a slow beat for as long as there is any (a result nobody was there to take, a script that ended meanwhile)
    const unfollow = door.follow((signed) => say({ signed }));
    const unopen = secrets?.keeper.opened(() => say({ vault: "open" }));
    let busy = false;
    const backlog = async () => {
      if (busy) return; // (one at a time: a slow beat never piles up behind itself)
      busy = true;
      try {
        for (let more = true; more && live;) {
          const b = await door.backlog().catch(() => undefined);
          if (!b) return;
          for (const signed of b.signed) say({ signed });
          more = b.more && b.signed.length > 0;
          if (more) await new Promise((r) => setTimeout(r, 2000)); // (time to record these before the next are read)
        }
      } finally {
        busy = false;
      }
    };
    const beat = setInterval(backlog, 30_000);
    try {
      await backlog();
      await line.gone;
    } finally {
      live = false;
      clearInterval(beat);
      unfollow();
      unopen?.();
      unwatch.forEach((stop) => stop());
      followers--;
    }
  }, { listening, signal }).finally(() => unopenDoor?.());
}

/** How long the daemon waits for the door's one line (a script as root is on root's record first: that reads the logs). */
export const tuning = { askMs: 60_000 };

export function doorClient(path: string, opts?: { authToken?: string }): DoorLink & OwnerConsole {
  const withAuth = (m: unknown): unknown =>
    opts?.authToken && m && typeof m === "object" && !Array.isArray(m)
      ? { ...(m as Record<string, unknown>), auth: opts.authToken }
      : m;
  const dial = async (): Promise<Deno.Conn> => {
    try {
      return await Deno.connect({ transport: "unix", path });
    } catch (e) {
      // (a program that may not connect there is told so: that is no word on whether the door runs)
      if (e instanceof Deno.errors.NotCapable || e instanceof Deno.errors.PermissionDenied) throw new Error(`this program may not reach the door's socket (${(e as Error).message})`);
      const notRunning = e instanceof Deno.errors.NotFound || e instanceof Deno.errors.ConnectionRefused;
      throw new DoorAway(`the door is not running (${(e as Error).message})`, notRunning);
    }
  };
  /**
   * One question, one line back. The door answers at once by design; one that does not within a minute (it is
   * stopped, or stuck) is away: nothing is known from that, and whoever asked asks again.
   */
  const ask = async (m: unknown): Promise<any> => {
    const conn = await dial();
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      try {
        conn.close();
      } catch { /* closed already */ }
    }, tuning.askMs);
    try {
      await writeLine(conn, withAuth(m));
      const line = await readLine(conn);
      if (!line) throw new DoorAway(late ? "the door did not answer" : "the door went away");
      return JSON.parse(line);
    } catch (e) {
      if (e instanceof DoorAway) throw e;
      throw new DoorAway(late ? "the door did not answer" : `the door went away (${(e as Error).message})`);
    } finally {
      clearTimeout(timer);
      try {
        conn.close();
      } catch { /* closed already */ }
    }
  };
  const signed = (v: any): Signed => {
    if (typeof v?.text !== "string" || typeof v?.sig !== "string") throw new Error("the door answered something else");
    return { text: v.text, sig: v.sig };
  };
  const checked = async <T>(m: unknown): Promise<T> => {
    const r = await ask(m);
    if (!r?.ok) throw new Error(typeof r?.refused === "string" ? r.refused : "the Door refused the request");
    return r.ok as T;
  };
  return {
    challenge: (device, challenge) => checked({ device, challenge }),
    letKey: (device, letkey) => checked({ device, letkey }),
    let: (device, frame) => checked({ device, let: frame }),
    bootstrap: async (text, sig) => { await checked({ bootstrap: { text, sig } }); },
    ownerEnrollment: async (note, after, signature) => { await checked({ ownerEnrollment: { note, after, signature } }); },
    admission: (admission, requestId) => checked({ admission, requestId }),
    authorize: async (device, frame) => { await checked({ device, authorize: frame }); },
    stop: async (request) => !!(await ask({ stop: request })).stopped,
    end: async (device, frame) => {
      const r = await ask({ end: "agent", device, frame });
      if (Number.isSafeInteger(r?.ended) && r.ended >= 0) return r.ended;
      throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    run: async (request): Promise<Begun> => {
      const r = await ask({ run: request });
      if (r?.started) return { started: signed(r.started) };
      if (r?.declined) return { declined: signed(r.declined) };
      throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    checkpoint: async (nonce = "") => {
      const r = await ask({ checkpoint: true, nonce });
      if (!r?.ok) throw new Error(typeof r?.refused === "string" ? r.refused : "the door gave no checkpoint");
      return r.locked === true ? { ...r.ok as Checkpoint, locked: true as const } : r.ok as Checkpoint;
    },
    vaultKey: async (device) => {
      const r = await ask({ vaultkey: device });
      if (r?.open === true) return "open";
      if (r?.ok && typeof r.ok === "object") return r.ok as UnlockRequest;
      throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    unlock: async (device, grant) => {
      const r = await ask({ unlock: { ...grant, device } });
      if (r?.opened !== true) throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    vaultForget: async (vault, sig) => {
      const r = await ask({ vaultforget: { vault, sig } });
      if (r?.forgot !== true) throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    forgetHistory: async (epoch, sig) => {
      const r = await ask({ forgethistory: { epoch, sig } });
      if (r?.forgot !== true) throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    staged: async (device: Public, requestId: string, sig: string) => {
      const r = await ask({ staged: { device, requestId, sig } });
      if (typeof r?.ok === "boolean") return r.ok;
      throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    connectTokens: async (nonce: string, sig: string) => {
      const r = await ask({ connecttokens: { nonce, sig } });
      if (Array.isArray(r?.ok) && r.ok.every((x: unknown) => typeof x === "string")) return r.ok as string[];
      throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    journalEncrypted: async () => {
      const r = await ask({ journalencrypted: true });
      if (typeof r?.encrypted === "boolean") return r.encrypted;
      throw new Error(typeof r?.refused === "string" ? r.refused : "the door did not confirm chat encryption state");
    },
    journalFileKey: async (salt: string, version: 6 | 7 = 7) => {
      const r = await ask({ journalkey: true, salt, version });
      if (typeof r?.fileKey === "string" && HASH.test(r.fileKey)) return r.fileKey;
      if (r?.locked === true) return null;
      throw new Error(typeof r?.refused === "string" ? r.refused : "the door gave no journal file key");
    },
    sealKey: async (device, request) => {
      const r = await ask({ sealkey: request, device });
      if (r?.ok && typeof r.ok.request === "string" && r.ok.offer) return { request: r.ok.request, offer: r.ok.offer };
      // (the door took a secret for that request and keeps it: its answer to the device that sealed it was lost)
      if (typeof r?.kept === "string" && ID.test(r.kept)) throw new Kept(r.kept);
      throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    model: async (q) => {
      const r = await ask({ model: q });
      // (what it set, what an address lists, why not, or why no harness is started: nothing, where one would be)
      if (r && typeof r === "object" && !Array.isArray(r)) return r;
      throw new Error("the door answered something else");
    },
    studio: async (q) => {
      const r = await ask({ studio: q });
      if (r && typeof r === "object" && !Array.isArray(r)) return r;
      throw new Error("the door answered something else");
    },
    rules: async () => {
      const r = await ask({ rules: true });
      if (typeof r?.refused === "string") throw new Error(r.refused);
      return r?.ok && typeof r.ok.text === "string" && typeof r.ok.sig === "string" ? { text: r.ok.text, sig: r.ok.sig } : undefined;
    },
    modelKey: async (device) => {
      const r = await ask({ modelkey: device });
      if (r?.ok && typeof r.ok.request === "string" && r.ok.offer) return { request: r.ok.request, offer: r.ok.offer };
      throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    keep: async (device, sealed) => {
      const r = await ask({ keep: { ...sealed, device } });
      if (typeof r?.kept === "string" && ID.test(r.kept)) return r.kept;
      throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
    },
    secrets: async (nonce = "", forget) => {
      const r = await ask({ secrets: true, nonce, ...(forget === undefined ? {} : { forget }) });
      if (!r?.ok) throw new Error(typeof r?.refused === "string" ? r.refused : "the door gave no list");
      return { ...signed(r.ok), forgot: r.forgot === true };
    },
    withSecrets: async (secrets, o, gone) => {
      // (a connection of its own that stays until the command has ended: the door answers once, when it has; whoever
      // asked and gives up hangs up, and the door ends the command)
      const conn = await dial();
      const left = () => {
        try {
          conn.close();
        } catch { /* closed already */ }
      };
      gone?.addEventListener("abort", left, { once: true });
      try {
        if (gone?.aborted) throw new DoorAway("nobody waits for it any more");
        await writeLine(conn, withAuth({ with: { ...o, secrets } }));
        const line = await readLine(conn).catch(() => "");
        if (!line) throw new DoorAway(gone?.aborted ? "nobody waits for it any more" : "the door went away");
        const r = JSON.parse(line);
        if (r?.ran && typeof r.ran.output === "string") return r.ran as Ran;
        throw new Error(typeof r?.refused === "string" ? r.refused : "the door answered something else");
      } finally {
        gone?.removeEventListener("abort", left);
        left();
      }
    },
    agent: async (task, line, gone) => {
      // (a connection of its own for as long as the task runs: the runner's lines come one by one, then its end;
      // whoever asked and gives up hangs up, and the door ends the run)
      const conn = await dial();
      const left = () => {
        try {
          conn.close();
        } catch { /* closed already */ }
      };
      gone?.addEventListener("abort", left, { once: true });
      try {
        if (gone?.aborted) throw new DoorAway("nobody waits for it any more");
        await writeLine(conn, withAuth({ agent: task })).catch(() => {
          throw new DoorAway("the door went away");
        });
        // (a line of the runner's is at most 64 KiB as it wrote it, and the door's JSON may write a byte of it as six)
        const next = lineReader(conn, 11 + 6 * TASKS.line);
        // each line is taken before the next is read; once whoever asked has gone, nothing more is (what the door had
        // sent by then is not taken for what became of the task). Only a reply read whole says how it ended, or that
        // the door refused it: anything else leaves that unknown
        for (let l = await next().catch(() => ""); l && !gone?.aborted; l = await next().catch(() => "")) {
          let m;
          try {
            m = JSON.parse(l);
          } catch {
            break;
          }
          if (typeof m?.line === "string") await line(m.line);
          else if (Number.isSafeInteger(m?.exit)) return { exit: m.exit, said: typeof m.said === "string" ? m.said.slice(0, 300) : undefined, ...(m.timeout === true ? { timeout: true as const } : {}), ...(typeof m.slot === "string" && /^sub[0-9]{2}$/.test(m.slot) ? { slot: m.slot } : {}) };
          else if (typeof m?.refused === "string") throw new Error(m.refused);
          else break;
          if (gone?.aborted) break;
        }
        throw new DoorAway(gone?.aborted ? "nobody waits for it any more" : "the door went away");
      } finally {
        gone?.removeEventListener("abort", left);
        left();
      }
    },
    follow: (on) => {
      let stopped = false, conn: Deno.Conn | undefined;
      (async () => {
        for (let wait = 500; !stopped; wait = Math.min(wait * 2, 10_000)) {
          const known = new Set<string>();
          try {
            conn = await dial();
            await writeLine(conn, withAuth({ follow: true }));
            const next = lineReader(conn);
            for (let line = await next(); line && !stopped; line = await next()) {
              const m = JSON.parse(line);
              wait = 500;
              if (m?.signed) on.signed(signed(m.signed));
              else if (m?.vault === "open") on.vaultOpen?.();
              else if (typeof m?.service === "string") {
                typeof m.url === "string" ? known.add(m.service) : known.delete(m.service);
                on.service?.(m.service, typeof m.url === "string" ? m.url : undefined);
              } else if (typeof m?.refused === "string") throw new Error(m.refused);
            }
            if (!stopped) on.away?.("the door went away");
          } catch (e) {
            if (!stopped) on.away?.((e as Error).message);
          }
          try {
            conn?.close();
          } catch { /* closed already */ }
          // (what the door said of its programs holds only while the line does)
          for (const name of known) on.service?.(name, undefined);
          if (!stopped) await new Promise((r) => setTimeout(r, wait));
        }
      })();
      return () => {
        stopped = true;
        try {
          conn?.close();
        } catch { /* closed already */ }
      };
    },
  };
}
