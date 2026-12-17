// Exercise the installer with small, local VM inputs. No network, KVM or real workspace required.
import { assert, assertEquals } from "./assert.ts";

async function digest(path: string, bits = 256): Promise<string> {
  const bytes = await crypto.subtle.digest(`SHA-${bits}`, await Deno.readFile(path));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

for (const [os, arch, suffix] of [["Linux", "x86_64", "X86_64"], ["Linux", "aarch64", "AARCH64"], ["Darwin", "arm64", "AARCH64"]]) {
  Deno.test(`vm-fetch: verify new and cached files offline on ${os}/${arch}`, async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-vm-fetch-" });
    const kit = `${dir}/vm kit`, mirror = `${dir}/mirror`;
    try {
      await Deno.mkdir(mirror);
      await Deno.copyFile(new URL("../tools/vm-fetch.sh", import.meta.url), `${dir}/vm-fetch.sh`);
      await Deno.writeTextFile(`${dir}/uname`, '#!/bin/sh\nif [ "$1" = -s ]; then echo "$OS"; else echo "$ARCH"; fi\n', { mode: 0o700 });
      await Deno.writeTextFile(`${dir}/curl`, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
      for (const name of ["vmm", "firmware", "disk.raw"]) await Deno.writeTextFile(`${mirror}/${name}`, name);
      const tar = await new Deno.Command("tar", { cwd: mirror, args: ["-cJf", "disk.tar.xz", "disk.raw"] }).output();
      assert(tar.success);
      // Define only this architecture's pins so a wrong selection also fails.
      const pins = [
        `VMM_URL_${suffix}=https://test.invalid/vmm`,
        `VMM_SHA256_${suffix}=${await digest(`${mirror}/vmm`)}`,
        `FIRMWARE_URL_${suffix}=https://test.invalid/firmware`,
        `FIRMWARE_SHA256_${suffix}=${await digest(`${mirror}/firmware`)}`,
        `IMAGE_URL_${suffix}=https://test.invalid/disk.tar.xz`,
        `IMAGE_SHA512_${suffix}=${await digest(`${mirror}/disk.tar.xz`, 512)}`,
        `RAW_SHA256_${suffix}=${await digest(`${mirror}/disk.raw`)}`,
      ].join("\n");
      const run = async (mismatch?: string) => {
        const result = await new Deno.Command("/bin/sh", {
          args: [`${dir}/vm-fetch.sh`, kit],
          clearEnv: true,
          env: { PATH: `${dir}:/usr/bin:/bin`, OS: os, ARCH: arch, IO_VM_FROM: mirror },
        }).output();
        const error = new TextDecoder().decode(result.stderr);
        assertEquals(result.success, !mismatch, error);
        if (mismatch) assert(error.includes(mismatch), error);
        for await (const entry of Deno.readDir(kit)) assert(!entry.name.startsWith(".fetch."));
      };

      // Even an authentic archive must produce the pinned raw image. Publish nothing on failure.
      await Deno.writeTextFile(`${dir}/vm.pins`, pins + "0");
      await run("disk.raw does not match");
      for await (const entry of Deno.readDir(kit)) throw new Error(`partial kit: ${entry.name}`);
      await Deno.writeTextFile(`${dir}/vm.pins`, pins);
      await Deno.writeTextFile(`${kit}/image.tar.xz`, "damaged cache");
      await run("image.tar.xz does not match");
      await Deno.remove(`${kit}/image.tar.xz`);
      await run();
      assertEquals(await Deno.readTextFile(`${kit}/image.raw`), "disk.raw");
      const files = os === "Linux" ? ["vmm", "firmware", "image.raw"] : ["image.raw"];
      const names = [];
      for await (const entry of Deno.readDir(kit)) names.push(entry.name);
      assertEquals(names.sort(), files.slice().sort());
      await Deno.remove(mirror, { recursive: true });
      await run(); // A correct cache needs neither the mirror nor another extraction.

      for (const name of files) {
        const path = `${kit}/${name}`;
        const original = await Deno.readFile(path);
        await Deno.writeTextFile(path, "changed");
        await run(`${name} does not match`);
        assertEquals(await Deno.readTextFile(path), "changed");
        await Deno.writeFile(path, original);
      }
      await Deno.rename(`${kit}/image.raw`, `${kit}/disk.raw`);
      await Deno.symlink("disk.raw", `${kit}/image.raw`);
      await run("expected a regular VM file");
      assertEquals(await Deno.readTextFile(`${kit}/disk.raw`), "disk.raw");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
