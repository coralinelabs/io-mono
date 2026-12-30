import { lang } from "../../src/i18n.ts";
import { el } from "../../src/page.ts";
import { tr } from "../shared.ts";

interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: number;
}

interface Result {
  id: string;
  state: string;
  theme: "navy" | "daylight";
  lang: string;
  width: number;
  height: number;
  stats: {
    width: number;
    height: number;
    changed: number;
    total: number;
    percent: number;
    meanDelta: number;
    maxDelta: number;
    regions: Region[];
  };
}

const modes = [
  ["side", tr("Side by Side", "Рядом", "并排对比"), "M3 4h5v12H3zM12 4h5v12h-5z"],
  ["swipe", tr("Swipe Curtain", "Шторка", "滑动对比"), "M10 2v16M7 7l-4 3 4 3m6-6 4 3-4 3"],
  ["heatmap", tr("Diff Heatmap", "Карта отличий", "差异热图"), "M3 3h5v5H3zM12 3h5v5h-5zM3 12h5v5H3zM12 12h5v5h-5z"],
];

function icon(path: string) {
  return `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="${path}"/></svg>`;
}

const baseline = tr("Baseline", "Эталон", "基准");
const current = tr("Current", "Сейчас", "当前");
const diff = tr("Magenta marks changed pixels", "Изменённые пиксели выделены пурпурным", "洋红色表示已更改的像素");
const imageLabels = { baseline, current, diff };
const format = new Intl.NumberFormat(lang);

// Preserve the distinction between a clean comparison and a sub-0.01% change.
function decimal(value: number, digits: number) {
  return value > 0 && value < 10 ** -digits ? "<" + (10 ** -digits).toFixed(digits) : value.toFixed(digits);
}

function metrics(view: HTMLElement, stats: Result["stats"]) {
  const stat = (key: string, value: string) => view.querySelector(`[data-stat="${key}"]`)!.textContent = value;
  stat("percent", decimal(stats.percent, 2) + "%");
  stat("changed", format.format(stats.changed) + " / " + format.format(stats.total));
  stat("regions", format.format(stats.regions.length));
  stat("mean", decimal(stats.meanDelta, 5));
  stat("max", decimal(stats.maxDelta, 5));
  view.dataset.changed = String(stats.changed > 0);

  const regions = view.querySelector<HTMLDetailsElement>("#vrt-regions")!;
  regions.hidden = !stats.regions.length;
  const body = regions.querySelector("tbody")!;
  body.replaceChildren();
  for (const { x, y, width, height, pixels } of stats.regions.toSorted((a, b) => b.pixels - a.pixels).slice(0, 20)) {
    const row = body.insertRow();
    for (const text of [`${x}, ${y}`, `${width} × ${height}`, format.format(pixels)]) {
      row.insertCell().textContent = text;
    }
  }
}

