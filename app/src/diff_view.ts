import { type Change, diffHTML } from "./diff.ts";
import { t } from "./i18n.ts";
import { html } from "./page.ts";
import { esc } from "./text.ts";

const PAGE_SIZE = 200;

/** Keep layout and paging local to this version of the open artifact. A visit
 * to Source or Formatted can restore the same page without another file read. */
export function diffView(body: HTMLElement, lines: string[], changes: Change[]) {
  let offset = 0, split = false;
  const seek = (index: number) => {
    offset = Math.floor(Math.max(0, Math.min(index, changes.length - 1)) / PAGE_SIZE) * PAGE_SIZE;
  };
  const show = () => {
    const end = Math.min(offset + PAGE_SIZE, changes.length);
    const pages = changes.length <= PAGE_SIZE ? "" : `<div class="diff-pages">
      <button type="button" data-page="prev"${offset ? "" : " disabled"}>${esc(t("Previous"))}</button>
      <span role="status">${offset + 1}–${end} / ${changes.length}</span>
      <button type="button" data-page="next"${end < changes.length ? "" : " disabled"}>${esc(t("Next"))}</button></div>`;
    const tools = `<div class="preview-modes diff-tools" role="group" aria-label="${esc(t("Changes"))}">
      <button type="button" data-diff="unified" aria-pressed="${!split}">${esc(t("Unified"))}</button>
      <button type="button" data-diff="split" aria-pressed="${split}">${esc(t("Side by side"))}</button>${pages}</div>`;
    const note = split && changes.slice(offset, end).some((c) => c.removedCount)
      ? `<p class="diff-note">${esc(t("Earlier text wasn’t saved. Only the number of removed lines is available."))}</p>`
      : "";
    html(body, tools + note + diffHTML(lines, changes, offset, PAGE_SIZE, split));
    body.scrollTo(0, 0);
    for (const button of body.querySelectorAll<HTMLButtonElement>("[data-diff]")) {
      button.onclick = () => {
        const next = button.dataset.diff === "split";
        if (next === split) return;
        split = next;
        show();
        body.querySelector<HTMLButtonElement>('[data-diff][aria-pressed="true"]')?.focus({ preventScroll: true });
      };
    }
    for (const button of body.querySelectorAll<HTMLButtonElement>("[data-page]")) {
      button.onclick = () => {
        seek(offset + (button.dataset.page === "next" ? PAGE_SIZE : -PAGE_SIZE));
        show();
        const same = body.querySelector<HTMLButtonElement>(`[data-page="${button.dataset.page}"]:enabled`);
        (same ?? body.querySelector<HTMLButtonElement>("[data-page]:enabled"))?.focus({ preventScroll: true });
      };
    }
  };
  return { show, seek };
}
