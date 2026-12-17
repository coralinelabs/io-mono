// The runbook (demo/box.sh) on a workspace's folder as the Io before this one left it (the release of 21 November,
// 6f04031: the model's address and key under the names it gave them, its harness and visits account called `acp`, the
// workspace's files in folders on the computer), and its commands at the computer against a door. What is held to
// account is the runbook's own part: what the door is started with, what the folder keeps afterwards, what is said,
// and that `io unlock` reaches the door at all. The door is a stand-in: a program that notes what it was started with,
// or a listener on the door's socket that answers as the door does.
import { assert, assertEquals } from "./assert.ts";
import { random } from "../src/core/bytes.ts";
import { importSecret } from "../src/core/keys.ts";
import { SIZE } from "../src/core/suite.ts";
import { serveLines } from "../src/door/socket.ts";
import { Vault } from "../src/exec/vault.ts";

const repo = Deno.realPathSync(new URL("..", import.meta.url).pathname);
const opts = { sanitizeResources: false, sanitizeOps: false };
const run = async (args: string[], env: Record<string, string>, stdin: "null" | "piped" = "null", input = "") => {
  const p = new Deno.Command("sh", { args: [`${repo}/demo/box.sh`, ...args], env, clearEnv: true, stdin, stdout: "piped", stderr: "piped" }).spawn();
  if (stdin === "piped") {
    const w = p.stdin.getWriter();
    await w.write(new TextEncoder().encode(input));
    await w.close();
  }
  const out = await p.output();
  return { code: out.code, out: new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr) };
};

/** A door that only notes the settings it was started with (by their names) and its words, and ends. */
const DOOR = `#!/bin/sh
env | grep -E '^(IO_MODEL_URL|IO_MODEL_KEY|DEEPSEEK_BASE_URL|DEEPSEEK_API_KEY|IO_VISITS)=' | sort > "$OUT.env"
printf '%s\\n' "$@" > "$OUT.args"
`;

/** A workspace's folder as 6f04031's runbook and installer left it: its settings, its harness, its files on the computer. */
async function before(o: { env: string; harness: string; machine?: boolean }) {
  const D = await Deno.makeTempDir({ prefix: "io-rb-" }), M = `${D}/m`;
  for (const f of ["root", "work/proj", "shared", "home/visits"]) await Deno.mkdir(`${M}/sandbox/${f}`, { recursive: true });
  if (o.machine) await Deno.writeTextFile(`${M}/sandbox/disk.raw`, "");
  await Deno.writeTextFile(`${D}/env`, o.env, { mode: 0o600 });
  await Deno.writeTextFile(`${D}/harness`, `${o.harness}\n`);
  await Deno.writeTextFile(`${D}/deno`, DOOR, { mode: 0o755 });
  const env = { PATH: "/usr/bin:/bin", HOME: D, DENO: `${D}/deno`, OUT: `${D}/door` };
  return {
    D,
    M,
    /** The door started as its service unit starts it, in the foreground: here it notes, and ends. */
    door: () => run(["door", D], env),
    started: async (what: "env" | "args") => (await Deno.readTextFile(`${D}/door.${what}`)).split("\n").filter(Boolean),
    settings: () => Deno.readTextFile(`${D}/env`),
    gone: () => Deno.remove(D, { recursive: true }),
  };
}

