// macOS workspace backend using Apple Virtualization.framework (tools/io-vm-darwin).
// Requires macOS 13+ (Apple Silicon arm64 or Intel x86_64) and Xcode Command Line Tools (`swiftc` + `codesign`)
// so `tools/io-vm-darwin` is signed with `com.apple.security.virtualization`.
// Fails closed if the helper binary or Debian cloud image is missing—never weakens isolation silently.
import type { Sandbox } from "../sandbox.ts";
import type { Workspace, WorkspaceHealth, WorkspaceOptions } from "./index.ts";
import type { SERVICES } from "./seed.ts";

const GIB = 2 ** 30;

export class DarwinVZ implements Workspace {
  readonly kind = `Apple Virtualization.framework (${Deno.build.arch})`;
  #o: WorkspaceOptions;
  #proc?: Deno.ChildProcess;
  #health: WorkspaceHealth = { state: "stopped", since: Date.now() };
  #onUp: (() => Promise<void>)[] = [];
  #onDown: (() => void)[] = [];
  #helper: string;

  constructor(o: WorkspaceOptions) {
    this.#o = o;
    this.#helper = new URL("../../../tools/io-vm-darwin", import.meta.url).pathname;
  }

  async prepare(): Promise<void> {
    if (Deno.build.os !== "darwin") throw new Error("DarwinVZ runs only on macOS");
    const hasHelper = await Deno.stat(this.#helper).then((s) => s.isFile, () => false);
    if (!hasHelper) {
      throw new Error(
        `tools/io-vm-darwin is missing: build it on macOS with \`swiftc -O -framework Virtualization -o tools/io-vm-darwin tools/io-vm-darwin.swift && codesign --sign - --entitlements tools/io-vm-darwin.entitlements --force tools/io-vm-darwin\`, or use --dangerously-bare-metal on a dedicated sandbox Mac.`,
      );
    }
    const image = `${this.#o.kit}/image.raw`;
    if (!await Deno.stat(image).then((s) => s.isFile, () => false)) {
      throw new Error(`workspace image ${image} is missing: run tools/vm-fetch.sh ${this.#o.kit}`);
    }
    await Deno.mkdir(`${this.#o.dir}/run`, { recursive: true, mode: 0o700 });
    const disk = `${this.#o.dir}/disk.raw`;
    if (!await Deno.stat(disk).then((s) => s.isFile, () => false)) {
      await Deno.copyFile(image, disk);
      const want = this.#o.limits?.disk ?? 20 * GIB;
      await Deno.truncate(disk, want);
    }
  }

  start(): Promise<void> {
    this.#health = { state: "stopped", since: Date.now() };
    return Promise.reject(
      new Error(
        `macOS Apple Virtualization.framework launcher (${this.#helper}) is present, but guest disk seeding and e2fsprogs integration have not yet been verified on macOS hardware. Use --dangerously-bare-metal on a dedicated sandbox Mac for immediate use.`,
      ),
    );
  }

  ready(): Promise<void> {
    return Promise.reject(new Error("DarwinVZ not started"));
  }
  whenUp(fn: () => Promise<void>): void {
    this.#onUp.push(fn);
  }
  whenDown(fn: () => void): void {
    this.#onDown.push(fn);
  }
  async stop(): Promise<void> {
    try {
      this.#proc?.kill("SIGTERM");
    } catch { /* stopped */ }
    await this.#proc?.status.catch(() => {});
    this.#proc = undefined;
    this.#health = { state: "stopped", since: Date.now() };
    for (const fn of this.#onDown) fn();
  }
  as(_user: string): Sandbox {
    throw new Error("DarwinVZ guest session unavailable until VM is up");
  }
  agent(_user: string): Sandbox {
    throw new Error("DarwinVZ guest session unavailable until VM is up");
  }
  end(_user: string): Promise<number> {
    return Promise.resolve(0);
  }
  reach(_name: string, _to: number | keyof typeof SERVICES): Promise<string> {
    return Promise.reject(new Error("DarwinVZ not started"));
  }
  unreach(_name: string): void {}
  put(_user: string, _into: string, _tar: AsyncIterable<Uint8Array>): Promise<void> {
    return Promise.reject(new Error("DarwinVZ not started"));
  }
  clock(): Promise<void> {
    return Promise.resolve();
  }
  health(): WorkspaceHealth {
    return { ...this.#health };
  }

  static async check(): Promise<string[]> {
    if (Deno.build.os !== "darwin") throw new Error("Apple Virtualization.framework is available only on macOS");
    const helper = new URL("../../../tools/io-vm-darwin", import.meta.url).pathname;
    const ok = await Deno.stat(helper).then((s) => s.isFile, () => false);
    if (!ok) {
      throw new Error(
        "macOS VM launcher (tools/io-vm-darwin) is not built yet. Install Xcode Command Line Tools (`xcode-select --install`) and run install.sh again, or pass --dangerously-bare-metal on a dedicated sandbox Mac.",
      );
    }
    throw new Error(
      `macOS ${Deno.build.arch}: Apple Virtualization.framework helper compiled (${helper}), awaiting live macOS guest-seeding verification before full VM mode is enabled. Pass --dangerously-bare-metal on a dedicated sandbox Mac to run without VM isolation.`,
    );
  }
}
