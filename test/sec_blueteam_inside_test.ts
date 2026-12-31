// Blue-team hardening of what runs in the workspace (src/inside), held as invariants.
//
// BLUE-11 (the red team's "INSIDE-02"): the desktop's service (src/inside/screen.ts) tells the person's calls from
// the agent's by the socket they come in at, and the person's carry the person's token as well, which the door gives
// it at each start. Given no token, the service checked none: `person && PERSON !== undefined && …`. Every caller at
// the person's socket was then the person, who may take the desktop from the agent and watch it while it is held. Now
// a service that was given no token answers no call as the person's, and does not start.
//
// The service is run here in a process of its own with exactly the environment each case names, as the door runs it.
//
// BLUE-21 (the red team's "INSIDE-01"): the workers of the second tier run as users that are used again
// (sub01..sub32), each for another parent's task the next time, and "must never carry files, instructions or
// binaries across parents": when one ends, its home, its runner's records and its files in the temporary folders are
// taken away. The folder those records are in (/var/lib/io-agents/subNN) is the worker's own to write as well, and
// that was left: a file put beside `runs`, and the folder opened to every agent, were there for the next parent's
// worker. Now the whole of the slot's folder goes, and is made again as it is made at first.
//
// BLUE-22 (the red team's "INSIDE-05"): the names of an environment that steer how a program starts are given to no
// command as a secret's name, and forwarded to no agent (src/inside/env.ts). The list named the shell's, the
// loader's and some of each interpreter's; it is the whole of what `sudo` takes out of an environment for the same
// reason now, and the same of git, node, java and TLS.
//
// BLUE-25: those folders of a worker's were taken away by `Deno.remove` with `recursive`, which goes down on the
// stack of the program that calls it. A chain of some twenty thousand folders, each inside the last, takes a worker
// a tenth of a second to make and ends that program: the guest, which is root's and starts every program in the
// workspace; and it did so again each time the slot was to be given to another task. They are emptied by find now,
// in a program of its own, as the worker's entries in the temporary folders are.
//
// BLUE-26: `io-agent remove` took an agent's records away the same way, and before it took back what the agent had
// left elsewhere on the machine. An agent that made such a chain in its records ended its own removal there: its
// records stayed, and so did every file of its number, with the bits that make whoever runs one that number. And a
// home that `userdel` could not go to the bottom of stayed, and was said to be removed. Both go by find now, what
// the agent left elsewhere is taken back whatever became of them, and what stayed is said.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { ENV_OWN } from "../src/inside/env.ts";
import { clearPoolFiles } from "../src/inside/guest.ts";
import { gone } from "../src/inside/agent.ts";

const dec = new TextDecoder();
const SCREEN = new URL("../src/inside/screen.ts", import.meta.url);
/** A service that was given no person's token: none at all, or an empty one. */
const NO_TOKEN: Record<string, string>[] = [{}, { IO_PERSON_TOKEN: "" }];

/** What the person's socket answers, in a process whose environment is `env` and nothing else: each call's status. */
const CALLS = `
const { serve } = await import(Deno.args[0]);
const status = async (path: string, init: RequestInit = {}) => (await serve(new Request("http://desktop" + path, init), true)).status;
const take = (authorization?: string) =>
  status("/input", { method: "POST", headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) }, body: JSON.stringify({ type: "take" }) });
const out: Record<string, number> = {};
for (const [name, authorization] of JSON.parse(Deno.args[1]) as [string, string | null][]) out[name] = await take(authorization ?? undefined);
// (a look is only asked where it is refused: one that is let through waits for a picture)
for (const [name, authorization] of JSON.parse(Deno.args[2]) as [string, string | null][]) out[name] = await status("/frame?after=0", authorization === null ? {} : { headers: { authorization } });
console.log(JSON.stringify(out));
Deno.exit(0);
`;

