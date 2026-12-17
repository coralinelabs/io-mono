// The published vectors of SPEC §1 (encodings), §2 (keys), §4 (the journal), §5 (the logs) and §14 (what is on disk), made from fixed inputs alone (vectors_lib.ts): each file named here is
// written by `deno run tools/vectors.ts --write` and compared by test/vectors_test.ts.
// test/vectors/r6-records.json: every encoding of §1 with what a reader refuses; three parties' keys, their fingerprints and
// safety codes, and keys a reader refuses; the box's keys and its certificate; a signature under each domain of §2's table
// but door-revoke (r6-door.json has those), each checked by the code's own verifier; a signature refused for each rule;
// how keys are kept (the computer's key file, a browser's lattice seed and record, opened by the code); a recovery key's
// signature; a new box's two logs entry by entry (one author of each kind) with their origins and rows a reader refuses;
// the chat log as its journal file; and the box's public file and the door's pin as a new box writes them.
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { slh_dsa_shake_256s } from "@noble/post-quantum/slh-dsa.js";
import { b64, concat, hex, unb64, unutf8, utf8 } from "../src/core/bytes.ts";
import { grantTuple } from "../src/core/door_auth.ts";
import {
  AGREE_KEY,
  type BoxPublic,
  checkBox,
  checkPublic,
  fingerprint,
  HASH,
  ID,
  idOf,
  importSecret,
  type Public,
  safetyCode,
  SIG,
  SIGN_KEY,
  typedFingerprint,
  verify as verifyPublic,
} from "../src/core/keys.ts";
import {
  type Author,
  type Body,
  Chat,
  type Entry,
  origin,
  parseEntry,
  Roster,
  RulesError,
  type Running,
  spell,
  verifyCheckpoint,
  verifyDoor,
  verifyRunning,
} from "../src/core/log.ts";
import { RECORD_OVERHEAD, scan } from "../src/box/journal.ts";
import { bindSignBytes, publicOf, rebindSignBytes, recoverSignBytes, unclaimSignBytes } from "../src/core/names5.ts";
import { encodeLetNote } from "../src/core/note.ts";
import { checkLook } from "../src/core/seal.ts";
import { trialText } from "../src/core/setup.ts";
import {
  code,
  decapMlKem,
  encapMlKem,
  encodeTuple,
  hash2,
  hqc5,
  loadParty,
  type Party,
  readCode,
  sign,
  SIZE,
  slhKeygen,
  slhVerify,
  type StoredParty,
  u64be,
  verify,
} from "../src/core/suite.ts";
import { forgetText } from "../src/core/vault.ts";
import { stopText } from "../src/core/wire.ts";
import { acceptText, relayText } from "../src/relay/proof.ts";
import { originText } from "../src/relay/trial.ts";
import {
  be,
  drawn,
  ecKey,
  type Made,
  makeParty,
  N,
  pointOf,
  rsaImport,
  rsaKey,
  scalar,
  signAs,
} from "./vectors_lib.ts";

const ON = {
  encodings: "§1 Encodings",
  keys: "§2 Keys",
  signature: "§2 What a signature is",
  fingerprint: "§2 A fingerprint",
  code: "§2 A safety code",
  box: "§2 A box",
  kept: "§2 How keys are kept here",
  recovery: "§2 A name's recovery key",
  domains: "§2 Signatures",
  journal: "§4 The journal",
  entries: "§5.1 Entries",
  boxLog: "§5.2 The box log",
  chatLog: "§5.3 The chat log",
  disk: "§14 What is on disk",
};

/** What the vectors claim of the code: each is checked as the file is made, and a claim that fails stops it. */
function holds(claim: boolean, what: string): void {
  if (!claim) throw new Error(`vectors_records: the code does not do what the file says: ${what}`);
}

async function refused(f: () => unknown | Promise<unknown>): Promise<boolean> {
  try {
    await f();
    return false;
  } catch {
    return true;
  }
}

const T = 1_800_000_000_000; // a time of day, ms
const UP = 123_456_789; // how long the computer has been up, ms

// ---------------------------------------------------------------------------------------------------------------
// §1

