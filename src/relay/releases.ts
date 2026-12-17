// Io's releases, by their SHA-256 (SPEC §8). Every installer and package a service has served stays addressable by
// its hash (`/install/<sha256>.sh`, `/io/<sha256>.tgz`), beside the latest at `/install.sh` and `/io.tgz`, until its
// service retires it: an extension a person added long ago gives lines that fetch the installer it vouches for, and
// that installer fetches the package it names. A hash that is retired, or that the service does not have, is said
// in words, with what to do, where the line would have stopped at sha256sum's FAILED. The rules are here, one for
// both relays (src/relay/relay.ts under Deno, deploy/relay-cf/worker.ts on Cloudflare); where each keeps its releases
// is its own: a folder, or one object's SQL (below, `sqlReleases`).

/** A SHA-256 as an address writes it, and as sha256sum prints it: 64 lowercase hex digits. */
export const SHA256 = /^[0-9a-f]{64}$/;

/** What an address asks for by its hash: an installer (`/install/<sha256>.sh`) or a package (`/io/<sha256>.tgz`). */
export function releaseRoute(path: string): { kind: "installer" | "package"; sha: string } | undefined {
  const m = path.match(/^\/(install|io)\/([0-9a-f]{64})\.(sh|tgz)$/);
  if (!m || (m[1] === "install") !== (m[3] === "sh")) return undefined;
  return { kind: m[1] === "install" ? "installer" : "package", sha: m[2] };
}

const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
/** The SHA-256 of a file, as sha256sum prints it (a text is its UTF-8 bytes). */
export const sha256 = async (bytes: Uint8Array | string): Promise<string> =>
  hex(await crypto.subtle.digest("SHA-256", (typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes) as BufferSource));

/** The package an installer fetches: the SHA-256 its line `IO_SHA256=` names (deploy/relay-cf/install.sh.in). */
export function carried(installer: string): string | undefined {
  return installer.match(/^IO_SHA256=([0-9a-f]{64})(?![0-9a-f])/m)?.[1];
}

/** A hash its service has retired: why (which the relay says to whoever asks for it), and when. */
export interface Retired {
  sha256: string;
  /** In a few plain words: 1 to 200 printable ASCII characters, on one line, with no space at either end. */
  why: string;
  /** When, in UTC to the second: 2026-12-02T15:04:05Z. */
  at: string;
}
const WHY = /^[\x21-\x7e]([\x20-\x7e]{0,198}[\x21-\x7e])?$/;
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * A deployment's list of retired hashes (its file's `retired`), read whole or not at all: each entry exactly
 * `{sha256, why, at}`, the hash well-formed, the list sorted by hash and none twice. What is wrong is said by its place.
 */
export function retiredList(v: unknown): Retired[] {
  const no = (what: string): never => {
    throw new Error(`retired${what}`);
  };
  if (!Array.isArray(v)) return no(" is not a list");
  const list = v.map((e, i): Retired => {
    if (typeof e !== "object" || e === null || Array.isArray(e)) return no(`[${i}] is not an entry {sha256, why, at}`);
    const r = e as Record<string, unknown>;
    if (Object.keys(r).sort().join(" ") !== "at sha256 why") no(`[${i}] has other fields than sha256, why and at`);
    if (typeof r.sha256 !== "string" || !SHA256.test(r.sha256)) no(`[${i}].sha256 is not a SHA-256 (64 hex digits, in lowercase, as sha256sum prints it)`);
    if (typeof r.why !== "string" || !WHY.test(r.why)) no(`[${i}].why is not a few plain words: 1 to 200 printable ASCII characters, on one line, with no space at either end`);
    const at = typeof r.at === "string" && AT.test(r.at) ? Date.parse(r.at) : NaN;
    if (!Number.isFinite(at) || new Date(at).toISOString() !== (r.at as string).replace("Z", ".000Z")) no(`[${i}].at is not a time in UTC, to the second (2026-12-02T15:04:05Z)`);
    return { sha256: r.sha256 as string, why: r.why as string, at: r.at as string };
  });
  for (let i = 1; i < list.length; i++) {
    if (list[i - 1].sha256 === list[i].sha256) no(`: ${list[i].sha256} is listed twice`);
    if (list[i - 1].sha256 > list[i].sha256) no(` is not sorted by hash ([${i - 1}] and [${i}])`);
  }
  return list;
}

