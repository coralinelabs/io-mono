// The published vectors of SPEC §9 (names) and §10 (setup and pairing), made from fixed inputs alone (vectors_lib.ts): each file named here is
// written by `deno run tools/vectors.ts --write` and compared by test/vectors_test.ts.
//
// One story runs through both: a browser's setup note for the name "mara" at the service https://io.example/relay, a
// first claim given up and a second one, a computer's sealed answer, the first binding, and then each change a name
// can have. Every value is the code's own (its tuples, digests, records, codes, and the names service's answers, from
// the service itself at the times given); what the code would draw at random comes from vectors_lib.ts's source,
// and every signed or sealed thing is taken by the code's own check before it is written.
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { slh_dsa_shake_256s } from "@noble/post-quantum/slh-dsa.js";
import { pairingIn } from "../app/ext/address.ts";
import { type Belongs, whatLinkDoes } from "../app/src/model.ts";
import { Pairing } from "../src/box/pairing.ts";
import { b64, concat, hex, unb64, unutf8, utf8 } from "../src/core/bytes.ts";
import { deviceLabel } from "../src/core/channel.ts";
import { type Identity, publicBytes } from "../src/core/keys.ts";
import { Roster } from "../src/core/log.ts";
import {
  bindSignBytes,
  type BoundHead,
  type BoxPublic5,
  canonicalEventJson,
  type NameHead,
  MemoryEventKV,
  publicOf,
  rebindSignBytes,
  RECORDS,
  recoverSignBytes,
  recoveryKeypair5,
  recoveryRotateSignBytes,
  releaseSignBytes,
  unclaimSignBytes,
  verifyBox5,
  verifyNameHistory,
} from "../src/core/names5.ts";
import { decodeLetNote, decodeRecoveryCode, derivePairKeys, encodeLetNote, encodeRecoveryCode, type LetNote, recoverySlhSeed } from "../src/core/note.ts";
import {
  claimOf,
  type Handoff,
  handoffForm,
  handoffLink,
  knockOf,
  openOffer,
  parseHandoffLink,
  sealOffer,
  setupNumbers,
  typedNumbers,
  VECTORS as SEAL_VECTORS,
  type Vectors as SealVectors,
} from "../src/core/setup.ts";
import { encodeTuple, hash2, kdf2, same, SIZE, slhKeygen, slhVerify, u64be } from "../src/core/suite.ts";
import { pairLink, type PairLink, parsePairLink } from "../src/core/wire.ts";
import { Authority } from "../src/exec/authority.ts";
import { NameService } from "../src/relay/names.ts";
import { be, big, drawn, ecKey, type Made, makeParty, oaep, pointOf, scalar, signAs } from "./vectors_lib.ts";

interface Entry {
  "§": string;
  name: string;
  [more: string]: unknown;
}

const T0 = 1_800_000_000_000, MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const ORIGIN = "https://io.example/relay", NAME = "mara", ELSEWHERE = "https://relay.example.org/io";

const ON = {
  built: "§3 What the channel is built from",
  next: "§9 Every change is the next one",
  signed: "§9 What is signed, and how an entry is named",
  key: "§9 The recovery key",
  chain: "§9 Who answers for a name",
  note: "§10 The setup note",
  form: "§10 Its form",
  claim: "§10 The claim, the knock and the answer",
  numbers: "§10 The six numbers",
  setup: "§10 Setup",
  link: "§10 A pairing link",
  letIn: "§10 Letting a new device in",
  enrollment: "§10 The enrollment note",
  kept: "§10 What the door and the box keep of it",
};
/** The row of SPEC §9's table a request is. */
const row = (method: string, op: string) =>
  method === "POST" ? `§9 POST …/${op}` : op ? `§9 GET …/${op.split("/")[0]}/<digest>` : "§9 GET /names/<name>";

/** A party as a file gives it: whole (with its private keys) where it signs here, its public keys alone where it does not. */
const shown = (p: Made, signs: boolean) => {
  const { private: _, ...pub } = p.listed;
  return signs ? p.listed : pub;
};

/** The time the code reads, for a call that reads it (the names service's HTTP adapter does): the story's, not the clock's. */
async function at<T>(time: number, f: () => Promise<T>): Promise<T> {
  const was = Date.now;
  Date.now = () => time;
  try {
    return await f();
  } finally {
    Date.now = was;
  }
}

/**
 * A signature as suite.ts makes it, with what it was made from (the randomness from the source, under `name`); the
 * signature itself is where the file gives the thing signed (`sig`, `cert`), and is not given twice.
 */
async function signed(me: Made, domain: string, msg: Uint8Array, name: string) {
  const s = await signAs(me, domain, msg, name);
  return {
    sig: s.sig,
    listed: {
      by: me.name,
      domain,
      "the bytes signed: \"io/5 sig\" || 0x00 || domain || 0x00 || fp(signer) || hash2(message)": b64(s.signed),
      "RSA-PSS salt": b64(s.salt),
      "ECDSA k": b64(be(s.k, 48)),
      "ML-DSA-87 rnd": b64(s.rnd),
    },
  };
}

/** A recovery key's code, from its seed, and the key the code makes for this name at this service. */
async function recoveryOf(label: string, said: string) {
  const seed = drawn(`${label} seed`, 32);
  const code = await encodeRecoveryCode(seed), slhSeed = await recoverySlhSeed(seed, ORIGIN, NAME), keys = slhKeygen(slhSeed.slice());
  const again = await recoveryKeypair5(code, ORIGIN, NAME);
  if (!same(await decodeRecoveryCode(code), seed) || !same(again.publicKey, keys.publicKey)) throw new Error("vectors: a recovery code that does not read back");
  const check = await hash2(encodeTuple("recovery-check", seed));
  return {
    label,
    seed,
    code,
    ...keys,
    pub: b64(keys.publicKey),
    listed: {
      "§": ON.key,
      name: `${label}: ${said}`,
      seed: b64(seed),
      "hash2(tuple(\"recovery-check\", seed)): its first 20 bits are the code's last four characters": b64(check),
      code,
      "kdf2(seed, tuple(\"recovery-key\", origin, name), \"io/5 recovery slh\", 96): SK.seed || SK.prf || PK.seed": b64(slhSeed),
      "public key (PK.seed || PK.root)": b64(keys.publicKey),
      "secret key (SK.seed || SK.prf || PK.seed || PK.root)": b64(keys.secretKey),
    },
  };
}
type Recovery = Awaited<ReturnType<typeof recoveryOf>>;

/** A recovery key's signature: SLH-DSA over hash2(tuple("slh-sig", domain, its public key, hash2(msg))), opt_rand from the source. */
async function slhSigned(key: Recovery, msg: Uint8Array, name: string) {
  const inner = encodeTuple("slh-sig", utf8.encode("recover"), key.publicKey, await hash2(msg));
  const m = await hash2(inner), rand = drawn(`${name} opt_rand`, 32);
  const sig = slh_dsa_shake_256s.sign(m, key.secretKey, { extraEntropy: rand });
  if (!await slhVerify(key.publicKey, "recover", msg, sig)) throw new Error("vectors: the code does not take this SLH-DSA signature");
  return {
    sig,
    listed: {
      by: key.label,
      domain: "recover",
      "tuple(\"slh-sig\", domain, public key, hash2(message))": b64(inner),
      "M, which SLH-DSA signs (pure, empty context): hash2 of that tuple": b64(m),
      opt_rand: b64(rand),
    },
  };
}

