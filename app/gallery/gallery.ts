import { ICON } from "../src/icons.ts";
import { lang } from "../src/i18n.ts";
import { $, el, html } from "../src/page.ts";
import { shore } from "../src/shore.ts";
import { conversation } from "./conversation.ts";
import { walkthrough } from "./keyboard.ts";
import { lab } from "./lab/lab.ts";
import { layers } from "./layers.ts";
import { resilience } from "./resilience.ts";
import { decisions, surfaces } from "./specimens.ts";
import { studio } from "./studio.ts";
import { typography } from "./typography.ts";
import { inspector } from "./vrt/inspector.ts";
import { workbench } from "./workbench.ts";
import { type Specimen, tr } from "./shared.ts";

const sections: [string, string, Specimen[]][] = [
  [
    "surfaces",
    tr("Surfaces & type", "Поверхности и шрифты", "表面与排版"),
    surfaces,
  ],
  ["conversation", tr("Conversation", "Диалог", "对话"), conversation],
  ["workbench", tr("Workbench", "Рабочая область", "工作台"), workbench],
  [
    "decisions",
    tr("Decisions & helpers", "Решения и помощники", "决策与助手"),
    decisions,
  ],
  [
    "studio",
    tr("Studio & setup", "Студия и настройка", "工作室与设置"),
    studio,
  ],
  ["typography", tr("Text stress", "Длинный текст", "文本压力测试"), typography],
  ["resilience", tr("Recovery & mobile", "Ошибки и телефоны", "恢复与移动端"), resilience],
  ["layers", tr("Layers & focus", "Слои и фокус", "图层与焦点"), [...layers, walkthrough]],
];
const params = new URLSearchParams(location.search);
const sky = document.querySelector("canvas")!;
const observer = new ResizeObserver(() => shore(sky, document.documentElement.dataset.bg === "dark"));
observer.observe(sky);

function appearance(light: boolean) {
  document.documentElement.dataset.bg = light ? "light" : "dark";
  shore(sky, !light);
}

const isolateLabel = tr("Isolate", "Отдельно", "单独查看");
const restoreLabel = tr("Show together", "Показать вместе", "一起查看");
const allLabel = tr("All states", "Все состояния", "全部状态");
const emptyLabel = tr("No matching states", "Совпадений нет", "没有匹配的状态");

// A real browsing context lets responsive rules and viewport units use the simulated width.
function stage() {
  document.body.className = "stage";
  const main = document.createElement("main");
  document.body.append(main);
  const cleanup: (() => void)[] = [];
  function render(filter: URLSearchParams) {
    const key = filter.get("state"), section = filter.get("section");
    const query = filter.get("q")?.trim().toLocaleLowerCase() ?? "";
    cleanup.splice(0).forEach((stop) => stop());
    main.replaceChildren();
    globalThis.scrollTo(0, 0);
    if (filter.get("tab") === "vrt") return inspector(main);
    if (filter.get("tab") === "lab") {
      cleanup.push(lab(main));
      return;
    }
    for (const [i, [id, title, specimens]] of sections.entries()) {
      if (section && section !== id) continue;
      const matches = specimens.filter((item) =>
        key ? key === item.id : [title, id, item.title, item.id, item.keywords].join(" ")
          .toLocaleLowerCase().includes(query)
      );
      if (!matches.length) continue;
      const group = el(
        `<section data-section="${id}" aria-labelledby="heading-${id}">
        <h1 id="heading-${id}">${title}<small>${String(i + 1).padStart(2, "0")} / ${
          String(sections.length).padStart(2, "0")
        }</small></h1>
        <div class="specimens" ${id === "workbench" ? 'id="face-file"' : ""}></div></section>`,
      );
      main.append(group);
      for (const item of matches) {
        const label = (key ? restoreLabel : isolateLabel) + " · " + item.title;
        const article = el(
          `<article data-state-id="${item.id}" class="specimen${item.wide || key ? " span" : ""}">
          <header><h2>${item.title}</h2>
          <button class="isolate" type="button" title="${label}" aria-label="${label}">${
            key ? ICON.narrow : ICON.wide
          }</button></header>
          <div class="specimen-body"></div></article>`,
        );
        group.lastElementChild!.append(article);
        article.querySelector("button")!.onclick = () => {
          const selected = key ? "" : item.id;
          if (parent === window) {
            if (selected) filter.set("state", selected);
            else filter.delete("state");
            render(filter);
          } else {parent.dispatchEvent(
              new CustomEvent("isolate", { detail: selected }),
            );}
          main.querySelector<HTMLButtonElement>(
            `[data-state-id="${item.id}"] .isolate`,
          )?.focus();
        };
        const stop = item.render(
          article.querySelector<HTMLElement>(".specimen-body")!,
        );
        if (stop) cleanup.push(stop);
      }
    }
    if (!main.childElementCount) {
      main.append(el(`<p role="status" class="empty">${emptyLabel}</p>`));
    }
  }
  addEventListener(
    "filter",
    (event) => render(new URLSearchParams((event as CustomEvent).detail)),
  );
  addEventListener(
    "appearance",
    (event) => appearance((event as CustomEvent).detail),
  );
  render(params);
}

