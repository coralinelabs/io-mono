import type { Turn } from "./model.ts";

// A queued task may still be working after a newer turn has begun.
// Merge by log sequence, retaining only a bounded tail in the drawer.
export function recentSteps(turns: Turn[], limit = 40) {
  const out: Turn["steps"] = [];
  for (const turn of turns) {
    if (!turn.steps.length) continue;
    out.push(...turn.steps.slice(-limit));
    out.sort((a, b) => b.seq - a.seq);
    if (out.length > limit) out.length = limit;
  }
  return out;
}

/** Only lead output is previewed. Durable messages always replace this preview. */
export class Preview {
  #generation?: number;
  #turn?: number;
  reset(): void {
    this.#generation = this.#turn = undefined;
  }
  append(turn: number | undefined, previous: string | undefined, text: string, generation?: number, reset = false): string | undefined {
    if (this.#turn !== turn) {
      this.reset();
      this.#turn = turn;
      previous = undefined;
    }
    if (this.#generation !== undefined && (generation === undefined || generation < this.#generation)) return;
    if (generation !== this.#generation || reset) previous = undefined;
    this.#generation = generation;
    return ((previous ?? "") + text).slice(0, 1 << 20);
  }
}
