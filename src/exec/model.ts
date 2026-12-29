// The box's own model (SPEC §18, "The person's own model"): the one record the door keeps of it, and the class that
// reads and changes it. A model changes only by a statement one of the person's devices signed (the person's press);
// the door judges the statement, asks the address what it serves (the gateway asks, §12, at the statement's pin), and
// keeps the choice and its key as one replacement of the vault's file.
import { MODEL_AS, MODEL_URL, type ModelAsked, type ModelStated, normalizeModelUrl, parseUnixModelUrl, SECRET_NAME } from "../core/log.ts";
import { isModelAddress, modelNamed, parseNamedUnixModelUrl } from "../core/studio.ts";
import { HASH, ID } from "../core/keys.ts";
import { isSealed, type ModelSaid, sealHash } from "../core/seal.ts";
import { Locked } from "./secrets.ts";
import { clock } from "./door.ts";

// (the scheme an address written without one is given: plain HTTP only on this computer and the person's own network.
// A person who means plain HTTP out there writes http:// themselves, and the card says what that means)
export { MODEL_URL, normalizeModelUrl };

/** Absolute Unix addresses are retained only for reading old records. */
export function canActivateModelUrl(url: string): boolean {
  return isModelAddress(url) && (!url.startsWith("unix://") || (Deno.build.os !== "windows" && !!parseNamedUnixModelUrl(url)));
}

/** How many addresses an hour the door asks what they serve for the daemon's own asking (its agent's `set_model`, §18). */
export const MODEL_LOOKS = 30;
/** A refused look of the daemon's own is answered this long after it was asked, whatever was found. */
export const LOOK_REFUSED_MS = 10_000;

/** The statement that made a choice: its number, its signer (a device's id, or the box's own), its time, its entry in the box log. */
export interface Stated {
  n: number;
  by: string;
  at: number;
  entry: string;
}

/**
 * The record: a model of the person's own (its address, the name of the model there, whether it takes the key the
 * vault keeps beside it, its pin: what the address was when it was looked at, and the secret its key was copied
 * from), or the trial; and the statement that made it (none: it is from before the statement, §18).
 */
export type Choice =
  | { url: string; name?: string; key?: true; as?: string; secret?: string; set?: Stated }
  | { trial: true; set?: Stated };

/** The record as the door keeps it: these fields and no other, each as it is written. */
export function isChoice(c: unknown): c is Choice {
  if (!c || typeof c !== "object" || Array.isArray(c)) return false;
  const v = c as Record<string, unknown>, s = v.set as Record<string, unknown> | undefined;
  const set = s === undefined || !!s && typeof s === "object" && Object.keys(s).join() === "n,by,at,entry" && Number.isSafeInteger(s.n) && (s.n as number) >= 1 &&
      typeof s.by === "string" && ID.test(s.by) && Number.isSafeInteger(s.at) && (s.at as number) >= 0 && typeof s.entry === "string" && HASH.test(s.entry);
  if (v.trial === true) return Object.keys(v).every((k) => k === "trial" || k === "set") && set;
  return Object.keys(v).every((k) => ["url", "name", "key", "as", "secret", "set"].includes(k)) &&
    typeof v.url === "string" && isModelAddress(v.url) &&
    (v.name === undefined || modelNamed(v.name)) && (v.key === undefined || v.key === true) &&
    (v.as === undefined || typeof v.as === "string" && MODEL_AS.test(v.as)) && (v.secret === undefined || typeof v.secret === "string" && SECRET_NAME.test(v.secret)) && set;
}

/**
 * A choice from before the vault kept it (`model.json`, §18): the choice; nothing where there is no file; `unread`
 * where there is one that is not a choice (empty after a power cut, or malformed): that is no choice, and no reason
 * for a door not to start.
 */
export async function readChoice(file: string): Promise<Choice | "unread" | undefined> {
  let text: string;
  try {
    text = await Deno.readTextFile(file);
  } catch (e) {
    return e instanceof Deno.errors.NotFound ? undefined : "unread";
  }
  let c: unknown;
  try {
    c = JSON.parse(text);
  } catch { /* below */ }
  // (as that Io wrote it: an address, a name, whether it takes the vault's key; or the trial. No statement made it.)
  const v = c as Record<string, unknown> | null;
  if (!isChoice(c) || !Object.keys(v!).every((k) => k === "url" || k === "name" || k === "key" || k === "trial")) return "unread";
  return c;
}

/** A model an address serves, and the tokens it takes where its list says so. */
export interface Served {
  id: string;
  window?: number;
}

/**
 * What the gateway says an address serves (§12): the status its list of models was answered with, how many the list
 * names, the first of them, the one asked for by its name if the list names it, and what the address was found to be
 * (`as`: `public`, or the one address it had); or that it did not answer.
 */
