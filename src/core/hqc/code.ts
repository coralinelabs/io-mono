// The code HQC-5 hides its message in (the HQC team's specification 5.1, section 3.5): a message of 32 bytes becomes
// 90 bytes of a shortened Reed-Solomon code over the field of 256 elements, which mends up to 29 wrong bytes, and each
// of those bytes becomes a codeword of the Reed-Muller code RM(1, 7), 128 bits, written five times over.
// From @webpqc/hqc 0.0.1 (src/gf256.ts, src/reedSolomon.ts, src/reedMuller.ts; MIT, LICENSE beside this file), cut
// down to HQC-5: see hqc5.ts.
//
// What is encoded and decoded is secret. Decoding does the same steps whatever the word holds, as the reference
// implementation's does: no table is read at a place the word chooses, and what a comparison finds is carried on as
// a mask, never as a branch. It never fails: it gives its best reading of any word.
import { clmul16 } from "./gf2x.ts";

/** n1, k1 and t1 of the shortened Reed-Solomon code [90, 32, 59], and how often a Reed-Muller codeword is written. */
export const N1 = 90, K = 32, T = 29, COPIES = 5;
/** The code's length in words of 32 bits: 90 bytes, each as 5 × 128 bits. */
export const CODE_WORDS = N1 * COPIES * 4;

// ---- the field of 256 elements: F2[X]/(X^8 + X^4 + X^3 + X + 1), a byte's bit i the coefficient of X^i ----

export function gfMul(a: number, b: number): number {
  let r = clmul16(a, b), h = r >>> 8;
  // X^8 = X^4 + X^3 + X + 1: laid over twice, the product's fifteen bits are eight
  r = (r & 0xff) ^ h ^ (h << 1) ^ (h << 3) ^ (h << 4);
  h = r >>> 8;
  return (r & 0xff) ^ h ^ (h << 1) ^ (h << 3) ^ (h << 4);
}

/** 1/a, as a^254 (by the chain 1 2 3 4 7 11 15 30 60 120 127 254); of 0 it is 0. */
export function gfInverse(a: number): number {
  let inv = gfMul(a, a); // a^2
  let t1 = gfMul(inv, a); // a^3
  inv = gfMul(inv, inv); // a^4
  const t2 = gfMul(inv, t1); // a^7
  t1 = gfMul(inv, t2); // a^11
  inv = gfMul(t1, inv); // a^15
  inv = gfMul(inv, inv); // a^30
  inv = gfMul(inv, inv); // a^60
  inv = gfMul(inv, inv); // a^120
  inv = gfMul(inv, t2); // a^127
  return gfMul(inv, inv); // a^254
}

/** 0xff if x is not 0, else 0 (x a byte). */
const nonzero = (x: number): number => (-x >> 8) & 0xff;

// ---- the Reed-Solomon code ----

const ALPHA = 0x03; // the field's primitive element
/** alpha^e, for an exponent that is no secret. */
function alphaTo(e: number): number {
  let r = 1;
  for (let i = 0; i < e; i++) r = gfMul(r, ALPHA);
  return r;
}

/** rs_generator_polynomial, (X + alpha)(X + alpha^2)…(X + alpha^58), from its constant term up (section 3.5.2). */
// deno-fmt-ignore
export const GENERATOR: Uint8Array = Uint8Array.of(
  35, 203, 35, 52, 165, 121, 125, 73, 136, 42, 235, 82, 232, 122, 67, 98, 51, 188, 230, 82,
  164, 117, 103, 184, 209, 218, 244, 181, 122, 10, 25, 138, 216, 182, 225, 145, 100, 244, 5, 142,
  213, 238, 15, 150, 59, 28, 244, 222, 252, 85, 125, 59, 52, 215, 180, 34, 173, 208, 1,
);

/** alpha^((i + 1) · j), for the syndromes i in [0, 2 t1) and the places j in [1, n1): at i · (n1 − 1) + j − 1. */
const SYNDROME_POWERS = new Uint8Array(2 * T * (N1 - 1));
for (let i = 0; i < 2 * T; i++) {
  const base = alphaTo(i + 1);
  for (let j = 0, p = 1; j < N1 - 1; j++) SYNDROME_POWERS[i * (N1 - 1) + j] = p = gfMul(p, base);
}

/** beta^j for j in [1, t1], beta = alpha^−(n1 − k1 + i), the inverse of what locates the message's byte i: at i · t1 + j − 1. */
const PLACE_POWERS = new Uint8Array(K * T);
for (let i = 0; i < K; i++) {
  const beta = alphaTo(255 - (N1 - K + i));
  for (let j = 0, p = 1; j < T; j++) PLACE_POWERS[i * T + j] = p = gfMul(p, beta);
}

