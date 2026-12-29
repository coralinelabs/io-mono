import type { Admission } from "../box/pairing.ts";
import type { GrantAction } from "../core/door_auth.ts";
import type { Public } from "../core/keys.ts";
import type { DoorChallenge, ToBox } from "../core/wire.ts";
// The line between the box's daemon and its door: everything the daemon may ask, and everything the door tells it.
// The door re-checks everything itself; a request is a wake-up call, never an instruction it trusts. What comes back
// is the door's signed word, which the daemon stores as it is and cannot write itself.
import type { Checkpoint } from "../core/log.ts";
import type { Sealed, SealKey } from "../core/seal.ts";
import type { Grant, UnlockRequest } from "../core/vault.ts";
import type { Begun, Signed } from "./door.ts";
import type { Ran, WithSecrets } from "./secrets.ts";
import type { Task } from "./tasks.ts";

export type { Begun, Ran, Signed, Task, WithSecrets };

/** What takes a task's lines: the next is read once the one before is taken (a slow taker slows the task, SPEC §13). */
export type TaskLine = (text: string) => void | Promise<void>;

export interface DoorLink {
  challenge(device: string, action: GrantAction): Promise<DoorChallenge>;
  letKey(device: string, request: string): Promise<SealKey>;
  let(device: string, frame: Extract<ToBox, { t: "let" }>): Promise<Admission>;
  bootstrap(text: string, sig: string): Promise<void>;
  admission(key: Public, requestId?: string): Promise<Admission>;
  authorize(device: string, frame: Extract<ToBox, { t: "decide" | "device.add" }>): Promise<void>;

