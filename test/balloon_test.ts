// The workspace's machine gives memory back when the computer needs it (SPEC §12, "When the computer runs short of
// memory"): the rule, as a function of readings over time, held to account against a model of a machine and a clock
// the test moves by the door's 2 s. What it asks of the monitor, and when; and what it says.
import { assert, assertEquals } from "./assert.ts";
import { type Balloon, decide, EMPTY, EVERY, policy, type Policy, type Reading } from "../src/door/workspace/balloon.ts";

const MIB = 2 ** 20, GIB = 2 ** 30;

/**
 * A machine as its balloon sees it, in bytes: what its programs hold, its cache, and its balloon; the rest is free
 * (and the computer has that back already: free page reporting). Its kernel fills the balloon from what is free, then
 * from its cache (down to `least`, the part of it this machine will not let go of), never from what its programs
 * hold; it lets go of the balloon at once. `rate`: the most it puts in between two readings.
 */
class Machine {
  constructor(public memory: number, public programs: number, public cache: number, public least = 0, public rate = Infinity) {}
  balloon = 0;
  asked = 0;
  get free() {
    return this.memory - this.programs - this.cache - this.balloon;
  }
  /** What it holds of the computer. */
  get holds() {
    return this.programs + this.cache;
  }
  /** What its kernel could let go of, as it says (free memory and cache). */
  get spare() {
    return this.free + this.cache;
  }
  /** Two seconds go by: the kernel works toward what the monitor asked. */
  work() {
    if (this.asked <= this.balloon) return void (this.balloon = this.asked);
    let want = Math.min(this.asked - this.balloon, this.rate);
    const free = Math.min(want, this.free);
    (this.balloon += free, want -= free);
    const cache = Math.min(want, Math.max(0, this.cache - this.least));
    (this.cache -= cache, this.balloon += cache);
  }
}

/**
 * The door's readings every 2 s from `0` to `until` (ms), each decided by the rule, and what it asks put to the
 * machine. `available`: what the computer has to spare at that moment, with the machine as it is then.
 */
function run(p: Policy, m: Machine, until: number, available: (t: number, m: Machine) => number, more: { stalled?: (t: number) => number | undefined; says?: boolean; at?: (t: number, m: Machine) => void } = {}) {
  let b: Balloon = EMPTY;
  const asks: [number, number][] = [], said: string[] = [];
  for (let t = 0; t <= until; t += EVERY) {
    more.at?.(t, m);
    const stalled = more.stalled?.(t);
    const r: Reading = { at: t, available: available(t, m), actual: m.balloon, ...(more.says === false ? {} : { free: m.free, spare: m.spare }), ...(stalled === undefined ? {} : { stalled }) };
    const d = decide(b, r, p);
    b = d.next;
    assertEquals(d.ask === undefined, d.say === undefined, `at ${t / 1000} s, a change of the balloon is said in one line, and nothing else is: ${JSON.stringify(d)}`);
    if (d.ask !== undefined) {
      asks.push([t / 1000, d.ask / MIB]);
      said.push(d.say!);
      m.asked = d.ask;
    }
    m.work();
  }
  return { asks, said, b };
}

Deno.test("balloon: what the door keeps to: a reserve of the larger of 2 GiB and a tenth of the computer's memory, plenty at twice that, and a balloon that leaves the machine its floor (the larger of 2 GiB and a quarter of its memory)", () => {
  const of = (p: Policy) => [p.reserve / MIB, p.plenty / MIB, p.most / MIB];
  assertEquals(of(policy(8 * GIB, 4 * GIB)), [2048, 4096, 2048]);
  assertEquals(of(policy(64 * GIB, 32 * GIB)), [6553, 13106, 24576]);
  // (this computer: 61 GiB, and the machine it gives by itself, 31,240 MiB)
  assertEquals(of(policy(65_515_479_040, 31_240 * MIB)), [6248, 12496, 23430]);
  // a machine of 2 GiB or less has its floor and no more: its balloon is never grown
  assertEquals([policy(64 * GIB, 2 * GIB).most, policy(64 * GIB, GIB).most], [0, 0]);
  // (a test on a computer others use says its own reserve and plenty; the machine's floor is the machine's)
  assertEquals(of(policy(64 * GIB, 8 * GIB, { reserve: 13 * GIB, plenty: 20 * GIB })), [13 * 1024, 20 * 1024, 6144]);
});

