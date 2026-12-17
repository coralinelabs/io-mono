import { assert, assertEquals, assertRejects } from "./assert.ts";
import {
  ChallengeStore,
  type GrantAction,
  type GrantParams,
  grantTuple,
  IntentJournal,
  type RevokeAction,
  signGrant,
  signRevoke,
  verifyGrant,
  verifyRevoke,
} from "../src/core/door_auth.ts";
import { fromB64u, toB64u } from "../src/core/note.ts";
import {
  aead2Open,
  encodeTuple,
  hash2,
  kdf2,
  mac2,
  makeParty,
  type Party,
  random,
  same,
  sign,
  SIZE,
} from "../src/core/suite.ts";
import {
  addOrReplaceWrap,
  decodeVaultRecord,
  type DoorEnvelope,
  type DoorEnvelopeOffer,
  encodeVaultRecord,
  type EnvelopePurpose,
  makeDoorRecipient,
  newVaultSecret,
  openAtDoor,
  openVaultData,
  PADDED_SECRET_BYTES,
  padSecret,
  removeWrap,
  rotateVault,
  sealForDoor,
  sealVaultData,
  unpadSecret,
  unwrapDek,
  validateVaultRecord,
  verifyDoorOffer,
  wrapDek,
} from "../src/core/vault5.ts";

const plain = new TextEncoder().encode("a workspace secret");
const nowMs = 40_000;
const flip = (bytes: Uint8Array): Uint8Array => {
  const changed = new Uint8Array(bytes);
  changed[0] ^= 1;
  return changed;
};
const flipB64 = (text: string) => toB64u(flip(fromB64u(text)));
const pub = (party: Party) => ({ sign: party.sign.public.bytes, agree: party.agree.public.bytes });
const rejects = (fn: () => unknown, includes?: string) =>
  assertRejects(async () => {
    await fn();
  }, includes);

let parties: Promise<[Party, Party]> | undefined;
const identities = () => parties ??= Promise.all([makeParty(), makeParty()]);

Deno.test("vault: data and device wraps roundtrip with a fresh salt on each write", async () => {
  const [box, device] = [random(SIZE.hash), random(SIZE.hash)];
  const [epoch, dek, v] = [newVaultSecret(), newVaultSecret(), newVaultSecret()];
  const [data, dataAgain, wrap, wrapAgain] = await Promise.all([
    sealVaultData(box, epoch, dek, plain),
    sealVaultData(box, epoch, dek, plain),
    wrapDek(box, epoch, device, v, dek),
    wrapDek(box, epoch, device, v, dek),
  ]);
  for (const entry of [data, dataAgain, wrap, wrapAgain]) assertEquals(fromB64u(entry.salt).length, 32);
  assert(data.salt !== dataAgain.salt && data.ct !== dataAgain.ct);
  assert(wrap.salt !== wrapAgain.salt && wrap.ct !== wrapAgain.ct);
  assertEquals(fromB64u(data.ct).length, plain.length + SIZE.tags);
  assertEquals(fromB64u(wrap.ct).length, 32 + SIZE.tags);
  assertEquals(wrap.deviceFp, toB64u(device));
  assert(same(await openVaultData(box, epoch, dek, data), plain));
  assert(same(await unwrapDek(box, epoch, device, v, wrap), dek));
  for (
    const [label, secret, ad, ct, expected] of [
      ["io/5 vault data", dek, encodeTuple("vault-data", box, epoch, fromB64u(data.salt)), data.ct, plain],
      ["io/5 vault wrap", v, encodeTuple("vault-wrap", box, epoch, device, fromB64u(wrap.salt)), wrap.ct, dek],
    ] as const
  ) {
    const key = await kdf2(secret, ad, label, 64);
    try {
      assert(same(await aead2Open(key, 0n, ad, fromB64u(ct)), expected));
    } finally {
      key.fill(0);
    }
  }
  const empty = await sealVaultData(box, epoch, dek, new Uint8Array());
  assertEquals((await openVaultData(box, epoch, dek, empty)).length, 0);
});

