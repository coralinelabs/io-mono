// The installer (deploy/relay-cf/install.sh.in), run as a person runs it, in a world of its own: the programs it fetches
// and checks with are stand-ins that leave marks (curl, bubblewrap, the runtime), and Io's package is a small tree of
// marker files whose runbook says which tree it is. So what is held to account here is the installer's own part: which
// folder ends up where, under which lock, after which failure, and what it takes from the person and gives back. Under
// dash and under bash, the two shells a computer most often has as sh.
import { b64, unb64, unutf8, utf8 } from "../src/core/bytes.ts";
import { assert, assertEquals } from "./assert.ts";
import { certify, exportSecret, generate, verify } from "../src/core/keys.ts";
import { handoffForm, handoffLink, LINK_MOST, NAME, relayOk } from "../src/core/setup.ts";
import { zip } from "../app/ext/zip.ts";

const repo = new URL("..", import.meta.url).pathname;
const shells = ["/usr/bin/dash", "/bin/bash"].filter((s) => existsSync(s));
function existsSync(p: string): boolean {
  try {
    return Deno.statSync(p).isFile;
  } catch {
    return false;
  }
}
const write = (p: string, text: string, mode = 0o600) => Deno.writeTextFile(p, text, { mode }).then(() => Deno.chmod(p, mode));
const run = async (cmd: string, args: string[], opts: Deno.CommandOptions = {}) => {
  const out = await new Deno.Command(cmd, { args, stdout: "piped", stderr: "piped", ...opts }).output();
  return { code: out.code, out: new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr) };
};

/** A runbook as the package and an installed Io carry it, as a stand-in: it says which tree it is, and starts only where the test lets it. */
const RUNBOOK = `#!/bin/sh
here=$(cd "$(dirname "$0")/.." && pwd)
v=$(cat "$here/VERSION")
case $1 in
start)
  if [ -e "$FAKE/start-wait-$v" ]; then : > "$FAKE/start-waiting"; while [ -e "$FAKE/start-wait-$v" ]; do sleep 0.05; done; fi
  # (as a new Io does at its first start on a box from before it: its settings taken over, its workspace carried)
  if [ -e "$FAKE/rewrites-$v" ]; then
    echo "IO_MODEL_URL='http://127.0.0.1:18888'" > "$2/env"
    echo dsh-acp > "$2/harness"
    mkdir -p "$2/m/sandbox" && : > "$2/m/sandbox/carried.work" && : > "$2/m/sandbox/carried"
  fi
  [ ! -e "$FAKE/fails-$v" ] || { echo "$v would not start"; exit 1; }
  echo "start $v \${3-}" >> "$FAKE/box.log"
  [ $# -le 3 ] || echo "and $(($# - 3)) words more" >> "$FAKE/box.log" ;;
stop) echo "stop $v" >> "$FAKE/box.log" ;;
autostart) echo "autostart $3" >> "$FAKE/autostart.log" ;;
esac
`;

/**
 * The stand-ins. The runtime answers as Io's program would where the installer asks it something (the request for the
 * package, the wall, a setup), or fails where a mark says so; curl gives the package (and waits while a mark says
 * so: two runs at once); bubblewrap says yes unless told otherwise.
 */
const DENO = `#!/bin/sh
[ "$1" != eval ] || exec "$IO_TEST_DENO" "$@"
role=; next=
for a; do
  if [ -n "$next" ]; then role=$a; break; fi
  case $a in */src/main.ts) next=1 ;; esac
done
echo "$role" >> "$FAKE/deno.log"
case $role in
wall)
  # (the check of a machine, --vm, takes as long as a mark of its own says)
  for a; do [ "$a" != --vm ] || [ ! -e "$FAKE/vm-slow" ] || sleep "$(cat "$FAKE/vm-slow")"; done
  # (and fails by another, and says what that mark's file holds)
  for a; do [ "$a" != --vm ] || [ ! -e "$FAKE/vm-fails" ] || { cat "$FAKE/vm-fails"; exit 1; }; done
  [ ! -e "$FAKE/wall-fails" ] ;;
needs) echo "$*" >> "$FAKE/needs.log"; [ ! -e "$FAKE/needs-says" ] || cat "$FAKE/needs-says" ;;
name) printf 'http://127.0.0.1:9\\nmara\\nname=mara&at=1&sig=x\\n' ;;
setup)
  for a; do
    [ "$a" = --update ] || continue
    echo update >> "$FAKE/said.log"
    [ ! -e "$FAKE/update-words-fail" ] || { echo "io setup: the names service did not answer"; exit 1; }
    echo "Cora has no model yet on this computer"
    exit 0
  done
  [ ! -e "$FAKE/setup-fails" ] || { echo "io setup: no"; exit 1; }
  # (the check: Io's own status, 4, for a workspace that a setup which came to nothing left behind, while a mark says
  # so; and, by another mark, only the first time it is asked: somebody connected before what ran was stopped)
  for a; do
    [ "$a" = --check ] || continue
    echo check >> "$FAKE/checks.log"
    [ ! -e "$FAKE/setup-replaces" ] || exit 4
    if [ -e "$FAKE/setup-replaces-once" ]; then
      [ "$(wc -l < "$FAKE/checks.log")" -gt 1 ] || exit 4
      echo "io setup: this computer already has an Io workspace, and this setup note is not the one it was set up with; nothing was changed" >&2
      exit 1
    fi
    exit 0
  done
  m=; next=
  for a; do [ -z "$next" ] || { m=$a; next=; }; [ "$a" != --dir ] || next=1; done
  # (a real setup makes the workspace where there is none: here, where a mark says so, with a mark of its own in it)
  [ ! -e "$FAKE/setup-makes" ] || [ -e "$m" ] || { mkdir -p "$m" && echo made > "$m/box.pub"; }
  [ ! -e "$FAKE/setup-late-fails" ] || { echo "io setup: the names service did not take the box"; exit 1; }
  # (a note that can do no more on this computer, found once the workspace is made: Io's own status for it, 3)
  if [ -e "$FAKE/setup-over" ]; then
    mkdir -p "$m" && : > "$m/box.pub"
    echo "io setup: mara's browser took another computer's answer to its setup note" >&2
    exit 3
  fi
  echo "set up" >> "$FAKE/box.log" ;;
esac
`;
const CURL = `#!/bin/sh
out=; url=; said=
while [ $# -gt 0 ]; do case $1 in -o) out=$2; shift ;; -w) said=$2; shift ;; -H) shift ;; --data-binary) cat > "$FAKE/grant.json"; shift ;; -*) ;; *) url=$1 ;; esac; shift; done
echo "$url" >> "$FAKE/curl.log"
if [ -e "$FAKE/curl-wait" ]; then : > "$FAKE/curl-waiting"; while [ -e "$FAKE/curl-wait" ]; do sleep 0.05; done; fi
# (a relay that says no, where a mark says so: the status the mark holds, and its words as the body)
if [ -e "$FAKE/says" ]; then cp "$FAKE/says-words" "$out"; [ -z "$said" ] || cat "$FAKE/says"; exit 0; fi
case $url in
  */io/*.tgz\\?*) [ -e "$FAKE/io.tgz" ] && cp "$FAKE/io.tgz" "$out" && { [ -z "$said" ] || printf 200; } ;;
  https://github.com/denoland/deno/releases/download/*/deno-*.zip) cp "$FAKE/deno.zip" "$out" ;;
  *) exit 22 ;;
esac
`;
const BWRAP = `#!/bin/sh\n[ ! -e "$FAKE/bwrap-fails" ]\n`;

