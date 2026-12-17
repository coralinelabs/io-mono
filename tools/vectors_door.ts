// The published vectors of SPEC §6 (the door), made from fixed inputs alone (vectors_lib.ts): test/vectors/r6-door.json,
// written by `deno run tools/vectors.ts --write` and compared by test/vectors_test.ts. What a device sends the door and
// what the door makes and signs, each made by the code's own functions and taken by the code's own checks: the door's
// offers and the envelopes sealed for them, one of each purpose (openAtDoor); the four grants (verifyGrant) and the
// door's record of them; the library's three revocations (verifyRevoke) and a stop as the door takes it; what the door
// signs; and the vault: its record, its data, two devices' copies, and an unlock. Where the code draws at random it is
// given what it draws: through crypto.getRandomValues for the length of a call that draws only in its synchronous part
// (a challenge, the door's start, the vault's keys and salts), and through vault5.ts's VECTORS for an offer and an
// envelope (their fresh keys, their encapsulations and their signatures).
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { b64, concat, hex, unb64, utf8 } from "../src/core/bytes.ts";
import { ChallengeStore, doorMacKey, type GrantAction, grantTuple, IntentJournal, type RevokeAction, signGrant, type SignedGrant, verifyGrant, verifyRevoke } from "../src/core/door_auth.ts";
import { type Identity, publicBytes, verify } from "../src/core/keys.ts";
import { type Body, type DoorBody, parseStatement, RULES, signDoor, spell, verifyCheckpoint, verifyDoor, verifyRunning } from "../src/core/log.ts";
import { publicOf } from "../src/core/names5.ts";
import { derivePairKeys, encodeLetNote } from "../src/core/note.ts";
import { decodeDoorEnvelope, decodeDoorOffer, encodeDoorEnvelope, encodeDoorOffer, isSealed, type KeptSecret, listText, readList, type Sealed, sealChallenge, sealHash, type SealPurpose, unfit } from "../src/core/seal.ts";
import { aead2Seal, dh, encodeTuple, hash2, hqc5, kdf2, mac2, same, SIZE, u64be } from "../src/core/suite.ts";
import { forgetText, type Grant, isGrant, isUnlockRequest, type UnlockRequest } from "../src/core/vault.ts";
import {
  decodeVaultRecord,
  type EnvelopePurpose,
  makeDoorRecipient,
  openAtDoor,
  openVaultData,
  padSecret,
  rotateVault,
  sealForDoor,
  unpadSecret,
  unwrapDek,
  validateVaultRecord,
  VECTORS,
  type Vectors,
  verifyDoorOffer,
} from "../src/core/vault5.ts";
import { decodeSignedGrant, encodeSignedGrant, grantArgs, letRequest, stopText } from "../src/core/wire.ts";
import { doorBoot } from "../src/exec/authority.ts";
import { bootMark, permitBytes } from "../src/exec/door.ts";
import { holding } from "../src/exec/secrets.ts";
import { be, drawn, ecKey, type Made, makeParty, pointOf, scalar, signAs } from "./vectors_lib.ts";

/** The time of day these vectors are made at (milliseconds since 1970), as r6-channel.json's is. */
const NOW = 1_800_000_000_000;
/** How long the computer has been up then (milliseconds): the door's running time. */
const UP = 3_600_000;

type Item = { "§": string; name: string; [field: string]: unknown };

function check(holds: unknown, what: string): void {
  if (!holds) throw new Error(`vectors: ${what}`);
}

/**
 * Runs `fn` with crypto.getRandomValues giving `draws`, in order, each to a call that asks for exactly its length, and
 * checks that all of them were asked for: for code that draws only in the synchronous part of the call.
 */
function withDraws<T>(draws: Uint8Array[], fn: () => T): T {
  const queue = [...draws];
  const given = <A extends ArrayBufferView | null>(into: A): A => {
    const next = queue.shift(), view = into as unknown as Uint8Array;
    if (!next || !(view instanceof Uint8Array) || view.length !== next.length) throw new Error(`vectors: an unexpected draw of ${view?.length} bytes`);
    view.set(next);
    return into;
  };
  Object.defineProperty(crypto, "getRandomValues", { value: given, configurable: true, writable: true });
  try {
    return fn();
  } finally {
    delete (crypto as { getRandomValues?: unknown }).getRandomValues;
    check(!queue.length, `${queue.length} of the draws given were not taken`);
  }
}

const identity = (m: Made): Identity => ({ id: b64(m.party.id), fp: b64(m.party.fp), pub: publicOf(m.party), party: m.party });