Deno.test("vault: data and wrap authentication binds box, epoch, device, secret, salt and ciphertext", async () => {
  const [box, device] = [random(SIZE.hash), random(SIZE.hash)];
  const [epoch, dek, v] = [newVaultSecret(), newVaultSecret(), newVaultSecret()];
  const data = await sealVaultData(box, epoch, dek, plain);
  const wrap = await wrapDek(box, epoch, device, v, dek);
  const otherDevice = flip(device);
  await Promise.all([
    rejects(() => openVaultData(flip(box), epoch, dek, data)),
    rejects(() => openVaultData(box, flip(epoch), dek, data)),
    rejects(() => openVaultData(box, epoch, flip(dek), data)),
    rejects(() => openVaultData(box, epoch, dek, { ...data, ct: flipB64(data.ct) })),
    rejects(() => openVaultData(box, epoch, dek, { ...data, salt: flipB64(data.salt) })),
    rejects(() => unwrapDek(flip(box), epoch, device, v, wrap)),
    rejects(() => unwrapDek(box, flip(epoch), device, v, wrap)),
    rejects(() => unwrapDek(box, epoch, device, flip(v), wrap)),
    rejects(() => unwrapDek(box, epoch, otherDevice, v, wrap)),
    rejects(() => unwrapDek(box, epoch, otherDevice, v, { ...wrap, deviceFp: toB64u(otherDevice) })),
    rejects(() => unwrapDek(box, epoch, device, v, { ...wrap, ct: flipB64(wrap.ct) })),
    rejects(() => unwrapDek(box, epoch, device, v, { ...wrap, salt: flipB64(wrap.salt) })),
  ]);
});

Deno.test("vault: record requires canonical bytes, exact fields and sorted unique wraps", async () => {
  const box = random(SIZE.hash);
  const a = toB64u(new Uint8Array(SIZE.hash));
  const b = toB64u(new Uint8Array(SIZE.hash).fill(255));
  const { record } = await rotateVault(box, plain, new Map([[b, newVaultSecret()], [a, newVaultSecret()]]));
  assertEquals(record.wraps.map((wrap) => wrap.deviceFp), [a, b]);
  const json = encodeVaultRecord(record);
  assertEquals(decodeVaultRecord(json, box), record);
  const [first, second] = record.wraps;
  const accessor = Object.defineProperty({ ...record }, "data", {
    get: () => {
      throw new Error("ran accessor");
    },
  });
  for (
    const malformed of [
      { ...record, wraps: [first, first] },
      { ...record, wraps: [second, first] },
      { ...record, wraps: new Array(1) },
      { ...record, wraps: [{ ...first, extra: true }] },
      { ...record, wraps: [{ ...first, ct: record.data.ct }] },
      { ...record, data: { ...record.data, extra: true } },
      { ...record, data: { ...record.data, salt: record.data.salt + "=" } },
      { ...record, data: { ...record.data, ct: "" } },
      { ...record, box: record.box.slice(0, -1) },
      { ...record, epoch: record.epoch.slice(0, -1) },
      { ...record, v: "5" },
      { ...record, extra: true },
      Object.create(record),
      accessor,
    ]
  ) await rejects(() => validateVaultRecord(malformed));
  await rejects(() => validateVaultRecord(accessor), "invalid field");
  await rejects(() => decodeVaultRecord(json.replace(/}$/, ',"extra":true}'), box));
  await rejects(() => decodeVaultRecord(json.replace(/}$/, ',"__proto__":{}}'), box));
  await rejects(() => decodeVaultRecord(json, flip(box)));
  await rejects(() => rotateVault(box, plain, new Map()));
  await rejects(() => rotateVault(box, plain, new Map([[a + "=", newVaultSecret()]])));
  await rejects(() => rotateVault(box, plain, new Map([[a, new Uint8Array(31)]])));
});