Deno.test("balloon: a computer that runs short: the machine's free memory goes into the balloon at once, with 1 GiB of what is missing, then what is still missing in steps (256 MiB at the least), each once the one before is done; then, after 30 s of plenty, the balloon shrinks by 1 GiB every 2 s to nothing", () => {
  // a computer of 64 GiB, a machine of 32 GiB that holds 1.5 GiB in its programs and 29 GiB as cache (1.5 GiB free);
  // the computer's other programs leave it 4 GiB to spare, under its reserve of 6,553 MiB; from 10 s, 8 GiB more
  const p = policy(64 * GIB, 32 * GIB), m = new Machine(32 * GIB, 1.5 * GIB, 29 * GIB);
  const others = (t: number) => t < 10_000 ? 29.5 * GIB : 21.5 * GIB;
  const { asks, said, b } = run(p, m, 80_000, (t, m) => 64 * GIB - others(t) - m.holds);
  assertEquals(asks, [[0, 2560], [2, 3584], [4, 3993], [40, 2969], [42, 1945], [44, 921], [46, 0]]);
  assertEquals([b.asked, b.actual], [0, 0]);
  // what the machine let go of of its cache was what the computer missed: 2,457 MiB
  assertEquals(29 * 1024 - m.cache / MIB, 2457);
  assertEquals(said[0], "the computer has 4.0 GiB of memory to spare, under its reserve of 6.4 GiB: the workspace's machine's balloon grows by 2.5 GiB to 2.5 GiB (1.5 GiB of it what the machine had free)");
  assertEquals(said[2], "the computer has 6.0 GiB of memory to spare, under its reserve of 6.4 GiB: the workspace's machine's balloon grows by 409 MiB to 3.9 GiB");
  assertEquals(said[3], "the computer has had 12.8 GiB of memory or more to spare for 30 s: the workspace's machine's balloon shrinks by 1.0 GiB to 2.9 GiB");
  assertEquals(said[6], "the computer has had 12.8 GiB of memory or more to spare for 36 s: the workspace's machine's balloon shrinks by 921 MiB to nothing, and the machine has its whole measure again");
});

Deno.test("balloon: a machine at its floor: the balloon grows no further than leaves the machine the larger of 2 GiB and a quarter of its memory, however short the computer stays", () => {
  // a machine of 8 GiB (the person's setting) on a computer of 64 GiB, 7 GiB of it cache: the computer is so short
  // that all the machine may give is not enough
  const p = policy(64 * GIB, 8 * GIB), m = new Machine(8 * GIB, 0.5 * GIB, 7 * GIB);
  const { asks, said } = run(p, m, 120_000, (_t, m) => 64 * GIB - 56 * GIB - m.holds);
  assertEquals(asks, [[0, 1536], [2, 2560], [4, 3584], [6, 4608], [8, 5632], [10, 6144]]);
  assert(said.at(-1)!.endsWith("grows by 512 MiB to 6.0 GiB (the most it may hold: the machine keeps its floor of 2.0 GiB)"), said.at(-1));
  assertEquals(m.balloon, 6 * GIB);
  // and a machine of 2 GiB has no balloon to grow at all
  const small = new Machine(2 * GIB, 0.5 * GIB, 1 * GIB);
  assertEquals(run(policy(64 * GIB, 2 * GIB), small, 20_000, () => GIB).asks, []);
});

