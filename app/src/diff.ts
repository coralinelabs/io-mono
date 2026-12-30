import { t } from "./i18n.ts";
import { esc } from "./text.ts";

interface Change {
  /** Location in the new file. A deletion sits just before this line. */
  at: number;
  /** Line in the corresponding version, or absent for a count from saved marks. */
  n?: number;
  kind: "add" | "del";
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
    } else if (count) rows.push({ kind: "del", at, text: t("Lines removed here: {count}", { count }) });
    if (added.has(at)) rows.push({ kind: "add", at, n: at, text: lines[at - 1] });
    else old++;
  }
  return rows;
}

function row(text: string, n: number | undefined, kind = ""): string {
  const sign = kind === "add" ? "+" : kind === "del" ? "−" : "";
  const line = !kind || !n ? "" : kind === "add" ? t("Added line {n}", { n }) : t("Removed line {n}", { n });
  const prefix = line ? `<span class="sr-only">${esc(line)} </span>` : "";
  const shown = text.length > 2000 ? text.slice(0, 2000) + " … (" + t("{n} more characters", { n: text.length - 2000 }) + ")" : text;
  return `<div class="cl ${kind}"><i aria-hidden="true">${n ?? ""}</i><b aria-hidden="true">${sign}</b>${prefix}<bdi dir="ltr">${esc(shown)}</bdi></div>`;
}

/** Include up to two unchanged lines on either side. Adjacent pages must never
 * describe one another's edits as unchanged context. */
export function diffHTML(lines: string[], changes: Change[], offset: number, size: number): string {
  const page = changes.slice(offset, offset + size);
  if (!page.length) return "";
  const end = changes[offset + size]?.at ?? lines.length + 1;
  let first = Math.max(1, page[0].at - 2, (changes[offset - 1]?.at ?? 0) + 1);
  let out = "";
  const context = (stop: number) => {
    while (first < stop) {
      out += row(lines[first - 1], first);
      first++;
    }
  };
  for (const change of page) {
    if (change.at - first > 4) {
      context(first + 2);
      out += '<div class="diff-gap" aria-hidden="true">⋯</div>';
      first = change.at - 2;
    }
    context(change.at);
    out += row(change.text, change.n, change.kind);
    first = change.at + (change.kind === "add" ? 1 : 0);
  }
  context(Math.min(end, first + 2));
  return `<div class="inline-diff">${out}</div>`;
}
