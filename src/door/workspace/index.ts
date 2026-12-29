// The workspace, as the door has it (SPEC §12, "The workspace's backend"): what the door needs of the place where the
// person's own agent and the agents beside it live, whatever runs it. Every backend keeps the same promises: the wall
// (nothing of the person's in reach but what the door gives; the gateway the one way out), the users kept apart by a
// kernel of the workspace's own, and no value given to a program on any command line. Today there is one backend: a
// small virtual machine under the computer's own hypervisor (cloud-hypervisor.ts). Nothing outside this folder knows
// which one runs, or what it is made of.
import type { Sandbox } from "../sandbox.ts";
import { BareMetal } from "./bare-metal.ts";
import { CloudHypervisor } from "./cloud-hypervisor.ts";
import { DarwinVZ } from "./darwin-vz.ts";
import type { SERVICES, WAYS } from "./seed.ts";

export { CloudHypervisor } from "./cloud-hypervisor.ts";
// (the lab's macOS and WSL2 backends: exported for the lab to ask for by name, never chosen by the computer's system)
export { MacOsVzWorkspace } from "./macos-vz.ts";
export { Wsl2Workspace } from "./wsl2.ts";
export { FIRST_AGENT, FIRST_SUBAGENT, LAST_AGENT, LAST_SUBAGENT, SERVICES, USERS, WAYS } from "./seed.ts";

/** How the workspace is, as the door last knew it: starting, up, stopped by the door, or down (and why). */
export interface WorkspaceHealth {
  state: "starting" | "up" | "stopped" | "down";
  since: number;
  said?: string;
}

export interface WorkspaceSnapshot {
  id: string;
  dir: string;
  diskFile: string;
  baseDir?: string;
  baseFile?: string;
  ancestors?: { id: string; dir: string }[];
  hasSeed?: boolean;
  memory: number;
  cpus: number;
  created: string;
}

export interface Workspace {
  /** A few words for the door's log: what the workspace is made of. */
  readonly kind: string;
  /** Makes what is missing of the workspace's own files, once (never over what is there), and Io's programs in it as they are now. */
  prepare(): Promise<void>;
  /** Starts it; from then on it is kept up until `stop`. Resolves when it can run programs. */
  start(): Promise<void>;
  /** Resolves when it is up (at once, if it is). */
  ready(): Promise<void>;
  /** `fn` is run each time it has come up, before it is said to be: what its programs need there first. */
  whenUp(fn: () => Promise<void>): void;
  /** `fn` is told when it has gone away; it is started again after that. */
  whenDown(fn: () => void): void;
  /** Turns it off (what it was writing is written), and lets go of everything it held. `immediate` skips graceful ACPI poweroff for ephemeral rollouts. */
  stop(opts?: { immediate?: boolean }): Promise<void>;
  /**
   * Its programs, started as one of its users, with exactly the environment given: no value of it on any command
   * line, of the computer or of the workspace. What it prints is followed, and it can be told its input, and ended
   * with everything it started.
   */
  as(user: string): Sandbox;
  /**
   * The same for an agent the person's own agent set up beside itself: started only as a user of the numbers those
   * agents have (FIRST_AGENT to LAST_AGENT), which the workspace itself holds to, and never as one of Io's own.
   */
  agent(user: string): Sandbox;
  /**
   * Every program of that user ends, wherever it went (another session, the background): any user but root. A stop
   * ends what an agent does this way, and what it handed on. Resolves with how many there were.
   */
  end(user: string): Promise<number>;
  /**
   * A Unix socket on the computer that leads to `port` at the workspace's address (where its programs listen), or to
   * one of Io's services that listen in the workspace on a socket of their own (SERVICES): its path.
   */
  reach(name: string, to: number | keyof typeof SERVICES): Promise<string>;
  /** That service is nowhere now: its socket is taken away. */
  unreach(name: string): void;
  /** A tar archive's files put into a folder of the workspace, as that user's own (the folder made if it is not there). */
  put(user: string, into: string, tar: AsyncIterable<Uint8Array>): Promise<void>;
  /** Extract a folder from the workspace as a tar archive (symmetric counterpart to `put`). */
  get?(user: string, from: string): Promise<Uint8Array>;
  /** Capture a live, consistent VM memory+disk snapshot for sub-second CoW cloning/forking. */
  snapshot?(destDir: string): Promise<WorkspaceSnapshot>;
  /** Its clock, set to the computer's. */
  clock(): Promise<void>;
  /** How it is. */
  health(): WorkspaceHealth;
}

