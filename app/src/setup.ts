// Setting Io up, from this browser: claim a name, hand the computer that is to be your box a setup note (for the agent
// on it), and wait for that computer's answer. The note carries this browser's public key and nothing secret: for
// every note this browser makes a key of its own, whose private half never leaves it. The computer answers with a
// letter sealed to that key (where its workspace is, and a first key it made itself); this browser opens it, connects
// to that workspace proving its key, and only once that connection stands signs the name's first entry itself.
// What the names service says is never shown as it is: it is trusted for being there, not for its words.
// With the claim this browser makes the name's recovery key: its public half goes into the name's first entry, and
// its code is shown to the person on the same screen, to keep. It is in no note and no request, and this browser
// forgets it when the setup is over.
import { guidePath, locale, t } from "./i18n.ts";
import { b64, unb64, unutf8, utf8 } from "../../src/core/bytes.ts";
import { boxIdOf, type BoxPublic, fpOf, HASH, type Identity } from "../../src/core/keys.ts";
import {
  type BoundHead,
  type Claim,
  CLAIM_HOURS,
  claimOf,
  handoffLink,
  NAME,
  type NameEvent,
  type NameHead,
  newRecovery,
  type Offer,
  openOffer,
  RESERVED,
  sameService,
  setupNumbers,
  signBind,
  signUnclaim,
  takes,
  verifyNameHistory,
} from "../../src/core/setup.ts";
import { hash2, SIZE } from "../../src/core/suite.ts";
import type { Address } from "./link.ts";
import * as store from "./store.ts";
import { NEXT_CLIENT } from "./client_name.ts";
import { addressOf, DOMAIN, GUIDE_DOMAIN, RELAY } from "./target.ts";

export { RELAY };

/**
 * The installer this app vouches for: the SHA-256 of install.sh as it was when the app was built (app/build.ts puts
 * it in). Every line it gives asks the relay for that installer by this hash (the relay keeps every one it served),
 * and checks it against it. The installer in turn names the hashes of everything it fetches.
 */
declare const __INSTALLER_SHA256__: string;
export const INSTALLER_SHA256 = typeof __INSTALLER_SHA256__ === "string" ? __INSTALLER_SHA256__ : "0".repeat(64);

function installLine(relay: string, run = ""): string {
  const sha = INSTALLER_SHA256;
  const download = NEXT_CLIENT ? `https://${GUIDE_DOMAIN}/host` : relay;
  return `d=$(mktemp -d) && c=$(curl -sSL -o "$d/install.sh" -w '%{http_code}' ${download}/install/${sha}.sh) && ` +
    `{ [ "$c" = 200 ] || { tr -cd '\\11\\12\\40-\\176' < "$d/install.sh"; false; }; } && ` +
    `echo "${sha}  $d/install.sh" | sha256sum -c - && ${run ? `${run} ` : ""}sh "$d/install.sh"`;
}

/** Safe to send to the extension's own app view. */
export interface SetupView {
  name: string;
  claimDigest: string;
  until: number;
  ahead: number;
  relay: string;
  recovery: { code: string; saved: boolean };
  link?: string;
  /** A computer answered the note, and this browser went on with that answer (whether or not it reached that computer). */
  answered?: boolean;
}

/**
 * Kept while a claim waits: the claim (two hashes and a time), the note (nothing in it is secret; kept wrapped all the
 * same, as everything of a setup is), the recovery key's code until the person has it (wrapped). `offer`: the answer
 * this browser went on with, while its workspace is not yet the name's (the record holds that workspace's pairing
 * beside this, as it stands: it is kept until the person starts over or says another answer is theirs, and never made
 * again from the answer). `chosen`: the person said that answer's numbers are their computer's, of several: no other
 * answer is asked about again.
 */
export interface Pending {
  name: string;
  claim: Claim;
  until: number;
  ahead: number;
  relay: string;
  handoff: Uint8Array;
  recovery: { code?: Uint8Array; pub: string };
  offer?: string;
  chosen?: boolean;
}