Deno.test("balloon: never so much that the machine has less than 1 GiB its kernel could let go of; and a machine whose free memory is all the balloon may take gives nothing, and is left as it is", () => {
  // programs that hold 5 GiB of a machine of 8 GiB (more than its floor): the balloon takes what is free and the
  // cache down to the 1 GiB the machine keeps
  const p = policy(64 * GIB, 8 * GIB), m = new Machine(8 * GIB, 5 * GIB, 2.5 * GIB);
  const { asks, said } = run(p, m, 30_000, () => 2 * GIB);
  assertEquals(asks, [[0, 1536], [2, 2048]]);
  assert(said[1].endsWith("grows by 512 MiB to 2.0 GiB (all the machine can let go of now)"), said[1]);
  assertEquals(m.spare, GIB);
  // A machine that holds less than its floor, the rest free: the balloon could take its free memory, and the
  // computer would have nothing more for it. It is not grown.
  const idle = new Machine(32 * GIB, 1.5 * GIB, 1 * GIB);
  assertEquals(run(policy(64 * GIB, 32 * GIB), idle, 30_000, () => 4 * GIB).asks, []);
});

Deno.test("balloon: readings that swing: the balloon grows only while the computer is short and the machine has done what it was asked, holds between the reserve and plenty, and shrinks only after 30 s of plenty without a break", () => {
  const p = policy(64 * GIB, 32 * GIB), m = new Machine(32 * GIB, 1.5 * GIB, 29 * GIB);
  // short, plenty, plenty, short, ... for a minute; then a reading between the two, and plenty from 70 s
  const pattern = (t: number) => t <= 60_000 ? [5, 14, 14][(t / EVERY) % 3] * GIB : t < 70_000 ? 9 * GIB : 14 * GIB;
  const { asks } = run(p, m, 110_000, (t) => pattern(t));
  const grown = asks.filter(([t]) => t <= 60);
  assertEquals(grown.map(([t]) => t), [0, 6, 12, 18, 24, 30, 36, 42, 48, 54, 60]);
  assertEquals(grown.map(([, s]) => s), [2560, 3584, 4608, 5632, 6656, 7680, 8704, 9728, 10752, 11776, 12800]);
  // the first plenty that lasts is from 70 s: the first step back is 30 s later
  assertEquals(asks.filter(([t]) => t > 60).slice(0, 3), [[100, 11776], [102, 10752], [104, 9728]]);
  // and a reading that is not plenty, in the middle of shrinking, stops it there
  const m2 = new Machine(32 * GIB, 1.5 * GIB, 29 * GIB);
  const back = run(p, m2, 90_000, (t) => t === 0 ? 5 * GIB : t === 36_000 ? 10 * GIB : 14 * GIB).asks;
  assertEquals(back, [[0, 2560], [32, 1536], [34, 512], [68, 0]]);
});

Deno.test("balloon: a machine that does not take what it was asked, or takes some back, has its balloon left at what it holds, and is asked for no more for a minute; one that is still filling it is waited for", () => {
  // a machine whose kernel keeps 1.5 GiB of its cache whatever the balloon asks (it says it could let go of more)
  const p = policy(64 * GIB, 8 * GIB), m = new Machine(8 * GIB, 4 * GIB, 3.5 * GIB, 1.5 * GIB);
  const { asks, said } = run(p, m, 100_000, () => 2 * GIB, {
    // at 80 s its programs need 1 GiB more, and the machine takes it back from its balloon (deflate_on_oom)
    at: (t, m) => void (t === 80_000 && (m.balloon -= GIB, m.programs += GIB, m.asked = m.balloon)),
  });
  assertEquals(asks, [[0, 1536], [2, 2560], [4, 3072], [6, 2560], [66, 3072], [68, 2560], [80, 1536]]);
  assertEquals(said[3], "the workspace's machine let its balloon take less than was asked (it needs what it holds): the balloon is left at 2.5 GiB, 512 MiB short of what was asked, and is not grown for a minute");
  assertEquals(said[6], "the workspace's machine took 1.0 GiB back from its balloon (it needed the memory): the balloon is left at 1.5 GiB, and is not grown for a minute");
  // A machine that fills its balloon slowly (its kernel writes its cache out first), 300 MiB between two readings:
  // it is waited for, and asked for the next step once it is done. One that moves by less than 64 MiB is not.
  const slow = new Machine(32 * GIB, 1.5 * GIB, 29 * GIB, 0, 300 * MIB);
  const waited = run(policy(64 * GIB, 32 * GIB), slow, 30_000, () => 5 * GIB).asks;
  assertEquals(waited.slice(0, 2), [[0, 2560], [18, 3584]]);
  const crawl = new Machine(32 * GIB, 1.5 * GIB, 29 * GIB, 0, 50 * MIB);
  assertEquals(run(policy(64 * GIB, 32 * GIB), crawl, 6_000, () => 5 * GIB).asks, [[0, 2560], [2, 50]]);
});

