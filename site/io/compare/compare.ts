/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

// All three comparisons remain readable when scripts are off.
(() => {
  const list = document.querySelector<HTMLElement>(".compare-tabs")!;
  const tabs = [...list.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  const panels = tabs.map((tab) => document.getElementById(tab.getAttribute("aria-controls")!)!);

  function activate(current: number) {
    tabs.forEach((tab, i) => {
      const selected = i === current;
      tab.tabIndex = selected ? 0 : -1;
      tab.setAttribute("aria-selected", String(selected));
      panels[i].hidden = !selected;
    });
  }

  tabs.forEach((tab, i) => {
    panels[i].tabIndex = 0;
    tab.onclick = () => activate(i);
    tab.onkeydown = (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const index = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (index === undefined) return;
      event.preventDefault();
      const next = (index + tabs.length) % tabs.length;
      activate(next);
      tabs[next].focus();
    };
  });
  activate(0);
  list.hidden = false;
})();
