// Door grants need both walls. Emergency revocations need only the device's signature.
import { fromB64u, toB64u } from "./note.ts";
import { encodeTuple, hash2, kdf2, mac2, type Party, random, same, sign, SIZE, u64be, verify } from "./suite.ts";
import { doorIdentity, exactFields, requireBytes } from "./vault5.ts";

export type GrantAction = "decide.allow" | "device.add" | "model" | "let";
export type RevokeAction = "device.remove" | "revoke" | "stop";

const utf8 = new TextEncoder();
const grants = new Set<unknown>(["decide.allow", "device.add", "model", "let"]);
const revocations = new Set<unknown>(["device.remove", "revoke", "stop"]);

function isGrantAction(value: unknown): value is GrantAction {
  return grants.has(value);
}

function grantAction(value: unknown): GrantAction {
  if (!isGrantAction(value)) throw new Error("door: invalid grant action");
  return value;
}

function revokeAction(value: unknown): RevokeAction {
  if (!revocations.has(value)) throw new Error("door: invalid revoke action");
  return value as RevokeAction;
}

function timeMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("door: invalid time");
  return value;
}

interface ChallengeEntry {
  deviceFp: Uint8Array;
  action: GrantAction;
  expiresMs: number;
  upUntil?: number; // the running time it ends at, where the store is given the computer's running time
}

export class ChallengeStore {
  readonly #bootId: Uint8Array;
  readonly #maxEntries: number;
  readonly #defaultTtlMs: number;
  readonly #up?: () => number;
  readonly #entries = new Map<string, ChallengeEntry>();

