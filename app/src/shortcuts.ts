import { t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { composing } from "./ime.ts";
import { el } from "./page.ts";
import { esc } from "./text.ts";

/** A literal question mark respects the active keyboard layout. Never capture typed text or IME candidates. */
export function shortcutsKey(event: KeyboardEvent): boolean {
  if (event.key !== "?" || event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey || composing(event)) return false;
  const target = event.target as HTMLElement | null;
  return !target?.isContentEditable && !target?.closest?.('input,textarea,select,[contenteditable],[role="textbox"],[role="searchbox"]');
}

type Section = [heading: string, rows: [label: string, keys: string][], note?: string];
export function shortcutGroups(mac: boolean): Section[] {
  const mod = mac ? "⌘" : "Ctrl";
  return [
    [t("Navigation"), [
      [t("Command palette"), mod + " K"],
      [t("Keyboard shortcuts"), "?"],
      [t("Move between controls"), "Tab / Shift Tab"],
      [t("Send"), "Enter"],
      [t("New line"), "Shift Enter"],
      [t("Close the current view"), "Esc"],
    ]],
    [t("Search"), [
      [t("Session library"), mod + " Shift F"],
      [t("Find in conversation"), mod + " Shift K"],
      [t("Move through results"), "↑ / ↓"],
      [t("First or last command"), "Home / End"],
      [t("Open a result"), "Enter"],
      [t("Next match"), "Enter"],
      [t("Previous match"), "Shift Enter"],
    ]],
    [t("Workbench"), [
      [t("Switch tabs or previews"), "← / →"],
      [t("First or last tab"), "Home / End"],
      [t("Move between helpers"), "↑ / ↓ / Home / End"],
      [t("Collapse or expand activity"), "← / →"],
      [t("Clear the table filter"), "Esc"],
      [t("Move between JSON nodes"), "↑ / ↓"],
      [t("Fold or unfold a branch"), "← / →"],
    ]],
    [t("Model Studio"), [
      [t("Pan the canvas"), "← ↑ ↓ →"],
      [t("Zoom in or out"), "+ / −"],
      [t("Fit the graph"), "F"],
      [t("Reset zoom"), "0"],
      [t("Close the inspector"), "Esc"],
    ]],
    [t("Split view"), [
      [t("Resize at the divider"), "← / →"],
      [t("Minimum or maximum width"), "Home / End"],
      [t("Reset width"), "Enter"],
    ]],
    [t("Decisions"), [
      [t("Focus another option"), "← ↑ ↓ →"],
      [t("First or last option"), "Home / End"],
      [t("Activate the focused choice"), "Enter / Space"],
    ], t("Wait half a second after focusing a choice.")],
  ];
}

export function createShortcuts() {
  const groups = shortcutGroups(navigator.platform.startsWith("Mac"));
  const keys = (pattern: string) => pattern.split(" ").map((key) => key === "/" ? "/" : `<kbd>${esc(key)}</kbd>`).join(" ");
  const dialog = el(`<dialog id="shortcuts" aria-labelledby="shortcuts-title">
    <header><h2 id="shortcuts-title">${esc(t("Keyboard shortcuts"))}</h2>
      <button type="button" id="shortcuts-close" aria-label="${esc(t("Close"))}" autofocus>${ICON.x}</button>
    </header>
    <div id="shortcuts-list" tabindex="0" role="region" aria-labelledby="shortcuts-title">
      ${groups.map(([title, rows, note]) => `<section class="shortcut-group"><h3>${esc(title)}</h3>
        <dl>${rows.map(([label, pattern]) => `<div class="shortcut-row"><dt>${esc(label)}</dt><dd>${keys(pattern)}</dd></div>`).join("")}</dl>
        ${note ? `<p>${esc(note)}</p>` : ""}
      </section>`).join("")}
    </div>
  </dialog>`) as HTMLDialogElement;
  document.body.append(dialog);
  const list = dialog.querySelector<HTMLElement>("#shortcuts-list")!;
  // Native modal dismissal restores the control that opened the sheet, including after a palette handoff.
  const close = () => dialog.close();
  dialog.querySelector<HTMLButtonElement>("#shortcuts-close")!.onclick = close;
  dialog.onclick = (event) => {
    if (event.target !== dialog) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) close();
  };
  return {
    open() {
      if (dialog.open) return;
      dialog.showModal();
      list.scrollTop = 0;
    },
    close,
    isOpen: () => dialog.open,
  };
}
