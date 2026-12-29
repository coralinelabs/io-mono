// Byte helpers shared by every part. Platform-neutral: runs in browsers and in Deno.

export { fromB64u as unb64, toB64u as b64 } from "./note.ts";
export { hash2 } from "./suite.ts";

export const utf8 = new TextEncoder();
/** Bytes read as text exactly: what is not UTF-8 is an error, and a byte-order mark is a character like any other (never dropped). */
export const unutf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Many pieces as one (a list of any length: nothing is passed as arguments). */
export function gather(parts: Uint8Array[]): Uint8Array {
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) (out.set(p, at), at += p.length);
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * Characters that move the cursor, erase, or reorder what a screen shows: C0 controls but tab and newline, DEL, the C1
 * controls (U+0080-U+009F: some terminals obey them), and the Unicode marks that change direction or break lines.
 */
// deno-lint-ignore no-control-regex -- matching control characters is the point
export const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;

/**
 * Characters a person cannot see, or that change how the text beside them is laid out: controls, invisible spaces and
 * joiners, direction marks, variation selectors, tags. A fixed list (never "as this runtime knows them"): what is
 * refused or marked must be the same on every device. A name a person reads holds none of them; a script shows each.
 */
// deno-lint-ignore no-control-regex -- matching control characters is the point
export const UNSEEN = new RegExp(
  "[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u00a0\\u00ad\\u034f\\u061c\\u115f\\u1160\\u1680\\u17b4\\u17b5\\u180b-\\u180f\\u2000-\\u200f\\u2028-\\u202f\\u205f-\\u206f\\u2800\\u3000\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff0-\\uffff\\u{1d159}\\u{1d173}-\\u{1d17a}\\u{1bca0}-\\u{1bca3}\\u{e0000}-\\u{e0fff}]",
  "u",
);

export function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export function random(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function unhex(text: string): Uint8Array {
  if (text.length % 2 || !/^[0-9a-f]*$/i.test(text)) throw new Error("not hex");
  return Uint8Array.from(text.match(/../g) ?? [], (h) => parseInt(h, 16));
}

/** SHA-256 for verifying release tarball checksums only. */
export async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", concat(...parts) as BufferSource));
}

/** A body read only up to `max` bytes (with optional timeout/abort): whoever sends it does not decide how much memory or time the reader spends. */
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  let timedOut = false;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    void reader.cancel().catch(() => {});
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      await reader.cancel().catch(() => {});
      throw new Error("request aborted");
    }
    opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = opts.timeoutMs !== undefined && opts.timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true;
      void reader.cancel().catch(() => {});
    }, opts.timeoutMs)
    : undefined;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((size += value.length) > max) {
        await reader.cancel().catch(() => {});
        throw new Error(`more than ${max} bytes`);
      }
      chunks.push(value);
    }
    if (timedOut) throw new Error("request body timed out");
    if (aborted) throw new Error("request aborted");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return gather(chunks);
}
