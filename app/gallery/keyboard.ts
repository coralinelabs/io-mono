import { html } from "../src/page.ts";
import { type Specimen, tr } from "./shared.ts";

export const walkthrough: Specimen = {
  id: "keyboard",
  title: tr("Keyboard walkthrough", "Навигация с клавиатуры", "键盘导航"),
  keywords: "tab order focus ring accessibility keyboard form",
  wide: true,
  render(root) {
    const labels = [
      tr("Report name", "Название отчёта", "报告名称"),
      tr("Format", "Формат", "格式"),
      tr("Include chart", "Добавить график", "包含图表"),
      tr("Save view", "Сохранить вид", "保存视图"),
      tr("Reset", "Сбросить", "重置"),
    ];
    const name = tr("North Pier", "Северный пирс", "北码头");
    const hint = tr(
      "Tab moves forward. Shift + Tab goes back. Space toggles the chart.",
      "Tab — вперёд, Shift + Tab — назад. Пробел переключает график.",
      "按 Tab 前进，Shift + Tab 后退，空格键切换图表。",
    );
    html(
      root,
      `<div class="walk">
      <div><p>${hint}</p>
        <ol>${labels.map((label) => `<li>${label}</li>`).join("")}</ol>
      </div>
      <form>
        <label>${labels[0]}<input class="s-in" value="${name}" maxlength="64" required></label>
        <label>${labels[1]}<select class="s-in"><option>PDF</option><option>HTML</option></select></label>
        <label><input type="checkbox" checked> ${labels[2]}</label>
        <div><button type="submit" class="cbtn solid">${labels[3]}</button>
        <button type="reset" class="cbtn">${labels[4]}</button></div>
        <output></output>
      </form>
    </div>`,
    );
    const form = root.querySelector("form")!;
    const steps = root.querySelectorAll("li");
    const fields = form.querySelectorAll("input,select,button");
    const output = form.querySelector("output")!;
    fields.forEach((field, i) => {
      field.addEventListener("focus", () => steps[i].setAttribute("aria-current", "step"));
      field.addEventListener("blur", () => steps[i].removeAttribute("aria-current"));
    });
    form.oninput = () => output.value = "";
    form.onsubmit = (event) => {
      event.preventDefault();
      const [report, chart] = form.querySelectorAll("input");
      output.value = [
        tr("Saved", "Сохранено", "已保存"),
        report.value,
        form.querySelector("select")!.value,
        chart.checked ? tr("With chart", "С графиком", "含图表") : tr("No chart", "Без графика", "不含图表"),
      ].join(" · ");
    };
    form.onreset = () => {
      output.value = "";
      form.querySelector("input")!.focus();
    };
  },
};
