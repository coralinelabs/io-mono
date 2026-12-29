// A workspace from before it was a machine, carried into the machine (SPEC §14; src/door/earlier.ts): its folders stay
// where they are whatever happens, each is carried once, what failed is carried at the next start, and the shared
// folder's files come over as the group's to read and write. The machine here is a stand-in for its `put`, which
// unpacks what it is given into a folder of its own, or fails where the test says.
import { assert, assertEquals } from "./assert.ts";
import { carry, earlier } from "../src/door/earlier.ts";

const quiet = { said: () => {}, failed: () => {} };
const listed = async (dir: string) => (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).sort();

/** A workspace's folder as the Io before the machine left it: files of its user's alone, as its umask made them. */
async function before() {
  const at = await Deno.makeTempDir({ prefix: "io-before-" });
  for (const d of ["root", "work/proj", "shared/docs", "home/visits", "screen"]) await Deno.mkdir(`${at}/${d}`, { recursive: true, mode: 0o700 });
  const files: Record<string, string> = { "work/proj/data.txt": "written before the update\n", "shared/from-before.txt": "shared before\n", "shared/docs/a.md": "# a\n", "root/notes.txt": "the agent's\n", "home/visits/v.txt": "visits'\n" };
  for (const [p, text] of Object.entries(files)) await Deno.writeTextFile(`${at}/${p}`, text, { mode: 0o600 });
  for (const d of ["root", "work", "work/proj", "shared", "shared/docs", "home/visits"]) await Deno.chmod(`${at}/${d}`, 0o700);
  return at;
}

/** The machine's put: what it is given unpacked into `<into>` under `machine` (as the machine's tar does), or a failure for the folders named. */
function machine(root: string, failing = new Set<string>()) {
  const got: string[] = [];
  const put = async (user: string, into: string, tar: AsyncIterable<Uint8Array>) => {
    got.push(`${user} ${into}`);
    const bytes = new Uint8Array(await new Response(ReadableStream.from(tar)).arrayBuffer());
    if (failing.has(into)) throw new Error("no room left in the machine");
    await Deno.mkdir(`${root}${into}`, { recursive: true });
    const flags = Deno.build.os === "linux" ? ["--no-overwrite-dir"] : [];
    const p = new Deno.Command("tar", { args: ["--no-same-owner", ...flags, "-C", `${root}${into}`, "-xf", "-"], stdin: "piped", stdout: "null", stderr: "piped" }).spawn();
    const w = p.stdin.getWriter();
    await w.write(bytes);
    await w.close();
    assert((await p.output()).success, "the machine's tar took it");
    // (and what the archive said of each file's rights, as the machine's tar is given them)
    const t = await new Deno.Command("tar", { args: ["-tvf", "-"], stdin: "piped", stdout: "piped" }).spawn();
    const tw = t.stdin.getWriter();
    await tw.write(bytes);
    await tw.close();
    modes.push(...new TextDecoder().decode((await t.output()).stdout).split("\n").filter(Boolean).map((l) => `${into} ${l.split(/\s+/)[0]} ${l.split(/\s+/).at(-1)?.replace(/^\.\//, "")}`));
  };
  const modes: string[] = [];
  return { put, got, modes };
}

