// Who runs a deployment of Io (SPEC §17). Io's code names nobody who runs it: one file does (deploy/deployment.json
// for the deployment this repository carries), and everything built for that operator reads it through here: the app
// and the extension (app/build.ts), the public pages (site/build.ts), the installer (deploy/relay-cf/build-package.sh)
// and the two Workers (deploy/*/deploy.sh). A box is built for nobody: it learns its relay when it is made (§10).
// Tests and the browser labs build for an operator that does not exist (test/deployment.json).
//   deno run --allow-read deploy/deployment.ts [--file F] <key>
//       one value, for a script: domain, home, app, relay, org, harness, reserved, gecko, trial (its block, as JSON), zones,
//       retired (the list of retired hashes, as JSON: what the relay is built or started with)
//   deno run --allow-read deploy/deployment.ts [--file F] wrangler relay|site <wrangler.toml>
//       that Worker's whole configuration: its name and routes (this operator's), then the file given (what is the
//       same for every operator), then its variables
//   deno run --allow-read --allow-write=<the file's folder> deploy/deployment.ts [--file F] retire <sha256> <why>
//       adds the hash to the file's list of retired ones, as it is now (deploy/retire.sh, which says what to do then)
import { NAME } from "../src/core/setup.ts";
import { type Retired, retiredList } from "../src/relay/releases.ts";
import { trialSettings, type TrialSettings } from "../src/relay/trial.ts";

interface Worker {
  /** The Worker's name in the operator's Cloudflare account. */
  worker: string;
  /** The addresses it answers at: each a pattern on one of the zones. */
  routes: string[];
}

