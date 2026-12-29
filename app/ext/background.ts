// The extension's background (SPEC §16). It holds the session (host.ts): the device's key and its use, the kept
// record, the one connection with the box, browser use; the app's page is a view of it, and the toolbar button's menu
// and the side panel are glances of it (the menu's Open Io shows the app: the button is the browser's own surface, and
// the one way a person knows that the page they are on is the extension's). Beside that:
//   The opener's one message leads the tab it came from to the app's page. The message says nothing and nothing is
//   read from it. The background goes by what the browser says of it: it came from a tab's own document (not a
//   frame), at an address that is the app's (address.ts, held against the rule once more here). Two things are taken
//   from that address: a name to claim, given to the page, which only puts it into its field; and a pairing link in
//   its fragment, put to the person as the question a pasted link raises (host.ts), which nothing answers but a press.
// It listens to nothing else: no web page, no other extension (there is no listener for either), and a message from
// anywhere but the app's address is dropped, and so is one from a tab the agent holds (the opener never leads one of the
// agent's tabs to the app's page). It answers nobody. The views' ports are the host's (host.ts).
// This one script runs as a service worker (Chromium) and as a background script (Firefox): it uses only what both
// have, and adds its listeners at its start.
import { appAddress, appLanguage, pairingIn, type Site } from "./address.ts";
import { api, type Sender } from "./browser.ts";
import { carry, holds } from "./host.ts";

/** Put before this script by the build. */
declare const __IO_OPENER__: Site;

const APP = api.runtime.getURL("app.html");

api.runtime.onMessage.addListener((_said: unknown, from: Sender) => {
  if (from.id !== api.runtime.id || from.tab?.id === undefined || from.frameId !== 0 || typeof from.url !== "string" || holds(from.tab.id)) return;
  const name = appAddress(from.url, __IO_OPENER__);
  if (name === undefined) return;
  const lang = appLanguage(from.url, __IO_OPENER__);
  // (a name is letters, digits and hyphens; lang is one of en/ru/zh: safe query parameters)
  const params = new URLSearchParams();
  if (name) params.set("name", name);
  if (lang) params.set("lang", lang);
  const query = params.toString();
  void api.tabs.update(from.tab.id, { url: query ? `${APP}?${query}` : APP }).catch(() => {});
  // (a link opened as an address passed the service's server on its way: it is a question here, as a pasted one is)
  const link = pairingIn(from.url);
  if (link) carry(link);
});
