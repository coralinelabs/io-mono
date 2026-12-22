// Which of the app's two builds this is (app/build.ts), and whose service it was built for. One source, two builds:
// the extension's own page, which is Io in a person's browser (SPEC §16), and a page the lab serves at a web address
// on its own computer, to look at the app's screens (the service serves no app). They differ in what the page takes
// from its own address and origin, and in the words that say how a link is given. Everything else is the same code.
//   Both take a name to claim from their address (`?name=`), which they put into the field and do nothing with
//   until the person presses.
//   The extension's page has no web origin: its relay is a constant of the build. A pairing link is pasted into it
//   (one opened at the app's web address the background puts to it as the same question), and it says where it asks
//   for one that this is done only in the page Io's own button opened.
//   The lab's page reaches the relay at its own origin, and takes a pairing link from its address's fragment.
// The source names nobody who runs a service: the build puts in the domain of the one it is for (SPEC §17).
import { CLIENT_NAME, NEXT_CLIENT } from "./client_name.ts";
import { NAME } from "../../src/core/setup.ts";

/**
 * Put before the bundle by the extension's build; the served page has none. (Read as what the build writes and as
 * nothing else: a page's markup can put an element under any name a script looks up, and an element is no build.)
 */
declare const __IO_EXTENSION__: { relay: string } | undefined;
const ext = typeof __IO_EXTENSION__ === "object" && __IO_EXTENSION__ !== null && typeof __IO_EXTENSION__.relay === "string" ? __IO_EXTENSION__ : undefined;
/** Put before the bundle by every build: the service it is built for (read as the line above is). */
declare const __IO_SITE__: { domain: string } | undefined;
const site = typeof __IO_SITE__ === "object" && __IO_SITE__ !== null && typeof __IO_SITE__.domain === "string" ? __IO_SITE__ : undefined;

/** Whether this is the extension's own page. */
export const EXTENSION = ext !== undefined;

/**
 * The relay whose names service this app asks: the served page's own origin, or the one the extension was built for.
 * (The source as it is, with no build and no page around it, has none: a test names its own.)
 */
export const RELAY = ext ? ext.relay : `${typeof location === "undefined" ? "" : location.origin}/relay`;

/** The service's domain, which every name's address ends in; "" for the source as it is, with no build around it. */
export const DOMAIN = site?.domain ?? "";
/** Preview guides and downloads use their own hostname. Workspace addresses stay canonical. */
export const GUIDE_DOMAIN = NEXT_CLIENT && DOMAIN ? `next.${DOMAIN}` : DOMAIN;
/** A name's address, as it is said to its person. */
export const addressOf = (name: string): string => DOMAIN ? `${name}.${DOMAIN}` : name;

/**
 * The one thing the app's page takes from its own address's query: a name to claim (`?name=`), when it is spelled as
 * a name. Anything else there is nothing to the page, whoever opened it there.
 */
export function nameIn(search: string): string {
  const name = new URLSearchParams(search).get("name") ?? "";
  return NAME.test(name) ? name : "";
}

/** Said, in the extension's page, where a pairing link is asked for and where this device's code is shown (§16). */
export const OWN_PAGE = {
  paste: `Paste a link only in the page that ${CLIENT_NAME}'s button in your browser's toolbar opened. A page you were led to may be a look-alike.`,
  code: `Read this code only from the page that ${CLIENT_NAME}'s button in your browser's toolbar opened. A page you were led to may be a look-alike.`,
};
