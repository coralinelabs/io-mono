import { locale, t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { composing } from "./ime.ts";
import type { libraryPins } from "./library_pins.ts";
import { type LibraryEntry, type LibraryFilter, type LibraryHit, searchLibrary } from "./library_search.ts";
import { el } from "./page.ts";
import { esc, hhmm } from "./text.ts";

const mark = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3.5h10a1 1 0 0 1 1 1V17l-6-3.8L4 17V4.5a1 1 0 0 1 1-1Z"/></svg>';
const glyphs = {
  turn: ICON.steps, helper: ICON.watch, decisions: ICON.ask, files: ICON.file, code: ICON.code,
  tables: '<svg viewBox="0 0 20 20"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M2 8h16M2 12.5h16M8 8v9"/></svg>',
  media: '<svg viewBox="0 0 20 20"><rect x="2" y="3" width="16" height="14" rx="2"/><circle cx="13" cy="7" r="1.4"/><path d="m3 15 5-5 6 7"/></svg>',
};

// Highlight only the short, visible excerpt. Nothing from a search result is treated as markup.
function highlight(element: HTMLElement, text: string, pattern?: RegExp) {
  if (!pattern) return element.append(text);
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const found = document.createElement("mark");
    found.textContent = match[0];
    element.append(text.slice(cursor, match.index), found);
    cursor = match.index + match[0].length;
  }
  element.append(text.slice(cursor));
}

