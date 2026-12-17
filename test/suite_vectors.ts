// The vectors of revision 5's primitives (src/core/suite.ts): made by `makeVectors`, written to test/vectors/suite.json
// by running this file, and held by `checkVectors`, which runs alike in Deno (test/suite_test.ts) and in a browser
// (test/suite_page.ts). The keys in the file are test keys, made for it.
//
//   DENO_DIR=… deno run --allow-write=test/vectors test/suite_vectors.ts
import { b64, unb64, utf8 } from "../src/core/bytes.ts";
import * as S from "../src/core/suite.ts";

export interface Vectors {
  note: string;
  hash2: { x: string; out: string }[];
  kdf2: { key: string; input: string; label: string; n: number; out: string }[];
  mac2: { key: string; m: string; out: string }[];
  nonce: { n: string; out: string }[];
  aead2: { key: string; n: string; ad: string; pt: string; c: string }[];
  aead2Broken: { key: string; n: string; ad: string; c: string; why: string }[];
  party: S.StoredParty;
  fp: string;
  id: string;
  code: string;
  signatures: { domain: string; m: string; sig: string; agreeHash?: string; ok: boolean; why: string }[];
  signSets: { set: string; ok: boolean; why: string }[];
  agreeSets: { set: string; ok: boolean; why: string }[];
  dh: { peer: string; out: string | null; why: string }[];
  rsa: { ct: string; s: string }[];
  mlkem: { ct: string; s: string }[];
  codes: { text: string; out: string }[];
}

const N = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
const big = (b: Uint8Array) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
const be = (v: bigint, len: number) => Uint8Array.from({ length: len }, (_, i) => Number((v >> BigInt(8 * (len - 1 - i))) & 0xffn));
const seq = (n: number, from = 0) => Uint8Array.from({ length: n }, (_, i) => (from + i * 7) & 0xff);
const flip = (b: Uint8Array, at: number, bit = 1) => {
  const c = new Uint8Array(b);
  c[at < 0 ? c.length + at : at] ^= bit;
  return c;
};

