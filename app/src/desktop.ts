import { SCREEN_TEXT, type ScreenFrame, type ScreenInput } from "../../src/core/wire.ts";
import { composing } from "./ime.ts";
import { sensitive } from "./sensitive.ts";
import { t } from "./i18n.ts";

export type Ownership = "viewing" | "requesting" | "confirmed" | "refused" | "disconnected";

export type DesktopGrant = { granted: boolean };
type Connection = { screenInput(input: ScreenInput): Promise<void> };

/** Client.screenInput only queues a step. The box acknowledges each successful take privately on the
 * screen stream. Count attempts on the same connection so a late reply cannot authorize a retry. */
export class DesktopTakes {
  #counts = new WeakMap<Connection, number>();
  #pending?: { client: Connection; n: number; finish: (answer: DesktopGrant) => void };

  get pending(): boolean { return !!this.#pending; }

  take(client: Connection): Promise<DesktopGrant> {
    this.cancel();
    const n = (this.#counts.get(client) ?? 0) + 1;
    this.#counts.set(client, n);
    return new Promise((finish, reject) => {
      this.#pending = { client, n, finish };
      client.screenInput({ type: "take" }).catch(reject);
    });
  }

  cancel(): void {
    this.#pending?.finish({ granted: false });
    this.#pending = undefined;
  }

  /** Consume control replies, including stale ones, before any picture is drawn or forwarded to another view. */
  acknowledge(client: Connection | undefined, f: ScreenFrame): boolean {
    if (f.jpeg !== "" || f.down !== undefined || f.title !== "granted") return false;
    const pending = this.#pending;
    if (pending && client === pending.client && f.n === pending.n) {
      this.#pending = undefined;
      pending.finish({ granted: true });
    }
    return true;
  }
}

/** Only a positive answer to this take request can enable a keyboard or pointer. */
export class DesktopControl {
  state: Ownership = "viewing";
  #epoch = 0;
  get epoch(): number { return this.#epoch; }
  begin(): number {
    this.state = "requesting";
    return ++this.#epoch;
  }
  finish(epoch: number, answer: DesktopGrant | void): boolean {
    if (epoch !== this.#epoch || this.state !== "requesting") return false;
    this.state = answer?.granted === true ? "confirmed" : "refused";
    return true;
  }
  reset(state: "viewing" | "disconnected" | "refused" = "viewing"): boolean {
    const release = this.state === "confirmed" || this.state === "requesting";
    this.state = state;
    this.#epoch++;
    return release;
  }
  active(epoch: number): boolean {
    return epoch === this.#epoch && this.state === "confirmed";
  }
}

export function desktopText(raw: string) {
  const text = raw.replace(/\r\n?/g, "\n");
  const issue = text.length > SCREEN_TEXT
    ? t("Paste up to 4,096 characters at a time. Nothing was sent.")
    : sensitive(text);
  return issue ? { issue, text: "", lines: 0 } : { issue: "", text, lines: text.split("\n").length };
}

export function changedDesktop(previous: ScreenFrame | undefined, next: ScreenFrame) {
  return !next.jpeg || !!next.down || !!previous && (next.n < previous.n || next.w !== previous.w || next.h !== previous.h);
}

/** Scope all deferred input to the viewer instance. Removing the viewer releases a drag.
 * In actual-size mode, touch pans the local view and a stationary tap still clicks. */
export function bindDesktop(
  img: HTMLImageElement,
  keyboard: HTMLTextAreaElement,
  frame: ScreenFrame,
  actual: boolean,
  send: (input: ScreenInput) => void,
  insert: (text: string) => void,
  focus: (active: boolean) => void,
  exit: () => void,
): () => void {
  let held: { x: number; y: number; id: number; button: 1 | 2 | 3; cx: number; cy: number; down: boolean; pan: boolean } | undefined;
  let moved = 0, wheel = 0, wheeled = 0, waiting = 0, point = { x: 0, y: 0 };
  const at = (e: MouseEvent) => {
    const r = img.getBoundingClientRect();
    const x = Math.round((e.clientX - r.left) / r.width * frame.w), y = Math.round((e.clientY - r.top) / r.height * frame.h);
    return { x: Math.max(0, Math.min(frame.w - 1, x)), y: Math.max(0, Math.min(frame.h - 1, y)) };
  };
  const cancel = () => {
    cancelAnimationFrame(waiting);
    waiting = wheel = 0;
    const was = held;
    held = undefined;
    if (was?.down) send({ type: "up", x: was.x, y: was.y, button: was.button });
    if (was && img.hasPointerCapture(was.id)) img.releasePointerCapture(was.id);
  };
  img.addEventListener("pointerdown", (e) => {
    if (!e.isTrusted || !e.isPrimary || held || e.button > 2) return cancel();
    const pan = actual && e.pointerType === "touch";
    if (!pan) e.preventDefault();
    img.focus({ preventScroll: true });
    img.setPointerCapture(e.pointerId);
    const button = e.button === 1 ? 2 : e.button === 2 ? 3 : 1;
    held = { ...at(e), id: e.pointerId, button, cx: e.clientX, cy: e.clientY, down: button !== 1, pan };
    if (held.down) send({ type: "down", x: held.x, y: held.y, button });
  });
  img.addEventListener("pointerup", (e) => {
    if (!e.isTrusted || !held || held.id !== e.pointerId) return;
    const was = held;
    held = undefined;
    if (was.down) send({ type: "up", ...at(e), button: was.button });
    else if (!was.pan || Math.hypot(e.clientX - was.cx, e.clientY - was.cy) <= 4) send({ type: "click", x: was.x, y: was.y });
  });
  img.addEventListener("pointermove", (e) => {
    if (!e.isTrusted || held?.pan || !e.isPrimary || (held && held.id !== e.pointerId)) return;
    if (held && !held.down) {
      if (Math.hypot(e.clientX - held.cx, e.clientY - held.cy) <= 4) return;
      held.down = true;
      send({ type: "down", x: held.x, y: held.y, button: 1 });
    }
    if (performance.now() - moved < (held ? 40 : 150)) return;
    moved = performance.now();
    send({ type: "move", ...at(e) });
  });
  img.addEventListener("pointercancel", cancel);
  img.addEventListener("lostpointercapture", cancel);
  img.addEventListener("contextmenu", (e) => e.preventDefault());
  img.addEventListener("dragstart", (e) => e.preventDefault());
  img.addEventListener("wheel", (e) => {
    if (!e.isTrusted || e.ctrlKey || actual && !e.altKey) return;
    e.preventDefault();
    const now = performance.now();
    if (now - wheeled > 600) wheel = 0;
    wheeled = now;
    wheel += e.deltaY * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1);
    point = at(e);
    if (waiting) return;
    waiting = requestAnimationFrame(() => {
      waiting = 0;
      const notches = Math.trunc(wheel / 100);
      if (!notches) return;
      wheel -= notches * 100;
      send({ type: "scroll", ...point, dy: Math.max(-100000, Math.min(100000, notches * 100)) });
    });
  }, { passive: false });

  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  let inComposition = false, finishing = false;
  const flush = () => {
    const value = keyboard.value;
    keyboard.value = "";
    if (value) insert(value);
  };
  // A composition may finish with a trailing input event, or with compositionend alone.
  keyboard.addEventListener("compositionstart", () => inComposition = true);
  keyboard.addEventListener("compositionend", () => {
    inComposition = false;
    finishing = true;
    setTimeout(() => {
      finishing = false;
      if (!inComposition && document.activeElement === keyboard) flush();
    });
  });
  keyboard.addEventListener("input", (e) => {
    if (!e.isTrusted || inComposition || finishing || (e as InputEvent).isComposing) return;
    if ((e as InputEvent).inputType === "deleteContentBackward" && !keyboard.value) send({ type: "key", key: "Backspace" });
    else flush();
  });
  keyboard.addEventListener("drop", (e) => e.preventDefault());
  const key = (e: KeyboardEvent) => {
    if (!e.isTrusted || inComposition || composing(e) || ["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock", "Dead", "Process", "Unidentified"].includes(e.key)) return;
    if (e.key === "Escape") { e.preventDefault(); exit(); return; }
    if ((mac ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === "v" || e.shiftKey && e.key === "Insert") return;
    const ctrl = mac ? e.metaKey || e.ctrlKey : e.ctrlKey;
    const mods = [ctrl && "Control", e.altKey && "Alt"].filter(Boolean);
    const own = /^Key([A-Z])$/.exec(e.code)?.[1].toLowerCase() ?? /^Digit([0-9])$/.exec(e.code)?.[1];
    const made = e.getModifierState?.("AltGraph") || (!mac && e.ctrlKey && e.altKey && !e.metaKey && e.key.toLowerCase() !== own) ||
      (mac && e.altKey && !e.metaKey && !e.ctrlKey);
    if ([...e.key].length === 1 && (!mods.length || made)) {
      if (e.currentTarget === keyboard) return; // use the completed input, including IME
      e.preventDefault();
      return insert(e.key);
    }
    e.preventDefault();
    const key = [...mods, e.shiftKey && e.key.length > 1 && "Shift", e.key].filter(Boolean).join("+");
    if (key.length <= 40) send({ type: "key", key });
  };
  for (const node of [img, keyboard] as HTMLElement[]) {
    node.addEventListener("focus", () => focus(true));
    node.addEventListener("blur", () => {
      inComposition = false;
      keyboard.value = "";
      focus(false);
      cancel();
    });
    node.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData("text/plain");
      if (e.isTrusted && text) insert(text);
    });
    node.addEventListener("keydown", key);
  }
  return cancel;
}
