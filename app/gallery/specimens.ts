import { askCard } from "../src/asks.ts";
import { card } from "../src/chat.ts";
import { t } from "../src/i18n.ts";
import { ICON } from "../src/icons.ts";
import type { CardState } from "../src/model.ts";
import { el, html, S } from "../src/page.ts";
import { shore } from "../src/shore.ts";
import { teamRows } from "../src/studio_team.ts";
import { esc } from "../src/text.ts";
import { type Specimen, tr } from "./shared.ts";

function sample(root: HTMLElement, dark: boolean) {
  const node = el(`<div class="sample ${dark ? "dark" : "light"}">
    <canvas aria-hidden="true"></canvas>
    <div class="sample-sheet">
      <div class="sample-title"><span class="mark">${ICON.mark}</span>Cora</div>
      <p>${tr("The tide is turning.", "Прилив сменяется отливом.", "潮水正在转向。")}</p>
      <small>${tr("High tide at 6:42 PM", "Прилив в 18:42", "18:42 达到高潮")}</small>
      <svg aria-hidden="true" viewBox="0 0 220 50">
        <path d="M2 42H218M2 25H218M2 8H218" opacity=".25" stroke-dasharray="2 4"/>
        <path d="M2 35Q27 11 54 30T110 26T157 8T218 39" stroke-width="2"/>
        <circle cx="157" cy="8" r="4" fill="currentColor"/>
      </svg>
    </div></div>`);
  root.append(node);
  const canvas = node.querySelector("canvas")!;
  const resize = new ResizeObserver(() => shore(canvas, dark));
  resize.observe(canvas);
  return () => resize.disconnect();
}

const statuses = [
  ["ok", tr("Completed", "Готово", "已完成")],
  ["warn", tr("Pending", "Ожидает", "待处理")],
  ["danger", tr("Failed", "Ошибка", "失败")],
  ["lend", tr("Delegated", "Передано", "已委派")],
];

export const surfaces: Specimen[] = [
  {
    id: "deep-navy",
    title: tr("Deep Navy", "Ночной", "深海军蓝"),
    keywords: "navy dark glass backdrop blur card",
    render: (root) => sample(root, true),
  },
  {
    id: "daylight",
    title: tr("Daylight", "Дневной", "日间"),
    keywords: "daylight light glass backdrop blur card",
    render: (root) => sample(root, false),
  },
  {
    id: "type",
    title: tr("Typography", "Типографика", "字体"),
    keywords: "display heading body caption monospace scale",
    render(root) {
      html(
        root,
        `<div class="type-scale"><span>${tr("Along the coast", "У побережья", "沿着海岸")}</span>
      <span>${tr("Field notes", "Полевые заметки", "现场笔记")}</span>
      <span>${
          tr(
            "A clear evening on the water.",
            "Ясный вечер у воды.",
            "水边的晴朗傍晚。",
          )
        }</span>
      <code>37°48′ N &nbsp; 122°24′ W</code></div>`,
      );
    },
  },
  {
    id: "status",
    title: tr("Status & focus", "Статусы и фокус", "状态与焦点"),
    keywords: "semantic pills focus rings controls popover elevated",
    render(root) {
      const states = statuses.map(([color, label]) => `<span style="--ink:var(--${color})">${label}</span>`).join("");
      html(
        root,
        `<div class="status-list">${states}</div>
        <div class="focus-row">
          <button class="cbtn solid" popovertarget="layer-demo">${
          tr("Open popover", "Открыть меню", "打开浮层")
        }</button>
          <div popover id="layer-demo"><b>${tr("Elevated glass", "Стекло поверх фона", "悬浮玻璃")}</b>
            <p>--menu · --blur · --lift</p>
            <button class="cbtn" popovertarget="layer-demo">${t("Close")}</button>
          </div>
          <span>${tr("Focus ring", "Рамка фокуса", "焦点环")}</span>
        </div>`,
      );
    },
  },
];

const approved: CardState = {
  kind: "approved",
  by: S.me,
  until: Date.now() + 60000,
};
const declined: CardState = { kind: "refused", by: S.me };
function decision(root: HTMLElement, state: CardState) {
  let ticked = false;
  const request = {
    hash: "preview",
    seq: 1,
    at: Date.now(),
    by: { kind: "agent" as const, name: "lead" },
    command: "wc -l tides.csv",
    cwd: "~/Harbor",
    timeout: 60,
  };
  function show(current: CardState) {
    html(
      root,
      card(request, current, {
        now: Date.now(),
        confirmed: 1,
        live: true,
        ticked,
      }),
    );
    if (current.kind !== "ask") {
      const reset = el(
        `<button class="cbtn replay">${t("Start over")}</button>`,
      );
      root.append(reset);
      reset.onclick = () => {
        ticked = false;
        show({ kind: "ask" });
        root.querySelector("button")?.focus();
      };
    }
    for (
      const btn of root.querySelectorAll<HTMLButtonElement>("[data-press]")
    ) {
      btn.onclick = () => {
        if (btn.dataset.press === "tick") {
          ticked = !ticked;
          show(current);
        } else show(btn.dataset.press === "run" ? approved : declined);
        root.querySelector("button")?.focus();
      };
    }
  }
  show(state);
}

