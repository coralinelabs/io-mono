// The door's side of the trial model (SPEC §18): a box with no model of its own, whose name a names service keeps,
// begins on the trial that service's deployment lends, if it lends one. The door signs each request for the name's key
// (it holds the computer's key, and has no network); the gateway sends it, keeps the key in its memory and nowhere
// else, and says what came of it (src/net/gateway.ts, `trial` lines). What the door keeps of it is what the service
// lends, its offer, so that the next start gives the agent's recipe its words at once: never a key.
import { type Identity, sign } from "../core/keys.ts";
import type { ModelSaid } from "../core/seal.ts";
import { trialText } from "../core/setup.ts";

/** What the trial lends, as its answer to a key said it. */
export interface Offer {
  by?: string;
  model?: string;
  context?: number;
  tokens: number;
  days?: number;
  ends?: number;
}

const whole = (n: unknown, least = 0) => Number.isSafeInteger(n) && (n as number) >= least;
function offerOf(v: unknown): Offer | undefined {
  const o = v as Record<string, unknown>;
  if (!o || typeof o !== "object" || !whole(o.tokens, 1)) return undefined;
  // deno-lint-ignore no-control-regex -- words a person reads: one line, nothing that moves the cursor
  const words = (s: unknown, most: number) => typeof s === "string" && s.length >= 1 && s.length <= most && !/[\u0000-\u001f\u007f]/.test(s) ? s : undefined;
  return {
    ...(words(o.by, 60) ? { by: o.by as string } : {}),
    ...(words(o.model, 128) ? { model: o.model as string } : {}),
    ...(whole(o.context, 1) ? { context: o.context as number } : {}),
    tokens: o.tokens as number,
    ...(whole(o.days, 1) ? { days: o.days as number } : {}),
    ...(whole(o.ends) ? { ends: o.ends as number } : {}),
  };
}

export class TrialAsker {
  /** What the trial lends, once it has said it (or as it said it at an earlier start); nothing where it lends none. */
  offer?: Offer;
  /** Whether the gateway has said that it holds the trial's key (since the door started, or since the box went back to the trial). */
  keyed = false;
  /** That the service lends no model (it said so), and nothing is asked of it. */
  none = false;
  /** When the name's trial ended, where the trial said that it has; and its words for the last request it refused. */
  ended?: number;
  refused?: string;
  #send?: (line: string) => void;
  #at = 0; // the time of the last request signed: each next one is later
  #pause = 60_000; // how long after a refusal the door signs again: a minute, doubling to half an hour
  #timer?: ReturnType<typeof setTimeout>;
  #again = -Infinity;
  #none = false;
  #came: (() => void)[] = [];
  #offered: (() => void)[] = [];

  constructor(readonly lent: { name: string; names: string }, readonly key: Identity, readonly file: string) {
    try {
      this.offer = offerOf(JSON.parse(Deno.readTextFileSync(file)));
    } catch { /* none yet */ }
  }

  /** Where a signed request goes: the gateway's input. */
  through(send: (line: string) => void): void {
    this.#send = send;
  }

