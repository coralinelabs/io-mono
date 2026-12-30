import { t } from "../src/i18n.ts";
import { ICON } from "../src/icons.ts";
import { devicesSection } from "../src/island.ts";
import { html, S } from "../src/page.ts";
import { bindMethods, brand, focusTitle, methodTabs, workspaceLine } from "../src/setup_ui.ts";
import { shore } from "../src/shore.ts";
import { type Selection, StudioMap } from "../src/studio_map.ts";
import { esc } from "../src/text.ts";
import { initial } from "../test/studio_fixture.ts";
import { type Specimen, tr } from "./shared.ts";

// A real graph has one lead and at most eight seat/worker pairs. The stress
// case puts multiple complete maps on the same board without changing limits.
export function renderStudio(root: HTMLElement, nodeCount = 9): () => void {
  html(
    root,
    `<div class="gallery-studio">
    <div class="gs-summary">
      <span>${
      tr("Drag to pan · Select a node to inspect", "Перетащите карту или выберите узел", "拖动平移 · 选择节点查看详情")
    }</span>
      <div class="gs-actions">
        <button class="gs-btn" data-zoom="out" aria-label="${tr("Zoom out", "Уменьшить", "缩小")}">−</button>
        <button class="gs-btn" data-zoom="reset" title="${tr("Reset view", "Сбросить вид", "重置视图")}">100%</button>
        <button class="gs-btn" data-zoom="in" aria-label="${tr("Zoom in", "Увеличить", "放大")}">+</button>
      </div>
    </div>
    <div class="gallery-canvas" tabindex="0" role="region" aria-label="${
      t("Agent graph")
    }"><div class="gallery-board"></div></div>
    <output class="gs-context"></output>
  </div>`,
  );
  const frame = root.querySelector<HTMLElement>(".gallery-canvas")!;
  const board = root.querySelector<HTMLElement>(".gallery-board")!;
  const description = root.querySelector("output")!;
  const maps: StudioMap[] = [];
  const state = initial("dense");
  const sample = state.graphs[0];
  const roles = [
    tr("Research", "Поиск", "研究"),
    tr("Code", "Код", "代码"),
    tr("Review", "Рецензия", "审查"),
    tr("Data", "Данные", "数据"),
    tr("Design", "Дизайн", "设计"),
    tr("Tests", "Тесты", "测试"),
    tr("Writing", "Тексты", "写作"),
    tr("Build", "Сборка", "构建"),
  ];
  for (let remaining = nodeCount; remaining > 0; remaining -= 17) {
    const graph = structuredClone(sample);
    graph.subagents = graph.subagents.slice(0, Math.ceil((remaining - 1) / 2));
    graph.subagents.forEach((seat, i) => {
      seat.label = roles[i];
      if (seat.subsub) seat.subsub.count = 2 + i % 3;
    });
    const stage = document.createElement("div");
    stage.className = "gs-stage";
    board.append(stage);
    const map = new StudioMap(stage);
    maps.push(map);
    const select = (selection: Selection, focus: boolean) => {
      map.draw(state, graph, selection);
      const active = stage.querySelector<HTMLButtonElement>('[aria-pressed="true"]')!;
      if (focus || maps.length === 1) description.value = active.getAttribute("aria-label")!;
      if (focus) active.focus({ preventScroll: true });
    };
    select({ kind: "lead" }, false);
    stage.onclick = (event) => {
      const node = (event.target as Element).closest<HTMLButtonElement>(".gs-node");
      if (!node) return;
      const { seat, workers } = node.dataset;
      if (seat === "lead") select({ kind: "lead" }, true);
      else if (seat) select({ kind: "seat", id: seat }, true);
      else if (workers) select({ kind: "pool", id: workers }, true);
    };
  }

  const plus = root.querySelector<HTMLButtonElement>('[data-zoom="in"]')!;
  const minus = root.querySelector<HTMLButtonElement>('[data-zoom="out"]')!;
  const reset = root.querySelector<HTMLButtonElement>('[data-zoom="reset"]')!;
  let scale = 1;
  function zoom(delta: number) {
    const next = delta ? Math.min(2, Math.max(.75, scale + delta)) : 1;
    const x = frame.clientWidth / 2, y = frame.clientHeight / 2;
    const left = (frame.scrollLeft + x) * next / scale - x;
    const top = (frame.scrollTop + y) * next / scale - y;
    scale = next;
    board.style.zoom = String(scale);
    // StudioMap uses getBoundingClientRect for connector coordinates. These
    // are already in scaled pixels, so only unscale the SVG coordinate space.
    board.style.setProperty("--inverse", String(1 / scale));
    for (const map of maps) map.layout();
    frame.scrollTo(delta ? left : 0, delta ? top : 0);
    reset.textContent = `${scale * 100}%`;
    minus.disabled = scale === .75;
    plus.disabled = scale === 2;
  }
  plus.onclick = () => zoom(.25);
  minus.onclick = () => zoom(-.25);
  reset.onclick = () => zoom(0);
  frame.onwheel = (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoom(e.deltaY > 0 ? -.25 : .25);
  };
  frame.onpointerdown = (e) => {
    if (e.button !== 0 || e.pointerType === "touch" || (e.target as Element).closest("button")) return;
    const left = frame.scrollLeft + e.clientX, top = frame.scrollTop + e.clientY;
    frame.setPointerCapture(e.pointerId);
    frame.onpointermove = (move) => frame.scrollTo(left - move.clientX, top - move.clientY);
    frame.onlostpointercapture = () => frame.onpointermove = null;
  };
  const resize = new ResizeObserver(() => {
    board.style.width = `${Math.max(frame.clientWidth, maps.length > 1 ? 1600 : 0)}px`;
  });
  resize.observe(frame);
  return () => {
    resize.disconnect();
    for (const map of maps) map.destroy();
  };
}

