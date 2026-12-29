// Everything a device and its box say to each other inside the channel. One definition, imported by both sides:
// there is no second copy to drift and no generated contract to keep in step. Each side checks what the other sends
// before doing anything with it (`toBox`, `fromBox`); a message of a kind it does not know is dropped, so either side
// can learn new ones first.
import { b64, CONTROL, hash2, unb64, utf8 } from "./bytes.ts";
import type { GrantAction, SignedGrant } from "./door_auth.ts";
import { type BoxPublic, HASH, ID, isPublic, SIG } from "./keys.ts";
import { type Checkpoint, isRequestId, isRunning, type LogName, MODEL_AS, MODEL_URL, NONCE, RELAY, type Running, SECRET_NAME, parseStatement } from "./log.ts";
import { decodeDoorOffer, isSealed, type Sealed, type SealKey, type SealPurpose } from "./seal.ts";
import { relayOk } from "./setup.ts";
import { type AgentGraph, isModelStudioState, isStudioErrorCode, type ModelStudioState, type ProviderInput, type StudioErrorCode } from "./studio.ts";
import { encodeTuple, SIZE } from "./suite.ts";
import { type Grant, isGrant as isUnlockGrant, isUnlockRequest, type UnlockRequest } from "./vault.ts";
import { exactFields } from "./vault5.ts";

export type SignedGrantWire = { [K in keyof SignedGrant]: SignedGrant[K] extends Uint8Array ? string : SignedGrant[K] };
export type DoorChallenge = Pick<SignedGrantWire, "action" | "challenge" | "bootId" | "expiresMs">;

const grantFields = ["boxFp", "deviceFp", "action", "argsDigest", "rosterHead", "challenge", "bootId", "expiresMs", "sig", "mac"] as const;
export function encodeSignedGrant(grant: SignedGrant): SignedGrantWire {
  const { boxFp, deviceFp, action, argsDigest, rosterHead, challenge, bootId, expiresMs, sig, mac } = grant;
  return { boxFp: b64(boxFp), deviceFp: b64(deviceFp), action, argsDigest: b64(argsDigest), rosterHead: b64(rosterHead),
    challenge: b64(challenge), bootId: b64(bootId), expiresMs, sig: b64(sig), mac: b64(mac) };
}

export function decodeSignedGrant(value: unknown, expectedAction: GrantAction): SignedGrant {
  const x = exactFields(value, grantFields);
  if (!isDoorChallenge({ action: x.action, challenge: x.challenge, bootId: x.bootId, expiresMs: x.expiresMs }) ||
    x.action !== expectedAction || !hash(x.boxFp) || !hash(x.deviceFp) || !hash(x.argsDigest) || !hash(x.rosterHead) ||
    !signature(x.sig) || !hash(x.mac)) throw new Error("door: invalid signed grant");
  return { boxFp: unb64(x.boxFp), deviceFp: unb64(x.deviceFp), action: expectedAction, argsDigest: unb64(x.argsDigest),
    rosterHead: unb64(x.rosterHead), challenge: unb64(x.challenge as string), bootId: unb64(x.bootId as string),
    expiresMs: x.expiresMs as number, sig: unb64(x.sig), mac: unb64(x.mac) };
}

/**
 * Bind the Door grant to the operation. Use statement UTF-8 for decide.allow and device.add, the raw entry hash
 * for model, and the raw request ID followed by the raw seal hash for let.
 */
export function grantArgs(action: GrantAction, ...fields: Uint8Array[]): Promise<Uint8Array> {
  return hash2(encodeTuple("grant-args", utf8.encode(action), ...fields));
}

export async function letRequest(requestId: string): Promise<string> {
  if (!isRequestId(requestId)) throw new Error("invalid enrollment request");
  return b64(await hash2(encodeTuple("let-request", unb64(requestId))));
}

/** The signed bytes for a stop request, scoped to one box, target, nonce, and (when present) Door boot ID. */
export function stopText(boxId: string, target: string, nonce: string, boot?: string): Uint8Array {
  return boot === undefined
    ? encodeTuple("stop", unb64(boxId, SIZE.id), utf8.encode(target), unb64(nonce, SIZE.id))
    : encodeTuple("stop", unb64(boxId, SIZE.id), utf8.encode(target), unb64(nonce, SIZE.id), unb64(boot, SIZE.id));
}

export { RELAY };

/**
 * `id`: a number the device chooses for a request that changes something. The box answers each with `done` (and the
 * entry it made) or `error`, carrying the same number: a device knows what became of what it asked, not only that it
 * was sent.
 */