Deno.test("runbook: a workspace from before keeps its model: its DEEPSEEK_BASE_URL and DEEPSEEK_API_KEY are its IO_MODEL_URL and IO_MODEL_KEY from then on, once, and the door is started with those alone", async () => {
  const w = await before({ env: "DEEPSEEK_BASE_URL='http://127.0.0.1:18888'\nDEEPSEEK_API_KEY='sk-live-0001'\nIO_NAME='Cora'\n", harness: "dsh" });
  try {
    const r = await w.door();
    assertEquals(r.code, 0, r.out);
    assertEquals(await w.settings(), "IO_MODEL_URL='http://127.0.0.1:18888'\nIO_MODEL_KEY='sk-live-0001'\nIO_NAME='Cora'\n");
    assertEquals(await w.started("env"), ["IO_MODEL_KEY=sk-live-0001", "IO_MODEL_URL=http://127.0.0.1:18888"]);
    assert(r.out.includes("DEEPSEEK_BASE_URL") && r.out.includes("IO_MODEL_URL") && r.out.includes("DEEPSEEK_API_KEY") && !r.out.includes("sk-live"), `what was taken over is said, and no key: ${r.out}`);
    // (once: the next start finds nothing to take over, and says nothing of it)
    const again = await w.door();
    assertEquals([again.code, again.out.includes("DEEPSEEK"), await w.settings()], [0, false, "IO_MODEL_URL='http://127.0.0.1:18888'\nIO_MODEL_KEY='sk-live-0001'\nIO_NAME='Cora'\n"]);
  } finally {
    await w.gone();
  }
  // a model named under the new name already is the one kept: the old line goes, and the new one stays as it was
  const both = await before({ env: "IO_MODEL_URL='https://models.example/v1'\nDEEPSEEK_BASE_URL='http://127.0.0.1:18888'\n", harness: "dsh" });
  try {
    assertEquals((await both.door()).code, 0);
    assertEquals(await both.settings(), "IO_MODEL_URL='https://models.example/v1'\n");
    assertEquals(await both.started("env"), ["IO_MODEL_URL=https://models.example/v1"]);
  } finally {
    await both.gone();
  }
});

Deno.test("runbook: a workspace from before whose dsh was named no model is told which address that Io gave it, and how to keep it; once it has a machine, or a model, nothing of it is said", async () => {
  const w = await before({ env: "IO_NAME='Cora'\n", harness: "dsh" });
  try {
    const r = await w.door();
    assertEquals(r.code, 0, r.out);
    assert(r.out.includes("http://127.0.0.1:18888") && r.out.includes("IO_MODEL_URL=http://127.0.0.1:18888"), r.out);
    assertEquals([await w.settings(), await w.started("env")], ["IO_NAME='Cora'\n", []]);
  } finally {
    await w.gone();
  }
  // (and one that kept a key and no address, which that Io sent to the same place: the key is taken over, and the
  // address is said to be missing in the same words)
  const keyed = await before({ env: "DEEPSEEK_API_KEY='sk-live-0002'\n", harness: "dsh" });
  try {
    const r = await keyed.door();
    assert(r.code === 0 && r.out.includes("IO_MODEL_URL=http://127.0.0.1:18888") && !r.out.includes("sk-live"), r.out);
    assertEquals([await keyed.settings(), await keyed.started("env")], ["IO_MODEL_KEY='sk-live-0002'\n", ["IO_MODEL_KEY=sk-live-0002"]]);
  } finally {
    await keyed.gone();
  }
  for (const o of [{ env: "", harness: "dsh", machine: true }, { env: "DEEPSEEK_BASE_URL='http://127.0.0.1:18888'\n", harness: "dsh" }, { env: "", harness: "echo" }]) {
    const quiet = await before(o);
    try {
      const r = await quiet.door();
      assert(r.code === 0 && !r.out.includes("18888 when"), `${JSON.stringify(o)}: ${r.out}`);
    } finally {
      await quiet.gone();
    }
  }
});

Deno.test("runbook: a workspace from before whose harness, and whose visits account, were called acp runs the recipe dsh-acp for both, and keeps them by that name", async () => {
  const w = await before({ env: "IO_VISITS='acp'\nIO_NAME='Cora'\n", harness: "acp" });
  try {
    const r = await w.door();
    assertEquals(r.code, 0, r.out);
    const args = (await w.started("args")).join(" ");
    assert(args.includes(`--harness ${repo}/harness/dsh-acp.sh`) && args.includes(`--visit-harness ${repo}/harness/dsh-acp.sh`), args);
    assertEquals([(await Deno.readTextFile(`${w.D}/harness`)).trim(), await w.settings()], ["dsh-acp", "IO_NAME='Cora'\nIO_VISITS='dsh-acp'\n"]);
    assertEquals((await w.door()).code, 0);
  } finally {
    await w.gone();
  }
});

