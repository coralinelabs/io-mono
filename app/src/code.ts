import { t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { el, html } from "./page.ts";

/** Copy the full file or the full change list, independent of preview truncation and pagination. */
export function installPreviewCopy(tabs: HTMLElement, text: string, changes: () => string) {
  let diff = false, revision = 0;
  const button = el('<button type="button" class="copy-source"></button>') as HTMLButtonElement;
  const feedback = el('<span role="status" class="sr-only"></span>');
  function reset() {
    button.classList.remove("done");
    html(button, ICON.copy);
    button.title = diff ? t("Copy changes") : t("Copy file contents");
    button.setAttribute("aria-label", button.title);
    feedback.textContent = "";
  }
  reset();
  tabs.append(button, feedback);
  let timer: number | undefined;
  button.onclick = async () => {
    const request = ++revision;
    let copied = true;
    try {
      await navigator.clipboard.writeText(diff ? changes() : text);
    } catch {
      copied = false;
    }
    if (!button.isConnected || revision !== request) return;
    if (!copied && !diff) {
      tabs.querySelector<HTMLButtonElement>('[data-mode="source"]')?.click();
      const source = tabs.parentElement?.querySelector(".file-source");
      if (source) getSelection()?.selectAllChildren(source);
    }
    clearTimeout(timer);
    button.classList.add("done");
    html(button, copied ? ICON.check : ICON.copy);
    button.title = feedback.textContent = copied ? t("Copied") : diff ? t("Couldn’t copy to the clipboard.") : t("Copy manually");
    button.setAttribute("aria-label", button.title);
    timer = setTimeout(reset, 2000);
  };
  return (showChanges: boolean) => {
    revision++;
    diff = showChanges;
    clearTimeout(timer);
    reset();
  };
}
