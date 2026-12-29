// The extension's manifest (SPEC §16): what the browser is told the extension is, and all it is asked for. Whose
// addresses the opener runs at, and the extension's id, the build says (the deployment it is for, SPEC §17). One
// source, a manifest for each kind of browser, since what browser use takes differs between them:
//   Chromium: the debugger (trusted input, pictures of any tab; Chrome lets it be asked for at install only), the side
//   panel, notifications, tab groups and the session's storage. At install it says: "Access the page debugger backend",
//   "Read and change all your data on all websites", "Display notifications", "View and manage your tab groups".
//   Nothing is asked when browser use is first lent.
//   Firefox: content scripts, and every site asked for at the press that first lends the browser (never before), with
//   the consent to send what a page shows to the person's own computer; notifications, tab groups (Firefox 160 has
//   them for extensions) and the session's storage; the sidebar.

import { clientName } from "../src/client_name.ts";
import { nextAddress } from "./address.ts";

/** The extension's version: raised with every package that goes to a store. */
export const VERSION = "0.3.7";
export const NEXT_VERSION = "0.4.0.12";

/** Browser-owned surfaces follow the browser UI language. The product name stays the same. */
export const manifestLocales: Record<string, Record<string, { message: string }>> = {
  en: {
    description: { message: "Cora works for you on your own computer. Io encrypts the connection between your devices and your workspace." },
    stopBrowser: { message: "Stop Cora using this browser" },
  },
  ru: {
    description: { message: "Кора работает на вашем компьютере. Io шифрует соединение между вашими устройствами и рабочим пространством." },
    stopBrowser: { message: "Закрыть Коре доступ к этому браузеру" },
  },
  zh_CN: {
    description: { message: "Cora 在你自己的电脑上为你工作。Io 会加密你的设备与工作区之间的连接。" },
    stopBrowser: { message: "停止 Cora 对此浏览器的访问" },
  },
};

/**
 * The pages' policy (§16), whole: no code runs that is not in the package (none fetched, none evaluated from text,
 * none inline), nothing frames a page, and a page reaches nothing but addresses with TLS. The app's page adds, in its
 * own markup, that markup is assigned in one place only (app/index.html, which both builds share).
 */
export const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; font-src 'self'; " +
  "connect-src https: wss:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** A build for tests may also reach this computer (a relay and a box that run here). */
const HERE = " ws://127.0.0.1:* http://127.0.0.1:*";

export interface Build {
  /** The service's domain: the opener runs at the app's address there, and at every name's. */
  home: string;
  /** The extension's id in Firefox. */
  gecko: string;
  /** A build for tests: the one origin that stands for the app's address; the service's own when there is none. */
  address?: string;
  /** A build for tests: its pages may reach this computer, and it says in its name what it is. */
  test: boolean;
  /** Which kind of browser this package is for (Chromium unless said). */
  firefox?: boolean;
  /** Side-by-side preview on the same deployment. */
  next?: boolean;
}

export function manifest(b: Build): Record<string, unknown> {
  if (b.next && (b.test || b.address !== undefined)) throw new Error("Io Next requires the deployment's own addresses");
  const title = clientName(b.next);
  const icons = { "16": "icons/16.png", "32": "icons/32.png", "48": "icons/48.png", "128": "icons/128.png" };
  const both = {
    manifest_version: 3,
    name: b.test ? "Io (a build for tests)" : title,
    version: b.next ? NEXT_VERSION : VERSION,
    default_locale: "en",
    description: "__MSG_description__",
    icons,
    // the toolbar button's menu: where this browser is, browser use, the way to the app (app/src/side.ts)
    action: { default_title: title, default_icon: icons, default_popup: "menu.html" },
    // the opener, on the app's web address (and on what else the pattern matches, where it does nothing). Firefox's
    // patterns name no port (one that does matches nothing there): a build for tests has its opener at every port of
    // this computer there, and the opener and the background hold the address to the one origin all the same
    content_scripts: [{
      matches: b.next ? [`${nextAddress(b.home)}*`] : b.address ? [`${b.firefox ? b.address.replace(/:\d+$/, "") : b.address}/app*`] : [`https://${b.home}/app*`, `https://*.${b.home}/app*`],
      js: ["opener.js"],
      run_at: "document_start",
    }],
    content_security_policy: { extension_pages: POLICY.replace("connect-src https: wss:", `connect-src https: wss:${b.test ? HERE : ""}`) },
    // Leave Io's shortcut to Io. The browser can assign a separate one to Io Next.
    commands: { "stop-cora": { ...(b.next ? {} : { suggested_key: { default: "Alt+Shift+X" } }), description: "__MSG_stopBrowser__" } },
    incognito: "not_allowed",
  };
  // a site that opened the web address in a window of its own keeps no handle on the app's page: in Chromium by the
  // opener policy, which is its key alone (Firefox knows none, and warns of it on the add-on); in Firefox the handle is
  // cut when the tab comes to the extension's own page (SPEC §16)
  const coop = { cross_origin_opener_policy: { value: "same-origin" } };
  if (b.firefox) {
    return {
      ...both,
      background: { scripts: ["background.js"] },
      permissions: ["scripting", "storage", "notifications", "tabGroups"],
      optional_host_permissions: ["<all_urls>"],
      sidebar_action: { default_panel: "panel.html", default_title: title, default_icon: icons, open_at_install: false },
      browser_specific_settings: {
        gecko: { id: b.next ? `next-${b.gecko}` : b.gecko, strict_min_version: "140.0", data_collection_permissions: { required: ["none"], optional: ["websiteContent", "browsingActivity"] } },
      },
    };
  }
  return {
    ...both,
    ...coop,
    background: { service_worker: "background.js" },
    permissions: ["debugger", "sidePanel", "notifications", "tabGroups", "storage"],
    side_panel: { default_path: "panel.html" },
    minimum_chrome_version: "137",
  };
}