/** A workspace made by `io init`, and a stand-in door on its socket that answers the vault's questions as the door does. */
async function made() {
  const D = await Deno.makeTempDir({ prefix: "io-rb-" }), M = `${D}/m`;
  const env = { PATH: "/usr/bin:/bin", HOME: Deno.env.get("HOME") ?? D, DENO: Deno.execPath(), ...(Deno.env.get("DENO_DIR") ? { DENO_DIR: Deno.env.get("DENO_DIR")! } : {}) };
  const init = await new Deno.Command(Deno.execPath(), { args: ["run", "--quiet", "--allow-all", `${repo}/src/main.ts`, "init", "--dir", M, "--relay", "http://127.0.0.1:9"], env, clearEnv: true, stdout: "null" }).output();
  assert(init.success, "io init");
  await Deno.mkdir(`${M}/run`, { recursive: true });
  const heard: Record<string, unknown>[] = [], stop = new AbortController();
  let up!: () => void;
  const listening = new Promise<void>((r) => up = r);
  const served = serveLines(`${M}/run/door.sock`, 0o600, (m) => {
    heard.push(m);
    return Promise.resolve(m.vaultkey !== undefined ? { open: true } : m.vaultforget !== undefined ? { forgot: true } : { error: "not this" });
  }, { listening: () => up(), signal: stop.signal });
  await listening;
  return { D, M, env, heard, gone: async () => (stop.abort(), await served.catch(() => {}), await Deno.remove(D, { recursive: true })) };
}

Deno.test("runbook: the console directs vault unlock to an enrolled device and can reset the vault", opts, async () => {
  const w = await made();
  try {
    const open = await run(["console", w.D, "unlock"], w.env);
    assert(open.code !== 0 && open.out.includes("Open the vault from an enrolled device."), open.out);
    await Deno.writeTextFile(`${w.M}/door/vault.json`, JSON.stringify({ epoch: "A".repeat(43) }), { mode: 0o600 });
    const reset = await run(["console", w.D, "unlock", "--forget"], w.env);
    assert(reset.code === 0 && reset.out.includes("The vault was reset."), reset.out);
    // (a model whose key was in it has none now: it is given again where the model is set, and no setting of the
    // installer's is named for it, SPEC §6.9)
    assert(reset.out.includes("give the key again in the app's settings") && !/IO_MODEL|installer/.test(reset.out), reset.out);
    assertEquals(w.heard.map((m) => Object.keys(m)[0]), ["vaultforget"]);
  } finally {
    await w.gone();
  }
});

Deno.test("runbook: an update says the model the person chose since Io was installed, as the vault's files keep it: beside the data, in vault.json.meta", opts, async () => {
  const w = await made();
  try {
    const root = await importSecret(JSON.parse(await Deno.readTextFile(`${w.M}/root.key`)));
    const vault = await Vault.open({ path: `${w.M}/door/vault.json`, root, boxId: root.id, bootId: random(SIZE.id) });
    await vault.setModel({ url: "https://models.example/v1", name: "example-model" });
    const done = await new Deno.Command(Deno.execPath(), { args: ["run", "--quiet", "--allow-all", `${repo}/src/main.ts`, "setup", "--update", "--dir", w.M], env: w.env, clearEnv: true, stdin: "null" }).output();
    const said = new TextDecoder().decode(done.stdout) + new TextDecoder().decode(done.stderr);
    assert(done.success && said.includes("Cora's model is example-model at https://models.example/v1, as it was chosen since Io was installed."), said);
  } finally {
    await w.gone();
  }
});