/** A setup kept in the form before this one (a note that carried a private key) is no setup under way. */
export const isPending = (p: unknown): p is Pending => !!p && typeof p === "object" && typeof (p as Pending).claim?.knock === "string";

export async function setupView(me: Identity, p: Pending): Promise<SetupView> {
  const record = p.recovery.code;
  return {
    name: p.name, claimDigest: p.claim.claimDigest, until: p.until, ahead: p.ahead, relay: p.relay,
    recovery: { code: record ? await readPrivate("recovery-code", me, record) : "", saved: !record },
    link: record ? undefined : await readPrivate("handoff", me, p.handoff),
    answered: !!p.offer,
  };
}

async function readPrivate(purpose: "handoff" | "recovery-code", me: Identity, record: Uint8Array): Promise<string> {
  const bytes = await store.reveal(purpose, me.id, record);
  try {
    return unutf8.decode(bytes);
  } finally {
    bytes.fill(0);
  }
}

export type Availability = "free" | "taken" | "busy" | "reserved" | "bad" | "unknown";

// The names service's clock against this browser's, as its last answer was dated: a claim says until when it lasts,
// and the service judges that by its own clock, so a browser whose clock is off claims in the service's time.
let ahead = 0;

class NamesUnavailable extends Error {
  constructor() {
    super(t("Couldn't reach Io. Try again."));
  }
}

async function readName(url: string, signal = AbortSignal.timeout(6000)): Promise<Response> {
  const res = await fetch(url, { cache: "no-store", credentials: "omit", redirect: "error", signal }).catch(() => undefined);
  if (!res || (!res.ok && res.status !== 404)) throw new NamesUnavailable();
  return res;
}

async function ask(name: string, origin = RELAY): Promise<{ state?: string; head?: BoundHead } & Record<string, unknown>> {
  const res = await readName(`${origin}/names/${name}`);
  const dated = Date.parse(res.headers.get("date") ?? "");
  if (Number.isFinite(dated)) ahead = dated - Date.now();
  if (res.status === 404) return { state: "free" };
  return await res.json();
}

function nameEvents(origin: string, name: string, signal?: AbortSignal) {
  return async (digest: string): Promise<NameEvent | undefined> => {
    if (typeof digest !== "string" || !HASH.test(digest)) return;
    const res = await readName(`${origin}/names/${name}/event/${digest}`, signal);
    if (res.status === 404) return;
    const event = await res.json();
    return event?.v === 5 ? event : undefined;
  };
}

/** A direct head or its envelope. Mixed answers never decide whether to connect or claim. */
function addressRecord(answer: Record<string, unknown>): NameHead | { state: "free" | "reserved" } | null {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) throw new Error();
  if ("head" in answer) {
    if (Object.keys(answer).some((k) => k !== "head" && k !== "boxEvent")) throw new Error();
    if (answer.head === null) return null;
    return answer.head as NameHead;
  }
  if (answer.state === "free" || answer.state === "reserved") {
    if (Object.keys(answer).length !== 1) throw new Error();
    return { state: answer.state };
  }
  return answer as unknown as NameHead;
}

/**
 * Discover the workspace to show for review. A new browser has no pin for the first device.
 * A consistent history supplies an address only. The owner session or an enrolled
 * device must independently match that workspace before admitting this browser.
 */
export async function workspaceAddress(name: string): Promise<Address> {
  if (typeof name !== "string" || !takes(name)) throw new Error(t("Enter a valid Io address."));
  const signal = AbortSignal.timeout(12000); // one deadline for the head and all its events
  const missing = new Error(t("No workspace found. Check the address."));
  const invalid = new Error(t("Couldn't verify this workspace. Check the address and try again."));
  try {
    const res = await readName(`${RELAY}/names/${name}`, signal);
    if (res.status === 404) throw missing;
    const head = addressRecord(await res.json());
    if (!head || ["free", "reserved", "released", "claimed"].includes(head.state)) throw missing;
    if (head.state !== "bound" || head.name !== name || head.v !== 5 || !Array.isArray(head.chainDigests)) throw invalid;
    const at = await verifyNameHistory(RELAY, name, head, nameEvents(RELAY, name, signal));
    if (!at || !sameService(at.relay, RELAY)) throw invalid;
    return { boxId: await boxIdOf(at.box), box: at.box, relay: RELAY };
  } catch (e) {
    if (e === missing || e instanceof NamesUnavailable) throw e;
    if (signal.aborted) throw new NamesUnavailable();
    throw invalid;
  }
}

