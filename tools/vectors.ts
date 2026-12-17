// The published vectors, each made from fixed inputs alone (no clock, and no random source but a seeded one), and
// written byte for byte the same every time:
// - test/vectors/io.json: wrapper bytes kept from revision 5 (a log entry, an enrollment's keys, a stop's signed text,
//   a frame sealed under the enrollment's channel key, a recovery code);
// - test/vectors/r6-channel.json: revision 6 of the channel (SPEC §3), which another implementation checks itself
//   against: a device's full exchange, a resumed one under the key it left, one whose next key the box could not keep,
//   and the record layer through a rekey; every flight, every value both ends work out, as the exchange itself tells
//   them (handshake.ts's VECTORS), and what each end drew, from SHAKE256 of a name;
// - test/vectors/r6-channel-more.json: the same for the console's and a visiting box's full exchange, a message of two
//   frames and the acknowledgement it brings, and what a box sends to first flights it refuses (channel.ts's accept);
// - the files of vectors_records.ts, vectors_door.ts and vectors_setup.ts, each with its own header.
// Primitive vectors have their own corpus in test/vectors/suite.json. `--write` writes every file; without it, each is
// made again and compared.
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { b64, utf8 } from "../src/core/bytes.ts";
import { accept, Channel, type Pipe, pipePair, ReplayCache, REVISION, tuning } from "../src/core/channel.ts";
import { frodo1344 } from "../src/core/frodo/frodo1344.ts";
import { deepRole, type HandshakeResult, InitiatorHandshake, ResponderHandshake, type Role, VECTORS, type Vectors } from "../src/core/handshake.ts";
import type { Identity } from "../src/core/keys.ts";
import { origin, parseEntry, spell } from "../src/core/log.ts";
import { publicOf } from "../src/core/names5.ts";
import { TransportCipher } from "../src/core/noise.ts";
import { derivePairKeys } from "../src/core/note.ts";
import { recoveryCode } from "../src/core/setup.ts";
import { aead2Open, hqc5, isP384Point, kdf2, nonce, type Party, same, SIZE, u64be } from "../src/core/suite.ts";
import { stopText } from "../src/core/wire.ts";
import { be, big, bytes, drawn, ecKey, type Made, makeParty, oaep, pointOf, scalar, signAs } from "./vectors_lib.ts";
import { FILES as DOOR } from "./vectors_door.ts";
import { FILES as RECORDS } from "./vectors_records.ts";
import { FILES as SETUP } from "./vectors_setup.ts";

async function ioJson(): Promise<string> {
  const box = bytes(SIZE.id, 1), rootFp = bytes(SIZE.hash, 1), deviceFp = bytes(SIZE.hash, 65);
  const nonce = bytes(SIZE.id, 129), token = bytes(SIZE.secret, 161);
  const boxId = b64(box), prev = await origin(boxId, "chat");
  const raw = JSON.stringify([0, prev, 1_800_000_000_000, { kind: "agent", name: "lead" }, spell({ type: "say", text: "hello" }), null, b64(nonce)]);
  const entry = await parseEntry(raw);
  const pair = await derivePairKeys(token, rootFp, deviceFp, nonce);
  const stopped = stopText(boxId, "lead", b64(nonce));
  const tx = new TransportCipher(pair.channel);
  const ciphertext = await tx.seal(utf8.encode(raw), stopped).finally(() => tx.zero());
  return JSON.stringify({
    revision: REVISION,
    log: { boxId, prev, raw, hash: entry.hash },
    enrollment: { token: b64(token), rootFp: b64(rootFp), deviceFp: b64(deviceFp), requestId: b64(nonce), channel: b64(pair.channel), door: b64(pair.door) },
    stop: { target: "lead", nonce: b64(nonce), signedBytes: b64(stopped) },
    transport: { counter: 0, ciphertext: b64(ciphertext) },
    recovery: { seed: b64(token), code: await recoveryCode(token) },
  }, null, 2) + "\n";
}

// ---------------------------------------------------------------------------------------------------------------
// Revision 6's channel. What an exchange draws at random comes from SHAKE256 of a name, and what no WebCrypto takes
// from outside is made from the same source (vectors_lib.ts). The exchange itself is the code's own: each end is given
// this source and tells every value it works out.

interface Entry {
  "§": string;
  name: string;
  [more: string]: unknown;
}

const ON = {
  built: "§3 What the channel is built from",
  pairing: "§3 Revision 6",
  gate: "§3 The gate",
  full: "§3 The full exchange",
  resumed: "§3 The resumed exchange",
  end: "§3 What both exchanges end on",
  moving: "§3 Moving a device's pairing on",
  revision: "§3 A box speaks one revision, its own",
  hello: "§3 Hello",
  failed: "§3 What a failed exchange says",
  transport: "§3 Transport",
};

