// Which documents the agent may be in, in the person's browser (SPEC §16): one rule, held in three places. The device
// asks the browser for a tab's address before every step (browse.ts); the page script judges its own document before it
// defines anything (page.ts: the build tells it the service's domain); and the driver holds a tab only at a judged
// address (cdp.ts, scripted.ts). A web page at an http or https address that is not on Io's own service's domain, where
// the served app keeps a device's key, and not an extension store.
// Nothing is imported here: the page script is one small script (app/build.ts).

/** What a build knows of Io's own addresses. */
export interface Away {
  /** The service's domain (§17): its pages, and every name's under it, are never the agent's. */
  home: string;
  /** A build for tests: the one origin that stands for the app's address (http://127.0.0.1:<port>). */
  origin?: string;
}

const STORES = /^(chromewebstore\.google\.com|chrome\.google\.com|microsoftedge\.microsoft\.com|addons\.mozilla\.org|addons\.opera\.com)$/;
const METADATA_V4 = ["169.254.169.254", "100.100.100.200", "168.63.129.16"];

/**
 * Whether a host (as a URL's reader writes it, lowercase, with no dot at its end) is a cloud's metadata address, in
 * any spelling a host can have: the reader writes every IPv4 spelling as its four numbers, and an IPv6 address may
 * carry one of those in its last 32 bits (IPv4-mapped ::ffff:0:0/96, IPv4-translated ::ffff:0:0:0/96, IPv4-compatible
 * ::/96, or NAT64's 64:ff9b::/96). A name that leads to
 * one is not seen here: nothing here asks where a name leads (SPEC §15).
 */
function metadata(host: string): boolean {
  if (METADATA_V4.includes(host) || host === "metadata.google.internal" || host === "metadata.goog") return true;
  const p = v6(host), at = p?.map((n) => n.toString(16)).join(":");
  if (!p || !at) return false;
  if (at === "fd00:ec2:0:0:0:0:0:254") return true;
  return ["0:0:0:0:0:ffff:", "0:0:0:0:ffff:0:", "0:0:0:0:0:0:", "64:ff9b:0:0:0:0:"].some((prefix) => at.startsWith(prefix)) && METADATA_V4.includes(`${p[6] >> 8}.${p[6] & 255}.${p[7] >> 8}.${p[7] & 255}`);
}

/** An IPv6 address in brackets as its eight 16-bit numbers, written short or out, its last 32 bits as hex or as IPv4's four numbers. */
function v6(host: string): number[] | undefined {
  let text = /^\[([0-9a-f:.]+)\]$/.exec(host)?.[1];
  const four = text && /^(.*:)([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/.exec(text);
  if (four) {
    const [a, b, c, d] = four.slice(2).map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255) return undefined;
    text = `${four[1]}${(a << 8 | b).toString(16)}:${(c << 8 | d).toString(16)}`;
  }
  const halves = text?.split("::");
  if (!halves || halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [], tail = halves[1] ? halves[1].split(":") : [];
  const all = [...head, ...Array(halves.length === 2 ? Math.max(0, 8 - head.length - tail.length) : 0).fill("0"), ...tail];
  return all.length === 8 && all.every((x) => /^[0-9a-f]{1,4}$/.test(x)) ? all.map((x) => parseInt(x, 16)) : undefined;
}

/** An address the agent may be at. */
export function allowed(url: string, site: Away): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  // (a host with a dot at its end is the same host, at another origin: the same rule)
  const home = site.home.toLowerCase(), host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host === home || host.endsWith(`.${home}`) || (site.origin !== undefined && u.origin === site.origin)) return false;
  return !STORES.test(host) && !metadata(host);
}

/** Why an address is not the agent's, in words for the agent. */
export function why(url: string): string {
  let u: URL | undefined;
  try {
    u = new URL(url);
  } catch { /* not an address */ }
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) return "That is not a web page (only http and https addresses are yours to use here).";
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  if (STORES.test(h)) return "That is an extension store: Io never acts there for you.";
  if (metadata(h)) return "That is a cloud metadata address: Io never opens it for you.";
  return "That page is Io's own, and you never use it in the person's browser.";
}

/** What the page script throws where its layer is not up (the device knows the words: no layer, no step). */
export const DOWN = "Io's layer is not up on this page";