export async function existingWorkspace(name: string): Promise<{ box: string; relay: string }> {
  const { boxId, relay } = await workspaceAddress(name);
  return { box: boxId, relay };
}

/** Whether a name can be had, as the names service sees it now. */
export async function availability(name: string): Promise<Availability> {
  if (!NAME.test(name)) return "bad";
  if (RESERVED.has(name)) return "reserved";
  try {
    const res = await readName(`${RELAY}/names/${name}`);
    if (res.status !== 200) return "unknown";
    const answer = await res.json(), head = addressRecord(answer);
    if (!head) return "unknown";
    if (head.state === "free") return "head" in answer ? "unknown" : "free";
    if (head.state === "reserved") return "reserved";
    if (!("name" in head) || head.name !== name || head.v !== 5) return "unknown";
    // A released address is held for recovery. Only a bound address offers a connection.
    return head.state === "bound" ? "taken" : head.state === "claimed" ? "busy" : head.state === "released" ? "reserved" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * A claim to be, and its note, for `me`: a key made for this note alone, so that a note is dead with its claim. Made,
 * and kept, before it is sent. `recovery`: the name's recovery key, when this claim takes the place of one of the same
 * setup that ran out (its code, if it is still kept, already wrapped for `me`): the code the person was shown, and may
 * have kept, stays the name's.
 */
export async function newClaim(me: Identity, name: string, deviceName: string, prior?: Pending["recovery"]): Promise<Pending> {
  if (!NAME.test(name) || RESERVED.has(name)) throw new Error(t("Choose a different Io address."));
  await ask(name).catch(() => {});
  const clock = ahead, until = Date.now() + clock + CLAIM_HOURS * 3600_000 - 60_000;
  const note = { name, relay: RELAY, device: me.pub, deviceName, until };
  const claim = await claimOf(note);
  let recovery = prior;
  if (!recovery) {
    const { code, pub } = await newRecovery(RELAY, name);
    const bytes = utf8.encode(code);
    try {
      recovery = { code: await store.protect("recovery-code", me.id, bytes), pub };
    } finally {
      bytes.fill(0);
    }
  }
  const bytes = utf8.encode(handoffLink(note));
  try {
    return { name, claim, until, ahead: clock, relay: RELAY, handoff: await store.protect("handoff", me.id, bytes), recovery };
  } finally {
    bytes.fill(0);
  }
}

/** Claims the name for this browser's key. A no is said in Io's own words, whatever the service wrote. */
export async function sendClaim(p: Pending): Promise<void> {
  const res = await fetch(`${p.relay}/names/${p.name}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify(p.claim),
  }).catch(() => undefined);
  if (res?.ok) return;
  throw new Error(
    !res ? t("Couldn't reach Io just now. Try again.")
      : res.status === 409 ? t("Someone just claimed that address or is setting it up.")
      : res.status === 429 ? t("You’ve reached the daily limit for new Io addresses. Try again tomorrow.")
      : t("That didn't work. Try again in a moment."),
  );
}

/**
 * Gives a claim up (the person starts over, or takes another name): signed with the key the claim was made for, which
 * only this browser holds. The name is free at once, for this browser as for anyone, and the day's count of new names
 * is given its place back. A names service that cannot be reached is not waited for long: the claim then runs out by
 * itself, as it would have.
 */
export async function giveUp(me: Identity, p: Pending): Promise<void> {
  try {
    const { claimDigest, until } = p.claim;
    await fetch(`${p.relay}/names/${p.name}/unclaim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(await signUnclaim(me.party, p.relay, p.name, claimDigest, until)),
      signal: AbortSignal.timeout(4000),
    });
  } catch { /* not reached: the claim lasts its hours and no longer */ }
}