const widths = [
  ["", tr("Full Bleed", "Во всю ширину", "全宽")],
  ["1440", tr("Desktop", "Монитор", "桌面")],
  ["1280", tr("Laptop", "Ноутбук", "笔记本")],
  ["834", tr("Tablet", "Планшет", "平板")],
  ["390", tr("Phone", "Телефон", "手机")],
  ["320", tr("Small phone", "Малый экран", "小屏手机")],
];

function shell() {
  document.body.className = "shell";
  const inspect = tr("Inspect Glass Tokens", "Свойства стекла", "检查玻璃样式");
  const gallery = tr("Shore Gallery", "Галерея Shore", "Shore 组件库");
  const search = tr("Search states", "Поиск состояний", "搜索状态");
  const navy = tr("Navy (Default)", "Ночной (по умолчанию)", "海军蓝（默认）");
  const daylight = tr("Daylight", "Дневной", "日间");
  const header = el(`<header class="controls">
    <div class="tools">
      <strong><span class="mark">${ICON.mark}</span>${gallery}</strong>
      <div class="gallery-tabs" role="tablist" aria-label="${tr("View", "Вид", "视图")}">
        <button data-tab="gallery">${tr("States", "Состояния", "状态")}</button>
        <button data-tab="vrt">${tr("VRT Inspector", "Снимки VRT", "VRT 检查器")}</button>
        <button data-tab="lab">${tr("Token Lab", "Стили", "令牌实验室")}</button>
      </div>
      <label class="search">${ICON.search}<input type="search" id="search" placeholder="${search}" aria-label="${search}" autocomplete="off"></label>
      <label class="field">${ICON.host}<select id="viewport" aria-label="${tr("Viewport", "Размер экрана", "视口")}">
        ${
    widths.map(([w, name]) => `<option value="${w}">${name}${w && " " + w + "px"}</option>`).join("")
  }</select></label>
      <label class="field">${ICON.globe}<select id="language" aria-label="${tr("Language", "Язык", "语言")}">
        <option value="en">English</option><option value="ru">Русский</option><option value="zh">中文</option></select></label>
      <label class="field">${ICON.spark}<select id="theme" aria-label="${tr("Theme", "Тема", "主题")}">
        <option value="navy">${navy}</option><option value="daylight">${daylight}</option></select></label>
      <button id="inspect" aria-haspopup="dialog" aria-label="${inspect}" title="${inspect}">${ICON.sliders}<span>${
    tr("Tokens", "Стили", "样式")
  }</span></button>
    </div>
    <nav aria-label="${gallery}">${
    [["", allLabel], ...sections].map(([id, label]) => `<button data-filter="${id}">${label}</button>`).join("")
  }</nav>
  </header>`);
  const panel = el(`<dialog id="tokens" aria-labelledby="token-title">
    <header><h2 id="token-title">${inspect}</h2><button aria-label="${
    tr("Close", "Закрыть", "关闭")
  }">${ICON.x}</button></header><dl></dl></dialog>`) as HTMLDialogElement;
  const frame = document.createElement("iframe");
  frame.title = gallery;
  const stage = el('<div id="gallery-panel" role="tabpanel" class="stage-wrap"></div>');
  stage.append(frame);
  document.body.append(header, stage, panel);
  const searchInput = $<HTMLInputElement>("search");
  const language = $<HTMLSelectElement>("language"),
    theme = $<HTMLSelectElement>("theme"),
    width = $<HTMLSelectElement>("viewport");
  const narrow = matchMedia("(max-width:640px)");
  const fitLabels = () => {
    searchInput.placeholder = narrow.matches ? tr("Search", "Поиск", "搜索") : search;
    theme.options[0].text = narrow.matches ? tr("Navy", "Ночной", "海军蓝") : navy;
    for (const [i, [w, name]] of widths.entries()) {
      width.options[i].text = w
        ? (narrow.matches ? w + "px" : name + " " + w + "px")
        : narrow.matches
        ? tr("Full Bleed", "По окну", "全宽")
        : name;
    }
  };
  fitLabels();
  narrow.addEventListener("change", fitLabels);
  const buttons = header.querySelectorAll<HTMLButtonElement>("[data-filter]");
  const tabs = [...header.querySelectorAll<HTMLButtonElement>("[data-tab]")];
  const set = (name: string, value: string) => {
    if (value) params.set(name, value);
    else params.delete(name);
    history.replaceState(null, "", location.pathname + "?" + params);
  };
  const filter = () => {
    const tab = tabs.find((btn) => btn.dataset.tab === params.get("tab")) ?? tabs[0];
    for (const btn of tabs) {
      btn.setAttribute("aria-selected", String(btn === tab));
      btn.tabIndex = btn === tab ? 0 : -1;
    }
    stage.setAttribute("aria-labelledby", tab.id);
    frame.title = gallery + " · " + tab.textContent;
    header.classList.toggle("view-tool", tab !== tabs[0]);
    for (const btn of buttons) {
      btn.setAttribute(
        "aria-pressed",
        String(btn.dataset.filter === (params.get("section") ?? "")),
      );
    }
    frame.contentWindow?.dispatchEvent(
      new CustomEvent("filter", { detail: params.toString() }),
    );
  };
  const resize = () => {
    frame.style.width = width.value ? width.value + "px" : "100%";
    stage.classList.toggle("sized", Boolean(width.value));
  };
  searchInput.value = params.get("q") ?? "";
  language.value = lang;
  theme.value = params.get("theme") === "daylight" ? "daylight" : "navy";
  width.value = widths.find(([w]) => w === params.get("width"))?.[0] ?? "";
  tabs.forEach((tab, i) => {
    tab.id = "tab-" + tab.dataset.tab;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", stage.id);
    tab.onclick = () => {
      if (tab.getAttribute("aria-selected") === "true") return;
      set("tab", tab.dataset.tab === "gallery" ? "" : tab.dataset.tab!);
      filter();
    };
    tab.onkeydown = (event) => {
      const index = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (index === undefined) return;
      event.preventDefault();
      const next = tabs[(index + tabs.length) % tabs.length];
      next.focus();
      next.click();
    };
  });
  resize();
  filter();
  frame.src = "/stage?" + params;
  // During initial navigation the user can already change the toolbar.
  frame.onload = () => {
    if (frame.contentWindow?.location.search.slice(1) !== params.toString()) {
      filter();
      frame.contentWindow?.dispatchEvent(
        new CustomEvent("appearance", { detail: theme.value === "daylight" }),
      );
    }
  };
  searchInput.oninput = () => {
    set("state", "");
    set("q", searchInput.value);
    filter();
  };
  buttons.forEach((button) => {
    button.onclick = () => {
      set("state", "");
      set("section", button.dataset.filter!);
      filter();
    };
  });
  addEventListener("isolate", (event) => {
    set("state", (event as CustomEvent).detail);
    filter();
  });
  theme.onchange = () => {
    const light = theme.value === "daylight";
    set("theme", theme.value);
    appearance(light);
    frame.contentWindow?.dispatchEvent(
      new CustomEvent("appearance", { detail: light }),
    );
  };
  width.onchange = () => {
    set("width", width.value);
    resize();
  };
  language.onchange = () => {
    params.set("lang", language.value);
    location.search = params.toString();
  };
  $("inspect").onclick = () => {
    const style = getComputedStyle(document.documentElement);
    const tokens = [
      "glass",
      "glass-card",
      "glass-sheet",
      "menu",
      "ring",
      "glass-hi",
      "blur",
      "lift",
      "t1",
      "t2",
      "acc",
      "ok",
      "warn",
      "danger",
    ];
    html(
      panel.querySelector("dl")!,
      tokens.map((key) => {
        const v = style.getPropertyValue("--" + key);
        return `<dt>--${key}</dt><dd>${
          CSS.supports("color", v) ? `<i style="background:var(--${key})"></i>` : ""
        }${v}</dd>`;
      }).join(""),
    );
    panel.showModal();
  };
  panel.querySelector("button")!.onclick = () => panel.close();
}

appearance(params.get("theme") === "daylight");
if (location.pathname === "/stage") stage();
else shell();
