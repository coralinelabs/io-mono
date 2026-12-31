import { assert, assertEquals } from "../../test/assert.ts";
import { esc, fileHTML, hl, md } from "../src/text.ts";

// Strip only the fixed markup allowed inside a formatted fence. The result must be
// the original (escaped) source, with no line numbers, language metadata or extra spaces.
function source(markup: string) {
  return markup.replace(/<span (?:class="(?:kw|at|sv|tg|cm|chg)"|class="code-gutter" aria-hidden="true")>|<\/span>/g, "");
}

Deno.test("formatted fences keep syntax, tabs, blank lines and literal text independent of line numbers", () => {
  const code = 'const literal = "\\\" <img src=x> //";\n\n\treturn render(literal, 42); // &amp;';
  const raw = "~~~TypeScript title=ignored\n" + code + "\n~~~";
  const rendered = md(raw, new Set([2]), undefined, true);
  assertEquals(source(rendered), '<pre dir="ltr"><code>' + esc(code) + "</code></pre>");
  assertEquals(rendered.match(/code-gutter/g)?.length, 3);
  assert(rendered.includes('<span class="kw">const</span>'));
  assert(rendered.includes('<span class="tg">render</span>'));
  assert(rendered.includes('<span class="at">42</span>'));
  assert(rendered.includes('<span class="cm">// &amp;amp;</span>'));
  assert(rendered.includes('<span class="chg">'));
  assertEquals(fileHTML("example.md", raw, new Set([2]), new Map(), true), '<div class="doc">' + rendered + "</div>");
  assertEquals(md(raw), source(rendered));
});

Deno.test("fence language names and file contents cannot set attributes or become markup", () => {
  const text = '<script type="text/javascript">alert(1)</script>&';
  for (const hint of ["html", "constructor", "__proto__", 'js" onload="alert(1)', "python </code>"]) {
    const rendered = md("~~~" + hint + "\n" + text + "\n~~~", undefined, undefined, true);
    assertEquals(source(rendered), '<pre dir="ltr"><code>' + esc(text) + "</code></pre>");
    assertEquals(source(hl(text, hint)), esc(text));
  }
  const nested = md("> ~~~python\n> def f():\n>     return 42\n> ~~~", undefined, undefined, true);
  assertEquals(nested.match(/code-gutter/g)?.length, 2);
  assert(nested.includes('<span class="kw">def</span>'));
});

Deno.test("source previews number and color code, with bounded decoration for dense or long inputs", () => {
  const markup = fileHTML("/work/data.sql", "SELECT *\nFROM items", new Set(), new Map(), true);
  assert(markup.includes("<i>2</i>") && markup.includes('<span class="kw">SELECT</span>'));
  const row = "1, ".repeat(600) + "<end>";
  assertEquals(source(hl(row, "json")), esc(row));
  assertEquals(hl(row, "json").match(/<span/g)?.length, 128);
  assertEquals(hl(row.repeat(2), "json"), esc(row.repeat(2)));
  const large = "~~~sh\n" + "echo\n".repeat(5000) + "~~~";
  assertEquals(md(large, undefined, undefined, true), md(large));
});