/** A box's public record, its certificate signed as suite.ts signs (`certifyBox5`'s bytes), and taken by the code's check. */
async function boxOf(root: Made, daemon: Made, label: string, name: string) {
  const certified = encodeTuple("box-cert", root.party.fp, daemon.party.fp);
  const cert = await signed(root, "channel", certified, `${label} cert`);
  const box: BoxPublic5 = { root: publicOf(root.party), key: publicOf(daemon.party), cert: b64(cert.sig) };
  if (!await verifyBox5(box)) throw new Error("vectors: the code does not take this box");
  const tuple = encodeTuple("box-pub", root.party.sign.public.bytes, root.party.agree.public.bytes, daemon.party.sign.public.bytes, daemon.party.agree.public.bytes, cert.sig);
  return {
    box,
    tuple,
    listed: {
      "§": ON.signed,
      name,
      "BoxPublic, as JSON": JSON.stringify(box),
      "tuple(\"box-cert\", fp(root), fp(key)), which the computer's key signs (domain channel) as cert": b64(certified),
      "cert (in the BoxPublic), made from": cert.listed,
      "box: tuple(\"box-pub\", root's sign set, root's agree set, key's sign set, key's agree set, cert)": b64(tuple),
    },
  };
}

interface Story {
  browser: Made;
  computer: Made;
  daemon: Made;
  newComputer: Made;
  newDaemon: Made;
  first: Awaited<ReturnType<typeof boxOf>>;
  second: Awaited<ReturnType<typeof boxOf>>;
  gaveUp: Handoff;
  note: Handoff;
  knock: Uint8Array;
  claim: Awaited<ReturnType<typeof claimOf>>;
  answer: { requestId: Uint8Array; token: Uint8Array; sealed: Uint8Array; drawn: Entry[]; told: Map<string, Uint8Array> };
}

let made: Promise<Story> | undefined;

/** The story's parties, notes, claim and sealed answer: made once for both files. */
function story(): Promise<Story> {
  return made ??= (async () => {
    const browser = await makeParty("browser", ON.built), computer = await makeParty("computer", ON.built);
    const daemon = await makeParty("daemon", ON.built), newComputer = await makeParty("new computer", ON.built);
    const newDaemon = await makeParty("new daemon", ON.built);
    const first = await boxOf(computer, daemon, "box", "the box: the computer's key, and its daemon's");
    const second = await boxOf(newComputer, newDaemon, "new box", "the new box, after recovery: the new computer's key, and its daemon's");
    const device = publicOf(browser.party);
    // the person began once and gave that up (a note of its own), then began again: the note the computer is given
    const gaveUp: Handoff = { name: NAME, relay: ORIGIN, device, deviceName: "Mara's laptop", until: T0 + 6 * HOUR - MINUTE };
    const note: Handoff = { ...gaveUp, until: T0 + 2 * MINUTE + 6 * HOUR - MINUTE };
    const knock = await knockOf(note), claim = await claimOf(note);

    // the computer's answer to that claim: sealed by the code, with what it draws taken from the source (each value
    // listed as it is made: the code wipes its own copies when it is done)
    const requestId = drawn("answer: requestId", SIZE.id), token = drawn("answer: token", SIZE.secret);
    const list: Entry[] = [], told = new Map<string, Uint8Array>();
    const agree = browser.party.agree.public;
    const v: SealVectors = {
      p384: async () => {
        const d = scalar("answer: the fresh P-384 key"), point = pointOf(d);
        list.push({ "§": ON.claim, name: "e, a fresh P-384 key: d (drawn), and its point", d: b64(be(d, 48)), point: b64(point) });
        return { public: point, private: await ecKey(d, "ECDH") };
      },
      encapRsa: (modulus) => {
        if (!same(modulus, agree.rsa)) throw new Error("vectors: RSA to another key");
        const s = drawn("answer: RSA s", 32), seed = drawn("answer: RSA-OAEP seed", 48), ct = oaep(big(modulus), s, seed);
        list.push({ "§": ON.claim, name: "Encap to the device's RSA key: sR (drawn), the OAEP seed (drawn), and ctR", sR: b64(s), "OAEP seed": b64(seed), ctR: b64(ct) });
        return Promise.resolve({ ct, s });
      },
      encapMlKem: (key) => {
        if (!same(key, agree.mlkem)) throw new Error("vectors: ML-KEM to another key");
        const m = drawn("answer: ML-KEM-1024 m", 32), e = ml_kem1024.encapsulate(key, m);
        list.push({ "§": ON.claim, name: "Encap to the device's ML-KEM-1024 key: m (drawn: FIPS 203's message), ctK, and sK", m: b64(m), ctK: b64(e.cipherText), sK: b64(e.sharedSecret) });
        return Promise.resolve({ ct: e.cipherText, s: e.sharedSecret });
      },
      tell: (name, value) => void told.set(name, value.slice()),
    };
    const about = { origin: ORIGIN, name: NAME, claimDigest: claim.claimDigest };
    const sealed = await sealOffer(device, about, { box: first.box, relay: ORIGIN, requestId, token }, { [SEAL_VECTORS]: v });
    const opened = await openOffer(browser.party, about, sealed);
    if (!opened || JSON.stringify(opened.box) !== JSON.stringify(first.box) || opened.relay !== ORIGIN || !same(opened.requestId, requestId) || !same(opened.token, token)) {
      throw new Error("vectors: the code does not open the answer it sealed");
    }
    return { browser, computer, daemon, newComputer, newDaemon, first, second, gaveUp, note, knock, claim, answer: { requestId, token, sealed, drawn: list, told } };
  })();
}

// ---------------------------------------------------------------------------------------------------------------
// SPEC §9: the names service, asked through its own HTTP adapter (src/relay/names.ts) at the story's times.

