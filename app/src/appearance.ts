import { t } from "./i18n.ts";
import { shore } from "./shore.ts";
import { pref } from "./store.ts";
import { dailyIndex, places, untilTomorrow } from "./places.ts";

type Theme = "sky" | "places" | "horizon";
type Mode = "system" | "light" | "dark";

let theme: Theme = "sky";
let mode: Mode = "dark";
let system: MediaQueryList;
let pinned: number | undefined;
let midnight: number | undefined;
let paint: number | undefined;
let scenery: HTMLCanvasElement | undefined;

function scheduleSky() {
  clearTimeout(paint);
  if (scenery && theme === "sky") {
    const canvas = scenery;
    paint = setTimeout(() => shore(canvas, document.documentElement.dataset.bg === "dark"), 90);
  }
}

function syncPlace(): void {
  const now = new Date();
  const place = places[pinned ?? dailyIndex(now)];
  document.documentElement.dataset.place = place.id;
  const heading = document.getElementById("scene-name");
  if (heading) heading.textContent = theme === "sky" ? t("Shore") : theme === "places" ? place.name : t("Horizon");
  document.querySelector('#scene-menu [data-wall="daily"]')?.setAttribute("aria-pressed", String(pinned === undefined));
  const label = document.getElementById("place-name");
  if (label && label.textContent !== place.name) {
    label.textContent = place.name;
    document.getElementById("place-region")!.textContent = place.region;
  }
  document.getElementById("place-daily")?.setAttribute("aria-checked", String(pinned === undefined));
  clearTimeout(midnight);
  if (pinned === undefined && theme === "places") midnight = setTimeout(syncPlace, untilTomorrow(now));
}

export function choosePlace(action: "previous" | "next" | "daily"): void {
  const current = pinned ?? dailyIndex(new Date());
  if (action === "daily") {
    pinned = pinned === undefined ? current : undefined;
  } else {
    pinned = (current + (action === "next" ? 1 : -1) + places.length) % places.length;
  }
  if (pinned === undefined) pref.del("place");
  else pref.set("place", places[pinned].id);
  syncPlace();
}

// The page uses the resolved color scheme. The control stays on System across OS changes.
export function syncAppearance(): void {
  const root = document.documentElement;
  const previous = root.dataset.bg, family = root.dataset.theme;
  root.dataset.theme = theme;
  root.dataset.bg = mode === "system" ? (system.matches ? "dark" : "light") : mode;
  if (previous !== root.dataset.bg || family !== theme) scheduleSky();
  syncPlace();
  for (const button of document.querySelectorAll<HTMLElement>(".swatches [data-theme], .scenes [data-theme]")) {
    button.setAttribute("aria-pressed", String(button.dataset.theme === theme));
  }
  for (const button of document.querySelectorAll<HTMLElement>(".modes [data-mode], .lights [data-mode]")) {
    button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
  }
}

export function chooseTheme(next: Theme): void {
  theme = next;
  pref.set("theme", next);
  syncAppearance();
}

// An unset preference opens in Navy even on a light desktop. Keep System
// explicit so choosing it survives reloads and changes in other tabs.
export function savedMode(value: string | null): Mode {
  return value === "light" || value === "system" ? value : "dark";
}

export function chooseMode(next: Mode): void {
  mode = next;
  pref.set("bg", next);
  syncAppearance();
}

// The header and Settings share preferences, including other tabs' updates.
function initSceneMenu(): void {
  const menu = document.getElementById("scene-menu");
  if (!menu) return; // The extension popup and side panel also use these preferences.
  const add = (row: string, name: string, key: string, value: string, choose: () => void) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = name;
    button.dataset[key] = value;
    button.onclick = choose;
    menu.querySelector(row)!.append(button);
  };
  add(".scenes", t("Shore"), "theme", "sky", () => chooseTheme("sky"));
  add(".scenes", t("Places"), "theme", "places", () => chooseTheme("places"));
  add(".scenes", t("Horizon"), "theme", "horizon", () => chooseTheme("horizon"));
  add(".lights", t("System"), "mode", "system", () => chooseMode("system"));
  add(".lights", t("Light"), "mode", "light", () => chooseMode("light"));
  add(".lights", t("Dark"), "mode", "dark", () => chooseMode("dark"));
  add(".places", t("Previous"), "wall", "previous", () => choosePlace("previous"));
  add(".places", t("Daily"), "wall", "daily", () => choosePlace("daily"));
  add(".places", t("Next"), "wall", "next", () => choosePlace("next"));
}

export function initAppearance(): void {
  initSceneMenu();
  const sky = document.querySelector(".sky");
  if (sky) {
    scenery = document.createElement("canvas");
    sky.append(scenery);
    new ResizeObserver(scheduleSky).observe(scenery);
  }
  system = matchMedia("(prefers-color-scheme: dark)");
  const restore = () => {
    const saved = pref.get("bg");
    const family = pref.get("theme");
    const id = pref.get("place");
    const index = places.findIndex((place) => place.id === id);
    pinned = index < 0 ? undefined : index;
    theme = family === "places" || family === "horizon" ? family : "sky";
    mode = savedMode(saved);
    syncAppearance();
  };
  restore();
  system.addEventListener("change", syncAppearance);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) syncPlace();
  });
  addEventListener("pageshow", syncPlace);
  addEventListener("storage", (e) => {
    if (e.key === "io-app.bg" || e.key === "io-app.theme" || e.key === "io-app.place" || e.key === null) restore();
  });
}