/** New vectors: new test keys every time (RSA keys are never made from a seed), the same constructions. */
export async function makeVectors(): Promise<Vectors> {
  const { party, stored } = await S.makeStoredParty();
  const other = await S.makeParty();
  const agreeHash = await S.hash2(party.agree.public.bytes);

  const hash2 = [];
  for (const x of [new Uint8Array(0), utf8.encode("abc"), seq(200)]) hash2.push({ x: b64(x), out: b64(await S.hash2(x)) });
  const kdf2 = [];
  for (const [key, input, label, n] of [[seq(64), new Uint8Array(0), "io/5 id", 32], [seq(64, 3), seq(64, 9), "io/5 mix", 128], [new Uint8Array(0), seq(10), "", 200], [seq(32), seq(1), "io/5 transport", 64]] as const) {
    kdf2.push({ key: b64(key), input: b64(input), label, n, out: b64(await S.kdf2(key, input, label, n)) });
  }
  const mac2 = [];
  for (const msg of [new Uint8Array(0), seq(194)]) mac2.push({ key: b64(seq(64, 5)), m: b64(msg), out: b64(await S.mac2(seq(64, 5), msg)) });
  const nonce = ["0", "1", "258", "18446744073709551615"].map((n) => ({ n, out: b64(S.nonce(BigInt(n))) }));
  const aead2 = [], aead2Broken = [];
  for (const [n, ad, pt] of [["0", new Uint8Array(0), new Uint8Array(0)], ["1", seq(64), seq(256)], ["18446744073709551615", seq(3), seq(1)]] as const) {
    const key = seq(64, 11), c = await S.aead2Seal(key, BigInt(n), ad, pt);
    aead2.push({ key: b64(key), n, ad: b64(ad), pt: b64(pt), c: b64(c) });
  }
  {
    const key = seq(64, 11), ad = seq(4), pt = seq(40), c = await S.aead2Seal(key, 7n, ad, pt);
    aead2Broken.push({ key: b64(key), n: "7", ad: b64(ad), c: b64(flip(c, -1)), why: "AES-GCM's tag, one bit" });
    aead2Broken.push({ key: b64(key), n: "7", ad: b64(ad), c: b64(flip(c, 0)), why: "a ciphertext bit" });
    aead2Broken.push({ key: b64(key), n: "8", ad: b64(ad), c: b64(c), why: "another count" });
    aead2Broken.push({ key: b64(key), n: "7", ad: b64(flip(ad, 0)), c: b64(c), why: "other additional data" });
    aead2Broken.push({ key: b64(key), n: "7", ad: b64(ad), c: b64(c.subarray(0, 31)), why: "shorter than two tags" });
    aead2Broken.push({ key: b64(key), n: "7", ad: b64(ad), c: b64(await innerBroken(key, 7n, ad, pt)), why: "ChaCha20-Poly1305's tag, one bit, under a good outer tag" });
  }

  const domain = "statement", msg = utf8.encode("boxId\nbox\nhello"), good = await S.sign(party, domain, msg);
  const mm = await S.signedBytes(domain, party.fp, msg);
  // the same M' signed by the other party's keys, part by part
  const otherRsa = new Uint8Array(await crypto.subtle.sign({ name: "RSA-PSS", saltLength: 64 }, other.sign.rsa, mm as BufferSource));
  const otherEc = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-384" }, other.sign.p384, mm as BufferSource));
  const otherDsa = (await S.sign(other, domain, msg)).subarray(608); // (over the other's own M': refused all the same)
  const part = (at: number, bytes: Uint8Array) => {
    const c = new Uint8Array(good);
    c.set(bytes, at);
    return c;
  };
  const sHigh = part(560, be(N - big(good.subarray(560, 608)), 48));
  const signatures = [
    { domain, m: b64(msg), sig: b64(good), ok: true, why: "good" },
    { domain: "secret", m: b64(msg), sig: b64(good), ok: false, why: "another domain" },
    { domain, m: b64(flip(msg, 0)), sig: b64(good), ok: false, why: "another message" },
    { domain, m: b64(msg), sig: b64(good), agreeHash: b64(await S.hash2(other.agree.public.bytes)), ok: false, why: "another agree set" },
    { domain, m: b64(msg), sig: b64(sHigh), ok: false, why: "ECDSA's s above half the order (the same signature's other spelling)" },
    { domain, m: b64(msg), sig: b64(part(0, otherRsa)), ok: false, why: "RSA part from another key" },
    { domain, m: b64(msg), sig: b64(part(512, otherEc)), ok: false, why: "ECDSA part from another key" },
    { domain, m: b64(msg), sig: b64(part(608, otherDsa)), ok: false, why: "ML-DSA part from another key" },
    { domain, m: b64(msg), sig: b64(part(0, party.sign.public.rsa)), ok: false, why: "RSA part equal to the modulus" },
    { domain, m: b64(msg), sig: b64(part(512, new Uint8Array(48))), ok: false, why: "r = 0" },
    { domain, m: b64(msg), sig: b64(part(560, new Uint8Array(48))), ok: false, why: "s = 0" },
    { domain, m: b64(msg), sig: b64(part(512, be(N, 48))), ok: false, why: "r = n" },
    { domain, m: b64(msg), sig: b64(good.subarray(0, 5234)), ok: false, why: "one byte short" },
    { domain, m: b64(msg), sig: b64(flip(good, 5000)), ok: false, why: "a bit of ML-DSA's part" },
  ];

  const sset = party.sign.public.bytes, aset = party.agree.public.bytes;
  const at = (b: Uint8Array, i: number, v: Uint8Array) => {
    const c = new Uint8Array(b);
    c.set(v, i);
    return c;
  };
  const shared = (b: Uint8Array) => [
    { set: b64(b), ok: true, why: "good" },
    { set: b64(flip(b, 511)), ok: false, why: "an even modulus" },
    { set: b64(flip(b, 0, 0x80)), ok: false, why: "a modulus without its highest bit (short)" },
    { set: b64(flip(b, 608)), ok: false, why: "a point off the curve" },
    { set: b64(at(b, 512, Uint8Array.of(2))), ok: false, why: "a point not written 0x04" },
    { set: b64(at(b, 513, new Uint8Array(48).fill(0xff))), ok: false, why: "x not below the prime" },
    { set: b64(at(b, 513, new Uint8Array(96))), ok: false, why: "(0, 0)" },
    { set: b64(b.subarray(1)), ok: false, why: "one byte short" },
    { set: b64(Uint8Array.of(...b, 0)), ok: false, why: "one byte long" },
  ];
  const signSets = shared(sset);
  const agreeSets = [...shared(aset), { set: b64(at(aset, 609, Uint8Array.of(0x01, 0xfd, 0xff))), ok: false, why: "ML-KEM numbers not below q (3,329 and 4,095, the first two)" }, {
    set: b64(at(aset, 609 + 1533, Uint8Array.of(0x01, 0x0d, 0x00))), ok: false, why: "an ML-KEM number equal to q (3,329, the next to last)",
  }];

  const peer = await S.freshP384();
  const dh = [
    { peer: b64(peer.public), out: b64(await S.dh(party.agree.p384, peer.public)), why: "good" },
    { peer: b64(flip(peer.public, -1)), out: null, why: "off the curve" },
    { peer: b64(new Uint8Array(97)), out: null, why: "zeros" },
    { peer: b64(peer.public.subarray(0, 49)), out: null, why: "compressed length" },
  ];
  const r = await S.encapRsa(party.agree.public.rsa), l = await S.encapMlKem(party.agree.public.mlkem);
  const codes = [
    { text: "12345 67890 12345 67890 12345 67890 12345 67890", out: "12345 67890 12345 67890 12345 67890 12345 67890" },
    { text: "1234567890-1234567890\t12345\r\n6789012345-67890", out: "12345 67890 12345 67890 12345 67890 12345 67890" },
    { text: "1234567890123456789012345678901234567890 ", out: "12345 67890 12345 67890 12345 67890 12345 67890" },
    { text: "12345 67890 12345 67890 12345 67890 12345 6789", out: "" },
    { text: "12345 67890 12345 67890 12345 67890 12345 678901", out: "" },
    { text: "12345.67890 12345 67890 12345 67890 12345 67890", out: "" },
    { text: "１2345 67890 12345 67890 12345 67890 12345 67890", out: "" },
    { text: "12345–67890 12345 67890 12345 67890 12345 67890", out: "" },
  ];

  return {
    note: "Revision 5's primitives (SPEC §2). Test keys, made for this file by test/suite_vectors.ts; held by checkVectors there.",
    hash2,
    kdf2,
    mac2,
    nonce,
    aead2,
    aead2Broken,
    party: stored,
    fp: b64(party.fp),
    id: b64(party.id),
    code: await S.code(party.fp),
    signatures: signatures.map((x) => x.agreeHash ? x : { ...x, agreeHash: b64(agreeHash) }),
    signSets,
    agreeSets,
    dh,
    rsa: [{ ct: b64(r.ct), s: b64(r.s) }],
    mlkem: [{ ct: b64(l.ct), s: b64(l.s) }],
    codes,
  };
}

