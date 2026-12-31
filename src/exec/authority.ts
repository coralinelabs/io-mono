import { b64, equal, hash2, hex, random, unb64, utf8 } from "../core/bytes.ts";
import { ChallengeStore, type GrantAction, grantTuple, IntentJournal, verifyGrant } from "../core/door_auth.ts";
import { checkPublic, fpOf, type Identity, idOf, publicBytes, sameKey, verify } from "../core/keys.ts";
import { parseStatement, type Roster } from "../core/log.ts";
import { decodeLetNote, derivePairKeys } from "../core/note.ts";
import { BROWSER_REQUEST_MS, enrollmentLabel, ownerIntent } from "../core/owner_enrollment.ts";
import {
  type DoorRecipientPrivate,
  encodeDoorOffer,
  isSealed,
  makeDoorRecipient,
  sealChallenge,
  type Sealed,
  sealHash,
  type SealKey,
  type SealPurpose,
  unseal,
} from "../core/seal.ts";
import { decodeSignedGrant, type DoorChallenge, grantArgs, letRequest } from "../core/wire.ts";
import { encodeTuple, SIZE } from "../core/suite.ts";
import type { Admission } from "../box/pairing.ts";
import { clearReplaced, inTurn, readState, replaceFile } from "./state.ts";

// A console approval for a later browser is specific to one roster. Only an authorization
// accepted while live has a receipt in the intent journal, just as for device approvals.
// `running`: the running time the enrollment runs out at, and the start of the computer that time is counted in
// (kept with it, so that a door that starts again goes by the same end: §6.2).
type Enrollment = Admission & { door: string; by: string; owner?: { after: string; label: string; intent?: string }; running?: { boot: string; end: number } };
type Receipt = { intent: string; signature: string; device: string };
type Saved = { journal: string; enrollments: Enrollment[]; receipts: Receipt[]; proofs: Record<string, string> };
/** A key the door offered for a sealed envelope (§6.8): `expires`, the time of day the device holds it to; `upUntil`, the running time the door goes by. */
type Offer = { key: SealKey; recipient: DoorRecipientPrivate; expires: number; upUntil?: number; timer: ReturnType<typeof setTimeout> };
const OFFER = 15 * 60_000;

/** Holds Door credentials and the durable authorization record in the Door's own directory. */
export class Authority {
  readonly #path: string;
  readonly #root: Identity;
  readonly #targets: Set<string>;
  readonly #challenges: ChallengeStore;
  #journal: IntentJournal;
  #enrollments: Enrollment[];
  #receipts: Receipt[];
  #proofs: Record<string, string>;
  #turn = Promise.resolve();
  #up?: () => number;
  /** This start of the computer, as the door's boot id names it (its first half: `doorBoot`). */
  readonly #start: string;
  #offers = new Map<string, Offer>();
  /** By request id, the running time an enrollment runs out at: what its note's `expires` left of it when this door took it, or started (§6.2). */
  #ends = new Map<string, number>();

  private constructor(
    path: string,
    root: Identity,
    boot: Uint8Array,
    targets: string[],
    saved: Saved,
    journal: IntentJournal,
    up?: () => number,
  ) {
    this.#path = path;
    this.#root = root;
    const id = root.id.toLowerCase(), hexId = hex(root.party.id);
    this.#targets = new Set([id, id.replaceAll("_", "-"), hexId, `box:${hexId}`, ...targets.filter(Boolean)]);
    this.#challenges = new ChallengeStore({ bootId: boot, up });
    this.#up = up;
    this.#journal = journal;
    this.#enrollments = saved.enrollments;
    this.#receipts = saved.receipts;
    this.#proofs = saved.proofs;
    this.#start = b64(boot.subarray(0, 16));
    // The running time each enrollment has left is the one this door kept when it took it, where that was in this
    // start of the computer. It is never worked out again from the time of day, which whoever sets the computer's
    // clock moves (set back an hour, a note of ten minutes would hold for an hour and ten): an enrollment taken in
    // another start of the computer, or kept without its running time by a door before this one, has run out.
    if (up) {
      for (const e of saved.enrollments) {
        const kept = e.running;
        this.#ends.set(e.requestId, kept && kept.boot === this.#start && Number.isFinite(kept.end) ? kept.end : -Infinity);
      }
    }
  }