function onboarding(root: HTMLElement) {
  root.classList.add("gallery-setup", "gate");
  let name = "marina";
  function step(at: 1 | 2 | 3, focus = true) {
    const address = workspaceLine(name + ".example");
    const hint = t("Use 3–32 letters, numbers or hyphens. Start with a letter.");
    const body = at === 1
      ? `<h1>${t("Your Io address")}</h1>
        <p>${
        tr(
          "Choose a name for this sample workspace.",
          "Выберите имя для примера рабочего пространства.",
          "为此示例工作区选择名称。",
        )
      }</p>
        <form class="g-claim">
          <label class="g-name"><span class="g-stem"><input class="s-in" aria-label="${
        t("Io address")
      }" aria-describedby="gallery-hint" required pattern="[a-z][a-z0-9\\-]{2,31}" maxlength="32" value="${
        esc(name)
      }" autocomplete="off" spellcheck="false"></span><span>.example</span></label>
          <p class="g-hint" id="gallery-hint">${hint}</p>
          <button class="cbtn solid lg" type="submit">${t("Continue")}</button>
        </form>`
      : at === 2
      ? `<h1>${t("Save your recovery key")}</h1>${address}
        <p>${t("This key restores your address. It can’t unlock your vault or restore chats or files.")}</p>
        <details class="g-keep"><summary>${
        t("View recovery key")
      }</summary><pre class="g-cmd">DEMO · SHORE · EXAMPLE</pre></details>
        <button class="cbtn solid" data-next>${t("I saved it")}</button>`
      : `<h1>${t("Install Io")}</h1>${address}
        ${
        methodTabs("install", "agent", {
          agent: `<p>${
            tr(
              "Review the installation prompt with your agent.",
              "Проверьте инструкцию по установке вместе с агентом.",
              "与智能体一起查看安装提示。",
            )
          }</p>`,
          terminal: `<p>${
            t("The computer running Io needs Linux on x86_64 or ARM64 with kernel 6.12 or newer, KVM, curl, bubblewrap, nftables and the ip command. Install any missing packages with the system package manager.")
          }</p>`,
        })
      }`;
    html(
      root,
      `<div class="g-card g-frame ${at === 1 ? "g-entry" : at === 2 ? "g-save" : "g-install"}">
      ${brand(at)}<div class="g-main">${body}</div>
      ${
        at > 1
          ? `<div class="g-routes"><button class="s-link" data-restart>${t("Choose another address")}</button></div>`
          : ""
      }
    </div>`,
    );
    if (at === 1) {
      const form = root.querySelector("form")!;
      form.onsubmit = (e) => {
        e.preventDefault();
        name = form.querySelector("input")!.value;
        step(2);
      };
    } else {
      root.querySelector<HTMLButtonElement>("[data-restart]")!.onclick = () => step(1);
      if (at === 2) root.querySelector<HTMLButtonElement>("[data-next]")!.onclick = () => step(3);
      else bindMethods(root, (method) => root.querySelector<HTMLElement>(`[data-for="${method}"]`)!.scrollTop = 0);
    }
    if (focus) focusTitle(root);
  }
  step(1, false);
}

