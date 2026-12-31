import { t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { composing } from "./ime.ts";
import { el } from "./page.ts";
import { type PaletteItem, stepPalette } from "./palette_search.ts";
import { esc } from "./text.ts";

const glyphs: Record<string, string> = {
  chat: ICON.steps, preview: ICON.book, activity: ICON.watch, files: ICON.project, studio: ICON.team,
  shortcuts: ICON.keys, island: ICON.wide, library: ICON.book, find: ICON.search, dark: ICON.globe, light: ICON.gear, system: ICON.device,
  file: ICON.file, turn: ICON.steps, decision: ICON.ask,
};

/** Keep focus on the field while the active option changes. Only choosing an item leaves the dialog. */
export function createPalette(search: (query: string) => PaletteItem[], run: (item: PaletteItem) => void, library: (query: string) => void) {
  const dialog = el(`<dialog id="palette" aria-label="${esc(t("Command palette"))}">
    <header>
      <span aria-hidden="true">${ICON.search}</span>
      <input id="palette-input" maxlength="180" type="text" role="combobox" aria-autocomplete="list" aria-controls="palette-results"
        aria-expanded="true" autofocus autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go">
      <button id="palette-library" type="button" hidden aria-label="${esc(t("Search in session library"))}" title="${esc(t("Search in session library"))}">${ICON.book}</button>
      <button id="palette-close" type="button" aria-label="${esc(t("Close"))}">${ICON.x}</button>
    </header>
    <div id="palette-results" role="listbox" aria-label="${esc(t("Command palette"))}"></div>
    <p id="palette-empty" role="status" hidden>${esc(t("No results"))}</p>
    <footer aria-hidden="true">
      <span><kbd>↑ ↓</kbd> ${esc(t("Navigate"))}</span>
      <span><kbd>↵</kbd> ${esc(t("Choose"))}</span>
      <span><kbd>Esc</kbd> ${esc(t("Close"))}</span>
    </footer>
  </dialog>`) as HTMLDialogElement;
  document.body.append(dialog);
  const input = dialog.querySelector("input")!;
  input.placeholder = t("Search commands, messages and files");
  input.setAttribute("aria-label", input.placeholder);
  const more = dialog.querySelector<HTMLButtonElement>("#palette-library")!;
  const list = dialog.querySelector<HTMLElement>("#palette-results")!;
  const empty = dialog.querySelector<HTMLElement>("#palette-empty")!;
  let items: PaletteItem[] = [], active = -1;
  const options: HTMLElement[] = [];

  function select(index: number, scroll = true) {
    options[active]?.setAttribute("aria-selected", "false");
    active = options.length ? index : -1;
    const row = options[active];
    if (!row) return input.removeAttribute("aria-activedescendant");
    row.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", row.id);
    if (scroll) {
      if (active === 0) list.scrollTop = 0;
      else row.scrollIntoView({ block: "nearest" });
    }
  }

  function draw(keepSelection = false) {
    more.hidden = !input.value.trim();
    const last = items;
    items = search(input.value);
    // Background activity may refresh the workspace during navigation. Preserve
    // the user's scroll position and screen reader cursor when the rows match.
    if (keepSelection && items.length === last.length && items.every((item, i) =>
      item.id === last[i].id && item.group === last[i].group && item.label === last[i].label &&
      item.detail === last[i].detail && item.shortcut === last[i].shortcut
    )) return;
    const previous = keepSelection ? last[active]?.id : undefined;
    options.length = 0;
    const results = document.createDocumentFragment();
    let group: HTMLElement | undefined;
    for (const [index, item] of items.entries()) {
      if (!group || items[index - 1].group !== item.group) {
        group = document.createElement("div");
        group.setAttribute("role", "group");
        const title = document.createElement("div");
        title.className = "palette-group";
        title.id = "palette-group-" + index;
        title.textContent = item.group;
        group.setAttribute("aria-labelledby", title.id);
        group.append(title);
        results.append(group);
      }
      // Labels, paths, snippets and shortcuts are all plain text, never markup.
      const option = document.createElement("div");
      option.id = "palette-option-" + index;
      option.className = "palette-item";
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      const text = document.createElement("span"), label = document.createElement("span");
      text.className = "palette-text";
      label.className = "palette-label";
      label.textContent = item.label;
      text.append(label);
      if (item.detail) {
        const detail = document.createElement("span");
        detail.className = "palette-detail";
        detail.textContent = item.detail;
        text.append(detail);
      }
      const kind = item.id.split(":", 1)[0];
      const glyph = Object.hasOwn(glyphs, kind) ? glyphs[kind] : undefined;
      if (glyph) option.append(el(`<span aria-hidden="true">${glyph}</span>`));
      option.append(text);
      if (item.shortcut) {
        const shortcut = document.createElement("kbd");
        shortcut.textContent = item.shortcut;
        option.append(shortcut);
      }
      option.onpointermove = (e) => {
        if (e.pointerType === "mouse" && index !== active) select(index, false);
      };
      option.onmousedown = (e) => e.preventDefault();
      option.onclick = () => choose(items[index]);
      options.push(option);
      group.append(option);
    }
    list.replaceChildren(results);
    empty.hidden = items.length !== 0;
    select(previous === undefined ? 0 : Math.max(0, items.findIndex((item) => item.id === previous)));
  }

  function open() {
    if (!dialog.open) {
      input.placeholder = innerWidth < 600 ? t("Search") : t("Search commands, messages and files");
      dialog.showModal();
      draw();
    }
    input.focus({ preventScroll: true });
    input.select();
  }

  function close() {
    if (!dialog.open) return;
    dialog.close(); // Native modal dismissal restores focus before a command picks its destination.
    input.value = "";
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren();
    items = [];
    options.length = 0;
    active = -1;
  }

  function choose(item: PaletteItem) {
    close();
    run(item);
  }

  input.oninput = () => draw();
  input.onkeydown = (e) => {
    if (composing(e) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === "Enter") {
      if (!e.repeat && items[active]) choose(items[active]);
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      select(stepPalette(active, items.length, e.key));
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  more.onclick = () => {
    const text = input.value;
    close();
    library(text);
  };
  dialog.querySelector<HTMLButtonElement>("#palette-close")!.onclick = close;
  dialog.oncancel = (e) => {
    e.preventDefault();
    close();
  };
  dialog.onclick = (e) => {
    if (e.target !== dialog) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (e.clientX < left || e.clientX > right || e.clientY < top || e.clientY > bottom) close();
  };
  return { open, close, refresh: () => { if (dialog.open) draw(true); }, isOpen: () => dialog.open };
}