  /** The box has a model of its own: nothing is asked of the trial (until `again`). */
  stop(): void {
    this.#none = true;
    clearTimeout(this.#timer);
  }

  /** The box goes back to the trial: its gateway asks for a key when it starts (`trial again`), and is answered. */
  again(): void {
    this.#none = false, this.#pause = 60_000;
    this.keyed = false, this.refused = undefined;
  }

  /** The box leaves the trial (§18): its name's key is given up, by a request signed for that, and nothing more is asked. */
  async drop(): Promise<void> {
    this.stop();
    if (!this.#send) return;
    const at = this.#at = Math.max(Date.now(), this.#at + 1), host = new URL(this.lent.names).host;
    const sig = await sign(this.key, "trial", trialText("drop", host, this.lent.name, at));
    // (settled when the gateway has sent it, or ten seconds on: the key lapses in a day in any case)
    const sent = new Promise<void>((done) => {
      const t = setTimeout(done, 10_000);
      this.#dropped.push(() => (clearTimeout(t), done()));
    });
    this.#send(`trial ${JSON.stringify({ name: this.lent.name, at, sig, drop: true })}`);
    await sent;
  }
  #dropped: (() => void)[] = [];

  /** A request for the name's key, signed now (its time later than the last), to the gateway. */
  async #ask(): Promise<void> {
    if (!this.#send || this.#none) return;
    const at = this.#at = Math.max(Date.now(), this.#at + 1), host = new URL(this.lent.names).host;
    const sig = await sign(this.key, "trial", trialText("key", host, this.lent.name, at));
    this.#send(`trial ${JSON.stringify({ name: this.lent.name, at, sig })}`);
  }

  #later(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#ask(), this.#pause);
    Deno.unrefTimer(this.#timer);
    this.#pause = Math.min(this.#pause * 2, 30 * 60_000);
  }

  #settled(): void {
    for (const f of this.#came.splice(0)) f();
  }

  /** What the gateway says of the trial: true for one of its lines (they hold no key, and may be logged). */
  heard(line: string): boolean {
    if (line === "trial again") return (void this.#ask(), true);
    if (line.startsWith("trial dropped ")) return (this.#dropped.splice(0).forEach((f) => f()), true);
    const ok = /^trial ok (\{.*\})$/.exec(line);
    if (ok) {
      let offer: Offer | undefined;
      try {
        offer = offerOf(JSON.parse(ok[1]));
      } catch { /* below */ }
      if (offer) {
        const had = JSON.stringify(this.offer);
        this.offer = offer, this.#pause = 60_000;
        this.keyed = true, this.ended = undefined, this.refused = undefined;
        if (had !== JSON.stringify(offer)) {
          void Deno.writeTextFile(this.file, JSON.stringify(offer) + "\n", { mode: 0o600 }).catch(() => {});
          for (const f of this.#offered) f();
        }
      }
      this.#settled();
      return true;
    }
    const no = /^trial no ([0-9]{1,3}) (.*)$/.exec(line);
    if (!no) return false;
    let said: { at?: unknown; ended?: unknown; error?: unknown } = {};
    try {
      said = JSON.parse(no[2]);
    } catch { /* words only */ }
    // (the trial's own words for it, on one line: said to the person where no agent is started for want of its key)
    // deno-lint-ignore no-control-regex -- words a person reads: one line, nothing that moves the cursor
    this.refused = typeof said?.error === "string" && said.error ? said.error.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 160) : undefined;
    if (no[1] === "404") {
      // (the service lends no model: nothing more is asked of it until the door starts again)
      this.#none = true, this.offer = undefined, this.none = true;
      void Deno.remove(this.file).catch(() => {});
    } else if (said?.ended === true) {
      // (the name's trial ended: it does not renew, and nothing more is asked of it; what it lent is kept, with its end,
      // so that the list says it ended)
      this.#none = true;
      this.ended = this.offer?.ends ?? Date.now();
      clearTimeout(this.#timer);
    } else if (no[1] === "409" && whole(said?.at) && performance.now() - this.#again > 10_000) {
      // (a request with a later time was taken already, of another start of this door: one later still, at once;
      // clamp the server-reported timestamp to a bounded skew window so a hostile server cannot latch `#at` far ahead)
      const bounded = Math.min(said.at as number, Date.now() + 10 * 60_000);
      this.#again = performance.now(), this.#at = Math.max(this.#at, bounded);
      void this.#ask();
    } else this.#later();
    this.#settled();
    return true;
  }

  /** Settles when the trial has answered once (lent a key, or not), or after `ms`. */
  ready(ms: number): Promise<void> {
    return new Promise((done) => {
      const t = setTimeout(done, ms);
      this.#came.push(() => (clearTimeout(t), done()));
    });
  }

  /** Called whenever what the trial lends is another than before. */
  onOffer(f: () => void): void {
    this.#offered.push(f);
  }

  /** What the door's list says of the model (§6.8, §18): the trial, by who lends it, or nothing. */
  said(): ModelSaid | undefined {
    const o = this.offer;
    return o ? { trial: { by: o.by ?? new URL(this.lent.names).host, tokens: o.tokens, ...(o.ends !== undefined ? { ends: o.ends } : {}) } } : undefined;
  }
}
