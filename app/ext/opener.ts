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
import { appAddress, type Site } from "./address.ts";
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
  const lead = () => {
    try {
      // (it says nothing: where it came from is the browser's to say, and nothing else is asked of it)
      void api.runtime.sendMessage({}).catch(() => {}).finally(() => location.hash && history.replaceState(null, "", location.pathname + location.search));
    } catch { /* the extension was removed or loaded anew while this page came */ }
  };
  lead();
  // (put on after the document was opened anew: opening it takes every listener of the page away)
  addEventListener("pageshow", (e) => e.persisted && lead());
}