Deno.test("vault: revoke, rotate, restart, and provision a returning device", async () => {
  const [box, removed, surviving, offline] = Array.from({ length: 4 }, () => random(SIZE.hash));
  const [removedV, survivingV, offlineV] = Array.from({ length: 3 }, () => newVaultSecret());
  const first = await rotateVault(
    box,
    plain,
    new Map([[toB64u(removed), removedV], [toB64u(surviving), survivingV], [toB64u(offline), offlineV]]),
  );
  const removedWrap = first.record.wraps.find((wrap) => wrap.deviceFp === toB64u(removed));
  assert(removedWrap);
  assert(same(await unwrapDek(box, first.epoch, removed, removedV, removedWrap), first.dek));
  const stripped = removeWrap(first.record, removed);
  assertEquals(stripped.wraps.length, 2);
  assert(!stripped.wraps.some((wrap) => wrap.deviceFp === toB64u(removed)));
  assertEquals(first.record.wraps.length, 3);
  const next = await rotateVault(box, plain, new Map([[toB64u(surviving), survivingV]]));
  assert(!same(first.epoch, next.epoch) && !same(first.dek, next.dek));
  await rejects(() => unwrapDek(box, next.epoch, removed, removedV, removedWrap));
  await rejects(() => openVaultData(box, next.epoch, first.dek, next.record.data));

  const disk = encodeVaultRecord(next.record);
  next.epoch.fill(0);
  next.dek.fill(0);
  const restarted = decodeVaultRecord(disk, box);
  assertEquals(restarted.wraps.map((wrap) => wrap.deviceFp), [toB64u(surviving)]);
  const epoch = fromB64u(restarted.epoch, 32);
  const dek = await unwrapDek(box, epoch, surviving, survivingV, restarted.wraps[0]);
  assert(same(await openVaultData(box, epoch, dek, restarted.data), plain));
  const enrolled = await addOrReplaceWrap(restarted, box, dek, offline, offlineV);
  const replaced = await addOrReplaceWrap(enrolled, box, dek, offline, offlineV);
  const firstOffline = enrolled.wraps.find((wrap) => wrap.deviceFp === toB64u(offline));
  const nextOffline = replaced.wraps.find((wrap) => wrap.deviceFp === toB64u(offline));
  assert(firstOffline && nextOffline);
  assert(firstOffline.salt !== nextOffline.salt && firstOffline.ct !== nextOffline.ct);
  assertEquals(replaced.wraps.map((wrap) => wrap.deviceFp), [toB64u(offline), toB64u(surviving)].sort());
  assert(same(await unwrapDek(box, epoch, offline, offlineV, nextOffline), dek));
  assertEquals(restarted.wraps.length, 1);
});

Deno.test("door envelope: secret padding has a fixed size and rejects nonzero tail bytes", async () => {
  const max = random(16_382);
  const padded = padSecret(max);
  assertEquals(PADDED_SECRET_BYTES, 16_384);
  assertEquals(padded.length, 16_384);
  assertEquals(Array.from(padded.subarray(0, 2)), [0x3f, 0xfe]);
  assert(same(unpadSecret(padded), max));
  assertEquals(unpadSecret(padSecret(new Uint8Array())).length, 0);
  const small = padSecret(plain);
  assert(same(unpadSecret(small), plain));
  small[small.length - 1] = 1;
  await rejects(() => unpadSecret(small));
  await rejects(() => unpadSecret(padded.subarray(1)));
  padded[0] = 0xff;
  await rejects(() => unpadSecret(padded), "length");
  await rejects(() => padSecret(new Uint8Array(16_383)));
});

async function recipient(purpose: EnvelopePurpose) {
  const [root, device] = await identities();
  const doorKeyD = random(SIZE.hash);
  const challenge = random(SIZE.id);
  const bootId = random(SIZE.id);
  const offered = await makeDoorRecipient({
    root,
    deviceFp: device.fp,
    doorKeyD,
    purpose,
    challenge,
    bootId,
    expiresMs: nowMs + 100,
  });
  const sealer = { device, rootPub: pub(root), doorKeyD, purpose, plaintext: padSecret(plain), nowMs };
  const verifier = { rootPub: pub(root), doorKeyD, purpose, challenge, deviceFp: device.fp, nowMs };
  const opener = { devicePub: pub(device), doorKeyD, nowMs };
  return { ...offered, verifier, sealer, opener, device };
}

const purposes: EnvelopePurpose[] = ["unlock", "secret", "model-key", "let-note"];
for (const purpose of purposes) {
  Deno.test(`door envelope: ${purpose} roundtrip consumes its recipient`, async () => {
    const door = await recipient(purpose);
    assertEquals(await verifyDoorOffer(door.offer, door.verifier), door.offer);
    const envelope = await sealForDoor(door.offer, door.sealer);
    const opened = await openAtDoor(door.private, envelope, door.opener);
    assert(same(unpadSecret(opened), plain));
    await rejects(() => openAtDoor(door.private, envelope, door.opener), "consumed");
  });
}

