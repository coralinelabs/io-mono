// One of the workers test/hqc_test.ts hands its long checks to (one ciphertext with each of its bits changed in turn;
// thousands of keys and ciphertexts of random bytes): each job is done here from beginning to end, and what did not
// hold comes back in words.
import { sha3_256 } from "@noble/hashes/sha3.js";
import { CIPHERTEXT, hqc5, PUBLIC_KEY } from "../src/core/hqc/hqc5.ts";

export type Job =
  // every bit of `cipherText` from `from` up to `to`, changed alone: it opens, without an error, to K̄ = J(hEk || sigma || c)
  | { what: "bits"; secretKey: Uint8Array; cipherText: Uint8Array; shared: string; hEk: Uint8Array; sigma: Uint8Array; from: number; to: number }
  // `count` ciphertexts of random bytes: each opens to its K̄, in no more than ten times an honest one's time
  | { what: "ciphertexts"; secretKey: Uint8Array; cipherText: Uint8Array; hEk: Uint8Array; sigma: Uint8Array; count: number }
  // `count` public keys of random bytes (`clean`: with the bits no key has set left unset): each is refused as no
  // public key or encapsulated to, in no more than ten times an honest one's time
  | { what: "keys"; publicKey: Uint8Array; count: number; clean: boolean };
export interface Done {
  done: number;
  refused: number; // (keys: how many were no public key)
  wrong: string[]; // what did not hold: the first few
  slowest: number; // the longest a hostile one took, in honest ones
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const J = Uint8Array.of(3);
const rejection = (hEk: Uint8Array, sigma: Uint8Array, c: Uint8Array) => hex(sha3_256.create().update(hEk).update(sigma).update(c).update(J).digest());
const timed = (f: () => void): number => {
  const t = performance.now();
  f();
  return performance.now() - t;
};
const median = (all: number[]) => all.sort((a, b) => a - b)[all.length >> 1];
/**
 * How long something took, in honest ones. What is asked is how much work an input makes, and a clock also counts
 * whatever else the computer was doing: one that seems too slow is run again, and its quickest run is its time.
 */
function inHonest(ms: number, again: () => void, honest: number): number {
  for (let i = 0; i < 5 && ms > 10 * honest; i++) ms = Math.min(ms, timed(again));
  return ms / honest;
}

function work(job: Job): Done {
  const out: Done = { done: 0, refused: 0, wrong: [], slowest: 0 }, say = (what: string) => void (out.wrong.length < 5 && out.wrong.push(what));
  if (job.what === "bits") {
    const c = job.cipherText.slice();
    for (let bit = job.from; bit < job.to; bit++, out.done++) {
      c[bit >> 3] ^= 1 << (bit & 7);
      try {
        const got = hex(hqc5.decapsulate(c, job.secretKey));
        if (got === job.shared) say(`bit ${bit} changed: the same secret`);
        else if (got !== rejection(job.hEk, job.sigma, c)) say(`bit ${bit} changed: not the secret the specification gives it`);
      } catch (e) {
        say(`bit ${bit} changed: ${(e as Error).message}`);
      }
      c[bit >> 3] ^= 1 << (bit & 7);
    }
  } else if (job.what === "ciphertexts") {
    const honest = median(Array.from({ length: 9 }, () => timed(() => hqc5.decapsulate(job.cipherText, job.secretKey))));
    for (; out.done < job.count; out.done++) {
      const c = crypto.getRandomValues(new Uint8Array(CIPHERTEXT));
      try {
        let got = "";
        const ms = timed(() => got = hex(hqc5.decapsulate(c, job.secretKey)));
        if (got !== rejection(job.hEk, job.sigma, c)) say(`random ciphertext ${out.done}: not the secret the specification gives it`);
        out.slowest = Math.max(out.slowest, inHonest(ms, () => hqc5.decapsulate(c, job.secretKey), honest));
      } catch (e) {
        say(`random ciphertext ${out.done}: ${(e as Error).message}`);
      }
    }
  } else {
    const honest = median(Array.from({ length: 9 }, () => timed(() => hqc5.encapsulate(job.publicKey))));
    for (; out.done < job.count; out.done++) {
      const pk = crypto.getRandomValues(new Uint8Array(PUBLIC_KEY));
      if (job.clean) pk[PUBLIC_KEY - 1] &= 0x1f;
      // (true: it was refused as no public key, which is the one thing it may throw)
      const once = (): boolean => {
        try {
          const { cipherText, sharedSecret } = hqc5.encapsulate(pk);
          if (cipherText.length !== CIPHERTEXT || sharedSecret.length !== 32) say(`random key ${out.done}: an answer of another size`);
          return false;
        } catch (e) {
          if ((e as Error).message !== "hqc: not a public key") say(`random key ${out.done}: ${(e as Error).message}`);
          return true;
        }
      };
      let refused = false;
      const ms = timed(() => refused = once());
      if (refused) out.refused++;
      out.slowest = Math.max(out.slowest, inHonest(ms, once, honest));
    }
  }
  return out;
}

// (this file is only ever a worker: the test takes its types and nothing else)
const me = globalThis as unknown as { onmessage: ((ev: MessageEvent<Job>) => void) | null; postMessage(done: Done): void };
me.onmessage = (ev) => me.postMessage(work(ev.data));
