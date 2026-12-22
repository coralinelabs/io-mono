// Shared structure for both journeys through setup. Recovery is its own path.
import { ICON } from "./icons.ts";
import { addressOf } from "./target.ts";
import { esc } from "./text.ts";

export type Method = "agent" | "terminal";
type Journey = "install" | "connect";

// The only hint that survives a refresh is which tab was selected. Neither
// copying nor consent can be inferred from storage, even on the same device.
const METHOD = "io-app.setup-method";
export function preferredMethod(): Method {
  try {
    return sessionStorage.getItem(METHOD) === "terminal" ? "terminal" : "agent";
  } catch {
    return "agent";
  }
}

export function rememberMethod(method?: Method): void {
  try {
    if (method) sessionStorage.setItem(METHOD, method);
    else sessionStorage.removeItem(METHOD);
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
    ? ["Io address", "Recovery key", "Install Io"]
    : ["Io address", "Connect this browser", "Approve this browser"];
  const label = `Step ${at} of ${steps.length}`;
  return `<div class="g-head"><span class="mark" aria-hidden="true">${ICON.mark}</span>${
    at ? `<div class="g-steps" role="img" aria-label="${label}, ${steps[at - 1]}" data-label="${label}">${
      steps.map((_, i) => `<span class="${i < at ? "done" : ""}"></span>`).join("")
    }</div>` : ""
  }</div>`;
}

/** Announce each new step without moving focus to an action that signs. */
export function focusTitle(g: HTMLElement): void {
  const title = g.querySelector("h1")!;
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
}

export const workspaceLine = (name: string) =>
  `<p><strong class="g-address">${esc(addressOf(name))}</strong></p>`;

export function methodTabs(journey: Journey, selected: Method, panels: Record<Method, string>): string {
  const methods = ["agent", "terminal"] as const;
  const tab = (w: Method) =>
    `<button type="button" role="tab" class="g-way-b" data-way="${w}" id="g-tab-${w}" aria-controls="g-panel-${w}" aria-selected="${selected === w}" tabindex="${selected === w ? 0 : -1}">
      ${w === "agent" ? ICON.spark + "With an AI agent" : ICON.term + "Terminal"}
    </button>`;
  return `<div class="g-ways" role="tablist" aria-label="${journey === "install" ? "Installation" : "Connection"} method">${methods.map(tab).join("")}</div>${
    methods.map((w) => `<div class="g-panel" role="tabpanel" id="g-panel-${w}" aria-labelledby="g-tab-${w}" data-for="${w}"${selected === w ? "" : " hidden"}>${panels[w]}</div>`).join("")
  }`;
}

export function bindMethods(g: HTMLElement, changed: (method: Method) => void): void {
  const tabs = [...g.querySelectorAll<HTMLButtonElement>("[data-way]")];
  for (const b of tabs) {
    b.addEventListener("click", () => {
      if (b.tabIndex === 0) return;
      const method = b.dataset.way as Method;
      for (const t of tabs) {
        t.setAttribute("aria-selected", String(t === b));
        t.tabIndex = t === b ? 0 : -1;
      }
      for (const panel of g.querySelectorAll<HTMLElement>("[data-for]")) panel.hidden = panel.dataset.for !== method;
      rememberMethod(method);
      changed(method);
    });
    b.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const next = e.key === "Home" ? tabs[0] : e.key === "End" ? tabs[1] : tabs.find((tab) => tab !== b)!;
      next.focus();
      next.click();
    });
  }
}