export type ToBox =
  | { t: "sync"; log: LogName; from: number } // send me this log from entry `from` on, then live
  // to: participants (default the lead); as: a guest's agent; ref: a mark of the device's, so sending again is harmless
  | { t: "say"; id?: number; text: string; to?: string[]; as?: string; ref?: string }
  | { t: "stop"; id?: number; target: string; nonce: string; boot?: string; sig: string } // stop an agent's (or a worker's) current work, or a running script
  | { t: "ask"; id?: number; command: string; cwd?: string; timeout?: number; sudo?: boolean; ref?: string } // you ask for a host script yourself
  | { t: "sign"; id?: number; text: string; sig: string }
  | { t: "decide"; id?: number; text: string; sig: string; grant?: SignedGrantWire }
  | { t: "device.add"; id?: number; text: string; sig: string; grant?: SignedGrantWire }
  | { t: "door.challenge"; id: number; action: GrantAction }
  | { t: "letkey"; id: number; request: string }
  | ({ t: "let"; id?: number; requestId: string; grant: SignedGrantWire } & Sealed<"let-note">) // a signed statement for the box log (see log.ts)
  | { t: "files"; id: number; op: "list" | "read" | "write" | "chunk" | "zip" | "put"; path: string; text?: string; rev?: string; as?: string; offset?: number; len?: number } // members; a guest in the shared folder only (`as`: which of its invited agents writes)
  | { t: "term"; id: number; op: "open"; cmd?: string } // members only: a shell (or one command) in the sandbox
  | { t: "term"; id: number; op: "in"; data: string }
  | { t: "term"; id: number; op: "close" }
  | { t: "screen"; op: "watch" | "unwatch" } // members only: the workspace's desktop, live
  | { t: "screen"; op: "input"; input: ScreenInput } // members only: taking it over (a click, a key, some text)
  | { t: "ping" } // answered with `pong` by the box itself: the whole way is alive, not only the nearest hop
  // ask the door, through the box, how far it has read: the answer is a `checkpoint` with this `nonce` in it (made
  // after the question, then), signed by the door
  | { t: "attest"; nonce?: string }
  // what you pick of what the box's agent asked: the card (its entry's hash), and for each of its questions the
  // places picked among its options
  | { t: "answer"; id?: number; question: string; picked: number[][] }
  // ask the door, through the box, for the key a secret for that request is sealed for: answered with `sealkey`
  | { t: "sealkey"; id: number; request: string }
  // a secret the box's agent asked for, sealed by this device for the door's key for that request (seal.ts): the box
  // passes it on, and cannot read it
  | ({ t: "secret"; id?: number } & Sealed<"secret">)
  // ask the door, through the box, what secrets it keeps: answered with its signed list, this `nonce` in it.
  // `forget`: a secret's name, which the door lets go of first
  | { t: "secrets"; id: number; nonce: string; forget?: string }
  // ask the door, through the box, for this device's copy of the vault's key (§6.9): answered with `vaultkey`
  | { t: "vaultkey"; id: number }
  // the vault's key, sealed by this device for the door's key for this start (vault.ts): the box passes it on
  | ({ t: "unlock"; id: number } & Grant)
  // the box's model (§18). `look`: what an address lists, asked without a key: signed by this device (domain `model
  // look`) with the door's running time it was given. `set`: the device's statement that names the model is in the
  // box log (`sign`, its entry here): the door is to judge and make it; `sealed`: the key its seal names, sealed for
  // the door's key for that one seal and for that address. Answered with `model`. Nothing else sets a model.
  | { t: "model"; id: number; look?: { url?: string; providerId?: string; name?: string; time: Running; sig: string }; set?: string; sealed?: Sealed<"model-key">; grant?: SignedGrantWire; fresh?: true }
  // Multi-provider & 3-tier Agent Graph Studio RPCs (SPEC: Agent Graph Studio).
  | {
    t: "studio";
    id: number;
    op: "get" | "saveProvider" | "removeProvider" | "saveGraph" | "activateGraph" | "deleteGraph";
    input?: ProviderInput;
    providerId?: string;
    graph?: AgentGraph;
    activate?: boolean;
    graphId?: string;
    shown?: number;
    sealed?: Sealed<"model-key">;
    secretRequest?: string;
    grant?: SignedGrantWire;
    fresh?: true;
  }
  // the box's records are to follow the rules this Io reads (§5.2), before a model is first stated: the door signs
  // the computer's statement, the box stores it; answered `done`
  | { t: "rules"; id: number }
  // ask the door, through the box, for a key to seal the model's key for: answered with `modelkey`
  | { t: "modelkey"; id: number }
  // Browser use (SPEC §7, §11): this device's own word on lending its browser to the person's own agent. `can`: it is a
  // browser that may lend itself; `grant`: the grant the person gave here stands, for `left` seconds more by this
  // device's clock, and (`task`) ends with the agent's task. Or `no`: the person said not now to the card; or `stop`
  // (from any device): browser use is to end wherever it stands
  | { t: "browser"; can: boolean; grant?: BrowserGrant }
  | { t: "browser"; no: true }
  | { t: "browser"; stop: true }
  // the answer to a `browse`: what was done, as text, and a picture where one was asked for; or why not
  | { t: "browsed"; id: number; text?: string; image?: BrowserImage; error?: string }
  // capability acknowledgement sent only in reply to a box's `caps` message (never sent to a v0.3.7 box)
  | { t: "caps"; v: 2 }
  // every connection's first message, under the session's keys: proves the caller holds its key
  | { t: "ready" };

/** A grant for browser use, as its device says it stands (SPEC §11). */
export interface BrowserGrant {
  left: number; // seconds, by that device's clock: at most an hour
  task: boolean; // it ends when the agent's task does
  given: number; // when it was given, in the door's time as that device counts it (ms): the one given last stands
}
/** A picture of a page, as a device sends it: a JPEG (base64) and its size. */
export interface BrowserImage {
  jpeg: string;
  w: number;
  h: number;
}
/** What the person's own agent may do in a browser lent to it (SPEC §13, the `browser` tool). */
export const BROWSER_ACTIONS = ["look", "click", "type", "key", "scroll", "screenshot", "open", "tabs"] as const;
export type BrowserAction = typeof BROWSER_ACTIONS[number];
/** One call of the agent's, as the box carries it to the device that lends its browser: the tool's own fields. */
export interface BrowserCall {
  action: BrowserAction;
  n?: number; // a thing to act on, by its number in the last look
  x?: number; // a point of the view, from a screenshot
  y?: number;
  text?: string; // what to type; with look, only the lines that hold it
  key?: string;
  dy?: number; // pixels to scroll, down for more
  url?: string;
  tab?: string; // a tab's handle (t1, t2…), or "new" with open
}
/** The lent browsers, as the box tells every device (`working`: a call of the agent's is under way there). */
export interface BrowserInfo {
  device: string;
  name: string;
  left: number;
  task: boolean;
  working: boolean;
}

