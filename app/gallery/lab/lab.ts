import { ICON } from "../../src/icons.ts";
import { el } from "../../src/page.ts";
import { tr } from "../shared.ts";
import { preview } from "./composite.ts";
import { patch, presets, type Settings, tokens } from "./tokens.ts";

const sliders = [
  ["luminance", tr("Canvas brightness", "Яркость фона", "画布亮度"), 25, 200, "%"],
  ["alpha", tr("Glass tint", "Тонировка стекла", "玻璃着色"), 0, 100, "%"],
  ["blur", tr("Backdrop blur", "Размытие фона", "背景模糊"), 0, 48, "px"],
  ["saturation", tr("Saturation", "Насыщенность", "饱和度"), 0, 250, "%"],
  ["hairline", tr("Rim opacity", "Яркость кромки", "高光边框不透明度"), 0, 100, "%"],
  ["hue", tr("Accent hue", "Цвет акцента", "强调色色相"), 0, 360, "°"],
] as const;

const meters = [
  ["primary", tr("Primary text", "Основной текст", "主要文字")],
  ["muted", tr("Secondary text", "Вторичный текст", "次要文字")],
  ["button", tr("Button label", "Текст кнопки", "按钮标签")],
  ["focus", tr("Focus ring", "Рамка фокуса", "焦点环")],
] as const;