/** A party of the vectors: its keys from the source, as the exchange uses them and as the file gives them. */

/**
 * One end of one exchange: where it draws from (`v`), what it drew (`drawn`, in order, for the file), and what it
 * told (`told`: one value for each name, the same each time it is told).
 */
function end(exchange: string, who: "caller" | "box", resume: boolean, me: Made, peer: Party) {
  const on = resume ? ON.resumed : ON.full, list: Entry[] = [], told = new Map<string, Uint8Array>();
  const take = (name: string, n: number, where = on) => {
    const b = drawn(`${exchange} ${who} ${name}`, n);
    list.push({ "§": where, name: `${who}: ${name}`, b64: b64(b) });
    return b;
  };
  const toPeer = (key: Uint8Array) => same(key, peer.agree.public.mlkem) || same(key, peer.agree.public.rsa);
  const v: Vectors = {
    nonce: () => take("nonce", SIZE.id, who === "caller" ? ON.gate : on),
    p384: async () => {
      const name = who === "caller" ? "eI" : "eR", d = scalar(`${exchange} ${who} ${name}`), point = pointOf(d);
      list.push({ "§": on, name: `${who}: ${name} (P-384: d, then its point)`, b64: b64(be(d, 48)), point: b64(point) });
      return { public: point, private: await ecKey(d, "ECDH") };
    },
    mlkem: () => {
      const seed = take("the fresh ML-KEM-1024 key's seed (d || z)", 64), kp = ml_kem1024.keygen(seed);
      kp.secretKey.fill(0);
      return Promise.resolve({ public: kp.publicKey, private: { seed } });
    },
    encapMlKem: (key) => {
      const e = ml_kem1024.encapsulate(key, take(`ML-KEM-1024 m, to ${toPeer(key) ? "the other end's agree set" : "the fresh key"}`, 32));
      return Promise.resolve({ ct: e.cipherText, s: e.sharedSecret });
    },
    encapRsa: (modulus) => {
      if (!toPeer(modulus)) throw new Error("vectors: RSA to another key");
      const s = take("RSA s", 32), seed = take("RSA-OAEP seed", 48);
      return Promise.resolve({ ct: oaep(big(modulus), s, seed), s: s.slice() });
    },
    hqc: () => hqc5.keygen(take("the fresh HQC-5 key's seed (seed_kem)", 32)),
    encapHqc: (key) => hqc5.encapsulate(key, take("HQC-5 m || salt", 48)),
    frodo: () => frodo1344.keygen(take("FrodoKEM-1344 key's s || seedSE || z", 112)),
    encapFrodo: (key) => frodo1344.encapsulate(key, take("FrodoKEM-1344 μ || salt", 96)),
    sign: async (signer, domain, msg) => {
      if (!same(signer.fp, me.party.fp)) throw new Error("vectors: another signer");
      const { salt, k, rnd, sig } = await signAs(me, domain, msg, `${exchange} ${who}`);
      list.push(
        { "§": on, name: `${who}: signature: RSA-PSS salt`, b64: b64(salt) },
        { "§": on, name: `${who}: signature: ECDSA k`, b64: b64(be(k, 48)) },
        { "§": on, name: `${who}: signature: ML-DSA-87 rnd`, b64: b64(rnd) },
        { "§": on, name: `${who}: signature (domain ${domain}), made with the three above`, b64: b64(sig) },
      );
      return sig;
    },
    tell: (name, value) => {
      const was = told.get(name);
      if (was && !same(was, value)) throw new Error(`vectors: ${who} told two values of ${name}`);
      told.set(name, value.slice());
    },
  };
  return { v, list, told };
}

/** A tuple's fields (SPEC §3: ASCII("io/5 " || domain || 0x00), then each field after its u32be length). */
function fields(tuple: Uint8Array, domain: string): Uint8Array[] {
  const out: Uint8Array[] = [], view = new DataView(tuple.buffer, tuple.byteOffset, tuple.length);
  for (let at = `io/5 ${domain}\0`.length; at < tuple.length;) {
    const n = view.getUint32(at);
    out.push(tuple.slice(at + 4, at + 4 + n));
    at += 4 + n;
  }
  return out;
}