/**
 * What a person does on the workspace's desktop when they take it over, in its pixels. `button`: 1, 2 or 3 (left,
 * middle, right; 1 unless said). A click is a press and a release; `down` and `up` are each of their own (a drag).
 * `key`: a key by the name a browser gives it, or keys held together joined by `+` ("Control+l").
 */
export type ScreenInput =
  | { type: "click" | "move" | "down" | "up"; x: number; y: number; button?: 1 | 2 | 3 }
  | { type: "scroll"; x: number; y: number; dy: number }
  | { type: "key"; key: string }
  | { type: "text"; text: string }
  | { type: "take" } // the desktop is the person's from here, before they do anything on it
  | { type: "release" }; // the person hands the desktop back to the agent

/** The most text one step on the desktop types, in UTF-16 code units: what every check of it counts. */
export const SCREEN_TEXT = 4096;
/** What one step types of a text: all of it, or as much as fits, cut between two characters (half of one has no key). */
export function screenText(text: string): string {
  if (text.length <= SCREEN_TEXT) return text;
  return text.slice(0, text.codePointAt(SCREEN_TEXT - 1)! > 0xffff ? SCREEN_TEXT - 1 : SCREEN_TEXT);
}

/**
 * One picture of the workspace's desktop: a JPEG (base64) and its size (`url` and `title` are empty: a desktop names no
 * page). Or, with `down`, no picture: the desktop is not running, and why, in one of the desktop service's two words
 * (`install`: what it needs is not installed in the machine; `start`: it stopped as it started).
 */
export interface ScreenFrame {
  n: number;
  jpeg: string;
  w: number;
  h: number;
  url: string;
  title: string;
  down?: string;
}
/** The words a `down` is made of. */
export const SCREEN_DOWN = /^(install|start)$/;

export type FromBox =
  // `member`: one of the box's devices (or the computer's own key). `removed`: this key was a device and was removed:
  // it may still read the box log, where the removal is, signed. Exact v0.3.7 shape so older clients never reject hello.
  | { t: "hello"; you: string; member: boolean; removed?: boolean }
  // Separate optional capabilities frame sent right after `hello`: older clients drop unknown message types safely.
  | { t: "caps"; studio?: true; freshContext?: true; stopBoot?: true; agents2?: true; modelSig?: true; filesPage?: true }
  // the box's last word before it closes the connection, said inside the channel (whoever carries the connection
  // cannot say it): why. Another reason than these is a plain close.
  | { t: "bye"; why: "replaced" | "removed" | "uninvited" | "behind" | "refused" }
  // a sync arrives in pages of at most about 1 MiB; `more` until the last page. A guest gets `{"hidden":[seq,prev,hash]}`
  // in place of everything but what was said: its place in the chain, as the box tells it, and nothing of its content.
  // `prev`: the hash of the entry before `from`, on a page a device or the console asked for from past the first
  | { t: "entries"; log: LogName; from: number; records: string[]; more?: boolean; prev?: string }
  | { t: "done"; id: number; hash?: string } // what you asked was done; `hash`: the entry it became
  // it was not (with `id`), or something else went wrong. `size`, `limit`: it was a `say` whose text is too long:
  // how many characters it has, and how many a message may have (for a device to say in its own words)
  | { t: "error"; id?: number; message: string; size?: number; limit?: number }
  | ({ t: "checkpoint"; locked?: true } & Checkpoint) // how far the door has read, signed by it (log.ts): members only. `locked`: the door's vault is (not signed)
  | { t: "pong" }
  // streaming text, not stored; the final message is an entry. The first one a device is sent for an agent that is
  // in the middle of a message holds all of that message so far
  | { t: "delta"; agent: string; text: string }
  // who the agents are now. What one of them was writing is void once a list names it as not working
  | { t: "agents"; agents: AgentInfo[] }
  | { t: "files"; id: number; result?: unknown; error?: string }
  | { t: "term"; id: number; data?: string; closed?: string } // output, or the end (the reason, e.g. "exit 0")
  | ({ t: "screen" } & ScreenFrame) // while a device watches, newer pictures of the desktop as they come (a slow device misses some)
  | ({ t: "sealkey"; id: number } & SealKey) // the key the door made for one request's secret, signed by it (seal.ts)
  | { t: "secrets"; id: number; text: string; sig: string } // the door's list of the secrets it keeps, signed by it (seal.ts)
  | ({ t: "vaultkey"; id: number } & ({ open: true } | UnlockRequest)) // the vault is open, or this device's copy of its key (vault.ts)
  | ({ t: "letkey" | "modelkey"; id: number } & SealKey)
  | ({ t: "door.challenge"; id: number } & DoorChallenge) // a challenge scoped to the device, action and Door boot
  // what the door said of the model (§18): what it set (in effect once the agent is done with what it is doing), what
  // the address lists (the first 64, and how many), or why not
  | ({ t: "model"; id: number } & ModelAnswer)
  | { t: "studio"; id?: number; state?: ModelStudioState; n?: number; error?: string; code?: StudioErrorCode }
  // Browser use (SPEC §7, §11). To the device that lends its browser: one call of the agent's, which that device judges
  // by its own grant and does or refuses. To the devices that can lend theirs: the agent asks for a browser (`want`,
  // with what it would do there), or no longer (null). To the device that lends: its grant is to end, and why
  // (`stopped`: the person, from another device; `done`: the agent's task ended; `elsewhere`: the person lent another
  // browser; `agent`: the person stopped the agent). To every device: who lends a browser now
  | ({ t: "browse"; id: number; agent: string } & BrowserCall) // (`agent`: whose call it is: the device holds it to its grant)
  | { t: "browser"; want: { agent: string; doing: string } | null }
  | { t: "browser"; end: "stopped" | "done" | "elsewhere" | "agent" }
  | { t: "browsers"; list: BrowserInfo[] };