export function createLibrary(read: () => LibraryEntry[], navigate: (id: string) => void) {
  const filters: [LibraryFilter, string][] = [
    ["all", t("All")], ["decisions", t("Decisions")], ["files", t("Files")],
    ["code", t("Source code")], ["tables", t("Tables")], ["media", t("Media")],
  ];
  const dialog = el(`<dialog id="library" aria-labelledby="library-title">
    <header><h2 id="library-title">${esc(t("Session library"))}</h2>
      <button type="button" id="library-pinned" aria-pressed="false">${mark}${esc(t("Pinned"))}</button>
      <button type="button" id="library-close" aria-label="${esc(t("Close"))}">${ICON.x}</button>
    </header>
    <label class="library-field">${ICON.search}<input id="library-input" type="search" autocomplete="off" spellcheck="false"
      autofocus maxlength="180" enterkeyhint="search" aria-controls="library-list"></label>
    <div id="library-filters" role="group" aria-label="${esc(t("Filter results"))}"></div>
    <p id="library-count" role="status"></p>
    <div id="library-list"></div>
  </dialog>`) as HTMLDialogElement;
  const input = dialog.querySelector("input")!;
  input.placeholder = t("Search messages, code and files");
  input.setAttribute("aria-label", input.placeholder);
  const list = dialog.querySelector<HTMLElement>("#library-list")!;
  const count = dialog.querySelector<HTMLElement>("#library-count")!;
  const pinned = dialog.querySelector<HTMLButtonElement>("#library-pinned")!;
  const chips = dialog.querySelector("#library-filters")!;
  const rowKeys = new WeakMap<HTMLElement, string>();
  let filter: LibraryFilter = "all", onlyPins = false, limit = 40;
  let entries: LibraryEntry[] = [], pins: ReturnType<typeof libraryPins> | undefined;
  let timer: number | undefined;
  document.body.append(dialog);

  function close() {
    clearTimeout(timer);
    dialog.close();
    input.value = count.textContent = "";
    entries = [];
    pins = undefined;
    list.replaceChildren();
  }

  function choose(hit: LibraryHit) {
    close();
    navigate(hit.id);
  }

  function render(reset = false) {
    if (!pins || !dialog.open) return;
    const focused = document.activeElement;
    const previous = focused && list.contains(focused) ? focused.closest<HTMLElement>(".library-row") : null;
    const key = previous && rowKeys.get(previous);
    const moreFocused = focused?.matches(".library-more") && list.contains(focused);
    const top = list.scrollTop;
    if (reset) limit = 40;
    pinned.setAttribute("aria-pressed", String(onlyPins));
    for (const chip of chips.querySelectorAll("button")) chip.setAttribute("aria-pressed", String(chip.dataset.filter === filter));
    const hits = searchLibrary(entries, input.value, filter);
    const shown = onlyPins ? hits.filter((h) => pins!.has(h.key)) : hits;
    // A newer turn can move the focused result, even past a page boundary.
    const position = key ? shown.findIndex((hit) => hit.key === key) : -1;
    if (position >= limit) limit = position + 1;
    const words = input.value.trim().split(/\s+/).filter(Boolean).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const pattern = words.length ? new RegExp(words.join("|"), "giu") : undefined;
    const fragment = document.createDocumentFragment();
    const message = shown.length ? t("Results · {count}", { count: shown.length.toLocaleString(locale) })
      : onlyPins && !input.value && filter === "all" ? t("Pin a result to keep it here.") : t("No results");
    if (count.textContent !== message) count.textContent = message;
    for (const hit of shown.slice(0, limit)) {
      const row = el(`<div class="library-row" data-kind="${hit.kind}">
        <button type="button" class="library-open">
          <span class="library-icon" aria-hidden="true">${glyphs[hit.kind]}</span>
          <span class="library-body"><bdi></bdi><span dir="auto"></span></span>
          <small></small>
        </button>
        <button type="button" class="library-pin">${mark}</button>
      </div>`);
      rowKeys.set(row, hit.key);
      const open = row.querySelector<HTMLButtonElement>(".library-open")!;
      highlight(row.querySelector("bdi")!, hit.title, pattern);
      highlight(row.querySelector(".library-body span")!, hit.excerpt, pattern);
      row.querySelector("small")!.textContent = hit.at === undefined ? "" : hhmm(hit.at);
      open.onclick = () => choose(hit);
      const pin = row.querySelector<HTMLButtonElement>(".library-pin")!;
      const saved = pins.has(hit.key);
      pin.setAttribute("aria-pressed", String(saved));
      pin.setAttribute("aria-label", t("Pin {name}", { name: hit.title }));
      pin.title = saved ? t("Unpin") : t("Pin");
      pin.onclick = () => { pins?.toggle(hit.key); render(); };
      fragment.append(row);
    }
    if (shown.length > limit) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "library-more";
      more.textContent = t("Show more");
      more.onclick = () => {
        const next = limit;
        limit += 40;
        render();
        list.children[next]?.querySelector("button")?.focus();
      };
      fragment.append(more);
    }
    list.replaceChildren(fragment);
    list.scrollTop = reset ? 0 : top;
    if (previous || moreFocused) {
      const target = moreFocused ? list.querySelector<HTMLButtonElement>(".library-more")
        : list.children[position]?.querySelector<HTMLButtonElement>(focused?.matches(".library-pin") ? ".library-pin" : ".library-open");
      (target ?? input).focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
    }
  }

  for (const [id, name] of filters) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.dataset.filter = id;
    chip.textContent = name;
    chip.onclick = () => { filter = id; render(true); };
    chips.append(chip);
  }
  pinned.onclick = () => { onlyPins = !onlyPins; render(true); };
  input.oninput = () => render(true);
  dialog.onkeydown = (e) => {
    if (e.defaultPrevented || composing(e) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    // A native search field consumes the first Escape when it contains text.
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    const buttons = [...list.querySelectorAll<HTMLButtonElement>(".library-open")];
    if (e.target === input && e.key === "Enter") {
      e.preventDefault();
      if (!e.repeat) buttons[0]?.click();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const index = buttons.indexOf(e.target as HTMLButtonElement);
    if (index < 0 && e.target !== input) return;
    e.preventDefault();
    if (index === -1) (e.key === "ArrowDown" ? buttons[0] : buttons.at(-1))?.focus();
    else (buttons[index + (e.key === "ArrowDown" ? 1 : -1)] ?? input).focus();
  };
  dialog.querySelector<HTMLButtonElement>("#library-close")!.onclick = close;
  dialog.oncancel = (e) => { e.preventDefault(); close(); };
  dialog.onclick = (e) => {
    if (e.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) close();
  };
  return {
    close, isOpen: () => dialog.open,
    open(storage: ReturnType<typeof libraryPins>, query = "") {
      pins = storage;
      filter = "all";
      onlyPins = false;
      entries = read();
      input.value = query;
      dialog.showModal();
      render(true);
      input.focus();
    },
    refresh() {
      if (!dialog.open) return;
      clearTimeout(timer);
      timer = setTimeout(() => { entries = read(); render(); }, 120);
    },
  };
}