export function lab(root: HTMLElement) {
  const reset = tr("Reset preset", "Сбросить настройки", "重置预设");
  const panel = el(`<section class="lab" aria-labelledby="lab-title">
    <h1 id="lab-title">${tr("Design Token & Glass Lab", "Лаборатория стилей и стекла", "设计令牌与玻璃实验室")}</h1>
    <div class="lab-grid">
      <div class="lab-controls">
        <div class="lab-picker">
          <select id="lab-preset" aria-label="${tr("Preset", "Набор параметров", "预设")}">
            ${Object.keys(presets).map((name) => `<option>${name}</option>`).join("")}
          </select>
          <button id="lab-reset" title="${reset}" aria-label="${reset}">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 9a7 7 0 1 1 1 5M3 3v6h6"/></svg>
          </button>
        </div>
        <div class="lab-sliders">
          ${
    sliders.map(([key, label, min, max]) =>
      `<div>
            <label for="lab-${key}">${label}</label><output for="lab-${key}"></output>
            <input id="lab-${key}" type="range" name="${key}" min="${min}" max="${max}">
          </div>`
    ).join("")
  }
        </div>
        <button id="lab-copy">${ICON.copy}${
    tr("Copy CSS Token Patch", "Скопировать стили CSS", "复制 CSS 令牌补丁")
  }</button>
        <p role="status" id="lab-message"></p>
        <details class="lab-css"><summary>${tr("View CSS", "Показать CSS", "查看 CSS")}</summary>
          <textarea readonly spellcheck="false" aria-label="CSS"></textarea>
        </details>
      </div>
      <div class="lab-scene">
        <canvas class="lab-art" aria-hidden="true"></canvas>
        <div class="lab-pill"><span class="mark">${ICON.mark}</span>Cora
          <span>${tr("Report ready", "Отчёт готов", "报告已就绪")}</span></div>
        <div class="lab-card">
          <canvas aria-hidden="true"></canvas>
          <div class="lab-content">
            <strong class="lab-primary">${tr("Tides at North Pier", "Приливы у пирса", "北码头潮汐")}</strong>
            <p class="lab-muted">${tr("Next high tide at 18:42", "Прилив в 18:42", "下次高潮时间为 18:42")}</p>
            <svg viewBox="0 0 260 44" aria-hidden="true">
              <path d="M0 12H260M0 30H260" stroke-dasharray="3 5" opacity=".35"/>
              <path d="M1 27 Q36 44 62 25 T127 26 T196 18 T259 21" stroke-width="2.5"/>
              <circle cx="196" cy="18" r="4" fill="currentColor"/>
            </svg>
            <button id="lab-action" aria-pressed="false"></button>
          </div>
        </div>
      </div>
      <div class="lab-meter">
        <h2>${tr("Live WCAG contrast", "Контраст по WCAG", "实时 WCAG 对比度")}</h2>
        <div class="lab-results" aria-live="polite">
          ${
    meters.map(([key, label]) =>
      `<div data-meter="${key}">
            <span>${label}</span><strong></strong><span data-rating="AA"></span><span data-rating="AAA"></span>
          </div>`
    ).join("")
  }
        </div>
        <p>${
    tr(
      "Minimum contrast on the card. Text needs 4.5:1 for AA and 7:1 for AAA. The 3px focus ring needs 3:1 for both levels. Tab to the button to see it.",
      "Минимум на карточке. Текст — 4,5:1 для AA и 7:1 для AAA. Рамка фокуса в 3 px — 3:1 для обоих уровней. Нажмите Tab, чтобы перейти к кнопке.",
      "卡片上的最低对比度。文字 AA 为 4.5:1，AAA 为 7:1。3 像素焦点环的两级标准均为 3:1。按 Tab 移至按钮查看。",
    )
  }</p>
      </div>
    </div>
  </section>`);
  root.append(panel);
  const scene = panel.querySelector<HTMLElement>(".lab-scene")!;
  const measure = preview(scene);
  const preset = panel.querySelector("select")!;
  const css = panel.querySelector("textarea")!;
  const message = panel.querySelector<HTMLElement>("#lab-message")!;
  const action = panel.querySelector<HTMLButtonElement>("#lab-action")!;
  const input = (name: string) => panel.querySelector<HTMLInputElement>("#lab-" + name)!;
  let values: Settings;
  function update() {
    if (!scene.isConnected || !scene.clientWidth) return;
    const contrasts = measure(values);
    for (const [key] of meters) {
      const row = panel.querySelector<HTMLElement>(`[data-meter=${key}]`)!;
      const ratio = contrasts[key];
      row.dataset.ratio = String(ratio);
      // A value just under a pass threshold must never round up to a pass.
      row.querySelector("strong")!.textContent = (Math.floor(ratio * 100) / 100).toFixed(2) + ":1";
      for (const badge of row.querySelectorAll<HTMLElement>("[data-rating]")) {
        const grade = badge.dataset.rating;
        const pass = ratio >= (key === "focus" ? 3 : grade === "AA" ? 4.5 : 7);
        badge.dataset.pass = String(pass);
        badge.textContent = grade + " " + (pass ? tr("Pass", "Да", "通过") : tr("Fail", "Нет", "未通过"));
      }
    }
  }
  function apply() {
    for (const [key, value] of Object.entries(tokens(values))) scene.style.setProperty(key, value);
    for (const [key, , min, max, unit] of sliders) {
      const field = input(key);
      field.value = String(values[key]);
      field.style.setProperty("--progress", (values[key] - min) / (max - min) * 100 + "%");
      const text = values[key] + unit;
      field.setAttribute("aria-valuetext", text);
      field.parentElement!.querySelector("output")!.value = text;
    }
    message.textContent = "";
    css.value = patch(values);
    update();
  }
  function restore() {
    values = { ...presets[preset.value] };
    apply();
  }
  const followTheme = () => {
    preset.value = document.documentElement.dataset.bg === "light" ? "Daylight Crisp" : "Deep Navy Flagship";
    restore();
  };
  for (const [key] of sliders) {
    input(key).oninput = () => {
      values[key] = input(key).valueAsNumber;
      apply();
    };
  }
  preset.onchange = restore;
  panel.querySelector<HTMLButtonElement>("#lab-reset")!.onclick = restore;
  panel.querySelector<HTMLButtonElement>("#lab-copy")!.onclick = async () => {
    try {
      await navigator.clipboard.writeText(css.value);
      message.textContent = tr("CSS copied", "Стили скопированы", "已复制 CSS");
    } catch {
      panel.querySelector("details")!.open = true;
      css.focus();
      css.select();
      message.textContent = tr("Copy the selected CSS.", "Скопируйте выделенный CSS.", "请复制所选 CSS。");
    }
  };
  const save = tr("Save report", "Сохранить отчёт", "保存报告");
  action.textContent = save;
  action.onclick = () => {
    const saved = action.getAttribute("aria-pressed") === "false";
    action.setAttribute("aria-pressed", String(saved));
    action.textContent = saved ? tr("Saved", "Сохранено", "已保存") : save;
    update();
  };
  followTheme();
  // A font swap can move glyphs without changing the outer card size.
  void document.fonts.ready.then(update);
  const resize = new ResizeObserver(update);
  resize.observe(scene);
  resize.observe(panel.querySelector(".lab-card")!);
  addEventListener("appearance", followTheme);
  return () => {
    resize.disconnect();
    removeEventListener("appearance", followTheme);
  };
}
