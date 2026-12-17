// HTTP and storage adapters for the Revision 5 name rules.
import { unutf8, utf8 } from "../core/bytes.ts";
import { HASH, SIG, verify } from "../core/keys.ts";
import { canonicalEventJson, type EventKV, type NameEvent, type NameHead, NAME_POST_MAX, type NameOffer, NameService5 } from "../core/names5.ts";
import { NAME, RESERVED, trialText } from "../core/setup.ts";

export { RECORDS } from "../core/names5.ts";
export type NameRec = NameHead | NameEvent | NameOffer;

/** The relay's file callback supplies one store per head, immutable event, or place of a claim's answers. */
export interface NameStore {
  get(): Promise<NameRec | undefined>;
  put(rec: NameRec): Promise<void>;
}

/** The Deno relay serializes calls for each name. Flat keys also work with its existing file callback. */
export function fileEvents(store: (key: string) => NameStore): EventKV {
  return {
    getHead: async (name) => await store(name).get() as NameHead | undefined,
    casHead: async (name, expected, next) => {
      const head = store(name);
      if (JSON.stringify(await head.get()) !== JSON.stringify(expected)) return false;
      if (!next) throw new Error("name rules must keep the head's sequence");
      await head.put(next);
      return true;
    },
    getEvent: async (name, digest) => await store(`${name}.event.${digest}`).get() as NameEvent | undefined,
    putEvent: async (name, digest, event) => {
      const slot = store(`${name}.event.${digest}`), saved = await slot.get() as NameEvent | undefined;
      if (!saved) await slot.put(event);
      else if (canonicalEventJson(saved) !== canonicalEventJson(event)) throw new Error("immutable event digest conflict");
    },
    getOffer: async (name, slot) => await store(`${name}.offer.${slot}`).get() as NameOffer | undefined,
    putOffer: (name, slot, offer) => store(`${name}.offer.${slot}`).put(offer),
  };
}

export interface Answer {
  status: number;
  body: Record<string, unknown>;
}

const say = (body: Record<string, unknown>, status = 200): Answer => ({ status, body });

/**
 * What every answer about a name says of itself: it is not kept, and a page of any origin may read it, with the date
 * it was given (a browser that claims does so in the service's time). The app is not always a page of the relay's
 * own origin: as an extension's page it has an origin of its own. Nothing is given away by this: a name's record is
 * public and proves itself, a change counts by its signature, and a page of another origin could send one before
 * (a body is read whatever it says it is); it could only not read the answer.
 */
export const OPEN: Readonly<Record<string, string>> = { "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-expose-headers": "date" };
/** The answer to a browser that asks, for a page of another origin, whether a change may be sent as JSON: it may. */
export const LEAVE: Readonly<Record<string, string>> = { ...OPEN, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" };

/**
 * Which name and operation a path asks for (`/names/<name>[/<operation>]`), or the answer when there is none to give
 * it to. (Whether a name is reserved is the name's own service's to weigh: a reservation keeps a name from being
 * claimed anew, and touches nothing that stands.)
 */
export function nameRoute(path: string): { name: string; op: string; headOnly: boolean } | Answer | undefined {
  const m = path.match(/^\/names?\/([^/]+)(?:\/(claim|offer|unclaim|bind|rebind|release|recover|recovery|event\/[^/]+|offer\/[^/]+))?$/);
  if (!m) return undefined;
  if (!NAME.test(m[1])) return say({ error: "not a name Io takes" }, 400);
  return { name: m[1], op: m[2] ?? "", headOnly: path.startsWith("/names/") };
}

/** Whether a service reserves a name: one nobody claims at any service (`RESERVED`), or one it keeps for itself. */
export const reserves = (kept: ReadonlySet<string>, name: string): boolean => RESERVED.has(name) || kept.has(name);

/**
 * The names a service keeps for itself, as whoever runs it writes them (`io relay --reserved`, the Worker's RESERVED
 * variable): names joined by commas, spaces around each taken off, none empty but the list itself. Throws, saying
 * which, for one that is not spelled as a name is.
 */
export function reservedList(text: string): string[] {
  const names = text.split(",").map((n) => n.trim());
  if (names.length === 1 && names[0] === "") return [];
  const bad = names.find((n) => !NAME.test(n));
  if (bad !== undefined) throw new Error(`the reserved names are names joined by commas: "${bad.slice(0, 40)}" is not spelled as a name is`);
  return names;
}

/**
 * The names a service keeps for itself, from a setting whose absence means something (the Worker's RESERVED variable):
 * read by the rule `--reserved` has. A setting that is not there is not an empty list: a service started without it
 * (by hand, or from a file that lost it) would let anyone claim what its operator meant to keep, so it serves no names,
 * and says why (as it does for a list it cannot read).
 */
export function keptOf(said: string | undefined): ReadonlySet<string> | { no: string } {
  if (said === undefined) {
    return { no: "this names service was started without its RESERVED variable, the names it keeps for itself (deploy/relay-cf/deploy.sh writes it from the deployment's file): it serves no names until it has it" };
  }
  try {
    return new Set(reservedList(said));
  } catch (e) {
    return { no: `this names service's RESERVED variable cannot be read: ${(e as Error).message}` };
  }
}

/** How long whoever sends a request's body has to send all of it (tests lower it). */
export const BODY = { ms: 10_000 };

/**
 * A request's JSON body, at most 64 KiB and all of it within its time: whoever sends it decides
 * neither how much is held nor for how long.
 */
export async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  let late = false, time: ReturnType<typeof setTimeout> | undefined;
  try {
    const reader = req.body?.getReader(), parts: Uint8Array[] = [];
    // (a body that is given up ends short, as a whole one ends: `late` says which this was)
    time = setTimeout(() => (late = true, void reader?.cancel().catch(() => {})), BODY.ms);
    for (let size = 0, r = await reader?.read(); r && !r.done; r = await reader!.read()) {
      if ((size += r.value.length) > NAME_POST_MAX) {
        await reader!.cancel().catch(() => {});
        return null;
      }
      parts.push(r.value);
    }
    if (late) return null;
    const v = JSON.parse(unutf8.decode(new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer())));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  } finally {
    clearTimeout(time);
  }
}

