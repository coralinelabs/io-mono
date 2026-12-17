// HQC-5 (src/core/hqc/) held to the HQC team's own known-answer files for specification 5.1, to that specification's
// pseudo-code written out plainly here, and to what the channel needs of it beyond both (SPEC §3): a ciphertext
// with any one bit changed opens without an error to another secret, a key or ciphertext of a wrong length is
// refused, and bytes that came from nobody neither break anything nor take long.
//
// The files under test/vectors/hqc-5/ are the HQC team's, byte for byte: from their reference package 5.1.0
// (https://pqc-hqc.org names https://gitlab.com/pqc-hqc/hqc; tag v5.1.0, commit
// 06567ccbad10580d78dd7863b15d23f41076d57f; the archive hqc-v5.1.0.tar.gz of 2026-12-01 has the SHA-256
// 66fa3238403dc45bf3b63d097c05d307407d6bf5655582d536ced4c2a0464c7f, and its software is in the public domain):
//   kats/ref/hqc-5/PQCkemKAT_32.rsp      100 key pairs, ciphertexts and shared secrets (the same file as kats/x86_64/avx256's)
//   kats/ref/hqc-5/intermediates_values  one of them with every value on the way
//   kats/rs/hqc-5/rs.tv                  800 words of the Reed-Solomon code, most of them damaged, with what decoding makes of each
import { Buffer } from "node:buffer";
import { Keccak, sha3_256, sha3_512, shake256 } from "@noble/hashes/sha3.js";
import { assert, assertEquals } from "./assert.ts";
import { hex, sha256, unhex } from "../src/core/bytes.ts";
import { CODE_WORDS, COPIES, correct, decode, encode, GENERATOR, gfInverse, gfMul, K, locator, N1, positions, rmDecode, rmEncode, rsDecode, rsEncode, syndromes, T } from "../src/core/hqc/code.ts";
import { clmul16, mul, N, N_BYTES, N_WORDS, unwords, words } from "../src/core/hqc/gf2x.ts";
import { CIPHERTEXT, type Drawn, fixedWeight, fixedWeight$, hqc5, modN, PUBLIC_KEY, sampleVect, SECRET_KEY, SHARED_SECRET, xof } from "../src/core/hqc/hqc5.ts";
import type { Done, Job } from "./hqc_worker.ts";

const file = (name: string) => Deno.readTextFile(new URL(`./vectors/hqc-5/${name}`, import.meta.url));
const CODE_BYTES = CODE_WORDS * 4;
/** A vector's bytes (all of them, or the first `length`), in hex. */
const vec = (v: Uint32Array, length = N_BYTES): string => {
  const out = new Uint8Array(length);
  unwords(out, 0, v, length);
  return hex(out);
};
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const pick = (below: number) => crypto.getRandomValues(new Uint32Array(1))[0] % below;

Deno.test("hqc: the vector files are the HQC team's, and the sizes are specification 5.1's", async () => {
  for (const [name, sum] of [
    ["PQCkemKAT_32.rsp", "e5066df4ec3dbe012d60a4a66ce5e0c2f1996d11af8a8eb66333f15b51095edb"],
    ["intermediates_values", "9b1f4baae29a7f6661481e694d805789e40066ddf9b0cb186cc26d4491bb2dd8"],
    ["rs.tv", "c84b656037b87e1d880ddbee6297a06bb23ebcf4a715da738835947c0be07785"],
  ]) assertEquals(hex(await sha256(await Deno.readFile(new URL(`./vectors/hqc-5/${name}`, import.meta.url)))), sum, name);
  // (table 9: |ek| = 32 + ⌈n/8⌉, |dk| = 32, |c| = ⌈n/8⌉ + n1 n2 / 8 + 16, |K| = 32)
  assertEquals([N, N_BYTES, N_WORDS, N1, K, T, COPIES, PUBLIC_KEY, SECRET_KEY, CIPHERTEXT, SHARED_SECRET], [57637, 7205, 1802, 90, 32, 29, 5, 7237, 32, 14421, 32]);
  assertEquals(hqc5.lengths, { publicKey: 7237, secretKey: 32, cipherText: 14421, sharedSecret: 32 });
});

// ---- the known answers ----

