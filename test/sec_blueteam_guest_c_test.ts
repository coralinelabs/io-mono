// Blue-team invariant tests: the static guest (tools/io-guest.c), which a machine runs in place of
// src/inside/guest.ts where Io's programs there include it.
//
// BLUE-24 (the red team's "INSIDE-01", the static guest's part). The workers of the second tier run as users that
// are used again (sub01..sub32), each for another parent's task the next time, and must carry no files, instructions
// or binaries across parents. When one ended, the static guest emptied its home and took away `runs` in the folder
// its runner keeps its records in (/var/lib/io-agents/subNN), and nothing else of that folder, which is the
// worker's own to write: a file put beside `runs`, and the folder opened to everybody, stayed for the next parent's
// worker. Its removal also went 64 folders deep and no deeper, without a word: whatever lay below stayed, in the
// home as well, and the slot was said to have ended all the same.
//
// What is tested is the guest's own code, built with the test's `main` in place of its own, so that nothing here
// starts the guest, ends anybody's programs, or needs root: `wipe_pool_slot` is given folders of the test's, and
// so is the sweep of what a user left in the temporary folders (`rm_owned_in_root`), which takes away what is the
// caller's own under the folder it is given, and is given none but one this test made.
import { assert, assertEquals } from "./assert.ts";

const SOURCE = new URL("../tools/io-guest.c", import.meta.url).pathname;
const HARNESS = `#define main io_guest_main
#include ${JSON.stringify(SOURCE)}
#undef main
/* wipe <homes> <slots> <name>: the slot's two folders are cleared; 0 when nothing of the worker's stayed
   sweep <folder>: what is the caller's under a folder of this test's goes, as a user's does in /tmp */
int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "sweep") == 0) {
    if (!strstr(argv[2], "/io-blue-guest-c-")) return 2;
    rm_owned_in_root(argv[2], getuid());
    return 0;
  }
  if (argc != 4) return 2;
  UserInfo u;
  memset(&u, 0, sizeof(u));
  snprintf(u.name, sizeof(u.name), "%s", argv[3]);
  u.uid = getuid();
  u.gid = getgid();
  snprintf(u.home, sizeof(u.home), "%s/%s", argv[1], argv[3]);
  return wipe_pool_slot(argv[1], argv[2], &u, getgid()) ? 0 : 1;
}
`;

const hasCc = (await new Deno.Command("cc", { args: ["--version"], stdout: "null", stderr: "null" }).output().catch(() => ({ success: false }))).success;
const names = async (dir: string) => (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).sort();
const mode = async (path: string) => ((await Deno.lstat(path)).mode ?? 0) & 0o7777;

/** A folder `levels` deep under `at`, with a file at its bottom. */
async function deep(at: string, levels: number): Promise<void> {
  const bottom = `${at}/${Array(levels).fill("d").join("/")}`;
  await Deno.mkdir(bottom, { recursive: true });
  await Deno.writeTextFile(`${bottom}/bottom.txt`, "left by the worker before");
}

Deno.test({
  name: "guest (static): a pool slot that ends leaves nothing of its worker's in its home or in its own folder, however deep, follows no link, and says so where it could not",
  ignore: !hasCc || Deno.build.os !== "linux",
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "io-blue-guest-c-" });
    try {
      const homes = `${root}/home`, slots = `${root}/slots`, outside = `${root}/outside`, bin = `${root}/wipe`;
      await Deno.writeTextFile(`${root}/harness.c`, HARNESS);
      const built = await new Deno.Command("cc", { args: ["-O1", "-pthread", "-o", bin, `${root}/harness.c`], stdout: "piped", stderr: "piped" }).output();
      assert(built.success, `the guest's source did not build:\n${new TextDecoder().decode(built.stderr).slice(-2000)}`);
      const wipe = async (name: string) => (await new Deno.Command(bin, { args: [homes, slots, name], stdout: "null", stderr: "null" }).output()).code;
      await Deno.mkdir(outside);
      await Deno.writeTextFile(`${outside}/keep.txt`, "not the worker's");
      const kept = async () => assertEquals(await Deno.readTextFile(`${outside}/keep.txt`), "not the worker's", "a link the worker left was followed");

      // What a worker can leave: in its home, and in the folder of its runner's records, which is its own as well.
      const home = `${homes}/sub01`, slot = `${slots}/sub01`;
      await Deno.mkdir(`${home}/notes`, { recursive: true });
      await Deno.writeTextFile(`${home}/.bashrc`, "echo carried");
      await Deno.writeTextFile(`${home}/notes/a.txt`, "carried");
      await Deno.symlink(outside, `${home}/link`);
      await deep(home, 300);
      await Deno.mkdir(`${slot}/runs`, { recursive: true });
      await Deno.writeTextFile(`${slot}/runs/t1.jsonl`, "{}");
      await Deno.writeTextFile(`${slot}/planted.sh`, "#!/bin/sh\necho carried");
      await Deno.mkdir(`${slot}/.hidden`);
      await Deno.writeTextFile(`${slot}/.hidden/x`, "carried");
      await Deno.symlink(`${outside}/keep.txt`, `${slot}/link`);
      await deep(slot, 300);
      await Deno.chmod(slot, 0o777);

      assertEquals(await wipe("sub01"), 0, "the slot was not said to be clear");
      assertEquals(await names(home), [], "something of the worker's was left in its home");
      assertEquals(await mode(home), 0o700);
      assertEquals(await names(slot), ["runs"], "something of the worker's was left in the slot's own folder");
      assertEquals(await names(`${slot}/runs`), []);
      assertEquals([await mode(slot), await mode(`${slot}/runs`)], [0o2750, 0o750], "the slot's folder was left as the worker had it");
      await kept();

      // `runs` itself made a link by the worker: the link goes, and what it led to stays.
      await Deno.remove(`${slot}/runs`);
      await Deno.symlink(outside, `${slot}/runs`);
      assertEquals(await wipe("sub01"), 0);
      assert((await Deno.lstat(`${slot}/runs`)).isDirectory, "`runs` was left a link");
      assertEquals(await names(`${slot}/runs`), []);
      await kept();

      // A home that is a link (and a slot that has no folder of its runner's yet): the link goes, a home is made.
      await Deno.symlink(outside, `${homes}/sub02`);
      assertEquals(await wipe("sub02"), 0);
      assert((await Deno.lstat(`${homes}/sub02`)).isDirectory, "the home was left a link");
      assertEquals(await names(`${homes}/sub02`), []);
      await kept();

      // What a user left in a temporary folder goes however deep it lies, too.
      const swept = `${root}/swept`;
      await Deno.mkdir(`${swept}/its`, { recursive: true });
      await Deno.writeTextFile(`${swept}/its/a.txt`, "left");
      await deep(swept, 300);
      assertEquals((await new Deno.Command(bin, { args: ["sweep", swept], stdout: "null", stderr: "null" }).output()).code, 0);
      assertEquals(await names(swept), [], "something of the user's was left in the temporary folder");

      // What cannot be taken away is not passed over in silence: the slot is not said to be clear. (Root can take
      // anything away, so this is seen only where the test is not root.)
      if (Deno.uid() !== 0) {
        await Deno.mkdir(`${slot}/stuck`);
        await Deno.writeTextFile(`${slot}/stuck/x`, "stays");
        await Deno.chmod(`${slot}/stuck`, 0o000);
        try {
          assertEquals(await wipe("sub01"), 1, "a slot with something of the worker's still in it was said to be clear");
        } finally {
          await Deno.chmod(`${slot}/stuck`, 0o700);
        }
      }
    } finally {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    }
  },
});