export type Probed = { status: number; count: number; models: Served[]; named?: Served; as?: string; wants?: true; https?: true } | { error: string };

/** What the gateway said, taken only in its one shape (it is Io's own, and is checked all the same). */
export function probedOf(v: unknown): Probed {
  const x = v as Record<string, unknown>, served = (m: unknown): m is Served => {
    const s = m as Record<string, unknown>;
    return !!s && typeof s.id === "string" && /^[\x21-\x7e]{1,200}$/.test(s.id) && (s.window === undefined || Number.isSafeInteger(s.window) && (s.window as number) > 0);
  };
  if (x && typeof x.error === "string") return { error: x.error.slice(0, 200) };
  if (!x || !Number.isSafeInteger(x.status) || !Number.isSafeInteger(x.count) || !Array.isArray(x.models) || !x.models.every(served)) return { error: "the gateway answered something else" };
  const as = typeof x.as === "string" && MODEL_AS.test(x.as) ? { as: x.as } : {};
  return {
    status: x.status as number,
    count: x.count as number,
    models: x.models as Served[],
    ...(served(x.named) ? { named: x.named } : {}),
    ...as,
    ...(x.wants === true ? { wants: true as const } : {}),
    ...(x.https === true ? { https: true as const } : {}),
  };
}

/** The model to use of those an address serves: the one named, or the only one; else why not, in a person's words. */
export function pick(p: { count: number; models: Served[]; named?: Served }, name?: string): Served | string {
  const ids = () => p.models.slice(0, 20).map((s) => s.id).join(", ") + (p.count > 20 ? ", …" : "");
  if (!p.count) return "That address does not answer with a list of models: is the model server running, and is that its address (the one it serves its API at, such as http://127.0.0.1:8000/v1)?";
  if (name !== undefined) return p.named?.id === name ? p.named : `That address does not serve ${name}. It serves: ${ids()}.`;
  return p.count === 1 && p.models[0] ? p.models[0] : `That address serves ${p.count} models: name the one to use (${ids()}).`;
}

/**
 * What the door knows of the box's model at a moment (SPEC §18): none; its deployment's trial, and whether the gateway
 * has its key (with when the name's trial ended, and the trial's own words for a refusal, where it said them); or the
 * person's own, by its address and its pin, whether it takes a key, and that key once the door has it.
 */
export type ModelState =
  | { kind: "none" }
  | { kind: "trial"; key: boolean; ended?: number; said?: string }
  | { kind: "own"; url: string; name?: string; as?: string; keyed: boolean; key?: string; missing?: true };

/** Where the choice and its key are kept, as one record (the vault, SPEC §6.9). */
export interface ModelStore {
  readonly choice: Choice | undefined;
  readonly locked: boolean;
  /** Whether a model's key is there at all (known while locked too). */
  readonly hasModel: boolean;
  /** The key kept for the model at this address, and for no other. */
  modelKey(url: string): string | undefined;
  /** The choice and its key, replaced together. */
  setModel(choice: Choice, key?: string): Promise<void>;
}

/** The trial the box's deployment lends, as the door asks it (src/exec/trial.ts). */
export interface TrialLike {
  offer?: { tokens: number; ends?: number; model?: string; context?: number };
  ended?: number;
  refused?: string;
  readonly none: boolean;
  readonly keyed: boolean;
  said(): ModelSaid | undefined;
  stop(): void;
  again(): void;
  drop(): Promise<void>;
}

/** What the gateway is told of the model from now on: one whole line (SPEC §12). */
export interface Pointed {
  url: string;
  keyed?: "door" | "trial" | "missing";
  key?: string;
  as?: string;
}

/** A statement as the door found it in the box log it verified, and what the door judges of it. */
export interface Judged {
  s: ModelStated;
  /** Its signer is in now. */
  in: boolean;
  /** Nothing about who is in has changed since it. */
  current: boolean;
  /** Its running time is the door's own, of this start, at most a quarter of an hour old. */
  fresh: boolean;
  /** The card it names (`s.ask`): what it asks for and whether it is open; nothing: there is none. */
  card?: { model: ModelAsked; open: boolean };
}

