import { t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { composing } from "./ime.ts";
import { el, reduced } from "./page.ts";
import { plus } from "./studio_map.ts";
import { esc } from "./text.ts";

type Layout = "auto" | "row" | "tree";
interface View {
  id: string;
  layout: Layout;
  mode: "auto" | "fit" | "manual";
  zoom: number;
  x: number;
  y: number;
}

// StudioMap switches to a tree below 490 px, or when a row cannot hold all
// its branches. Change only the presentation width, never the graph itself.
export function stageWidth(layout: Layout, width: number, branches: number): number {
  if (layout === "tree") return Math.min(width, 470);
  if (layout === "auto" && width < 490) return width;
  return Math.max(490, branches * 158 + 16, Math.min(width, branches * 224 + 16));
}

/** Offsets are in viewport pixels. The center is stored in graph coordinates
 * so resizing the inspector or redrawing the selected seat keeps our place. */
export function graphFrame(view: Pick<View, "zoom" | "x" | "y" | "mode">, w: number, h: number, sw: number, sh: number) {
  const fit = Math.min(1, w / sw, h / sh);
  const zoom = view.mode === "fit" ? fit : view.mode === "auto" ? Math.max(.85, fit) : Math.max(.1, Math.min(2.5, view.zoom));
  const offset = (available: number, size: number, center: number) =>
    size <= available ? (available - size) / 2 : Math.max(available - size, Math.min(0, available / 2 - center * size));
  const left = offset(w, sw * zoom, view.x);
  const top = offset(h, sh * zoom, view.mode === "auto" ? 0 : view.y);
  return { left, top, zoom, x: (w / 2 - left) / (sw * zoom), y: (h / 2 - top) / (sh * zoom) };
}

const minus = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10"/></svg>';
const tree = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 7v3M5 13v-3h10v3"/><rect x="7" y="2" width="6" height="5" rx="1.5"/><rect x="2" y="13" width="6" height="5" rx="1.5"/><rect x="12" y="13" width="6" height="5" rx="1.5"/></svg>';

function controls() {
  const help = esc(t("Use arrow keys to pan, plus and minus to zoom, 0 for actual size and F to fit."));
  const button = (key: string, name: string, icon: string) =>
    `<button type="button" data-canvas="${key}" title="${esc(name)}" aria-label="${esc(name)}">${icon}</button>`;
  return el(`<div class="gs-canvas">
    <div class="gs-window" role="group" aria-label="${esc(t("Agent graph"))}" aria-description="${help}" tabindex="0"></div>
    <div class="gs-zoom">
      ${button("out", t("Zoom out"), minus)}
      ${button("reset", t("Actual size"), '<span aria-live="polite"></span>')}
      ${button("in", t("Zoom in"), plus)}
      ${button("fit", t("Fit graph"), ICON.wide)}
      <label title="${esc(t("Graph layout"))}">${tree}<span></span>${ICON.next}
        <select data-canvas="layout" aria-label="${esc(t("Graph layout"))}">
          <option value="auto">${esc(t("Auto layout"))}</option>
          <option value="row">${esc(t("Row layout"))}</option>
          <option value="tree">${esc(t("Tree layout"))}</option>
        </select>
      </label>
      ${button("map", t("Graph overview"), '<svg aria-hidden="true"></svg>')}
    </div>
  </div>`);
}

export class StudioCanvas {
  readonly view: View;
  #shell = controls();
  #area = this.#shell.querySelector<HTMLElement>(".gs-window")!;
  #map = this.#shell.querySelector<SVGSVGElement>("[data-canvas=map] svg")!;
  #lens = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  #observer: ResizeObserver;
  #frame = 0;
  #motion?: Animation;

  constructor(private stage: HTMLElement, id: string, private layout: () => void, previous?: View) {
    this.view = previous?.id === id ? previous : { id, layout: "auto", mode: "auto", zoom: 1, x: .5, y: .5 };
    stage.before(this.#shell);
    this.#area.append(stage);
    this.#lens.classList.add("gs-lens");
    const select = this.#shell.querySelector("select")!;
    select.value = this.view.layout;
    const label = this.#shell.querySelector("label span")!;
    label.textContent = select.selectedOptions[0].textContent;
    select.onchange = () => {
      label.textContent = select.selectedOptions[0].textContent;
      this.view.layout = select.value as Layout;
      this.view.mode = "auto";
      this.view.x = this.view.y = .5;
      this.refresh();
    };
    this.#shell.onclick = (e) => {
      const key = (e.target as Element).closest<HTMLElement>("[data-canvas]")?.dataset.canvas;
      if (key === "map" && e.detail === 0) this.#center(stage.querySelector<HTMLElement>("[aria-pressed=true]"));
      if (key && key !== "layout" && key !== "map") this.#command(key);
    };
    this.#shell.onkeydown = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || composing(e) || e.target === select) return;
      const commands: Record<string, string> = { "+": "in", "=": "in", "-": "out", "0": "reset", f: "fit" };
      const key = e.code === "KeyF" ? "fit" : commands[e.key.toLowerCase()];
      if (key) this.#command(key);
      else if (e.key === "ArrowLeft" || e.key === "ArrowRight") this.#pan(e.key === "ArrowLeft" ? -64 : 64, 0);
      else if (e.key === "ArrowUp" || e.key === "ArrowDown") this.#pan(0, e.key === "ArrowUp" ? -64 : 64);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    this.#area.addEventListener("focusin", (e) => {
      const node = e.target as HTMLElement;
      if (!node.matches(".gs-node")) return;
      const bounds = this.#area.getBoundingClientRect(), seat = node.getBoundingClientRect();
      if (seat.left < bounds.left || seat.right > bounds.right || seat.top < bounds.top || seat.bottom > bounds.bottom) {
        this.#center(node);
      }
    });
    this.#area.addEventListener("wheel", (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const box = this.#area.getBoundingClientRect();
        this.#zoom(this.view.zoom * Math.exp(-e.deltaY * .002), e.clientX - box.left, e.clientY - box.top, false);
      } else if (this.#pan(e.deltaX, e.deltaY)) e.preventDefault();
    }, { passive: false });
    this.#drag(this.#area, false);
    this.#drag(this.#shell.querySelector<HTMLElement>("[data-canvas=map]")!, true);
    this.#observer = new ResizeObserver(() => {
      cancelAnimationFrame(this.#frame);
      this.#frame = requestAnimationFrame(() => this.refresh());
    });
    this.#observer.observe(this.#area);
    this.#observer.observe(stage);
  }

  destroy() {
    this.#observer.disconnect();
    cancelAnimationFrame(this.#frame);
    this.#motion?.cancel();
  }

  refresh() {
    const width = this.#area.clientWidth;
    if (!width || !this.#area.clientHeight) return;
    this.#motion?.cancel();
    const count = this.stage.querySelectorAll(".gs-branch").length;
    this.stage.style.width = stageWidth(this.view.layout, width, count) + "px";
    this.layout();
    this.#paint();
    const frame = this.stage.getBoundingClientRect();
    const scale = this.view.zoom;
    this.#map.setAttribute("viewBox", "0 0 " + this.stage.clientWidth + " " + this.stage.clientHeight);
    const seats = [...this.stage.querySelectorAll<HTMLElement>(".gs-node")].map((button) => {
      const bounds = button.getBoundingClientRect();
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      rect.setAttribute("x", String((bounds.left - frame.left) / scale));
      rect.setAttribute("y", String((bounds.top - frame.top) / scale));
      rect.setAttribute("width", String(bounds.width / scale));
      rect.setAttribute("height", String(bounds.height / scale));
      rect.setAttribute("rx", "12");
      if (button.getAttribute("aria-pressed") === "true") rect.classList.add("chosen");
      return rect;
    });
    this.#map.replaceChildren(...seats, this.#lens);
  }

  #paint(animate = false) {
    const w = this.#area.clientWidth, h = this.#area.clientHeight;
    const sw = this.stage.clientWidth, sh = this.stage.clientHeight;
    if (!w || !h || !sw || !sh) return;
    const { left, top, zoom, x, y } = graphFrame(this.view, w, h, sw, sh);
    Object.assign(this.view, { x, y, zoom });
    const before = this.stage.style.transform;
    this.#motion?.cancel();
    const transform = `translate(${left}px,${top}px) scale(${zoom})`;
    this.stage.style.transform = transform;
    if (animate && !reduced && before && before !== transform) {
      this.#motion = this.stage.animate([{transform: before}, {transform}], { duration: 180, easing: "ease-out" });
    }
    this.#area.toggleAttribute("data-pan", sw * zoom > w || sh * zoom > h);
    const meter = this.#shell.querySelector("[data-canvas=reset] span")!, value = Math.round(zoom * 100) + "%";
    if (meter.textContent !== value) meter.textContent = value;
    this.#lens.setAttribute("x", String(Math.max(0, -left / zoom)));
    this.#lens.setAttribute("y", String(Math.max(0, -top / zoom)));
    this.#lens.setAttribute("width", String(Math.min(sw, w / zoom)));
    this.#lens.setAttribute("height", String(Math.min(sh, h / zoom)));
  }

  #command(key: string) {
    if (key === "fit") {
      this.view.mode = "fit";
      this.#paint(true);
    } else {
      const zoom = key === "reset" ? 1 : this.view.zoom + (key === "in" ? .2 : -.2);
      this.#zoom(zoom, this.#area.clientWidth / 2, this.#area.clientHeight / 2, true);
    }
  }

  #zoom(target: number, x: number, y: number, animate: boolean) {
    const zoom = Math.max(.1, Math.min(2.5, target));
    // Keep the position under the pointer fixed while pinching or scrolling.
    const difference = 1 / this.view.zoom - 1 / zoom;
    this.view.x += (x - this.#area.clientWidth / 2) * difference / this.stage.clientWidth;
    this.view.y += (y - this.#area.clientHeight / 2) * difference / this.stage.clientHeight;
    this.view.mode = "manual";
    this.view.zoom = zoom;
    this.#paint(animate);
  }

  #pan(dx: number, dy: number) {
    if (!this.#area.hasAttribute("data-pan")) return false;
    const { x, y, zoom } = this.view;
    this.view.x += dx / (zoom * this.stage.clientWidth);
    this.view.y += dy / (zoom * this.stage.clientHeight);
    this.view.mode = "manual";
    this.#paint();
    return Math.abs(this.view.x - x) + Math.abs(this.view.y - y) > .000001;
  }

  #center(node: HTMLElement | null) {
    if (!node) return;
    const graph = this.stage.getBoundingClientRect(), seat = node.getBoundingClientRect();
    this.view.x = (seat.left - graph.left + seat.width / 2) / graph.width;
    this.view.y = (seat.top - graph.top + seat.height / 2) / graph.height;
    this.view.mode = "manual";
    this.#paint();
  }

  #drag(surface: HTMLElement, overview: boolean) {
    let start: PointerEvent | undefined;
    const move = (e: PointerEvent) => {
      if (!start || start.pointerId !== e.pointerId || !(e.buttons & 1)) return;
      const dx = start.clientX - e.clientX, dy = start.clientY - e.clientY;
      if (!overview && !surface.hasPointerCapture(e.pointerId) && Math.hypot(dx, dy) < 5) return;
      // Capture only after dragging, so a tap on a seat still reaches its editor.
      surface.setPointerCapture(e.pointerId);
      surface.classList.add("dragging");
      start = e;
      if (!overview) return void this.#pan(dx, dy);
      const matrix = this.#map.getScreenCTM();
      if (!matrix) return;
      const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
      this.view.x = point.x / this.stage.clientWidth;
      this.view.y = point.y / this.stage.clientHeight;
      this.view.mode = "manual";
      this.#paint();
    };
    surface.onpointerdown = (e) => {
      if (!e.isPrimary || e.button || !overview && !surface.hasAttribute("data-pan")) return;
      start = e;
      if (overview) move(e);
    };
    surface.onpointermove = move;
    surface.onpointerup = surface.onpointercancel = surface.onlostpointercapture = (e) => {
      if (e.type === "lostpointercapture" && e.target !== surface) return;
      start = undefined;
      surface.classList.remove("dragging");
    };
  }
}