/** RS.Encode: a message of k1 bytes as a codeword of n1, the message its last k1 bytes, by a shift register. */
export function rsEncode(message: Uint8Array): Uint8Array {
  const codeword = new Uint8Array(N1), r = N1 - K;
  for (let i = 0; i < K; i++) {
    const gate = message[K - 1 - i] ^ codeword[r - 1];
    for (let j = r - 1; j > 0; j--) codeword[j] = codeword[j - 1] ^ gfMul(gate, GENERATOR[j]);
    codeword[0] = gfMul(gate, GENERATOR[0]);
  }
  codeword.set(message.subarray(0, K), r);
  return codeword;
}

/** RS.Decode.ComputeSyndromes: syndrome i is the word, read as a polynomial, at alpha^(i + 1). */
export function syndromes(word: Uint8Array): Uint8Array {
  const s = new Uint8Array(2 * T);
  for (let i = 0, p = 0; i < 2 * T; i++) {
    let v = word[0];
    for (let j = 1; j < N1; j++, p++) v ^= gfMul(word[j], SYNDROME_POWERS[p]);
    s[i] = v;
  }
  return s;
}

/**
 * RS.Decode.ComputeErrorLocatorPolynomial: Berlekamp's algorithm as the reference implementation runs it, each step's
 * change worked out and then kept or dropped by a mask.
 */
export function locator(s: Uint8Array): Uint8Array {
  const sigma = new Uint8Array(T + 1), before = new Uint8Array(T + 1), shifted = new Uint8Array(T + 1); // sigma; sigma as the step began; X^(mu − rho) · sigma_rho
  let degree = 0, degreeRho = 0, rho = -1, dRho = 1, d = s[0];
  sigma[0] = 1;
  shifted[1] = 1;
  for (let mu = 0; mu < 2 * T; mu++) {
    const last = mu + 1 < T ? mu + 1 : T;
    before.set(sigma);
    const degreeBefore = degree, ratio = gfMul(d, gfInverse(dRho));
    for (let i = 1; i <= last; i++) sigma[i] ^= gfMul(ratio, shifted[i]);
    const degreeShifted = mu - rho + degreeRho;
    // all ones where the discrepancy is not zero and sigma's degree grows: this step's sigma becomes the one kept
    const promote = (-d >> 31) & ((degreeBefore - degreeShifted) >> 31);
    degree ^= promote & (degreeShifted ^ degree);
    for (let i = T; i > 0; i--) shifted[i] = (promote & before[i - 1]) ^ (~promote & shifted[i - 1]);
    degreeRho ^= promote & (degreeBefore ^ degreeRho);
    rho ^= promote & (mu ^ rho);
    dRho ^= promote & (d ^ dRho);
    if (mu + 1 < 2 * T) {
      d = s[mu + 1];
      for (let i = 1; i <= last; i++) d ^= gfMul(sigma[i], s[mu + 1 - i]);
    }
  }
  before.fill(0);
  shifted.fill(0);
  return sigma;
}

/** A polynomial of degree at most t1 at the inverse of what locates the message's byte i. */
function at(poly: Uint8Array, i: number): number {
  let v = poly[0];
  for (let j = 1, p = i * T; j <= T; j++, p++) v ^= gfMul(poly[j], PLACE_POWERS[p]);
  return v;
}

/** RS.Decode.ComputeErrorPositions: 1 for each byte of the message whose place is a root of sigma. */
export function positions(sigma: Uint8Array): Uint8Array {
  const wrong = new Uint8Array(K);
  for (let i = 0; i < K; i++) wrong[i] = (nonzero(at(sigma, i)) & 1) ^ 1;
  return wrong;
}

/** RS.Decode.CorrectErrors: the message's bytes, each wrong one mended by its error's value (Forney's algorithm). */
export function correct(word: Uint8Array, s: Uint8Array, sigma: Uint8Array, wrong: Uint8Array): Uint8Array {
  const z = new Uint8Array(T + 1), odd = new Uint8Array(T + 1), message = new Uint8Array(K);
  // the polynomial that gives an error's value
  z[0] = 1;
  for (let i = 0; i < T; i++) {
    let v = s[i];
    for (let j = 0; j < i; j++) v ^= gfMul(sigma[j + 1], s[i - 1 - j]);
    z[i + 1] = v ^ sigma[i + 1];
  }
  // X times sigma's derivative: its odd terms
  for (let i = 1; i <= T; i += 2) odd[i] = sigma[i];
  for (let i = 0; i < K; i++) {
    const above = at(z, i), below = at(odd, i);
    message[i] = word[N1 - K + i] ^ (nonzero(wrong[i]) & nonzero(below) & gfMul(above, gfInverse(below)));
  }
  z.fill(0);
  odd.fill(0);
  return message;
}

