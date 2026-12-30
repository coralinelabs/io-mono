import { locale, t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { composing } from "./ime.ts";
import { el } from "./page.ts";
import { csvRows } from "./text.ts";

type Cells = readonly string[];

// Treat only decimal literals as numbers. Mixed columns and identifiers wider
// than JavaScript's exact integer range must not acquire misleading averages.
function decimal(value: string): number | undefined {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return;
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) return;
  return n;
}

export function columnStats(rows: readonly Cells[], index: number) {
  const values = new Set<string>();
  let empty = 0, minimum = Infinity, maximum = -Infinity, sum = 0, numeric = true;
  for (const row of rows) {
    const cell = row[index]?.trim();
    if (!cell) {
      empty++;
      continue;
    }
    values.add(cell);
    const n = decimal(cell);
    if (n === undefined) numeric = false;
    else {
      minimum = Math.min(minimum, n);
      maximum = Math.max(maximum, n);
      sum += n;
    }
  }
  const count = rows.length - empty;
  return {
    distinct: values.size, empty,
    range: numeric && count ? { minimum, average: sum / count, maximum } : undefined,
  };
}

// Spreadsheet programs can interpret a quoted CSV field as a formula. Protect
// headers too, allowing signed decimal literals to remain numbers. Neither the
// original file nor the ordinary file download goes through this transformation.
export function spreadsheetCSV(header: Cells, rows: readonly Cells[]): string {
  function field(cell: string): string {
    const formula = /^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u.test(cell);
    if (formula && decimal(cell.trim()) === undefined) cell = "'" + cell;
    return '"' + cell.replaceAll('"', '""') + '"';
  }
  return [header, ...rows].map((row) => row.map(field).join(",")).join("\r\n") + "\r\n";
}

const countFormat = new Intl.NumberFormat(locale);
const numberFormat = new Intl.NumberFormat(locale, { maximumSignificantDigits: 10 });
const averageFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
const tinyFormat = new Intl.NumberFormat(locale, { notation: "scientific", maximumSignificantDigits: 8 });

function drawStats(target: HTMLElement, rows: readonly Cells[], index: number) {
  const { distinct, empty, range } = columnStats(rows, index);
  target.replaceChildren();
  function add(label: string, value: number, average = false) {
    const pair = document.createElement("div"), term = document.createElement("dt"), data = document.createElement("dd");
    term.textContent = label;
    const format = value && Math.abs(value) < .000001 ? tinyFormat : numberFormat;
    data.title = format.format(value);
    data.textContent = average && Math.abs(value) >= 1 ? averageFormat.format(value) : data.title;
    pair.append(term, data);
    target.append(pair);
  }
  add(t("Distinct"), distinct);
  add(t("Empty"), empty);
  if (range) {
    add(t("Minimum"), range.minimum);
    add(t("Average"), range.average, true);
    add(t("Maximum"), range.maximum);
  }
}

/** The table starts in file order. Narrowing a query only detaches rows, keeping each
 * record's preceding deletion marks with it. Sorting or widening restores from all rows. */
export function csvFilter<N extends { remove(): void }, R extends { search: string; nodes: N[] }>(
  rows: R[], trailing: N[], body: { replaceChildren(...nodes: NoInfer<N>[]): void },
) {
  let visible = rows, displayedOrder = rows, previous = "";
  return (ordered: R[], query: string): R[] => {
    if (ordered === displayedOrder && query.includes(previous)) {
      if (query === previous) return visible;
      if (!previous) for (const node of trailing) node.remove();
      visible = visible.filter((row) => {
        if (row.search.includes(query)) return true;
        for (const node of row.nodes) node.remove();
        return false;
      });
    } else {
      visible = query ? ordered.filter((row) => row.search.includes(query)) : ordered;
      body.replaceChildren(...visible.flatMap((row) => row.nodes), ...(query ? [] : trailing));
      displayedOrder = ordered;
    }
    previous = query;
    return visible;
  };
}