/** The model the door took from a statement: `trial`, or its address, the name there and its pin; the statement's number, signer and time. */
export interface ModelMade {
  to: string;
  name?: string;
  as?: string;
  n: number;
  by: string;
  at: number;
}
/**
 * What the door answers of the model: what it took (`ok`); or what an address lists (`models`, `count`) or that it
 * wants a key (`wants`), with what the address is (`as`) and the number of the choice in effect (`n`); or why not.
 */
export interface ModelAnswer {
  ok?: ModelMade;
  models?: { id: string; window?: number }[];
  count?: number;
  wants?: true;
  as?: string;
  n?: number;
  sig?: string;
  refused?: string;
}

const STOP_TARGET = /^[A-Za-z0-9._-]{1,40}(\/[A-Za-z0-9._-]{1,40}){0,2}$/;
const MODEL_ID = /^[\x21-\x7e]{1,200}$/;
const isModelMade = (v: unknown): v is ModelMade => {
  const o = v as Record<string, unknown>;
  if (!fields(o, "to name as n by at") || !int(o.n, 1, BIG) || !identity(o.by) || !int(o.at, 0, BIG)) return false;
  if (o.to === "trial") return o.name === undefined && o.as === undefined;
  return str(o.to, 2000) && MODEL_URL.test(o.to as string) && opt(o.name, (n) => str(n, 200) && PLAIN.test(n as string)) && opt(o.as, (a) => str(a, 45) && MODEL_AS.test(a as string));
};
const isListed = (v: unknown) => Array.isArray(v) && v.length <= 64 && v.every((m) => fields(m, "id window") && str(m.id, 200) && MODEL_ID.test(m.id) && opt(m.window, (w) => int(w, 1, BIG)));

/** The door's answer of the model, in the shape a device is sent it: what holds of it, and nothing else. */
export function modelAnswer(r: Record<string, unknown>): ModelAnswer {
  if (typeof r.refused === "string") return { refused: r.refused.slice(0, 4000) };
  if (isModelMade(r.ok)) return { ok: { to: r.ok.to, ...(r.ok.name !== undefined ? { name: r.ok.name } : {}), ...(r.ok.as !== undefined ? { as: r.ok.as } : {}), n: r.ok.n, by: r.ok.by, at: r.ok.at } };
  const sig = typeof r.sig === "string" && SIG.test(r.sig) ? { sig: r.sig } : {};
  const looked = typeof r.as === "string" && MODEL_AS.test(r.as) && int(r.n, 0, BIG) ? { as: r.as, n: r.n as number } : undefined;
  if (looked && r.wants === true) return { wants: true, ...looked, ...sig };
  if (looked && isListed(r.models)) return { models: r.models as ModelAnswer["models"], ...(Number.isSafeInteger(r.count) ? { count: r.count as number } : {}), ...looked, ...sig };
  return { refused: "your computer's door answered something else" };
}

export interface AgentInfo {
  name: string; // "lead", a worker such as "lead/tests", Tier 1 Linux user, or Tier 2 "<tier1>/sub-1"
  state: "working" | "idle" | "gone"; // gone: its software went away (Io attaches to it again)
  note?: string;
  // (the person's own agent, while none is attached: it is being set up, started or connected, SPEC §13. `gone`
  // while nothing waits for it, `working` while what the person said does)
  coming?: true;
  tier?: 0 | 1 | 2;
  graphId?: string;
  seatId?: string;
  parent?: string;
  subsubActive?: number;
  subsubMax?: number;
}

/** The most characters a message holds (the log's own rule, §5.3): a longer `say` is told so, with this number. */
export const SAY_MAX = 64 << 10;

const B64 = /^[A-Za-z0-9+/]*={0,2}$/, B64URL = /^[A-Za-z0-9_-]+$/;
/** One line of plain text: nothing that steers a screen (the one list, bytes.ts), no tab, no line break. */
const PLAIN = { test: (v: string) => !CONTROL.test(v) && !/[\n\t]/.test(v) };
const BIG = Number.MAX_SAFE_INTEGER;
const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const int = (v: unknown, lo: number, hi: number) => Number.isSafeInteger(v) && (v as number) >= lo && (v as number) <= hi;
const canonical = (pattern: RegExp) => (v: unknown): v is string => typeof v === "string" && pattern.test(v);
const hash = canonical(HASH), identity = canonical(ID), signature = canonical(SIG);
const action = (v: unknown): v is GrantAction => v === "decide.allow" || v === "device.add" || v === "model" || v === "let";
const fields = (value: unknown, allowed: string): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
  Object.keys(value).every((k) => allowed.split(" ").includes(k));

function isDoorChallenge(x: unknown): x is DoorChallenge {
  return fields(x, "action challenge bootId expiresMs") && action(x.action) && identity(x.challenge) &&
    identity(x.bootId) && int(x.expiresMs, 0, BIG);
}

function isGrant(value: unknown, action: GrantAction): boolean {
  try {
    decodeSignedGrant(value, action);
    return true;
  } catch {
    return false;
  }
}