Deno.test("earlier: the folders from before the machine stay where they are; each is carried once; one that failed is said, kept, and carried at the next start; then the whole is marked", async () => {
  const at = await before(), inside = await Deno.makeTempDir();
  try {
    const was = await listed(at);
    assert(await earlier(at), "a workspace from before, not carried yet");
    const failed: string[] = [];
    const first = machine(inside, new Set(["/shared"]));
    assertEquals(await carry(at, first.put, { said: () => {}, failed: (l) => failed.push(l) }), false);
    assertEquals(first.got, ["cora /work", "cora /shared", "cora /home/cora/before-machine", "visits /home/visits/before-machine"]);
    assert(failed.length === 1 && failed[0].includes("(shared)") && failed[0].includes("carried again at the next start"), failed.join());
    // nothing was moved: the Io before the machine, put back now, finds its workspace as it left it
    assertEquals(await listed(at), [...was, "carried.home-visits", "carried.root", "carried.work"].sort());
    assertEquals(await Deno.readTextFile(`${at}/work/proj/data.txt`), "written before the update\n");
    assert(await earlier(at), "what was not carried is still to be carried");
    // the next start carries what is left, and that alone: what came over is not carried over what was done since
    await Deno.writeTextFile(`${inside}/work/proj/data.txt`, "changed in the machine since\n");
    const second = machine(inside);
    assertEquals(await carry(at, second.put, quiet), true);
    assertEquals(second.got, ["cora /shared"]);
    assertEquals(await Deno.readTextFile(`${inside}/work/proj/data.txt`), "changed in the machine since\n");
    assertEquals([await Deno.readTextFile(`${inside}/shared/from-before.txt`), await earlier(at)], ["shared before\n", false]);
    assertEquals((await listed(at)).filter((n) => !n.startsWith("carried")), was);
    assertEquals(machine(inside).got, []);
  } finally {
    await Deno.remove(at, { recursive: true });
    await Deno.remove(inside, { recursive: true });
  }
});

Deno.test("earlier: a start cut off after its machine was made still carries everything at the next: whether a machine is there is nothing to it", async () => {
  const at = await before(), inside = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${at}/disk.raw`, "");
    assert(await earlier(at));
    const m = machine(inside);
    assertEquals(await carry(at, m.put, quiet), true);
    assertEquals(m.got.length, 4);
    // and a folder with none of the earlier workspace's folders in it is no workspace from before
    const empty = await Deno.makeTempDir();
    assertEquals(await earlier(empty), false);
    await Deno.remove(empty);
  } finally {
    await Deno.remove(at, { recursive: true });
    await Deno.remove(inside, { recursive: true });
  }
});

Deno.test("earlier: the shared folder gains group access on Linux; the agents' homes and the projects keep their rights", async () => {
  const at = await before(), inside = await Deno.makeTempDir();
  try {
    const m = machine(inside);
    assertEquals(await carry(at, m.put, quiet), true);
    const of = (into: string) => m.modes.filter((l) => l.startsWith(`${into} `)).map((l) => l.split(" ").slice(1).join(" ")).sort();
    assertEquals(of("/shared"), Deno.build.os === "linux"
      ? ["-rw-rw---- docs/a.md", "-rw-rw---- from-before.txt", "drwxrwx--- docs/"]
      : ["-rw------- docs/a.md", "-rw------- from-before.txt", "drwx------ docs/"]);
    assertEquals(of("/work"), ["-rw------- proj/data.txt", "drwx------ proj/"]);
    assertEquals(of("/home/cora/before-machine"), ["-rw------- notes.txt"]);
  } finally {
    await Deno.remove(at, { recursive: true });
    await Deno.remove(inside, { recursive: true });
  }
});

Deno.test("earlier: neither a failed directory listing nor a failed archive marks a folder as carried", {
  ignore: Deno.uid() === 0, // root can still read both
}, async () => {
  const at = await Deno.makeTempDir(), inside = await Deno.makeTempDir();
  const work = `${at}/work`, file = `${work}/unreadable`;
  await Deno.mkdir(work);
  try {
    await Deno.writeTextFile(file, "kept");
    const m = machine(inside);
    await Deno.chmod(work, 0o100); // find fails, tar can make a valid empty archive
    assertEquals(await carry(at, m.put, quiet), false);
    assertEquals(await listed(at), ["work"]);
    await Deno.chmod(work, 0o700);
    await Deno.chmod(file, 0o000); // find succeeds, tar fails
    assertEquals(await carry(at, m.put, quiet), false);
    assertEquals(await listed(at), ["work"]);
    await Deno.chmod(file, 0o600);
    assert(await carry(at, m.put, quiet));
    assertEquals(await Deno.readTextFile(`${inside}/work/unreadable`), "kept");
  } finally {
    await Deno.chmod(work, 0o700);
    await Deno.remove(at, { recursive: true });
    await Deno.remove(inside, { recursive: true });
  }
});
