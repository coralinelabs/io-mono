// A harness's recipe as Io takes it (SPEC §14): read once, as a regular file of at most RECIPE_MOST bytes, through one
// opened descriptor, and its protocol taken from the line in those very bytes. Those bytes, and nothing read later, are
// what the sandbox runs: the door stages them in a file of its own for its start, which the sandbox is shown read-only
// and runs by its path there. So whoever can change the recipe's folder cannot have one file checked and another run,
// nor have the door (which may read the whole computer) read a file of theirs choosing into the sandbox; and nothing
// of a recipe is on a command line, where every user of the computer could read it.

/** The most a recipe may be: a script that installs and starts a harness, read whole into memory. */
export const RECIPE_MOST = 256 * 1024;

/**
 * Reads a recipe once. The path must name a regular file (a link, a pipe or a device is never opened, so nothing
 * waits on one), the file opened must be that very one (by its device and its number), and it must be of at most
 * `RECIPE_MOST` bytes, also as it is read. Gives its bytes, the protocol its line says (`# io-protocol: <word>`) if it
 * says one, and `own` where it says that its harness asks no model of the box's (`# io-model: none`).
 */
export async function readRecipe(path: string): Promise<{ bytes: Uint8Array; said?: string; own?: true }> {
  const seen = await Deno.lstat(path);
  if (!seen.isFile) throw new Error(`${path} is not a file`);
  const f = await Deno.open(path, { read: true });
  try {
    const now = await f.stat();
    if (!now.isFile || now.dev !== seen.dev || now.ino !== seen.ino) throw new Error(`${path} changed while it was read`);
    const most = `${path} is more than a recipe may be (${RECIPE_MOST / 1024} KiB)`;
    if (now.size > RECIPE_MOST) throw new Error(most);
    const buf = new Uint8Array(RECIPE_MOST + 1);
    let n = 0;
    for (let got = await f.read(buf); got !== null; got = await f.read(buf.subarray(n))) {
      if ((n += got) > RECIPE_MOST) throw new Error(most);
    }
    const bytes = buf.slice(0, n);
    const text = new TextDecoder().decode(bytes);
    return { bytes, said: text.match(/^# io-protocol: ([a-z]+)$/m)?.[1], ...(/^# io-model: none$/m.test(text) ? { own: true as const } : {}) };
  } finally {
    f.close();
  }
}

/** Fixed companions to the bundled recipes. An operator-supplied recipe cannot select files from the host. */
export function recipeFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of ["setup.ts", "package.json", "package-lock.json"]) {
    files[`harness-${name}`] = decodeURIComponent(new URL(`../../harness/locked/${name}`, import.meta.url).pathname);
  }
  return files;
}
