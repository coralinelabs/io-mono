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