/** The order the file gives an exchange's values in: [the file's name, the name the code tells it by, its paragraph]. */
const FULL_VALUES: [string, string, string][] = [
  ["gateKey", "io/6 gate", ON.gate],
  ["tag(\"m1-gate\", M1 before its tag): M1's last 64 bytes", "m1-gate", ON.gate],
  ["ctx", "hs-ctx", ON.full],
  ["th2pub", "th2pub", ON.full],
  ["tag(\"m2-gate\", th2pub): in M2 after m2pub", "m2-gate", ON.gate],
  ["dhEs", "hs-root 1", ON.full],
  ["dhSe", "hs-root 2", ON.full],
  ["rsaR", "hs-root 3", ON.full],
  ["mlkemR", "hs-root 4", ON.full],
  ["rsaI", "hs-root 5", ON.full],
  ["mlkemI", "hs-root 6", ON.full],
  ["dhEe", "hs-root 7", ON.full],
  ["mlkemE", "hs-root 8", ON.full],
  ["hqcE", "hs-root 9", ON.full],
  ["tuple(\"hs-root\", th2pub, dhEs, dhSe, rsaR, mlkemR, rsaI, mlkemI, dhEe, mlkemE, hqcE)", "hs-root", ON.full],
  ["hsRoot", "io/6 handshake", ON.full],
  ["kM2", "io/6 hs m2", ON.full],
  ["th2", "th2", ON.full],
  ["the FrodoKEM secret", "hs-root2 1", ON.full],
  ["th2f", "th2f", ON.full],
  ["tuple(\"hs-root2\", th2f, the FrodoKEM secret)", "hs-root2", ON.full],
  ["root", "io/6 handshake 2", ON.full],
  ["kM3", "io/6 hs m3", ON.full],
  ["th3", "th3", ON.full],
  ["kM4", "io/6 hs m4", ON.full],
  ["next", "io/6 chain", ON.end],
  ["session", "session", ON.end],
  ["caller's sending key", "io/6 tx i2r", ON.end],
  ["responder's sending key", "io/6 tx r2i", ON.end],
];
/** The same values of a role without FrodoKEM (every role but device), where the file names them otherwise. */
const WITHOUT_FRODO: Record<string, string> = {
  "hs-root2 1": "the FrodoKEM secret: none for this role (an empty field)",
  "hs-root2": "tuple(\"hs-root2\", th2f, an empty field)",
};
const RESUMED_VALUES: [string, string, string][] = [
  ["gateKey", "io/6 gate", ON.gate],
  ["tag(\"m1-gate\", R1 before its tag): R1's last 64 bytes", "m1-gate", ON.gate],
  ["ctx", "rs-ctx", ON.resumed],
  ["thR", "rs-th", ON.resumed],
  ["tag(\"m2-gate\", thR): in R2 after r2pub", "m2-gate", ON.gate],
  ["dhEs", "rs-root 1", ON.resumed],
  ["dhSe", "rs-root 2", ON.resumed],
  ["mlkemR", "rs-root 3", ON.resumed],
  ["mlkemI", "rs-root 4", ON.resumed],
  ["dhEe", "rs-root 5", ON.resumed],
  ["mlkemE", "rs-root 6", ON.resumed],
  ["tuple(\"rs-root\", thR, dhEs, dhSe, mlkemR, mlkemI, dhEe, mlkemE)", "rs-root", ON.resumed],
  ["root", "io/6 resume", ON.resumed],
  ["kR2", "io/6 rs r2", ON.resumed],
  ["th2", "rs-th2", ON.resumed],
  ["kR3", "io/6 rs r3", ON.resumed],
  ["th3", "rs-th3", ON.resumed],
  ["kR4", "io/6 rs r4", ON.resumed],
  ["next", "io/6 chain", ON.end],
  ["session", "session", ON.end],
  ["caller's sending key", "io/6 tx i2r", ON.end],
  ["responder's sending key", "io/6 tx r2i", ON.end],
];

/** A pairing as an exchange takes it: its key as it stands, rootFp, the slot and the caller's role. */
interface Context {
  channelKey: Uint8Array;
  rootFp: Uint8Array;
  slot: Uint8Array;
  role: Role;
}
const peerOf = (p: Party) => ({ sign: p.sign.public.bytes, agree: p.agree.public.bytes });
const identityOf = (p: Party): Identity => ({ id: b64(p.id), fp: b64(p.fp), pub: publicOf(p), party: p });

/**
 * One exchange of `caller` with `box` under `pairing` at `time`, the box keeping the next key or not (a box keeps
 * none for a role other than device): what the file gives of it, and its two ends' results.
 */
