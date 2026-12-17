// HQC-5's vectors and their product: F2[X]/(X^n − 1), n = 57,637 (the HQC team's specification 5.1, section 3.4).
// From @webpqc/hqc 0.0.1 (src/gf2x.ts and src/utils.ts; MIT, LICENSE beside this file), cut down to HQC-5: see hqc5.ts.
//
// A vector is 1,802 words of 32 bits: bit i of the vector is bit (i mod 32) of word ⌊i / 32⌋, and as bytes it is
// little-endian, bit i in bit (i mod 8) of byte ⌊i / 8⌋. Words are made from bytes and back one byte at a time (never
// by looking at the same memory two ways), so that nothing here depends on which end a computer keeps first.
//
// One operand of every product is a secret vector with few bits set. The product takes no advantage of that: it does
// the same steps and touches the same memory whatever the operands hold, with no table and no branch that a bit of
// them chooses (specification 5.1, section 3.4). It is made of the runtime's 32-bit multiplication (Math.imul), where
// the reference implementation has masks and shifts alone: that this takes the same time whatever it is given is the
// runtime's and the processor's to keep. JavaScript promises nothing about time (SPEC §3).

/** n, the length of a vector in bits (a prime, so that X^n − 1 has two irreducible factors only). */
export const N = 57637;
/** A vector's length in bytes and in words. */
export const N_BYTES = 7205, N_WORDS = 1802;
const REM = N & 31; // the bits of the last word that are the vector's

/**
 * Two 16-bit values multiplied as polynomials over F2, by integer multiplications alone. Each operand is taken apart
 * into three values that hold every third bit, so that where two of them are multiplied, each third bit of the
 * product counts the pairs of bits that meet there: at most six, which the three bits there hold, and whose lowest
 * bit is the coefficient. A product is below 2^32, which Math.imul gives exactly.
 */
export function clmul16(x: number, y: number): number {
  const x0 = x & 0x9249, x1 = x & 0x2492, x2 = x & 0x4924;
  const y0 = y & 0x9249, y1 = y & 0x2492, y2 = y & 0x4924;
  const z0 = Math.imul(x0, y0) ^ Math.imul(x1, y2) ^ Math.imul(x2, y1);
  const z1 = Math.imul(x0, y1) ^ Math.imul(x1, y0) ^ Math.imul(x2, y2);
  const z2 = Math.imul(x0, y2) ^ Math.imul(x1, y1) ^ Math.imul(x2, y0);
  return (z0 & 0x49249249) | (z1 & 0x92492492) | (z2 & 0x24924924);
}

/** r[ro], r[ro + 1] = x · y for two words, by Karatsuba over their halves. */
function clmul32(r: Uint32Array, ro: number, x: number, y: number): void {
  const xl = x & 0xffff, xh = x >>> 16, yl = y & 0xffff, yh = y >>> 16;
  const lo = clmul16(xl, yl), hi = clmul16(xh, yh), mid = clmul16(xl ^ xh, yl ^ yh) ^ lo ^ hi;
  r[ro] = lo ^ (mid << 16);
  r[ro + 1] = hi ^ (mid >>> 16);
}

/**
 * r[ro .. ro + 2n) = a[ao .. ao + n) · b[bo .. bo + n), by Karatsuba down to one word. r overlaps neither a nor b nor
 * t from `to` on, which is this call's working memory: `workingWords(n)` words of it.
 */
function karatsuba(r: Uint32Array, ro: number, a: Uint32Array, ao: number, b: Uint32Array, bo: number, n: number, t: Uint32Array, to: number): void {
  if (n === 1) return clmul32(r, ro, a[ao], b[bo]);
  const m = n >> 1, n1 = n - m, child = to + 4 * n1;
  // the low halves' product and the high halves', each written where it belongs in r
  karatsuba(r, ro, a, ao, b, bo, m, t, child);
  karatsuba(r, ro + 2 * m, a, ao + m, b, bo + m, n1, t, child);
  // the product of the halves' sums
  const ta = to, tb = to + n1, mid = to + 2 * n1;
  for (let i = 0; i < m; i++) {
    t[ta + i] = a[ao + i] ^ a[ao + m + i];
    t[tb + i] = b[bo + i] ^ b[bo + m + i];
  }
  if (n1 > m) {
    t[ta + m] = a[ao + 2 * m];
    t[tb + m] = b[bo + 2 * m];
  }
  karatsuba(t, mid, t, ta, t, tb, n1, t, child);
  // r += (that product + the low one + the high one) · X^(32m)
  const high = ro + 2 * m;
  for (let i = 0; i < 2 * m; i++) t[mid + i] ^= r[ro + i] ^ r[high + i];
  for (let i = 2 * m; i < 2 * n1; i++) t[mid + i] ^= r[high + i];
  for (let i = 0; i < 2 * n1; i++) r[ro + m + i] ^= t[mid + i];
}

/** How many words of working memory `karatsuba` takes for operands of n words. */
function workingWords(n: number): number {
  let size = 0;
  while (n > 1) {
    n -= n >> 1;
    size += 4 * n;
  }
  return size;
}

const product = new Uint32Array(2 * N_WORDS), working = new Uint32Array(workingWords(N_WORDS));

/**
 * o = a · b in F2[X]/(X^n − 1), for vectors of n bits. o may be a or b. (Operands are 1,802 whole words, three bits
 * more than n: a ciphertext's u may come with those set. Then this gives what the reference implementation's
 * reduction gives, the product's bits from n up laid over its first n and those from 2n up left out, which is not
 * that product; such a ciphertext is never the one its own message makes, and opens to K̄ like any other that is not.)
 */
export function mul(o: Uint32Array, a: Uint32Array, b: Uint32Array): void {
  karatsuba(product, 0, a, 0, b, 0, N_WORDS, working, 0);
  // X^n = 1: the product's upper half is laid over its lower half
  for (let i = 0; i < N_WORDS; i++) o[i] = product[i] ^ (product[i + N_WORDS - 1] >>> REM) ^ (product[i + N_WORDS] << (32 - REM));
  o[N_WORDS - 1] &= (1 << REM) - 1;
}

/** Nothing of the last products stays in this module's working memory. */
export function forget(): void {
  product.fill(0);
  working.fill(0);
}

/** `length` bytes of `bytes` from `at`, as a vector's words (the rest of them zero). */
export function words(bytes: Uint8Array, at: number, length: number): Uint32Array {
  const v = new Uint32Array(N_WORDS);
  for (let i = 0; i < length; i++) v[i >>> 2] |= bytes[at + i] << (8 * (i & 3));
  return v;
}

/** The first `length` bytes of the vector `v`, written into `out` from `at`. */
export function unwords(out: Uint8Array, at: number, v: Uint32Array, length: number): void {
  for (let i = 0; i < length; i++) out[at + i] = v[i >>> 2] >>> (8 * (i & 3));
}
