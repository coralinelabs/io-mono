// CLI for Io's incremental English -> target-language website translation pipeline.
// Usage:
//   deno run --allow-read --allow-write site/i18n/sync.ts sync              # update en.json, sync target locales, emit pending/<lang>.json diffs
//   deno run --allow-read --allow-write site/i18n/sync.ts apply <lang> <f>  # validate & merge a translations JSON map into <lang>.json
//   deno run --allow-read site/i18n/sync.ts check                           # CI check: 0 missing, 0 stale, 0 broken tags/placeholders
import { DEFAULT_LOCALE, localeByCode, TARGET_LOCALES } from "./locales.ts";
import { checkAppCatalogs } from "../../app/src/i18n.ts";
import {
  extractAllEnglish,
  type LocaleCatalog,
  makePendingBundle,
  syncLocaleCatalog,
  validateTranslation,
} from "./pipeline.ts";

const i18nDir = decodeURIComponent(new URL(".", import.meta.url).pathname).replace(/\/$/, "");
const siteIoDir = decodeURIComponent(new URL("../io", import.meta.url).pathname).replace(/\/$/, "");
const pendingDir = `${i18nDir}/pending`;

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await Deno.readTextFile(path)) as T;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
}

async function writeJson(path: string, data: unknown): Promise<void> {
  await Deno.writeTextFile(path, JSON.stringify(data, null, 2) + "\n");
}

async function cmdSync(): Promise<void> {
  const enSegments = await extractAllEnglish(siteIoDir);
  const enCatalog = {
    version: 1,
    locale: DEFAULT_LOCALE,
    count: enSegments.length,
    segments: Object.fromEntries(enSegments.map((s) => [s.key, { source: s.source, en: s.en, hash: s.hash }])),
  };
  await writeJson(`${i18nDir}/en.json`, enCatalog);
  await Deno.mkdir(pendingDir, { recursive: true });

  for (const loc of TARGET_LOCALES) {
    const path = `${i18nDir}/${loc.code}.json`;
    const existing = await readJson<LocaleCatalog>(path);
    const { catalog, pending, stats } = syncLocaleCatalog(loc.code, enSegments, existing);
    await writeJson(path, catalog);
    const pendingPath = `${pendingDir}/${loc.code}.json`;
    if (pending.length > 0) {
      await writeJson(pendingPath, makePendingBundle(loc.code, pending));
    } else {
      await Deno.remove(pendingPath).catch(() => {});
    }
    console.log(
      `i18n [${loc.code}]: total=${stats.total} exact=${stats.reusedExact} moved=${stats.reusedMoved} stale=${stats.stale} missing=${stats.missing} pruned=${stats.pruned}`,
    );
  }
}

async function cmdApply(lang: string, inputPath: string): Promise<void> {
  const loc = localeByCode(lang);
  if (!loc || loc.code === DEFAULT_LOCALE) throw new Error(`Unknown target locale "${lang}"`);
  const enSegments = await extractAllEnglish(siteIoDir);
  const segMap = new Map(enSegments.map((s) => [s.key, s]));
  const raw = JSON.parse(await Deno.readTextFile(inputPath)) as Record<string, unknown>;
  const map: Record<string, string> =
    raw && typeof raw === "object" && "entries" in raw && typeof raw.entries === "object" && raw.entries
      ? Object.fromEntries(
        Object.entries(raw.entries as Record<string, unknown>).map(([k, v]) => [
          k,
          typeof v === "string" ? v : (v as { text?: string })?.text ?? "",
        ]),
      )
      : Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === "string") as [string, string][]);

  const catPath = `${i18nDir}/${loc.code}.json`;
  const existing = await readJson<LocaleCatalog>(catPath) ?? { version: 1, locale: loc.code, entries: {} };
  const errors: string[] = [];
  let applied = 0;

  for (const [key, text] of Object.entries(map)) {
    const seg = segMap.get(key);
    if (!seg) continue; // ignore obsolete keys cleanly
    const err = validateTranslation(seg, text);
    if (err) {
      errors.push(err);
      continue;
    }
    existing.entries[key] = { en: seg.en, hash: seg.hash, text };
    applied++;
  }
  if (errors.length > 0) {
    console.error(`i18n apply [${lang}] validation failed (${errors.length} errors):`);
    for (const e of errors.slice(0, 30)) console.error(`  - ${e}`);
    Deno.exit(1);
  }

  // Re-sync in canonical order & update pending diff
  const { catalog, pending, stats } = syncLocaleCatalog(loc.code, enSegments, existing);
  await writeJson(catPath, catalog);
  await Deno.mkdir(pendingDir, { recursive: true });
  const pendingPath = `${pendingDir}/${loc.code}.json`;
  if (pending.length > 0) await writeJson(pendingPath, makePendingBundle(loc.code, pending));
  else await Deno.remove(pendingPath).catch(() => {});

  console.log(
    `i18n apply [${lang}]: applied=${applied} complete=${stats.reusedExact + stats.reusedMoved}/${stats.total} remaining=${pending.length}`,
  );
}

async function cmdCheck(): Promise<void> {
  checkAppCatalogs();
  const enSegments = await extractAllEnglish(siteIoDir);
  const savedEn = await readJson<{ segments?: Record<string, { hash: string }> }>(`${i18nDir}/en.json`);
  const problems: string[] = [];
  if (!savedEn?.segments) {
    problems.push("en.json is missing — run `deno task i18n:sync`");
  } else {
    const savedKeys = Object.keys(savedEn.segments);
    if (savedKeys.length !== enSegments.length || enSegments.some((s) => savedEn.segments![s.key]?.hash !== s.hash)) {
      problems.push("en.json is out of date with English sources — run `deno task i18n:sync`");
    }
  }
  for (const loc of TARGET_LOCALES) {
    const existing = await readJson<LocaleCatalog>(`${i18nDir}/${loc.code}.json`);
    if (!existing) {
      problems.push(`${loc.code}.json is missing`);
      continue;
    }
    // Check the keys the build reads. A matching translation under a
    // different key can be recovered by sync, but the browser cannot use it.
    for (const seg of enSegments) {
      const entry = existing.entries[seg.key];
      if (!entry || entry.stale || entry.hash !== seg.hash) {
        problems.push(`[${loc.code}] missing or stale segment ${seg.key}`);
        continue;
      }
      const err = validateTranslation(seg, entry.text);
      if (err) problems.push(`[${loc.code}] ${err}`);
    }
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(`i18n check: ${p}`);
    Deno.exit(1);
  }
  console.log(`i18n check: OK (${enSegments.length} segments × ${TARGET_LOCALES.length + 1} locales)`);
}

if (import.meta.main) {
  const [cmd = "sync", ...rest] = Deno.args;
  if (cmd === "sync") await cmdSync();
  else if (cmd === "apply" && rest.length === 2) await cmdApply(rest[0], rest[1]);
  else if (cmd === "check") await cmdCheck();
  else {
    console.error("Usage: sync.ts [sync | apply <lang> <file.json> | check]");
    Deno.exit(2);
  }
}