async function exchange(name: string, pairing: Context, caller: Made, box: Made, resume: boolean, time: number, keep: boolean) {
  const calling = end(name, "caller", resume, caller, box.party), answering = end(name, "box", resume, box, caller.party);
  const context = { ...pairing, nowMs: time };
  const started = await InitiatorHandshake.start({ ...context, me: caller.party, peer: peerOf(box.party), resume, [VECTORS]: calling.v });
  const accepted = await ResponderHandshake.accept(started.first, { ...context, me: box.party, peer: peerOf(caller.party), resume, [VECTORS]: answering.v });
  const answer = await started.state.receive(accepted.reply);
  const { last, result: r } = await accepted.state.finish(answer, { onCommit: () => keep });
  const i = await started.state.finish(last);
  if (i.kept !== keep || r.kept !== keep || !same(i.next, r.next) || !same(i.hash, r.hash)) throw new Error("vectors: the two ends differ");

  // every value either end told, the same at both, each in the file once
  const told = new Map(calling.told);
  for (const [k, value] of answering.told) {
    if (told.has(k) && !same(told.get(k)!, value)) throw new Error(`vectors: the two ends differ on ${k}`);
    told.set(k, value);
  }
  for (const domain of ["hs-root", "hs-root2", "rs-root"]) {
    for (const [n, f] of told.has(domain) ? fields(told.get(domain)!, domain).entries() : []) if (n > 0) told.set(`${domain} ${n}`, f);
  }
  const sending = { caller: told.get("io/6 tx i2r")!, box: told.get("io/6 tx r2i")! };
  const [f1, f2, f3, f4] = resume ? ["R1", "R2", "R3", "R4"] : ["M1", "M2", "M3", "M4"], on = resume ? ON.resumed : ON.full;
  const frodo = deepRole(pairing.role), values: Entry[] = [];
  for (const [file, code, where] of resume ? RESUMED_VALUES : FULL_VALUES) {
    if (!told.has(code)) throw new Error(`vectors: nobody told ${code}`);
    if (code === "io/6 chain") values.push({ "§": on, name: `kept: ${f4}'s plaintext, one byte`, b64: b64(Uint8Array.of(keep ? 1 : 0)) });
    values.push({ "§": where, name: frodo ? file : WITHOUT_FRODO[code] ?? file, b64: b64(told.get(code)!) });
    told.delete(code);
  }
  if (told.size) throw new Error(`vectors: told and not written: ${[...told.keys()].join(", ")}`);
  const flights: Entry[] = [
    { "§": on, name: f1, by: "caller", frames: [b64(started.first)] },
    { "§": on, name: f2, by: "box", frames: accepted.reply.map(b64) },
    { "§": on, name: f3, by: "caller", frames: answer.map(b64) },
    { "§": on, name: f4, by: "box", frames: [b64(last)] },
  ];
  return { first: started.first, flights, drawn: [...calling.list, ...answering.list], values, i, r, sending };
}

/** SPEC §3's frame plaintext: flags, the data's length (u16be), the data, and zeros to the smallest size that holds it. */
function plaintext(flags: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array([256, 1024, 4096, 16384, 65503].find((n) => n >= data.length + 3)!);
  out[0] = flags;
  new DataView(out.buffer).setUint16(1, data.length);
  out.set(data, 3);
  return out;
}

/** The frames SPEC §3 cuts a message into: its JSON in parts of 16,381 bytes, each part's flags 0 but the last's (1). */
function messageFrames(message: unknown): Uint8Array[] {
  const data = utf8.encode(JSON.stringify(message)), out: Uint8Array[] = [];
  for (let at = 0; at === 0 || at < data.length; at += 16_381) out.push(plaintext(at + 16_381 >= data.length ? 1 : 0, data.subarray(at, at + 16_381)));
  return out;
}

type Who = "caller" | "box";

/**
 * Messages over a session, each sent by one end through the code's own Channel and read by the other, in the order of
 * `steps`: each frame that crossed, with the key and the count it was sealed under (`keys`: each direction's keys in
 * turn, one more after every `tuning.rekeyEvery` frames), once it has opened to the plaintext SPEC §3 gives it: the
 * frames of each message, and an acknowledgement where the reader of a message has taken 16 KiB unsaid at its end.
 */
