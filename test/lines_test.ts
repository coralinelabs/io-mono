// The lines a person runs (src/core/setup.ts `installLine`), as the extension's note, its line by hand, the recovery
// key's file and the pages give them, run under the shells a computer most often has as sh (and bash, and zsh where
// it is there) against a relay of this tree on this computer (src/relay/relay.ts, with a folder of releases): by a kept
// hash the installer is checked and run; by a retired or unknown one the relay's words are printed and nothing is run
// or checked; and what a relay says is printed as words.
import { assert, assertEquals } from "./assert.ts";
import { installLine } from "../src/core/setup.ts";
import { Relay, releaseFolder } from "../src/relay/relay.ts";
import { notGiven, type Retired, sha256 } from "../src/relay/releases.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
const text = new TextDecoder();

/** A release as build-package.sh makes one, as a stand-in: a package, and an installer that names its hash and says what it was run with. */
async function release(tag: string, size: number) {
  const pkg = new Uint8Array(size).map((_, i) => (i * 31 + tag.length) & 255), p = await sha256(pkg);
  const install = `#!/bin/sh\n# the installer of ${tag}\nIO_SHA256=${p} # of Io's package\necho "the installer of ${tag} ran: \${IO_LINK_FILE:-}\${IO_RECOVER:-}"\n`;
  return { install, pkg, installer: await sha256(install), package: p };
}
const retire = (sha: string, why: string): Retired => ({ sha256: sha, why, at: "2026-12-02T12:00:00Z" });

/** A port of this run's own (48400 to 48499), on this computer's loopback. */
function serveHere(handler: (req: Request) => Response | Promise<Response>): { url: string; server: Deno.HttpServer } {
  for (let port = 48400; port < 48500; port++) {
    try {
      const server = Deno.serve({ hostname: "127.0.0.1", port, onListen() {} }, handler);
      return { url: `http://127.0.0.1:${port}`, server };
    } catch (e) {
      if (!(e instanceof Deno.errors.AddrInUse)) throw e;
    }
  }
  throw new Error("no port free from 48400 to 48499");
}

/** The shells a line is pasted into: sh, and bash and zsh where they are, each once (sh is dash on most systems). */
const shells = [...new Map(["/bin/sh", "/bin/bash", "/usr/bin/zsh"].flatMap((s) => {
  try {
    return [[Deno.realPathSync(s), s] as const];
  } catch {
    return [];
  }
})).values()];

Deno.test("lines: as the extension, the recovery key's file and the pages give them, against a relay on this computer: by a kept hash the installer is checked and run; by a retired or unknown one, or from a relay that cannot be reached, the relay's words (or curl's) and nothing run or checked; another file under the hash stops at sha256sum's FAILED", opts, async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-lines-" });
  const one = await release("one", 1000), older = await release("older", 900), unknown = await sha256("an installer the service never had");
  // (the release before, kept in the relay's folder, and this one's, which it was started with)
  await releaseFolder(`${dir}/releases`, older);
  const why = "a line from an extension of last week";
  const relay = new Relay({ install: one.install, pkg: one.pkg, releases: (await releaseFolder(`${dir}/releases`, one)).kept, retired: [retire(older.installer, why)] });
  const info = { remoteAddr: { transport: "tcp", hostname: "127.0.0.1", port: 1 } } as Deno.ServeHandlerInfo;
  const here = serveHere((req) => req.url.includes("/lies/") ? new Response(older.install) : req.url.includes("/says/") ? new Response("\x1b]0;a title\x07words\x1b[2J and more\n", { status: 410 }) : relay.handle(req, info));
  try {
    const run = async (shell: string, line: string) => {
      await Deno.mkdir(`${dir}/home`, { recursive: true });
      const out = await new Deno.Command(shell, { args: ["-c", line], env: { HOME: `${dir}/home`, TMPDIR: dir, PATH: "/usr/bin:/bin" }, clearEnv: true, stdout: "piped", stderr: "piped" }).output();
      return { code: out.code, out: text.decode(out.stdout) + text.decode(out.stderr) };
    };
    for (const shell of shells) {
      const kinds = { note: `IO_LINK_FILE=~/.io-setup-link`, byHand: "", recover: `IO_RECOVER=mara IO_RELAY=${here.url}` };
      for (const [kind, env] of Object.entries(kinds)) {
        const ok = await run(shell, installLine(here.url, one.installer, env)), given = kind === "note" ? `${dir}/home/.io-setup-link` : kind === "recover" ? "mara" : "";
        assertEquals([ok.code, ok.out.split("\n").filter(Boolean).map((l) => l.replace(/^.*\/install\.sh: /, ""))], [0, ["OK", `the installer of one ran: ${given}`]], `${shell}, ${kind}: ${ok.out}`);
      }
      for (const [sha, words] of [[older.installer, notGiven("installer", why, `${here.url}/`)], [unknown, notGiven("installer", undefined, `${here.url}/`)]]) {
        const no = await run(shell, installLine(here.url, sha, "IO_LINK_FILE=~/.io-setup-link"));
        assertEquals([no.code !== 0, no.out], [true, words], `${shell}: the relay's words, and nothing more (no check, no run)`);
      }
      // what the relay says is printed as words: no character of a terminal's controls reaches the terminal
      const odd = await run(shell, installLine(`${here.url}/says`, unknown));
      assertEquals([odd.code !== 0, odd.out], [true, "]0;a titlewords[2J and more\n"], `${shell}: printable characters only`);
      // a relay that answers 200 with another file under the hash: sha256sum says FAILED, as before, and nothing runs
      const lie = await run(shell, installLine(`${here.url}/lies`, one.installer));
      assert(lie.code !== 0 && lie.out.includes("FAILED") && !lie.out.includes("ran"), `${shell}: ${lie.out}`);
      // one that cannot be reached: curl's own words, and nothing run or checked
      const gone = await run(shell, installLine("http://127.0.0.1:1", one.installer));
      assert(gone.code !== 0 && gone.out.startsWith("curl: (7)") && !gone.out.includes("OK") && !gone.out.includes("ran"), `${shell}: ${gone.out}`);
    }
    assert(shells.length >= 2, `under at least two shells (${shells.join(", ")})`);
  } finally {
    await here.server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});