async function namesJson(): Promise<string> {
  const s = await story(), kv = new MemoryEventKV(), service = new NameService(NAME, kv, undefined, false, undefined, false, ORIGIN);
  const url = (op = "") => `${ORIGIN}/names/${NAME}${op ? `/${op}` : ""}`;
  const requests: Entry[] = [];
  /** One request to the service at `time`, as it was sent and as it was answered; refused unless it is answered `status`. */
  const ask = async (time: number, op: string, body: Record<string, unknown> | undefined, status: number, about: { name: string; [more: string]: unknown }) => {
    const method = body === undefined ? "GET" : "POST", sent = body === undefined ? null : JSON.parse(JSON.stringify(body));
    const answer = await at(time, () => service.serve(method, op, new URLSearchParams(), () => Promise.resolve(sent), true));
    if (answer.status !== status) throw new Error(`vectors: ${method} ${op} was answered ${answer.status} (${JSON.stringify(answer.body.error)})`);
    requests.push({
      "§": row(method, op),
      ...about,
      at: time,
      request: `${method} ${url(op)}`,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      answer: { status: answer.status, body: JSON.stringify(answer.body) },
    });
    return answer.body as { head: NameHead; digest?: string };
  };
  const pins = { devicePub: publicOf(s.browser.party) };
  /** The record as the code checks it: where it points and which key holds, or nothing (`pinned`: the device's key and the first recovery key). */
  const checked = async (name: string, head: BoundHead, firstRecovery?: string) => {
    const seen = await verifyNameHistory(ORIGIN, NAME, head, (d) => kv.getEvent(NAME, d), firstRecovery ? { ...pins, firstRecovery } : undefined);
    if (!seen) throw new Error(`vectors: the code does not take the record ${name}`);
    requests.push({ "§": ON.chain, name, pinned: !!firstRecovery, "where it points (fp of the computer's key)": b64(seen.rootFp), relay: seen.relay, holds: seen.holds });
  };
  /** An entry's JSON as the service keeps it, held to be the body that was sent (the service writes what it checked). */
  const kept = async (digest: string, body: Record<string, unknown>) => {
    const ev = await kv.getEvent(NAME, digest);
    if (!ev || canonicalEventJson(ev) !== JSON.stringify(body) || b64(await hash2(utf8.encode(JSON.stringify(body)))) !== digest) {
      throw new Error("vectors: an entry that is not the body that was sent, or not named by its digest");
    }
  };

  const one = await recoveryOf("recovery key 1", "made by the browser that claims, fixed by the first binding");
  const two = await recoveryOf("recovery key 2", "made at the computer (io name recovery), asked for by the computer's key alone");
  const three = await recoveryOf("recovery key 3", "made by the person, put in place by recovery key 2");

  // a first claim, given up; the same claim again is the same claim, and once given up it is not taken again
  const firstClaim = await claimOf(s.gaveUp);
  const claimTuple = (c: { deviceFp: string; knock: string }, until: number) =>
    encodeTuple("name-claim", utf8.encode(ORIGIN), utf8.encode(NAME), unb64(c.deviceFp, SIZE.hash), unb64(c.knock, SIZE.hash), u64be(until));
  const claimBody = (c: typeof firstClaim) => ({ claimDigest: c.claimDigest, deviceFp: c.deviceFp, knock: c.knock, until: c.until });
  await ask(T0, "claim", claimBody(firstClaim), 200, {
    name: "a claim (the first note's): knock is hash2 of the note's knock (§10 says how a note's knock is made)",
    "the note's knock (32 bytes)": b64(await knockOf(s.gaveUp)),
    "tuple(\"name-claim\", origin, name, deviceFp, knock, u64be(until))": b64(claimTuple(firstClaim, firstClaim.until)),
  });
  await ask(T0 + 30_000, "claim", claimBody(firstClaim), 200, { name: "the same claim again: the same claim" });
  const unclaimed = unclaimSignBytes(ORIGIN, NAME, firstClaim.claimDigest, firstClaim.until);
  const giveUp = await signed(s.browser, "unclaim", unclaimed, "unclaim");
  await ask(T0 + MINUTE, "unclaim", { claimDigest: firstClaim.claimDigest, until: firstClaim.until, device: publicOf(s.browser.party), sig: b64(giveUp.sig) }, 200, {
    name: "the claim given up, by the device that claimed: the name is free at once, and the claim is remembered until its until",
    "tuple(\"name-unclaim\", origin, name, claimDigest, u64be(until))": b64(unclaimed),
    "the body's sig, made from": giveUp.listed,
  });
  await ask(T0 + MINUTE + 30_000, "claim", claimBody(firstClaim), 409, { name: "the claim given up, sent again: not taken until its until is over" });

  // the claim of the note the computer is given, and the computer's answer to it
  await ask(T0 + 2 * MINUTE, "claim", claimBody(s.claim), 200, {
    name: "a claim (the note the computer is given)",
    "the note's knock (32 bytes)": b64(s.knock),
    "tuple(\"name-claim\", origin, name, deviceFp, knock, u64be(until))": b64(claimTuple(s.claim, s.claim.until)),
  });
  const wrong = drawn("a knock nobody made from the note", SIZE.secret);
  await ask(T0 + 9 * MINUTE, "offer", { claimDigest: s.claim.claimDigest, knock: b64(wrong), sealed: b64(drawn("bytes nobody sealed", 64)) }, 403, {
    name: "an answer with a knock that is not the claim's: refused",
  });
  const offered = await ask(T0 + 10 * MINUTE, "offer", { claimDigest: s.claim.claimDigest, knock: b64(s.knock), sealed: b64(s.answer.sealed) }, 200, {
    name: "the computer's answer: the knock itself, and the sealed answer (§10 says how it is sealed); its digest is b64(hash2(its bytes))",
  });
  if (offered.digest !== b64(await hash2(s.answer.sealed))) throw new Error("vectors: an answer's digest that is not its hash");
  await ask(T0 + 11 * MINUTE, `offer/${offered.digest}`, undefined, 200, { name: "the answer, read by the device" });

  // the first binding, by the device, once it has reached the workspace
  const bindFields = { origin: ORIGIN, name: NAME, n: 1, claimDigest: s.claim.claimDigest, deviceFp: s.claim.deviceFp, box: s.first.box, relay: ORIGIN, recovery: one.pub };
  const bindTuple = bindSignBytes(bindFields), bindSig = await signed(s.browser, "bind", bindTuple, "bind");
  const bind = {
    v: 5,
    kind: "bind",
    origin: ORIGIN,
    name: NAME,
    n: 1,
    claimDigest: s.claim.claimDigest,
    deviceFp: s.claim.deviceFp,
    device: publicOf(s.browser.party),
    box: s.first.box,
    relay: ORIGIN,
    recovery: one.pub,
    sig: b64(bindSig.sig),
  };
  const bound = await ask(T0 + 12 * MINUTE, "bind", bind, 200, {
    name: "the first binding, by the device that claimed (n is the name's count plus one: 1); the entry kept is the body as sent",
    "tuple(\"name-bind\", origin, name, u64be(n), claimDigest, deviceFp, box, relay, recovery)": b64(bindTuple),
    "the body's sig, made from": bindSig.listed,
  });
  await kept(bound.digest!, bind);
  await checked("the record after the first binding, checked by the device that claimed (its key and its recovery key pinned)", bound.head as BoundHead, one.pub);
  await ask(T0 + 13 * MINUTE, `offer/${offered.digest}`, undefined, 404, { name: "the answer, once the name is bound: no longer served" });

  // the computer says where its box is reached now
  const firstDigest = bound.digest!;
  const rebindFields = { origin: ORIGIN, name: NAME, n: 2, after: firstDigest, box: s.first.box, relay: ELSEWHERE };
  const rebindTuple = rebindSignBytes(rebindFields), rebindSig = await signed(s.computer, "name", rebindTuple, "rebind");
  const rebind = { v: 5, kind: "rebind", ...rebindFields, sig: b64(rebindSig.sig) };
  const rebound = await ask(T0 + DAY, "rebind", rebind, 200, {
    name: "the computer's word on where its box is reached: after is the change that gave this box the name (sinceDigest)",
    "tuple(\"name-rebind\", origin, name, u64be(n), after, box, relay)": b64(rebindTuple),
    "the body's sig, made from": rebindSig.listed,
  });
  await kept(rebound.digest!, rebind);
  await checked("the record after the rebind, checked by anyone (nothing pinned)", rebound.head as BoundHead);

  // the computer's key alone asks for another recovery key: it holds a week later
  const pendingFields = { origin: ORIGIN, name: NAME, n: 3, after: firstDigest, by: "computer" as const, key: two.pub };
  const pendingTuple = recoveryRotateSignBytes(pendingFields), pendingSig = await signed(s.computer, "name", pendingTuple, "recovery by the computer");
  const pending = { v: 5, kind: "recovery", ...pendingFields, sig: b64(pendingSig.sig) };
  const asks = T0 + 2 * DAY;
  await ask(asks, "recovery", pending, 200, {
    name: "another recovery key, asked for by the computer's key: kept as pending, after the last change of who answers (tipDigest)",
    "tuple(\"name-recovery\", origin, name, u64be(n), after, by, key)": b64(pendingTuple),
    "the body's sig, made from": pendingSig.listed,
  });
  await ask(asks + 7 * DAY - MINUTE, "", undefined, 200, { name: "the record a minute before the week is over: the first key still holds" });
  const week = await ask(asks + 7 * DAY, "", undefined, 200, {
    name: "the record when the week is over: the service has written the entry of what was kept (the body as sent) and listed it",
  });
  // (a record asked for at /names/ is the record itself)
  const grown = week as unknown as BoundHead, matured = grown.tipDigest;
  await kept(matured, pending);
  await checked("the record after the week, checked by the device that claimed", grown, one.pub);

  // recovery key 2, which holds now, puts recovery key 3 in its place, at once
  const rotateFields = { origin: ORIGIN, name: NAME, n: 4, after: matured, by: "code" as const, key: three.pub };
  const rotateTuple = recoveryRotateSignBytes(rotateFields), rotateSig = await slhSigned(two, rotateTuple, "recovery by code");
  const rotate = { v: 5, kind: "recovery", ...rotateFields, sig: b64(rotateSig.sig) };
  const rotated = await ask(asks + 8 * DAY, "recovery", rotate, 200, {
    name: "another recovery key, put in place by the one that holds: at once",
    "tuple(\"name-recovery\", origin, name, u64be(n), after, by, key)": b64(rotateTuple),
    "the body's sig, made from": rotateSig.listed,
  });
  await kept(rotated.digest!, rotate);

  // recovery key 3 points the name at a new box
  const recoverFields = { origin: ORIGIN, name: NAME, n: 5, after: rotated.digest!, box: s.second.box, relay: ORIGIN };
  const recoverTuple = recoverSignBytes(recoverFields), recoverSig = await slhSigned(three, recoverTuple, "recover");
  const recover = { v: 5, kind: "recover", ...recoverFields, sig: b64(recoverSig.sig) };
  const recovered = await ask(asks + 8 * DAY + HOUR, "recover", recover, 200, {
    name: "the name pointed at a new box by the recovery key that holds: its computer's key answers for it from now on",
    "tuple(\"name-recover\", origin, name, u64be(n), after, box, relay)": b64(recoverTuple),
    "the body's sig, made from": recoverSig.listed,
  });
  await kept(recovered.digest!, recover);
  await checked("the record after the recover, checked by the device that claimed", recovered.head as BoundHead, one.pub);
  await ask(asks + 8 * DAY + 2 * HOUR, `event/${matured}`, undefined, 200, { name: "an entry read by its digest: the one the service wrote when the week was over" });

  // the new computer gives the name up: for 30 days recovery key 3 can still take it back
  const releaseFields = { origin: ORIGIN, name: NAME, n: 6, after: recovered.digest!, by: "computer" as const };
  const releaseTuple = releaseSignBytes(releaseFields), releaseSig = await signed(s.newComputer, "name", releaseTuple, "release by the computer");
  const release = { v: 5, kind: "release", ...releaseFields, sig: b64(releaseSig.sig) };
  const released = await ask(asks + 9 * DAY, "release", release, 200, {
    name: "the name given up by its computer's key: nobody's for 30 days, the bound record kept (kept) for the recovery key",
    "tuple(\"name-release\", origin, name, u64be(n), after, by)": b64(releaseTuple),
    "the body's sig, made from": releaseSig.listed,
  });
  await kept(released.digest!, release);
  const hold = released.head as Extract<NameHead, { state: "released" }>;
  await checked("the record kept beside the release, checked by the device that claimed", hold.kept!, one.pub);
  await ask(asks + 9 * DAY + 30 * DAY, "", undefined, 200, { name: "the record once the 30 days are over: free (only the count stays, for whoever claims next)" });

  return JSON.stringify({
    note: NAMES_NOTE,
    records: RECORDS,
    origin: ORIGIN,
    name: NAME,
    parties: [shown(s.browser, true), shown(s.computer, true), shown(s.daemon, false), shown(s.newComputer, true), shown(s.newDaemon, false)],
    boxes: [s.first.listed, s.second.listed],
    recovery: [one.listed, two.listed, three.listed],
    spellings: await spellings(one.code, one.seed),
    requests,
  }, null, 2) + "\n";
}

