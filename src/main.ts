// io: one program, several roles. Each role is meant to run with its own Deno permissions (see README.md):
//   io init  [--dir D] [--relay URL]   on the computer: make the box (its own key, the daemon's key, the door's pin).
//            Refuses a folder that already holds one.
//   io door  [--dir D] [--harness F] [--visit-harness V] [--vm K]   on the computer, as the person: the only process that runs
//            things on the host, and the only one that holds the computer's own key; F and V are shell recipes that
//            start a harness in the sandbox, and one as its account for visits (harness/README.md)
//   io box   [--dir D] [--harness P] [--visit-harness P]   on the computer: the daemon (network and its own folder
//            only); P is the protocol that harness speaks, as its recipe says: acp, dsh (the DeepSeek Harness's own
//            API) or echo (no harness: Io's stand-in answers)
//   io wall  [--vm DIR [--wait S]]      on the computer: whether the sandbox's wall can be built here (a sandbox in a
//            network of its own); says so in words, and changes nothing. With --vm, a workspace's machine is started
//            from the files in DIR (fetched where they are missing) and given S seconds to answer (120 unless said):
//            one that does not is said with the last of what its console and its monitor said
//   io net   [--dir D] --name N -- program [args…]   on the computer: runs a program in a network of its own behind
//            the box's gateway, and again in a new one if that network goes away (the runbook runs the daemon so)
//   io pair  [--dir D]   at the computer: show a link at a terminal and approve the first device's enrollment note.
//   io connect [--dir D] [--inspect | --approve CODE]   at the computer: inspect or approve a new browser's sealed
//            request; prompts interactively at a terminal, or requires --approve <check code> when non-interactive.
//   io model [--dir D] [ADDRESS [NAME] [--secret NAME | --kept] | trial]   at the computer: the box's model as its door
//            says it, read at the computer's own socket; or set by the device this account let in (io join), whose
//            key signs as a device's press does: an address and the name of the model there, with a kept secret as its
//            key or the key that address has kept; or the trial again. A key is typed only on a device
//   io devices [--dir D] [list | remove ID [--keep ID,ID]]   at the computer: the device list, and removing one
//   io name  [--dir D] rebind NAME | release NAME   at the computer: point the box's name at it as it is now, or give it up
//   io name  [--dir D] recovery NAME    at the computer: a new recovery key for the box's name, shown once (the one
//            before is worth nothing from then on)
//   io name  [--dir D] recover NAME     at a new computer: with the name's recovery key (typed when asked, never on
//            a command line), point the name at this box
//   io relay [--host H] [--port P] [--name host[,host]] [--trust-proxy cf|xff] [--sockets N] [--names D]
//            [--reserved NAME,NAME] [--package D [--releases R] [--retired F]] [--trial F]   anywhere: the relay
//            (127.0.0.1 unless told otherwise; off the loopback, or behind a proxy, it must be told its own name);
//            with --names also the names service, which keeps the --reserved names for whoever runs it; with
//            --package also Io's installer and package, the latest and by their SHA-256 (SPEC §8), with --releases
//            every one it has served (a folder it adds its own to at its start) and --retired the hashes its
//            deployment retired (`deploy/deployment.ts retired` writes that file); with --trial (a file of the
//            deployment's trial block) also the model it lends (SPEC §18)
//   sudo io sudo-install [--dir D] [--user U] [--devices FINGERPRINT,…] [--list]   on the computer, once, with your
//            password: the sudo helper (see src/exec/sudo.ts); it allows nothing by itself. It asks which devices
//            may approve for root, each by the fingerprint that device shows (--devices gives them where nobody can
//            be asked); --list shows who may, and changes nothing
//   io join --relay URL --box ID   on a device: generate an enrollment note or retry a saved enrollment.
//   io chat  [--home H]                on a device: the conversation, approvals, devices
import { b64, hex, readCapped, unb64, utf8 } from "./core/bytes.ts";
import { type Chain, type ChainMark, deviceLabel, openSocket, socketPipe } from "./core/channel.ts";
import { consoleContext, consoleDial, consoleListen } from "./box/console.ts";
import { Client, type ClientEvents, type Heads, RemovedError } from "./core/client.ts";
import {
  type BoxPublic,
  certify,
  checkBox,
  exportSecret,
  fingerprint,
  fpOf,
  HASH,
  generate,
  ID,
  type Identity,
  idOf,
  importSecret,
  isPublic,
  type Public,
  publicBytes,
  sameKey,
  type Secret,
  sign,
  typedFingerprint,
} from "./core/keys.ts";
import { isBoxPublic, type ModelAnswer, pairLink } from "./core/wire.ts";
import {
  claimOf, type Handoff, knockOf, NAME, parseHandoffLink, RECOVERY_DAYS, recoveredHere, recoveryHere, relayOk, sameService, sealOffer, type SetupNote,
  setupNumbers,
} from "./core/setup.ts";
import {
  type BoundHead, eventDigest, type NameEvent, type NameHead, newRecovery5, recoveryKeypair5,
  signRebind, signRecover, signRecoveryRotateByCode,
  signRecoveryRotateByComputer, signReleaseByCode, signReleaseByComputer, verifyNameHistory,
} from "./core/names5.ts";
import { decodeLetNote, derivePairKeys, encodeLetNote } from "./core/note.ts";
import { normalizeCheckCode, openBrowserRequest } from "./core/connect.ts";
import { enrollmentLabel } from "./core/owner_enrollment.ts";
import { browserInputOptional, confirmBrowser, extractBrowserRequests, formatInspect, isInteractiveTty } from "./connect_cli.ts";
import { id as idFromFingerprint, random, SIZE } from "./core/suite.ts";
import { asKept, readState, replaceFile, turn } from "./exec/state.ts";
import { DoorAway } from "./exec/link.ts";
import { Chat, FIRST_RULES, parseEntry, parseUnixModelUrl, Roster, RULES, RulesError, statement } from "./core/log.ts";
import { hardenProcess, readTokenFromStdin, takeEnvSecret, zeroBytes } from "./core/harden.ts";
import { Follower, JournalLocked, openOwned, readJournal, readJournalHeader } from "./box/journal.ts";
import { BoxServer } from "./box/box.ts";
import { Pairing } from "./box/pairing.ts";
import { AcpHarness } from "./box/acp.ts";
import { DshHarness } from "./box/dsh.ts";
import { EchoHarness, type Harness, keptSession } from "./box/harness.ts";
import { Logs } from "./box/logs.ts";
import type { GuestKey } from "./box/gate.ts";
import { linkRelay, wsUrl } from "./box/relaylink.ts";
import { readRecipe, recipeFiles } from "./door/recipe.ts";
import { Bwrap, HOST_NETWORK, Net, type Sandbox, SHARED, type Started } from "./door/sandbox.ts";
import { checkWorkspace, openWorkspace, SERVICES, type Workspace } from "./door/workspace/index.ts";
import { carry, earlier } from "./door/earlier.ts";
import { desktopFolders, desktopNeeds, desktopService, untilHad } from "./door/desktop.ts";
import { hourly, INSIDE } from "./net/gateway.ts";
import { doorClient, type DoorServices, serveDoor } from "./door/socket.ts";
import { Tasks } from "./exec/tasks.ts";
import { connectTokensText, Door, lastMark, type Mark, rootTrusted, stagedText } from "./exec/door.ts";
import { chatEncryptedSaid, forgetHistoryText, JournalKeyring } from "./exec/journal_keyring.ts";
import { Keeper } from "./exec/secrets.ts";
import { TrialAsker } from "./exec/trial.ts";
import { failedStart, Model, MODEL_URL, noAgent, type Probed, probedOf } from "./exec/model.ts";
import { Studio } from "./exec/studio.ts";
import { type InstalledAgent, isInstalledAgent } from "./core/studio.ts";
import { modelPlace, type ModelSaid, modelWords, possessive } from "./core/seal.ts";
import { savedChoice, Vault } from "./exec/vault.ts";
import { forgetText } from "./core/vault.ts";
import {
  confirmed, HELPER_CONFIG, HELPER_DIRS, HELPER_FILES, HELPER_LOCK, helperLauncher, type HelperPin, helperSource, helperVersion, putHelperSource,
  sudoHome, sudoRule, sudoState,
} from "./exec/sudo.ts";
import { Relay, releaseFolder } from "./relay/relay.ts";
import { RECORDS, reservedList } from "./relay/names.ts";
import { retiredList, sha256 } from "./relay/releases.ts";
import { trialSettings } from "./relay/trial.ts";
import { inline, quoted, show, visible } from "./view.ts";

/** `--key value` options and positional words: all this program needs, without a dependency. */
// Every option there is: one that is not here is a mistake, said at once (never quietly ignored, never taking the
// next option for its value). The last three are said alone; every other one takes a value.
const OPTIONS = [
  "dir", "home", "relay", "harness", "visit-harness", "vm", "port", "host", "trust-proxy", "sockets", "names", "package",
  "name", "keep", "deno", "app-dir", "user", "user-home", "devices", "move", "by", "code-file", "recover",
  "box", "reserved", "env", "trial", "secret", "wait", "releases", "retired", "approve",
  "box-home", "box-script", "box-log", "box-pid",
];
const ALONE = ["check", "list", "forget", "forget-history", "update", "kept", "inspect", "dangerously-bare-metal", "door-token-stdin", "supervise-box"];

// Harden process immediately at startup before parsing secrets or dispatching any role (zero-root; degrades cleanly if no --allow-ffi).
const STARTUP_HARDEN = hardenProcess();

// (an option is `--` and a name, lowercase words joined by hyphens; anything else is a word or a value, as a box's or a
// device's id is, which may begin with hyphens too: base64url)
const isOption = (a: string) => /^--[a-z]+(-[a-z]+)*$/.test(a);
function parse(argv: string[]): Record<string, string | undefined> & { _: string[] } {
  const opts: Record<string, string | undefined> = {}, words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!isOption(a)) words.push(a);
    else if (ALONE.includes(a.slice(2))) opts[a.slice(2)] = "yes";
    else if (!OPTIONS.includes(a.slice(2))) throw new Error(`there is no option ${a}`);
    else if (argv[i + 1] === undefined || isOption(argv[i + 1])) throw new Error(`${a} needs a value`);
    else opts[a.slice(2)] = argv[++i];
  }
  return Object.assign(opts, { _: words });
}
// (what follows a lone `--` is a program and its own words, for the one role that runs one: not this program's options)
const split = Deno.args.indexOf("--"), program = split < 0 ? [] : Deno.args.slice(split + 1);
const args = (() => {
  try {
    return parse(split < 0 ? Deno.args : Deno.args.slice(0, split));
  } catch (e) {
    console.error(`io: ${(e as Error).message}`);
    Deno.exit(2);
  }
})();
const [role, ...rest] = args._;
// read only by the roles that use them, so the relay needs no access to the environment at all
const dir = () => args.dir ?? `${Deno.env.get("HOME")}/.io/m`; // a box's folder, where the installer puts it
const home = () => args.home ?? `${Deno.env.get("HOME")}/.io/device`; // a terminal device's own folder
const readJson = async <T>(p: string) => JSON.parse(await Deno.readTextFile(p)) as T;
const writeSecret = (p: string, o: unknown) => Deno.writeTextFile(p, JSON.stringify(o, null, 1), { mode: 0o600 });
const exists = (p: string) => Deno.stat(p).then(() => true, () => false);
const existsSync = (p: string) => {
  try {
    return Deno.statSync(p).isFile;
  } catch {
    return false;
  }
};
/**
 * Io's own command at this computer, as a person is told to run it: where the installer put it for this box (it is
 * on nobody's PATH), or the word alone where Io is run from its source.
 */
const io = () => {
  const cmd = `${dir().replace(/\/m$/, "")}/bin/io`;
  return existsSync(cmd) ? cmd : "io";
};
/** Lines typed (or piped) in, each whole, in whatever pieces they arrive. */
async function* typed(): AsyncGenerator<string> {
  let rest = "";
  for await (const chunk of Deno.stdin.readable.pipeThrough(new TextDecoderStream())) {
    if ((rest += chunk).length > 1 << 20) throw new Error("a line too long to have been typed");
    for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
      yield rest.slice(0, end).trim();
      rest = rest.slice(end + 1);
    }
  }
  if (rest.trim()) yield rest.trim();
}

/** What a server says, as JSON: asked with a deadline, and read only so far (it does not decide how long or how much). */
async function ask<T>(url: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; json: T | undefined }> {
  const r = await fetch(url, { cache: "no-store", redirect: "error", ...init, signal: AbortSignal.timeout(20_000) });
  let json: T | undefined;
  try {
    json = JSON.parse(new TextDecoder().decode(await readCapped(r.body, 1 << 20)));
  } catch { /* not JSON, or more than a megabyte of it: nothing */ }
  return { ok: r.ok, status: r.status, json };
}

/**
 * Files made to last through a power cut (a folder: its own record of what is in it). A file that cannot be made to
 * last is a failure, and is said: a key that may not be there after a power cut is not built on (a name is bound to
 * it for good). Only a folder on a file system that keeps no such record of its own has done what it can.
 */
async function durable(...paths: string[]): Promise<void> {
  for (const p of paths) {
    const f = await Deno.open(p, { read: true });
    try {
      await f.sync();
    } catch (e) {
      const cannot = e instanceof Deno.errors.NotSupported || ["EINVAL", "ENOTSUP", "EROFS"].includes((e as { code?: string }).code ?? "");
      if (!((await f.stat()).isDirectory && cannot)) throw new Error(`${p} could not be made to last on this disk (${(e as Error).message})`);
    } finally {
      f.close();
    }
  }
}
/** One setting taken out of the runbook's settings (`env`: NAME='value' lines), the rest left as they are. */
async function dropSetting(file: string, name: string): Promise<void> {
  const text = await Deno.readTextFile(file), kept = text.split("\n").filter((l) => !l.startsWith(`${name}=`)).join("\n");
  if (kept === text) return;
  // (written beside it under the one other name the door may write there, then put in its place)
  const fresh = `${file}.door`;
  await Deno.remove(fresh).catch(() => {});
  await Deno.writeTextFile(fresh, kept, { mode: 0o600, createNew: true });
  await Deno.rename(fresh, file);
}

/** Explicit opt-in only: never enabled implicitly when KVM or Landlock is absent. */
async function isBareMetal(boxDir?: string): Promise<boolean> {
  if (args["dangerously-bare-metal"] === "yes" || Deno.env.get("IO_BARE_METAL") === "1") return true;
  return boxDir ? await exists(`${boxDir}/door/bare-metal`) : false;
}

/** Resetting the vault or explicitly resetting encrypted chat history requires the computer's signature. */
async function unlock() {
  const forgetVault = args.forget !== undefined;
  const forgetHist = args["forget-history"] !== undefined;
  if (!forgetVault && !forgetHist) {
    throw new Error("Open the vault from an enrolled device. To erase secrets at the computer, use io unlock --forget (or --forget-history to also reset encrypted chat history).");
  }
  const pin = await readJson<Pin>(`${dir()}/door/pin.json`);
  const root = await importSecret(await readJson<Secret>(`${dir()}/root.key`));
  if (root.id !== pin.box || !sameKey(root.pub, pin.root)) throw new Error("root.key does not match the Door pin");
  if (forgetVault) {
    const { epoch } = await readJson<{ epoch: string }>(`${dir()}/door/vault.json`);
    if (!ID.test(epoch)) throw new Error("this computer has no Revision 5 vault");
    await doorClient(`${dir()}/run/door.sock`).vaultForget(epoch, await sign(root, "vault", forgetText(pin.box, epoch)));
    // (a model whose key was in the vault has none now: it is given again where the model is set, SPEC §6.9)
    console.log("The vault was reset. The secrets it kept are gone, and so is the model's key if it was there: give the key again in the app's settings, where the model is set. Encrypted conversation history was preserved in door/journal.json.");
  }
  if (forgetHist) {
    // 1. Commit root-signed rules:6 (if needed) + history.reset into box.log BEFORE wiping the keyring so Box archives
    //    chat.log and Door, RootDoor, and paired devices transition cleanly without granting Door write access to $M/box.
    let resetOnline = false;
    try {
      const { c } = await atConsole();
      try {
        await c.resetHistory();
        resetOnline = true;
      } finally {
        c.close();
      }
    } catch (e) {
      const cause = (e as { cause?: unknown })?.cause;
      if (!(cause instanceof Deno.errors.NotFound || cause instanceof Deno.errors.ConnectionRefused)) throw e;
    }
    if (!resetOnline) {
      const logs = await Logs.open(`${dir()}/box`, pin.box, undefined, { allowLockedChat: true });
      try {
        if (logs.roster.rules < RULES) {
          const r6 = await statement(root, pin.box, { type: "rules", v: RULES });
          await logs.append("box", { kind: "computer" }, r6.text, r6.sig);
        }
        const reset = await statement(root, pin.box, {
          type: "history.reset",
          n: logs.roster.historyResets + 1,
          after: logs.roster.after,
          at: Date.now(),
        });
        await logs.append("box", { kind: "computer" }, reset.text, reset.sig);
      } finally {
        await logs.close();
      }
      await Deno.remove(`${dir()}/box/session.json`).catch(() => {});
    }
    // 2. Retire Door's encrypted journal keyring (via door.sock if running, or directly on disk if stopped).
    const keyring = await readJson<{ active?: string }>(`${dir()}/door/journal.json`).catch(() => ({ active: "" }));
    const active = typeof keyring.active === "string" ? keyring.active : "";
    const sig = await sign(root, "journal", forgetHistoryText(pin.box, active));
    try {
      await doorClient(`${dir()}/run/door.sock`).forgetHistory!(active, sig);
    } catch (e) {
      if (e instanceof DoorAway && e.notRunning) {
        const kr = await JournalKeyring.open(`${dir()}/door/journal.json`, pin.box, root);
        try {
          await kr.forgetHistory(sig);
        } finally {
          await kr.lock();
        }
      } else {
        throw e;
      }
    }
    console.log("Encrypted conversation history was reset. Paired devices and root scripts will transition cleanly on their next connection.");
  }
}

interface BoxConfig {
  box: string; // the box's id: the id of the computer's own key
  pub: BoxPublic; // what the daemon shows the relay: the computer's key vouching for the daemon's
  relay?: string;
  agentToken: string;
  consoleKey?: string;
  visitToken: string; // the visits account's word for the daemon's socket to the shared folders (other boxes', and writes to this one's)
}

/** What the door is given at install: the box's id, and the computer's own key (public), to check every log against. */
interface Pin {
  box: string;
  root: Public;
  // The box's relay, as the box was made with it ("" for none): the one place the daemon's network reaches beside
  // the relays of its visits. Kept here because the daemon cannot write here: what a daemon says its relay is
  // (in its own config.json) opens nothing. A pin made before the daemon had a network of its own has none.
  relay?: string;
}

/**
 * A relay's address as a place for the gateway: its host (this computer's loopback by its number) and its port, and
 * whether it is on this computer. Nothing for what is not an address the gateway takes (an IPv6 address among them:
 * a sandbox's or the daemon's network carries none).
 */
function placeOf(relay: string | undefined): { at: string; port: number; here: boolean } | undefined {
  if (!relay || !URL.canParse(relay)) return undefined;
  // (a name with its closing dot is the same name without it; `localhost` is this computer's loopback by its number)
  const u = new URL(relay), named = u.hostname.replace(/\.$/, ""), host = named === "localhost" ? "127.0.0.1" : named;
  const port = u.port === "" ? (u.protocol === "https:" ? 443 : 80) : +u.port;
  if ((u.protocol !== "https:" && u.protocol !== "http:") || !/^[A-Za-z0-9.-]{1,253}$/.test(host) || !(port >= 1 && port <= 65535)) return undefined;
  // (on this computer only by its number: a name that begins like one is a name, and is looked up)
  return { at: `${host}:${port}`, port, here: /^127\.(?:[0-9]{1,3}\.){2}[0-9]{1,3}$/.test(host) };
}

/**
 * Makes the box: the computer's own key (its id is the box's), the daemon's key with the computer's key vouching for
 * it, the door's pin, and the first entry of the box's log. Made whole in a folder beside the real one and moved into
 * place in one step: a folder that already holds a box is never touched, and a run that dies leaves nothing half made.
 */
async function init(note?: SetupNote) {
  const D = dir();
  for (const f of ["root.key", "box.pub", "box", "door"]) {
    if (await exists(`${D}/${f}`)) throw new Error(`${D} already holds a box (${f} is there); nothing was changed`);
  }
  // (a Unix socket path is at most 103 bytes on macOS and 107 bytes on Linux: check the longest socket Io creates)
  const maxSunPath = Deno.build.os === "darwin" ? 103 : 107;
  if (new TextEncoder().encode(`${D}/run/reach/sandbox/screen.sock`).length > maxSunPath) {
    throw new Error(`${D} is too long a path for a box (its sockets could not be made within ${maxSunPath} bytes): choose a shorter one`);
  }
  const tmp = `${D}.making-${crypto.randomUUID().slice(0, 8)}`;
  try {
    // everything here is the person's alone: nobody else on the machine reads the conversation or reaches the sockets
    for (const d of ["", "/box", "/door", "/agents", "/abroad", "/run"]) await Deno.mkdir(`${tmp}${d}`, { recursive: true, mode: 0o700 });
    const root = await generate({ extractable: true }), daemon = await generate({ extractable: true });
    const pub: BoxPublic = { root: root.pub, key: daemon.pub, cert: await certify(root, daemon.pub) };
    await writeSecret(`${tmp}/root.key`, await exportSecret(root)); // outside the daemon's folder: only the door and you read it
    await writeSecret(`${tmp}/box/box.key`, await exportSecret(daemon));
    await Deno.writeTextFile(`${tmp}/box.pub`, JSON.stringify(pub), { mode: 0o600 });
    await writeSecret(`${tmp}/door/pin.json`, { box: root.id, root: root.pub, relay: args.relay ?? "" } satisfies Pin);
    const cfg: BoxConfig = { box: root.id, pub, relay: args.relay, consoleKey: b64(crypto.getRandomValues(new Uint8Array(SIZE.hash))), agentToken: crypto.randomUUID(), visitToken: crypto.randomUUID() };
    await writeSecret(`${tmp}/box/config.json`, cfg);
    await (await Logs.create(`${tmp}/box`, pub)).close();
    if (note) await writeSecret(`${tmp}/setup.json`, note);
    // durable before it is in place: what happens next (a name bound to this box's key, for good) must not be about
    // a key that a power cut then turns into an empty file
    await durable(`${tmp}/root.key`, `${tmp}/box/box.key`, `${tmp}/box.pub`, `${tmp}/door/pin.json`, `${tmp}/box/config.json`, ...(note ? [`${tmp}/setup.json`] : []));
    await durable(`${tmp}/box`, `${tmp}/door`, `${tmp}/agents`, `${tmp}/abroad`, `${tmp}/run`, tmp);
    await Deno.rename(tmp, D); // into place whole (onto nothing, or onto an empty folder)
    await durable(D.slice(0, D.lastIndexOf("/")) || ".");
    // (a setup speaks to a person or to their agent, who is told nothing of Io's parts: the runbook starts them next)
    console.log(note ? `a workspace was made in ${D}` : `box ${root.id} made in ${D}`);
    console.log(`the computer's own key: ${await fingerprint(root.pub)} (${D}/root.key: it stays on this computer)`);
    if (!note) console.log(`next: demo/box.sh start ${D} [harness] <relay>, then demo/box.sh pair ${D}`);
  } catch (e) {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
    throw e;
  }
}