/** For how long after a name was first bound its setup is still given the package (a setup run again, to repair). */
export const SETUP_DAY = 24 * 3600_000;

/** Said where the package is not given (`NameService.package`), by both relays. */
export const NOT_GIVEN = "no setup under way for that name, nor asked for by its computer";

export interface PackageAsk {
  name: string;
  at: number;
  sig: string;
  /** For a name to recover at a new computer, or (`setup`) for one whose setup is under way: neither is signed. */
  recover: boolean;
  setup: boolean;
}

/**
 * Who asks for the package: for a name (in the address, or in a JSON body), as its computer (`at` and `sig`: its
 * own key's signature, in the body or the address), for a name to recover (`recover=1`) or for a name whose setup
 * is under way (`setup=1`). A setup shows nothing: a setup note holds nothing to sign with, and what the package
 * holds is no secret (the installer names its checksum).
 */
export async function packageAsk(req: Request, name: string): Promise<PackageAsk | undefined> {
  const query = new URL(req.url).searchParams;
  const body = req.method === "POST" ? await readJson(req) : undefined;
  if (body === null) return undefined;
  const named = name || body?.name;
  if (typeof named !== "string" || !NAME.test(named)) return undefined;
  const at = body?.at ?? query.get("at"), sig = body?.sig ?? query.get("sig");
  return {
    name: named,
    at: typeof at === "number" || typeof at === "string" ? Number(at) : 0,
    sig: typeof sig === "string" ? sig : "",
    recover: body?.recover === true || query.get("recover") === "1",
    setup: body?.setup === true || query.get("setup") === "1",
  };
}

const QUOTA = Symbol("claim quota");

export class NameService {
  #rules: NameService5;

  constructor(
    readonly name: string,
    readonly store: EventKV,
    readonly mayClaim: (id: string) => Promise<boolean> = () => Promise.resolve(true),
    readonly local = false,
    readonly gaveUp: (id: string) => Promise<void> = () => Promise.resolve(),
    readonly reserved = false,
    readonly origin = "",
  ) {
    this.#rules = new NameService5(origin, store, { allowLocalRelay: local, reserved: reserved ? new Set([name]) : undefined });
  }