export interface WorkspaceOptions {
  /** On the computer: the workspace's own folder (its files, and the sockets of what runs it). */
  dir: string;
  /** On the computer: the folder of the gateway's socket for the workspace's network, and of the sockets that lead in. */
  network: string;
  reach: string;
  /** Io's launchers (tools/io-net, tools/io-scope), and bubblewrap where it is not the computer's usual one. */
  tools: { net: string; scope: string; bwrap?: string; guest?: string };
  /** The folder of what the backend is made of (tools/vm-fetch.sh fills it). */
  kit: string;
  /** Optional custom base image path (.qcow2 or .raw) overriding `${kit}/image.raw` for multi-OS diversity. */
  image?: string;
  /** Use a 256 KiB QCOW2 v3 copy-on-write overlay backed by `image` (default: auto for .qcow2/.img). */
  cow?: boolean;
  /** Restore directly from a saved golden/mid-rollout snapshot directory (copy-on-write RAM + CoW disk!). */
  restore?: string;
  /** Optional direct-kernel boot (bypasses firmware for ultra-fast minimal/Alpine VMs). */
  kernel?: string;
  initramfs?: string;
  cmdline?: string;
  /** Optional guest cloud-init shell/hostname overrides (e.g. shell="/bin/ash" on Alpine). */
  guestShell?: string;
  hostname?: string;
  /** Network egress policy for this workspace: "public" (default Io gateway), "gateway-only", or "offline". */
  networkPolicy?: "public" | "gateway-only" | "offline";
  /** Io's own programs, by their names in the workspace (`/opt/io/<name>`), read-only there. */
  opt: Record<string, string>;
  /** On the computer: the box's sockets a user of the workspace may call (`WAYS` says where each is there, and whose). */
  ways?: Partial<Record<keyof typeof WAYS, string>>;
  /** Its measures: processors, memory and disk in bytes (half the computer's, up to a most, unless said). */
  limits?: { cpus?: number; memory?: number; disk?: number };
  /**
   * What the computer keeps to spare before the workspace gives back its memory, and what is plenty again, in bytes:
   * the larger of 2 GiB and a tenth of the computer's memory, and twice that, unless said (a test on a computer that
   * others use says its own). Read at each reading.
   */
  spare?: { reserve: number; plenty: number };
  /** Where what runs it has something to say (the door's log). */
  said?: (line: string) => void;
  /**
   * On the computer: the file in which the last of the workspace's console is kept (what it says as it comes up, and
   * its last words), written whole over the one before and never beyond a size: the trace of one that does not answer.
   */
  console?: string;
  /** How long it may take to answer after it is started, in ms (five minutes unless said: a test has less patience). */
  boot?: number;
  /** Explicit opt-in (`--dangerously-bare-metal`): run workspace directly on host with NO VM wall (dedicated sandbox devices only). */
  bareMetal?: boolean;
}

/** The workspace, run by the backend this computer has. Never silently downgrades to bare-metal. */
export function openWorkspace(o: WorkspaceOptions): Workspace {
  if (o.bareMetal === true) return new BareMetal(o);
  if (Deno.build.os === "darwin") return new DarwinVZ(o);
  return new CloudHypervisor(o);
}

/**
 * Whether this computer can hold a workspace: what the backend needs of it, and (with `kit`) a workspace started in
 * a scratch folder that runs a program as its user (given `wait` ms to answer from its start: what the door gives any, unless
 * said). Resolves with what was found; rejects with what is missing, in sentences a person can act on; when the
 * workspace did not answer, the error carries what there is to go by: `found` (what did hold before), `console` (the
 * last of what it wrote to its console) and `monitor` (what ran it said).
 */
export function checkWorkspace(o: { tools: { net: string; scope: string }; kit?: string; scratch: string; wait?: number; bareMetal?: boolean }): Promise<string[]> {
  if (o.bareMetal === true) return BareMetal.check();
  if (Deno.build.os === "darwin") return DarwinVZ.check();
  return CloudHypervisor.check(o);
}