Deno.test("door envelope: both authenticators and the context hold before the recipient is consumed", async () => {
  const door = await recipient("unlock");
  const other = await makeDoorRecipient({
    root: (await identities())[0],
    deviceFp: door.device.fp,
    doorKeyD: door.opener.doorKeyD,
    purpose: "secret",
    challenge: door.offer.challenge,
    bootId: door.offer.bootId,
    expiresMs: door.offer.expiresMs,
  });
  try {
    await rejects(() => verifyDoorOffer({ ...door.offer, sig: flip(door.offer.sig) }, door.verifier), "signature");
    await rejects(() => verifyDoorOffer({ ...door.offer, mac: flip(door.offer.mac) }, door.verifier), "MAC");
    await rejects(() => verifyDoorOffer(door.offer, { ...door.verifier, challenge: flip(door.offer.challenge) }));
    await rejects(() => verifyDoorOffer(door.offer, { ...door.verifier, deviceFp: flip(door.device.fp) }));
    await rejects(() => verifyDoorOffer(door.offer, { ...door.verifier, nowMs: door.offer.expiresMs }), "expired");
    await rejects(() => sealForDoor(door.offer, { ...door.sealer, purpose: "secret" }), "context");
    await rejects(() => sealForDoor(door.offer, { ...door.sealer, doorKeyD: flip(door.sealer.doorKeyD) }), "MAC");
    await rejects(() => sealForDoor({ ...door.offer, sig: flip(door.offer.sig) }, door.sealer), "signature");
    const envelope = await sealForDoor(door.offer, door.sealer);
    await rejects(() => openAtDoor(other.private, envelope, door.opener), "MAC");
    await rejects(() => openAtDoor(door.private, { ...envelope, sig: flip(envelope.sig) }, door.opener), "signature");
    await rejects(() => openAtDoor(door.private, { ...envelope, mac: flip(envelope.mac) }, door.opener), "MAC");
    await rejects(() => openAtDoor(door.private, { ...envelope, extra: 1 }, door.opener));
    await rejects(() => openAtDoor(door.private, envelope, { ...door.opener, nowMs: door.offer.expiresMs }), "expired");
    assert(same(await openAtDoor(door.private, envelope, door.opener), door.sealer.plaintext));
    other.private.zero();
    await rejects(() => openAtDoor(other.private, envelope, door.opener), "consumed");
  } finally {
    door.private.zero();
    other.private.zero();
  }
});

async function envelopeAuth(offer: DoorEnvelopeOffer, msg: DoorEnvelope, device: Party, doorKeyD: Uint8Array) {
  const purpose = new TextEncoder().encode(offer.purpose);
  const ad = encodeTuple(
    "door-env-ad",
    offer.rootFp,
    offer.deviceFp,
    purpose,
    offer.challenge,
    offer.bootId,
    msg.eP384InitPub,
    msg.ctMlKem,
    msg.ctHqc,
  );
  const body = encodeTuple("door-env-sig", ad, await hash2(msg.ct));
  const key = await kdf2(
    doorKeyD,
    encodeTuple("env-msg-mac", offer.rootFp, device.fp, purpose),
    "io/5 env msg",
    SIZE.hash,
  );
  try {
    return { sig: await sign(device, "door-envelope", body), mac: await mac2(key, body) };
  } finally {
    key.fill(0);
  }
}

Deno.test("door envelope: an authenticated ciphertext failure consumes the recipient", async () => {
  const door = await recipient("secret");
  const valid = await sealForDoor(door.offer, door.sealer);
  const broken = { ...valid, ct: flip(valid.ct) };
  const auth = await envelopeAuth(door.offer, broken, door.device, door.opener.doorKeyD);
  await rejects(() => openAtDoor(door.private, { ...broken, ...auth }, door.opener), "does not open");
  await rejects(() => openAtDoor(door.private, valid, door.opener), "consumed");
});

Deno.test("door envelope: concurrent opens have one winner", async () => {
  const door = await recipient("secret");
  const envelope = await sealForDoor(door.offer, door.sealer);
  const result = await Promise.allSettled([
    openAtDoor(door.private, envelope, door.opener),
    openAtDoor(door.private, envelope, door.opener),
  ]);
  assertEquals(result.map((attempt) => attempt.status).sort(), ["fulfilled", "rejected"]);
  const winner = result.find((attempt) => attempt.status === "fulfilled");
  assert(winner && same(winner.value, door.sealer.plaintext));
});

