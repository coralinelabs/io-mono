// The sudo helper: the door again, owned by root. Installed once for a box (`sudo io sudo-install`), it is the only
// thing the person's sudo rule lets their user run as root without a password, and it allows nothing by itself: before
// it runs a script it reads the box's logs, checks every signature back to the computer's own key as pinned when it
// was installed (a root-owned copy, not the door's), keeps its own root-owned record so nothing runs twice, and runs
// only a script that asked for root and was approved for it, on its own or inside a sudo window that is still open.
// The approval must come from one of the person's devices as confirmed at install (or a device those vouch for
// since): the computer's own key is a file the person's account can read, so it is no authority for root.
//   io-sudo --request <hash>   prints lines of JSON: {"started":true,"grant"?} once the script is on its own record
//                              and runs (under that window, if one); then how it ended. Or one line {"refused": why,
//                              "over"}: its judgement, nothing ran (`over`: the request is finished by it). Or
//                              {"failed": why}: it could not do its work, and nothing is known from that. Or
//                              {"already": …}: it ran this before, and that is how it ended. Whoever calls holds its
//                              input open: when the input ends, the script is stopped
//   io-sudo --request <hash> --ran   prints one line: {"already": …} as above, or {"none":true}: its record has no
//                              start of it. It runs and judges nothing (the door asks before its last word that it
//                              would not run a script: a door before it may have died after root began it)
//   io-sudo --review           reads the box's log as far as it goes (the door asks for this at its start and
//                              whenever a device is removed or a window ended, so the helper knows it too); its
//                              exit status says whether it could
// It is these few source files, copied at install into root's own folder and run as they are: no bundler, no npm, no
// network, and nothing of the caller's environment (the launcher starts it with a clean one).
import { MAX_RECORD } from "../box/journal.ts";
import { concat, hex, sha256, unb64, unutf8, utf8 } from "../core/bytes.ts";
import { HASH, ID, type Public, sameKey } from "../core/keys.ts";
import type { Member, Roster } from "../core/log.ts";
import { type Mark, Refusal, RootDoor, type RootPermit, rootTrusted } from "./root_door.ts";

/** Where a box's helper lives: root's own folders, one set for each box on the computer. */
export const sudoHome = (box: string) => `/usr/local/libexec/io/${box}`;
export const sudoState = (box: string) => `/var/lib/io-sudo/${box}`;
export const sudoRule = (box: string) => `/etc/sudoers.d/io-sudo-${box}`;

/** The helper's minimal transitive source dependencies, copied into root-owned storage (zero vault/KEM/channel TCB). */
export const HELPER_DIRS = ["", "/src", "/src/exec", "/src/box", "/src/core", "/src/core/hqc"];
export const HELPER_FILES = [
  "exec/sudo.ts", "exec/root_door.ts", "box/journal.ts",
  "core/bytes.ts", "core/keys.ts", "core/log.ts", "core/suite.ts", "core/note.ts",
  "core/names5.ts", "core/hqc/hqc5.ts", "core/hqc/code.ts", "core/hqc/gf2x.ts", "core/hqc/LICENSE",
];

export const HELPER_CONFIG = {
  lock: { path: "./deno.lock", frozen: true },
  imports: {
    "@noble/hashes/sha3.js": "npm:@noble/hashes@2.0.1/sha3.js",
    "@noble/hashes/sha2.js": "npm:@noble/hashes@2.0.1/sha2.js",
    "@noble/hashes/hmac.js": "npm:@noble/hashes@2.0.1/hmac.js",
    "@noble/hashes/hkdf.js": "npm:@noble/hashes@2.0.1/hkdf.js",
    "@noble/post-quantum/ml-kem.js": "npm:@noble/post-quantum@0.5.2/ml-kem.js",
    "@noble/post-quantum/ml-dsa.js": "npm:@noble/post-quantum@0.5.2/ml-dsa.js",
    "@noble/post-quantum/slh-dsa.js": "npm:@noble/post-quantum@0.5.2/slh-dsa.js",
    "@noble/ciphers/chacha.js": "npm:@noble/ciphers@2.0.1/chacha.js",
    "@noble/ciphers/aes.js": "npm:@noble/ciphers@2.0.1/aes.js",
  },
};