function isOffer(offer: unknown, purpose: SealPurpose): boolean {
  try {
    decodeDoorOffer(offer, purpose);
    return true;
  } catch {
    return false;
  }
}

const opt = (v: unknown, ok: (v: unknown) => boolean) => v === undefined || ok(v);

const FROM_FIELDS: Record<string, string> = {
  hello: "t you member removed", caps: "t studio freshContext stopBoot agents2 modelSig filesPage", bye: "t why", entries: "t log from records more prev", done: "t id hash",
  error: "t id message size limit", checkpoint: "t box chat at nonce sig time locked", pong: "t",
  delta: "t agent text", agents: "t agents",
  files: "t id result error", term: "t id data closed", screen: "t n jpeg w h url title down",
  secrets: "t id text sig", sealkey: "t id request offer", modelkey: "t id request offer",
  letkey: "t id request offer", "door.challenge": "t id action challenge bootId expiresMs",
  model: "t id ok models count wants as n sig refused", studio: "t id state n error code", vaultkey: "t id open epoch wrap offer",
  browse: "t id agent action n x y text key dy url tab", browser: "t want end", browsers: "t list",
};

const TO_FIELDS: Record<string, string> = {
  sync: "t log from", say: "t id text to as ref", stop: "t id target nonce boot sig", ask: "t id command cwd timeout sudo ref",
  sign: "t id text sig", decide: "t id text sig grant", "device.add": "t id text sig grant",
  "door.challenge": "t id action", files: "t id op path text rev as offset len",
  term: "t id op cmd data", screen: "t op input", ping: "t", attest: "t nonce", answer: "t id question picked",
  sealkey: "t id request", letkey: "t id request", secret: "t id request purpose envelope",
  let: "t id request requestId purpose envelope grant", secrets: "t id nonce forget", vaultkey: "t id",
  unlock: "t id envelope", model: "t id look set sealed grant fresh", studio: "t id op input providerId graph activate graphId shown sealed secretRequest grant fresh",
  rules: "t id", modelkey: "t id",
  browser: "t can grant no stop", browsed: "t id text image error", caps: "t v", ready: "t",
};

/**
 * A message from the box, checked before a device does anything with it. The box is the person's own, but what it
 * passes on comes from the sandbox and the network, and a device shows it on the screen where approvals are given:
 * every field has a type, a size and, where it is shown, a shape. Returns null for anything else (it is dropped).
 */
