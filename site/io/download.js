// Browser recommendations and clipboard feedback come from site.js.
// Without scripting all four guides remain readable and selectable.
(() => {
  const downloads = document.querySelector(".downloads");
  const list = downloads.querySelector(".platforms");
  const tabs = [...list.querySelectorAll("[role=tab]")];
  const guide = (tab) => document.getElementById(tab.getAttribute("aria-controls"));
  const target = () => tabs.find((tab) => "#" + guide(tab).id === location.hash);

  function select(selected) {
    for (const tab of tabs) {
      const panel = guide(tab);
      const active = selected === tab;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", tab.id);
      panel.tabIndex = 0;
      panel.hidden = !active;
    }
    downloads.querySelector(".verification").hidden = guide(selected).id === "browser";
  }

  function choose(tab) {
    select(tab);
    tab.focus();
    // Keep deep links consistent across language switches.
    history.replaceState(history.state, "", "#" + guide(tab).id);
  }

  for (const [i, tab] of tabs.entries()) {
    tab.addEventListener("click", () => choose(tab));
    tab.addEventListener("keydown", (event) => {
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      choose(tabs[(next + tabs.length) % tabs.length]);
    });
  }

  const browser = document.getElementById("tab-browser");
  downloads.querySelector('a[href="#browser"]').addEventListener("click", (event) => {
    event.preventDefault();
    choose(browser);
    list.scrollIntoView({ block: "nearest" });
  });
  const detected = { apple: "macos", windows: "windows", linux: "linux" }[downloads.dataset.os] || "browser";
  select(target() || document.getElementById("tab-" + detected));
  list.hidden = false;
  addEventListener("hashchange", () => {
    const tab = target();
    if (tab) {
      select(tab);
      list.scrollIntoView();
    }
  });
})();