function pairing(root: HTMLElement) {
  root.classList.add("gallery-setup", "gate");
  const show = (state: "waiting" | "approved" | "expired", focus = true) => {
    const waiting = state === "waiting";
    const body = waiting
      ? `<h1>${t("Approve this browser")}</h1>
        <p>${t("Only confirm if the browser, address and full code match.")}</p>
        <div class="g-number"><div class="g-identity">${ICON.host}<bdi>Safari</bdi>${ICON.back}${
        workspaceLine("marina.example")
      }</div>
          <strong class="g-code"><span class="sr-only">${t("Check code")} </span>7142 5038 9276</strong></div>
        <div class="g-actions">
          <button class="cbtn solid" data-approve>${tr("Simulate approval", "Показать одобрение", "模拟批准")}</button>
          <button class="s-link" data-expire>${tr("Simulate expiry", "Истечение срока", "模拟过期")}</button>
        </div>`
      : state === "approved"
      ? `<p class="g-meta">${t("Browser approved")}</p><h1>${t("Unlock your workspace")}</h1>${
        workspaceLine("marina.example")
      }`
      : `<h1>${t("Connection request expired")}</h1><p>${
        t("If you already approved this browser, check the connection. Otherwise, start over.")
      }</p>`;
    html(
      root,
      `<div class="g-card g-frame g-connect ${state === "approved" ? "g-approved" : "g-approve"}">
      ${brand(3, "connect")}<div class="g-main">${body}</div>
      ${waiting ? "" : `<button class="cbtn" data-repeat>${t("Start over")}</button>`}</div>`,
    );
    if (waiting) {
      root.querySelector<HTMLButtonElement>("[data-approve]")!.onclick = () => show("approved");
      root.querySelector<HTMLButtonElement>("[data-expire]")!.onclick = () => show("expired");
    } else root.querySelector<HTMLButtonElement>("[data-repeat]")!.onclick = () => show("waiting");
    if (focus) focusTitle(root);
  };
  show("waiting", false);
}

function preferences(root: HTMLElement) {
  html(
    root,
    `<div class="settings gallery-prefs">
      <div class="s-sheet">
        <section class="s-sec">
          <h3 class="s-h">${t("Appearance")} · ${t("Shore")}</h3>
          <canvas aria-label="${t("Shore")}" role="img"></canvas>
          <div class="modes" role="group" aria-label="${t("Color mode")}">
            <button data-mode="system">${t("System")}</button><button data-mode="light">${t("Light")}</button>
            <button data-mode="dark">${t("Dark")}</button>
          </div>
        </section>
        ${devicesSection("marina.example", S.name)}
      </div>
    </div>`,
  );
  const rows = root.querySelector("#s-device-rows")!;
  html(
    rows,
    `<div class="dev-row"><div class="dev">${ICON.host}
    <button class="dn" aria-expanded="false" aria-controls="gallery-device"><span>Safari</span><em>${
      t("This browser")
    }</em></button>
    <small class="s-d" id="gallery-device" hidden>${t("Code")} <span class="fp">7142 5038 9276</span></small>
  </div></div>`,
  );
  const detail = rows.querySelector("small")!;
  const device = rows.querySelector("button")!;
  device.onclick = () => {
    detail.hidden = !detail.hidden;
    device.setAttribute("aria-expanded", String(!detail.hidden));
  };
  // Keep the settings preview independent from the gallery toolbar and app preferences.
  const preview = root.querySelector("canvas")!;
  const system = matchMedia("(prefers-color-scheme: dark)");
  const buttons = root.querySelectorAll<HTMLButtonElement>("[data-mode]");
  let mode = document.documentElement.dataset.bg;
  const paint = () => {
    shore(preview, mode === "system" ? system.matches : mode === "dark");
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
  };
  for (const button of buttons) {
    button.onclick = () => {
      mode = button.dataset.mode;
      paint();
    };
  }
  system.addEventListener("change", paint);
  const observer = new ResizeObserver(paint);
  observer.observe(preview);
  paint();
  return () => {
    system.removeEventListener("change", paint);
    observer.disconnect();
  };
}

export const studio: Specimen[] = [
  {
    id: "studio-map",
    get title() {
      return tr("Model Studio · Team canvas", "Студия моделей · Схема команды", "模型工作室 · 团队画布");
    },
    keywords: "studio canvas nodes graph agents workers pan zoom",
    wide: true,
    render: renderStudio,
  },
  {
    id: "onboarding",
    get title() {
      return tr("Set up a workspace", "Настройка рабочего пространства", "设置工作区");
    },
    keywords: "onboarding setup recovery key install address",
    render: onboarding,
  },
  {
    id: "pairing",
    get title() {
      return tr("Device pairing", "Подключение устройства", "设备配对");
    },
    keywords: "device pairing connect browser approval expired",
    render: pairing,
  },
  {
    id: "preferences",
    get title() {
      return tr("Settings & preferences", "Настройки и предпочтения", "设置与偏好");
    },
    keywords: "settings preferences appearance theme shore color devices",
    wide: true,
    render: preferences,
  },
];
