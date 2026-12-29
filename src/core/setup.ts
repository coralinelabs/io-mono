// Setup by a note that carries the claiming device's public key and nothing secret, and name-only recovery.
import { b64, concat, unb64, unutf8, utf8 } from "./bytes.ts";
import { type BoxPublic, checkBox, checkPublic, fpOf, isPublic, type Public, publicBytes } from "./keys.ts";
import {
  type BoundHead,
  type Claim,
  CLAIM_TTL_MS,
  isPlainObject,
  isValidRelayUrl,
  makeClaim,
  NAME_LINKS_MAX,
  NAME_RE,
  type NameEvent,
  OFFER_MAX,
  RECOVERY_DELAY_MS,
  RELAY_URL_MAX,
  verifyNameHistory,
} from "./names5.ts";
import { aead2Open, aead2Seal, decapMlKem, decapRsa, dh, type Encapsulated, encapMlKem, encapRsa, encodeTuple, freshP384, type FreshP384, hash2, kdf2, parseAgreeSet, type Party, SIZE, u64be } from "./suite.ts";

export {
  bindSignBytes as bindText,
  claimDigestOf,
  eventDigest,
  makeClaim,
  newRecovery5 as newRecovery,
  OFFERS_MAX,
  rebindSignBytes,
  recoveryKeypair5 as recoveryKey,
  recoveryRotateSignBytes as recoveryText,
  recoverSignBytes as recoverText,
  releaseSignBytes,
  signBind,
  signUnclaim,
  unclaimSignBytes as unclaimText,
  verifyNameHistory,
} from "./names5.ts";
export type { BoundHead, Claim, NameEvent, NameHead, NameOffer } from "./names5.ts";
export { decodeRecoveryCode as recoverySecret, encodeRecoveryCode as recoveryCode, generateRecoverySeed } from "./note.ts";

export const NAME = NAME_RE;
export const RESERVED: ReadonlySet<string> = new Set([
  "www", "app", "api", "relay", "names", "name", "cora", "labs", "lab",
  "admin", "administrator", "root", "sudo", "system", "support", "help", "security", "abuse", "trust", "safety",
  "official", "verify", "verified", "staff", "team", "postmaster", "hostmaster", "webmaster", "noreply", "no-reply",
  "mail", "email", "smtp", "imap", "pop", "dns", "ns1", "ns2", "ftp", "ssh", "vpn", "cdn", "static", "assets", "img",
  "files", "download", "downloads", "releases", "release", "install", "installer", "setup", "update", "updates",
  "status", "docs", "doc", "blog", "news", "about", "legal", "privacy", "terms", "cyber", "login", "signin", "signup",
  "sign-in", "sign-up", "account", "accounts", "auth", "oauth", "sso", "billing", "pay", "payments", "shop", "store",
  "dev", "devonly", "test", "testing", "staging", "beta", "alpha", "demo", "home", "org", "local", "localhost",
  "you", "yourname", "your-name", "null", "undefined",
]);

/** Whether a name can be held at all. */
export const takes = (name: string): boolean => NAME.test(name) && !RESERVED.has(name);


export const CLAIM_HOURS = CLAIM_TTL_MS / 3_600_000;
export const RECOVERY_DAYS = RECOVERY_DELAY_MS / 86_400_000;
export const LINKS = NAME_LINKS_MAX;

/** What a computer keeps of the setup its workspace was made by (`setup.json`). */
export interface SetupNote {
  name: string;
  names: string;
  /** The key of the device whose setup note made this workspace: only that note goes on with it. */
  device?: Public;
  claimDigest?: string;
  recovered?: { n: number; digest: string };
}

export function recoveredHere(note: SetupNote | undefined, name: string, names: string, head: BoundHead, boxFp: string): boolean {
  return !!note?.recovered && note.name === name && sameService(note.names, names) &&
    head.sinceDigest === note.recovered.digest && head.boxFp === boxFp;
}

