// The workspace's machine gives memory back when the computer needs it (SPEC §12, "When the computer runs short of
// memory"): the rule, as a function of what the door reads over time and nothing else. The door reads every 2 s
// what the computer has to spare and, while the balloon is in use or the computer is short, what the machine's
// monitor says of the balloon and of the machine's memory; it asks the monitor what this says, and puts the line it
// says into its log (cloud-hypervisor.ts). Sizes are in bytes, times in ms.

const MIB = 2 ** 20, GIB = 2 ** 30;

/** How often the door reads what the computer has to spare, while the machine runs. */
export const EVERY = 2000;

/** What the door keeps to for one computer and one machine. */
export interface Policy {
  /** The computer is short with less than this to spare... */
  reserve: number;
  /** ...and has plenty with this much. */
  plenty: number;
  /** The machine's memory, and the most its balloon may hold: what leaves the machine its floor. */
  memory: number;
  most: number;
  /** What the machine keeps that its kernel could still let go of. */
  keep: number;
  /** The most one change gives the computer or the machine (what the machine has free aside), and the least it gives the computer. */
  step: number;
  least: number;
  /** What a balloon that is being filled moves by at the least between two readings; less is a machine that keeps what it has. */
  moving: number;
  /** How long the computer has plenty before the balloon shrinks; how long a machine that kept what it has is asked for no more. */
  calm: number;
  pause: number;
  /** The share of the last 10 s (in %) in which the computer's programs waited on memory that makes it short. */
  stall: number;
}

/**
 * The rule for a computer with `computer` bytes of memory and a machine of `machine`: a reserve of the larger of
 * 2 GiB and a tenth of the computer's memory (whole MiB), plenty at twice that; a floor for the machine of the
 * larger of 2 GiB and a quarter of its memory. `spare`: another reserve and plenty (a test on a computer others use).
 */
export function policy(computer: number, machine: number, spare?: { reserve: number; plenty: number }): Policy {
  // On compact devices (<= 4 GiB total RAM, e.g. Raspberry Pi 400), scale the reserve and floor so ballooning stays functional.
  const compact = computer <= 4 * GIB;
  const reserve = spare?.reserve ?? (compact ? Math.max(512 * MIB, Math.floor(computer / 4 / MIB) * MIB) : Math.max(2 * GIB, Math.floor(computer / 10 / MIB) * MIB));
  const floor = compact ? Math.max(768 * MIB, Math.floor(machine / 2 / MIB) * MIB) : Math.max(2 * GIB, Math.floor(machine / 4 / MIB) * MIB);
  return {
    reserve,
    plenty: spare?.plenty ?? 2 * reserve,
    memory: machine,
    most: Math.max(0, Math.floor((machine - floor) / MIB) * MIB),
    keep: GIB,
    step: GIB,
    least: 256 * MIB,
    moving: 64 * MIB,
    calm: 30_000,
    pause: 60_000,
    stall: 10,
  };
}

/** One reading. */
export interface Reading {
  at: number;
  /** What the computer has to spare (its kernel's MemAvailable). */
  available: number;
  /** For how much of the last 10 s (in %) some of the computer's programs waited on memory, where its kernel says it. */
  stalled?: number;
  /** The balloon, as the machine has made it. */
  actual: number;
  /** What the machine's kernel has free, and what it could let go of, as it said them at this reading (where it did). */
  free?: number;
  spare?: number;
}

/** The balloon, as the rule knows it. */
export interface Balloon {
  /** What the monitor was last asked for... */
  asked: number;
  /** ...and what the balloon was at the reading before. */
  actual: number;
  /** Since when the computer has had plenty, without a break. */
  plenty?: number;
  /** Until when the balloon is not grown (a machine that kept what it has). */
  held?: number;
}

/** A machine's balloon as its monitor starts it: empty. */
export const EMPTY: Balloon = { asked: 0, actual: 0 };

/** What the monitor is asked for now, if anything (a size for the balloon), and the one line that says why. */
export interface Decision {
  next: Balloon;
  ask?: number;
  say?: string;
}

const state = (asked: number, actual: number, plenty?: number, held?: number): Balloon => ({
  asked,
  actual,
  ...(plenty === undefined ? {} : { plenty }),
  ...(held === undefined ? {} : { held }),
});
const size = (n: number) => n >= GIB ? `${(n / GIB).toFixed(1)} GiB` : `${Math.round(n / MIB)} MiB`;

