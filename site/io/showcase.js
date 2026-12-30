// A self-contained example. No prompts, decisions or drafts go to the network.
(() => {
  const deck = document.querySelector(".showcase");
  const one = (selector) => deck.querySelector(selector);
  const all = (selector) => [...deck.querySelectorAll(selector)];
  const prints = all("[data-print]");
  const tabs = one(".work-tabs");
  const viewButtons = all("[data-view-panel]");
  let selected = 0;

  function select(index) {
    selected = (index + prints.length) % prints.length;
    prints.forEach((img, i) => {
      const position = ["front", "left", "right"][(i - selected + prints.length) % prints.length];
      img.dataset.position = position;
      img.setAttribute("aria-hidden", String(i !== selected));
    });
    for (const label of all("[data-caption-for]")) {
      label.hidden = label.dataset.captionFor !== prints[selected].dataset.print;
    }
  }

  function show(view, focus = false) {
    const bench = ["preview", "activity", "files"].includes(view);
    if (view === "studio") select(0);
    deck.dataset.view = view;
    tabs.hidden = !bench;
    for (const panel of all("[data-panel]")) panel.hidden = !panel.dataset.panel.split(" ").includes(view);
    for (const button of viewButtons) {
      const target = button.dataset.viewPanel;
      if (button.closest(".deck-foot")) button.hidden = target === view;
      else if (button.hasAttribute("aria-pressed")) button.setAttribute("aria-pressed", String(target === view));
    }
    one(".inspect-print").hidden = view !== "today";
    for (const step of all(".step")) step.hidden = view === "studio";
    if (focus) one('[aria-pressed="true"][data-view-panel]').focus({ preventScroll: true });
  }

  one(".back").onclick = () => select(selected - 1);
  one(".forward").onclick = () => select(selected + 1);
  one(".inspect-print").onclick = () => show("preview", true);
  for (const button of viewButtons) {
    button.onclick = () => show(button.dataset.viewPanel, !button.hasAttribute("aria-pressed"));
  }
  for (const file of all("[data-file]")) {
    file.onclick = () => {
      select(prints.findIndex((img) => img.dataset.print === file.dataset.file));
      show("preview", true);
    };
  }
  for (const button of all("[data-tone-choice]")) {
    button.onclick = () => {
      for (const option of all("[data-tone-choice]")) option.setAttribute("aria-pressed", String(option === button));
      const url = prints[0].dataset[button.dataset.toneChoice];
      prints[0].src = one('[data-file="poster"] img').src = url;
    };
  }
  for (const button of all("[data-choice]")) {
    button.onclick = () => {
      const result = button.dataset.choice;
      for (const item of all("[data-outcome]")) item.hidden = item.dataset.outcome !== result;
      const again = one('[data-choice="pending"]');
      again.hidden = result === "pending";
      (again.hidden ? one('[data-choice="private"]') : again).focus({ preventScroll: true });
    };
  }
  select(0);
  show("today");
})();
