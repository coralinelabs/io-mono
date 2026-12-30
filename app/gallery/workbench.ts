import { diffHTML, diffRows } from "../src/diff.ts";
import { artifactNeighbors, directoryPage, formatSize } from "../src/files.ts";
import { t } from "../src/i18n.ts";
import { colorsOf, fileIcon, folderIcon, ICON } from "../src/icons.ts";
import { el, html } from "../src/page.ts";
import { interactiveCSV } from "../src/tables.ts";
import { esc, fileHTML, lineChanges } from "../src/text.ts";
import { type Specimen, tr } from "./shared.ts";

const stations = [
  ["West Pier", "05:20", "2.63", "14"],
  ["Beacon Bay", "07:35", "3.46", "11"],
  ["Sand Point", "04:10", "2.89", "9"],
  ["East Pier", "05:55", "2.35", "18"],
  ["Swan Island", "06:30", "3.22", "12"],
  ["Long Beach", "03:45", "2.51", "15"],
];

function readings(): string {
  const header = tr(
    "Station,High tide,Height (m),Wind (kn)",
    "Станция,Прилив,Высота (м),Ветер (уз)",
    "站点,涨潮,高度 (米),风速 (节)",
  );
  return [header, ...stations.map((row) => row.join(","))].join("\n");
}

/** A resize handle moves only its own column. Sorting still belongs to the button beside it. */
function resizeHandles(table: HTMLTableElement) {
  const columns = [...table.tHead!.rows[0].cells];
  const measure = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      target.querySelector(".wb-grip")!.setAttribute("aria-valuenow", String(target.clientWidth));
    }
  });
  for (const col of columns) {
    const name = col.querySelector("button")!.firstChild!.textContent!;
    const label = tr("Resize column", "Ширина столбца", "调整列宽");
    const grip = el(`<span class="wb-grip" tabindex="0" role="separator" aria-orientation="vertical"
      aria-valuemin="112" aria-valuemax="2048" aria-label="${label} · ${esc(name)}" title="${label}"></span>`);
    col.append(grip);
    measure.observe(col);
    const resize = (width: number) => {
      const widths = columns.map((th) => th === col ? Math.max(112, Math.min(2048, width)) : th.offsetWidth);
      columns.forEach((th, index) => th.style.width = widths[index] + "px");
      table.style.width = widths.reduce((sum, w) => sum + w) + "px";
      table.style.tableLayout = "fixed";
    };
    grip.onpointerdown = (event) => {
      if (event.button !== 0) return;
      grip.setPointerCapture(event.pointerId);
      const start = event.clientX, original = col.offsetWidth;
      grip.onpointermove = (e) => resize(original + e.clientX - start);
      grip.onlostpointercapture = () => grip.onpointermove = null;
    };
    grip.onkeydown = (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      resize(col.offsetWidth + (event.key === "ArrowRight" ? 16 : -16));
    };
  }
  return () => measure.disconnect();
}

/** The stress case joins same-schema files before sorting and filtering, preserving Io's per-file parser limits. */
export function renderCSV(root: HTMLElement, data: string | string[]) {
  const view = el('<div class="wb-table"></div>');
  for (const text of typeof data === "string" ? [data] : data) {
    const doc = el(fileHTML("observations.csv", text, new Set()));
    const rows = doc.querySelector("tbody");
    if (!rows) throw new Error("CSV fixture exceeds preview limits");
    const body = view.querySelector("tbody");
    if (body) body.append(...rows.rows);
    else view.append(doc);
  }
  interactiveCSV(view);
  root.replaceChildren(view);
  return resizeHandles(view.querySelector("table")!);
}

interface Revision {
  name: string;
  before: string[];
  after: string[];
}

// Place deletion and addition runs from the production unified view on the same grid rows.
// Unchanged context appears in both columns with the line number in the corresponding file.
function splitLines(diff: HTMLElement) {
  let left = 1, right = 1, offset = 0;
  const position = (line: HTMLElement, row: number, column: string) => {
    line.style.gridArea = `${row} / ${column}`;
  };
  for (const line of [...diff.children] as HTMLElement[]) {
    if (line.classList.contains("del")) {
      position(line, left++, "1");
      offset++;
    } else if (line.classList.contains("add")) {
      position(line, right++, "2");
      offset--;
    } else {
      const row = Math.max(left, right);
      const number = line.querySelector("i");
      if (number) {
        const copy = line.cloneNode(true) as HTMLElement;
        copy.querySelector("i")!.textContent = String(Number(number.textContent) + offset);
        line.before(copy);
        position(copy, row, "1");
        position(line, row, "2");
      } else position(line, row, "1 / auto / 3");
      left = right = row + 1;
    }
  }
}