/** A signature made under `name` (vectors_lib.ts signAs): itself, and what was drawn for it as the file lists it (the signature itself is in the record it signs, once). */
async function signed(me: Made, domain: string, msg: Uint8Array, name: string) {
  const s = await signAs(me, domain, msg, name);
  return { sig: s.sig, listed: { "RSA-PSS salt": b64(s.salt), "ECDSA k": b64(be(s.k, 48)), "ML-DSA-87 rnd": b64(s.rnd) } };
}

/**
 * What an offer or an envelope draws, given to it through vault5.ts's VECTORS, and listed (`drawn`); and what the code
 * worked out from it that the file shows (`told`: the secrets of the two encapsulations, the bytes it signed).
 */
function drawer(prefix: string, me: Made, where: string) {
  const list: Item[] = [], told: { signed?: Uint8Array; p384?: bigint; mlkem?: Uint8Array; hqc?: Uint8Array } = {};
  const take = (name: string, n: number) => {
    const b = drawn(`${prefix} ${name}`, n);
    list.push({ "§": where, name, b64: b64(b) });
    return b;
  };
  const v: Vectors = {
    mlkemSeed: () => take("the offer's ML-KEM-1024 key's seed (d || z)", 64),
    p384: async () => {
      const d = scalar(`${prefix} P-384`), point = pointOf(d);
      list.push({ "§": where, name: "the fresh P-384 key (d, then its point)", b64: b64(be(d, 48)), point: b64(point) });
      told.p384 = d;
      return { public: point, private: await ecKey(d, "ECDH") };
    },
    hqc: () => hqc5.keygen(take("the offer's HQC-5 key's seed (seed_kem)", 32)),
    encapMlKem: (key) => {
      const e = ml_kem1024.encapsulate(key, take("ML-KEM-1024 m", 32));
      told.mlkem = e.sharedSecret.slice();
      return Promise.resolve({ ct: e.cipherText, s: e.sharedSecret });
    },
    encapHqc: (key) => {
      const e = hqc5.encapsulate(key, take("HQC-5 m || salt", 48));
      told.hqc = e.sharedSecret.slice();
      return e;
    },
    sign: async (signer, domain, msg) => {
      check(same(signer.fp, me.party.fp), "an offer or envelope signed by another key");
      told.signed = msg.slice();
      const s = await signed(me, domain, msg, prefix);
      list.push({ "§": where, name: `what its signature (domain ${domain}) drew`, ...s.listed });
      return s.sig;
    },
  };
  return { v, list, told };
}

const NOTE = [
  "SPEC §6 (the door) as exact bytes, made by tools/vectors_door.ts from fixed inputs with the code's own functions, and taken by the code's own",
  "checks. Bytes are b64 (base64url without padding); texts are given as they are. Each entry names the paragraph of SPEC §6 it belongs to.",
  "`parties` are test keys (from SHAKE256 of a name, as r6-channel.json's): the computer (whose key the door signs with), a device that is in,",
  "and a newcomer that device lets in. `doorKey` is the key D the door shares with the device, from its enrollment's first key `token`.",
  "`envelopes`: an offer the door makes for each purpose and the envelope the device seals for it, with what each end drew (a fresh P-384 key",
  "as its scalar d and its point; ML-KEM-1024's as FIPS 203 draws them, d || z and m; HQC-5's as its specification draws them, seed_kem and",
  "m || salt; a signature's RSA-PSS salt, ECDSA k and ML-DSA-87 rnd) and what the code worked out; each opens at the door to what was sealed.",
  "`grants`: the four a device makes, each with its challenge, its tuple, its MAC key and MAC, its signature and its form on the wire, each",
  "taken once by verifyGrant; `journal`: the door's record of them. `revocations`: the library's signed form of the three revocations, which",
  "verifyRevoke takes and no running part of Io sends or takes (SPEC §6.10), whose args the library leaves to its caller: here each `argsDigest`",
  "stands for them, hash2 of the UTF-8 of `action target`, and each `seqOrNonce` is 32 drawn bytes; `stop`: the stop of the person's agent as",
  "the door checks it.",
  "`signed`: what the door signs with the computer's key, each checked by the code that reads it. `vault`: a record made by the code's",
  "rotation for two devices, its data and copies opened again, the line of vault.json.meta that names it, an unlock, and the vault given up.",
  "Where the code draws, it was given the bytes listed under `drawn`. Left out: the channel (r6-channel.json), statements and log entries",
  "beyond what a grant names (SPEC §5), and the device's own key store.",
].join(" ");

