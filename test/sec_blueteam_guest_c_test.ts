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
// BLUE-28, beside it. The guest emptied each of those folders and made it the slot's alone afterwards. A worker may
// open its folder to every user while it runs; a program of another user's that was still running could then put a
// file into it between its being found empty and its being closed, and the slot was given on with that file in it.
// Now a folder is closed to others first. And the passes that BLUE-24 brought (what lay too deep is moved up and
// goes in the next pass) had no end where each pass found something new to take away, which a folder that such a
// program keeps writing into gives it: there are RM_PASSES of them now, and then the slot is said not to be clear.
//
// What is tested is the guest's own code, built with the test's `main` in place of its own, so that nothing here
// starts the guest, ends anybody's programs, or needs root: `wipe_pool_slot` is given folders of the test's, and
// so is the sweep of what a user left in the temporary folders (`rm_owned_in_root`), which takes away what is the
// caller's own under the folder it is given, and is given none but one this test made.
import { assert, assertEquals } from "./assert.ts";

const SOURCE = new URL("../tools/io-guest.c", import.meta.url).pathname;
const HARNESS = `#define _GNU_SOURCE
#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
/* What the test watches of the guest's code, by standing in for two calls that it makes.
   Every removal: one made right in the slot's home or in its own folder while others may still write there is
   counted (\`io_test_open\`).
   Every start of a pass over a folder: where that folder is \`io_test_busy\`, one more file is put into it first,
   as a program of another user's does that keeps writing into a folder the worker opened to it. */
static ino_t io_test_tops[2], io_test_busy;
static int io_test_open, io_test_put;
static int io_test_unlinkat(int fd, const char *name, int flags) {
  struct stat st;
  if (fstat(fd, &st) == 0 && (st.st_ino == io_test_tops[0] || st.st_ino == io_test_tops[1]) && (st.st_mode & 022)) io_test_open++;
  return unlinkat(fd, name, flags);
}
static void io_test_rewinddir(DIR *d) {
  struct stat st;
  if (io_test_busy && fstat(dirfd(d), &st) == 0 && st.st_ino == io_test_busy) {
    char name[32];
    snprintf(name, sizeof(name), "again.%d", io_test_put++);
    int fd = openat(dirfd(d), name, O_CREAT | O_WRONLY | O_CLOEXEC, 0600);
    if (fd >= 0) close(fd);
  }
  rewinddir(d);
}
#define unlinkat io_test_unlinkat
#define rewinddir io_test_rewinddir
#define main io_guest_main
#include ${JSON.stringify(SOURCE)}
#undef main
#undef rewinddir
#undef unlinkat
/* wipe <homes> <slots> <name> [busy]: the slot's two folders are cleared. 0 when nothing of the worker's stayed,
     1 when something did, 3 when something was taken out of one of the two while others could still write there.
     With "busy", the home is one that keeps filling, and how often it was filled is printed.
   sweep <folder>: what is the caller's under a folder of this test's goes, as a user's does in /tmp */
int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "sweep") == 0) {
    if (!strstr(argv[2], "/io-blue-guest-c-")) return 2;
    return rm_owned_in_root(argv[2], getuid()) ? 0 : 1;
  }
  if (argc != 4 && !(argc == 5 && strcmp(argv[4], "busy") == 0)) return 2;
  UserInfo u;
  memset(&u, 0, sizeof(u));
  snprintf(u.name, sizeof(u.name), "%s", argv[3]);
  u.uid = getuid();
  u.gid = getgid();
  snprintf(u.home, sizeof(u.home), "%s/%s", argv[1], argv[3]);
  char slot[2048];
  snprintf(slot, sizeof(slot), "%s/%s", argv[2], argv[3]);
  struct stat st;
  if (lstat(u.home, &st) == 0 && S_ISDIR(st.st_mode)) io_test_tops[0] = st.st_ino;
  if (lstat(slot, &st) == 0 && S_ISDIR(st.st_mode)) io_test_tops[1] = st.st_ino;
  if (argc == 5) io_test_busy = io_test_tops[0];
  bool clean = wipe_pool_slot(argv[1], argv[2], &u, getgid());
  if (argc == 5) printf("%d\\n", io_test_put);
  return io_test_open ? 3 : clean ? 0 : 1;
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
      // (both opened to every user, as a worker can open what is its own)
      await Deno.chmod(slot, 0o777);
      await Deno.chmod(home, 0o777);

      const first = await wipe("sub01");
      assertEquals(first, 0, `the slot was not said to be clear (1), or something was taken out of a folder that others could still write (3): ${first}`);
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

      // A home that keeps filling: something new is in it at each pass. The guest does not stay at it for ever: after
      // its passes it says that the slot is not clear. (Left to run, the guest before this did not come back: 124.)
      await Deno.writeTextFile(`${home}/left`, "old");
      const busy = await new Deno.Command("/usr/bin/timeout", { args: ["60", bin, homes, slots, "sub01", "busy"], stdout: "piped", stderr: "null" }).output();
      assertEquals([busy.code, new TextDecoder().decode(busy.stdout).trim()], [1, "4096"], "a home that keeps filling: [how the cleanup ended, how often it was filled]");
      assertEquals(await wipe("sub01"), 0, "the same home, no longer filling, was not cleared");
      assertEquals(await names(home), []);

      // What a user left in a temporary folder goes however deep it lies, too, and a stuck entry reports failure.
      const swept = `${root}/swept`;
      await Deno.mkdir(`${swept}/its`, { recursive: true });
      await Deno.writeTextFile(`${swept}/its/a.txt`, "left");
      await deep(swept, 300);
      assertEquals((await new Deno.Command(bin, { args: ["sweep", swept], stdout: "null", stderr: "null" }).output()).code, 0);
      assertEquals(await names(swept), [], "something of the user's was left in the temporary folder");
      if (Deno.uid() !== 0) {
        await Deno.mkdir(`${swept}/stuck`);
        await Deno.writeTextFile(`${swept}/stuck/x`, "stays");
        await Deno.chmod(`${swept}/stuck`, 0o000);
        try {
          assertEquals((await new Deno.Command(bin, { args: ["sweep", swept], stdout: "null", stderr: "null" }).output()).code, 1, "sweep reported clean with stuck owned entry");
        } finally {
          await Deno.chmod(`${swept}/stuck`, 0o700);
        }
      }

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