// Like the import map, these pins are part of the helper source. The installer writes both into
// root's stage before populating its empty cache. The door tests compare them with the release.
const deps = ["npm:@noble/ciphers@2.0.1", "npm:@noble/hashes@2.0.1", "npm:@noble/post-quantum@0.5.2"];
export const HELPER_LOCK = {
  version: "5",
  specifiers: Object.fromEntries(deps.map((dep) => [dep, dep.slice(dep.lastIndexOf("@") + 1)])),
  npm: {
    "@noble/ciphers@2.0.1": {
      integrity: "sha512-xHK3XHPUW8DTAobU+G0XT+/w+JLM7/8k1UFdB5xg/zTFPnFCobhftzw8wl4Lw2aq/Rvir5pxfZV5fEazmeCJ2g==",
    },
    "@noble/curves@2.0.1": {
      integrity: "sha512-vs1Az2OOTBiP4q0pwjW5aF0xp9n4MxVrmkFBxc6EKZc6ddYx5gaZiAsZoq0uRRXWbi3AT/sBqn05eRPtn1JCPw==",
      dependencies: ["@noble/hashes"],
    },
    "@noble/hashes@2.0.1": {
      integrity: "sha512-XlOlEbQcE9fmuXxrVTXCTlG2nlRXa9Rj3rr5Ue/+tX+nmkgbX720YHh0VR3hBF9xDvwnb8D2shVGOwNx+ulArw==",
    },
    "@noble/post-quantum@0.5.2": {
      integrity: "sha512-etMDBkCuB95Xj/gfsWYBD2x+84IjL4uMLd/FhGoUUG/g+eh0K2eP7pJz1EmvpN8Df3vKdoWVAc7RxIBCHQfFHQ==",
      dependencies: ["@noble/curves", "@noble/hashes"],
    },
  },
  workspace: { dependencies: deps },
};

/** What the helper is pinned to when it is installed. */
export interface HelperPin {
  box: string;
  root: Public; // the computer's own key
  logs: string; // the box's log folder
  home: string; // the person's home folder: where a script that names no folder runs
  trusted: Public[]; // the devices the person confirmed (whole keys)
  head: Mark; // the last entry of the box log they were shown in: the log the helper reads must hold it
  uid: number; // the person's user: the logs are that user's own plain files, and nothing else is opened
  v: string; // which source the helper was made from (helperVersion)
}

/**
 * Whose yes counts for root after an install, as whole keys: what was confirmed before and is still a device, and
 * each further device the person says yes to. A device that those let in counts with them and is not asked about.
 * The others are asked one by one, each after the device that vouches for it: so a no is never undone by a later
 * yes to something further down, and a yes covers only what is under it.
 */
export async function confirmed(roster: Roster, before: Public[], ask: (d: Member) => boolean | Promise<boolean>): Promise<Public[]> {
  const devices = [...roster.devices.values()], top = (d: Member) => !d.by || d.by === roster.root?.id;
  const trusted = before.filter((k) => devices.some((d) => sameKey(d.key, k)));
  // (whoever vouches comes first, level by level, whatever order they were let in or kept in)
  const order = devices.filter(top);
  for (let i = 0; i < order.length; i++) order.push(...devices.filter((d) => d.by === order[i].id));
  for (const d of order) {
    if (!rootTrusted(roster, trusted).has(d.id) && await ask(d)) trusted.push(d.key);
  }
  return trusted;
}

/**
 * A path that goes into the helper's launcher and its permissions as it is: plain characters only. (The launcher is
 * a shell script root runs, and the runtime's permission lists are split at commas: a folder named to be read as
 * either must not get that far.)
 */
export const plainPath = (p: string): boolean => /^\/[A-Za-z0-9._\/+@-]{1,512}$/.test(p) && !p.includes("//");

/**
 * A name for the helper as it is, its source and the runtime it runs on (root's copy is made from the installing
 * one): the door compares its own with the installed one's and says when they differ.
 */
export async function helperVersion(src: URL | string): Promise<string> {
  const files = new Map<string, Uint8Array>();
  for (const f of HELPER_FILES) files.set(f, await Deno.readFile(new URL(f, src)));
  return await versionOf(files);
}

async function versionOf(files: Map<string, Uint8Array>): Promise<string> {
  const parts: Uint8Array[] = [utf8.encode(`deno ${Deno.version.deno}\0${JSON.stringify(HELPER_CONFIG)}\0`)];
  for (const f of HELPER_FILES) parts.push(utf8.encode(`${f}\0`), files.get(f)!, utf8.encode("\0"));
  return hex(await sha256(...parts)).slice(0, 32);
}