/** A box whose outer tag holds and whose inner tag has one bit flipped: made from the two ciphers directly. */
export async function innerBroken(key: Uint8Array, n: bigint, ad: Uint8Array, pt: Uint8Array): Promise<Uint8Array> {
  const { chacha20poly1305 } = await import("@noble/ciphers/chacha.js");
  const iv = S.nonce(n), inner = flip(chacha20poly1305(key.subarray(0, 32), iv, ad).encrypt(pt), -1);
  const k = await crypto.subtle.importKey("raw", key.subarray(32) as BufferSource, "AES-GCM", false, ["encrypt"]);
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: ad as BufferSource }, k, inner as BufferSource));
}

/** Every value of the file made again and compared; the list of what failed (empty: all held). */
export async function checkVectors(v: Vectors): Promise<string[]> {
  const bad: string[] = [];
  const expect = (what: string, cond: boolean) => cond || bad.push(what);
  const eq = (a: Uint8Array, b: string) => b64(a) === b;
  const fails = async (f: () => Promise<unknown>) => {
    try {
      await f();
      return false;
    } catch {
      return true;
    }
  };
  for (const x of v.hash2) expect(`hash2 ${x.x.slice(0, 12)}`, eq(await S.hash2(unb64(x.x)), x.out));
  for (const x of v.kdf2) expect(`kdf2 ${x.label} ${x.n}`, eq(await S.kdf2(unb64(x.key), unb64(x.input), x.label, x.n), x.out));
  for (const x of v.mac2) expect(`mac2 ${x.m.length}`, eq(await S.mac2(unb64(x.key), unb64(x.m)), x.out));
  for (const x of v.nonce) expect(`nonce ${x.n}`, eq(S.nonce(BigInt(x.n)), x.out));
  for (const x of v.aead2) {
    expect(`aead2 seal ${x.n}`, eq(await S.aead2Seal(unb64(x.key), BigInt(x.n), unb64(x.ad), unb64(x.pt)), x.c));
    expect(`aead2 open ${x.n}`, eq(await S.aead2Open(unb64(x.key), BigInt(x.n), unb64(x.ad), unb64(x.c)), x.pt));
  }
  for (const x of v.aead2Broken) expect(`aead2 refuses: ${x.why}`, await fails(() => S.aead2Open(unb64(x.key), BigInt(x.n), unb64(x.ad), unb64(x.c))));

  const wrapping = await S.makeWrapping();
  const party = await S.loadParty(v.party, { wrapping });
  expect("fp", eq(party.fp, v.fp));
  expect("fp from the sign set and the agree set's hash", eq(await S.fp(party.sign.public.bytes, await S.hash2(party.agree.public.bytes)), v.fp));
  expect("id", eq(party.id, v.id) && eq(S.id(party.fp), v.id));
  expect("code", await S.code(party.fp) === v.code);
  const sset = party.sign.public.bytes;
  for (const x of v.signatures) {
    expect(`signature: ${x.why}`, await S.verify(sset, unb64(x.agreeHash!), x.domain, unb64(x.m), unb64(x.sig)) === x.ok);
  }
  const mine = await S.sign(party, "statement", utf8.encode("made here"));
  expect("a signature made here", await S.verify(sset, await S.hash2(party.agree.public.bytes), "statement", utf8.encode("made here"), mine));
  const parses = (f: () => unknown) => {
    try {
      f();
      return true;
    } catch {
      return false;
    }
  };
  for (const x of v.signSets) expect(`sign set: ${x.why}`, parses(() => S.parseSignSet(unb64(x.set))) === x.ok);
  for (const x of v.agreeSets) expect(`agree set: ${x.why}`, parses(() => S.parseAgreeSet(unb64(x.set))) === x.ok);
  for (const x of v.dh) {
    if (x.out === null) expect(`dh refuses: ${x.why}`, await fails(() => S.dh(party.agree.p384, unb64(x.peer))));
    else expect(`dh: ${x.why}`, eq(await S.dh(party.agree.p384, unb64(x.peer)), x.out));
  }
  for (const x of v.rsa) expect("RSA-OAEP decap", eq(await S.decapRsa(party.agree.rsa, unb64(x.ct)), x.s));
  for (const x of v.mlkem) expect("ML-KEM-1024 decap", eq(await S.decapMlKem(party.agree.mlkem, unb64(x.ct)), x.s));
  for (const x of v.codes) expect(`typed code ${JSON.stringify(x.text)}`, S.readCode(x.text) === x.out);
  // and the round trips this runtime makes itself
  const fresh = await S.freshMlKem(), e = await S.encapMlKem(fresh.public);
  expect("fresh ML-KEM-1024 round trip", S.same(await S.decapMlKem(fresh.private, e.ct), e.s));
  const r = await S.encapRsa(party.agree.public.rsa);
  expect("RSA-OAEP round trip", S.same(await S.decapRsa(party.agree.rsa, r.ct), r.s));
  const wad = utf8.encode("io/5 vec-wrap"), w = await S.wrap(wrapping, utf8.encode("kept"), wad);
  expect("wrap round trip", new TextDecoder().decode(await S.unwrap(wrapping, w, wad)) === "kept" && w.length === 4 + 28);
  return bad;
}

if (import.meta.main && "Deno" in globalThis) {
  const v = await makeVectors();
  const out = new URL("./vectors/suite.json", import.meta.url);
  await Deno.writeTextFile(out, JSON.stringify(v, null, 1) + "\n");
  console.log(`wrote ${out.pathname}; checked: ${JSON.stringify(await checkVectors(v))}`);
}