  /**
   * `up`: how long the computer has been up, in milliseconds (SPEC §6.2: no time of day decides anything). Given it,
   * a challenge also ends once the computer has run its time since it was given, whatever the clock was set to.
   */
  constructor(opts: { bootId?: Uint8Array; maxEntries?: number; defaultTtlMs?: number; up?: () => number } = {}) {
    this.#bootId = new Uint8Array(requireBytes(opts.bootId ?? random(SIZE.id), SIZE.id, "boot ID"));
    this.#maxEntries = timeMs(opts.maxEntries ?? 1024);
    this.#defaultTtlMs = timeMs(opts.defaultTtlMs ?? 60_000);
    this.#up = opts.up;
    if (!this.#maxEntries || !this.#defaultTtlMs) throw new Error("door: invalid challenge limits");
  }

  #over(entry: ChallengeEntry, nowMs: number): boolean {
    return entry.expiresMs <= nowMs || (entry.upUntil !== undefined && !(this.#up!() < entry.upUntil));
  }

  get bootId(): Uint8Array {
    return new Uint8Array(this.#bootId);
  }

  /** Puts out the challenges whose time is up: when one is given, and at the door's half-minute review. */
  sweep(nowMs = Date.now()): void {
    for (const [id, entry] of this.#entries) {
      if (this.#over(entry, nowMs)) this.#entries.delete(id);
    }
  }

  issue(deviceFp: Uint8Array, action: GrantAction, nowMs = Date.now(), ttlMs = this.#defaultTtlMs): {
    challenge: Uint8Array;
    bootId: Uint8Array;
    expiresMs: number;
  } {
    timeMs(nowMs);
    if (!timeMs(ttlMs)) throw new Error("door: invalid challenge TTL");
    const expiresMs = timeMs(nowMs + ttlMs);
    const device = new Uint8Array(requireBytes(deviceFp, SIZE.hash, "device fingerprint"));
    grantAction(action);
    const up = this.#up?.();
    if (up !== undefined && !Number.isFinite(up)) throw new Error("door: invalid running time");
    this.sweep(nowMs);
    if (this.#entries.size >= this.#maxEntries) throw new Error("door: challenge store is full");
    let challenge: Uint8Array, id: string;
    do {
      challenge = random(SIZE.id);
      id = toB64u(challenge);
    } while (this.#entries.has(id));
    this.#entries.set(id, { deviceFp: device, action, expiresMs, ...(up !== undefined ? { upUntil: up + ttlMs } : {}) });
    return { challenge, bootId: this.bootId, expiresMs };
  }

  consume(challenge: Uint8Array, deviceFp: Uint8Array, action: GrantAction, nowMs = Date.now()): boolean {
    if (
      !(challenge instanceof Uint8Array) || challenge.length !== SIZE.id || !Number.isSafeInteger(nowMs) ||
      nowMs < 0
    ) return false;
    const id = toB64u(challenge);
    const entry = this.#entries.get(id);
    if (!entry) return false;
    if (this.#over(entry, nowMs)) {
      this.#entries.delete(id);
      return false;
    }
    if (entry.action !== action || !same(entry.deviceFp, deviceFp)) return false;
    return this.#entries.delete(id);
  }
}

export interface GrantParams {
  boxFp: Uint8Array;
  action: GrantAction;
  argsDigest: Uint8Array;
  rosterHead: Uint8Array;
  challenge: Uint8Array;
  bootId: Uint8Array;
  expiresMs: number;
}

type GrantBody = GrantParams & { deviceFp: Uint8Array };

export interface SignedGrant extends GrantBody {
  sig: Uint8Array;
  mac: Uint8Array;
}

const grantFields = [
  "boxFp",
  "deviceFp",
  "action",
  "argsDigest",
  "rosterHead",
  "challenge",
  "bootId",
  "expiresMs",
  "sig",
  "mac",
];

function readGrantBody(fields: Record<string, unknown>): GrantBody {
  return {
    boxFp: new Uint8Array(requireBytes(fields.boxFp, SIZE.hash, "box fingerprint")),
    deviceFp: new Uint8Array(requireBytes(fields.deviceFp, SIZE.hash, "device fingerprint")),
    action: grantAction(fields.action),
    argsDigest: new Uint8Array(requireBytes(fields.argsDigest, SIZE.hash, "args digest")),
    rosterHead: new Uint8Array(requireBytes(fields.rosterHead, SIZE.hash, "roster head")),
    challenge: new Uint8Array(requireBytes(fields.challenge, SIZE.id, "challenge")),
    bootId: new Uint8Array(requireBytes(fields.bootId, SIZE.id, "boot ID")),
    expiresMs: timeMs(fields.expiresMs),
  };
}

export function grantTuple(p: GrantBody): Uint8Array {
  return encodeTuple(
    "door-grant",
    p.boxFp,
    p.deviceFp,
    utf8.encode(p.action),
    p.argsDigest,
    p.rosterHead,
    p.challenge,
    p.bootId,
    u64be(p.expiresMs),
  );
}

export async function doorMacKey(
  doorKeyD: Uint8Array,
  boxFp: Uint8Array,
  deviceFp: Uint8Array,
  action: GrantAction,
): Promise<Uint8Array> {
  const info = encodeTuple(
    "door-grant-mac",
    requireBytes(boxFp, SIZE.hash, "box fingerprint"),
    requireBytes(deviceFp, SIZE.hash, "device fingerprint"),
    utf8.encode(grantAction(action)),
  );
  return await kdf2(requireBytes(doorKeyD, SIZE.hash, "Door key D"), info, "io/5 door grant", SIZE.hash);
}

async function grantMac(doorKeyD: Uint8Array, body: GrantBody, tuple: Uint8Array): Promise<Uint8Array> {
  const key = await doorMacKey(doorKeyD, body.boxFp, body.deviceFp, body.action);
  try {
    return await mac2(key, tuple);
  } finally {
    key.fill(0);
  }
}

export async function signGrant(device: Party, doorKeyD: Uint8Array, params: GrantParams): Promise<SignedGrant> {
  const body = readGrantBody({ ...params, deviceFp: device.fp });
  const tuple = grantTuple(body);
  const [mac, sig] = await Promise.all([
    grantMac(doorKeyD, body, tuple),
    sign({ ...device, fp: body.deviceFp }, "door-grant", tuple),
  ]);
  return { ...body, sig, mac };
}

export async function verifyGrant(envelope: unknown, opts: {
  devicePub: { sign: Uint8Array; agree: Uint8Array };
  doorKeyD: Uint8Array;
  boxFp: Uint8Array;
  expectedAction: GrantAction;
  expectedArgsDigest: Uint8Array;
  expectedRosterHead: Uint8Array;
  challenges: ChallengeStore;
  nowMs?: number;
}): Promise<{ ok: true; intentDigest: Uint8Array } | { ok: false; reason: string }> {
  try {
    const fields = exactFields(envelope, grantFields);
    const body = readGrantBody(fields);
    const sig = new Uint8Array(requireBytes(fields.sig, SIZE.signature, "grant signature"));
    const mac = new Uint8Array(requireBytes(fields.mac, SIZE.hash, "grant MAC"));
    const { challenges, nowMs, expectedAction } = opts;
    const boxFp = new Uint8Array(requireBytes(opts.boxFp, SIZE.hash, "box fingerprint"));
    const argsDigest = new Uint8Array(requireBytes(opts.expectedArgsDigest, SIZE.hash, "expected args digest"));
    const rosterHead = new Uint8Array(requireBytes(opts.expectedRosterHead, SIZE.hash, "expected roster head"));
    const devicePub = {
      sign: new Uint8Array(requireBytes(opts.devicePub.sign, SIZE.signSet, "sign set")),
      agree: new Uint8Array(requireBytes(opts.devicePub.agree, SIZE.agreeSet, "agree set")),
    };
    const tuple = grantTuple(body);
    if (!same(mac, await grantMac(opts.doorKeyD, body, tuple))) return { ok: false, reason: "invalid grant MAC" };
    if (body.expiresMs <= timeMs(nowMs ?? Date.now())) return { ok: false, reason: "expired grant" };
    if (!same(body.bootId, challenges.bootId)) return { ok: false, reason: "wrong boot ID" };
    if (!same(body.boxFp, boxFp)) return { ok: false, reason: "wrong box" };
    if (body.action !== expectedAction) return { ok: false, reason: "wrong action" };
    if (!same(body.argsDigest, argsDigest)) return { ok: false, reason: "wrong args digest" };
    if (!same(body.rosterHead, rosterHead)) return { ok: false, reason: "wrong roster head" };
    const identity = await doorIdentity(devicePub);
    if (
      !same(body.deviceFp, identity.fingerprint) ||
      !await verify(identity.signSet, identity.agreeHash, "door-grant", tuple, sig)
    ) return { ok: false, reason: "invalid grant signature" };
    const intentDigest = await hash2(tuple);
    const now = nowMs ?? Date.now();
    if (body.expiresMs <= now) return { ok: false, reason: "expired grant" };
    if (!challenges.consume(body.challenge, body.deviceFp, body.action, now)) {
      return { ok: false, reason: "unavailable challenge" };
    }
    return { ok: true, intentDigest };
  } catch {
    return { ok: false, reason: "malformed grant" };
  }
}

interface RevokeParams {
  boxFp: Uint8Array;
  action: RevokeAction;
  target: string;
  argsDigest: Uint8Array;
  seqOrNonce: Uint8Array;
  issuedMs: number;
}

type RevokeBody = RevokeParams & { deviceFp: Uint8Array };

export interface SignedRevoke extends RevokeBody {
  sig: Uint8Array;
}

const revokeFields = ["boxFp", "deviceFp", "action", "target", "argsDigest", "seqOrNonce", "issuedMs", "sig"];
const workerName = /^[a-z][a-z0-9-]{0,30}$/;
// deno-lint-ignore no-control-regex
const controls = /[\x00-\x1f\x7f]/;

function readRevokeBody(fields: Record<string, unknown>): RevokeBody {
  const action = revokeAction(fields.action);
  const { target, seqOrNonce } = fields;
  if (
    typeof target !== "string" || target.trim() !== target || !target.isWellFormed() || controls.test(target) ||
    (action === "stop" && !workerName.test(target))
  ) throw new Error("door: invalid revoke target");
  if (!(seqOrNonce instanceof Uint8Array) || !seqOrNonce.length) throw new Error("door: invalid sequence or nonce");
  return {
    boxFp: new Uint8Array(requireBytes(fields.boxFp, SIZE.hash, "box fingerprint")),
    deviceFp: new Uint8Array(requireBytes(fields.deviceFp, SIZE.hash, "device fingerprint")),
    action,
    target,
    argsDigest: new Uint8Array(requireBytes(fields.argsDigest, SIZE.hash, "args digest")),
    seqOrNonce: new Uint8Array(seqOrNonce),
    issuedMs: timeMs(fields.issuedMs),
  };
}

function revokeTuple(p: RevokeBody): Uint8Array {
  return encodeTuple(
    "door-revoke",
    p.boxFp,
    p.deviceFp,
    utf8.encode(p.action),
    utf8.encode(p.target),
    p.argsDigest,
    p.seqOrNonce,
    u64be(p.issuedMs),
  );
}

export async function signRevoke(device: Party, params: RevokeParams): Promise<SignedRevoke> {
  const body = readRevokeBody({ ...params, deviceFp: device.fp });
  return { ...body, sig: await sign({ ...device, fp: body.deviceFp }, "door-revoke", revokeTuple(body)) };
}

export async function verifyRevoke(envelope: unknown, opts: {
  devicePub: { sign: Uint8Array; agree: Uint8Array };
  boxFp: Uint8Array;
  expectedAction?: RevokeAction;
  expectedTarget?: string;
  expectedArgsDigest?: Uint8Array;
}): Promise<boolean> {
  try {
    const fields = exactFields(envelope, revokeFields);
    const body = readRevokeBody(fields);
    const sig = new Uint8Array(requireBytes(fields.sig, SIZE.signature, "revoke signature"));
    if (
      !same(body.boxFp, opts.boxFp) ||
      (opts.expectedAction !== undefined && body.action !== opts.expectedAction) ||
      (opts.expectedTarget !== undefined && body.target !== opts.expectedTarget) ||
      (opts.expectedArgsDigest !== undefined && !same(body.argsDigest, opts.expectedArgsDigest))
    ) return false;
    const identity = await doorIdentity(opts.devicePub);
    return same(body.deviceFp, identity.fingerprint) &&
      await verify(identity.signSet, identity.agreeHash, "door-revoke", revokeTuple(body), sig);
  } catch {
    return false;
  }
}

export interface JournalRow {
  seq: number;
  prev: string;
  intent: string;
  action: GrantAction;
  deviceFp: string;
  atMs: number;
  hash: string;
}

const genesis = toB64u(new Uint8Array(SIZE.hash));
const journalFields = ["seq", "prev", "intent", "action", "deviceFp", "atMs", "hash"];

function journalDigest(row: Omit<JournalRow, "hash">): Promise<Uint8Array> {
  return hash2(encodeTuple(
    "door-intent-row",
    u64be(row.seq),
    fromB64u(row.prev, SIZE.hash),
    fromB64u(row.intent, SIZE.hash),
    utf8.encode(row.action),
    fromB64u(row.deviceFp, SIZE.hash),
    u64be(row.atMs),
  ));
}

export class IntentJournal {
  readonly #rows: JournalRow[] = [];
  readonly #intents = new Set<string>();
  #pending = Promise.resolve();

  async append(entry: {
    intentDigest: Uint8Array;
    action: GrantAction;
    deviceFp: Uint8Array;
    atMs: number;
  }): Promise<JournalRow> {
    const intent = toB64u(requireBytes(entry.intentDigest, SIZE.hash, "intent digest"));
    const deviceFp = toB64u(requireBytes(entry.deviceFp, SIZE.hash, "device fingerprint"));
    const action = grantAction(entry.action);
    const atMs = timeMs(entry.atMs);
    const pending = this.#pending.then(async () => {
      if (this.#intents.has(intent)) throw new Error("door: duplicate intent");
      const seq = this.#rows.length + 1;
      const prev = this.#rows.at(-1)?.hash ?? genesis;
      const body = { seq, prev, intent, action, deviceFp, atMs };
      const row = { ...body, hash: toB64u(await journalDigest(body)) };
      this.#rows.push(row);
      this.#intents.add(intent);
      return { ...row };
    });
    this.#pending = pending.then(() => {}, () => {});
    return await pending;
  }

  has(intentDigest: Uint8Array): boolean {
    return intentDigest instanceof Uint8Array && intentDigest.length === SIZE.hash &&
      this.#intents.has(toB64u(intentDigest));
  }

  async verify(): Promise<boolean> {
    const rows = this.#rows.slice();
    const intents = new Set<string>();
    let prev = fromB64u(genesis, SIZE.hash);
    for (const [i, row] of rows.entries()) {
      if (row.seq !== i + 1 || !same(fromB64u(row.prev, SIZE.hash), prev) || intents.has(row.intent)) return false;
      prev = await journalDigest(row);
      if (!same(fromB64u(row.hash, SIZE.hash), prev)) return false;
      intents.add(row.intent);
    }
    return true;
  }

  toJSONL(): string {
    return this.#rows.map((row) => JSON.stringify(row) + "\n").join("");
  }

  static async fromJSONL(text: string): Promise<IntentJournal> {
    const journal = new IntentJournal();
    if (text === "") return journal;
    const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
    for (const line of lines) {
      const fields = exactFields(JSON.parse(line), journalFields);
      if (typeof fields.intent !== "string" || typeof fields.deviceFp !== "string") {
        throw new Error("door: invalid journal digest or fingerprint");
      }
      const row = await journal.append({
        intentDigest: fromB64u(fields.intent, SIZE.hash),
        action: grantAction(fields.action),
        deviceFp: fromB64u(fields.deviceFp, SIZE.hash),
        atMs: timeMs(fields.atMs),
      });
      if (line !== JSON.stringify(row)) throw new Error("door: invalid journal row");
    }
    return journal;
  }
}
