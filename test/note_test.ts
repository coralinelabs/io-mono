import { assert, assertEquals, assertRejects } from "./assert.ts";
import { deviceLabel } from "../src/core/channel.ts";
import {
  decodeLetNote,
  decodeRecoveryCode,
  derivePairKeys,
  encodeLetNote,
  encodeRecoveryCode,
  encodeTuple,
  fromB64u,
  generateRecoverySeed,
  LET_PREFIX,
  type LetNote,
  recoverySlhSeed,
  toB64u,
  u64be,
} from "../src/core/note.ts";
import { same, SIZE } from "../src/core/suite.ts";

function assertThrows(fn: () => unknown, match?: string): void {
  let threw = false;
  try {
    fn();
  } catch (e) {
    threw = true;
    if (match && !String((e as Error).message).includes(match)) throw e;
  }
  assert(threw, match ? `expected throw matching ${JSON.stringify(match)}` : "expected throw");
}

const enc = new TextEncoder();

Deno.test("note: canonical base64url roundtrip and strict rejection", () => {
  for (const len of [0, 1, 2, 3, 4, 32, 3201, 20000]) {
    const raw = new Uint8Array(len);
    for (let i = 0; i < len; i++) raw[i] = (i * 37 + 11) & 0xff;
    const s = toB64u(raw);
    assert(!s.includes("=") && !s.includes("+") && !s.includes("/"));
    assert(same(fromB64u(s, len), raw), `len ${len}`);
  }
  for (const bad of ["QQ==", "A+B", "A/B", "QQ Q", " QQ", "QQ ", "A", "AAAAA"]) {
    assertThrows(() => fromB64u(bad));
  }
  // 2 chars encode 1 byte: low 4 bits of char2 MUST be 0 (A=0 valid, B=1/C=2/D=3/E=4 non-canonical).
  assert(same(fromB64u("AA"), Uint8Array.of(0)));
  for (const bad of ["AB", "AC", "AD", "AE", "AP"]) assertThrows(() => fromB64u(bad), "non-canonical");
  // 3 chars encode 2 bytes: low 2 bits of char3 MUST be 0 (g=32=0b100000 valid, B=1/C=2/D=3 non-canonical).
  assert(same(fromB64u("AAg"), Uint8Array.of(0, 8)));
  for (const bad of ["AAB", "AAC", "AAD"]) assertThrows(() => fromB64u(bad), "non-canonical");
  assertThrows(() => fromB64u(toB64u(Uint8Array.of(1, 2, 3, 4)), 3));
  assertThrows(() => fromB64u(toB64u(Uint8Array.of(1, 2, 3, 4)), 5));
});

