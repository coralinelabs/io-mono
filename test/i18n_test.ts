// Tests for Io's incremental EN -> target-language website translation pipeline (`site/i18n/`)
// plus invariants for Neon branding and 3-scene daily rotation (without Great Wall).
import { assert, assertEquals } from "./assert.ts";
import { appPath, localeFromPath, localePath, LOCALES } from "../site/i18n/locales.ts";
import { languagePicker } from "../site/i18n/picker.ts";
import { appAddress, appLanguage } from "../app/ext/address.ts";
import { NAME } from "../src/core/setup.ts";
import {
  escapeAttrValue,
  extractAllEnglish,
  processHtml,
  renderMasked,
  syncLocaleCatalog,
  validateTranslation,
} from "../site/i18n/pipeline.ts";
import { places as sitePlaces } from "../site/places.ts";
import { places as appPlaces } from "../app/src/places.ts";

Deno.test("i18n: localePath and localeFromPath map default and prefixed locales cleanly", () => {
  assert(LOCALES.some((l) => l.code === "en") && LOCALES.some((l) => l.code === "ru") && LOCALES.some((l) => l.code === "zh" && l.lang === "zh-Hans"));
  assertEquals(localePath("en", "/"), "/");
  assertEquals(localePath("en", "/cyber/"), "/cyber/");
  assertEquals(localePath("ru", "/"), "/ru/");
  assertEquals(localePath("ru", "/cyber/"), "/ru/cyber/");
  assertEquals(localePath("zh", "/"), "/zh/");
  assertEquals(localePath("zh", "/cyber/"), "/zh/cyber/");
  assertEquals(localeFromPath("/"), { locale: LOCALES[0], rest: "/" });
  assertEquals(localeFromPath("/cyber/"), { locale: LOCALES[0], rest: "/cyber/" });
  assertEquals(localeFromPath("/ru"), { locale: LOCALES[1], rest: "/" });
  assertEquals(localeFromPath("/ru/"), { locale: LOCALES[1], rest: "/" });
  assertEquals(localeFromPath("/ru/cyber/"), { locale: LOCALES[1], rest: "/cyber/" });
  assertEquals(localeFromPath("/zh"), { locale: LOCALES[2], rest: "/" });
  assertEquals(localeFromPath("/zh/"), { locale: LOCALES[2], rest: "/" });
  assertEquals(localeFromPath("/zh/cyber/"), { locale: LOCALES[2], rest: "/cyber/" });
});

Deno.test("i18n: language links keep script tags separate from paths and scale to a list of native names", () => {
  const en = { code: "en", label: "EN", name: "English", prefix: "" };
  const ru = { code: "ru", label: "RU", name: "Русский", prefix: "/ru" };
  const zh = { code: "zh", lang: "zh-Hans", label: "ZH", name: "中文", prefix: "/zh" };
  const fr = { code: "fr", label: "FR", name: "Français", prefix: "/fr" };
  const render = (locales: (typeof en)[]) =>
    languagePicker(locales, en, 'Choose "language"', (l) => `${l.prefix}/cyber/`);
  assertEquals(render([en]), "");
  const pair = render([en, ru]);
  assert(!pair.includes("<details") && pair.includes('href="/ru/cyber/"'));
  const three = render([en, ru, zh]);
  assert(three.includes('class="lang-line"') && three.includes("<details"));
  assert(three.includes('href="/zh/cyber/" hreflang="zh-Hans"'));
  assert(three.includes('lang="zh-Hans">中文</bdi>') && three.includes(">ZH</a>"));
  assert(!three.includes('href="/cyber/"') && three.includes("Choose &quot;language&quot;"));
  const many = render([en, ru, zh, fr]);
  assert(!many.includes('class="lang-line"') && many.includes("<summary"));
  assertEquals((many.match(/aria-current="true"/g) ?? []).length, 1);
  for (const language of [en, ru, zh, fr]) assert(many.includes(`>${language.name}</bdi>`));
});

Deno.test("i18n: localized claims still open the right extension and carry the chosen name", () => {
  for (const next of [false, true]) {
    const site = { home: "io.example", name: NAME.source, next };
    const origin = next ? "https://next.io.example" : "https://io.example";
    for (const { code } of LOCALES) {
      const url = new URL(appPath(code, next), origin);
      assertEquals(url.searchParams.get("lang"), code);
      assertEquals(appAddress(url.href, site), "");
      url.searchParams.set("name", "ada");
      assertEquals(appAddress(url.href, site), "ada");
      assertEquals(appLanguage(url.href, site), code);
      assertEquals(appAddress(url.href, { ...site, next: !next }), undefined);
    }
  }
});

