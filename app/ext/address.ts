// Which web address is the app's, for the extension (SPEC §16). One rule, used twice: the opener holds its own address
// against it before it does anything, and the background holds the address the browser says a message came from
// against it before it moves a tab. The app's address is `/app` or `/app/` and nothing longer, on the homepage's
// address or on a name's: whose homepage, the build says (the service's domain, SPEC §17). (The pattern a manifest
// can state, `/app*`, also matches `/application`.) Io Next has its own address outside that pattern.
// Two things are taken from such an address: a name to claim (`?name=`), when it is spelled as a name; and a pairing
// link in its fragment (`#pair=`, as the app's Add a device gives it), which the background puts to the person as the
// question a pasted link raises, and holds to a link's form first (host.ts).
// Nothing is imported here: the opener and the background are each one small script (app/build.ts).

/** What a build knows of the address. */
export interface Site {
  /** The service's domain: the homepage's host; a name's address is one label before it. */
  home: string;
  /** How a name is spelled (§9): the pattern of src/core/setup.ts, which the build puts in. */
  name: string;
  /** Io Next listens only at its own address, even when both extensions are installed. */
  next?: boolean;
  /** A build for tests: the one origin that stands for the app's address (http://127.0.0.1:<port>). */
  origin?: string;
}

/** The preview has one web entry point. Names and relay still belong to the same service. */
export const nextAddress = (home: string): string => `https://next.${home}/open`;

/**
 * Reads an address. Undefined: it is not the app's, and nothing is to be done with it. Otherwise what is taken from
 * it: the name to claim, or "" when there is none or it is not spelled as one.
 */
export function appAddress(address: string, site: Site): string | undefined {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return undefined;
  }
  if (u.username || u.password) return undefined;
  const name = new RegExp(site.name), host = u.hostname, HOME = site.home;
  if (site.next) {
    const base = nextAddress(HOME), url = u.origin + u.pathname;
    if (url !== base && url !== base + "/") return undefined;
  } else {
    if (site.origin !== undefined ? u.origin !== site.origin : u.protocol !== "https:" || u.port !== "" || !(host === HOME || (host.endsWith(`.${HOME}`) && name.test(host.slice(0, -HOME.length - 1))))) {
      return undefined;
    }
    if (u.pathname !== "/app" && u.pathname !== "/app/") return undefined;
  }
  const wanted = u.searchParams.get("name") ?? "";
  return name.test(wanted) ? wanted : "";
}

/** Only a validated app address can pass on a single supported language. */
export function appLanguage(address: string, site: Site): "en" | "ru" | "zh" | undefined {
  if (appAddress(address, site) === undefined) return;
  const values = new URL(address).searchParams.getAll("lang");
  const lang = values.length === 1 && values[0];
  return lang === "en" || lang === "ru" || lang === "zh" ? lang : undefined;
}

/**
 * A pairing link as an address carries it after `#pair=` (SPEC §10), decoded: the text to hold to a link's form, or ""
 * where the fragment holds none. Read only from an address that is the app's (above).
 */
export function pairingIn(address: string): string {
  const at = address.indexOf("#pair=");
  if (at < 0) return "";
  try {
    return decodeURIComponent(address.slice(at + "#pair=".length));
  } catch {
    return "";
  }
}