export function fromBox(m: unknown): FromBox | null {
  if (!m || typeof m !== "object") return null;
  const x = m as Record<string, unknown>;
  if (typeof x.t !== "string" || !Object.hasOwn(FROM_FIELDS, x.t) || !fields(m, FROM_FIELDS[x.t])) return null;
  const place = (p: unknown) => {
    const y = p as Record<string, unknown>;
    return fields(p, "seq hash") && int(y.seq, -1, BIG) && hash(y.hash);
  };
  let ok = false;
  switch (x.t) {
    case "hello":
      ok = identity(x.you) && typeof x.member === "boolean" && opt(x.removed, (v) => typeof v === "boolean");
      break;
    case "caps":
      ok = opt(x.studio, (v) => v === true) && opt(x.freshContext, (v) => v === true) && opt(x.stopBoot, (v) => v === true) &&
        opt(x.agents2, (v) => v === true) && opt(x.modelSig, (v) => v === true) && opt(x.filesPage, (v) => v === true);
      break;
    case "bye":
      ok = ["replaced", "removed", "uninvited", "behind", "refused"].includes(x.why as string);
      break;
    case "entries":
      ok = (x.log === "box" || x.log === "chat") && int(x.from, 0, BIG) && Array.isArray(x.records) && x.records.length <= 100_000 && x.records.every((record) => typeof record === "string") &&
        opt(x.more, (v) => typeof v === "boolean") && opt(x.prev, hash);
      break;
    case "done":
      ok = int(x.id, 0, BIG) && opt(x.hash, (v) => hash(v));
      break;
    case "error":
      ok = opt(x.id, (v) => int(v, 0, BIG)) && str(x.message, 4000) && opt(x.size, (v) => int(v, 0, BIG)) && opt(x.limit, (v) => int(v, 0, BIG));
      break;
    case "checkpoint":
      ok = place(x.box) && place(x.chat) && int(x.at, 0, BIG) && str(x.nonce, 32) && NONCE.test(x.nonce) && signature(x.sig) && isRunning(x.time) &&
        opt(x.locked, (v) => v === true);
      break;
    case "pong":
      ok = true;
      break;
    case "delta":
      ok = str(x.agent, 200) && PLAIN.test(x.agent) && str(x.text, 64 << 10);
      break;
    case "agents":
      ok = Array.isArray(x.agents) && x.agents.length <= 128 && x.agents.every((a) =>
        fields(a, "name state note coming tier graphId seatId parent subsubActive subsubMax") && str(a.name, 130) && PLAIN.test(a.name) &&
        (a.state === "working" || a.state === "idle" || a.state === "gone") && opt(a.note, (v) => str(v, 200)) && opt(a.coming, (v) => v === true) &&
        opt(a.tier, (v) => v === 0 || v === 1 || v === 2) &&
        opt(a.graphId, (v) => str(v, 64) && PLAIN.test(v)) &&
        opt(a.seatId, (v) => str(v, 64) && PLAIN.test(v)) &&
        opt(a.parent, (v) => str(v, 130) && PLAIN.test(v)) &&
        opt(a.subsubActive, (v) => int(v, 0, 64)) &&
        opt(a.subsubMax, (v) => int(v, 0, 64))
      );
      break;
    case "files":
      ok = int(x.id, 0, BIG) && opt(x.error, (v) => str(v, 4000));
      break;
    case "term":
      ok = int(x.id, 0, BIG) && opt(x.data, (v) => str(v, 4 << 20)) && opt(x.closed, (v) => str(v, 4000));
      break;
    case "screen":
      ok = int(x.n, 0, BIG) && str(x.jpeg, 3 << 20) && B64.test(x.jpeg) && int(x.w, 1, 16384) && int(x.h, 1, 16384) &&
        str(x.url, 2000) && str(x.title, 300) && opt(x.down, (v) => str(v, 100) && SCREEN_DOWN.test(v) && x.jpeg === "");
      break;
    case "secrets":
      ok = int(x.id, 0, BIG) && str(x.text, 64 << 10) && signature(x.sig);
      break;
    case "sealkey":
    case "modelkey":
    case "letkey":
      ok = int(x.id, 0, BIG) && hash(x.request) && isOffer(x.offer, x.t === "sealkey" ? "secret" : x.t === "modelkey" ? "model-key" : "let-note");
      break;
    case "door.challenge":
      ok = int(x.id, 0, BIG) && isDoorChallenge({ action: x.action, challenge: x.challenge, bootId: x.bootId, expiresMs: x.expiresMs });
      break;
    case "model":
      // (one of the three, and each in its shape: what a device shows of it is a line and a list in the settings)
      ok = int(x.id, 0, BIG) && [x.ok, x.models, x.wants, x.refused].filter((v) => v !== undefined).length === 1 && opt(x.ok, isModelMade) &&
        opt(x.models, isListed) && opt(x.count, (v) => int(v, 0, BIG)) && opt(x.wants, (v) => v === true) && opt(x.refused, (v) => str(v, 4000)) &&
        // (what an address is, and the number in effect: with what a look found, and only then; optional Door signature on look)
        (x.models !== undefined || x.wants !== undefined
          ? str(x.as, 45) && MODEL_AS.test(x.as as string) && int(x.n, 0, BIG) && opt(x.sig, signature)
          : x.as === undefined && x.n === undefined && x.sig === undefined);
      break;
    case "studio":
      if (x.id === undefined) {
        ok = int(x.n, 0, BIG) && x.state === undefined && x.error === undefined && x.code === undefined;
      } else {
        ok = int(x.id, 0, BIG) && x.n === undefined && (
          (x.state !== undefined && x.error === undefined && x.code === undefined && isModelStudioState(x.state)) ||
          (x.state === undefined && str(x.error, 4000) && opt(x.code, isStudioErrorCode))
        );
      }
      break;
    case "vaultkey":
      ok = int(x.id, 0, BIG) && (x.open === true ? fields(x, "t id open") : isUnlockRequest({ epoch: x.epoch, wrap: x.wrap, offer: x.offer }) && x.open === undefined);
      break;
    case "browse":
      ok = int(x.id, 0, BIG) && str(x.agent, 130) && PLAIN.test(x.agent as string) && browserCall(x);
      break;
    case "browser":
      ok = "want" in x
        ? x.end === undefined && (x.want === null || (fields(x.want, "agent doing") && str(x.want.agent, 130) && PLAIN.test(x.want.agent) &&
          str(x.want.doing, 300) && PLAIN.test(x.want.doing)))
        : x.end === "stopped" || x.end === "done" || x.end === "elsewhere" || x.end === "agent";
      break;
    case "browsers":
      ok = Array.isArray(x.list) && x.list.length <= 16 && x.list.every((b) =>
        fields(b, "device name left task working") && identity(b.device) && str(b.name, 80) && PLAIN.test(b.name) && int(b.left, 0, 3600) &&
        typeof b.task === "boolean" && typeof b.working === "boolean"
      );
      break;
  }
  return ok ? m as FromBox : null;
}

/**
 * One call of the agent's in a browser, exactly as the tool has it (SPEC §13): an action, and of the fields only those
 * that are of their kind and size. What it may do there is the device's to judge; this is only its form.
 */
export function browserCall(x: Record<string, unknown>): boolean {
  return BROWSER_ACTIONS.includes(x.action as BrowserAction) && opt(x.n, (v) => int(v, 1, 1_000_000)) && opt(x.x, (v) => int(v, 0, 16384)) &&
    opt(x.y, (v) => int(v, 0, 16384)) && opt(x.text, (v) => str(v, 4096)) && opt(x.key, (v) => str(v, 40) && PLAIN.test(v as string)) &&
    opt(x.dy, (v) => int(v, -100_000, 100_000)) && opt(x.url, (v) => str(v, 2048) && PLAIN.test(v as string)) && opt(x.tab, (v) => str(v, 16) && /^(t\d{1,6}|new)$/.test(v as string));
}

/**
 * A message from a device (or a guest box), checked by the box before it acts: the mirror of `fromBox`. The types
 * above describe what an honest device sends; this is what holds when the sender is not one. The log's own rules
 * still judge anything that is stored. Returns null for anything else.
 */