async function converse(i: HandshakeResult, r: HandshakeResult, caller: Party, box: Party, steps: [Who, object][], keys: Record<Who, Uint8Array[]>) {
  const [a, b] = pipePair(), crossed: Record<Who, Uint8Array[]> = { caller: [], box: [] };
  const tap = (pipe: Pipe, into: Uint8Array[]): Pipe => ({ ...pipe, send: (d) => (into.push(d.slice()), pipe.send(d)) });
  const ends: Record<Who, Channel> = {
    caller: new Channel(tap(a, crossed.caller), publicOf(box), b64(box.id), i.hash, i.tx, i.rx),
    box: new Channel(tap(b, crossed.box), publicOf(caller), b64(caller.id), r.hash, r.tx, r.rx),
  };
  type Planned = { plain: Uint8Array; name: string; message?: string; taken?: number };
  const planned: Record<Who, Planned[]> = { caller: [], box: [] }, said = { caller: 0, box: 0 }, taken = { caller: 0, box: 0 }, told = { caller: 0, box: 0 };
  for (const [who, m] of steps) {
    const reader: Who = who === "caller" ? "box" : "caller", frames = messageFrames(m), n = ++said[who];
    await ends[who].send(m);
    if (JSON.stringify(await ends[reader].recv()) !== JSON.stringify(m)) throw new Error(`vectors: the ${who}'s message did not arrive as it was sent`);
    for (const [k, plain] of frames.entries()) {
      planned[who].push({ plain, name: `the ${who}'s message ${n}${frames.length > 1 ? `, its frame ${k + 1} of ${frames.length}` : ""}`, message: JSON.stringify(m) });
    }
    taken[reader] += frames.reduce((sum, f) => sum + f.length, 0);
    if (taken[reader] - told[reader] >= 16 << 10) {
      const ack = taken[reader].toLocaleString("en");
      planned[reader].push({ plain: plaintext(2, u64be(taken[reader])), name: `the ${reader}'s acknowledgement: it has taken ${ack} bytes of message frames`, taken: taken[reader] });
      told[reader] = taken[reader];
    }
  }
  ends.caller.close();
  ends.box.close();
  await Promise.all([ends.caller.ended, ends.box.ended]);
  const out: Record<Who, Entry[]> = { caller: [], box: [] };
  for (const who of ["caller", "box"] as const) {
    if (crossed[who].length !== planned[who].length) throw new Error(`vectors: the ${who} sent ${crossed[who].length} frames, where SPEC §3 has ${planned[who].length}`);
    for (const [n, ct] of crossed[who].entries()) {
      const key = keys[who][Math.floor(n / tuning.rekeyEvery)], counter = n % tuning.rekeyEvery, { plain, name, ...what } = planned[who][n];
      if (!same(await aead2Open(key, counter, new Uint8Array(0), ct), plain)) throw new Error(`vectors: the ${who}'s frame ${n} is not SPEC §3's`);
      out[who].push({ "§": n ? ON.transport : ON.hello, name, ...what, key: b64(key), counter, nonce: b64(nonce(counter)), plaintext: b64(plain), ciphertext: b64(ct) });
    }
  }
  return out;
}

const hello = (name: string): [Who, object] => ["caller", { t: "hello", name, pairing: false }];
const helloBack: [Who, object] = ["box", { t: "hello", name: "computer", pairing: false }];

async function r6Json(): Promise<string> {
  const T0 = 1_800_000_000_000, REKEY_EVERY = 2;
  const device = await makeParty("device", ON.built), box = await makeParty("box", ON.built);
  if (!isP384Point(pointOf(1n))) throw new Error("vectors: not P-384's base point");
  const pairing = { channelKey: drawn("the pairing's key", 64), rootFp: drawn("rootFp", 64), slot: device.party.id, role: "device" as const };

  const every = tuning.rekeyEvery;
  tuning.rekeyEvery = REKEY_EVERY;
  try {
    const exchanges = [];
    let key = pairing.channelKey;
    const kinds = [["full", false, true], ["resumed", true, true], ["resumed, not kept", true, false]] as const;
    for (const [n, [name, resume, keep]] of kinds.entries()) {
      const time = T0 + n * 60_000, x = await exchange(name, { ...pairing, channelKey: key }, device, box, resume, time, keep);
      const keys = { caller: [x.sending.caller], box: [x.sending.box] };
      const steps: [Who, object][] = n ? [hello("laptop"), helloBack] : [
        // the record layer, on the first session: two messages more each way, the last under the key after a rekey
        hello("laptop"),
        ["caller", { t: "ready" }],
        ["caller", { t: "vectors", text: "a message that takes a frame of 1,024 bytes: ".padEnd(300, "x") }],
        helloBack,
        ["box", { t: "vectors", n: 2 }],
        ["box", { t: "vectors", n: 3 }],
      ];
      if (n === 0) for (const who of ["caller", "box"] as const) keys[who].push(await kdf2(keys[who][0], u64be(REKEY_EVERY), "io/6 rekey", 64));
      const frames = await converse(x.i, x.r, device.party, box.party, steps, keys);
      const after = keep ? x.i.next.slice() : key;
      exchanges.push({
        "§": resume ? ON.resumed : ON.full,
        name,
        time,
        key: b64(key),
        flights: x.flights,
        drawn: x.drawn,
        values: x.values,
        hello: [frames.caller[0], frames.box[0]],
        after: [{
          "§": ON.moving,
          name: keep
            ? "the pairing's key after this call: next, at the device once the last flight has said 1 (before its hello), at the box once it reads that hello"
            : "the pairing's key after this call: the one it ran under, at both ends (the last flight says 0, and the call stands)",
          b64: b64(after),
        }],
        ...(n === 0
          ? {
            transport: [
              ...frames.caller.slice(1),
              ...frames.box.slice(1),
              ...(["caller", "box"] as const).map((who) => ({
                "§": ON.transport,
                name: `the ${who}'s sending key after its second frame: kdf2(its key, u64be(2), "io/6 rekey", 64)`,
                b64: b64(keys[who][1]),
              })),
            ],
          }
          : {}),
      });
      key = after;
    }
    return JSON.stringify({
      revision: REVISION,
      note: NOTE,
      parties: [device.listed, box.listed],
      pairing: {
        "§": ON.pairing,
        name: "the pairing: its key as the first exchange finds it, the caller's role, its slot (the device's id), and rootFp (64 bytes from the source, standing for the fingerprint of the computer's own key, which the exchange only carries)",
        key: b64(pairing.channelKey),
        role: pairing.role,
        slot: b64(pairing.slot),
        rootFp: b64(pairing.rootFp),
      },
      rekeyEvery: REKEY_EVERY,
      exchanges,
    }, null, 2) + "\n";
  } finally {
    tuning.rekeyEvery = every;
  }
}

