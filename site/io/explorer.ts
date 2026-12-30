/// <reference lib="dom" />
import { estimate, months } from "./economics.ts";

function explorer(root: HTMLElement) {
  const find = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const range = (id: string) => find<HTMLInputElement>("#" + id);
  const seats = range("seats"), workflows = range("workflows"), depth = range("depth"), month = range("month");
  const locale = document.documentElement.lang;
  const currency = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  const money = (selector: string, value: number) => find(selector).textContent = currency.format(value);
  const svg = find<SVGSVGElement>("svg");
  const x = (m: number) => m / months * 100 + "%";
  let model: ReturnType<typeof estimate>;
  let ceiling: number;
  const y = (amount: number) => (1 - amount / ceiling) * 100 + "%";

  function point(selector: string, time: number, cost: number) {
    const circle = find<SVGCircleElement>(selector);
    circle.setAttribute("cx", x(time));
    circle.setAttribute("cy", y(cost));
  }

  function inspect() {
    const time = month.valueAsNumber;
    const { api, own } = model.spend(time);
    find("[data-month]").textContent = month.value;
    money("[data-api-total]", api);
    money("[data-own-total]", own);
    find("#cumulative").textContent = find(".totals").textContent!.trim();
    const cursor = find(".cursor");
    cursor.setAttribute("x1", x(time));
    cursor.setAttribute("x2", x(time));
    point(".api-point", time, api);
    point(".own-point", time, own);
  }

  function calculate() {
    model = estimate(seats.valueAsNumber, workflows.valueAsNumber, depth.valueAsNumber);
    find("#seat-count").textContent = seats.value;
    find("#workflow-count").textContent = workflows.value;
    find("#depth-count").textContent = depth.value + "k";
    // Use plain spaces for thousands in the accessibility tree.
    const tokens = (depth.valueAsNumber * 1000).toLocaleString(locale).replace(/\s/g, " ");
    depth.setAttribute("aria-valuetext", tokens);
    find("[data-hardware]").textContent = root.querySelectorAll("tbody th")[model.tier].textContent;
    money("[data-price]", model.price);
    money("[data-power]", model.power);
    money("[data-cloud]", model.cloud);
    money("[data-local]", model.local);
    find("[data-break]").textContent = String(model.breakEven ?? "—");

    const end = model.spend(months);
    ceiling = Math.max(end.api, end.own);
    find(".api-line").setAttribute("y2", y(end.api));
    find(".own-line").setAttribute("y1", y(model.price));
    find(".own-line").setAttribute("y2", y(end.own));
    find(".parity").toggleAttribute("hidden", model.breakEven === null);
    if (model.breakEven !== null) point(".parity", model.crossing, model.cloud * model.crossing);
    inspect();
  }

  function scrub(event: PointerEvent) {
    const box = svg.getBoundingClientRect();
    month.value = String(Math.round((event.clientX - box.left) / box.width * months));
    inspect();
  }
  svg.addEventListener("pointerdown", (event) => {
    svg.setPointerCapture(event.pointerId);
    scrub(event);
  });
  svg.addEventListener("pointermove", (event) => {
    if (svg.hasPointerCapture(event.pointerId)) scrub(event);
  });
  month.addEventListener("input", inspect);
  for (const control of [seats, workflows, depth]) control.addEventListener("input", calculate);
  find(".estimate").hidden = false;
  calculate();
}

explorer(document.getElementById("economics")!);
