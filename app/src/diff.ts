import { t } from "./i18n.ts";
import { esc } from "./text.ts";

export interface Change {
  /** Location in the new file. A deletion sits just before this line. */
  at: number;
  /** Line in the corresponding version, or absent for a count from saved marks. */
  n?: number;
  kind: "add" | "del";
  /** A single summary in place of unavailable old text. */
  removedCount?: number;
  text: string;
}

/** Each deleted line counts against the page budget, even when the whole file disappeared.
 * Without an open prior version, show only the counts supplied by the saved line marks. */
export function diffRows(lines: string[], added: Set<number>, removed: Map<number, number>, before?: string[]): Change[] {
  const rows: Change[] = [];
  if (!added.size && !removed.size) return rows;
  let old = 1;
  for (let at = 1; at <= lines.length + 1; at++) {
    const count = removed.get(at) ?? 0;
    if (count && before) {
      for (let i = 0; i < count; i++) {
        rows.push({ kind: "del", at, n: old, text: before[old - 1] });
        old++;
      }
    } else if (count) rows.push({ kind: "del", at, removedCount: count, text: t("Lines removed here: {count}", { count }) });
    if (added.has(at)) rows.push({ kind: "add", at, n: at, text: lines[at - 1] });
    else old++;
  }
  return rows;
}

function row(text: string, n: number | undefined, split: boolean, kind = ""): string {
  const sign = kind === "add" ? "+" : kind === "del" ? "−" : "";
  const line = !kind || !n ? "" : kind === "add" ? t("Added line {n}", { n }) : t("Removed line {n}", { n });
  const prefix = line ? `<span class="sr-only">${esc(line)} </span>` : "";
  const shown = text.length > 2000 ? text.slice(0, 2000) + " … (" + t("{n} more characters", { n: text.length - 2000 }) + ")" : text;
  const role = split ? ' role="cell"' : "";
  return `<div class="cl ${kind}"${role}><i aria-hidden="true">${n ?? ""}</i><b aria-hidden="true">${sign}</b>${prefix}<bdi dir="ltr">${esc(shown)}</bdi></div>`;
}

function pair(left?: string, right?: string, changed = false): string {
  const blank = '<div class="diff-blank" role="cell"></div>';
  return `<div class="diff-pair${changed ? " chg" : ""}" role="row">${left ?? blank}${right ?? blank}</div>`;
}

/** Include up to two unchanged lines on either side. Adjacent pages must never
 * describe one another's edits as unchanged context. Both layouts use the same
 * bounded page, so switching layout can't skip edits or repeat a long deletion. */
export function diffHTML(lines: string[], changes: Change[], offset: number, size: number, split = false): string {
  const page = changes.slice(offset, offset + size);
  if (!page.length) return "";
  const end = changes[offset + size]?.at ?? lines.length + 1;
  let first = Math.max(1, page[0].at - 2, (changes[offset - 1]?.at ?? 0) + 1);
  let out = "";
  // The old line number of unchanged context includes all earlier removals,
  // including those summarized by a single count on a previous page.
  let delta = 0;
  const shift = (c: Change) => c.kind === "add" ? -1 : c.removedCount ?? 1;
  if (split) for (let i = 0; i < offset; i++) delta += shift(changes[i]);

  // Align edits inside each uninterrupted run only. A gap on one side is
  // distinct from an edited line whose actual source is the empty string.
  const left: string[] = [], right: string[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(left.length, right.length); i++) out += pair(left[i], right[i], true);
    left.length = right.length = 0;
  };
  const context = (stop: number) => {
    while (first < stop) {
      const text = lines[first - 1], current = row(text, first, split);
      out += split ? pair(row(text, first + delta, true), current) : current;
      first++;
    }
  };
  for (const change of page) {
    if (split && first < change.at) flush();
    if (change.at - first > 4) {
      context(first + 2);
      out += '<div class="diff-gap" aria-hidden="true">⋯</div>';
      first = change.at - 2;
    }
    context(change.at);
    const edit = row(change.text, change.n, split, change.kind);
    if (split) {
      (change.kind === "del" ? left : right).push(edit);
      delta += shift(change);
    } else out += edit;
    first = change.at + (change.kind === "add" ? 1 : 0);
  }
  if (split) flush();
  context(Math.min(end, first + 2));
  if (!split) return `<div class="inline-diff">${out}</div>`;
  return `<div class="inline-diff diff-split" role="table" aria-label="${esc(t("Changes"))}">
    <div class="diff-pair diff-head" role="row"><div role="columnheader">${esc(t("Before"))}</div><div role="columnheader">${esc(t("After"))}</div></div>${out}</div>`;
}
