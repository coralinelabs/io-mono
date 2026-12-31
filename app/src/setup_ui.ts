// Shared structure for both journeys through setup. Recovery is its own path.
import { t } from "./i18n.ts";
import { composing } from "./ime.ts";
import { ICON } from "./icons.ts";
import { addressOf } from "./target.ts";
import { esc } from "./text.ts";

export type Method = "agent" | "terminal";
type Journey = "install" | "connect";

// The only hint that survives a refresh is which tab was selected. Neither
// copying nor consent can be inferred from storage, even on the same device.
const METHOD = "io-app.setup-method";
export function preferredMethod(journey: Journey = "install"): Method {
  const fallback = journey === "connect" ? "terminal" : "agent";
  try {
    const saved = sessionStorage.getItem(journey === "connect" ? METHOD + ".connect" : METHOD);
    return saved === "agent" || saved === "terminal" ? saved : fallback;
  } catch {
    return fallback;
  }
}

export function rememberMethod(method?: Method, journey: Journey = "install"): void {
  try {
    if (method) sessionStorage.setItem(journey === "connect" ? METHOD + ".connect" : METHOD, method);
    else {
      sessionStorage.removeItem(METHOD);
      sessionStorage.removeItem(METHOD + ".connect");
    }
  } catch { /* setup works with tab storage disabled */ }
}

/** Manual copy is a useful cue only for a full selection of this one item.
 * Let the browser finish copying before hiding a fallback or moving focus. */
export function onFullCopy(node: HTMLElement, copied: () => void): void {
  node.addEventListener("copy", (event) => {
    if (!event.isTrusted) return;
    if (node instanceof HTMLTextAreaElement) {
      if (!node.value || node.selectionStart !== 0 || node.selectionEnd !== node.value.length) return;
    } else {
      const selection = document.getSelection();
      if (!node.textContent || !selection || !node.contains(selection.anchorNode) ||
        !node.contains(selection.focusNode) || selection.toString() !== node.textContent) return;
    }
    setTimeout(() => {
      if (!event.defaultPrevented && node.isConnected && !node.closest("[hidden]")) copied();
    }, 0);
  });
}

export function brand(at: 0 | 1 | 2 | 3 = 0, journey: Journey = "install"): string {
  const steps = journey === "install"
    ? [t("Io address"), t("Recovery key"), t("Install Io")]
    : [t("Io address"), t("Connect this browser"), t("Approve this browser")];
  const label = t("Step {at} of {total}", {at, total:steps.length});
  return `<div class="g-head"><span class="g-brand" aria-hidden="true"><span class="mark">${ICON.mark}</span>Io</span>${
    at ? `<div class="g-steps" role="img" aria-label="${label}, ${steps[at - 1]}" data-label="${label}">${
      steps.map((_, i) => `<span class="${i < at ? "done" : ""}"></span>`).join("")
    }</div>` : ""
  }</div>`;
}

/** Announce each new step without moving focus to an action that signs. */
export function focusTitle(g: HTMLElement): void {
  const title = g.querySelector("h1")!;
  // A previous step may have scrolled to the end on a short screen.
  g.scrollTop = 0;
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
}

export const workspaceLine = (name: string) =>
  `<p><strong class="g-address">${esc(addressOf(name))}</strong></p>`;

/** Only the excerpt is in the collapsed hit target. The full prompt is
 * selectable in the expanded view, with no duplicate first line. */
export function handoffPreview(method: Method, sample = false): string {
  const agent = method === "agent";
  const title = agent ? t("Agent prompt") : t("Terminal command");
  return `<details class="g-read${sample ? " g-sample" : ""}">
    <summary aria-label="${title}"><span class="g-excerpt" aria-hidden="true"></span>
      ${ICON.wide}${ICON.narrow}</summary>
    <pre class="g-handoff" tabindex="0" aria-label="${title}" id="${agent ? "g-text" : "g-cmd"}"></pre>
    ${sample ? `<p class="g-small">${t("Copying adds the encrypted request.")}</p>` : agent
      ? `<button class="s-link" type="button" id="g-file">${ICON.down}${t("Download handoff")}</button>` : ""}
  </details>`;
}

export function bindPreview(g: HTMLElement, method: Method, value: string): void {
  const pre = g.querySelector<HTMLElement>(method === "agent" ? "#g-text" : "#g-cmd")!;
  const details = pre.closest("details")!;
  const summary = details.querySelector("summary")!;
  summary.querySelector(".g-excerpt")!.textContent = value.slice(0, 260).replaceAll("\n\n", "\n");
  pre.textContent = value;
  details.ontoggle = () => { if (details.open) pre.scrollTop = 0; };
  details.onkeydown = (event) => {
    if (composing(event) || event.key !== "Escape" || !details.open) return;
    event.preventDefault();
    details.open = false;
    summary.focus({ preventScroll: true });
  };
}

export function methodTabs(journey: Journey, selected: Method, panels: Record<Method, string>): string {
  const methods: Method[] = journey === "connect" ? ["terminal", "agent"] : ["agent", "terminal"];
  const tab = (w: Method) =>
    `<button type="button" role="tab" class="g-way-b" data-way="${w}" id="g-tab-${w}" aria-controls="g-panel-${w}" aria-selected="${selected === w}" tabindex="${selected === w ? 0 : -1}">
      ${w === "agent" ? ICON.spark + t("With an AI agent") : ICON.term + t("Terminal")}
    </button>`;
  return `<div class="g-ways" role="tablist" aria-label="${journey === "install" ? t("Installation method") : t("Connection method")}">${methods.map(tab).join("")}</div>${
    methods.map((w) => `<div class="g-panel" role="tabpanel" tabindex="0" id="g-panel-${w}" aria-labelledby="g-tab-${w}" data-for="${w}"${selected === w ? "" : " hidden"}>${panels[w]}</div>`).join("")
  }`;
}

export function bindMethods(g: HTMLElement, changed: (method: Method) => void): void {
  const tabs = [...g.querySelectorAll<HTMLButtonElement>("[data-way]")];
  const writing = () => !!g.querySelector('.g-panel button[aria-disabled="true"]');
  for (const b of tabs) {
    b.addEventListener("click", () => {
      if (writing()) {
        tabs.find((tab) => tab.tabIndex === 0)!.focus();
        return;
      }
      if (b.tabIndex === 0) return;
      for (const fold of g.querySelectorAll<HTMLDetailsElement>(".g-read[open]")) fold.open = false;
      const method = b.dataset.way as Method;
      for (const t of tabs) {
        t.setAttribute("aria-selected", String(t === b));
        t.tabIndex = t === b ? 0 : -1;
      }
      for (const panel of g.querySelectorAll<HTMLElement>("[data-for]")) panel.hidden = panel.dataset.for !== method;
      rememberMethod(method, g.querySelector(".g-connect") ? "connect" : "install");
      changed(method);
    });
    b.addEventListener("keydown", (e) => {
      if (composing(e) || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      if (writing()) return;
      const next = e.key === "Home" ? tabs[0] : e.key === "End" ? tabs[1] : tabs.find((tab) => tab !== b)!;
      next.focus();
      next.click();
    });
  }
}
