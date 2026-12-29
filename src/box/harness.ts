// What Io needs from a harness, and nothing more. A harness is installed in the sandbox unchanged; an adapter on Io's
// side (one small file per harness) speaks the harness's own API and turns it into this.
import type { Ended } from "../core/log.ts";
import type { AgentInfo } from "../core/wire.ts";

export interface HarnessEvents {
  /**
   * A finished message: it becomes a chat entry. Settles once it is stored (or was left out): the next event is taken
   * then. `cut`: it is not whole: its turn was stopped in the middle of it, or failed there.
   */
  say(agent: string, text: string, cut?: "stopped" | "failed"): Promise<void>;
  delta(agent: string, text: string): void; // streaming text: shown live, never stored
  /** Discard any buffered partial stream for `agent` (e.g. when a harness retries a broken model stream). */
  reset?(agent: string): void;
  /**
   * What it is doing ("Ran npm test"), and the file it was about. Settles like `say`. `id`: the harness's own name
   * for this step, when it will say what became of it (`ended`): the step is then running until it does.
   */
  activity(agent: string, text: string, path?: string, id?: string): Promise<void>;
  /** What became of a step that was given with an `id`. `note`: a few words more (an exit code). Settles like `say`. */
  ended(agent: string, id: string, how: Ended, note?: string): Promise<void>;
  /**
   * A turn ended in an error, or something that agent was given was not read. `text`: what failed, in Io's own words
   * (the adapter's: never the harness's); `quote`: a short part of what the harness or its model said. `ended`: the
   * turn ended there, so what the agent was writing is cut off (said by the box, before this). Settles like `say`.
   */
  failed(agent: string, text: string, quote?: string, ended?: boolean): Promise<void>;
  /** Who exists now: the lead, and workers if the harness has them; `working` while a prompt of theirs is under way. */
  agents(list: AgentInfo[]): void;
  gone(why: string): void; // the connection to the harness ended (Io attaches again)
}

/**
 * What Io kept of an attachment for the next one: the name of the session its own agent had, as the harness gave it,
 * whether that session has taken a message (`told`: one that was made and never given anything knows nothing), and
 * whether it has answered anything (`answered`: one that has not is not one whose conversation can be too long).
 */
export interface Kept {
  read(): { session: string; told: boolean; answered?: boolean } | undefined;
  write(session: string, told: boolean, answered?: boolean, expectedEpoch?: string): void;
  /** That session is not to be given back (a turn Io had to end itself may still be talking in it). */
  forget(): void;
  /** Current chat epoch hash (or undefined before the first history reset), used to bind saved session IDs. */
  currentEpoch?(): string | undefined;
}

/**
 * Persists the lead's harness session ID on disk bound to `protocol` and `currentEpoch()` so
 * offline or live `history.reset` can never resume a pre-reset harness session.
 */
export function keptSession(path: string, protocol: string, currentEpoch?: () => string | undefined): Kept {
  const write = (k: { protocol: string; session: string; told: boolean; answered: boolean; epoch?: string } | Record<string, never>) => {
    const tmp = `${path}.new.${crypto.randomUUID().slice(0, 8)}`;
    try {
      Deno.writeTextFileSync(tmp, JSON.stringify(k), { createNew: true, mode: 0o600 });
      Deno.renameSync(tmp, path);
    } catch (e) {
      try {
        Deno.removeSync(tmp);
      } catch { /* ignore */ }
      console.error(`box: which session the agent has could not be noted: ${(e as Error).message}`);
    }
  };
  return {
    currentEpoch: () => currentEpoch?.(),
    read: () => {
      try {
        const k = JSON.parse(Deno.readTextFileSync(path));
        const want = currentEpoch?.();
        const savedEpoch = typeof k?.epoch === "string" ? k.epoch : undefined;
        // Legacy records without `epoch` are valid only before the first history reset; after any reset, exact epoch match is required.
        if (want === undefined) {
          if (savedEpoch !== undefined && savedEpoch !== "") return undefined;
        } else if (savedEpoch !== want) {
          return undefined;
        }
        // (a note from before `told` was kept says nothing of it: that session is told the conversation again; one
        // from before `answered` was, that it had answered where it had been told anything, as it was taken then)
        const answered = typeof k?.answered === "boolean" ? k.answered : k?.told === true;
        return k?.protocol === protocol && typeof k.session === "string" && k.session.length > 0 && k.session.length <= 200 ? { session: k.session, told: k.told === true, answered } : undefined;
      } catch {
        return undefined;
      }
    },
    write: (session, told, answered, expectedEpoch) => {
      const now = currentEpoch?.();
      if (expectedEpoch !== undefined && expectedEpoch !== (now ?? "")) return;
      write({
        protocol,
        session: String(session).slice(0, 200),
        told: told === true,
        answered: answered === true,
        ...(now !== undefined ? { epoch: now } : {}),
      });
    },
    forget: () => write({}),
  };
}