Deno.test("door grants: challenge store binds device and action, sweeps expiry, and limits capacity", async () => {
  const bootId = random(SIZE.id);
  const store = new ChallengeStore({ bootId, maxEntries: 1, defaultTtlMs: 10 });
  const deviceFp = random(SIZE.hash);
  const first = store.issue(deviceFp, "let", nowMs);
  assertEquals(first.expiresMs, nowMs + 10);
  assert(same(first.bootId, bootId));
  store.bootId.fill(0);
  first.bootId.fill(0);
  assert(same(store.bootId, bootId));
  await rejects(() => store.issue(deviceFp, "let", nowMs), "full");
  assert(!store.consume(first.challenge, flip(deviceFp), "let", nowMs));
  assert(!store.consume(first.challenge, deviceFp, "model", nowMs));
  assert(store.consume(first.challenge, deviceFp, "let", nowMs));
  assert(!store.consume(first.challenge, deviceFp, "let", nowMs));
  const second = store.issue(deviceFp, "model", nowMs, 5);
  assert(!store.consume(second.challenge, deviceFp, "model", second.expiresMs));
  assert(!store.consume(second.challenge, deviceFp, "model", nowMs));
  const third = store.issue(deviceFp, "let", nowMs);
  const fourth = store.issue(deviceFp, "let", third.expiresMs);
  assert(!store.consume(third.challenge, deviceFp, "let", nowMs));
  assert(store.consume(fourth.challenge, deviceFp, "let", third.expiresMs));
});

Deno.test("door grants: given the computer's running time, a challenge ends by it as well, whatever the time of day says", () => {
  let up = 3_600_000;
  const store = new ChallengeStore({ maxEntries: 1, defaultTtlMs: 60_000, up: () => up });
  const deviceFp = random(SIZE.hash);
  const first = store.issue(deviceFp, "let", nowMs);
  up += 60_000;
  // (its place is free again: swept as the next is given, though the time of day gives it a minute yet)
  const second = store.issue(deviceFp, "let", nowMs);
  assert(!store.consume(first.challenge, deviceFp, "let", nowMs));
  up += 59_999;
  assert(store.consume(second.challenge, deviceFp, "let", nowMs));
  const third = store.issue(deviceFp, "let", nowMs);
  up += 60_000;
  assert(!store.consume(third.challenge, deviceFp, "let", nowMs));
});

async function grantFixture(action: GrantAction) {
  const [root, device] = await identities();
  const doorKeyD = random(SIZE.hash);
  const challenges = new ChallengeStore();
  const boxFp = root.fp;
  const argsDigest = await hash2(plain);
  const rosterHead = random(SIZE.hash);
  const issued = challenges.issue(device.fp, action, nowMs, 100);
  const params: GrantParams = { ...issued, boxFp, action, argsDigest, rosterHead };
  const opts = {
    devicePub: pub(device),
    doorKeyD,
    boxFp,
    expectedAction: action,
    expectedArgsDigest: argsDigest,
    expectedRosterHead: rosterHead,
    challenges,
    nowMs,
  };
  return { device, doorKeyD, params, opts, grant: await signGrant(device, doorKeyD, params) };
}

const grantActions: GrantAction[] = ["decide.allow", "device.add", "model", "let"];
for (const action of grantActions) {
  Deno.test(`door grants: ${action} authenticates once and returns the signed intent digest`, async () => {
    const { grant, opts } = await grantFixture(action);
    const verdict = await verifyGrant(grant, opts);
    assert(verdict.ok);
    assert(same(verdict.intentDigest, await hash2(grantTuple(grant))));
    assert(!(await verifyGrant(grant, opts)).ok);
  });
}

Deno.test("door grants: MAC, signature, boot, box, action, args, roster and expiry failures preserve a live challenge", async () => {
  const { device, doorKeyD, params, opts, grant } = await grantFixture("decide.allow");
  const { mac: _mac, ...noMac } = grant;
  const reject = async (value: unknown, expected = opts) => assert(!(await verifyGrant(value, expected)).ok);
  await reject(noMac);
  await reject({ ...grant, mac: flip(grant.mac) });
  await reject(grant, { ...opts, doorKeyD: flip(doorKeyD) });
  await reject({ ...grant, sig: flip(grant.sig) });
  await reject({ ...grant, extra: 1 });
  for (
    const wrong of [
      { bootId: flip(params.bootId) },
      { boxFp: flip(params.boxFp) },
      { action: "let" as const },
      { argsDigest: flip(params.argsDigest) },
      { rosterHead: flip(params.rosterHead) },
      { expiresMs: nowMs },
      { challenge: flip(params.challenge) },
    ]
  ) await reject(await signGrant(device, doorKeyD, { ...params, ...wrong }));
  const otherBoot = new ChallengeStore();
  await reject(grant, { ...opts, challenges: otherBoot });
  const [a, b] = await Promise.all([verifyGrant(grant, opts), verifyGrant(grant, opts)]);
  assert(a.ok !== b.ok, "one concurrent verification must claim the challenge");
});