export function inspector(root: HTMLElement): void {
  const refreshLabel = tr("Refresh", "Обновить", "刷新");
  const panel = el(`<section class="vrt" aria-labelledby="vrt-title">
    <h1 id="vrt-title">${tr("VRT Diff Inspector", "Сравнение снимков VRT", "VRT 差异检查器")}
      <small id="vrt-demo" hidden>${
    tr("Sample · intentional 2px shift", "Пример · сдвиг на 2 px", "示例 · 人为偏移 2 像素")
  }</small>
      <small id="vrt-total" hidden></small>
    </h1>
    <div class="vrt-sheet">
      <div class="vrt-tools">
        <div class="vrt-picker">
          <select id="vrt-state" disabled aria-label="${tr("Snapshot", "Снимок", "快照")}"></select>
          <button id="vrt-refresh" title="${refreshLabel}" aria-label="${refreshLabel}">${
    icon("M17 9a7 7 0 1 0-1 5M17 3v6h-6")
  }</button>
        </div>
        <div class="vrt-modes" role="group" aria-label="${tr("Comparison mode", "Режим сравнения", "对比模式")}">
          ${
    modes.map(([mode, label, path]) =>
      `<button data-vrt-mode="${mode}" aria-pressed="${mode === "side"}">${icon(path)}${label}</button>`
    ).join("")
  }
        </div>
      </div>
      <p id="vrt-status" role="status"></p>
      <div class="vrt-view" data-mode="side" hidden>
        <dl class="vrt-metrics" aria-live="polite">
          <div><dt>${tr("Changed", "Изменено", "变化率")}</dt><dd data-stat="percent"></dd></div>
          <div><dt>${tr("Pixels", "Пиксели", "像素")}</dt><dd data-stat="changed"></dd></div>
          <div><dt>${tr("Regions", "Области", "区域")}</dt><dd data-stat="regions"></dd></div>
          <div><dt>${tr("Mean luminance Δ", "Средняя Δ яркости", "平均亮度差")}</dt><dd data-stat="mean"></dd></div>
          <div><dt>${tr("Peak luminance Δ", "Макс. Δ яркости", "最大亮度差")}</dt><dd data-stat="max"></dd></div>
        </dl>
        <div class="vrt-gallery">
          <div class="vrt-key"><span>${baseline}</span><span>${current}</span><span>${diff}</span></div>
          <div class="vrt-images">
            <div class="vrt-before"><img data-image="baseline" alt="${baseline}" draggable="false"></div>
            <div class="vrt-after"><img data-image="current" alt="${current}" draggable="false"></div>
            <div class="vrt-diff"><img data-image="diff" alt="${diff}" draggable="false"></div>
            <div class="vrt-slider">
              <input id="vrt-curtain" type="range" min="0" max="100" value="50"
                aria-label="${tr("Baseline visible", "Доля эталона", "可见基准比例")}">
              <span aria-hidden="true">${icon("M7 7l-4 3 4 3m6-6 4 3-4 3")}</span>
            </div>
          </div>
        </div>
        <details id="vrt-regions">
          <summary>${tr("Largest regions (up to 20)", "Крупнейшие области (до 20)", "最大区域（最多 20 个）")}</summary>
          <table><thead><tr><th>x, y</th><th>${tr("Size", "Размер", "尺寸")}</th>
            <th>${tr("Changed pixels", "Изменено пикселей", "变化像素")}</th></tr></thead>
            <tbody></tbody>
          </table>
        </details>
      </div>
      <p class="vrt-hint" hidden>${
    tr("Compare your own snapshots in", "Сравните свои снимки в", "在以下路径比较自己的快照")
  }
        <code>app/gallery</code> · <code>npm run vrt:baseline</code> → <code>npm run vrt:compare</code>
      </p>
    </div>
  </section>`);
  root.append(panel);
  const picker = panel.querySelector("select")!;
  const refresh = panel.querySelector<HTMLButtonElement>("#vrt-refresh")!;
  const status = panel.querySelector<HTMLElement>("#vrt-status")!;
  const view = panel.querySelector<HTMLElement>(".vrt-view")!;
  const gallery = panel.querySelector<HTMLElement>(".vrt-gallery")!;
  const images = panel.querySelector<HTMLElement>(".vrt-images")!;
  const slider = panel.querySelector("input")!;
  const choices = panel.querySelectorAll<HTMLButtonElement>("[data-vrt-mode]");
  for (const button of choices) {
    button.onclick = () => {
      view.dataset.mode = button.dataset.vrtMode;
      for (const choice of choices) choice.setAttribute("aria-pressed", String(button === choice));
    };
  }
  // The native slider covers the entire comparison and accepts touch, mouse and keyboard.
  const move = () => {
    images.style.setProperty("--cut", slider.value + "%");
    slider.setAttribute("aria-valuetext", `${baseline} ${slider.value}% · ${current} ${100 - Number(slider.value)}%`);
  };
  slider.oninput = move;
  move();

  let results: Result[] = [];
  let revision = 0;
  function display() {
    const { id, state, stats } = results[picker.selectedIndex];
    picker.title = picker.selectedOptions[0].text;
    metrics(view, stats);
    status.textContent = "";
    // The runner pads differently sized snapshots at the right and bottom.
    // Keep the same origin and pixel scale in all three viewer modes.
    images.style.setProperty("--ratio", `${stats.width} / ${stats.height}`);
    gallery.style.setProperty("--natural", stats.width + "px");
    for (const img of images.querySelectorAll("img")) {
      img.onload = () => img.style.width = 100 * img.naturalWidth / stats.width + "%";
      img.onerror = () => {
        status.textContent = tr(
          "Missing snapshot. Run vrt:compare and refresh.",
          "Нет снимка. Выполните vrt:compare и обновите.",
          "快照缺失。请运行 vrt:compare 并刷新。",
        );
        view.hidden = true;
      };
      img.alt = imageLabels[img.dataset.image as keyof typeof imageLabels] + " · " + state;
      img.src = `/vrt/${id}/${img.dataset.image}.png?v=${revision}`;
    }
    view.hidden = false;
  }
  picker.onchange = display;

  const demo = new URLSearchParams(location.search).get("demo") === "1";
  async function load() {
    if (refresh.getAttribute("aria-disabled") === "true") return;
    refresh.setAttribute("aria-disabled", "true");
    picker.disabled = true;
    status.textContent = tr("Loading snapshots…", "Загрузка снимков…", "正在加载快照…");
    try {
      const response = await fetch(demo ? "/vrt/demo.json" : "/vrt/results.json", { cache: "no-store" });
      if (!response.ok) throw Error("Comparison unavailable");
      const data: { demo: boolean; results: Result[] } = await response.json();
      if (!data.results.length || !data.results.every((row) => typeof row.id === "string" && /^[\w-]+$/.test(row.id))) {
        throw Error("Invalid snapshot IDs");
      }
      // Put regressions first while preserving the capture order within each group.
      const changed = data.results.filter((row) => row.stats.changed);
      results = [...changed, ...data.results.filter((row) => !row.stats.changed)];
      revision++;
      const selected = picker.value;
      picker.replaceChildren(...results.map((row) => {
        const theme = row.theme === "navy" ? tr("Navy", "Ночной", "海军蓝") : tr("Daylight", "Дневной", "日间");
        const label = [row.state, theme, row.lang, `${row.width} × ${row.height}`].join(" · ");
        return new Option(label + (row.stats.changed ? " · Δ" : ""), row.id);
      }));
      picker.selectedIndex = Math.max(0, results.findIndex((row) => row.id === selected));
      picker.disabled = false;
      panel.querySelector<HTMLElement>("#vrt-demo")!.hidden = !data.demo;
      panel.querySelector<HTMLElement>(".vrt-hint")!.hidden = !data.demo;
      const total = panel.querySelector<HTMLElement>("#vrt-total")!;
      total.hidden = data.demo;
      total.textContent = [tr("Changed", "Изменено", "已变化"), changed.length + " / " + results.length].join(" · ");
      display();
    } catch {
      view.hidden = true;
      status.textContent = tr(
        "No comparison available. Run npm run vrt:compare and refresh.",
        "Нет данных. Выполните npm run vrt:compare и обновите.",
        "暂无对比数据。请运行 npm run vrt:compare 并刷新。",
      );
    } finally {
      refresh.removeAttribute("aria-disabled");
    }
  }
  refresh.onclick = load;
  void load();
}
