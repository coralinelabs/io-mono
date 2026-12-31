/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

// Run against the localized markup only. A scenario change cancels the one
// outstanding tick. Browsing files or tabs never advances a pending decision.
(() => {
  const deck = document.querySelector<HTMLElement>(".showcase")!;
  const one = <T extends HTMLElement = HTMLElement>(selector: string) => deck.querySelector<T>(selector)!;
  const all = <T extends HTMLElement = HTMLElement>(selector: string) => [...deck.querySelectorAll<T>(selector)];
  const tabs = all("[role=tab]");
  const scenarios = all("[data-scenario]");
  const prints = all<HTMLImageElement>("[data-print]");
  const zoom = one(".inspect-print");
  const status = one("[role=status]");
  const play = one("[data-play]");
  const pause = one("[data-pause]");
  const step = one("[data-next]");
  const restart = one("[data-restart]");
  const review = one("[data-review]");
  const revise = one("[data-choice=revise]");
  const approve = one("[data-choice=approve]");
  const result = one("[data-result-preview]");
  const title = status.textContent;
  let project = "walk";
  let selected = 0;
  let position = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revised = false;
  let complete = false;

  function press(group: HTMLElement[], selected: HTMLElement) {
    for (const item of group) item.setAttribute("aria-pressed", String(item === selected));
  }

  function show(view: string, focus = false) {
    deck.dataset.view = view;
    for (const panel of all("[data-panel]")) panel.hidden = panel.dataset.panel !== view;
    for (const tab of tabs) {
      const active = tab.dataset.viewPanel === view;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) tab.focus();
    }
    render();
  }

  tabs.forEach((tab, index) => {
    tab.onclick = () => show(tab.dataset.viewPanel!);
    tab.onkeydown = (event) => {
      const next = new Map([
        ["ArrowLeft", index - 1],
        ["ArrowRight", index + 1],
        ["Home", 0],
        ["End", tabs.length - 1],
      ]).get(event.key);
      if (next === undefined) return;
      event.preventDefault();
      show(tabs[(next + tabs.length) % tabs.length].dataset.viewPanel!, true);
    };
  });

  function select(index: number, enlarge: boolean) {
    selected = (index + prints.length) % prints.length;
    prints.forEach((img, i) => {
      img.dataset.position = ["front", "left", "right"][(i - selected + prints.length) % prints.length];
      img.setAttribute("aria-hidden", String(i !== selected));
    });
    for (const label of all("[data-caption-for]")) {
      label.hidden = label.dataset.captionFor !== prints[selected].dataset.print;
    }
    zoom.setAttribute("aria-pressed", String(enlarge));
  }
  const enlarged = () => zoom.getAttribute("aria-pressed") === "true";
  zoom.onclick = () => select(selected, !enlarged());
  one(".back").onclick = () => select(selected - 1, enlarged());
  one(".forward").onclick = () => select(selected + 1, enlarged());

  function openAsset(name: string) {
    for (const item of all("[data-asset]")) item.hidden = item.dataset.asset !== name;
  }
  for (const file of all("[data-file], [data-open], [data-file-preview]")) {
    file.onclick = () => {
      if (file.dataset.open) openAsset(file.dataset.open);
      else select(prints.findIndex((img) => img.dataset.print === (file.dataset.file ?? "poster")), true);
      show("preview", true);
    };
  }

  const tones = all("[data-tone-choice]");
  for (const tone of tones) {
    tone.onclick = () => {
      press(tones, tone);
      const src = prints[0].dataset[tone.dataset.toneChoice!]!;
      for (const img of all<HTMLImageElement>('[data-print="poster"], [data-file="poster"] img, .studio img')) {
        img.src = src;
      }
    };
  }
  const price = one<HTMLInputElement>("#price");
  price.oninput = () => {
    const dollars = price.valueAsNumber / 100;
    one("#amount").textContent = String(dollars);
    one("#price-result").textContent = "$" + dollars.toFixed(2);
  };
  const weeks = all("[data-week]");
  for (const week of weeks) {
    week.onclick = () => {
      press(weeks, week);
      const cells = all(`tbody td:nth-child(${Number(week.dataset.week) + 1})`);
      all<HTMLMeterElement>("meter").forEach((bar, i) => {
        bar.value = Number(cells[i].textContent);
        bar.nextElementSibling!.textContent = cells[i].textContent;
      });
    };
  }

  function steps() {
    return all(`ol[data-project="${project}"] li`);
  }

  function render() {
    const log = steps();
    const idle = !position;
    const waiting = position > log.length && !complete;
    const running = !idle && !waiting && !complete;
    deck.toggleAttribute("data-playing", !!timer);
    for (const node of all("[data-version]")) {
      node.hidden = node.dataset.version !== (revised ? "revised" : "original");
    }
    log.forEach((line, index) => {
      line.hidden = !idle && index >= position;
      line.toggleAttribute("data-current", running && index + 1 === position);
    });
    one(".decision").hidden = !waiting;
    one(".outcome").hidden = !complete;
    revise.setAttribute("aria-pressed", String(revised));
    play.hidden = !idle && !(running && !timer);
    pause.hidden = !timer;
    step.hidden = !running;
    restart.hidden = idle;
    review.hidden = !waiting || deck.dataset.view === "activity";
    result.hidden = !complete || deck.dataset.view === "preview";
    const text = idle
      ? title
      : running
      ? log[position - 1].textContent
      : one(`.${complete ? "outcome" : "decision"} [data-project="${project}"] p:not([hidden])`).textContent;
    // Keep the complete announcement available when the log is in view.
    const progress = one("[data-progress]");
    progress.hidden = idle || deck.dataset.view !== "activity";
    status.classList.toggle("sr", !progress.hidden);
    progress.textContent = running ? `${position} / ${log.length}` : title;
    if (status.textContent !== text) status.textContent = text;
  }

  function stop() {
    clearTimeout(timer);
    timer = undefined;
  }

  function advance(autoplay: boolean) {
    const focused = document.activeElement;
    stop();
    position++;
    const waiting = position > steps().length;
    if (autoplay && !waiting) timer = setTimeout(() => advance(true), 1900);
    render();
    if (waiting && (focused === step || focused === pause)) {
      (review.hidden ? revise : review).focus();
    }
  }

  function reset(scenario: HTMLElement) {
    stop();
    project = scenario.dataset.scenario!;
    position = 0;
    revised = complete = false;
    press(scenarios, scenario);
    for (const node of all("[data-project]")) node.hidden = node.dataset.project !== project;
    select(0, false);
    openAsset(project === "code" ? "diff" : "csv");
    show("preview");
  }
  for (const scenario of scenarios) scenario.onclick = () => reset(scenario);
  restart.onclick = () => {
    reset(one("[data-scenario][aria-pressed=true]"));
    play.focus();
  };
  play.onclick = () => {
    show("activity");
    if (!position) advance(true);
    else {
      timer = setTimeout(() => advance(true), 1900);
      render();
    }
    pause.focus();
  };
  pause.onclick = () => {
    stop();
    render();
    play.focus();
  };
  step.onclick = () => advance(false);
  review.onclick = () => {
    show("activity");
    revise.focus();
  };
  revise.onclick = () => {
    revised = !revised;
    render();
  };
  approve.onclick = () => {
    complete = true;
    render();
    result.focus();
  };
  result.onclick = () => {
    if (project === "walk") select(1, true);
    else openAsset(project === "code" ? "diff" : "memo");
    show("preview", true);
  };
  reset(scenarios[0]);
})();