/** What the computer misses (0: it is not short): what it lacks of its reserve, or a step while its programs wait on memory. */
export function short(r: Pick<Reading, "available" | "stalled">, p: Policy): number {
  const stalled = r.stalled !== undefined && r.stalled >= p.stall;
  return Math.max(0, p.reserve - r.available, stalled && r.available < p.plenty ? p.step : 0);
}

/** What the door does with one reading, the balloon being `b`. */
export function decide(b: Balloon, r: Reading, p: Policy): Decision {
  const stalled = r.stalled !== undefined && r.stalled >= p.stall;
  const plenty = r.available >= p.plenty && !stalled ? b.plenty ?? r.at : undefined;
  const held = b.held !== undefined && r.at < b.held ? b.held : undefined;
  const wait = { next: state(b.asked, r.actual, plenty, held) };
  // The machine has not made the balloon what it was asked (yet). One that lets go of it does so at once; one that
  // fills it is waited for while it moves. One that does not, or that took some of it back (deflate_on_oom: it needed
  // the memory), has its balloon set to what it holds, so that the two do not pull against each other, and is asked
  // for no more for a while.
  if (r.actual > b.asked || (r.actual < b.asked && r.actual >= b.actual + p.moving)) return wait;
  if (r.actual < b.asked) {
    const why = r.actual < b.actual
      ? `the workspace's machine took ${size(b.actual - r.actual)} back from its balloon (it needed the memory): the balloon is left at ${size(r.actual)}`
      : `the workspace's machine let its balloon take less than was asked (it needs what it holds): the balloon is left at ${size(r.actual)}, ${size(b.asked - r.actual)} short of what was asked`;
    return { next: state(r.actual, r.actual, plenty, r.at + p.pause), ask: r.actual, say: `${why}, and is not grown for a minute` };
  }
  const missing = short(r, p);
  if (missing > 0) {
    if (held !== undefined) return wait;
    // What is free in the machine the computer has already (free page reporting): it goes into the balloon at once,
    // which keeps the machine from taking it again while the computer is short, and the balloon takes what is missing
    // beyond it, a step at the most. Never beyond the machine's floor, or so far that the machine has less than `keep`
    // it could still let go of; and not at all where that would give the computer nothing.
    const give = Math.min(p.step, Math.max(missing, p.least));
    const says = r.free !== undefined && r.spare !== undefined;
    const free = says ? Math.max(0, r.free!) : 0;
    const floor = p.most - b.asked, keep = says ? r.spare! - p.keep : Infinity, room = Math.min(floor, keep);
    const gain = Math.min(give, room - free), next = Math.floor((b.asked + free + gain) / MIB) * MIB;
    if (gain < MIB || next <= b.asked) return wait;
    const notes = [
      ...(free >= MIB ? [`${size(free)} of it what the machine had free`] : []),
      ...(next >= p.most ? [`the most it may hold: the machine keeps its floor of ${size(p.memory - p.most)}`] : room - free < give && keep < floor ? ["all the machine can let go of now"] : []),
    ];
    const why = p.reserve > r.available
      ? `the computer has ${size(r.available)} of memory to spare, under its reserve of ${size(p.reserve)}`
      : `the computer's programs waited on memory for ${Math.round(r.stalled!)}% of the last 10 s, with ${size(r.available)} of memory to spare`;
    return {
      next: state(next, r.actual, plenty),
      ask: next,
      say: `${why}: the workspace's machine's balloon grows by ${size(next - b.asked)} to ${size(next)}${notes.length ? ` (${notes.join("; ")})` : ""}`,
    };
  }
  // Plenty, for long enough: the balloon shrinks a step at each reading while it lasts, back to nothing.
  if (plenty !== undefined && b.asked > 0 && r.at - plenty >= p.calm) {
    const next = Math.max(0, b.asked - p.step);
    return {
      next: state(next, r.actual, plenty),
      ask: next,
      say: `the computer has had ${size(p.plenty)} of memory or more to spare for ${Math.round((r.at - plenty) / 1000)} s: the workspace's machine's balloon shrinks by ${size(b.asked - next)} to ${
        next ? size(next) : "nothing, and the machine has its whole measure again"
      }`,
    };
  }
  return wait;
}