export function renderDiff(root: HTMLElement, files: Revision[]) {
  const modes = el(`<div class="preview-modes" role="group" aria-label="${t("File view")}">
    <button type="button">${tr("Unified", "Вместе", "统一视图")}</button>
    <button type="button">${tr("Side by side", "Рядом", "并排视图")}</button></div>`);
  const view = el(`<div class="wb-diff" role="region" tabindex="0" aria-label="${t("Changes")}"></div>`);
  const revisions = files.map(({ name, after, before }) => {
    const removed = new Map<number, number>();
    const { added } = lineChanges(before, after, removed);
    const changes = diffRows(after, added, removed, before);
    const heading = `<div class="wb-path">${fileIcon(name)}${esc(name)}
      <b>+${added.size}</b><span>−${changes.length - added.size}</span></div>`;
    return heading + diffHTML(after, changes, 0, changes.length);
  }).join("");
  const buttons = [...modes.querySelectorAll("button")];
  function display(index: number) {
    buttons.forEach((btn, i) => btn.setAttribute("aria-pressed", String(i === index)));
    html(view, revisions);
    view.classList.toggle("wb-split", index === 1);
    if (index === 1) view.querySelectorAll<HTMLElement>(".inline-diff").forEach(splitLines);
    view.scrollTo(0, 0);
  }
  buttons.forEach((btn, index) => btn.onclick = () => display(index));
  display(0);
  root.replaceChildren(modes, view);
}