const NOTE = [
  "Revision 6 of Io's channel (SPEC §3) as exact bytes, made by tools/vectors.ts from fixed inputs: a device's full exchange; a resumed one under",
  "the key it left; a resumed one whose next key the box does not keep; the first message each way of each (its hello); on the first",
  "session, the record layer through a rekey (rekeyEvery 2 here, 10,000 on every connection). Bytes are b64 (base64url without padding).",
  "Each entry names the paragraph of SPEC §3 it belongs to. `drawn` is what each end drew at random, given here (each is SHAKE256 of a",
  "name, which nobody needs): a fresh P-384 key as its scalar d (48 bytes, big-endian) and its point; ML-KEM-1024's as FIPS 203 draws them",
  "(d || z for a key, m for an encapsulation); HQC-5's as its specification 5.1 does (seed_kem; m || salt); FrodoKEM-1344's as ISO/IEC",
  "18033-2 Amd 2 does (s || seedSE || z; μ || salt); an RSA encapsulation's s and its OAEP seed; a signature's RSA-PSS salt, ECDSA k",
  "and ML-DSA-87 rnd, and the signature they make. Where an implementation's RSA-OAEP takes no seed from outside, it decrypts the",
  "ciphertext in the flight with the private key given and gets s; where its signatures take no salt, k or rnd, it verifies the",
  "signature given, which the flight carries sealed. `values` are what both ends work out, in order, as the code tells them; the",
  "parties' keys are test keys from the same source (RSA-4096 as PKCS#8, P-384 as d, ML-DSA-87 as its seed ξ, ML-KEM-1024 as d || z).",
].join(" ");

/**
 * What the code's own responder (channel.ts's accept) does with a first flight when its clock says `clock`, holding
 * `pairing` for `caller` (`replay`: what it remembers of first flights it took before; `resume`: whether it lets a
 * device's pairing resume now): what it sends, a close and no frame, or its answer.
 */
async function firstFlight(first: Uint8Array, pairing: Context, caller: Made, box: Made, clock: number, o: { replay?: ReplayCache; resume?: boolean } = {}) {
  const [a, b] = pipePair(), now = Date.now;
  const chain = deepRole(pairing.role) ? { resume: o.resume === true, candidate: () => Promise.resolve(), stepped: () => Promise.resolve() } : undefined;
  Date.now = () => clock;
  try {
    const taking = accept(b, { ...pairing, key: identityOf(box.party), peer: publicOf(caller.party), first, replay: o.replay ?? new ReplayCache(), chain });
    const answer = await a.next();
    if (answer) a.close(); // (the box answered: the call is given up here)
    if (await taking !== null) throw new Error("vectors: a call was taken that should not have been");
    const how = a.ended?.();
    if (!answer && !how) throw new Error("vectors: a first flight neither answered nor closed");
    return answer ? { outcome: "answered" } : { outcome: "refused", close: how };
  } finally {
    Date.now = now;
  }
}

