import { formatSize } from "../src/files.ts";
import { t } from "../src/i18n.ts";
import { colorsOf, fileIcon, folderIcon, ICON } from "../src/icons.ts";
import { el, html } from "../src/page.ts";
import { esc } from "../src/text.ts";
import { type Specimen, tr } from "./shared.ts";

// Advance the local simulation on demand. A slow review or a screenshot never
// skips a transient state, and the original button retains keyboard focus.
function recovery(
  root: HTMLElement,
  before: string,
  action: string,
  after: string,
) {
  const panel = el(`<div class="recovery-panel">
    <div role="status">${before}</div><button class="cbtn solid">${action}</button>
  </div>`);
  root.append(panel);
  const button = panel.querySelector("button")!;
  button.onclick = () => {
    const done = panel.classList.toggle("recovered");
    html(panel.querySelector('[role="status"]')!, done ? after : before);
    button.textContent = done ? t("Start over") : action;
    button.classList.toggle("solid", !done);
  };
}

function reconnecting(root: HTMLElement) {
  const queued = tr(
    "2 messages waiting on this device",
    "2 сообщения ждут отправки",
    "本设备有 2 条待发消息",
  );
  const sent = tr(
    "Both messages delivered",
    "Оба сообщения доставлены",
    "两条消息均已送达",
  );
  recovery(
    root,
    `<div class="bar-l down">${ICON.watch}<span class="bar-t"><b>${t("Reconnecting…")}</b>${queued}</span></div>`,
    t("Try now"),
    `<div class="bar-l down">${ICON.check}<span class="bar-t"><b>${t("Connected.")}</b>${sent}</span></div>`,
  );
}

function rateLimit(root: HTMLElement) {
  const wait = tr(
    "Retry in 30 seconds",
    "Повтор через 30 секунд",
    "30 秒后重试",
  );
  recovery(
    root,
    `<div class="recovery-line"><code>HTTP 429</code><b>${wait}</b></div>
    <progress max="60" value="30" aria-label="${wait}"></progress>`,
    tr("Skip ahead 30 s", "Пропустить 30 с", "快进 30 秒"),
    `<div class="recovery-line"><code>HTTP 200</code><b>${tr("Report ready", "Отчёт готов", "报告已生成")}</b></div>`,
  );
}

function workspace(root: HTMLElement) {
  recovery(
    root,
    `<div class="no-projects">${ICON.project}<h3>${
      tr("Welcome to Io", "Добро пожаловать в Io", "欢迎使用 Io")
    }</h3><p class="quiet">${
      t("A project is a folder of files you and {name} can work on.", {
        name: "Cora",
      })
    }</p></div>`,
    tr("Create Harbor project", "Создать проект Harbor", "创建 Harbor 项目"),
    `<div class="recovery-line">${folderIcon(colorsOf("Harbor"))}<b>Harbor</b><span>${
      tr("No files yet", "Пока нет файлов", "暂无文件")
    }</span></div>`,
  );
}

function helper(root: HTMLElement) {
  const collected = tr("31 readings collected", "Получено 31 измерение", "已收集 31 条数据");
  const row = (message: string, status: string) =>
    `<div class="recovery-line">${ICON.team}<b>${
      tr("Station reports for May", "Отчёты станций за май", "五月站点报告")
    }</b></div>
    <div class="atwork"><div class="wk">
      <span class="wk-t"><b>scout/south</b><span>${collected}</span></span>
      <strong>${t("Done")}</strong></div>
    <div class="wk">
      <span class="wk-t"><b>scout/north</b><span>${message}</span></span>
      <strong>${status}</strong></div></div>`;
  recovery(
    root,
    row(
      tr(
        "North Pier station timed out",
        "Северный пирс не ответил вовремя",
        "北码头站点响应超时",
      ),
      tr("Failed", "Ошибка", "失败"),
    ),
    t("Try again"),
    row(collected, t("Done")),
  );
}

const attachments = [
  "north-pier.csv",
  "东湾.csv",
  "Маяк.json",
  "tide-calibration-northwest-archive.csv",
  "buoys.geojson",
  "sunrise.jpg",
  "stations.md",
  "forecast.xlsx",
  "beacon.ts",
  "harbor-map.png",
  "high-water.pdf",
  "notes.txt",
  "chart.svg",
  "wind.csv",
  "pier.jpg",
  "stations (2).md",
].map((name, i) => ({ name, size: 719 * (i + 1) ** 3 }));

