// A workspace from before it was a machine (SPEC §14): its folders on the computer, in the folder its machine is made in
// (`root`, `work`, `shared`, the accounts' homes, the screen's), stay where they are and as they are. What they hold is
// carried into the machine once it is up, each folder once, as the user whose files they become; a folder that came
// over whole is marked so beside them (`carried.<folder>`), and once all have, `carried`. Nothing of them is moved or
// removed: an Io from before the machine that is put back over this one (an update that did not finish) finds its
// workspace as it left it, and a start cut off at any point carries at the next what it had not carried whole.
import { SHARED } from "./sandbox.ts";
import { visible } from "../view.ts";

/** Where each folder goes in the machine, and as whom: the projects, the shared folder, the agents' old homes beside their new ones. */
export const CARRIED = [
  ["work", "/work", "cora"],
  ["shared", SHARED, "cora"],
  ["root", "/home/cora/before-machine", "cora"],
  ["home/visits", "/home/visits/before-machine", "visits"],
] as const;

/** The machine's way to take a tar archive's files into one of its folders, as that user's own (Workspace.put). */
export type Put = (user: string, into: string, tar: AsyncIterable<Uint8Array>) => Promise<void>;

const there = (p: string) => Deno.lstat(p).then(() => true, () => false);
const folder = (p: string) => Deno.lstat(p).then((s) => s.isDirectory, () => false);
const mark = (at: string, from: string) => `${at}/carried.${from.replace("/", "-")}`;

/** Whether the folder `at` holds a workspace from before the machine with something in it not carried yet. */
export async function earlier(at: string): Promise<boolean> {
  if (await there(`${at}/carried`)) return false;
  for (const [from] of CARRIED) if (await folder(`${at}/${from}`) && !await there(mark(at, from))) return true;
  return false;
}

/**
 * Carries into the machine what the folders in `at` hold that has not come over whole yet. What is in a folder goes, by
 * name, and not the folder itself: its own times and rights are the machine's to keep. The shared folder's files are
 * the group's to read and write there as they are their owner's (§12: the Io before the machine made them its user's
 * alone, and nobody closed them on purpose). What cannot be carried is said, kept where it is, and tried again at the
 * next start: it never keeps the workspace from coming up. True when everything has come over.
 */
export async function carry(at: string, put: Put, log: { said(line: string): void; failed(line: string): void } = { said: console.log, failed: console.error }): Promise<boolean> {
  let whole = true;
  for (const [from, to, user] of CARRIED) {
    if (await there(mark(at, from)) || !await folder(`${at}/${from}`)) continue;
    try {
      // (tar says 1 for a file that changed as it was read, or that is no file: a socket a program left. No failure)
      const tar = new Deno.Command("/bin/sh", {
        args: ["-c", 'cd -- "$1" && find . -mindepth 1 -maxdepth 1 -printf "%P\\0" | exec tar $2 --null -T - -cf -', "sh", `${at}/${from}`, from === "shared" ? "--mode=g=u" : ""],
        clearEnv: true,
        env: { PATH: "/usr/bin:/bin" },
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      }).spawn();
      try {
        await put(user, to, tar.stdout);
      } catch (e) {
        try {
          tar.kill();
        } catch { /* it has ended */ }
        throw e;
      }
      if ((await tar.status).code > 1) throw new Error("the files could not be read");
      await Deno.writeTextFile(mark(at, from), `${new Date().toISOString()}\n`, { mode: 0o600 });
      log.said(`door: carried the earlier workspace's ${from} into the machine (${to})`);
    } catch (e) {
      whole = false;
      log.failed(
        `door: what the workspace held before (${from}) was not carried into its machine whole: ${visible(String((e as Error)?.message ?? e))}. It is kept in ${at}/${from}, and is carried again at the next start.`,
      );
    }
  }
  if (whole) await Deno.writeTextFile(`${at}/carried`, `${new Date().toISOString()}\n`, { mode: 0o600 });
  return whole;
}