// Model a Linux host in the same fixture as the runtime and runbook. Redirect the installer's
// absolute probes in the test copy only. Its prerequisite checks and VM startup still run.
async function linuxHost(fake: string, installer: string): Promise<string> {
  await write(`${fake}/bin/uname`, '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; -r) echo 6.12.0 ;; *) exit 1 ;; esac\n', 0o755);
  await write(`${fake}/bin/bwrap`, BWRAP, 0o755);
  // The installer checks these three executables for presence. The fake runtime handles the network and disks.
  for (const name of ["nft", "ip", "mke2fs"]) await write(`${fake}/bin/${name}`, "#!/bin/sh\nexit 1\n", 0o755);
  await write(`${fake}/bin/systemctl`, "#!/bin/sh\nexit 1\n", 0o755); // no user session
  await write(`${fake}/kvm`, "");
  await write(`${fake}/os-release`, "ID=debian\n");
  await write(`${fake}/osrelease`, "6.12.0\n");
  await write(`${fake}/apparmor_restrict_unprivileged_userns`, "1\n");
  return installer.replaceAll(" /dev/kvm ]", ' "$FAKE/kvm" ]')
    .replace("stat -c %G /dev/kvm", 'stat -c %G "$FAKE/kvm"')
    .replace("for d in /usr/sbin /sbin /usr/bin /bin;", 'for d in "$FAKE/bin";')
    .replaceAll("/proc/sys/kernel/", '"$FAKE"/')
    .replace("/etc/os-release", '"$FAKE/os-release"');
}

interface World {
  dir: string;
  fake: string;
  home: string;
  installer: string;
  sha: string;
  env: Record<string, string>;
  /** The installer, run once by this shell, with these variables beside the world's own. */
  install(shell: string, set?: Record<string, string>): Promise<{ code: number; out: string }>;
  start(shell: string, set?: Record<string, string>): Deno.ChildProcess;
  log(name: string): Promise<string[]>;
  /** What the Io folder holds at its top, and the version of the tree at app. */
  top(): Promise<string[]>;
  version(path?: string): Promise<string | undefined>;
  mark(name: string, on?: boolean): Promise<void>;
}

/** A world with an installed Io (the tree "old", running) and a package of the tree "new"; or, `fresh`, no Io at all. */
export async function world(fresh = false): Promise<World> {
  const dir = await Deno.makeTempDir({ prefix: "io-inst-" }), fake = `${dir}/fake`, home = `${dir}/home/.io`;
  for (const d of [`${fake}/bin`, `${fake}/pkg/demo`, `${fake}/pkg/src`, `${fake}/pkg/tools`, `${dir}/home`]) await Deno.mkdir(d, { recursive: true });
  await write(`${fake}/deno`, DENO, 0o755);
  await write(`${fake}/bin/curl`, CURL, 0o755);
  // the package: the tree "new"
  await write(`${fake}/pkg/VERSION`, "new\n");
  await write(`${fake}/pkg/demo/box.sh`, RUNBOOK, 0o755);
  await write(`${fake}/pkg/src/main.ts`, "// the program\n");
  await write(`${fake}/pkg/tools/io-scope`, "", 0o755);
  assert((await run("tar", ["-czf", `${fake}/io.tgz`, "-C", `${fake}/pkg`, "."])).code === 0);
  const sha = (await run("sha256sum", [`${fake}/io.tgz`])).out.split(" ")[0];
  const installer = `${dir}/install.sh`;
  const source = await linuxHost(fake, await Deno.readTextFile(`${repo}/deploy/relay-cf/install.sh.in`));
  await write(installer, source.replaceAll("@IO_SHA256@", sha).replaceAll("@IO_HARNESS@", "echo"), 0o644);
  if (!fresh) {
    // an Io installed earlier, running: the tree "old", and the workspace it serves
    for (const d of [`${home}/app/demo`, `${home}/app/src`, `${home}/m`, `${home}/bin`]) await Deno.mkdir(d, { recursive: true });
    await write(`${home}/app/VERSION`, "old\n");
    await write(`${home}/app/demo/box.sh`, RUNBOOK, 0o755);
    await write(`${home}/app/src/main.ts`, "// the program\n");
    await write(`${home}/m/root.key`, "{}");
  }
  const env = { HOME: `${dir}/home`, PATH: `${fake}/bin:/usr/bin:/bin`, IO_HOME: home, IO_DENO: `${fake}/deno`, IO_TEST_DENO: Deno.execPath(), FAKE: fake };
  const lines = (text: string) => text.split("\n").filter(Boolean);
  return {
    dir,
    fake,
    home,
    installer,
    sha,
    env,
    install: (shell, set = {}) => run(shell, [installer], { env: { ...env, ...set }, clearEnv: true, cwd: dir }),
    start: (shell, set = {}) => new Deno.Command(shell, { args: [installer], env: { ...env, ...set }, clearEnv: true, cwd: dir, stdout: "piped", stderr: "piped" }).spawn(),
    log: async (name) => lines(await Deno.readTextFile(`${fake}/${name}`).catch(() => "")),
    top: async () => (await Array.fromAsync(Deno.readDir(home)).catch(() => [])).map((e) => e.name).sort(),
    version: async (path = "app") => (await Deno.readTextFile(`${home}/${path}/VERSION`).catch(() => undefined))?.trim(),
    mark: async (name, on = true) => on ? await write(`${fake}/${name}`, "") : await Deno.remove(`${fake}/${name}`).catch(() => {}),
  };
}

/** What an Io folder holds once a run is over, whatever happened in it: the installation, its runtime's folder and cache, the workspace, the record of what is installed. Nothing a run staged, kept or fetched, and no lock. */
const SETTLED = ["app", "bin", "deno-cache", "m", "version"];

