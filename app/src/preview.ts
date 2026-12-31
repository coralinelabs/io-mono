import { installPreviewCopy } from "./code.ts";
import type { Change } from "./diff.ts";
import { formattedJSON, inspectJSON, jsonTree } from "./json_tree.ts";
import { installOutline } from "./outline.ts";
import { ICON } from "./icons.ts";
import { t } from "./i18n.ts";
import { el } from "./page.ts";
import { esc } from "./text.ts";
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
  const nav = el(`<nav class="artifact-nav" aria-label="${esc(t("Files"))}">
    <button type="button" data-slide="prev" aria-label="${esc(t("Previous file"))}" aria-keyshortcuts="ArrowLeft">${ICON.prev}</button>
    <label><span aria-hidden="true">${index + 1} / ${files.length}</span>
      <select data-slide="select" aria-label="${esc(t("Jump to file"))}"></select></label>
    <button type="button" data-slide="next" aria-label="${esc(t("Next file"))}" aria-keyshortcuts="ArrowRight">${ICON.next}</button>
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

/** Line numbers refer to the version each line came from. A count is never
 * represented as a literal removed line when only line marks are available. */
export function changeSummary(changes: readonly Change[]): string {
  return changes.map(({ kind, n, at, text, removedCount }) =>
    removedCount ? "@ " + at + "  " + text : (kind === "add" ? "+ " : "- ") + n + "  " + text
  ).join("\n");
}

export function enhanceDocument(body: HTMLElement, name: string, text: string) {
  if (/\.json$/i.test(name)) inspectJSON(body, text);
  else if (body.querySelector(".doc:not(.csv)")) installOutline(body);
}

/** Only the selected artifact enters the print tree. The Markdown and CSV
 * renderers already produce inert document markup. Preserve filters and sort. */
function printArtifact(name: string, doc: HTMLElement | null, source: () => string) {
  const paper = document.createElement("article"), heading = document.createElement("header");
  paper.id = "artifact-print";
  heading.textContent = name;
  paper.append(heading);
  if (doc) {
    const copy = doc.cloneNode(true) as HTMLElement;
    for (const control of copy.querySelectorAll(".code-gutter, [aria-hidden=true], .copy, .markdown-outline")) control.remove();
    for (const button of copy.querySelectorAll("button")) button.replaceWith(button.textContent);
    copy.removeAttribute("class");
    paper.append(copy);
  } else {
    const pre = document.createElement("pre");
    pre.textContent = source();
    paper.append(pre);
  }
  document.body.append(paper);
  try {
    globalThis.print();
  } finally {
    paper.remove();
  }
}

export function previewActions(tabs: HTMLElement, body: HTMLElement, name: string, text: string, changes: Change[]) {
  const summary = () => changeSummary(changes);
  const copy = installPreviewCopy(tabs, text, summary);
  const print = el(`<button type="button" class="print-file"><svg viewBox="0 0 20 20" aria-hidden="true">
    <path d="M5 7V2.5h10V7M5 14H2V7h16v7h-3M5 11h10v6.5H5zM15 9h.5"/></svg></button>`);
  print.setAttribute("aria-label", print.title = t("Print"));
  tabs.append(print);
  let mode = "preview";
  print.onclick = () => {
    if (mode === "changes") printArtifact(name + " · " + t("Changes"), null, summary);
    else printArtifact(name, mode === "preview" ? body.querySelector(".doc") : null, () => {
      const root = mode === "preview" && body.querySelector(".json-tree") ? jsonTree(text)?.[0] : undefined;
      return root ? formattedJSON(root) : text;
    });
  };
  return (next: string) => {
    mode = next;
    copy(mode === "changes");
  };
}