export interface ModelDeps {
  store: ModelStore;
  /** The address the computer was told when Io was installed (IO_MODEL_URL): the model until a statement makes one. */
  installed?: string;
  trial?: TrialLike;
  /** The trial's address, where the box's deployment lends one. */
  lent?: string;
  point(p: Pointed): Promise<void>;
  probe(q: { url: string; key?: string; name?: string; as?: string }): Promise<Probed>;
  stated(hash: string): Promise<Judged | undefined>;
  /** Sign the device's query and the answer together so answers cannot be transplanted between looks. */
  signLook?: (payload: string) => Promise<string>;
  /** Whether a device that is in signed this look just now (domain `model look`). */
  lookSigned(device: unknown, url: string, name: string | undefined, time: unknown, sig: unknown): Promise<boolean>;
  /** Probes a saved Studio provider using its stored URL, pin, and Vault-kept key. */
  lookProvider?(providerId: string, name?: string): Promise<Record<string, unknown>>;
  /** Whether any Tier 1 or Tier 2 seat in the active Studio graph uses the trial model. */
  seatsOnTrial?(): boolean;
  /** setModel also changes the active Studio provider in a migrated vault. */
  syncProfiles?(): Promise<void>;
  /** A kept secret by its name: its value, the request it was sealed for, whether it is bound to a host. Throws while the vault is locked. */
  secret(name: string): { value: string; request: string; bound: boolean } | undefined;
  /** Opens a key a device sealed for this door, for this address and name and no other. */
  unseal(device: string, sealed: unknown): Promise<string>;
  /** The vault's copies are brought up to date before a key is kept. */
  review?(): Promise<void>;
  /** The harnesses are started again on the model as it is now. */
  restart(): void;
  log(line: string): void;
  /** For the tests: the pause before a refused look of the daemon's own is answered, and the wait before a held change is made. */
  refusedMs?: number;
  heldMs?: number;
}

const NOT_AN_ADDRESS = "That is not a model's address: http:// or https://, a host, a port if it has one, and a path, or a local socket like unix://local:/v1.";
const BY_STATEMENT = "A model is set by a statement that one of this computer's devices signed.";

/**
 * The box's model at the door (SPEC §18): one record, where the vault keeps it, and everything that reads or changes
 * it. Nothing here remembers the choice: each question reads the record, so there is no second copy to disagree with
 * it. A model changes only by a statement one of the person's devices signed (`set`), which is judged, held, and made
 * when the daemon says its agents are done (`now`), or after a minute and a half.
 */
export class Model {
  #d: ModelDeps;
  /** Whether the model can be asked now: what every start of a harness waits for. */
  readonly reach: Reach;
  #held?: { choice: Choice; key?: string; timer: ReturnType<typeof setTimeout> };
  #studioMoved?: { by: string; n: number; timer: ReturnType<typeof setTimeout> };
  #lending = false;
  #pointedTrial = false;
  #applying?: Promise<void>;
  #chain: Promise<unknown> = Promise.resolve();
  /** When the daemon's own looks were asked, in the computer's running time: they count for an hour of it (SPEC §6.2, §18). */
  #looked: number[] = [];
  #seen = new Set<string>();
  #pointed?: string;

  constructor(d: ModelDeps) {
    this.#d = d;
    // (whether its address answers at all is asked without its key, at its pin where it has one: any answer of its
    // server's will do, and a key goes with a question only at the pin of the statement that names it)
    this.reach = new Reach({
      state: () => this.state(),
      probe: (url) => canActivateModelUrl(url)
        ? d.probe({ url, ...(this.#own()?.as ? { as: this.#own()!.as } : {}) })
        : Promise.resolve({ error: NOT_AN_ADDRESS }),
      log: d.log,
    });
  }

  /** The person's own model, by the record: the choice's, or else what the computer was told. */
  #own(): Extract<ModelState, { kind: "own" }> | undefined {
    const { store, installed } = this.#d, c = store.choice;
    if (c && "trial" in c) return undefined;
    const url = c ? c.url : installed;
    if (!url) return undefined;
    const key = store.modelKey(url), keyed = c ? c.key === true : store.hasModel;
    // (it takes a key and none is there: not one that waits behind a locked vault, one that is gone)
    const missing = keyed && key === undefined && (!store.hasModel || !store.locked);
    return { kind: "own", url, ...(c?.name ? { name: c.name } : {}), ...(c?.as ? { as: c.as } : {}), keyed, ...(key !== undefined ? { key } : {}), ...(missing ? { missing: true as const } : {}) };
  }

  state(): ModelState {
    const t = this.#d.trial;
    return this.#own() ?? (t && !t.none ? { kind: "trial", key: t.keyed, ended: t.ended, said: t.refused } : { kind: "none" });
  }

  /** The address the gateway asks: the person's own, or the trial's. */
  address(): string | undefined {
    return this.#own()?.url ?? this.#d.lent;
  }

  /** Who lends the trial, as the door's list says it: for the harness, which tells its agent. */
  #lender(): { IO_MODEL_TRIAL_BY?: string } {
    const said = this.#d.trial?.said();
    return said && "trial" in said ? { IO_MODEL_TRIAL_BY: said.trial.by } : {};
  }

  /** Who lends a trial the box can go back to: none once the name's trial has ended. */
  #lends(): string | undefined {
    const t = this.#d.trial, said = t?.said(), l = said && "trial" in said ? said.trial : undefined;
    return l && t!.ended === undefined && !(l.ends !== undefined && l.ends <= Date.now()) ? l.by : undefined;
  }

