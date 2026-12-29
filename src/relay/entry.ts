// A relay's entry: who is asking, for what, and how often they may. One table for both relays (relay.ts under Deno,
// deploy/relay-cf/worker.ts on Cloudflare): a limit that one of them has and the other has not is not a limit.
import { ID } from "../core/keys.ts";
import { NAME } from "../core/setup.ts";
import { type Answer, nameRoute } from "./names.ts";
import { releaseRoute } from "./releases.ts";
import { type TrialAsk, trialRoute } from "./trial.ts";

function quad(text: string): number[] | undefined {
  const n = text.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)?.slice(1).map(Number);
  return n?.every((b) => b < 256) ? n : undefined;
}

/**
 * Who is asking, as far as limits go. An IPv4 address is itself. An IPv6 address is its network: the first four of
 * its eight groups (one home is one /64), read from the address and not from its text, which may fold zeros
 * anywhere. What is not an address is one source, "unknown": nobody gets a count of their own by sending something else.
 */
export function source(address: string): string {
  // (as a proxy may write it: in brackets, with a port, with a zone)
  const text = address.trim().toLowerCase().replace(/^\[(.*)\](:\d+)?$/, "$1").replace(/%.*$/, "");
  const v4 = quad(text.replace(/:\d+$/, ""));
  if (v4) return v4.join(".");
  const halves = text.split("::").map((h) => h ? h.split(":") : []);
  if (!text.includes(":") || halves.length > 2) return "unknown";
  // an IPv4 address at the end stands for the last two groups
  const last = halves[halves.length - 1], tail = quad(last[last.length - 1] ?? "");
  if (tail) last.splice(-1, 1, (tail[0] << 8 | tail[1]).toString(16), (tail[2] << 8 | tail[3]).toString(16));
  const missing = 8 - halves.flat().length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return "unknown";
  const groups = [...halves[0], ...Array(missing).fill("0"), ...(halves[1] ?? [])];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return "unknown";
  const n = groups.map((g) => parseInt(g, 16));
  // an IPv4 caller as a listener for both families reports it (::ffff:a.b.c.d) is that IPv4 caller
  if (n.slice(0, 5).every((g) => g === 0) && n[5] === 0xffff) return [n[6] >> 8, n[6] & 255, n[7] >> 8, n[7] & 255].join(".");
  return `${n.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

/**
 * How often one source may ask for each thing: [times, within this many milliseconds]. A box takes each dial once,
 * so it may say yes as often as ten sources may dial.
 */
export const LIMITS = {
  c: [30, 10_000], // dials
  box: [10, 10_000], // registrations
  a: [300, 10_000], // a box taking dials
  key: [30, 10_000], // a box's public record
  package: [30, 3600_000], // Io's package (the latest, or one by its SHA-256)
  install: [60, 3600_000], // an installer by its SHA-256 (the latest, at /install.sh, is counted against nobody)
  read: [120, 10_000], // a name's record, one of its events, a claim's answer (whoever waits for a setup asks every few seconds)
  post: [30, 3600_000], // changes to names, a computer's answer to a claim among them
  claim: [5, 24 * 3600_000], // new names: enough for a household, too few to hoard
  unclaim: [5, 24 * 3600_000], // claims given up that give a new name back: a change of mind, not a way to hold names without end
  trial: [30, 3600_000], // requests for a trial key (a box asks once a day, and at its starts)
  origin: [10, 10_000], // the sockets of a trial's origins
  model: [600, 60_000], // requests for the trial model (each name has its own minute beside this: SPEC §18)
} as const;
export type Limit = keyof typeof LIMITS;

/**
 * Counts what each source asked for. A source is forgotten when all it asked has expired. When the table is full and
 * nothing in it has expired, the source that asked longest ago is forgotten to make room: it has its allowance anew,
 * and that is all anyone gains. (A relay that turned away whoever it has no room for could be closed to everyone by
 * anyone with addresses enough to fill the table, for as long as the longest count lasts.) So these counts bind a
 * source that keeps to its address; whoever has many is bounded by what the relay takes as a whole.
 */
export class Limiter {
  #asked = new Map<string, { at: number[]; until: number }>();
  #claimOwners = new Map<string, { source: string; at: number; until: number }>();
  #swept = 0;
  constructor(readonly holds = 20_000) {}

  /** Whether `source` may ask for `what` now; if so, it has. */
  allow(what: Limit, source: string, now = Date.now(), claimId?: string): boolean {
    const ok = !this.refuses(what, source, now);
    if (ok && what === "claim" && claimId) {
      if (this.#claimOwners.size >= this.holds) {
        for (const [k, v] of this.#claimOwners) if (v.until <= now) this.#claimOwners.delete(k);
        if (this.#claimOwners.size >= this.holds) this.#claimOwners.delete(this.#claimOwners.keys().next().value!);
      }
      this.#claimOwners.set(claimId, { source, at: now, until: now + LIMITS.claim[1] });
    }
    return ok;
  }

  /** Why `source` may not ask for `what` now: it has asked as often as it may ("slow down"). Undefined: it may, and has. */
  refuses(what: Limit, source: string, now = Date.now()): "slow down" | undefined {
    const [times, within] = LIMITS[what], key = `${what} ${source}`;
    // What has expired is forgotten every ten seconds, and sooner when a new source finds the table full: then at
    // once, though no more than ten times a second (it is the whole table that is read).
    const noRoom = () => this.#asked.size >= this.holds && !this.#asked.has(key);
    if (now - this.#swept >= (noRoom() ? 100 : 10_000)) {
      this.#swept = now;
      for (const [k, v] of this.#asked) if (v.until <= now) this.#asked.delete(k);
    }
    if (noRoom()) this.#asked.delete(this.#asked.keys().next().value!);
    const at = (this.#asked.get(key)?.at ?? []).filter((t) => now - t < within), ok = at.length < times;
    if (ok) at.push(now);
    this.#asked.delete(key); // (the table is kept in the order of who asked last: its first is the one to forget)
    this.#asked.set(key, { at, until: at[at.length - 1] + within });
    return ok ? undefined : "slow down";
  }

  /**
   * `source` gave a claim up: the newest of its day's new claims is taken off its count, as often as a day allows
   * (`unclaim`). When `claimId` is supplied, only the source that originally charged `claimId` may receive credit,
   * preventing cross-IP unclaim refunds. A source that has none counted is given nothing, and has spent nothing.
   */
  back(source: string, now = Date.now(), claimId?: string): void {
    let chargedAt: number | undefined;
    if (claimId !== undefined) {
      const owner = this.#claimOwners.get(claimId);
      if (!owner || owner.until <= now || owner.source !== source) return;
      chargedAt = owner.at;
      this.#claimOwners.delete(claimId);
    }
    const key = `claim ${source}`, [, within] = LIMITS.claim;
    const at = (this.#asked.get(key)?.at ?? []).filter((t) => now - t < within);
    if (!at.length || this.refuses("unclaim", source, now)) return;
    if (chargedAt !== undefined) {
      const idx = at.indexOf(chargedAt);
      if (idx >= 0) at.splice(idx, 1);
      else at.pop();
    } else {
      at.pop();
    }
    if (at.length) this.#asked.set(key, { at, until: at[at.length - 1] + within });
    else this.#asked.delete(key);
  }
}

/**
 * A source's new claims of the day, as one object for each source keeps them where the count cannot live in the one
 * process that serves every name (the Worker's `SourceLimit`): each claim charged, and each given back, by the
 * identity of its operation (`claimId`), with its time; a charge given back stays, marked so, for as long as it counts.
 */
export interface ClaimCount {
  charged: { id: string; at: number; back?: boolean }[];
  given: { id: string; at: number }[];
}

/**
 * One operation on a source's count: a new claim charged (`charge`: it may, if fewer than five of its day's stand), or a
 * place given back for a claim given up (`back`: the newest charge that stands is taken off, five times a day at most).
 * An operation said again, by its identity, changes nothing and is answered yes (as the Worker's runtime may say a
 * call again). The same rule as the Limiter's `claim` and `unclaim`, which the Deno relay counts in its own memory.
 */
export function counted(c: ClaimCount | undefined, op: "charge" | "back", id: string, now = Date.now()): { count: ClaimCount; ok: boolean } {
  const [times, within] = LIMITS.claim, [most, day] = LIMITS.unclaim;
  const charged = (c?.charged ?? []).filter((x) => now - x.at < within), given = (c?.given ?? []).filter((x) => now - x.at < day);
  const count = { charged, given };
  if (op === "charge") {
    if (charged.some((x) => x.id === id)) return { count, ok: true };
    if (charged.filter((x) => !x.back).length >= times) return { count, ok: false };
    return { count: { charged: [...charged, { id, at: now }], given }, ok: true };
  }
  if (given.some((x) => x.id === id)) return { count, ok: true };
  const exact = charged.findIndex((x) => x.id === id && !x.back);
  if (exact < 0 || given.length >= most) return { count, ok: false };
  return { count: { charged: charged.map((x, i) => i === exact ? { ...x, back: true } : x), given: [...given, { id, at: now }] }, ok: true };
}

/** What a request asks of a relay; `count`: which of its source's counts it is taken from. */
export type Asked =
  | { what: "install"; count?: undefined }
  | { what: "package"; name: string; count: Limit }
  // an installer or a package by its SHA-256 (src/relay/releases.ts); a package goes to whom the latest goes
  | { what: "byHash"; kind: "installer"; sha: string; count: Limit }
  | { what: "byHash"; kind: "package"; sha: string; name: string; count: Limit }
  | { what: "said"; answer: Answer; count?: undefined } // about a name, and answered already
  | { what: "leave"; count: Limit } // a browser asks, for a page of another origin, whether a change to a name may be sent
  | { what: "name"; name: string; op: string; headOnly: boolean; count: Limit }
  | ({ what: "trial"; count: Limit } & TrialAsk) // the trial model, where the relay's deployment lends one
  | { what: "key" | "box" | "c" | "a"; id: string; session: string; count: Limit };

/**
 * Whether a request was made by a page that is none of Io's. A browser names the origin of the page that asks, for
 * every request to another origin and for every change: where that is a web address other than the one this request
 * was asked at, or no address at all (a page shut into a frame), the page is another site's. No origin is a program
 * that is no browser (the console, the installer); an extension's page has the extension's own. A page of any site
 * can make its visitor's browser ask anything of this relay: what it may not do is change a name from there. It
 * would spend that visitor's few claims a day, and take names through its many visitors' addresses.
 */
export function foreign(origin: string | null, host: string | null): boolean {
  if (origin === null) return false;
  let at: URL;
  try {
    at = new URL(origin);
  } catch {
    return true;
  }
  if (at.protocol === "chrome-extension:" || at.protocol === "moz-extension:") return false;
  return (at.protocol !== "https:" && at.protocol !== "http:") || at.host.toLowerCase() !== (host ?? "").toLowerCase();
}
/** Said to such a page, and counted against nobody. */
export const FOREIGN = "a name is changed from Io's own app, not from another site's page";

/**
 * Reads a request: the installer, Io's package for a name, either of them by its SHA-256 (`/install/<sha256>.sh`,
 * `/io/<sha256>.tgz`: a hash spelled otherwise is no address), the trial model (`/model…`), the names service, a
 * box's public record (`/key/<box>`), its control socket (`/box/<box>`), a dial (`/c/<box>` or `/d/<box>`), or the box taking one
 * (`/a/<box>/<dial>`). Undefined: nothing
 * a relay serves. (Which names a service reserves is weighed by the name's own service: a reserved name is not
 * claimed anew, and keeps all it has while it is held, its package among it.)
 */
export function ask(path: string, method: string, query: URLSearchParams): Asked | undefined {
  if (path === "/install.sh") return { what: "install" };
  const download = method === "GET" || method === "POST";
  if (download && path === "/io.tgz") {
    const name = query.get("name") ?? "";
    return (!name || NAME.test(name)) ? { what: "package", name, count: "package" } : undefined;
  }
  const kept = releaseRoute(path);
  if (kept?.kind === "installer") return { what: "byHash", kind: "installer", sha: kept.sha, count: "install" };
  if (download && kept?.kind === "package") {
    const name = query.get("name") ?? "";
    return (!name || NAME.test(name)) ? { what: "byHash", kind: "package", sha: kept.sha, name, count: "package" } : undefined;
  }
  const trial = trialRoute(path, method);
  if (trial) return { what: "trial", ...trial, count: trial.op === "key" ? "trial" : trial.op === "origin" ? "origin" : "model" };
  // (asked before a change that says it is JSON, by the browser itself; counted as a reading)
  if (method === "OPTIONS") return nameRoute(path) ? { what: "leave", count: "read" } : undefined;
  const named = nameRoute(path);
  if (named) return "status" in named ? { what: "said", answer: named } : { what: "name", ...named, count: method === "POST" ? "post" : "read" };
  const [, route, id = "", session = "", ...more] = path.split("/");
  const what = route === "d" ? "c" : route;
  if (more.length || method !== "GET" || !ID.test(id) || (what === "a" ? !ID.test(session) : session !== "")) return undefined;
  return what === "key" || what === "box" || what === "c" || what === "a" ? { what, id, session, count: what } : undefined;
}