Deno.test("runbook: at a person's terminal the runtime asks them nothing: what a command of Io's was not given is refused, as without a terminal, and never put to them as a question", opts, async () => {
  // (`script` gives the command a terminal of its own, as a person's is: there the runtime would ask before it
  // refused, and Io's own code, which asks who it runs as where it may, would wait on the person's answer)
  const script = ["/usr/bin/script", "/bin/script"].find((p) => existsSync(p));
  if (!script) return console.log("  (no `script` here to give the command a terminal: not run)");
  const D = await Deno.makeTempDir({ prefix: "io-tty-" });
  try {
    await Deno.mkdir(`${D}/m`);
    const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: D, DENO: Deno.execPath(), TERM: "xterm" };
    const cache = Deno.env.get("DENO_DIR");
    if (cache) env.DENO_DIR = cache;
    for (const what of [["console", D, "devices"], ["console", D, "model"]]) {
      const p = new Deno.Command(script, { args: ["-qec", `sh ${repo}/demo/box.sh ${what.join(" ")}`, "/dev/null"], env, clearEnv: true, stdin: "piped", stdout: "piped", stderr: "piped" }).spawn();
      // (the terminal stays open, as a person's does, until the command has ended or has waited on them for 15 s)
      const ended = p.output();
      const done = await Promise.race([ended.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 15_000))]);
      await p.stdin.close().catch(() => {});
      if (!done) p.kill("SIGKILL");
      const out = await ended, said = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
      assert(done && !said.includes("Deno requests") && !said.includes("Allow?"), `${what.join(" ")}: ${said}`);
    }
  } finally {
    await Deno.remove(D, { recursive: true });
  }
});
function existsSync(p: string): boolean {
  try {
    return Deno.statSync(p).isFile;
  } catch {
    return false;
  }
}

Deno.test("runbook: a program that is not let reach the door's socket says so, and not that the door is not running", opts, async () => {
  const w = await made();
  try {
    await Deno.writeTextFile(`${w.M}/door/vault.json`, JSON.stringify({ epoch: "A".repeat(43) }), { mode: 0o600 });
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", `--allow-read=${w.M}`, `--allow-net=unix:${w.M}/run/door.sock`, "--allow-env=HOME", `${repo}/src/main.ts`, "unlock", "--forget", "--dir", w.M],
      env: w.env,
      clearEnv: true,
      stdin: "null",
    }).output();
    const said = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
    assert(!out.success && !said.includes("not running") && said.includes("may not reach the door") && said.includes("--allow-write"), said);
    assertEquals(w.heard, []);
  } finally {
    await w.gone();
  }
});

Deno.test("runbook: stale executable with an unchanged source checksum is rebuilt before the door starts", async () => {
  if (Deno.build.os !== "linux") return;
  const w = await before({ env: "", harness: "echo" });
  try {
    const app = w.D + "/app";
    for (const dir of ["demo", "harness", "tools", "bin"]) await Deno.mkdir(app + "/" + dir, { recursive: true });
    await Deno.copyFile(repo + "/demo/box.sh", app + "/demo/box.sh");
    await Deno.copyFile(repo + "/harness/echo.sh", app + "/harness/echo.sh");
    for (const name of ["io-net", "io-scope"]) await Deno.writeTextFile(app + "/tools/" + name + ".c", name);
    // A deterministic stand-in for cc -O2 -static -o OUTPUT INPUT.
    await Deno.writeTextFile(app + "/bin/cc", '#!/bin/sh\ncat "$5" > "$4" && chmod +x "$4" && echo build >> "$HOME/count"\n', { mode: 0o700 });
    const start = async () => {
      const r = await new Deno.Command("/bin/sh", {
        args: [app + "/demo/box.sh", "door", w.D],
        clearEnv: true,
        env: { PATH: app + "/bin:/usr/bin:/bin", HOME: w.D, DENO: w.D + "/deno", OUT: w.D + "/door" },
      }).output();
      assert(r.success, new TextDecoder().decode(r.stderr));
    };
    await start();
    await start();
    assertEquals(await Deno.readTextFile(w.D + "/count"), "build\nbuild\n");
    await Deno.writeTextFile(app + "/tools/io-net", "changed");
    await start();
    assertEquals(await Deno.readTextFile(w.D + "/count"), "build\nbuild\nbuild\n");
    assertEquals(await Deno.readTextFile(app + "/tools/io-net"), "io-net");
  } finally {
    await w.gone();
  }
});