/** Spellings of a code that the code takes (and reads as the seed) and that it refuses, as SPEC §9 says. */
async function spellings(code: string, seed: Uint8Array): Promise<Entry[]> {
  const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ", plain = code.replaceAll("-", "");
  // the last data character carries the seed's last bit and the four that must be zero: with one of those set and the
  // check over the seed as before, the code is refused for that alone
  const last = ALPHABET.indexOf(plain[51]), padded = plain.slice(0, 51) + ALPHABET[last | 1] + plain.slice(52);
  const changed = plain.slice(0, 10) + ALPHABET[(ALPHABET.indexOf(plain[10]) + 1) % 32] + plain.slice(11);
  const cases: [string, string, boolean][] = [
    ["as written", code, true],
    ["in lower case", code.toLowerCase(), true],
    ["groups apart by spaces", code.replaceAll("-", " "), true],
    ["run together", plain, true],
    ["I and L for 1, O for 0", code.replaceAll("1", "I").replace("I", "L").replaceAll("0", "O"), true],
    ["one character changed", changed.match(/.{4}/g)!.join("-"), false],
    ["a bit set after the 256 (the check over the seed as before)", padded.match(/.{4}/g)!.join("-"), false],
    ["U, which is not in the alphabet", "U" + code.slice(1), false],
    ["with ı (U+0131) for a 1, which upper case makes I", code.replace("1", "ı"), false],
    ["with ſ (U+017F) for an S, which upper case makes S", code.replace("S", "ſ"), false],
    ["a group short", code.slice(5), false],
  ];
  if (!code.includes("1") || !code.includes("S") || last & 1) throw new Error("vectors: another code is needed for these spellings");
  const out: Entry[] = [];
  for (const [name, text, takes] of cases) {
    const read = await decodeRecoveryCode(text).then((s) => same(s, seed), () => false);
    if (read !== takes) throw new Error(`vectors: the code ${takes ? "refuses" : "takes"} a recovery code ${name}`);
    out.push({ "§": ON.key, name: `recovery key 1's code ${name}`, text, takes });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// SPEC §10: the setup note, its claim and the computer's sealed answer, the six numbers, the enrollment the setup
// makes and what the door and the box keep of it, and a pairing link with the enrollment note of a device that opens it.

const SETUP_HEAD = "io-claude://setup?data=";
const LET_HEAD = "io-let5.";

/** What `f` gives, or undefined where it throws (a refusal). */
async function tried<T>(f: () => T | Promise<T>): Promise<T | undefined> {
  try {
    return await f();
  } catch {
    return undefined;
  }
}

async function setupJson(): Promise<string> {
  const s = await story(), phone = await makeParty("phone", ON.built);
  const device = publicOf(s.browser.party), key = publicBytes(device), deviceFp = s.browser.party.fp, rootFp = s.computer.party.fp;
  const boxId = b64(s.computer.party.id), claimedAt = T0 + 2 * MINUTE, answeredAt = T0 + 10 * MINUTE, inAt = T0 + 12 * MINUTE;

  // the setup note, and spellings of it
  const link = handoffLink(s.note), data = link.slice(SETUP_HEAD.length), json = unutf8.decode(unb64(data));
  if (JSON.stringify(parseHandoffLink(link, claimedAt)) !== JSON.stringify(s.note)) throw new Error("vectors: the code does not read the note it wrote");
  const setupNote: Entry[] = [{ "§": ON.note, name: "the setup note the computer is given: its JSON, the JSON's b64 (data), and the note", json, data, note: link, characters: link.length }];
  const fields = JSON.parse(json) as Record<string, unknown>, put = (o: Record<string, unknown>) => SETUP_HEAD + b64(utf8.encode(JSON.stringify(o)));
  const formCases: [string, string, boolean][] = [
    ["as made", link, true],
    ["with a line end after it", `${link}\n`, true],
    ["with spaces and a tab around it", `  ${link}\t`, true],
    ["its fields in another order", put({ relay: fields.relay, name: fields.name, device: fields.device, deviceName: fields.deviceName, until: fields.until }), false],
    ["its JSON spelled with a space", SETUP_HEAD + b64(utf8.encode(json.replace("\":", "\": "))), false],
    ["with = after its b64", `${link}=`, false],
    ["a field more", put({ ...fields, more: 1 }), false],
    ["a name that is reserved (admin)", put({ ...fields, name: "admin" }), false],
    ["a relay over http to another computer", put({ ...fields, relay: "http://relay.example.org" }), false],
    ["a deviceName of 81 characters", put({ ...fields, deviceName: "M".repeat(81) }), false],
    ["until 0", put({ ...fields, until: 0 }), false],
    ["nothing after data=", SETUP_HEAD, false],
  ];
  const form: Entry[] = formCases.map(([name, text, takes]) => {
    if ((handoffForm(text) === undefined) !== takes) throw new Error(`vectors: the code ${takes ? "refuses" : "takes"} a note ${name}`);
    return { "§": ON.form, name: `the note ${name}`, text, takes };
  });
  for (const [name, now, takes] of [["a moment before its until", s.note.until - 1, true], ["at its until", s.note.until, false]] as const) {
    if (!!await tried(() => parseHandoffLink(link, now)) !== takes) throw new Error(`vectors: the code reads a note ${name} wrongly`);
    form.push({ "§": ON.form, name: `the note read ${name} (its form holds either way)`, at: now, takes });
  }

  // the knock and the claim
  const seedTuple = encodeTuple("setup-note", key.sign, key.agree), seed = await hash2(seedTuple);
  const knockTuple = encodeTuple("setup-knock", utf8.encode(ORIGIN), utf8.encode(NAME), u64be(s.note.until));
  const knock = await kdf2(seed, knockTuple, "io/6 setup knock", SIZE.secret), hashed = await hash2(knock);
  const claimTuple = encodeTuple("name-claim", utf8.encode(ORIGIN), utf8.encode(NAME), deviceFp, hashed, u64be(s.note.until));
  if (!same(knock, s.knock) || b64(await hash2(claimTuple)) !== s.claim.claimDigest || s.claim.knock !== b64(hashed) || s.claim.deviceFp !== b64(deviceFp)) {
    throw new Error("vectors: a knock or a claim that is not the code's");
  }
  const claim: Entry[] = [
    { "§": ON.claim, name: "fp, the device's fingerprint (§2)", b64: b64(deviceFp) },
    { "§": ON.claim, name: "tuple(\"setup-note\", device.sign, device.agree)", b64: b64(seedTuple) },
    { "§": ON.claim, name: "hash2 of that tuple: the knock's key", b64: b64(seed) },
    { "§": ON.claim, name: "tuple(\"setup-knock\", relay, name, u64be(until))", b64: b64(knockTuple) },
    { "§": ON.claim, name: "knock = kdf2(the knock's key, that tuple, \"io/6 setup knock\", 32)", b64: b64(knock) },
    { "§": ON.claim, name: "hash2(knock)", b64: b64(hashed) },
    { "§": ON.claim, name: "tuple(\"name-claim\", relay, name, fp, hash2(knock), u64be(until))", b64: b64(claimTuple) },
    { "§": ON.claim, name: "the claim the device sends (POST …/claim, §9): claimDigest is b64(hash2(that tuple))", at: claimedAt, body: JSON.stringify(s.claim) },
  ];

  // the computer's answer: every value the seal makes, and what does not open it
  const a = s.answer, sealed = a.sealed, head = sealed.slice(0, SIZE.point + SIZE.rsa + SIZE.mlkemCiphertext);
  const said = JSON.stringify({ box: s.first.box, relay: ORIGIN }), about = { origin: ORIGIN, name: NAME, claimDigest: s.claim.claimDigest };
  const sealTuple = encodeTuple("setup-seal", utf8.encode(ORIGIN), utf8.encode(NAME), unb64(s.claim.claimDigest, SIZE.hash), deviceFp, s.browser.party.agree.public.bytes, head);
  const told = (name: string) => a.told.get(name) ?? new Uint8Array();
  if (!same(await hash2(sealTuple), told("bound"))) throw new Error("vectors: a seal bound to something else");
  const changed = sealed.slice();
  changed[changed.length - 1] ^= 1;
  const answer: Entry[] = [
    {
      "§": ON.claim,
      name: "what the computer's answer says: its box (the BoxPublic above), where it is reached, the enrollment's id, and the first key",
      relay: ORIGIN,
      requestId: b64(a.requestId),
      token: b64(a.token),
    },
    ...a.drawn,
    { "§": ON.claim, name: "head = e || ctR || ctK (97 + 512 + 1,568 bytes)", b64: b64(head) },
    { "§": ON.claim, name: "DH(e, the device's P-384 key): the shared point's x", b64: b64(told("z")) },
    { "§": ON.claim, name: "tuple(\"setup-seal\", relay, name, claimDigest, fp, device.agree, head)", b64: b64(sealTuple) },
    { "§": ON.claim, name: "bound = hash2 of that tuple", b64: b64(told("bound")) },
    { "§": ON.claim, name: "k = kdf2(bound, DH || sR || sK, \"io/6 setup seal\", 64)", b64: b64(told("k")) },
    { "§": ON.claim, name: "what is sealed: token || requestId || the JSON {box, relay} (its UTF-8 bytes)", bytes: concat(a.token, a.requestId, utf8.encode(said)).length, json: said },
    { "§": ON.claim, name: "answer = head || aead2(k, 0, bound, what is sealed)", b64: b64(sealed), bytes: sealed.length, "its digest (§9): b64(hash2(answer))": b64(await hash2(sealed)) },
    { "§": ON.claim, name: "the answer opened with the device's private key (openOffer): what it says, as above", opens: true },
  ];
  const refused: [string, Promise<unknown>][] = [
    ["for another claim (the first note's, given up)", openOffer(s.browser.party, { ...about, claimDigest: (await claimOf(s.gaveUp)).claimDigest }, sealed)],
    ["with its last byte changed", openOffer(s.browser.party, about, changed)],
    ["with another device's key (the phone's)", openOffer(phone.party, about, sealed)],
  ];
  for (const [name, opening] of refused) {
    if (await opening !== undefined) throw new Error(`vectors: the code opens an answer ${name}`);
    answer.push({ "§": ON.claim, name: `the answer opened ${name}: nothing`, opens: false });
  }

  // the six numbers
  const numbersTuple = encodeTuple("setup-numbers", deviceFp, rootFp), numbersHash = await hash2(numbersTuple);
  const five = numbersHash.slice(0, 5).reduce((n, b) => n * 256 + b, 0), six = String(five % 1_000_000).padStart(6, "0");
  const numbers = await setupNumbers(deviceFp, rootFp);
  if (numbers !== `${six.slice(0, 3)} ${six.slice(3)}`) throw new Error("vectors: six numbers that are not the code's");
  const numbered: Entry[] = [
    { "§": ON.numbers, name: "rootFp, the fingerprint of the computer's own key", b64: b64(rootFp) },
    { "§": ON.numbers, name: "tuple(\"setup-numbers\", fp, rootFp)", b64: b64(numbersTuple) },
    { "§": ON.numbers, name: "hash2 of that tuple", b64: b64(numbersHash) },
    { "§": ON.numbers, name: "its first five bytes as a number; mod 1,000,000, as six digits in two groups of three", "the number": five, numbers },
  ];
  const typed: [string, string, string][] = [
    ["as given", numbers, numbers],
    ["run together", six, numbers],
    ["with a dash", `${six.slice(0, 3)}-${six.slice(3)}`, numbers],
    ["with spaces around them", ` ${numbers} `, numbers],
    ["five digits", six.slice(1), ""],
    ["with a letter for a digit", `${six.slice(0, 5)}x`, ""],
  ];
  for (const [name, text, want] of typed) {
    if (typedNumbers(text) !== want) throw new Error(`vectors: numbers typed ${name} read wrongly`);
    numbered.push({ "§": ON.numbers, name: `the numbers typed ${name} (\"\": not six digits)`, typed: text, read: want });
  }

  // the enrollment the computer makes for the note's device, the keys made from it, and what the door and the box keep
  const expires = Math.max(answeredAt + 15 * MINUTE, s.note.until);
  const made: LetNote = { target: hex(s.computer.party.id), requestId: a.requestId, expires, label: deviceLabel(s.note.deviceName || "Browser"), public: key, token: a.token };
  const text = encodeLetNote(made), back = decodeLetNote(text, answeredAt);
  if (JSON.stringify({ ...back, requestId: b64(back.requestId), public: publicOf(s.browser.party), token: b64(back.token) }) !== JSON.stringify({ ...made, requestId: b64(made.requestId), public: device, token: b64(made.token) })) {
    throw new Error("vectors: the code does not read the enrollment note it wrote");
  }
  const ctx = encodeTuple("pair-context", rootFp, deviceFp, a.requestId), keys = await derivePairKeys(a.token, rootFp, deviceFp, a.requestId);
  if (!same(await kdf2(a.token, ctx, "io/5 pair channel", 64), keys.channel) || !same(await kdf2(a.token, ctx, "io/5 pair door", 64), keys.door)) {
    throw new Error("vectors: pairing keys that are not the code's");
  }
  const pairKey = await kdf2(keys.channel, encodeTuple("pair-ingress", rootFp, s.browser.party.id), "io/5 pairing channel", SIZE.hash);
  const enrollment: Entry[] = [
    {
      "§": ON.setup,
      name: "the enrollment note the computer makes for the setup note's device: its own id in hex, the answer's requestId and token, the note's key and device name, until 15 minutes on or the claim's until, whichever is later",
      at: answeredAt,
      json: unutf8.decode(unb64(text.slice(LET_HEAD.length))),
      note: text,
      characters: text.length,
    },
    { "§": ON.enrollment, name: "ctx = tuple(\"pair-context\", rootFp, fp, requestId)", b64: b64(ctx) },
    { "§": ON.enrollment, name: "C = kdf2(token, ctx, \"io/5 pair channel\", 64): the pairing's first key", b64: b64(keys.channel) },
    { "§": ON.enrollment, name: "D = kdf2(token, ctx, \"io/5 pair door\", 64): the door's key for this device", b64: b64(keys.door) },
    {
      "§": ON.enrollment,
      name: "the key of a call under role pair, which no device makes (SPEC §15): kdf2(C, tuple(\"pair-ingress\", rootFp, slot), \"io/5 pairing channel\", 64), slot being the device's id",
      slot: b64(s.browser.party.id),
      b64: b64(pairKey),
    },
  ];
  const dir = await Deno.makeTempDir({ prefix: "io-vectors-" });
  try {
    const root: Identity = { id: boxId, fp: b64(rootFp), pub: publicOf(s.computer.party), party: s.computer.party };
    const door = await Authority.open(`${dir}/intents.json`, root, drawn("the door's boot id", SIZE.id), [NAME]);
    const letIn = await signed(s.computer, "bootstrap let", utf8.encode(text), "bootstrap let");
    const admission = await at(answeredAt, () => door.bootstrap(new Roster(boxId, ""), text, b64(letIn.sig)));
    const enrollments = (JSON.parse(await Deno.readTextFile(`${dir}/intents.json`)) as { enrollments: { channel: string; door: string }[] }).enrollments;
    if (enrollments.length !== 1 || enrollments[0].channel !== b64(keys.channel) || enrollments[0].door !== b64(keys.door)) throw new Error("vectors: the door keeps other keys");
    enrollment.push(
      { "§": ON.letIn, name: "the computer's key signs the note's text for the door (domain bootstrap let): taken while the box has no device", sig: b64(letIn.sig), "the signature, made from": letIn.listed },
      { "§": ON.kept, name: "the door's record of the enrollment (intents.json: enrollments)", at: answeredAt, enrollments: JSON.stringify(enrollments) },
      { "§": ON.kept, name: "what the door gives the box", admission: JSON.stringify(admission) },
    );
    const pairing = new Pairing(dir), id = admission.requestId;
    await pairing.load();
    const next1 = drawn("the key the device's first exchange made (§3's next)", SIZE.hash), next2 = drawn("the key a resumed exchange made a day later (§3's next)", SIZE.hash);
    const steps: [string, number, () => Promise<void>][] = [
      ["the enrollment, kept as the door gave it", answeredAt, () => pairing.stage(admission)],
      ["the device's first call stands: the row is the box's for good", inAt, () => pairing.commit(id, () => true)],
      ["that call's exchange, a full one, made the key next1: kept beside C until the device shows it holds it", inAt, () => pairing.candidate(id, b64(keys.channel), b64(next1), true)],
      ["the device's hello under next1: next1 is the pairing's key, and C is dropped", inAt + 1000, () => pairing.promote(id, b64(next1))],
      ["a day later a resumed exchange made next2 (not a full one)", T0 + DAY, () => pairing.candidate(id, b64(next1), b64(next2), false)],
      ["the device's hello under next2: full stays the time of the last full exchange", T0 + DAY + 1000, () => pairing.promote(id, b64(next2))],
    ];
    for (const [name, time, step] of steps) {
      await at(time, step);
      enrollment.push({ "§": ON.kept, name: `admissions.json: ${name}`, at: time, file: await Deno.readTextFile(`${dir}/admissions.json`) });
    }
    const again = new Pairing(dir);
    await again.load();
    const row = await at(T0 + DAY + 2000, () => Promise.resolve(again.slot(id)));
    if (row?.channel !== b64(next2) || row.chain?.n !== 2 || row.chain.full !== inAt || !row.committed) throw new Error("vectors: the box does not read its record back");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }

  // a pairing link the browser makes once it is in, as an address, and what it does to a browser in each state
  const code = b64(drawn("the invitation's code", 32)), invitation: PairLink = { relay: ORIGIN, box: boxId, code };
  const pair = pairLink(invitation), address = `https://mara.io.example/app/#pair=${encodeURIComponent(pair)}`;
  if (JSON.stringify(parsePairLink(pair)) !== JSON.stringify(invitation) || pairingIn(address) !== pair) throw new Error("vectors: the code does not read the link it wrote");
  const invited: Entry[] = [
    { "§": ON.link, name: "a pairing link for the box, made by the browser once it is in (code: 32 bytes, drawn)", relay: ORIGIN, box: boxId, code, link: pair },
    { "§": ON.link, name: "the link as a page gives it in its own address (the lab's page, at https://mara.io.example/app/ here): the link after #pair= (encodeURIComponent)", address },
  ];
  const query = `box=${boxId}&code=${code}`;
  const linkCases: [string, string, boolean][] = [
    ["as made", pair, true],
    ["with a line end after it", `${pair}\n`, true],
    ["its fields in another order", `io-claude://pair?${query}&relay=${encodeURIComponent(ORIGIN)}`, true],
    ["its relay not encoded", `io-claude://pair?relay=${ORIGIN}&${query}`, true],
    ["its relay ending in / (read without it)", pairLink({ ...invitation, relay: `${ORIGIN}/` }), true],
    ["a field more", `${pair}&more=1`, false],
    ["its code twice", `${pair}&code=${code}`, false],
    ["no code", `io-claude://pair?relay=${encodeURIComponent(ORIGIN)}&box=${boxId}`, false],
    ["a code of 16 bytes", pairLink({ ...invitation, code: b64(drawn("the invitation's code", 16)) }), false],
    ["a relay over http to another computer", pairLink({ ...invitation, relay: "http://relay.example.org" }), false],
    ["with a fragment", `${pair}#more`, false],
  ];
  for (const [name, text, takes] of linkCases) {
    const read = await tried(() => parsePairLink(text));
    if (!!read !== takes || (read && JSON.stringify(read) !== JSON.stringify(invitation))) throw new Error(`vectors: the code reads a link ${name} wrongly`);
    invited.push({ "§": ON.link, name: `the link ${name}`, text, takes });
  }
  const otherCode = b64(drawn("another invitation's code", 32));
  const states: [string, Belongs | undefined, string][] = [
    ["is on no box", undefined, "join"],
    ["is on that box, reached at that relay", { box: { boxId, relay: ORIGIN } }, "in"],
    ["is on that box, reached at another relay", { box: { boxId, relay: ELSEWHERE } }, "reach"],
    ["is on that box, and stopped because its history parted", { box: { boxId, relay: ORIGIN }, parted: "the device list" }, "again"],
    ["is on another box", { box: { boxId: b64(s.newComputer.party.id), relay: ORIGIN } }, "move"],
    ["has a setup under way", { setup: { name: NAME } }, "move"],
    ["is joining that box by this very link", { joining: { link: invitation } }, "in"],
    ["is joining that box by another of its links", { joining: { link: { ...invitation, code: otherCode } } }, "join"],
  ];
  for (const [name, on, does] of states) {
    if (whatLinkDoes(on, invitation) !== does) throw new Error(`vectors: a link does something else to a browser that ${name}`);
    invited.push({ "§": ON.link, name: `what the link does to a browser that ${name} (whatLinkDoes)`, browser: on ? JSON.stringify(on) : null, does });
  }

  // the enrollment note of a phone that opened the link, and spellings of it
  const joinAt = T0 + DAY + MINUTE;
  const phoneNote: LetNote = {
    target: hex(s.computer.party.id),
    requestId: drawn("phone: requestId", SIZE.id),
    expires: joinAt + 10 * MINUTE,
    label: deviceLabel("Mara's phone"),
    public: publicBytes(publicOf(phone.party)),
    token: drawn("phone: token", SIZE.secret),
  };
  const phoneText = encodeLetNote(phoneNote), phoneJson = unutf8.decode(unb64(phoneText.slice(LET_HEAD.length)));
  const phoneKeys = await derivePairKeys(phoneNote.token, rootFp, phone.party.fp, phoneNote.requestId);
  const joining: Entry[] = [
    {
      "§": ON.enrollment,
      name: "the enrollment note of a phone that opened the link: its own key, requestId and token (drawn), for 10 minutes",
      at: joinAt,
      json: phoneJson,
      note: phoneText,
      characters: phoneText.length,
    },
    { "§": ON.enrollment, name: "the phone's C and D, made as above with its fp and its requestId", C: b64(phoneKeys.channel), D: b64(phoneKeys.door) },
  ];
  const o = JSON.parse(phoneJson) as Record<string, unknown>, letPut = (v: Record<string, unknown>) => LET_HEAD + b64(utf8.encode(JSON.stringify(v)));
  const noteCases: [string, string, number, boolean][] = [
    ["as made", phoneText, joinAt, true],
    ["with a line end after it", `${phoneText}\n`, joinAt, true],
    ["its fields in another order", letPut({ requestId: o.requestId, target: o.target, expires: o.expires, label: o.label, public: o.public, token: o.token }), joinAt, false],
    ["its target in capitals", letPut({ ...o, target: String(o.target).toUpperCase() }), joinAt, false],
    ["an empty label", letPut({ ...o, label: "" }), joinAt, false],
    ["a label of 81 UTF-16 code units", letPut({ ...o, label: "\u00e9".repeat(81) }), joinAt, false],
    ["a requestId of 15 bytes", letPut({ ...o, requestId: b64(drawn("phone: requestId", 15)) }), joinAt, false],
    ["read at its expires", phoneText, phoneNote.expires, false],
  ];
  for (const [name, note, now, takes] of noteCases) {
    const read = await tried(() => decodeLetNote(note, now));
    if (!!read !== takes || (read && encodeLetNote(read) !== phoneText)) throw new Error(`vectors: the code reads an enrollment note ${name} wrongly`);
    joining.push({ "§": ON.enrollment, name: `the phone's note ${name}`, text: note, at: now, takes });
  }
  // how a maker makes a label of the name it has for a device (deviceLabel), each taken in a note as it is made
  const labelCases: [string, string][] = [
    ["as it is", "Mara's phone"],
    ["with a tab inside and a line end after it", "Mara's\tphone\n"],
    ["with a zero-width space inside it (unseen)", "Mara\u200b's phone"],
    ["with spaces around it", "  Mara's phone  "],
    ["of more than one byte a character", "Téléphone de Mara"],
    ["of 81 characters", "x".repeat(81)],
    ["of 81 characters of two bytes each", "\u00e9".repeat(81)],
    ["of 41 characters of two UTF-16 code units each", "\u{1f4f1}".repeat(41)],
    ["with nothing that can be seen", "\u200b\u00a0"],
  ];
  for (const [name, from] of labelCases) {
    const label = deviceLabel(from), read = await tried(() => decodeLetNote(encodeLetNote({ ...phoneNote, label }), joinAt));
    if (read?.label !== label) throw new Error(`vectors: a label made from a name ${name} is not taken`);
    joining.push({ "§": ON.enrollment, name: `the label made from a name ${name} (deviceLabel)`, from, label, units: label.length, bytes: utf8.encode(label).length });
  }

  return JSON.stringify({
    note: SETUP_NOTE,
    origin: ORIGIN,
    name: NAME,
    parties: [shown(s.browser, true), shown(s.computer, true), shown(s.daemon, false), shown(phone, true)],
    box: s.first.listed,
    setupNote,
    form,
    claim,
    answer,
    numbers: numbered,
    enrollment,
    invitation: invited,
    joining,
  }, null, 2) + "\n";
}

const NAMES_NOTE = [
  "Io's names service (SPEC §9) as exact bytes, made by tools/vectors_setup.ts from fixed inputs: one name (mara) at one service (origin",
  "https://io.example/relay), through every kind of request in order, each sent to the service's own HTTP adapter at the time given",
  "(milliseconds) and answered as it answered: a claim, the same claim again, the claim given up and sent again; a second claim, an",
  "answer with a knock that is not the claim's, the computer's answer and its reading; the first binding; a rebind; another recovery",
  "key asked for by the computer's key, and the record a minute before and when its week is over; another put in place by the recovery",
  "key that holds; a recover to a new box; a release by the computer's key, and the record once its 30 days are over. Bytes are b64",
  "(base64url without padding); a request's body, an answer and a box are given as the exact JSON text sent. Each signed tuple is given",
  "with its signature and what the signature was made from: a three-part signature's RSA-PSS salt, ECDSA k and ML-DSA-87 rnd (SPEC §3),",
  "a recovery key's opt_rand; each is drawn from SHAKE256 of a name, which nobody needs, and an implementation that takes none of",
  "them verifies the signature given. Every entry the service writes is the body that was sent, named by b64(hash2(that JSON)). The",
  "parties' keys are test keys from the same source (RSA-4096 as PKCS#8, P-384 as d, ML-DSA-87 as its seed, ML-KEM-1024 as d || z; the",
  "two daemons sign nothing here and are given by their public keys); the three recovery keys are given from their seeds, with their",
  "codes, and spellings of a code that are taken and refused. Each record a device or anyone checks is given with what the check finds",
  "(verifyNameHistory). Not here: a release by the recovery key (the same tuple, by \"code\", signed as the recovery key signs above);",
  "the service's refusals beyond the few given, its counts (429), reserved names and the refusal of another site's page, which are",
  "about the request and not its bytes; the package and the trial.",
].join(" ");

const SETUP_NOTE = [
  "Io's setup and pairing (SPEC §10) as exact bytes, made by tools/vectors_setup.ts from fixed inputs, in one story with r6-names.json",
  "(the same parties, note, claim and answer): the browser's setup note for the name mara at the service https://io.example/relay, and",
  "spellings of it that are taken and refused (handoffForm; test/install_test.ts holds the installer's shell to the same cases); the",
  "knock and the claim made from it; the computer's answer sealed to the browser's key, with every value the seal makes, and what does",
  "not open it; the six numbers, and numbers as they may be typed; the enrollment note the computer makes for the note's device, the",
  "keys made from its first key (C, D, and the key of a call under role pair), the computer's signature by which the door lets that",
  "device in while the box has no device, and the door's and the box's records as the code writes them (intents.json's enrollments, and",
  "admissions.json at each step to the second exchange); a pairing link the browser makes once it is in, as an address (#pair=), its",
  "spellings taken and refused, and what it does to a browser in each state (whatLinkDoes); and the enrollment note of a phone that",
  "opened the link, with its spellings taken and refused, and labels made from names (deviceLabel). Times are milliseconds. Bytes are b64 (base64url without padding); JSON and",
  "files are given as their exact text. What the code would draw at random is drawn from SHAKE256 of a name, which nobody needs. The",
  "parties are as in r6-names.json, and the phone is given whole so that its key can be seen not to open the answer. Not here: the seal",
  "of an enrollment note to the door and the grants let and device.add, by which a device that is in lets another in (SPEC §6 and §7",
  "give their forms); the channel's exchanges themselves (r6-channel.json); the installer's own checks; what setup.answer keeps; the",
  "package.",
].join(" ");

export const FILES: Record<string, () => Promise<string>> = { "r6-names.json": namesJson, "r6-setup.json": setupJson };