function question(root: HTMLElement) {
  const ask: Parameters<typeof askCard>[0] = {
    seq: 9,
    at: Date.now(),
    hash: "format",
    by: "lead",
    questions: [{
      text: tr(
        "Which format should I export?",
        "В каком формате сохранить?",
        "要导出哪种格式？",
      ),
      options: [{ label: "CSV" }, { label: "PDF" }],
    }],
  };
  function show(reply = "") {
    html(root, askCard(ask, { live: true }));
    if (ask.end) {
      if (reply) root.append(el(`<p class="b me">${esc(reply)}</p>`));
      const reset = el(
        `<button class="cbtn replay">${t("Start over")}</button>`,
      );
      root.append(reset);
      reset.onclick = () => {
        delete ask.end;
        show();
        root.querySelector("button")?.focus();
      };
      reset.focus();
      return;
    }
    const choices = root.querySelectorAll<HTMLButtonElement>(".q-o");
    choices.forEach((button, index) => {
      button.onclick = () => {
        ask.end = { how: "answered", seq: 10, device: S.me, picked: [[index]] };
        show();
      };
      button.onkeydown = (e) => {
        if (
          ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)
        ) {
          e.preventDefault();
          choices[1 - index].focus();
        }
      };
    });
    root.querySelector<HTMLButtonElement>('[data-press="close"]')!.onclick = () => {
      ask.end = { how: "stopped", seq: 10 };
      show();
    };
    const custom = tr("Custom answer", "Свой ответ", "自定义回答");
    const form = el(
      `<form class="custom-answer"><input required class="s-in" maxlength="160" placeholder="${custom}"
      aria-label="${custom}"><button class="cbtn solid">${t("Send")}</button></form>`,
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      const input = form.querySelector("input")!;
      if (!input.value.trim()) return input.focus();
      ask.end = { how: "said", seq: 10 };
      show(input.value.trim());
    };
    root.append(form);
  }
  show();
}

function helpers(root: HTMLElement) {
  const rows = teamRows([
    {
      agent: "scout",
      task: tr("Collecting station reports", "Сбор отчётов", "收集站点报告"),
      state: 1,
    },
    {
      agent: "scout/north",
      task: tr("North Pier", "Северный пирс", "北码头"),
      state: 0,
    },
    {
      agent: "scout/south",
      task: tr("South Jetty", "Южная пристань", "南堤"),
      state: 2,
    },
    {
      agent: "atlas",
      task: tr("Plotting tides", "График приливов", "绘制潮汐图"),
      state: 1,
    },
    {
      agent: "review",
      task: tr("Checked units", "Проверка единиц измерения", "已核对单位"),
      state: 0,
    },
  ], [
    { name: "scout", tier: 1, state: "working" },
    { name: "scout/north", tier: 2, parent: "scout", state: "working" },
    { name: "scout/south", tier: 2, parent: "scout", state: "working" },
  ]);
  const running = tr("Running", "В работе", "运行中");
  html(
    root,
    `<strong>Cora</strong><div class="atwork">${
      rows.map((r) =>
        `<div class="wk${r.child ? " nested" : ""}"><span class="wk-t"><b>${r.agent}</b><span>${r.task}</span></span>
    <small style="color:var(--${statuses[r.state][0]})">${r.state === 1 ? running : statuses[r.state][1]}</small></div>`
      ).join("")
    }</div>`,
  );
}

function island(root: HTMLElement) {
  const labels = [
    tr("Ready", "Готово", "就绪"),
    t("Working"),
    tr("Review", "Проверить", "审核"),
  ];
  const details = [
    tr("All caught up", "Всё готово", "全部完成"),
    tr("3 active helpers", "3 активных помощника", "3 个活跃助手"),
    tr("1 pending decision", "1 запрос на подтверждение", "1 项待决策"),
  ];
  labels.forEach((label, i) => {
    const pill = el(`<div class="island" data-state="rest">
      <button class="irow" aria-expanded="false" aria-controls="detail-${i}">
        <span class="mark">${ICON.mark}</span><strong>Cora</strong>
        <span class="istatus">${label}</span><span class="dot on"></span>${ICON.next}
      </button>
      <small id="detail-${i}" hidden>${details[i]}</small></div>`);
    const button = pill.querySelector("button")!,
      detail = pill.querySelector("small")!;
    button.onclick = () => {
      detail.hidden = !detail.hidden;
      pill.dataset.state = detail.hidden ? "rest" : "open";
      button.setAttribute("aria-expanded", String(!detail.hidden));
    };
    button.onkeydown = (e) => {
      if (e.key === "Escape" && !detail.hidden) button.click();
    };
    root.append(pill);
  });
}

export const decisions: Specimen[] = [
  {
    id: "pending",
    title: tr("Pending approval", "Ожидает решения", "待批准"),
    keywords: "approval request run command",
    render: (root) => decision(root, { kind: "ask" }),
  },
  {
    id: "question",
    title: tr("Custom answer", "Свой ответ", "自定义回答"),
    keywords: "ask choice custom input",
    render: question,
  },
  {
    id: "approved",
    title: tr("Approved", "Одобрено", "已批准"),
    keywords: "approval approved",
    render: (root) => decision(root, approved),
  },
  {
    id: "declined",
    title: tr("Declined", "Отклонено", "已拒绝"),
    keywords: "refused denied",
    render: (root) => decision(root, declined),
  },
  {
    id: "helpers",
    title: tr("Parallel helpers", "Параллельная работа", "并行助手"),
    keywords: "delegation tree running completed partial failure",
    render: helpers,
  },
  {
    id: "island",
    title: tr("Island", "Остров", "悬浮岛"),
    keywords: "floating pill overlay",
    render: island,
  },
];