/**
 * The helper's source as root takes it when it installs the helper: each file read once, and the name those very
 * bytes make (`helperVersion`'s). Root's copy is written from these bytes (`putHelperSource`), so what is installed
 * is what was named, whatever becomes of the folder meanwhile. And each is the plain file at its own place under the
 * folder: root follows no link out of it (to a file that is root's alone to read, which would then lie in the
 * helper's folder for everyone), and reads no folder or device in a file's place. The folder itself may be reached
 * by a link, as an install puts it.
 */
export async function helperSource(src: URL | string): Promise<{ v: string; files: Map<string, Uint8Array> }> {
  const files = new Map<string, Uint8Array>(), sep = Deno.build.os === "windows" ? "\\" : "/";
  const base = (await Deno.realPath(new URL("./", src))).replace(/[\\/]$/, "");
  for (const f of HELPER_FILES) {
    const at = new URL(f, src), no = (why: string) => new Error(`the helper's source ${f} ${why}: nothing was installed`);
    const seen = await Deno.lstat(at);
    if (!seen.isFile || await Deno.realPath(at) !== base + sep + f.replaceAll("/", sep)) throw no("is not a plain file in Io's own folder (a link, or something else, is in its place)");
    if (seen.uid === 0 && seen.mode !== null && (seen.mode & 0o004) === 0) throw no("is a root-only file that is not world-readable");
    const file = await Deno.open(at, { read: true });
    try {
      // (the file that was looked at is the one that is read: one put in its place meanwhile is another)
      const st = await file.stat();
      if (!st.isFile || st.dev !== seen.dev || st.ino !== seen.ino) throw no("changed while it was read");
      const bytes = new Uint8Array(st.size);
      let got = 0;
      while (got < bytes.length) {
        const n = await file.read(bytes.subarray(got));
        if (n === null) break;
        got += n;
      }
      if (got !== bytes.length || await file.read(new Uint8Array(1)) !== null) throw no("changed while it was read");
      files.set(f, bytes);
    } finally {
      file.close();
    }
  }
  return { v: await versionOf(files), files };
}

/** Root's copy of the helper's source under `stage`, written from the bytes that were named: new files, in the folders made for them. */
export async function putHelperSource(stage: string, files: Map<string, Uint8Array>): Promise<void> {
  for (const f of HELPER_FILES) await Deno.writeFile(`${stage}/src/${f}`, files.get(f)!, { createNew: true, mode: 0o644 });
}

/** The runtime's flags for the helper: what it may do, and nothing fetched or asked for (tested as written). */
export function helperFlags(pin: Pick<HelperPin, "box" | "logs">): string[] {
  const home = sudoHome(pin.box), state = sudoState(pin.box);
  const read = [pin.logs, home, state, "/usr/bin/timeout", "/bin/timeout"].join(",");
  return [
    "--quiet", "--config", `${home}/deno.json`, "--cached-only", "--no-remote", "--frozen", "--no-check", "--no-prompt",
    `--allow-read=${read}`, `--allow-write=${state}`, "--allow-run", "--allow-env=HOME,LANG", "--allow-sys=uid,osUptime",
  ];
}

/** How the helper is started: with exactly those permissions, and none of the caller's environment. */
export function helperLauncher(pin: Pick<HelperPin, "box" | "logs">): string {
  const home = sudoHome(pin.box);
  if (!plainPath(pin.logs) || !ID.test(pin.box)) throw new Error("the box's folder has a name the sudo helper cannot be set up for (plain letters, digits, . _ + @ - only)");
  // every word in single quotes: nothing in a path is ever read as shell
  const q = (w: string) => `'${w}'`;
  return [
    "#!/bin/sh",
    "# Io's sudo helper for one box. Started by that box's door through sudo; see src/exec/sudo.ts.",
    `cd ${q(home)} || exit 1`,
    `exec /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LANG=C.UTF-8 NO_COLOR=1 DENO_NO_UPDATE_CHECK=1 ${q(`DENO_DIR=${home}/cache`)} \\`,
    `  ${q(`${home}/deno`)} run ${helperFlags(pin).map(q).join(" ")} ${q(`${home}/src/exec/sudo.ts`)} "$@"`,
    "",
  ].join("\n");
}

