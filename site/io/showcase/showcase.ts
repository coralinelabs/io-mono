/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

// Every preview is local markup. Switching devices or palettes leaves the
// selected file, question and helper in place.
(() => {
  const gallery = document.querySelector<HTMLElement>(".surfaces")!;
  const stage = gallery.querySelector<HTMLElement>(".surface-stage")!;
  const nav = gallery.querySelector<HTMLElement>(".surface-list")!;
  const target = (button: HTMLElement) => document.getElementById(button.getAttribute("aria-controls")!)!;
  const buttons = (parent: Element) => [...parent.querySelectorAll("button")];

  for (const group of gallery.querySelectorAll<HTMLElement>('[role="group"]')) {
    const items = buttons(group);
    group.hidden = false;
    for (const button of items) {
      button.disabled = false;
      button.onclick = () => {
        for (const item of items) {
          item.setAttribute("aria-pressed", String(item === button));
          if (item.hasAttribute("aria-controls")) target(item).hidden = item !== button;
        }
        if (button.dataset.theme) stage.dataset.scheme = button.dataset.theme;
        if (button.dataset.device) stage.dataset.viewport = button.dataset.device;
      };
      if (button.hasAttribute("aria-controls")) target(button).setAttribute("aria-live", "polite");
    }
    items[0].click();
  }

  const tabs = buttons(nav);
  function select(tab: HTMLButtonElement, focus: boolean) {
    for (const item of tabs) {
      const active = item === tab;
      item.tabIndex = active ? 0 : -1;
      item.setAttribute("aria-selected", String(active));
      const panel = target(item);
      panel.hidden = !active;
      panel.tabIndex = 0;
    }
    if (focus) tab.focus({ preventScroll: true });
  }
  tabs.forEach((tab, i) => {
    tab.onclick = () => select(tab, true);
    tab.onkeydown = (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const index = new Map([
        ["ArrowRight", i + 1],
        ["ArrowLeft", i - 1],
        ["Home", 0],
        ["End", tabs.length - 1],
      ]).get(event.key);
      if (index === undefined) return;
      event.preventDefault();
      select(tabs[(index + tabs.length) % tabs.length], true);
    };
  });
  const open = () => select(tabs.find((tab) => target(tab).id === location.hash.slice(1)) ?? tabs[0], false);
  addEventListener("hashchange", () => {
    if (location.hash !== "#main") open();
  });
  open();
  gallery.querySelector<HTMLElement>(".surface-tools")!.hidden = false;
  nav.hidden = false;
})();