/** Where a relay keeps its releases: each by its SHA-256, and given only where it is what that hash says. */
export interface Kept {
  installer(sha: string): Promise<string | undefined>;
  package(sha: string): Promise<Uint8Array | undefined>;
  /** The installers it keeps that carry this package, by their hashes. */
  carriers(pkg: string): Promise<string[]>;
}

/**
 * Said where a line asks for an installer, or an installer for its package, that the service does not give: that it
 * comes from an extension that is out of date, why (the reason the hash was retired with, or that the service does
 * not have it), and what to do. Nothing of the request is said back but which kind of file it asked for. `home`: the
 * service's own address (`https://<domain>/`), whose pages are its extension's and the line of the day.
 */
export function notGiven(kind: "installer" | "package", why: string | undefined, home: string): string {
  const said = why === undefined ? `this service does not have the ${kind} it asks for.` : `the ${kind} it asks for was retired: ${/[.!?]$/.test(why) ? why : `${why}.`}`;
  return `${kind === "installer" ? "This setup line" : "This Io"} comes from an Io extension that is out of date: ${said}\n` +
    `Add Io's extension anew from ${home}extension/, then make a new setup note in it. To recover a name, take the line of the day from ${home}recover/.\n`;
}
const words = (kind: "installer" | "package", why: string | undefined, home: string) =>
  new Response(notGiven(kind, why, home), { status: why === undefined ? 404 : 410, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
const retiredAs = (list: readonly Retired[], sha: string | undefined) => sha === undefined ? undefined : list.find((r) => r.sha256 === sha);

/**
 * An installer by its hash: as it was served, byte for byte; `410` where the service retired it, or retired the
 * package it carries (it would stop there); `404` where it does not have it.
 */
export async function installerAnswer(kept: Kept, retired: readonly Retired[], sha: string, home: string): Promise<Response> {
  const own = retiredAs(retired, sha);
  if (own) return words("installer", own.why, home);
  const text = await kept.installer(sha);
  if (text === undefined) return words("installer", undefined, home);
  const its = retiredAs(retired, carried(text));
  if (its) return words("installer", its.why, home);
  return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache" } });
}

/**
 * A package by its hash, once the request was let through as `/io.tgz` lets one through: byte for byte; `410` where
 * the service retired it, or retired every installer it keeps that carries it (nothing it still gives asks for it:
 * a package that an installer still given carries stays, whatever else that carried it was retired); `404` where it
 * does not have it.
 */
export async function packageAnswer(kept: Kept, retired: readonly Retired[], sha: string, home: string): Promise<Response> {
  const own = retiredAs(retired, sha);
  if (own) return words("package", own.why, home);
  const by = (await kept.carriers(sha)).map((c) => retiredAs(retired, c));
  if (by.length && by.every((r) => r)) return words("package", by[0]!.why, home);
  const bytes = await kept.package(sha);
  if (!bytes) return words("package", undefined, home);
  return new Response(bytes as BodyInit, { headers: { "content-type": "application/gzip", "cache-control": "no-store" } });
}

/** A relay's own release alone, kept in its memory: the installer and the package it serves as the latest. */
export async function ownRelease(install: string, pkg: Uint8Array): Promise<Kept> {
  const [i, p] = [await sha256(install), await sha256(pkg)], carries = carried(install);
  return {
    installer: (sha) => Promise.resolve(sha === i ? install : undefined),
    package: (sha) => Promise.resolve(sha === p ? pkg : undefined),
    carriers: (sha) => Promise.resolve(sha === carries ? [i] : []),
  };
}

/** SQL as a Durable Object's storage has it (`ctx.storage.sql`; a test gives SQLite of its own): what is used here. */
export interface Sql {
  exec(query: string, ...bindings: (string | number | null | ArrayBuffer)[]): { toArray(): Record<string, unknown>[] };
}
/** The most of a package one row holds: a row of an object's SQLite holds 2 MB, and a package is more than one. */
export const PIECE = 1 << 20;
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS installer (sha TEXT PRIMARY KEY, text TEXT NOT NULL, carries TEXT, at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS installer_carries ON installer (carries)",
  "CREATE TABLE IF NOT EXISTS package (sha TEXT PRIMARY KEY, size INTEGER NOT NULL, pieces INTEGER NOT NULL, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS piece (sha TEXT NOT NULL, n INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (sha, n))",
];

/**
 * Releases in SQL, as the Worker's object keeps them: an installer's text, with the package it carries; a package in
 * pieces of at most 1 MiB, with its size and how many. `keep` adds an installer and the package beside it, each only
 * if it is not there, all in one step (`atomic`: the object's synchronous transaction), the package first: an
 * installer that is kept has its package beside it. What is read is held to its hash before it is given.
 */
export function sqlReleases(sql: Sql): Kept & { keep(installer: string, pkg: Uint8Array, atomic: (f: () => void) => void, now?: number): Promise<{ installer: string; pkg: string; added: boolean }> } {
  for (const q of SCHEMA) sql.exec(q);
  const one = (q: string, ...b: string[]) => sql.exec(q, ...b).toArray()[0];
  return {
    async keep(installer, pkg, atomic, now = Date.now()) {
      const [i, p] = [await sha256(installer), await sha256(pkg)];
      if (carried(installer) !== p) throw new Error(`the installer ${i} does not carry the package beside it (${p}): they are built together (deploy/relay-cf/build-package.sh)`);
      let added = false;
      atomic(() => {
        if (!one("SELECT 1 AS x FROM package WHERE sha = ?", p)) {
          const pieces = Math.ceil(pkg.length / PIECE);
          for (let n = 0; n < pieces; n++) sql.exec("INSERT INTO piece (sha, n, bytes) VALUES (?, ?, ?)", p, n, pkg.slice(n * PIECE, (n + 1) * PIECE).buffer as ArrayBuffer);
          sql.exec("INSERT INTO package (sha, size, pieces, at) VALUES (?, ?, ?, ?)", p, pkg.length, pieces, now);
          added = true;
        }
        if (!one("SELECT 1 AS x FROM installer WHERE sha = ?", i)) {
          sql.exec("INSERT INTO installer (sha, text, carries, at) VALUES (?, ?, ?, ?)", i, installer, p, now);
          added = true;
        }
      });
      return { installer: i, pkg: p, added };
    },
    async installer(sha) {
      const text = one("SELECT text FROM installer WHERE sha = ?", sha)?.text;
      return typeof text === "string" && await sha256(text) === sha ? text : undefined;
    },
    async package(sha) {
      const head = one("SELECT size, pieces FROM package WHERE sha = ?", sha);
      if (!head) return undefined;
      const rows = sql.exec("SELECT bytes FROM piece WHERE sha = ? ORDER BY n", sha).toArray(), out = new Uint8Array(Number(head.size));
      let at = 0;
      for (const r of rows) {
        const b = new Uint8Array(r.bytes as ArrayBuffer);
        if (at + b.length > out.length) return undefined;
        out.set(b, at);
        at += b.length;
      }
      return rows.length === Number(head.pieces) && at === out.length && await sha256(out) === sha ? out : undefined;
    },
    carriers(pkg) {
      return Promise.resolve(sql.exec("SELECT sha FROM installer WHERE carries = ? ORDER BY sha", pkg).toArray().map((r) => r.sha as string));
    },
  };
}
