// Blue-team hardening of what runs in the workspace (src/inside), held as invariants.
//
// BLUE-11 (the red team's "INSIDE-02"): the desktop's service (src/inside/screen.ts) tells the person's calls from
// the agent's by the socket they come in at, and the person's carry the person's token as well, which the door gives
// it at each start. Given no token, the service checked none: `person && PERSON !== undefined && …`. Every caller at
// the person's socket was then the person, who may take the desktop from the agent and watch it while it is held. Now
// a service that was given no token answers no call as the person's, and does not start.
//
// The service is run here in a process of its own with exactly the environment each case names, as the door runs it.
import { assert, assertEquals } from "./assert.ts";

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