  /**
   * Asks the door to run a request. The answer is its signed start (how the script ends follows, to whoever follows
   * the door) or its signed word that it would not. Throws `DoorAway` when the door cannot be reached (nothing is
   * known then: the daemon asks again), and another error when there is nothing to record (already run, not approved,
   * as many scripts running as the door takes).
   */
  run(request: string): Promise<Begun>;
  /** Ends a running script. (Stopping is not a privilege: it only ends what was allowed.) */
  stop(request: string): Promise<boolean>;
  /**
   * How far the door has read both logs, and its clock, signed, with `nonce` in it; and, beside it (not signed), that
   * the vault is locked, while it is (§6.9).
   */
  checkpoint(nonce?: string): Promise<Checkpoint & { locked?: true }>;
  /**
   * The copy of the vault's key for `device` (§6.9), with the door's key for this start, signed with the computer's
   * key; "open" when the vault is open. Throws the door's reason when it gives none (the device has no copy yet).
   */
  vaultKey(device: string): Promise<UnlockRequest | "open">;
  /** Hands the door the vault's key that `device` sealed for it (the daemon cannot read it). Throws the door's reason when it does not open. */
  unlock(device: string, grant: Grant): Promise<void>;
  /** Gives the vault up, on the computer's own word (asked at the computer, never through the daemon). */
  vaultForget(vault: string, sig: string): Promise<void>;
  /** Explicitly forgets encrypted chat history epochs (`io unlock --forget-history`), separate from vault reset. */
  forgetHistory?(epoch: string, sig: string): Promise<void>;
  /** Root-signed check whether an enrollment is currently staged (returns boolean only; never exposes channel key). */
  staged?(device: Public, requestId: string, sig: string): Promise<boolean>;
  /** Root-signed query returning sealed `io-connect1.` tokens from verified live member chat messages when chat.log is encrypted. */
  connectTokens?(nonce: string, sig: string): Promise<string[]>;
  /** Whether Door's journal keyring already has an active encrypted history epoch (works while locked). */
  journalEncrypted?(): Promise<boolean>;
  /** Derives the 64-byte per-file key (base64url) inside Door for `(salt, version)` so master K_j never leaves Door. */
  journalFileKey?(salt: string, version?: 6 | 7): Promise<string | null>;
  /**
   * Stays with the door until `stop` is called (the returned function), through restarts of either side.
   * `signed`: everything the door has signed that the chat may lack (at once, and again every half minute while
   * there is any: the start of what runs, results, refusals), and everything it signs from then on. The same one
   * may come more than once. `service`: where a sandbox program listens now (nothing: not at the moment).
   * `vaultOpen`: the door's vault just unlocked (or gained its first device wrap).
   * `away`: the door cannot be reached, or went away.
   */
  follow(on: { signed(s: Signed): void; service?(name: string, url: string | undefined): void; vaultOpen?(): void; away?(why: string): void }): () => void;
  /**
   * The key a secret for `request` is sealed for: made by the door for that one request, held in its memory only,
   * and signed with the computer's own key (a device takes no other). Throws the door's reason when it gives none,
   * and `Kept` when it took a secret for that request and keeps it (an answer that was lost on its way).
   */
  sealKey(device: string, request: string): Promise<SealKey>;
  /** The box's model, as its agent or one of the person's devices asked (SPEC §18): the door's answer, as it gave it. */
  model?(q: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Multi-provider & 3-tier Agent Graph Studio RPC forwarded to Door. */
  studio?(q: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** A key the door made for one seal of the model's key, which a device types in the settings (§18). */
  modelKey?(device: string): Promise<SealKey>;
  /** The computer's own statement that moves the box's records to the rules this Io reads (§5.2), for the daemon to store; nothing where they follow them. */
  rules?(): Promise<{ text: string; sig: string } | undefined>;
  /**
   * Hands the door a secret that `device` sealed for it (the daemon cannot read it). Resolves with the device the
   * door says sealed what it keeps for that request; throws the door's own sentence when it keeps nothing, and
   * `DoorAway` when it cannot be reached.
   */
  keep(device: string, sealed: Sealed): Promise<string>;
  /**
   * What the door keeps, as its signed text with `nonce` in it (never a value). With `forget`, after the door let go
   * of what it kept under that name (`forgot`: there was one).
   */
  secrets(nonce?: string, forget?: string): Promise<{ text: string; sig: string; forgot: boolean }>;
  /**
   * Has the door run a command in the sandbox with secrets in its environment, by their names; resolves with how it
   * ended and what it printed, masked. Throws the door's reason when it runs none. `gone`: whoever asked gave up
   * (the command is ended).
   */
  withSecrets(secrets: string[], o: WithSecrets, gone?: AbortSignal): Promise<Ran>;
  /**
   * Has the door run a task as an agent beside the person's own (SPEC §13): each line its runner prints goes to
   * `line`, as it comes; resolves with the runner's exit code (and the last words it wrote apart). Throws the door's
   * reason when it runs none, and `DoorAway` when it cannot be reached or went away. `gone`: whoever asked gave up
   * (the run is ended).
   */
  agent(task: Task, line: TaskLine, gone?: AbortSignal): Promise<{ exit: number; said?: string; timeout?: true; slot?: string }>;
  /**
   * The person stopped their agent: every program of it in the workspace is ended (and of the agents it handed tasks
   * to), and its harness started again at once. Resolves when they are ended, with how many there were; throws the
   * door's reason when it ends none (no workspace, one that is not running), and `DoorAway` when it cannot be reached.
   * Left out: a door with no workspace.
   */
  end?(device: string, frame: Extract<ToBox, { t: "stop" }>): Promise<number>;
}

/** The door cannot be reached, or went away in the middle of an answer: what it did is not known from this. */
export class DoorAway extends Error {
  /** True only when connecting to the door's socket failed with NotFound/ConnectionRefused (Door is not running). */
  readonly notRunning: boolean;
  constructor(message: string, notRunning = false) {
    super(message);
    this.notRunning = notRunning;
  }
}

/** The door keeps a secret for that request already, sealed by `device`. */
export class Kept extends Error {
  constructor(readonly device: string) {
    super("this computer's door keeps a secret for that request already");
  }
}