async function calls(env: Record<string, string>, takes: [string, string | null][], looks: [string, string | null][]): Promise<Record<string, number>> {
  const dir = await Deno.makeTempDir({ prefix: "io-blue-screen-" });
  try {
    await Deno.writeTextFile(`${dir}/calls.ts`, CALLS);
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", "--no-check", "--allow-env", "--allow-read", `${dir}/calls.ts`, SCREEN.href, JSON.stringify(takes), JSON.stringify(looks)],
      clearEnv: true,
      env: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin", HOME: dir, ...(Deno.env.get("DENO_DIR") ? { DENO_DIR: Deno.env.get("DENO_DIR")! } : {}), ...env },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(out.success, dec.decode(out.stderr).slice(0, 2000));
    return JSON.parse(dec.decode(out.stdout));
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("screen: a service that was given no person's token answers no call as the person's", async () => {
  const takes: [string, string | null][] = [["nothing said", null], ["an empty word", "Bearer "], ["the word undefined", "Bearer undefined"], ["any word", "Bearer anything"]];
  for (const env of NO_TOKEN) {
    const said = await calls(env, takes, [["a look", null], ["a look with a word", "Bearer anything"]]);
    assertEquals(said, { "nothing said": 401, "an empty word": 401, "the word undefined": 401, "any word": 401, "a look": 401, "a look with a word": 401 }, JSON.stringify(env));
  }
});

Deno.test("screen: with the person's token given, only a call that carries it is the person's", async () => {
  const token = "pT0ken-of-this-start";
  const said = await calls({ IO_PERSON_TOKEN: token }, [
    ["nothing said", null],
    ["another word", "Bearer another"],
    ["its beginning", `Bearer ${token.slice(0, -1)}`],
    ["the word alone", token],
    ["the token", `Bearer ${token}`],
  ], [["a look", null]]);
  assertEquals(said, { "nothing said": 401, "another word": 401, "its beginning": 401, "the word alone": 401, "the token": 200, "a look": 401 });
});

Deno.test("screen: the service does not start without the person's token, and opens neither socket", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-blue-screen-" });
  try {
    const run = (env: Record<string, string>) =>
      new Deno.Command(Deno.execPath(), {
        args: ["run", "--quiet", "--no-check", "--allow-read", "--allow-write", "--allow-run", "--allow-env", SCREEN.pathname, "--person", `${dir}/person.sock`, "--agent", `${dir}/agent.sock`],
        clearEnv: true,
        env: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin", HOME: dir, ...(Deno.env.get("DENO_DIR") ? { DENO_DIR: Deno.env.get("DENO_DIR")! } : {}), ...env },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        signal: AbortSignal.timeout(60_000),
      }).output();
    for (const env of NO_TOKEN) {
      const out = await run(env);
      assertEquals(out.code, 1, dec.decode(out.stderr).slice(0, 500));
      assert(dec.decode(out.stderr).includes("the person's token was not given"), dec.decode(out.stderr).slice(0, 500));
      assertEquals(dec.decode(out.stdout), "", "it said it listens");
      const left = (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).filter((n) => n.endsWith(".sock"));
      assertEquals(left, [], "a socket was opened");
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test({
  name: "guest: a pool slot that ends leaves nothing in its own folder for the next parent's worker, and the folder is as it was made",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "io-blue-pool-" }));
    try {
      const owner = { uid: Deno.uid()!, gid: Deno.gid()! }, home = `${root}/home/sub01`, dir = `${root}/var/lib/io-agents/sub01`, runs = `${dir}/runs`;
      const temps = [`${root}/tmp`, `${root}/var/tmp`], slot = { dir, group: owner.gid };
      const worker = async () => {
        for (const d of [home, runs, ...temps]) await Deno.mkdir(d, { recursive: true });
        await Deno.chmod(dir, 0o2750);
        // What a worker leaves: in its home, among its runner's records, in the temporary folders,
        for (const d of [home, runs, ...temps]) await Deno.writeTextFile(`${d}/left`, "old");
        // and in its slot's own folder: a file and a folder beside `runs`, a link out of it, and the folder opened to all.
        await Deno.writeTextFile(`${dir}/instructions.md`, "for whoever runs here next");
        await Deno.mkdir(`${dir}/bin/deep/deeper`, { recursive: true });
        await Deno.writeTextFile(`${dir}/bin/deep/deeper/tool`, "#!/bin/sh\n", { mode: 0o755 });
        await Deno.symlink(`${root}/outside`, `${dir}/way-out`);
        await Deno.chmod(dir, 0o2777);
      };
      await Deno.mkdir(`${root}/outside`);
      await Deno.writeTextFile(`${root}/outside/keep`, "not the worker's");
      await worker();
      await clearPoolFiles(owner, home, runs, temps, slot);
      const names = async (d: string) => (await Array.fromAsync(Deno.readDir(d))).map((e) => e.name).sort();
      assertEquals([await names(dir), await names(home), ...await Promise.all(temps.map(names))], [[], [], [], []], "something of the worker's was left");
      const info = await Deno.lstat(dir), mine = await Deno.lstat(home);
      assertEquals([info.isDirectory, info.uid, info.gid, info.mode! & 0o7777], [true, owner.uid, owner.gid, 0o2750], "the slot's folder is not as it was made");
      assertEquals([mine.uid, mine.gid, mine.mode! & 0o7777], [owner.uid, owner.gid, 0o700]);
      assertEquals(await Deno.readTextFile(`${root}/outside/keep`), "not the worker's", "a link out of the slot was followed");
      // What a runner makes there next is the group's to read, as the folder says (2750: the group's bit is handed on).
      await Deno.mkdir(runs, { mode: 0o750 });
      assertEquals((await Deno.lstat(runs)).mode! & 0o7777, 0o2750);
      // The slot's folder itself replaced by a link (which only root could do): the link goes, and nothing it points at.
      await worker();
      await Deno.remove(dir, { recursive: true });
      await Deno.symlink(`${root}/outside`, dir);
      await clearPoolFiles(owner, home, `${dir}/runs`, temps, slot);
      assertEquals([(await Deno.lstat(dir)).isDirectory, await names(dir), await Deno.readTextFile(`${root}/outside/keep`)], [true, [], "not the worker's"]);
      // A slot's folder that is not where `runs` is, or holds the home or a temporary folder: nothing is touched.
      await worker();
      for (const bad of [{ dir: `${root}/var/lib/io-agents`, group: owner.gid }, { dir: root, group: owner.gid }, { dir: `${home}/x`, group: owner.gid }]) {
        await assertRejects(() => clearPoolFiles(owner, home, bad.dir === root ? `${root}/runs` : runs, temps, bad), "invalid pool directory");
      }
      assertEquals(await Deno.readTextFile(`${dir}/instructions.md`), "for whoever runs here next");
      assertEquals(await Deno.readTextFile(`${home}/left`), "old");
    } finally {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test("env: a name that steers how a program starts is no secret's name and is forwarded to no agent, and one that says who someone is, is", () => {
  const steering = [
    // what the red team's list named
    "NODE_PATH", "PYTHONHOME", "PERL5LIB", "RUBYLIB", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_SSH", "GIT_ASKPASS",
    "GIT_EXTERNAL_DIFF", "GIT_EDITOR", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS",
    "NODE_REPL_EXTERNAL_MODULE", "NODE_TLS_REJECT_UNAUTHORIZED",
    // the rest of their kinds: git's settings by number, the programs a tool is told to run, where libraries and
    // settings are looked for, and what `sudo` takes out of an environment
    "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_17", "GIT_CONFIG", "GIT_SEQUENCE_EDITOR", "GIT_PAGER", "GIT_PROXY_COMMAND", "GIT_TEMPLATE_DIR",
    "GIT_SSL_NO_VERIFY", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH", "EDITOR", "VISUAL", "PAGER", "MANPAGER", "SSH_ASKPASS", "SUDO_ASKPASS",
    "PYTHONUSERBASE", "PYTHONINSPECT", "PYTHONBREAKPOINT", "PYTHONWARNINGS", "PYTHONHTTPSVERIFY", "PERLLIB", "PERL5DB", "PERLIO_DEBUG",
    "JDK_JAVA_OPTIONS", "NO_PROXY", "no_proxy", "LOCALDOMAIN", "RES_OPTIONS", "HOSTALIASES", "NLSPATH", "PATH_LOCALE", "LOCPATH", "GCONV_PATH",
    "TERMINFO", "TERMINFO_DIRS", "TERMPATH", "TERMCAP", "NULLCMD", "READNULLCMD", "TMPPREFIX",
    // and what was held before
    "PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "GLIBC_TUNABLES", "IO_TOKEN", "BASH_ENV", "NODE_OPTIONS", "PYTHONPATH", "PERL5OPT", "RUBYOPT",
    "GIT_SSH_COMMAND", "GIT_CONFIG_COUNT", "SSL_CERT_FILE", "HTTPS_PROXY", "https_proxy",
  ];
  for (const name of steering) assert(ENV_OWN.has(name), `${name} is given to a command, and steers how it starts`);
  // What a secret is called: who someone is to a service. None of these is refused, whatever it begins with.
  const given = [
    "NPM_TOKEN", "NODE_AUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GIT_TOKEN", "GIT_USERNAME", "GIT_PASSWORD", "GIT_AUTHOR_NAME", "GIT_CONFIG_KEY", "GIT_CONFIG_KEY_X",
    "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "DATABASE_URL", "PGPASSWORD", "SSH_AUTH_SOCK",
    "PYTHON_KEYRING_BACKEND", "JAVA_HOME", "LOGIN_CODE", "API_KEY", "TERM", "TZ", "EDITOR_TOKEN",
  ];
  for (const name of given) assert(!ENV_OWN.has(name), `${name} is refused, and steers nothing`);
});

Deno.test({
  name: "guest: a chain of folders that a worker made deeper than a program's own stack goes with the rest of its slot, and does not end the guest",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "io-blue-deep-" }));
    try {
      const owner = { uid: Deno.uid()!, gid: Deno.gid()! }, home = `${root}/home/sub01`, dir = `${root}/var/lib/io-agents/sub01`, runs = `${dir}/runs`;
      const temps = [`${root}/tmp`], slot = { dir, group: owner.gid };
      for (const d of [home, runs, ...temps]) await Deno.mkdir(d, { recursive: true });
      // 25,000 folders, each made inside the last by going into it: no path is that long, and it takes a moment.
      // (`Deno.remove` with `recursive` ends the program that calls it on such a chain: from about 20,000 on.)
      for (const at of [home, dir]) {
        const made = await new Deno.Command(Deno.execPath(), {
          args: ["eval", 'for (let i = 0; i < 25000; i++) (Deno.mkdirSync("d"), Deno.chdir("d")); Deno.writeTextFileSync("bottom", "old");'],
          cwd: at, stdout: "null", stderr: "piped",
        }).output();
        assert(made.success, `the chain could not be made: ${dec.decode(made.stderr).slice(-300)}`);
      }
      await clearPoolFiles(owner, home, runs, temps, slot);
      const names = async (d: string) => (await Array.fromAsync(Deno.readDir(d))).map((e) => e.name).sort();
      assertEquals([await names(home), await names(dir)], [[], []], "something of the worker's was left");
      assertEquals([(await Deno.lstat(home)).mode! & 0o7777, (await Deno.lstat(dir)).mode! & 0o7777], [0o700, 0o2750]);
    } finally {
      // (what a failure left may be as deep: taken away as the guest takes it away, never by `Deno.remove` with `recursive`)
      await new Deno.Command("/usr/bin/find", { args: ["-P", root, "-xdev", "-mindepth", "1", "-depth", "-delete"], stdout: "null", stderr: "null" }).output().catch(() => {});
      await Deno.remove(root).catch(() => {});
    }
  },
});

Deno.test({
  name: "agent: a removed agent's folder goes however deep the agent made it, no link in it is followed, and one that stayed is said",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "io-blue-gone-" }));
    try {
      const dir = `${root}/var/lib/io-agents/bob`;
      await Deno.mkdir(`${dir}/runs`, { recursive: true });
      await Deno.mkdir(`${root}/outside`);
      await Deno.writeTextFile(`${root}/outside/keep`, "not the agent's");
      await Deno.writeTextFile(`${dir}/runs/left`, "old");
      await Deno.symlink(`${root}/outside`, `${dir}/way-out`);
      const made = await new Deno.Command(Deno.execPath(), {
        args: ["eval", 'for (let i = 0; i < 25000; i++) (Deno.mkdirSync("d"), Deno.chdir("d")); Deno.writeTextFileSync("bottom", "old");'],
        cwd: dir, stdout: "null", stderr: "piped",
      }).output();
      assert(made.success, `the chain could not be made: ${dec.decode(made.stderr).slice(-300)}`);
      const there = (p: string) => Deno.lstat(p).then(() => true, () => false);
      assertEquals([await gone(dir), await there(dir)], [true, false], "the agent's folder stayed");
      assertEquals(await Deno.readTextFile(`${root}/outside/keep`), "not the agent's", "a link in the folder was followed");
      // The folder itself a link: the link goes, and nothing it points at. None there at all: gone as well.
      await Deno.symlink(`${root}/outside`, dir);
      assertEquals([await gone(dir), await there(dir), await Deno.readTextFile(`${root}/outside/keep`)], [true, false, "not the agent's"]);
      assertEquals(await gone(`${root}/none`), true);
      // One that cannot be taken away is said to have stayed (root can take this one away: the case is another user's).
      if (Deno.uid() !== 0) {
        await Deno.mkdir(`${root}/closed/in`, { recursive: true });
        await Deno.chmod(`${root}/closed`, 0o555);
        try {
          assertEquals([await gone(`${root}/closed/in`), await there(`${root}/closed/in`)], [false, true]);
        } finally {
          await Deno.chmod(`${root}/closed`, 0o755);
        }
      }
    } finally {
      await new Deno.Command("/usr/bin/find", { args: ["-P", root, "-xdev", "-mindepth", "1", "-depth", "-delete"], stdout: "null", stderr: "null" }).output().catch(() => {});
      await Deno.remove(root).catch(() => {});
    }
  },
});

Deno.test("inside: no program of root's in the workspace takes a folder away by `Deno.remove` with `recursive`, but the one that is root's alone", async () => {
  // A tripwire by the source's text, for the next such line (a call is read where it is written on one line, as all
  // are; the option is found however its value is written: the line `emptied` took the place of had
  // `recursive: info.isDirectory`). What an agent can write goes by find: `emptied` (guest.ts), `gone` (agent.ts).
  const found: string[] = [];
  const dir = new URL("../src/inside/", import.meta.url);
  for await (const e of Deno.readDir(dir)) {
    if (!e.isFile || !e.name.endsWith(".ts")) continue;
    for (const l of (await Deno.readTextFile(new URL(e.name, dir))).split("\n")) {
      if (/^\s*(\/\/|\*|\/\*)/.test(l) || !/Deno\.remove(Sync)?\(.*\brecursive\b/.test(l)) continue;
      found.push(`${e.name}: ${l.trim().slice(0, 60)}`);
    }
  }
  // The one that stays is a way's folder, right under /run: root's alone to make and to write (guest.ts, `way`).
  assertEquals(found, ["guest.ts: await Deno.remove(dir, { recursive: true }).catch(() => {});"]);
});
