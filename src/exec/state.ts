import { b64, unb64, utf8 } from "../core/bytes.ts";
import { type Chain, type ChainMark, resumes, ResumeRefused, stepped } from "../core/channel.ts";
import { SIZE } from "../core/suite.ts";

/** Replace a private state file atomically and make the replacement durable before returning. */
export async function replaceFile(path: string, value: unknown): Promise<void> {
  const fresh = `${path}.new.${crypto.randomUUID()}`;
  try {
    using file = await Deno.open(fresh, { write: true, createNew: true, mode: 0o600 });
    const bytes = utf8.encode(JSON.stringify(value));
    for (let at = 0; at < bytes.length;) at += await file.write(bytes.subarray(at));
    await file.sync();
    await Deno.rename(fresh, path);
    using dir = await Deno.open(path.slice(0, path.lastIndexOf("/")) || ".");
    await dir.sync();
  } catch (error) {
    await Deno.remove(fresh).catch(() => {});
    throw error;
  }
}

/**
 * Removes what replacing `path` left beside it where that was cut off (the new file, under its name, `.new.` and a
 * UUID), and makes the folder's record of that durable: it may hold what the file held then.
 */
export async function clearReplaced(path: string): Promise<void> {
  const dir = path.slice(0, path.lastIndexOf("/")) || ".", name = path.slice(path.lastIndexOf("/") + 1);
  const left = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.new\\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`);
  let cleared = false;
  for await (const e of Deno.readDir(dir)) if (e.isFile && left.test(e.name)) (await Deno.remove(`${dir}/${e.name}`), cleared = true);
  if (!cleared) return;
  using folder = await Deno.open(dir);
  await folder.sync();
}

export async function readState<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await Deno.readTextFile(path)) as T;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/** A kept record has one writer at a time, across programs: whoever holds its turn has read it since it last changed. Resolves with what gives the turn up. */
export async function turn(path: string): Promise<() => void> {
  const lock = await Deno.open(`${path}.lock`, { create: true, write: true, mode: 0o600 });
  let held = true;
  const release = () => void (held && (held = false, lock.close())); // (closing it gives the lock up)
  await lock.lock(true).catch((e) => (release(), Promise.reject(e)));
  return release;
}

/** `job`, done in `path`'s turn: holding its lock, as every program that writes the file does. */
export async function inTurn<T>(path: string, job: () => Promise<T>): Promise<T> {
  const release = await turn(path);
  try {
    return await job();
  } finally {
    release();
  }
}

/** What a terminal device's record keeps of its pairing: the key as it stands, and how far it has moved on. */
export interface KeptPairing {
  channel: string;
  chain?: ChainMark;
}

/**
 * A call to the box as a device whose record is a file (a terminal device). Its pairing's key moves on at every
 * connection (SPEC §3): the call takes the record's turn, begins under the key as it is kept now, and keeps what the
 * exchange makes of it, in that key's place, before the device says anything on the new connection. A box that wants
 * a full exchange is given one. `same`: whether a record read later is still this device's (another program may have
 * given its place to another box).
 */
export async function asKept<S extends KeptPairing, T>(
  path: string,
  call: (saved: S, pairing: { channelKey: Uint8Array; chain: Chain }) => Promise<T>,
  same: (was: S, now: S) => boolean = () => true,
): Promise<T> {
  const release = await turn(path);
  try {
    const saved = JSON.parse(await Deno.readTextFile(path)) as S;
    for (let full = false;;) {
      const resume = !full && resumes(saved.chain), channelKey = unb64(saved.channel, SIZE.hash);
      const step = async (next: Uint8Array) => {
        const now = JSON.parse(await Deno.readTextFile(path)) as S;
        if (now.channel !== saved.channel || !same(saved, now)) throw new Error("this device's place on this computer was given to another box");
        await replaceFile(path, { ...now, channel: b64(next), chain: stepped(saved.chain, !resume) });
        release();
      };
      try {
        return await call(saved, { channelKey, chain: { resume, step } });
      } catch (e) {
        if (!(e instanceof ResumeRefused) || full) throw e;
        full = true; // (the box's first exchange of this pairing, or one is due)
      } finally {
        channelKey.fill(0);
      }
    }
  } finally {
    release();
  }
}
