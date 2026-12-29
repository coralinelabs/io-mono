// The one control for everything that signs or moves this browser: Run, Don't and the tick on a card, End now, Add
// and Remove for a device, Sign out, Join and Move. A press counts only if the control has been at rest where it is
// for half a second when the press begins, and the press begins and ends on it; what it would sign must still be what
// was shown. Rest is measured, not inferred: where each control is on screen is looked at every frame, by the thing it
// is for and not by its node, so nothing has to remember to say "the page moved", and what streams by beside a control
// that stays where it is disarms nothing. From the keyboard (or a reader's own activation) a press counts when the
// control has had the focus, at rest, for that half second. What a press does is a closure made when the control was
// drawn; nothing is read back from the page.

import { t } from "./i18n.ts";

/** How long a control must have been at rest where it is before a press on it counts. */
export const REST_MS = 500;

/** What a control hands to what it does, once: the calls that sign take one and refuse without it. */
export type Press = { readonly press: unique symbol };
const unspent = new WeakSet<object>();

/** Uses a press up. Whatever signs calls this first: a press signs one thing. */
export function spend(p: Press): void {
  if (!unspent.delete(p)) throw new Error("nothing is signed without a press on its own control");
}

/**
 * A press made in one of the extension's own pages and carried to its background, which holds the session (SPEC §16):
 * the page checked it where it happened and spent it there, and the background takes the page's word, since nothing
 * but the extension's own pages reaches it (app/ext/host.ts). Nothing else makes one.
 */
export function carried(): Press {
  const p = Object.freeze({}) as Press;
  unspent.add(p);
  return p;
}

interface Place {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where each control was last seen, and since when it has been there. */
export class Rest {
  #seen = new Map<string, Place & { since: number }>();

  /** A control as it is on screen now (nothing: it is not there). The same place keeps its time; another starts anew. */
  see(key: string, at: Place | undefined, now: number): void {
    const was = this.#seen.get(key);
    if (!at || !at.w || !at.h) return void this.#seen.delete(key);
    // (to half a pixel: a control at rest is drawn at the same place frame after frame)
    const same = was && [at.x - was.x, at.y - was.y, at.w - was.w, at.h - was.h].every((d) => Math.abs(d) < 0.5);
    if (!same) this.#seen.set(key, { ...at, since: now });
  }

  /** For how long a control has been where it is (0: it was not there a moment ago). */
  rested(key: string, now: number): number {
    const s = this.#seen.get(key);
    return s ? now - s.since : 0;
  }
}

const rest = new Rest(), controls = new Map<string, HTMLElement>();
let down: { el: Element; ok: boolean } | undefined; // the press under way: where it began, and whether that was at rest
let focus: { el: EventTarget | null; at: number } = { el: null, at: 0 };
let held = false; // a key is being held down: what it repeats is no press
let wired = false, looking = false;

function look(key: string, el: HTMLElement, now: number): void {
  const r = el.isConnected ? el.getBoundingClientRect() : undefined;
  rest.see(key, r && { x: r.left, y: r.top, w: r.width, h: r.height }, now);
  // (what the rest is, shown on the control: arming until its half second is up, then armed. Only a mark for the eye:
  // nothing here reads it back, and a press is counted by the rest measured above, as before)
  const armed = rest.rested(key, now) >= REST_MS ? "1" : "0";
  if (el.dataset.armed !== armed) el.dataset.armed = armed;
}

/** A press that came before the control was at rest: said on the control for a moment ("Hold on"), and not counted. */
const said = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
function early(el: HTMLElement): void {
  el.dataset.early = t("Hold on a moment");
  clearTimeout(said.get(el));
  said.set(el, setTimeout(() => delete el.dataset.early, 1600));
}

/** Every frame, while there is a control to look at. */
function watch(): void {
  if (looking) return;
  looking = true;
  const frame = () => {
    const now = performance.now();
    for (const [key, el] of controls) {
      look(key, el, now);
      if (!el.isConnected) controls.delete(key);
    }
    if (controls.size) requestAnimationFrame(frame);
    else looking = false;
  };
  requestAnimationFrame(frame);
}

function wire(): void {
  if (wired) return;
  wired = true;
  // a press that begins anywhere else is not a press on a control; one that the browser takes back is none at all
  addEventListener("pointerdown", () => down = undefined, true);
  addEventListener("pointercancel", () => down = undefined, true);
  addEventListener("focusin", (e) => focus = { el: e.target, at: performance.now() }, true);
  addEventListener("keydown", (e) => held = e.repeat, true);
  addEventListener("keyup", () => held = false, true);
}

/**
 * Makes `el` the control for one thing. `key` names what it is for (the same key on a node drawn again in the same
 * place is the same control at rest). `still`: whether what it would sign is still what was shown; if not, `stale`
 * draws it again and nothing is signed. `act` is given the press.
 */
export function onPress(el: HTMLElement, key: string, o: { still?: () => boolean; stale?: () => void; act: (p: Press) => void }): void {
  wire();
  controls.set(key, el);
  watch();
  const rested = () => {
    const now = performance.now();
    look(key, el, now);
    return rest.rested(key, now) >= REST_MS;
  };
  el.addEventListener("pointerdown", (e) => {
    if (e.isTrusted && e.isPrimary && e.button === 0) down = { el, ok: rested() };
  });
  el.addEventListener("click", (e) => {
    // a pointer's press began here, at rest; a press without a pointer comes from the control that has held the focus
    const mine = e.detail > 0 ? down?.el === el && down.ok : !held && focus.el === el && performance.now() - focus.at >= REST_MS && rested();
    const tooSoon = e.isTrusted && !mine && (e.detail > 0 ? down?.el === el : !held && focus.el === el);
    down = undefined;
    if (tooSoon) early(el);
    if (!e.isTrusted || !mine) return;
    if (o.still && !o.still()) return o.stale?.();
    const p = Object.freeze({}) as Press;
    unspent.add(p);
    o.act(p);
  });
}