/** RS.Decode: the message of a word of n1 bytes, as well as it can be read. */
export function rsDecode(word: Uint8Array): Uint8Array {
  const s = syndromes(word), sigma = locator(s), wrong = positions(sigma), message = correct(word, s, sigma, wrong);
  s.fill(0);
  sigma.fill(0);
  wrong.fill(0);
  return message;
}

// ---- the Reed-Muller code, written five times ----

/** dRM.Encode: each of the n1 bytes as its codeword of RM(1, 7) (the byte times rm_generator_matrix), five times. */
export function rmEncode(message: Uint8Array): Uint32Array {
  const codeword = new Uint32Array(CODE_WORDS);
  for (let i = 0, p = 0; i < N1; i++) {
    const b = message[i];
    let w = -((b >> 7) & 1);
    w ^= -(b & 1) & 0x55555555;
    w ^= -((b >> 1) & 1) & 0x33333333;
    w ^= -((b >> 2) & 1) & 0x0f0f0f0f;
    w ^= -((b >> 3) & 1) & 0xff00ff00;
    w ^= -((b >> 4) & 1) & 0xffff0000;
    const w0 = w;
    w ^= -((b >> 5) & 1);
    const w1 = w;
    w ^= -((b >> 6) & 1);
    const w3 = w;
    w ^= -((b >> 5) & 1);
    const w2 = w;
    for (let j = 0; j < COPIES; j++, p += 4) {
      codeword[p] = w0;
      codeword[p + 1] = w1;
      codeword[p + 2] = w2;
      codeword[p + 3] = w3;
    }
  }
  return codeword;
}

/**
 * dRM.Decode: each run of five words of 128 bits as the byte whose codeword is nearest. The five are added up bit by
 * bit, a Hadamard transform of the sums says how well each codeword fits, and the best fit's place is the byte: its
 * top bit by the sign there, and of equal fits the first.
 */
export function rmDecode(word: Uint32Array): Uint8Array {
  const message = new Uint8Array(N1), sums = new Int16Array(128), fits = new Int16Array(128);
  for (let i = 0, p = 0; i < N1; i++) {
    // dRM.Decode.ExpandAndSum
    sums.fill(0);
    for (let j = 0; j < COPIES; j++) {
      for (let part = 0; part < 4; part++, p++) {
        const w = word[p];
        for (let bit = 0; bit < 32; bit++) sums[32 * part + bit] += (w >>> (bit ^ 7)) & 1;
      }
    }
    // dRM.Decode.Hadamard: seven stages, from one array to the other and back; the last one ends in `fits`
    let from = sums, to = fits;
    for (let stage = 0; stage < 7; stage++) {
      for (let j = 0; j < 64; j++) {
        to[j] = from[2 * j] + from[2 * j + 1];
        to[j + 64] = from[2 * j] - from[2 * j + 1];
      }
      [from, to] = [to, from];
    }
    fits[0] -= 64 * COPIES; // (the bits were added as 0 and 1, not as −1 and 1)
    // dRM.Decode.FindPeaks
    let peak = 0, value = 0, place = 0;
    for (let j = 0; j < 128; j++) {
      const t = fits[j], positive = -t >> 31, size = (positive & t) | (~positive & -t), greater = (peak - size) >> 31;
      value ^= greater & (value ^ t);
      place ^= greater & (place ^ j);
      peak ^= greater & (peak ^ size);
    }
    message[i] = place | ((-value >> 31) & 0x80);
  }
  sums.fill(0);
  fits.fill(0);
  return message;
}

/** C.Encode: a message of 32 bytes as the 57,600 bits of its codeword. */
export function encode(message: Uint8Array): Uint32Array {
  const outer = rsEncode(message), codeword = rmEncode(outer);
  outer.fill(0);
  return codeword;
}

/** C.Decode: the message of 32 bytes that a word of 57,600 bits is nearest to, as well as it can be read. */
export function decode(word: Uint32Array): Uint8Array {
  const outer = rmDecode(word), message = rsDecode(outer);
  outer.fill(0);
  return message;
}