for (const shell of shells) {
  const sh = shell.split("/").at(-1);

  Deno.test(`installer (${sh}): missing KVM or host tools stop an update before any downloads`, async () => {
    const w = await world();
    try {
      await w.mark("kvm", false);
      const noKvm = await w.install(shell);
      assert(noKvm.code !== 0 && noKvm.out.includes("no /dev/kvm"), noKvm.out);
      await w.mark("kvm");
      await Deno.remove(`${w.fake}/bin/nft`);
      const noNft = await w.install(shell);
      assert(noNft.code !== 0 && noNft.out.includes("nft (nftables)"), noNft.out);
      assertEquals([await w.version(), await w.log("curl.log"), await w.log("box.log")], ["old", [], []]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): verifies the cached runtime and keeps the verified replacement through rollback`, async () => {
    const w = await world();
    const managed = { IO_DENO: "" };
    try {
      // Pin the stand-in ZIP and executable in this copy of the installer. The legacy marker matches
      // the archive, but the file on disk cannot be used, even by the previous runbook during stop.
      const exe = w.home + "/bin/deno", archive = w.fake + "/deno.zip";
      const bytes = zip([{ name: "deno", data: utf8.encode(DENO) }]);
      await Deno.writeFile(archive, bytes);
      const digest = async (file: string) => (await run("sha256sum", [file])).out.split(" ")[0];
      const zipSha = await digest(archive), exeSha = await digest(w.fake + "/deno");
      const script = (await Deno.readTextFile(w.installer)).replaceAll(/DENO_SHA256=[0-9a-f]{64}/g, "DENO_SHA256=" + zipSha)
        .replaceAll(/DENO_EXE_SHA256=[0-9a-f]{64}/g, "DENO_EXE_SHA256=" + exeSha);
      await write(w.installer, script);
      await write(exe, '#!/bin/sh\n: > "$FAKE/unverified"\nexit 1\n', 0o755);
      await write(exe + ".sha256", zipSha + "\n");
      await write(w.home + "/app/demo/box.sh", RUNBOOK.replace("case $1 in", '"$DENO" probe\ncase $1 in'), 0o755);
      await w.mark("fails-new");
      const rolled = await w.install(shell, managed);
      assert(rolled.code !== 0 && rolled.out.includes("is running again"), rolled.out);
      assertEquals([await w.version(), await digest(exe)], ["old", exeSha]);
      assert(!existsSync(w.fake + "/unverified"));
      await w.mark("fails-new", false);
      await Deno.remove(archive);
      await Deno.remove(exe + ".sha256");
      const cached = await w.install(shell, managed);
      assertEquals(cached.code, 0, cached.out);
      assertEquals((await w.log("curl.log")).filter((u) => u.endsWith(".zip")).length, 1);

      await Deno.remove(exe);
      await write(archive, "not the pinned archive");
      const wrongArchive = await w.install(shell, managed);
      assert(wrongArchive.code !== 0 && wrongArchive.out.includes("its checksum differs"), wrongArchive.out);
      await Deno.writeFile(archive, bytes);
      await write(w.installer, script.replaceAll(exeSha, "0".repeat(64)));
      const wrongExe = await w.install(shell, managed);
      assert(wrongExe.code !== 0 && wrongExe.out.includes("unpacked runtime") && wrongExe.out.includes("its checksum differs"), wrongExe.out);
      assert(!existsSync(exe));
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): an update puts the new tree in the old one's place, starts it, and leaves nothing of the run behind`, async () => {
    const w = await world();
    try {
      const r = await w.install(shell);
      assertEquals(r.code, 0, r.out);
      assertEquals([await w.version(), await w.top()], ["new", SETTLED]);
      assertEquals(await w.log("box.log"), ["stop old", "start new "]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): Io's package is asked for by the hash the installer names; where the relay says no, what it said is said (its printable characters), then what that means, and nothing is changed`, async () => {
    const w = await world();
    try {
      const sha = (await run("sha256sum", [`${w.fake}/io.tgz`])).out.split(" ")[0];
      // a package the service retired, or does not have: the relay's words say why and what to do
      await write(`${w.fake}/says`, "410");
      await write(`${w.fake}/says-words`, "This Io comes from an Io extension that is out of date: the package it asks for was retired: a fault.\nAdd Io's extension anew from https://io.example/extension/, then make a new setup note in it.\n\x1b]0;a title\x07and \x1b[31mmore\n");
      let r = await w.install(shell);
      assert(r.code !== 0 && (await w.log("curl.log")).at(-1)?.startsWith(`http://127.0.0.1:9/io/${sha}.tgz?name=mara`), `${r.out} ${await w.log("curl.log")}`);
      assertEquals(r.out.split("\n").filter((l) => l.startsWith("io: ")).slice(-4), [
        "io: This Io comes from an Io extension that is out of date: the package it asks for was retired: a fault.",
        "io: Add Io's extension anew from https://io.example/extension/, then make a new setup note in it.",
        "io: ]0;a titleand [31mmore",
        "io: nothing was changed",
      ]);
      assert(!r.out.includes("\x1b") && !r.out.includes("would not give"), r.out);
      assertEquals([await w.version(), await w.top(), await w.log("box.log")], ["old", SETTLED.filter((n) => n !== "version"), []]);
      // a refusal of this run's own (its handoff, its name): the relay's words, and the question as before
      await write(`${w.fake}/says`, "403");
      await write(`${w.fake}/says-words`, "no setup under way for that name, or not its handoff");
      r = await w.install(shell);
      assertEquals(r.out.split("\n").filter((l) => l.startsWith("io: ")).slice(-2), ["io: no setup under way for that name, or not its handoff", "io: http://127.0.0.1:9 would not give Io's package: is this computer's name still its own? Nothing was changed"]);
      // and the run goes on as before once the relay gives it
      await w.mark("says", false);
      r = await w.install(shell);
      assertEquals([r.code, await w.version()], [0, "new"], r.out);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): io start, stop and restart go through the unit while the unit runs Io, and an Io that runs outside it is stopped by the runbook and handed to it`, async () => {
    const w = await world();
    try {
      assertEquals((await w.install(shell)).code, 0);
      // the person's systemd, as a stand-in: the unit is there, and runs where the test says so
      await write(`${w.fake}/bin/systemctl`, '#!/bin/sh\necho "systemctl $*" >> "$FAKE/systemctl.log"\ncase "$*" in *is-active*) [ -e "$FAKE/active" ] ;; esac\n', 0o755);
      await write(`${w.home}/autostart`, "systemd linger\n");
      const io = (what: string) => run(shell, [`${w.home}/bin/io`, what], { env: w.env, clearEnv: true });
      const fresh = async () => (await Deno.remove(`${w.fake}/box.log`).catch(() => {}), await Deno.remove(`${w.fake}/systemctl.log`).catch(() => {}));
      // the unit does not run Io (the installer started it): a stop is the runbook's own
      await fresh();
      await io("stop");
      assertEquals([await w.log("box.log"), (await w.log("systemctl.log")).filter((l) => !l.includes(" cat ") && !l.includes("is-active"))], [["stop new"], []]);
      // a restart, or a start: stopped by the runbook, and started by the unit
      await fresh();
      await io("restart");
      assertEquals([await w.log("box.log"), (await w.log("systemctl.log")).at(-1)], [["stop new"], "systemctl --user start io.service"]);
      // the unit runs it: through the unit alone
      await w.mark("active");
      await fresh();
      await io("stop");
      await io("restart");
      assertEquals([await w.log("box.log"), (await w.log("systemctl.log")).filter((l) => !l.includes(" cat ") && !l.includes("is-active"))], [[], ["systemctl --user stop io.service", "systemctl --user restart io.service"]]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a run whose checks fail leaves the installed Io as it was and running, and nothing of its own; the next run updates as if it had not been`, async () => {
    const w = await world();
    try {
      await w.mark("wall-fails");
      const failed = await w.install(shell);
      assert(failed.code !== 0 && failed.out.includes("nothing was changed"), failed.out);
      assertEquals([await w.version(), await w.top(), await w.log("box.log")], ["old", SETTLED.filter((n) => n !== "version"), []]);
      await w.mark("wall-fails", false);
      const r = await w.install(shell);
      assertEquals(r.code, 0, r.out);
      assertEquals([await w.version(), await w.top()], ["new", SETTLED]);
      assertEquals(await w.log("box.log"), ["stop old", "start new "]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a new tree that does not start is taken away, and the very tree that ran before is put back and started, also after a run that failed its checks`, async () => {
    for (const before of [false, true]) {
      const w = await world();
      try {
        if (before) {
          // (the review's case: a run that failed its checks went before this one)
          await w.mark("wall-fails");
          assert((await w.install(shell)).code !== 0);
          await w.mark("wall-fails", false);
        }
        const inode = (await Deno.stat(`${w.home}/app`)).ino;
        await w.mark("fails-new");
        const r = await w.install(shell);
        assert(r.code !== 0 && r.out.includes("putting back the Io that was here") && r.out.includes("is running again"), r.out);
        assertEquals([await w.version(), await w.version("app/app"), (await Deno.stat(`${w.home}/app`)).ino], ["old", undefined, inode], `the tree put back is the one that ran (${before})`);
        assertEquals(await w.top(), SETTLED.filter((n) => n !== "version"));
        assertEquals(await w.log("box.log"), ["stop old", "stop new", "start old "]);
      } finally {
        await Deno.remove(w.dir, { recursive: true });
      }
    }
  });

  Deno.test(`installer (${sh}): before it puts an earlier Io back it asks the Io it takes away what the box's records need by now, against what the earlier one reads, and says what it found; it puts the earlier one back all the same (SPEC §10)`, async () => {
    const w = await world();
    try {
      await w.mark("fails-new");
      const quiet = await w.install(shell);
      assert(quiet.code !== 0 && quiet.out.includes("is running again"), quiet.out);
      // asked once, of the Io that is taken away, for this box and against the tree that was kept
      const asked = await w.log("needs.log");
      assertEquals(asked.length, 1);
      assert(/\/app\/src\/main\.ts needs --dir \S+\/\.io\/m --app-dir \S+\/install\.\S{8}\/old$/.test(asked[0]), asked[0]);
      assert(!quiet.out.includes("will not start"), "nothing is said where the earlier Io reads what the box holds");
      // the box's records are later than the earlier Io reads: said, before the earlier one is started
      await write(`${w.fake}/needs-says`, "The Io that is put back reads version 1 and rules 4, and this box's vault is version 5 and its records follow rules 5: it will not start on them. Run the installer again to bring the later Io back; nothing of the box was changed.\n");
      const told = await w.install(shell), at = (t: string) => told.out.indexOf(t);
      assert(told.code !== 0 && at("putting back the Io that was here") >= 0 && at("this box's vault is version 5 and its records follow rules 5") > at("putting back the Io that was here"), told.out);
      assert(at("is running again") > at("will not start on them"), told.out);
      assertEquals([await w.version(), (await w.log("needs.log")).length], ["old", 2]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): two runs at once: one is told another is at work and touches nothing; the other updates`, async () => {
    const w = await world();
    try {
      await w.mark("curl-wait");
      const first = w.start(shell);
      for (let i = 0; i < 200 && !existsSync(`${w.fake}/curl-waiting`); i++) await new Promise((r) => setTimeout(r, 50));
      assert(existsSync(`${w.fake}/curl-waiting`), "the first run waits in its fetch");
      const second = await w.install(shell);
      assert(second.code !== 0 && second.out.includes("another installer is at work"), second.out);
      await w.mark("curl-wait", false);
      const out = await first.output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr));
      assertEquals([await w.version(), await w.top()], ["new", SETTLED]);
      assertEquals(await w.log("box.log"), ["stop old", "start new "]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a new tree that changed what the box runs with at its start and then did not come up: the settings are put back as they were, what it carried is carried again next time, and it is not said that nothing was changed`, async () => {
    for (const machine of [false, true]) {
      const w = await world();
      try {
        // a box from before its machine (or, `machine`, one that has its machine already, with what was carried into it)
        await Deno.mkdir(`${w.home}/m/sandbox/work`, { recursive: true });
        if (machine) for (const f of ["disk.raw", "carried", "carried.work"]) await Deno.writeTextFile(`${w.home}/m/sandbox/${f}`, "");
        await write(`${w.home}/env`, "IO_MODEL_HOURLY='60'\nIO_NAME='Cora'\n");
        await write(`${w.home}/harness`, "acp\n");
        await w.mark("rewrites-new");
        await w.mark("fails-new");
        const r = await w.install(shell);
        assert(r.code !== 0 && r.out.includes("is running again") && !r.out.includes("nothing else was changed"), r.out);
        assert(r.out.includes("settings as they were") && r.out.includes("files where they were"), r.out);
        assertEquals([await w.version(), await Deno.readTextFile(`${w.home}/env`), await Deno.readTextFile(`${w.home}/harness`)], ["old", "IO_MODEL_HOURLY='60'\nIO_NAME='Cora'\n", "acp\n"]);
        const marks = (await Array.fromAsync(Deno.readDir(`${w.home}/m/sandbox`))).map((e) => e.name).filter((n) => n.startsWith("carried")).sort();
        assertEquals(marks, machine ? ["carried", "carried.work"] : [], "what a box that had no machine before carried is carried again; a machine's own marks are its own");
        assertEquals(await w.top(), [...SETTLED.filter((n) => n !== "version"), "env", "harness"].sort());
        // ...and the next update goes as if that one had not been
        await w.mark("fails-new", false);
        const again = await w.install(shell);
        assertEquals([again.code, await w.version()], [0, "new"], again.out);
      } finally {
        await Deno.remove(w.dir, { recursive: true });
      }
    }
  });

  Deno.test(`installer (${sh}): an update says last what a setup says last (the model the agent has, or that it has none), and is done even if those words cannot be had`, async () => {
    const w = await world();
    try {
      const r = await w.install(shell);
      assert(r.code === 0 && r.out.trimEnd().endsWith("Done. Io is updated and running.") && r.out.includes("Cora has no model yet"), r.out);
      assertEquals(await w.log("said.log"), ["update"]);
      await w.mark("update-words-fail");
      const quiet = await w.install(shell);
      assertEquals([quiet.code, await w.version(), await w.log("box.log")], [0, "new", ["stop old", "start new ", "stop new", "start new "]], quiet.out);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a signal that comes while the Io that ran is being put back does not stop that: it is started, and the run leaves nothing behind`, async () => {
    const w = await world();
    try {
      await w.mark("fails-new");
      await w.mark("start-wait-old"); // (the Io put back takes a while to start: the person presses Ctrl-C again)
      const run = w.start(shell);
      await waitFor(`${w.fake}/start-waiting`);
      run.kill("SIGINT");
      await new Promise((r) => setTimeout(r, 300));
      await w.mark("start-wait-old", false);
      const out = await run.output(), said = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
      assert(out.code !== 0 && said.includes("is running again"), said);
      assertEquals([await w.version(), await w.top(), await w.log("box.log")], ["old", SETTLED.filter((n) => n !== "version"), ["stop old", "stop new", "start old "]]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a run that died while it was putting the Io that ran back: the next run puts it back first, with what the box was run with, and not the new one's`, async () => {
    const w = await world();
    try {
      // what such a run leaves: the Io that ran and the box's settings as they were, kept in its folder; nothing at
      // app; and what the new Io had made of the settings and marked as carried, in place
      const left = `${w.home}/install.dead0001`;
      await Deno.mkdir(left);
      await Deno.rename(`${w.home}/app`, `${left}/old`);
      await write(`${left}/kept-env`, "IO_MODEL_HOURLY='60'\n");
      await write(`${left}/kept-harness`, "acp\n");
      await write(`${left}/no-machine`, "");
      await write(`${w.home}/env`, "IO_MODEL_URL='http://127.0.0.1:18888'\n");
      await write(`${w.home}/harness`, "dsh-acp\n");
      await Deno.mkdir(`${w.home}/m/sandbox`, { recursive: true });
      await write(`${w.home}/m/sandbox/carried.work`, "");
      // (the next run is an update whose new tree does not start either: what it puts back is what it found, which
      // is what the run before had kept)
      await w.mark("fails-new");
      const r = await w.install(shell);
      assert(r.code !== 0 && r.out.includes("is running again"), r.out);
      assertEquals([await w.version(), await Deno.readTextFile(`${w.home}/env`), await Deno.readTextFile(`${w.home}/harness`)], ["old", "IO_MODEL_HOURLY='60'\n", "acp\n"]);
      assert(!await there(`${w.home}/m/sandbox/carried.work`) && !await there(left), "the marks of what the new one carried are gone, and the dead run's folder");
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });
}

/** A setup note as the app makes it, for the name mara at a service on this computer. */
export async function aLink(): Promise<string> {
  return await setupLink("http://127.0.0.1:9", "Firefox on Linux");
}
const waitFor = async (path: string) => {
  for (let i = 0; i < 300 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 50));
  assert(existsSync(path), `waited for ${path}`);
};
const there = (p: string) => Deno.lstat(p).then(() => true, () => false);

for (const shell of shells) {
  const sh = shell.split("/").at(-1);

  Deno.test(`installer (${sh}): a new workspace starts by itself after a restart whichever way its link came (in a file, as the app's line gives it, or in the environment), and so does a name recovered; told IO_AUTOSTART=0 it does not, and says how Io is started; an update changes nothing`, async () => {
    for (const how of ["file", "environment", "recovery", "told 0"]) {
      const w = await world(true), file = `${w.dir}/home/.io-setup-link`;
      try {
        await write(file, await aLink());
        const set: Record<string, string> = how === "environment" ? { IO_LINK: await aLink() }
          : how === "recovery" ? { IO_RECOVER: "mara", IO_RELAY: "https://io.example/relay" }
          : { IO_LINK_FILE: file, ...(how === "told 0" ? { IO_AUTOSTART: "0" } : {}) };
        const r = await w.install(shell, set);
        assertEquals(r.code, 0, `${how}: ${r.out}`);
        assertEquals(await w.log("autostart.log"), [how === "told 0" ? "autostart off" : "autostart on"], `${how}: ${r.out}`);
        if (how === "told 0") assert(r.out.includes(`start Io again with ${w.home}/bin/io start`), r.out);
        // (a run that set a workspace up ends with one line: where to go now)
        if (how !== "recovery") assert(/\n\nDone\. Open Io in your browser: the Io extension(, or https:\/\/mara\.[a-z0-9.-]+)?$/.test(r.out.trimEnd()), `${how}: ${r.out}`);
      } finally {
        await Deno.remove(w.dir, { recursive: true });
      }
    }
    const u = await world();
    try {
      assertEquals([(await u.install(shell)).code, await u.log("autostart.log")], [0, []]);
    } finally {
      await Deno.remove(u.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): at a terminal and given no link, it asks for the setup link, takes the paste without showing it, checks it as it checks a file's, and goes on; with no terminal and no link it says plainly what it needs, and installs nothing`, async () => {
    const script = ["/usr/bin/script", "/bin/script"].find((p) => existsSync(p));
    const w = await world(true), link = await aLink(), enc = new TextEncoder(), dec = new TextDecoder();
    try {
      if (script) {
        // (`script` gives the installer a terminal of its own, as a person's is; what it shows there comes back here)
        const p = new Deno.Command(script, { args: ["-qec", `${shell} ${w.installer}`, "/dev/null"], env: w.env, clearEnv: true, cwd: w.dir, stdin: "piped", stdout: "piped", stderr: "piped" }).spawn();
        const reader = p.stdout.getReader(), writer = p.stdin.getWriter();
        let out = "";
        const more = async () => {
          const { value, done } = await reader.read();
          if (!done) out += dec.decode(value);
          return !done;
        };
        while (!out.includes("paste it") && await more());
        assert(out.includes("the setup note"), `it asks for the note: ${out}`);
        // (pasted, and Enter, as a terminal sends them)
        await writer.write(enc.encode(` ${link} \r`));
        while (await more());
        await writer.close().catch(() => {});
        const { code } = await p.status;
        assertEquals(code, 0, out);
        assert(!out.includes(link) && !out.includes(link.slice(20, 60)), `the link is not shown: ${out}`);
        assertEquals([await w.log("box.log"), await w.log("autostart.log")], [["set up"], ["autostart on"]], out);
      } else console.log("  (no `script` here to give the installer a terminal: that half not run)");
      // with no terminal to ask at and no link, it says what it needs, and nothing is installed
      const v = await world(true);
      try {
        const r = await run(shell, [v.installer], { env: v.env, clearEnv: true, cwd: v.dir, stdin: "null" });
        assert(r.code !== 0 && r.out.includes("run this at a terminal") && r.out.includes("IO_LINK_FILE") && r.out.includes("nothing was installed"), r.out);
        assert(!await there(v.home) && (await v.log("curl.log")).length === 0, "nothing was made, and nothing fetched");
      } finally {
        await Deno.remove(v.dir, { recursive: true });
      }
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a recipe named by its path is one word, whatever is in it, and the path is taken from where the installer was run`, async () => {
    const w = await world();
    try {
      await Deno.mkdir(`${w.dir}/my tools`);
      await write(`${w.dir}/my tools/recipe *.sh`, "# io-protocol: echo\n");
      // (run from the world's own folder, where the path leads to it; the runbook runs from Io's own)
      const r = await w.install(shell, { IO_HARNESS: "my tools/recipe *.sh" });
      assertEquals(r.code, 0, r.out);
      assertEquals(await w.log("box.log"), ["stop old", `start new ${w.dir}/my tools/recipe *.sh`]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): what a run that died left is taken away first, and the Io it had taken away is put back; what an earlier installer left too`, async () => {
    const w = await world();
    try {
      // a run that died between taking the Io that ran away and putting the new one in its place; and the earlier
      // installer's staging, and a folder it kept of an Io that failed
      await Deno.mkdir(`${w.home}/install.AbCdEf12/new`, { recursive: true });
      await Deno.rename(`${w.home}/app`, `${w.home}/install.AbCdEf12/old`);
      const inode = (await Deno.stat(`${w.home}/install.AbCdEf12/old`)).ino;
      await Deno.mkdir(`${w.home}/app.new/app`, { recursive: true });
      await Deno.mkdir(`${w.home}/app.failed.123`);
      await w.mark("wall-fails");
      const r = await w.install(shell);
      assert(r.code !== 0, r.out);
      assertEquals([await w.version(), (await Deno.stat(`${w.home}/app`)).ino, await w.top()], ["old", inode, ["app", "bin", "deno-cache", "m"]]);
      await w.mark("wall-fails", false);
      assertEquals((await w.install(shell)).code, 0);
      assertEquals([await w.version(), await w.top()], ["new", SETTLED]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): while a workspace is started once to see that it works, the installer says so when 20 s have passed, once; of a check that is done sooner it says nothing, and nothing of its waiting is left running`, async () => {
    const WAITING = "io: checking that Cora's workspace starts on this computer: this can take a few minutes";
    const w = await world();
    try {
      // a check that takes a moment: not spoken of, and the run is over when the installer is (a program left
      // waiting would hold its output open for its 20 s)
      let began = Date.now();
      const quick = await w.install(shell);
      assertEquals(quick.code, 0, quick.out);
      assert(!quick.out.includes("checking that Cora's workspace starts") && Date.now() - began < 15_000, `${Date.now() - began} ms: ${quick.out}`);
      // one that takes 22 s: said once, after the first 20, and before what comes after the check
      await write(`${w.fake}/vm-slow`, "22\n");
      began = Date.now();
      const slow = await w.install(shell);
      assertEquals(slow.code, 0, slow.out);
      assertEquals(slow.out.split("\n").filter((l) => l === WAITING).length, 1, slow.out);
      assert(Date.now() - began >= 22_000 && Date.now() - began < 40_000, `${Date.now() - began} ms`);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a machine that does not answer the check is said with the end of what the check said, and the whole is kept in a file it names, outside Io's own folder`, async () => {
    const w = await world(true);
    try {
      // what `io wall --vm` says of such a machine: what it found, its monitor's words, the last of its console, the sentence
      const said = [
        "this computer can run a workspace's machine, and you may start one",
        "the machine's console, the last of it:",
        ...Array.from({ length: 40 }, (_, i) => `  [  ${i}.000000] a line of the console, ${i}`),
        "io wall: a machine was started and did not answer within five minutes; its console's last lines:",
        "  [  39.000000] a line of the console, 39",
      ].join("\n") + "\n";
      await write(`${w.fake}/vm-fails`, said);
      await Deno.mkdir(`${w.dir}/tmp`);
      const r = await w.install(shell, { IO_LINK: await aLink(), TMPDIR: `${w.dir}/tmp` });
      assert(r.code !== 0 && r.out.includes("a workspace cannot be started on this computer yet") && r.out.includes("nothing was changed"), r.out);
      // the end of it is shown: the sentence, and the console's last line
      assert(r.out.includes("did not answer within five minutes") && r.out.includes("a line of the console, 39") && !r.out.includes("a line of the console, 5\n"), r.out);
      // and all of it is kept, in a file the installer names, which is not in Io's folder (that one is not left behind)
      const named = r.out.match(/kept in ([^\s)]+)/)?.[1] ?? "";
      assert(named.startsWith(`${w.dir}/tmp/`), r.out);
      assertEquals(await Deno.readTextFile(named), said);
      assertEquals((await Deno.stat(named)).mode! & 0o777, 0o600);
      assert(!await there(w.home), `${w.home} is not there`);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a run that made the Io folder and fails before anything is in place leaves no folder behind; one stopped by a signal after the swap puts the Io that ran back`, async () => {
    const w = await world(true);
    try {
      await w.mark("wall-fails");
      const r = await w.install(shell, { IO_LINK: await aLink() });
      assert(r.code !== 0 && r.out.includes("nothing was changed"), r.out);
      assert(!await there(w.home), `${w.home} is not there`);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
    const v = await world();
    try {
      await v.mark("start-wait-new");
      const run = v.start(shell);
      await waitFor(`${v.fake}/start-waiting`);
      run.kill("SIGTERM");
      await v.mark("start-wait-new", false);
      const out = await run.output(), said = new TextDecoder().decode(out.stdout);
      assert(out.code !== 0 && said.includes("putting back the Io that was here"), said);
      assertEquals([await v.version(), await v.top()], ["old", ["app", "bin", "deno-cache", "m"]]);
      assertEquals(await v.log("box.log"), ["stop old", "start new ", "stop new", "start old "]);
    } finally {
      await Deno.remove(v.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a setup note that can do no more here (Io ends with 3): the workspace this very run made for it is taken away again, with all else the run put into a folder it made, and the note is not given back; a folder that was there keeps what was in it; a workspace from an earlier run stays, and is said to be in the way`, async () => {
    // in a folder the run made itself: the computer is as it was, and nothing asks for another run
    const w = await world(true), file = `${w.dir}/home/.io-setup-link`;
    try {
      await write(file, await aLink() + "\n");
      await w.mark("setup-over");
      const r = await w.install(shell, { IO_LINK_FILE: file });
      assertEquals(r.code, 3, r.out);
      assert(r.out.includes("took another computer's answer") && r.out.includes("that setup note can do no more here, and the workspace this run made for it was taken away again"), r.out);
      assert(!r.out.includes("run this again") && !r.out.includes("for the next run"), r.out);
      assertEquals([await there(w.home), await there(file), await w.log("box.log")], [false, false, ["stop new"]]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
    // in a folder that was there before, with no workspace in it: the workspace goes, the folder and what was in it stay
    const x = await world(true);
    try {
      await Deno.mkdir(x.home, { recursive: true });
      await write(`${x.home}/mine`, "kept\n");
      await x.mark("setup-over");
      const r = await x.install(shell, { IO_LINK: await aLink() });
      assertEquals(r.code, 3, r.out);
      const top = await x.top();
      assert(top.includes("mine") && !top.includes("m") && !top.includes("installing"), top.join(" "));
    } finally {
      await Deno.remove(x.dir, { recursive: true });
    }
    // where an Io and its workspace were here before the run: put back and started, the workspace kept, and said to be in the way
    const v = await world();
    try {
      await v.mark("setup-over");
      const r = await v.install(shell, { IO_LINK: await aLink() });
      assertEquals(r.code, 3, r.out);
      assert(r.out.includes("putting back the Io that was here") && r.out.includes("a new note's setup takes it away and makes its own, unless somebody connected to it") && r.out.includes("bin/io uninstall"), r.out);
      assertEquals([await v.version(), (await v.top()).includes("m"), await there(`${v.home}/m/root.key`)], ["old", true, true]);
    } finally {
      await Deno.remove(v.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a workspace that a setup which came to nothing left behind (Io's check ends with 4) is taken away for the new note once what ran on it is stopped and Io says so again, with the Io that ran it and its settings, and said; from there the run is one on a computer that had no workspace; somebody who connected meanwhile, or a process that did not end, keeps it`, async () => {
    // the workspace of an earlier setup, with what it was run with and what it said
    const left = async () => {
      const w = await world();
      await write(`${w.home}/m/setup.json`, JSON.stringify({ name: "mara-old", names: "http://127.0.0.1:9" }, null, 1));
      await write(`${w.home}/env`, "IO_MODEL_URL='http://127.0.0.1:18888'\n");
      await write(`${w.home}/harness`, "dsh\n");
      for (const f of ["door.log", "door.log.1", "box.log", "box.log.1"]) await write(`${w.home}/${f}`, "said\n");
      await write(`${w.home}/mine`, "kept\n");
      return w;
    };
    const gone = "was left by an earlier setup (of mara-old) that came to nothing: nobody ever connected to it, and its setup note can do no more. It was taken away, with its settings, and a new one is made for this note";
    // taken away, and a new one made: the old one's key, settings and words are gone, and nothing of the run is left
    const w = await left();
    try {
      await w.mark("setup-replaces");
      await w.mark("setup-makes");
      const r = await w.install(shell, { IO_LINK: await aLink() });
      assertEquals(r.code, 0, r.out);
      assert(r.out.includes(gone) && !r.out.includes("putting back"), r.out);
      assertEquals(await w.log("checks.log"), ["check", "check"]); // (asked before anything was touched, and again when what ran was stopped)
      assertEquals([await w.version(), await w.top()], ["new", [...SETTLED, "mine"].sort()]);
      assertEquals([await there(`${w.home}/m/root.key`), (await Deno.readTextFile(`${w.home}/m/box.pub`)).trim()], [false, "made"]);
      assertEquals(await w.log("box.log"), ["stop old", "set up"]);
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
    // the new note can do no more either (3): what this run made for it goes again, and no Io is put back or started
    const x = await left();
    try {
      await x.mark("setup-replaces");
      await x.mark("setup-over");
      const r = await x.install(shell, { IO_LINK: await aLink() });
      assertEquals(r.code, 3, r.out);
      assert(r.out.includes(gone) && r.out.includes("the workspace this run made for it was taken away again; nothing is running") && !r.out.includes("putting back"), r.out);
      const top = await x.top();
      assert(!top.includes("m") && !top.includes("installing") && !top.some((n) => n.startsWith("install.")) && top.includes("mine"), top.join(" "));
      assertEquals([await x.version(), await x.log("box.log")], ["new", ["stop old", "stop new"]]);
    } finally {
      await Deno.remove(x.dir, { recursive: true });
    }
    // a run that fails after the workspace was taken away, in another way: nothing runs, and it asks for another run
    const y = await left();
    try {
      await y.mark("setup-replaces");
      await y.mark("setup-late-fails");
      const r = await y.install(shell, { IO_LINK: await aLink() });
      assertEquals(r.code, 1, r.out);
      assert(r.out.includes(gone) && r.out.includes("nothing is running: when it is put right, run this again") && !r.out.includes("putting back"), r.out);
      assertEquals([await y.version(), await there(`${y.home}/m/root.key`), await there(`${y.home}/env`), await y.log("box.log")], ["new", false, false, ["stop old", "stop new"]]);
    } finally {
      await Deno.remove(y.dir, { recursive: true });
    }
    // somebody connected between the first check and the stop: Io says no the second time, nothing is taken away, and
    // the Io that ran is started again on its workspace, with everything as it was
    const v = await left();
    try {
      await v.mark("setup-replaces-once");
      const r = await v.install(shell, { IO_LINK: await aLink() });
      assertEquals(r.code, 1, r.out);
      assert(r.out.includes("not the one it was set up with") && r.out.includes("the Io that was here before is running again; nothing else was changed") && !r.out.includes("taken away"), r.out);
      assertEquals([await v.version(), await there(`${v.home}/m/root.key`), (await Deno.readTextFile(`${v.home}/env`)).trim(), (await Deno.readTextFile(`${v.home}/harness`)).trim()],
        ["old", true, "IO_MODEL_URL='http://127.0.0.1:18888'", "dsh"]);
      assertEquals([await v.log("box.log"), await there(`${v.home}/door.log.1`), (await v.top()).some((n) => n.startsWith("install"))], [["stop old", "stop old", "start old "], true, false]);
    } finally {
      await Deno.remove(v.dir, { recursive: true });
    }
    // what ran on it did not end (the runbook's stop left a process's number): nothing is taken away
    const u = await left();
    try {
      await u.mark("setup-replaces");
      await write(`${u.home}/door.pid`, "4194000\n");
      const r = await u.install(shell, { IO_LINK: await aLink() });
      assertEquals(r.code, 1, r.out);
      assert(r.out.includes("has not ended") && r.out.includes("nothing was taken away") && !r.out.includes("It was taken away"), r.out);
      assertEquals([await u.version(), await there(`${u.home}/m/root.key`), await there(`${u.home}/env`)], ["old", true, true]);
    } finally {
      await Deno.remove(u.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): a directory, symlink, exposed note or another user's file is rejected before anything moves`, async () => {
    const w = await world(true), file = `${w.dir}/home/note`;
    try {
      await write(`${w.fake}/bin/mv`, '#!/bin/sh\necho moved >> "$FAKE/moves"\nexec /bin/mv "$@"\n', 0o755);
      await Deno.mkdir(file);
      await write(`${file}/mine`, "keep me");
      await Deno.symlink(`${file}/mine`, `${file}/symlink`);
      await write(`${file}/open`, "keep me too", 0o644);
      for (const path of [file, `${file}/symlink`, `${file}/open`]) {
        const r = await w.install(shell, { IO_LINK_FILE: path });
        assert(r.code !== 0 && r.out.includes("is not a file of yours"), r.out);
      }
      // Simulate a different owner without needing privileges to change the real file's uid.
      await write(`${w.fake}/bin/id`, `#!/bin/sh\necho ${(await Deno.stat(file)).uid! + 1}\n`, 0o755);
      const foreign = await w.install(shell, { IO_LINK_FILE: `${file}/mine` });
      assert(foreign.code !== 0 && foreign.out.includes("is not a file of yours"), foreign.out);
      assertEquals(await Deno.readTextFile(`${file}/mine`), "keep me");
      assertEquals(await w.log("moves"), []);
      assert(!await there(w.home));
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): if restoring the original note fails, even the next run keeps it`, async () => {
    const w = await world(true), file = `${w.dir}/home/note`;
    try {
      await write(file, "malformed input");
      await write(`${w.fake}/bin/ln`, "#!/bin/sh\nexit 1\n", 0o755);
      const failed = await w.install(shell, { IO_LINK_FILE: file });
      const kept = failed.out.match(/the original setup note is kept in (.+)/)?.[1];
      assert(failed.code !== 0 && kept, failed.out);
      assertEquals(await Deno.readTextFile(kept), "malformed input");
      const next = await w.install(shell, { IO_LINK: await aLink() });
      assertEquals(next.code, 0, next.out);
      assertEquals(await Deno.readTextFile(kept), "malformed input");
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });

  Deno.test(`installer (${sh}): the link's file is taken before it is read, removed when it has done its work, and given back when the run fails; a link saved anew meanwhile is the person's`, async () => {
    const w = await world(true), file = `${w.dir}/home/.io-setup-link`, link = await aLink();
    try {
      // saved anew while the installer runs (it waits in its fetch): the new one stays, whatever becomes of the run
      await write(file, link + "\n");
      await w.mark("curl-wait");
      const run = w.start(shell, { IO_LINK_FILE: file });
      await waitFor(`${w.fake}/curl-waiting`);
      assert(!await there(file), "the file was taken into the run's own folder");
      await write(file, "a link saved anew\n");
      await w.mark("curl-wait", false);
      const out = await run.output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr));
      assertEquals([await Deno.readTextFile(file), await w.log("box.log")], ["a link saved anew\n", ["set up"]]);
      // a run that fails after the link was taken gives it back where it was...
      await Deno.remove(file);
      await Deno.remove(w.home, { recursive: true });
      await write(file, link);
      await w.mark("setup-late-fails");
      const failed = await w.install(shell, { IO_LINK_FILE: file });
      assert(failed.code !== 0 && failed.out.includes(`the setup note is back in ${file}`), failed.out);
      assertEquals([await Deno.readTextFile(file), (await Deno.stat(file)).mode! & 0o777], [link, 0o600]);
      // ...unless something has been put under its name since
      await w.mark("curl-waiting", false);
      await w.mark("curl-wait");
      const late = w.start(shell, { IO_LINK_FILE: file });
      await waitFor(`${w.fake}/curl-waiting`);
      await write(file, "a link saved anew\n");
      await w.mark("curl-wait", false);
      const later = await late.output();
      const kept = new TextDecoder().decode(later.stdout).match(/the original setup note is kept in (.+)/)?.[1];
      assert(later.code !== 0 && kept, "it failed and kept the original note");
      assertEquals(await Deno.readTextFile(kept), link);
      assertEquals(await Deno.readTextFile(file), "a link saved anew\n");
      await w.mark("setup-late-fails", false);
      // a file others can read is no place for it: refused and left in place
      await write(file, link, 0o644);
      const open = await w.install(shell, { IO_LINK_FILE: file });
      assert(open.code !== 0 && open.out.includes("is not a file of yours that only you can read"), open.out);
      assertEquals([await Deno.readTextFile(file), (await Deno.stat(file)).mode! & 0o777], [link, 0o644]);
      // nor a link to one
      await Deno.remove(file);
      await write(`${w.dir}/elsewhere`, link);
      await Deno.symlink(`${w.dir}/elsewhere`, file);
      const linked = await w.install(shell, { IO_LINK_FILE: file });
      assert(linked.code !== 0 && linked.out.includes("is not a file of yours"), linked.out);
      assert((await Deno.lstat(file)).isSymlink, "left as it was");
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
    // a file on another file system cannot be taken in one step: refused, in words that say where to put it
    // (the repository's own scratch folder, where the system's temporary folder is on another file system, as it often is)
    const v = await world(true), other = `${repo}test/scratch`;
    await Deno.mkdir(other, { recursive: true });
    try {
      if ((await Deno.stat(other)).dev === (await Deno.stat(v.dir)).dev) return;
      const file = await Deno.makeTempFile({ dir: other });
      await Deno.chmod(file, 0o600);
      await Deno.writeTextFile(file, await aLink());
      const r = await v.install(shell, { IO_LINK_FILE: file });
      await Deno.remove(file).catch(() => {});
      assert(r.code !== 0 && r.out.includes("is on another disk than") && r.out.includes("save the setup note in a file in your home folder"), r.out);
      assert(!await there(v.home), "nothing was made");
    } finally {
      await Deno.remove(v.dir, { recursive: true });
    }
  });
}

/**
 * The cases of SPEC §10's one rule for what Io is given: a setup link's form, and a name and a relay's address for a
 * recovery. Each is held against Io's own reading of it (`handoffForm`, `NAME`, `relayOk`) and against the installer's
 * shell, which must say yes and no to the same ones before it fetches anything.
 */
async function cases(): Promise<{ links: [string, string][]; recoveries: [string, string, string][] }> {
  const app = await setupLink("https://io.example:8443/relay", "Mara's laptop (Firefox)");
  const prefix = "io-claude://setup?data=";
  const fields = JSON.parse(unutf8.decode(unb64(app.slice(prefix.length))));
  const mutate = (change: Record<string, unknown>) => prefix + b64(utf8.encode(JSON.stringify({ ...fields, ...change })));
  const links: [string, string][] = [
    ["as the app makes it", app],
    ["with whitespace around it", `  ${app}\r\n\n`],
    ["of another kind", app.replace("setup?", "pair?")],
    ["with a fragment", app + "#extra"],
    ["with no device", mutate({ device: undefined })],
    ["with a device key cut short", mutate({ device: { ...fields.device, sign: fields.device.sign.slice(4) } })],
    ["with a package grant, as the note before carried", mutate({ grant: { v: 5 } })],
    ["with a device name that is too long", mutate({ deviceName: "x".repeat(81) })],
    ["with an extra property", mutate({ extra: true })],
    ["with a name that is too long", mutate({ name: "m".repeat(33) })],
    ["with an insecure relay", mutate({ relay: "http://io.example" })],
    ["larger than the 64 KiB note cap", prefix.padEnd(LINK_MOST + 1, "A")],
  ];
  const recoveries: [string, string, string][] = [
    ["a name and a relay", "mara", "https://io.example/relay"],
    ["a relay whose address ends in a slash", "mara", "https://io.example/relay/"],
    ["a relay on this computer", "mara", "http://127.0.0.1:9"],
    ["the longest name", "m".repeat(32), "https://io.example"],
    ["a name that is too long", "m".repeat(33), "https://io.example"],
    ["a name of two letters", "ma", "https://io.example"],
    ["a name in capitals", "Mara", "https://io.example"],
    ["a name with a hyphen at its end", "mara-", "https://io.example"],
    ["no relay", "mara", ""],
    ["a relay over plain http elsewhere", "mara", "http://io.example"],
    ["a relay on this computer without a port", "mara", "http://127.0.0.1"],
    ["a relay with a space", "mara", "https://io example"],
    ["a relay with a query", "mara", "https://io.example/relay?x=1"],
    ["a relay with a user in it", "mara", "https://me@io.example"],
    ["a relay of 201 characters", "mara", "https://io.example/" + "r".repeat(201 - 19)],
  ];
  return { links, recoveries };
}

for (const shell of shells) {
  const sh = shell.split("/").at(-1);
  Deno.test(`installer (${sh}): what it is given is checked by Io's own rule before anything is fetched: the same links, names and relays as Io takes, and no others`, async () => {
    const w = await world(true), { links, recoveries } = await cases();
    try {
      await Deno.remove(`${w.fake}/io.tgz`); // (so a run that gets as far as the package stops there)
      const tried = async (set: Record<string, string>) => {
        await Deno.remove(`${w.fake}/curl.log`).catch(() => {});
        const r = await w.install(shell, { IO_BARE_METAL: "1", ...set });
        return { ...r, fetched: (await w.log("curl.log")).length > 0, left: await there(w.home) };
      };
      for (const [what, link] of links) {
        const why = handoffForm(link), r = await tried({ IO_LINK: link });
        if (why === undefined) {
          assert(r.fetched && r.out.includes("would not give Io's package"), `${what}: taken, as Io takes it: ${r.out}`);
        } else {
          assert(!r.fetched && r.out.includes("that is not a whole setup note"), `${what}: refused, as Io refuses it (${why}): ${r.out}`);
        }
        assert(!r.left, `${what}: nothing is left behind`);
      }
      // the same in a file
      const file = `${w.dir}/home/.io-setup-link`;
      for (const [what, link] of [links[0], links[2], links[5], links.at(-1)!]) {
        await write(file, link);
        const r = await tried({ IO_LINK_FILE: file });
        assertEquals(r.fetched, handoffForm(link) === undefined, `${what}, in a file: ${r.out}`);
        await Deno.remove(file).catch(() => {});
      }
      for (const [what, name, relay] of recoveries) {
        const ok = NAME.test(name) && relayOk(relay.replace(/\/$/, "")), r = await tried({ IO_RECOVER: name, IO_RELAY: relay });
        assertEquals(r.fetched, ok, `${what}: ${r.out}`);
        if (!ok) assert(r.out.includes(NAME.test(name) ? "to recover a name, say where it is kept as well" : "IO_RECOVER is the name alone"), `${what}: ${r.out}`);
      }
      // The package for a setup is asked for by the name and `setup=1`, and nothing else: no body, nothing signed.
      for (const [what, link] of links.filter(([, l]) => handoffForm(l) === undefined)) {
        await Deno.remove(`${w.fake}/grant.json`).catch(() => {});
        const r = await tried({ IO_LINK: link, IO_DENO: Deno.execPath() });
        assert(r.fetched && !await there(`${w.fake}/grant.json`), `${what}: ${r.out}`);
        assertEquals(await w.log("curl.log"), [`https://io.example:8443/relay/io/${w.sha}.tgz?name=mara&setup=1`], `${what}: ${r.out}`);
      }
    } finally {
      await Deno.remove(w.dir, { recursive: true });
    }
  });
}

Deno.test("installer: where it asks a workspace which name it has (Io run with read and HOME only, at the person's terminal), no question of Deno's comes up there to take the line the person types next: the run is told never to ask, and Io asks who it runs as only where it was given leave to", async () => {
  const line = (await Deno.readTextFile(`${repo}deploy/relay-cf/install.sh.in`)).split("\n").find((l) => l.includes(" name package --dir "));
  assert(line?.includes(" --no-prompt ") && line.includes(` --allow-read="$IO_HOME/m" --allow-env=HOME `), `the installer's own line: ${line}`);
  const script = ["/usr/bin/script", "/bin/script"].find((p) => existsSync(p));
  if (!script) return console.log("  (no `script` here to give Io a terminal: that half not run)");
  // Io itself, so given leave, at a terminal of its own (`script`), without --no-prompt: where a question came up it
  // is answered no, so that the run ends either way, and what was shown is looked at
  const dir = await Deno.makeTempDir(), dec = new TextDecoder(), enc = new TextEncoder();
  try {
    const io = `${Deno.execPath()} run --quiet --allow-read=${dir} --allow-env=HOME ${repo}src/main.ts name package --dir ${dir}/m`;
    const p = new Deno.Command(script, { args: ["-qec", io, "/dev/null"], cwd: dir, stdin: "piped", stdout: "piped", stderr: "piped" }).spawn();
    const reader = p.stdout.getReader(), writer = p.stdin.getWriter();
    let out = "";
    const late = setTimeout(() => p.kill("SIGKILL"), 20_000);
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      out += dec.decode(r.value);
      if (out.includes("Allow?")) await writer.write(enc.encode("n\r")).catch(() => {});
    }
    clearTimeout(late);
    await writer.close().catch(() => {});
    await p.status;
    assert(!out.includes("Deno requests") && !out.includes("Allow?"), `a question of Deno's on the terminal: ${out.slice(0, 400)}`);
    assert(out.includes("io name"), `Io ran: ${out.slice(0, 400)}`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("installer: io name package signs an update request offline with read and HOME permissions alone", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = `${dir}/m`;
    await Deno.mkdir(`${m}/door`, { recursive: true });
    const root = await generate({ extractable: true }), daemon = await generate({ extractable: true });
    const pub = { root: root.pub, key: daemon.pub, cert: await certify(root, daemon.pub) };
    await write(`${m}/root.key`, JSON.stringify(await exportSecret(root)));
    await write(`${m}/box.pub`, JSON.stringify(pub));
    await write(`${m}/door/pin.json`, JSON.stringify({ box: root.id, root: root.pub, relay: "https://io.example/relay" }));
    await write(`${m}/setup.json`, JSON.stringify({ name: "mara", names: "https://io.example/relay" }));
    const r = await run(Deno.execPath(), [
      "run", "--quiet", "--no-prompt", `--allow-read=${m}`, "--allow-env=HOME",
      `${repo}src/main.ts`, "name", "package", "--dir", m,
    ]);
    assertEquals(r.code, 0, r.out);
    const lines = r.out.trim().split("\n");
    assertEquals(lines.slice(0, 2), ["https://io.example/relay", "mara"]);
    const q = new URLSearchParams(lines[2] ?? "");
    assertEquals(q.get("name"), "mara");
    const at = q.get("at") ?? "", sig = q.get("sig") ?? "";
    assert(/^\d+$/.test(at) && sig.length > 0, lines[2]);
    assert(await verify(root.pub, "package", utf8.encode(`mara\n${at}`), sig), "package signature verifies against box root key");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A setup note as the app makes it: the name, the service, the device's public key and name, until when. */
async function setupLink(relay: string, deviceName: string): Promise<string> {
  return handoffLink({ name: "mara", relay, device: (await generate()).pub, deviceName, until: Date.now() + 3600_000 });
}