function tray(root: HTMLElement) {
  html(
    root,
    `<div class="composer"><div class="chips"></div>
    <div class="recovery-line"><span role="status"></span><button class="cbtn"></button></div></div>`,
  );
  const chips = root.querySelector<HTMLElement>(".chips")!;
  const action = root.querySelector("button")!;
  let files = [...attachments];
  function draw() {
    html(
      chips,
      files.map(({ name, size }) =>
        `<span class="chip" title="${esc(name)}">${ICON.clip}
        <span class="chip-n">${esc(name)}</span><span class="chip-sz">${formatSize(size)}</span>
        <button class="chip-x" aria-label="${esc(t("Remove {file}", { file: name }))}">${ICON.x}</button></span>`
      ).join(""),
    );
    const total = formatSize(files.reduce((sum, file) => sum + file.size, 0));
    root.querySelector('[role="status"]')!.textContent = `${files.length} / ${attachments.length} · ${total}`;
    action.textContent = files.length === attachments.length
      ? tr("Remove all", "Убрать все", "全部移除")
      : tr("Restore all", "Вернуть все", "全部恢复");
    chips.querySelectorAll("button").forEach((button, i) => {
      button.onclick = () => {
        files.splice(i, 1);
        draw();
        (chips.querySelectorAll("button")[Math.min(i, files.length - 1)] ??
          action).focus();
      };
    });
  }
  action.onclick = () => {
    files = files.length === attachments.length ? [] : [...attachments];
    draw();
    chips.scrollTop = 0;
  };
  draw();
}

function search(root: HTMLElement) {
  const example = "telescope";
  html(
    root,
    `<div class="recovery-line">
    <input type="search" class="s-in" value="${example}" aria-label="${t("Filter files")}">
    <button class="cbtn"></button></div><div role="status"></div>`,
  );
  const input = root.querySelector("input")!,
    button = root.querySelector("button")!;
  const results = root.querySelector('[role="status"]')!;
  function filter() {
    const query = input.value.toLowerCase().trim();
    const files = attachments.filter(({ name }) => name.toLowerCase().includes(query));
    button.textContent = input.value ? tr("Clear", "Очистить", "清空") : t("Start over");
    html(
      results,
      files.length
        ? files.map(({ name, size }) =>
          `<div class="row">${fileIcon(name)}<span class="rn">${esc(name)}</span>
          <span class="meta">${formatSize(size)}</span></div>`
        ).join("")
        : `<div class="recovery-missing">${ICON.search}${t("No results")}</div>`,
    );
  }
  input.oninput = filter;
  button.onclick = () => {
    input.value = input.value ? "" : example;
    filter();
    input.focus();
  };
  filter();
}

function interrupted(root: HTMLElement) {
  const name = "northwest-observation-station-033.jpg";
  const file = `<div class="recovery-line">${fileIcon(name)}<b>${name}</b></div>`;
  recovery(
    root,
    `${file}<p>${t("The file changed during download. Try again.")}</p>`,
    t("Try again"),
    `${file}<p>${t("Ready to download")} · ${formatSize(3375265)}</p>`,
  );
}

function draft(root: HTMLElement) {
  const note = tr(
    "Compare both stations.\nInclude wind speed and high tide.",
    "Сравни обе станции.\nУкажи скорость ветра и время прилива.",
    "比较两个站点。\n请注明风速和涨潮时间。",
  );
  html(
    root,
    `<div class="composer">
    <textarea rows="3" aria-label="${esc(t("Message {name}", { name: "Cora" }))}">${esc(note)}</textarea>
    <div class="recovery-line"><span role="status"></span><button class="cbtn solid"></button></div></div>`,
  );
  const field = root.querySelector("textarea")!,
    save = root.querySelector("button")!;
  function sync() {
    save.disabled = !field.value.trim();
    save.textContent = field.readOnly ? t("Start over") : t("Save");
    root.querySelector('[role="status"]')!.textContent = field.readOnly
      ? tr("Draft saved", "Черновик сохранён", "草稿已保存")
      : tr("Offline draft", "Черновик без сети", "离线草稿");
  }
  save.onclick = () => {
    field.readOnly = !field.readOnly;
    if (!field.readOnly) {
      field.value = note;
      field.focus();
    }
    sync();
  };
  field.oninput = sync;
  sync();
}

export const resilience: Specimen[] = [
  {
    id: "reconnecting",
    title: tr("Reconnecting banner", "Восстановление связи", "重新连接横幅"),
    keywords: "network queue offline reconnect",
    render: reconnecting,
  },
  {
    id: "rate-limit",
    title: tr("Rate limit", "Лимит запросов", "请求限流"),
    keywords: "429 backoff retry delay notice",
    render: rateLimit,
  },
  {
    id: "empty-workspace",
    title: tr("Empty workspace", "Пустое рабочее пространство", "空工作区"),
    keywords: "welcome projects new workspace",
    render: workspace,
  },
  {
    id: "helper-retry",
    title: tr("Failed helper", "Ошибка помощника", "助手出错"),
    keywords: "agent retry timeout failure",
    render: helper,
  },
  {
    id: "attachment-tray",
    title: tr("Attachment tray", "Панель вложений", "附件栏"),
    keywords: "many files large multi-file chips",
    render: tray,
  },
  {
    id: "empty-search",
    title: tr("No matching files", "Файлы не найдены", "未找到匹配文件"),
    keywords: "empty filter results",
    render: search,
  },
  {
    id: "phone-320",
    title: tr(
      "320 px · Interrupted transfer",
      "320 px · Загрузка прервана",
      "320 px · 传输中断",
    ),
    keywords: "narrow phone touch revision file retry",
    render: interrupted,
  },
  {
    id: "phone-390",
    title: tr(
      "390 px · Offline draft",
      "390 px · Черновик без сети",
      "390 px · 离线草稿",
    ),
    keywords: "narrow phone multiline composer unsent save draft",
    render: draft,
  },
];
