import { createHash } from "node:crypto";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { BareMetal } from "../src/door/workspace/bare-metal.ts";
import { CloudHypervisor } from "../src/door/workspace/cloud-hypervisor.ts";
import { MacOsVzWorkspace } from "../src/door/workspace/macos-vz.ts";
import { createQcow2Overlay, inspectDisk } from "../src/door/workspace/qcow2.ts";
import { Wsl2Workspace } from "../src/door/workspace/wsl2.ts";
import type { WorkspaceOptions } from "../src/door/workspace/index.ts";

const dec = new TextDecoder();

async function fixture(run: (tmp: string, o: WorkspaceOptions) => Promise<void>) {
  const tmp = await Deno.realPath(await Deno.makeTempDir({ prefix: "io-ws-" }));
  try {
    await run(tmp, {
      dir: `${tmp}/vm`,
      reach: `${tmp}/reach`,
      network: `${tmp}/net`,
      tools: { net: "unused", scope: "unused" },
      kit: `${tmp}/kit`,
      opt: {},
    });
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

Deno.test("bare shutdown drains root and orphaned workers before cleaning private homes and temporary files", async () => {
  await fixture(async (tmp, o) => {
    const ws = new BareMetal({ ...o, bareMetal: true });
    await ws.prepare();
    await ws.start();
    const root = ws.as("root").spawn(["/bin/sleep", "60"]);
    const waiting = root.output();
    try {
      await assertRejects(() => ws.end("root"), "refusing");
      const worker = await ws.agent("sub32").spawn([
        "/bin/sh",
        "-ec",
        `
        test "$USER" = sub32
        test "$TMPDIR" = "$TEMP" && test "$TMPDIR" = "$TMP"
        mkdir -p "$HOME/.io-runs/runs"
        touch "$HOME/.io-runs/runs/secret" "$TMPDIR/secret"
        trap '' TERM
        sleep 60 >/dev/null 2>&1 &
        echo "$HOME|$TMPDIR|$!"
      `,
      ]).output();
      assert(worker.success, dec.decode(worker.stderr));
      const [home, temp, pid] = dec.decode(worker.stdout).trim().split("|");
      assertEquals(home, `${o.dir}/bare/home/agent-sub32`);
      assert(temp.startsWith(home + "/"));
      await Deno.writeTextFile(`${tmp}/outside`, "keep");
      await Deno.symlink(`${tmp}/outside`, `${home}/link`);
      const original = Object.getOwnPropertyDescriptor(Deno, "Command")!;
      Object.defineProperty(Deno, "Command", {
        configurable: true,
        value: class {
          constructor(command: string) {
            assertEquals(command, "/bin/ps");
          }
          output() {
            return Promise.resolve({ success: false, stdout: new Uint8Array() });
          }
        },
      });
      try {
        await assertRejects(() => ws.end("sub32"), "cannot verify");
        assert((await Deno.stat(`${temp}/secret`)).isFile, "cleanup must wait for confirmation");
      } finally {
        Object.defineProperty(Deno, "Command", original);
      }
      const stopping = ws.stop();
      await assertRejects(() => ws.agent("sub32").spawn(["/bin/false"]).output(), "stopping");
      await stopping;
      assert(!(await waiting).success);
      assertEquals(ws.health().state, "stopped");
      const state = await new Deno.Command("/bin/ps", { args: ["-o", "stat=", "-p", pid] }).output();
      assert(/^Z|^$/.test(dec.decode(state.stdout).trim()), "a descendant outlived its worker slot");
      assertEquals((await Deno.stat(home)).mode! & 0o777, 0o700);
      assertEquals(await Array.fromAsync(Deno.readDir(home)), []);
      assertEquals(await Deno.readTextFile(`${tmp}/outside`), "keep");
    } finally {
      await ws.stop();
      await waiting;
    }
  });
});

Deno.test("bare mount arguments, cwd and tar destinations stay inside their mount, including through symlinks", async () => {
  await fixture(async (tmp, o) => {
    const ws = new BareMetal({ ...o, bareMetal: true });
    await ws.prepare();
    try {
      const sb = ws.as("cora");
      const mapped = await sb.spawn(["/bin/echo", "/work/uploads/../file"]).output();
      assertEquals(dec.decode(mapped.stdout).trim(), ws.workDir + "/file");
      for (const arg of ["/opt/io/../work", "/work/../../outside", "/shared/../work", "/run/io-desktop/../tmp"]) {
        await assertRejects(() => sb.spawn(["/bin/echo", arg]).output(), "outside");
      }
      await assertRejects(() => sb.spawn(["/bin/pwd"], { cwd: "/work/../opt" }).output(), "outside");
      await Deno.symlink(tmp, `${ws.sharedDir}/link`);
      await assertRejects(() => sb.spawn(["/bin/echo", "/shared/link/data"]).output(), "symlink");
      const archive = () => ReadableStream.from([new Uint8Array(1024)]);
      for (const into of ["/work/../tmp", "/home/cora/../../bad", "/etc", "/shared/link/new"]) {
        await assertRejects(() => ws.put("cora", into, archive()), "bare workspace");
      }
      await assertRejects(() => Deno.stat(`${tmp}/new`));
      await Deno.writeTextFile(`${tmp}/data`, "imported");
      const tar = await new Deno.Command("/usr/bin/tar", {
        args: ["-C", tmp, "-cf", "-", "data"],
        clearEnv: true,
      }).output();
      assert(tar.success);
      const old = Deno.env.get("TAR_OPTIONS");
      Deno.env.set("TAR_OPTIONS", "--invalid-host-option");
      try {
        await ws.put("cora", "/home/cora/before-machine", ReadableStream.from([tar.stdout]));
      } finally {
        if (old === undefined) Deno.env.delete("TAR_OPTIONS");
        else Deno.env.set("TAR_OPTIONS", old);
      }
      assertEquals(await Deno.readTextFile(`${o.dir}/bare/home/cora/before-machine/data`), "imported");
    } finally {
      await ws.stop();
    }
  });
});

Deno.test("cloud restores accept only valid snapshots, canonical trusted base and ancestor directories", async () => {
  await fixture(async (tmp, o) => {
    const snapshotRoot = `${tmp}/snaps`, restore = `${snapshotRoot}/new`, prior = `${snapshotRoot}/prior`;
    for (const dir of [o.kit, restore, prior, `${tmp}/snaps-other`]) await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(`${o.kit}/vmm`, "");
    await Deno.writeTextFile(`${o.kit}/image.raw`, "");
    await Deno.writeTextFile(`${restore}/disk.qcow2`, "base");
    await Deno.symlink(`${tmp}/snaps-other`, `${restore}/escape`);
    await Deno.symlink(tmp, `${o.kit}/escape`);
    const original = {
      id: "s_123abc",
      dir: restore,
      diskFile: "disk.qcow2",
      memory: 2 ** 30,
      cpus: 1,
      created: new Date().toISOString(),
      ancestors: [{ id: "previous", dir: prior }],
      baseDir: o.kit,
      baseFile: "image.raw",
    };
    const vm = new CloudHypervisor({ ...o, snapshotRoot, restore });
    const set = (patch: Record<string, unknown>) =>
      Deno.writeTextFile(`${restore}/meta.json`, JSON.stringify({ ...original, ...patch }));
    for (
      const patch of [
        { id: "x/y" },
        { id: "x..y" },
        { id: "x,y" },
        { id: null },
        { diskFile: "../disk.qcow2" },
        { diskFile: "a..b.raw" },
        { diskFile: "a,b.raw" },
        { diskFile: "disk.img" },
        { diskFile: "/a.raw" },
        { baseDir: tmp },
        { baseDir: `${o.kit}/escape` },
        { baseFile: "../base" },
        { ancestors: null },
        { ancestors: [{ id: "previous", dir: `${restore}/escape` }] },
        { ancestors: [{ id: "../invalid", dir: prior }] },
        { ancestors: [{ id: original.id, dir: prior }] },
        { ancestors: [{ id: "s0", dir: `${tmp}/snaps-other` }] },
        { cpus: "1" },
        { memory: -1 },
        { created: 12 },
        { hasSeed: 1 },
        { extra: "x" },
      ]
    ) {
      await set(patch);
      await assertRejects(() => vm.prepare(), "snapshot");
    }
    await Deno.symlink(`${o.kit}/image.raw`, `${restore}/disk.raw`);
    await set({ diskFile: "disk.raw" });
    await assertRejects(() => vm.prepare(), "snapshot file");
    await set({});
    await Deno.symlink(`${tmp}/missing`, `${o.dir}/disk.qcow2`);
    await assertRejects(() => vm.prepare(), "snapshot file");
    await Deno.remove(`${o.dir}/disk.qcow2`);
    await assertRejects(() => new CloudHypervisor({ ...o, restore }).prepare(), "allowed root");
    await vm.prepare();
    assertEquals((await inspectDisk(`${o.dir}/disk.qcow2`)).format, "qcow2");
  });
});

Deno.test("cloud host helpers receive only the system search path", async () => {
  await fixture(async (tmp, o) => {
    const restore = `${tmp}/snapshot`;
    await Deno.mkdir(restore);
    await Deno.mkdir(o.kit);
    await Deno.writeTextFile(`${o.kit}/vmm`, "");
    await Deno.writeTextFile(`${restore}/disk.raw`, "image");
    const meta = {
      id: "new",
      dir: restore,
      diskFile: "disk.raw",
      memory: 2 ** 30,
      cpus: 1,
      created: new Date().toISOString(),
    };
    await Deno.writeTextFile(`${restore}/meta.json`, JSON.stringify(meta));
    const original = Object.getOwnPropertyDescriptor(Deno, "Command")!;
    Object.defineProperty(Deno, "Command", {
      configurable: true,
      value: class {
        constructor(command: string, opts: Deno.CommandOptions) {
          assert(command.endsWith("/cp"));
          assert(opts.clearEnv);
          assertEquals(opts.env, { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" });
        }
        async output() {
          await Deno.copyFile(`${restore}/disk.raw`, `${o.dir}/disk.raw`);
          return { success: true };
        }
      },
    });
    try {
      await new CloudHypervisor({ ...o, restore }).prepare();
      assertEquals(await Deno.readTextFile(`${o.dir}/disk.raw`), "image");
    } finally {
      Object.defineProperty(Deno, "Command", original);
    }
  });
});

Deno.test("cloud and macOS VZ reject multicomponent opt files and invalid service names before touching paths", async () => {
  await fixture(async (_tmp, o) => {
    for (const Backend of [CloudHypervisor, MacOsVzWorkspace]) {
      const opt: Record<string, string> = {};
      const ws = new Backend({ ...o, opt });
      for (const name of ["../file", "/file", "a/b", "guest.sh", "a\\b", "x".repeat(65)]) {
        opt[name] = "unused";
        await assertRejects(() => ws.prepare(), "no name");
        delete opt[name];
      }
      for (const name of ["../service", "foo1", "", "s".repeat(25)]) {
        await assertRejects(() => ws.reach(name, "desktop"), "service");
        await assertRejects(() => Promise.resolve(ws.unreach(name)), "service");
      }
      await assertRejects(() => ws.reach("good", "missing" as "desktop"), "service");
    }
  });
});

Deno.test("qcow2 publishing ignores predictable symlinks and cleans temporary files after failure", async () => {
  await fixture(async (tmp) => {
    const destPath = `${tmp}/disk.qcow2`;
    const opts = { destPath, backingPath: "/base/image.raw", backingFormat: "raw" as const, virtualSize: 2 ** 30 };
    await Deno.writeTextFile(`${tmp}/outside`, "keep");
    await Deno.symlink(`${tmp}/outside`, `${destPath}.new`);
    await Promise.all([createQcow2Overlay(opts), createQcow2Overlay(opts)]);
    assertEquals(await Deno.readTextFile(`${tmp}/outside`), "keep");
    assertEquals(await inspectDisk(destPath), { format: "qcow2", virtualSize: 2 ** 30 });
    await Deno.mkdir(`${tmp}/folder`);
    await assertRejects(() => createQcow2Overlay({ ...opts, destPath: `${tmp}/folder` }));
    const names = (await Array.fromAsync(Deno.readDir(tmp))).map((e) => e.name).sort();
    assertEquals(names, ["disk.qcow2", "disk.qcow2.new", "folder", "outside"]);
  });
});

Deno.test("WSL imports only verified regular files and uses canonical distro names, clean env and positional arguments", async () => {
  await fixture(async (tmp, o) => {
    const dir = `${tmp}/a$HOME 'stage'/abcdefghijkl`, image = `${tmp}/rootfs.tar.gz`;
    const rootfsSha256 = createHash("sha256").update("image").digest("hex");
    const config = { ...o, image, dir, rootfsSha256 };
    const ws = new Wsl2Workspace(config);
    await Deno.symlink(tmp, `${tmp}/alias`);
    const alias = new Wsl2Workspace({ ...config, dir: dir.replace(tmp, `${tmp}/alias`) });
    const other = new Wsl2Workspace({ ...config, dir: `${tmp}/other/abcdefghijkl` });
    assertEquals(ws.distroName, alias.distroName);
    assert(ws.distroName !== other.distroName);
    const calls: string[][] = [];
    const original = Object.getOwnPropertyDescriptor(Deno, "Command")!;
    Object.defineProperty(Deno, "Command", {
      configurable: true,
      value: class {
        constructor(command: string, options: Deno.CommandOptions) {
          assert(command.endsWith("wsl.exe"));
          assert(options.clearEnv);
          assert(!options.env?.WSLENV);
          calls.push(options.args!);
        }
        output() {
          return Promise.resolve({ success: true, stdout: new Uint8Array(), stderr: new Uint8Array() });
        }
        spawn() {
          return { kill() {} };
        }
      },
    });
    try {
      await Deno.mkdir(image);
      await assertRejects(() => ws.prepare(), "regular file");
      await Deno.remove(image);
      await Deno.writeTextFile(`${tmp}/real`, "image");
      await Deno.symlink(`${tmp}/real`, image);
      await assertRejects(() => ws.prepare(), "regular file");
      await Deno.remove(image);
      await Deno.writeTextFile(image, "wrong");
      await assertRejects(() => ws.prepare(), "SHA-256");
      assert(!calls.some((args) => args.includes("--import")));
      await Deno.writeTextFile(image, "image");
      await ws.start();
      await ws.end("sub01");
      await ws.stop();
      assertEquals(calls.filter((args) => args.includes("--import")).length, 1);
      const sync = calls.find((args) => args.some((a) => a.includes("cp -a")))!;
      assert(sync.at(-3)!.includes('"$1/."') && !sync.at(-3)!.includes("$HOME"));
      assertEquals(sync.at(-1), Wsl2Workspace.toWslPath(`${ws.dir}/opt-stage`));
      const end = calls.find((args) => args.some((a) => a.includes("pkill")))!;
      assert(end.at(-3)!.includes('"$1"') && !end.at(-3)!.includes("sub01"));
      assertEquals(end.at(-1), "sub01");
    } finally {
      Object.defineProperty(Deno, "Command", original);
    }
  });
});
