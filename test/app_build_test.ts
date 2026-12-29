import { assert, assertEquals } from "./assert.ts";

Deno.test("app build leaves existing output and ZIP intact when an input is missing or unreadable", async () => {
  const root = decodeURIComponent(new URL("..", import.meta.url).pathname);
  const dir = await Deno.makeTempDir(), out = `${dir}/app`;
  try {
    await Deno.mkdir(out);
    await Deno.writeTextFile(`${out}/app.js`, "previous app");
    await Deno.writeTextFile(`${out}.zip`, "previous package");
    // Deny a read after bundling so this also exercises cleanup of partial output on a clean checkout.
    for (const [installer, expected] of [
      [`${dir}/missing.sh`, "missing.sh"],
      [`${root}deploy/relay-cf/install.sh.in`, "dusk.webp"],
    ]) {
      const result = await new Deno.Command(Deno.execPath(), {
        args: [
          "run", "--cached-only", "--allow-read", `--deny-read=${root}app/dusk.webp`, "--allow-write", "--allow-run",
          "--allow-env", `${root}app/build.ts`, "--extension", "--installer", installer, "--out", out,
        ],
      }).output();
      const error = new TextDecoder().decode(result.stderr);
      assert(!result.success && error.includes(expected), error);
      assertEquals(await Deno.readTextFile(`${out}/app.js`), "previous app");
      assertEquals(await Deno.readTextFile(`${out}.zip`), "previous package");
      assertEquals((await Array.fromAsync(Deno.readDir(dir))).map((f) => f.name).sort(), ["app", "app.zip"]);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