/** Enhance only the bounded, already escaped CSV preview. The source, diff and download keep their original order. */
export function interactiveCSV(view: HTMLElement, source?: string): void {
  const table = view.querySelector<HTMLTableElement>(".doc.csv table"), body = table?.tBodies[0];
  if (!table || !body || view.querySelector(".csv-filter")) return;

  // Preserve quoted CRLF and unmodified field names. DOM parsing normalizes line endings.
  const records = source === undefined ? undefined : csvRows(source);
  const heads = [...table.querySelectorAll<HTMLTableCellElement>("thead th")];
  const header = records?.[0].cells ?? heads.map((cell) => cell.textContent);
  let at = 1;
  // A deletion belongs before the record it preceded. A deletion at EOF stays at the end in the unfiltered view.
  let pending: HTMLTableRowElement[] = [];
  const rows = [...body.rows].flatMap((row) => {
    if (row.classList.contains("deleted")) {
      pending.push(row);
      return [];
    }
    const nodes = [...pending, row], cells = records?.[at++]?.cells ?? [...row.cells].map((cell) => cell.textContent);
    pending = [];
    return [{ nodes, cells, search: cells.join("\n").toLocaleLowerCase(locale) }];
  });
  if (!rows.length || !heads.length) return;
  // Short headers occur in exported reports. Give trailing columns controls without changing the CSV.
  const width = rows.reduce((n, row) => Math.max(n, row.cells.length), heads.length);
  while (heads.length < width) {
    const extra = document.createElement("th");
    extra.scope = "col";
    heads[0].parentElement!.append(extra);
    heads.push(extra);
  }
  const bar = el(`<div class="csv-filter"><label>${ICON.search}<input type="search" autocomplete="off"
    spellcheck="false" autocapitalize="off"></label><span role="status"></span></div>`);
  const input = bar.querySelector("input")!, count = bar.querySelector("span")!;
  input.placeholder = t("Filter rows");
  input.setAttribute("aria-label", input.placeholder);
  const actions = el(`<div class="csv-actions">
    <button type="button" data-csv="stats" aria-expanded="false" aria-controls="csv-summary">${ICON.sliders}<span></span></button>
    <button type="button" data-csv="copy">${ICON.copy}<span></span></button>
    <button type="button" data-csv="export">${ICON.down}<span></span></button>
  </div>`);
  const stats = actions.querySelector<HTMLButtonElement>("[data-csv=stats]")!;
  const copy = actions.querySelector<HTMLButtonElement>("[data-csv=copy]")!;
  const save = actions.querySelector<HTMLButtonElement>("[data-csv=export]")!;
  stats.querySelector("span")!.textContent = t("Column stats");
  copy.querySelector("span")!.textContent = t("Copy CSV");
  save.querySelector("span")!.textContent = t("Export CSV");
  copy.setAttribute("aria-label", copy.title = t("Copy visible rows as CSV"));
  save.setAttribute("aria-label", save.title = t("Export visible rows as CSV"));
  const note = el('<div class="csv-note" role="status"></div>');
  const summary = el('<div id="csv-summary" hidden><select></select><dl aria-live="polite"></dl></div>');
  const picker = summary.querySelector("select")!, details = summary.querySelector("dl")!;
  picker.setAttribute("aria-label", t("Column"));
  view.prepend(bar, actions, note, summary);

  const applyFilter = csvFilter(rows, pending, body);
  let ordered = rows, visible = rows;
  const values = () => visible.map((row) => row.cells);
  const refresh = () => {
    if (!summary.hidden) drawStats(details, values(), picker.selectedIndex);
  };
  stats.onclick = () => {
    summary.hidden = !summary.hidden;
    stats.setAttribute("aria-expanded", String(!summary.hidden));
    refresh();
  };
  picker.onchange = refresh;

  let timer: number | undefined;
  function announce(message: string) {
    clearTimeout(timer);
    note.textContent = message;
    timer = setTimeout(() => note.textContent = "", 2800);
  }
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(spreadsheetCSV(header, values()));
      announce(t("Copied"));
    } catch {
      announce(t("Couldn’t copy. Try exporting the CSV."));
    }
  };
  save.onclick = () => {
    const link = document.createElement("a");
    const filename = table.caption?.textContent?.replace(/\.csv$/i, "") || "Io";
    link.download = filename + "-view.csv";
    link.href = URL.createObjectURL(new Blob(["\ufeff", spreadsheetCSV(header, values())], { type: "text/csv;charset=utf-8" }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    announce(t("Download started for {name}.", { name: link.download }));
  };

  function filter(): void {
    const query = input.value.toLocaleLowerCase(locale);
    visible = applyFilter(ordered, query);
    const label = visible.length
      ? t("Rows: {shown} / {total}", { shown: countFormat.format(visible.length), total: countFormat.format(rows.length) })
      : t("No results");
    if (count.textContent !== label) count.textContent = label;
    copy.disabled = save.disabled = !visible.length;
    note.textContent = "";
    refresh();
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
  const columns = heads.map((th, i) => {
    const name = th.textContent?.trim() ? th.textContent : t("Column {n}", { n: i + 1 });
    const button = document.createElement("button"), arrow = document.createElement("span");
    button.type = "button";
    arrow.setAttribute("aria-hidden", "true");
    button.append(name, arrow);
    th.replaceChildren(button);
    picker.add(new Option(name));
    return { th, button, name, arrow };
  });
  const all = values(), numeric = columns.map((_, i) => !!columnStats(all, i).range);
  picker.selectedIndex = Math.max(0, numeric.indexOf(true));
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
    if (column >= 0) picker.selectedIndex = column;
    ordered = order ? rows.slice().sort((a, b) => {
      const x = value(a), y = value(b);
      if (!x || !y) return Number(!x) - Number(!y);
      return order * (numeric[column] ? Number(x) - Number(y) : collator.compare(x, y));
    }) : rows;
    filter();
  }
  columns.forEach(({ button }, i) => button.onclick = () => sort(i));
  sort(-1);
}