Deno.test("i18n: HTML extraction, masked tag re-hydration, and strict XSS/placeholder validation", async () => {
  assertEquals(escapeAttrValue("a<>'\"&b"), "a&lt;&gt;&#39;&quot;&amp;b");
  const sample = `<!--
title: {{client}} · An agent of your own
description: Keep the project private.
-->
<section aria-label="Example area">
  <h2>Share the task. <br>Keep the project.</h2>
  <p>Ask <a href="{{root}}cyber/">Neon</a> for <strong>six colors</strong>.</p>
  <pre>du -sh ~/Pictures/Renders</pre>
</section>
`;
  const extracted = await processHtml("sample.html", sample);
  const byKey = new Map(extracted.segments.map((s) => [s.key, s]));
  assertEquals(byKey.get("sample.html:meta.title")?.en, "{{client}} · An agent of your own");
  assertEquals(byKey.get("sample.html:attr.section.aria-label.0")?.en, "Example area");
  assertEquals(byKey.get("sample.html:h2.0")?.en, "Share the task. [[1]]Keep the project.");
  const pSeg = byKey.get("sample.html:p.0")!;
  assertEquals(pSeg.en, "Ask <1>Neon</1> for <2>six colors</2>.");
  // <pre> command must NOT be extracted
  assert(!extracted.segments.some((s) => s.en.includes("du -sh")), "<pre> block stays untouched");

  // Validation accepts matching placeholders and rejects XSS / missing vars / mismatched tags
  assertEquals(validateTranslation(pSeg, "Попросите <1>Neon</1> подобрать <2>шесть цветов</2>."), undefined);
  assert(validateTranslation(pSeg, "Попросите <script>alert(1)</script> <1>Neon</1> <2>шесть</2>."));
  assert(validateTranslation(pSeg, "Попросите <1>Neon</1> без тега 2."));
  assert(validateTranslation(pSeg, "Попросите <1>Neon</2> <2>шесть</1>."));
  assert(validateTranslation(byKey.get("sample.html:meta.title")!, "Без переменной клиента"));
  assert(validateTranslation(byKey.get("sample.html:h2.0")!, "Поделитесь задачей. Сохраните проект."));

  // Applying translation restores trusted original tags and escapes literal `<` / `&`
  const applied = await processHtml("sample.html", sample, (seg) => {
    if (seg.key === "sample.html:p.0") return "Спросите <1>Neon</1> про <2>6 & цветов</2>.";
    if (seg.key === "sample.html:h2.0") return "Передайте задачу. [[1]]Сохраните проект.";
    if (seg.key === "sample.html:attr.section.aria-label.0") return "Пример области";
    return undefined;
  });
  assert(applied.html.includes('aria-label="Пример области"'));
  assert(applied.html.includes("<h2>Передайте задачу. <br>Сохраните проект.</h2>"));
  assert(applied.html.includes('<p>Спросите <a href="{{root}}cyber/">Neon</a> про <strong>6 &amp; цветов</strong>.</p>'));
  assert(applied.html.includes("<pre>du -sh ~/Pictures/Renders</pre>"));

  // renderMasked escapes raw angle brackets in literal text
  assertEquals(renderMasked("a < b & c", undefined, false), "a &lt; b &amp; c");
});

Deno.test("i18n: incremental sync reuses unchanged keys, auto-migrates moved hashes, flags stale edits, and prunes removed keys", async () => {
  const v1 = (await processHtml("doc.html", "<p>Alpha sentence.</p><p>Beta sentence.</p><p>Gamma sentence.</p>")).segments;
  const seed = {
    version: 1 as const,
    locale: "ru",
    entries: {
      [v1[0].key]: { en: v1[0].en, hash: v1[0].hash, text: "Альфа." },
      [v1[1].key]: { en: v1[1].en, hash: v1[1].hash, text: "Бета." },
      [v1[2].key]: { en: v1[2].en, hash: v1[2].hash, text: "Гамма." },
    },
  };
  // Insert a new paragraph at index 0 (shifting Alpha & Beta), edit Beta, and remove Gamma
  const v2 = (await processHtml("doc.html", "<p>New intro.</p><p>Alpha sentence.</p><p>Beta updated.</p>")).segments;
  const synced = syncLocaleCatalog("ru", v2, seed);
  // Alpha moved from p.0 to p.1 -> automatically reused by hash without re-translation!
  assertEquals(synced.catalog.entries["doc.html:p.1"]?.text, "Альфа.");
  assertEquals(synced.catalog.entries["doc.html:p.1"]?.stale, undefined);
  // New intro at p.0 replaced old p.0 (different hash) -> marked stale (kept prevText) or missing
  assertEquals(synced.stats.reusedMoved, 1, "moved paragraph auto-carried by content hash");
  assertEquals(synced.pending.length, 2, "only New intro and Beta updated need translation");
});

Deno.test("site copy & rotation invariants: Neon replaces Claude Code on landing page and Great Wall is removed from rotation", async () => {
  assertEquals(sitePlaces.map((p) => p.slug), ["mont-saint-michel", "crossing", "landwasser"]);
  assertEquals(appPlaces.map((p) => p.id), ["mont-saint-michel", "golden-gate", "landwasser"]);
  const siteIo = decodeURIComponent(new URL("../site/io", import.meta.url).pathname);
  const segs = await extractAllEnglish(siteIo);
  assert(segs.length > 500, "extracts complete English site catalog");
  const claudeHits = segs.filter((s) => /claude code/i.test(s.en));
  assertEquals(claudeHits, [], "zero Claude Code strings remain across site sources");
});