/** The generator the known answers were drawn with: NIST's, AES-256 in counter mode (the package's lib/nist-rng/rng.c). */
class Drbg {
  #key: Uint8Array = new Uint8Array(32);
  #v: Uint8Array = new Uint8Array(16);
  static async from(seed: Uint8Array): Promise<Drbg> {
    const d = new Drbg();
    await d.#update(seed);
    return d;
  }
  #next(): void {
    for (let j = 15; j >= 0 && (this.#v[j] = (this.#v[j] + 1) & 255) === 0; j--);
  }
  async #block(): Promise<Uint8Array> {
    const k = await crypto.subtle.importKey("raw", this.#key as BufferSource, "AES-CTR", false, ["encrypt"]);
    return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CTR", counter: this.#v as BufferSource, length: 128 }, k, new Uint8Array(16)));
  }
  async #update(data?: Uint8Array): Promise<void> {
    const temp = new Uint8Array(48);
    for (let i = 0; i < 3; i++) (this.#next(), temp.set(await this.#block(), 16 * i));
    if (data) for (let i = 0; i < 48; i++) temp[i] ^= data[i];
    this.#key = temp.slice(0, 32);
    this.#v = temp.slice(32);
  }
  async bytes(n: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    for (let at = 0; at < n; at += 16) (this.#next(), out.set((await this.#block()).subarray(0, Math.min(16, n - at)), at));
    await this.#update();
    return out;
  }
}

Deno.test("hqc: the HQC team's 100 known answers: key generation, encapsulation, decapsulation", async () => {
  const vectors = (await file("PQCkemKAT_32.rsp")).split(/\n(?=count = )/).filter((v) => v.startsWith("count"))
    .map((v) => Object.fromEntries(v.trim().split("\n").map((l) => l.split(" = "))) as Record<"count" | "seed" | "pk" | "sk" | "ct" | "ss", string>);
  assertEquals(vectors.map((v) => +v.count), Array.from({ length: 100 }, (_, i) => i));
  const seeds = await Drbg.from(Uint8Array.from({ length: 48 }, (_, i) => i)); // (the file's own seeds: the generator, begun from 0 to 47)
  for (const v of vectors) {
    assertEquals(hex(await seeds.bytes(48)), v.seed.toLowerCase(), `count ${v.count}: the seed`);
    // what the reference implementation draws, in its order: seed_kem for the key pair, then m, then salt
    const drawn = await Drbg.from(unhex(v.seed)), seedKem = await drawn.bytes(32), m = await drawn.bytes(32), salt = await drawn.bytes(16);
    const { publicKey, secretKey } = hqc5.keygen(seedKem);
    assertEquals([hex(publicKey), hex(secretKey)], [v.pk.toLowerCase(), v.sk.toLowerCase()], `count ${v.count}: the key pair`);
    const { cipherText, sharedSecret } = hqc5.encapsulate(unhex(v.pk), Uint8Array.of(...m, ...salt));
    assertEquals([hex(cipherText), hex(sharedSecret)], [v.ct.toLowerCase(), v.ss.toLowerCase()], `count ${v.count}: the encapsulation`);
    assertEquals(hex(hqc5.decapsulate(unhex(v.ct), unhex(v.sk))), v.ss.toLowerCase(), `count ${v.count}: the decapsulation`);
  }
});

Deno.test("hqc: the HQC team's example, every value on the way", async () => {
  // three parts (key generation, encapsulation, decapsulation), each a list of `name: value`
  const parts: Record<string, Map<string, string>> = {};
  let part = "";
  for (const line of (await file("intermediates_values")).split("\n")) {
    const head = line.match(/^### (\w+) ###$/), said = line.match(/^([^:#]+?): (.*)$/);
    if (head) parts[part = head[1]] = new Map();
    else if (said && part) {
      // (decapsulation says a value again where it makes the key pair and the ciphertext again: the same value)
      if (parts[part].has(said[1])) assertEquals(parts[part].get(said[1]), said[2].trim(), `${part}: ${said[1]}, said twice`);
      parts[part].set(said[1], said[2].trim());
    }
  }
  const of = (p: string, name: string) => parts[p].get(name) ?? (() => { throw new Error(`${p}: no ${name}`); })();
  const kg = (n: string) => of("KEYGEN", n), en = (n: string) => of("ENCAPS", n), de = (n: string) => of("DECAPS", n);
  const xor = (a: Uint32Array, b: Uint32Array, n = N_WORDS) => Uint32Array.from({ length: N_WORDS }, (_, i) => i < n ? a[i] ^ b[i] : 0);
  const product = (a: Uint32Array, b: Uint32Array) => (mul(a = a.slice(), a, b), a);
  const sha512 = (...p: Uint8Array[]) => p.reduce((h, x) => h.update(x), sha3_512.create()).digest(), sha = (...p: Uint8Array[]) => p.reduce((h, x) => h.update(x), sha3_256.create()).digest();

  // key generation: seed_kem → seed_pke → (seed_dk, seed_ek) → y, x, h → s = x + h · y
  const seedKem = unhex(kg("seed_kem")), expanded = xof(seedKem, 32), seedPke = expanded.xofInto(new Uint8Array(32)), sigma = expanded.xofInto(new Uint8Array(32));
  assertEquals(hex(seedPke), kg("seed_pke"));
  assertEquals(hex(sha512(seedPke, Uint8Array.of(2))), kg("seed_dk") + kg("seed_ek"));
  const secret = xof(unhex(kg("seed_dk"))), y = fixedWeight$(secret, 132), x = fixedWeight$(secret, 132), h = sampleVect(xof(unhex(kg("seed_ek"))));
  assertEquals([vec(y), vec(x), vec(h)], [kg("y"), kg("x"), kg("h")]);
  const s = xor(x, product(h, y));
  assertEquals(vec(s), kg("s"));
  const pair = hqc5.keygen(seedKem), ek = unhex(kg("ek_pke"));
  assertEquals([hex(pair.publicKey), hex(pair.secretKey)], [kg("ek_pke"), kg("seed_kem")]);
  assertEquals([kg("ek_pke"), kg("dk_pke")], [kg("seed_ek") + kg("s"), kg("seed_dk")]);

  // encapsulation: (K, theta) = G(H(ek) || m || salt); r2, e, r1 from theta; u = r1 + h · r2; v = C.Encode(m) + Truncate(s · r2 + e)
  const m = unhex(en("m")), salt = unhex(en("salt")), hEk = sha(ek, Uint8Array.of(1)), kTheta = sha512(hEk, m, salt, Uint8Array.of(0));
  assertEquals([hex(hEk), hex(kTheta.subarray(0, 32)), hex(kTheta.subarray(32))], [en("H(ek_kem)"), en("K"), en("theta")]);
  const drawn = xof(kTheta.subarray(32)), r2 = fixedWeight(drawn, 150), e = fixedWeight(drawn, 150), r1 = fixedWeight(drawn, 150);
  assertEquals([vec(r1), vec(r2), vec(e)], [en("r1"), en("r2"), en("e")]);
  assertEquals([hex(rsEncode(m)), vec(encode(m), CODE_BYTES)], [en("Reed-Solomon code word"), en("Concatenated code word")]);
  const noise = xor(product(s, r2), e, CODE_WORDS), u = xor(r1, product(h, r2)), v = xor(Uint32Array.of(...encode(m), 0, 0), noise, CODE_WORDS);
  assertEquals([vec(noise, CODE_BYTES), vec(u), vec(v, CODE_BYTES)], [en("Truncate(s.r2 + e)"), en("u"), en("v")]);
  assertEquals(en("c_kem"), en("u") + en("v") + en("salt"));
  const sent = hqc5.encapsulate(ek, Uint8Array.of(...m, ...salt));
  assertEquals([hex(sent.cipherText), hex(sent.sharedSecret)], [en("c_kem"), en("K")]);

  // decapsulation: sigma; m′ = C.Decode(v − Truncate(u · y)); K̄ = J(H(ek) || sigma || c), which is not what a true ciphertext opens to
  assertEquals([hex(sigma), de("u"), de("v"), de("c_kem")], [de("sigma"), en("u"), en("v"), en("c_kem")]);
  const uy = xor(product(u, y), new Uint32Array(N_WORDS), CODE_WORDS), word = xor(v, uy, CODE_WORDS);
  assertEquals([vec(uy, CODE_BYTES), vec(word, CODE_BYTES)], [de("Truncate(u.y)"), de("v - Truncate(u.y)")]);
  assertEquals(hex(rmDecode(word)), de("Reed-Muller decoding result (the input for the Reed-Solomon decoding algorithm)"));
  assertEquals([hex(decode(word)), de("m_prime")], [en("m"), en("m")]);
  const c = unhex(en("c_kem")), kBar = sha(hEk, sigma, c, Uint8Array.of(3));
  assertEquals([hex(kBar), de("K_prime"), de("K_prime_candidate")], [de("K_bar"), en("K"), en("K")]);
  assertEquals(hex(hqc5.decapsulate(c, seedKem)), en("K"));
  // and the specification's formula for K̄, which that value has just held, is what a changed ciphertext opens to
  c[0] ^= 1;
  assertEquals(hex(hqc5.decapsulate(c, seedKem)), hex(sha(hEk, sigma, c, Uint8Array.of(3))));
});

// ---- the code, against the HQC team's vectors and the specification's pseudo-code ----

/** The field as the specification defines it (section 2.1): bit by bit, modulo X^8 + X^4 + X^3 + X + 1. */
function plainMul(a: number, b: number): number {
  let r = 0;
  for (let i = 0; i < 8; i++, b >>= 1) {
    if (b & 1) r ^= a;
    a <<= 1;
    if (a & 0x100) a ^= 0x11b;
  }
  return r;
}
const INVERSE = Uint8Array.from({ length: 256 }, (_, a) => Array.from({ length: 256 }, (_, x) => x).find((x) => plainMul(a, x) === 1) ?? 0);
const ALPHA_TO = [1];
for (let i = 1; i < 255; i++) ALPHA_TO.push(plainMul(ALPHA_TO[i - 1], 3));

Deno.test("hqc: the field of 256 elements, and the Reed-Solomon code's generator", () => {
  // every product and every inverse, against the definition
  for (let a = 0; a < 256; a++) {
    for (let b = 0; b < 256; b++) if (gfMul(a, b) !== plainMul(a, b)) throw new Error(`${a} · ${b}`);
    assertEquals(gfInverse(a), INVERSE[a], `1/${a}`);
  }
  assertEquals(new Set(ALPHA_TO).size, 255, "0x03 is primitive: its powers are every element but 0");
  // carry-less products of 16 bits, against shifting and adding
  for (let i = 0; i < 20_000; i++) {
    const [a, b] = i < 4 ? [[0, 0], [0xffff, 0xffff], [1, 0xffff], [0x8000, 0x8000]][i] : [pick(65536), pick(65536)];
    let plain = 0;
    for (let bit = 0; bit < 16; bit++) if ((b >> bit) & 1) plain ^= a << bit;
    assertEquals(clmul16(a, b) >>> 0, plain >>> 0, `${a} × ${b}`);
  }
  // rs_generator_polynomial = (X + alpha)(X + alpha^2)…(X + alpha^(2 t1)): section 3.5.2 writes it out, and so does code.ts
  let g = [1];
  for (let i = 1; i <= 2 * T; i++) g = Array.from({ length: g.length + 1 }, (_, j) => plainMul(g[j] ?? 0, ALPHA_TO[i]) ^ (g[j - 1] ?? 0));
  assertEquals(Array.from(GENERATOR), g);
  assertEquals([g[0], g[1], g[57], g[58], g.length], [35, 203, 208, 1, 59]);
});

/** RS.Decode as section 3.5.2 writes it: its four algorithms, step for step. */
function plainRsDecode(word: Uint8Array): { syndromes: Uint8Array; sigma: Uint8Array; positions: Uint8Array; message: Uint8Array } {
  const at = (poly: Uint8Array, degree: number, point: number) => {
    let power = point, value = poly[0];
    for (let i = 1; i <= degree; i++) (value ^= plainMul(poly[i], power), power = plainMul(power, point));
    return value;
  };
  const s = new Uint8Array(2 * T);
  for (let i = 0; i < 2 * T; i++) s[i] = at(word, N1 - 1, ALPHA_TO[i + 1]);
  // ComputeErrorLocatorPolynomial
  const sigma = new Uint8Array(T + 1);
  let d = 0, sigmaMu = new Uint8Array(T + 1), degMu = 0, sigmaRho = new Uint8Array(T + 1), degRho = 0, dMu = s[0], rho = -1, dRho = 1;
  sigma[0] = sigmaRho[0] = 1;
  for (let mu = 0; mu < 2 * T; mu++) {
    if (dMu !== 0) {
      [sigmaMu, degMu] = [sigma.slice(), d];
      for (let i = 0; i <= Math.min(degRho, T - (mu - rho)); i++) sigma[i + mu - rho] ^= plainMul(plainMul(dMu, INVERSE[dRho]), sigmaRho[i]);
      d = Math.min(T, Math.max(d, mu - rho + degRho));
      if (mu - degMu > rho - degRho) [sigmaRho, degRho, rho, dRho] = [sigmaMu, degMu, mu, dMu];
    }
    if (mu + 1 < 2 * T) {
      dMu = s[mu + 1];
      for (let i = 1; i <= d; i++) dMu ^= plainMul(sigma[i], s[mu + 1 - i]);
    }
  }
  // ComputeErrorPositions
  const wrong = new Uint8Array(K);
  for (let i = 0; i < K; i++) if (at(sigma, T, INVERSE[ALPHA_TO[N1 - K + i]]) === 0) wrong[i] = 1;
  // CorrectErrors
  const z = new Uint8Array(T + 1), odd = new Uint8Array(T + 1), message = new Uint8Array(K);
  z[0] = 1;
  for (let i = 0; i < T; i++) {
    z[i + 1] = s[i];
    for (let j = 0; j < i; j++) z[i + 1] ^= plainMul(sigma[j + 1], s[i - 1 - j]);
    z[i + 1] ^= sigma[i + 1];
  }
  for (let i = 1; i <= T; i += 2) odd[i] = sigma[i];
  for (let i = 0; i < K; i++) {
    const place = INVERSE[ALPHA_TO[N1 - K + i]], above = at(z, T, place), below = at(odd, T, place);
    message[i] = word[N1 - K + i];
    if (wrong[i] === 1 && below !== 0) message[i] ^= plainMul(above, INVERSE[below]);
  }
  return { syndromes: s, sigma, positions: wrong, message };
}

Deno.test("hqc: the HQC team's 800 Reed-Solomon words, and the specification's decoding of many more", async () => {
  const spaced = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");
  const read = (s: string) => Uint8Array.from(s.split(" "), (x) => parseInt(x, 16));
  const scenes = (await file("rs.tv")).split(/^# ===== BEGIN SCENARIO: /m).slice(1), counted: Record<string, number> = {};
  for (const scene of scenes) {
    const name = scene.slice(0, scene.indexOf(" "));
    for (const sample of scene.split(/^---$/m).slice(1)) {
      const v = Object.fromEntries([...sample.matchAll(/^(\w+) = (.*)$/gm)].map((l) => [l[1], l[2].trim()]));
      if (!v.message) continue;
      counted[name] = (counted[name] ?? 0) + 1;
      const where = `${name}, sample ${counted[name]}`, word = read(v.corrupted);
      assertEquals(spaced(rsEncode(read(v.message))), v.codeword, `${where}: the codeword`);
      const s = syndromes(word), sigma = locator(s), wrong = positions(sigma);
      assertEquals([spaced(s), spaced(sigma), spaced(wrong)], [v.syndromes, v.sigma, v.error_positions], `${where}: the syndromes, the locator, the places`);
      assertEquals([spaced(correct(word, s, sigma, wrong)), spaced(rsDecode(word))], [v.decoded, v.decoded], `${where}: the message`);
      // (and the specification's own steps say the same of it, also where there is more damage than the code mends)
      const plain = plainRsDecode(word);
      assertEquals([spaced(plain.syndromes), spaced(plain.sigma), spaced(plain.positions), spaced(plain.message)], [v.syndromes, v.sigma, v.error_positions, v.decoded], `${where}: by the specification's steps`);
    }
  }
  assertEquals(counted, {
    clean_codeword_no_errors: 100,
    message_part_errors_only: 100,
    exactly_t1_errors_message_part_only: 100,
    parity_part_errors_only: 100,
    message_and_parity_errors_mixed: 100,
    exactly_t1_errors_any_position: 100,
    exceeds_t1_errors_any_position: 100,
    full_codeword_corruption: 100,
  });
  // words of this test's own: random bytes, and codewords with any number of wrong bytes
  for (let n = 0; n < 20_000; n++) {
    const message = random(K), word = n % 2 ? rsEncode(message) : random(N1), damage = n % 2 ? pick(N1 + 1) : 0, hit = new Set<number>();
    for (let i = 0; i < damage; i++) {
      const at = pick(N1);
      hit.add(at);
      word[at] ^= 1 + pick(255);
    }
    const plain = plainRsDecode(word), s = syndromes(word), sigma = locator(s), wrong = positions(sigma);
    assertEquals([hex(s), hex(sigma), hex(wrong), hex(rsDecode(word))], [hex(plain.syndromes), hex(plain.sigma), hex(plain.positions), hex(plain.message)], `word ${n}: ${hex(word)}`);
    if (n % 2 && hit.size <= T) assertEquals(hex(rsDecode(word)), hex(message), `word ${n}: ${hit.size} wrong bytes are mended`);
  }
});

/** rm_generator_matrix (section 3.5.3), its eight rows of sixteen bytes. */
const RM_ROWS = [
  "ffffffffffffffffffffffffffffffff",
  "0000000000000000ffffffffffffffff",
  "00000000ffffffff00000000ffffffff",
  "0000ffff0000ffff0000ffff0000ffff",
  "00ff00ff00ff00ff00ff00ff00ff00ff",
  "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f",
  "33333333333333333333333333333333",
  "55555555555555555555555555555555",
].map(unhex);

/** dRM.Decode as section 3.5.3 writes it, for one byte's 640 bits. */
function plainRmDecode(block: Uint8Array): number {
  const sums = new Array<number>(128).fill(0);
  for (let i = 0; i < COPIES; i++) for (let j = 0; j < 16; j++) for (let k = 0; k < 8; k++) sums[8 * j + k] += (block[i * 16 + j] >> (7 - k)) & 1;
  let copy = sums.slice(), fits = new Array<number>(128).fill(0);
  for (let i = 0; i < 7; i++) {
    for (let j = 0; j < 64; j++) {
      const a = copy[2 * j], b = copy[2 * j + 1];
      fits[j] = a + b;
      fits[j + 64] = a - b;
    }
    if (i !== 6) [fits, copy] = [copy, fits];
  }
  fits[0] -= 64 * COPIES;
  let byte = 0, peak = 0;
  for (let i = 0; i < 128; i++) if (Math.abs(fits[i]) > peak) (peak = Math.abs(fits[i]), byte = i);
  return fits[byte] > 0 ? byte | 0x80 : byte;
}

Deno.test("hqc: the Reed-Muller code written five times, against the specification's matrix and steps", () => {
  const blockOf = (codeword: Uint32Array, i: number) => {
    const out = new Uint8Array(16 * COPIES);
    for (let b = 0; b < out.length; b++) out[b] = codeword[i * COPIES * 4 + (b >> 2)] >>> (8 * (b & 3));
    return out;
  };
  const wordsOf = (blocks: Uint8Array) => Uint32Array.from({ length: CODE_WORDS }, (_, w) => (blocks[4 * w] | (blocks[4 * w + 1] << 8) | (blocks[4 * w + 2] << 16) | (blocks[4 * w + 3] << 24)) >>> 0);
  // RM.Encode: the rows of the matrix whose bit (7 − i) of the byte is set, added up; then written five times
  const message = Uint8Array.from({ length: N1 }, (_, i) => i), all = new Uint8Array(N1 * 16 * COPIES);
  for (let value = 0; value < 256; value += N1) {
    for (let i = 0; i < N1; i++) message[i] = (value + i) & 255;
    const codeword = rmEncode(message);
    for (let i = 0; i < N1; i++) {
      const one = new Uint8Array(16);
      for (let row = 0; row < 8; row++) if ((message[i] >> (7 - row)) & 1) for (let j = 0; j < 16; j++) one[j] ^= RM_ROWS[row][j];
      assertEquals(hex(blockOf(codeword, i)), hex(one).repeat(COPIES), `the byte ${message[i]}`);
      all.set(blockOf(codeword, i), i * 16 * COPIES);
    }
    assertEquals(hex(rmDecode(codeword)), hex(message));
    // 159 wrong bits in each byte's 640 are fewer than half the code's distance (320): mended
    const damaged = all.slice();
    for (let i = 0; i < N1; i++) {
      const hit = new Set<number>();
      while (hit.size < 159) hit.add(pick(640));
      for (const bit of hit) damaged[i * 80 + (bit >> 3)] ^= 1 << (bit & 7);
    }
    assertEquals(hex(rmDecode(wordsOf(damaged))), hex(message), "159 wrong bits in each byte");
  }
  // any word at all, as the specification's steps read it: random bits, nothing, everything, and a word just between two codewords
  for (let n = 0; n < 300; n++) {
    const blocks = n === 0 ? new Uint8Array(N1 * 80) : n === 1 ? new Uint8Array(N1 * 80).fill(0xff) : random(N1 * 80);
    if (n === 2) {
      // (each byte's codeword with half the bits changed that tell it from the one of the byte beside it: equal fits, and the first is taken)
      const a = rmEncode(Uint8Array.from({ length: N1 }, (_, i) => i)), b = rmEncode(Uint8Array.from({ length: N1 }, (_, i) => i + 1));
      for (let i = 0; i < N1; i++) {
        const x = blockOf(a, i), y = blockOf(b, i);
        for (let bit = 0, differing = 0; bit < 640; bit++) if (((x[bit >> 3] ^ y[bit >> 3]) >> (bit & 7)) & 1 && differing++ % 2) x[bit >> 3] ^= 1 << (bit & 7);
        blocks.set(x, i * 80);
      }
    }
    assertEquals(Array.from(rmDecode(wordsOf(blocks))), Array.from({ length: N1 }, (_, i) => plainRmDecode(blocks.subarray(i * 80, i * 80 + 80))), `word ${n}`);
  }
});

// ---- vectors: their product, and how they are drawn ----

Deno.test("hqc: a product of two vectors is their product modulo X^n − 1, whatever they hold", () => {
  const big = (v: Uint32Array) => v.reduceRight((n, w) => (n << 32n) | BigInt(w), 0n);
  const ONES = (1n << BigInt(N)) - 1n;
  /** The definition: for each bit of a, b moved up by that many places; then X^n = 1. */
  const plain = (a: bigint, b: bigint) => {
    let p = 0n;
    for (let i = 0n; a >> i; i++) if ((a >> i) & 1n) p ^= b << i;
    return (p & ONES) ^ (p >> BigInt(N));
  };
  const dense = () => words(Uint8Array.of(...random(N_BYTES - 1), pick(32)), 0, N_BYTES);
  const sparse = (weight: number) => {
    const v = new Uint32Array(N_WORDS);
    for (let i = 0; i < weight; i++) {
      const bit = pick(N);
      v[bit >>> 5] |= 1 << (bit & 31);
    }
    return v;
  };
  const one = (bit: number) => {
    const v = new Uint32Array(N_WORDS);
    v[bit >>> 5] = 1 << (bit & 31);
    return v;
  };
  const cases: [string, Uint32Array, Uint32Array][] = [
    ["nothing", new Uint32Array(N_WORDS), dense()],
    ["one", one(0), dense()],
    ["the last place by the last place", one(N - 1), one(N - 1)],
    ["the last place by all", one(N - 1), words(Uint8Array.of(...new Uint8Array(N_BYTES - 1).fill(0xff), 0x1f), 0, N_BYTES)],
    ["all by all", words(Uint8Array.of(...new Uint8Array(N_BYTES - 1).fill(0xff), 0x1f), 0, N_BYTES), words(Uint8Array.of(...new Uint8Array(N_BYTES - 1).fill(0xff), 0x1f), 0, N_BYTES)],
    ["dense by dense", dense(), dense()],
    ...Array.from({ length: 40 }, (_, i): [string, Uint32Array, Uint32Array] => [`sparse ${i} by dense`, sparse(1 + pick(150)), dense()]),
    ...Array.from({ length: 10 }, (_, i): [string, Uint32Array, Uint32Array] => [`sparse ${i} by sparse`, sparse(132), sparse(150)]),
  ];
  for (const [what, a, b] of cases) {
    const o = new Uint32Array(N_WORDS), expected = plain(big(a), big(b));
    mul(o, a, b);
    assert(big(o) === expected, `${what}: a · b`);
    mul(o, b, a);
    assert(big(o) === expected, `${what}: b · a`);
    // (the result may be written over an operand)
    const over = a.slice();
    mul(over, over, b);
    assert(big(over) === expected, `${what}: over an operand`);
  }
  // bytes and words: bit i of a vector is bit (i mod 8) of byte ⌊i / 8⌋
  const bytes = random(N_BYTES), v = words(bytes, 0, N_BYTES), back = new Uint8Array(N_BYTES);
  unwords(back, 0, v, N_BYTES);
  assertEquals(hex(back), hex(bytes));
  for (const bit of [0, 7, 8, 31, 32, 57636]) assertEquals((v[bit >>> 5] >>> (bit & 31)) & 1, (bytes[bit >> 3] >> (bit & 7)) & 1, `bit ${bit}`);
});

Deno.test("hqc: a number below 2^24 modulo n, every one of them", () => {
  for (let x = 0; x < 1 << 24; x++) if (modN(x) !== x % N) throw new Error(`${x} mod n`);
});

/** A source of bytes that are given: what the samplers are handed in place of SHAKE256. */
const given = (bytes: Uint8Array): Drawn & { left(): number } => {
  let at = 0;
  return {
    xofInto(out) {
      if (at + out.length > bytes.length) throw new Error("the given bytes ran out");
      out.set(bytes.subarray(at, at += out.length));
      return out;
    },
    left: () => bytes.length - at,
  };
};
/** ComputeVectorFromSupport, and the two ways to a support (section 3.3), as the specification writes them. */
function plainVector(support: number[]): string {
  const v = new Uint8Array(N_BYTES);
  for (const place of support) v[Math.floor(place / 8)] |= 1 << (place % 8);
  return hex(v);
}
function plainSupport1(x: Drawn, weight: number): number[] {
  const support: number[] = [], three = new Uint8Array(3);
  while (support.length < weight) {
    x.xofInto(three);
    let candidate = three[0] + 256 * three[1] + 65536 * three[2];
    if (candidate >= 16_772_367) continue; // rejection_threshold_n (table 4)
    candidate %= N;
    if (!support.includes(candidate)) support.push(candidate);
  }
  return support;
}
function plainSupport2(x: Drawn, weight: number): number[] {
  const bytes = x.xofInto(new Uint8Array(4 * weight)), support: number[] = [];
  for (let i = 0; i < weight; i++) {
    const r = BigInt(bytes[4 * i]) | (BigInt(bytes[4 * i + 1]) << 8n) | (BigInt(bytes[4 * i + 2]) << 16n) | (BigInt(bytes[4 * i + 3]) << 24n);
    support.push(i + Number((r * BigInt(N - i)) >> 32n));
  }
  for (let i = weight - 1; i >= 0; i--) for (let j = i + 1; j < weight; j++) if (support[i] === support[j]) support[i] = i;
  return support;
}

Deno.test("hqc: vectors are drawn as the specification draws them, from SHAKE256 and from chosen bytes", () => {
  const weightOf = (v: Uint32Array) => v.reduce((n, w) => n + w.toString(2).replaceAll("0", "").length, 0);
  for (let n = 0; n < 60; n++) {
    const seed = random(32), weight = [132, 150, 1, 2][n % 4];
    // from SHAKE256, as the scheme uses them: two in a row from one stream, and the stream is left where the specification leaves it
    const mine = xof(seed), plain = shake256.create().update(seed);
    for (let twice = 0; twice < 2; twice++) {
      const v = fixedWeight$(mine, weight);
      assertEquals([vec(v), weightOf(v)], [plainVector(plainSupport1(plain, weight)), weight], `SampleFixedWeightVect$ ${n}`);
    }
    assertEquals(hex(mine.xofInto(new Uint8Array(8))), hex(plain.xofInto(new Uint8Array(8))));
    const mine2 = xof(seed, 7), plain2 = shake256.create().update(seed).update(Uint8Array.of(7));
    for (let twice = 0; twice < 2; twice++) {
      const v = fixedWeight(mine2, weight);
      assertEquals([vec(v), weightOf(v)], [plainVector(plainSupport2(plain2, weight)), weight], `SampleFixedWeightVect ${n}`);
    }
    assertEquals(hex(mine2.xofInto(new Uint8Array(8))), hex(plain2.xofInto(new Uint8Array(8))));
    // SampleVect: n bits as they come, the last byte's other bits unset
    const bits = shake256.create().update(seed).xofInto(new Uint8Array(N_BYTES));
    bits[N_BYTES - 1] &= 0x1f;
    assertEquals(vec(sampleVect(xof(seed))), hex(bits));
  }
  // chosen bytes, where the rules bite: a place at the threshold and beyond is passed over, as is one drawn already
  const three = (x: number) => [x & 255, (x >> 8) & 255, x >> 16];
  const edge = Uint8Array.from([16_772_367, 0xffffff, 16_772_366, 5, 5, N + 5, 2 * N + 5, N - 1, N, 0, 16_772_367 + 1, 57_636 + N, 6, 7, 8, 9].flatMap(three));
  for (const weight of [1, 2, 3, 4, 5]) {
    const a = given(edge), b = given(edge), v = fixedWeight$(a, weight);
    assertEquals([vec(v), a.left()], [plainVector(plainSupport1(b, weight)), b.left()], `chosen places, weight ${weight}`);
  }
  assertEquals([16_772_366 % N, plainSupport1(given(edge), 5)], [N - 1, [N - 1, 5, 0, 6, 7]]);
  // and for the other: every draw the same, the largest and the smallest draws, draws that meet
  for (const bytes of [new Uint8Array(600), new Uint8Array(600).fill(0xff), Uint8Array.from({ length: 600 }, (_, i) => (i >> 2) % 3 === 0 ? 0xff : 0), random(600)]) {
    for (const weight of [1, 2, 132, 150]) {
      const v = fixedWeight(given(bytes), weight);
      assertEquals([vec(v), weightOf(v)], [plainVector(plainSupport2(given(bytes), weight)), weight], `chosen draws, weight ${weight}`);
    }
  }
});

// ---- what the channel needs of it: nothing a stranger sends breaks it ----

Deno.test("hqc: a key pair of its own agrees, a secret key is its seed, and what is drawn is drawn anew", () => {
  const a = hqc5.keygen(), b = hqc5.keygen();
  assert(hex(a.publicKey) !== hex(b.publicKey) && hex(a.secretKey) !== hex(b.secretKey));
  assertEquals(hex(hqc5.keygen(a.secretKey).publicKey), hex(a.publicKey));
  const one = hqc5.encapsulate(a.publicKey), two = hqc5.encapsulate(a.publicKey);
  assert(hex(one.cipherText) !== hex(two.cipherText) && hex(one.sharedSecret) !== hex(two.sharedSecret));
  assertEquals([hex(hqc5.decapsulate(one.cipherText, a.secretKey)), hex(hqc5.decapsulate(two.cipherText, a.secretKey))], [hex(one.sharedSecret), hex(two.sharedSecret)]);
  // another key pair's secret opens it to something else, without an error
  assert(hex(hqc5.decapsulate(one.cipherText, b.secretKey)) !== hex(one.sharedSecret));
  // what was handed in is left as it was
  const seed = random(32), kept = hex(seed), pair = hqc5.keygen(seed), drawn = random(48), keptDrawn = hex(drawn);
  const pk = hex(pair.publicKey), sent = hqc5.encapsulate(pair.publicKey, drawn), ct = hex(sent.cipherText);
  hqc5.decapsulate(sent.cipherText, pair.secretKey);
  assertEquals([hex(seed), hex(drawn), hex(pair.publicKey), hex(sent.cipherText), hex(pair.secretKey)], [kept, keptDrawn, pk, ct, kept]);
});

Deno.test("hqc: a public key, a ciphertext, a secret key or a seed of a wrong length is refused, and a public key with a bit set that none has", () => {
  const { publicKey, secretKey } = hqc5.keygen(), { cipherText } = hqc5.encapsulate(publicKey);
  const no = (f: () => unknown, says: string) => {
    try {
      f();
    } catch (e) {
      return assertEquals((e as Error).message, says);
    }
    throw new Error(`taken, where it should say "${says}"`);
  };
  const lengths = (right: number) => [0, 1, 31, 32, 33, right - 1, right + 1, 2 * right, 7205, 7236, 7238, 14420, 14422, 65535].filter((n) => n !== right);
  for (const n of lengths(PUBLIC_KEY)) no(() => hqc5.encapsulate(new Uint8Array(n)), "hqc: not a public key");
  for (const n of lengths(CIPHERTEXT)) no(() => hqc5.decapsulate(new Uint8Array(n), secretKey), "hqc: not a ciphertext");
  for (const n of lengths(SECRET_KEY)) no(() => hqc5.decapsulate(cipherText, new Uint8Array(n)), "hqc: not a secret key");
  for (const n of lengths(32)) no(() => hqc5.keygen(new Uint8Array(n)), "hqc: not a seed");
  for (const n of lengths(48)) no(() => hqc5.encapsulate(publicKey, new Uint8Array(n)), "hqc: not what an encapsulation draws");
  // what is no array of bytes at all
  for (const not of [undefined, null, "", "a".repeat(PUBLIC_KEY), Array.from(publicKey), new Uint16Array(PUBLIC_KEY), publicKey.buffer, { length: PUBLIC_KEY }]) {
    no(() => hqc5.encapsulate(not as unknown as Uint8Array), "hqc: not a public key");
  }
  for (const not of [undefined, null, Array.from(cipherText), new Uint16Array(CIPHERTEXT), { length: CIPHERTEXT }]) no(() => hqc5.decapsulate(not as unknown as Uint8Array, secretKey), "hqc: not a ciphertext");
  // a vector has 57,637 bits: the three bits of its last byte beyond them are set in no key (one spelling for a key)
  for (const bit of [0x20, 0x40, 0x80, 0xe0]) no(() => hqc5.encapsulate(Uint8Array.of(...publicKey.subarray(0, PUBLIC_KEY - 1), publicKey[PUBLIC_KEY - 1] | bit)), "hqc: not a public key");
  // any other bytes of the right length are a public key as far as anyone can tell, and are encapsulated to
  for (const key of [new Uint8Array(PUBLIC_KEY), new Uint8Array(PUBLIC_KEY).fill(0xff, 0, PUBLIC_KEY - 1)]) {
    const sent = hqc5.encapsulate(key);
    assertEquals([sent.cipherText.length, sent.sharedSecret.length], [CIPHERTEXT, 32]);
  }
  // a part of a longer array is taken as what it is (the channel hands over parts of a message)
  const within = new Uint8Array(PUBLIC_KEY + 9);
  within.set(publicKey, 5);
  const drawn = random(48);
  assertEquals(hex(hqc5.encapsulate(within.subarray(5, 5 + PUBLIC_KEY), drawn).cipherText), hex(hqc5.encapsulate(publicKey, drawn).cipherText));
});

/** Runs `f` with every SHA-3 and SHAKE object that takes anything in noted, and `between` called before each thing one takes in. */
function hashesOf<T>(f: () => T, between: (data: Uint8Array) => void = () => {}): { made: T; hashes: { destroyed: boolean; state: Uint8Array }[] } {
  const update = Keccak.prototype.update, hashes = new Set<Keccak>();
  Keccak.prototype.update = function (this: Keccak, data: Uint8Array) {
    hashes.add(this);
    between(data);
    return update.call(this, data);
  } as typeof update;
  try {
    return { made: f(), hashes: [...hashes] as unknown as { destroyed: boolean; state: Uint8Array }[] };
  } finally {
    Keccak.prototype.update = update;
  }
}

Deno.test("hqc: no hash is left holding what it took in: after a key pair, an encapsulation and a decapsulation every SHA-3 and SHAKE state is emptied", () => {
  const seed = random(32);
  // (what key generation draws from its seed, worked out here: the state that gave it holds both until it is emptied)
  const expanded = shake256.create().update(seed).update(Uint8Array.of(32)), seedPke = hex(expanded.xofInto(new Uint8Array(32))), sigma = hex(expanded.xofInto(new Uint8Array(32)));
  const emptied = (what: string, hashes: { destroyed: boolean; state: Uint8Array }[], most: number) => {
    assert(hashes.length >= 3 && hashes.length <= most, `${what}: ${hashes.length} hashes`);
    for (const h of hashes) {
      assert(h.destroyed && h.state.every((b) => b === 0), `${what}: a hash was left as it stood${hex(h.state).includes(seedPke) ? ", holding the seed that makes the secret vectors" : ""}${hex(h.state).includes(sigma) ? " and sigma" : ""}`);
    }
  };
  const pair = hashesOf(() => hqc5.keygen(seed));
  emptied("key generation", pair.hashes, 4);
  const sent = hashesOf(() => hqc5.encapsulate(pair.made.publicKey));
  emptied("encapsulation", sent.hashes, 4);
  const opened = hashesOf(() => hqc5.decapsulate(sent.made.cipherText, pair.made.secretKey));
  emptied("decapsulation", opened.hashes, 10);
  assertEquals(hex(opened.made), hex(sent.made.sharedSecret));
  // and one that is not what its message makes
  const other = sent.made.cipherText.slice();
  other[5] ^= 4;
  emptied("decapsulation of a ciphertext that was changed", hashesOf(() => hqc5.decapsulate(other, pair.made.secretKey)).hashes, 10);
});

Deno.test("hqc: what comes from outside is read once: bytes that change under a decapsulation or an encapsulation change nothing of it", () => {
  const { publicKey, secretKey, cipherText, shared, hEk, sigma } = standing();
  const J = Uint8Array.of(3), rejection = (c: Uint8Array) => hex(sha3_256.create().update(hEk).update(sigma).update(c).update(J).digest());
  // A ciphertext that decodes to the message, though it is not the one the message makes (40 bits of v are wrong), and
  // one that decodes to nothing of it (v is random): each opens to its K̄. Put right in the caller's own memory while
  // it is being opened (here: when the first hash takes something in, and again at every one after), it still opens
  // to that K̄: were it read again, the message it decodes to would be found to make it, and the true secret given.
  for (const damage of [(c: Uint8Array) => {
    for (let i = 0; i < 40; i++) c[N_BYTES + 13 * i] ^= 0x10;
  }, (c: Uint8Array) => void crypto.getRandomValues(c.subarray(N_BYTES, N_BYTES + CODE_BYTES))]) {
    const damaged = cipherText.slice();
    damage(damaged);
    const expected = rejection(damaged);
    assert(expected !== shared);
    assertEquals(hex(hqc5.decapsulate(damaged.slice(), secretKey)), expected);
    const mine = damaged.slice();
    let changes = 0;
    const { made } = hashesOf(() => hqc5.decapsulate(mine, secretKey), () => (changes++, mine.set(cipherText)));
    assert(changes > 3 && hex(mine) === hex(cipherText));
    assertEquals(hex(made), expected);
    // and the other way round: an honest ciphertext, damaged in the caller's memory meanwhile, opens to the secret
    const honest = cipherText.slice();
    assertEquals(hex(hashesOf(() => hqc5.decapsulate(honest, secretKey), () => damage(honest)).made), shared);
  }
  // a public key that changes while it is encapsulated to: the ciphertext is one to the key as it came
  const key = publicKey.slice(), drawn = random(48);
  const sent = hashesOf(() => hqc5.encapsulate(key, drawn), () => void crypto.getRandomValues(key.subarray(0, PUBLIC_KEY - 1))).made;
  assert(hex(key) !== hex(publicKey));
  assertEquals([hex(sent.cipherText), hex(sent.sharedSecret)], [hex(hqc5.encapsulate(publicKey, drawn).cipherText), hex(hqc5.decapsulate(sent.cipherText, secretKey))]);
});

Deno.test("hqc: bytes handed in as a Node Buffer, whose slice is no copy, are taken as any bytes: nothing of the caller's is shared or changed", () => {
  const seed = Buffer.alloc(32, 0x11), pair = hqc5.keygen(seed), plain = hqc5.keygen(new Uint8Array(32).fill(0x11));
  assertEquals([hex(pair.publicKey), hex(pair.secretKey)], [hex(plain.publicKey), hex(plain.secretKey)]);
  // the secret key is its own bytes: emptied (as the channel empties it after use), the seed is as it was, and the other way round
  assert(pair.secretKey.buffer !== seed.buffer);
  pair.secretKey.fill(0);
  assertEquals(hex(seed), "11".repeat(32));
  const drawn = Buffer.alloc(48, 0x22), sent = hqc5.encapsulate(Buffer.from(plain.publicKey), drawn), same = hqc5.encapsulate(plain.publicKey, new Uint8Array(48).fill(0x22));
  assertEquals([hex(drawn), hex(sent.cipherText), hex(sent.sharedSecret)], ["22".repeat(48), hex(same.cipherText), hex(same.sharedSecret)]);
  const ct = Buffer.from(sent.cipherText), sk = Buffer.from(plain.secretKey);
  assertEquals([hex(hqc5.decapsulate(ct, sk)), hex(ct), hex(sk)], [hex(sent.sharedSecret), hex(sent.cipherText), hex(plain.secretKey)]);
});

/** The long checks, shared out among workers (test/hqc_worker.ts); what comes back is added up. */
async function shared(jobs: Job[]): Promise<Done> {
  const workers = Math.max(1, Math.min(jobs.length, (navigator.hardwareConcurrency || 4) - 2, 16)), total: Done = { done: 0, refused: 0, wrong: [], slowest: 0 };
  let next = 0, failed = false;
  await Promise.all(Array.from({ length: workers }, async () => {
    const w = new Worker(new URL("./hqc_worker.ts", import.meta.url), { type: "module" });
    try {
      // (where one worker fails, the others take no more: the check has failed, and ends)
      while (!failed && next < jobs.length) {
        const job = jobs[next++];
        const done = await new Promise<Done>((ok, no) => {
          w.onmessage = (ev) => ok(ev.data);
          w.onerror = (ev) => (ev.preventDefault(), failed = true, no(new Error(`a worker failed: ${ev.message}`)));
          w.postMessage(job);
        });
        total.done += done.done;
        total.refused += done.refused;
        total.wrong.push(...done.wrong);
        total.slowest = Math.max(total.slowest, done.slowest);
      }
    } finally {
      w.terminate();
    }
  }));
  return total;
}

/** A key pair and a ciphertext to it, with what the specification says a wrong ciphertext opens to: K̄ = J(H(ek) || sigma || c). */
function standing() {
  const { publicKey, secretKey } = hqc5.keygen(), { cipherText, sharedSecret } = hqc5.encapsulate(publicKey);
  const hEk = sha3_256.create().update(publicKey).update(Uint8Array.of(1)).digest(), expanded = shake256.create().update(secretKey).update(Uint8Array.of(32));
  expanded.xofInto(new Uint8Array(32));
  return { publicKey, secretKey, cipherText, shared: hex(sharedSecret), hEk, sigma: expanded.xofInto(new Uint8Array(32)) };
}

Deno.test("hqc: a ciphertext with any one bit changed opens, without an error, to another secret: every one of its 115,368 bits in turn", async () => {
  const s = standing(), bits = 8 * CIPHERTEXT, piece = 512, jobs: Job[] = [];
  for (let from = 0; from < bits; from += piece) jobs.push({ what: "bits", secretKey: s.secretKey, cipherText: s.cipherText, shared: s.shared, hEk: s.hEk, sigma: s.sigma, from, to: Math.min(bits, from + piece) });
  const done = await shared(jobs);
  assertEquals([done.done, done.wrong], [115_368, []]);
});

Deno.test("hqc: 10,000 ciphertexts and 10,000 public keys of random bytes break nothing, and none takes ten times an honest one", async () => {
  const s = standing(), jobs: Job[] = [];
  for (let i = 0; i < 40; i++) {
    jobs.push({ what: "ciphertexts", secretKey: s.secretKey, cipherText: s.cipherText, hEk: s.hEk, sigma: s.sigma, count: 250 });
    // as they come (seven in eight have a bit set that no key has, and are refused as no public key) ...
    jobs.push({ what: "keys", publicKey: s.publicKey, count: 250, clean: false });
    // ... and as many again with those three bits left unset: every one of these is encapsulated to
    jobs.push({ what: "keys", publicKey: s.publicKey, count: 250, clean: true });
  }
  const sorts = { ciphertexts: await shared(jobs.filter((j) => j.what === "ciphertexts")), keys: await shared(jobs.filter((j) => j.what === "keys" && !j.clean)), clean: await shared(jobs.filter((j) => j.what === "keys" && j.clean)) };
  assertEquals([sorts.ciphertexts.done, sorts.keys.done, sorts.clean.done], [10_000, 10_000, 10_000]);
  assertEquals([sorts.ciphertexts.wrong, sorts.keys.wrong, sorts.clean.wrong], [[], [], []]);
  assertEquals(sorts.clean.refused, 0, "a key with no bit set that none has is encapsulated to");
  assert(sorts.keys.refused > 8_000 && sorts.keys.refused < 9_400, `of 10,000 random keys about seven in eight are refused (${sorts.keys.refused})`);
  for (const [what, d] of Object.entries(sorts)) assert(d.slowest <= 10, `${what}: the slowest took ${d.slowest.toFixed(1)} times an honest one`);
});