if (import.meta.main) {
  const arg = (n: string) => (Deno.args.indexOf(`--${n}`) >= 0 ? Deno.args[Deno.args.indexOf(`--${n}`) + 1] : undefined);
  const say = (o: unknown) => console.log(JSON.stringify(o));
  const review = Deno.args.includes("--review"), request = arg("request");
  // (a review that could not be done says so with its exit status: whoever asked tries again)
  const refuse = (why: string) => (say({ failed: why }), Deno.exit(review ? 1 : 0));
  try {
    if (Deno.uid() !== 0) refuse("the helper is not running as root");
    if (!review && (!request || !HASH.test(request))) refuse("bad arguments");
    const permitText = arg("permit");
    const permit = !review && permitText && permitText.length < 12_000
      ? JSON.parse(unutf8.decode(unb64(permitText))) as RootPermit
      : undefined;
    const pin = JSON.parse(await Deno.readTextFile(new URL("../../pin.json", import.meta.url))) as HelperPin;
    let chatRecords: string[] | undefined;
    if (!review && !Deno.args.includes("--ran") && Deno.args.includes("--chat-stdin")) {
      // Door decrypts encrypted chat.log itself and pipes plaintext JSON entry lines followed by an empty sentinel line.
      // Root verifies the full chat hash-chain and request signatures without ever holding a decryption key.
      // Bound each individual record to MAX_RECORD (parity with file-reading Journal.open, avoiding a total-chat ceiling).
      const records: string[] = [];
      const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      let pending: Uint8Array = new Uint8Array(0);
      const chunk = new Uint8Array(65536);
      let done = false;
      while (!done) {
        const nl = pending.indexOf(10);
        if (nl >= 0) {
          if (nl > MAX_RECORD) refuse("chat record exceeds maximum size");
          const lineBytes = pending.subarray(0, nl);
          pending = pending.slice(nl + 1);
          if (lineBytes.length === 0) {
            done = true;
            break;
          }
          records.push(strict.decode(lineBytes));
          continue;
        }
        if (pending.length > MAX_RECORD) refuse("chat record exceeds maximum size");
        const n = await Deno.stdin.read(chunk);
        if (n === null) refuse("unexpected EOF before chat sentinel");
        pending = pending.length ? concat(pending, chunk.subarray(0, n!)) : chunk.slice(0, n!);
      }
      chatRecords = records;
    }
    const door = await RootDoor.open({
      logs: pin.logs,
      own: sudoState(pin.box),
      boxId: pin.box,
      root: pin.root,
      trusted: Array.isArray(pin.trusted) ? pin.trusted : [],
      pinned: pin.head,
      owner: pin.uid,
      home: pin.home,
      permit,
      chatRecords,
    });
    // told to stop (a signal sudo passes on, a shutdown): what it runs ends with it, and its record says so
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"] as const) Deno.addSignalListener(sig, () => void door.shutdown().then(() => Deno.exit(1)));
    if (review) {
      await door.review();
      say({ reviewed: true });
      Deno.exit(0);
    }
    // asked a second time for a script it has begun (someone called it without the door): how that ended, by its
    // record, or that it still runs
    const before = await door.ran(request!);
    if (before) (say({ already: before }), Deno.exit(0));
    if (Deno.args.includes("--ran")) (say({ none: true }), Deno.exit(0));
    // The caller cannot signal a root process, so it holds this input open instead: when it ends (the person said
    // stop, or the door is gone), the script is stopped, also if it has only just started.
    (async () => {
      const buf = new Uint8Array(64);
      while (await Deno.stdin.read(buf) !== null) { /* nothing is read from it but its end */ }
      while (!door.stop(request!)) await new Promise((r) => setTimeout(r, 200));
    })().catch(() => {});
    say(await door.execute(request!, (grant) => say({ started: true, grant })));
    Deno.exit(0);
  } catch (e) {
    // its judgement (and whether that ends the request), or trouble: the door reads the two differently
    if (e instanceof Refusal) (say({ refused: e.message, over: e.over }), Deno.exit(0));
    // (what the logs say plainly is a judgement too: asked for what was never approved, or was run before)
    if (/^(not approved|refused|no such request|already run|not a script that asked for root)/.test((e as Error).message)) (say({ refused: (e as Error).message, over: false }), Deno.exit(0));
    refuse((e as Error).message);
  }
}