export interface Deployment {
  /** The service's domain: the homepage's host, and what every name's address ends in (`<name>.<domain>`). */
  domain: string;
  /** What follows from the domain by Io's own rules: the homepage, the app (§16), the relay with its names service. */
  home: string;
  app: string;
  relay: string;
  /** The host of the operator's own site, if there is one: the homepage's foot leads there, and the pages' Worker serves it. */
  org?: string;
  /** Names the service keeps for itself, beside those nobody claims anywhere (`RESERVED`, src/core/setup.ts). */
  reserved: string[];
  /** The harness the installer sets up when it is told none: the name of a recipe (harness/). */
  harness: string;
  /** The extension's id in Firefox. */
  gecko: string;
  /** Addresses of a site the homepage replaced that people may still hold, and where on it each leads now. */
  moved: Record<string, string>;
  /** The model it lends every new box to begin with, if it lends one (SPEC §18): its block, as src/relay/trial.ts reads it. */
  trial?: TrialSettings;
  /**
   * The installers and packages it has retired, by their SHA-256 (SPEC §8): its relay says so to whoever asks for one,
   * with why, and gives it to nobody. Sorted by hash, none twice (src/relay/releases.ts reads it).
   */
  retired: Retired[];
  /** Where the operator's Workers are, when the service runs on Cloudflare. */
  cloudflare?: { zones: string[]; relay: Worker; site: Worker };
}

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const WORD = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ROUTE = /^(\*\.)?[a-z0-9.-]+\/[A-Za-z0-9._~\/*-]*$/;
const PATH = /^\/(?!\/)[A-Za-z0-9._~\/-]*$/;

/** The file of the deployment this repository carries. */
export const OWN = decodeURIComponent(new URL("./deployment.json", import.meta.url).pathname);

/** The zone a route's pattern is on: the longest that its host is, or ends in. */
export function zoneOf(route: string, zones: string[]): string | undefined {
  const host = route.slice(0, route.indexOf("/")).replace(/^\*\./, "");
  return zones.filter((z) => host === z || host.endsWith(`.${z}`)).sort((a, b) => b.length - a.length)[0];
}

/** Reads a deployment's file, whole or not at all: a value that is not what it should be is said, by its name. */
export function parse(text: string): Deployment {
  const no = (what: string): never => {
    throw new Error(`the deployment's file: ${what}`);
  };
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(text);
  } catch (e) {
    return no(`not JSON (${(e as Error).message})`);
  }
  if (typeof d !== "object" || d === null || Array.isArray(d)) return no("not an object");
  const host = (k: string, v: unknown): string => typeof v === "string" && HOST.test(v) ? v : no(`${k} is not a host's name in lowercase`);
  const words = (k: string, v: unknown, each: RegExp): string[] =>
    Array.isArray(v) && v.every((w) => typeof w === "string" && each.test(w)) ? v as string[] : no(`${k} is not a list of what it lists`);
  const domain = host("domain", d.domain);
  const org = d.org === undefined ? undefined : host("org", d.org);
  const harness = typeof d.harness === "string" && WORD.test(d.harness) ? d.harness : no("harness is not a recipe's name");
  const ext = d.extension as Record<string, unknown> | undefined;
  const gecko = typeof ext?.gecko === "string" && /^[a-z0-9._-]+@[a-z0-9.-]+$/.test(ext.gecko) ? ext.gecko : no("extension.gecko is not an id (name@host)");
  const reserved = words("reserved", d.reserved ?? [], NAME);
  const m = d.moved ?? {};
  if (typeof m !== "object" || m === null || Array.isArray(m) || !Object.entries(m).every(([k, v]) => PATH.test(k) && typeof v === "string" && PATH.test(v))) {
    no("moved is not a list of paths of the homepage, each with the path it leads to now");
  }
  const moved = m as Record<string, string>;
  let trial: TrialSettings | undefined;
  if (d.trial !== undefined) {
    try {
      trial = trialSettings(d.trial);
    } catch (e) {
      no((e as Error).message.replace(/^the trial's block: /, "trial: "));
    }
  }
  let retired: Retired[] = [];
  try {
    retired = retiredList(d.retired ?? []);
  } catch (e) {
    no((e as Error).message);
  }
  let cloudflare: Deployment["cloudflare"];
  if (d.cloudflare !== undefined) {
    const c = d.cloudflare as Record<string, unknown>;
    const zones = Array.isArray(c?.zones) ? c.zones.map((z, i) => host(`cloudflare.zones[${i}]`, z)) : no("cloudflare.zones is not a list");
    const one = (k: string): Worker => {
      const w = c[k] as Record<string, unknown> | undefined;
      const worker = typeof w?.worker === "string" && WORD.test(w.worker) ? w.worker : no(`cloudflare.${k}.worker is not a Worker's name`);
      const routes = words(`cloudflare.${k}.routes`, w?.routes, ROUTE);
      for (const r of routes) if (!zoneOf(r, zones)) no(`cloudflare.${k}.routes: ${r} is on none of the zones`);
      return { worker, routes };
    };
    cloudflare = { zones, relay: one("relay"), site: one("site") };
  }
  return { domain, home: `https://${domain}/`, app: `https://${domain}/app/`, relay: `https://${domain}/relay`, org, reserved, harness, gecko, moved, trial, retired, cloudflare };
}

/**
 * Where a member of a JSON text's outermost object has its value: [start, end), or undefined where it has none. Read
 * as JSON is read (a string's escapes included), so that a change to one member leaves every other byte as it was.
 */
function spanOf(text: string, key: string): [number, number] | undefined {
  let i = 0, depth = 0, last = "";
  const string = (j: number) => {
    for (j++; j < text.length; j++) if (text[j] === "\\") j++;
    else if (text[j] === '"') return j + 1;
    throw new Error("the deployment's file: not JSON (a string that does not end)");
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      const end = string(i);
      // a key of the outermost object: a string at its depth, after its { or a comma, and before a colon
      if (depth === 1 && (last === "{" || last === ",")) {
        let j = end;
        while (/\s/.test(text[j] ?? "")) j++;
        if (text[j] === ":" && JSON.parse(text.slice(i, end)) === key) {
          let at = j + 1;
          while (/\s/.test(text[at] ?? "")) at++;
          // the value: to where the depth it began at ends again, at the next comma or brace of that depth
          let k = at, d = 0;
          while (k < text.length) {
            const v = text[k];
            if (v === '"') {
              k = string(k);
              continue;
            }
            if (v === "{" || v === "[") d++;
            else if (v === "}" || v === "]") {
              if (d === 0) break;
              d--;
              if (d === 0) {
                k++;
                break;
              }
            } else if (v === "," && d === 0) break;
            k++;
          }
          let end2 = k;
          while (end2 > at && /\s/.test(text[end2 - 1])) end2--;
          return [at, end2];
        }
      }
      last = "s";
      i = end;
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    if (!/\s/.test(c)) last = c;
    i++;
  }
  return undefined;
}

/**
 * A deployment's file with one more hash in its list of retired ones, where it belongs by its hash, and every other
 * byte as it was (the list written one entry to a line). Refused, in words, where the file is not whole, the entry
 * is not one, or the hash is listed already.
 */
export function retire(text: string, entry: Retired): string {
  try {
    retiredList([entry]);
  } catch (e) {
    throw new Error((e as Error).message.replace("retired[0].sha256", "the hash").replace("retired[0].why", "the reason").replace("retired[0].at", "the time"));
  }
  const d = parse(text), was = d.retired.find((r) => r.sha256 === entry.sha256);
  if (was) throw new Error(`${entry.sha256} is retired already, since ${was.at}: ${was.why}`);
  const list = retiredList([...d.retired, entry].sort((a, b) => a.sha256 < b.sha256 ? -1 : 1));
  const lines = list.map((r) => `    { "sha256": ${JSON.stringify(r.sha256)}, "why": ${JSON.stringify(r.why)}, "at": ${JSON.stringify(r.at)} }`);
  const value = `[\n${lines.join(",\n")}\n  ]`, at = spanOf(text, "retired");
  let made: string;
  if (at) made = text.slice(0, at[0]) + value + text.slice(at[1]);
  else {
    // (a file that has no list yet has it as its last member)
    const close = text.lastIndexOf("}");
    let end = close;
    while (end > 0 && /\s/.test(text[end - 1])) end--;
    made = `${text.slice(0, end)},\n  "retired": ${value}\n${text.slice(close)}`;
  }
  // (and what it makes is read again: the list as it was meant, every other member as it was)
  const again = parse(made), before = JSON.parse(text), after = JSON.parse(made);
  if (JSON.stringify(again.retired) !== JSON.stringify(list) || Object.keys(after).some((k) => k !== "retired" && JSON.stringify(after[k]) !== JSON.stringify(before[k]))) {
    throw new Error("the deployment's file could not be written with the hash in it, and nothing else changed: add it by hand");
  }
  return made;
}

/** The deployment in a file: the one named, or the one this repository carries. */
export async function deployment(file?: string): Promise<Deployment> {
  return parse(await Deno.readTextFile(file ?? OWN));
}

/**
 * A Worker's configuration for wrangler, whole: what names the operator first (TOML takes a key that is in no table
 * only before the first table), then the file that is the same for every operator, then the Worker's variables.
 */
export function wrangler(d: Deployment, which: "relay" | "site", rest: string): string {
  const c = d.cloudflare;
  if (!c) throw new Error("the deployment's file names no Cloudflare Workers");
  if (/^\s*(name|routes)\s*=/m.test(rest.split(/^\s*\[/m)[0]) || /^\s*\[vars\]/m.test(rest)) {
    throw new Error("the Worker's own file names a Worker, its routes or its variables: those are the deployment's");
  }
  const w = c[which], q = (s: string) => JSON.stringify(s);
  const routes = w.routes.map((r) => `  { pattern = ${q(r)}, zone_name = ${q(zoneOf(r, c.zones)!)} },\n`).join("");
  const vars: Record<string, string> = which === "relay"
    ? { RESERVED: d.reserved.join(","), TRIAL: d.trial ? JSON.stringify(d.trial) : "" }
    : { HOME: d.domain, ...(d.org ? { ORG: d.org } : {}), MOVED: JSON.stringify(d.moved) };
  return "# Made by deploy/deployment.ts from the deployment's file and this folder's wrangler.toml: change those, not this.\n" +
    `name = ${q(w.worker)}\nroutes = [\n${routes}]\n${rest.replace(/\n*$/, "\n")}\n[vars]\n${Object.entries(vars).map(([k, v]) => `${k} = ${q(v)}\n`).join("")}`;
}

if (import.meta.main) {
  const args = [...Deno.args], at = args.indexOf("--file"), file = at < 0 ? undefined : args.splice(at, 2)[1];
  try {
    const d = await deployment(file), [key, which, rest] = args;
    if (key === "retire" && args.length === 3) {
      // (written beside it and renamed into its place: the file is whole whatever stops this)
      const path = file ?? OWN, made = retire(await Deno.readTextFile(path), { sha256: which, why: rest.trim(), at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") });
      const beside = `${path}.${crypto.randomUUID()}.tmp`;
      await Deno.writeTextFile(beside, made, { createNew: true, mode: ((await Deno.stat(path)).mode ?? 0o644) & 0o777 });
      await Deno.rename(beside, path);
    } else if (key === "wrangler" && (which === "relay" || which === "site") && rest && args.length === 3) {
      await Deno.stdout.write(new TextEncoder().encode(wrangler(d, which, await Deno.readTextFile(rest))));
    } else {
      const said: Record<string, string | undefined> = {
        domain: d.domain,
        home: d.home,
        app: d.app,
        relay: d.relay,
        org: d.org,
        harness: d.harness,
        gecko: d.gecko,
        reserved: d.reserved.join(","),
        trial: d.trial ? JSON.stringify(d.trial) : undefined,
        zones: d.cloudflare?.zones.join(" "),
        retired: JSON.stringify(d.retired),
      };
      if (!key || !(key in said) || args.length !== 1) throw new Error(`ask for one of: ${Object.keys(said).join(", ")}; or: wrangler relay|site <wrangler.toml>; or: retire <sha256> <why>`);
      if (said[key] === undefined) throw new Error(`the deployment's file names no ${key}`);
      console.log(said[key]);
    }
  } catch (e) {
    console.error(`deployment: ${(e as Error).message}`);
    Deno.exit(2);
  }
}