async function doorJson(): Promise<string> {
  const computer = await makeParty("door computer", "§6.10 The door's key for a device");
  const device = await makeParty("door device", "§6.10 The door's key for a device");
  const newcomer = await makeParty("door newcomer", "§6.10 Grants");
  const root = identity(computer), boxId = root.id, rootFp = computer.party.fp, rootPub = publicBytes(root.pub);
  const deviceId = b64(device.party.id), deviceFp = device.party.fp, devicePub = publicBytes(publicOf(device.party));

  // §6.10: the key the door shares with the device, from the first key of its enrollment
  const token = drawn("door the device's enrollment: first key T", 32), requestId = drawn("door the device's enrollment: id", 32);
  const { door: D } = await derivePairKeys(token, rootFp, deviceFp, requestId);
  const doorKey: Item = {
    "§": "§6.10 The door's key for a device",
    name: "the key D the door and the device share: kdf2(token, tuple(\"pair-context\", rootFp, deviceFp, requestId), \"io/5 pair door\", 64)",
    token: b64(token),
    requestId: b64(requestId),
    context: b64(encodeTuple("pair-context", rootFp, deviceFp, requestId)),
    D: b64(D),
  };

  // §6.5: this start of the door, its mark (the running time's `boot`, the challenges' and offers' boot ID)
  const kernelBoot = "4f6c1e0a-9b3d-4c2e-8a7f-5d1b2c3e4f50";
  const hostMark = await bootMark(kernelBoot);
  const startDraw = drawn("door this start of the door", 32);
  const mark = withDraws([startDraw], () => doorBoot(unb64(hostMark, 16)));
  const start: Item = {
    "§": "§6.5 Checkpoints",
    name: "this start of the door: the kernel's name for this start of the computer; the first 16 bytes of hash2(\"io/5 boot\" || 0x00 || it); 32 bytes drawn, of which the last 16 stay; the mark",
    kernel: kernelBoot,
    computer: hostMark,
    drawn: b64(startDraw),
    mark: b64(mark),
  };
  check(b64(mark).length === 43 && b64(mark.subarray(0, 16)) === hostMark, "the door's mark");

  // §6.8 and §6.10: an offer of the door's and an envelope sealed for it, one for each purpose
  async function envelope(purpose: EnvelopePurpose, challenge: Uint8Array, expiresMs: number, plaintext: Uint8Array, at: number, full: boolean) {
    const offerAt = `§6.8 An offer for each request`, sealAt = `§6.8 Sealing`;
    const door = drawer(`door ${purpose} offer`, computer, offerAt), sender = drawer(`door ${purpose} envelope`, device, sealAt);
    const made = await makeDoorRecipient({ root: computer.party, doorKeyD: D, deviceFp, purpose, challenge, bootId: mark, expiresMs, [VECTORS]: door.v });
    const offer = made.offer, offerWire = encodeDoorOffer(offer);
    const context = [rootFp, deviceFp, utf8.encode(purpose), challenge, mark];
    const tuple = encodeTuple("door-env-offer", ...context, u64be(expiresMs), offer.eP384Pub, offer.eMlKemPub, offer.eHqcPub);
    check(door.told.signed && same(door.told.signed, tuple), `the ${purpose} offer's tuple`);
    const offerMacKey = await kdf2(D, encodeTuple("env-offer-mac", rootFp, deviceFp, utf8.encode(purpose)), "io/5 env offer", 64);
    check(same(await mac2(offerMacKey, tuple), offer.mac), `the ${purpose} offer's MAC`);
    // (the device's check of what it was given, on the wire)
    const taken = await verifyDoorOffer(decodeDoorOffer(JSON.parse(JSON.stringify(offerWire)), purpose), { rootPub, doorKeyD: D, deviceFp, purpose, challenge, nowMs: at });
    const sealed = await sealForDoor(taken, { device: device.party, rootPub, doorKeyD: D, purpose, plaintext, nowMs: at, [VECTORS]: sender.v });
    const wire = encodeDoorEnvelope(sealed);
    const ad = encodeTuple("door-env-ad", ...context, sealed.eP384InitPub, sealed.ctMlKem, sealed.ctHqc);
    const shared = await dh(await ecKey(sender.told.p384!, "ECDH"), offer.eP384Pub), offerHash = await hash2(tuple);
    const key = await kdf2(D, encodeTuple("door-env-key", offerHash, shared, sender.told.mlkem!, sender.told.hqc!), "io/5 door env", 64);
    check(same(await aead2Seal(key, 0n, ad, plaintext), sealed.ct), `the ${purpose} envelope's ciphertext`);
    const body = encodeTuple("door-env-sig", ad, await hash2(sealed.ct));
    check(sender.told.signed && same(sender.told.signed, body), `the ${purpose} envelope's signed bytes`);
    const msgMacKey = await kdf2(D, encodeTuple("env-msg-mac", rootFp, deviceFp, utf8.encode(purpose)), "io/5 env msg", 64);
    check(same(await mac2(msgMacKey, body), sealed.mac), `the ${purpose} envelope's MAC`);
    // (the door opens it, from the wire, once)
    const opened = await openAtDoor(made.private, decodeDoorEnvelope(JSON.parse(JSON.stringify(wire)), purpose), { devicePub, doorKeyD: D, nowMs: at });
    check(same(opened, plaintext), `the ${purpose} envelope opens to what was sealed`);
    const item: Item = {
      "§": offerAt,
      name: purpose,
      challenge: b64(challenge),
      bootId: b64(mark),
      expiresMs,
      offer: offerWire,
      ...(full ? { "offer's tuple": b64(tuple) } : {}),
      "offer's hash": b64(offerHash),
      "offer's MAC key": b64(offerMacKey),
      envelope: wire,
      ...(full ? { ad: b64(ad), "signed bytes": b64(body) } : {}),
      "DH(the envelope's key, the offer's)": b64(shared),
      "ML-KEM-1024 secret": b64(sender.told.mlkem!),
      "HQC-5 secret": b64(sender.told.hqc!),
      key: b64(key),
      "envelope's MAC key": b64(msgMacKey),
      drawn: [...door.list, ...sender.list],
    };
    return { item, sealed, wire };
  }

  const envelopes: Item[] = [];
  // the let-note the device seals for the door, to let the newcomer in (§6.10)
  const newToken = drawn("door the newcomer's enrollment: first key T", 32), newRequest = drawn("door the newcomer's enrollment: id", 32);
  const note = encodeLetNote({ target: hex(computer.party.id), requestId: newRequest, expires: NOW + 15 * 60_000, label: "laptop", public: publicBytes(publicOf(newcomer.party)), token: newToken });
  const letReq = await letRequest(b64(newRequest));
  const letSealed = await envelope("let-note", await sealChallenge(letReq, "let-note"), NOW + 15 * 60_000, padSecret(utf8.encode(note)), NOW, false);
  const letSeal: Sealed = { request: letReq, purpose: "let-note", envelope: letSealed.wire };
  check(isSealed(letSeal, "let-note"), "the let-note seal's form");
  const letHash = await sealHash(letSeal);
  envelopes.push({ ...letSealed.item, request: letReq, value: note, "seal's hash": letHash });

  // a secret the person typed for a `secret` entry, and the model's key (§6.8)
  const secretRequest = b64(drawn("door the hash of the secret entry", SIZE.hash)), secretValue = "ghp_vectorsOnly0123456789abcdefABCDEF";
  const modelRequest = b64(drawn("door the model key's own request", SIZE.hash)), modelValue = "sk-vectors-only-0123456789";
  for (const [purpose, request, value] of [["secret", secretRequest, secretValue], ["model-key", modelRequest, modelValue]] as [SealPurpose, string, string][]) {
    check(!unfit(value, purpose === "model-key"), `the ${purpose} value is one the door keeps`);
    const at = NOW + (purpose === "secret" ? 1_000 : 2_000);
    const plaintext = padSecret(utf8.encode(value));
    const made = await envelope(purpose, await sealChallenge(request, purpose), at + 15 * 60_000, plaintext, at, purpose === "secret");
    check(new TextDecoder().decode(unpadSecret(plaintext)) === value, `the ${purpose} padding`);
    const s: Sealed = { request, purpose, envelope: made.wire };
    check(isSealed(s, purpose), `the ${purpose} seal's form`);
    envelopes.push({ ...made.item, request, value, "seal's hash": await sealHash(s) });
  }

  // §6.10: the grants, each against a challenge the door issued
  const store = new ChallengeStore({ bootId: mark });
  const journal = new IntentJournal();
  const receipts: { intent: string; signature: string; device: string }[] = [], proofs: Record<string, string> = {};
  const headBefore = drawn("door the roster head before the newcomer is added", SIZE.hash), headAfter = drawn("door the roster head after the newcomer is added", SIZE.hash);
  const statementSig = (text: string, name: string) => signed(device, "statement", utf8.encode(`${boxId}\nbox\n${text}`), name);

  async function grant(action: GrantAction, at: number, rosterHead: Uint8Array, args: { name: string; bytes: Uint8Array; text?: string }[], statement?: { text: string; sig: Uint8Array }) {
    const draw = drawn(`door the ${action} grant's challenge`, SIZE.id);
    const issued = withDraws([draw], () => store.issue(deviceFp, action, at));
    const argsDigest = await grantArgs(action, ...args.map((a) => a.bytes));
    const params = { boxFp: rootFp, action, argsDigest, rosterHead, challenge: issued.challenge, bootId: issued.bootId, expiresMs: issued.expiresMs };
    const tuple = grantTuple({ ...params, deviceFp });
    const macKey = await doorMacKey(D, rootFp, deviceFp, action), mac = await mac2(macKey, tuple);
    const s = await signed(device, "door-grant", tuple, `door the ${action} grant`);
    const g: SignedGrant = { ...params, deviceFp, sig: s.sig, mac };
    // (the code's own makes the same tuple and MAC: only its signature is drawn otherwise)
    const theirs = await signGrant(device.party, D, params);
    check(same(grantTuple(theirs), tuple) && same(theirs.mac, mac), `signGrant makes the ${action} tuple and MAC`);
    const wire = encodeSignedGrant(g);
    const verdict = await verifyGrant(decodeSignedGrant(JSON.parse(JSON.stringify(wire)), action), {
      devicePub,
      doorKeyD: D,
      boxFp: rootFp,
      expectedAction: action,
      expectedArgsDigest: argsDigest,
      expectedRosterHead: rosterHead,
      challenges: store,
      nowMs: at + 500,
    });
    check(verdict.ok, `verifyGrant takes the ${action} grant`);
    const intent = await hash2(tuple);
    check(verdict.ok && same(verdict.intentDigest, intent), `the ${action} intent`);
    check(!(await verifyGrant(g, { devicePub, doorKeyD: D, boxFp: rootFp, expectedAction: action, expectedArgsDigest: argsDigest, expectedRosterHead: rosterHead, challenges: store, nowMs: at + 500 })).ok, `the ${action} challenge is good once`);
    const proof = b64(await hash2(encodeTuple("accepted-grant", s.sig, mac)));
    await journal.append({ intentDigest: intent, action, deviceFp, atMs: at + 600 });
    proofs[b64(intent)] = proof;
    if (statement) receipts.push({ intent: b64(intent), signature: b64(statement.sig), device: deviceId });
    return {
      "§": "§6.10 Grants",
      name: action,
      at,
      "the challenge drawn": b64(draw),
      challenge: { action, challenge: b64(issued.challenge), bootId: b64(issued.bootId), expiresMs: issued.expiresMs },
      args: args.map((a) => a.text !== undefined ? { name: a.name, text: a.text } : { name: a.name, b64: b64(a.bytes) }),
      argsDigest: b64(argsDigest),
      rosterHead: b64(rosterHead),
      tuple: b64(tuple),
      "MAC key": b64(macKey),
      mac: b64(mac),
      "signature drew": s.listed,
      grant: wire,
      intent: b64(intent),
      proof,
    };
  }

  const grants: Item[] = [];
  grants.push(await grant("let", NOW + 3_000, headBefore, [{ name: "the newcomer's enrollment id", bytes: newRequest }, { name: "the hash of the let-note's seal", bytes: unb64(letHash, SIZE.hash) }]));
  const added = spell({ type: "device.add", key: publicOf(newcomer.party), name: "laptop", after: b64(headBefore), requestId: b64(newRequest) } as Body);
  check(parseStatement(added), "the device.add statement");
  const addedSig = await statementSig(added, "door the device.add statement");
  check(await verify(publicOf(device.party), "statement", utf8.encode(`${boxId}\nbox\n${added}`), b64(addedSig.sig)), "the device.add statement's signature");
  grants.push({ ...await grant("device.add", NOW + 4_000, headBefore, [{ name: "the statement's text", bytes: utf8.encode(added), text: added }], { text: added, sig: addedSig.sig }), "the statement's signature": { sig: b64(addedSig.sig), drew: addedSig.listed } });
  // a yes names the door's running time, which the door signed (§6.2)
  const decided = b64(drawn("door the request decided", SIZE.hash));
  const runningBytes = utf8.encode(`${boxId}\n${b64(mark)}\n${UP}`);
  const running = await signed(computer, "running", runningBytes, "door the running time");
  const time = { boot: b64(mark), up: UP, sig: b64(running.sig) };
  check(await verifyRunning(root.pub, boxId, time), "the running time");
  const decide = spell({ type: "decide", request: decided, run: true, at: NOW + 5_000, time } as Body);
  check(parseStatement(decide), "the decide statement");
  const decideSig = await statementSig(decide, "door the decide statement");
  grants.push({ ...await grant("decide.allow", NOW + 5_000, headAfter, [{ name: "the statement's text", bytes: utf8.encode(decide), text: decide }], { text: decide, sig: decideSig.sig }), "the statement's signature": { sig: b64(decideSig.sig), drew: decideSig.listed } });
  const modelEntry = drawn("door the hash of the box-log entry that holds the model statement", SIZE.hash);
  grants.push(await grant("model", NOW + 6_000, headAfter, [{ name: "the hash of the box-log entry that holds the model statement", bytes: modelEntry }]));

  // the door's record: the journal's rows, as intents.json keeps them, read back by the code
  const jsonl = journal.toJSONL();
  check(await (await IntentJournal.fromJSONL(jsonl)).verify(), "the journal reads back");
  const journalItem: Item = { "§": "§6.10 What the door keeps of a grant", name: "intents.json", journal: jsonl, receipts, proofs };

  // §6.10: the library's signed revocations (verifyRevoke), which no running part sends or takes
  const revocations: Item[] = [];
  for (const [action, target] of [["device.remove", b64(newcomer.party.fp)], ["revoke", decided], ["stop", "lead"]] as [RevokeAction, string][]) {
    const argsDigest = await hash2(utf8.encode(`${action} ${target}`)), seqOrNonce = drawn(`door the ${action} revocation's nonce`, SIZE.id), issuedMs = NOW + 7_000;
    const tuple = encodeTuple("door-revoke", rootFp, deviceFp, utf8.encode(action), utf8.encode(target), argsDigest, seqOrNonce, u64be(issuedMs));
    const s = await signed(device, "door-revoke", tuple, `door the ${action} revocation`);
    const signedRevoke = { boxFp: rootFp, deviceFp, action, target, argsDigest, seqOrNonce, issuedMs, sig: s.sig };
    check(await verifyRevoke(signedRevoke, { devicePub, boxFp: rootFp, expectedAction: action, expectedTarget: target, expectedArgsDigest: argsDigest }), `verifyRevoke takes the ${action} revocation`);
    revocations.push({ "§": "§6.10 Revocations", name: action, target, argsDigest: b64(argsDigest), seqOrNonce: b64(seqOrNonce), issuedMs, tuple: b64(tuple), sig: b64(s.sig), "signature drew": s.listed });
  }

  // §6.6: the stop of the person's agent, as the door checks it
  const stopNonce = b64(drawn("door the stop's nonce", SIZE.id));
  const stopBytes = stopText(boxId, "lead", stopNonce), stopSig = await signed(device, "stop", stopBytes, "door the stop");
  check(await verify(publicOf(device.party), "stop", stopBytes, b64(stopSig.sig)), "the stop's signature");
  const stop: Item = { "§": "§6.6 The socket", name: "{end: \"agent\", device, frame}: the frame", frame: { t: "stop", target: "lead", nonce: stopNonce, sig: b64(stopSig.sig) }, "signed bytes": b64(stopBytes), "signature drew": stopSig.listed };

  // §6.4, §6.5, §6.7, §6.8: what the door signs with the computer's key
  const door: Item[] = [];
  const head = b64(drawn("door the box log's last entry at the start", SIZE.hash));
  const bodies: DoorBody[] = [
    { type: "start", request: decided, at: NOW + 8_000, head },
    { type: "result", request: decided, outcome: "ran", at: NOW + 9_000, exit: 0, output: "hello from the door\n", ms: 120 },
    { type: "declined", request: b64(drawn("door the request declined", SIZE.hash)), why: "The approval is no longer good: it was too old when this computer came to it, or the computer was restarted since. Ask again.", at: NOW + 10_000, over: true },
  ];
  for (const body of bodies) {
    const text = spell(body), bytes = utf8.encode(`${boxId}\nchat\n${text}`);
    check((await signDoor(root, boxId, body)).text === text, `signDoor's ${body.type} text`);
    const s = await signed(computer, body.type, bytes, `door the ${body.type}`);
    check(await verifyDoor(root.pub, boxId, { text, sig: b64(s.sig) }), `verifyDoor takes the ${body.type}`);
    door.push({ "§": "§6.4 What the door signs", name: body.type, text, "signed bytes": b64(bytes), sig: b64(s.sig), "signature drew": s.listed });
  }
  door.push({ "§": "§6.2 What may run", name: "running", time, "signed bytes": b64(runningBytes), "signature drew": running.listed });
  const nonce = "vectors-nonce_0123";
  const placed = { box: { seq: 41, hash: b64(drawn("door the box log's entry 41", SIZE.hash)) }, chat: { seq: 207, hash: b64(drawn("door the chat's entry 207", SIZE.hash)) }, at: NOW + 11_000, nonce, time };
  const checkpointBytes = utf8.encode(`${boxId}\n${placed.box.seq}\n${placed.box.hash}\n${placed.chat.seq}\n${placed.chat.hash}\n${placed.at}\n${nonce}\n${time.boot}\n${time.up}`);
  const cp = await signed(computer, "checkpoint", checkpointBytes, "door the checkpoint");
  check(await verifyCheckpoint(root.pub, boxId, { ...placed, sig: b64(cp.sig) }), "verifyCheckpoint takes the checkpoint");
  door.push({ "§": "§6.5 Checkpoints", name: "checkpoint (its time is the running time above)", checkpoint: { ...placed, time: "the running time above", sig: b64(cp.sig) }, "signed bytes": b64(checkpointBytes), "signature drew": cp.listed });

  const secretAt = NOW + 1_500, cap = b64(drawn("door the bound secret's word", 16));
  const kept: KeptSecret[] = [
    { name: "GITHUB_TOKEN", request: secretRequest, device: deviceId, at: secretAt, host: "api.github.com", auth: "bearer", cap },
    { name: "NPM_TOKEN", request: b64(drawn("door the hash of another secret entry", SIZE.hash)), device: deviceId, at: secretAt - 60_000 },
  ];
  const listed = listText(nonce, NOW + 12_000, { open: NOW + 500, by: deviceId }, kept, { own: "https://models.example/v1", key: "kept" });
  const listBytes = utf8.encode(`${boxId}\n${listed}`), listSig = await signed(computer, "secrets", listBytes, "door the list");
  check(await readList(root.pub, boxId, nonce, { text: listed, sig: b64(listSig.sig) }), "readList takes the list");
  door.push({ "§": "§6.8 What the door says it keeps", name: "secrets", text: listed, "signed bytes": b64(listBytes), sig: b64(listSig.sig), "signature drew": listSig.listed });

  const permit = { request: decided, decision: b64(drawn("door the hash of the decide entry", SIZE.hash)), boot: hostMark, until: UP + 60_000 };
  const pBytes = permitBytes(boxId, permit), pSig = await signed(computer, "helper permit", pBytes, "door the helper permit");
  check(same(pBytes, utf8.encode(`${boxId}\n${permit.request}\n${permit.decision}\n${permit.boot}\n${permit.until}`)), "the permit's bytes");
  check(await verify(root.pub, "helper permit", pBytes, b64(pSig.sig)), "the permit's signature");
  door.push({ "§": "§6.7 The sudo helper", name: "helper permit (`--permit` is the b64 of its JSON)", permit: { ...permit, sig: b64(pSig.sig) }, "signed bytes": b64(pBytes), "signature drew": pSig.listed });

  const rules = spell({ type: "rules", v: RULES } as Body), rulesBytes = utf8.encode(`${boxId}\nbox\n${rules}`), rulesSig = await signed(computer, "statement", rulesBytes, "door the rules");
  check(parseStatement(rules) && await verify(root.pub, "statement", rulesBytes, b64(rulesSig.sig)), "the rules statement");
  door.push({ "§": "§6.6 The socket", name: "rules", text: rules, "signed bytes": b64(rulesBytes), sig: b64(rulesSig.sig), "signature drew": rulesSig.listed });

  // §6.9: the vault, made by the code's rotation for two devices (each copy of its key under that device's V)
  const otherFp = drawn("door the second device's fingerprint", SIZE.hash);
  const V = drawn("door the device's V", SIZE.secret), otherV = drawn("door the second device's V", SIZE.secret);
  const plain = utf8.encode(JSON.stringify({
    v: 1,
    kept: kept.map((k) => ({ ...k, value: k.name === "GITHUB_TOKEN" ? secretValue : "npm_vectorsOnly0123456789" })),
    taken: [secretRequest, kept[1].request],
    model: { key: modelValue },
  }));
  check(holding(JSON.parse(new TextDecoder().decode(plain))), "the door reads what the vault holds");
  const survivors = new Map([[b64(deviceFp), V], [b64(otherFp), otherV]]);
  const vaultDraws = ["epoch", "key (DEK)", "data's salt", "device's copy's salt", "second device's copy's salt"].map((n) => drawn(`door the vault's ${n}`, SIZE.secret));
  const rotated = await withDraws(vaultDraws, () => rotateVault(rootFp, plain, survivors));
  const record = rotated.record, file = JSON.stringify(record), epoch = unb64(record.epoch, SIZE.secret), dek = rotated.dek;
  check(same(epoch, vaultDraws[0]) && same(dek, vaultDraws[1]), "the vault's epoch and key are what was drawn");
  check(JSON.stringify(decodeVaultRecord(file, rootFp)) === file && JSON.stringify(validateVaultRecord(record, rootFp)) === file, "the record reads back");
  check(same(await openVaultData(rootFp, epoch, dek, record.data), plain), "the data opens");
  const dataSalt = unb64(record.data.salt, SIZE.secret), dataAd = encodeTuple("vault-data", rootFp, epoch, dataSalt);
  const copies = [];
  for (const [fp, v, name] of [[deviceFp, V, "the device"], [otherFp, otherV, "the second device"]] as [Uint8Array, Uint8Array, string][]) {
    const wrap = record.wraps.find((w) => w.deviceFp === b64(fp))!;
    check(same(await unwrapDek(rootFp, epoch, fp, v, wrap), dek), `${name}'s copy opens`);
    const ad = encodeTuple("vault-wrap", rootFp, epoch, fp, unb64(wrap.salt, SIZE.secret));
    copies.push({ name, deviceFp: b64(fp), V: b64(v), ad: b64(ad), key: b64(await kdf2(v, ad, "io/5 vault wrap", 64)), wrap });
  }
  const meta = [{ record: b64(await hash2(utf8.encode(file))), fields: { model: true } }];

  // opening it: the door's request to the device, the device's answer, opened by the door
  const unlockAt = NOW + 13_000, unlockChallenge = drawn("door the unlock offer's challenge", SIZE.id);
  const wrap = record.wraps.find((w) => w.deviceFp === b64(deviceFp))!;
  const unlockPlain = concat(await unwrapDek(rootFp, epoch, deviceFp, V, wrap), V);
  const unlock = await envelope("unlock", unlockChallenge, unlockAt + 60_000, unlockPlain, unlockAt, false);
  const request: UnlockRequest = { epoch: record.epoch, wrap, offer: unlock.item.offer as UnlockRequest["offer"] };
  check(isUnlockRequest(JSON.parse(JSON.stringify(request))), "the unlock request's form");
  const answer: Grant = { envelope: unlock.wire };
  check(isGrant(JSON.parse(JSON.stringify(answer))), "the unlock answer's form");
  envelopes.push({ ...unlock.item, "§": "§6.9 Opening it", "the copy it opens": "the device's, below", plaintext: b64(unlockPlain) });

  const forget = forgetText(boxId, record.epoch), forgetSig = await signed(computer, "vault", forget, "door the vault given up");
  check(await verify(root.pub, "vault", forget, b64(forgetSig.sig)), "the vault given up");

  const vault: Item = {
    "§": "§6.9 The file",
    name: "vault.json",
    drawn: vaultDraws.map((b, i) => ({ name: ["epoch", "the vault's key (DEK)", "the data's salt", "the device's copy's salt", "the second device's copy's salt"][i], b64: b64(b) })),
    plain: new TextDecoder().decode(plain),
    data: { "§": "§6.9 The data", ad: b64(dataAd), key: b64(await kdf2(dek, dataAd, "io/5 vault data", 64)) },
    copies: copies.map((c) => ({ "§": "§6.9 A device's copy", ...c })),
    record: file,
    meta: { "§": "§6.9 The file", name: "vault.json.meta", text: JSON.stringify(meta) },
    unlock: { "§": "§6.9 Opening it", name: "the door's request {epoch, wrap, offer} (offer: the unlock envelope's) and the device's answer {envelope} (the unlock envelope)", epoch: request.epoch, wrap: request.wrap },
    forget: { "§": "§6.9 Giving it up", "signed bytes": b64(forget), sig: b64(forgetSig.sig), "signature drew": forgetSig.listed },
  };

  return JSON.stringify({
    revision: 6,
    note: NOTE,
    time: NOW,
    parties: [computer.listed, device.listed, newcomer.listed],
    box: { "§": "§6.10 The door's key for a device", boxId, rootFp: b64(rootFp), deviceId, deviceFp: b64(deviceFp) },
    doorKey,
    start,
    envelopes,
    grants,
    journal: journalItem,
    revocations,
    stop,
    signed: door,
    vault,
  }, null, 2) + "\n";
}

export const FILES: Record<string, () => Promise<string>> = { "r6-door.json": doorJson };