async function r6MoreJson(): Promise<string> {
  const T0 = 1_800_000_000_000;
  const computer = await makeParty("computer", ON.built), box = await makeParty("box", ON.built);
  const visitor = await makeParty("visitor", ON.built), device = await makeParty("device", ON.built);
  const rootFp = computer.party.fp;
  const pairings = {
    console: { channelKey: drawn("the console's key", 64), rootFp, slot: computer.party.id, role: "console" as const },
    guest: { channelKey: drawn("a guest's key, from its credential", 64), rootFp, slot: drawn("a guest's slot, from its credential", 32), role: "guest" as const },
    device: { channelKey: drawn("a device's pairing's key", 64), rootFp, slot: device.party.id, role: "device" as const },
  };
  const listed = (p: Context, name: string) => ({ "§": ON.pairing, name, key: b64(p.channelKey), role: p.role, slot: b64(p.slot), rootFp: b64(p.rootFp) });
  const PAIRING = {
    console: listed(pairings.console, "the console's pairing: its key (the computer's console key), the role, the slot (the box's id: the id of rootFp, which is the fp of the computer's own key, the caller)"),
    guest: listed(pairings.guest, "a visiting box's pairing: its key and its slot (both from the credential its host made for it), the role, and rootFp (the fp of the host's computer's own key)"),
    device: listed(pairings.device, "a device's pairing: its key as it stands, the role, the slot (the device's id), and rootFp"),
  };

  // two roles but device, each in a full exchange of its own: no FrodoKEM, and a last flight that says 0
  const exchanges: Entry[] = [];
  let m1: Uint8Array = new Uint8Array(0);
  const roles = [
    ["console", "the console: the computer's own key, at its console", computer, "this computer"],
    ["guest", "a visiting box (role guest): the other box's daemon key, by the credential its host made for it", visitor, "a visiting box"],
  ] as const;
  for (const [n, [role, name, caller, called]] of roles.entries()) {
    const time = T0 + n * 60_000, x = await exchange(role, pairings[role], caller, box, false, time, false);
    if (role === "console") m1 = x.first;
    // on the console's session, a message longer than one frame, the box's acknowledgement, and its answer
    const long = { t: "vectors", text: "a message of 16,500 bytes of JSON, which takes two frames: " };
    long.text = long.text.padEnd(long.text.length + 16_500 - JSON.stringify(long).length, "x");
    if (JSON.stringify(long).length !== 16_500) throw new Error("vectors: the long message is not 16,500 bytes");
    const steps: [Who, object][] = role === "console" ? [hello(called), helloBack, ["caller", long], ["box", { t: "vectors", n: 2 }]] : [hello(called), helloBack];
    const frames = await converse(x.i, x.r, caller.party, box.party, steps, { caller: [x.sending.caller], box: [x.sending.box] });
    exchanges.push({
      "§": ON.full,
      name,
      pairing: PAIRING[role],
      caller: caller.name,
      time,
      flights: x.flights,
      drawn: x.drawn,
      values: x.values,
      hello: [frames.caller[0], frames.box[0]],
      after: [{
        "§": ON.moving,
        name: "the pairing's key after this call: the one it ran under, at both ends (a role other than device has no chain: its last flight says 0, and next is thrown away)",
        b64: b64(pairings[role].channelKey),
      }],
      ...(role === "console" ? { transport: [...frames.caller.slice(1), ...frames.box.slice(1)] } : {}),
    });
  }

  // first flights a box refuses, and the edge of the clock's window, by the code's own responder
  const changed = (flight: Uint8Array, at: number, value: number) => {
    const out = flight.slice();
    out[at] = value;
    return out;
  };
  const r1 = (await InitiatorHandshake.start({
    ...pairings.device, nowMs: T0 + 180_000, me: device.party, peer: peerOf(box.party), resume: true,
    [VECTORS]: end("refused", "caller", true, device, box.party).v,
  })).first;
  const seen = new ReplayCache();
  await firstFlight(m1, pairings.console, computer, box, T0, { replay: seen });
  const cases = [
    [ON.gate, "the console's M1 with the last byte of its tag changed", m1.length - 1, "console", T0],
    [ON.gate, "the console's M1 when the box's clock is 120,001 ms past its time", -1, "console", T0 + 120_001],
    [ON.gate, "the console's M1 when the box's clock is 120,001 ms before its time", -1, "console", T0 - 120_001],
    [ON.gate, "the console's M1 when the box's clock is 120,000 ms past its time: at the edge of the window, and answered", -1, "console", T0 + 120_000],
    [ON.gate, "the console's M1 when the box's clock is 120,000 ms before its time: at the edge of the window, and answered", -1, "console", T0 - 120_000],
    [ON.gate, "the console's M1 once more, at its time: the box answered it once (its nonce is remembered)", -1, "console", T0],
    [ON.revision, "the console's M1 with 5 for its first byte (another revision)", 0, "console", T0],
    [ON.failed, "a device's R1 when the box does not let that pairing resume now (4427 only once the gate has checked out)", -1, "device", T0 + 180_000],
    [ON.failed, "that R1 with the last byte of its tag changed, the box not letting it resume either: the gate first", r1.length - 1, "device", T0 + 180_000],
  ] as const;
  const gate: Entry[] = [];
  for (const [n, [on, name, at, under, clock]] of cases.entries()) {
    const flight = under === "console" ? m1 : r1, sent = at < 0 ? flight : changed(flight, at, at === 0 ? 5 : flight[at] ^ 1);
    const caller = under === "console" ? computer : device;
    const said = await firstFlight(sent, pairings[under], caller, box, clock, n === 5 ? { replay: seen } : {});
    gate.push({ "§": on, name, pairing: PAIRING[under], caller: caller.name, clock, frames: [b64(sent)], ...said });
  }

  return JSON.stringify({ revision: REVISION, note: NOTE_MORE, parties: [computer.listed, box.listed, visitor.listed, device.listed], exchanges, gate }, null, 2) + "\n";
}

