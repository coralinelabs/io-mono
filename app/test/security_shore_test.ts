import { assert, assertEquals } from "../../test/assert.ts";
import { hl } from "../src/text.ts";

Deno.test("hl() stays strictly linear on crafted unclosed quotes and comments (no ReDoS)", () => {
  const unclosedQuote = '"' + '\\"'.repeat(900);
  const unclosedComment = "<!-- ".repeat(350);
  const unclosedCss = "/* ".repeat(500);
  const cases: [string, string][] = [
    ["json", unclosedQuote],
    ["ts", unclosedQuote],
    ["py", unclosedQuote],
    ["sh", unclosedQuote],
    ["html", unclosedComment],
    ["css", unclosedCss],
    ["sql", "'" + "''".repeat(900)],
  ];
  const t0 = performance.now();
  for (const [lang, line] of cases) {
    for (let i = 0; i < 200; i++) hl(line, lang);
  }
  const elapsed = performance.now() - t0;
  assert(elapsed < 500, `hl() took ${elapsed.toFixed(1)}ms on crafted lines (expected < 500ms)`);

  // Verify JSON key vs value classes remain accurate after merging string rules
  const rendered = hl('  "key": "val", "flag": true, "n": 42', "json");
  assert(rendered.includes('<span class="at">&quot;key&quot;</span>'));
  assert(rendered.includes('<span class="sv">&quot;val&quot;</span>'));
  assert(rendered.includes('<span class="at">&quot;flag&quot;</span>'));
  assert(rendered.includes('<span class="kw">true</span>'));
  assert(rendered.includes('<span class="tg">42</span>'));
  assertEquals(hl('  "unclosed', "json"), '  <span class="sv">&quot;unclosed</span>');
});