Deno.test("door grants: a signature and MAC cannot extend the issued challenge's lifetime", async () => {
  const { device, doorKeyD, params, opts } = await grantFixture("model");
  const grant = await signGrant(device, doorKeyD, { ...params, expiresMs: params.expiresMs + 1_000 });
  assert(!(await verifyGrant(grant, { ...opts, nowMs: params.expiresMs })).ok);
  assert(!(await verifyGrant(grant, opts)).ok, "an expired challenge is deleted");
});

Deno.test("door revocations: emergency actions need only a signature and stop binds the worker", async () => {
  const [root, device] = await identities();
  const actions: RevokeAction[] = ["stop", "revoke", "device.remove"];
  const params = { boxFp: root.fp, argsDigest: await hash2(plain), seqOrNonce: random(SIZE.id), issuedMs: nowMs };
  const opts = { devicePub: pub(device), boxFp: root.fp, expectedArgsDigest: params.argsDigest };
  for (const action of actions) {
    const target = action === "stop" ? "worker-1" : toB64u(device.fp);
    const signed = await signRevoke(device, { ...params, action, target });
    assert(await verifyRevoke(signed, { ...opts, expectedAction: action, expectedTarget: target }));
    assert(!await verifyRevoke({ ...signed, sig: flip(signed.sig) }, opts));
    assert(!await verifyRevoke({ ...signed, seqOrNonce: flip(signed.seqOrNonce) }, opts));
    if (action === "stop") {
      assert(!await verifyRevoke(signed, { ...opts, expectedTarget: "lead" }));
      assert(!await verifyRevoke({ ...signed, target: "lead" }, opts));
    }
  }
  for (const target of ["", " lead", "worker/1", "worker\n1"]) {
    await rejects(() => signRevoke(device, { ...params, action: "stop", target }));
  }
});

Deno.test("door intents: the journal serializes concurrent appends and rejects duplicate digests", async () => {
  const journal = new IntentJournal();
  const intentDigest = await hash2(plain);
  const first = { intentDigest, action: "let" as const, deviceFp: random(SIZE.hash), atMs: nowMs };
  const second = { ...first, action: "model" as const, intentDigest: await hash2(flip(plain)), atMs: nowMs + 1 };
  const third = { ...second, intentDigest: await hash2(Uint8Array.of(3)) };
  assert(await journal.verify());
  assert(!journal.has(intentDigest));
  const [a, b] = await Promise.all([journal.append(first), journal.append(second)]);
  assertEquals([a.seq, b.seq], [1, 2]);
  assert(same(fromB64u(a.prev), new Uint8Array(SIZE.hash)));
  assertEquals(b.prev, a.hash);
  const results = await Promise.allSettled([journal.append(third), journal.append(third)]);
  assertEquals(results.map((result) => result.status), ["fulfilled", "rejected"]);
  await rejects(() => journal.append({ ...first, action: "model" }), "duplicate");
  assert(journal.has(intentDigest));
  assert(journal.has(second.intentDigest));
  assert(await journal.verify());
  a.hash = b.hash;
  assert(await journal.verify(), "a returned row cannot modify the journal");
  const jsonl = journal.toJSONL();
  const loaded = await IntentJournal.fromJSONL(jsonl);
  assert(await loaded.verify());
  assert(loaded.has(intentDigest));
  assertEquals(loaded.toJSONL(), jsonl);
  assertEquals((await IntentJournal.fromJSONL("")).toJSONL(), "");
});

Deno.test("door intents: JSONL rejects a changed byte in any row, gaps, and duplicate intents", async () => {
  const journal = new IntentJournal();
  const deviceFp = random(SIZE.hash);
  for (const [i, action] of grantActions.entries()) {
    await journal.append({ intentDigest: await hash2(Uint8Array.of(i)), action, deviceFp, atMs: nowMs + i });
  }
  const rows = journal.toJSONL().trimEnd().split("\n");
  for (const i of rows.keys()) {
    const tampered = rows.slice();
    tampered[i] = tampered[i].replace(/"hash":"([\w-])/, (_, c: string) => '"hash":"' + (c === "A" ? "B" : "A"));
    await rejects(() => IntentJournal.fromJSONL(tampered.join("\n")));
  }
  await rejects(() => IntentJournal.fromJSONL([rows[0], rows[2]].join("\n")));
  await rejects(() => IntentJournal.fromJSONL([rows[0], rows[0]].join("\n")), "duplicate");
  await rejects(() => IntentJournal.fromJSONL(rows.join("\n\n")));
});
