import { composing } from "./ime.ts";
import { pref } from "./store.ts";

const KEY = "benchWidth", MIN = 368;
const maximum = (viewport: number) => Math.max(MIN, viewport - 420); // 380 for chat, 20 each for gutter and inset
const constrain = (viewport: number, width: number) => Math.max(MIN, Math.min(maximum(viewport), Math.round(width)));

export function savedWidth(raw: string | null): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return;
  const width = Number(raw);
  if (Number.isSafeInteger(width) && width >= MIN) return width;
}

export function benchKey(key: string, viewport: number, width: number): number | undefined {
  switch (key) {
    case "ArrowLeft": return constrain(viewport, width + 32);
    case "ArrowRight": return constrain(viewport, width - 32);
    case "Home": return MIN;
    case "End": return maximum(viewport);
  }
}

/** Only an explicit resize changes the preference. A temporary viewport clamp,
 * phone rotation or cancelled drag leaves the user's wider desktop intact. */
export function bindBenchWidth(grip: HTMLElement, app: HTMLElement, layout: () => void, prefs = pref) {
  let preferred = savedWidth(prefs.get(KEY)), current = MIN, viewport = 0, frame = 0;
  let drag: { id: number; start: number; width: number; x: number } | undefined;

  function save(width?: number) {
    preferred = width;
    if (width === undefined) prefs.del(KEY);
    else prefs.set(KEY, String(width));
    layout();
  }

  function release() {
    const active = drag;
    if (!active) return;
    drag = undefined;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    app.classList.remove("resizing");
    if (grip.hasPointerCapture(active.id)) grip.releasePointerCapture(active.id);
  }

  grip.onpointerdown = (e) => {
    if (grip.hidden || drag || e.button !== 0 || !e.isPrimary) return;
    grip.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, start: e.clientX, x: e.clientX, width: current };
    app.classList.add("resizing");
  };
  grip.onpointermove = (e) => {
    if (drag?.id !== e.pointerId) return;
    drag.x = e.clientX;
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      if (drag) layout();
    });
  };
  grip.onpointerup = (e) => {
    if (drag?.id !== e.pointerId) return;
    const width = constrain(viewport, drag.width + drag.start - e.clientX);
    const moved = width !== drag.width;
    release();
    if (moved) save(width);
    else layout();
  };
  grip.onpointercancel = grip.onlostpointercapture = (e) => {
    if (drag?.id !== e.pointerId) return;
    release();
    layout();
  };
  grip.ondblclick = () => save();
  grip.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight Home End Enter");
  grip.onkeydown = (e) => {
    if (drag || e.altKey || e.ctrlKey || e.metaKey || composing(e)) return;
    const width = benchKey(e.key, viewport, current);
    if (width === undefined && e.key !== "Enter") return;
    e.preventDefault();
    save(width);
  };

  return (width: number, fallback: number, open: boolean) => {
    viewport = width;
    grip.hidden = !open || viewport < 840;
    if (grip.hidden) {
      release();
      return fallback;
    }
    current = constrain(viewport, drag ? drag.width + drag.start - drag.x : preferred ?? fallback);
    grip.setAttribute("aria-valuemin", String(MIN));
    grip.setAttribute("aria-valuemax", String(maximum(viewport)));
    grip.setAttribute("aria-valuenow", String(current));
    grip.setAttribute("aria-valuetext", current + " px");
    return current;
  };
}