  /** `up`: the computer's running time, in milliseconds, which the door's challenges and offers also end by (SPEC §6.2). */
  static async open(path: string, root: Identity, boot: Uint8Array, targets: string[], up?: () => number): Promise<Authority> {
    // (written whole each time as the vault's file is, §6.9, §6.10: under its own lock, and what a save that was cut
    // off left beside it, each device's door key among it, goes at the start)
    const saved = await inTurn(path, async () => (await clearReplaced(path), await readState<Saved>(path))) ??
      { journal: "", enrollments: [], receipts: [], proofs: {} };
    return new Authority(path, root, boot, targets, saved, await IntentJournal.fromJSONL(saved.journal), up);
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const job = this.#turn.then(work);
    this.#turn = job.then(() => {}, () => {});
    return job;
  }

  async #save(
    enrollments: Enrollment[],
    grant?: { digest: Uint8Array; action: GrantAction; fp: Uint8Array; proof: string },
    receipt?: Receipt,
  ): Promise<void> {
    const prior = this.#journal.toJSONL();
    if (grant) {
      await this.#journal.append({
        intentDigest: grant.digest,
        action: grant.action,
        deviceFp: grant.fp,
        atMs: Date.now(),
      });
    }
    const receipts = receipt ? [...this.#receipts, receipt] : this.#receipts;
    const proofs = grant ? { ...this.#proofs, [b64(grant.digest)]: grant.proof } : this.#proofs;
    try {
      await inTurn(this.#path, () => replaceFile(this.#path, { journal: this.#journal.toJSONL(), enrollments, receipts, proofs }));
    } catch (e) {
      if (grant) this.#journal = await IntentJournal.fromJSONL(prior);
      throw e;
    }
    this.#proofs = proofs;
    this.#enrollments = enrollments;
    this.#receipts = receipts;
  }

  async credential(
    roster: Roster,
    device: string,
  ): Promise<{ member: NonNullable<ReturnType<Roster["member"]>>; fp: Uint8Array; door: Uint8Array }> {
    const member = roster.devices.get(device);
    if (!member) throw new Error("the device is not in the Door's roster");
    const fp = unb64(await fpOf(member.key), SIZE.hash);
    const row = this.#enrollments.find((r) => r.deviceFp === b64(fp));
    if (!row || !sameKey(row.public, roster.devices.get(device)?.key)) {
      throw new Error("the device has no Door credential");
    }
    return { member, fp, door: unb64(row.door, SIZE.hash) };
  }

  async issue(roster: Roster, device: string, action: GrantAction): Promise<DoorChallenge> {
    const { fp, door } = await this.credential(roster, device);
    door.fill(0);
    const { challenge, bootId, expiresMs } = this.#challenges.issue(fp, action);
    return { action, challenge: b64(challenge), bootId: b64(bootId), expiresMs };
  }

  async #grant(roster: Roster, device: string, action: GrantAction, args: Uint8Array, wire: unknown) {
    const grant = decodeSignedGrant(wire, action);
    const { member, fp, door } = await this.credential(roster, device);
    try {
      const digest = await hash2(grantTuple(grant));
      const proof = b64(await hash2(encodeTuple("accepted-grant", grant.sig, grant.mac)));
      if (this.#journal.has(digest)) {
        if (this.#proofs[b64(digest)] !== proof || !equal(grant.deviceFp, fp) || !equal(grant.argsDigest, args)) {
          throw new Error("grant replay does not match");
        }
        return { digest, fp, action, proof, replay: true };
      }
      const head = roster.after;
      const checked = await verifyGrant(grant, {
        devicePub: publicBytes(member.key),
        doorKeyD: door,
        boxFp: this.#root.party.fp,
        expectedAction: action,
        expectedArgsDigest: args,
        expectedRosterHead: unb64(head, SIZE.hash),
        challenges: this.#challenges,
      });
      if (!checked.ok) throw new Error(checked.reason);
      if (head !== roster.after || !roster.devices.has(device)) throw new Error("the Door roster changed");
      return { digest: checked.intentDigest, fp, action, proof, replay: false };
    } finally {
      door.fill(0);
    }
  }

  hasStatement(device: string, signature: string, intent?: string): boolean {
    return this.#receipts.some((r) =>
      r.device === device && r.signature === signature && (intent === undefined || r.intent === intent) && this.#journal.has(unb64(r.intent, SIZE.hash))
    );
  }

  /** An enrollment has not run out: its note's `expires` is ahead of the door's time of day, and its running time is not up. */
  #open(e: Enrollment): boolean {
    const end = this.#ends.get(e.requestId);
    return e.expires > Date.now() && (end === undefined || this.#up!() < end);
  }

  #staged(key: { sign: string; agree: string }, requestId?: string): Enrollment | undefined {
    return this.#enrollments.find((e) => sameKey(e.public, key) && this.#open(e) && (requestId === undefined || e.requestId === requestId));
  }

  admission(publicKey: Enrollment["public"], requestId?: string, roster?: Roster): Admission {
    const row = this.#staged(publicKey, requestId);
    if (!row) throw new Error("the device has no prepared enrollment");
    if (row.owner && (!row.owner.intent || !this.#journal.has(unb64(row.owner.intent, SIZE.hash)) ||
      row.requestId !== requestId || roster?.after !== row.owner.after || !roster.devices.size)) {
      throw new Error("no current owner approval for this browser");
    }
    return this.#public(row);
  }

  async authorize(roster: Roster, device: string, text: string, sig: string, wire: unknown): Promise<void> {
    return await this.#serial(async () => {
      const body = parseStatement(text);
      const action = body?.type === "decide" && body.run
        ? "decide.allow"
        : body?.type === "device.add"
        ? "device.add"
        : undefined;
      if (!action) throw new Error("not a grant statement");
      const signer = roster.member(device);
      if (!signer || !await verify(signer.key, "statement", utf8.encode(`${this.#root.id}\nbox\n${text}`), sig)) {
        throw new Error("invalid statement signature");
      }
      if (device !== this.#root.id && this.hasStatement(device, sig)) return;
      if (body?.type === "device.add") {
        const row = this.#staged(body.key, body.requestId);
        if (!row) throw new Error("the device has no prepared enrollment");
        if (row.owner) {
          if (device !== this.#root.id || wire !== undefined || !roster.devices.size || row.owner.after !== roster.after ||
            body.after !== roster.after || row.requestId !== body.requestId || row.owner.label !== body.name) {
            throw new Error("this addition does not match the owner approval");
          }
          if (row.owner.intent) {
            if (!this.hasStatement(device, sig, row.owner.intent)) throw new Error("owner approval already used");
            return;
          }
          // Keep the normal device.add journal record, with the actual computer fingerprint
          // and its own intent domain. No remote challenge or device grant can stand for it.
          const digest = await hash2(encodeTuple("owner device.add", utf8.encode(text))), intent = b64(digest);
          const proof = b64(await hash2(encodeTuple("accepted owner statement", unb64(sig))));
          if (!this.#open(row) || roster.after !== row.owner.after) throw new Error("owner approval is no longer current");
          const approved = { ...row, owner: { ...row.owner, intent } };
          await this.#save(this.#enrollments.map((e) => e === row ? approved : e),
            { digest, fp: this.#root.party.fp, action: "device.add", proof }, { device, signature: sig, intent });
          return;
        }
        if (device === this.#root.id && !roster.devices.size) return;
      }
      const accepted = await this.#grant(roster, device, action, await grantArgs(action, utf8.encode(text)), wire);
      if (accepted.replay) throw new Error("grant belongs to another signed statement");
      await this.#save(this.#enrollments, accepted, { device, signature: sig, intent: b64(accepted.digest) });
    });
  }

  allowsEntry(roster: Roster, device: string, body: ReturnType<typeof parseStatement>, signature: string): boolean {
    if (body?.type === "device.add" && device === this.#root.id) {
      // A completed enrollment must remain readable after the staging deadline. Bootstrap
      // and owner approvals cannot substitute for each other, even if the list is now empty.
      return this.#enrollments.some((e) => {
        if (!sameKey(e.public, body.key)) return false;
        if (!e.owner) return !roster.devices.size && (body.requestId === undefined || body.requestId === e.requestId);
        return !!roster.devices.size && e.by === device && e.requestId === body.requestId && e.owner.label === body.name &&
          e.owner.after === roster.after && body.after === roster.after && !!e.owner.intent && this.hasStatement(device, signature, e.owner.intent);
      });
    }
    return this.hasStatement(device, signature);
  }

  async model(roster: Roster, device: string, hash: string, wire: unknown): Promise<void> {
    await this.#serial(async () => {
      const model = roster.models.get(hash);
      if (!model || model.by !== device || model.after !== roster.after) {
        throw new Error("model statement does not match the current Door roster");
      }
      const grant = await this.#grant(roster, device, "model", await grantArgs("model", unb64(hash, SIZE.hash)), wire);
      if (grant.replay) throw new Error("model intent already accepted");
      await this.#save(this.#enrollments, grant);
    });
  }

  /** Authorizes a mutating Agent Graph Studio operation bound to the device's rested Press grant. */
  async studio(roster: Roster, device: string, payloadBytes: Uint8Array, wire: unknown): Promise<void> {
    await this.#serial(async () => {
      const grant = await this.#grant(roster, device, "model", await grantArgs("model", utf8.encode("studio"), payloadBytes), wire);
      if (grant.replay) throw new Error("studio intent already accepted");
      await this.#save(this.#enrollments, grant);
    });
  }

  async offer(roster: Roster, device: string, request: string, purpose: SealPurpose): Promise<SealKey> {
    return await this.#serial(async () => {
      const challenge = await sealChallenge(request, purpose);
      const tag = `${device}/${purpose}/${request}`;
      this.sweep();
      const held = this.#offers.get(tag);
      if (held) return held.key;
      if (this.#offers.size >= 64) throw new Error("too many Door offers are open");
      const { fp, door } = await this.credential(roster, device);
      try {
        const expires = Date.now() + OFFER, up = this.#up?.();
        const { offer, private: recipient } = await makeDoorRecipient({
          root: this.#root.party,
          deviceFp: fp,
          doorKeyD: door,
          purpose,
          challenge,
          bootId: this.#challenges.bootId,
          expiresMs: expires,
        });
        const key = { request, offer: encodeDoorOffer(offer) };
        const timer = setTimeout(() => this.#dropOffer(tag), expires - Date.now());
        Deno.unrefTimer(timer);
        this.#offers.set(tag, { key, recipient, expires, ...(up !== undefined ? { upUntil: up + OFFER } : {}), timer });
        return key;
      } finally {
        door.fill(0);
      }
    });
  }

  /** An offer is good for 15 minutes of the computer's running time, and not past the time of day it was given with. */
  #over(offer: Offer): boolean {
    return offer.expires <= Date.now() || (offer.upUntil !== undefined && !(this.#up!() < offer.upUntil));
  }

  /**
   * Lets go of the offers whose time is up, and puts out the challenges whose time is up: at the door's half-minute
   * review, so that after a sleep (an offer's timer counts the time awake only) none is held past it for long.
   */
  sweep(): void {
    for (const [t, o] of this.#offers) if (this.#over(o)) this.#dropOffer(t);
    this.#challenges.sweep();
  }

  #dropOffer(tag: string): void {
    const held = this.#offers.get(tag);
    if (!held) return;
    this.#offers.delete(tag);
    clearTimeout(held.timer);
    held.recipient.zero();
  }

  async openSeal(roster: Roster, device: string, sealed: Sealed, purpose: SealPurpose): Promise<string> {
    if (!isSealed(sealed, purpose)) throw new Error("invalid Door envelope");
    const tag = `${device}/${purpose}/${sealed.request}`;
    const held = this.#offers.get(tag);
    if (!held || this.#over(held)) {
      this.#dropOffer(tag);
      throw new Error("Door offer expired or already used");
    }
    const { member, door } = await this.credential(roster, device);
    try {
      return await unseal(held.recipient, member.key, sealed, door, { request: sealed.request, purpose });
    } finally {
      door.fill(0);
      this.#dropOffer(tag);
    }
  }

  async #enroll(
    roster: Roster,
    device: string,
    text: string,
    expected?: string,
    accepted?: { digest: Uint8Array; fp: Uint8Array; action: GrantAction; proof: string },
    ownerAfter?: string,
  ): Promise<Admission> {
    const now = Date.now(), note = decodeLetNote(text, now);
    try {
      const requestId = b64(note.requestId);
      if (!this.#targets.has(note.target) || (expected !== undefined && expected !== requestId)) {
        throw new Error("note names another enrollment");
      }
      if (ownerAfter !== undefined &&
        (note.target !== hex(this.#root.party.id) || note.requestId.length !== SIZE.id || note.expires > now + BROWSER_REQUEST_MS)) {
        throw new Error("invalid browser workspace, request or deadline");
      }
      const publicKey = { sign: b64(note.public.sign), agree: b64(note.public.agree) };
      if (!checkPublic(publicKey) || roster.known.has(await idOf(publicKey))) {
        throw new Error("invalid or already known newcomer");
      }
      const deviceFp = await fpOf(publicKey);
      const previous = this.#enrollments.find((r) => r.requestId === requestId || r.deviceFp === deviceFp);
      const keys = await derivePairKeys(note.token, this.#root.party.fp, unb64(deviceFp), note.requestId);
      const row = {
        requestId,
        deviceFp,
        public: publicKey,
        expires: note.expires,
        channel: b64(keys.channel),
        door: b64(keys.door),
        by: device,
        ...(ownerAfter === undefined ? {} : { owner: { after: ownerAfter, label: enrollmentLabel(roster, note.label) } }),
      };
      keys.channel.fill(0);
      keys.door.fill(0);
      if (ownerAfter !== undefined && (roster.after !== ownerAfter || !roster.devices.size || note.expires <= Date.now())) {
        throw new Error("owner approval is no longer current");
      }
      // (the same enrollment as was taken before, whatever running time was kept with it then)
      const { running: _, ...taken } = previous ?? ({} as Enrollment);
      if (previous && JSON.stringify(taken) !== JSON.stringify(row)) {
        throw new Error("enrollment slot or key already used");
      }
      if (previous && !this.#open(previous)) throw new Error("note: expired");
      // (what its note's `expires` leaves of it now, as running time: kept with it, in the same writing)
      const end = this.#up ? this.#up() + note.expires - now : undefined;
      const kept: Enrollment = end === undefined ? row : { ...row, running: { boot: this.#start, end } };
      await this.#save(previous ? this.#enrollments : [...this.#enrollments, kept], accepted);
      if (!previous && end !== undefined) this.#ends.set(requestId, end);
      return this.#public(row);
    } finally {
      note.token.fill(0);
    }
  }

  #public({ requestId, deviceFp, public: publicKey, expires, channel }: Enrollment): Admission {
    return { requestId, deviceFp, public: publicKey, expires, channel };
  }

  let(
    roster: Roster,
    device: string,
    requestId: string,
    sealed: Sealed<"let-note">,
    wire: unknown,
  ): Promise<Admission> {
    return this.#serial(async () => {
      if (sealed.request !== await letRequest(requestId)) throw new Error("seal names another enrollment");
      const accepted = await this.#grant(
        roster,
        device,
        "let",
        await grantArgs("let", unb64(requestId), unb64(await sealHash(sealed))),
        wire,
      );
      if (accepted.replay) {
        const row = this.#enrollments.find((e) => e.requestId === requestId && e.by === device && this.#open(e));
        if (!row) throw new Error("enrollment intent already used");
        return this.#public(row);
      }
      const text = await this.openSeal(roster, device, sealed, "let-note");
      return await this.#enroll(roster, device, text, requestId, accepted);
    });
  }

  bootstrap(roster: Roster, text: string, sig: string): Promise<Admission> {
    return this.#serial(async () => {
      if (roster.devices.size || !await verify(this.#root.pub, "bootstrap let", utf8.encode(text), sig)) {
        throw new Error("bootstrap requires the computer's key and an empty roster");
      }
      return await this.#enroll(roster, this.#root.id, text);
    });
  }

  /** Only called on the local socket. Staging never grants a device entry by itself. */
  ownerEnrollment(roster: Roster, text: string, after: string, sig: string): Promise<void> {
    return this.#serial(async () => {
      if (typeof text !== "string" || text.trim() !== text || !roster.devices.size || after !== roster.after ||
        !await verify(this.#root.pub, "owner enrollment", ownerIntent(after, text), sig)) {
        throw new Error("owner approval requires this computer's signature and its current, nonempty device list");
      }
      await this.#enroll(roster, this.#root.id, text, undefined, undefined, after);
    });
  }
}

export function doorBoot(hostBoot: Uint8Array): Uint8Array {
  const boot = random(SIZE.id);
  boot.set(hostBoot.subarray(0, 16));
  return boot;
}
