import { locale, t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { composing } from "./ime.ts";
import { el } from "./page.ts";

/** Enhance only the bounded, already escaped CSV preview. The source, diff and download keep their original order. */
export function interactiveCSV(view: HTMLElement): void {
  const table = view.querySelector<HTMLTableElement>(".doc.csv table"), body = table?.tBodies[0];
  if (!table || !body || view.querySelector(".csv-filter")) return;

  // A deletion belongs before the record it preceded. A deletion at EOF stays at the end in the unfiltered view.
  let pending: HTMLTableRowElement[] = [];
  const rows = [...body.rows].flatMap((row) => {
    if (row.classList.contains("deleted")) {
      pending.push(row);
      return [];
    }
    const nodes = [...pending, row], cells = [...row.cells].map((cell) => cell.textContent ?? "");
    pending = [];
    return [{ nodes, cells, search: cells.join("\n").toLocaleLowerCase(locale) }];
  });
  if (!rows.length) return;
  const bar = el(`<div class="csv-filter"><label>${ICON.search}<input type="search" autocomplete="off"
    spellcheck="false" autocapitalize="off"></label><span role="status"></span></div>`);
  const input = bar.querySelector("input")!, count = bar.querySelector("span")!;
  input.placeholder = t("Filter rows");
  input.setAttribute("aria-label", input.placeholder);
  view.prepend(bar);

  let ordered = rows, visible = rows, displayedOrder = rows, lastQuery = "";
  function filter(): void {
    const query = input.value.toLocaleLowerCase(locale);
    // The initial file order is already in the DOM. A narrower query can only remove rows.
    // Keep each record's deletion marks with it so change navigation sees only the visible marks.
    if (ordered === displayedOrder && query.includes(lastQuery)) {
      if (query && !lastQuery) for (const node of pending) node.remove();
      if (query !== lastQuery) {
        visible = visible.filter((row) => {
          if (row.search.includes(query)) return true;
          for (const node of row.nodes) node.remove();
          return false;
        });
      }
    } else {
      visible = query ? ordered.filter((row) => row.search.includes(query)) : ordered;
      body!.replaceChildren(...visible.flatMap((row) => row.nodes), ...(query ? [] : pending));
      displayedOrder = ordered;
    }
    lastQuery = query;
    const label = visible.length ? t("Rows: {shown} / {total}", { shown: visible.length, total: rows.length }) : t("No results");
    if (count.textContent !== label) count.textContent = label;
    view.scrollTop = 0;
  }
  input.oninput = filter;
  input.onkeydown = (event) => {
    if (event.key === "Escape" && !composing(event) && input.value) {
      event.preventDefault();
      input.value = "";
      filter();
    }
  };

  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const columns = [...table.querySelectorAll<HTMLTableCellElement>("thead th")].map((th, i) => {
    const name = th.textContent?.trim() ? th.textContent : t("Column {n}", { n: i + 1 });
    const button = document.createElement("button"), arrow = document.createElement("span");
    button.type = "button";
    arrow.setAttribute("aria-hidden", "true");
    button.append(name, arrow);
    th.replaceChildren(button);
    return { th, button, name, arrow };
  });
  let selected = -1, order = 0;
  function sort(column: number): void {
    order = selected !== column ? 1 : order === 1 ? -1 : 0;
    selected = order ? column : -1;
    for (const [i, { th, button, name, arrow }] of columns.entries()) {
      const dir = i === selected ? order : 0;
      if (dir) th.setAttribute("aria-sort", dir > 0 ? "ascending" : "descending");
      else th.removeAttribute("aria-sort");
      arrow.textContent = dir === 1 ? "↑" : dir === -1 ? "↓" : "↕";
      button.title = dir === 1 ? t("Sort descending") : dir === -1 ? t("Restore file order") : t("Sort ascending");
      button.setAttribute("aria-label", name + " · " + button.title);
    }
    const value = (row: typeof rows[number]) => row.cells[column]?.trim() ?? "";
    const numeric = order && rows.every((r) => !value(r) || Number.isFinite(Number(value(r))));
    ordered = order ? rows.slice().sort((a, b) => {
      const x = value(a), y = value(b);
      if (!x || !y) return Number(!x) - Number(!y);
      return order * (numeric ? Number(x) - Number(y) : collator.compare(x, y));
    }) : rows;
    filter();
  }
  columns.forEach(({ button }, i) => button.onclick = () => sort(i));
  sort(-1);
}
