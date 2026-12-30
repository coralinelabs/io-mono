// Blue-team hardening of how root's helper is installed (src/exec/sudo.ts, `sudo io sudo-install` in src/main.ts),
// held as invariants.
//
// BLUE-20 (the red team's "DOOR-03"): `sudo io sudo-install` copies the helper's source from Io's folder, which is
// the person's, into root's, and names it in the helper's pin (`v`) so that the door can tell a helper made from
// another version. The files were copied, and then read again to be named: two readings of a folder that the
// person's programs write, so the name could be of other bytes than root's copy. And root copied whatever stood
// in a file's place: a link there took a file that only root may read into the helper's folder, where everyone
// reads it. Where the installing failed half way, what was copied so far was left there.
//
// Held now: root reads each of the helper's files once, as the plain file at its own place under Io's folder
// (`helperSource`), names those bytes, and writes its copy from them (`putHelperSource`); what is half made is
// taken away again (in `sudoInstall`, which only root runs: not run here).
//
// Not held, and not to be had here: that Io's folder holds what Io's makers wrote. Whoever can write it as the
// person can change the very program that `sudo` is given to run.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { HELPER_DIRS, HELPER_FILES, helperSource, helperVersion, putHelperSource } from "../src/exec/sudo.ts";

/** A copy of the helper's source in a folder of this test's, as an install has it. */
async function tree() {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "io-blue-sudo-" })), src = `${dir}/io/src`;
  for (const d of HELPER_DIRS) await Deno.mkdir(`${dir}/io${d}`, { recursive: true });
  for (const f of HELPER_FILES) await Deno.copyFile(new URL(`../src/${f}`, import.meta.url), `${src}/${f}`);
  const at = (folder = src) => new URL(`file://${folder}/`);
  return { dir, src, at, close: () => Deno.remove(dir, { recursive: true }).catch(() => {}) };
}

Deno.test("sudo: the helper's source is read once, and root's copy is written from the bytes that were named", async () => {
  const w = await tree();
  try {
    const source = await helperSource(w.at());
    assertEquals([...source.files.keys()], HELPER_FILES);
    assertEquals(source.v, await helperVersion(w.at()), "the name is the one the door works out for the same folder");
    assertEquals(source.v, await helperVersion(new URL("../src/", import.meta.url)));
    // The folder changes after it was read (a file of it is another now): root's copy is of what was named.
    await Deno.writeTextFile(`${w.src}/exec/sudo.ts`, "// another program\n");
    assert(await helperVersion(w.at()) !== source.v);
    const stage = `${w.dir}/stage`;
    for (const d of HELPER_DIRS) await Deno.mkdir(`${stage}${d}`, { recursive: true });
    await putHelperSource(stage, source.files);
    assertEquals(await helperVersion(w.at(`${stage}/src`)), source.v, "root's copy is not the source that its pin names");
    for (const f of HELPER_FILES) assertEquals((await Deno.lstat(`${stage}/src/${f}`)).isFile, true);
    // (and it is written into a folder made for it: nothing that stands there already is written over or through)
    await assertRejects(() => putHelperSource(stage, source.files));
  } finally {
    await w.close();
  }
});

Deno.test("sudo: root takes the helper's source from plain files at their own places only", async () => {
  const w = await tree();
  try {
    const secret = `${w.dir}/roots-own`, was = await Deno.readFile(`${w.src}/core/bytes.ts`);
    await Deno.writeTextFile(secret, "what only root may read\n");
    const refused = async (what: string) => {
      let said = "";
      const got = await helperSource(w.at()).catch((e) => (said = (e as Error).message, undefined));
      assert(got === undefined, `${what}: root read it as the helper's source`);
      assert(said.startsWith("the helper's source core/bytes.ts ") && said.endsWith(": nothing was installed"), `${what}: ${said}`);
    };
    // A link in a file's place, to a file outside the folder ...
    await Deno.remove(`${w.src}/core/bytes.ts`);
    await Deno.symlink(secret, `${w.src}/core/bytes.ts`);
    await refused("a link to a file outside");
    // ... and to one inside it (another file is not this one);
    await Deno.remove(`${w.src}/core/bytes.ts`);
    await Deno.symlink(`${w.src}/core/keys.ts`, `${w.src}/core/bytes.ts`);
    await refused("a link to another file of the source");
    // a folder in a file's place;
    await Deno.remove(`${w.src}/core/bytes.ts`);
    await Deno.mkdir(`${w.src}/core/bytes.ts`);
    await refused("a folder");
    await Deno.remove(`${w.src}/core/bytes.ts`);
    // a link in the place of a folder on the way to it.
    await Deno.writeFile(`${w.src}/core/bytes.ts`, was);
    await Deno.rename(`${w.src}/core`, `${w.dir}/elsewhere`);
    await Deno.symlink(`${w.dir}/elsewhere`, `${w.src}/core`);
    await refused("a link in a folder's place");
    await Deno.remove(`${w.src}/core`);
    await Deno.rename(`${w.dir}/elsewhere`, `${w.src}/core`);
    // As it was again, it is read; and also where Io's folder itself is reached by a link, as an install may put it.
    const whole = await helperSource(w.at());
    await Deno.symlink(`${w.dir}/io`, `${w.dir}/current`);
    assertEquals((await helperSource(w.at(`${w.dir}/current/src`))).v, whole.v);
    // One of its files missing: nothing is named.
    await Deno.remove(`${w.src}/core/hqc/LICENSE`);
    await assertRejects(() => helperSource(w.at()));
  } finally {
    await w.close();
  }
});
