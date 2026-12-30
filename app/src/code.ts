import { t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { el, html } from "./page.ts";

/** Copy the whole original file, even when a formatted preview elides a line, shows
 * changes or truncates the document. Never derive file contents from the gutter. */
export function installCodeCopy(tabs: HTMLElement, text: string): HTMLButtonElement {
  const button = el('<button type="button" class="copy-source"></button>') as HTMLButtonElement;
  const feedback = el('<span role="status" class="sr-only"></span>');
  function reset() {
    button.classList.remove("done");
    html(button, ICON.copy);
    button.title = t("Copy code");
    button.setAttribute("aria-label", button.title);
    feedback.textContent = "";
  }
  reset();
  tabs.append(button, feedback);
  let timer: number | undefined;
  button.onclick = async () => {
    let copied = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      copied = false;
    }
    if (!button.isConnected || button.hidden) return;
    if (!copied) {
      tabs.querySelector<HTMLButtonElement>('[data-mode="source"]')?.click();
      const source = tabs.parentElement?.querySelector(".file-source");
      if (source) getSelection()?.selectAllChildren(source);
    }
    clearTimeout(timer);
    button.classList.add("done");
    html(button, copied ? ICON.check : ICON.copy);
    button.title = feedback.textContent = copied ? t("Copied") : t("Copy manually");
    button.setAttribute("aria-label", button.title);
    timer = setTimeout(reset, 2000);
  };
  return button;
}