  /** The model as the door's list says it (SPEC §6.8). */
  said(): ModelSaid | undefined {
    const c = this.#d.store.choice, set = c?.set ? { set: { n: c.set.n, by: c.set.by, at: c.set.at } } : {};
    const own = this.#own();
    if (own) {
      // (a choice's key is kept in the vault; the key of the address the computer was told was given at the computer)
      const key = !own.keyed ? undefined : own.missing ? "missing" as const : c ? "kept" as const : "given" as const;
      const secret = c && "url" in c ? c.secret : undefined, lends = this.#lends();
      return { own: own.url, ...(own.name ? { name: own.name } : {}), ...(own.as ? { as: own.as } : {}), ...(key ? { key } : {}), ...(secret && key ? { secret } : {}), ...(lends ? { lends } : {}), ...set };
    }
    const t = this.#d.trial?.said();
    if (t && "trial" in t) return { trial: t.trial, ...set };
    return c?.set ? { set: { n: c.set.n, by: c.set.by, at: c.set.at } } : undefined;
  }

  /** The choice in effect as a statement made it, for the daemon's line: nothing where none has. */
  #made(c = this.#d.store.choice): Record<string, unknown> | undefined {
    if (!c?.set) return undefined;
    const { n, by, at } = c.set;
    return "trial" in c ? { to: "trial", n, by, at } : { to: c.url, ...(c.name ? { name: c.name } : {}), ...(c.as ? { as: c.as } : {}), n, by, at };
  }

  /**
   * What a harness is told of the model: where it is from inside (the gateway's address, under the same path), and
   * `word` in the key's place. On the trial also its tokens a day, once the service lends one, and who lends it (the
   * name its deployment gives itself, as the settings say it); and the name chosen.
   */
  env(gateway: string, word: string): Record<string, string> {
    const own = this.#own(), url = this.address(), offer = this.#d.trial?.offer;
    if (!url || !canActivateModelUrl(url) || !(own || offer)) return {};
    const unix = parseNamedUnixModelUrl(url);
    const path = unix ? unix.path : new URL(url).pathname.replace(/\/$/, "");
    const clean = unix ? url.replace(/\/+$/, "") : `${new URL(url).origin}${path}`;
    return {
      IO_MODEL_URL: `http://${gateway}${path}`,
      IO_MODEL_KEY: word,
      ...(!own && offer ? { IO_MODEL_TRIAL: String(offer.tokens), ...this.#lender() } : {}),
      ...(own ? { IO_MODEL_ADDRESS: clean } : {}),
      ...(own?.name ? { IO_MODEL_NAME: own.name } : {}),
    };
  }

  /** Whether anything in the box needs the trial: the box's own model, an in-flight switch off trial, or a seat in the active Studio graph. */
  #wantsTrial(): boolean {
    return !this.#own() || (!!this.#studioMoved && this.#pointedTrial) || (this.#d.seatsOnTrial?.() ?? false);
  }

  /** At the door's start: the trial is not asked while nothing in the box needs it, and the gateway is told the model. */
  async start(): Promise<void> {
    this.#lending = this.#wantsTrial();
    if (!this.#lending) this.#d.trial?.stop();
    await this.refresh();
  }

  /** Aligns the trial asker before gateway profile/target updates: enables it when needed, drops its key when nothing uses it. */
  async lend(): Promise<void> {
    const wants = this.#wantsTrial();
    if (wants === this.#lending) return;
    this.#lending = wants;
    if (wants) this.#d.trial?.again();
    else await this.#d.trial?.drop().catch(() => this.#d.log("the trial key could not be given up. It expires on its own."));
  }

  /**
   * Records a Studio orchestrator change already persisted in the vault: waits for the daemon's idle `{model:{now:true}}`
   * step (or a fallback timer) before refreshing the gateway target and restarting the orchestrator harness.
   */
  moved(by = "", n = 0): void {
    clearTimeout(this.#studioMoved?.timer);
    const timer = setTimeout(() => void this.#applyStudio().catch((e) => this.#d.log(`the model was not changed: ${String(e?.message ?? e)}`)), this.#d.heldMs ?? 90_000);
    Deno.unrefTimer(timer);
    this.#studioMoved = { by, n, timer };
  }

  #applyStudio(): Promise<Record<string, unknown> | undefined> {
    if (this.#applying) return this.#applying.then(() => undefined);
    const m = this.#studioMoved;
    if (!m) return Promise.resolve(undefined);
    this.#studioMoved = undefined;
    clearTimeout(m.timer);
    let made: Record<string, unknown> | undefined;
    const work = (async () => {
      await this.lend();
      await this.refresh();
      const own = this.#own();
      this.#d.log(`the model is now ${own ? `${own.name ?? "the one"} at ${hostOf(own.url)}` : "the trial"} (studio ${m.n}); the harnesses start again on it`);
      this.#d.restart();
      made = own
        ? { to: own.url, ...(own.name ? { name: own.name } : {}), ...(own.as ? { as: own.as } : {}), n: m.n, by: m.by }
        : { to: "trial", n: m.n, by: m.by };
    })();
    this.#applying = work.finally(() => this.#applying = undefined);
    return work.then(() => made);
  }

  /**
   * The gateway is told the model as the record has it now: its address, its pin and its key in one line, read at one
   * moment. Said when it differs from what was last said (the vault opened, a key came or went, a model was made).
   */
  async refresh(): Promise<void> {
    const own = this.#own(), url = this.address();
    if (url && canActivateModelUrl(url)) {
      const p: Pointed = own
        ? { url, ...(own.keyed ? { keyed: own.missing ? "missing" as const : "door" as const } : {}), ...(own.key !== undefined ? { key: own.key } : {}), ...(own.as ? { as: own.as } : {}) }
        : { url, keyed: "trial" };
      const line = JSON.stringify(p);
      if (line !== this.#pointed) {
        this.#pointed = line;
        await this.#d.point(p).catch((e) => (this.#pointed = undefined, Promise.reject(e)));
      }
      this.#pointedTrial = p.keyed === "trial";
    }
    this.reach.changed();
  }

  /** What the daemon asks on the door's socket, `{model: q}`. */
  async ask(q: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      if (q.now === true) {
        if (this.#held) {
          await this.#apply();
          const made = this.#made();
          return made ? { ok: made } : {};
        }
        if (this.#studioMoved) {
          const made = await this.#applyStudio();
          return made ? { ok: made } : {};
        }
        const made = this.#made();
        return made ? { ok: made } : {};
      }
      // (why no harness is started, by the model's own reason; `soon`: a trial that refused nothing gives its key by itself)
      if (q.why === true) return noAgent(await this.reach.waits(), { refused: !!this.#d.trial?.refused });
      if (q.look && typeof q.look === "object") {
        const answer = await this.#look(q);
        if (!this.#d.signLook || q.sig === undefined || answer.refused !== undefined) return answer;
        const payload = JSON.stringify({ request: q.sig, answer });
        return { ...answer, sig: await this.#d.signLook(payload) };
      }
      if (typeof q.set === "string") {
        // (one statement at a time: each is judged against the choice the one before left)
        const next = this.#chain.then(() => this.#set(q.set as string, q.sealed));
        this.#chain = next.catch(() => {});
        return await next;
      }
      return { refused: BY_STATEMENT };
    } catch (e) {
      return { refused: String((e as Error)?.message ?? e) };
    }
  }

  /** What an address lists, asked without a key (SPEC §18): the daemon's own are counted, a device's signed one is not. */
  async #look(q: Record<string, unknown>): Promise<Record<string, unknown>> {
    const l = q.look as { url?: unknown; providerId?: unknown; name?: unknown } | null;
    const hasUrl = l && typeof l.url === "string" && l.url.trim() !== "";
    const hasProvider = l && typeof l.providerId === "string" && l.providerId.trim() !== "";
    if (hasUrl && hasProvider) return { refused: "Specify either url or providerId, not both." };
    if (l?.name !== undefined && !modelNamed(l.name)) return { refused: "Invalid model name." };
    const name = l?.name;
    const signed = q.sig !== undefined, began = performance.now();

    if (hasProvider) {
      const providerId = (l!.providerId as string).trim();
      if (!signed || typeof q.sig !== "string" || this.#seen.has(q.sig) || !await this.#d.lookSigned(q.device, `provider:${providerId}`, name, q.time, q.sig)) {
        return { refused: "That look was not signed by one of this computer's devices just now: look again." };
      }
      this.#seen.add(q.sig);
      if (this.#seen.size > 512) this.#seen.delete(this.#seen.values().next().value!);
      if (!this.#d.lookProvider) return { refused: "This computer does not support probing saved providers yet." };
      return await this.#d.lookProvider(providerId, name);
    }

    const url = hasUrl ? normalizeModelUrl(l!.url as string) : "";
    if (!canActivateModelUrl(url)) return { refused: NOT_AN_ADDRESS };
    if (signed) {
      if (typeof q.sig !== "string" || this.#seen.has(q.sig) || !await this.#d.lookSigned(q.device, url, name, q.time, q.sig)) {
        return { refused: "That look was not signed by one of this computer's devices just now: look again." };
      }
      this.#seen.add(q.sig);
      if (this.#seen.size > 512) this.#seen.delete(this.#seen.values().next().value!);
    } else {
      const now = clock.up();
      while (this.#looked.length && now - this.#looked[0] > 3600_000) this.#looked.shift();
      if (this.#looked.length >= MODEL_LOOKS) return { refused: `${MODEL_LOOKS} addresses were tried in the last hour: try again later.` };
      this.#looked.push(now);
    }
    const nowChoice = this.#d.store.choice;
    const own = nowChoice && "url" in nowChoice ? nowChoice : undefined;
    const useKept = signed && !!own && own.url === url && own.key === true && !!own.as && !this.#d.store.locked;
    const keptKey = useKept ? this.#d.store.modelKey(url) : undefined;
    const asked = await this.#d.probe({
      url,
      ...(name !== undefined ? { name } : {}),
      ...(keptKey !== undefined && own?.as ? { key: keptKey, as: own.as } : {}),
    });
    this.#d.log(`asked ${hostOf(url)} what it serves: ${"error" in asked ? "no answer" : `${asked.status}, ${asked.count} listed`}`);
    const n = this.#d.store.choice?.set?.n ?? 0;
    const needsAuth = !("error" in asked) && (asked.wants === true || asked.status === 401 || asked.status === 403 || asked.status === 407);
    let r: Record<string, unknown>;
    if ("error" in asked || !asked.as) r = { refused: pick({ count: 0, models: [] }) as string };
    else if (needsAuth) r = { wants: true, as: asked.as, n };
    else if (asked.https && signed) r = { refused: "That address redirects to or requires HTTPS: try https:// instead of http://." };
    else if (asked.status !== 200 || !asked.count) r = { refused: pick({ count: 0, models: [] }) as string };
    else r = { models: asked.models, count: asked.count, as: asked.as, n };
    // (a refusal of the daemon's own look comes after one fixed time, whatever was found: nothing is told by when)
    if (!signed && r.refused !== undefined) await new Promise((done) => setTimeout(done, Math.max(0, (this.#d.refusedMs ?? LOOK_REFUSED_MS) - (performance.now() - began))));
    return r;
  }

  /** A statement, by its entry in the box log: judged, its address asked, and held (SPEC §18). */
  async #set(hash: string, sealed: unknown): Promise<Record<string, unknown>> {
    const { store, trial } = this.#d;
    const j = await this.#d.stated(hash);
    if (!j) return { refused: "That statement is not in this computer's records." };
    const s = j.s;
    if (s.name !== undefined && !modelNamed(s.name)) return { refused: "Invalid model name." };
    if (!j.in) return { refused: "Whoever signed that is not one of this computer's devices any more." };
    if (!j.current) return { refused: "Who is in has changed since that was signed: look again, and press again." };
    await this.#applying?.catch(() => {});
    const n = store.choice?.set?.n ?? 0;
    if (s.n !== n + 1) return { refused: `That would be choice ${s.n} of the model, and this computer is at ${n}: it was made already, or another was made meanwhile. Look again, and press again.` };
    if (!j.fresh) return { refused: "That was signed more than a quarter of an hour ago, or before this computer started again: press again." };
    if (s.ask !== undefined) {
      const m = j.card?.model;
      if (!m || !j.card!.open) return { refused: "That card is closed: the agent asks again if it still wants that model." };
      const key = s.key && "secret" in s.key ? s.key.secret : undefined;
      if (m.to !== s.to || m.name !== s.name || m.as !== s.as || m.secret !== key) return { refused: "That press is not for what the card asks." };
    }
    const set = { n: s.n, by: s.by, at: s.at, entry: s.hash };
    if (s.to === "trial") {
      if (!this.#d.lent || !trial || trial.none) return { refused: "The service this box was set up with lends no trial model." };
      const over = trial.ended ?? (trial.offer?.ends !== undefined && trial.offer.ends <= Date.now() ? trial.offer.ends : undefined);
      if (over !== undefined) return { refused: `The trial of this workspace's name ended on ${new Date(over).toISOString().slice(0, 10)}: it does not renew.` };
      if (!this.#own() && !this.#held) return { refused: "That is the model already." };
      return this.#hold({ trial: true, set });
    }
    if (!canActivateModelUrl(s.to)) return { refused: NOT_AN_ADDRESS };
    // its key: the one the statement names, and no other
    const now = store.choice;
    let key: string | undefined, secret: string | undefined;
    if (s.key && "kept" in s.key) {
      if (!now || !("url" in now) || now.url !== s.to || now.key !== true) return { refused: "No key is kept for that address: give its key with it. A key stays with the address it was given for." };
      if (store.locked) throw new Locked();
      key = store.modelKey(s.to);
      if (key === undefined) return { refused: "This computer's vault no longer holds that model's key: give it again." };
      secret = now.secret;
    } else if (s.key && "secret" in s.key) {
      const k = this.#d.secret(s.key.secret);
      if (!k || k.request !== s.key.request) return { refused: `No secret ${s.key.secret} is kept as that press names it: it was removed or replaced since.` };
      if (k.bound) return { refused: `${s.key.secret} is bound to a host: it is not a model's key.` };
      key = k.value, secret = s.key.secret;
    } else if (s.key) {
      const x = sealed as { request?: unknown; box?: unknown } | undefined;
      if (!x || x.request !== s.key.seal || !isSealed(x, "model-key") || await sealHash(x).catch(() => "") !== s.key.hash) return { refused: "That sealed key is not the one the press names." };
      key = await this.#d.unseal(s.by, sealed);
    }
    if (key !== undefined && store.locked) throw new Locked();
    // the address is asked what it serves, at the pin the statement names, with the key
    const asked = await this.#d.probe({ url: s.to, ...(key !== undefined ? { key } : {}), ...(s.name !== undefined ? { name: s.name } : {}), as: s.as });
    this.#d.log(`asked ${hostOf(s.to)} what it serves: ${"error" in asked ? "no answer" : `${asked.status}, ${asked.count} listed`}`);
    if (!("error" in asked) && (asked.wants === true || asked.status === 401 || asked.status === 403 || asked.status === 407)) {
      return { refused: key !== undefined ? "That address did not take the key." : "That address wants a key: give one with it." };
    }
    const okList = !("error" in asked) && asked.status === 200 ? asked : { count: 0, models: [] };
    const one = s.ask !== undefined && s.name === undefined && okList.count > 1 && okList.models[0]
      ? okList.models[0]
      : pick(okList, s.name);
    if (typeof one === "string") return { refused: one };
    // (the model it is already: the same address at the same pin, the same name, and the key it has or none)
    const same = !!now && "url" in now && now.url === s.to && now.name === one.id && now.as === s.as && (now.key === true) === (key !== undefined) && (key === undefined || (!!s.key && "kept" in s.key));
    if (same && !this.#held) return { refused: "That is the model already." };
    return this.#hold({ url: s.to, name: one.id, ...(key !== undefined ? { key: true as const } : {}), as: s.as!, ...(secret !== undefined && key !== undefined ? { secret } : {}), set }, key);
  }

  /** A change that waits for `now`: the newest takes the place of one that waited. */
  #hold(choice: Choice, key?: string): Record<string, unknown> {
    clearTimeout(this.#held?.timer);
    const timer = setTimeout(() => void this.#apply().catch((e) => this.#d.log(`the model was not changed: ${String(e?.message ?? e)}`)), this.#d.heldMs ?? 90_000);
    this.#held = { choice, key, timer };
    return { ok: this.#made(choice) };
  }

  /** What is held is made: kept, the gateway told, the harnesses started again. One at a time. */
  #apply(): Promise<void> {
    if (this.#applying) return this.#applying;
    const w = this.#held;
    if (!w) return Promise.resolve();
    this.#held = undefined;
    clearTimeout(w.timer);
    const work = (async () => {
      const { store } = this.#d;
      if (w.choice.set) {
        const current = await this.#d.stated(w.choice.set.entry);
        if (!current?.in || !current.current) throw new Error("the Door roster changed before the model took effect");
      }
      if (w.key !== undefined) await this.#d.review?.();
      await store.setModel(w.choice, w.key);
      // A lost profile acknowledgment must not leave the lead on its old persisted choice.
      let retry = false;
      try {
        await this.#d.syncProfiles?.();
      } catch {
        retry = true;
      }
      // (leaving the trial: only drop its key if neither the box's model nor any active Studio seat needs it)
      await this.lend();
      await this.refresh();
      const own = this.#own();
      this.#d.log(`the model is now ${own ? `${own.name ?? "the one"} at ${hostOf(own.url)}` : "the trial"} (choice ${w.choice.set?.n}); the harnesses start again on it`);
      this.#d.restart();
      if (retry) await this.#d.syncProfiles?.();
    })();
    return this.#applying = work.finally(() => this.#applying = undefined);
  }
}

function hostOf(url: string): string {
  const unix = parseUnixModelUrl(url);
  if (unix) return unix.socket;
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/**
 * Whether the box's model can be asked now (SPEC §18, "A harness starts on a model that can be asked"): what the
 * start of a harness waits for, so that its recipe reads the model it will ask and sizes its program by it, and no
 * agent is started on no model. The trial's can once the gateway has its key. The person's own can once its key is
 * there (the vault open, where it takes one) and its address answers the gateway at all: any answer of its server's
 * below 500 (a server that lists nothing is one too; a wrong key is the provider's to say, in the agent's first turn).
 */
export class Reach {
  #o: { state: () => ModelState; probe: (url: string, key?: string) => Promise<Probed>; pauses?: number[]; log?: (line: string) => void };
  #woken = new Set<() => void>();
  #said?: string;

  constructor(o: { state: () => ModelState; probe: (url: string, key?: string) => Promise<Probed>; pauses?: number[]; log?: (line: string) => void }) {
    this.#o = o;
  }

  /** Something changed that may make the model one that can be asked (a key came, the vault opened, a model was set). */
  changed(): void {
    for (const f of [...this.#woken]) f();
  }

  /**
   * Why the model cannot be asked now: its kind, and one sentence for the person (the daemon says it in the
   * conversation, once, while no agent is started); nothing: it can.
   */
  async waits(): Promise<{ kind: "none" | "ended" | "trial" | "locked" | "missing" | "silent"; words: string } | undefined> {
    const s = this.#o.state(), where = "in the settings, in the line that shows the model";
    if (s.kind === "none") return { kind: "none", words: `The agent has no model yet: connect one ${where}. It starts when one is there.` };
    if (s.kind === "trial") {
      if (s.key) return undefined;
      if (s.ended !== undefined) {
        return { kind: "ended", words: `The trial model ended on ${new Date(s.ended).toISOString().slice(0, 10)}: it does not renew. Connect a model of your own ${where}: the agent starts when it is there.` };
      }
      const said = s.said ? ` (${s.said})` : "";
      return { kind: "trial", words: `The agent waits for its trial model: the service that lends it has not given this computer its key${said}. Io keeps asking; you can also connect a model of your own ${where}.` };
    }
    if (s.missing) {
      return { kind: "missing", words: `The model at ${hostOf(s.url)} needs a key that this computer's vault no longer holds. Give its key again ${where}.` };
    }
    if (s.keyed && s.key === undefined) {
      return { kind: "locked", words: "The agent starts once this computer's vault is open: it holds the model's key. One of your devices that was in before opens it as it connects." };
    }
    const p = await this.#o.probe(s.url, s.key);
    if (!("error" in p) && p.status < 500) return undefined;
    return { kind: "silent", words: `The model at ${hostOf(s.url)} does not answer: start it, or choose another ${where}. The agent starts when it answers.` };
  }

  /** The sentence alone. */
  async why(): Promise<string | undefined> {
    return (await this.waits())?.words;
  }

  /** Settles once the model can be asked: looked at now, whenever something changed, and again after a pause that grows to half a minute. */
  async ready(): Promise<void> {
    const pauses = this.#o.pauses ?? [2_000, 5_000, 10_000, 30_000];
    for (let i = 0;; i++) {
      const why = await this.why();
      if (why === undefined) {
        if (this.#said !== undefined) this.#o.log?.("the model can be asked now");
        return void (this.#said = undefined);
      }
      if (why !== this.#said) this.#o.log?.(`no harness is started yet: ${why}`);
      this.#said = why;
      await new Promise<void>((done) => {
        const wake = () => (this.#woken.delete(wake), clearTimeout(t), done());
        const t = setTimeout(wake, pauses[Math.min(i, pauses.length - 1)]);
        this.#woken.add(wake);
      });
    }
  }
}

/**
 * A start of a harness that came to nothing, as the door says it to the person (SPEC §13): how its setup ended, in
 * the door's own words and never the program's (what it printed is in the door's log). `error`: it could not be run at
 * all; `silent`: it was ended for not having said where it listens after so many minutes; else how the program ended.
 */
export function failedStart(how: { code?: number; signal?: string | null; silent?: number; error?: string }): string {
  // deno-lint-ignore no-control-regex -- words a person reads: one line, nothing that moves the cursor
  const error = how.error?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
  const what = error !== undefined ? `it could not be run (${error})` : how.silent !== undefined ? `it was not ready after ${how.silent} minutes`
    : how.signal ? "its setup was ended before it was ready" : how.code ? `its setup ended with an error (exit ${how.code})` : "its setup ended before it was ready";
  return `The agent could not be started: ${what}. Io keeps trying.`;
}

/**
 * The door's answer to why no agent is started (SPEC §13, §18): the model's reason first (`refused`: its trial said no
 * to this computer; one that refused nothing gives its key by itself, `soon`); then a harness whose start came to
 * nothing (`failed`: the door's sentence for it); nothing where one is started, or runs.
 */
export function noAgent(w: { kind: string; words: string } | undefined, o: { refused?: boolean; failed?: string }): { waits?: string; kind?: string; soon?: true } {
  if (w) return { waits: w.words, kind: w.kind, ...(w.kind === "trial" && !o.refused ? { soon: true as const } : {}) };
  return o.failed === undefined ? {} : { waits: o.failed, kind: "failed" };
}
