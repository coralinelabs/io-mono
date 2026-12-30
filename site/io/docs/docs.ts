/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

// The page ships as a single, readable handbook. Build the index directly from
// its translated headings, paragraphs and commands before adding controls.
(() => {
  const docs = document.querySelector<HTMLElement>(".docs")!;
  const nav = docs.querySelector<HTMLElement>(".docs-nav")!;
  const menu = nav.querySelector<HTMLElement>("#docs-menu")!;
  const toggle = nav.querySelector<HTMLButtonElement>(".docs-toggle")!;
  const search = menu.querySelector<HTMLInputElement>("#docs-search")!;
  const empty = menu.querySelector<HTMLElement>(".docs-empty")!;
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  search.after(status);
  const label = (name: string) => docs.querySelector<HTMLElement>(`.docs-labels [data-${name}]`)!.textContent;
  const normalize = (text: string) => text.normalize("NFKC").toLocaleLowerCase(document.documentElement.lang);
  const guides = [...menu.querySelectorAll<HTMLAnchorElement>("ol > li > a")].map((link, i) => {
    const article = document.getElementById(link.hash.slice(1))!;
    const row = link.closest("li")!;
    row.value = i + 1;
    const list = document.createElement("ul");
    row.append(list);
    const title = article.querySelector("h2")!.textContent;
    const sections = [...article.querySelectorAll("section")].map((section) => {
      const row = document.createElement("li");
      const link = document.createElement("a");
      link.href = "#" + section.id;
      link.textContent = section.querySelector("h3")!.textContent;
      row.append(link);
      list.append(row);
      return { row, link, section, text: normalize(title + " " + section.textContent) };
    });
    const text = normalize([link.textContent, title, article.querySelector("p")!.textContent].join(" "));
    return { article, row, link, text, sections };
  });

  // Keep article links as context for individual matching sections. Enter
  // from search follows the first direct match, even when it is a subheading.
  let first: HTMLAnchorElement | undefined;
  function filter() {
    const terms = normalize(search.value).split(/\s+/).filter(Boolean);
    const matches = (text: string) => terms.every((term) => text.includes(term));
    const hits: HTMLAnchorElement[] = [];
    for (const guide of guides) {
      const before = hits.length;
      if (matches(guide.text)) hits.push(guide.link);
      for (const item of guide.sections) {
        item.row.hidden = terms.length ? !matches(item.text) : guide.article.hidden;
        if (!item.row.hidden) hits.push(item.link);
      }
      guide.row.hidden = before === hits.length;
    }
    first = hits[0];
    empty.hidden = hits.length > 0;
    status.textContent = !terms.length ? "" : hits.length ? label("matches") + " · " + hits.length : empty.textContent;
    status.className = hits.length ? "docs-count" : "sr";
    menu.querySelector("nav")!.scrollTop = 0;
  }

  const searchLabel = menu.querySelector("label")!;
  searchLabel.className = "sr";
  searchLabel.hidden = false;
  search.hidden = false;
  search.oninput = filter;
  search.onkeydown = (event) => {
    if (event.isComposing) return;
    if (event.key === "Enter" && search.value.trim()) first?.click();
    if (event.key === "ArrowDown" && first) {
      event.preventDefault();
      first.focus();
    }
  };

  const mobile = matchMedia("(max-width: 800px)");
  function drawer(open: boolean) {
    toggle.hidden = !mobile.matches;
    toggle.setAttribute("aria-expanded", String(open));
    menu.hidden = mobile.matches && !open;
    if (open) nav.scrollIntoView({ block: "start", behavior: "instant" });
  }
  drawer(false);
  mobile.onchange = () => drawer(false);
  toggle.onclick = () => drawer(!!menu.hidden);
  nav.onkeydown = (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    if (search.value) {
      event.preventDefault();
      search.value = "";
      filter();
      search.focus();
    } else if (mobile.matches) {
      drawer(false);
      toggle.focus();
    }
  };
  function closeOutside(event: Event) {
    if (mobile.matches && !menu.hidden && !nav.contains(event.target as Node)) drawer(false);
  }
  document.addEventListener("pointerdown", closeOutside);
  document.addEventListener("focusin", closeOutside);

  for (const [i, guide] of guides.entries()) {
    const pager = document.createElement("div");
    pager.className = "docs-pager";
    for (const rel of ["prev", "next"]) {
      const adjacent = guides[i + (rel === "prev" ? -1 : 1)];
      if (!adjacent) continue;
      const link = document.createElement("a");
      link.rel = rel;
      link.href = adjacent.link.hash;
      const hint = document.createElement("span");
      hint.textContent = label(rel);
      link.append(hint, adjacent.link.textContent);
      pager.append(link);
    }
    guide.article.append(pager);
  }

  // Normal fragment links preserve history, language changes and deep links.
  function show() {
    const id = location.hash.slice(1);
    const destination = id ? document.getElementById(id) : null;
    const target = destination?.closest(".docs-reader :is(article, section)") ?? null;
    const active = guides.find((guide) => guide.article.contains(target)) ?? guides[0];
    for (const guide of guides) {
      guide.article.hidden = guide !== active;
      guide.link.removeAttribute("aria-current");
      for (const item of guide.sections) {
        if (item.section === target) item.link.setAttribute("aria-current", "location");
        else item.link.removeAttribute("aria-current");
      }
    }
    active.link.setAttribute("aria-current", "page");
    drawer(false);
    search.value = "";
    filter();
    if (target) {
      const heading = target.querySelector<HTMLElement>("h2,h3")!;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      target.scrollIntoView({ behavior: "instant" });
    }
  }
  // Re-selecting the same search result does not fire a hashchange.
  menu.onclick = (event) => {
    const link = (event.target as Element).closest("a");
    if (link?.hash === location.hash && !event.ctrlKey && !event.metaKey && !event.shiftKey) show();
  };
  addEventListener("hashchange", () => {
    if (location.hash !== "#main") show();
  });

  for (const [i, code] of docs.querySelectorAll("pre > code").entries()) {
    const pre = code.parentElement!;
    const block = document.createElement("div");
    block.className = "docs-command";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "docs-copy btn";
    copy.textContent = label("copy");
    code.id = "docs-code-" + i;
    copy.setAttribute("aria-describedby", code.id);
    const feedback = document.createElement("span");
    feedback.className = "sr";
    feedback.setAttribute("role", "status");
    pre.replaceWith(block);
    block.append(pre, copy, feedback);
    let timer: ReturnType<typeof setTimeout>;
    copy.onclick = async () => {
      clearTimeout(timer);
      try {
        await navigator.clipboard.writeText(code.textContent);
        feedback.textContent = label("copied");
        feedback.className = "sr";
        copy.textContent = label("copied");
        timer = setTimeout(() => {
          copy.textContent = label("copy");
          feedback.textContent = "";
        }, 2200);
      } catch {
        getSelection()?.selectAllChildren(code);
        copy.textContent = label("copy");
        feedback.className = "";
        feedback.textContent = label("failed");
      }
    };
  }
  show();
})();