/**
 * The handoff: what the agent on the computer reads, and the one line for a person who would rather do it by hand.
 * The installer is fetched into a folder of its own, by the hash this app was built with, checked against it, and
 * only then run: whatever serves it cannot hand the computer another one (and where the relay no longer gives it, the
 * line prints why and runs nothing). The setup note holds no secret key, but whoever reads it can answer it as a
 * computer of their own: it is never on a command line (other users of the computer see those). The agent puts it in
 * a file only that user can read, which the installer removes; a person pastes it when the installer asks for it at
 * their terminal (SPEC §10). The installer ends with six numbers, which the person may type into the app.
 */
export function handoff(p: SetupView): { link: string; text: string; line: string } {
  const link = p.link!, file = "~/.io-setup-link";
  const command = installLine(p.relay, `IO_LINK_FILE=${file}`), line = installLine(p.relay);
  const until = new Date(p.until - p.ahead).toLocaleString(locale, { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const text = `${t("Set up {address} on this Linux computer.", { address: addressOf(p.name) })}

${t("Cora works in a separate Linux virtual machine on this computer. Only the user’s paired devices can connect to this workspace. The installer downloads about 330 MB for the virtual machine. Everything else goes in {folder} under the current user. Io runs without root privileges.", { folder: "~/.io" })}

${t("The computer running Io needs Linux on x86_64 or ARM64 with kernel 6.12 or newer, KVM, curl, bubblewrap, nftables and the ip command. Install any missing packages with the system package manager.")}

${t("Debian or Ubuntu")}
sudo apt install curl bubblewrap nftables iproute2

Fedora
sudo dnf install curl bubblewrap nftables iproute

Arch
sudo pacman -S curl bubblewrap nftables iproute2

${t("If the installer reports that the current user lacks permission to start a virtual machine, run this command once. Then log out, log back in and repeat step 2.")}

sudo usermod -aG kvm $(id -un)

${t("1. Save only the handoff below to {file}. Write the file directly so only this user can read it (mode 600). For privacy, do not put the handoff on a command line.", { file })}

${link}

${t("2. Run the command below as the same user. Never run it as root. Show the user the installer’s final message word for word, including the six numbers they can check in Io.")}

${command}

${t("If installation fails, fix the problem the installer reports and repeat step 2. If the handoff expired, ask the user for a new one before retrying.")}

${t("If Cora has no model yet, stop here. The user can connect a model in the Io app's settings under Model. They can enter the address of a compatible provider API or a model server on this computer. If a key is required, the user should enter it only in Io’s settings.")}

${t("The handoff holds no secret key. It contains only the public half of a key pair created by the user’s browser. Keep it private because anyone who reads it can answer it from another computer. It expires at {until} on the user’s clock.", { until })}`;
  return { link, text, line };
}

/**
 * The line that recovers a name at a new computer, as this app vouches for it today: the installer fetched by the
 * checksum this app was built with, held against it, and run with the name and where it is kept. (The service keeps
 * that installer until it retires it; then the line says so, and the service's page for recovering a name gives the
 * line of the day.)
 */
export const recoverCommand = (name: string, relay: string): string => installLine(relay, `IO_RECOVER=${name} IO_RELAY=${relay}`);

/**
 * What the recovery key's file says: the code, and how it is used, for someone who opens it long after, with a new
 * computer and nothing else of Io at hand.
 */
export function recoveryNote(p: SetupView, day = new Date()): string {
  const page = DOMAIN ? `https://${GUIDE_DOMAIN}${guidePath}/recover/` : "";
  return `${t("Recovery key for {address}", { address: addressOf(p.name) })}

${p.recovery.code}

${t("Store this file somewhere private, separate from the computer running Io. Io does not keep a copy of this key. Anyone with it can take over your Io address.")}

${t("If that computer is lost, stolen or replaced, use this key to move your Io address to another computer. The key recovers the name only. It cannot unlock the vault or restore your conversations or files.")}

${t("Recover your Io address")}

${t("1. On the new Linux computer, open a terminal and run the command below yourself. It requests the installer from {date}. If that version is no longer available, the command stops without running an installer.", { date: day.toLocaleDateString(locale, { year: "numeric", month: "long", day: "numeric" }) })}${page ? " " + t("Get the latest command at {url}", { url: page }) : ""}

   ${recoverCommand(p.name, p.relay)}

${t("2. When the installer asks for the recovery code, enter the key at the top of this file. It stays hidden as you type.")}

${t("3. Copy the pairing link from the terminal. If you closed it, run {command} on the new computer.", { command: "~/.io/bin/io pair" })}${DOMAIN ? " " + t("If you need the Io extension, install it from {url}", { url: `https://${GUIDE_DOMAIN}${guidePath}/extension/` }) : ""}

${t("4. In a new or signed-out browser, open Io from its toolbar button. Choose “Recover a workspace”, paste the link and select “Review link”. Continue only if you created the link in your terminal.")}

${t("5. Copy the enrollment note into that terminal. Press Enter to approve this browser. Keep the note out of chats.")}

${t("For each additional browser, open Io there, enter {address} and choose “Connect this browser”. Approve on the computer running Io.", { address: addressOf(p.name) })}

${t("If someone else may have seen your key, replace it. Run this command on the computer running Io.")}

~/.io/bin/io name recovery ${p.name} --by code
`;
}

/** A computer's answer to this browser's note, opened: what it says, and the six numbers its installer ends with. */
export interface Answer {
  digest: string;
  offer: Offer;
  numbers: string;
}

/** What waiting comes to: the answers to go on with (one, or several to choose from), or the name's end of it. */
export type Answered = { answers: Answer[] } | { bound: BoxPublic } | "expired" | "taken";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * How long the names service is given (ms): for one answer read or one entry sent, and for all the events of a name's
 * history together. One that takes the call and then says nothing counts as away, and is asked again. (Tests lower them.)
 */
export const setupTimes = { read: 10_000, history: 12_000 };

/** A claim is not started on with less than this left of it: a workspace and a first entry take a moment. */
const LEAST_MS = 2 * 60_000;
const over = (p: Pending, least = 0) => Date.now() + p.ahead > p.until - least;

/** The six numbers of this browser's key and a workspace's (setupNumbers): the installer ends with the same. */
export async function numbersOf(me: Identity, box: BoxPublic): Promise<string> {
  return await setupNumbers(me.party.fp, unb64(await fpOf(box.root), SIZE.hash));
}

/** The name's first entry, when it is this browser's own (its key, this claim, the recovery key it made): the workspace it names. */
async function ownBind(me: Identity, p: Pending, head: BoundHead): Promise<BoxPublic | undefined> {
  const load = nameEvents(p.relay, p.name, AbortSignal.timeout(setupTimes.history));
  const first = await load(head.firstDigest);
  if (!first) throw new Error("waiting for the signed bind event");
  if (first.kind !== "bind" || first.claimDigest !== p.claim.claimDigest || head.sinceDigest !== head.firstDigest) return;
  const at = await verifyNameHistory(p.relay, p.name, head, (d) => d === head.firstDigest ? Promise.resolve(first) : load(d), {
    devicePub: me.pub, firstRecovery: p.recovery.pub,
  });
  return at?.box;
}

const headOf = async (p: Pending) => {
  const resolved = await ask(p.name, p.relay);
  return (resolved.head ?? resolved) as unknown as NameHead;
};

/**
 * Waits for the computer's answer to the note, and opens it with this browser's key. An answer that is listed and not
 * served yet (or served as another) is asked for again at the next look; one that does not open is none. When every
 * answer listed is settled: the ones that opened (one is gone on with; several are the person's to choose between,
 * unless they have chosen: then that one alone), and not before `after` (an answer whose workspace was not reached
 * a moment ago is not gone on with again at once). `bound` when the name is this browser's own already (a setup that
 * got that far before a reload); "taken" when anyone else's; "expired" when the claim is over, or has too little left
 * to start on; nothing when told to stop. What it says of the name, it has read of the name: while the names service
 * cannot be reached it waits, and says nothing by the clock alone (a first entry of this browser's own may have
 * arrived there unheard, and what is kept for it is not given up on a guess).
 */
export async function waitForBox(me: Identity, p: Pending, stop: { stopped: boolean }, after = 0): Promise<Answered | undefined> {
  const { claimDigest } = p.claim, about = { origin: p.relay, name: p.name, claimDigest };
  const opened = new Map<string, Answer | undefined>();
  try {
    while (!stop.stopped) {
      try {
        const head = await headOf(p);
        if (head.state === "bound" && head.v === 5) {
          const box = await ownBind(me, p, head);
          return box ? { bound: box } : "taken";
        }
        if (head.state !== "claimed" || head.claimDigest !== claimDigest) {
          // the claim is no longer the name's: another one is; or none, once this one's time is over by the clock too
          if (head.state === "claimed") return "taken";
          if (over(p)) return "expired";
        } else {
          let settled = true;
          for (const digest of head.offers ?? []) {
            if (opened.has(digest) || !HASH.test(digest)) continue;
            const res = await fetch(`${p.relay}/names/${p.name}/offer/${digest}`, { cache: "no-store", signal: AbortSignal.timeout(setupTimes.read) });
            const sealed = res.ok ? (await res.json() as { sealed?: unknown }).sealed : undefined;
            let bytes: Uint8Array | undefined;
            try {
              bytes = typeof sealed === "string" ? unb64(sealed) : undefined;
            } catch { /* not an answer's form: none */ }
            // (listed a moment before it is served, or served as another: not settled, asked again at the next look)
            if (!bytes || b64(await hash2(bytes)) !== digest) {
              settled = false;
              continue;
            }
            const offer = await openOffer(me.party, about, bytes);
            opened.set(digest, offer && { digest, offer, numbers: await numbersOf(me, offer.box) });
          }
          const all = [...opened.values()].filter((a): a is Answer => !!a);
          const answers = p.chosen && p.offer ? all.filter((a) => a.digest === p.offer) : all;
          if (over(p, LEAST_MS)) return "expired";
          if (settled && answers.length && Date.now() >= after) {
            if (stop.stopped) return;
            for (const a of answers) opened.delete(a.digest); // (theirs to zero from here: what stays is zeroed below)
            return { answers };
          }
        }
      } catch { /* the names service, the network or the signed events may be away for a moment */ }
      await pause(3000);
    }
  } finally {
    for (const a of opened.values()) a?.offer.token.fill(0);
  }
}

/**
 * The name's first entry, signed with this browser's key for the workspace it has connected to, and sent; again where
 * it could not be sent. "bound" when the name is this browser's for that workspace (also when it was already, by this
 * browser's own entry); "taken" when anyone else holds it; "expired" when the claim is over. Each of them as the names
 * service said it: while it cannot be reached this goes on asking, since an entry sent may have arrived unheard.
 */
export async function bindName(me: Identity, p: Pending, at: Address, stop: { stopped: boolean }): Promise<"bound" | "taken" | "expired" | undefined> {
  const { claimDigest } = p.claim;
  while (!stop.stopped) {
    try {
      const head = await headOf(p);
      if (head.state === "bound" && head.v === 5) return (await ownBind(me, p, head))?.root.sign === at.box.root.sign ? "bound" : "taken";
      if (head.state === "claimed" && head.claimDigest !== claimDigest) return "taken";
      if (head.state === "claimed") {
        const entry = await signBind(me.party, { origin: p.relay, name: p.name, n: (head.was ?? 0) + 1, claimDigest, box: at.box, relay: at.relay, recovery: p.recovery.pub });
        if (stop.stopped) return;
        const res = await fetch(`${p.relay}/names/${p.name}/bind`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(entry), signal: AbortSignal.timeout(setupTimes.read) });
        if (res.ok && (await res.json() as { ok?: boolean }).ok) return "bound";
      } else if (over(p)) return "expired"; // (no claim is the name's, and this one's time is over by the clock too)
      // (a no: the name, read again in a moment, says what came of it)
    } catch { /* not sent: again in a moment */ }
    await pause(3000);
  }
}
