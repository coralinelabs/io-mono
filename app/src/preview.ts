import { ICON } from "./icons.ts";
import { t } from "./i18n.ts";
import { el } from "./page.ts";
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

/** Keep arrow destinations and the direct jump menu in the same order. No speculative file reads. */
export function artifactCarousel(
  face: HTMLElement, files: string[], current: string, open: (path: string) => void,
) {
  const index = files.indexOf(current);
  if (index < 0 || files.length < 2) return;
  const nav = el(`<nav class="artifact-nav" aria-label="${t("Files")}">
    <button type="button" data-slide="prev" aria-label="${t("Previous file")}" aria-keyshortcuts="ArrowLeft">${ICON.prev}</button>
    <label><span aria-hidden="true">${index + 1} / ${files.length}</span>
      <select data-slide="select" aria-label="${t("Jump to file")}"></select></label>
    <button type="button" data-slide="next" aria-label="${t("Next file")}" aria-keyshortcuts="ArrowRight">${ICON.next}</button>
  </nav>`);
  const choose = nav.querySelector("select")!;
  for (const [i, path] of files.entries()) {
    const option = document.createElement("option");
    option.textContent = (i + 1) + " · " + path.slice(path.lastIndexOf("/") + 1);
    option.title = path;
    option.selected = i === index;
    choose.append(option);
  }
  choose.onchange = () => open(files[choose.selectedIndex]);
  for (const button of nav.querySelectorAll("button")) {
    const step = button.dataset.slide === "prev" ? -1 : 1;
    const path = files[(index + step + files.length) % files.length];
    button.title = path;
    button.onclick = () => open(path);
  }
  face.querySelector(".vfoot")!.append(nav);
}