  async serve(method: string, op: string, _query: URLSearchParams, body: () => Promise<Record<string, unknown> | null>, headOnly = false): Promise<Answer> {
    if (method === "GET" && !op) return await this.read(headOnly);
    if (method === "GET" && op.startsWith("event/")) {
      const digest = op.slice("event/".length);
      const event = HASH.test(digest) ? await this.store.getEvent(this.name, digest) : undefined;
      return event ? say(event) : say({ error: "no such event" }, 404);
    }
    if (method === "GET" && op.startsWith("offer/")) {
      // a computer's answer to the claim that stands, as it came: sealed, and read by the claiming device alone
      const digest = op.slice("offer/".length);
      const offer = HASH.test(digest) ? await this.#rules.readOffer(this.name, digest) : undefined;
      return offer ? say({ sealed: offer.sealed }) : say({ error: "no such answer" }, 404);
    }
    if (method !== "POST" || !op || op.includes("/")) return say({ error: "not found" }, 404);
    const b = await body();
    if (!b) return say({ error: "not JSON, or too much of it, or too long in coming" }, 400);
    const name = this.name, now = Date.now();
    const rules = op === "claim" ? this.#claimRules() : this.#rules;
    try {
      const result = await (op === "claim" ? rules.claim(name, b, now)
        : op === "offer" ? rules.offer(name, b, now)
        : op === "unclaim" ? rules.unclaim(name, b, now)
        : op === "bind" ? rules.bind(name, b, now)
        : op === "rebind" ? rules.rebind(name, b, now)
        : op === "recover" ? rules.recover(name, b, now)
        : op === "recovery" ? rules.rotateRecovery(name, b, now)
        : op === "release" ? rules.release(name, b, now)
        : undefined);
      if (!result) return say({ error: "not found" }, 404);
      if (!result.ok) return say({ error: result.error }, result.status);
      if (op === "unclaim") await this.gaveUp(`${name} ${b.claimDigest}`);
      const { head, digest } = result;
      return say({ ok: true, head, ...(head.state === "claimed" ? { until: head.until } : {}), ...(digest ? { digest } : {}) });
    } catch (e) {
      if (e === QUOTA) return say({ error: "that is a lot of names for one day; try again tomorrow" }, 429);
      throw e;
    }
  }

  /** The rules, with a claim counted against its source's day before it is kept. */
  #claimRules(): NameService5 {
    const kv = this.store;
    return new NameService5(this.origin, {
      getHead: (name) => kv.getHead(name),
      getEvent: (name, digest) => kv.getEvent(name, digest),
      putEvent: (name, digest, event) => kv.putEvent(name, digest, event),
      casHead: async (name, expected, next) => {
        if (next?.state !== "claimed") return kv.casHead(name, expected, next);
        if (!await this.mayClaim(`${name} ${next.claimDigest}`)) throw QUOTA;
        return kv.casHead(name, expected, next);
      },
      getOffer: (name, slot) => kv.getOffer(name, slot),
      putOffer: (name, slot, offer) => kv.putOffer(name, slot, offer),
    }, this.#rules.opts);
  }

  async read(headOnly = false): Promise<Answer> {
    const seen = await this.#rules.resolve(this.name);
    if (!seen) {
      const state = this.reserved ? "reserved" : "free";
      return say(headOnly ? { state } : { head: null, boxEvent: null });
    }
    const head = seen.head;
    return say(headOnly ? { ...head } : { head, boxEvent: seen.boxEvent ?? null });
  }

  /**
   * Whether the package is given: to the computer that holds the name, asking with its own key (an update); for a
   * name that stands, to be recovered at a new computer; and for a name whose setup is under way, while its claim
   * lasts and for a day after the name was bound (an installer run again for the same note repairs what it made).
   * The last two show nothing: what the package holds is no secret, and a name that stands or is claimed is what
   * keeps the asking to those who have one to name.
   */
  async package(at: number, sig: string, recover = false, setup = false): Promise<boolean> {
    const now = Date.now(), seen = await this.#rules.resolve(this.name, now);
    const head = seen?.head, event = seen?.boxEvent;
    // (bound a day ago at most, and nothing changed since its first entry: the setup that made it may still repair)
    if (setup) return head?.state === "claimed" || (head?.state === "bound" && head.tipDigest === head.firstDigest && head.boxEventDigest === head.firstDigest && now - head.at < SETUP_DAY);
    if (recover) return head?.state === "bound" || (head?.state === "released" && !!head.kept);
    if (head?.state !== "bound" || !event || !("box" in event) || !SIG.test(sig) ||
      !Number.isSafeInteger(at) || Math.abs(now - at) >= 10 * 60_000) return false;
    const ok = await verify(event.box.root, "package", utf8.encode(`${this.name}\n${at}`), sig);
    return ok && await this.#stillBound(head);
  }

  async #stillBound(head: Extract<NameHead, { state: "bound" }>): Promise<boolean> {
    const current = await this.store.getHead(this.name);
    return current?.state === "bound" && current.boxFp === head.boxFp && current.firstDigest === head.firstDigest;
  }

  async trial(op: string, host: string, at: number, sig: string): Promise<string | undefined> {
    const seen = await this.#rules.resolve(this.name), event = seen?.boxEvent;
    if ((op !== "key" && op !== "drop") || seen?.head.state !== "bound" || !event || !("box" in event) || !Number.isSafeInteger(at)) return undefined;
    if (!await verify(event.box.root, "trial", trialText(op, host, this.name, at), sig)) return undefined;
    return await this.#stillBound(seen.head) ? seen.head.boxFp : undefined;
  }
}