Deno.test("balloon: the kernel's memory pressure: a computer whose programs waited on memory for a tenth of the last 10 s is short by a step while it has less than plenty, and has no plenty while they wait; where the kernel says nothing of it, what it has to spare decides alone", () => {
  const p = policy(64 * GIB, 32 * GIB);
  // 9 GiB to spare (over the reserve, under plenty): waiting 12% of the time, then not
  const m = new Machine(32 * GIB, 1.5 * GIB, 29 * GIB);
  const { asks, said } = run(p, m, 20_000, () => 9 * GIB, { stalled: (t) => t <= 4000 ? 12.3 : 0.4 });
  assertEquals(asks, [[0, 2560], [2, 3584], [4, 4608]]);
  assertEquals(said[1], "the computer's programs waited on memory for 12% of the last 10 s, with 9.0 GiB of memory to spare: the workspace's machine's balloon grows by 1.0 GiB to 3.5 GiB");
  // plenty to spare and waiting all the same (a program held to a limit of its own): nothing grows, nothing shrinks
  const m2 = new Machine(32 * GIB, 1.5 * GIB, 29 * GIB);
  assertEquals(run(p, m2, 60_000, (t) => t === 0 ? 5 * GIB : 20 * GIB, { stalled: (t) => t === 0 ? undefined : 30 }).asks, [[0, 2560]]);
  // no word of pressure: plenty from 2 s, and the balloon back to nothing from 32 s
  const m3 = new Machine(32 * GIB, 1.5 * GIB, 29 * GIB);
  assertEquals(run(p, m3, 40_000, (t) => t === 0 ? 5 * GIB : 20 * GIB).asks, [[0, 2560], [32, 1536], [34, 512], [36, 0]]);
});

Deno.test("balloon: a machine that says nothing of its memory: the balloon grows by what is missing alone, a step at a time, to the same floor", () => {
  const p = policy(64 * GIB, 32 * GIB), m = new Machine(32 * GIB, 1.5 * GIB, 29 * GIB);
  const { asks } = run(p, m, 20_000, (_t, m) => 64 * GIB - 29.5 * GIB - m.holds, { says: false });
  assertEquals(asks, [[0, 1024], [2, 2048], [4, 3072], [6, 3993]]);
  const floor = new Machine(8 * GIB, 0.5 * GIB, 7 * GIB);
  assertEquals(run(policy(64 * GIB, 8 * GIB), floor, 30_000, () => GIB, { says: false }).asks.map(([, s]) => s), [1024, 2048, 3072, 4096, 5120, 6144]);
});

Deno.test("balloon: a balloon that is still being let go of is waited for, and one the monitor holds where it was asked is left as it is", () => {
  const p = policy(64 * GIB, 32 * GIB);
  const b: Balloon = { asked: 0, actual: 3 * GIB };
  const r: Reading = { at: 50_000, available: 20 * GIB, actual: 2 * GIB };
  assertEquals(decide(b, r, p), { next: { asked: 0, actual: 2 * GIB, plenty: 50_000 } });
  assertEquals(decide({ asked: 2 * GIB, actual: 2 * GIB }, { at: 0, available: 9 * GIB, actual: 2 * GIB }, p), { next: { asked: 2 * GIB, actual: 2 * GIB } });
});
