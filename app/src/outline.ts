import { locale, t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { el } from "./page.ts";

// Keep the rendered elements as targets. Repeated headings need no IDs, and
// headings in examples, quotations and fenced code are not report sections.
export function outlineEntries<H extends Pick<HTMLElement, "tagName" | "textContent">>(blocks: Iterable<H>) {
  const entries: { heading: H; label: string }[] = [];
  for (const heading of blocks) {
    if (!/^H[1-6]$/.test(heading.tagName)) continue;
    const title = heading.textContent?.trim().replace(/\s+/gu, " ");
    if (!title) continue;
    const depth = Number(heading.tagName.slice(1)) - 1;
    const indent = "\u2002".repeat(depth);
    const words = Array.from(title);
    const text = words.length > 100 ? words.slice(0, 99).join("") + "…" : title;
    entries.push({ heading, label: indent + (entries.length + 1) + " · " + text });
  }
  return entries.length > 1 ? entries : [];
}

export function installOutline(body: HTMLElement): void {
  const doc = body.querySelector<HTMLElement>(":scope > .doc:not(.csv)");
  if (!doc || body.querySelector(".markdown-outline")) return;
  const entries = outlineEntries(doc.querySelectorAll<HTMLElement>(":scope > :is(h1,h2,h3,h4,h5,h6)"));
  if (!entries.length) return;

  const strip = el(`<label class="markdown-outline">${ICON.steps}<select></select></label>`);
  const picker = strip.querySelector("select")!;
  const name = t("Jump to section");
  picker.setAttribute("aria-label", name);
  const prompt = new Option(name + " · " + entries.length.toLocaleString(locale), "", true, true);
  prompt.disabled = true;
  const choices = document.createDocumentFragment();
  choices.append(prompt);
  for (const [index, { label }] of entries.entries()) choices.append(new Option(label, String(index)));
  picker.append(choices);
  picker.onchange = () => {
    const target = entries[picker.selectedIndex - 1]?.heading;
    if (!target) return;
    picker.selectedIndex = 0; // Allow returning to the same section after scrolling.
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start", inline: "nearest" });
  };
  doc.before(strip);
}