/**
 * What a harness knew to be under way when its agent was stopped, for the one line the box says (SPEC §7): its
 * helpers at work, its commands in the background, its reminders (each a few words); and the messages that waited
 * for their turn and are not read now.
 */
export interface Ending {
  workers?: string[];
  jobs?: string[];
  reminders?: string[];
  unread?: number;
}

/** A message the harness did not take, and why is said in the conversation already (a `failed` entry of its own). */
export class Said extends Error {}

/** Io's words for messages that waited for the agent and were let go, unread, because it was stopped (SPEC §7, §13). */
export function unreadLine(n: number): string {
  return `${n === 1 ? "A message that was waiting was" : `${n} messages that were waiting were`} not read, because the agent was stopped.`;
}

/** Io's words for the agent's reminders that were deleted because it was stopped, by their titles (a few of them). */
export function remindersLine(titles: string[]): string {
  // deno-lint-ignore no-control-regex -- a title is the agent's word: control characters are what is looked for
  const shown = titles.slice(0, 3).map((t) => `“${t.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 60)}”`);
  const named = titles.length > 3 ? `${shown.join(", ")} and ${titles.length - 3} more` : shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0];
  return `${titles.length === 1 ? "Its reminder" : `Its ${titles.length} reminders`} ${named} ${titles.length === 1 ? "was" : "were"} deleted, because the agent was stopped.`;
}

/**
 * A model's words that refuse a request for its length (vLLM's and OpenAI's "maximum context length", SGLang's "exceeds
 * the model's maximum context length" and "is longer than the model's context length", Anthropic's "prompt is too
 * long", llama.cpp's "exceeds the available context size", OpenAI's code `context_length_exceeded`), as ACP agents
 * pass them on, and as dsh does where it takes them for a request the model did not accept.
 */
export function isLengthRefusal(words: string): boolean {
  return /\bmax(imum)? context (length|window)\b|\bprompt is too long\b|\btoo long for (this|the) model\b|\bexceeds? the (available )?context (size|window|length)\b|\blonger than the model's context length\b|context_length_exceeded|\bcontext window exceeded\b/i
    .test(words);
}

/**
 * A request the model refused for its length, in Io's words (SPEC §13), with the model's window and what was asked
 * where the server's words say them. `answered`: whether the agent's session has answered anything yet; where it has not,
 * the conversation cannot be what is too long, and the window is too small for this agent to work at all.
 */