export function toBox(m: unknown): ToBox | null {
  if (!m || typeof m !== "object") return null;
  const x = m as Record<string, unknown>;
  if (typeof x.t !== "string" || !Object.hasOwn(TO_FIELDS, x.t) || !fields(m, TO_FIELDS[x.t])) return null;
  const id = opt(x.id, (v) => int(v, 0, BIG)), ref = opt(x.ref, (v) => str(v, 32) && B64URL.test(v as string));
  let ok = false;
  switch (x.t) {
    case "sync":
      ok = (x.log === "box" || x.log === "chat") && int(x.from, 0, BIG);
      break;
    case "say":
      ok = id && ref && str(x.text, SAY_MAX) && opt(x.to, (v) => Array.isArray(v) && v.length <= 16 && v.every((t) => str(t, 130))) &&
        opt(x.as, (v) => str(v, 40));
      break;
    case "stop":
      ok = id && str(x.target, 200) && (STOP_TARGET.test(x.target) || hash(x.target)) && identity(x.nonce) && opt(x.boot, identity) && signature(x.sig);
      break;
    case "ask":
      ok = id && ref && str(x.command, 8192) && opt(x.cwd, (v) => str(v, 4096)) && opt(x.timeout, (v) => int(v, 1, 3600)) &&
        opt(x.sudo, (v) => typeof v === "boolean");
      break;
    case "sign":
    case "decide":
    case "device.add": {
      const body = parseStatement(x.text);
      if (!body || !id || !signature(x.sig)) break;
      if (x.t === "sign") ok = body.type !== "decide" && body.type !== "device.add";
      else if (x.t === "device.add") ok = body.type === "device.add" && opt(x.grant, (g) => isGrant(g, "device.add"));
      else ok = body.type === "decide" && typeof body.run === "boolean" &&
        (body.run ? opt(x.grant, (g) => isGrant(g, "decide.allow")) : x.grant === undefined);
      break;
    }
    case "door.challenge":
      ok = int(x.id, 0, BIG) && action(x.action);
      break;
    case "let":
      ok = id && isRequestId(x.requestId) && isSealed({ request: x.request, purpose: x.purpose, envelope: x.envelope }, "let-note") && isGrant(x.grant, "let");
      break;
    case "files":
      // (a write says what to write: nothing is ever written because a field was left out)
      ok = int(x.id, 0, BIG) && (x.op === "list" || x.op === "read" || x.op === "write" || x.op === "chunk" || x.op === "zip" || x.op === "put") &&
        str(x.path, 4096) && x.path.startsWith("/") && opt(x.as, (v) => str(v, 40)) &&
        (x.op === "write"
          ? str(x.text, 4 << 20) && opt(x.rev, (v) => str(v, 64)) && x.offset === undefined && x.len === undefined
          : x.op === "put"
          ? str(x.text, 3 << 20) && opt(x.rev, (v) => str(v, 64)) && opt(x.offset, (v) => int(v, 0, BIG)) && x.len === undefined
          : x.op === "chunk"
          ? x.text === undefined && opt(x.rev, (v) => str(v, 64)) && opt(x.offset, (v) => int(v, 0, BIG)) && opt(x.len, (v) => int(v, 1, 2 << 20))
          : x.op === "list"
          ? x.text === undefined && x.rev === undefined && opt(x.offset, (v) => int(v, 0, BIG)) && opt(x.len, (v) => int(v, 1, 5000))
          : x.text === undefined && x.rev === undefined && x.offset === undefined && x.len === undefined);
      break;
    case "term":
      ok = int(x.id, 0, BIG) && (
        (x.op === "open" && x.data === undefined && opt(x.cmd, (v) => str(v, 8192))) ||
        (x.op === "in" && x.cmd === undefined && str(x.data, 1 << 16)) ||
        (x.op === "close" && x.cmd === undefined && x.data === undefined)
      );
      break;
    case "screen":
      ok = x.op === "input" ? screenInput(x.input) : (x.op === "watch" || x.op === "unwatch") && x.input === undefined;
      break;
    case "ping":
      ok = true;
      break;
    case "attest":
      ok = opt(x.nonce, (v) => str(v, 32) && NONCE.test(v as string));
      break;
    case "answer":
      // (for each of up to four questions, up to six places among its options)
      ok = id && hash(x.question) && Array.isArray(x.picked) && x.picked.length >= 1 && x.picked.length <= 4 &&
        x.picked.every((one) => Array.isArray(one) && one.length >= 1 && one.length <= 6 && one.every((n) => int(n, 0, 5)));
      break;
    case "sealkey":
    case "letkey":
      ok = int(x.id, 0, BIG) && hash(x.request);
      break;
    case "secret":
      ok = id && isSealed({ request: x.request, purpose: x.purpose, envelope: x.envelope }, "secret");
      break;
    case "secrets":
      ok = int(x.id, 0, BIG) && str(x.nonce, 32) && NONCE.test(x.nonce) && opt(x.forget, (v) => str(v, 64) && SECRET_NAME.test(v as string));
      break;
    case "vaultkey":
      ok = int(x.id, 0, BIG);
      break;
    case "unlock":
      ok = int(x.id, 0, BIG) && isUnlockGrant({ envelope: x.envelope });
      break;
    case "model": {
      const l = x.look as Record<string, unknown> | undefined;
      ok = int(x.id, 0, BIG) && (x.look === undefined
        ? hash(x.set) && opt(x.sealed, (v) => isSealed(v, "model-key")) && opt(x.grant, (v) => isGrant(v, "model")) && opt(x.fresh, (v) => v === true)
        : fields(l, "url providerId name time sig") &&
          ((l.url !== undefined) !== (l.providerId !== undefined)) &&
          opt(l.url, (v) => str(v, 2000) && MODEL_URL.test(v)) &&
          opt(l.providerId, (v) => str(v, 64) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)) &&
          opt(l.name, (v) => str(v, 200) && MODEL_ID.test(v)) && isRunning(l.time) && signature(l.sig) &&
          x.set === undefined && x.sealed === undefined && x.grant === undefined && x.fresh === undefined);
      break;
    }
    case "studio": {
      const op = x.op;
      const validSlug = (v: unknown) => str(v, 64) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v);
      ok = int(x.id, 0, BIG) && (
        (op === "get" && x.input === undefined && x.providerId === undefined && x.graph === undefined && x.activate === undefined && x.graphId === undefined && x.shown === undefined && x.sealed === undefined && x.secretRequest === undefined && x.grant === undefined && x.fresh === undefined) ||
        (op === "saveProvider" && int(x.shown, 0, BIG) && !!x.input && typeof x.input === "object" && !Array.isArray(x.input) && (x.input as Record<string, unknown>).key === undefined && opt(x.sealed, (v) => isSealed(v, "model-key")) && opt(x.secretRequest, hash) && opt(x.grant, (v) => isGrant(v, "model")) && opt(x.fresh, (v) => v === true)) ||
        (op === "removeProvider" && int(x.shown, 0, BIG) && validSlug(x.providerId) && opt(x.grant, (v) => isGrant(v, "model")) && x.fresh === undefined) ||
        (op === "saveGraph" && int(x.shown, 0, BIG) && !!x.graph && typeof x.graph === "object" && !Array.isArray(x.graph) && opt(x.activate, (v) => typeof v === "boolean") && opt(x.grant, (v) => isGrant(v, "model")) && opt(x.fresh, (v) => v === true)) ||
        (op === "activateGraph" && int(x.shown, 0, BIG) && validSlug(x.graphId) && opt(x.grant, (v) => isGrant(v, "model")) && opt(x.fresh, (v) => v === true)) ||
        (op === "deleteGraph" && int(x.shown, 0, BIG) && validSlug(x.graphId) && opt(x.grant, (v) => isGrant(v, "model")) && x.fresh === undefined)
      );
      break;
    }
    case "rules":
      ok = int(x.id, 0, BIG);
      break;
    case "modelkey":
      ok = int(x.id, 0, BIG);
      break;
    case "browser":
      // (one of three forms, each whole: its state, a no to the card, or a stop)
      ok = x.no === true ? Object.keys(x).length === 2 : x.stop === true ? Object.keys(x).length === 2
        : x.no === undefined && x.stop === undefined && typeof x.can === "boolean" &&
          opt(x.grant, (g) => fields(g, "left task given") && int(g.left, 0, 3600) && typeof g.task === "boolean" && int(g.given, 0, BIG));
      break;
    case "browsed":
      ok = int(x.id, 0, BIG) && opt(x.text, (v) => str(v, 32_000)) && opt(x.error, (v) => str(v, 2000)) &&
        opt(x.image, (v) => {
          const i = v as Record<string, unknown>;
          return fields(i, "jpeg w h") && str(i.jpeg, 3 << 20) && B64.test(i.jpeg) && int(i.w, 1, 16384) && int(i.h, 1, 16384);
        });
      break;
    case "caps":
      ok = x.v === 2;
      break;
    case "ready":
      ok = true;
      break;
  }
  return ok ? m as ToBox : null;
}

