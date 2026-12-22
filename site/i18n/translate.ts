// CI-style incremental auto-translator powered by local Mistral 5 Nano (or any OpenAI-compatible endpoint).
// Only translates missing & stale delta entries in `site/i18n/pending/<lang>.json`, groups chunks by source page
// for coherent tone/context, validates every Mustache variable & `<N>...</N>` / `[[N]]` placeholder, retries any
// individual item that fails validation with exact error feedback, and commits clean `site/i18n/<lang>.json`.
//
// Usage:
//   deno task i18n:translate                         # sync + translate all pending target locales via local Mistral 5 Nano
//   deno task i18n:translate -- --lang ru            # translate only Russian
//   deno task i18n:translate -- --url http://... --model ... --concurrency 6 --batch 16
import { DEFAULT_LOCALE, localeByCode, type LocaleSpec, TARGET_LOCALES } from "./locales.ts";
import {
  extractAllEnglish,
  type ExtractedSegment,
  type LocaleCatalog,
  makePendingBundle,
  type PendingItem,
  syncLocaleCatalog,
  validateTranslation,
} from "./pipeline.ts";

const i18nDir = decodeURIComponent(new URL(".", import.meta.url).pathname).replace(/\/$/, "");
const siteIoDir = decodeURIComponent(new URL("../io", import.meta.url).pathname).replace(/\/$/, "");
const pendingDir = `${i18nDir}/pending`;

const DEFAULT_ENDPOINTS = [
  "http://127.0.0.1:18000/m/mistral-5-nano/v1",
  "http://127.0.0.1:18000/m/inkling-2-mini/v1",
  "http://127.0.0.1:32011/v1",
  "http://127.0.0.1:32012/v1",
  "http://127.0.0.1:32013/v1",
];

function argOf(name: string): string | undefined {
  const i = Deno.args.indexOf(`--${name}`);
  return i >= 0 && Deno.args[i + 1] ? Deno.args[i + 1] : undefined;
}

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

interface Endpoint {
  url: string;
  model: string;
  apiKey?: string;
}

