// The opener (SPEC §16): the extension's content script on the app's web address, run at the document's start, before
// anything of that page runs. It reads nothing of the page but its address. Where that is the app's (`/app` or
// `/app/`), it empties the page and sends the background one message that says nothing: the background goes by the
// address the browser reports, and takes the tab to the extension's own page. Anywhere else that the manifest's
// pattern matches (`/application`, `/app/x`), it does nothing and the page shows as it was served.
// The page is emptied by opening the document anew. A document that is stopped at this point (window.stop) is never
// drawn by the browser afterwards; one that is opened anew is, and nothing of what was served runs either way (shown
// in Chrome 158). Firefox was not tried: where a browser will not open the document for a content script, the load is
// stopped instead.
// Back from the extension's page lands on this address again, and a browser may bring the page back as it was left
// (emptied), without running this script anew: it is told when a page is shown that way, and sends its message again,
// so that the address leads forward as it does when it is loaded.
// A pairing link in the address's fragment is the background's to read, from the address the browser reports; once
// the message is out, the fragment is taken out of this page's address, so that the link stays in no entry of the
// tab's history (a step back is then no second question).
// A tab that was open at the address before the extension came is led too where the browser runs this script there
// at once (Firefox does; Chromium runs it only at the next load of that tab).
import { appAddress, appLanguage, type Site } from "./address.ts";
import { api } from "./browser.ts";

/** Put before this script by the build. */
declare const __IO_OPENER__: Site;

if (appAddress(location.href, __IO_OPENER__) !== undefined) {
  try {
    document.open();
    document.write("<!doctype html><html><head></head><body></body></html>");
    document.close();
  } catch {
    stop();
  }
  // There is no acknowledgement from the background. If navigation did not happen,
  // leave an accessible retry action without printing the address or any of its fields.
  let waiting: ReturnType<typeof setTimeout>;
  const fallback = () => {
    const lang = appLanguage(location.href, __IO_OPENER__) ?? navigator.language.split("-")[0];
    const [message, action] = lang === "ru" ? ["Не удалось открыть Io. Попробуйте ещё раз или перезапустите браузер.", "Повторить"] :
      lang === "zh" ? ["未能打开 Io。请重试或重新启动浏览器。", "重试"] :
      ["Io couldn’t open. Try again or restart your browser.", "Try again"];
    document.documentElement.lang = lang === "zh" ? "zh-Hans" : lang === "ru" ? "ru" : "en";
    document.title = "Io";
    const main = document.createElement("main"), p = document.createElement("p"), retry = document.createElement("button");
    p.setAttribute("role", "status");
    p.textContent = message;
    retry.textContent = action;
    retry.addEventListener("click", () => location.reload());
    main.append(p, retry);
    const body = document.body ?? document.documentElement.appendChild(document.createElement("body"));
    body.replaceChildren(main);
  };
  const lead = () => {
    clearTimeout(waiting);
    waiting = setTimeout(fallback, 4000);
    const clear = () => {
      if (location.hash) history.replaceState(null, "", location.pathname + location.search);
    };
    try {
      // (it says nothing: where it came from is the browser's to say, and nothing else is asked of it)
      void api.runtime.sendMessage({}).catch(() => {}).finally(clear);
    } catch {
      clear();
    }
  };
  addEventListener("pagehide", () => clearTimeout(waiting));
  lead();
  // (put on after the document was opened anew: opening it takes every listener of the page away)
  addEventListener("pageshow", (e) => e.persisted && lead());
}
