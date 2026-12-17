import { type ChainMark, RESUME_FOR_MS } from "../core/channel.ts";
import { isRequestId } from "../core/log.ts";
import { readState, replaceFile } from "../exec/state.ts";
import { HASH, isPublic, type Public, sameKey } from "../core/keys.ts";

/**
 * How far a pairing's key has moved (SPEC §3): `n` exchanges on from the enrollment note's key, the last full one at
 * `full` (ms; 0: none yet), and `next`: the keys of exchanges whose device has not yet been seen to hold them, newest
 * last, each with when its exchange was made if that one was full.
 */
export interface Chain extends ChainMark {
  next?: { key: string; full?: number }[];
}

export interface Admission {
  requestId: string;
  deviceFp: string;
  public: Public;
  expires: number;
  /** The pairing's key as it stands: C of the enrollment note until the device's first connection, then what the last exchange it kept made of it. */
  channel: string;
  chain?: Chain;
}

/** A device's key waits beside the current one for at most this many exchanges it was never seen to keep. */
const MAX_NEXT = 8;

const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
function isChain(c: unknown): c is Chain {
  if (c === null || typeof c !== "object") return false;
  const { n, full, next, ...rest } = c as Record<string, unknown>;
  return Object.keys(rest).length === 0 && count(n) && count(full) && (next === undefined || (Array.isArray(next) && next.length <= MAX_NEXT &&
    next.every((x) => x !== null && typeof x === "object" && typeof x.key === "string" && HASH.test(x.key) && (x.full === undefined || count(x.full)) &&
      Object.keys(x).every((k) => k === "key" || k === "full"))));
}

/**
 * The daemon's enrollment record contains only the pairing's key and public admission data. The key moves on at every
 * connection of the device, in two steps so that neither end is ever left with a key the other does not know: an
 * exchange's key is first kept beside the current one (`candidate`, before the device can have kept it), and becomes
 * the current one, alone, once the device shows that it holds it (`promote`: its hello, or its next call's gate).
 */
export class Pairing {
  #path: string;
  #turn = Promise.resolve();
  #slots = new Map<string, Admission & { committed?: true }>();

  constructor(dir: string) {
    this.#path = `${dir}/admissions.json`;
  }

  async load(): Promise<void> {
    const rows = await readState<(Admission & { committed?: true })[]>(this.#path) ?? [];
    for (const row of rows) {
      // (a row has these fields and no other, and a chain only once its device called: §10)
      const { requestId: _id, deviceFp: _fp, public: _key, expires: _expires, channel: _channel, committed: _committed, chain: _chain, ...more } = row;
      if (
        Object.keys(more).length || (row.chain !== undefined && row.committed !== true) ||
        !isRequestId(row.requestId) || !HASH.test(row.deviceFp) || !HASH.test(row.channel) ||
        !isPublic(row.public) || !Number.isSafeInteger(row.expires) || (row.chain !== undefined && !isChain(row.chain)) ||
        (row.committed !== undefined && row.committed !== true) || this.#slots.has(row.requestId)
      ) {
        throw new Error("invalid daemon admission record");
      }
      this.#slots.set(row.requestId, row);
    }
  }

  rows(): Iterable<Admission> {
    return this.#slots.values();
  }

  slot(id: string): (Admission & { committed?: true }) | undefined {
    const row = this.#slots.get(id);
    return row && (row.committed || row.expires > Date.now()) ? row : undefined;
  }

  /**
   * What the record says of the whole box (SPEC §10): `reached` once any device ever connected (its row is committed
   * then, and stays for good, also once the device has left); else `open` while an enrollment that was never used
   * still can be, with when the last of them runs out; else `over`: nobody ever connected, and nobody that was let in
   * still can.
   */
  standing(now = Date.now()): { is: "reached" } | { is: "over" } | { is: "open"; until: number } {
    const rows = [...this.#slots.values()];
    if (rows.some((row) => row.committed)) return { is: "reached" };
    const until = Math.max(0, ...rows.map((row) => row.expires));
    return until > now ? { is: "open", until } : { is: "over" };
  }

  stage(row: Admission): Promise<void> {
    return this.#save(() => {
      const prior = this.#slots.get(row.requestId);
      if (prior) {
        if (prior.deviceFp !== row.deviceFp || prior.channel !== row.channel || !sameKey(prior.public, row.public)) {
          throw new Error("enrollment slot already exists");
        }
        return prior;
      }
      if (row.expires <= Date.now()) throw new Error("enrollment expired");
      return row;
    });
  }

  commit(id: string, admit: () => boolean): Promise<void> {
    return this.#save(() => {
      const row = this.slot(id);
      if (!row || !admit()) throw new Error("enrollment is no longer authorized");
      return { ...row, committed: true };
    });
  }

  /** Whether the device's next exchange may be a resumed one: it has made a full one, and not too long ago. */
  resumes(id: string, now = Date.now()): boolean {
    const chain = this.slot(id)?.chain;
    return !!chain && chain.n > 0 && chain.full > 0 && now - chain.full <= RESUME_FOR_MS;
  }

  /** Keeps the key an exchange under `base` made, beside the current one. `base` must be the current one still. */
  candidate(id: string, base: string, key: string, full: boolean): Promise<void> {
    return this.#save(() => {
      const row = this.slot(id);
      if (!row?.committed || row.channel !== base || !HASH.test(key)) throw new Error("the pairing moved on");
      const next = [...(row.chain?.next ?? []).filter((c) => c.key !== key), { key, ...(full ? { full: Date.now() } : {}) }].slice(-MAX_NEXT);
      return { ...row, chain: { n: row.chain?.n ?? 0, full: row.chain?.full ?? 0, next } };
    });
  }

  /** The device holds `key`: it is the pairing's key from here, and the one before it and every other candidate are dropped. */
  promote(id: string, key: string): Promise<void> {
    return this.#save(() => {
      const row = this.slot(id);
      if (!row) throw new Error("no such pairing");
      if (row.channel === key) return row;
      const kept = row.chain?.next?.find((c) => c.key === key);
      if (!kept) throw new Error("not a key of this pairing");
      return { ...row, channel: key, chain: { n: (row.chain?.n ?? 0) + 1, full: kept.full ?? row.chain?.full ?? 0 } };
    });
  }

  #save(make: () => Admission & { committed?: true }): Promise<void> {
    const job = this.#turn.then(async () => {
      const row = make();
      if (this.#slots.get(row.requestId) === row) return;
      const rows = new Map([...this.#slots].filter(([, value]) => value.committed || value.expires > Date.now()));
      rows.set(row.requestId, row);
      await replaceFile(this.#path, [...rows.values()]);
      this.#slots = rows;
    });
    this.#turn = job.catch(() => {});
    return job;
  }
}