/** What a person does on the workspace's desktop, exactly as the types above have it: numbers that are numbers, text that is text. */
function screenInput(v: unknown): boolean {
  const i = v as Record<string, unknown>;
  if (!i || typeof i !== "object") return false;
  const at = int(i.x, 0, 1 << 16) && int(i.y, 0, 1 << 16);
  if (i.type === "click" || i.type === "move" || i.type === "down" || i.type === "up") return fields(i, "type x y button") && at && opt(i.button, (b) => int(b, 1, 3));
  if (i.type === "scroll") return fields(i, "type x y dy") && at && int(i.dy, -100_000, 100_000);
  if (i.type === "key") return fields(i, "type key") && str(i.key, 40);
  if (i.type === "text") return fields(i, "type text") && str(i.text, SCREEN_TEXT);
  return fields(i, "type") && (i.type === "release" || i.type === "take");
}

/**
 * What a pairing link carries: where to find the box, which box, and a code that tells one link from another (an
 * address and no secret: nobody checks the code, SPEC §10). The box's id is the id of the computer's own key, so the
 * link also says which key that box's device list must start from: the new device accepts no other.
 */
export interface PairLink {
  relay: string; // https://… (the relay)
  box: string;
  code: string;
}

export function pairLink(l: PairLink): string {
  return `io-claude://pair?relay=${encodeURIComponent(l.relay)}&box=${l.box}&code=${l.code}`;
}

/** Reads a pairing link: exactly this form and these three fields, or it is not one. */
export function parsePairLink(text: string): PairLink {
  const m = /^io-claude:\/\/pair\?([^#\s]*)$/.exec(text.trim());
  const q = new URLSearchParams(m?.[1] ?? "");
  const relay = q.get("relay") ?? "", box = q.get("box") ?? "", code = q.get("code") ?? "";
  // (its relay is a relay's address by the one rule, SPEC §10: a box made on a service at this computer, whose relay
  // has a path, as the served app's own at such a service has, takes devices by link as any other)
  if (!m || [...q.keys()].sort().join() !== "box,code,relay" || !relayOk(relay) || !ID.test(box) || !ID.test(code)) {
    throw new Error("not a pairing link");
  }
  return { relay: relay.replace(/\/$/, ""), box, code };
}

/** Whether what a relay (or a file) gave as a box's public record has the right form; `checkBox` (keys.ts) says if it is sound. */
export function isBoxPublic(v: unknown): v is BoxPublic {
  const b = v as BoxPublic;
  return !!b && typeof b === "object" && Object.keys(b).join() === "root,key,cert" && isPublic(b.root) && isPublic(b.key) &&
    typeof b.cert === "string" && SIG.test(b.cert);
}