/** A daemon outlives any one bad event: it logs it and keeps serving (a supervisor restarts it if it does die). */
function survive(who: string): void {
  globalThis.addEventListener("unhandledrejection", (e) => {
    e.preventDefault();
    console.error(`${who}: unhandled`, e.reason);
  });
  // (an exception thrown in a timer or a socket's handler, as well: logged, and the daemon goes on)
  globalThis.addEventListener("error", (e) => {
    e.preventDefault();
    console.error(`${who}: uncaught`, e.error ?? e.message);
  });
}

async function door() {
  // (as the person: a script "as you" must never start with root's rights because of how the door was started)
  if (Deno.uid() === 0) throw new Error("Io's door runs as you, never as root: a script that needs root goes to the sudo helper");
  // (a measure for the model that is no number is said here, before anything is opened or started: the gateway
  // would refuse it at every start, and the sandboxes and the daemon would reach nothing)
  hourly(Deno.env.get("IO_MODEL_HOURLY"));
  // (and so is a model's address that is none, or more than one: a person typed it, and is told what one looks like)
  const named = Deno.env.get("IO_MODEL_URL");
  if (named && Deno.build.os === "windows" && named.startsWith("unix://")) {
    throw new Error("unix:// local model sockets are not supported on Windows; use http://127.0.0.1:<port>/v1 instead");
  }
  if (named && (!MODEL_URL.test(named) || (named.startsWith("unix:///") && !parseUnixModelUrl(named)))) {
    throw new Error(
      `IO_MODEL_URL is "${visible(named.slice(0, 200))}": a model's address is http:// or https://, a host, a port if it has one, and a path, ` +
        "as in https://api.example/v1 or http://127.0.0.1:8000/v1, and nothing more (no user or password, no ? and no #)",
    );
  }
  // (once what it was given is known to be sound: no core of it is written from here on, and the person's other
  // programs read nothing of its memory, SPEC §6.9)
  const hardened = STARTUP_HARDEN.ok ? STARTUP_HARDEN : hardenProcess();
  if (!hardened.ok) {
    console.error(`door: it could not make itself non-dumpable (${visible(hardened.reason ?? hardened.mechanism)}): the person's other programs may read its memory`);
  }
  let doorAuthToken: string;
  if (args["door-token-stdin"] === "yes") {
    doorAuthToken = await readTokenFromStdin();
  } else {
    const rawTok = takeEnvSecret("IO_DOOR_TOKEN");
    if (rawTok !== undefined && !rawTok.trim()) throw new Error("IO_DOOR_TOKEN must not be blank");
    doorAuthToken = rawTok?.trim() ?? hex(random(32));
  }
  // The recipes, each read once (src/door/recipe.ts) and kept as exactly those bytes in a file of the door's own for
  // this start: the sandbox is shown that file read-only and runs it by its path there, at its first start and at
  // every restart. (A recipe that is none is said here, before anything is started.)
  const app = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  const staged = async (named: string | undefined, as: string) => {
    if (!named) return undefined;
    const { bytes, own, speaks } = await harnessOf(app, named), host = `${dir()}/door/${as}.sh`, fresh = `${host}.new.${crypto.randomUUID().slice(0, 8)}`;
    await Deno.writeFile(fresh, bytes, { mode: 0o600 });
    await Deno.rename(fresh, host);
    // (`own`: its harness asks no model of the box's, as its recipe says: started without one, SPEC §18)
    return { host, inside: RECIPE_INSIDE, own, protocol: speaks };
  };
  const recipes = { harness: await staged(args.harness, "harness"), visits: await staged(args["visit-harness"], "visit-harness") };
  survive("io-door"); // the sandbox dies with the door: nothing the sandbox prints may stop it
  const pin = await readJson<Pin>(`${dir()}/door/pin.json`);
  // the computer's own key: the door signs what it runs with it. It must be the one the pin names.
  const key = await importSecret(await readJson<Secret>(`${dir()}/root.key`));
  if (key.id !== pin.box || !isPublic(pin.root) || !sameKey(key.pub, pin.root)) throw new Error("root.key is not the key this box was made with");
  // Scripts that ask for root go to the sudo helper, if it is installed for this box and made from this version of
  // Io's rules. Looked at each time one is needed: installing it takes effect without a restart.
  const mine = await helperVersion(new URL("./", import.meta.url));
  const install = `sudo ${Deno.execPath()} run -A ${new URL(import.meta.url).pathname} sudo-install --dir ${dir()}`;
  const helper = async (): Promise<string[] | string> => {
    const installed = await readJson<HelperPin>(`${sudoHome(pin.box)}/pin.json`).catch(() => undefined);
    if (installed?.box !== pin.box) {
      return "This script needs root, and Io's sudo helper is not installed on this computer. Install it once (it asks " +
        `for your password, and for a yes to the devices that may approve for root):\n  ${install}\nInstalling it ` +
        "allows nothing by itself; every script that needs root is still approved on its own.";
    }
    if (installed.v !== mine) {
      return `The sudo helper on this computer was made from another version of Io. Install it again:\n  ${install}`;
    }
    // (by its full path: which program becomes root is never left to a search path someone could add to)
    const sudo = ["/usr/bin/sudo", "/bin/sudo", "/usr/local/bin/sudo"].find((p) => existsSync(p));
    if (!sudo) return "This script needs root, and this computer has no sudo.";
    return [sudo, "-n", `${sudoHome(pin.box)}/io-sudo`];
  };
  // Stopped (by a supervisor, a signal, or because the logs no longer check out), the door takes nothing new, ends
  // what it is running, and has that on record before it goes: nothing it started goes on unwatched.
  let ending = false;
  const up: { stop(): void | Promise<void> }[] = []; // (the workspace's machine and the networks: let go of on purpose when the door ends, not made anew)
  const end = (code: number) => {
    if (ending) return;
    ending = true;
    // the machine first, and turned off, not cut off (what it was writing is written); then the networks it was in
    const let_go = (async () => {
      for (const n of up) await Promise.resolve(n.stop()).catch(() => {});
    })();
    void Promise.allSettled([d.shutdown(), let_go]).finally(() => {
      d.close();
      Deno.exit(code);
    });
    setTimeout(() => Deno.exit(code), 30_000); // (a record that will not be written, or a machine that will not stop, does not keep it)
  };
  // Whether this computer keeps its conversation encrypted, as the door's own keyring says (door/journal.json): the
  // door reads no plain chat.log while it does. Read here, before the door's first reading of the logs, which comes
  // before the vault is opened; from then on the vault's keeper is asked, where it is set once and stays.
  const chatEncryptedAtStart = await chatEncryptedSaid(`${dir()}/door/journal.json`);
  let chatEncryptedNow: () => boolean = () => false;
  const d: Door = await Door.open({
    logs: `${dir()}/box`,
    own: `${dir()}/door`,
    enrollmentTargets: [(await readJson<SetupNote>(`${dir()}/setup.json`).catch(() => undefined))?.name ?? ""],
    boxId: pin.box,
    root: pin.root,
    key,
    helper,
    chatEncrypted: () => chatEncryptedAtStart || chatEncryptedNow(),
    // an entry of the logs was refused: the door answers nothing more, and a new one must read from the start
    broken: (why) => (console.error(`door: stopping: ${visible(why.message)}`), end(1)),
  });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"] as const) Deno.addSignalListener(sig, () => end(0));
  // keep up with the device list and with what was decided or ended, so a removal or an "End now" is known to the
  // door (and cannot be taken back) even if no command is asked for in between
  setInterval(() => d.review().catch((e) => console.error(`door: ${visible(e.message)}`)), 30_000);
  await d.review().catch((e) => console.error(`door: ${visible(e.message)}`));
  d.tellHelper(); // the helper reads the log as far as the door has: it knows of every removal and ended window from here
  // The secrets the person saved for their agent, and the model's key: in the vault (SPEC §6.9), in the door's own
  // folder, where neither the daemon's container nor a sandbox is shown anything, encrypted under a key no disk holds.
  // After each start it is locked until one of the person's devices opens it. One that is bound to a host is told to
  // the gateway (below), which adds it to requests for that host; any other is given to a command the door starts in
  // the sandbox, and to nothing else.
  const settings = args.env;
  // Capture env presence before Vault.open() scrubs IO_MODEL_KEY from Deno.env so stale $D/env entries are removed.
  const envModelKey = Deno.env.get("IO_MODEL_KEY") || undefined;
  const envModelUrl = Deno.env.get("IO_MODEL_URL") || undefined;
  const vault = await Vault.open({
    path: `${dir()}/door/vault.json`,
    boxId: pin.box,
    root: key,
    bootId: d.bootId,
    legacy: `${dir()}/door/secrets.json`,
    given: envModelKey,
    installed: envModelUrl,
    // (the model's key given at the computer is in the vault, which can be opened again: out of the runbook's settings)
    cleared: () =>
      settings && dropSetting(settings, "IO_MODEL_KEY").catch((e) => console.error(`door: the model's key is in the vault, and could not be taken out of ${settings}: ${visible(e.message)}`)),
  });
  d.onDeviceRemoval = (roster) => vault.review(new Map([...roster.devices].map(([id, member]) => [id, member.key])));
  for (const note of vault.notes) console.log(`door: ${note}`);
  // What the computer was told is its model until the person chooses one, and never after (SPEC §18): said, and
  // the two are taken out of the runbook's settings (the key is no model's key any more, and nothing reads the address).
  if (vault.choice && (envModelUrl || envModelKey)) {
    console.log("door: IO_MODEL_URL and IO_MODEL_KEY in this computer's settings are not used: its model was chosen since (the app's settings show it, and `io model` at the computer). They are taken out of the settings");
    for (const [k, had] of [["IO_MODEL_KEY", envModelKey], ["IO_MODEL_URL", envModelUrl]] as const) {
      if (settings && had) await dropSetting(settings, k).catch((e) => console.error(`door: ${k} could not be taken out of ${settings}: ${visible(e.message)}`));
    }
  }
  // (what its list says of the model, §18: the trial, once it is known below, or the person's own, by its host)
  let modelSaid: () => ModelSaid | undefined = () => undefined;
  // (the person's own model, or the trial again, as their agent or a device asks: made below, once the gateway is)
  let setModel: ((q: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;
  let handleStudio: ((device: string, q: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;
  const keeper = await Keeper.open({ key, boxId: pin.box, store: vault, reading: () => d.reading(), authority: d.authority, model: () => modelSaid() });
  up.push({ stop: () => keeper.lock() });
  chatEncryptedNow = () => keeper.journalEncrypted;
  const latchChatEncrypted = async () => {
    if (keeper.journalEncrypted) return;
    const hdr = await readJournalHeader(`${dir()}/box/chat.log`).catch(() => undefined);
    if (hdr && (hdr.version === 6 || hdr.version === 7)) {
      await keeper.markChatEncrypted().catch(() => {});
    }
  };
  await latchChatEncrypted();
  const syncDoorChatKey = async () => {
    const k = await keeper.journalKey().catch(() => undefined);
    if (!k) return;
    try {
      d.setChatKey(k);
      await d.review().catch((e) => console.error(`door: ${visible(e.message)}`));
      await latchChatEncrypted();
    } finally {
      zeroBytes(k);
    }
  };
  await syncDoorChatKey();
  // (its copies are brought up to date with the device list and the recovery code: now, and every half minute)
  const review = () =>
    void keeper.review()
      .then(() => latchChatEncrypted())
      .catch((e) => console.error(`door: the vault: ${visible(e.message)}`));
  review();
  setInterval(review, 30_000);
  console.log(keeper.locked ? "door: the vault is locked: one of the person's devices opens it when it connects" : "door: the vault is open");
  keeper.opened(() => {
    console.log("door: the vault is open");
    void syncDoorChatKey();
  });
  let inSandbox: ((argv: string[], env: Record<string, string>) => Started) | undefined;
  let asAgent: Tasks | undefined, stopAgent: (() => Promise<number>) | undefined;
  const services: DoorServices = {};
  {
    const bare = await isBareMetal(dir());
    if (bare) {
      await Deno.writeTextFile(`${dir()}/door/bare-metal`, "bare-metal\n", { mode: 0o600 }).catch(() => {});
      console.error("door: WARNING: --dangerously-bare-metal active — NO VM or container isolation; intended only for dedicated sandbox devices");
    }
    const cfg = await readJson<BoxConfig>(`${dir()}/box/config.json`);
    const own = await Deno.realPath(dir());
    // the abstract-socket guard is not optional (unless explicitly --dangerously-bare-metal): without it the sandbox could reach the person's desktop session
    const scope = new URL("../tools/io-scope", import.meta.url).pathname;
    // ...and so is a network of its own for every sandbox: what one reaches is decided outside it
    const tools = { net: new URL("../tools/io-net", import.meta.url).pathname, scope };
    // Both run in containers that are shown no loader of the computer's: built to need one, they cannot start there,
    // and the workspace would wait for a machine that never comes. So each must be whole in itself (static).
    if (!bare) {
      for (const [name, path] of [["io-scope", scope], ["io-net", tools.net]]) {
        const built = await whole(path);
        if (built === undefined) throw new Error(`tools/${name} is missing: build it with \`cc -O2 -static -o tools/${name} tools/${name}.c\``);
        if (!built) {
          throw new Error(`tools/${name} needs the computer's loader, which its container does not have: build it static, with \`cc -O2 -static -o tools/${name} tools/${name}.c\``);
        }
      }
    }
    const deno = (file: string, perms: string[]) => ["/opt/io/deno", "run", "--quiet", ...perms, file];
    // (The sandbox is kept beside the door's folder, not in it: what an agent wrote is never among the door's own files.)
    // What a sandbox's programs are shown of the sandbox is the sandbox's own folders. Wherever a link has put one of
    // them, that is never the door's files or the daemon's, nor a folder around this box's: then nothing is started.
    const inside = (real: string) => {
      if ((own + "/").startsWith(real + "/") || ["door", "box"].some((d) => (real + "/").startsWith(`${own}/${d}/`))) {
        throw new Error(`refusing to put ${real} inside a sandbox`);
      }
      return real;
    };
    const apart = async (sb: Bwrap) => {
      for (const real of await sb.prepare()) inside(real);
      return sb;
    };
    // The way out of the sandboxes: Io's gateway (src/net/gateway.ts), in a container of its own, the only one on
    // the computer's network. It is given the model's address and key: the sandboxes are given an address of their
    // own for the model, and no key. It counts what they ask the model, and passes on only so much within an hour:
    // how much, it is told as the door was (IO_MODEL_HOURLY), or keeps to its own number. It is kept running like
    // the sandbox's programs.
    // The daemon is behind it as well (the runbook starts it in a network of its own): that network reaches the
    // box's relay, at the address the box was made with, and nothing else.
    // Each network's socket to the gateway is in a folder of its own under `net`, which only that network's helper
    // and the gateway are shown; the sockets that lead to a sandbox's services are under `run/reach`, which the
    // daemon is shown. So the daemon is never shown a way out other than its own.
    const run = `${dir()}/net`, reach = `${dir()}/run/reach`;
    // Its places are the door's to say, from where the daemon cannot write: the box's relay from the door's own pin,
    // and the relays of the visits that stand from the device list (each signed by a device that is in). What the
    // daemon's own files say of its relay opens nothing.
    const relay = placeOf(pin.relay);
    if (pin.relay === undefined) {
      console.error('door: this box was made before its daemon had a network of its own, and the door\'s pin names no relay: the daemon reaches nothing. Put it there ("relay": "https://…" in door/pin.json), or make the box anew.');
    } else if (pin.relay && !relay) console.error("door: the relay in the door's pin is not an address the gateway takes: the daemon reaches nothing");
    const places = () => {
      const out: string[] = [];
      const seen = new Set<string>();
      if (relay) (seen.add(relay.at), out.push(`@${relay.at}`));
      for (const r of d.visited()) {
        const p = placeOf(r);
        if (p && !seen.has(p.at)) (seen.add(p.at), out.push(p.at));
      }
      return out;
    };
    const networks = [[`daemon=${relay?.at ?? ""}`], args.harness ? ["sandbox"] : []].flat();
    await Deno.mkdir(`${run}/daemon`, { recursive: true, mode: 0o700 });
    // (for the daemon's supervisor, which sets that network up: the one port of this computer's own loopback that is
    // turned to the gateway as well, when the relay runs here)
    await Deno.writeTextFile(`${run}/daemon/computer`, relay?.here ? `${relay.port}\n` : "", { mode: 0o600 });
    // The model (SPEC §18). What this box was told when Io was installed (the runbook keeps the two in the box's own
    // settings: an address that is asked the way OpenAI's API is, and its key if it has one) is its model until the
    // person chooses one; from then on the choice is: one record, in the vault, read and changed by one class
    // (src/exec/model.ts `Model`), and changed only by a statement one of the person's devices signed.
    // A box with no model of its own, whose name a names service keeps, begins on the trial that service's deployment
    // lends, if it lends one: the door signs each request for the name's key (with the computer's key, here), and the
    // gateway sends it and keeps the key, in its memory only. With a model of its own the trial is not asked, the
    // vault locked or not. (Its offer is known all the same, from a start on it before: the box can go back to it.)
    const named = await readJson<SetupNote>(`${dir()}/setup.json`).catch(() => undefined);
    const lent = named?.name && named.names ? { name: named.name, names: named.names.replace(/\/$/, "") } : undefined;
    const trial = lent ? new TrialAsker(lent, key, `${dir()}/door/trial.json`) : undefined;
    const gatewayScript = new URL("./net/gateway.ts", import.meta.url).pathname;
    const gwPrivate = `${dir()}/gateway`;
    // Dedicated local model sockets directory ($M/models, 0700 non-symlink): mounted read-only into Linux Gateway
    // at /run/io-models so host-placed Unix model sockets can be connected to without granting create/unlink access.
    const modelsDir = `${dir()}/models`;
    await Deno.mkdir(modelsDir, { recursive: true, mode: 0o700 });
    const modelsStat = await Deno.lstat(modelsDir);
    if (modelsStat.isSymlink || !modelsStat.isDirectory) {
      throw new Error(`refusing to use symlink as models directory: ${modelsDir}`);
    }
    const realModels = await Deno.realPath(modelsDir);
    let way: GatewayRunner;
    if (bare) {
      await Deno.mkdir(gwPrivate, { recursive: true, mode: 0o700 });
      const realRun = await Deno.realPath(run);
      const realPriv = await Deno.realPath(gwPrivate);
      way = {
        spawn: (_argv, opts) =>
          new Deno.Command(Deno.execPath(), {
            args: [
              "run", "--quiet", "--no-prompt", "--allow-net", "--allow-ffi",
              `--allow-read=${realRun},${realPriv},/etc/resolv.conf,${gatewayScript},${realModels}`,
              `--allow-write=${realRun},${realPriv},${realModels}`,
              "--allow-env=IO_MODEL_HOURLY", "--allow-sys=networkInterfaces",
              gatewayScript, "--loopback-model", "--dir", realRun, "--private", realPriv, "--models-dir", realModels, ...networks,
            ],
            clearEnv: true,
            env: { HOME: realPriv, DENO_NO_UPDATE_CHECK: "1", DENO_NO_PROMPT: "1", ...(opts?.env ?? {}) },
            stdin: opts?.stdin ?? "null",
            stdout: "piped",
            stderr: "piped",
          }).spawn(),
      };
    } else {
      way = await apart(new Bwrap(gwPrivate, [
        { host: Deno.execPath(), inside: "/opt/io/deno" },
        { host: gatewayScript, inside: "/opt/io/gateway.ts" },
        { host: await Deno.realPath(run), inside: "/run/net", write: true },
        { host: realModels, inside: "/run/io-models" },
      ], scope, HOST_NETWORK, { "/root": "home" }));
    }
    // (what the gateway answers of an address the door asks about, by the question's id)
    const probes = new Map<number, (a: Probed) => void>();
    // (the model's one class: made below, once the gateway is; what the gateway says of the trial's key wakes it)
    const its: { model?: Model; retell?: (again: boolean) => void } = {};
    let modelHost: string = INSIDE.gateway;
    // (why the last start of the person's own agent's harness came to nothing, where it did: said below, once it is kept)
    let harnessFailed: (() => string | undefined) | undefined;
    let probeId = 0;
    const heard = (line: string): boolean => {
      const lm = bare ? /^gateway: model (127\.0\.0\.1:[0-9]{1,5})$/.exec(line) : null;
      if (lm) {
        const changed = modelHost !== lm[1] && modelHost !== INSIDE.gateway;
        modelHost = lm[1];
        if (changed) its.retell?.(true);
        return true;
      }
      const p = /^probed ([0-9]{1,9}) (.*)$/.exec(line);
      if (!p) {
        const trials = trial?.heard(line) ?? false;
        // (the trial's key came, or did not: whoever waits to start a harness looks again)
        if (trials && /^trial (ok|no) /.test(line)) its.model?.reach.changed();
        return trials;
      }
      const done = probes.get(+p[1]);
      probes.delete(+p[1]);
      try {
        done?.(probedOf(JSON.parse(p[2])));
      } catch {
        done?.({ error: "the gateway's answer could not be read" });
      }
      return true;
    };
    // A gateway begins with no destination. One replayable line gives it the current address, pin and key together.
    const passed = (names: string[]) => Object.fromEntries(names.flatMap((k) => Deno.env.get(k) ? [[k, Deno.env.get(k)!]] : []));
    const out = gateway(way, networks, passed(["IO_MODEL_HOURLY"]), heard);
    up.push({ stop: () => out.stop() });
    trial?.through((line) => out.once(line));
    await out.up;
    // What an address serves, as the gateway reads its list of models (§12): without a key wherever its name leads,
    // with one only at the pin (`as`) of the statement that names the key.
    const probe = (q: { url: string; key?: string; name?: string; as?: string }) =>
      new Promise<Probed>((done) => {
        const id = ++probeId, late = setTimeout(() => (probes.delete(id), done({ error: "the gateway did not answer" })), 30_000);
        probes.set(id, (a) => (clearTimeout(late), done(a)));
        out.once(`probe ${id} ${JSON.stringify(q)}`);
      });
    // what a harness is told of the model: where it is from inside (the gateway's address, under the same path), and
    // a word in the key's place, for a harness that will not start without one. Under the same two names the door
    // was given the real ones in: what its harness calls them is each recipe's to know (harness/).
    // The word is a capability, made anew at each start of the door, one for each network: the gateway asks the model
    // only for a request that carries it in the key's place (§12), so what else shares a sandbox's network and was not
    // given the harness's environment (its browser, the service of the shared folder) does not ask the model.
    const words = { sandbox: b64(crypto.getRandomValues(new Uint8Array(16))), visits: b64(crypto.getRandomValues(new Uint8Array(16))) };
    out.say(`words ${words.sandbox} ${words.visits}`);
    // The programs that are told of the model (the person's own agent's harness, the visits'), by what they are
    // given: told the model as it is now whenever that changes, and, when the person's choice changed it, started again.
    const told: { network: keyof typeof words; env: Record<string, string>; kept?: { restart(): void } }[] = [];
    const model = (network: keyof typeof words): Record<string, string> => its.model!.env(modelHost, words[network]);
    const retell = (again: boolean) => {
      for (const t of told) {
        for (const k of ["IO_MODEL_URL", "IO_MODEL_KEY", "IO_MODEL_TRIAL", "IO_MODEL_TRIAL_BY", "IO_MODEL_NAME", "IO_MODEL_ADDRESS"]) delete t.env[k];
        Object.assign(t.env, model(t.network));
        if (again) t.kept?.restart();
      }
    };
    its.retell = retell;
    const studioRef: { current?: Studio } = {};
    let listInstalled: () => Promise<InstalledAgent[]> = () => Promise.resolve([]);
    const boxModel = its.model = new Model({
      store: vault,
      installed: Deno.env.get("IO_MODEL_URL") || undefined,
      trial,
      lent: lent ? `${lent.names}/model` : undefined,
      // (its key is not in the gateway's environment: the door says it on its input, in the line that names its
      // address; the gateway says when that line is in effect)
      point: (p) => out.snapshot("point", p),
      probe,
      stated: (hash) => d.modelStated(hash),
      lookSigned: (device, url, name, time, sig) => d.lookSigned(device, url, name, time, sig),
      lookProvider: (providerId, name) => studioRef.current ? studioRef.current.lookProvider(providerId, name) : Promise.resolve({ refused: "Agent Graph Studio is not enabled." }),
      signLook: (payload) => sign(key, "model-look", utf8.encode(`${pin.box}\n${payload}`)),
      syncProfiles: () => studioRef.current?.syncGateway() ?? Promise.resolve(),
      seatsOnTrial: () => studioRef.current?.seatsOnTrial() ?? false,
      secret: (name) => keeper.forModel(name),
      unseal: (device, sealed) => keeper.openModelKey(device, sealed),
      review: () => keeper.review(),
      restart: () => retell(true),
      log: (line) => console.log(`door: ${visible(line)}`),
    });
    const studioInst = studioRef.current = new Studio({
      vault,
      signState: (payload) => sign(key, "studio-state", utf8.encode(`${pin.box}\n${payload}`)),
      installed: Deno.env.get("IO_MODEL_URL") || undefined,
      trial,
      lent: lent ? `${lent.names}/model` : undefined,
      gatewayHost: () => modelHost,
      probe,
      unseal: (device, sealed) => keeper.openModelKey(device, sealed),
      secret: (name) => keeper.forModel(name),
      secretNames: () => keeper.unboundNames(),
      installedAgents: () => listInstalled(),
      pointProfiles: (profiles) => out.snapshot("profiles", profiles),
      lend: () => boxModel.lend(),
      onOrchestratorChanged: ({ by, n }) => boxModel.moved(by, n),
      review: () => keeper.review(),
      log: (line) => console.log(`door: ${visible(line)}`),
    });
    handleStudio = (device, q) => studioInst!.handle(device, q);
    modelSaid = () => boxModel.said();
    await boxModel.start();
    await studioInst.syncGateway().catch((e) => console.error(`door: gateway studio profiles sync failed: ${visible(String(e?.message ?? e))}`));
    // (the vault opened, a secret was let go of, the vault was given up: the gateway is told the model as it is now)
    const again = () => {
      void boxModel.refresh().catch((e) => console.error(`door: the gateway was not told the model: ${visible(String(e?.message ?? e))}`));
      void studioInst?.syncGateway().catch((e) => console.error(`door: gateway studio profiles sync failed: ${visible(String(e?.message ?? e))}`));
    };
    keeper.opened(again);
    keeper.changed(again);
    // the daemon's places, said again when the device list has changed them (a visit allowed, or ended): looked at
    // every two seconds, said only when they differ. (The door reads the list at every statement, when the daemon
    // asks for its word on it, and every half minute in any case.)
    const tell = () => out.say(`places daemon ${places().join(" ")}`);
    tell();
    setInterval(tell, 2_000);
    // ...and the secrets that are bound to a host, with their values: all of them, whenever one comes or goes (and
    // again to every gateway that starts). Said on the gateway's input and nowhere else.
    // Each is a numbered snapshot, which the gateway says it has in effect: a list the door signs after a change waits
    // for that (or for that gateway's end), so that no device is told a secret is gone while the gateway still adds it.
    keeper.watch((list) => out.snapshot("secrets", list));
    await out.snapshot("secrets", keeper.bound());
    // (what the trial lends changed: the harnesses are given it as it is now; and where it names another model or
    // another context than they were started with, they are started again, sized by it)
    let lentAs = trial?.offer ? `${trial.offer.model} ${trial.offer.context}` : undefined;
    trial?.onOffer(() => {
      const now = trial.offer ? `${trial.offer.model} ${trial.offer.context}` : undefined, other = lentAs !== undefined && now !== undefined && now !== lentAs;
      lentAs = now ?? lentAs;
      retell(boxModel.state().kind !== "own" && other);
    });
    // Whether the model can be asked now (SPEC §18): what every start of a harness waits for, so that its recipe reads
    // the model it will ask and sizes its program by it, and no agent is started on no model.
    const modelFirst = async () => {
      await boxModel.reach.ready();
      retell(false);
    };
    // What the daemon asks of the model on the door's socket (SPEC §18): what an address lists, a statement to be
    // made, `now`, `why`. Why no agent is started is the model's reason (the class's: none for an agent whose recipe
    // asks no model of the box's), or that its harness could not be started; nothing where one is being started, or
    // runs: what the person says then waits for it, §13.
    setModel = async (q) =>
      q.why === true ? noAgent(recipes.harness?.own ? undefined : await boxModel.reach.waits(), { refused: !!trial?.refused, failed: harnessFailed?.() }) : await boxModel.ask(q);
    if (args.harness) {
      // The workspace (src/door/workspace): a place of its own for the person's own agent and the agents beside it,
      // behind the wall, whatever runs it. Its users are kept apart by a kernel of its own: the person's own agent
      // (cora, who administers it), the screen's (desk), and the agents beside the person's own (visits, guests),
      // who have the shared folder and their words and nothing else.
      const sandboxIp = bare ? "127.0.0.1" : SANDBOX_IP;
      const at = `${dir()}/sandbox`, on = ["--host", sandboxIp, "--port", "0"];
      inside(await Deno.realPath(await Deno.mkdir(at, { recursive: true, mode: 0o700 }).then(() => at)));
      const opt: Record<string, string> = { deno: Deno.execPath(), ...recipeFiles() };
      // (and the two files some of them share: one line a message, and the names of an environment that are Io's)
      for (const n of ["guest", "files", "term", "screen", "desktop", "mcp", "sub-mcp", "acp", "agent", "lines", "env"]) opt[`${n}.ts`] = new URL(`./inside/${n}.ts`, import.meta.url).pathname;
      opt["look.py"] = new URL("./inside/look.py", import.meta.url).pathname; // (the desktop read as text, for the agent)
      // Io's command for the agents beside the person's own: how each is run is the person's own agent's to say
      opt["io-agent"] = new URL("./inside/io-agent", import.meta.url).pathname;
      opt["io-subagent"] = new URL("./inside/io-subagent", import.meta.url).pathname;
      // the recipes, as the door staged them (read once, those very bytes): read-only in the workspace with Io's
      // programs, and run there by their paths
      opt["worker.sh"] = decodeURIComponent(new URL("../harness/dsh-acp.sh", import.meta.url).pathname);
      opt["managed-agent.sh"] = decodeURIComponent(new URL("../harness/agents/managed.sh", import.meta.url).pathname);
      opt["harness.sh"] = recipes.harness!.host;
      if (recipes.visits) opt["visit-harness.sh"] = recipes.visits.host;
      await Deno.mkdir(`${dir()}/abroad`, { recursive: true, mode: 0o700 });
      const whole = (name: string) => {
        const v = Deno.env.get(name);
        if (v === undefined || v === "") return undefined;
        if (!/^[1-9][0-9]{0,8}$/.test(v)) throw new Error(`${name} is "${visible(v.slice(0, 40))}": a whole number`);
        return +v;
      };
      const ws = openWorkspace({
        dir: at,
        network: `${run}/sandbox`,
        reach: `${reach}/sandbox`,
        tools,
        kit: args.vm ?? new URL("../vm", import.meta.url).pathname,
        opt,
        ways: {
          host: `${dir()}/agents/host.sock`,
          delegate: `${dir()}/agents/delegate.sock`,
          ...(args["visit-harness"] ? { shared: `${dir()}/abroad/shared.sock` } : {}),
        },
        // (the last of the machine's console, beside the door's other records: the trace of one that does not answer)
        console: `${dir()}/door/console.log`,
        bareMetal: bare,
        said: bare ? (line) => console.error(`door: ${visible(line.slice(0, 300))}`) : undefined,
        limits: {
          cpus: whole("IO_VM_CPUS"),
          memory: ((m) => m === undefined ? undefined : m * (1 << 20))(whole("IO_VM_MEMORY")),
          disk: ((g) => g === undefined ? undefined : g * 2 ** 30)(whole("IO_VM_DISK")),
        },
      });
      up.unshift({ stop: () => ws.stop() }); // (first: the workspace is turned off before anything else goes)
      const cora = ws.as("cora"), root = ws.as("root");
      // (a command the agent runs with a secret in its environment is started by the door in the workspace, as the
      // person's own agent, where the terminal's commands run: never on the host, and no value on a command line)
      inSandbox = (argv, env) => cora.spawn(argv, { env });
      // (a task the person's own agent hands an agent beside it runs as that agent, and as none of Io's own users: the
      // workspace holds to that itself. It is given no model: an agent beside the person's own uses its own, as it was
      // logged in, and the gateway's word is none of its business. Which users such tasks ran as is in the door's
      // book, `tasks.users()`: a stop of the person's own agent ends theirs with `tasks.end()`)
      listInstalled = async () => {
        try {
          const res = await root.spawn(["/opt/io/deno", "run", "--quiet", "--no-config", "--allow-all", "/opt/io/agent.ts", "list", "--json"]).output();
          if (!res.success) return [];
          const parsed = JSON.parse(new TextDecoder().decode(res.stdout).trim());
          return Array.isArray(parsed) ? parsed.filter(isInstalledAgent) : [];
        } catch {
          return [];
        }
      };
      asAgent = new Tasks(
        { spawn: (user, argv, env, cwd) => ws.agent(user).spawn(argv, { env, cwd }), end: (user) => ws.end(user) },
        {
          studio: studioInst,
          ensurePool: async (count) => {
            if (bare) return;
            const res = await root.spawn(["/opt/io/deno", "run", "--quiet", "--no-config", "--allow-all", "/opt/io/agent.ts", "ensure-pool", String(count)]).output();
            if (!res.success) {
              const err = new TextDecoder().decode(res.stderr).trim().slice(0, 200);
              throw new Error(`subsubagent pool setup failed (exit ${res.code}${err ? `: ${err}` : ""})`);
            }
          },
        },
      );
      // What its programs need there at each of its starts: the desktop's two folders (in memory there): its own,
      // desk's alone, and the one of its service's socket for the person's own agent (desk's, and cora's group's).
      // And once, what a workspace from before there was a machine held (its folders stay where they are: §14).
      ws.whenUp(async () => {
        if (!bare) await desktopFolders(root);
        if (await earlier(at)) await carry(at, (user, into, tar) => ws.put(user, into, tar));
        console.log(`door: the workspace is up (${ws.kind})`);
      });
      // (its files are made before anything is said to be starting: what is missing for them is said now)
      await ws.prepare();
      void ws.start().catch((e) => console.error(`door: ${visible(String(e?.message ?? e).slice(0, 300))}`));
      // the harness runs as the person's own agent, in its home and the projects. It alone has Io's `host` tool,
      // which reaches the box through a socket only that user can open (the machine's agent passes it on)
      // (the word in the model key's place is the workspace network's: what else runs there, given no harness's
      // environment, does not ask the model)
      // (on the trial, its first answer is waited for a little: it says what the recipe tells its agent; one that comes
      // later, or says otherwise later, is what the harness is started with from then on)
      // (a recipe that says it asks no model of the box's is given none, and waits for none)
      const asks = !recipes.harness!.own;
      const env: Record<string, string> = { IO_BOX: "/run/io/host.sock", IO_TOKEN: cfg.agentToken, IO_AGENT: "lead", SANDBOX_IP: sandboxIp, ...passed(["IO_NAME"]), ...(asks ? model("sandbox") : {}) };
      // (told the model as it is from now on whenever that changes, and started again when the person's choice changed
      // it: its recipe sizes itself by the model it is given, at its start)
      const lead = { network: "sandbox" as const, env };
      if (asks) told.push(lead);
      const coras = [
        services.harness = keep(ws, cora, "harness", ["sh", RECIPE_INSIDE], env, undefined, asks ? modelFirst : undefined, undefined, sandboxIp),
        services.files = keep(ws, cora, "files", [...deno("/opt/io/files.ts", ["--allow-net", "--allow-read", "--allow-write"]), ...on, ...(bare ? ["--work", "/work", "--shared", "/shared", "--map-virtual"] : [])], {}, undefined, undefined, undefined, sandboxIp),
        services.term = keep(ws, cora, "term", [...deno("/opt/io/term.ts", ["--allow-net", "--allow-run", "--allow-env"]), ...on, ...(bare ? ["--cwd", "/work"] : [])], {}, undefined, undefined, undefined, sandboxIp),
      ];
      Object.assign(lead, { kept: coras[0] });
      harnessFailed = coras[0].failed;
      // A stop of the person's own agent (SPEC §7): every program of it in the workspace ends, what the door keeps of
      // them (its harness, the files service, the terminal) among them, and those three start again at once; and so
      // do the programs of the agents it handed tasks to (the door's book of them, SPEC §13: what it handed on stops
      // with it, what they left running too).
      stopAgent = async () => {
        // (none of the three is started anew while the agent's programs are being ended: then all at once)
        coras.forEach((k) => k.hold(true));
        try {
          const [n] = await Promise.all([ws.end("cora"), asAgent?.end()]);
          console.log(`door: the agent was stopped: ${n} of its programs were ended`);
          return n;
        } finally {
          coras.forEach((k) => k.hold(false));
        }
      };
      // The shared folder, for the agents of other boxes that were invited (guests): Io's own files service once
      // more, as a user that has that folder and nothing else. What a guest asks about files is answered from here,
      // and from nowhere else. It refuses a write that would make the folder hold more than its measure.
      services.shared = keep(ws, ws.as("guests"), "shared", [
        ...deno("/opt/io/files.ts", ["--allow-net", "--allow-read", "--allow-write"]),
        ...on,
        "--work",
        SHARED,
        "--root",
        SHARED,
        "--most",
        String(SHARED_MOST),
        ...(bare ? ["--map-virtual"] : []),
      ], {}, undefined, undefined, undefined, sandboxIp);
      // The screen: the workspace's desktop, which the agent drives and you can watch and take over. Its service runs
      // as the desktop's own user and listens at no address: on a socket the door reaches through Io's agent in the
      // machine (the person's, with a token made here for each start and carried by the address the box is given),
      // and on one that the person's own agent alone can open in the machine (its tool's). Before its first start,
      // root puts there what the desktop needs, from Debian (and at each start, the browser's rules).
      // (where Debian cannot be reached then, it is started all the same, and what it needs is asked for again by
      // itself until it is had: a network that comes late costs the desktop no start of the machine)
      if (!bare) {
        const needs = untilHad(() => desktopNeeds(root), {
          ready: () => ws.ready(),
          said: (line) => console.error(`door: screen: ${visible(line.slice(0, 300))}`),
          had: "what the workspace's desktop needs is installed in the machine now",
        });
        services.screen = keep(ws, ws.as("desk"), "screen", desktopService("/opt/io/deno"), {}, "IO_PERSON_TOKEN", needs, "desktop");
      }
      if (args["visit-harness"]) {
        // Visits: our agent in other boxes' chats, answering other people's words. An agent beside the person's
        // own: a user of the machine that has its home and the shared folder, and nothing else of ours: not the
        // projects, not our conversations, no way to the door (it is never given the box's token). What it has of
        // the boxes it visits is their shared folders, through a socket of the daemon's (the `shared` tools) that
        // only this user can open in the machine.
        // (in the workspace's network, as every user of it is: the model's word is that network's)
        const asks = !recipes.visits!.own;
        const visitsIsAcp = recipes.visits!.protocol === "acp";
        const env: Record<string, string> = {
          SANDBOX_IP: sandboxIp,
          IO_ABROAD: "/run/io-visits/shared.sock",
          // ACP visits mint per-visit capability tokens in mcpServers; keep master visitToken out of container env.
          ...(visitsIsAcp ? {} : { IO_TOKEN: cfg.visitToken }),
          ...(asks ? model("visits") : {}),
        };
        const kept = services["visit-harness"] = keep(ws, ws.as("visits"), "visit-harness", ["sh", "/opt/io/visit-harness.sh"], env, undefined, asks ? modelFirst : undefined, undefined, sandboxIp);
        if (asks) told.push({ network: "visits", env, kept });
      }
    }
  }
  // (said once it does listen: whoever waits for this line can then reach it)
  // (its socket is in a folder that holds nothing else: the daemon's container is shown that folder, and nothing of the door's own)
  await Deno.mkdir(`${dir()}/run`, { recursive: true, mode: 0o700 });
  const runStat = await Deno.lstat(`${dir()}/run`);
  if (runStat.isSymlink || !runStat.isDirectory) {
    throw new Error(`refusing to bind door.sock in symlink directory: ${dir()}/run`);
  }
  // When --supervise-box is active, Door spawns and supervises the sandboxed box daemon directly,
  // piping the per-boot authToken exclusively over stdin (never in env, argv, or disk).
  let supervisedStop = () => {};
  let supervisedRestart = () => {};
  const startSupervisedBox = () => {
    if (args["supervise-box"] !== "yes") return;
    const boxScript = args["box-script"] ?? `${app}/demo/box.sh`;
    const boxHome = args["box-home"] ?? dir().replace(/\/m$/, "");
    const boxLogPath = args["box-log"];
    const boxPidPath = args["box-pid"];
    const bareFlag = args["dangerously-bare-metal"] === "yes" ? ["--dangerously-bare-metal"] : [];
    let stopChild = false;
    let currentBox: Deno.ChildProcess | undefined;
    let currentStdin: WritableStreamDefaultWriter<Uint8Array> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    supervisedRestart = () => {
      const target = currentBox;
      void currentStdin?.close().catch(() => {});
      if (!target) return;
      try {
        target.kill("SIGTERM");
      } catch { /* ended */ }
      if (killTimer !== undefined) clearTimeout(killTimer);
      killTimer = setTimeout(() => {
        if (currentBox !== target) return;
        try {
          target.kill("SIGKILL");
        } catch { /* ended */ }
      }, 5_000);
    };
    supervisedStop = () => {
      stopChild = true;
      supervisedRestart();
    };
    up.push({ stop: () => supervisedStop() });
    const logOut = async (stream: ReadableStream<Uint8Array>) => {
      if (!boxLogPath) {
        for await (const chunk of stream) await Deno.stderr.write(chunk).catch(() => {});
        return;
      }
      const f = await Deno.open(boxLogPath, { write: true, create: true, append: true, mode: 0o600 });
      try {
        for await (const chunk of stream) {
          for (let at = 0; at < chunk.length;) at += await f.write(chunk.subarray(at));
        }
      } catch { /* closed */ } finally {
        f.close();
      }
    };
    (async () => {
      let pause = 1000;
      while (!stopChild && !ending) {
        const t0 = Date.now();
        try {
          const child = new Deno.Command("/bin/sh", {
            args: [boxScript, "box-child", boxHome, ...bareFlag],
            stdin: "piped",
            stdout: "piped",
            stderr: "piped",
          }).spawn();
          currentBox = child;
          if (boxPidPath) await Deno.writeTextFile(boxPidPath, `${child.pid}\n`, { mode: 0o600 }).catch(() => {});
          const writer = child.stdin.getWriter();
          currentStdin = writer;
          await writer.write(new TextEncoder().encode(`${doorAuthToken}\n`)).catch(() => {});
          void logOut(child.stdout);
          void logOut(child.stderr);
          const st = await child.status;
          if (killTimer !== undefined) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
          if (currentBox === child) {
            currentBox = undefined;
            currentStdin = undefined;
          }
          void writer.close().catch(() => {});
          if (stopChild || ending) break;
          pause = Date.now() - t0 > 60_000 ? 1000 : Math.min(pause * 2, 30_000);
          console.error(`door: box daemon exited (code ${st.code}); restarting in ${pause / 1000} s`);
        } catch (e) {
          if (stopChild || ending) break;
          console.error(`door: failed to spawn supervised box daemon: ${visible((e as Error).message)}`);
          pause = Math.min(pause * 2, 30_000);
        }
        await new Promise((r) => setTimeout(r, pause));
      }
    })();
  };
  await serveDoor(
    d,
    `${dir()}/run/door.sock`,
    services,
    () => {
      console.log(`door: listening on ${dir()}/run/door.sock`);
      startSupervisedBox();
    },
    undefined,
    {
      keeper,
      spawn: inSandbox,
      agent: asAgent,
      end: stopAgent,
      model: (q) => setModel ? setModel(q) : Promise.resolve({ refused: "this box has no gateway to ask a model with" }),
      studio: (device, q) => handleStudio ? handleStudio(device, q) : Promise.resolve({ error: "this box has no gateway for Agent Graph Studio", code: "unsupported" }),
    },
    { authToken: doorAuthToken, requireAuth: true, onHistoryReset: () => supervisedRestart() },
  );
}

/**
 * One of the sandbox's programs, kept running: started again whenever it stops (after a pause that grows while it
 * keeps failing, up to a minute). `now` is where it can be reached (it rejects while the program is being started
 * again). `watch` is told each time that changes: the address once the program has said it, nothing the moment it
 * stops, and at once what holds now if an address is known; it gives back a way to stop being told.
 * `token` names a variable in which the program is given a token the door makes anew for each start: the address
 * given out then carries that one in place of the one the program printed. So the screen service is told the person's
 * token and the box is given the address with it, and nothing inside the sandbox ever writes it down.
 * `hold(true)`: it is about to be ended on purpose (a stop of the agent): it is not started again until `hold(false)`,
 * and then at once, with no pause (so that nothing started anew is among what is being ended).
 */
function keep(ws: Workspace, sb: Sandbox, name: string, argv: string[], env: Record<string, string>, token?: string, first?: () => Promise<void>, service?: keyof typeof SERVICES, expectedIp: string = SANDBOX_IP) {
  type Watcher = (url: string | undefined) => void;
  let now!: Promise<string>, known: string | undefined, pause = 2000, running: { kill(): void } | undefined;
  let held = false, stopped = false, planned = false, waits: ReturnType<typeof setTimeout> | undefined;
  // (a start of it that came to nothing: why, in the door's own words, until a start of it says where it listens)
  let failed: string | undefined;
  // (a workspace that went away took this program with it: it is ended here too, and started again when it is back)
  ws.whenDown(() => running?.kill());
  const watchers = new Set<Watcher>();
  const tell = (fn: Watcher) => {
    try {
      fn(known);
    } catch (e) { // a listener's own trouble: the program is kept all the same
      console.error(`door: a listener for ${name} failed: ${visible(String((e as Error)?.message ?? e))}`);
    }
  };
  const say = (url: string | undefined) => {
    if (url === known) return; // (it stopped before it had said where it was: nothing changed)
    known = url;
    watchers.forEach((fn) => tell(fn));
  };
  const go = () => {
    const t0 = Date.now();
    let listened = false;
    const again = (how: Parameters<typeof failedStart>[0]) => {
      // from the moment it stops, its old address is nobody's: whoever asks waits for the new one (on the shared
      // loopback another program could take the old port, and would get what the box sends next)
      now = Promise.reject(new Error(`${name} is being started again`));
      now.catch(() => {});
      running = undefined;
      ws.unreach(name);
      say(undefined);
      // (one that is ended on purpose did not fail: it is started again when that is done, at once, and its pause stays)
      if (held) return void (stopped = true, console.log(`door: ${name} stopped; starting it again when the agent's programs are ended`));
      // (one ended to be started again with what it is given now, the model the person chose: at once, its pause as it was)
      if (planned) return void (planned = false, console.log(`door: ${name} is started again, with what it is given now`), waits = setTimeout(() => (waits = undefined, start()), 300));
      // (it never said where it listens: this start came to nothing, which is the door's reason for no agent, SPEC §13)
      if (!listened) failed = failedStart(how);
      pause = Date.now() - t0 > 60_000 ? 2000 : Math.min(pause * 2, 60_000);
      console.log(`door: ${name} stopped; starting it again in ${pause / 1000} s`);
      waits = setTimeout(() => (waits = undefined, start()), pause);
    };
    try {
      const mine = crypto.randomUUID().replaceAll("-", "");
      const began = inside(sb, name, argv, token ? { ...env, [token]: mine } : env, again, service, expectedIp);
      running = began;
      // Where the box reaches it: a Unix socket the wall makes, which leads to the port the program said (on the
      // sandbox's own loopback, where nothing outside can call), or to the socket of a service in the workspace (over
      // its own channel). The address given out names both.
      // (a socket that cannot be made leaves the program unreachable: that is said, not kept quiet)
      const unreachable = (e: Error): never => {
        console.error(`door: no socket could be made for ${name}: ${visible(String(e?.message ?? e).slice(0, 200))}`);
        throw e;
      };
      const url = now = began.url.then(async (u) => {
        const said = new URL(u), at = new URL("unix:/");
        if (service) {
          at.pathname = await ws.reach(name, service).catch(unreachable);
          at.search = `?token=${token ? mine : ""}`;
          return at.href;
        }
        at.pathname = await ws.reach(name, +said.port).catch(unreachable);
        at.search = `?at=${said.host}&token=${token ? mine : said.searchParams.get("token") ?? ""}`;
        return at.href;
      });
      url.catch(() => {});
      // (said only while this start is the one that runs: a program that gave its address and stopped has none)
      url.then((u) => now === url && (listened = true, failed = undefined, say(u)), () => {});
    } catch (e) { // it could not even be started (no process to be had, say): that counts as one more stop
      console.error(`door: ${name} could not be started: ${(e as Error).message}`);
      again({ error: (e as Error).message });
    }
  };
  // (a program of the machine is started when the machine is up, and after what it needs first is there)
  const start = () => void ws.ready().then(() => first?.()).catch((e) => console.error(`door: ${name}: ${visible(String(e?.message ?? e).slice(0, 300))}`)).then(go);
  now = Promise.reject(new Error(`${name} is being started`));
  now.catch(() => {});
  start();
  return {
    now: () => now,
    failed: () => failed,
    watch: (fn: Watcher) => (watchers.add(fn), known !== undefined && tell(fn), () => void watchers.delete(fn)),
    // (ended now, and started again at once with what it is given now; one that is not running is started with it in any case)
    restart: () => void (running && !held && (planned = true, running.kill())),
    hold: (yes: boolean) => {
      held = yes;
      if (yes) return;
      // (released: one that stopped meanwhile, or that waits out a pause, is started now)
      if (stopped || (!running && waits !== undefined)) {
        clearTimeout(waits);
        (waits = undefined, stopped = false);
        console.log(`door: ${name} is started again`);
        start();
      }
    },
  };
}

/**
 * Starts one of the sandbox's programs and waits for the address it prints (`http://…?token=…`). Only an address on the
 * sandbox's own interface is accepted: the program chooses what it prints, and the box will connect there.
 */
function inside(sb: Sandbox, name: string, argv: string[], env: Record<string, string>, exited: (how: Parameters<typeof failedStart>[0]) => void, service?: keyof typeof SERVICES, expectedIp: string = SANDBOX_IP): { url: Promise<string>; kill(): void } {
  const child = sb.spawn(argv, { env });
  // (how it ended, for whoever keeps it: by itself, or ended here for never having said where it listens)
  let late = false;
  child.status.then((st) => exited(late ? { silent: STARTUP_MS / 60_000 } : { code: st.code, signal: st.signal }), (e) => exited({ error: String((e as Error)?.message ?? e) }));
  // The sandbox's words, defanged, and only so many of them: the door's log is a file on the person's disk, beside
  // the box's records, and a program in the sandbox does not get to fill it (60 lines a minute, the rest counted).
  let since = Date.now(), lines = 0, dropped = 0;
  const shown = (line: string): string | undefined => {
    const now = Date.now(), more = now - since >= 60_000 && dropped ? `${name}: (${dropped} more lines in that minute, not kept)\n` : "";
    if (now - since >= 60_000) (since = now, lines = 0, dropped = 0);
    if (++lines > 60) return void dropped++;
    return `${more}${name}: ${visible(line.slice(0, 500))}`;
  };
  const say = (line: string, to: (s: string) => void) => {
    const s = shown(line);
    if (s !== undefined) to(s);
  };
  (async () => { // its complaints belong in the door's log
    for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) {
      for (const line of chunk.split("\n").filter(Boolean)) say(line, console.error);
    }
  })().catch(() => {});
  // A program that runs and never says where it listens is no use to anyone, and would stay so for ever: it is ended
  // after a while (long enough for a harness that installs itself at its first start), and started again like one
  // that stopped.
  const silent = setTimeout(() => {
    console.log(`door: ${name} has not said where it listens in ${STARTUP_MS / 60_000} minutes; ending it`);
    late = true;
    try {
      child.kill();
    } catch { /* it has ended */ }
  }, STARTUP_MS);
  child.status.then(() => clearTimeout(silent), () => clearTimeout(silent));
  const url = new Promise<string>((resolve, reject) => {
    (async () => { // keep reading for as long as it runs: a full pipe would stall it
      let found = false, rest = "";
      for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
        // whole lines only: an address that arrives in two pieces is not taken with half its token
        const lines = (rest + chunk).split("\n");
        rest = (lines.pop() ?? "").slice(-8192);
        for (const line of lines.filter(Boolean)) {
          // its address is the first line that names one on the sandbox's interface, in the one form the box dials
          // (plain http on the loopback), or, for a service in the workspace, the one socket that service has there;
          // after that, lines are only shown
          const m = found ? null : service ? line.match(/\bunix:(\/\S+)/) : line.match(/http:\/\/\S+token=[A-Za-z0-9_-]+/);
          if (m && service && m[1] === SERVICES[service].path) (found = true, clearTimeout(silent), resolve(`unix:${m[1]}`));
          else if (m && !service && URL.canParse(m[0]) && new URL(m[0]).hostname === expectedIp) (found = true, clearTimeout(silent), resolve(m[0]));
          else say(line, console.log);
        }
      }
      reject(new Error(`${name} stopped` + (found ? "" : " before saying where it listens")));
    })().catch((e) => reject(e));
  });
  url.then(
    (u) => console.log(`door: ${name} up at ${u.replace(/token=.*/, "token=…")} (in its sandbox)`),
    (e) => console.log(`door: ${e.message}`),
  );
  return {
    url,
    kill: () => {
      try {
        child.kill();
      } catch { /* it has ended */ }
    },
  };
}

type GatewaySnapshot = "point" | "secrets" | "profiles";
type GatewayRunner = { spawn(argv: string[], opts?: { env?: Record<string, string>; stdin?: "piped" | "null" }): Deno.ChildProcess };

/**
 * The gateway, kept running: started, and started again whenever it stops. `up` settles when it first listens (a
 * sandbox started before that would find no way out), or after a quarter of a minute without it: a gateway that
 * will not start keeps the sandboxes and the daemon from everything, not the door from its work. `say`: a line for
 * it (the places of the daemon's network), said again to every gateway that is started after.
 */
function gateway(
  sb: GatewayRunner,
  networks: string[],
  env: Record<string, string>,
  heard?: (line: string) => boolean,
): { up: Promise<void>; say(line: string): void; once(line: string): void; snapshot(kind: GatewaySnapshot, body: unknown): Promise<void>; stop(): void } {
  let first: (() => void) | undefined, pause = 2000, input: WritableStreamDefaultWriter<Uint8Array> | undefined, stopped = false;
  // A model choice and a list of bound secrets each wait for their own acknowledgement, or the end of the gateway
  // that could still use the old value. A replacement receives the latest of each.
  let snapshot = 0, current: Deno.ChildProcess | undefined;
  const applied = { point: 0, secrets: 0, profiles: 0 };
  const waiting = new Set<{ kind: GatewaySnapshot; n: number; done: () => void }>();
  const settle = () => waiting.forEach((w) => (!current || applied[w.kind] >= w.n) && (waiting.delete(w), w.done()));
  const last = new Map<string, string>(); // what was last said of each thing, by the line's first word
  const up = new Promise<void>((r) => first = r);
  setTimeout(() => {
    if (!first) return;
    console.error("door: the gateway has not come up: the sandboxes and the daemon reach nothing until it does");
    (first(), first = undefined);
  }, 15_000);
  const send = (line: string) => void input?.write(new TextEncoder().encode(line + "\n")).catch(() => {});
  // What the gateway says goes into the door's log, and whoever can make the gateway speak does not get to fill
  // it: 60 lines a minute, the rest counted (its own refusals are counted before that, in the gateway itself).
  let since = Date.now(), lines = 0, dropped = 0;
  const say = (line: string, to: (text: string) => void) => {
    const now = Date.now();
    if (now - since >= 60_000) {
      if (dropped) console.error(`door: the gateway: (${dropped} more lines in that minute)`);
      (since = now, lines = 0, dropped = 0);
    }
    if (++lines > 60) return void dropped++;
    to(`door: ${visible(line.slice(0, 500))}`);
  };
  const again = (held: boolean) => {
    if (stopped) return;
    pause = held ? 2000 : Math.min(pause * 2, 60_000);
    console.log(`door: the gateway is down; starting it again in ${pause / 1000} s (until then the sandboxes and the daemon reach nothing)`);
    setTimeout(() => !stopped && start(), pause);
  };
  const start = () => {
    const t0 = Date.now();
    let child: Deno.ChildProcess;
    try {
      child = sb.spawn([
        "/opt/io/deno", "run", "--quiet", "--no-prompt", "--allow-net", "--allow-ffi",
        "--allow-read=/run/net,/root,/etc/resolv.conf,/run/io-models",
        "--allow-write=/run/net,/root,/run/io-models",
        "--allow-env=IO_MODEL_HOURLY", "--allow-sys=networkInterfaces", "/opt/io/gateway.ts", "--dir", "/run/net", "--private", "/root", "--models-dir", "/run/io-models", ...networks,
      ], { env: { DENO_NO_PROMPT: "1", ...env }, stdin: "piped" });
    } catch (e) {
      // (the computer would not start it just now: that is no reason never to try again)
      console.error(`door: the gateway could not be started: ${visible((e as Error).message)}`);
      return again(false);
    }
    const mine = input = child.stdin.getWriter();
    const each = async (from: ReadableStream<Uint8Array>, to: (line: string) => void) => {
      let rest = "";
      for await (const chunk of from.pipeThrough(new TextDecoderStream())) {
        const lines = (rest + chunk).split("\n");
        // (a line of the gateway's is at most so long: what an address serves, as it says it, is the longest)
        rest = (lines.pop() ?? "").slice(-(256 << 10));
        for (const line of lines.filter(Boolean)) to(line);
      }
    };
    current = child;
    applied.point = applied.secrets = applied.profiles = 0;
    void each(child.stdout, (line) => {
      if (current !== child) return;
      const said = /^(point|secrets|profiles) ([0-9]{1,15})$/.exec(line);
      if (said) {
        const kind = said[1] as GatewaySnapshot;
        applied[kind] = Math.max(applied[kind], +said[2]);
        return settle();
      }
      if (line.startsWith("gateway: listening")) {
        (first?.(), first = undefined);
        for (const said of last.values()) send(said);
      }
      heard?.(line);
      say(line, console.log);
    }).catch(() => {});
    void each(child.stderr, (line) => say(line, console.error)).catch(() => {});
    void child.status.then(() => {
      if (input === mine) input = undefined;
      if (current === child) (current = undefined, settle());
      again(Date.now() - t0 > 60_000);
    });
  };
  start();
  return {
    up,
    snapshot: (kind, body) => {
      const n = ++snapshot, line = `${kind} ${n} ${JSON.stringify(body)}`;
      last.set(kind, line);
      send(line);
      return new Promise<void>((done) => {
        const w = { kind, n, done };
        waiting.add(w);
        settle();
        const was = current;
        setTimeout(() => {
          if (!waiting.has(w) || current !== was) return;
          console.error(`door: the gateway did not confirm the ${kind === "point" ? "model choice" : "bound secrets"}. Starting it again with the current settings.`);
          try {
            was?.kill();
          } catch { /* it has ended */ }
        }, 5_000);
      });
    },
    // (said once, to the gateway that runs now: a request signed for the trial is good once, and is not said again)
    once: (line) => send(line),
    say: (line) => {
      const word = line.split(" ", 1)[0];
      if (last.get(word) === line) return;
      last.set(word, line);
      send(line);
    },
    stop: () => {
      stopped = true;
      try {
        current?.kill();
      } catch { /* ended */ }
    },
  };
}

const SANDBOX_IP = INSIDE.self; // the workspace's programs listen at the machine's address: the wall gives the box a socket for each
/**
 * The protocols Io speaks to a harness: ACP (src/box/acp.ts: any agent that speaks it), the DeepSeek Harness's own
 * API (src/box/dsh.ts), or none at all (`echo`: no harness, Io's stand-in answers). A harness's recipe says which,
 * in a line of its own (`# io-protocol: acp`): Io's code names protocols, and never a harness.
 */
const PROTOCOLS = ["acp", "dsh", "echo"];
function protocol(word: string): string {
  if (!PROTOCOLS.includes(word)) throw new Error(`"${visible(word.slice(0, 40))}" is no protocol Io speaks to a harness: ${PROTOCOLS.join(", ")}`);
  return word;
}
/**
 * A model's address, as the door takes one (SPEC §14): a scheme, a host, a port if it has one, a path, and nothing else.
 * A user and a password, a query or a fragment would be taken here and then lost on the way: the sandbox is given the
 * gateway's address with the path alone, and the gateway asks the model with the caller's own query.
 */
/** Where a sandbox is shown the recipe it runs: the door's own copy of it, read-only. */
const RECIPE_INSIDE = "/opt/io/harness.sh";
/**
 * A harness as the runbook takes it: one of Io's own recipes by its name (`<Io's folder>/harness/<name>.sh`), or the
 * path of any other; read once (`readRecipe`), with the protocol those bytes say their harness speaks.
 */
/**
 * Whether the program at `path` is whole in itself: an ELF executable that names no loader (no PT_INTERP program
 * header), so that it starts in a container shown nothing of the computer's libraries. `undefined`: there is none.
 */
async function whole(path: string): Promise<boolean | undefined> {
  const bytes = await Deno.readFile(path).catch(() => undefined);
  if (!bytes) return undefined;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // (the 64-bit, little-endian ELF of the computers Io runs on; anything else is not one Io built)
  if (bytes.length < 64 || v.getUint32(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1) return false;
  const phoff = Number(v.getBigUint64(32, true)), size = v.getUint16(54, true), count = v.getUint16(56, true);
  for (let i = 0; i < count; i++) {
    const at = phoff + i * size;
    if (at + 4 > bytes.length) return false;
    if (v.getUint32(at, true) === 3) return false; // PT_INTERP: it asks for a loader
  }
  return true;
}

async function harnessOf(app: string, named: string): Promise<{ recipe: string; speaks: string; bytes: Uint8Array; own?: true }> {
  const recipe = named.includes("/") ? named : `${app}/harness/${named}.sh`;
  const read = await readRecipe(recipe).catch((e) => {
    if (e instanceof Deno.errors.NotFound) {
      throw new Error(`no agent software "${visible(named.slice(0, 200))}": the name of one of Io's own recipes (in ${app}/harness), or the path of a recipe`);
    }
    throw new Error(visible((e as Error).message));
  });
  if (!read.said) throw new Error(`${recipe} does not say which protocol its harness speaks (a line of its own: "# io-protocol: acp")`);
  return { recipe, speaks: protocol(read.said), bytes: read.bytes, own: read.own };
}
/** What the shared folder may hold when an invited agent writes into it: a write that would go over is refused. */
const SHARED_MOST = 1 << 30;
/** How long one of the sandbox's programs may run without saying where it listens. */
const STARTUP_MS = 15 * 60_000;

async function box() {
  survive("io-box");
  if (!STARTUP_HARDEN.ok) hardenProcess();
  let doorAuthToken: string | undefined;
  if (args["door-token-stdin"] === "yes") {
    doorAuthToken = await readTokenFromStdin();
    // Monitor parent Door/net stdin pipe: EOF means Door exited, so shut down cleanly.
    (async () => {
      const drain = new Uint8Array(64);
      while (await Deno.stdin.read(drain) !== null) { /* keep waiting for parent EOF */ }
      Deno.exit(0);
    })().catch(() => {});
  } else {
    const rawTok = takeEnvSecret("IO_DOOR_TOKEN");
    if (rawTok !== undefined && !rawTok.trim()) throw new Error("IO_DOOR_TOKEN must not be blank");
    doorAuthToken = rawTok?.trim();
  }
  const cfg = await readJson<BoxConfig>(`${dir()}/box/config.json`);
  const me = await importSecret(await readJson<Secret>(`${dir()}/box/box.key`));
  // (the whole key: what signs, what is dialed, and the mark that joins them)
  if (!await checkBox(cfg.pub) || await idOf(cfg.pub.root) !== cfg.box || !sameKey(cfg.pub.key, me.pub)) {
    throw new Error("box/config.json and box/box.key do not belong together");
  }
  const door = doorClient(`${dir()}/run/door.sock`, doorAuthToken ? { authToken: doorAuthToken } : undefined);
  let mustEncryptChat = false;
  if (door.journalEncrypted) {
    let resolved = false;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        mustEncryptChat = await door.journalEncrypted();
        resolved = true;
        break;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (!resolved) {
      throw new Error(`could not confirm chat encryption state with door: ${(lastErr as Error)?.message ?? String(lastErr)}`);
    }
  }
  const logs = await Logs.open(`${dir()}/box`, cfg.box, undefined, { allowLockedChat: true, mustEncryptChat });
  // other boxes are reached through the relay their owner named (for visits)
  const reach = async (boxId: string, relay: string) => socketPipe(await openSocket(`${wsUrl(relay)}/c/${boxId}`), { keepalive: true });
  // The daemon knows a harness by the protocol it speaks and by nothing else: which one, its recipe says, and the
  // runbook reads it there (the daemon is shown no recipe, and starts no program).
  const harness = args.harness, visits = args["visit-harness"];
  for (const p of [harness, visits]) if (p !== undefined) protocol(p);
  // (bare metal, SPEC §12, as whoever starts the daemon says it, as it says it to the door: that workspace has no
  // desktop, and no address that adds a bound secret to a request)
  const bare = args["dangerously-bare-metal"] === "yes";
  const server = new BoxServer(me, logs, door, {
    reach,
    consoleKey: cfg.consoleKey,
    visits: !!visits,
    // (the person's own agent runs in the workspace the door keeps: a stop of it is the door's to do, SPEC §7)
    workspace: harness !== undefined && harness !== "echo",
    bare,
    // (when the box's model was changed, SPEC §18: the agent is given a new session, which asks the model by its name)
    forgetSession: () => keptSession(`${dir()}/box/session.json`, "", () => logs.roster.chatEpoch).forget(),
    // Its records cannot be written: the daemon has told the connected devices why, in its own words. It stops here
    // (after a moment, for those words to go out); whoever keeps it running starts it again, and a new one reads what is there.
    stopped: (why) => {
      console.error(`box: ${why.message}; stopping`);
      setTimeout(() => Deno.exit(70), 500);
    },
  });
  // (nobody is taken on before what was said earlier has been counted: connections that wait for that are not counted
  // by anyone, so none are made to wait)
  await server.start();
  // The computer's own socket: where the console (io pair, io devices, setup) reaches the daemon, and the only place
  // where the computer's own key is heard. There is no other listener on this machine.
  await consoleListen(`${dir()}/box/console.sock`, (pipe) => server.serve(pipe, { console: true }));
  // the person's own agent's `host` tool, on a Unix socket the door mounts for its harness only (its token is required)
  server.host(`${dir()}/agents/host.sock`, cfg.agentToken).catch((e) => console.error(`box: the agents cannot ask for the host: ${e.message}`));
  server.delegateSocket(`${dir()}/agents/delegate.sock`).catch((e) => console.error(`box: subsubagent broker failed: ${e.message}`));
  // (the visits account's way to the shared folders of the boxes its agent is in: a socket in a folder of its own)
  if (args["visit-harness"]) {
    server.abroad(`${dir()}/abroad/shared.sock`, cfg.visitToken, { scopedOnly: visits === "acp" }).catch((e) => console.error(`box: our agent abroad has no shared folders to reach: ${e.message}`));
  }
  if (cfg.relay) linkRelay(cfg.relay, me, cfg.pub, cfg.box, (p, m1) => server.serve(p, { m1 }), (m) => console.log(`box: ${m}`), (m1) => server.allowM1(m1));
  // Your devices are served from here on, whatever state the sandbox is in. The door says where each of the sandbox's
  // programs listens now (the daemon follows it); the agents are attached when they are there, and again when they
  // come back.
  // (the session this box's own agent had last is remembered beside the logs: an agent that is started again is
  // given that session where its harness still has it, and so knows what was said)
  const kept = (speaks: string) => keptSession(`${dir()}/box/session.json`, speaks, () => logs.roster.chatEpoch);
  const make = (speaks: string | undefined, url: string, visits: boolean): Harness =>
    speaks === "dsh"
      // (the account our agent visits from works in its home; the tools for the shared folders are an ACP harness's)
      ? new DshHarness(url, { cwd: visits ? "/home/visits" : "/work", visits, kept: visits ? undefined : kept("dsh") })
      : visits
      ? new AcpHarness(url, { abroad: "/run/io-visits/shared.sock", token: cfg.visitToken, visitToken: (v) => server.visitToken(v) }, { cwd: "/home/visits" })
      : new AcpHarness(url, { box: "/run/io/host.sock", token: cfg.agentToken }, { kept: kept("acp"), desktop: !bare });
  // `echo`: Io's stand-in, by name only (it answers by repeating, and turns "host …" into a request): a box that
  // was given no harness has no agent, and says so
  const echo = () => new EchoHarness((agent, cmd) => server.request(agent, cmd));
  if (harness === "echo") await server.attach(echo());
  else if (harness) void stayAttached(server, "harness", (url) => make(harness, url, false), false);
  if (visits === "echo") await server.attach(echo(), { visits: true });
  else if (visits) void stayAttached(server, "visit-harness", (url) => make(visits, url, true), true);
  console.log(`box ${cfg.box}, harness: ${harness ?? "none"}, visits: ${visits ?? "none"}`);
}

/**
 * Keeps a harness attached, wherever the door says it listens now: when it goes away, or the door has no address
 * for it, Io tries again after 10 s. The chat is told once if it stays away past one retry (a blip, or a box
 * starting before its door, is not news), and told again when it is back.
 */
async function stayAttached(server: BoxServer, service: string, make: (url: string) => Harness, visits: boolean): Promise<void> {
  const who = visits ? "The visits agent" : "The agent";
  let failing: number | undefined, told = false, over: string | undefined;
  // (why the door starts no agent, as it was last said here, and how often in a row it was the answer)
  let said: string | undefined, waited = 0, back = false;
  // (the door's word on a harness that is not there, as this log last had it)
  let logged: string | undefined;
  for (;;) {
    let h: Harness | undefined, why: string, stopped = false;
    // (while none is attached, whether one is coming: what the person says meanwhile waits for it, or is told why
    // none is; and their devices are told that it is getting ready, SPEC §13)
    if (!visits) void server.expect();
    try {
      // (while the door has no address for it, half a minute at a time; after a stop, the door's next address for it:
      // the one before led to programs that were ended, and the door starts the harness again at once)
      const url = await server.inside.address(service, over ? 120_000 : 30_000, over);
      over = undefined;
      h = make(url);
      const attached = await server.attach(h, { visits });
      if (told || back) server.notice(`${who} is back.`);
      failing = undefined;
      (told = false, said = undefined, waited = 0, back = false, logged = undefined);
      // It is attached by the door's word on where it listens: when the door takes that address back, or has another
      // for it, this attachment is over, whatever still answers at the old one.
      const at = server.inside.program(service);
      const moved = new Promise<string>((r) => {
        const say = () => r("the door has no such address for it any more");
        if (at.url !== url || at.ended.aborted) say();
        else at.ended.addEventListener("abort", say, { once: true });
      });
      why = await Promise.race([attached.ended, moved]);
      // (the person stopped it: no failure, and no pause. Its harness is being started again, at another address)
      if (attached.stopped()) (stopped = true, over = url);
    } catch (e) {
      why = (e as Error).message;
    }
    await h?.close(); // (whatever was open to it ends with it)
    // The door starts no harness while the box's model cannot be asked (SPEC §18): then no address came, and the
    // door says why. Its sentence is said in the conversation in place of "cannot be reached", once for each reason
    // and once it has held for a minute; never for a locked vault, which the person's next device ends by connecting.
    // ("is back" follows only what nothing else says is over: a trial's key that came late, a model that answers again.)
    const waits = !stopped && !visits && h === undefined ? await server.whyNoAgent().catch(() => undefined) : undefined;
    // the harness's own words: the daemon's log has them, on one line and with nothing in them obeyed; the chat does
    // not. (Where no address came in time and the door answers, the log has the door's word in their place, once for
    // as long as it is the same: why it starts none, or that it is setting one up or starting it, which takes its
    // minutes on a new computer and is no failure, and does not read as one here)
    const line = waits ? waits.words ?? "not there yet: the door is setting it up or starting it" : String(why);
    if (line !== logged) console.error(`box: ${service}: ${inline(line.slice(0, 2000))}`);
    logged = waits ? line : undefined;
    if (stopped) continue;
    // (the door answered: it starts one, or says why not. Nothing fails to be reached meanwhile)
    if (waits) failing = undefined;
    if (waits?.words) {
      if (waits.kind !== "locked" && ++waited >= 2 && said !== waits.words) (said = waits.words, back = waits.kind === "trial" || waits.kind === "silent" || waits.kind === "failed", server.notice(waits.words));
      continue;
    }
    waited = 0;
    // (no address yet, and the door says it starts one: it is being set up, which is no failure, however long it takes;
    // the door ends one that does not come up, and says so)
    if (waits) continue;
    // (it runs, by the door's word, and cannot be reached; or the door cannot be asked. Said once that has held for a
    // minute, as the door's reasons are: a harness that has just said where it listens may not answer at once. What
    // waited for the person's own agent is let go then, and what is said until one is attached is told the same)
    failing ??= Date.now();
    if (Date.now() - failing >= 60_000 && !told) (told = true, visits ? server.notice(`${who} cannot be reached; Io keeps trying.`) : server.unreached(`${who} cannot be reached; Io keeps trying.`));
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

async function relay() {
  survive("io-relay");
  hardenProcess();
  // --names <folder>: also the names service, one file per name. --package <folder>: also Io's installer and package
  // (install.sh and io.tgz, as deploy/relay-cf/build-package.sh makes them), for setting a computer up from this relay:
  // the latest, and each by its SHA-256 as well (SPEC §8).
  const host = args.host ?? "127.0.0.1", names = args.names, pkg = args.package, proxy = args["trust-proxy"];
  const here = ["127.0.0.1", "localhost", "::1"].includes(host);
  // --name host[,host]: the relay's own name, as it stands in the address boxes and devices use (relay.example.org,
  // or relay.example.org:8443). A box signs the name of the relay it is at, and a request for any other name is
  // refused: a relay that can be reached from elsewhere must know what it is called.
  const hosts = args.name?.toLowerCase().split(",").map((h) => h.trim());
  if (hosts?.some((h) => !/^([a-z0-9.-]+|\[[0-9a-f:.]+\])(:\d{1,5})?$/.test(h))) throw new Error("--name host[,host]: the relay's own name, as it stands in its address");
  if (!hosts && (!here || proxy)) throw new Error("a relay that is reached from elsewhere needs its own name: --name host[,host]");
  // --trust-proxy cf|xff: behind a proxy, the one header that says who is calling (Cloudflare's, or the last address
  // of x-forwarded-for). The proxy must pass the Host header on as it came.
  if (proxy !== undefined && proxy !== "cf" && proxy !== "xff") throw new Error("--trust-proxy cf (Cloudflare's header) or xff (the last address of x-forwarded-for)");
  // --sockets N: how many sockets the relay holds at once, in all
  const sockets = args.sockets === undefined ? undefined : +args.sockets;
  if (sockets !== undefined && !(Number.isSafeInteger(sockets) && sockets > 0)) throw new Error("--sockets takes a number");
  // --reserved name[,name]: names the names service keeps for whoever runs it (its own, which a stranger could pass
  // for it under), beside those nobody claims at any service
  const reserved = args.reserved === undefined ? undefined : reservedList(args.reserved);
  // --trial <file>: the model its deployment lends (SPEC §18), the block of the deployment's file alone; it needs the
  // names service, whose names it lends to. Read whole, or the relay does not start.
  if (args.trial !== undefined && !names) throw new Error("--trial lends a model to the names a names service keeps: give --names too");
  const block = args.trial === undefined ? undefined : trialSettings(JSON.parse(Deno.readTextFileSync(args.trial)));
  // (a block that lists no origin lends nothing: nobody could answer what it lent)
  const trial = block?.origins.length ? block : undefined;
  // --releases <folder>: every installer and package this relay has served stays addressable there by its SHA-256
  // (install/<sha256>.sh, io/<sha256>.tgz): its own, from --package, are added when it starts, and nothing is taken
  // away. --retired <file>: the hashes its deployment retired (the list alone, as `deploy/deployment.ts retired`
  // prints it), said to be retired and given to nobody; read whole, or the relay does not start.
  if (args.releases !== undefined && !pkg) throw new Error("--releases keeps the installers and packages this relay serves: give --package too");
  const retired = args.retired === undefined ? [] : retiredList(JSON.parse(Deno.readTextFileSync(args.retired)));
  const install = pkg ? Deno.readTextFileSync(`${pkg}/install.sh`) : undefined, bytes = pkg ? Deno.readFileSync(`${pkg}/io.tgz`) : undefined;
  const folder = args.releases && install !== undefined && bytes ? await releaseFolder(args.releases, { install, pkg: bytes }) : undefined;
  for (const line of folder?.said ?? []) console.error(`relay: ${args.releases}/${line}`);
  // (and never a relay whose own installer or package is retired: every new setup would stop at its first step)
  if (install !== undefined && bytes) {
    for (const [what, sha] of [["installer", await sha256(install)], ["package", await sha256(bytes)]]) {
      if (retired.some((r) => r.sha256 === sha)) throw new Error(`the ${what} in ${pkg} is retired in ${args.retired} (${sha}): every new setup would stop there. Serve a release that is not retired`);
    }
  }
  // (records are kept under the name of the rules they follow: ones kept under earlier rules are not read as these)
  if (names) Deno.mkdirSync(`${names}/${RECORDS}`, { recursive: true, mode: 0o700 });
  const r = new Relay({
    hosts,
    trustProxy: proxy,
    sockets,
    reserved,
    trial: trial ? { settings: trial } : undefined,
    local: here && !proxy,
    names: names
      ? (name) => ({
        get: async () => {
          try {
            return JSON.parse(await Deno.readTextFile(`${names}/${RECORDS}/${name}.json`));
          } catch (e) {
            if (e instanceof Deno.errors.NotFound) return undefined;
            throw e;
          }
        },
        put: (rec) => replaceFile(`${names}/${RECORDS}/${name}.json`, rec),
      })
      : undefined,
    install,
    pkg: bytes,
    releases: folder?.kept,
    retired,
  });
  Deno.serve({ hostname: host, port: +(args.port ?? 7780) }, (req, info) => r.handle(req, info));
}

const print = (text: string) => console.log(visible(text));

/**
 * What a terminal device keeps (`device.json`, written whole): its key, its relay and box, its slot and its pairing's
 * key, the enrollment note while it is joining (§10), its door and vault keys, and the last entries it saw.
 */
interface SavedDevice {
  key: Secret;
  relay: string;
  box: BoxPublic;
  slot: string;
  channel: string; // the pairing's key as it stands: it moves on at every connection (SPEC §3)
  chain?: ChainMark;
  door: string;
  vault: string;
  pending?: string;
  seen?: Heads;
}

/** Of two records of what a device saw, for each log the later entry: what is kept only ever moves forwards. */
function later(a: Heads, b: Heads): Heads {
  const out = { ...a };
  for (const log of ["box", "chat"] as const) if ((b[log]?.seq ?? -1) > (out[log]?.seq ?? -1)) out[log] = b[log];
  return out;
}

async function connectDevice(saved: SavedDevice) {
  return socketPipe(await openSocket(`${wsUrl(saved.relay)}/c/${await idOf(saved.box.root)}`), { keepalive: true });
}

/** One device of a list, named by the first characters of its id: the name must fit exactly one. */
function oneOf<T extends { id: string }>(all: T[], prefix: string | undefined): T {
  const found = all.filter((d) => prefix && prefix.length >= 4 && d.id.startsWith(prefix));
  if (found.length !== 1) throw new Error(`"${inline(prefix ?? "")}" does not name one device: give the first characters of its id`);
  return found[0];
}

/**
 * The computer's own key at its console: it reaches the daemon through the computer's own socket (a file only the
 * person's account can open), reads the device list from the box running here, and changes it. It keeps the last
 * entry of the list it saw, like any device: a daemon that shows an older list, or another one, is refused.
 */
async function atConsole(events: ClientEvents = {}): Promise<{ c: Client; cfg: BoxConfig; me: Identity }> {
  const me = await importSecret(await readJson<Secret>(`${dir()}/root.key`));
  const pub = await readJson<BoxPublic>(`${dir()}/box.pub`);
  const cfg = await readJson<BoxConfig>(`${dir()}/box/config.json`);
  if (!cfg.consoleKey || cfg.box !== me.id || !sameKey(cfg.pub.key, pub.key) || !sameKey(pub.root, me.pub) || !await checkBox(pub)) {
    throw new Error("the console credential does not match this computer");
  }
  const context = consoleContext(cfg.consoleKey, me.party.fp, cfg.box);
  const sock = `${dir()}/box/console.sock`, seenFile = `${dir()}/console.seen`;
  // what the console saw last. Only a file that is not there is a first use: one that is there and cannot be read
  // is not taken for one (a list older than what was seen would then pass)
  const readSeen = () =>
    readJson<Heads>(seenFile).catch((e) => {
      if (e instanceof Deno.errors.NotFound) return undefined;
      throw new Error(`${seenFile}, which holds what the console last saw of the device list, cannot be read (${e.message}). If you are sure of this box, move that file away and run this again`);
    });
  const seen = await readSeen();
  let c: Client | undefined, lastError: unknown, kept: Heads = seen ?? {}, writing: Promise<unknown> = Promise.resolve();
  // kept one write at a time, and only ever forwards (also against what another console running now has kept)
  const remember = () => {
    if (!c) return;
    kept = later(kept, { box: c.heads().box });
    return writing = writing.then(async () => {
      kept = later(kept, await readSeen() ?? {});
      await replaceFile(seenFile, { box: kept.box });
    }).catch((e) => console.error(`io: could not keep what the console saw: ${e.message}`));
  };
  for (let i = 0; i < 40 && !c; i++) { // a box that was only just started needs a moment before it listens
    try {
      c = await Client.open(await consoleDial(sock), { me, box: { id: cfg.box, key: pub.key }, name: "this computer", own: true, seen, deadline: 20_000, ...context }, {
        ...events,
        entry: (log, e) => (events.entry?.(log, e), void remember()),
      });
    } catch (e) {
      lastError = e;
      if (!(e instanceof Deno.errors.NotFound || e instanceof Deno.errors.ConnectionRefused)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!c) throw new Error(`Io on this computer did not answer (is it running? ${io()} status): ${(lastError as Error).message}`, { cause: lastError });
  await remember();
  return { c, cfg, me };
}

async function connectFromChat(
  me: Identity,
  roster: Roster,
  wantCode?: string,
): Promise<Awaited<ReturnType<typeof openBrowserRequest>>> {
  const path = `${dir()}/box/chat.log`;
  const userTexts: string[] = [];
  if (await exists(path)) {
    const chat = await Chat.create(me.id);
    let rows: string[] | undefined;
    try {
      rows = await new Follower(path).more();
    } catch (e) {
      if (!(e instanceof JournalLocked)) throw e;
    }
    if (rows) {
      for (const raw of rows) {
        const e = await parseEntry(raw);
        await chat.apply(e, roster);
        if (e.by.kind === "you" && roster.devices.has(e.by.device) && e.body.type === "say" && e.body.text.includes("io-connect1.")) {
          userTexts.push(e.body.text);
        }
      }
    } else {
      // Encrypted chat.log on disk: ask Door over door.sock using a root.key-signed request for
      // sealed `io-connect1.` tokens from verified live member chat messages (never returns other prose).
      const nonce = b64(random(SIZE.id));
      const sig = await sign(me, "connect tokens", connectTokensText(me.id, nonce));
      const tokens = await doorClient(`${dir()}/run/door.sock`).connectTokens!(nonce, sig).catch(() => undefined);
      if (tokens && tokens.length) {
        userTexts.push(...tokens);
      } else {
        throw new Error("This workspace's conversation log is encrypted on disk. Unlock it from a paired device or paste the browser command directly to io connect.");
      }
    }
  } else {
    throw new Error("Copy the command from the new browser and run it here.");
  }
  const seen = new Set<string>();
  const matches: Awaited<ReturnType<typeof openBrowserRequest>>[] = [];
  for (let i = userTexts.length - 1; i >= 0; i--) {
    const found = extractBrowserRequests(userTexts[i]);
    for (let j = found.length - 1; j >= 0; j--) {
      const candidate = found[j];
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      let opened: Awaited<ReturnType<typeof openBrowserRequest>>;
      try {
        opened = await openBrowserRequest(me, candidate);
      } catch {
        continue;
      }
      const note = decodeLetNote(opened.text);
      note.token.fill(0);
      const id = await idOf({ sign: b64(note.public.sign), agree: b64(note.public.agree) });
      if (roster.known.has(id)) continue;
      if (wantCode !== undefined) {
        if (opened.code === wantCode) matches.push(opened);
      } else {
        return opened;
      }
    }
  }
  if (wantCode !== undefined) {
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new Error("More than one pending browser request matches that check code. Start again in Io.");
    throw new Error("No recent browser request in this workspace's chat matches that check code. Copy the command from the new browser and run it here.");
  }
  throw new Error("Copy the command from the new browser and run it here.");
}

async function connect() {
  if (
    rest.length || split >= 0 ||
    Object.keys(args).some((k) => !["_", "dir", "approve", "inspect"].includes(k)) ||
    (args.inspect !== undefined && args.approve !== undefined)
  ) {
    throw new Error("Run the command copied from the new browser without extra options.");
  }
  const wantCode = args.approve === undefined ? undefined : normalizeCheckCode(args.approve);
  if (args.approve !== undefined && !wantCode) {
    throw new Error("Use the whole check code shown in the new browser (--approve XXXXX-XXXXX-XXXXX-XXXXX).");
  }
  const pasted = browserInputOptional();
  if (pasted === undefined && isInteractiveTty() && args.inspect === undefined && wantCode === undefined) {
    throw new Error("Copy the command from the new browser and run it here.");
  }
  const { c, me } = await atConsole();
  try {
    if (!c.roster.devices.size) throw new Error(`Use ${io()} pair to connect the first browser.`);
    const { name, relay, text, code } = pasted !== undefined
      ? await openBrowserRequest(me, pasted)
      : await connectFromChat(me, c.roster, wantCode);
    const checkWorkspace = async () => {
      const pin = await readJson<Pin>(`${dir()}/door/pin.json`).catch(() => undefined);
      const setup = await readJson<SetupNote>(`${dir()}/setup.json`).catch(() => undefined);
      if (
        pin?.box !== me.id || !sameKey(pin.root, me.pub) || typeof pin.relay !== "string" || !relayOk(pin.relay) ||
        !sameService(pin.relay, relay) || setup?.name !== name || typeof setup.names !== "string" ||
        !sameService(setup.names, relay)
      ) throw new Error("This request doesn’t match the workspace on this computer. Check the address in Io.");
    };
    await checkWorkspace();
    const note = decodeLetNote(text);
    note.token.fill(0);
    const id = await idOf({ sign: b64(note.public.sign), agree: b64(note.public.agree) });
    if (c.roster.known.has(id)) throw new Error("That browser key was already used. Check Devices in Io.");
    const at = new URL(relay);
    const workspace = at.pathname.replace(/\/$/, "") === "/relay" && at.protocol === "https:"
      ? `${name}.${at.host}`
      : `${name} (${relay})`;
    const label = enrollmentLabel(c.roster, note.label);
    const after = c.roster.after;
    if (args.inspect !== undefined) {
      print(formatInspect(workspace, label, code));
      return;
    }
    if (isInteractiveTty()) {
      if (wantCode && wantCode !== code) {
        throw new Error("Check code does not match this browser request. No access granted.");
      }
      if (!await confirmBrowser(workspace, label, code)) {
        throw new Error("Request declined. No access granted.");
      }
    } else {
      // Non-interactive callers (such as host agents or explicit one-time host escalations)
      // default to read-only inspection and must supply the verified check code to enroll.
      if (!wantCode) {
        print(formatInspect(workspace, label, code));
        return;
      }
      if (wantCode !== code) {
        throw new Error("Check code does not match this browser request. No access granted.");
      }
    }
    await checkWorkspace();
    if (note.expires <= Date.now()) throw new Error("This browser request expired. Start again in Io.");
    await c.enrollBrowser(text, after, doorClient(`${dir()}/run/door.sock`));
    print("Access granted. Io will connect automatically in the new browser.");
  } finally {
    c.close();
  }
}

async function pair() {
  const { c, me } = await atConsole();
  try {
    if (c.roster.devices.size) throw new Error(`Use ${io()} connect from the new browser to add another browser.`);
    const given = Deno.env.get("IO_LET_NOTE");
    Deno.env.delete("IO_LET_NOTE");
    // This address lets the first browser make a note. Only the note brought back here admits it. Never take
    // the relay from the daemon's config, and keep both the address and the note out of redirected output.
    if (given === undefined && Deno.stdin.isTerminal() && Deno.stdout.isTerminal()) {
      const pin = await readJson<Pin>(`${dir()}/door/pin.json`);
      if (pin.box !== me.id || !sameKey(pin.root, me.pub)) throw new Error("root.key does not match the Door pin");
      if (pin.relay) {
        if (typeof pin.relay !== "string" || !relayOk(pin.relay)) throw new Error("The Door pin has an invalid relay address.");
        const link = pairLink({ relay: pin.relay, box: me.id, code: b64(random(SIZE.id)) });
        console.log("Paste this link into the Io extension on your new device.");
        Deno.stdout.writeSync(new TextEncoder().encode(`\n${link}\n\n`));
      }
    }
    const text = given ?? await lineFrom("Paste the new device's enrollment note here and press Enter:", true, 16_384);
    await bootstrapEnrollment(c, me, text);
  } finally {
    c.close();
  }
}

async function bootstrapEnrollment(c: Client, root: Identity, text: string, expected?: Public): Promise<void> {
  const note = decodeLetNote(text, Date.now());
  note.token.fill(0);
  const key = { sign: b64(note.public.sign), agree: b64(note.public.agree) };
  if (expected && !sameKey(expected, key)) throw new Error("the enrollment note names another device");
  if (sameKey(c.roster.devices.get(await idOf(key))?.key, key)) return;
  await doorClient(`${dir()}/run/door.sock`).bootstrap(text, await sign(root, "bootstrap let", new TextEncoder().encode(text)));
  await c.addDevice(key, note.label);
  print(`Added ${inline(note.label)}.`);
}

const nameEvent = (at: string) => async (digest: string): Promise<NameEvent | undefined> =>
  HASH.test(digest) ? (await ask<NameEvent>(`${at}/event/${digest}`)).json ?? undefined : undefined;

function boundHead(record: NameHead | null | undefined): BoundHead | undefined {
  if (record?.v !== 5) return;
  if (record.state === "bound") return record;
  if (record.state === "released" && record.until > Date.now()) return record.kept;
}

async function namePost(at: string, event: NameEvent): Promise<void> {
  const r = await ask<{ error?: string }>(`${at}/${event.kind}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(event),
  });
  if (!r.ok) throw new Error(`the names service refused the change (${inline(String(r.json?.error ?? r.status))})`);
}

async function recoverySecretKey(origin: string, name: string, holds: string): Promise<Uint8Array> {
  const text = await lineFrom(`The recovery code of ${name}:`, true);
  const key = await recoveryKeypair5(text, origin, name);
  if (key.pub === holds) return key.secretKey;
  key.secretKey.fill(0);
  throw new Error("that recovery code does not match the verified name record");
}

async function recoverName(at: string, record: NameHead, head: BoundHead, note: SetupNote | undefined, origin: string, name: string, box: BoxPublic, relay: string): Promise<void> {
  if (record.state === "bound" && recoveredHere(note, name, origin, head, await fpOf(box.root))) return;
  const secret = await recoverySecretKey(origin, name, head.holds);
  try {
    const event = await signRecover(secret, { origin, name, n: (record.state === "released" ? record.was : head.n) + 1, after: head.tipDigest, box, relay });
    if (!note || (note.name === name && sameService(note.names, origin))) {
      await replaceFile(`${dir()}/setup.json`, { ...(note ?? { name, names: origin }), recovered: { n: event.n, digest: await eventDigest(event) } } satisfies SetupNote);
    }
    await namePost(at, event);
  } finally {
    secret.fill(0);
  }
}

async function name() {
  const [op, given] = rest;
  const note = await readJson<SetupNote>(`${dir()}/setup.json`).catch(() => undefined);
  const which = given ?? note?.name;
  if (!which || !NAME.test(which) || !["rebind", "release", "recovery", "recover", "package"].includes(op) ||
    (args.by !== undefined && args.by !== "code")) {
    throw new Error("io name rebind | release | recovery | recover | package NAME");
  }
  const pin = await readJson<Pin>(`${dir()}/door/pin.json`), pub = await readJson<BoxPublic>(`${dir()}/box.pub`);
  const root = await importSecret(await readJson<Secret>(`${dir()}/root.key`));
  const origin = (args.names ?? note?.names ?? pin.relay ?? "").replace(/\/$/, "");
  if (!relayOk(origin)) throw new Error("give the names service with --names URL");
  if (op === "package") {
    const at = Date.now();
    const sig = await sign(root, "package", new TextEncoder().encode(`${which}\n${at}`));
    return console.log(`${origin}\n${which}\nname=${which}&at=${at}&sig=${sig}`);
  }
  const at = `${origin}/names/${which}`, load = nameEvent(at);
  const record = (await ask<NameHead>(at)).json, head = boundHead(record);
  if (!record || !head) throw new Error("there is no bound name record");
  const checked = await verifyNameHistory(origin, which, head, load);
  if (!checked) throw new Error("the name event chain did not verify");
  const byCode = args.by === "code";
  if (op !== "recover" && !byCode && (record.state !== "bound" || !sameKey(checked.box.root, root.pub))) {
    throw new Error("this computer does not hold that name");
  }
  const relay = args.relay ?? pin.relay;
  if ((op === "rebind" || op === "recover") && (!relay || !relayOk(relay))) throw new Error("give the relay with --relay URL");
  const fields = { origin, name: which, n: head.n + 1, after: head.tipDigest };
  if (op === "recover") {
    if (relay !== pin.relay) throw new Error("recovery must use the relay in this computer's Door pin");
    await recoverName(at, record, head, note, origin, which, pub, relay!);
    return console.log(`${which} points at this computer.`);
  }
  if (op === "rebind") {
    await namePost(at, await signRebind(root.party, { ...fields, after: head.sinceDigest, box: pub, relay: relay! }));
    return console.log(`${which} points at this computer.`);
  }
  const file = args["code-file"];
  if (op === "recovery" && !file && !Deno.stdout.isTerminal()) throw new Error("use a terminal or give --code-file PATH for the new code");
  const fresh = op === "recovery" ? await newRecovery5(origin, which) : undefined;
  const secret = byCode ? await recoverySecretKey(origin, which, head.holds) : undefined;
  try {
    if (fresh) {
      const rotation = { ...fields, key: fresh.pub };
      const event = secret ? await signRecoveryRotateByCode(secret, rotation) : await signRecoveryRotateByComputer(root.party, rotation);
      if (file) await Deno.writeTextFile(file, fresh.code + "\n", { mode: 0o600, createNew: true });
      else console.log(fresh.code);
      await namePost(at, event);
      return console.log(secret ? "The new code holds now." : `The new code holds in ${RECOVERY_DAYS} days if the name does not change first.`);
    }
    await namePost(at, secret ? await signReleaseByCode(secret, fields) : await signReleaseByComputer(root.party, fields));
    console.log(`${which} was released.`);
  } finally {
    secret?.fill(0);
  }
}

/**
 * At the computer: the box's model (SPEC §18), said as the door's own list says it, asked at the computer's own socket
 * (whose key reads the model there, and sets none); or set, or taken back to the trial, by the device this account let
 * in (`io join`, its `device.json`), which signs the statement a device's press signs, over its own connection. It
 * types no key: a model that takes one is given a kept secret's (--secret NAME), or keeps the one it has at that
 * address (--kept).
 */
async function model() {
  const saved = rest[0] ? await readJson<SavedDevice>(`${home()}/device.json`) : undefined;
  const c = saved ? await asDevice(`${home()}/device.json`, (o) => Client.dial(() => connectDevice(saved), o)) : (await atConsole()).c;
  try {
    const [to, name] = rest;
    if (!to) {
      const m = (await c.secrets()).model, who = (by: string) => by === c.boxId ? "at this computer" : `on ${inline(c.roster.devices.get(by)?.name ?? "a device that has left since")}`;
      const set = m?.set ? ` Choice ${m.set.n}, set ${who(m.set.by)} on ${new Date(m.set.at).toISOString().slice(0, 10)}.` : "";
      if (!m || !("own" in m || "trial" in m)) return print(`No model is set on this computer.${set} Set one: ${io()} model ADDRESS [NAME]`);
      if ("trial" in m) return print(`The trial model that ${inline(m.trial.by)} lends (${m.trial.tokens} tokens a day).${set}`);
      const key = m.key === "missing" ? "; its key is no longer kept: give it again in the app's settings" : m.key ? `; with ${m.secret ? `the key from the secret ${m.secret}` : m.key === "given" ? "the key given at the computer" : "its key"}` : "; without a key";
      const place = modelPlace(m.as);
      return print(`${inline(m.name ?? "The model")} at ${inline(m.own)}${place ? ` (${place})` : ""}${key}.${set}${m.lends ? ` The trial ${inline(m.lends)} lends can be taken back: ${io()} model trial` : ""}`);
    }
    let r: ModelAnswer;
    if (to === "trial") r = await c.model({ trial: true });
    else {
      // what the address lists, asked by the door without a key: a look the device in device.json signs
      const looked = await c.lookModel({ url: to, ...(name ? { name } : {}) });
      if (looked.refused !== undefined || looked.as === undefined) throw new Error(looked.refused ?? "the door answered something else");
      const listed = looked.models ?? [], count = looked.count ?? listed.length;
      if (!looked.wants && !name && count > 1) throw new Error(`That address serves ${count} models: name the one to use (${listed.slice(0, 20).map((m) => m.id).join(", ")}): ${io()} model ${to} NAME`);
      if (looked.wants && args.secret === undefined && args.kept === undefined) {
        throw new Error(`That address wants a key: --secret NAME (a secret this computer keeps, not bound to a host), or --kept where it is the address in effect. A key is typed only on one of your devices.`);
      }
      const one = name ?? (looked.wants ? undefined : listed[0]?.id);
      r = await c.model({ url: to, ...(one ? { name: one } : {}), as: looked.as, ...(args.secret !== undefined ? { secret: args.secret } : args.kept !== undefined ? { kept: true } : {}) });
    }
    if (r.refused !== undefined || !r.ok) throw new Error(r.refused ?? "the door answered something else");
    print(`Set: ${inline(modelWords(r.ok.to, r.ok.name, r.ok.as))} (choice ${r.ok.n}). The agent starts again on it once it has finished what it is doing.`);
  } finally {
    c.close();
  }
}

/**
 * What this box's records need of an Io, and what the Io in another folder reads (SPEC §10): asked by the installer,
 * of the Io it takes away, before it puts an earlier one back. The box's side: the version of its vault's file, and
 * the rules its log follows (read with this Io's own reader, from the daemon's files, which nothing writes while the
 * box is stopped). The other Io's side: the numbers its own source says (`VAULT` in src/exec/vault.ts and `RULES` in
 * src/core/log.ts; an Io that says no `VAULT`, as the first release, reads version 1). Prints one sentence where the
 * other Io does not read what the box holds; nothing where it does, or where the box holds nothing yet.
 */
async function needs() {
  const other = args["app-dir"];
  if (!other) throw new Error("io needs --dir BOX --app-dir IO: the folder of the Io that is to run this box");
  const vault = await readJson<{ v?: unknown }>(`${dir()}/door/vault.json`).then((v) => typeof v.v === "number" ? v.v : 1, () => 1);
  let rules = FIRST_RULES;
  try {
    const pub = await readJson<BoxPublic>(`${dir()}/box.pub`), roster = await Roster.create(await idOf(pub.root)), log = new Follower(`${dir()}/box/box.log`);
    for (const row of await log.more()) await roster.apply(await parseEntry(row));
    rules = roster.rules;
  } catch (e) {
    // (records under rules later than this Io's own are later than any earlier Io's as well; a log that cannot be
    // read here says nothing of what another Io reads)
    if (e instanceof RulesError && typeof e.rules === "number") rules = e.rules;
  }
  const said = async (file: string, name: string, none: number) => {
    const text = await Deno.readTextFile(`${other}/${file}`).catch(() => "");
    const m = new RegExp(`^export const ${name} = ([0-9]{1,6});$`, "m").exec(text);
    return m ? +m[1] : none;
  };
  const reads = { vault: await said("src/exec/vault.ts", "VAULT", 1), rules: await said("src/core/log.ts", "RULES", FIRST_RULES) };
  const what = [vault > reads.vault ? `vault is version ${vault}` : "", rules > reads.rules ? `records follow rules ${rules}` : ""].filter(Boolean);
  if (!what.length) return;
  console.log(
    `The Io that is put back reads version ${reads.vault} and rules ${reads.rules}, and this box's ${what.join(" and its ")}: it will not start on them. ` +
      "Run the installer again to bring the later Io back; nothing of the box was changed.",
  );
}

/** Who vouches for a device, in words. */
const vouchedBy = (roster: Roster, d: { by?: string }): string =>
  d.by === roster.root?.id ? "let in at this computer" : d.by ? `let in by ${inline(roster.devices.get(d.by)?.name ?? "a device")}` : "on its own (kept by a device that left)";

/** At the computer: the device list, and removing a device (with what it let in, but for those named to keep). */
async function devices() {
  const [cmd = "list", id] = rest;
  if (cmd === "guest-key" || cmd === "visit-key") return await visitCredential(cmd, id);
  const { c } = await atConsole();
  const all = [...c.roster.devices.values()];
  try {
    if (cmd === "list") {
      for (const d of all) print(`${d.id}  ${await fingerprint(d.key)}  ${inline(d.name)}  (${vouchedBy(c.roster, d)})`);
      if (!all.length) console.log(`no devices yet: ${io()} pair`);
    } else if (cmd === "remove") {
      const gone = oneOf(all, id), keep = (args.keep ?? "").split(",").filter(Boolean).map((k) => oneOf(all, k).id);
      const also = [...c.roster.under(gone.id, new Set(keep))].filter((g) => g !== gone.id);
      // (done when the door has read it: only then does that device's yes count for nothing)
      await c.removeDevice(gone.id, keep);
      print(`removed ${inline(gone.name)}` + (also.length ? `, and what it had let in: ${also.map((g) => inline(all.find((d) => d.id === g)?.name ?? g)).join(", ")}` : ""));
    } else throw new Error("io devices [list | remove ID [--keep ID,ID]]");
  } finally {
    c.close();
  }
}

/** A line the person types (or a program hands over), without it ever being on a command line. */
async function lineFrom(question: string, secret = false, cap = 200): Promise<string> {
  if (Deno.stdin.isTerminal()) console.log(question);
  if (secret && Deno.stdin.isTerminal()) return await unseen(cap);
  for await (const line of typed()) if (line) return line;
  return "";
}

async function visitCredential(command: "guest-key" | "visit-key", id: string | undefined): Promise<void> {
  if (!id || !ID.test(id)) throw new Error("give the other computer's whole box ID");
  const cfg = await readJson<BoxConfig>(`${dir()}/box/config.json`);
  if (command === "guest-key") {
    if (!Deno.stdout.isTerminal()) throw new Error("run guest-key at a terminal to display the private invitation credential");
    const path = `${dir()}/box/guests.json`;
    using lock = await Deno.open(path + ".lock", { create: true, read: true, write: true, mode: 0o600 });
    await lock.lock(true);
    const keys = await readState<Record<string, GuestKey>>(path) ?? {};
    const key = keys[id] ?? { slot: b64(crypto.getRandomValues(new Uint8Array(SIZE.id))), channel: b64(crypto.getRandomValues(new Uint8Array(SIZE.hash))) };
    await replaceFile(path, { ...keys, [id]: key });
    console.log(JSON.stringify({ ...key, rootFp: await fpOf(cfg.pub.root), guest: id }));
    return;
  }
  const value = JSON.parse(await lineFrom("Paste the host's private invitation credential:", true, 512));
  const { channel, slot, rootFp, guest } = value;
  if (!HASH.test(channel) || !ID.test(slot) || !HASH.test(rootFp) || guest !== cfg.box ||
    b64(idFromFingerprint(unb64(rootFp, SIZE.hash))) !== id) throw new Error("the invitation credential names another host or guest");
  const path = `${dir()}/box/visits`;
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  await replaceFile(`${path}/${id}.json`, { channel, slot, rootFp });
}

/** A line typed at a terminal that does not show it (a secret: nobody reads it off the screen or the scrollback). */
async function unseen(cap: number): Promise<string> {
  const bytes: number[] = [], one = new Uint8Array(1);
  Deno.stdin.setRaw(true);
  try {
    for (let n = await Deno.stdin.read(one); n; n = await Deno.stdin.read(one)) {
      const c = one[0];
      if (c === 13 || c === 10) break; // enter
      if (c === 3 || c === 4) throw new Error("given up"); // ctrl-c, ctrl-d
      if (c === 127 || c === 8) bytes.pop(); // backspace
      else if (c >= 32 && bytes.length < cap) bytes.push(c);
    }
  } finally {
    Deno.stdin.setRaw(false);
    console.log("");
  }
  return new TextDecoder().decode(new Uint8Array(bytes)).trim();
}

async function deviceOptions(saved: SavedDevice, identity?: Identity) {
  const me = identity ?? await importSecret(saved.key);
  return {
    me, box: { id: await idOf(saved.box.root), key: saved.box.key },
    rootFp: unb64(await fpOf(saved.box.root), SIZE.hash), role: "device" as const,
    slot: unb64(saved.slot, SIZE.id), channelKey: unb64(saved.channel, SIZE.hash),
    doorKeyD: unb64(saved.door, SIZE.hash), vaultSecretV: unb64(saved.vault, SIZE.secret),
    name: deviceLabel(args.name ?? Deno.hostname()), seen: saved.seen, deadline: 30_000,
  };
}

type DeviceOptions = Awaited<ReturnType<typeof deviceOptions>> & { chain: Chain };

/** A call to the box as this terminal device: under its pairing's key as kept now, which the call moves on (SPEC §3). */
function asDevice<T>(path: string, open: (o: DeviceOptions, saved: SavedDevice) => Promise<T>, identity?: Identity): Promise<T> {
  return asKept<SavedDevice, T>(path, async (saved, pairing) => {
    const o = await deviceOptions(saved, identity);
    o.channelKey.fill(0);
    return open({ ...o, ...pairing }, saved);
  }, (was, now) => JSON.stringify(was.key) === JSON.stringify(now.key));
}

async function join() {
  const file = `${home()}/device.json`, relay = (args.relay ?? "").replace(/\/$/, ""), boxId = args.box ?? "";
  if (await exists(file) && args.move !== "yes") throw new Error("this device already belongs to a box. Use --move yes to join another.");
  if (rest.length || !relayOk(relay) || !ID.test(boxId)) throw new Error("io join --relay URL --box ID [--name NAME]");
  await Deno.mkdir(home(), { recursive: true, mode: 0o700 });
  const box = (await ask<BoxPublic>(`${relay}/key/${boxId}`)).json;
  if (!isBoxPublic(box) || !await checkBox(box) || await idOf(box.root) !== boxId) throw new Error("the relay gave keys that do not belong to the box");
  const joining = `${file}.joining.${boxId}`;
  let saved = await readJson<SavedDevice>(joining).catch((e) => {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  });
  if (!saved) {
    const me = await generate({ extractable: true });
    const token = crypto.getRandomValues(new Uint8Array(SIZE.secret)), requestId = crypto.getRandomValues(new Uint8Array(SIZE.id));
    try {
      const keys = await derivePairKeys(token, unb64(await fpOf(box.root), SIZE.hash), me.party.fp, requestId);
      saved = {
        key: exportSecret(me), box, relay, slot: me.id, channel: b64(keys.channel),
        door: b64(keys.door), vault: b64(crypto.getRandomValues(new Uint8Array(SIZE.secret))),
        pending: encodeLetNote({ target: hex(unb64(boxId, SIZE.id)), requestId, expires: Date.now() + 15 * 60_000,
          label: deviceLabel(args.name ?? Deno.hostname()), public: publicBytes(me.pub), token }),
      };
      keys.channel.fill(0);
      keys.door.fill(0);
      await replaceFile(joining, saved);
    } finally {
      token.fill(0);
    }
  }
  const pending = saved.pending;
  if (pending) {
    print(pending);
    if (Deno.stdin.isTerminal()) {
      console.log("Approve this enrollment note and add this key, then press Enter.");
      for await (const _ of typed()) break;
    }
  }
  // (this connection is given no vault secret: the device gives it to the door when it connects to talk, io chat or io
  // model, whose client answers the door's offer once it is level with the door and by the door's time, SPEC §6.9)
  const c = await asDevice(joining, ({ vaultSecretV, ...o }, saved) => {
    vaultSecretV.fill(0);
    return Client.dial(() => connectDevice(saved), o);
  }).catch(async (e) => {
    if (e instanceof RemovedError) await Deno.remove(joining).catch(() => {});
    throw e;
  });
  try {
    // (as it is kept now: the connection that joined has moved the pairing's key on already)
    const { pending: _pending, ...joined } = await readJson<SavedDevice>(joining);
    const release = await turn(file);
    try {
      await replaceFile(file, { ...joined, seen: c.heads() });
    } finally {
      release();
    }
    await Deno.remove(joining);
    await Deno.remove(`${joining}.lock`).catch(() => {});
    print(`Joined box ${boxId}. Run io chat to connect.`);
  } finally {
    c.close();
  }
}

async function chat() {
  const file = `${home()}/device.json`;
  const saved = await readJson<SavedDevice>(file);
  const me = await importSecret(saved.key);
  const streaming = new Map<string, string>();
  const view: { live?: Client; agents?: string } = {}; // history is printed once connected, then entries as they come
  // What this device has seen, so the next connection can tell if history was rolled back: kept soon after it changes
  // (at once for the device list), whole, never moved backwards, and before this program ends.
  // The file is read again before every write: another chat of this device may have kept more (nothing goes
  // backwards), and if it holds another identity by now (this profile was moved to another box meanwhile), it is no
  // longer this program's to write: that device's key must not be written over. What cannot be kept ends the chat:
  // nothing is shown here that would not be remembered.
  let saving: ReturnType<typeof setTimeout> | undefined, kept = saved.seen ?? {}, writing: Promise<unknown> = Promise.resolve();
  const save = () => {
    clearTimeout(saving);
    saving = undefined;
    kept = later(kept, c.heads());
    return writing = writing.then(async () => {
      const release = await turn(file); // (a connection of this device, here or in another program, may be keeping its pairing's next key)
      try {
        const now = await readJson<SavedDevice>(file).catch(() => undefined);
        if (!now || JSON.stringify(now.key) !== JSON.stringify(saved.key)) {
          console.log("  (this device's place on this computer was given to another box: this chat ends here)");
          Deno.exit(0);
        }
        kept = later(kept, now.seen ?? {});
        await replaceFile(file, { ...now, seen: kept });
      } finally {
        release();
      }
    }).catch((e) => {
      console.error(`  ! what this device saw could not be kept (${e.message}): stopping`);
      Deno.exit(1);
    });
  };
  const remember = (now: boolean) => now ? void save() : void (saving ??= setTimeout(save, 500));
  const leave = async (why?: string) => {
    await save();
    console.log(why ? `  (${inline(why)})` : "  (disconnected)");
    Deno.exit(0);
  };
  const write = (text: string) => Deno.stdout.writeSync(new TextEncoder().encode(visible(text)));
  const c: Client = await asDevice(file, (o) => Client.dial(() => connectDevice(saved), o, {
    entry: (log, e) => {
      const live = view.live;
      if (!live) return;
      remember(log === "box");
      const mid = streaming.size > 0;
      if (e.by.kind === "agent" && streaming.get(e.by.name)?.trim() === (e.body.type === "say" && e.body.text.trim())) {
        streaming.delete(e.by.name);
        return void console.log(); // the streamed text was the message
      }
      if (mid) console.log(); // finish the streaming line before printing something else
      streaming.clear();
      const line = show(e, live);
      if (line) print(line);
    },
    delta: (agent, text) => {
      if (!streaming.has(agent) && !text.trim()) return; // wait for the first visible character
      const who = `agent ${agent}: `;
      if (!streaming.has(agent)) write(who);
      // (kept only to tell that the finished message is what was streamed: no more than a message holds, for a few
      // speakers; beyond that the stream is still shown, and the message is printed once more when it comes)
      if (streaming.size <= 16 || streaming.has(agent)) streaming.set(agent, ((streaming.get(agent) ?? "") + text).slice(0, 70_000));
      write(text.replaceAll("\n", `\n${who}`)); // streamed lines carry their speaker too
    },
    agents: (list) => {
      // (who is here, and who of them went away: an agent whose software went away is listed as gone)
      const here = list.filter((a) => a.state !== "gone").map((a) => a.name).join(", "), gone = list.filter((a) => a.state === "gone").map((a) => a.name);
      const said = `${here}${gone.length ? ` · gone: ${gone.join(", ")}` : ""}`;
      if (said !== view.agents) print(`  (here: ${view.agents = said})`);
    },
    standing: (s) => s !== "level" && print(s === "behind" ? "  (your computer's door has read more than this device was shown)" : "  (your computer's door has not answered: nothing can be approved until it does)"),
    error: (m) => print(`  ! ${inline(m)}`),
    vault: (opened) => opened && print("  (your computer had started again: this device opened its secrets)"),
    closed: (why) => void leave(c?.failure?.message ?? (why && `the box closed the connection: ${why}`)),
  }), me);
  await save(); // (kept before any of it is shown)
  for (const e of c.entries.chat.slice(-30)) {
    const line = show(e, c);
    if (line) print(line);
  }
  view.live = c;
  console.log(
    "  /to <agent> <text>  /stop [agent|request]  /run N [minutes without asking]  /refuse N  /end N  /ask <command>\n" +
      "  /devices  /pair <enrollment note>  /remove <id> [keep <id>...]  /invite <relay> <box> <agent>  /visit <relay> <box> <agent>\n" +
      "  /guests  /uninvite <box> <agent>  /endvisit <box> <agent>  /ls [folder]  /cat <file>  /sh <command in the sandbox>  /quit",
  );
  // a request, by the number it is shown with
  const bySeq = (n: string | undefined) => {
    const e = /^\d+$/.test(n ?? "") ? c.entries.chat[+n!] : undefined;
    if (e?.body.type !== "request") throw new Error("which request? give its number, as in /run 12");
    return e.hash;
  };
  const boxOf = async (relay: string, id: string) => {
    if (typeof relay !== "string" || !relayOk(relay) || typeof id !== "string" || !ID.test(id)) {
      throw new Error("give a valid relay URL and box ID");
    }
    const b = (await ask<BoxPublic>(`${relay.replace(/\/$/, "")}/key/${id}`)).json;
    if (!isBoxPublic(b) || !await checkBox(b) || await idOf(b.root) !== id) throw new Error("the relay gave keys that are not that box's");
    return { id, key: b.key };
  };
  for await (const line of typed()) {
    {
      if (!line) continue;
      const [cmd, ...words] = line.split(" "), arg = words.join(" ");
      try {
        if (!cmd.startsWith("/")) await c.say(line);
        else if (cmd === "/to") await c.say(words.slice(1).join(" "), [words[0]]);
        else if (cmd === "/stop") await c.stop(arg || "lead");
        else if (cmd === "/run") await c.decide(bySeq(words[0]), true, words[1] ? +words[1] : undefined);
        else if (cmd === "/refuse") await c.decide(bySeq(words[0]), false);
        else if (cmd === "/end") (await c.revoke(bySeq(words[0])), print("  the window is ended (your computer's door has read it)"));
        else if (cmd === "/ask") await c.ask(arg);
        // (a note for this box, as the app takes one: sealed to the door, and the key added under its grant, SPEC §10)
        else if (cmd === "/pair") await c.submitLetNote(arg, hex(unb64(c.boxId, SIZE.id)));
        else if (cmd === "/invite" || cmd === "/visit") {
          // /invite <relay> <box id> <agent>: let that box's agent into this chat
          // /visit  <relay> <box id> <agent>: let our agent <agent> into that box's chat
          const [relay, id, agent] = words;
          const b = await boxOf(relay, id);
          if (cmd === "/invite") await c.invite(b, agent);
          else await c.visit(b, agent, relay);
        } else if (cmd === "/remove") {
          const all = [...c.roster.devices.values()], gone = oneOf(all, words[0]);
          // what it let in leaves with it, but for what is named to keep; this device stays if it can say so itself
          const keep = (words[1] === "keep" ? words.slice(2) : []).map((k) => oneOf(all, k).id);
          if (gone.id !== me.id && c.roster.under(gone.id).has(me.id) && !keep.includes(me.id)) {
            keep.push(me.id);
            print("  (this device was let in by that one: it keeps itself, and is then on its own, with nobody that is in vouching for it)");
          }
          const also = [...c.roster.under(gone.id, new Set(keep))].filter((g) => g !== gone.id).map((g) => c.roster.devices.get(g)?.name ?? g);
          if (also.length) print(`  this also removes what it let in: ${also.map(inline).join(", ")} (name them after "keep" to keep them)`);
          await c.removeDevice(gone.id, keep);
          print(`  removed ${inline(gone.name)} (your computer's door has read it)`);
        } else if (cmd === "/ls") {
          const list = await c.files("list", arg || "/work") as { name: string; dir: boolean; size: number }[];
          for (const f of list) print(`  ${f.dir ? "dir " : String(f.size).padStart(8)}  ${inline(String(f.name))}`);
        } else if (cmd === "/cat") {
          const f = await c.files("read", arg) as { text: string; rev: string };
          print(quoted(f.text));
        } else if (cmd === "/sh") {
          // one command in the sandbox (yours: no approval); the host is only ever reached through the door
          const r = await c.sandbox(arg);
          print(`${quoted(r.output)}\n  (${r.end})`);
        } else if (cmd === "/guests") {
          for (const g of c.roster.guests.values()) print(`  guest ${g.agent} of box ${g.box}`);
          for (const v of c.roster.visits.values()) print(`  our ${v.agent} visits box ${v.box}`);
        } else if (cmd === "/uninvite") await c.removeGuest(words[0], words[1]);
        else if (cmd === "/endvisit") await c.endVisit(words[0], words[1]);
        else if (cmd === "/devices") {
          for (const d of c.roster.devices.values()) print(`  ${d.id.slice(0, 8)}  ${inline(d.name)}${d.id === me.id ? " (this one)" : ""}, ${vouchedBy(c.roster, d)}`);
        } else if (cmd === "/quit") return void await leave("bye");
        else print("  ! no such command");
      } catch (e) {
        print(`  ! ${inline((e as Error).message)}`);
      }
    }
  }
}

/** A small file of the person's, read by root: their own plain file and nothing else (see openOwned). */
async function readOwned<T>(path: string, uid: number): Promise<T> {
  const f = await openOwned(path, uid);
  try {
    const size = (await f.stat()).size;
    if (size > 1 << 20) throw new Error(`${path}: not what Io wrote there`);
    const bytes = new Uint8Array(size);
    for (let n = 0; n < size;) {
      const got = await f.read(bytes.subarray(n));
      if (got === null) break;
      n += got;
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch (e) {
    // (never the file's own text in an error: root may have been pointed at something that is not Io's)
    throw e instanceof SyntaxError ? new Error(`${path}: not what Io wrote there`) : e;
  } finally {
    f.close();
  }
}

/**
 * Installs the sudo helper for this box, as root: a root-owned copy of the runtime and of the helper's few source
 * files, the computer's key pinned for it, its own record, and one sudo rule letting the person's user run it without
 * a password. Installing it allows nothing by itself: every script that needs root is still approved on its own, or
 * inside a sudo window you opened.
 *
 * Whose yes counts for root is said here, by whoever holds the password, device by device. What was confirmed at an
 * earlier install stays (while it is a device); a device that those let in counts with them; every other device is
 * asked about on its own, by its fingerprint. The computer's own key is a file any program running as the person can
 * read: that a device is on the list is not enough for root. `--list` shows who counts now, and changes nothing.
 */
async function sudoInstall() {
  const list = !!args.list;
  if (!list && Deno.uid() !== 0) throw new Error("run it as root, once: sudo io sudo-install");
  // whatever this was run under: root's folders are made readable where they must be, and writable by root alone
  Deno.umask(0o022);
  const user = args.user ?? Deno.env.get("SUDO_USER") ?? (list ? Deno.env.get("USER") : undefined);
  if (!user || !/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error("whose helper is it? --user NAME");
  // the person's user and home folder (a script that names no folder runs there, as its card says)
  const passwd = (await Deno.readTextFile("/etc/passwd")).split("\n").map((l) => l.split(":")).find((f) => f[0] === user);
  const uid = /^\d+$/.test(passwd?.[2] ?? "") ? +passwd![2] : undefined, userHome = args["user-home"] ?? passwd?.[5];
  if (uid === undefined || !uid) throw new Error(`${user} is not a user this computer knows (or is root itself)`);
  if (!userHome?.startsWith("/")) throw new Error(`no home folder is known for ${user}: --user-home PATH`);
  // Everything read from the person's folder is read as theirs: their own plain files, whatever a name points at.
  const pin = await readOwned<Pin>(`${dir()}/door/pin.json`, uid);
  if (!isPublic(pin.root) || !ID.test(pin.box) || await idOf(pin.root) !== pin.box) throw new Error("the door's pin does not hold together");
  const logs = await Deno.realPath(`${dir()}/box`);
  const roster = await Roster.create(pin.box), at = new Map<number, string>();
  for (const raw of await new Follower(`${logs}/box.log`, { owner: uid, durable: true }).more()) {
    const e = await parseEntry(raw);
    await roster.apply(e);
    at.set(e.seq, e.hash);
  }
  if (!roster.root || !sameKey(roster.root.key, pin.root)) throw new Error("the box's device list is not rooted in this computer's own key");
  const home = sudoHome(pin.box), state = sudoState(pin.box), src = new URL("./", import.meta.url);
  const old = await readJson<HelperPin>(`${home}/pin.json`).catch(() => undefined);
  const was = old && old.box === pin.box && isPublic(old.root) && sameKey(old.root, pin.root) ? old : undefined;
  const before = (Array.isArray(was?.trusted) ? was!.trusted : []).filter(isPublic);
  const devices = [...roster.devices.values()], has = (keys: Public[], d: { key: Public }) => keys.some((k) => sameKey(k, d.key));
  const line = async (d: typeof devices[number], note: string) => print(`  ${inline(d.name)}   ${await fingerprint(d.key)}   ${note}   (${d.id})`);
  if (list) {
    const now = rootTrusted(roster, before);
    console.log(was ? `The sudo helper is installed for this box${was.v === await helperVersion(src) ? "" : " (from another version of Io: install it again)"}.` : "The sudo helper is not installed for this box.");
    for (const d of devices) await line(d, now.has(d.id) ? `approves for root: ${has(before, d) ? "confirmed at this computer" : vouchedBy(roster, d)}` : `does not approve for root (${vouchedBy(roster, d)})`);
    return;
  }
  // The list shown here must be the one this box's door has read, and the one an earlier helper read (its own record
  // is root's, and nobody else's to change): a log cut back to before a removal is refused before anything is replaced.
  const marks: [string, Mark | undefined][] = [
    ["this box's door", lastMark(await new Follower(`${dir()}/door/door.log`, { owner: uid }).more())],
    ["the helper that is installed", was?.head],
    ["the helper that is installed", lastMark(await readJournal(`${state}/door.log`))],
  ];
  for (const [who, m] of marks) {
    if (m && at.get(m.seq) !== m.hash) throw new Error(`the box's device list is not the one ${who} has read: it was cut back, or replaced. Nothing was changed`);
  }
  // Where nobody can be asked, the devices are named by the fingerprints they themselves show (never by what this
  // computer's own list calls them: that list is what is being confirmed).
  const prints = new Map<string, string>();
  for (const d of devices) prints.set(d.id, await fingerprint(d.key));
  const named = new Set((args.devices ?? "").split(",").filter(Boolean).map(typedFingerprint));
  for (const f of named) if (!f || ![...prints.values()].includes(f)) throw new Error("--devices takes fingerprints, as the devices themselves show them (20 characters each), of devices of this box");
  const asking = Deno.stdin.isTerminal() && !args.devices;
  // (typed as the device itself shows it, never read off this screen: a device someone else put on the list has
  // another fingerprint than the one in the person's hand, however it is named)
  const trusted = await confirmed(roster, before, (d) => {
    if (named.has(prints.get(d.id)!) || !asking) return named.has(prints.get(d.id)!);
    print(`\n"${inline(d.name)}" (${vouchedBy(roster, d)}) does not approve scripts as root.`);
    console.log("To let it: open Io on that device, look under Devices, and type the fingerprint it shows for itself");
    return typedFingerprint(prompt("(20 characters; anything else, or just Enter: it is not let):")) === prints.get(d.id);
  });
  const now = rootTrusted(roster, trusted);
  if (!now.size) {
    throw new Error("no device was said to approve for root, so nothing was installed" + (asking ? "" : ": run this at a terminal, or name them by the fingerprints they show (--devices XXXXX-XXXXX-XXXXX-XXXXX,…)"));
  }
  console.log("\nThese devices approve scripts that run as root on this computer:");
  for (const d of devices) if (now.has(d.id)) await line(d, has(trusted, d) ? "confirmed at this computer" : vouchedBy(roster, d));
  if (now.size < devices.length) console.log("These do not:");
  for (const d of devices) if (!now.has(d.id)) await line(d, vouchedBy(roster, d));
  // (the whole of it, once more, before anything is installed: a yes to one device also let in what that device vouches for)
  if (asking && prompt("Install the helper with exactly these? Type yes:")?.trim().toLowerCase() !== "yes") throw new Error("nothing was installed");
  // The helper's source, read once (each file the plain one at its own place: `helperSource`): what is named in
  // the pin below is these bytes, and root's copy is written from them.
  const source = await helperSource(src);
  // The new helper is put together beside the old one and moved into place whole.
  const stage = `${home}.new`;
  await Deno.remove(stage, { recursive: true }).catch(() => {});
  const own = async (p: string, mode: number) => (await Deno.chown(p, 0, 0), await Deno.chmod(p, mode));
  let helperPin: HelperPin;
  try {
    await Deno.mkdir(stage, { mode: 0o700 });
    for (const d of [...HELPER_DIRS, "/cache"]) await Deno.mkdir(`${stage}${d}`, { recursive: true, mode: 0o700 });
    await Deno.mkdir(state, { recursive: true });
    await Deno.copyFile(Deno.execPath(), `${stage}/deno`);
    await putHelperSource(stage, source.files);
    await writeSecret(`${stage}/deno.json`, HELPER_CONFIG);
    await writeSecret(`${stage}/deno.lock`, HELPER_LOCK);
    const cached = await new Deno.Command(`${stage}/deno`, {
      args: ["cache", "--config", `${stage}/deno.json`, "--frozen", `${stage}/src/exec/sudo.ts`],
      cwd: stage,
      clearEnv: true, env: { DENO_DIR: `${stage}/cache`, DENO_NO_UPDATE_CHECK: "1" }, stdout: "inherit", stderr: "inherit",
    }).output();
    if (!cached.success) throw new Error("could not cache the helper's pinned dependencies");
    helperPin = { box: pin.box, root: pin.root, logs, home: userHome, trusted, head: { seq: roster.seq, hash: roster.head }, uid, v: source.v };
    await Deno.writeTextFile(`${stage}/pin.json`, JSON.stringify(helperPin, null, 1));
    await Deno.writeTextFile(`${stage}/io-sudo`, helperLauncher(helperPin));
    for (const d of HELPER_DIRS) await own(`${stage}${d}`, 0o755);
    await own(`${stage}/cache`, 0o700);
    await own(`${stage}/deno`, 0o755);
    await own(`${stage}/io-sudo`, 0o755);
    await own(`${stage}/pin.json`, 0o644);
    await own(`${stage}/deno.json`, 0o644);
    await own(`${stage}/deno.lock`, 0o644);
    for (const f of HELPER_FILES) await own(`${stage}/src/${f}`, 0o644);
  } catch (e) {
    // (nothing half made stays in root's folders)
    await Deno.remove(stage, { recursive: true }).catch(() => {});
    throw e;
  }
  await own("/usr/local/libexec/io", 0o755);
  await own(state.slice(0, state.lastIndexOf("/")), 0o755);
  await own(state, 0o700);
  await Deno.remove(`${home}.old`, { recursive: true }).catch(() => {});
  await Deno.rename(home, `${home}.old`).catch(() => {});
  await Deno.rename(stage, home);
  await Deno.remove(`${home}.old`, { recursive: true }).catch(() => {});
  // one rule: this user may run this box's helper, and the helper gets none of the caller's environment
  const rule = `Defaults!${home}/io-sudo env_reset, secure_path="/usr/sbin:/usr/bin:/sbin:/bin"\n${user} ALL=(root) NOPASSWD: ${home}/io-sudo\n`;
  const tmp = `${sudoRule(pin.box)}.tmp`; // (a name with a dot: sudo does not read it while it is being checked)
  await Deno.writeTextFile(tmp, rule, { mode: 0o440 });
  await Deno.chmod(tmp, 0o440);
  const visudo = ["/usr/sbin/visudo", "/sbin/visudo", "/usr/bin/visudo"].find(existsSync);
  if (!visudo || !(await new Deno.Command(visudo, { args: ["-cf", tmp] }).output()).success) {
    await Deno.remove(tmp).catch(() => {});
    throw new Error("the sudo rule did not check out; nothing was changed in /etc/sudoers.d");
  }
  await Deno.rename(tmp, sudoRule(pin.box));
  // The helper reads the list from here as it will before every script: it holds it to the entry that was just shown.
  const helper = await Door.open({ logs, own: state, boxId: pin.box, root: pin.root, asRoot: true, trusted, pinned: helperPin.head, owner: uid, home: userHome });
  try {
    await helper.review();
  } catch (e) {
    throw new Error(`the helper is installed, but the box's records changed while it was: it runs nothing until this is run again (${(e as Error).message})`);
  } finally {
    helper.close();
  }
  console.log(`installed: ${home}/io-sudo for ${user}, box ${pin.box}. It is used from the next script that asks for root.`);
  console.log(`to remove: sudo rm -r ${home} ${state} ${sudoRule(pin.box)}`);
}

/**
 * A setup note that can do no more on this computer: as many computers as it takes answered it before this one, its
 * name was bound elsewhere, or its time ran out before this computer answered. It ends with a status of its own (3),
 * so that the installer does not ask for another run, and takes away again a workspace that this very run made for
 * it: such a workspace is of no use to any other note, and would be in the way of one.
 */
class NoteOver extends Error {}

/**
 * Makes this computer the person's box from their setup note (the installer runs this, usually by way of an agent).
 * The note names the person's device by its public key and holds nothing secret. In this order, so that a step that
 * fails leaves nothing behind it that another step would mistake:
 * - the names service is asked whose the name is: it must be claimed by this very note (or be bound already, by the
 *   note's device, to this very computer);
 * - the box is made, if this computer has none, and the door and the daemon are started, with the harness;
 * - the note's device is let in by the computer's own key, with a first key made here, as `io pair` would; and that
 *   key, with where the box is, goes to the device sealed to its public key (`setup.answer` keeps the sealed answer
 *   and its ids, and no secret: a run again sends the same answer, and never lets a second key in beside the first);
 * - the name is not bound here: the device binds it, with its own signature, once its first connection stands. What
 *   this says last is whether it reached this computer, and the six numbers both ends show.
 * Run again with the same note, it keeps the box it made and repairs the rest.
 */
async function setup() {
  // (no note, but a name to recover at this computer: the same installer, for a person whose computer is gone)
  if (args.recover !== undefined) return await recoverSetup();
  // (after an update, the installer asks for what a setup says last: the box that is here, with the harness it keeps)
  if (args.update !== undefined) {
    const home = dir().replace(/\/m$/, ""), app = args["app-dir"] ?? new URL("..", import.meta.url).pathname.replace(/\/$/, "");
    const harness = (await Deno.readTextFile(`${home}/harness`).catch(() => "")).trim() || "echo";
    return await afterSetup(home, (await harnessOf(app, harness)).speaks, true);
  }
  // the note: from the environment (it is long, and other users of the computer need not see it), and out of it at
  // once, so that nothing started from here carries it along
  const h = parseHandoffLink(Deno.env.get("IO_LINK") ?? "");
  Deno.env.delete("IO_LINK");
  const D = dir(), home = D.replace(/\/m$/, "");
  if (!D.endsWith("/m")) throw new Error("--dir must be the box's folder, ending in /m (the installer gives it)");
  const claim = await claimOf(h);
  const names = `${h.relay}/names/${h.name}`;
  const seen = (await ask<NameHead>(names)).json;
  if (!seen || seen.v !== 5) throw new Error("the names service did not return a Revision 5 claim");
  // A box that is here already goes on only with the very note it was made for. Another note, or a box made by hand,
  // is refused: a note never lets its device into a box that was there before it. One thing makes room for another
  // note: a workspace that a setup which came to nothing left behind (nobody ever connected to it, and nobody that
  // was let into it still can) is taken away by the installer, and a new one is made. This program only says that
  // the one here is such a workspace (`--check`, below): it removes none.
  const made = await exists(`${D}/box.pub`) || await exists(`${D}/root.key`);
  let replaces = false;
  if (made) {
    const note = await readJson<SetupNote>(`${D}/setup.json`).catch(() => undefined);
    if (note?.name !== h.name || !note.device || !sameKey(note.device, h.device) || !sameService(note.names, h.relay)) {
      const left = await leftBehind(D);
      const own = "For a second workspace here, give the installer a folder of its own: IO_HOME=…";
      if (left.is === "open") {
        throw new Error(
          `this computer already has an Io workspace in ${home}, made for another setup note that is still under way: its browser can reach it for ` +
            `${minutes(left.until - Date.now())}; nothing was changed. To go on with this note instead, start over in the Io app where that setup was begun ` +
            `(or wait until its time is up), then run this again: a workspace nobody ever connected to is taken away for the new note. (${own})`,
        );
      }
      if (left.is === "kept") {
        throw new Error(
          `this computer already has an Io workspace in ${home}, and this setup note is not the one it was set up with; nothing was changed. ` +
            `If that workspace is no longer wanted, ${home}/bin/io uninstall says how to remove it: then run this again. (${own})`,
        );
      }
      if (!args.check) {
        throw new Error(
          `this computer has an Io workspace in ${home} that was made for another setup note; nobody ever connected to it, and nobody can any more. ` +
            `The installer takes such a workspace away and makes a new one: run the line the Io app gave you. Nothing was changed`,
        );
      }
      replaces = true;
    }
  }
  // (the workspace that is here is this note's own)
  const mine = made && !replaces;
  let pub = mine ? await readJson<BoxPublic>(`${D}/box.pub`) : undefined;
  // the name: claimed by this note (the same two hashes and time the note makes), or bound already by the note's
  // device to this computer (a run again after everything worked: then nothing is sent)
  const claimed = seen.state === "claimed" && seen.claimDigest === claim.claimDigest && seen.deviceFp === claim.deviceFp && seen.knock === claim.knock;
  const where = async (head: NameHead | undefined) => await boundWhere(h, names, head, pub);
  const bound = await where(seen);
  if (!claimed && bound !== "here") {
    // (a workspace that an earlier run made here for this very note stays as it is: only its own note goes on with
    // it, and that note can do no more. A new note's setup takes it away, if nobody ever connected to it.)
    const left = mine
      ? ` The workspace in ${home} was made for this note: a new note's setup takes it away and makes its own, unless somebody connected to it (then ${home}/bin/io uninstall says how to remove it).`
      : "";
    throw new Error(
      (bound === "elsewhere"
        ? lostTo(h.name)
        : seen.state === "bound"
        ? `${h.name} is already set up, on another computer or with another setup note`
        : `no setup is under way for ${h.name} with this setup note (a note lasts a few hours): start again in the Io app`) +
        `. Nothing was changed here.${left}`,
    );
  }
  // Which harness the box is to run is the installer's to say (Io has none of its own): one of the recipes that
  // came with Io, or a file. Held against what is there before anything is made or touched, so that a name that is
  // no harness's is said now: not after the box was made, nor after what ran was stopped.
  const app = args["app-dir"] ?? new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  if (!args.harness) throw new Error("--harness: which harness the box runs (a recipe's name, or its path)");
  // (a recipe that is a file is taken by where it is, from whatever folder the installer was run in: the runbook
  // is started from Io's own)
  const harness = args.harness.includes("/") ? await Deno.realPath(args.harness).catch(() => args.harness!) : args.harness;
  const { speaks } = await harnessOf(app, harness);
  // (asked before anything running is touched: the installer goes on only if this setup may)
  if (args.check) {
    if (replaces) {
      console.log("this setup note may set this computer up, once the workspace that is here, which nobody ever connected to, is taken away");
      Deno.exit(REPLACES);
    }
    return console.log(mine ? "this setup note goes on with the box that is here" : "this setup note may set this computer up");
  }
  if (!made) {
    args.relay = h.relay;
    await init({ name: h.name, device: h.device, names: h.relay, claimDigest: claim.claimDigest });
    pub = await readJson<BoxPublic>(`${D}/box.pub`);
  }
  if (!pub || !await checkBox(pub)) throw new Error(`${D}/box.pub does not check out`);
  await startHere(app, home, harness, h.relay);
  const numbers = await setupNumbers(unb64(await fpOf(h.device), SIZE.hash), unb64(await fpOf(pub.root), SIZE.hash));
  const reached = [`Io is set up for ${h.name}.`, `${h.name}'s browser reached this computer.`, `Six numbers, to check in the Io app if you like: ${numbers}`];
  if (bound === "here") {
    for (const line of reached) console.log(line);
    return await afterSetup(home, speaks);
  }
  const answer = await answerHere(h, claim.claimDigest, pub, `${D}/setup.answer`);
  const offered = await ask<{ error?: string }>(`${names}/offer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ claimDigest: claim.claimDigest, knock: b64(await knockOf(h)), sealed: answer.sealed }),
  });
  if (!offered.ok) {
    // (said in Io's words: what the service's refusal means for this note)
    const now = offered.status === 404 ? await where((await ask<NameHead>(names)).json) : undefined;
    if (now !== "here") {
      if (offered.status === 409) {
        throw new NoteOver(
          `other computers have answered ${h.name}'s setup note already, as many as it takes, so this one's answer was not kept. ` +
            `If they were not all yours, someone else has read the note: start again in the Io app with a new note`,
        );
      }
      if (now === "elsewhere") throw new NoteOver(lostTo(h.name));
      if (now === "other") throw new NoteOver(`${h.name} was set up meanwhile, and not with this setup note: start again in the Io app with a new note`);
      if (offered.status === 404) {
        throw new NoteOver(`the setup of ${h.name} ran out before this computer answered it (a note lasts a few hours): start again in the Io app with a new note`);
      }
      throw new Error(`the names service would not take this computer's answer (${inline(String(offered.json?.error ?? offered.status))}): run this again`);
    }
  }
  // The last words: whether the person's browser reached this very computer (its first exchange with this workspace,
  // which only that browser's private key makes), within a minute. The daemon's record says it: the enrollment's row
  // has a chain once an exchange was made. Only that is read of it.
  const at = `${D}/box/admissions.json`, until = Date.now() + 60_000;
  let ended: "reached" | "elsewhere" | "other" | undefined;
  for (let looked = 0; !ended && Date.now() < until; looked++) {
    const rows = await Deno.readTextFile(at).then((t) => JSON.parse(t) as unknown, () => undefined);
    if (Array.isArray(rows) && rows.some((r) => r?.requestId === answer.id && r?.chain !== undefined)) ended = "reached";
    else if (looked % 6 === 0) {
      const now = await where((await ask<NameHead>(names).catch(() => undefined))?.json);
      if (now === "here") ended = "reached";
      else if (now) ended = now;
    }
    if (!ended) await new Promise((r) => setTimeout(r, 500));
  }
  if (ended === "elsewhere") throw new NoteOver(lostTo(h.name));
  if (ended === "other") throw new NoteOver(`${h.name} was set up meanwhile, and not with this setup note: start again in the Io app with a new note`);
  if (ended === "reached") for (const line of reached) console.log(line);
  else {
    console.log(`Io is set up on this computer for ${h.name}. ${h.name}'s browser has not reached it yet: it does when Io is open in that browser.`);
    console.log(reached[2]);
  }
  await afterSetup(home, speaks);
}

/**
 * How `io setup --check` ends where the note may set this computer up once the workspace that is here is taken away
 * (`leftBehind`, below): the installer asks again when it has stopped what ran on that workspace, and takes it away
 * only on the same answer.
 */
const REPLACES = 4;

/**
 * What a workspace's own records say of it to a setup note it was not made for (SPEC §10). `over`: it was made for a
 * setup note, nobody ever connected to it (no device: the daemon's record keeps a row for good for each that did;
 * and no guest was ever given a way in), and nobody that was let into it still can (every enrollment ran out,
 * unused): what a setup that came to nothing left behind. `open`: the same, but an enrollment can still be used,
 * until `until`. `kept`: everything else, which is never a program's to take away: a workspace somebody connected
 * to, one made by hand or for a recovered name, and one whose records cannot be read.
 */
async function leftBehind(D: string): Promise<{ is: "kept" | "over" } | { is: "open"; until: number }> {
  try {
    // (a workspace the person put somewhere else, with a link to it here, is theirs to take away)
    if (!(await Deno.lstat(D)).isDirectory) return { is: "kept" };
    const note = await readJson<SetupNote>(`${D}/setup.json`);
    if (!note.device || note.recovered) return { is: "kept" };
    // (the daemon's folder, as a setup made it: without it there is no record to go by)
    if (!(await readJson<BoxConfig>(`${D}/box/config.json`)).box) return { is: "kept" };
    // a guest's way in, or this box's into another: made at this computer, by hand, for somebody
    const guests = await readState<Record<string, unknown>>(`${D}/box/guests.json`) ?? {};
    if (Object.keys(guests).length > 0 || await exists(`${D}/box/visits`)) return { is: "kept" };
    const pairing = new Pairing(`${D}/box`);
    await pairing.load();
    const standing = pairing.standing();
    if (standing.is === "reached") return { is: "kept" };
    // An enrollment that can still be used, for a note that can do no more: the names service that workspace was set
    // up with says that the note's claim stands no longer (given up in the Io app, where the person started over;
    // or the name was set up with another note). Its word decides this much, of a workspace nobody was ever in, and
    // nothing else: whether that note's browser ever gets this computer's answer was the service's to decide anyway.
    if (standing.is === "open" && await claimOver(note)) return { is: "over" };
    return standing;
  } catch {
    return { is: "kept" };
  }
}

/** Whether the names service a workspace was set up with says that its note's claim stands no longer. What cannot be asked, or is not answered in the service's own form, is not over. */
async function claimOver(note: SetupNote): Promise<boolean> {
  if (typeof note.claimDigest !== "string" || typeof note.names !== "string" || !relayOk(note.names) || !NAME.test(note.name)) return false;
  const said = await ask<{ state?: unknown; claimDigest?: unknown }>(`${note.names.replace(/\/$/, "")}/names/${note.name}`).catch(() => undefined);
  if (!said?.ok || typeof said.json?.state !== "string") return false;
  return said.json.state !== "claimed" || said.json.claimDigest !== note.claimDigest;
}

/** A stretch of time for a person: whole minutes, at least one. */
const minutes = (ms: number): string => {
  const n = Math.max(1, Math.ceil(ms / 60_000));
  return n === 1 ? "another minute" : `another ${n} minutes`;
};

/** What is said when the name was bound, by the note's own device, to a computer that is not this one. */
const lostTo = (name: string) =>
  `${name}'s browser took another computer's answer to its setup note, and ${name} is set up there, not on this computer. ` +
  `If that was not your own doing, someone else read the setup note: leave that workspace in the Io app, and start again there with a new note`;

/**
 * Whose a name is, as far as a setup note goes: bound by the note's device to this box (`here`) or to another
 * computer (`elsewhere`), bound by anything else (`other`), or not bound (nothing).
 */
async function boundWhere(h: Handoff, names: string, head: NameHead | undefined, pub: BoxPublic | undefined): Promise<"here" | "elsewhere" | "other" | undefined> {
  if (head?.v !== 5 || head.state !== "bound") return;
  const bound = await verifyNameHistory(h.relay, h.name, head, nameEvent(names), { devicePub: h.device });
  if (!bound) return "other";
  return pub && sameKey(bound.box.root, pub.root) ? "here" : "elsewhere";
}

/**
 * The computer's answer to a setup note, and the note's device let in: a first key made here (it is in memory and in
 * the sealed answer, nowhere else), the device's enrollment made with it as `io pair` makes one, and the answer sealed
 * to the device. `file` keeps the sealed answer and its ids, written to last before the enrollment: a run again sends
 * the same answer, and goes on with an enrollment that a run before left half done. The sealed answer, and the id the
 * daemon's record keeps the enrollment under.
 */
async function answerHere(h: Handoff, claimDigest: string, pub: BoxPublic, file: string): Promise<{ sealed: string; id: string }> {
  const kept = await readJson<{ claimDigest?: unknown; requestId?: unknown; sealed?: unknown }>(file).catch(() => undefined);
  const label = deviceLabel(h.deviceName || "Browser");
  const { c, me } = await atConsole();
  try {
    const key = c.roster.devices.get(await idOf(h.device))?.key, inside = sameKey(key, h.device);
    let answer = kept?.claimDigest === claimDigest && typeof kept.requestId === "string" && typeof kept.sealed === "string"
      ? { sealed: kept.sealed, id: kept.requestId }
      : undefined;
    // (the run before died after its answer was kept and before the device was in: where the door holds that very
    // enrollment, the device is let in by it; where it does not, the answer was never of use, and is made anew)
    if (answer && !inside) {
      const stagedSig = await sign(me, "staged enrollment", stagedText(me.id, h.device, answer.id));
      const staged = await doorClient(`${dir()}/run/door.sock`).staged!(h.device, answer.id, stagedSig).catch(() => false);
      if (staged) {
        await c.addDevice(h.device, label);
        print(`Added ${inline(label)}.`);
      } else answer = undefined;
    }
    if (answer) return answer;
    if (inside) {
      throw new Error(
        `${h.name}'s browser is let in here already, and this computer's answer to it (${file}) is gone: its first key cannot be made again. ` +
          `Start again in the Io app with a new note, and give this installer a folder of its own for it (IO_HOME=…); nothing was changed`,
      );
    }
    const token = random(SIZE.secret), requestId = random(SIZE.id);
    try {
      const enrollment = encodeLetNote({
        target: hex(unb64(me.id, SIZE.id)),
        requestId,
        expires: Math.max(Date.now() + 15 * 60_000, h.until),
        label,
        public: publicBytes(h.device),
        token,
      });
      const sealed = b64(await sealOffer(h.device, { origin: h.relay, name: h.name, claimDigest }, { box: pub, relay: h.relay, requestId, token }));
      answer = { sealed, id: b64(requestId) };
      await replaceFile(file, { claimDigest, requestId: answer.id, sealed });
      await bootstrapEnrollment(c, me, enrollment, h.device);
    } finally {
      token.fill(0);
    }
    return answer;
  } finally {
    c.close();
  }
}

/** The door and the daemon, as the runbook starts them (detached, so they outlive whoever ran this), and what it said. */
async function startHere(app: string, home: string, harness: string, relay: string): Promise<void> {
  const bare = args["dangerously-bare-metal"] === "yes" || Deno.env.get("IO_BARE_METAL") === "1";
  const start = await new Deno.Command("sh", {
    args: [`${app}/demo/box.sh`, "start", home, harness, relay, ...(bare ? ["--dangerously-bare-metal"] : [])],
    env: {
      DENO: args.deno ?? Deno.execPath(),
      DENO_DIR: Deno.env.get("DENO_DIR") ?? `${home}/deno-cache`,
      IO_NAME: "Cora",
      ...(bare ? { IO_BARE_METAL: "1" } : {}),
    },
  }).output();
  const said = new TextDecoder().decode(start.stdout).trim();
  if (!start.success) throw new Error(`Io did not start: ${said} ${new TextDecoder().decode(start.stderr)}`);
  console.log(said);
}

/** What a setup (or an update, `updated`) says last: what the agent still lacks, what the vault lacks, and how Io is started again. */
async function afterSetup(home: string, speaks: string, updated = false): Promise<void> {
  // A harness needs a model, and Io comes with none: the person's own, named to the installer (kept from an earlier
  // run, it is in the box's settings). Whose model that is, is theirs to choose: Io asks only that it is spoken to as
  // OpenAI's API is. Where the service the name is kept at lends one to begin with (SPEC §18), the box starts on that.
  // (asked of the box's settings, which the runbook has just written: a model named on an earlier run is one too)
  const settings = await Deno.readTextFile(`${home}/env`).catch(() => "");
  // (the person's choice since holds over what the installer is told, SPEC §18: said, with what it is, as the
  // vault's files say the choice beside its encrypted data, §6.9)
  const chosen = await savedChoice(`${home}/m/door/vault.json`).catch(() => undefined);
  if (chosen) {
    const what = "url" in chosen ? `${inline(chosen.name ?? "the model")} at ${inline(chosen.url)}` : "the trial model";
    const told = /^IO_MODEL_(URL|KEY)='.+'$/m.test(settings) || !!Deno.env.get("IO_MODEL_URL");
    console.log(
      `Cora's model is ${what}, as it was chosen since Io was installed.` +
        (told ? ` The IO_MODEL_URL and IO_MODEL_KEY given to the installer are not used any more, and are taken out of ${home}/env.` : "") +
        ` Change it in the app's settings, or here: ${io()} model`,
    );
  } else if (speaks !== "echo" && !/^IO_MODEL_URL='.+'$/m.test(settings)) {
    const note = await readJson<SetupNote>(`${home}/m/setup.json`).catch(() => undefined);
    const lent = note?.names ? await ask<{ by?: string; tokens?: number; days?: number }>(`${note.names.replace(/\/$/, "")}/model`).catch(() => undefined) : undefined;
    const offer = lent?.ok ? lent.json : undefined;
    const where = "an OpenAI-compatible address, such as https://…/v1 or http://127.0.0.1:…/v1, and its key if it needs one";
    if (offer && Number.isSafeInteger(offer.tokens)) {
      const by = typeof offer.by === "string" ? inline(offer.by) : new URL(note!.names).host;
      console.log(
        `Cora starts on ${possessive(by)} trial model (${offer.tokens!.toLocaleString("en")} tokens a day${offer.days ? `, for ${offer.days} days` : ""}): what Cora asks it is read ` +
          `by ${possessive(by)} model computer, as any provider's is. Cora will help you connect a model of your own (${where}), or set it yourself in the app's settings.`,
      );
    } else console.log(`Cora has no model yet on this computer: connect one in the app's settings, in the line that shows the model (${where}).`);
  }
  // (Nothing is said here of the vault and the recovery code: this revision's vault keeps copies for devices alone,
  // and `io unlock` has no way to give the code one. SPEC §15 lists it; until it is built again, the words that sent
  // every named workspace's person to `io unlock --add-code` sent them to a command that is not there.)
  // (whether it starts by itself after a restart of the computer is the installer's to say, next: IO_AUTOSTART)
  if (!updated) console.log(`It runs in the background from ${home}.`);
}

/**
 * A name recovered onto this computer, with nothing but the installer and the recovery key's code (SPEC §10): for a
 * person whose computer is gone. In this order, so that a step that fails leaves nothing that another would mistake:
 * - the names service is asked: the name must be one that can be recovered, in a record that holds together;
 * - a box is made, if this computer has none (one that is here goes on only if it was made for this name);
 * - the code is asked for here (typed, or on this program's input), and with it the name is pointed at this box;
 * - the door and the daemon are started, with the harness.
 * Letting the person's devices in is `io pair`'s, which the installer runs next. Run again, it keeps the box it made
 * and goes on where it stopped.
 */
async function recoverSetup() {
  const which = args.recover!, relay = (args.relay ?? "").replace(/\/$/, "");
  const D = dir(), home = D.replace(/\/m$/, "");
  if (!D.endsWith("/m")) throw new Error("--dir must be the box's folder, ending in /m (the installer gives it)");
  if (!NAME.test(which)) throw new Error(`"${visible(which.slice(0, 40))}" is not a name Io takes: give the name alone, the first part of its address`);
  if (!relayOk(relay)) throw new Error("IO_RELAY: where the name is kept, as the page for recovering a name gives it (https://…/relay)");
  const at = `${relay}/names/${which}`, rec = (await ask<NameHead>(at)).json;
  const head = boundHead(rec);
  if (!rec || !head || !await verifyNameHistory(relay, which, head, nameEvent(at))) {
    throw new Error("the names service did not provide a verifiable recoverable name record");
  }
  // A box that is here already goes on only if it was made for this name at this names service (the installer gives no
  // box a second name), and the change is signed for the relay its door is pinned to.
  const made = await exists(`${D}/box.pub`) || await exists(`${D}/root.key`);
  let note: SetupNote | undefined, pinned = relay;
  if (made) {
    note = await readJson<SetupNote>(`${D}/setup.json`).catch(() => undefined);
    const here = recoveryHere(note, (await readJson<Pin>(`${D}/door/pin.json`).catch(() => undefined))?.relay, which, relay, home);
    if ("no" in here) throw new Error(here.no);
    pinned = here.relay;
  }
  const app = args["app-dir"] ?? new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  if (!args.harness) throw new Error("--harness: which harness the box runs (a recipe's name, or its path)");
  const harness = args.harness.includes("/") ? await Deno.realPath(args.harness).catch(() => args.harness!) : args.harness;
  const { speaks } = await harnessOf(app, harness);
  // (asked before anything running is touched: the installer goes on only if this may)
  if (args.check) return console.log(`${which} can be recovered at this computer`);
  if (!made) {
    args.relay = relay;
    await init(note = { name: which, names: relay });
  }
  const pub = await readJson<BoxPublic>(`${D}/box.pub`);
  if (!pub || !await checkBox(pub)) throw new Error(`${D}/box.pub does not check out`);
  await recoverName(at, rec, head, note, relay, which, pub, pinned);
  await startHere(app, home, harness, pinned);
  console.log(`${which} is recovered: its workspace is on this computer now, and is a new one (nothing of the computer before is in it).`);
  console.log(`The recovery key still holds. If anyone may have seen it, put another in its place: ${home}/bin/io name recovery ${which} --by code`);
  await afterSetup(home, speaks);
}

/**
 * Whether this computer lets Io build its wall: a sandbox started in a network of its own, which is set up from
 * outside it. Tried once, in a scratch folder, before anything is installed or changed.
 */
async function wall() {
  const bare = await isBareMetal();
  const tool = (name: string) => new URL(`../tools/${name}`, import.meta.url).pathname;
  if (!bare && Deno.build.os === "linux") {
    for (const name of ["io-scope", "io-net"]) {
      if (!await Deno.stat(tool(name)).then((s) => s.isFile, () => false)) throw new Error(`tools/${name} is missing: build it with \`cc -O2 -static -o tools/${name} tools/${name}.c\``);
    }
  }
  const wait = args.wait === undefined ? undefined : /^[1-9][0-9]{0,3}$/.test(args.wait) ? +args.wait * 1000 : undefined;
  if (args.wait !== undefined && wait === undefined) throw new Error("--wait: how many seconds a machine is given to answer, a whole number");
  const dir = await Deno.makeTempDir({ prefix: "io-w-" });
  try {
    // the workspace's backend says what it needs of this computer, and tries it
    for (const line of await checkWorkspace({ tools: { net: tool("io-net"), scope: tool("io-scope") }, kit: args.vm, scratch: dir, wait, bareMetal: bare })) console.log(line);
  } catch (e) {
    // A machine that did not answer: what there is to go by is said before the sentence, whole (its monitor's words,
    // and the last of its console, which is the machine's own text: plain characters, and shown as such).
    const more = e as { console?: unknown; monitor?: unknown; found?: unknown };
    if (Array.isArray(more.found)) for (const line of more.found) console.log(String(line));
    if (Array.isArray(more.monitor) && more.monitor.length) console.log(visible(`what the machine's monitor said:\n${more.monitor.map((l) => `  ${String(l).replace(/^door: /, "")}`).join("\n")}`));
    if (typeof more.console === "string" && more.console.trim()) console.log(visible(`the machine's console, the last of it:\n${more.console.trim().split("\n").map((l) => `  ${l}`).join("\n")}`));
    throw e;
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

/**
 * A program in a network of its own, behind the box's gateway: the daemon, as the runbook starts it. The network
 * is made here (src/door/sandbox.ts `Net`) and the program started inside it; the gateway decides what it reaches
 * (for the daemon: the box's relay, and nothing else). If the network goes away (its helper stopped), the program
 * is ended and started again in a new one: a box that devices cannot reach is no box, and nobody may be at the
 * computer to notice. When the program itself ends, this ends, as it did.
 */
async function net() {
  if (!STARTUP_HARDEN.ok) hardenProcess();
  const name = args.name ?? "";
  if (!/^[a-z]{1,16}$/.test(name) || !program.length) throw new Error("io net [--dir D] --name NAME -- program [args…]");
  const tokenFromStdin = args["door-token-stdin"] === "yes";
  let doorToken: string | undefined;
  let child: Deno.ChildProcess | undefined, ending = false, lost = false;
  if (tokenFromStdin) {
    doorToken = await readTokenFromStdin();
    // Monitor Door's stdin pipe: EOF signals Door shut down, so terminate the contained daemon cleanly.
    (async () => {
      const drain = new Uint8Array(64);
      while (await Deno.stdin.read(drain) !== null) { /* wait for parent EOF */ }
      ending = true;
      try {
        child?.kill("SIGTERM");
      } catch { /* ended */ }
      if (!child) Deno.exit(0);
    })().catch(() => {});
  }
  const tool = (n: string) => new URL(`../tools/${n}`, import.meta.url).pathname;
  // The one thing on this computer such a network may be turned to: the box's relay, if it runs here (development).
  // Which port that is is the door's word (from its own pin), left in this network's folder: the program that is
  // run here is shown neither, and what it says of its relay is not asked.
  const said = (await Deno.readTextFile(`${dir()}/net/${name}/computer`).catch(() => "")).trim(), port = /^[0-9]{1,5}$/.test(said) ? +said : 0;
  const network = new Net(`${dir()}/net/${name}`, { net: tool("io-net"), scope: tool("io-scope") }, { computer: port >= 1 && port <= 65535 ? [port] : [] });
  await network.start();
  // (names are asked at the network's own address for them, and no name is the computer's to answer from its own
  // list: the program's container is shown these two files)
  await Deno.writeTextFile(`${network.dir}/resolv.conf`, `nameserver ${INSIDE.names}\noptions timeout:5 attempts:2\n`);
  await Deno.writeTextFile(`${network.dir}/hosts`, "127.0.0.1 localhost\n::1 localhost ip6-localhost\n");
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"] as const) {
    Deno.addSignalListener(sig, () => {
      ending = true;
      try {
        child?.kill(sig);
      } catch { /* it has ended */ }
      if (!child) Deno.exit(0);
    });
  }
  network.whenDown(() => {
    lost = true;
    try {
      child?.kill("SIGTERM");
    } catch { /* it has ended */ }
  });
  for (;;) {
    const [first, ...more] = network.inside(program);
    child = new Deno.Command(first, {
      args: more,
      stdin: tokenFromStdin ? "piped" : "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).spawn();
    let childWriter: WritableStreamDefaultWriter<Uint8Array> | undefined;
    if (tokenFromStdin && doorToken !== undefined) {
      childWriter = child.stdin.getWriter();
      await childWriter.write(new TextEncoder().encode(`${doorToken}\n`)).catch(() => {});
    }
    const status = await child.status;
    await childWriter?.close().catch(() => {});
    child = undefined;
    if (!lost || ending) {
      network.stop();
      Deno.exit(status.code);
    }
    lost = false;
    console.error(`io net: the network of ${name} went away; starting it again in a new one`);
    // (the network is made anew for as long as it takes, with a pause that grows to a minute, and says so each time:
    // this waits with it, unless it is told to end)
    while (network.pid === undefined && !ending) await new Promise((r) => setTimeout(r, 200));
    if (ending) {
      network.stop();
      Deno.exit(0);
    }
  }
}

const roles: Record<string, () => unknown> = { init, door, box, wall, net, relay, pair, connect, devices, model, needs, name, unlock, join, chat, setup, "sudo-install": sudoInstall };
if (!roles[role]) {
  // (what this file says of itself at its top, whole)
  const top = (await Deno.readTextFile(new URL(import.meta.url))).split("\n");
  console.log(top.slice(0, top.findIndex((line) => !line.startsWith("//"))).join("\n").replaceAll("// ", ""));
  Deno.exit(2);
}
try {
  // Io runs as the person, never as root: only the installer of root's helper is root's to run (the helper is a
  // program of its own). Where this program was not given leave to ask who it runs as, whoever started it so has
  // said what it is given (the runbook, which refuses root itself).
  if (role !== "sudo-install") {
    let uid: number | null = null;
    // (asked only where it was given: never as a question on the person's terminal, which a run of the installer
    // would otherwise put in the middle of what it says)
    try {
      if (Deno.permissions.querySync({ name: "sys", kind: "uid" }).state === "granted") uid = Deno.uid();
    } catch { /* not given to ask */ }
    if (uid === 0) throw new Error("it runs as you, not as root");
  }
  await roles[role]();
} catch (e) {
  console.error(visible(`io ${role}: ${(e as Error).message}`));
  Deno.exit(e instanceof NoteOver ? 3 : 1);
}