// An exported tide plot is a standalone image, with the same artifact navigation as a workspace file.
function tidePlot(station: string[]) {
  const [name, time, height] = station;
  const [hours, minutes] = time.split(":").map(Number);
  const peak = hours + minutes / 60;
  const x = (hour: number) => 36 + hour * 29;
  const y = (hour: number) => 296 - Number(height) * (37 + 30 * Math.cos((hour - peak) * Math.PI / 6.2)) + hour * 1.6;
  const curve = Array.from({ length: 97 }, (_, i) => `${x(i / 4)},${y(i / 4).toFixed(1)}`).join(" ");
  const ticks = [0, 6, 12, 18, 24].map((h) =>
    `<path d="M${x(h)} 64V304" stroke="#bbccff" opacity=".24"/>
     <text x="${x(h)}" y="337" font-size="20" text-anchor="middle">${String(h).padStart(2, "0")}</text>`
  ).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 768 368" font-family="sans-serif" fill="#eefaff">
    <defs><linearGradient id="water" x2="0" y2="1">
      <stop stop-color="#57eff2" stop-opacity=".65"/><stop offset="1" stop-color="#0b8cff" stop-opacity=".04"/>
    </linearGradient></defs>
    <rect width="768" height="368" fill="#0b2247" rx="18"/>
    <text x="36" y="43" font-size="26">${esc(name)}</text>
    <text x="732" y="43" text-anchor="end" font-size="24">${height} m · ${time}</text>
    ${ticks}<polygon points="36,304 ${curve} 732,304" fill="url(#water)"/>
    <polyline points="${curve}" fill="none" stroke="#7af4ed" stroke-width="4"/>
    <circle cx="${x(peak)}" cy="${y(peak)}" r="9" fill="#fbcc95" stroke="#0b2247" stroke-width="4"/></svg>`;
  return "data:image/svg+xml," + encodeURIComponent(svg);
}

function carousel(root: HTMLElement) {
  const paths = stations.map(([name]) => "/work/" + name.toLowerCase().replace(" ", "-") + ".svg");
  const frame = el(`<div class="wb-images">
    <div class="vimg"><img width="768" height="368" alt=""></div>
    <div class="wb-path"><span role="status"></span>
      <nav class="artifact-nav" aria-label="${t("Files")}">
        <button type="button" aria-label="${t("Previous file")}">${ICON.prev}</button><span></span>
        <button type="button" aria-label="${t("Next file")}">${ICON.next}</button>
      </nav>
    </div></div>`);
  const [prev, next] = frame.querySelectorAll("button");
  function show(path: string) {
    const { at, total, prev: back, next: forward } = artifactNeighbors(path, undefined, paths)!;
    const station = stations[at - 1], image = frame.querySelector("img")!;
    image.src = tidePlot(station);
    image.alt = `${station[0]} · ${tr("High tide", "Прилив", "涨潮")} ${station[1]} · ${station[2]} m`;
    frame.querySelector("[role=status]")!.textContent = path.split("/").pop()!;
    frame.querySelector("nav span")!.textContent = `${at} / ${total}`;
    prev.onclick = () => show(back);
    next.onclick = () => show(forward);
  }
  frame.onkeydown = (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    (event.key === "ArrowLeft" ? prev : next).click();
  };
  show(paths[0]);
  root.replaceChildren(frame);
}

const revision = {
  name: "tides.ts",
  before: [
    "export function peaks(readings: number[]) {",
    "  const limit = 3.5;",
    "  return readings.filter(n => n > limit);",
    "}",
  ],
  after: [
    "export function peaks(readings: number[]) {",
    "  const limit = 3;",
    "  return readings.filter(n => n >= limit);",
    "}",
  ],
};

function tree(root: HTMLElement) {
  const notes = tr(
    "## Morning survey\n\nTwo stations cleared **3 m** at high tide.\n\n- Beacon Bay · 07:35\n- Swan Island · 06:30",
    "## Утренний обзор\n\nВысота прилива превысила **3 м** на двух станциях.\n\n- Beacon Bay · 07:35\n- Swan Island · 06:30",
    "## 晨间调查\n\n两个站点的潮高超过了 **3 米**。\n\n- Beacon Bay · 07:35\n- Swan Island · 06:30",
  );
  const files = new Map([["notes.md", notes], ["observations.csv", readings()], [
    revision.name,
    revision.after.join("\n"),
  ]]);
  const { entries } = directoryPage([...files].map(([name, text]) => ({
    name,
    dir: false,
    size: new TextEncoder().encode(text).length,
  })))!;
  const browser = el(`<div class="wb-files"><details open>
    <summary>${folderIcon(colorsOf("Survey"))} Survey</summary>
    ${
    entries.map(({ name, size }) =>
      `<button type="button" class="row">${fileIcon(name)}<span class="rn">${name}</span><span class="meta">${
        formatSize(size)
      }</span></button>`
    ).join("")
  }</details>
    <div class="wb-drawer"><div class="wb-path"><span></span>
      <button type="button" aria-label="${t("Close the file")}" title="${
    t("Close file (Esc)")
  }">${ICON.x}</button></div>
      <div class="wb-preview" tabindex="0" role="region"></div>
    </div></div>`);
  const drawer = browser.querySelector<HTMLElement>(".wb-drawer")!, close = drawer.querySelector("button")!;
  const preview = drawer.querySelector<HTMLElement>(".wb-preview")!;
  const rows = [...browser.querySelectorAll<HTMLButtonElement>(".row")];
  function open(index: number, focus: boolean) {
    const name = entries[index].name;
    drawer.hidden = false;
    drawer.querySelector("span")!.textContent = name;
    preview.setAttribute("aria-label", name);
    html(preview, fileHTML(name, files.get(name)!, new Set()));
    interactiveCSV(preview);
    preview.scrollTo(0, 0);
    rows.forEach((button, i) => button.setAttribute("aria-pressed", String(i === index)));
    if (focus) close.focus();
  }
  rows.forEach((button, i) => button.onclick = () => open(i, true));
  close.onclick = () => {
    drawer.hidden = true;
    const current = rows.find((button) => button.getAttribute("aria-pressed") === "true")!;
    current.setAttribute("aria-pressed", "false");
    if (current.offsetHeight) current.focus();
    else browser.querySelector("summary")!.focus();
  };
  browser.onkeydown = (event) => {
    if (event.key === "Escape" && !event.defaultPrevented && !drawer.hidden) {
      event.preventDefault();
      close.click();
    }
  };
  open(0, false);
  root.replaceChildren(browser);
}

export const workbench: Specimen[] = [
  {
    id: "csv",
    get title() {
      return tr("CSV table", "Таблица CSV", "CSV 表格");
    },
    keywords: "workbench observations csv filter sort column resize",
    render: (root) => renderCSV(root, readings()),
  },
  {
    id: "diff",
    get title() {
      return tr("Code changes", "Изменения кода", "代码变更");
    },
    keywords: "workbench code diff changes unified split side by side",
    render: (root) => renderDiff(root, [revision]),
  },
  {
    id: "carousel",
    get title() {
      return tr("Image carousel", "Галерея изображений", "图片轮播");
    },
    keywords: "workbench image carousel preview artifacts chart svg",
    render: carousel,
  },
  {
    id: "files",
    get title() {
      return tr("Files and preview", "Файлы и просмотр", "文件与预览");
    },
    keywords: "workbench file tree preview drawer folder",
    render: tree,
  },
];