Deno.test("note: u64be encoding and bounds", () => {
  assertEquals(Array.from(u64be(0)), [0, 0, 0, 0, 0, 0, 0, 0]);
  assertEquals(Array.from(u64be(1)), [0, 0, 0, 0, 0, 0, 0, 1]);
  assertEquals(Array.from(u64be(256)), [0, 0, 0, 0, 0, 0, 1, 0]);
  assertEquals(Array.from(u64be(Number.MAX_SAFE_INTEGER)), [0, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  assertEquals(Array.from(u64be(0xffff_ffff_ffff_ffffn)), [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, -1n, 1n << 64n]) {
    assertThrows(() => u64be(bad));
  }
});

Deno.test("note: encodeTuple domain prefix and collision resistance", () => {
  const t = encodeTuple("test domain", Uint8Array.of(0x41, 0x42));
  const head = enc.encode("io/5 test domain\0");
  assert(same(t.subarray(0, head.length), head));
  assertEquals(Array.from(t.subarray(head.length)), [0, 0, 0, 2, 0x41, 0x42]);
  assert(!same(encodeTuple("x", Uint8Array.of(1), Uint8Array.of(2, 3)), encodeTuple("x", Uint8Array.of(1, 2), Uint8Array.of(3))));
  assert(!same(encodeTuple("a", Uint8Array.of(1)), encodeTuple("b", Uint8Array.of(1))));
  for (const bad of ["", " lead", "trail ", "two  spaces", "bad\0dom", "bad\ndom"]) {
    assertThrows(() => encodeTuple(bad));
  }
});

Deno.test("note: derivePairKeys isolates channel and door keys and binds all context fields", async () => {
  const token = crypto.getRandomValues(new Uint8Array(32));
  const rootFp = crypto.getRandomValues(new Uint8Array(64));
  const devFp = crypto.getRandomValues(new Uint8Array(64));
  const eid = crypto.getRandomValues(new Uint8Array(16));
  const tokenSnap = token.slice();

  const a = await derivePairKeys(token, rootFp, devFp, eid);
  const b = await derivePairKeys(token, rootFp, devFp, eid);
  assertEquals(a.channel.length, 64);
  assertEquals(a.door.length, 64);
  assert(!same(a.channel, a.door), "C and D must be independent");
  assert(same(a.channel, b.channel) && same(a.door, b.door));
  assert(same(token, tokenSnap), "caller token not mutated");

  const flip = (x: Uint8Array) => {
    const c = x.slice();
    c[0] ^= 1;
    return c;
  };
  for (const other of [
    await derivePairKeys(flip(token), rootFp, devFp, eid),
    await derivePairKeys(token, flip(rootFp), devFp, eid),
    await derivePairKeys(token, rootFp, flip(devFp), eid),
    await derivePairKeys(token, rootFp, devFp, flip(eid)),
  ]) {
    assert(!same(a.channel, other.channel) && !same(a.door, other.door));
  }

  await assertRejects(() => derivePairKeys(new Uint8Array(31), rootFp, devFp, eid));
  await assertRejects(() => derivePairKeys(token, new Uint8Array(63), devFp, eid));
  await assertRejects(() => derivePairKeys(token, rootFp, new Uint8Array(63), eid));
  await assertRejects(() => derivePairKeys(token, rootFp, devFp, new Uint8Array(15)));
});

Deno.test("note: Crockford Base32 recovery code roundtrip, aliases in body and checksum, and strict rejection", async () => {
  for (const seed of [new Uint8Array(32), new Uint8Array(32).fill(0xff), generateRecoverySeed()]) {
    const code = await encodeRecoveryCode(seed);
    assert(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){13}$/.test(code), code);
    assert(same(await decodeRecoveryCode(code), seed));
    // Lowercase, spaces, no hyphens, and Crockford aliases (I/l -> 1, O/o -> 0) everywhere including checksum.
    const raw = code.replaceAll("-", "");
    const aliased = raw.toLowerCase().replaceAll("0", "o").replaceAll("1", "l");
    assert(same(await decodeRecoveryCode(`  ${aliased.slice(0, 20)} ${aliased.slice(20)}  `), seed));
    const aliased2 = raw.replaceAll("0", "O").replaceAll("1", "I");
    assert(same(await decodeRecoveryCode(aliased2), seed));
  }
  // Explicitly find a seed whose checksum contains '0' or '1' to ensure alias mapping works in the checksum slice.
  for (let i = 0; i < 64; i++) {
    const sd = new Uint8Array(32);
    sd[0] = i;
    const code = await encodeRecoveryCode(sd);
    const tail = code.slice(-4);
    if (tail.includes("0") || tail.includes("1")) {
      const mod = code.slice(0, -4) + tail.replaceAll("0", "O").replaceAll("1", "I");
      assert(same(await decodeRecoveryCode(mod), sd));
      break;
    }
  }
  const code = await encodeRecoveryCode(generateRecoverySeed());
  const flat = code.replaceAll("-", "");
  await assertRejects(() => decodeRecoveryCode(flat.slice(0, 55)));
  await assertRejects(() => decodeRecoveryCode("U" + flat.slice(1)));
  for (const pos of [0, 25, 55]) {
    const alt = flat[pos] === "A" ? "B" : "A";
    await assertRejects(() => decodeRecoveryCode(flat.slice(0, pos) + alt + flat.slice(pos + 1)), "checksum");
  }
  // Non-zero trailing pad bits in 52nd char (index 51): all-zero seed has char 51 = '0', flip to '1' (low bit set).
  const zeroCode = (await encodeRecoveryCode(new Uint8Array(32))).replaceAll("-", "");
  await assertRejects(() => decodeRecoveryCode(zeroCode.slice(0, 51) + "1" + zeroCode.slice(52)), "padding");
  // No letter of another alphabet passes for one of these, though upper case makes it one: ı (U+0131) an I, ſ (U+017F)
  // an S. The seed's first ten bits are S and 1.
  const lettered = new Uint8Array(32);
  lettered.set([0xc8, 0x40]);
  const letteredCode = await encodeRecoveryCode(lettered);
  assert(letteredCode.startsWith("S1") && same(await decodeRecoveryCode("sI" + letteredCode.slice(2)), lettered), letteredCode);
  for (const other of ["ſ1", "Sı"]) await assertRejects(() => decodeRecoveryCode(other + letteredCode.slice(2)), "character");

  const s1 = await recoverySlhSeed(new Uint8Array(32), "https://example.test", "alice");
  const s2 = await recoverySlhSeed(new Uint8Array(32), "https://example.test", "bob");
  assertEquals(s1.length, SIZE.slhSeed);
  assert(!same(s1, s2));
});

Deno.test("note: io-let5 pure-data note canonical roundtrip and validation", () => {
  const mk = (): LetNote => ({
    target: "alice.example.test",
    requestId: crypto.getRandomValues(new Uint8Array(16)),
    expires: 1_800_000_000_000,
    label: "Firefox on laptop",
    public: {
      sign: crypto.getRandomValues(new Uint8Array(SIZE.signSet)),
      agree: crypto.getRandomValues(new Uint8Array(SIZE.agreeSet)),
    },
    token: crypto.getRandomValues(new Uint8Array(32)),
  });
  const n = mk();
  const text = encodeLetNote(n);
  assert(text.startsWith(LET_PREFIX));
  const got = decodeLetNote(`  \n${text}\t `, n.expires - 1);
  assertEquals(got.target, n.target);
  assertEquals(got.expires, n.expires);
  assertEquals(got.label, n.label);
  assert(same(got.requestId, n.requestId));
  assert(same(got.public.sign, n.public.sign));
  assert(same(got.public.agree, n.public.agree));
  assert(same(got.token, n.token));

  assertThrows(() => decodeLetNote(text, n.expires), "expired");
  assertThrows(() => decodeLetNote(text, n.expires + 1), "expired");
  assertThrows(() => decodeLetNote("io-let4." + text.slice(LET_PREFIX.length)), "prefix");
  assertThrows(() => decodeLetNote(LET_PREFIX + "A".repeat(16_384)), "large");

  // Extra JSON key or reordered keys rejected.
  const rawJson = new TextDecoder().decode(fromB64u(text.slice(LET_PREFIX.length)));
  const extra = rawJson.slice(0, -1) + `,"extra":1}`;
  assertThrows(() => decodeLetNote(LET_PREFIX + toB64u(enc.encode(extra))));
  const parsed = JSON.parse(rawJson);
  const reordered = JSON.stringify({
    token: parsed.token,
    target: parsed.target,
    requestId: parsed.requestId,
    expires: parsed.expires,
    label: parsed.label,
    public: parsed.public,
  });
  assertThrows(() => decodeLetNote(LET_PREFIX + toB64u(enc.encode(reordered))), "non-canonical");

  assertThrows(() => encodeLetNote({ ...mk(), target: "Alice.example.test" }));
  assertThrows(() => encodeLetNote({ ...mk(), label: "bad\nline" }));
  // A label is 1 to 80 UTF-16 code units, as every maker makes one (deviceLabel): whatever a device is called, in any
  // script and from a setup note's longest name, its label is taken, and nothing longer is.
  for (const name of ["\u00e9".repeat(41), "\u96fb".repeat(27), "\u00e9".repeat(80), "\u{1f4f1}".repeat(41), "x".repeat(81)]) {
    const label = deviceLabel(name);
    assertEquals(decodeLetNote(encodeLetNote({ ...mk(), label })).label, label, `${name.length} code units`);
  }
  assertEquals(deviceLabel("\u{1f4f1}".repeat(41)).length, 80, "cut before the character that would pass the 80");
  assertThrows(() => encodeLetNote({ ...mk(), label: "\u00e9".repeat(81) }), "label length");
  assertThrows(() => encodeLetNote({ ...mk(), label: "\u{1f4f1}".repeat(40) + "x" }), "label length");
  // Half of a surrogate pair is no text (\u00a71): a label that holds one, escaped in the note's JSON, is refused (a device
  // would be named "device" by it)
  for (const label of ["phone \ud83d", "\udcf1 phone", "\ud83d"]) {
    assertThrows(() => encodeLetNote({ ...mk(), label }), "invalid label");
    assertThrows(() => decodeLetNote(LET_PREFIX + toB64u(enc.encode(JSON.stringify({ ...JSON.parse(rawJson), label })))), "invalid label");
  }
  assertThrows(() => encodeLetNote({ ...mk(), token: new Uint8Array(16) }));
  assertThrows(() => encodeLetNote({ ...mk(), public: { sign: new Uint8Array(10), agree: new Uint8Array(SIZE.agreeSet) } }));
});
