/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

// Without JS all four moments read in order. With JS, keep their boxes in
// the same grid cell so the largest translation determines the stage size.
(() => {
  const story = document.querySelector<HTMLElement>("#day-with-cora")!;
  const tabs = [...story.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  const panels = tabs.map((tab) => document.getElementById(tab.getAttribute("aria-controls")!)!);
  const approve = story.querySelector<HTMLButtonElement>("[data-day-approve]")!;
  let current = 0;

  function show(index: number, focus = true) {
    current = (index + tabs.length) % tabs.length;
    story.dataset.beat = panels[current].id;
    tabs.forEach((tab, i) => {
      const active = i === current;
      tab.tabIndex = active ? 0 : -1;
      tab.setAttribute("aria-selected", String(active));
      panels[i].inert = !active;
      panels[i].tabIndex = active ? 0 : -1;
    });
    if (focus) tabs[current].focus();
  }

  tabs.forEach((tab, i) => tab.onclick = () => show(i));
  story.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const focused = tabs.findIndex((tab) => tab === event.target);
    const start = focused === -1 ? current : focused;
    switch (event.key) {
      case "ArrowLeft":
        show(start - 1);
        break;
      case "ArrowRight":
        show(start + 1);
        break;
      case "Home":
        show(0);
        break;
      case "End":
        show(tabs.length - 1);
        break;
      default:
        return;
    }
    event.preventDefault();
  });

  approve.onclick = () => show(current + 1);
  approve.disabled = false;
  story.querySelector<HTMLElement>("[role=tablist]")!.hidden = false;
  show(0, false);
})();