export async function checkBinding(
  origin: string,
  name: string,
  head: BoundHead,
  loadEvent: (digest: string) => Promise<NameEvent | undefined>,
  pinned: { devicePub: Public; firstRecovery?: string },
): ReturnType<typeof verifyNameHistory> {
  return await verifyNameHistory(origin, name, head, loadEvent, pinned);
}

/** Two addresses of one names service: the same, but for an ending `/` and the case of the scheme and the host. */
export function sameService(a: string, b: string): boolean {
  const plain = (u: string) => {
    const s = u.replace(/\/$/, ""), path = s.indexOf("/", s.indexOf("//") + 2);
    return path < 0 ? s.toLowerCase() : s.slice(0, path).toLowerCase() + s.slice(path);
  };
  return plain(a) === plain(b);
}

/**
 * A name recovered at a computer that has a workspace already (SPEC §10): only one that was made for this very name at
 * this very names service goes on (two services may each have a name of the same letters), and the change is signed
 * for the relay its door is pinned to, where its daemon is reached and nowhere else. The relay to sign for, or why not.
 */
export function recoveryHere(note: SetupNote | undefined, pinned: string | undefined, name: string, names: string, home: string): { relay: string } | { no: string } {
  const own = `For a second workspace on your computer, give the installer a folder of its own: IO_HOME=…`;
  if (note?.name !== name) {
    return {
      no: `your computer already has an Io workspace in ${home}${note?.name ? ` (${note.name}'s)` : ""}; nothing was changed. ` +
        `To point ${name} at that one, run: ${home}/bin/io name recover ${name}. ${own}`,
    };
  }
  if (!sameService(note.names, names)) {
    return { no: `the Io workspace in ${home} is ${name}'s at ${note.names}, and not at ${names}: a name of the same letters at another service is another name; nothing was changed. ${own}` };
  }
  if (!pinned || !relayOk(pinned)) return { no: `the Io workspace in ${home} does not say where it is reached, so no name can be pointed at it; nothing was changed. ${own}` };
  return { relay: pinned };
}


export const RELAY = /^(?:https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?|http:\/\/127\.0\.0\.1:[0-9]{1,5})(?:\/[A-Za-z0-9._~\/-]*)?$/;
export const RELAY_MOST = RELAY_URL_MAX;
export const relayOk = (relay: string, local = true): boolean => RELAY.test(relay) && isValidRelayUrl(relay, local);

/**
 * What a setup note says: whose workspace the computer is to become (the name, and the service it is at), the device
 * that asks (its public key and what it is called), and until when it waits. Nothing in it is secret. A public key
 * is an address: whoever reads the note can write to that device and can do nothing as it. Everything that counts is
 * proven by a private key that stays where it was made: the device signs its way into the workspace and signs the
 * name's entry; the computer signs the first exchange.
 */
export interface Handoff {
  name: string;
  relay: string;
  device: Public;
  deviceName: string;
  until: number;
}

export const LINK_MOST = 65_536;
const LINK_HEAD = "io-claude://setup?data=";

export function handoffLink(h: Handoff): string {
  const data = { name: h.name, relay: h.relay, device: { sign: h.device.sign, agree: h.device.agree }, deviceName: h.deviceName, until: h.until };
  const link = LINK_HEAD + b64(utf8.encode(JSON.stringify(data)));
  if (link.length > LINK_MOST) throw new Error("setup note is too long");
  return link;
}

function readHandoff(text: string): Handoff {
  const link = text.trim();
  if (!link.startsWith(LINK_HEAD) || link.length > LINK_MOST) throw new Error("invalid setup note");
  const value = JSON.parse(unutf8.decode(unb64(link.slice(LINK_HEAD.length))));
  if (!isPlainObject(value, ["name", "relay", "device", "deviceName", "until"]) ||
    typeof value.name !== "string" || !takes(value.name) ||
    typeof value.relay !== "string" || !relayOk(value.relay) ||
    !isPublic(value.device) ||
    typeof value.deviceName !== "string" || !value.deviceName.isWellFormed() || value.deviceName.length > 80 ||
    !Number.isSafeInteger(value.until) || (value.until as number) <= 0) {
    throw new Error("invalid setup note data");
  }
  const handoff = value as unknown as Handoff;
  if (handoffLink(handoff) !== link) throw new Error("non-canonical setup note");
  return handoff;
}

export function handoffForm(text: string): string | undefined {
  try {
    readHandoff(text);
  } catch {
    return "it is not a whole setup note";
  }
}

/** A setup note, read: its device's key is one, and its time has not run out. */
export function parseHandoffLink(text: string, now = Date.now()): Handoff {
  const handoff = readHandoff(text);
  if (!checkPublic(handoff.device)) throw new Error("invalid handoff device");
  if (handoff.until <= now) throw new Error("the setup note has run out");
  return handoff;
}

/**
 * A setup note's knock, 32 bytes: what a computer shows the names service to leave its answer to the note's claim.
 * It is made from the note's key and is no secret beyond the note: it keeps a stranger, who never saw the note, from
 * filling a claim's few places, and it is all it does. The claim gives its hash, so the service learns the knock only
 * from a computer that knocks, and never learns the key it is made from before the name is bound.
 */
export async function knockOf(h: Pick<Handoff, "relay" | "name" | "device" | "until">): Promise<Uint8Array> {
  const key = publicBytes(h.device);
  const seed = await hash2(encodeTuple("setup-note", key.sign, key.agree));
  return await kdf2(seed, encodeTuple("setup-knock", utf8.encode(h.relay), utf8.encode(h.name), u64be(h.until)), "io/6 setup knock", SIZE.secret);
}

/** The claim a note's device made, as the note's reader works it out too: a computer holds the service's word against it. */
export async function claimOf(h: Handoff): Promise<Claim> {
  return await makeClaim(h.relay, h.name, unb64(await fpOf(h.device), SIZE.hash), await knockOf(h), h.until);
}

/**
 * A computer's answer to a setup note: where its workspace is (`box`, `relay`) and the first key between the two
 * (`token`, with the id of the enrollment it is for). It travels sealed to the note's device, so only that device's
 * private key reads it: the first key is made on the computer and is never in a note.
 */
export interface Offer {
  box: BoxPublic;
  relay: string;
  requestId: Uint8Array;
  token: Uint8Array;
}

export const OFFER_MOST = OFFER_MAX;
const SEAL_HEAD = SIZE.point + SIZE.rsa + SIZE.mlkemCiphertext;

type ClaimContext = { origin: string; name: string; claimDigest: string };
const BROWSER = Symbol("browser request");
type EnvelopeContext = ClaimContext | typeof BROWSER;

/** Setup answers go to a device and name a claim. Browser requests go to a computer in a separate domain. */
function sealedFor(about: EnvelopeContext, deviceFp: Uint8Array, agree: Uint8Array, head: Uint8Array): Promise<Uint8Array> {
  if (about === BROWSER) return hash2(encodeTuple("browser-request-seal", deviceFp, agree, head));
  return hash2(encodeTuple("setup-seal", utf8.encode(about.origin), utf8.encode(about.name), unb64(about.claimDigest, SIZE.hash), deviceFp, agree, head));
}

const sealLabel = (about: EnvelopeContext) => about === BROWSER ? "io/6 browser request seal" : "io/6 setup seal";

/**
 * For the generator of SPEC §10's vectors alone (tools/vectors_setup.ts): an answer sealed with this option takes the
 * three things it would draw at random from the generator (whose source is a fixed seed), and tells it what it makes
 * of them (`z`, `bound`, `k`). The option's key is a symbol no other module imports, so nothing passes it by accident;
 * without it, as on every setup, each draw is the call it always was and nothing is told (PLAIN).
 */
export const VECTORS = Symbol("io/6 setup vectors");
export interface Vectors {
  p384(): Promise<FreshP384>;
  encapRsa(modulus: Uint8Array): Promise<Encapsulated>;
  encapMlKem(key: Uint8Array): Promise<Encapsulated>;
  /** Told bytes are the seal's own, wiped when it is done with them: whoever keeps them copies them. */
  tell(name: string, bytes: Uint8Array): void;
}
const PLAIN: Vectors = { p384: freshP384, encapRsa, encapMlKem, tell: () => {} };

/**
 * Seals an answer to a device's key: a fresh P-384 key agreed with the device's, and a secret encapsulated to its
 * RSA key and one to its ML-KEM key (head: the fresh point, 97, and the two ciphertexts, 512 and 1,568); all three
 * make the key (it holds while one family does), bound to the claim, the device's key and the head; then aead2 of
 * token (32) || requestId (32) || JSON {box, relay}. In all, 2,177 + 64 + the JSON + 32 bytes.
 */
export async function sealOffer(to: Public, about: ClaimContext, offer: Offer, opts: { [VECTORS]?: Vectors } = {}): Promise<Uint8Array> {
  if (offer.token.length !== SIZE.secret || offer.requestId.length !== SIZE.id) throw new Error("setup: an answer's first key and its id are 32 bytes each");
  if (!await checkBox(offer.box) || !relayOk(offer.relay)) throw new Error("setup: an answer names a workspace and where it is reached");
  const plain = concat(offer.token, offer.requestId, utf8.encode(JSON.stringify({ box: offer.box, relay: offer.relay })));
  try {
    return await sealPayload(to, about, plain, opts[VECTORS] ?? PLAIN);
  } finally {
    plain.fill(0);
  }
}

/** The caller owns the plaintext and wipes it after use. */
export function sealBrowserEnvelope(to: Public, plain: Uint8Array): Promise<Uint8Array> {
  return sealPayload(to, BROWSER, plain, PLAIN);
}

async function sealPayload(to: Public, about: EnvelopeContext, plain: Uint8Array, v: Vectors): Promise<Uint8Array> {
  if (plain.length > OFFER_MOST - SEAL_HEAD - SIZE.tags) throw new Error("setup: an answer too long to send");
  const key = publicBytes(to), agree = parseAgreeSet(key.agree), deviceFp = unb64(await fpOf(to), SIZE.hash);
  const spent: Uint8Array[] = [];
  try {
    const fresh = await v.p384(), rsa = await v.encapRsa(agree.rsa);
    spent.push(rsa.s);
    const kem = await v.encapMlKem(agree.mlkem);
    spent.push(kem.s);
    const z = await dh(fresh.private, agree.p384), secrets = concat(z, rsa.s, kem.s);
    spent.push(z, secrets);
    const head = concat(fresh.public, rsa.ct, kem.ct), bound = await sealedFor(about, deviceFp, agree.bytes, head);
    const k = await kdf2(bound, secrets, sealLabel(about), 64);
    spent.push(k);
    v.tell("z", z);
    v.tell("bound", bound);
    v.tell("k", k);
    const sealed = concat(head, await aead2Seal(k, 0, bound, plain));
    if (sealed.length > OFFER_MOST) throw new Error("setup: an answer too long to send");
    return sealed;
  } finally {
    for (const b of spent) b.fill(0);
  }
}

/**
 * Opens an answer with the device's private key: what it says, or nothing when it is not a whole answer to this
 * claim for this device (another's, a changed one, one that names no workspace). Nothing is taken from one that does
 * not open whole.
 */
export async function openOffer(me: Party, about: ClaimContext, sealed: Uint8Array): Promise<Offer | undefined> {
  const plain = await openPayload(me, about, sealed);
  if (!plain) return undefined;
  try {
    const said = JSON.parse(unutf8.decode(plain.subarray(SIZE.secret + SIZE.id)));
    if (!isPlainObject(said, ["box", "relay"]) || typeof said.relay !== "string" || !relayOk(said.relay) || !await checkBox(said.box)) return undefined;
    return { box: said.box as BoxPublic, relay: said.relay, requestId: plain.slice(SIZE.secret, SIZE.secret + SIZE.id), token: plain.slice(0, SIZE.secret) };
  } catch {
    return undefined;
  } finally {
    plain.fill(0);
  }
}

/** The caller owns the returned plaintext and wipes it after use. */
export function openBrowserEnvelope(me: Party, sealed: Uint8Array): Promise<Uint8Array | undefined> {
  return openPayload(me, BROWSER, sealed);
}

async function openPayload(me: Party, about: EnvelopeContext, sealed: Uint8Array): Promise<Uint8Array | undefined> {
  if (!(sealed instanceof Uint8Array) || sealed.length <= SEAL_HEAD + SIZE.secret + SIZE.id + SIZE.tags || sealed.length > OFFER_MOST) return undefined;
  const head = sealed.slice(0, SEAL_HEAD), spent: Uint8Array[] = [];
  try {
    const z = await dh(me.agree.p384, head.subarray(0, SIZE.point));
    spent.push(z);
    const s1 = await decapRsa(me.agree.rsa, head.subarray(SIZE.point, SIZE.point + SIZE.rsa));
    spent.push(s1);
    const s2 = await decapMlKem(me.agree.mlkem, head.subarray(SIZE.point + SIZE.rsa));
    spent.push(s2);
    const secrets = concat(z, s1, s2);
    spent.push(secrets);
    const bound = await sealedFor(about, me.fp, me.agree.public.bytes, head);
    const k = await kdf2(bound, secrets, sealLabel(about), 64);
    spent.push(k);
    return await aead2Open(k, 0, bound, sealed.slice(SEAL_HEAD));
  } catch {
    return undefined;
  } finally {
    for (const b of spent) b.fill(0);
  }
}

/**
 * The six numbers a person may check a setup by, if they like: both ends make them from the two public keys' fingerprints
 * (the device's, and the computer's own key's), so the app and the installer show the same numbers exactly when the
 * app reached the computer the installer ran on. They gate nothing and no key is made from them.
 */
export async function setupNumbers(deviceFp: Uint8Array, rootFp: Uint8Array): Promise<string> {
  if (deviceFp.length !== SIZE.hash || rootFp.length !== SIZE.hash) throw new Error("setup: numbers are made from two fingerprints");
  const c = await hash2(encodeTuple("setup-numbers", deviceFp, rootFp));
  let v = 0;
  for (let i = 0; i < 5; i++) v = v * 256 + c[i];
  const digits = String(v % 1_000_000).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** Six numbers as a person typed them (spaces and dashes do not matter), in `setupNumbers`' form; "" when they are not six digits. */
export function typedNumbers(text: unknown): string {
  const digits = (typeof text === "string" ? text : "").replace(/[ \t\r\n-]/g, "");
  return /^[0-9]{6}$/.test(digits) ? `${digits.slice(0, 3)} ${digits.slice(3)}` : "";
}

/** The computer's signed request for the name service's trial key. */
export function trialText(op: "key" | "drop", host: string, name: string, at: number): Uint8Array {
  return utf8.encode(`${op}\n${host}\n${name}\n${at}`);
}


/** The shell command that fetches the pinned installer, checks its SHA-256, and runs it. */
export function installLine(relay: string, sha256: string, run = ""): string {
  // deno-lint-ignore no-control-regex -- rejects shell/control metacharacters in relay URLs
  if (typeof relay !== "string" || !/^https?:\/\/[^\s'"\\`$;&|<>()!\u0000-\u001f\u007f]+$/.test(relay)) {
    throw new Error("setup: invalid relay URL");
  }
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("setup: invalid installer SHA-256");
  }
  const loopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/|$)/i.test(relay);
  const proto = loopback ? "=http,https" : "=https";
  return `d=$(mktemp -d) && c=$(curl -sSL --proto '${proto}' --proto-redir '${proto}' --max-redirs 3 --max-time 30 --max-filesize 2097152 -o "$d/install.sh" -w '%{http_code}' '${relay}/install/${sha256}.sh') && ` +
    `{ [ "$c" = 200 ] || { tr -cd '\\11\\12\\40-\\176' < "$d/install.sh"; rm -rf "$d"; false; }; } && ` +
    `{ echo "${sha256}  $d/install.sh" | { command -v sha256sum >/dev/null 2>&1 && sha256sum -c - || shasum -a 256 -c -; }; } && ${run ? `${run} ` : ""}sh "$d/install.sh"`;
}