async function probeEndpoint(baseUrl: string, preferredModel?: string, apiKey?: string): Promise<Endpoint | undefined> {
  const clean = baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  try {
    const r = await fetch(`${clean}/models`, { headers, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return undefined;
    const data = await r.json() as { data?: { id?: string }[] };
    const ids = (data.data ?? []).map((x) => x.id).filter((id): id is string => typeof id === "string" && id.length > 0);
    if (!ids.length) return preferredModel ? { url: clean, model: preferredModel, apiKey } : undefined;
    if (preferredModel && ids.includes(preferredModel)) return { url: clean, model: preferredModel, apiKey };
    const nano = ids.find((id) => /mistral.*5.*nano|nano|inkling/i.test(id)) ?? ids[0];
    return { url: clean, model: preferredModel ?? nano, apiKey };
  } catch {
    return undefined;
  }
}

async function resolveEndpoints(): Promise<Endpoint[]> {
  const envUrl = argOf("url") ?? Deno.env.get("IO_I18N_URL");
  const envModel = argOf("model") ?? Deno.env.get("IO_I18N_MODEL");
  const apiKey = Deno.env.get("IO_I18N_API_KEY") || undefined;
  if (envUrl) {
    const found = await probeEndpoint(envUrl, envModel, apiKey);
    if (found) return [found];
    if (envModel) return [{ url: envUrl.replace(/\/+$/, ""), model: envModel, apiKey }];
    throw new Error(`Could not reach translation endpoint ${envUrl}`);
  }
  // Auto-discover local Mistral 5 Nano (preferring Ganymede router first, or all 3 direct RTX PRO 6000 replicas)
  for (const candidate of DEFAULT_ENDPOINTS.slice(0, 2)) {
    const ep = await probeEndpoint(candidate, envModel, apiKey);
    if (ep) return [ep];
  }
  const direct = (await Promise.all(DEFAULT_ENDPOINTS.slice(2).map((u) => probeEndpoint(u, envModel, apiKey))))
    .filter((x): x is Endpoint => x !== undefined);
  if (direct.length) return direct;
  throw new Error(
    "No local Mistral 5 Nano endpoint reachable (checked 127.0.0.1:18000 and :32011-32013). Set --url / IO_I18N_URL.",
  );
}

function extractJsonObject(raw: string): Record<string, string> {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const body = fenced ? fenced[1].trim() : trimmed;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model did not return a JSON object");
  const parsed = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

const LOCALE_GUIDANCE: Record<string, string> = {
  ru: 'Treat Cora as feminine ("she/her", e.g. feminine verb forms: "отправила", "проверила", "создала"). Use consistent formal/polite "вы" across UI and docs.',
  zh: 'Use neutral, standard Simplified Chinese (zh-Hans, 简体中文) suitable for global Chinese readers. Use consistent "你" across UI and docs, "智能体" for agent, "取色器" for color picker, "Pre-Alpha" for pre-alpha, and keep Latin subdomain placeholder "you" in "you.{{domain}}" or "<3>you</3>" verbatim.',
};

const SYSTEM_PROMPT = (loc: LocaleSpec) => {
  const tag = loc.lang ?? loc.code;
  const extra = LOCALE_GUIDANCE[loc.code] ? `\n7. ${LOCALE_GUIDANCE[loc.code]}` : "";
  return `You are a native ${loc.name} (${tag}) technical translator for Io (by coralinelabs), a calm, minimal privacy-first workspace where Cora coordinates AI agents.
Translate every English string in the input JSON object into idiomatic, natural ${loc.name} (${tag}).

STRICT RULES:
1. Return ONLY a valid JSON object mapping each exact input key to its translated ${loc.name} string. No markdown prose, no commentary.
2. Keep product & brand names verbatim in Latin script: Io, Io Next, Cora, Neon, coralinelabs, Ganymede, Io Palette, Palette.html.
3. Keep technical terms & third-party names verbatim: GitHub, Firefox, Chrome, Edge, Brave, Linux, KVM, Debian, Apache 2.0, SHA-256, SHA256SUMS, ZIP, OpenStreetMap, ODbL 1.0, Poly Haven, swisstopo, IGN, LiDAR HD, Blender, hex, Terminal (or natural local equivalent in prose while keeping CLI commands/paths verbatim).
4. PRESERVE EVERY Mustache variable verbatim: {{client}}, {{domain}}, {{root}}, {{version}}, {{buildVersion}}, {{zipPrefix}}, {{browser}}, {{wait}}, {{color}}, {{scans}}, {{plants}}, {{#next}}...{{/next}}, {{#stable}}...{{/stable}}.
5. PRESERVE EVERY numbered inline tag (<1>...</1>, <2>...</2>, etc.) and opaque placeholder ([[1]], [[2]], etc.) verbatim, balanced, and wrapping the corresponding translated phrase. NEVER add raw HTML tags.
6. Tone: calm, plain, crisp, concise, technical. Avoid marketing hype, exclamation marks, or unnecessary verbosity. Keep short UI buttons/labels compact.${extra}`;
};

async function callModel(ep: Endpoint, system: string, user: string): Promise<string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(ep.apiKey ? { Authorization: `Bearer ${ep.apiKey}` } : {}),
  };
  const r = await fetch(`${ep.url}/chat/completions`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({
      model: ep.model,
      temperature: 0.15,
      max_tokens: 8192,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 240)}`);
  const data = await r.json() as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("empty completion");
  return content;
}

function groupBatches(items: PendingItem[], batchSize: number, maxChars = 2400): PendingItem[][] {
  const bySource = new Map<string, PendingItem[]>();
  for (const item of items) {
    let list = bySource.get(item.source);
    if (!list) bySource.set(item.source, list = []);
    list.push(item);
  }
  const batches: PendingItem[][] = [];
  for (const list of bySource.values()) {
    let cur: PendingItem[] = [];
    let chars = 0;
    for (const item of list) {
      const len = item.en.length + (item.prevText?.length ?? 0);
      if (cur.length > 0 && (cur.length >= batchSize || chars + len > maxChars)) {
        batches.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(item);
      chars += len;
    }
    if (cur.length > 0) batches.push(cur);
  }
  return batches;
}

async function translateLocale(
  loc: LocaleSpec,
  enSegments: readonly ExtractedSegment[],
  endpoints: Endpoint[],
  batchSize: number,
  concurrency: number,
): Promise<void> {
  const segMap = new Map(enSegments.map((s) => [s.key, s]));
  const catPath = `${i18nDir}/${loc.code}.json`;
  const existing = await readJson<LocaleCatalog>(catPath);
  const synced = syncLocaleCatalog(loc.code, enSegments, existing);
  if (synced.pending.length === 0) {
    console.log(`i18n translate [${loc.code}]: already up to date (${synced.stats.total}/${synced.stats.total})`);
    return;
  }

  const catalog: LocaleCatalog = synced.catalog;
  const batches = groupBatches(synced.pending, batchSize);
  const system = SYSTEM_PROMPT(loc);
  console.log(
    `i18n translate [${loc.code}]: ${synced.pending.length} pending segments in ${batches.length} batches via ${endpoints.map((e) => `${e.model}@${e.url}`).join(", ")}`,
  );

  let nextBatch = 0;
  let epCursor = 0;
  let translatedOk = 0;
  const retries: { item: PendingItem; err: string }[] = [];

  const pickEp = () => endpoints[epCursor++ % endpoints.length];

  async function runBatch(batch: PendingItem[]): Promise<void> {
    const payload: Record<string, string | { en: string; prevEn?: string; prevTranslation?: string }> = {};
    for (const item of batch) {
      payload[item.key] = item.reason === "stale" && item.prevText
        ? { en: item.en, prevEn: item.prevEn, prevTranslation: item.prevText }
        : item.en;
    }
    const prompt =
      `Source file: ${batch[0].source}\nTranslate every key below to ${loc.name} (${loc.lang ?? loc.code}). Return a flat JSON object { "key": "translated string" }:\n${JSON.stringify(payload, null, 2)}`;
    try {
      const raw = await callModel(pickEp(), system, prompt);
      const got = extractJsonObject(raw);
      for (const item of batch) {
        const seg = segMap.get(item.key)!;
        const text = got[item.key];
        const err = text === undefined ? `${item.key}: missing in model output` : validateTranslation(seg, text);
        if (!err && text !== undefined) {
          catalog.entries[item.key] = { en: seg.en, hash: seg.hash, text };
          translatedOk++;
        } else {
          retries.push({ item, err: err ?? "invalid" });
        }
      }
    } catch (e) {
      for (const item of batch) retries.push({ item, err: (e as Error).message });
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
    while (nextBatch < batches.length) {
      const idx = nextBatch++;
      await runBatch(batches[idx]);
    }
  });
  await Promise.all(workers);

  // Automatic single-item repair pass with exact validator feedback for any mismatched placeholders
  if (retries.length > 0) {
    console.log(`i18n translate [${loc.code}]: repairing ${retries.length} items with validator feedback...`);
    let rIdx = 0;
    const repairWorkers = Array.from({ length: Math.min(concurrency, retries.length) }, async () => {
      while (rIdx < retries.length) {
        const { item, err } = retries[rIdx++];
        const seg = segMap.get(item.key)!;
        for (let attempt = 0; attempt < 2; attempt++) {
          const prompt =
            `Translate this single string to ${loc.name} (${loc.lang ?? loc.code}). Previous attempt failed validation: ${err}\n` +
            `Input JSON:\n${JSON.stringify({ [item.key]: item.en }, null, 2)}\n` +
            `Return ONLY { ${JSON.stringify(item.key)}: "..." } preserving every {{var}}, <N>...</N>, and [[N]] token verbatim.`;
          try {
            const got = extractJsonObject(await callModel(pickEp(), system, prompt));
            const text = got[item.key];
            if (text !== undefined && !validateTranslation(seg, text)) {
              catalog.entries[item.key] = { en: seg.en, hash: seg.hash, text };
              translatedOk++;
              break;
            }
          } catch { /* retry once */ }
        }
      }
    });
    await Promise.all(repairWorkers);
  }

  const finalSync = syncLocaleCatalog(loc.code, enSegments, catalog);
  await writeJson(catPath, finalSync.catalog);
  await Deno.mkdir(pendingDir, { recursive: true });
  const pendingPath = `${pendingDir}/${loc.code}.json`;
  if (finalSync.pending.length > 0) {
    await writeJson(pendingPath, makePendingBundle(loc.code, finalSync.pending));
  } else {
    await Deno.remove(pendingPath).catch(() => {});
  }
  console.log(
    `i18n translate [${loc.code}]: translated=${translatedOk} complete=${finalSync.stats.reusedExact + finalSync.stats.reusedMoved}/${finalSync.stats.total} remaining=${finalSync.pending.length}`,
  );
  if (finalSync.pending.length > 0) {
    console.error(`i18n translate [${loc.code}]: ${finalSync.pending.length} segments still pending in ${pendingPath}`);
    Deno.exitCode = 1;
  }
}

if (import.meta.main) {
  const onlyLang = argOf("lang");
  const batchSize = Math.max(1, Math.min(40, Number(argOf("batch") ?? "14")));
  const concurrency = Math.max(1, Math.min(16, Number(argOf("concurrency") ?? "6")));
  const targets = onlyLang
    ? (() => {
      const l = localeByCode(onlyLang);
      if (!l || l.code === DEFAULT_LOCALE) throw new Error(`Unknown target locale "${onlyLang}"`);
      return [l];
    })()
    : [...TARGET_LOCALES];

  const enSegments = await extractAllEnglish(siteIoDir);
  await writeJson(`${i18nDir}/en.json`, {
    version: 1,
    locale: DEFAULT_LOCALE,
    count: enSegments.length,
    segments: Object.fromEntries(enSegments.map((s) => [s.key, { source: s.source, en: s.en, hash: s.hash }])),
  });
  const endpoints = await resolveEndpoints();
  for (const loc of targets) {
    await translateLocale(loc, enSegments, endpoints, batchSize, concurrency);
  }
}