async function encodings() {
  const spellings = [[], [0xfb], [0xfb, 0xff], [0xfb, 0xff, 0xbf], [...drawn("an id", SIZE.id)], [
    ...drawn("a hash", SIZE.hash),
  ]].map((n) => {
    const b = Uint8Array.from(n);
    return { hex: hex(b), b64: b64(b) };
  });
  for (const s of spellings) holds(hex(unb64(s.b64)) === s.hex, `b64 ${s.b64}`);
  holds(ID.test(spellings[4].b64) && HASH.test(spellings[5].b64), "an id and a hash match ID and HASH");
  const badB64 = [
    { text: "-_8=", why: "padding" },
    { text: "+/8", why: "a character outside the 64 (base64's own + and /)" },
    { text: "-_8 ", why: "a character outside the 64 (a space)" },
    { text: "-_8_A", why: "a length one more than a multiple of four" },
    { text: "-9", why: "stray bits in the last character (one byte is `-w`)" },
    { text: "-_9", why: "stray bits in the last character (two bytes are `-_8`)" },
  ];
  for (const x of badB64) holds(await refused(() => unb64(x.text)), `b64 ${x.text} refused`);
  const lengths = [
    { what: "an id", bytes: SIZE.id, pattern: ID.source },
    { what: "a hash or a fingerprint", bytes: SIZE.hash, pattern: HASH.source },
    { what: "a signature", bytes: SIZE.signature, pattern: SIG.source },
    { what: "a sign set", bytes: SIZE.signSet, pattern: SIGN_KEY.source },
    { what: "an agree set", bytes: SIZE.agreeSet, pattern: AGREE_KEY.source },
  ];
  for (const l of lengths) holds(new RegExp(l.pattern).test(b64(drawn(l.what, l.bytes))), `${l.what}: ${l.pattern}`);
  holds(!ID.test(spellings[5].b64) && !HASH.test(spellings[4].b64), "a hash is no id, an id no hash");

  const text = "Iō \u{1F642}﻿";
  holds(unutf8.decode(utf8.encode(text)) === text, "UTF-8 read back exactly, a byte-order mark kept");
  const badText = [
    { hex: "eda080", why: "half of a surrogate pair (U+D800 written as UTF-8)" },
    { hex: "c0af", why: "an overlong form" },
    { hex: "f4908080", why: "beyond U+10FFFF" },
    { hex: "e282", why: "cut short" },
  ];
  for (const x of badText) {
    holds(
      await refused(() => unutf8.decode(Uint8Array.from(x.hex.match(/../g)!.map((h) => parseInt(h, 16))))),
      `UTF-8 ${x.hex} refused`,
    );
  }

  const value = { type: "say", text: 'a "quote", a \\, a line\nend, \u0001, é,   and \u{1F642}', n: 9007199254740991 };
  const json = JSON.stringify(value);
  // (the integers at the edge, in a row read as §5.1 reads one: the rule is §1's)
  const row = (n: number) =>
    JSON.stringify([
      0,
      b64(drawn("a hash", SIZE.hash)),
      T,
      { kind: "agent", name: "lead" },
      JSON.stringify({ type: "x", n }),
      null,
      b64(drawn("an id", SIZE.id)),
    ]);
  const integers = [9007199254740991, -9007199254740991, 9007199254740992, 1.5].map((n) => ({
    n: String(n),
    row: row(n),
  }));
  holds(
    !await refused(() => parseEntry(integers[0].row)) && !await refused(() => parseEntry(integers[1].row)),
    "±(2^53−1) taken",
  );
  holds(
    await refused(() => parseEntry(integers[2].row)) && await refused(() => parseEntry(integers[3].row)),
    "2^53 and 1.5 refused",
  );
  const respelled = JSON.stringify([
    0,
    b64(drawn("a hash", SIZE.hash)),
    T,
    { kind: "agent", name: "lead" },
    '{"type": "x"}',
    null,
    b64(drawn("an id", SIZE.id)),
  ]);
  holds(await refused(() => parseEntry(respelled)), "a body with a space refused");
  return {
    "§": ON.encodings,
    b64: {
      name: "bytes in text: each as hex, and its one b64 spelling",
      spellings,
      lengths,
      refused: badB64,
    },
    text: {
      name: "text: UTF-8, read strictly; a byte-order mark is a character",
      text,
      utf8: hex(utf8.encode(text)),
      refused: badText,
    },
    json: {
      name: "JSON as JSON.stringify writes it (the value's members in this order)",
      utf8: hex(utf8.encode(json)),
      text: json,
      "a body that is not in its one spelling (a space after the colon), in a row: refused": respelled,
    },
    integers: {
      name:
        "every number an integer in ±(2^53−1): rows whose body holds n; the first two are read, the last two refused",
      rows: integers,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// §2

interface Kin {
  made: Made;
  pub: Public;
  listed: Record<string, unknown>;
}

async function kin(name: string, whole: boolean): Promise<Kin> {
  const made = await makeParty(name, ON.keys), pub = publicOf(made.party);
  const { private: secrets, ...open } = made.listed;
  const listed = whole ? made.listed : {
    ...open,
    private: "test/vectors/r6-channel.json, the party of this name (the same keys, from the same source)",
  };
  holds(checkPublic(pub) && await idOf(pub) === made.listed.id, `${name}: id`);
  void secrets;
  return {
    made,
    pub,
    listed: {
      ...listed,
      Public: JSON.stringify(pub),
      fingerprint: await fingerprint(pub),
      "safety code": await safetyCode(made.party.fp),
    },
  };
}

/** A set with one byte changed: what a reader must refuse. */
function changed(set: string, at: number, to: number): string {
  const b = unb64(set);
  b[at] = to;
  return b64(b);
}

function badKeys(c: Kin) {
  const s = unb64(c.pub.sign),
    a = unb64(c.pub.agree),
    cases = [
      { why: "the sign set's RSA modulus with its lowest bit clear", field: "sign", at: 511, byte: s[511] & 0xfe },
      { why: "the sign set's RSA modulus with its highest bit clear", field: "sign", at: 0, byte: s[0] & 0x7f },
      { why: "the sign set's P-384 point not 0x04 first", field: "sign", at: 512, byte: 0x02 },
      {
        why: "the sign set's P-384 point off the curve (y's last byte changed)",
        field: "sign",
        at: 608,
        byte: s[608] ^ 1,
      },
      {
        why:
          "the agree set's ML-KEM-1024 key with its first number 3,329 (bytes 609 and 610: 0x01, 0x0d with 610's high half kept)",
        field: "agree",
        at: 610,
        byte: (a[610] & 0xf0) | 0x0d,
      },
    ];
  const out = [];
  for (const x of cases) {
    const pub = { ...c.pub, [x.field]: changed(c.pub[x.field as "sign" | "agree"], x.at, x.byte) };
    if (x.at === 610) pub.agree = changed(pub.agree, 609, 0x01);
    holds(!checkPublic(pub), `refused: ${x.why}`);
    out.push({ why: x.why, field: x.field, at: x.at, byte: x.byte, ...(x.at === 610 ? { "and at 609": 0x01 } : {}) });
  }
  const swapped = JSON.parse(`{"agree":${JSON.stringify(c.pub.agree)},"sign":${JSON.stringify(c.pub.sign)}}`);
  const more = { ...c.pub, cert: b64(drawn("a stray field", SIZE.signature)) };
  holds(!checkPublic(swapped) && !checkPublic(more), "refused: fields out of order, a third field");
  return {
    "§": ON.keys,
    name:
      "the computer's Public with one change, each refused (byte offsets in the set's bytes; `byte` the value written there)",
    cases: out,
    "fields out of order": "refused",
    "a third field (the old `cert`)": "refused",
  };
}

/** One signature under a domain, made with the source's randomness, and the bytes it signs. */
async function signed(by: Kin, domain: string, msg: Uint8Array, name: string) {
  const s = await signAs(by.made, domain, msg, name);
  holds(await verifyPublic(by.pub, domain, msg, b64(s.sig)), `${domain}: verify takes it`);
  return {
    sig: s.sig,
    listed: {
      signer: by.made.name,
      message: b64(msg),
      "bytes signed": b64(s.signed),
      "RSA-PSS salt": b64(s.salt),
      "ECDSA k": b64(be(s.k, 48)),
      "ML-DSA-87 rnd": b64(s.rnd),
      signature: b64(s.sig),
    },
  };
}

function wrapAd(alg: "ML-DSA-87" | "ML-KEM-1024", pub: Uint8Array): Uint8Array {
  return encodeTuple("lattice-seed", utf8.encode(alg), pub);
}

async function gcm(key: CryptoKey, iv: Uint8Array, ad: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: ad as BufferSource },
      key,
      plain as BufferSource,
    ),
  );
  return concat(iv, ct);
}