export function lengthRefusal(words: string, answered: boolean): string {
  const said = (re: RegExp) => {
    const n = Number(re.exec(words)?.[1]?.replaceAll(",", ""));
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };
  const counted = (n: number) => n.toLocaleString("en-US");
  // (the window, and what was asked: of the messages and of the answer, where the server tells them apart)
  const window = said(/maximum context length (?:is|of) ([\d,]+)/i) ?? said(/> ?([\d,]+) maximum/i) ??
    said(/context (?:size|window) (?:of |is )?\(?([\d,]+) tokens/i) ?? said(/context length \(([\d,]+) tokens\)/i);
  const asked = said(/requested (?:a total of )?([\d,]+) tokens/i) ?? said(/resulted in ([\d,]+) tokens/i) ?? said(/too long: ([\d,]+) tokens/i) ??
    said(/request \(([\d,]+) tokens\)/i) ?? said(/\binput \(([\d,]+) tokens\)/i);
  const messages = said(/([\d,]+) (?:tokens )?(?:in|from) the (?:input )?messages/i), answer = said(/([\d,]+) (?:tokens )?(?:in|for) the completion/i);
  const parts = messages !== undefined && answer !== undefined ? ` (${counted(messages)} of what it sends, ${counted(answer)} kept for the answer)` : "";
  if (!answered) {
    return window !== undefined && asked !== undefined
      ? `The model's window is too small for this agent to work at all: it holds ${counted(window)} tokens, and the agent asks for ${counted(asked)}${parts} before it has answered anything. It needs a model with a larger window, so this was not answered.`
      : `The model's window is too small for this agent to work at all: what the agent asks before it has answered anything (its tools and its words, and room for an answer) does not fit in it. It needs a model with a larger window, so this was not answered.`;
  }
  return window !== undefined && asked !== undefined
    ? `The conversation has become too long for the model (its window holds ${counted(window)} tokens, and this request came to ${counted(asked)}), so this was not answered.`
    : "The conversation has become too long for the model, so this was not answered.";
}

export interface Harness {
  readonly name: string;
  /**
   * `stopped`: the person stopped the agent, and this is the harness started again after it: what it kept of the
   * stopped work across its own start (dsh: its queue, its reminders) is let go before anything is given to it.
   */
  start(events: HarnessEvents, o?: { stopped?: boolean }): Promise<void>;
  /**
   * After `start`, of this box's own conversation: `all` when the lead has the session it had before (it knows what
   * was said), `nothing` when its session is a new one, which Io then tells what was said (`before`, below). Left
   * out by a harness that keeps nothing of a conversation (Io's stand-in): there is nothing to give back to it.
   */
  readonly knows?: "all" | "nothing";
  /**
   * How long the harness lets one call of Io's tools take before it gives it up (ms), where that is less than Io's own
   * waits: then a call that waits (for the person, for a task) answers before it, with where it stands (SPEC §13).
   */
  readonly toolCall?: number;
  /**
   * Whether sending `text` to `to` starts a model turn that consumes the one-shot conversation replay (`before`).
   * Commands handled locally by the harness without delivering a model prompt (e.g. `/goal`, `/compact`, `/plan`)
   * return `false` so the replay is preserved for the next prompt.
   */
  consumesReplay?(to: string, text: string): boolean;
  /**
   * To the lead, or straight to a worker (it receives the message at its next step, the lead keeps working).
   * `before`: the conversation so far, for a session that does not know it: given ahead of the message, once.
   * Returns `"unused"` when the harness ran a control command without consuming `before`.
   */
  send(to: string, text: string, before?: string): Promise<void | "unused">;
  /**
   * The person stopped that agent: every program of it is about to be ended (by the door, not here). Before that,
   * what the harness keeps of the agent's work across a start of its own is let go where it offers a way (dsh: the
   * messages that wait in its queue, its reminders), and what was under way is named. Io's stand-in, which runs in
   * no workspace, ends what it has under way itself.
   */
  stop(target: string): Promise<Ending | void>;
  /** Replaces any live lead session after a verified `history.reset` so the next prompt never reuses old context. */
  resetHistory?(): Promise<void>;
  close(): Promise<void>;
}

/**
 * A stand-in harness for tests and the demo: the lead echoes, a worker "lead/tests" answers directly, and a message
 * starting with "host " makes the lead ask for that host command through the door, like a real agent's tool call.
 */
export class EchoHarness implements Harness {
  readonly name = "echo";
  #ev?: HarnessEvents;
  #door: (agent: string, command: string) => Promise<string>;
  #working = new Set<string>();
  #n = 0;

  constructor(door: (agent: string, command: string) => Promise<string>) {
    this.#door = door;
  }

  start(events: HarnessEvents): Promise<void> {
    this.#ev = events;
    this.#list();
    return Promise.resolve();
  }

  #list(): void {
    this.#ev?.agents(["lead", "lead/tests"].map((name) => ({ name, state: this.#working.has(name) ? "working" : "idle" })));
  }

  async send(to: string, text: string): Promise<void> {
    const ev = this.#ev!;
    if (to.startsWith("visit:")) return await ev.say(to, `echo from a visitor: ${text}`); // a conversation in another box
    this.#working.add(to);
    this.#list();
    try {
      if (to === "lead/tests") await ev.say(to, `tests here, directly: ${text}`);
      else if (text.startsWith("host ")) {
        const id = `host ${++this.#n}`;
        await ev.activity("lead", `asking to run on the host: ${text.slice(5)}`, undefined, id);
        const answer = (await this.#door("lead", text.slice(5))).trim();
        await ev.ended("lead", id, /^ran\b/.test(answer) ? "done" : /^stopped\b/.test(answer) ? "stopped" : "failed");
        await ev.say("lead", `the host said: ${answer}`);
      } else {
        for (const word of `echo: ${text}`.split(/(?<= )/)) ev.delta("lead", word);
        await ev.say("lead", `echo: ${text}`);
      }
    } finally {
      this.#working.delete(to);
      this.#list();
    }
  }

  async stop(target: string): Promise<Ending> {
    await this.#ev?.activity(target, "stopped");
    return {};
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
