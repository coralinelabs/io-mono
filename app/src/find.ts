// Find only in the messages this tab already has. No index is persisted, and searching
// never replaces nodes in the transcript (including controls waiting for a press).
import { t } from "./i18n.ts";
import { composing } from "./ime.ts";
import { $ } from "./page.ts";

// Holding a result pauses the conversation's automatic scrolling, just like reviewing a card.
export let reviewing = false;

interface Match {
  message: HTMLElement;
  body: Element;
  at: number;
}

// Translate the offset in textContent back to the rendered words, including across inline markup.
function words({ body, at }: Match, length: number): Range | undefined {
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT), range = document.createRange();
  let end = at + length;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const size = (node as Text).length;
    if (at >= 0 && at < size) range.setStart(node, at);
    if (end <= size) {
      range.setEnd(node, end);
      return range;
    }
    at -= size;
    end -= size;
  }
}

export function initFind(): void {
  const toggle = $("find-toggle"), box = $("finder"), query = $<HTMLInputElement>("query");
  const count = $("count"), before = $<HTMLButtonElement>("previous"), after = $<HTMLButtonElement>("next");
  toggle.setAttribute("aria-label", t("Find in conversation"));
  toggle.title = t("Find in conversation (Ctrl / ⌘ K)");
  query.placeholder = t("Find a message");
  query.setAttribute("aria-label", query.placeholder);
  before.setAttribute("aria-label", t("Previous result"));
  after.setAttribute("aria-label", t("Next result"));
  $("end-find").setAttribute("aria-label", t("Close search"));
  const column = $("column"), scroller = $("scroller");
  let matches: Match[] = [], current = -1, pending = 0;
  const changes = new MutationObserver(() => pending ||= setTimeout(() => find(true), 120));

  function select(index: number, move = true): void {
    matches[current]?.message.classList.remove("found");
    before.disabled = after.disabled = matches.length < 2;
    current = matches.length ? (index + matches.length) % matches.length : -1;
    const label = current >= 0 ? `${current + 1} / ${matches.length}` : query.value.trim() ? t("No results") : "";
    if (label !== count.textContent) count.textContent = label;
    const hit = matches[current];
    reviewing = !!hit;
    CSS.highlights?.delete("io-find");
    if (!hit) return;
    hit.message.classList.add("found");
    const range = words(hit, query.value.trim().length);
    if (range && CSS.highlights) CSS.highlights.set("io-find", new Highlight(range));
    if (!move) return;
    const rect = range?.getClientRects()[0] ?? hit.message.getBoundingClientRect();
    const top = box.getBoundingClientRect().bottom + 12, bottom = $("dock").getBoundingClientRect().top - 40;
    scroller.scrollTop += rect.top + rect.height / 2 - (top + bottom) / 2;
  }

  function find(refresh = false): void {
    clearTimeout(pending);
    pending = 0;
    changes.disconnect();
    const old = matches[current]?.message;
    old?.classList.remove("found");
    matches = [];
    const term = query.value.trim();
    if (term) {
      const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
      for (const message of column.querySelectorAll<HTMLElement>(".b:not(.work-only), .cmd-said")) {
        const body = message.querySelector(".say, .said-io, :scope > p") ?? message;
        const at = body.textContent.search(pattern);
        if (at >= 0) matches.push({ message, body, at });
      }
      changes.observe(column, { childList: true, characterData: true, subtree: true });
    }
    // A streaming reply may become a stored message, replacing its node. Keep the reader's place.
    const same = refresh && old ? matches.findIndex((m) => m.message === old) : -1;
    const index = same >= 0 ? same : refresh && old ? Math.min(current, matches.length - 1) : matches.length - 1;
    select(index, !refresh || !old);
  }

  function close(): void {
    box.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    query.value = "";
    find();
  }

  function open(): void {
    if (toggle.hidden || !toggle.getClientRects().length || $("chat").inert || !$("gate").hidden) return;
    toggle.setAttribute("aria-expanded", "true");
    box.hidden = false;
    query.focus();
    query.select();
  }

  function step(by: number): void {
    if (pending) find(true);
    select(current + by);
  }

  toggle.addEventListener("click", () => box.hidden ? open() : close());
  query.addEventListener("input", () => find());
  before.addEventListener("click", () => step(-1));
  after.addEventListener("click", () => step(1));
  $("end-find").addEventListener("click", () => (close(), toggle.focus()));
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || composing(e) || !!document.querySelector("dialog[open]")) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !toggle.hidden && $("gate").hidden &&
      !$("chat").inert && (!$("island").contains(e.target as Node) || e.target === toggle || e.target === $("ihead"))) {
      e.preventDefault();
      open();
    } else if (!box.hidden && !$("chat").inert && e.key === "Escape") {
      e.preventDefault();
      close();
      toggle.focus();
    } else if (e.target === query && e.key === "Enter") {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
    }
  }, true);
  document.addEventListener("pointerdown", (e) => {
    const target = e.target as Element;
    if (box.hidden || box.contains(target) || toggle.contains(target)) return;
    if (scroller.contains(target) && !target.closest("button, a, input, textarea")) return;
    close();
  });
  $("composer").addEventListener("focusin", () => !box.hidden && close());
  new MutationObserver(() => {
    if (!box.hidden && (toggle.hidden || !$("gate").hidden)) close();
  }).observe($("app"), { attributes: true, attributeFilter: ["hidden"], subtree: true });
}