async function records(): Promise<string> {
  const computer = await kin("computer", true), device = await kin("device", false), daemon = await kin("box", false);
  const boxId = await idOf(computer.pub), rootFp = computer.made.party.fp, deviceFp = device.made.party.fp;

  // A box: the computer's key vouching for the daemon's.
  const boxCert = encodeTuple("box-cert", rootFp, daemon.made.party.fp);
  const cert = await signed(computer, "channel", boxCert, "box certificate");
  const box: BoxPublic = { root: computer.pub, key: daemon.pub, cert: b64(cert.sig) };
  holds(await checkBox(box), "checkBox takes the box");
  holds(
    !await checkBox({ root: daemon.pub, key: computer.pub, cert: box.cert }),
    "checkBox refuses the two keys the other way round",
  );

  // What a person types.
  const fp = computer.listed.fingerprint as string, safety = computer.listed["safety code"] as string;
  const typedF = fp.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l");
  const typedC = safety.replaceAll(" ", "-").slice(0, 23) + "\n" + safety.slice(24);
  holds(typedFingerprint(typedF) === fp && readCode(typedC) === safety, "typed forms read back");
  holds(typedFingerprint(fp.slice(0, -1)) === "" && readCode(safety.slice(0, -1)) === "", "short forms refused");
  holds(await code(rootFp) === safety, "code(fp) is the safety code");

  // The domains of §2's table, each with a message as its place makes it.
  const boot = b64(drawn("the door's boot mark", SIZE.id)), nonce = b64(drawn("a nonce", SIZE.id));
  const request = b64(drawn("a request's hash", SIZE.hash)), head = b64(drawn("a box-log entry's hash", SIZE.hash));
  const origin = "https://names.example", name = "ada", relay = "https://relay.example", host = "relay.example";
  const slhSeed = drawn("a recovery key's seed", SIZE.slhSeed), slh = slhKeygen(slhSeed);
  const domains: Record<string, unknown>[] = [];
  const add = async (
    domain: string,
    by: Kin,
    msg: Uint8Array,
    made: string,
    check?: (sig: string) => Promise<boolean>,
  ) => {
    const s = await signed(by, domain, msg, `domain ${domain}`);
    if (check) holds(await check(b64(s.sig)), `${domain}: its own verifier takes it`);
    domains.push({ "§": ON.domains, name: domain, made, ...s.listed });
    return b64(s.sig);
  };
  domains.push({
    "§": ON.domains,
    name: "channel",
    made: 'tuple("box-cert", fp(root), fp(key)): the certificate of the box above',
    ...cert.listed,
  });
  await add(
    "handshake-r",
    daemon,
    drawn("th2pub", SIZE.hash),
    "64 bytes standing for th2pub (r6-channel.json has the exchange's own)",
  );
  await add(
    "handshake-i",
    device,
    drawn("th2f", SIZE.hash),
    "64 bytes standing for th2f (r6-channel.json has the exchange's own)",
  );
  const added: Body = {
    type: "device.add",
    key: device.pub,
    name: "laptop",
    after: head,
    requestId: b64(drawn("an enrollment's request id", 16)),
  };
  const statementText = spell(added);
  await add(
    "statement",
    computer,
    utf8.encode(`${boxId}\nbox\n${statementText}`),
    `boxId "\\n" "box" "\\n" text, text: ${statementText.slice(0, 40)}… (the computer's key adding the device)`,
  );
  for (
    const body of [
      { type: "start", request, at: T, head },
      { type: "result", request, outcome: "ran", at: T + 1000, exit: 0, output: "hello\n", ms: 12 },
      { type: "declined", request, why: "It was not run.", at: T },
    ] as Body[]
  ) {
    const text = spell(body);
    await add(
      body.type,
      computer,
      utf8.encode(`${boxId}\nchat\n${text}`),
      `boxId "\\n" "chat" "\\n" text, text: ${text}`,
      async (sig) => (await verifyDoor(computer.pub, boxId, { text, sig }))?.type === body.type,
    );
  }
  const running = { boot, up: UP, sig: "" };
  running.sig = await add(
    "running",
    computer,
    utf8.encode(`${boxId}\n${boot}\n${UP}`),
    `boxId "\\n" boot "\\n" up, boot: ${boot}, up: ${UP}`,
    (sig) => verifyRunning(computer.pub, boxId, { boot, up: UP, sig }),
  );
  const place = { box: { seq: 1, hash: head }, chat: { seq: 2, hash: request } },
    asked = b64(drawn("a checkpoint's nonce", 24));
  await add(
    "checkpoint",
    computer,
    utf8.encode(`${boxId}\n1\n${head}\n2\n${request}\n${T}\n${asked}\n${boot}\n${UP}`),
    `boxId "\\n" boxSeq "\\n" boxHash "\\n" chatSeq "\\n" chatHash "\\n" at "\\n" nonce "\\n" boot "\\n" up: ${
      JSON.stringify({ ...place, at: T, nonce: asked, time: running })
    }`,
    (sig) => verifyCheckpoint(computer.pub, boxId, { ...place, at: T, nonce: asked, time: running, sig }),
  );
  await add("stop", device, stopText(boxId, "lead", nonce), `tuple("stop", boxId, "lead", nonce), nonce: ${nonce}`);
  const challenge = drawn("a door challenge", SIZE.id), bootId = drawn("the door's boot mark", SIZE.id);
  const argsDigest = drawn("a grant's arguments digest", SIZE.hash),
    rosterHead = drawn("a box-log entry's hash", SIZE.hash);
  await add(
    "door-grant",
    device,
    grantTuple({
      boxFp: rootFp,
      deviceFp,
      action: "device.add",
      argsDigest,
      rosterHead,
      challenge,
      bootId,
      expiresMs: T + 60_000,
    }),
    `tuple("door-grant", fp(root), fp(device), "device.add", argsDigest: ${b64(argsDigest)}, rosterHead: ${
      b64(rosterHead)
    }, challenge: ${b64(challenge)}, bootId: ${b64(bootId)}, u64be(${T + 60_000}))`,
  );
  const eP384 = pointOf(scalar("an envelope's P-384 key")),
    eMlKem = ml_kem1024.keygen(drawn("an envelope's ML-KEM-1024 key", 64)).publicKey;
  const eHqc = hqc5.keygen(drawn("an envelope's HQC-5 key", 32)).publicKey;
  await add(
    "door-envelope-key",
    computer,
    encodeTuple(
      "door-env-offer",
      rootFp,
      deviceFp,
      utf8.encode("secret"),
      challenge,
      bootId,
      u64be(T + 60_000),
      eP384,
      eMlKem,
      eHqc,
    ),
    `tuple("door-env-offer", fp(root), fp(device), "secret", challenge, bootId, u64be(${
      T + 60_000
    }), P-384 point, ML-KEM-1024 key, HQC-5 key): the keys from SHAKE256 of "an envelope's …" (P-384 as a scalar, ML-KEM-1024 from d || z, HQC-5 from a 32-byte seed)`,
  );
  const ad = drawn("an envelope's additional data", 200), ct = drawn("an envelope's ciphertext", 100);
  await add(
    "door-envelope",
    device,
    encodeTuple("door-env-sig", ad, await hash2(ct)),
    `tuple("door-env-sig", ad, hash2(ct)), ad and ct 200 and 100 bytes standing for an envelope's (§6.8's vectors have whole ones): ad ${
      b64(ad)
    }, ct ${b64(ct)}`,
  );
  const list = JSON.stringify({ nonce, at: T, vault: "open", secrets: [] });
  await add(
    "secrets",
    computer,
    utf8.encode(`${boxId}\n${list}`),
    `boxId "\\n" text, text standing for the door's list: ${list}`,
  );
  const hostBoot = b64(drawn("the computer's boot", 16)), decision = b64(drawn("a decision's hash", SIZE.hash));
  await add(
    "helper permit",
    computer,
    utf8.encode(`${boxId}\n${request}\n${decision}\n${hostBoot}\n${UP + 60_000}`),
    `boxId "\\n" request "\\n" decision "\\n" boot "\\n" until, boot: ${hostBoot} (the computer's boot, 16 bytes), until: ${
      UP + 60_000
    }`,
  );
  const epoch = b64(drawn("a vault's epoch", SIZE.id));
  await add(
    "vault",
    computer,
    forgetText(boxId, epoch),
    `tuple("vault-forget", boxId, epoch), both as their text, epoch: ${epoch}`,
  );
  const note = encodeLetNote({
    target: hex(unb64(boxId)),
    requestId: drawn("an enrollment's request id", 16),
    expires: T + 3_600_000,
    label: "laptop",
    public: { sign: unb64(device.pub.sign), agree: unb64(device.pub.agree) },
    token: drawn("an enrollment's token", 32),
  });
  await add(
    "bootstrap let",
    computer,
    utf8.encode(note),
    "an enrollment note's text, for the device above (§10; its token from SHAKE256 of \"an enrollment's token\")",
  );
  await add("relay", daemon, relayText(host, nonce), `host "\\n" challenge, host: ${host}, challenge: ${nonce}`);
  await add(
    "relay accept",
    daemon,
    acceptText(host, boxId, nonce),
    `host "\\n" boxId "\\n" session, host: ${host}, session: ${nonce}`,
  );
  const after = b64(drawn("a name's last event", SIZE.hash)), claimDigest = b64(drawn("a claim's digest", SIZE.hash));
  const moved = { origin, name, n: 2, after, box, relay };
  await add(
    "name",
    computer,
    rebindSignBytes(moved),
    `tuple("name-rebind", origin, name, u64be(n), after, the box, relay): ${
      JSON.stringify({ origin, name, n: 2, after, relay })
    }, the box above`,
  );
  await add(
    "unclaim",
    device,
    unclaimSignBytes(origin, name, claimDigest, T),
    `tuple("name-unclaim", origin, name, claimDigest, u64be(until)): ${
      JSON.stringify({ origin, name, claimDigest, until: T })
    }`,
  );
  await add(
    "bind",
    device,
    bindSignBytes({
      origin,
      name,
      n: 1,
      claimDigest,
      deviceFp: b64(deviceFp),
      box,
      relay,
      recovery: b64(slh.publicKey),
    }),
    `tuple("name-bind", origin, name, u64be(1), claimDigest, fp(device), the box, relay, the recovery key below): ${
      JSON.stringify({ origin, name, claimDigest, relay })
    }`,
  );
  await add("package", computer, utf8.encode(`${name}\n${T}`), `name "\\n" at: ${name}, ${T}`);
  const url = "https://models.example/v1", model = "a-model";
  await add(
    "model look",
    device,
    utf8.encode(`${boxId}\n${url}\n${model}\n${boot}\n${UP}`),
    `boxId "\\n" url "\\n" name "\\n" boot "\\n" up: ${url}, ${model}, the running time above`,
    (sig) => checkLook(device.pub, boxId, url, model, { boot, up: UP }, sig),
  );
  await add(
    "trial",
    computer,
    trialText("key", host, name, T),
    `op "\\n" host "\\n" name "\\n" at: key, ${host}, ${name}, ${T}`,
  );
  await add(
    "trial origin",
    computer,
    originText(host, nonce),
    `host "\\n" challenge: ${host}, ${nonce} (the computer's key standing for an origin's)`,
  );

  // A recovery key's signature: SLH-DSA-SHAKE-256s over the digest, with its randomness from the source.
  const recoverMsg = recoverSignBytes(moved);
  const digest = await hash2(encodeTuple("slh-sig", utf8.encode("recover"), slh.publicKey, await hash2(recoverMsg)));
  const addrnd = drawn("a recovery key's signature: opt_rand", 32);
  const slhSig = slh_dsa_shake_256s.sign(digest, slh.secretKey, { extraEntropy: addrnd });
  holds(await slhVerify(slh.publicKey, "recover", recoverMsg, slhSig), "recover: slhVerify takes it");
  const recovery = {
    "§": ON.recovery,
    name: "recover",
    seed: b64(slhSeed),
    "public key": b64(slh.publicKey),
    message: b64(recoverMsg),
    made: `tuple("name-recover", origin, name, u64be(2), after, the box, relay): the same as the name entry above`,
    "bytes signed": b64(digest),
    "FIPS 205 message (0x00, the context's length 0, the bytes signed)": b64(concat(Uint8Array.of(0, 0), digest)),
    opt_rand: b64(addrnd),
    signature: b64(slhSig),
  };

  // Signatures refused, each for one rule: the statement's above, changed.
  const good = unb64(domains.find((d) => d.name === "statement")!.signature as string),
    msg = utf8.encode(`${boxId}\nbox\n${statementText}`);
  const signSet = unb64(computer.pub.sign), agreeHash = await hash2(unb64(computer.pub.agree));
  const n = signSet.subarray(0, 512), sOf = (sig: Uint8Array) => sig.subarray(560, 608);
  const highS = (() => {
    const g = good.slice(), s = sOf(g).reduce((v, x) => (v << 8n) | BigInt(x), 0n);
    g.set(be(N - s, 48), 560);
    return g;
  })();
  const bad = [
    { why: "the RSA part equal to the modulus", at: 0, bytes: b64(n) },
    { why: "r = 0", at: 512, bytes: b64(new Uint8Array(48)) },
    { why: "s = 0", at: 560, bytes: b64(new Uint8Array(48)) },
    { why: "s above half the order (n − s for the s above)", at: 560, bytes: b64(highS.subarray(560, 608)) },
    {
      why: "the ML-DSA-87 part's last byte changed",
      at: SIZE.signature - 1,
      bytes: b64(Uint8Array.of(good[SIZE.signature - 1] ^ 1)),
    },
  ];
  for (const x of bad) {
    const g = good.slice();
    g.set(unb64(x.bytes), x.at);
    holds(!await verify(signSet, agreeHash, "statement", msg, g), `refused: ${x.why}`);
  }
  holds(await verify(signSet, agreeHash, "statement", msg, good), "the statement's signature verifies");
  holds(
    !await verify(signSet, agreeHash, "statement", msg, good.subarray(0, SIZE.signature - 1)),
    "refused: one byte short",
  );
  holds(!await verify(signSet, agreeHash, "statements", msg, good), "refused: another domain");
  holds(
    await refused(() => sign(computer.made.party, "a\u0000b", msg)) &&
      await refused(() => sign(computer.made.party, "", msg)),
    "domains that are not printable ASCII",
  );

  // How keys are kept: the computer's key as its file holds it, loaded by the code.
  const stored = await storedOf(computer.made);
  const loaded = await loadParty(stored);
  holds(
    b64(loaded.fp) === computer.listed.fp && (await importSecret(stored)).id === boxId,
    "loadParty takes the file, and gives the fingerprint",
  );
  const mixed: StoredParty = { ...stored, sign: { ...stored.sign, rsa: (await storedOf(device.made)).sign.rsa } };
  holds(await refused(() => loadParty(mixed)), "loadParty refuses a file whose RSA signing half is another party's");

  // A browser's lattice seeds, wrapped under its wrapping key; the code opens them as it signs and decapsulates.
  const wrapKey = drawn("a browser's wrapping key", 32),
    wrapping = await crypto.subtle.importKey("raw", wrapKey as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
  const dsaPub = unb64(device.pub.sign).subarray(609), kemPub = unb64(device.pub.agree).subarray(609);
  const dsaSeed = drawn("device sign ML-DSA-87", 32), kemSeed = drawn("device agree ML-KEM-1024", 64);
  const dsaIv = drawn("a wrapped ML-DSA-87 seed: nonce", 12), kemIv = drawn("a wrapped ML-KEM-1024 seed: nonce", 12);
  const dsaWrapped = await gcm(wrapping, dsaIv, wrapAd("ML-DSA-87", dsaPub), dsaSeed),
    kemWrapped = await gcm(wrapping, kemIv, wrapAd("ML-KEM-1024", kemPub), kemSeed);
  const browser: Party = {
    ...device.made.party,
    sign: { ...device.made.party.sign, mldsa: { wrapped: dsaWrapped, under: wrapping, pub: dsaPub } },
    agree: { ...device.made.party.agree, mlkem: { wrapped: kemWrapped, under: wrapping, pub: kemPub } },
  };
  const probe = utf8.encode("a wrapped seed signs");
  holds(
    await verify(
      unb64(device.pub.sign),
      await hash2(unb64(device.pub.agree)),
      "probe",
      probe,
      await sign(browser, "probe", probe),
    ),
    "the wrapped ML-DSA-87 seed signs",
  );
  const enc = await encapMlKem(kemPub);
  holds(b64(await decapMlKem(browser.agree.mlkem, enc.ct)) === b64(enc.s), "the wrapped ML-KEM-1024 seed decapsulates");

  // ...and one record the app keeps, sealed the same way: the pairing's key, for one box; the app's store opens it.
  // (the store is the browser's, typed by the DOM, which this program does not load: it is taken by its address, as it runs)
  const store: AppStore = await import(new URL("../app/src/store.ts", import.meta.url).href);
  store.useMemory();
  await store.update<CryptoKey>("wrapping", () => wrapping);
  const pairingKey = drawn("a pairing's key", SIZE.hash), recIv = drawn("an app record: nonce", 12);
  const owner = encodeTuple("device-box", unb64(await idOf(device.pub)), unb64(boxId));
  const recAd = encodeTuple("idb-record", u64be(5), utf8.encode("channel"), owner);
  const record = await gcm(wrapping, recIv, recAd, pairingKey);
  holds(
    b64(await store.reveal("channel", await idOf(device.pub), record, boxId)) === b64(pairingKey),
    "the app's store opens the record",
  );

  const logged = await logs(computer, device, daemon, box, { boot, up: UP, sig: running.sig });
  const pin = JSON.stringify({ box: boxId, root: computer.pub, relay }, null, 1);
  holds(
    await idOf(JSON.parse(pin).root) === JSON.parse(pin).box && await checkBox(JSON.parse(JSON.stringify(box))),
    "the pin and box.pub read back",
  );

  return JSON.stringify(
    {
      note: NOTE,
      encodings: await encodings(),
      parties: [computer.listed, device.listed, daemon.listed],
      refusedKeys: badKeys(computer),
      typed: {
        "§": ON.fingerprint,
        name: "the computer's fingerprint and safety code as a person might type them, and what is read",
        fingerprint: { typed: typedF, read: fp },
        "safety code": { "§": ON.code, typed: typedC, read: safety },
      },
      box: {
        "§": ON.box,
        name: "the box: the computer's key (root) vouching for the daemon's (key, the party \"box\"), and its id",
        BoxPublic: JSON.stringify(box),
        "tuple signed": b64(boxCert),
        "box id": boxId,
      },
      signatures: domains,
      recovery,
      refusedSignatures: {
        "§": ON.signature,
        name:
          "the statement's signature above with bytes from `at` replaced by `bytes`: each refused; and refused too: one byte short, under another domain (`statements`)",
        cases: bad,
      },
      kept: {
        "§": ON.kept,
        "root.key": {
          name:
            "the computer's key as its file holds it (JSON.stringify(…, null, 1), mode 0600), which loadParty takes",
          file: JSON.stringify(stored, null, 1),
        },
        "wrapped seeds": {
          name:
            "the device's lattice seeds as a browser without ML-DSA-87 or ML-KEM-1024 keeps them: nonce || AES-256-GCM(wrapping key, nonce, ad, seed)",
          "wrapping key": b64(wrapKey),
          "ML-DSA-87": {
            ad: b64(wrapAd("ML-DSA-87", dsaPub)),
            seed: b64(dsaSeed),
            nonce: b64(dsaIv),
            record: b64(dsaWrapped),
          },
          "ML-KEM-1024": {
            ad: b64(wrapAd("ML-KEM-1024", kemPub)),
            seed: b64(kemSeed),
            nonce: b64(kemIv),
            record: b64(kemWrapped),
          },
        },
        "app record": {
          name:
            "a pairing's key as the app keeps it for its box (purpose channel, owner tuple(\"device-box\", the device's id, the box's id)), under the same wrapping key",
          purpose: "channel",
          owner: b64(owner),
          ad: b64(recAd),
          plain: b64(pairingKey),
          nonce: b64(recIv),
          record: b64(record),
        },
      },
      logs: { origins: logged.origins, box: logged.box, chat: logged.chat, refused: logged.refused },
      journal: logged.journal,
      disk: {
        "§": ON.disk,
        name:
          "files a new box holds beside its logs (folders 0700, files 0600): root.key is in `kept` above, and box/box.key is the same form for the daemon's key",
        "box.pub": { name: "the box above as JSON.stringify writes it", file: JSON.stringify(box) },
        "door/pin.json": {
          name: "the door's pin: the box's id, the computer's key, the box's relay (JSON.stringify(…, null, 1))",
          file: pin,
        },
      },
    },
    null,
    2,
  ) + "\n";
}

// ---------------------------------------------------------------------------------------------------------------
// §4, §5: a box's two logs as a new box writes them (its genesis; the computer's key letting a device in; the device's
// yes to a request of the agent's; the door's start and result), and the chat log as its journal file.

async function logs(computer: Kin, device: Kin, daemon: Kin, box: BoxPublic, running: Running) {
  const boxId = await idOf(computer.pub), deviceId = await idOf(device.pub);
  const origins = { box: await origin(boxId, "box"), chat: await origin(boxId, "chat") };
  const roster = await Roster.create(boxId), chat = new Chat(origins.chat), made: Record<string, Entry> = {};
  const listed: { box: Record<string, unknown>[]; chat: Record<string, unknown>[] } = { box: [], chat: [] };
  const append = async (
    log: "box" | "chat",
    what: string,
    by: Author,
    body: Body,
    signer?: Kin,
    domain = "statement",
  ) => {
    const seq = listed[log].length,
      prev = seq ? made[`${log} ${seq - 1}`].hash : origins[log],
      at = T + 1000 * (listed.box.length + listed.chat.length);
    const text = spell(body), msg = utf8.encode(`${boxId}\n${log}\n${text}`);
    const s = signer ? await signAs(signer.made, domain, msg, `${log} log entry ${seq}`) : undefined;
    const salt = b64(drawn(`${log} log entry ${seq}: salt`, SIZE.id));
    const raw = JSON.stringify([seq, prev, at, by, text, s ? b64(s.sig) : null, salt]);
    const e = await parseEntry(raw);
    if (log === "box") await roster.apply(e);
    else await chat.apply(e, roster);
    made[`${log} ${seq}`] = e;
    listed[log].push({
      "§": log === "box" ? ON.boxLog : ON.chatLog,
      name: `${log} log entry ${seq}: ${what}`,
      row: raw,
      hash: e.hash,
      ...(s && signer
        ? {
          signer: signer.made.name,
          domain,
          message: b64(msg),
          "bytes signed": b64(s.signed),
          "RSA-PSS salt": b64(s.salt),
          "ECDSA k": b64(be(s.k, 48)),
          "ML-DSA-87 rnd": b64(s.rnd),
        }
        : {}),
    });
    return e;
  };
  const genesis: Body = { type: "genesis", v: 5, root: computer.pub, box: daemon.pub, cert: box.cert };
  await append("box", "the genesis, by the box, unsigned", { kind: "box" }, genesis);
  const asked = await append("chat", "the agent asks for a command to run, unsigned", { kind: "agent", name: "lead" }, {
    type: "request",
    command: "echo hello",
  });
  await append(
    "box",
    "the computer's key lets the device in (a statement; the computer's key may state who is in)",
    { kind: "computer" },
    {
      type: "device.add",
      key: device.pub,
      name: "laptop",
      after: made["box 0"].hash,
      requestId: b64(drawn("an enrollment's request id", 16)),
    },
    computer,
  );
  const yes = await append(
    "box",
    "the device says yes to the agent's request (a statement, with the door's running time)",
    { kind: "you", device: deviceId },
    {
      type: "decide",
      request: asked.hash,
      run: true,
      at: T + 5000,
      time: running,
    },
    device,
  );
  await append(
    "chat",
    "the door starts it (signed by the computer's key, domain start)",
    { kind: "box" },
    { type: "start", request: asked.hash, at: T + 6000, head: yes.hash },
    computer,
    "start",
  );
  await append(
    "chat",
    "how it ended (signed by the computer's key, domain result)",
    { kind: "box" },
    {
      type: "result",
      request: asked.hash,
      outcome: "ran",
      at: T + 7000,
      exit: 0,
      output: "hello\n",
      ms: 12,
    },
    computer,
    "result",
  );
  holds(
    roster.devices.has(deviceId) && roster.decisions.get(asked.hash)?.run === true &&
      chat.requests.get(asked.hash)?.result?.outcome === "ran",
    "the two logs fold as said",
  );

  // What a reader refuses.
  const refusals = [];
  {
    const fresh = await Roster.create(boxId), text = spell({ ...genesis, v: 4 } as Body);
    const raw = JSON.stringify([
      0,
      origins.box,
      T,
      { kind: "box" },
      text,
      null,
      b64(drawn("box log entry 0: salt", SIZE.id)),
    ]);
    let stopped = false;
    try {
      await fresh.apply(await parseEntry(raw));
    } catch (e) {
      stopped = e instanceof RulesError;
    }
    holds(stopped, "a genesis under rules 4 stops the reader");
    refusals.push({
      "§": ON.boxLog,
      name: "the genesis written under rules 4 (`v` 4, all else as entry 0): the reader stops (RulesError)",
      row: raw,
    });
  }
  {
    const raw = JSON.stringify([
      0,
      origins.chat,
      T,
      { kind: "agent", name: "lead" },
      spell({ type: "request", command: "echo hello" }),
      null,
      b64(drawn("a short salt", 16)),
    ]);
    holds(await refused(() => parseEntry(raw)), "a salt of 16 bytes refused");
    refusals.push({ "§": ON.entries, name: "the chat's entry 0 with a salt of 16 bytes: refused", row: raw });
  }
  {
    const at = await Roster.create(boxId);
    await at.apply(made["box 0"]);
    await at.apply(made["box 1"]);
    const e = made["box 2"],
      s = await signAs(
        device.made,
        "start",
        utf8.encode(`${boxId}\nbox\n${e.text}`),
        "box log entry 2, another domain",
      );
    const raw = JSON.stringify([e.seq, e.prev, e.at, e.by, e.text, b64(s.sig), JSON.parse(e.raw)[6]]);
    holds(
      await refused(async () => at.apply(await parseEntry(raw))),
      "a statement signed under another domain refused",
    );
    refusals.push({
      "§": ON.boxLog,
      name: "the box log's entry 2 signed by the device under the domain start, not statement: refused",
      row: raw,
    });
  }

  // The chat log as its journal file.
  const magic = utf8.encode("io journal 5\n"), parts: Uint8Array[] = [magic], records = [];
  let at = magic.length;
  for (let seq = 0; seq < listed.chat.length; seq++) {
    const payload = utf8.encode(made[`chat ${seq}`].raw),
      head = new Uint8Array(RECORD_OVERHEAD),
      view = new DataView(head.buffer);
    view.setUint32(0, payload.length);
    view.setUint32(4, (payload.length ^ 0xffffffff) >>> 0);
    head.set(await hash2(payload), 8);
    parts.push(head, payload);
    records.push({
      offset: at,
      length: payload.length,
      "length, and length xor 0xFFFFFFFF (hex)": hex(head.subarray(0, 8)),
      "hash2(payload)": b64(head.subarray(8)),
    });
    at += RECORD_OVERHEAD + payload.length;
  }
  const file = concat(...parts), read = await scan(file);
  holds(
    read.records.length === 3 && read.records.every((r, i) => r === made[`chat ${i}`].raw) &&
      read.end === file.length && !read.damaged,
    "the journal reads back",
  );
  const cut = await scan(file.subarray(0, file.length - 10)), bad = file.slice();
  bad[records[0].offset + RECORD_OVERHEAD] ^= 1;
  const damaged = await scan(bad);
  holds(
    cut.records.length === 2 && !cut.damaged && cut.torn === records[2].length + RECORD_OVERHEAD - 10,
    "a cut tail is an interrupted append",
  );
  holds(damaged.records.length === 0 && damaged.damaged, "a bad record before others is damage");
  return {
    origins: {
      "§": ON.entries,
      name: 'each log\'s origin, the prev of its entry 0: b64(hash2(tuple("log", boxId, log)))',
      boxId,
      box: { tuple: b64(encodeTuple("log", utf8.encode(boxId), utf8.encode("box"))), origin: origins.box },
      chat: { tuple: b64(encodeTuple("log", utf8.encode(boxId), utf8.encode("chat"))), origin: origins.chat },
    },
    box: listed.box,
    chat: listed.chat,
    refused: refusals,
    journal: {
      "§": ON.journal,
      name: "the chat log above as its journal file (chat.log): the 13 bytes, then each row as a record",
      file: b64(file),
      records,
      "cut short": {
        name: "the file without its last 10 bytes: an interrupted append, cut away when it is opened for writing",
        "records read": cut.records.length,
        "bytes after them": cut.torn,
      },
      damaged: {
        name: "the file with the first payload's first byte xor 1: damage, and the file is refused",
        at: records[0].offset + RECORD_OVERHEAD,
        "records read": 0,
      },
    },
  };
}

/** What the generator uses of app/src/store.ts. */
interface AppStore {
  useMemory(): void;
  update<T>(key: string, next: (was: T | undefined) => T | null | undefined): Promise<T | undefined>;
  reveal(purpose: string, owner: string, bytes: Uint8Array, boxId?: string): Promise<Uint8Array>;
}

/** A party of the vectors as the computer's key file holds it (`StoredParty`): each private half's PKCS#8. */
async function storedOf(m: Made): Promise<StoredParty> {
  const pkcs8 = async (k: CryptoKey) => b64(new Uint8Array(await crypto.subtle.exportKey("pkcs8", k)));
  const rsaAgree = await rsaImport(
    rsaKey(`${m.name} agree RSA-4096`),
    { name: "RSA-OAEP", hash: "SHA-384" },
    "decrypt",
  );
  const P8_MLDSA = Uint8Array.of(
    0x30,
    0x34,
    2,
    1,
    0,
    0x30,
    0x0b,
    6,
    9,
    0x60,
    0x86,
    0x48,
    1,
    0x65,
    3,
    4,
    3,
    0x13,
    4,
    0x22,
    0x80,
    0x20,
  );
  const P8_MLKEM = Uint8Array.of(
    0x30,
    0x54,
    2,
    1,
    0,
    0x30,
    0x0b,
    6,
    9,
    0x60,
    0x86,
    0x48,
    1,
    0x65,
    3,
    4,
    4,
    3,
    4,
    0x42,
    0x80,
    0x40,
  );
  return {
    v: 5,
    sign: {
      public: m.listed["sign set"],
      rsa: m.listed.private["sign RSA-4096 (PKCS#8)"],
      p384: await pkcs8(await ecKey(m.ecSign, "ECDSA")),
      mldsa: b64(concat(P8_MLDSA, m.dsaSeed)),
    },
    agree: {
      public: m.listed["agree set"],
      rsa: await pkcs8(rsaAgree),
      p384: await pkcs8(await ecKey(scalar(`${m.name} agree P-384`), "ECDH")),
      mlkem: b64(concat(P8_MLKEM, drawn(`${m.name} agree ML-KEM-1024`, 64))),
    },
  };
}

const NOTE = [
  "Io's encodings, keys and signatures, its journal, its logs and what a box keeps on disk (SPEC §1, §2, §4, §5 and §14) as exact bytes,",
  "made by tools/vectors_records.ts from fixed inputs. Bytes are b64",
  "(base64url without padding) unless named hex. Each entry names the paragraph of SPEC it belongs to. What is said to come from SHAKE256",
  "of a name is the first bytes of SHAKE256 over the UTF-8 of \"io/6 vectors \" and that name (tools/vectors_lib.ts, `drawn`; its",
  "`rsaKey` and `scalar` say how an RSA key's primes and a P-384 scalar are found from it), which nobody needs: every such value is given.",
  "`parties` are test keys made so: the computer's whole (RSA-4096 as PKCS#8, P-384 as d, ML-DSA-87 as its seed ξ, ML-KEM-1024 as d || z); the device's and the",
  "box's daemon's public sets, whose private keys are r6-channel.json's parties of the same names. Each signature gives its message, the",
  "bytes signed (§3) and the randomness it was made with (RSA-PSS salt, ECDSA k, ML-DSA-87 rnd): an implementation whose signing takes",
  "none from outside verifies the signature given. Every value was checked as the file was made: each signature by the code's verify",
  "(and by the verifier of its own place where the code has one: checkBox, verifyDoor, verifyRunning, verifyCheckpoint, checkLook,",
  "slhVerify), the key file by loadParty, the wrapped seeds by signing and decapsulating with them, the app record by the app's store,",
  "each log entry by parseEntry and the log's fold (Roster, Chat), the journal by journal.ts's scan. A message, or a part of one, that a",
  "run of Io makes from what came before it is made here from drawn bytes, of the right size and form, and stands for one: th2pub and",
  "th2f; a request's, a box-log entry's and a decision's hash; the door's boot mark and the computer's boot; a grant's args, roster head",
  "and challenge; an offer's keys, whose challenge and boot mark are the grant's; an envelope's parts; the door's list; a claim's digest",
  "and a name's last event; a recovery key's seed (made from the name's recovery code, SPEC §9); and a pairing's key. r6-channel.json,",
  "r6-door.json and r6-names.json hold the exchange's, the door's and the names service's own; door-revoke's signatures are r6-door.json's.",
  "The key file, box.pub and the door's pin are given as",
  "this implementation writes them (SPEC §1 says how the key file and the pin are spelled). Not here: the vault's file (§6.9), a setup's",
  "answer (§10), the daemon's other files (§14 says they are this implementation's own). The randomness a signature or a seal draws is given, never needed: a verifier or an opener",
  "needs none of it.",
].join(" ");

export const FILES: Record<string, () => Promise<string>> = { "r6-records.json": records };
