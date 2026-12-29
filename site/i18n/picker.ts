import type { LocaleSpec } from "./locales.ts";
import { escapeAttrValue as esc } from "./pipeline.ts";

const globe = '<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4.2" ry="9.5"/><path d="M2.5 12h19"/></svg>';
const check = '<svg aria-hidden="true" viewBox="0 0 20 20"><path d="m4 10 4 4 8-9"/></svg>';

/** Links work without JS. Two languages need only one destination even on the narrowest header. */
export function languagePicker(
  locales: readonly LocaleSpec[],
  current: LocaleSpec,
  title: string,
  href: (locale: LocaleSpec) => string,
): string {
  if (locales.length < 2) return "";
  const language = esc(title);
  function option(locale: LocaleSpec, compact: boolean) {
    const tag = esc(locale.lang ?? locale.code);
    const name = esc(locale.name);
    const selected = locale.code === current.code;
    if (compact) {
      const label = esc(locale.label);
      if (selected) {
        return `<span lang="${tag}" title="${name}" aria-current="true"><span class="sr">${name}</span><span aria-hidden="true">${label}</span></span>`;
      }
      return `<a href="${esc(href(locale))}" hreflang="${tag}" lang="${tag}" title="${name}" aria-label="${name}">${locales.length === 2 ? globe : ""}${label}</a>`;
    }
    const text = `<bdi lang="${tag}">${name}</bdi>`;
    return selected
      ? `<span aria-current="true">${text}${check}</span>`
      : `<a href="${esc(href(locale))}" hreflang="${tag}">${text}</a>`;
  }

  const line = locales.length > 3 ? "" : `<div class="lang-line">${locales.map((l) => option(l, true)).join("")}</div>`;
  const picker = locales.length < 3 ? "" : `<details class="lang-picker">
      <summary title="${language}" aria-label="${language}, ${esc(current.name)}">${globe}${esc(current.label)}</summary>
      <div class="lang-list">${locales.map((l) => option(l, false)).join("")}</div>
    </details>`;
  return `<div class="lang-switch" role="group" aria-label="${language}">${line}${picker}</div>`;
}