const NOTE_MORE = [
  "More of revision 6 of Io's channel (SPEC §3) as exact bytes, made by tools/vectors.ts from fixed inputs and read as test/vectors/r6-channel.json",
  "is: bytes are b64 (base64url without padding), and `drawn` is what each end drew at random, given here (each is SHAKE256 of a name,",
  "which nobody needs), each as its algorithm takes it: a fresh P-384 key as its scalar d (48 bytes, big-endian) and its point;",
  "ML-KEM-1024's as FIPS 203 draws them (d || z for a key, m for an encapsulation); HQC-5's as its specification 5.1 does (seed_kem;",
  "m || salt); an RSA encapsulation's s and its OAEP seed (RFC 8017); a signature's RSA-PSS salt, ECDSA k (its nonce; an s above half",
  "the group's order is written as the order less s) and ML-DSA-87 rnd (FIPS 204, with an empty context), and the signature they make.",
  "The parties' keys are test keys from the same source (RSA-4096 as PKCS#8, P-384 as d, ML-DSA-87 as its seed ξ, ML-KEM-1024 as d || z).",
  "`exchanges`: the full exchange of two roles but device, the console (the",
  "computer's own key at its console; its slot is the box's id) and a visiting box (role guest; its slot and key are the credential its",
  "host made), each under its own pairing, with no FrodoKEM, a last flight that says 0, and the pairing's key the same after it; on the",
  "console's session, after the hellos, a message of 16,500 bytes of JSON in two frames, the box's acknowledgement (it has taken 16 KiB",
  "unsaid at the end of that message) and the box's next message. rekeyEvery is 10,000 here, as on every connection: no key moves.",
  "`gate`: first flights as the exchange's own responder takes them (`accept` in src/core/channel.ts, called alone), each to a",
  "responder that has taken no nonce before, but for the one whose name says it answered that flight once; each with the pairing it",
  "holds for that caller, its clock (ms) and the flight's frames, and what it sends: `refused`, a close (`code`, and a `reason`, which",
  "is a hint for a log, read by no caller) and no frame; or `answered`: the gate checked out and it answered (its answer is not given).",
  "A running box puts its own gate before that responder (SPEC §3 The gate), and sends what is here but for the flights refused with",
  "4401 or 4426: those, the one of another revision among them, it closes with 4401 and no reason at the computer's own socket, and",
  "through a relay it answers none of them and does not take the dial; no box sends 4426. Of the refused flights' callers nothing drawn is",
  "given: a box uses none of it before it refuses. rootFp is the fp of the party `computer` (the computer's own key); `box`",
  "and `device` are the same keys as in r6-channel.json. Not here: the role `pair` (which a box still takes and no caller uses,",
  "SPEC §15), a resumed exchange's refusal of its reply, and what a caller refuses of a box's flights.",
].join(" ");

// ---------------------------------------------------------------------------------------------------------------

// Each part of Io whose formats are published has its own file here, made by its own module (vectors_*.ts).
const FILES: Record<string, () => Promise<string>> = { "io.json": ioJson, "r6-channel.json": r6Json, "r6-channel-more.json": r6MoreJson, ...RECORDS, ...DOOR, ...SETUP };
type Name = string;
/** The files, in the order they are made. */
export const NAMES = Object.keys(FILES);
const fileOf = (name: Name) => new URL(`../test/vectors/${name}`, import.meta.url);

/** Where the file and what the code makes now part: "" where they do not. */
export async function differs(name: Name): Promise<string> {
  const [kept, made] = [(await Deno.readTextFile(fileOf(name))).split("\n"), (await FILES[name]()).split("\n")];
  const at = kept.findIndex((line, n) => line !== made[n]);
  return at < 0 && kept.length === made.length ? "" : `test/vectors/${name}, line ${at < 0 ? kept.length : at + 1}`;
}

if (import.meta.main) {
  for (const name of NAMES) {
    if (Deno.args[0] === "--write") await Deno.writeTextFile(fileOf(name), await FILES[name]());
    else {
      const where = await differs(name);
      if (where) throw new Error(`the vectors differ from what the code makes: ${where}`);
      console.log(`test/vectors/${name} verified`);
    }
  }
}
