// A browser hands a single sealed request to the owner's session. Only the computer's
// root key opens it. The request proves which browser asked. Admission is a separate
// owner action, after checking the local workspace and showing the person the request.
import { b64, concat, hex, unb64, unutf8, utf8 } from "./bytes.ts";
import { deviceLabel } from "./channel.ts";
import { checkPublic, type Identity, type Public, sameKey, sign, verify } from "./keys.ts";
import { fpOfPublic5, isPlainObject } from "./names5.ts";
import { decodeLetNote } from "./note.ts";
import { BROWSER_REQUEST_MS } from "./owner_enrollment.ts";
import { openBrowserEnvelope, relayOk, sealBrowserEnvelope, takes, typedNumbers } from "./setup.ts";
import { encodeTuple, hash2, id, SIZE } from "./suite.ts";

const PREFIX = "io-connect1.";
const DOMAIN = "browser request";
export const BROWSER_REQUEST_MOST = 32_768; // ASCII characters, including the prefix
export { BROWSER_REQUEST_MS };

interface Request {
  name: string;
  relay: string;
  text: string; // Private io-let5 note. Always inside the envelope and signed in full.
}

const invalid = () => new Error("Couldn't verify this browser request. Copy a new request from Io.");

/** Normalize a typed 6-digit check number (spaces/dashes optional) to "XXX XXX", or "" if invalid. */
export const normalizeCheckCode = (text: unknown): string => typedNumbers(text);

function read(value: unknown, rootFp: Uint8Array): { data: Request; device: Public; expires: number } {
  if (!isPlainObject(value, ["name", "relay", "text"])) throw invalid();
  const { name, relay, text } = value;
  if (
    typeof name !== "string" || !takes(name) || typeof relay !== "string" || !relayOk(relay) ||
    typeof text !== "string" || text.length > BROWSER_REQUEST_MOST || text.trim() !== text
  ) throw invalid();
  const note = decodeLetNote(text);
  try {
    const device = { sign: b64(note.public.sign), agree: b64(note.public.agree) };
    if (
      note.target !== hex(id(rootFp)) || note.requestId.length !== SIZE.id ||
      deviceLabel(note.label) !== note.label || !checkPublic(device)
    ) throw invalid();
    return { data: { name, relay, text }, device, expires: note.expires };
  } finally {
    note.token.fill(0);
  }
}

function current(expires: number): void {
  const left = expires - Date.now();
  if (left <= 0) throw new Error("This browser request expired. Start again in Io.");
  if (left > BROWSER_REQUEST_MS) throw new Error("Check the clocks on both computers, then copy a new request from Io.");
}

/** These digits distinguish the two windows' requests. They never grant access on their own. */
async function checkNumber(sealed: Uint8Array): Promise<string> {
  const digest = await hash2(encodeTuple("browser-request-number", sealed));
  let value = 0;
  for (let i = 0; i < 5; i++) value = value * 256 + digest[i];
  const digits = String(value % 1_000_000).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/**
 * The signature covers the full recipient fingerprint and the exact JSON bytes,
 * including the browser key, target, request ID, label, expiry and token in the note.
 * The setup envelope protects both signature and body. Save this ciphertext for
 * retries, since sealing the same note again produces a different check number.
 */
export async function sealBrowserRequest(
  me: Identity,
  root: Public,
  name: string,
  relay: string,
  text: string,
): Promise<{ request: string; code: string }> {
  const spent: Uint8Array[] = [];
  try {
    const rootFp = await fpOfPublic5(root);
    const { data, device, expires } = read({ name, relay, text }, rootFp);
    if (!sameKey(me.pub, device) || sameKey(device, root)) throw invalid();
    current(expires);
    const body = utf8.encode(JSON.stringify(data));
    spent.push(body);
    const message = encodeTuple("browser-request", rootFp, body);
    spent.push(message);
    const sig = unb64(await sign(me, DOMAIN, message), SIZE.signature);
    spent.push(sig);
    const plain = concat(sig, body);
    spent.push(plain);
    const sealed = await sealBrowserEnvelope(root, plain);
    const request = PREFIX + b64(sealed);
    if (request.length > BROWSER_REQUEST_MOST) throw invalid();
    return { request, code: await checkNumber(sealed) };
  } catch {
    throw invalid();
  } finally {
    for (const bytes of spent) bytes.fill(0);
  }
}

/** The caller must check name and relay against local records before asking the owner. */
export async function openBrowserRequest(root: Identity, request: string): Promise<Request & { code: string }> {
  let plain: Uint8Array | undefined, message: Uint8Array | undefined;
  let verified: Request & { code: string }, until: number;
  try {
    if (typeof request !== "string" || request.length > BROWSER_REQUEST_MOST || !request.startsWith(PREFIX)) throw invalid();
    const sealed = unb64(request.slice(PREFIX.length));
    plain = await openBrowserEnvelope(root.party, sealed);
    if (!plain || plain.length <= SIZE.signature) throw invalid();
    const body = plain.subarray(SIZE.signature), json = unutf8.decode(body);
    const { data, device, expires } = read(JSON.parse(json), root.party.fp);
    if (JSON.stringify(data) !== json || sameKey(device, root.pub)) throw invalid();
    message = encodeTuple("browser-request", root.party.fp, body);
    if (!await verify(device, DOMAIN, message, b64(plain.subarray(0, SIZE.signature)))) throw invalid();
    verified = { ...data, code: await checkNumber(sealed) };
    until = expires;
  } catch {
    // Parser errors can contain parts of the decrypted note. Never display them.
    throw invalid();
  } finally {
    plain?.fill(0);
    message?.fill(0);
  }
  current(until);
  return verified;
}
